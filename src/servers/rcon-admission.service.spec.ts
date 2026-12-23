import { Test } from '@nestjs/testing';
import {
  ConsoleBusyError,
  ConsoleRateLimitError,
  ConsoleStateUnavailableError,
} from 'src/console/console.errors';
import { PROCESS_OWNERSHIP, type ProcessOwnershipGuard } from './process-ownership';
import { RconAdmissionService } from './rcon-admission.service';

describe('RconAdmissionService', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-18T12:00:00Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('allows 6 commands per user per 60 seconds and resets the window', () => {
    const admission = new RconAdmissionService();
    for (let attempt = 0; attempt < 6; attempt += 1) {
      expect(() => admission.consumeRate('user-a')).not.toThrow();
    }
    expect(() => admission.consumeRate('user-a')).toThrow(ConsoleRateLimitError);
    expect(() => admission.consumeRate('user-b')).not.toThrow();

    jest.setSystemTime(new Date('2026-12-18T12:01:00Z'));
    expect(() => admission.consumeRate('user-a')).not.toThrow();
  });

  it('allows 30 commands globally per 60 seconds across users', () => {
    const admission = new RconAdmissionService();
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
    const admission = new RconAdmissionService();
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
    const admission = new RconAdmissionService();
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
    const admission = new RconAdmissionService();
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
    const admission = new RconAdmissionService();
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
    const admission = new RconAdmissionService();
    const a = admission.reserveSlot('server-a', 'telemetry');
    const b = admission.reserveSlot('server-b', 'console');
    expect(() => admission.reserveSlot('server-c', 'playerRead')).not.toThrow();
    a.release({ cooldown: false });
    expect(() => admission.reserveSlot('server-a', 'telemetry')).not.toThrow();
    b.release({ cooldown: false });
  });

  it('clears cooldown timers on module destroy', () => {
    const admission = new RconAdmissionService();
    admission.reserveSlot('server-1').release({ cooldown: true });
    expect(jest.getTimerCount()).toBe(1);
    admission.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('denies admission while process ownership is unavailable', () => {
    const unowned: ProcessOwnershipGuard = { canAdmit: () => false, ownerEpoch: null };
    const admission = new RconAdmissionService(unowned);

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
      providers: [RconAdmissionService, { provide: PROCESS_OWNERSHIP, useValue: unowned }],
    }).compile();
    const admission = moduleRef.get(RconAdmissionService);

    expect(() => admission.reserveSlot('server-1', 'telemetry')).toThrow(
      ConsoleStateUnavailableError,
    );
  });
});
