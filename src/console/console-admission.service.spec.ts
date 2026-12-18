import { ConsoleBusyError, ConsoleRateLimitError } from './console.errors';
import { ConsoleAdmissionService } from './console-admission.service';

describe('ConsoleAdmissionService', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-18T12:00:00Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('allows 6 commands per user per 60 seconds and resets the window', () => {
    const admission = new ConsoleAdmissionService();
    for (let attempt = 0; attempt < 6; attempt += 1) {
      expect(() => admission.consumeRate('user-a')).not.toThrow();
    }
    expect(() => admission.consumeRate('user-a')).toThrow(ConsoleRateLimitError);
    expect(() => admission.consumeRate('user-b')).not.toThrow();

    jest.setSystemTime(new Date('2026-12-18T12:01:00Z'));
    expect(() => admission.consumeRate('user-a')).not.toThrow();
  });

  it('allows 30 commands globally per 60 seconds across users', () => {
    const admission = new ConsoleAdmissionService();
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
    const admission = new ConsoleAdmissionService();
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
    const admission = new ConsoleAdmissionService();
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
    const admission = new ConsoleAdmissionService();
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

  it('clears cooldown timers on module destroy', () => {
    const admission = new ConsoleAdmissionService();
    admission.reserveSlot('server-1').release({ cooldown: true });
    expect(jest.getTimerCount()).toBe(1);
    admission.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
  });
});
