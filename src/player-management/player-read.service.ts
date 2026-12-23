/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConsoleStartGateError } from 'src/console/console.errors';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import type { ModPermission, Server } from 'src/db/schema';
import { DockerService } from 'src/docker/docker.service';
import {
  parseDockerStartedAtUtcNanos,
  sameRuntimeTargetTuple,
} from 'src/docker/runtime-target-identity';
import {
  type CallerPolicySnapshot,
  isCallerCredentialExpired,
  queryCallerPolicySnapshot,
} from 'src/servers/caller-policy';
import type { FenceTx } from 'src/servers/lifecycle-fence';
import {
  RCON_TRANSPORT_BUDGET_MS,
  RconAdmissionService,
  type RconReservation,
  type RconReservationDenialReason,
  RconStartConfirmationError,
  RconStartDeniedError,
  RconTargetBusyError,
} from 'src/servers/rcon-admission.service';
import {
  buildServerTargetTuple,
  type ServerTargetTuple,
  sameServerTargetTuple,
} from 'src/servers/target-identity';
import {
  APPROVED_CAPABILITY_EVIDENCE,
  type ApprovedCapabilityRecord,
  isVerifiedCapabilityLevel,
  matchApprovedEvidence,
  sameProviderRuntimeProof,
} from './player-management';
import { readPlayerManagementConfig } from './player-management.config';
import {
  type BoundReadProof,
  PLAYER_READ_APPROVED_EVIDENCE,
  PLAYER_READ_PROOF_SOURCE,
  PlayerReadError,
  type PlayerReadErrorReason,
  type PlayerReadKind,
  type PlayerReadOperation,
  type PlayerReadProofFailureReason,
  type PlayerReadProofResult,
  type PlayerReadProofSource,
  type PlayerReadResult,
  type PlayerReadTarget,
  type PlayerReadTransportFailure,
  type PlayerReadTransportOptions,
  type PlayerReadTransportResult,
  resolvePlayerReadOperation,
} from './player-read.types';

export type PlayerReadDockerSeam = Pick<DockerService, 'executePlayerRead'>;

export type PlayerReadCaller = Readonly<{
  userId: string;
  /** Trusted AccessTokenPrincipal.exp epoch-ms; missing/expired fails closed. */
  accessExpiresAtEpochMs?: number;
}>;

export type PlayerReadExecutionOptions = Readonly<{
  signal?: AbortSignal;
}>;

/**
 * Internal, read-only Player Management lane (B1 Phase 2, design §4).
 *
 * It integrates the shared `RconAdmissionService` ordered reservation on the
 * `playerRead` lane (single-use handoff, mandatory start-edge gate, receipt
 * driven finish/unknown hold), DB-fresh caller policy before reserve, before
 * start and after reply, and a trusted bound proof/seam that must match an
 * exact approved evidence fingerprint. There is no HTTP surface, no audit row,
 * no console broker/telemetry reuse and no write path: any unsupported,
 * unavailable, drifted or uncertain state fails closed with a typed reason and
 * never fabricates an empty snapshot or echoes raw command/output.
 */
@Injectable()
export class PlayerReadService {
  private readonly approvedEvidence: readonly ApprovedCapabilityRecord[];

  constructor(
    private readonly configService: ConfigService,
    @Inject(RconAdmissionService) private readonly admission: RconAdmissionService,
    @Inject(PLAYER_READ_PROOF_SOURCE) private readonly proofSource: PlayerReadProofSource,
    @Inject(DockerService) private readonly docker: PlayerReadDockerSeam,
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    @Optional()
    @Inject(PLAYER_READ_APPROVED_EVIDENCE)
    approvedEvidence?: readonly ApprovedCapabilityRecord[],
  ) {
    this.approvedEvidence = approvedEvidence ?? APPROVED_CAPABILITY_EVIDENCE;
  }

  async executePlayerRead(
    principal: PlayerReadCaller,
    serverId: string,
    rawOperation: PlayerReadOperation,
    options?: PlayerReadExecutionOptions,
  ): Promise<PlayerReadResult> {
    // Boot-snapshot main flag before any DB/Docker work; the internal lane is
    // not reachable while the feature flag is off.
    if (!readPlayerManagementConfig(this.configService).enabled) {
      throw new PlayerReadError('flag_off');
    }
    const operation = resolvePlayerReadOperation(rawOperation);
    if (operation === null) throw new PlayerReadError('unsupported');
    const kind = operation.kind;
    const modPermission = this.modPermissionFor(kind);
    if (isCallerCredentialExpired(principal.accessExpiresAtEpochMs)) {
      throw new PlayerReadError('session_expired');
    }

    const snapshot = await this.loadPolicy(principal, serverId, modPermission);
    if (snapshot.target === null) throw new PlayerReadError('target_unavailable');
    const expectedTarget = snapshot.target;
    const target: PlayerReadTarget = Object.freeze({
      serverId: expectedTarget.id,
      localContainerId: expectedTarget.containerId,
    });

    const signal = options?.signal ?? new AbortController().signal;
    try {
      this.admission.assertTargetEligible(serverId);
    } catch {
      throw new PlayerReadError('unavailable');
    }

    const bound = await this.inspectProof(expectedTarget, kind, signal);
    if (!bound.ok) throw new PlayerReadError(this.mapProofFailure(bound.reason));
    const proof = bound.proof;
    this.assertBoundProof(proof, expectedTarget, kind);
    this.assertApprovedEvidence(proof, kind);

    const outcome = await this.admission.reserve(
      { lane: 'playerRead', serverId, expectedTarget, signal },
      (tx, locked) => this.checkPolicyInTx(tx, locked, principal, expectedTarget, modPermission),
    );
    if (!outcome.granted) throw new PlayerReadError(this.mapReservationDenial(outcome.reason));
    const lease: RconReservation = outcome.reservation;

    const beforeStart = async (): Promise<void> => {
      try {
        await this.admission.confirmBeforeStart(lease, (tx, locked) =>
          this.checkPolicyInTx(tx, locked, principal, expectedTarget, modPermission),
        );
      } catch (error) {
        if (error instanceof PlayerReadError) throw error;
        if (error instanceof RconStartConfirmationError) {
          throw new PlayerReadError(
            error.reason === 'target_missing' ? 'not_found' : 'unavailable',
          );
        }
        if (error instanceof RconTargetBusyError) throw new PlayerReadError('busy');
        throw new PlayerReadError('unavailable');
      }
      // Fresh player evidence immediately before start: any missing proof or
      // drift in run/artifact/config/mode/revision denies before handoff.
      const fresh = await this.inspectProof(expectedTarget, kind, signal);
      if (!fresh.ok) throw new PlayerReadError(this.mapProofFailure(fresh.reason));
      this.assertBoundProof(fresh.proof, expectedTarget, kind);
      this.assertApprovedEvidence(fresh.proof, kind);
      if (!this.sameBoundProof(proof, fresh.proof)) throw new PlayerReadError('target_changed');
      try {
        this.admission.handoff(lease);
      } catch {
        throw new PlayerReadError('unavailable');
      }
    };

    const assertStartAllowed = (): void => {
      try {
        this.admission.assertStartAllowed(lease, principal.accessExpiresAtEpochMs);
      } catch (error) {
        if (error instanceof RconStartDeniedError) {
          throw new ConsoleStartGateError(error.reason);
        }
        throw new ConsoleStartGateError('unavailable');
      }
    };

    const abortController = new AbortController();
    const onLeaseAbort = (): void => {
      if (!abortController.signal.aborted) abortController.abort(lease.signal.reason);
    };
    if (lease.signal.aborted) {
      onLeaseAbort();
    } else {
      lease.signal.addEventListener('abort', onLeaseAbort, { once: true });
    }
    const deadline = setTimeout(() => abortController.abort(), RCON_TRANSPORT_BUDGET_MS);

    const transportOptions: PlayerReadTransportOptions = {
      signal: abortController.signal,
      beforeStart,
      assertStartAllowed,
      ticket: lease,
      expectedRunIdentity: proof.runIdentity,
    };
    let transportResult: PlayerReadTransportResult;
    try {
      transportResult = await this.docker.executePlayerRead(target, operation, transportOptions);
    } catch (error) {
      if (!this.admission.cancelUnused(lease)) {
        this.admission.finish(lease);
      }
      if (error instanceof PlayerReadError) throw error;
      if (error instanceof ConsoleStartGateError) {
        throw new PlayerReadError(this.mapStartGate(error.reason));
      }
      throw new PlayerReadError('unavailable');
    } finally {
      clearTimeout(deadline);
      lease.signal.removeEventListener('abort', onLeaseAbort);
    }

    try {
      const withheld = await this.recheckAfterReply(
        principal,
        expectedTarget,
        kind,
        proof,
        modPermission,
        signal,
      );
      if (withheld !== null) throw new PlayerReadError(withheld);
      if (transportResult.ok) return transportResult.snapshot;
      throw new PlayerReadError(this.mapTransportFailure(transportResult.failure));
    } finally {
      this.admission.finish(lease, transportResult.receipt);
    }
  }

  private modPermissionFor(kind: PlayerReadKind): ModPermission | null {
    // Roster uses the forward-only read grant; whitelist stays ADMIN-only in B1
    // until the WHITELIST_MANAGEMENT inventory/sign-off gate passes.
    return kind === 'roster.list' ? 'SERVER_PLAYER_ROSTER_READ' : null;
  }

  private async loadPolicy(
    principal: PlayerReadCaller,
    serverId: string,
    modPermission: ModPermission | null,
  ): Promise<Readonly<{ target: ServerTargetTuple | null }>> {
    let snapshot: CallerPolicySnapshot;
    try {
      snapshot = await queryCallerPolicySnapshot(this.db, {
        userId: principal.userId,
        serverId,
        modPermission,
      });
    } catch {
      throw new PlayerReadError('unavailable');
    }
    if (isCallerCredentialExpired(principal.accessExpiresAtEpochMs)) {
      throw new PlayerReadError('session_expired');
    }
    if (snapshot.kind === 'not_found') throw new PlayerReadError('not_found');
    if (snapshot.kind === 'forbidden') throw new PlayerReadError('forbidden');
    return { target: snapshot.target };
  }

  private async checkPolicyInTx(
    tx: FenceTx,
    locked: Server,
    principal: PlayerReadCaller,
    expectedTarget: ServerTargetTuple,
    modPermission: ModPermission | null,
  ): Promise<void> {
    if (isCallerCredentialExpired(principal.accessExpiresAtEpochMs)) {
      throw new PlayerReadError('session_expired');
    }
    let snapshot: CallerPolicySnapshot;
    try {
      snapshot = await queryCallerPolicySnapshot(tx, {
        userId: principal.userId,
        serverId: expectedTarget.id,
        modPermission,
      });
    } catch {
      throw new PlayerReadError('unavailable');
    }
    if (snapshot.kind === 'not_found') throw new PlayerReadError('not_found');
    if (isCallerCredentialExpired(principal.accessExpiresAtEpochMs)) {
      throw new PlayerReadError('session_expired');
    }
    if (snapshot.kind === 'forbidden') throw new PlayerReadError('forbidden');
    const lockedTuple = buildServerTargetTuple(locked);
    const snapshotTuple = snapshot.target;
    if (
      lockedTuple === null ||
      snapshotTuple === null ||
      !sameServerTargetTuple(lockedTuple, expectedTarget) ||
      !sameServerTargetTuple(snapshotTuple, expectedTarget) ||
      locked.containerId !== expectedTarget.containerId ||
      snapshot.server.containerId !== expectedTarget.containerId
    ) {
      throw new PlayerReadError('target_changed');
    }
  }

  private async recheckAfterReply(
    principal: PlayerReadCaller,
    expectedTarget: ServerTargetTuple,
    kind: PlayerReadKind,
    bound: BoundReadProof,
    modPermission: ModPermission | null,
    signal: AbortSignal,
  ): Promise<PlayerReadErrorReason | null> {
    let snapshot: CallerPolicySnapshot;
    try {
      snapshot = await queryCallerPolicySnapshot(this.db, {
        userId: principal.userId,
        serverId: expectedTarget.id,
        modPermission,
      });
    } catch {
      return 'unavailable';
    }
    if (snapshot.kind === 'not_found') return 'not_found';
    if (isCallerCredentialExpired(principal.accessExpiresAtEpochMs)) return 'session_expired';
    if (snapshot.kind === 'forbidden') return 'forbidden';
    const actual = snapshot.target;
    if (
      actual === null ||
      !sameServerTargetTuple(actual, expectedTarget) ||
      snapshot.server.containerId !== expectedTarget.containerId
    ) {
      return 'target_changed';
    }
    const fresh = await this.inspectProof(expectedTarget, kind, signal);
    if (!fresh.ok) return this.mapProofFailure(fresh.reason);
    if (!this.bindBoundProof(fresh.proof, expectedTarget, kind)) return 'target_changed';
    if (
      !isVerifiedCapabilityLevel(
        matchApprovedEvidence(fresh.proof.profile, kind, this.approvedEvidence),
      )
    ) {
      return 'unsupported';
    }
    if (!this.sameBoundProof(bound, fresh.proof)) return 'target_changed';
    return null;
  }

  private async inspectProof(
    expectedTarget: ServerTargetTuple,
    kind: PlayerReadKind,
    signal: AbortSignal,
  ): Promise<PlayerReadProofResult> {
    if (signal.aborted) return { ok: false, reason: 'unavailable' };
    let result: PlayerReadProofResult;
    try {
      result = await this.proofSource.inspect(expectedTarget, kind, signal);
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
    if (result === null || result === undefined) return { ok: false, reason: 'unavailable' };
    if (!result.ok) {
      return {
        ok: false,
        reason:
          result.reason === 'target_changed' || result.reason === 'unsupported'
            ? result.reason
            : 'unavailable',
      };
    }
    return result;
  }

  private assertBoundProof(
    proof: BoundReadProof,
    expectedTarget: ServerTargetTuple,
    kind: PlayerReadKind,
  ): void {
    if (!this.bindBoundProof(proof, expectedTarget, kind)) {
      throw new PlayerReadError('target_changed');
    }
  }

  private assertApprovedEvidence(proof: BoundReadProof, kind: PlayerReadKind): void {
    const level = matchApprovedEvidence(proof.profile, kind, this.approvedEvidence);
    if (!isVerifiedCapabilityLevel(level)) throw new PlayerReadError('unsupported');
  }

  /**
   * Exact run/container/artifact/mode/revision binding. Missing, overridden or
   * DB-inconsistent proof never admits; the DB tuple is never substituted for
   * the trusted proof values.
   */
  private bindBoundProof(
    proof: BoundReadProof,
    expectedTarget: ServerTargetTuple,
    kind: PlayerReadKind,
  ): boolean {
    if (proof === null || proof === undefined) return false;
    if (proof.serverId !== expectedTarget.id) return false;
    if (proof.containerId !== expectedTarget.containerId) return false;
    if (proof.kind !== kind) return false;
    if (typeof proof.evidenceRevision !== 'string' || proof.evidenceRevision.length === 0) {
      return false;
    }
    if (typeof proof.runIdentity !== 'string') return false;
    if (parseDockerStartedAtUtcNanos(proof.runIdentity) !== proof.runIdentity) return false;
    const runtime = proof.runtime;
    if (runtime === null || runtime === undefined) return false;
    if (runtime.containerId !== proof.containerId) return false;
    if (runtime.serverLabel !== proof.serverId) return false;
    if (runtime.managedLabel !== 'true') return false;
    if (runtime.running !== true || runtime.paused !== false || runtime.restarting !== false) {
      return false;
    }
    if (runtime.startedAt !== proof.runIdentity) return false;
    if (
      runtime.dataMountKind !== 'bind' ||
      runtime.dataMountDestination !== '/data' ||
      runtime.dataMountMode !== 'rw'
    ) {
      return false;
    }
    if (proof.profile.provider !== proof.provider || proof.profile.version !== proof.version) {
      return false;
    }
    if (proof.provider !== expectedTarget.provider || proof.version !== expectedTarget.version) {
      return false;
    }
    if ((proof.profile.proof.mode === 'ONLINE') !== expectedTarget.onlineMode) return false;
    return true;
  }

  private sameBoundProof(left: BoundReadProof, right: BoundReadProof): boolean {
    if (left === null || right === null || left === undefined || right === undefined) return false;
    if (left.serverId !== right.serverId) return false;
    if (left.containerId !== right.containerId) return false;
    if (left.kind !== right.kind) return false;
    if (left.runIdentity !== right.runIdentity) return false;
    if (left.provider !== right.provider || left.version !== right.version) return false;
    if (left.evidenceRevision !== right.evidenceRevision) return false;
    if (!sameRuntimeTargetTuple(left.runtime, right.runtime)) return false;
    return sameProviderRuntimeProof(left.profile.proof, right.profile.proof);
  }

  private mapProofFailure(reason: PlayerReadProofFailureReason): PlayerReadErrorReason {
    if (reason === 'unsupported') return 'unsupported';
    if (reason === 'target_changed') return 'target_changed';
    return 'unavailable';
  }

  private mapReservationDenial(reason: RconReservationDenialReason): PlayerReadErrorReason {
    switch (reason) {
      case 'busy':
        return 'busy';
      case 'capacity':
        return 'capacity';
      case 'target_unavailable':
        return 'target_unavailable';
      default:
        return 'unavailable';
    }
  }

  private mapStartGate(
    reason: 'stale_authorization' | 'session_expired' | 'unavailable',
  ): PlayerReadErrorReason {
    if (reason === 'session_expired') return 'session_expired';
    return 'unavailable';
  }

  private mapTransportFailure(failure: PlayerReadTransportFailure): PlayerReadErrorReason {
    switch (failure.reason) {
      case 'target_changed':
        return 'target_changed';
      case 'timeout':
        return 'timeout';
      case 'malformed':
      case 'invalid_stream':
        return 'malformed';
      case 'unsupported':
        return 'unsupported';
      case 'session_expired':
        return 'session_expired';
      default:
        return 'unavailable';
    }
  }
}
