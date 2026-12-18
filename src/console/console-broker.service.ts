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
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { type Server, users } from 'src/db/schema';
import { ServersService } from 'src/servers/servers.service';
import { SystemEventsService } from 'src/system-events/system-events.service';
import { CONSOLE_STDOUT_LIMIT_BYTES, CONSOLE_TRANSPORT_BUDGET_MS } from './console.constants';
import {
  ConsoleAdmissionError,
  type ConsoleAdmissionReason,
  ConsoleAuditUnavailableError,
  ConsoleDockerUnavailableError,
  ConsoleForbiddenError,
  ConsoleNotFoundError,
  ConsoleRconUnavailableError,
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
import { ConsoleAdmissionService } from './console-admission.service';
import { parseConsoleCommand } from './console-command';
import { parseConsoleFlag } from './console-config';

type FreshAdminState = 'ok' | 'forbidden';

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
    private readonly admissionService: ConsoleAdmissionService,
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

    const freshAdmin = await this.checkFreshAdmin(principal.userId);
    if (freshAdmin !== 'ok') {
      throw new ConsoleForbiddenError();
    }

    let server: Server | null;
    try {
      server = await this.serversService.findVisibleServerForConsole(serverId, {
        id: principal.userId,
        role: 'ADMIN',
      });
    } catch {
      throw new ConsoleStateUnavailableError();
    }
    if (server === null) {
      throw new ConsoleNotFoundError();
    }
    if (server.status !== 'RUNNING' || server.containerId === null) {
      throw new ConsoleTargetUnavailableError();
    }

    const target: ConsoleTarget = Object.freeze({
      serverId: server.id,
      localContainerId: server.containerId,
    });

    this.admissionService.consumeRate(principal.userId);
    const lease = this.admissionService.reserveSlot(server.id);

    const commandId = randomUUID();
    const startedAt = performance.now();
    let dispatchRecorded = false;

    const beforeStart = async (): Promise<void> => {
      let freshState: FreshAdminState;
      try {
        freshState = await this.checkFreshAdmin(principal.userId);
      } catch (error) {
        if (error instanceof ConsoleStateUnavailableError) {
          throw new ConsoleAdmissionError('state_unavailable');
        }
        throw error;
      }
      if (freshState !== 'ok') {
        throw new ConsoleAdmissionError('target_changed');
      }

      let visible: Server | null;
      try {
        visible = await this.serversService.findVisibleServerForConsole(serverId, {
          id: principal.userId,
          role: 'ADMIN',
        });
      } catch {
        throw new ConsoleAdmissionError('state_unavailable');
      }
      if (
        visible === null ||
        visible.status !== 'RUNNING' ||
        visible.containerId !== target.localContainerId
      ) {
        throw new ConsoleAdmissionError('target_changed');
      }

      try {
        await this.auditService.record({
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
        });
      } catch {
        throw new ConsoleAdmissionError('audit_unavailable');
      }
      dispatchRecorded = true;
    };

    const abortController = new AbortController();
    const deadline = setTimeout(() => abortController.abort(), CONSOLE_TRANSPORT_BUDGET_MS);

    let transportResult: TransportResult;
    try {
      transportResult = await this.transport.execute(target, command, {
        signal: abortController.signal,
        stdoutLimitBytes: CONSOLE_STDOUT_LIMIT_BYTES,
        beforeStart,
      });
    } catch (error) {
      lease.release({ cooldown: false });
      if (error instanceof ConsoleAdmissionError) {
        throw this.mapAdmissionError(error);
      }
      throw error;
    } finally {
      clearTimeout(deadline);
    }

    let cooldown = false;
    try {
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

      cooldown = dispatchRecorded && transportResult.failure.phase === 'unknown';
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
      lease.release({ cooldown });
    }
  }

  private async checkFreshAdmin(userId: string): Promise<FreshAdminState> {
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
      row.role !== 'ADMIN' ||
      row.status !== 'ACTIVE' ||
      row.mustChangePassword
    ) {
      return 'forbidden';
    }
    return 'ok';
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

  private mapAdmissionError(error: ConsoleAdmissionError): Error {
    const reason: ConsoleAdmissionReason = error.reason;
    switch (reason) {
      case 'target_changed':
        return new ConsoleTargetUnavailableError();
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
      case 'rcon_failed':
      case 'invalid_stream':
        return new ConsoleRconUnavailableError();
      default:
        return new ConsoleRconUnavailableError();
    }
  }
}
