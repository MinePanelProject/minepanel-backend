/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConsoleStartGateError } from 'src/console/console.errors';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import type { ModPermission, Server } from 'src/db/schema';
import { DockerService } from 'src/docker/docker.service';
import {
  isRuntimeTargetTuple,
  parseDockerStartedAtUtcNanos,
  sameRuntimeTargetTuple,
} from 'src/docker/runtime-target-identity';
import {
  type CallerPolicyRequest,
  type CallerPolicySnapshot,
  isCallerCredentialExpired,
  queryCallerPolicySnapshot,
} from 'src/servers/caller-policy';
import {
  CLAIM_LOCK_TIMEOUT_MS,
  CLAIM_STATEMENT_TIMEOUT_MS,
  type FenceTx,
  setClaimLockBudget,
} from 'src/servers/lifecycle-fence';
import {
  RCON_ADMISSION_WALL_DEADLINE_MS,
  RCON_TRANSPORT_BUDGET_MS,
  RconAdmissionService,
  type RconReservation,
  type RconReservationDenialReason,
  type RconReservationOutcome,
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
  type ApprovedCapabilityRecord,
  freezeApprovedCapabilityEvidence,
  isVerifiedCapabilityLevel,
  matchApprovedEvidence,
  type ProviderRuntimeProof,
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

const CANONICAL_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SERVER_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/u;
const PROVIDER_RUNTIME_PROOF_KEYS = [
  'artifactIdentity',
  'runtimeIdentity',
  'configDigest',
  'mode',
  'provenance',
  'modifiedOrOverridden',
  'evidenceVersion',
] as const;
const PROVIDER_PROFILE_KEYS = ['provider', 'version', 'proof'] as const;
const BOUND_READ_PROOF_KEYS = [
  'serverId',
  'containerId',
  'kind',
  'runIdentity',
  'runtime',
  'provider',
  'version',
  'profile',
  'evidenceRevision',
] as const;

const isCanonicalUuid = (value: unknown): value is string =>
  typeof value === 'string' && CANONICAL_UUID_PATTERN.test(value);

const hasExactKeys = (value: unknown, keys: readonly string[]): boolean => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const actual = Object.keys(value);
  if (actual.length !== keys.length) return false;
  return keys.every((key) => Object.hasOwn(value, key));
};

const isClosedProviderRuntimeProof = (value: unknown): value is ProviderRuntimeProof => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  if (!hasExactKeys(value, PROVIDER_RUNTIME_PROOF_KEYS)) return false;
  const proof = value as Record<string, unknown>;
  return (
    proof.evidenceVersion === 1 &&
    typeof proof.artifactIdentity === 'string' &&
    proof.artifactIdentity.length > 0 &&
    typeof proof.runtimeIdentity === 'string' &&
    proof.runtimeIdentity.length > 0 &&
    typeof proof.configDigest === 'string' &&
    /^[0-9a-f]{64}$/u.test(proof.configDigest) &&
    (proof.mode === 'ONLINE' || proof.mode === 'OFFLINE') &&
    proof.provenance === 'MANAGED_CONTAINER' &&
    proof.modifiedOrOverridden === false
  );
};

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
    @Inject(PLAYER_READ_APPROVED_EVIDENCE)
    approvedEvidence: readonly ApprovedCapabilityRecord[],
  ) {
    this.approvedEvidence = freezeApprovedCapabilityEvidence(approvedEvidence);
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
    if (!isCanonicalUuid(principal.userId)) throw new PlayerReadError('session_expired');
    if (!isCanonicalUuid(serverId)) throw new PlayerReadError('not_found');

    // One monotonic invocation budget covers the initial policy read, initial
    // proof, reservation/confirmation, fresh pre-start proof, transport
    // (create/start/stream/exit), after-reply recheck and bounded settlement.
    const invocationDeadline = performance.now() + RCON_TRANSPORT_BUDGET_MS;
    const abortController = new AbortController();
    const signal = abortController.signal;
    const abortInvocation = (reason: string): void => {
      if (!signal.aborted) abortController.abort(reason);
    };
    const callerSignal = options?.signal;
    const onCallerAbort = (): void => abortInvocation(callerSignal?.reason ?? 'caller_aborted');
    if (callerSignal?.aborted === true) {
      abortInvocation(callerSignal.reason ?? 'caller_aborted');
    } else {
      callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    }
    const shutdownSignal = this.admission.shutdownSignal;
    const onShutdown = (): void => abortInvocation('shutdown');
    if (shutdownSignal.aborted) {
      abortInvocation('shutdown');
    } else {
      shutdownSignal.addEventListener('abort', onShutdown, { once: true });
    }
    const deadlineTimer = setTimeout(() => abortInvocation('deadline'), RCON_TRANSPORT_BUDGET_MS);
    deadlineTimer.unref();

    let lease: RconReservation | undefined;
    let leaseResolved = false;
    let handoffSucceeded = false;
    let onLeaseAbort: (() => void) | undefined;
    try {
      const snapshot = await this.loadPolicy(
        principal,
        serverId,
        modPermission,
        signal,
        invocationDeadline,
      );
      if (snapshot.target === null) throw new PlayerReadError('target_unavailable');
      const expectedTarget = snapshot.target;
      const expectedBindSource = this.expectedDataBindSource(expectedTarget.id);
      if (expectedBindSource === null) throw new PlayerReadError('unavailable');
      const target: PlayerReadTarget = Object.freeze({
        serverId: expectedTarget.id,
        localContainerId: expectedTarget.containerId,
      });

      try {
        this.admission.assertTargetEligible(serverId);
      } catch {
        throw new PlayerReadError('unavailable');
      }
      if (signal.aborted || this.admission.isShuttingDown) {
        throw new PlayerReadError('unavailable');
      }

      const bound = await this.inspectProof(expectedTarget, kind, signal, invocationDeadline);
      if (!bound.ok) throw new PlayerReadError(this.mapProofFailure(bound.reason));
      const proof = bound.proof;
      this.assertBoundProof(proof, expectedTarget, kind, expectedBindSource);
      this.assertApprovedEvidence(proof, kind);
      if (signal.aborted) throw new PlayerReadError('unavailable');

      let outcome: RconReservationOutcome;
      try {
        outcome = await this.raceSignal(
          this.admission.reserve(
            { lane: 'playerRead', serverId, expectedTarget, signal },
            (tx, locked) =>
              this.checkPolicyInTx(tx, locked, principal, expectedTarget, modPermission),
          ),
          signal,
          (late) => {
            if (late.granted) this.admission.cancelUnused(late.reservation);
          },
        );
      } catch (error) {
        if (error instanceof PlayerReadError) throw error;
        throw new PlayerReadError('unavailable');
      }
      if (!outcome.granted) throw new PlayerReadError(this.mapReservationDenial(outcome.reason));
      lease = outcome.reservation;
      const activeLease = lease;
      onLeaseAbort = (): void =>
        abortInvocation(activeLease.signal.reason ?? 'reservation_aborted');
      if (activeLease.signal.aborted) {
        onLeaseAbort();
      } else {
        activeLease.signal.addEventListener('abort', onLeaseAbort, { once: true });
      }
      if (signal.aborted || this.admission.isShuttingDown) {
        this.admission.cancelUnused(activeLease);
        leaseResolved = true;
        throw new PlayerReadError('unavailable');
      }

      const beforeStart = async (): Promise<void> => {
        if (signal.aborted) throw new PlayerReadError('unavailable');
        try {
          await this.raceSignal(
            this.admission.confirmBeforeStart(activeLease, (tx, locked) =>
              this.checkPolicyInTx(tx, locked, principal, expectedTarget, modPermission),
            ),
            signal,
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
        if (signal.aborted) throw new PlayerReadError('unavailable');
        // Fresh player evidence immediately before start: any missing proof or
        // drift in run/artifact/config/mode/revision denies before handoff.
        const fresh = await this.inspectProof(expectedTarget, kind, signal, invocationDeadline);
        if (!fresh.ok) throw new PlayerReadError(this.mapProofFailure(fresh.reason));
        this.assertBoundProof(fresh.proof, expectedTarget, kind, expectedBindSource);
        this.assertApprovedEvidence(fresh.proof, kind);
        if (!this.sameBoundProof(proof, fresh.proof)) {
          throw new PlayerReadError('target_changed');
        }
        if (signal.aborted) throw new PlayerReadError('unavailable');
        try {
          this.admission.handoff(activeLease);
          handoffSucceeded = true;
        } catch {
          throw new PlayerReadError('unavailable');
        }
      };

      const assertStartAllowed = (): void => {
        try {
          this.admission.assertStartAllowed(activeLease, principal.accessExpiresAtEpochMs);
        } catch (error) {
          if (error instanceof RconStartDeniedError) {
            throw new ConsoleStartGateError(error.reason);
          }
          throw new ConsoleStartGateError('unavailable');
        }
      };

      const transportOptions: PlayerReadTransportOptions = {
        signal,
        beforeStart,
        assertStartAllowed,
        ticket: activeLease,
        expectedRunIdentity: proof.runIdentity,
      };
      let transportResult: PlayerReadTransportResult;
      try {
        transportResult = await this.raceSignal(
          this.docker.executePlayerRead(target, operation, transportOptions),
          signal,
          (late) => {
            if (late !== undefined) this.admission.finish(activeLease, late.receipt);
          },
        );
      } catch (error) {
        if (!this.admission.cancelUnused(activeLease)) {
          this.admission.finish(activeLease);
        }
        leaseResolved = true;
        if (error instanceof PlayerReadError) throw error;
        if (error instanceof ConsoleStartGateError) {
          throw new PlayerReadError(this.mapStartGate(error.reason));
        }
        throw new PlayerReadError('unavailable');
      }

      try {
        const withheld = await this.recheckAfterReply(
          principal,
          expectedTarget,
          kind,
          proof,
          modPermission,
          signal,
          invocationDeadline,
          expectedBindSource,
        );
        if (withheld !== null) throw new PlayerReadError(withheld);
        if (transportResult.ok) return transportResult.snapshot;
        throw new PlayerReadError(this.mapTransportFailure(transportResult.failure));
      } finally {
        this.admission.finish(activeLease, transportResult.receipt);
        leaseResolved = true;
      }
    } finally {
      if (lease !== undefined && !leaseResolved) {
        if (handoffSucceeded) {
          this.admission.finish(lease);
        } else {
          this.admission.cancelUnused(lease);
        }
      }
      if (lease !== undefined && onLeaseAbort !== undefined) {
        lease.signal.removeEventListener('abort', onLeaseAbort);
      }
      clearTimeout(deadlineTimer);
      shutdownSignal.removeEventListener('abort', onShutdown);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }

  private modPermissionFor(kind: PlayerReadKind): ModPermission | null {
    // Roster uses the forward-only read grant; whitelist stays ADMIN-only in B1
    // until the WHITELIST_MANAGEMENT inventory/sign-off gate passes.
    return kind === 'roster.list' ? 'SERVER_PLAYER_ROSTER_READ' : null;
  }

  private expectedDataBindSource(serverId: string): string | null {
    if (!SERVER_ID_PATTERN.test(serverId)) return null;
    const rawMcDataPath = this.configService.get<string>('MC_DATA_PATH', '/mc-data');
    if (typeof rawMcDataPath !== 'string' || rawMcDataPath !== rawMcDataPath.trim()) return null;
    const mcDataPath = rawMcDataPath.trim();
    if (mcDataPath.length === 0 || !path.isAbsolute(mcDataPath)) return null;
    if (mcDataPath.split(/[\\/]+/u).some((segment) => segment === '.' || segment === '..')) {
      return null;
    }
    const rawBindSource = this.configService.get<string>('MC_DATA_BIND_SOURCE', mcDataPath);
    if (typeof rawBindSource !== 'string' || rawBindSource !== rawBindSource.trim()) return null;
    const bindSource = rawBindSource.trim();
    if (bindSource.length === 0) return null;
    if (bindSource.split(/[\\/]+/u).some((segment) => segment === '.' || segment === '..')) {
      return null;
    }
    return `${bindSource.replace(/[\\/]+$/u, '')}/${serverId}`;
  }

  private async queryPolicyBounded(
    request: CallerPolicyRequest,
    signal: AbortSignal,
    invocationDeadline: number,
  ): Promise<CallerPolicySnapshot> {
    const remaining = Math.floor(
      Math.min(invocationDeadline - performance.now(), RCON_ADMISSION_WALL_DEADLINE_MS),
    );
    if (signal.aborted || remaining <= 0) throw new PlayerReadError('unavailable');
    const localController = new AbortController();
    const onAbort = (): void => {
      if (!localController.signal.aborted) localController.abort('aborted');
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      if (!localController.signal.aborted) localController.abort('policy_deadline');
    }, remaining);
    timer.unref();
    try {
      const lockTimeoutMs = Math.max(1, Math.min(CLAIM_LOCK_TIMEOUT_MS, remaining));
      const statementTimeoutMs = Math.max(1, Math.min(CLAIM_STATEMENT_TIMEOUT_MS, remaining));
      const query = this.db.transaction(async (tx) => {
        await setClaimLockBudget(tx, lockTimeoutMs, statementTimeoutMs);
        return queryCallerPolicySnapshot(tx, request);
      });
      try {
        return await this.raceSignal(query, localController.signal);
      } catch (error) {
        if (error instanceof PlayerReadError) throw error;
        throw new PlayerReadError('unavailable');
      }
    } catch (error) {
      if (error instanceof PlayerReadError) throw error;
      throw new PlayerReadError('unavailable');
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  private raceSignal<T>(
    operation: Promise<T>,
    signal: AbortSignal,
    onLate?: (value: T) => void,
  ): Promise<T> {
    const handleLate = (value: T): void => {
      if (onLate === undefined) return;
      try {
        onLate(value);
      } catch {
        // Late settlement cleanup is already fail-closed.
      }
    };
    if (signal.aborted) {
      void operation.then(handleLate, () => undefined);
      return Promise.reject(new PlayerReadError('unavailable'));
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        void operation.then(handleLate, () => undefined);
        reject(new PlayerReadError('unavailable'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      operation.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }

  private async loadPolicy(
    principal: PlayerReadCaller,
    serverId: string,
    modPermission: ModPermission | null,
    signal: AbortSignal,
    invocationDeadline: number,
  ): Promise<Readonly<{ target: ServerTargetTuple | null }>> {
    let snapshot: CallerPolicySnapshot;
    try {
      snapshot = await this.queryPolicyBounded(
        { userId: principal.userId, serverId, modPermission },
        signal,
        invocationDeadline,
      );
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
    invocationDeadline: number,
    expectedBindSource: string,
  ): Promise<PlayerReadErrorReason | null> {
    let snapshot: CallerPolicySnapshot;
    try {
      snapshot = await this.queryPolicyBounded(
        { userId: principal.userId, serverId: expectedTarget.id, modPermission },
        signal,
        invocationDeadline,
      );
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
    const fresh = await this.inspectProof(expectedTarget, kind, signal, invocationDeadline);
    if (!fresh.ok) return this.mapProofFailure(fresh.reason);
    if (!this.bindBoundProof(fresh.proof, expectedTarget, kind, expectedBindSource)) {
      return 'target_changed';
    }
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
    invocationDeadline: number,
  ): Promise<PlayerReadProofResult> {
    if (signal.aborted || performance.now() >= invocationDeadline) {
      return { ok: false, reason: 'unavailable' };
    }
    let operation: Promise<PlayerReadProofResult>;
    try {
      operation = Promise.resolve(this.proofSource.inspect(expectedTarget, kind, signal));
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
    let result: PlayerReadProofResult;
    try {
      result = await this.raceSignal(operation, signal);
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
    if (performance.now() >= invocationDeadline) return { ok: false, reason: 'unavailable' };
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
    expectedBindSource: string,
  ): void {
    if (!this.bindBoundProof(proof, expectedTarget, kind, expectedBindSource)) {
      throw new PlayerReadError('target_changed');
    }
  }

  private assertApprovedEvidence(proof: BoundReadProof, kind: PlayerReadKind): void {
    const level = matchApprovedEvidence(proof.profile, kind, this.approvedEvidence);
    if (!isVerifiedCapabilityLevel(level)) throw new PlayerReadError('unsupported');
  }

  /**
   * Exact closed run/container/artifact/config/mode/revision/bind-source
   * binding. Missing, extra, overridden or DB-inconsistent proof never admits;
   * the DB tuple is never substituted for the trusted proof values.
   */
  private bindBoundProof(
    proof: BoundReadProof,
    expectedTarget: ServerTargetTuple,
    kind: PlayerReadKind,
    expectedBindSource: string,
  ): boolean {
    if (proof === null || proof === undefined || typeof proof !== 'object') return false;
    if (!hasExactKeys(proof, BOUND_READ_PROOF_KEYS)) return false;
    if (proof.serverId !== expectedTarget.id) return false;
    if (proof.containerId !== expectedTarget.containerId) return false;
    if (proof.kind !== kind) return false;
    if (typeof proof.evidenceRevision !== 'string' || proof.evidenceRevision.length === 0) {
      return false;
    }
    if (typeof proof.runIdentity !== 'string') return false;
    if (parseDockerStartedAtUtcNanos(proof.runIdentity) !== proof.runIdentity) return false;
    const runtime = proof.runtime;
    if (!isRuntimeTargetTuple(runtime)) return false;
    if (runtime.containerId !== proof.containerId) return false;
    if (runtime.serverLabel !== proof.serverId) return false;
    if (runtime.startedAt !== proof.runIdentity) return false;
    if (runtime.dataMountSource !== expectedBindSource) return false;
    if (
      proof.profile === null ||
      proof.profile === undefined ||
      typeof proof.profile !== 'object'
    ) {
      return false;
    }
    if (!hasExactKeys(proof.profile, PROVIDER_PROFILE_KEYS)) return false;
    const profileProof = proof.profile.proof;
    if (!isClosedProviderRuntimeProof(profileProof)) return false;
    if (runtime.imageId !== profileProof.artifactIdentity) return false;
    if (runtime.effectiveConfigDigest !== profileProof.configDigest) return false;
    if (proof.profile.provider !== proof.provider || proof.profile.version !== proof.version) {
      return false;
    }
    if (proof.provider !== expectedTarget.provider || proof.version !== expectedTarget.version) {
      return false;
    }
    if ((profileProof.mode === 'ONLINE') !== expectedTarget.onlineMode) return false;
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
