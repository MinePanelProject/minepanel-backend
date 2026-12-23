import { Test } from '@nestjs/testing';
import { CONSOLE_COOLDOWN_MS, CONSOLE_TRANSPORT_BUDGET_MS } from 'src/console/console.constants';
import {
  ConsoleBusyError,
  ConsoleRateLimitError,
  ConsoleStateUnavailableError,
} from 'src/console/console.errors';
import { PROCESS_OWNERSHIP, type ProcessOwnershipGuard } from './process-ownership';
import {
  RCON_ADMISSION_OPTIONS,
  RCON_BOOT_BARRIER_MIN_MS,
  RCON_BOOT_BARRIER_MS,
  RCON_SHUTDOWN_DRAIN_MS,
  type RconAdmissionOptions,
  RconAdmissionService,
} from './rcon-admission.service';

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

  it('allows 6 commands per user per 60 seconds and resets the window', () => {
    const admission = makeAdmission();
    for (let attempt = 0; attempt < 6; attempt += 1) {
      expect(() => admission.consumeRate('user-a')).not.toThrow();
    }
    expect(() => admission.consumeRate('user-a')).toThrow(ConsoleRateLimitError);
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

  it('enforces one slot per server and four global slots', () => {
    const admission = makeAdmission();
    const leases = ['server-1', 'server-2', 'server-3', 'server-4'].map((id) =>
      admission.reserveSlot(id),
    );
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);
    expect(() => admission.reserveSlot('server-5')).toThrow(ConsoleRateLimitError);

    leases[0]?.release({ cooldown: false });
    expect(() => admission.reserveSlot('server-5')).not.toThrow();
    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleRateLimitError);

    leases[1]?.release({ cooldown: false });
    expect(() => admission.reserveSlot('server-1')).not.toThrow();
  });

  it('holds server and global slots through the 10 second cooldown', () => {
    const admission = makeAdmission();
    const first = admission.reserveSlot('server-1');
    first.release({ cooldown: true });
    first.release({ cooldown: false });

    expect(() => admission.reserveSlot('server-1')).toThrow(ConsoleBusyError);

    const others = ['server-2', 'server-3', 'server-4'].map((id) => admission.reserveSlot(id));
    expect(() => admission.reserveSlot('server-5')).toThrow(ConsoleRateLimitError);

    jest.advanceTimersByTime(10_000);
    expect(() => admission.reserveSlot('server-1')).not.toThrow();
    for (const lease of others) lease.release({ cooldown: false });
  });

  it('shares four foreground slots, limits playerRead/telemetry to one each and blocks same server across lanes including cooldown', () => {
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
    telemetry.release({ cooldown: false });
    const c4 = admission.reserveSlot('console-4', 'console');
    expect(() => admission.reserveSlot('tele-1', 'telemetry')).toThrow(ConsoleRateLimitError);
    firstRead.release({ cooldown: true });
    expect(() => admission.reserveSlot('player-1', 'telemetry')).toThrow(ConsoleBusyError);
    expect(() => admission.reserveSlot('player-2', 'playerRead')).toThrow(ConsoleRateLimitError);
    c2.release({ cooldown: false });
    c3.release({ cooldown: false });
    c4.release({ cooldown: false });
    jest.advanceTimersByTime(10_000);
    expect(() => admission.reserveSlot('player-2', 'playerRead')).not.toThrow();
  });

  it('keeps cross-server lanes noninterfering and telemetry self-excluded from slot leaks', () => {
    const admission = makeAdmission();
    const a = admission.reserveSlot('server-a', 'telemetry');
    const b = admission.reserveSlot('server-b', 'console');
    expect(() => admission.reserveSlot('server-c', 'playerRead')).not.toThrow();
    a.release({ cooldown: false });
    expect(() => admission.reserveSlot('server-a', 'telemetry')).not.toThrow();
    b.release({ cooldown: false });
  });

  it('clears cooldown timers on module destroy', () => {
    const admission = makeAdmission();
    admission.reserveSlot('server-1').release({ cooldown: true });
    expect(jest.getTimerCount()).toBe(1);
    admission.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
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
        {
          provide: RCON_ADMISSION_OPTIONS,
          useValue: { now: () => monotonicNow, bootStartedAt: 0 },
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
      lease.release({ cooldown: false });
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
    lease.release({ cooldown: false });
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
    restarted.reserveSlot('old-1', 'console').release({ cooldown: false });
  });

  it('injects the boot start timestamp from the shared runtime options', async () => {
    monotonicNow = 1_000;
    const moduleRef = await Test.createTestingModule({
      providers: [
        RconAdmissionService,
        {
          provide: RCON_ADMISSION_OPTIONS,
          useValue: { now: () => monotonicNow, bootStartedAt: 1_000 },
        },
      ],
    }).compile();
    const admission = moduleRef.get(RconAdmissionService);

    expect(admission.bootNotBefore).toBe(1_000 + RCON_BOOT_BARRIER_MS);
    expect(() => admission.reserveSlot('server-1', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );
  });

  it('bars new admission synchronously on shutdown, aborts active grants and drains after release', async () => {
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
    lease.release({ cooldown: true });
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

    lease.release({ cooldown: false });
    expect(jest.getTimerCount()).toBe(0);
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

    lease.release({ cooldown: true });
    expect(jest.getTimerCount()).toBe(1);
    admission.beginShutdown();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('clears cooldown holds synchronously on shutdown so drain completes immediately', async () => {
    monotonicNow = 1_000;
    const admission = makeAdmission(undefined, 1_000 - RCON_BOOT_BARRIER_MS);
    const lease = admission.reserveSlot('server-1', 'console');
    lease.release({ cooldown: true });
    expect(jest.getTimerCount()).toBe(1);

    admission.beginShutdown();
    expect(jest.getTimerCount()).toBe(0);
    await expect(admission.drainUntil(monotonicNow)).resolves.toBe(true);
  });
});
