import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { eq } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import {
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
  SYSTEM_EVENT_TYPES,
  userActor,
} from 'src/audit/audit-actions';
import { hasModPermission } from 'src/auth/mod-permission-policy';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { type Server, users } from 'src/db/schema';
import {
  type CallerPolicySnapshot,
  isCallerCredentialExpired,
  queryCallerPolicySnapshot,
} from 'src/servers/caller-policy';
import { type ExecutionTicket, verifyExecutionReceipt } from 'src/servers/execution-receipt';
import {
  RconAdmissionService,
  type RconReservation,
  type RconReservationDenialReason,
  RconStartConfirmationError,
  RconStartDeniedError,
  RconTargetBusyError,
} from 'src/servers/rcon-admission.service';
import { ServersService } from 'src/servers/servers.service';
import {
  buildServerTargetTuple,
  type ServerTargetTuple,
  sameServerTargetTuple,
} from 'src/servers/target-identity';
import { SystemEventsService } from 'src/system-events/system-events.service';
import { CONSOLE_STDOUT_LIMIT_BYTES, CONSOLE_TRANSPORT_BUDGET_MS } from './console.constants';
import {
  ConsoleAdmissionError,
  type ConsoleAdmissionReason,
  ConsoleAuditUnavailableError,
  ConsoleBusyError,
  ConsoleCapacityError,
  ConsoleDockerUnavailableError,
  ConsoleForbiddenError,
  ConsoleNotFoundError,
  ConsoleRconUnavailableError,
  ConsoleSessionExpiredError,
  ConsoleStartGateError,
  ConsoleStateUnavailableError,
  ConsoleTargetUnavailableError,
  ConsoleTimeoutError,
} from './console.errors';
import {
  type AuthenticatedConsoleUser,
  CONSOLE_TRANSPORT,
  type ConsoleBroker,
  type ConsoleCommand,
  type ConsoleCommandRequest,
  type ConsoleFailureReason,
  type ConsoleResult,
  type ConsoleTarget,
  type ConsoleTransport,
  type TransportFailure,
  type TransportResult,
} from './console.types';
import { parseConsoleCommand } from './console-command';
import { parseConsoleFlag } from './console-config';

type FreshPrincipalState = 'ADMIN' | 'MOD' | 'forbidden';

const measureDurationMs = (startedAt: number): number => {
  const elapsed = performance.now() - startedAt;
  if (!Number.isFinite(elapsed) || elapsed <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(elapsed));
};

@Injectable()
export class ConsoleBrokerService implements ConsoleBroker {
  private readonly logger = new Logger(ConsoleBrokerService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly serversService: ServersService,
    private readonly admissionService: RconAdmissionService,
    @Inject(CONSOLE_TRANSPORT) private readonly transport: ConsoleTransport,
    private readonly auditService: AuditService,
    private readonly systemEventsService: SystemEventsService,
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
  ) {}

  async execute(
    principal: AuthenticatedConsoleUser,
    serverId: string,
    input: ConsoleCommandRequest,
  ): Promise<ConsoleResult> {
    const flag = parseConsoleFlag(this.configService.get<string>('SERVER_CONSOLE_ENABLED'));
    if (!flag.enabled) {
      throw new ConsoleNotFoundError();
    }

    const command = parseConsoleCommand(input.command);

    if (isCallerCredentialExpired(principal.accessExpiresAtEpochMs)) {
      throw new ConsoleSessionExpiredError();
    }

    const freshState = await this.checkFreshPrincipal(principal.userId);
    if (freshState === 'forbidden') {
      throw new ConsoleForbiddenError();
    }

    let server: Server | null;
    try {
      server = await this.serversService.findVisibleServerForConsole(serverId, {
        id: principal.userId,
        role: freshState,
      });
    } catch {
      throw new ConsoleStateUnavailableError();
    }
    if (server === null) {
      throw new ConsoleNotFoundError();
    }
    if (freshState === 'MOD') {
      let granted: boolean;
      try {
        granted = await hasModPermission(this.db, {
          userId: principal.userId,
          permission: 'SERVER_CONSOLE_EXECUTE',
          serverId,
        });
      } catch {
        throw new ConsoleStateUnavailableError();
      }
      if (!granted) {
        throw new ConsoleForbiddenError();
      }
    }
    if (server.status !== 'RUNNING' || server.containerId === null) {
      throw new ConsoleTargetUnavailableError();
    }

    const target: ConsoleTarget = Object.freeze({
      serverId: server.id,
      localContainerId: server.containerId,
    });
    // Immutable DB target tuple captured after initial authorization; `reserve`
    // compares it against the row locked FOR UPDATE under 7332.
    const expectedTarget = buildServerTargetTuple(server);
    if (expectedTarget === null) {
      throw new ConsoleTargetUnavailableError();
    }

    this.admissionService.assertTargetEligible(server.id);
    this.admissionService.consumeRate(principal.userId);
    const outcome = await this.admissionService.reserve({
      lane: 'console',
      serverId: server.id,
      expectedTarget,
      // The admission applies its own monotonic transport budget when no
      // caller deadline is supplied.
    });
    if (!outcome.granted) {
      throw this.mapReservationDenial(outcome.reason);
    }
    const lease: RconReservation = outcome.reservation;

    const commandId = randomUUID();
    const startedAt = performance.now();
    let dispatchRecorded = false;

    const beforeStart = async (): Promise<void> => {
      try {
        await this.admissionService.confirmBeforeStart(
          lease,
          async (tx, locked) => {
            if (isCallerCredentialExpired(principal.accessExpiresAtEpochMs)) {
              throw new ConsoleAdmissionError('session_expired');
            }
            let snapshot: CallerPolicySnapshot;
            try {
              snapshot = await queryCallerPolicySnapshot(tx, {
                userId: principal.userId,
                serverId,
                modPermission: 'SERVER_CONSOLE_EXECUTE',
              });
            } catch {
              throw new ConsoleAdmissionError('state_unavailable');
            }
            if (snapshot.kind === 'not_found') throw new ConsoleAdmissionError('not_found');
            if (isCallerCredentialExpired(principal.accessExpiresAtEpochMs)) {
              throw new ConsoleAdmissionError('session_expired');
            }
            if (snapshot.kind === 'forbidden') throw new ConsoleAdmissionError('forbidden');
            const lockedTuple = buildServerTargetTuple(locked);
            const snapshotTuple = snapshot.target;
            if (
              lockedTuple === null ||
              snapshotTuple === null ||
              !sameServerTargetTuple(lockedTuple, expectedTarget) ||
              !sameServerTargetTuple(snapshotTuple, expectedTarget) ||
              locked.containerId !== target.localContainerId ||
              snapshot.server.containerId !== target.localContainerId
            ) {
              throw new ConsoleAdmissionError('target_changed');
            }
          },
          async (tx) => {
            try {
              await this.auditService.record(
                {
                  actor: userActor(principal.userId),
                  action: AUDIT_ACTIONS.serverConsoleDispatch,
                  targetType: AUDIT_TARGET_TYPES.server,
                  targetId: serverId,
                  outcome: 'SUCCESS',
                  metadata: {
                    commandId,
                    verb: command.verb,
                    transport: 'docker_exec',
                  },
                },
                tx,
              );
            } catch {
              throw new ConsoleAdmissionError('audit_unavailable');
            }
          },
        );
      } catch (error) {
        if (error instanceof ConsoleAdmissionError) throw error;
        if (error instanceof RconStartConfirmationError) {
          if (error.reason === 'target_missing') throw new ConsoleAdmissionError('not_found');
          throw new ConsoleAdmissionError('state_unavailable');
        }
        if (error instanceof RconTargetBusyError) throw new ConsoleAdmissionError('busy');
        throw new ConsoleAdmissionError('state_unavailable');
      }
      dispatchRecorded = true;
      try {
        this.admissionService.handoff(lease);
      } catch {
        throw new ConsoleAdmissionError('state_unavailable');
      }
    };

    const assertStartAllowed = (): void => {
      try {
        this.admissionService.assertStartAllowed(lease, principal.accessExpiresAtEpochMs);
      } catch (error) {
        if (error instanceof RconStartDeniedError) {
          throw new ConsoleStartGateError(error.reason);
        }
        throw new ConsoleStartGateError('unavailable');
      }
    };

    const abortController = new AbortController();
    const onLeaseAbort = (): void => {
      if (!abortController.signal.aborted) {
        abortController.abort(lease.signal.reason);
      }
    };
    if (lease.signal.aborted) {
      onLeaseAbort();
    } else {
      lease.signal.addEventListener('abort', onLeaseAbort, { once: true });
    }
    const deadline = setTimeout(() => abortController.abort(), CONSOLE_TRANSPORT_BUDGET_MS);

    let transportResult: TransportResult;
    try {
      transportResult = await this.transport.execute(target, command, {
        signal: abortController.signal,
        stdoutLimitBytes: CONSOLE_STDOUT_LIMIT_BYTES,
        beforeStart,
        assertStartAllowed,
        ticket: lease,
      });
    } catch (error) {
      if (!this.admissionService.cancelUnused(lease)) {
        this.admissionService.finish(lease);
      }
      if (error instanceof ConsoleAdmissionError) {
        throw this.mapAdmissionError(error);
      }
      throw error;
    } finally {
      clearTimeout(deadline);
      lease.signal.removeEventListener('abort', onLeaseAbort);
    }

    try {
      const postReplyDenial = await this.recheckCallerPolicyAfterReply(
        principal,
        serverId,
        target,
        expectedTarget,
      );
      if (postReplyDenial !== null) {
        await this.recordWithheldBestEffort(
          principal,
          command,
          commandId,
          serverId,
          measureDurationMs(startedAt),
          transportResult.receipt,
          lease,
        );
        throw this.mapAdmissionError(postReplyDenial);
      }

      if (transportResult.ok) {
        const durationMs = measureDurationMs(startedAt);
        await this.recordCompleted(
          principal,
          command,
          commandId,
          serverId,
          durationMs,
          transportResult.value.truncated,
        );
        return {
          commandId,
          output: transportResult.value.output,
          truncated: transportResult.value.truncated,
        };
      }

      if (dispatchRecorded) {
        await this.recordFailureBestEffort(
          principal,
          command,
          commandId,
          serverId,
          measureDurationMs(startedAt),
          transportResult.failure,
        );
      }
      throw this.mapFailure(transportResult.failure.reason);
    } finally {
      this.admissionService.finish(lease, transportResult.receipt);
    }
  }

  private async recheckCallerPolicyAfterReply(
    principal: AuthenticatedConsoleUser,
    serverId: string,
    target: ConsoleTarget,
    expectedTarget: ServerTargetTuple,
  ): Promise<ConsoleAdmissionError | null> {
    let snapshot: CallerPolicySnapshot;
    try {
      snapshot = await queryCallerPolicySnapshot(this.db, {
        userId: principal.userId,
        serverId,
        modPermission: 'SERVER_CONSOLE_EXECUTE',
      });
    } catch {
      return new ConsoleAdmissionError('state_unavailable');
    }
    if (snapshot.kind === 'not_found') return new ConsoleAdmissionError('not_found');
    if (isCallerCredentialExpired(principal.accessExpiresAtEpochMs)) {
      return new ConsoleAdmissionError('session_expired');
    }
    if (snapshot.kind === 'forbidden') return new ConsoleAdmissionError('forbidden');
    const actual = snapshot.target;
    if (
      actual === null ||
      !sameServerTargetTuple(actual, expectedTarget) ||
      snapshot.server.containerId !== target.localContainerId
    ) {
      return new ConsoleAdmissionError('target_changed');
    }
    return null;
  }

  private async recordWithheldBestEffort(
    principal: AuthenticatedConsoleUser,
    command: ConsoleCommand,
    commandId: string,
    serverId: string,
    durationMs: number,
    receipt: TransportResult['receipt'],
    lease: ExecutionTicket,
  ): Promise<void> {
    const view = verifyExecutionReceipt(receipt);
    if (view === null || view.ticket !== lease || view.phase !== 'EXIT_CONFIRMED') return;
    try {
      await this.auditService.record({
        actor: userActor(principal.userId),
        action: AUDIT_ACTIONS.serverConsoleExecute,
        targetType: AUDIT_TARGET_TYPES.server,
        targetId: serverId,
        outcome: 'FAILURE',
        metadata: {
          commandId,
          verb: command.verb,
          transport: 'docker_exec',
          durationMs,
          reason: 'result_withheld',
          phase: 'finished',
        },
      });
    } catch {
      this.logger.warn(
        JSON.stringify({
          event: 'console.withheld_audit_failed',
          commandId,
          serverId,
          reason: 'result_withheld',
          phase: 'finished',
        }),
      );
    }
  }

  private async checkFreshPrincipal(userId: string): Promise<FreshPrincipalState> {
    let rows: Array<{ role: string; status: string; mustChangePassword: boolean }>;
    try {
      rows = await this.db
        .select({
          role: users.role,
          status: users.status,
          mustChangePassword: users.mustChangePassword,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
    } catch {
      throw new ConsoleStateUnavailableError();
    }

    const row = rows[0];
    if (
      row === undefined ||
      (row.role !== 'ADMIN' && row.role !== 'MOD') ||
      row.status !== 'ACTIVE' ||
      row.mustChangePassword
    ) {
      return 'forbidden';
    }
    return row.role;
  }

  private async recordCompleted(
    principal: AuthenticatedConsoleUser,
    command: ConsoleCommand,
    commandId: string,
    serverId: string,
    durationMs: number,
    truncated: boolean,
  ): Promise<void> {
    try {
      await this.db.transaction(async (tx) => {
        await this.auditService.record(
          {
            actor: userActor(principal.userId),
            action: AUDIT_ACTIONS.serverConsoleExecute,
            targetType: AUDIT_TARGET_TYPES.server,
            targetId: serverId,
            outcome: 'SUCCESS',
            metadata: {
              commandId,
              verb: command.verb,
              transport: 'docker_exec',
              durationMs,
              truncated,
            },
          },
          tx,
        );
        await this.systemEventsService.emit(
          {
            type: SYSTEM_EVENT_TYPES.serverConsoleCompleted,
            actor: userActor(principal.userId),
            targetType: AUDIT_TARGET_TYPES.server,
            targetId: serverId,
            payload: {
              commandId,
              verb: command.verb,
              transport: 'docker_exec',
              from: 'DISPATCH_AUTHORIZED',
              to: 'COMPLETED',
              truncated,
            },
          },
          tx,
        );
      });
    } catch {
      throw new ConsoleAuditUnavailableError();
    }
  }

  private async recordFailureBestEffort(
    principal: AuthenticatedConsoleUser,
    command: ConsoleCommand,
    commandId: string,
    serverId: string,
    durationMs: number,
    failure: TransportFailure,
  ): Promise<void> {
    try {
      await this.auditService.record({
        actor: userActor(principal.userId),
        action: AUDIT_ACTIONS.serverConsoleExecute,
        targetType: AUDIT_TARGET_TYPES.server,
        targetId: serverId,
        outcome: 'FAILURE',
        metadata: {
          commandId,
          verb: command.verb,
          transport: 'docker_exec',
          durationMs,
          reason: failure.reason,
          phase: failure.phase,
        },
      });
    } catch {
      this.logger.warn(
        JSON.stringify({
          event: 'console.audit_failure_record_failed',
          commandId,
          serverId,
          reason: failure.reason,
          phase: failure.phase,
        }),
      );
    }
  }

  private mapReservationDenial(reason: RconReservationDenialReason): Error {
    switch (reason) {
      case 'busy':
        return new ConsoleBusyError();
      case 'capacity':
        return new ConsoleCapacityError();
      case 'target_unavailable':
        return new ConsoleTargetUnavailableError();
      default:
        return new ConsoleStateUnavailableError();
    }
  }

  private mapAdmissionError(error: ConsoleAdmissionError): Error {
    const reason: ConsoleAdmissionReason = error.reason;
    switch (reason) {
      case 'target_changed':
        return new ConsoleTargetUnavailableError();
      case 'not_found':
        return new ConsoleNotFoundError();
      case 'forbidden':
        return new ConsoleForbiddenError();
      case 'session_expired':
        return new ConsoleSessionExpiredError();
      case 'busy':
        return new ConsoleBusyError();
      case 'state_unavailable':
        return new ConsoleStateUnavailableError();
      case 'audit_unavailable':
        return new ConsoleAuditUnavailableError();
      default:
        return new ConsoleStateUnavailableError();
    }
  }

  private mapFailure(reason: ConsoleFailureReason): Error {
    switch (reason) {
      case 'target_changed':
        return new ConsoleTargetUnavailableError();
      case 'daemon_unavailable':
        return new ConsoleDockerUnavailableError();
      case 'timeout':
        return new ConsoleTimeoutError();
      case 'session_expired':
        return new ConsoleSessionExpiredError();
      case 'authorization_stale':
      case 'authorization_unavailable':
        return new ConsoleStateUnavailableError();
      case 'rcon_failed':
      case 'invalid_stream':
        return new ConsoleRconUnavailableError();
      default:
        return new ConsoleRconUnavailableError();
    }
  }
}
