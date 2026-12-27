/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions */
import { performance } from 'node:perf_hooks';
import { Inject, Injectable, Logger, type OnModuleDestroy, Optional } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import {
  ConsoleBusyError,
  ConsoleCapacityError,
  ConsoleRateLimitError,
  ConsoleStateUnavailableError,
} from 'src/console/console.errors';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { type Server, servers } from 'src/db/schema';
import {
  type SealedEnrollmentCapture,
  type SealedEnrollmentRegistry,
  sameSealedEnrollmentCapture,
  validateSealedEnrollmentCapture,
} from 'src/player-management/evidence/sealed-enrollment';
import { isCallerCredentialExpired } from './caller-policy';
import {
  type ExecutionReceipt,
  type ExecutionReceiptView,
  type ExecutionTicket,
  verifyExecutionReceipt,
} from './execution-receipt';
import {
  type FenceTx,
  hasActiveBackup,
  hasActiveExtensionOperation,
  hasActiveFileOperation,
  hasActiveRestore,
  lockLifecycle,
  setClaimLockBudget,
} from './lifecycle-fence';
import { PROCESS_OWNERSHIP, type ProcessOwnershipGuard } from './process-ownership';
import {
  buildServerTargetTuple,
  type ServerTargetTuple,
  sameServerTargetTuple,
  validateServerTargetTuple,
} from './target-identity';

export const RCON_TRANSPORT_BUDGET_MS = 10_000;
export const RCON_COOLDOWN_MS = 10_000;
export const RCON_USER_RATE_LIMIT = 6;
export const RCON_GLOBAL_RATE_LIMIT = 30;
export const RCON_RATE_WINDOW_MS = 60_000;
export const RCON_MAX_RATE_BUCKETS = 1024;
export const RCON_MAX_SLOTS = 4;
export const RCON_MAX_PLAYER_READ_SLOTS = 1;
export const RCON_MAX_TELEMETRY_SLOTS = 1;
export const RCON_ADMISSION_LOCK_TIMEOUT_MS = 250;
export const RCON_ADMISSION_STATEMENT_TIMEOUT_MS = 1_000;
export const RCON_ADMISSION_WALL_DEADLINE_MS = 2_000;
export const RCON_MAX_PENDING_ADMISSIONS = 8;

export const RCON_BOOT_BARRIER_MIN_MS = RCON_TRANSPORT_BUDGET_MS + RCON_COOLDOWN_MS;
export const RCON_START_POLICY_MAX_AGE_MS = 250;
// No larger tested drain bound exists yet; future shutdown/drain evidence may raise this floor.
export const RCON_TESTED_DRAIN_BOUND_MS = 0;
export const RCON_BOOT_BARRIER_MS = Math.max(RCON_BOOT_BARRIER_MIN_MS, RCON_TESTED_DRAIN_BOUND_MS);
export const RCON_SHUTDOWN_DRAIN_MS = Math.max(
  RCON_TRANSPORT_BUDGET_MS + RCON_COOLDOWN_MS,
  RCON_TESTED_DRAIN_BOUND_MS,
);

export const RCON_ADMISSION_OPTIONS = Symbol('RCON_ADMISSION_OPTIONS');

export interface RconAdmissionOptions {
  readonly now?: () => number;
  /** Trusted UTC wall clock for sealed-enrollment windows (test-injectable). */
  readonly wallNow?: () => number;
  readonly bootStartedAt?: number;
  readonly testedDrainBoundMs?: number;
  /** Bounded overrides (test-only); production defaults are the exported constants. */
  readonly lockTimeoutMs?: number;
  readonly statementTimeoutMs?: number;
  readonly wallDeadlineMs?: number;
  readonly maxPendingAdmissions?: number;
  /**
   * Legacy unordered slot installation is test-only and defaults to false, so
   * omitted options or a custom composition without the flag fail closed; only
   * explicit test modules pass true. Shipped lanes use `reserve`.
   */
  readonly allowLegacyUnorderedReserve?: boolean;
}

export type RconAdmissionLane = 'console' | 'playerRead' | 'telemetry';

export type RconReservationDenialReason =
  | 'busy'
  | 'capacity'
  | 'unavailable'
  | 'target_unavailable'
  | 'enrollment_expired'
  | 'enrollment_mismatch'
  | 'enrollment_clock_untrusted';

export interface RconReservationRequest {
  readonly lane: RconAdmissionLane;
  readonly serverId: string;
  readonly expectedTarget: ServerTargetTuple;
  readonly signal?: AbortSignal;
  /** Absolute monotonic deadline for the admitted transport. */
  readonly deadline?: number;
  /** Player-read only: validated sealed enrollment capture with expiry cut. */
  readonly sealedEnrollment?: SealedEnrollmentCapture;
  /** Player-read only: the application registry that minted the capture. */
  readonly sealedEnrollmentRegistry?: SealedEnrollmentRegistry;
}

export type RconPolicyRecheck = (tx: FenceTx, lockedServer: Server) => Promise<void>;

export interface RconReservation extends ExecutionTicket {
  readonly lane: RconAdmissionLane;
  readonly serverId: string;
  readonly generation: number;
  readonly ownerEpoch: number | null;
  readonly deadline: number;
  readonly signal: AbortSignal;
  cancelUnused(): boolean;
  finish(receipt?: ExecutionReceipt): void;
}

export type RconReservationOutcome =
  | { readonly granted: true; readonly reservation: RconReservation }
  | { readonly granted: false; readonly reason: RconReservationDenialReason };

export type RconStateUnavailableReason = 'boot' | 'shutdown' | 'ownership';

/** Conflicting claim saw a local lane/cooldown/drain reservation for the target. */
export class RconTargetBusyError extends Error {
  constructor() {
    super('Target has an active RCON reservation');
    this.name = 'RconTargetBusyError';
  }
}

/** The test-only unordered slot API was reached through production wiring. */
export class RconUnorderedReserveDisabledError extends Error {
  constructor() {
    super('Unordered reserveSlot is disabled in shipped wiring');
    this.name = 'RconUnorderedReserveDisabledError';
  }
}

/** Conflicting claim or admission is barred by boot barrier, shutdown or ownership loss. */
export class RconStateUnavailableError extends Error {
  constructor(readonly reason: RconStateUnavailableReason) {
    super(`RCON admission unavailable: ${reason}`);
    this.name = 'RconStateUnavailableError';
  }
}

export type RconHandoffFailure = 'invalid' | 'duplicate' | 'expired';

/** Single-use ticket handoff was invalid, duplicated or already expired. */
export class RconHandoffError extends Error {
  constructor(readonly reason: RconHandoffFailure) {
    super(`RCON handoff rejected: ${reason}`);
    this.name = 'RconHandoffError';
  }
}

export type RconStartConfirmationFailure =
  | 'target_missing'
  | 'invalid'
  | 'unavailable'
  | 'enrollment_expired'
  | 'enrollment_mismatch'
  | 'enrollment_clock_untrusted';

/** Foreground start confirmation did not produce an acknowledged commit. */
export class RconStartConfirmationError extends Error {
  constructor(readonly reason: RconStartConfirmationFailure) {
    super(`RCON start confirmation failed: ${reason}`);
    this.name = 'RconStartConfirmationError';
  }
}

export type RconStartDeniedReason =
  | 'stale_authorization'
  | 'session_expired'
  | 'unavailable'
  | 'enrollment_expired'
  | 'enrollment_mismatch'
  | 'enrollment_clock_untrusted';

/** Synchronous start-edge denial before transport invokes exec.start. */
export class RconStartDeniedError extends Error {
  constructor(readonly reason: RconStartDeniedReason) {
    super(`RCON start denied: ${reason}`);
    this.name = 'RconStartDeniedError';
  }
}

class ReservationDenial extends Error {
  constructor(readonly reason: RconReservationDenialReason) {
    super(`reservation denied: ${reason}`);
    this.name = 'ReservationDenial';
  }
}

class PolicyRejection extends Error {
  constructor(readonly causeError: unknown) {
    super('reservation policy rejected');
    this.name = 'PolicyRejection';
  }
}

interface RateBucket {
  windowStartedAt: number;
  count: number;
}

type SlotState = 'PROVISIONAL' | 'GRANTED' | 'HANDED_OFF' | 'DRAIN_HOLD' | 'RELEASED';
type HandoffState = 'UNUSED' | 'HANDED_OFF' | 'INVALIDATED';

interface SlotRecord {
  readonly recordId: number;
  readonly serverId: string;
  readonly lane: RconAdmissionLane;
  readonly generation: number;
  readonly ownerEpoch: number | null;
  ticket: RconReservation;
  released: boolean;
  provisional: boolean;
  state: SlotState;
  handoffState: HandoffState;
  handoffAt?: number;
  drainHeld: boolean;
  drainHoldStartedAt?: number;
  drainMinReleaseAt?: number;
  drainProvenAt?: number;
  lastReceiptSequence: number;
  runIdentity?: string | null;
  execId?: string | null;
  timer?: ReturnType<typeof setTimeout>;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  readonly controller: AbortController;
  deadline: number;
  confirming?: boolean;
  startConfirmation?: { readonly policyObservedAt: number };
  readEnrollment?: SealedEnrollmentCapture;
  readEnrollmentRegistry?: SealedEnrollmentRegistry;
}

interface ReservationInvocation {
  readonly generation: number;
  readonly serverId: string;
  readonly lane: RconAdmissionLane;
  readonly ownerEpoch: number | null;
  readonly deadline: number;
  readonly wallDeadline: number;
  readonly requestSignal?: AbortSignal;
  readonly readEnrollment?: SealedEnrollmentCapture;
  readonly readEnrollmentRegistry?: SealedEnrollmentRegistry;
  readonly controller: AbortController;
  revoked: boolean;
  callbackLive: boolean;
  callbackFinished: boolean;
  txSettled: boolean;
  semaphoreReleased: boolean;
  record?: SlotRecord;
}

export interface RconSlotReleaseOptions {
  cooldown: boolean;
}

export type ConsoleSlotReleaseOptions = RconSlotReleaseOptions;
export type RconSlotLease = RconReservation;
export type ConsoleSlotLease = RconReservation;

const sqlErrorCode = (error: unknown): string | undefined => {
  // Drizzle wraps driver errors in DrizzleQueryError with the pg error as
  // `cause`; the SQLSTATE (e.g. 55P03 lock_not_available) lives there.
  let current: unknown = error;
  for (let depth = 0; depth < 3; depth += 1) {
    if (typeof current !== 'object' || current === null) return undefined;
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
};

const boundedOption = (value: number | undefined, fallback: number, max: number): number => {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0 || value > max) return fallback;
  return value;
};

/**
 * Sole process-local RCON admission owner for console, playerRead and telemetry lanes.
 * Serializes each server across lanes, caps aggregate active slots at four and owns
 * the provisional/local reservation used by ordered claims (design §2).
 */
@Injectable()
export class RconAdmissionService implements OnModuleDestroy {
  private readonly logger = new Logger(RconAdmissionService.name);
  private readonly userBuckets = new Map<string, RateBucket>();
  private globalBucket: RateBucket | undefined;
  private readonly activeSlots = new Map<string, SlotRecord>();
  private readonly reservationRecords = new WeakMap<object, SlotRecord>();
  private readonly drainWaiters = new Set<() => void>();
  private readonly monotonicNow: () => number;
  private readonly wallNow: () => number;
  private readonly provisionedAfterBoot = new Set<string>();
  private readonly lockTimeoutMs: number;
  private readonly statementTimeoutMs: number;
  private readonly wallDeadlineMs: number;
  private readonly maxPendingAdmissions: number;
  private readonly allowLegacyUnorderedReserve: boolean;
  private readonly shutdownController = new AbortController();
  private shuttingDown = false;
  private pendingAdmissions = 0;
  private generationCounter = 0;
  private recordCounter = 0;
  readonly bootNotBefore: number;

  constructor(
    @Inject(PROCESS_OWNERSHIP)
    private readonly ownership?: ProcessOwnershipGuard,
    @Optional()
    @Inject(RCON_ADMISSION_OPTIONS)
    options?: RconAdmissionOptions,
    @Inject(DRIZZLE)
    private readonly db?: DrizzleDB,
  ) {
    this.allowLegacyUnorderedReserve = options?.allowLegacyUnorderedReserve ?? false;
    this.monotonicNow = options?.now ?? (() => performance.now());
    this.wallNow = options?.wallNow ?? (() => Date.now());
    const bootStartedAt = options?.bootStartedAt ?? this.monotonicNow();
    const barrierMs = Math.max(
      RCON_BOOT_BARRIER_MIN_MS,
      options?.testedDrainBoundMs ?? RCON_TESTED_DRAIN_BOUND_MS,
    );
    this.bootNotBefore = bootStartedAt + barrierMs;
    this.lockTimeoutMs = boundedOption(
      options?.lockTimeoutMs,
      RCON_ADMISSION_LOCK_TIMEOUT_MS,
      10_000,
    );
    this.statementTimeoutMs = boundedOption(
      options?.statementTimeoutMs,
      RCON_ADMISSION_STATEMENT_TIMEOUT_MS,
      10_000,
    );
    this.wallDeadlineMs = boundedOption(
      options?.wallDeadlineMs,
      RCON_ADMISSION_WALL_DEADLINE_MS,
      10_000,
    );
    this.maxPendingAdmissions = boundedOption(
      options?.maxPendingAdmissions,
      RCON_MAX_PENDING_ADMISSIONS,
      64,
    );
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  /** Aborts once on the first beginShutdown for in-flight lane consumers. */
  get shutdownSignal(): AbortSignal {
    return this.shutdownController.signal;
  }

  isBootHeld(serverId: string): boolean {
    if (this.shuttingDown) return true;
    return this.monotonicNow() < this.bootNotBefore && !this.provisionedAfterBoot.has(serverId);
  }

  markProvisionedAfterBoot(serverId: string): void {
    this.provisionedAfterBoot.add(serverId);
  }

  assertTargetEligible(serverId: string): void {
    this.assertProcessOwned();
    this.assertBootAllowed(serverId);
  }

  /** Process-ownership/shutdown gate for fresh provisioning (no pre-existing target). */
  assertProcessAvailable(): void {
    if (this.shuttingDown) throw new RconStateUnavailableError('shutdown');
    if (this.ownership !== undefined && !this.ownership.canAdmit()) {
      throw new RconStateUnavailableError('ownership');
    }
  }

  /**
   * Conflicting-claim gate: called after 7332 and the server row FOR UPDATE lock,
   * before durable fences or CAS. Purely synchronous: never takes a second lock and
   * never waits for slot release. Checks the local record across every lane
   * (including provisional/cooldown/drain) and the startup/ownership gate.
   */
  assertTargetIdleInTx(
    _tx: FenceTx,
    lockedServerId: string,
    options?: { readonly skipBootBarrier?: boolean },
  ): void {
    if (this.shuttingDown) throw new RconStateUnavailableError('shutdown');
    if (this.ownership !== undefined && !this.ownership.canAdmit()) {
      throw new RconStateUnavailableError('ownership');
    }
    if (options?.skipBootBarrier !== true && this.isBootHeld(lockedServerId)) {
      throw new RconStateUnavailableError('boot');
    }
    if (this.activeSlots.has(lockedServerId)) {
      throw new RconTargetBusyError();
    }
  }

  consumeRate(userId: string): void {
    this.assertProcessOwned();
    const now = Date.now();
    this.pruneExpiredBuckets(now);

    let globalBucket = this.globalBucket;
    if (globalBucket === undefined || now - globalBucket.windowStartedAt >= RCON_RATE_WINDOW_MS) {
      globalBucket = { windowStartedAt: now, count: 0 };
    }

    let userBucket = this.userBuckets.get(userId);
    if (userBucket === undefined) {
      if (this.userBuckets.size >= RCON_MAX_RATE_BUCKETS) {
        throw new ConsoleRateLimitError(Math.ceil(RCON_RATE_WINDOW_MS / 1000));
      }
      userBucket = { windowStartedAt: now, count: 0 };
    }

    if (userBucket.count >= RCON_USER_RATE_LIMIT || globalBucket.count >= RCON_GLOBAL_RATE_LIMIT) {
      const userRetry = Math.max(
        1,
        Math.ceil((userBucket.windowStartedAt + RCON_RATE_WINDOW_MS - now) / 1000),
      );
      const globalRetry = Math.max(
        1,
        Math.ceil((globalBucket.windowStartedAt + RCON_RATE_WINDOW_MS - now) / 1000),
      );
      throw new ConsoleRateLimitError(Math.max(userRetry, globalRetry));
    }

    userBucket.count += 1;
    globalBucket.count += 1;
    this.userBuckets.set(userId, userBucket);
    this.globalBucket = globalBucket;
  }

  /**
   * Test-only unordered slot installation kept for existing unit/e2e fixtures.
   * Disabled unless a test module passes the explicit legacy option; the shipped
   * console and telemetry lanes must go through `reserve`.
   */
  reserveSlot(serverId: string, lane: RconAdmissionLane = 'console'): RconSlotLease {
    if (!this.allowLegacyUnorderedReserve) {
      throw new RconUnorderedReserveDisabledError();
    }
    this.assertProcessOwned();
    this.assertBootAllowed(serverId);
    if (this.activeSlots.has(serverId)) {
      throw new ConsoleBusyError();
    }
    if (this.activeSlots.size >= RCON_MAX_SLOTS) {
      throw new ConsoleCapacityError();
    }
    if (lane === 'playerRead' && this.laneCount('playerRead') >= RCON_MAX_PLAYER_READ_SLOTS) {
      throw new ConsoleCapacityError();
    }
    if (lane === 'telemetry' && this.laneCount('telemetry') >= RCON_MAX_TELEMETRY_SLOTS) {
      throw new ConsoleCapacityError();
    }

    const record = this.createSlotRecord({
      serverId,
      lane,
      generation: ++this.generationCounter,
      ownerEpoch: this.currentOwnerEpoch(),
      controller: new AbortController(),
      deadline: this.monotonicNow() + RCON_TRANSPORT_BUDGET_MS,
      provisional: false,
      state: 'GRANTED',
    });
    this.activeSlots.set(serverId, record);
    this.armDeadlineTimer(serverId, record);

    return record.ticket;
  }

  /**
   * Marks the single-use ticket handoff to the trusted transport. A second handoff,
   * an invalidated/expired ticket or a non-granted record is rejected.
   */
  handoff(reservation: RconReservation): void {
    const record = this.reservationRecords.get(reservation);
    if (
      record === undefined ||
      record.ticket !== reservation ||
      this.activeSlots.get(record.serverId) !== record ||
      record.released ||
      record.state !== 'GRANTED'
    ) {
      throw new RconHandoffError('invalid');
    }
    if (record.handoffState !== 'UNUSED') {
      throw new RconHandoffError('duplicate');
    }
    if (this.shuttingDown) throw new RconStateUnavailableError('shutdown');
    if (this.ownership !== undefined && !this.ownership.canAdmit()) {
      throw new RconStateUnavailableError('ownership');
    }
    const now = this.monotonicNow();
    if (now >= record.deadline || record.controller.signal.aborted) {
      if (!record.controller.signal.aborted) record.controller.abort('deadline');
      throw new RconHandoffError('expired');
    }
    record.handoffState = 'HANDED_OFF';
    record.handoffAt = now;
    record.state = 'HANDED_OFF';
  }

  /**
   * Final foreground policy/audit confirmation before start (design §2.2).
   * Repeats the ordered target/fence locks, records monotonic time immediately
   * before the policy query, and keeps the authorization only after the
   * transaction commit is acknowledged. No start authority exists before ACK.
   */
  async confirmBeforeStart(
    reservation: RconReservation,
    checkPolicyInTx: RconPolicyRecheck,
    recordIntentInTx?: RconPolicyRecheck,
  ): Promise<void> {
    const record = this.reservationRecords.get(reservation);
    if (
      record === undefined ||
      record.ticket !== reservation ||
      this.activeSlots.get(record.serverId) !== record ||
      record.released ||
      record.state !== 'GRANTED' ||
      record.handoffState !== 'UNUSED' ||
      record.startConfirmation !== undefined ||
      record.confirming === true
    ) {
      throw new RconStartConfirmationError('invalid');
    }
    if (this.db === undefined) throw new RconStartConfirmationError('unavailable');
    if (this.shuttingDown || !this.processAdmits()) {
      throw new RconStartConfirmationError('unavailable');
    }
    if (this.isBootHeld(record.serverId)) throw new RconStartConfirmationError('unavailable');
    if (record.controller.signal.aborted || reservation.signal.aborted) {
      throw new RconStartConfirmationError('unavailable');
    }
    if (record.lane === 'playerRead') {
      if (record.readEnrollment === undefined) {
        throw new RconStartConfirmationError('enrollment_mismatch');
      }
      if (record.readEnrollmentRegistry === undefined) {
        throw new RconStartConfirmationError('enrollment_mismatch');
      }
      const enrollment = validateSealedEnrollmentCapture(
        record.readEnrollmentRegistry,
        record.readEnrollment,
        this.wallNow(),
        this.monotonicNow(),
      );
      if (!enrollment.ok) throw new RconStartConfirmationError(enrollment.reason);
    }
    const startedAt = this.monotonicNow();
    if (startedAt >= record.deadline) throw new RconStartConfirmationError('unavailable');
    const wallDeadline = startedAt + this.wallDeadlineMs;
    record.confirming = true;
    const db = this.db;

    const txPromise = db.transaction(async (tx) => {
      await setClaimLockBudget(tx, this.lockTimeoutMs, this.statementTimeoutMs);
      await lockLifecycle(tx);
      const [locked] = await tx
        .select()
        .from(servers)
        .where(eq(servers.id, record.serverId))
        .for('update');
      if (locked === undefined) throw new RconStartConfirmationError('target_missing');
      const fenced =
        (await hasActiveBackup(tx, record.serverId)) ||
        (await hasActiveRestore(tx, record.serverId)) ||
        (await hasActiveFileOperation(tx, record.serverId)) ||
        (await hasActiveExtensionOperation(tx, record.serverId));
      if (fenced) throw new RconTargetBusyError();
      const observedAt = this.monotonicNow();
      try {
        await checkPolicyInTx(tx, locked);
      } catch (error) {
        throw new PolicyRejection(error);
      }
      if (recordIntentInTx !== undefined) {
        try {
          await recordIntentInTx(tx, locked);
        } catch (error) {
          throw new PolicyRejection(error);
        }
      }
      return observedAt;
    });

    const raced = await this.raceConfirmation(txPromise, record, wallDeadline);
    record.confirming = false;
    if (raced.kind === 'rejected') {
      const error = raced.error;
      if (error instanceof PolicyRejection) throw error.causeError;
      if (error instanceof RconStartConfirmationError || error instanceof RconTargetBusyError) {
        throw error;
      }
      if (sqlErrorCode(error) === '55P03') throw new RconTargetBusyError();
      throw new RconStartConfirmationError('unavailable');
    }
    if (raced.kind !== 'ack') throw new RconStartConfirmationError('unavailable');

    const now = this.monotonicNow();
    if (
      record.released ||
      record.state !== 'GRANTED' ||
      record.handoffState !== 'UNUSED' ||
      this.activeSlots.get(record.serverId) !== record ||
      this.shuttingDown ||
      !this.processAdmits() ||
      this.currentOwnerEpoch() !== record.ownerEpoch ||
      this.isBootHeld(record.serverId) ||
      record.controller.signal.aborted ||
      reservation.signal.aborted ||
      now >= record.deadline ||
      now >= wallDeadline
    ) {
      throw new RconStartConfirmationError('unavailable');
    }
    if (record.lane === 'playerRead') {
      if (record.readEnrollment === undefined) {
        throw new RconStartConfirmationError('enrollment_mismatch');
      }
      if (record.readEnrollmentRegistry === undefined) {
        throw new RconStartConfirmationError('enrollment_mismatch');
      }
      const enrollment = validateSealedEnrollmentCapture(
        record.readEnrollmentRegistry,
        record.readEnrollment,
        this.wallNow(),
        this.monotonicNow(),
      );
      if (!enrollment.ok) throw new RconStartConfirmationError(enrollment.reason);
    }
    record.startConfirmation = { policyObservedAt: raced.value };
  }

  /**
   * Synchronous check at the single exec.start call edge. Requires the
   * acknowledged confirmation, unexpired trusted credential and <=250 ms since
   * the pre-policy monotonic timestamp, including commit ACK and final
   * outside-PG runtime/proof checks. Denial never rewrites or retries the start.
   * The telemetry lane has no caller credential and passes `null`; any other
   * lane must carry a trusted credential expiry (`undefined` fails closed).
   */
  assertStartAllowed(
    reservation: RconReservation,
    accessExpiresAtEpochMs: number | undefined | null,
    sealedEnrollment?: SealedEnrollmentCapture,
  ): void {
    const record = this.reservationRecords.get(reservation);
    const confirmation = record?.startConfirmation;
    if (
      record === undefined ||
      record.ticket !== reservation ||
      this.activeSlots.get(record.serverId) !== record ||
      record.released ||
      confirmation === undefined ||
      record.state !== 'HANDED_OFF' ||
      record.handoffState !== 'HANDED_OFF'
    ) {
      throw new RconStartDeniedError('unavailable');
    }
    if (
      this.shuttingDown ||
      !this.processAdmits() ||
      this.currentOwnerEpoch() !== record.ownerEpoch ||
      this.isBootHeld(record.serverId) ||
      record.controller.signal.aborted ||
      reservation.signal.aborted
    ) {
      throw new RconStartDeniedError('unavailable');
    }
    if (record.lane === 'playerRead') {
      if (sealedEnrollment === undefined || record.readEnrollment === undefined) {
        throw new RconStartDeniedError('unavailable');
      }
      if (!sameSealedEnrollmentCapture(record.readEnrollment, sealedEnrollment)) {
        throw new RconStartDeniedError('enrollment_mismatch');
      }
      if (record.readEnrollmentRegistry === undefined) {
        throw new RconStartDeniedError('enrollment_mismatch');
      }
      const enrollment = validateSealedEnrollmentCapture(
        record.readEnrollmentRegistry,
        sealedEnrollment,
        this.wallNow(),
        this.monotonicNow(),
      );
      if (!enrollment.ok) throw new RconStartDeniedError(enrollment.reason);
    } else if (sealedEnrollment !== undefined) {
      throw new RconStartDeniedError('enrollment_mismatch');
    }
    const now = this.monotonicNow();
    if (now >= record.deadline) throw new RconStartDeniedError('unavailable');
    const policyAge = now - confirmation.policyObservedAt;
    if (policyAge < 0 || policyAge > RCON_START_POLICY_MAX_AGE_MS) {
      throw new RconStartDeniedError('stale_authorization');
    }
    if (accessExpiresAtEpochMs === null) {
      // Telemetry samples have no caller credential; collector lease/ownership
      // and the reservation deadline are enforced by confirmation and this check.
      if (record.lane !== 'telemetry') throw new RconStartDeniedError('unavailable');
      return;
    }
    if (isCallerCredentialExpired(accessExpiresAtEpochMs)) {
      throw new RconStartDeniedError('session_expired');
    }
  }

  /**
   * Releases only a ticket that was never handed to a transport. Atomically
   * invalidates it so a late handoff/finish cannot use or revive it.
   */
  cancelUnused(reservation: RconReservation): boolean {
    const record = this.reservationRecords.get(reservation);
    if (
      record === undefined ||
      record.ticket !== reservation ||
      this.activeSlots.get(record.serverId) !== record ||
      record.released ||
      record.state !== 'GRANTED'
    ) {
      return false;
    }
    if (record.handoffState !== 'UNUSED') return false;
    record.handoffState = 'INVALIDATED';
    record.released = true;
    record.state = 'RELEASED';
    this.clearRecordTimers(record);
    if (!record.controller.signal.aborted) record.controller.abort('cancelled');
    this.removeRecord(record.serverId, record);
    return true;
  }

  /**
   * Terminal completion. Only a valid, matching receipt from the exact handed-off
   * transition can release capacity. Missing, forged, stale or mismatched evidence
   * keeps the reservation counted in a drain hold; proof arriving after the 10 s
   * minimum releases it, but never produces a terminal-success audit or event here.
   */
  finish(reservation: RconReservation, receipt?: ExecutionReceipt): void {
    const record = this.resolveReservation(reservation);
    if (record === undefined) return;
    if (record.handoffState === 'INVALIDATED') return;

    const view = receipt === undefined ? null : verifyExecutionReceipt(receipt);
    if (view === null || !this.receiptMatches(record, view)) {
      this.enterDrainHold(record, 'invalid_receipt');
      return;
    }
    if (view.inspectionSequence <= record.lastReceiptSequence) return;
    if (record.lastReceiptSequence > 0 && view.phase === 'NEVER_INVOKED') return;
    if (record.drainHeld && view.phase === 'NEVER_INVOKED') return;
    if (
      record.handoffState !== 'HANDED_OFF' &&
      !(view.phase === 'NEVER_INVOKED' && !view.startInvoked)
    ) {
      this.enterDrainHold(record, 'missing_handoff');
      return;
    }
    if (record.state === 'PROVISIONAL') {
      this.enterDrainHold(record, 'missing_handoff');
      return;
    }

    record.lastReceiptSequence = view.inspectionSequence;
    if (view.runIdentity !== null) record.runIdentity = view.runIdentity;
    record.execId = view.execId;

    if (view.phase === 'NEVER_INVOKED') {
      this.releaseRecordNow(record);
      return;
    }
    if (view.phase === 'EXIT_CONFIRMED') {
      record.drainProvenAt = this.monotonicNow();
      if (record.drainHeld) {
        this.tryReleaseAfterMinimum(record);
      } else {
        this.releaseRecordNow(record);
      }
      return;
    }
    if (!record.drainHeld) this.enterDrainHold(record, 'outcome_unknown');
  }

  /**
   * Ordered admission reservation (design §2): locks 7332 -> server row FOR UPDATE ->
   * durable fences -> optional DB-only policy recheck, performs every await first,
   * then in one synchronous block re-reads all local admission state (lanes,
   * cooldown/drain, caps, boot barrier, shutdown/ownership, deadline/abort, epoch)
   * and installs the unique provisional entry. The entry stays counted until the
   * transaction promise reports its outcome; rollback or unknown commit revokes the
   * generation and removes only this invocation's record. A handle is returned only
   * after acknowledged commit plus a fresh synchronous validation.
   */
  async reserve(
    request: RconReservationRequest,
    checkPolicyInTx?: RconPolicyRecheck,
  ): Promise<RconReservationOutcome> {
    const expectedTarget = validateServerTargetTuple(request.expectedTarget);
    if (expectedTarget === null || expectedTarget.id !== request.serverId) {
      return { granted: false, reason: 'target_unavailable' };
    }
    if (this.db === undefined) return { granted: false, reason: 'unavailable' };
    if (this.shuttingDown || !this.processAdmits()) {
      return { granted: false, reason: 'unavailable' };
    }
    if (this.isBootHeld(request.serverId)) return { granted: false, reason: 'unavailable' };
    if (request.signal?.aborted === true) return { granted: false, reason: 'unavailable' };
    if (request.lane === 'playerRead') {
      if (
        request.sealedEnrollment === undefined ||
        request.sealedEnrollmentRegistry === undefined
      ) {
        return { granted: false, reason: 'unavailable' };
      }
      const enrollment = validateSealedEnrollmentCapture(
        request.sealedEnrollmentRegistry,
        request.sealedEnrollment,
        this.wallNow(),
        this.monotonicNow(),
      );
      if (!enrollment.ok) return { granted: false, reason: enrollment.reason };
      if (
        request.sealedEnrollment.serverId !== request.serverId ||
        request.sealedEnrollment.containerId !== expectedTarget.containerId ||
        request.sealedEnrollment.provider !== expectedTarget.provider ||
        request.sealedEnrollment.gameVersion !== expectedTarget.version ||
        request.sealedEnrollment.onlineMode !== expectedTarget.onlineMode
      ) {
        return { granted: false, reason: 'enrollment_mismatch' };
      }
    } else if (
      request.sealedEnrollment !== undefined ||
      request.sealedEnrollmentRegistry !== undefined
    ) {
      return { granted: false, reason: 'unavailable' };
    }

    const startedAt = this.monotonicNow();
    if (request.deadline !== undefined && startedAt >= request.deadline) {
      return { granted: false, reason: 'unavailable' };
    }
    const wallDeadline = Math.min(
      request.deadline ?? Number.POSITIVE_INFINITY,
      startedAt + this.wallDeadlineMs,
    );
    const transportDeadline = Math.min(
      startedAt + RCON_TRANSPORT_BUDGET_MS,
      request.deadline ?? Number.POSITIVE_INFINITY,
    );

    // Pre-lock checks are early rejection only, never authorization. Policy and
    // target checks precede contention disclosure (design §2.2), so a server
    // that already holds a slot goes through the ordered transaction where
    // `installProvisional` reports `busy`; other servers may short-circuit on
    // shared/lane capacity.
    if (!this.activeSlots.has(request.serverId)) {
      if (this.activeSlots.size >= RCON_MAX_SLOTS) return { granted: false, reason: 'capacity' };
      if (this.laneCount(request.lane) >= this.laneCap(request.lane)) {
        return { granted: false, reason: 'capacity' };
      }
    }
    if (this.pendingAdmissions >= this.maxPendingAdmissions) {
      return { granted: false, reason: 'busy' };
    }

    const invocation: ReservationInvocation = {
      generation: ++this.generationCounter,
      serverId: request.serverId,
      lane: request.lane,
      ownerEpoch: this.currentOwnerEpoch(),
      deadline: transportDeadline,
      wallDeadline,
      requestSignal: request.signal,
      readEnrollment: request.sealedEnrollment,
      readEnrollmentRegistry: request.sealedEnrollmentRegistry,
      controller: new AbortController(),
      revoked: false,
      callbackLive: false,
      callbackFinished: false,
      txSettled: false,
      semaphoreReleased: false,
    };
    this.pendingAdmissions += 1;
    const db = this.db;

    const txPromise = db.transaction(async (tx) => {
      invocation.callbackLive = true;
      try {
        await setClaimLockBudget(tx, this.lockTimeoutMs, this.statementTimeoutMs);
        await lockLifecycle(tx);
        const [locked] = await tx
          .select()
          .from(servers)
          .where(eq(servers.id, request.serverId))
          .for('update');
        const fenced =
          (await hasActiveBackup(tx, request.serverId)) ||
          (await hasActiveRestore(tx, request.serverId)) ||
          (await hasActiveFileOperation(tx, request.serverId)) ||
          (await hasActiveExtensionOperation(tx, request.serverId));
        if (checkPolicyInTx !== undefined) {
          if (locked === undefined) throw new ReservationDenial('target_unavailable');
          try {
            await checkPolicyInTx(tx, locked);
          } catch (policyError) {
            throw new PolicyRejection(policyError);
          }
        }
        if (locked === undefined) throw new ReservationDenial('target_unavailable');
        if (fenced) throw new ReservationDenial('busy');
        const actualTarget = buildServerTargetTuple(locked);
        if (actualTarget === null || !sameServerTargetTuple(actualTarget, expectedTarget)) {
          throw new ReservationDenial('target_unavailable');
        }
        const now = this.monotonicNow();
        if (now >= wallDeadline || now >= invocation.deadline) {
          throw new ReservationDenial('unavailable');
        }
        // All awaits are complete: synchronous re-read and unique provisional install.
        const denial = this.installProvisional(invocation);
        if (denial !== null) throw new ReservationDenial(denial);
        return true;
      } finally {
        invocation.callbackLive = false;
        invocation.callbackFinished = true;
        this.maybeCleanupInvocation(invocation);
      }
    });

    const txSettledPromise = txPromise.then(
      () => {
        invocation.txSettled = true;
        this.onTxSettled(invocation, true);
        return { ok: true as const };
      },
      (error: unknown) => {
        invocation.txSettled = true;
        this.onTxSettled(invocation, false);
        return { ok: false as const, error };
      },
    );

    const raced = await this.raceReservation(txSettledPromise, invocation);
    if (raced.kind !== 'tx') {
      this.revokeInvocation(invocation);
      this.maybeCleanupInvocation(invocation);
      return { granted: false, reason: 'unavailable' };
    }
    if (!raced.ok) {
      this.revokeInvocation(invocation);
      this.maybeCleanupInvocation(invocation);
      const error = raced.error;
      if (error instanceof PolicyRejection) {
        // Policy callback rejections keep their caller-typed envelope.
        throw error.causeError;
      }
      if (error instanceof ReservationDenial) {
        return { granted: false, reason: error.reason };
      }
      if (sqlErrorCode(error) === '55P03') return { granted: false, reason: 'busy' };
      // SQL failure or unacknowledged/unknown commit: no handle, typed unavailable.
      return { granted: false, reason: 'unavailable' };
    }

    // Acknowledged commit: fresh synchronous epoch/token/deadline/shutdown check.
    const lateDenial = this.finalizeGrant(invocation);
    if (lateDenial !== null) {
      this.revokeInvocation(invocation);
      this.maybeCleanupInvocation(invocation);
      return { granted: false, reason: lateDenial };
    }
    return { granted: true, reservation: this.buildReservationHandle(invocation) };
  }

  /**
   * Synchronously bars new tickets/admissions and aborts in-flight grants with
   * monotonic deadlines. Drain holds stay charged until proof arrives; the shutdown
   * drain budget bounds how long the process waits before exiting unclean.
   */
  beginShutdown(): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    if (!this.shutdownController.signal.aborted) {
      this.shutdownController.abort('shutdown');
    }
    const now = this.monotonicNow();
    for (const [serverId, record] of this.activeSlots) {
      if (record.deadlineTimer !== undefined) {
        clearTimeout(record.deadlineTimer);
        record.deadlineTimer = undefined;
      }
      if (record.released) {
        if (record.timer !== undefined) {
          clearTimeout(record.timer);
          record.timer = undefined;
        }
        if (this.activeSlots.get(serverId) === record) {
          this.activeSlots.delete(serverId);
        }
        continue;
      }
      record.deadline = now;
      if (!record.controller.signal.aborted) {
        record.controller.abort('shutdown');
      }
    }
    this.notifyDrainWaiters();
  }

  drainUntil(deadline: number): Promise<boolean> {
    if (this.activeSlots.size === 0) return Promise.resolve(true);
    if (this.monotonicNow() >= deadline) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (result: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.drainWaiters.delete(check);
        resolve(result);
      };
      const arm = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        const remaining = deadline - this.monotonicNow();
        if (remaining <= 0) {
          settle(this.activeSlots.size === 0);
          return;
        }
        timer = setTimeout(check, remaining);
        timer.unref();
      };
      const check = (): void => {
        if (settled) return;
        if (this.activeSlots.size === 0) {
          settle(true);
          return;
        }
        if (this.monotonicNow() >= deadline) {
          settle(false);
          return;
        }
        arm();
      };
      this.drainWaiters.add(check);
      arm();
    });
  }

  onModuleDestroy(): void {
    this.beginShutdown();
    for (const record of this.activeSlots.values()) {
      this.clearRecordTimers(record);
    }
    this.activeSlots.clear();
    this.userBuckets.clear();
    this.globalBucket = undefined;
    this.provisionedAfterBoot.clear();
  }

  private raceConfirmation<T>(
    txPromise: Promise<T>,
    record: SlotRecord,
    wallDeadline: number,
  ): Promise<
    | { kind: 'ack'; value: T }
    | { kind: 'rejected'; error: unknown }
    | { kind: 'timeout' }
    | { kind: 'aborted' }
  > {
    const remaining = wallDeadline - this.monotonicNow();
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const signal = record.controller.signal;
      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal.removeEventListener('abort', onAbort);
      };
      const finish = (
        result:
          | { kind: 'ack'; value: T }
          | { kind: 'rejected'; error: unknown }
          | { kind: 'timeout' }
          | { kind: 'aborted' },
      ): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };
      const onAbort = (): void => finish({ kind: 'aborted' });
      if (signal.aborted) {
        finish({ kind: 'aborted' });
        return;
      }
      if (remaining <= 0) {
        finish({ kind: 'timeout' });
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => finish({ kind: 'timeout' }), remaining);
      timer.unref();
      void txPromise.then(
        (value) => finish({ kind: 'ack', value }),
        (error) => finish({ kind: 'rejected', error }),
      );
    });
  }

  private createSlotRecord(input: {
    readonly serverId: string;
    readonly lane: RconAdmissionLane;
    readonly generation: number;
    readonly ownerEpoch: number | null;
    readonly controller: AbortController;
    readonly deadline: number;
    readonly provisional: boolean;
    readonly state: SlotState;
    readonly readEnrollment?: SealedEnrollmentCapture;
    readonly readEnrollmentRegistry?: SealedEnrollmentRegistry;
  }): SlotRecord {
    // SAFETY: ticket is assigned immediately below before the record is stored or exposed.
    const record = {
      recordId: ++this.recordCounter,
      serverId: input.serverId,
      lane: input.lane,
      generation: input.generation,
      ownerEpoch: input.ownerEpoch,
      ticket: undefined,
      released: false,
      provisional: input.provisional,
      state: input.state,
      handoffState: 'UNUSED',
      drainHeld: false,
      lastReceiptSequence: 0,
      controller: input.controller,
      deadline: input.deadline,
      readEnrollment: input.readEnrollment,
      readEnrollmentRegistry: input.readEnrollmentRegistry,
    } as unknown as SlotRecord;
    const ticket = Object.freeze({
      lane: record.lane,
      serverId: record.serverId,
      generation: record.generation,
      ownerEpoch: record.ownerEpoch,
      get deadline(): number {
        return record.deadline;
      },
      get signal(): AbortSignal {
        return record.controller.signal;
      },
      cancelUnused: (): boolean => this.cancelUnused(record.ticket),
      finish: (receipt?: ExecutionReceipt): void => this.finish(record.ticket, receipt),
    }) as RconReservation;
    record.ticket = ticket;
    this.reservationRecords.set(ticket, record);
    return record;
  }

  private resolveReservation(reservation: RconReservation): SlotRecord | undefined {
    const record = this.reservationRecords.get(reservation);
    if (record === undefined || record.ticket !== reservation) return undefined;
    if (this.activeSlots.get(record.serverId) !== record) return undefined;
    if (record.released || record.state === 'RELEASED' || record.state === 'PROVISIONAL') {
      return undefined;
    }
    return record;
  }

  private receiptMatches(record: SlotRecord, view: ExecutionReceiptView): boolean {
    if (view.ticket !== record.ticket) return false;
    if (view.serverId !== record.serverId) return false;
    if (view.generation !== record.generation) return false;
    if (view.ownerEpoch !== record.ownerEpoch) return false;
    if (record.ownerEpoch !== this.currentOwnerEpoch()) return false;
    if (record.runIdentity !== undefined && record.runIdentity !== view.runIdentity) return false;
    if (record.execId !== undefined && record.execId !== view.execId) return false;
    return true;
  }

  private enterDrainHold(
    record: SlotRecord,
    reason: 'outcome_unknown' | 'invalid_receipt' | 'missing_handoff',
  ): void {
    if (record.released || record.drainHeld) return;
    const now = this.monotonicNow();
    record.drainHeld = true;
    record.state = 'DRAIN_HOLD';
    record.drainHoldStartedAt = now;
    record.drainMinReleaseAt = now + RCON_COOLDOWN_MS;
    if (record.deadlineTimer !== undefined) {
      clearTimeout(record.deadlineTimer);
      record.deadlineTimer = undefined;
    }
    this.armDrainMinimumTimer(record);
    this.logger.warn(
      JSON.stringify({ event: 'rcon.start_outcome_unknown', lane: record.lane, reason }),
    );
    this.logger.warn(JSON.stringify({ event: 'rcon.drain_hold', lane: record.lane }));
  }

  private armDrainMinimumTimer(record: SlotRecord): void {
    if (record.released) return;
    if (record.timer !== undefined) {
      clearTimeout(record.timer);
      record.timer = undefined;
    }
    const minimumAt = record.drainMinReleaseAt;
    if (minimumAt === undefined) return;
    const remaining = minimumAt - this.monotonicNow();
    if (remaining <= 0) {
      this.onDrainMinimumElapsed(record);
      return;
    }
    const timer = setTimeout(() => {
      record.timer = undefined;
      this.onDrainMinimumElapsed(record);
    }, remaining);
    timer.unref();
    record.timer = timer;
  }

  private onDrainMinimumElapsed(record: SlotRecord): void {
    if (record.released) return;
    const now = this.monotonicNow();
    if (record.drainMinReleaseAt !== undefined && now < record.drainMinReleaseAt) {
      this.armDrainMinimumTimer(record);
      return;
    }
    if (record.drainProvenAt !== undefined) {
      this.releaseRecordNow(record);
      return;
    }
    this.logger.warn(
      JSON.stringify({ event: 'rcon.drain_hold', lane: record.lane, minimumElapsed: true }),
    );
  }

  private tryReleaseAfterMinimum(record: SlotRecord): void {
    if (record.released) return;
    const now = this.monotonicNow();
    if (record.drainMinReleaseAt !== undefined && now < record.drainMinReleaseAt) return;
    if (record.timer !== undefined) {
      clearTimeout(record.timer);
      record.timer = undefined;
    }
    this.releaseRecordNow(record);
  }

  private releaseRecordNow(record: SlotRecord): void {
    if (record.released) return;
    record.released = true;
    record.state = 'RELEASED';
    this.clearRecordTimers(record);
    this.removeRecord(record.serverId, record);
  }

  private clearRecordTimers(record: SlotRecord): void {
    if (record.timer !== undefined) {
      clearTimeout(record.timer);
      record.timer = undefined;
    }
    if (record.deadlineTimer !== undefined) {
      clearTimeout(record.deadlineTimer);
      record.deadlineTimer = undefined;
    }
  }

  private installProvisional(
    invocation: ReservationInvocation,
  ): RconReservationDenialReason | null {
    if (invocation.revoked) return 'unavailable';
    if (this.shuttingDown || !this.processAdmits()) return 'unavailable';
    if (this.currentOwnerEpoch() !== invocation.ownerEpoch) return 'unavailable';
    if (this.isBootHeld(invocation.serverId)) return 'unavailable';
    if (invocation.requestSignal?.aborted === true || invocation.controller.signal.aborted) {
      return 'unavailable';
    }
    if (invocation.lane === 'playerRead') {
      if (
        invocation.readEnrollment === undefined ||
        invocation.readEnrollmentRegistry === undefined
      ) {
        return 'unavailable';
      }
      const enrollment = validateSealedEnrollmentCapture(
        invocation.readEnrollmentRegistry,
        invocation.readEnrollment,
        this.wallNow(),
        this.monotonicNow(),
      );
      if (!enrollment.ok) return enrollment.reason;
    }
    const now = this.monotonicNow();
    if (now >= invocation.deadline || now >= invocation.wallDeadline) return 'unavailable';
    if (this.activeSlots.has(invocation.serverId)) return 'busy';
    if (this.activeSlots.size >= RCON_MAX_SLOTS) return 'capacity';
    if (
      invocation.lane === 'playerRead' &&
      this.laneCount('playerRead') >= RCON_MAX_PLAYER_READ_SLOTS
    ) {
      return 'capacity';
    }
    if (
      invocation.lane === 'telemetry' &&
      this.laneCount('telemetry') >= RCON_MAX_TELEMETRY_SLOTS
    ) {
      return 'capacity';
    }

    const record = this.createSlotRecord({
      serverId: invocation.serverId,
      lane: invocation.lane,
      generation: invocation.generation,
      ownerEpoch: invocation.ownerEpoch,
      controller: invocation.controller,
      deadline: invocation.deadline,
      provisional: true,
      state: 'PROVISIONAL',
      readEnrollment: invocation.readEnrollment,
      readEnrollmentRegistry: invocation.readEnrollmentRegistry,
    });
    invocation.record = record;
    this.activeSlots.set(invocation.serverId, record);
    this.armDeadlineTimer(invocation.serverId, record);
    return null;
  }

  private finalizeGrant(invocation: ReservationInvocation): RconReservationDenialReason | null {
    if (invocation.revoked) return 'unavailable';
    if (this.shuttingDown || !this.processAdmits()) return 'unavailable';
    if (this.currentOwnerEpoch() !== invocation.ownerEpoch) return 'unavailable';
    if (this.isBootHeld(invocation.serverId)) return 'unavailable';
    if (invocation.requestSignal?.aborted === true || invocation.controller.signal.aborted) {
      return 'unavailable';
    }
    if (invocation.lane === 'playerRead') {
      if (
        invocation.readEnrollment === undefined ||
        invocation.readEnrollmentRegistry === undefined
      ) {
        return 'unavailable';
      }
      const enrollment = validateSealedEnrollmentCapture(
        invocation.readEnrollmentRegistry,
        invocation.readEnrollment,
        this.wallNow(),
        this.monotonicNow(),
      );
      if (!enrollment.ok) return enrollment.reason;
    }
    const now = this.monotonicNow();
    if (now >= invocation.deadline || now >= invocation.wallDeadline) return 'unavailable';
    const record = invocation.record;
    if (record === undefined || record.state !== 'PROVISIONAL' || record.released) {
      return 'unavailable';
    }
    if (this.activeSlots.get(invocation.serverId) !== record) return 'unavailable';
    record.provisional = false;
    record.state = 'GRANTED';
    return null;
  }

  private buildReservationHandle(invocation: ReservationInvocation): RconReservation {
    const record = invocation.record;
    if (record === undefined) throw new Error('reservation record missing');
    return record.ticket;
  }

  private raceReservation(
    txSettledPromise: Promise<{ ok: true } | { ok: false; error: unknown }>,
    invocation: ReservationInvocation,
  ): Promise<
    | { kind: 'tx'; ok: true }
    | { kind: 'tx'; ok: false; error: unknown }
    | { kind: 'timeout' }
    | { kind: 'aborted' }
  > {
    const remaining = invocation.wallDeadline - this.monotonicNow();
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const signal = invocation.requestSignal;
      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener('abort', onAbort);
      };
      const finish = (
        result:
          | { kind: 'tx'; ok: true }
          | { kind: 'tx'; ok: false; error: unknown }
          | { kind: 'timeout' }
          | { kind: 'aborted' },
      ): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };
      const onAbort = (): void => finish({ kind: 'aborted' });
      if (signal?.aborted === true) {
        finish({ kind: 'aborted' });
        return;
      }
      if (remaining <= 0) {
        finish({ kind: 'timeout' });
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => finish({ kind: 'timeout' }), remaining);
      timer.unref();
      void txSettledPromise.then((result) => {
        if (result.ok) finish({ kind: 'tx', ok: true });
        else finish({ kind: 'tx', ok: false, error: result.error });
      });
    });
  }

  private onTxSettled(invocation: ReservationInvocation, acknowledged: boolean): void {
    if (!acknowledged) this.revokeInvocation(invocation);
    this.maybeCleanupInvocation(invocation);
  }

  private revokeInvocation(invocation: ReservationInvocation): void {
    if (!invocation.revoked) invocation.revoked = true;
    if (!invocation.controller.signal.aborted) {
      invocation.controller.abort('reservation_revoked');
    }
    if (!invocation.callbackLive) {
      this.maybeCleanupInvocation(invocation);
    }
  }

  private maybeCleanupInvocation(invocation: ReservationInvocation): void {
    if (invocation.revoked && invocation.record !== undefined) {
      // Keep a live callback's provisional record counted until it settles,
      // and never remove a replacement record.
      if (invocation.txSettled && invocation.callbackFinished) {
        const record = invocation.record;
        invocation.record = undefined;
        record.handoffState = 'INVALIDATED';
        this.releaseRecordNow(record);
      }
    }
    if (invocation.txSettled && invocation.callbackFinished && !invocation.semaphoreReleased) {
      invocation.semaphoreReleased = true;
      this.pendingAdmissions = Math.max(this.pendingAdmissions - 1, 0);
    }
  }

  private removeRecord(serverId: string, record: SlotRecord): void {
    if (this.activeSlots.get(serverId) === record) {
      this.activeSlots.delete(serverId);
      this.notifyDrainWaiters();
    }
  }

  private armDeadlineTimer(serverId: string, record: SlotRecord): void {
    if (record.released || this.shuttingDown) return;
    if (record.deadlineTimer !== undefined) {
      clearTimeout(record.deadlineTimer);
      record.deadlineTimer = undefined;
    }
    const remaining = record.deadline - this.monotonicNow();
    if (remaining <= 0) {
      record.deadline = this.monotonicNow();
      if (!record.controller.signal.aborted) {
        record.controller.abort('deadline');
      }
      return;
    }
    const timer = setTimeout(() => {
      record.deadlineTimer = undefined;
      this.handleDeadline(serverId, record);
    }, remaining);
    timer.unref();
    record.deadlineTimer = timer;
  }

  private handleDeadline(serverId: string, record: SlotRecord): void {
    if (record.released || this.shuttingDown) return;
    const now = this.monotonicNow();
    if (now < record.deadline) {
      this.armDeadlineTimer(serverId, record);
      return;
    }
    record.deadline = now;
    if (!record.controller.signal.aborted) {
      record.controller.abort('deadline');
    }
  }

  private notifyDrainWaiters(): void {
    for (const waiter of this.drainWaiters) {
      waiter();
    }
  }

  private currentOwnerEpoch(): number | null {
    return this.ownership?.ownerEpoch ?? null;
  }

  private processAdmits(): boolean {
    if (this.shuttingDown) return false;
    return this.ownership === undefined || this.ownership.canAdmit();
  }

  private laneCount(wanted: RconAdmissionLane): number {
    let count = 0;
    for (const entry of this.activeSlots.values()) {
      if (entry.lane === wanted) count += 1;
    }
    return count;
  }

  private laneCap(lane: RconAdmissionLane): number {
    if (lane === 'playerRead') return RCON_MAX_PLAYER_READ_SLOTS;
    if (lane === 'telemetry') return RCON_MAX_TELEMETRY_SLOTS;
    return RCON_MAX_SLOTS;
  }

  private assertProcessOwned(): void {
    if (this.shuttingDown) {
      throw new ConsoleStateUnavailableError();
    }
    if (this.ownership !== undefined && !this.ownership.canAdmit()) {
      throw new ConsoleStateUnavailableError();
    }
  }

  private assertBootAllowed(serverId: string): void {
    if (this.isBootHeld(serverId)) {
      throw new ConsoleStateUnavailableError();
    }
  }

  private pruneExpiredBuckets(now: number): void {
    for (const [userId, bucket] of this.userBuckets) {
      if (now - bucket.windowStartedAt >= RCON_RATE_WINDOW_MS) {
        this.userBuckets.delete(userId);
      }
    }
  }
}
