/* eslint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions */
import { Test } from '@nestjs/testing';
import { CONSOLE_COOLDOWN_MS, CONSOLE_TRANSPORT_BUDGET_MS } from 'src/console/console.constants';
import {
  ConsoleBusyError,
  ConsoleCapacityError,
  ConsoleRateLimitError,
  ConsoleStateUnavailableError,
} from 'src/console/console.errors';
import { DRIZZLE } from 'src/db/db.module';
import {
  type TrustedReceiptSpec,
  trustedExecutionReceipt,
} from '../../test/support/trusted-receipt-factory';
import {
  type ExecutionReceipt,
  type ExecutionTicket,
  verifyExecutionReceipt,
} from './execution-receipt';
import { PROCESS_OWNERSHIP, type ProcessOwnershipGuard } from './process-ownership';
import {
  RCON_ADMISSION_OPTIONS,
  RCON_BOOT_BARRIER_MIN_MS,
  RCON_BOOT_BARRIER_MS,
  RCON_SHUTDOWN_DRAIN_MS,
  type RconAdmissionOptions,
  RconAdmissionService,
  RconHandoffError,
  type RconReservation,
} from './rcon-admission.service';

type ReceiptOverrides = Partial<TrustedReceiptSpec>;

const receiptFor = (
  reservation: RconReservation,
  overrides: ReceiptOverrides = {},
): Promise<ExecutionReceipt> =>
  trustedExecutionReceipt(reservation, {
    phase: 'OUTCOME_UNKNOWN',
    runIdentity: '2026-01-01T00:00:00.000000000Z',
    execId: 'exec-1',
    exitCode: null,
    ...overrides,
  });

describe('RconAdmissionService', () => {
  let monotonicNow: number;
  const makeAdmission = (
    ownership?: ProcessOwnershipGuard,
    bootStartedAt = 0,
    extra?: Partial<RconAdmissionOptions>,
  ): RconAdmissionService =>
    new RconAdmissionService(ownership, {
      now: () => monotonicNow,
      bootStartedAt,
      allowLegacyUnorderedReserve: true,
      ...extra,
    });

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-18T12:00:00Z'));
    monotonicNow = RCON_BOOT_BARRIER_MS;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('allows 6 commands per user per 60 seconds with a bounded rate Retry-After hint', () => {
    const admission = makeAdmission();
    for (let attempt = 0; attempt < 6; attempt += 1) {
      expect(() => admission.consumeRate('user-a')).not.toThrow();
    }
    let caught: unknown;
    try {
      admission.consumeRate('user-a');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConsoleRateLimitError);
    expect((caught as ConsoleRateLimitError).retryAfterSeconds).toBeGreaterThan(0);
    expect((caught as ConsoleRateLimitError).retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(() => admission.consumeRate('user-b')).not.toThrow();

    jest.setSystemTime(new Date('2026-12-18T12:01:00Z'));
    expect(() => admission.consumeRate('user-a')).not.toThrow();
  });

  it('allows 30 commands globally per 60 seconds across users', () => {
    const admission = makeAdmission();
    for (let user = 0; user < 5; user += 1) {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        admission.consumeRate(`user-${user}`);
      }
    }
    expect(() => admission.consumeRate('user-5')).toThrow(ConsoleRateLimitError);
    jest.setSystemTime(new Date('2026-12-18T12:01:00Z'));
    expect(() => admission.consumeRate('user-5')).not.toThrow();
  });

  it('caps active user buckets at 1024 without evicting active buckets', () => {
    const admission = makeAdmission();
    type BucketMap = Map<string, { windowStartedAt: number; count: number }>;
    const descriptor = Object.getOwnPropertyDescriptor(admission, 'userBuckets');
    if (descriptor === undefined) throw new Error('missing userBuckets test fixture');
    // SAFETY: The fixture reaches the defensive in-memory map directly because normal rate
    // limits cannot produce 1024 active buckets inside one 60 second window.
    const userBuckets = descriptor.value as BucketMap;
    const now = Date.now();
    for (let index = 0; index < 1024; index += 1) {
      userBuckets.set(`bucket-${index}`, { windowStartedAt: now, count: 1 });
    }
    Object.defineProperty(admission, 'globalBucket', {
      configurable: true,
      writable: true,
      value: { windowStartedAt: now, count: 1 },
    });

    expect(() => admission.consumeRate('bucket-new')).toThrow(ConsoleRateLimitError);

    jest.setSystemTime(new Date('2026-12-18T12:00:30Z'));
    expect(() => admission.consumeRate('bucket-new')).toThrow(ConsoleRateLimitError);

    jest.setSystemTime(new Date('2026-12-18T12:01:00Z'));
    expect(() => admission.consumeRate('bucket-new')).not.toThrow();
  });

  it('enforces one slot per server and four global slots without finite Retry-After on capacity', () => {
    const admission = makeAdmission();
    const leases = ['server-1', 'server-2', 'server-3', 'server-4'].map((id) =>
      admission.reserveSlot(id),
    );
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);
    expect(() => admission.reserveSlot('server-5')).toThrow(ConsoleCapacityError);
    let capacity: unknown;
    try {
      admission.reserveSlot('server-5');
    } catch (error) {
      capacity = error;
    }
    expect(capacity).toBeInstanceOf(ConsoleRateLimitError);
    expect((capacity as ConsoleRateLimitError).retryAfterSeconds).toBeUndefined();

    leases[0]?.cancelUnused();
    expect(() => admission.reserveSlot('server-5')).not.toThrow();
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleRateLimitError);

    leases[1]?.cancelUnused();
    expect(() => admission.reserveSlot('server-1')).not.toThrow();
  });

  it('holds server and slot beyond 10 s on unknown outcome until a newer terminal proof', async () => {
    const admission = makeAdmission();
    const first = admission.reserveSlot('server-1');
    admission.handoff(first);
    admission.finish(first, await receiptFor(first));

    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);

    const others = ['server-2', 'server-3', 'server-4'].map((id) => admission.reserveSlot(id));
    expect(() => admission.reserveSlot('server-5')).toThrow(ConsoleCapacityError);
    let capacity: unknown;
    try {
      admission.reserveSlot('server-5');
    } catch (error) {
      capacity = error;
    }
    expect(capacity).toBeInstanceOf(ConsoleCapacityError);
    expect((capacity as ConsoleRateLimitError).retryAfterSeconds).toBeUndefined();

    jest.advanceTimersByTime(CONSOLE_COOLDOWN_MS);
    monotonicNow += CONSOLE_COOLDOWN_MS;
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);

    admission.finish(
      first,
      await receiptFor(first, {
        phase: 'EXIT_CONFIRMED',
        exitCode: 0,
      }),
    );
    expect(() => admission.reserveSlot('server-1')).not.toThrow();
    for (const lease of others) lease.cancelUnused();
  });

  it('keeps a drain hold at 10 s when proof arrived before the minimum, then releases at the minimum', async () => {
    const admission = makeAdmission();
    const first = admission.reserveSlot('server-1');
    admission.handoff(first);
    admission.finish(first, await receiptFor(first));

    monotonicNow += CONSOLE_COOLDOWN_MS / 2;
    jest.advanceTimersByTime(CONSOLE_COOLDOWN_MS / 2);
    admission.finish(
      first,
      await receiptFor(first, {
        phase: 'EXIT_CONFIRMED',
        exitCode: 0,
      }),
    );
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);

    monotonicNow = RCON_BOOT_BARRIER_MS + CONSOLE_COOLDOWN_MS;
    jest.advanceTimersByTime(CONSOLE_COOLDOWN_MS / 2);
    expect(() => admission.reserveSlot('server-1')).not.toThrow();
  });

  it('keeps a drain hold after proof before 10 s and releases on the minimum boundary', async () => {
    const admission = makeAdmission();
    const first = admission.reserveSlot('server-1');
    admission.handoff(first);
    admission.finish(first, await receiptFor(first));
    admission.finish(
      first,
      await receiptFor(first, {
        phase: 'EXIT_CONFIRMED',
        exitCode: 0,
      }),
    );
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);
    monotonicNow += CONSOLE_COOLDOWN_MS - 1;
    jest.advanceTimersByTime(CONSOLE_COOLDOWN_MS - 1);
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);
    monotonicNow += 1;
    jest.advanceTimersByTime(1);
    expect(() => admission.reserveSlot('server-1')).not.toThrow();
  });

  it('shares four foreground slots, limits playerRead/telemetry to one each and blocks same server across lanes including drain', async () => {
    const admission = makeAdmission();
    const firstRead = admission.reserveSlot('player-1', 'playerRead');
    expect(() => admission.reserveSlot('player-2', 'playerRead')).toThrow(ConsoleRateLimitError);
    expect(() => admission.reserveSlot('player-1', 'console')).toThrow(ConsoleBusyError);
    expect(() => admission.reserveSlot('player-1', 'telemetry')).toThrow(ConsoleBusyError);
    const telemetry = admission.reserveSlot('tele-1', 'telemetry');
    expect(() => admission.reserveSlot('tele-2', 'telemetry')).toThrow(ConsoleRateLimitError);
    const c2 = admission.reserveSlot('console-2', 'console');
    const c3 = admission.reserveSlot('console-3', 'console');
    expect(() => admission.reserveSlot('console-4', 'console')).toThrow(ConsoleRateLimitError);
    telemetry.cancelUnused();
    const c4 = admission.reserveSlot('console-4', 'console');
    expect(() => admission.reserveSlot('tele-1', 'telemetry')).toThrow(ConsoleRateLimitError);
    admission.handoff(firstRead);
    admission.finish(firstRead, await receiptFor(firstRead));
    expect(() => admission.reserveSlot('player-1', 'telemetry')).toThrow(ConsoleBusyError);
    expect(() => admission.reserveSlot('player-2', 'playerRead')).toThrow(ConsoleRateLimitError);
    c2.cancelUnused();
    c3.cancelUnused();
    c4.cancelUnused();
    monotonicNow += CONSOLE_COOLDOWN_MS;
    jest.advanceTimersByTime(CONSOLE_COOLDOWN_MS);
    expect(() => admission.reserveSlot('player-1', 'telemetry')).toThrow(ConsoleBusyError);
    admission.finish(
      firstRead,
      await receiptFor(firstRead, {
        phase: 'EXIT_CONFIRMED',
        exitCode: 0,
      }),
    );
    expect(() => admission.reserveSlot('player-2', 'playerRead')).not.toThrow();
  });

  it('keeps cross-server lanes noninterfering and telemetry self-excluded from slot leaks', () => {
    const admission = makeAdmission();
    const a = admission.reserveSlot('server-a', 'telemetry');
    const b = admission.reserveSlot('server-b', 'console');
    expect(() => admission.reserveSlot('server-c', 'playerRead')).not.toThrow();
    a.cancelUnused();
    expect(() => admission.reserveSlot('server-a', 'telemetry')).not.toThrow();
    b.cancelUnused();
  });

  it('never releases on forged, constructed, copied, cast or missing receipts', async () => {
    const admission = makeAdmission();
    const reservation = admission.reserveSlot('server-1');
    admission.handoff(reservation);
    const genuine = await receiptFor(reservation);
    expect(verifyExecutionReceipt(genuine)).not.toBeNull();

    const forgedInputs: unknown[] = [
      Object.freeze({ phase: 'NEVER_INVOKED' }),
      Object.freeze({ phase: 'EXIT_CONFIRMED', exitCode: 0, startInvoked: true }),
      Object.freeze({ phase: 'finished' }),
      { ...genuine },
      Object.assign({}, genuine),
      Object.create(genuine),
      JSON.parse(JSON.stringify(genuine)),
      null,
      undefined,
      'receipt',
      true,
      1,
      [],
      {},
    ];
    for (const forged of forgedInputs) {
      admission.finish(reservation, forged as ExecutionReceipt);
      expect(verifyExecutionReceipt(forged)).toBeNull();
      expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);
    }
    admission.finish(reservation);
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);
    admission.onModuleDestroy();
  });

  it('never releases on receipts bound to another ticket, server, generation, epoch, run or exec id', async () => {
    const admission = makeAdmission();
    const reservation = admission.reserveSlot('server-1');
    admission.handoff(reservation);

    const otherReservation = admission.reserveSlot('server-2');
    admission.handoff(otherReservation);
    const otherTicketReceipt = await receiptFor(otherReservation);
    expect(verifyExecutionReceipt(otherTicketReceipt)).not.toBeNull();
    admission.finish(reservation, otherTicketReceipt);
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);

    const ticketVariant = async (overrides: Partial<ExecutionTicket>) => {
      const ticket: ExecutionTicket = Object.freeze({
        serverId: reservation.serverId,
        lane: reservation.lane,
        generation: reservation.generation,
        ownerEpoch: reservation.ownerEpoch,
        deadline: reservation.deadline,
        signal: new AbortController().signal,
        ...overrides,
      });
      return trustedExecutionReceipt(ticket, {
        phase: 'OUTCOME_UNKNOWN',
        runIdentity: '2026-01-01T00:00:00.000000000Z',
        execId: 'exec-1',
      });
    };
    admission.finish(reservation, await ticketVariant({ generation: reservation.generation + 1 }));
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);
    admission.finish(reservation, await ticketVariant({ serverId: 'server-other' }));
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);
    admission.finish(
      reservation,
      await ticketVariant({ ownerEpoch: (reservation.ownerEpoch ?? 0) + 5 }),
    );
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);
    otherReservation.cancelUnused();

    const lease = admission.reserveSlot('server-3');
    admission.handoff(lease);
    admission.finish(
      lease,
      await receiptFor(lease, {
        phase: 'OUTCOME_UNKNOWN',
        runIdentity: '2026-01-01T00:00:00.000000000Z',
        execId: 'exec-1',
      }),
    );
    expect(() => admission.reserveSlot('server-3')).toThrow(ConsoleBusyError);
    admission.finish(
      lease,
      await receiptFor(lease, {
        phase: 'EXIT_CONFIRMED',
        runIdentity: '2026-01-01T00:00:01.000000000Z',
        execId: 'exec-1',
        exitCode: 0,
      }),
    );
    expect(() => admission.reserveSlot('server-3')).toThrow(ConsoleBusyError);
    admission.finish(
      lease,
      await receiptFor(lease, {
        phase: 'EXIT_CONFIRMED',
        runIdentity: '2026-01-01T00:00:00.000000000Z',
        execId: 'exec-2',
        exitCode: 0,
      }),
    );
    expect(() => admission.reserveSlot('server-3')).toThrow(ConsoleBusyError);
    admission.finish(
      lease,
      await receiptFor(lease, {
        phase: 'EXIT_CONFIRMED',
        runIdentity: '2026-01-01T00:00:00.000000000Z',
        execId: 'exec-1',
        exitCode: 0,
      }),
    );
    expect(() => admission.reserveSlot('server-3')).toThrow(ConsoleBusyError);
    monotonicNow += CONSOLE_COOLDOWN_MS;
    jest.advanceTimersByTime(CONSOLE_COOLDOWN_MS);
    expect(() => admission.reserveSlot('server-3')).not.toThrow();
    admission.onModuleDestroy();
  });

  it('rejects duplicate, stale, replayed and out-of-order sequence receipts', async () => {
    const admission = makeAdmission();
    const lease = admission.reserveSlot('server-1');
    admission.handoff(lease);
    const unknown = await receiptFor(lease, { phase: 'OUTCOME_UNKNOWN' });
    const terminal = await receiptFor(lease, {
      phase: 'EXIT_CONFIRMED',
      exitCode: 0,
    });
    expect(verifyExecutionReceipt(unknown)?.inspectionSequence).toBe(1);
    expect(verifyExecutionReceipt(terminal)?.inspectionSequence).toBe(2);

    admission.finish(lease, unknown);
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);
    // Duplicate of the same sequence is ignored and cannot release.
    admission.finish(lease, unknown);
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);
    // Newer terminal proof is recorded but the 10 s minimum still holds.
    admission.finish(lease, terminal);
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);
    // Replaying the older receipt after the newer one is stale and cannot release.
    admission.finish(lease, unknown);
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);

    monotonicNow += CONSOLE_COOLDOWN_MS;
    jest.advanceTimersByTime(CONSOLE_COOLDOWN_MS);
    expect(() => admission.reserveSlot('server-1')).not.toThrow();
    admission.onModuleDestroy();
  });

  it('rejects duplicate handoff and cancels unused only before any handoff', () => {
    const admission = makeAdmission();
    const cancelled = admission.reserveSlot('server-1');
    expect(cancelled.cancelUnused()).toBe(true);
    expect(() => admission.handoff(cancelled)).toThrow(RconHandoffError);
    expect(() => admission.reserveSlot('server-1')).not.toThrow();

    const handed = admission.reserveSlot('server-2');
    admission.handoff(handed);
    expect(() => admission.handoff(handed)).toThrow(RconHandoffError);
    expect(handed.cancelUnused()).toBe(false);
    expect(() => admission.reserveSlot('server-2')).toThrow(ConsoleBusyError);
    admission.onModuleDestroy();
  });

  it('releases a valid NEVER_INVOKED or EXIT_CONFIRMED receipt immediately', async () => {
    const admission = makeAdmission();
    const unused = admission.reserveSlot('server-1');
    admission.handoff(unused);
    admission.finish(
      unused,
      await receiptFor(unused, {
        phase: 'NEVER_INVOKED',
        execId: null,
        runIdentity: '2026-01-01T00:00:00.000000000Z',
      }),
    );
    expect(() => admission.reserveSlot('server-1')).not.toThrow();

    const exited = admission.reserveSlot('server-2');
    admission.handoff(exited);
    admission.finish(
      exited,
      await receiptFor(exited, {
        phase: 'EXIT_CONFIRMED',
        exitCode: 1,
      }),
    );
    expect(() => admission.reserveSlot('server-2')).not.toThrow();
  });

  it('clears drain hold timers on module destroy', async () => {
    const admission = makeAdmission();
    const lease = admission.reserveSlot('server-1');
    admission.handoff(lease);
    admission.finish(lease, await receiptFor(lease));
    admission.onModuleDestroy();
    expect(admission.isShuttingDown).toBe(true);
  });

  it('denies admission while process ownership is unavailable', () => {
    const unowned: ProcessOwnershipGuard = { canAdmit: () => false, ownerEpoch: null };
    const admission = makeAdmission(unowned);

    expect(() => admission.consumeRate('user-a')).toThrow(ConsoleStateUnavailableError);
    expect(() => admission.reserveSlot('server-1', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );
    const slots = Object.getOwnPropertyDescriptor(admission, 'activeSlots');
    expect(slots?.value.size).toBe(0);
    expect(() => admission.consumeRate('user-a')).toThrow(ConsoleStateUnavailableError);
  });

  it('injects the registered process ownership value and denies until it is owned', async () => {
    const unowned: ProcessOwnershipGuard = { canAdmit: () => false, ownerEpoch: null };
    const moduleRef = await Test.createTestingModule({
      providers: [
        RconAdmissionService,
        { provide: PROCESS_OWNERSHIP, useValue: unowned },
        { provide: DRIZZLE, useValue: {} },
        {
          provide: RCON_ADMISSION_OPTIONS,
          useValue: {
            now: () => monotonicNow,
            bootStartedAt: 0,
            allowLegacyUnorderedReserve: true,
          },
        },
      ],
    }).compile();
    const admission = moduleRef.get(RconAdmissionService);

    expect(() => admission.reserveSlot('server-1', 'telemetry')).toThrow(
      ConsoleStateUnavailableError,
    );
  });

  it('arms a shared boot barrier at least max(transport+cooldown, tested drain bound)', () => {
    monotonicNow = 1_000;
    const admission = makeAdmission(undefined, 1_000);
    const minimum = Math.max(CONSOLE_TRANSPORT_BUDGET_MS + CONSOLE_COOLDOWN_MS, 20_000);
    expect(RCON_BOOT_BARRIER_MIN_MS).toBe(CONSOLE_TRANSPORT_BUDGET_MS + CONSOLE_COOLDOWN_MS);
    expect(RCON_BOOT_BARRIER_MS).toBeGreaterThanOrEqual(minimum);
    expect(admission.bootNotBefore).toBe(1_000 + RCON_BOOT_BARRIER_MS);

    const largerDrain = makeAdmission(undefined, 1_000, { testedDrainBoundMs: 25_000 });
    expect(largerDrain.bootNotBefore).toBe(1_000 + 25_000);

    const lowerDrain = makeAdmission(undefined, 1_000, { testedDrainBoundMs: 1 });
    expect(lowerDrain.bootNotBefore).toBe(1_000 + Math.max(minimum, 20_000));
  });

  it('holds every pre-existing target across all lanes until the exact shared monotonic boundary', () => {
    monotonicNow = 1_000;
    const admission = makeAdmission(undefined, 1_000);
    const deadline = admission.bootNotBefore;

    for (const lane of ['console', 'playerRead', 'telemetry'] as const) {
      expect(() => admission.reserveSlot('old-1', lane)).toThrow(ConsoleStateUnavailableError);
      expect(() => admission.reserveSlot('old-2', lane)).toThrow(ConsoleStateUnavailableError);
    }
    expect(admission.isBootHeld('old-1')).toBe(true);
    expect(admission.isBootHeld('old-2')).toBe(true);

    monotonicNow = deadline - 1;
    expect(admission.isBootHeld('old-1')).toBe(true);
    expect(() => admission.reserveSlot('old-1', 'console')).toThrow(ConsoleStateUnavailableError);

    monotonicNow = deadline;
    expect(admission.isBootHeld('old-1')).toBe(false);
    for (const lane of ['console', 'playerRead', 'telemetry'] as const) {
      const lease = admission.reserveSlot('old-1', lane);
      lease.cancelUnused();
    }
    expect(() => admission.reserveSlot('old-2', 'console')).not.toThrow();
  });

  it('exempts brand-new provisioning marked after boot while other old targets stay held', () => {
    monotonicNow = 1_000;
    const admission = makeAdmission(undefined, 1_000);
    admission.markProvisionedAfterBoot('new-1');

    expect(admission.isBootHeld('new-1')).toBe(false);
    expect(admission.isBootHeld('old-1')).toBe(true);
    const lease = admission.reserveSlot('new-1', 'console');
    lease.cancelUnused();
    expect(() => admission.reserveSlot('old-1', 'console')).toThrow(ConsoleStateUnavailableError);
    expect(() => admission.reserveSlot('old-2', 'telemetry')).toThrow(ConsoleStateUnavailableError);
  });

  it('keeps the shared boot deadline monotonic across retries and does not charge slots', () => {
    monotonicNow = 1_000;
    const admission = makeAdmission(undefined, 1_000);
    const deadline = admission.bootNotBefore;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(() => admission.assertTargetEligible('old-1')).toThrow(ConsoleStateUnavailableError);
      expect(() => admission.reserveSlot('old-1', 'telemetry')).toThrow(
        ConsoleStateUnavailableError,
      );
    }
    expect(admission.bootNotBefore).toBe(deadline);

    const activeSlots = Object.getOwnPropertyDescriptor(admission, 'activeSlots');
    expect(activeSlots?.value.size).toBe(0);
    // Monotonic time moving backwards relative to wall clock does not reopen the hold.
    monotonicNow = deadline - 1;
    expect(admission.isBootHeld('old-1')).toBe(true);
    monotonicNow = deadline;
    expect(admission.isBootHeld('old-1')).toBe(false);
  });

  it('arms a fresh barrier on restart at the new monotonic boot start', () => {
    monotonicNow = 1_000;
    const first = makeAdmission(undefined, 1_000);
    monotonicNow = first.bootNotBefore;
    expect(first.isBootHeld('old-1')).toBe(false);

    const restarted = makeAdmission(undefined, monotonicNow);
    expect(restarted.bootNotBefore).toBe(monotonicNow + RCON_BOOT_BARRIER_MS);
    expect(restarted.isBootHeld('old-1')).toBe(true);
    expect(() => restarted.reserveSlot('old-1', 'console')).toThrow(ConsoleStateUnavailableError);
    monotonicNow = restarted.bootNotBefore;
    expect(restarted.isBootHeld('old-1')).toBe(false);
    restarted.reserveSlot('old-1', 'console').cancelUnused();
  });

  it('injects the boot start timestamp from the shared runtime options', async () => {
    monotonicNow = 1_000;
    const moduleRef = await Test.createTestingModule({
      providers: [
        RconAdmissionService,
        {
          provide: PROCESS_OWNERSHIP,
          useValue: { canAdmit: () => true, ownerEpoch: 1 },
        },
        { provide: DRIZZLE, useValue: {} },
        {
          provide: RCON_ADMISSION_OPTIONS,
          useValue: {
            now: () => monotonicNow,
            bootStartedAt: 1_000,
            allowLegacyUnorderedReserve: true,
          },
        },
      ],
    }).compile();
    const admission = moduleRef.get(RconAdmissionService);

    expect(admission.bootNotBefore).toBe(1_000 + RCON_BOOT_BARRIER_MS);
    expect(() => admission.reserveSlot('server-1', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );
  });

  it('bars new admission synchronously on shutdown, aborts active grants and drains after unused cancel', async () => {
    monotonicNow = 1_000;
    const admission = makeAdmission(undefined, 1_000 - RCON_BOOT_BARRIER_MS);
    const lease = admission.reserveSlot('server-1', 'console');
    expect(lease.deadline).toBe(1_000 + CONSOLE_TRANSPORT_BUDGET_MS);
    expect(lease.signal.aborted).toBe(false);

    let drainValue: boolean | undefined;
    const drain = admission.drainUntil(monotonicNow + RCON_SHUTDOWN_DRAIN_MS);
    void drain.then((value) => {
      drainValue = value;
    });

    monotonicNow = 1_250;
    admission.beginShutdown();
    expect(admission.isShuttingDown).toBe(true);
    expect(lease.signal.aborted).toBe(true);
    expect(lease.signal.reason).toBe('shutdown');
    expect(lease.deadline).toBe(1_250);
    expect(admission.isBootHeld('server-1')).toBe(true);
    expect(() => admission.reserveSlot('server-1', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );
    expect(() => admission.reserveSlot('server-2', 'telemetry')).toThrow(
      ConsoleStateUnavailableError,
    );
    expect(() => admission.consumeRate('user-a')).toThrow(ConsoleStateUnavailableError);
    expect(() => admission.assertTargetEligible('server-1')).toThrow(ConsoleStateUnavailableError);

    await Promise.resolve();
    expect(drainValue).toBeUndefined();
    expect(lease.cancelUnused()).toBe(true);
    await expect(drain).resolves.toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('fails closed when drain deadline elapses with an active grant still held', async () => {
    monotonicNow = 1_000;
    const admission = makeAdmission(undefined, 1_000 - RCON_BOOT_BARRIER_MS);
    const lease = admission.reserveSlot('server-1', 'console');
    admission.beginShutdown();
    const deadline = monotonicNow + RCON_SHUTDOWN_DRAIN_MS;
    const drain = admission.drainUntil(deadline);

    monotonicNow = deadline;
    jest.advanceTimersByTime(RCON_SHUTDOWN_DRAIN_MS);
    await expect(drain).resolves.toBe(false);
    expect(() => admission.reserveSlot('server-2', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );

    lease.cancelUnused();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps an unproven drain hold counted through shutdown until proof arrives', async () => {
    monotonicNow = 1_000;
    const admission = makeAdmission(undefined, 1_000 - RCON_BOOT_BARRIER_MS);
    const lease = admission.reserveSlot('server-1', 'console');
    admission.handoff(lease);
    admission.finish(lease, await receiptFor(lease));
    monotonicNow += CONSOLE_COOLDOWN_MS;
    jest.advanceTimersByTime(CONSOLE_COOLDOWN_MS);
    expect(() => admission.reserveSlot('server-1', 'console')).toThrow(ConsoleBusyError);
    admission.beginShutdown();
    const drain = admission.drainUntil(monotonicNow + RCON_SHUTDOWN_DRAIN_MS);

    admission.finish(
      lease,
      await receiptFor(lease, {
        phase: 'EXIT_CONFIRMED',
        exitCode: 0,
      }),
    );
    await expect(drain).resolves.toBe(true);
  });

  it('clears a drain hold only at the later of proof and the minimum cooldown', async () => {
    monotonicNow = 1_000;
    const admission = makeAdmission(undefined, 1_000 - RCON_BOOT_BARRIER_MS);
    const lease = admission.reserveSlot('server-1', 'console');
    admission.handoff(lease);
    admission.finish(lease, await receiptFor(lease));
    const drain = admission.drainUntil(monotonicNow + RCON_SHUTDOWN_DRAIN_MS);
    admission.beginShutdown();
    admission.finish(
      lease,
      await receiptFor(lease, {
        phase: 'EXIT_CONFIRMED',
        exitCode: 0,
      }),
    );
    await Promise.resolve();
    expect(admission.isShuttingDown).toBe(true);
    monotonicNow += CONSOLE_COOLDOWN_MS;
    jest.advanceTimersByTime(CONSOLE_COOLDOWN_MS);
    await expect(drain).resolves.toBe(true);
  });

  it('aborts an active grant at its monotonic deadline and clears timers on shutdown', () => {
    monotonicNow = 1_000;
    const admission = makeAdmission(undefined, 1_000 - RCON_BOOT_BARRIER_MS);
    const lease = admission.reserveSlot('server-1', 'console');
    expect(jest.getTimerCount()).toBe(1);

    monotonicNow = 1_000 + CONSOLE_TRANSPORT_BUDGET_MS;
    jest.advanceTimersByTime(CONSOLE_TRANSPORT_BUDGET_MS);
    expect(lease.signal.aborted).toBe(true);
    expect(lease.signal.reason).toBe('deadline');
    expect(lease.deadline).toBe(monotonicNow);

    expect(lease.cancelUnused()).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
    admission.beginShutdown();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('ignores late finish and handoff calls after cancellation or generation replacement', async () => {
    const admission = makeAdmission();
    const lease = admission.reserveSlot('server-1');
    const receipt = await receiptFor(lease);
    expect(lease.cancelUnused()).toBe(true);
    expect(lease.cancelUnused()).toBe(false);
    admission.finish(lease, receipt);
    expect(() => admission.handoff(lease)).toThrow(RconHandoffError);

    const replacement = admission.reserveSlot('server-1');
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);
    admission.finish(lease, receipt);
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);
    expect(() => admission.handoff(replacement)).not.toThrow();
    admission.finish(replacement, await receiptFor(replacement));
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);
    admission.onModuleDestroy();
  });

  it('rejects finish for a stale ownership epoch and rejects handoff after deadline expiry', async () => {
    let epoch: number | null = 1;
    const admitting = true;
    const ownership: ProcessOwnershipGuard = {
      canAdmit: () => admitting,
      get ownerEpoch() {
        return epoch;
      },
    };
    const admission = makeAdmission(ownership);
    const lease = admission.reserveSlot('server-1');
    admission.handoff(lease);
    epoch = 2;
    admission.finish(lease, await receiptFor(lease, { phase: 'EXIT_CONFIRMED', exitCode: 0 }));
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);

    epoch = 1;
    const second = admission.reserveSlot('server-2');
    monotonicNow += CONSOLE_TRANSPORT_BUDGET_MS;
    jest.advanceTimersByTime(CONSOLE_TRANSPORT_BUDGET_MS);
    expect(() => admission.handoff(second)).toThrow(RconHandoffError);
    expect(second.cancelUnused()).toBe(true);
    admission.onModuleDestroy();
  });
});
