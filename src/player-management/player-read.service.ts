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
  captureSealedEnrollment,
  findSealedEnrollmentHandlesForTarget,
  isSealedEnrollmentRegistryEmpty,
  readSealedEnrollment,
  SEALED_ENROLLMENT_REGISTRY,
  type SealedEnrollmentCapture,
  type SealedEnrollmentRegistry,
  validateSealedEnrollmentCapture,
} from './evidence/sealed-enrollment';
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
  type PlayerReadReleaseSink,
  type PlayerReadTarget,
  type PlayerReadTransportFailure,
  type PlayerReadTransportOptions,
  type PlayerReadTransportResult,
  preparePlayerReadResponse,
  resolvePlayerReadOperation,
} from './player-read.types';
import {
  computePortableProfileDigestV2,
  PLAYER_READ_PROFILE_SCHEMA_V2,
} from './player-read-profile';

export type PlayerReadDockerSeam = Pick<DockerService, 'executePlayerRead'>;

export type PlayerReadCaller = Readonly<{
  userId: string;
  /** Trusted AccessTokenPrincipal.exp epoch-ms; missing/expired fails closed. */
  accessExpiresAtEpochMs?: number;
}>;

export interface PlayerReadClock {
  readonly wallNow?: () => number;
  readonly monotonicNow?: () => number;
}

export type PlayerReadExecutionOptions = Readonly<{
  signal?: AbortSignal;
  /** Trusted synchronous sink invoked while the ticket is still held. */
  release: PlayerReadReleaseSink;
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
  'profileSchema',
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
  'profileRevision',
  'startupEnvelopeDigest',
  'enrollmentHandle',
  'enrollmentId',
  'enrollmentRevision',
  'enrollmentExpiresAtEpochMs',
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
    proof.evidenceVersion === 2 &&
    proof.profileSchema === PLAYER_READ_PROFILE_SCHEMA_V2 &&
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
  private readonly sealedRegistry: SealedEnrollmentRegistry;
  private readonly wallNow: () => number;
  private readonly monotonicNow: () => number;

  constructor(
    private readonly configService: ConfigService,
    @Inject(RconAdmissionService) private readonly admission: RconAdmissionService,
    @Inject(PLAYER_READ_PROOF_SOURCE) private readonly proofSource: PlayerReadProofSource,
    @Inject(DockerService) private readonly docker: PlayerReadDockerSeam,
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    @Inject(PLAYER_READ_APPROVED_EVIDENCE)
    approvedEvidence: readonly ApprovedCapabilityRecord[],
    sealedRegistry: SealedEnrollmentRegistry = SEALED_ENROLLMENT_REGISTRY,
    clock?: PlayerReadClock,
  ) {
    this.approvedEvidence = freezeApprovedCapabilityEvidence(approvedEvidence);
    this.sealedRegistry = sealedRegistry;
    this.wallNow = clock?.wallNow ?? (() => Date.now());
    this.monotonicNow = clock?.monotonicNow ?? (() => performance.now());
  }

  async executePlayerRead(
    principal: PlayerReadCaller,
    serverId: string,
    rawOperation: PlayerReadOperation,
    options: PlayerReadExecutionOptions,
  ): Promise<void> {
    // Boot-snapshot main flag before any DB/Docker work; the internal lane is
    // not reachable while the feature flag is off.
    if (!readPlayerManagementConfig(this.configService).enabled) {
      throw new PlayerReadError('flag_off');
    }
    const operation = resolvePlayerReadOperation(rawOperation);
    if (operation === null) throw new PlayerReadError('unsupported');
    const release = options?.release;
    if (typeof release !== 'function') throw new PlayerReadError('unavailable');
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

      // Capture the sealed enrollment once for the invocation after initial
      // policy/visibility: both trusted clocks freeze the monotonic expiry cut.
      const enrollmentSelection = this.selectSealedEnrollment(expectedTarget, kind);
      if (!enrollmentSelection.ok) throw new PlayerReadError(enrollmentSelection.reason);
      const captured = captureSealedEnrollment(
        this.sealedRegistry,
        enrollmentSelection.handle,
        kind,
        this.wallNow(),
        this.monotonicNow(),
      );
      if (!captured.ok) throw new PlayerReadError(captured.reason);
      const enrollment = captured.capture;

      let outcome: RconReservationOutcome;
      try {
        outcome = await this.raceSignal(
          this.admission.reserve(
            {
              lane: 'playerRead',
              serverId,
              expectedTarget,
              signal,
              sealedEnrollment: enrollment,
              sealedEnrollmentRegistry: this.sealedRegistry,
            },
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
      // Expiry after reservation but before any ExecCreate/quantity of work:
      // release the unused ticket and deny typed with zero Docker work.
      const postReserveEnrollment = validateSealedEnrollmentCapture(
        this.sealedRegistry,
        enrollment,
        this.wallNow(),
        this.monotonicNow(),
      );
      if (!postReserveEnrollment.ok) {
        this.admission.cancelUnused(activeLease);
        leaseResolved = true;
        throw new PlayerReadError(postReserveEnrollment.reason);
      }
      // First fresh live proof under the reserved ticket and before any Docker
      // work (ExecCreate): failure/expiry releases the unused ticket with zero
      // Docker execution. Total proofs per invocation stay three: this
      // under-ticket proof, the fresh pre-start proof and the post-reply proof.
      const bound = await this.inspectProof(expectedTarget, kind, signal, invocationDeadline);
      if (!bound.ok) throw new PlayerReadError(this.mapProofFailure(bound.reason));
      const proof = bound.proof;
      this.assertBoundProof(proof, expectedTarget, kind, expectedBindSource, enrollment);
      this.assertApprovedEvidence(proof, kind, enrollment);
      if (signal.aborted) throw new PlayerReadError('unavailable');
      const underTicketEnrollment = validateSealedEnrollmentCapture(
        this.sealedRegistry,
        enrollment,
        this.wallNow(),
        this.monotonicNow(),
      );
      if (!underTicketEnrollment.ok) throw new PlayerReadError(underTicketEnrollment.reason);

      const beforeStart = async (): Promise<void> => {
        if (signal.aborted) throw new PlayerReadError('unavailable');
        // Fresh player evidence first, outside the policy-age window: any
        // missing proof or drift in run/artifact/config/mode/revision/
        // enrollment denies before confirmation and handoff.
        const fresh = await this.inspectProof(expectedTarget, kind, signal, invocationDeadline);
        if (!fresh.ok) throw new PlayerReadError(this.mapProofFailure(fresh.reason));
        this.assertBoundProof(fresh.proof, expectedTarget, kind, expectedBindSource, enrollment);
        this.assertApprovedEvidence(fresh.proof, kind, enrollment);
        if (!this.sameBoundProof(proof, fresh.proof)) {
          throw new PlayerReadError(
            this.enrollmentFieldsMatch(proof, fresh.proof)
              ? 'target_changed'
              : 'enrollment_mismatch',
          );
        }
        const freshEnrollment = validateSealedEnrollmentCapture(
          this.sealedRegistry,
          enrollment,
          this.wallNow(),
          this.monotonicNow(),
        );
        if (!freshEnrollment.ok) throw new PlayerReadError(freshEnrollment.reason);
        if (signal.aborted) throw new PlayerReadError('unavailable');
        // Ordered policy/commit confirmation runs after the pre-start proof so
        // the final policy-age window excludes proof latency and includes only
        // the confirmation ACK and the final runtime inspect.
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
            throw new PlayerReadError(this.mapConfirmationFailure(error.reason));
          }
          if (error instanceof RconTargetBusyError) throw new PlayerReadError('busy');
          throw new PlayerReadError('unavailable');
        }
        if (signal.aborted) throw new PlayerReadError('unavailable');
        const confirmEnrollment = validateSealedEnrollmentCapture(
          this.sealedRegistry,
          enrollment,
          this.wallNow(),
          this.monotonicNow(),
        );
        if (!confirmEnrollment.ok) throw new PlayerReadError(confirmEnrollment.reason);
        try {
          this.admission.handoff(activeLease);
          handoffSucceeded = true;
        } catch {
          throw new PlayerReadError('unavailable');
        }
      };

      const assertStartAllowed = (): void => {
        const localEnrollment = validateSealedEnrollmentCapture(
          this.sealedRegistry,
          enrollment,
          this.wallNow(),
          this.monotonicNow(),
        );
        if (!localEnrollment.ok) throw new ConsoleStartGateError(localEnrollment.reason);
        try {
          this.admission.assertStartAllowed(
            activeLease,
            principal.accessExpiresAtEpochMs,
            enrollment,
          );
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
        const prepared = transportResult.ok
          ? preparePlayerReadResponse(transportResult.snapshot)
          : null;
        const withheld = await this.recheckAfterReply(
          principal,
          expectedTarget,
          kind,
          proof,
          enrollment,
          modPermission,
          signal,
          invocationDeadline,
          expectedBindSource,
        );
        if (withheld !== null) throw new PlayerReadError(withheld);
        if (!transportResult.ok) {
          throw new PlayerReadError(this.mapTransportFailure(transportResult.failure));
        }
        if (prepared === null) throw new PlayerReadError('malformed');
        // Final same-capture enrollment expiry/revision and trusted-clock check
        // in the same synchronous stack immediately before the release sink is
        // invoked while the ticket is still held. No await separates the check
        // from the synchronous sink call.
        const finalEnrollment = validateSealedEnrollmentCapture(
          this.sealedRegistry,
          enrollment,
          this.wallNow(),
          this.monotonicNow(),
        );
        if (!finalEnrollment.ok) throw new PlayerReadError(finalEnrollment.reason);
        try {
          release(prepared);
        } catch {
          throw new PlayerReadError('unavailable');
        }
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
    enrollment: SealedEnrollmentCapture,
    modPermission: ModPermission | null,
    signal: AbortSignal,
    invocationDeadline: number,
    expectedBindSource: string,
  ): Promise<PlayerReadErrorReason | null> {
    const enrollmentAtStart = validateSealedEnrollmentCapture(
      this.sealedRegistry,
      enrollment,
      this.wallNow(),
      this.monotonicNow(),
    );
    if (!enrollmentAtStart.ok) return enrollmentAtStart.reason;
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
    const enrollmentMid = validateSealedEnrollmentCapture(
      this.sealedRegistry,
      enrollment,
      this.wallNow(),
      this.monotonicNow(),
    );
    if (!enrollmentMid.ok) return enrollmentMid.reason;
    const fresh = await this.inspectProof(expectedTarget, kind, signal, invocationDeadline);
    if (!fresh.ok) return this.mapProofFailure(fresh.reason);
    const boundReason = this.bindBoundProofReason(
      fresh.proof,
      expectedTarget,
      kind,
      expectedBindSource,
      enrollment,
    );
    if (boundReason !== null) return boundReason;
    if (
      !isVerifiedCapabilityLevel(
        matchApprovedEvidence(fresh.proof.profile, kind, this.approvedEvidence),
      )
    ) {
      return 'unsupported';
    }
    if (!this.sameBoundProof(bound, fresh.proof)) {
      return this.enrollmentFieldsMatch(bound, fresh.proof)
        ? 'target_changed'
        : 'enrollment_mismatch';
    }
    const enrollmentAtEnd = validateSealedEnrollmentCapture(
      this.sealedRegistry,
      enrollment,
      this.wallNow(),
      this.monotonicNow(),
    );
    if (!enrollmentAtEnd.ok) return enrollmentAtEnd.reason;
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
          result.reason === 'target_changed' ||
          result.reason === 'unsupported' ||
          result.reason === 'enrollment_expired' ||
          result.reason === 'enrollment_mismatch' ||
          result.reason === 'enrollment_clock_untrusted'
            ? result.reason
            : 'unavailable',
      };
    }
    return result;
  }

  private selectSealedEnrollment(
    expectedTarget: ServerTargetTuple,
    kind: PlayerReadKind,
  ):
    | Readonly<{ ok: true; handle: BoundReadProof['enrollmentHandle'] }>
    | Readonly<{ ok: false; reason: PlayerReadErrorReason }> {
    const handles = findSealedEnrollmentHandlesForTarget(this.sealedRegistry, {
      serverId: expectedTarget.id,
      containerId: expectedTarget.containerId,
      kind,
      provider: expectedTarget.provider,
      gameVersion: expectedTarget.version,
      onlineMode: expectedTarget.onlineMode,
    });
    if (handles.length !== 1) return { ok: false, reason: 'unsupported' };
    const handle = handles[0];
    if (handle === undefined) return { ok: false, reason: 'unsupported' };
    return { ok: true, handle };
  }

  private assertBoundProof(
    proof: BoundReadProof,
    expectedTarget: ServerTargetTuple,
    kind: PlayerReadKind,
    expectedBindSource: string,
    enrollment: SealedEnrollmentCapture,
  ): void {
    const reason = this.bindBoundProofReason(
      proof,
      expectedTarget,
      kind,
      expectedBindSource,
      enrollment,
    );
    if (reason !== null) throw new PlayerReadError(reason);
  }

  private assertApprovedEvidence(
    proof: BoundReadProof,
    kind: PlayerReadKind,
    enrollment: SealedEnrollmentCapture,
  ): void {
    const level = matchApprovedEvidence(proof.profile, kind, this.approvedEvidence);
    if (!isVerifiedCapabilityLevel(level)) throw new PlayerReadError('unsupported');
    if (proof.profile.proof.configDigest !== enrollment.profileConfigDigest) {
      throw new PlayerReadError('enrollment_mismatch');
    }
  }

  /**
   * Exact closed run/container/artifact/config/mode/revision/bind-source and
   * sealed-enrollment binding. Missing, extra, overridden, mixed-record or
   * DB-inconsistent proof never admits; the DB tuple is never substituted for
   * trusted proof values. Runtime effective config digest is compared against
   * the sealed enrollment while the portable v2 profile digest is compared
   * against the enrollment and the independently approved portable record.
   */
  private bindBoundProofReason(
    proof: BoundReadProof,
    expectedTarget: ServerTargetTuple,
    kind: PlayerReadKind,
    expectedBindSource: string,
    enrollment: SealedEnrollmentCapture,
  ): PlayerReadErrorReason | null {
    if (proof === null || proof === undefined || typeof proof !== 'object') {
      return 'target_changed';
    }
    if (!hasExactKeys(proof, BOUND_READ_PROOF_KEYS)) return 'target_changed';
    if (proof.serverId !== expectedTarget.id) return 'target_changed';
    if (proof.containerId !== expectedTarget.containerId) return 'target_changed';
    if (proof.kind !== kind) return 'target_changed';
    if (typeof proof.evidenceRevision !== 'string' || proof.evidenceRevision.length === 0) {
      return 'target_changed';
    }
    if (typeof proof.runIdentity !== 'string') return 'target_changed';
    if (parseDockerStartedAtUtcNanos(proof.runIdentity) !== proof.runIdentity) {
      return 'target_changed';
    }
    const runtime = proof.runtime;
    if (!isRuntimeTargetTuple(runtime)) return 'target_changed';
    if (runtime.containerId !== proof.containerId) return 'target_changed';
    if (runtime.serverLabel !== proof.serverId) return 'target_changed';
    if (runtime.startedAt !== proof.runIdentity) return 'target_changed';
    if (runtime.dataMountSource !== expectedBindSource) return 'target_changed';
    if (
      proof.profile === null ||
      proof.profile === undefined ||
      typeof proof.profile !== 'object'
    ) {
      return 'target_changed';
    }
    if (!hasExactKeys(proof.profile, PROVIDER_PROFILE_KEYS)) return 'target_changed';
    const profileProof = proof.profile.proof;
    if (!isClosedProviderRuntimeProof(profileProof)) return 'target_changed';
    if (runtime.imageId !== profileProof.artifactIdentity) return 'target_changed';
    if (proof.profile.provider !== proof.provider || proof.profile.version !== proof.version) {
      return 'target_changed';
    }
    if (proof.provider !== expectedTarget.provider || proof.version !== expectedTarget.version) {
      return 'target_changed';
    }
    if ((profileProof.mode === 'ONLINE') !== expectedTarget.onlineMode) {
      return 'target_changed';
    }
    const record = readSealedEnrollment(this.sealedRegistry, proof.enrollmentHandle);
    if (record === null) {
      return isSealedEnrollmentRegistryEmpty(this.sealedRegistry)
        ? 'unsupported'
        : 'enrollment_mismatch';
    }
    if (
      proof.enrollmentHandle !== enrollment.handle ||
      proof.enrollmentId !== enrollment.enrollmentId ||
      proof.enrollmentRevision !== enrollment.enrollmentRevision ||
      proof.enrollmentExpiresAtEpochMs !== enrollment.expiresAtEpochMs ||
      proof.profileRevision !== enrollment.profileRevision ||
      proof.startupEnvelopeDigest !== enrollment.startupEnvelopeDigest
    ) {
      return 'enrollment_mismatch';
    }
    if (
      proof.enrollmentId !== record.enrollmentId ||
      proof.enrollmentRevision !== record.enrollmentRevision ||
      proof.enrollmentExpiresAtEpochMs !== record.expiresAtEpochMs ||
      proof.profileRevision !== record.profileRevision ||
      proof.startupEnvelopeDigest !== record.startupEnvelopeDigest ||
      record.enrollmentId !== enrollment.enrollmentId ||
      record.enrollmentRevision !== enrollment.enrollmentRevision ||
      record.expiresAtEpochMs !== enrollment.expiresAtEpochMs
    ) {
      return 'enrollment_mismatch';
    }
    if (runtime.effectiveConfigDigest !== record.runtimeConfigDigest) return 'target_changed';
    const portableDigest = computePortableProfileDigestV2(record.portableProfile);
    if (
      portableDigest === null ||
      portableDigest !== record.profileConfigDigest ||
      profileProof.configDigest !== record.profileConfigDigest ||
      profileProof.configDigest !== enrollment.profileConfigDigest
    ) {
      return 'enrollment_mismatch';
    }
    if (profileProof.runtimeIdentity !== record.artifactRuntimeIdentity) {
      return 'enrollment_mismatch';
    }
    if (
      proof.serverId !== record.serverId ||
      proof.containerId !== record.containerId ||
      proof.runIdentity !== record.startedAt ||
      proof.provider !== record.provider ||
      proof.version !== record.gameVersion ||
      proof.kind !== enrollment.operation
    ) {
      return 'enrollment_mismatch';
    }
    const recordOperation = record.operations.find((entry) => entry.operation === kind);
    if (
      recordOperation === undefined ||
      recordOperation.evidenceRevision !== proof.evidenceRevision
    ) {
      return 'target_changed';
    }
    if (
      proof.evidenceRevision !== enrollment.evidenceRevision ||
      record.profileRevision !== enrollment.profileRevision
    ) {
      return 'target_changed';
    }
    return null;
  }

  private enrollmentFieldsMatch(left: BoundReadProof, right: BoundReadProof): boolean {
    return (
      left.enrollmentHandle === right.enrollmentHandle &&
      left.enrollmentId === right.enrollmentId &&
      left.enrollmentRevision === right.enrollmentRevision &&
      left.enrollmentExpiresAtEpochMs === right.enrollmentExpiresAtEpochMs &&
      left.profileRevision === right.profileRevision &&
      left.startupEnvelopeDigest === right.startupEnvelopeDigest
    );
  }

  private sameBoundProof(left: BoundReadProof, right: BoundReadProof): boolean {
    if (left === null || right === null || left === undefined || right === undefined) return false;
    if (left.serverId !== right.serverId) return false;
    if (left.containerId !== right.containerId) return false;
    if (left.kind !== right.kind) return false;
    if (left.runIdentity !== right.runIdentity) return false;
    if (left.provider !== right.provider || left.version !== right.version) return false;
    if (left.evidenceRevision !== right.evidenceRevision) return false;
    if (!this.enrollmentFieldsMatch(left, right)) return false;
    if (!sameRuntimeTargetTuple(left.runtime, right.runtime)) return false;
    return sameProviderRuntimeProof(left.profile.proof, right.profile.proof);
  }

  private mapProofFailure(reason: PlayerReadProofFailureReason): PlayerReadErrorReason {
    if (reason === 'unsupported') return 'unsupported';
    if (reason === 'target_changed') return 'target_changed';
    if (reason === 'enrollment_expired') return 'enrollment_expired';
    if (reason === 'enrollment_mismatch') return 'enrollment_mismatch';
    if (reason === 'enrollment_clock_untrusted') return 'enrollment_clock_untrusted';
    return 'unavailable';
  }

  private mapConfirmationFailure(
    reason:
      | 'target_missing'
      | 'invalid'
      | 'unavailable'
      | 'enrollment_expired'
      | 'enrollment_mismatch'
      | 'enrollment_clock_untrusted',
  ): PlayerReadErrorReason {
    if (reason === 'target_missing') return 'not_found';
    if (reason === 'enrollment_expired') return 'enrollment_expired';
    if (reason === 'enrollment_mismatch') return 'enrollment_mismatch';
    if (reason === 'enrollment_clock_untrusted') return 'enrollment_clock_untrusted';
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
      case 'enrollment_expired':
        return 'enrollment_expired';
      case 'enrollment_mismatch':
        return 'enrollment_mismatch';
      case 'enrollment_clock_untrusted':
        return 'enrollment_clock_untrusted';
      default:
        return 'unavailable';
    }
  }

  private mapStartGate(reason: string): PlayerReadErrorReason {
    if (reason === 'session_expired') return 'session_expired';
    if (reason === 'enrollment_expired') return 'enrollment_expired';
    if (reason === 'enrollment_mismatch') return 'enrollment_mismatch';
    if (reason === 'enrollment_clock_untrusted') return 'enrollment_clock_untrusted';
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
      case 'enrollment_expired':
        return 'enrollment_expired';
      case 'enrollment_mismatch':
        return 'enrollment_mismatch';
      case 'enrollment_clock_untrusted':
        return 'enrollment_clock_untrusted';
      default:
        return 'unavailable';
    }
  }
}
