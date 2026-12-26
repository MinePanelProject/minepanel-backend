import { ConsoleStateUnavailableError } from 'src/console/console.errors';
import {
  RCON_BOOT_BARRIER_MS,
  RCON_SHUTDOWN_DRAIN_MS,
  RconAdmissionService,
  type RconSlotLease,
} from './rcon-admission.service';
import {
  DEFAULT_CLOSE_APP_TIMEOUT_MS,
  type ShutdownAdmission,
  ShutdownCoordinator,
  type ShutdownOwnership,
} from './shutdown-coordinator';

const deferred = <T>() => {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const silentLogger = { error: jest.fn(), warn: jest.fn() };

describe('ShutdownCoordinator', () => {
  beforeEach(() => {
    silentLogger.error.mockReset();
    silentLogger.warn.mockReset();
  });

  it('bars admission synchronously, waits for the drain barrier, then closes Nest before releasing ownership', async () => {
    const now = 1_000;
    const admission = new RconAdmissionService(undefined, {
      now: () => now,
      bootStartedAt: 1_000 - RCON_BOOT_BARRIER_MS,
      allowLegacyUnorderedReserve: true,
    });
    const lease = admission.reserveSlot('server-1', 'console');
    const order: string[] = [];
    const ownership: ShutdownOwnership = {
      teardown: jest.fn(async (drain?: () => Promise<void> | void) => {
        order.push('ownership:teardown:start');
        await drain?.();
        order.push('ownership:teardown:release');
        return { drained: true };
      }),
    };
    const closeApp = jest.fn(async () => {
      order.push('app:close');
    });
    const coordinator = new ShutdownCoordinator({
      admission,
      ownership,
      closeApp,
      now: () => now,
      logger: silentLogger,
    });

    const shutdown = coordinator.shutdown('signal');
    expect(admission.isShuttingDown).toBe(true);
    expect(lease.signal.aborted).toBe(true);
    expect(() => admission.reserveSlot('server-2', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );
    expect(ownership.teardown).not.toHaveBeenCalled();
    expect(closeApp).not.toHaveBeenCalled();

    await Promise.resolve();
    expect(ownership.teardown).not.toHaveBeenCalled();
    lease.cancelUnused();
    await expect(shutdown).resolves.toEqual({ drained: true, exitCode: 0 });

    expect(order).toEqual(['ownership:teardown:start', 'app:close', 'ownership:teardown:release']);
    expect(ownership.teardown).toHaveBeenCalledTimes(1);
    expect(closeApp).toHaveBeenCalledTimes(1);
  });

  it('exits unclean without closing Nest or releasing ownership when drain is unproven', async () => {
    const now = 5_000;
    const admission: ShutdownAdmission = {
      beginShutdown: jest.fn(),
      drainUntil: jest.fn().mockResolvedValue(false),
    };
    const ownership: ShutdownOwnership = { teardown: jest.fn() };
    const closeApp = jest.fn();
    const coordinator = new ShutdownCoordinator({
      admission,
      ownership,
      closeApp,
      now: () => now,
      drainBudgetMs: 1_234,
      logger: silentLogger,
    });

    await expect(coordinator.shutdown('signal')).resolves.toEqual({
      drained: false,
      exitCode: 1,
    });
    expect(admission.beginShutdown).toHaveBeenCalledTimes(1);
    expect(admission.drainUntil).toHaveBeenCalledWith(now + 1_234);
    expect(ownership.teardown).not.toHaveBeenCalled();
    expect(closeApp).not.toHaveBeenCalled();
    expect(silentLogger.error).toHaveBeenCalledTimes(1);
  });

  it('fails closed when drain rejects and uses the transport plus cooldown budget by default', async () => {
    const now = 10_000;
    const admission: ShutdownAdmission = {
      beginShutdown: jest.fn(),
      drainUntil: jest.fn().mockRejectedValue(new Error('drain unavailable')),
    };
    const ownership: ShutdownOwnership = { teardown: jest.fn() };
    const closeApp = jest.fn();
    const coordinator = new ShutdownCoordinator({
      admission,
      ownership,
      closeApp,
      now: () => now,
      logger: silentLogger,
    });

    await expect(coordinator.shutdown('signal')).resolves.toEqual({
      drained: false,
      exitCode: 1,
    });
    expect(admission.drainUntil).toHaveBeenCalledWith(now + RCON_SHUTDOWN_DRAIN_MS);
    expect(ownership.teardown).not.toHaveBeenCalled();
    expect(closeApp).not.toHaveBeenCalled();
  });

  it('runs admission shutdown, drain, closeApp and ownership teardown exactly once for repeated requests', async () => {
    const drainGate = deferred<boolean>();
    const admission: ShutdownAdmission = {
      beginShutdown: jest.fn(),
      drainUntil: jest.fn(() => drainGate.promise),
    };
    const order: string[] = [];
    const ownership: ShutdownOwnership = {
      teardown: jest.fn(async (drain?: () => Promise<void> | void) => {
        await drain?.();
        order.push('ownership:release');
        return { drained: true };
      }),
    };
    const closeApp = jest.fn(async () => {
      order.push('app:close');
    });
    const coordinator = new ShutdownCoordinator({
      admission,
      ownership,
      closeApp,
      drainBudgetMs: 100,
      logger: silentLogger,
    });

    const first = coordinator.shutdown('signal');
    const second = coordinator.shutdown('signal');
    const third = coordinator.shutdown('ownership_lost');
    expect(admission.beginShutdown).toHaveBeenCalledTimes(1);
    expect(admission.drainUntil).toHaveBeenCalledTimes(1);
    expect(first).toBe(second);
    expect(second).toBe(third);

    drainGate.resolve(true);
    await expect(Promise.all([first, second, third])).resolves.toEqual([
      { drained: true, exitCode: 0 },
      { drained: true, exitCode: 0 },
      { drained: true, exitCode: 0 },
    ]);
    expect(ownership.teardown).toHaveBeenCalledTimes(1);
    expect(closeApp).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['app:close', 'ownership:release']);
  });

  it('reports unclean exit for ownership loss even after a proven drain', async () => {
    const admission: ShutdownAdmission = {
      beginShutdown: jest.fn(),
      drainUntil: jest.fn().mockResolvedValue(true),
    };
    const ownership: ShutdownOwnership = {
      teardown: jest.fn(async (drain?: () => Promise<void> | void) => {
        await drain?.();
        return { drained: true };
      }),
    };
    const closeApp = jest.fn();
    const coordinator = new ShutdownCoordinator({
      admission,
      ownership,
      closeApp,
      logger: silentLogger,
    });

    await expect(coordinator.shutdown('ownership_lost')).resolves.toEqual({
      drained: true,
      exitCode: 1,
    });
    expect(closeApp).toHaveBeenCalledTimes(1);
    expect(ownership.teardown).toHaveBeenCalledTimes(1);
  });

  it('still releases ownership after an app close failure but reports unclean exit', async () => {
    const admission: ShutdownAdmission = {
      beginShutdown: jest.fn(),
      drainUntil: jest.fn().mockResolvedValue(true),
    };
    const teardown = jest.fn(async (drain?: () => Promise<void> | void) => {
      let drained = true;
      try {
        await drain?.();
      } catch {
        drained = false;
      }
      return { drained };
    });
    const closeApp = jest.fn(async () => {
      throw new Error('db close failed');
    });
    const coordinator = new ShutdownCoordinator({
      admission,
      ownership: { teardown },
      closeApp,
      logger: silentLogger,
    });

    await expect(coordinator.shutdown('signal')).resolves.toEqual({
      drained: false,
      exitCode: 1,
    });
    expect(teardown).toHaveBeenCalledTimes(1);
    expect(closeApp).toHaveBeenCalledTimes(1);
  });

  it('releases the lease shape only after shutdown callers observe the abort reason', async () => {
    const now = 2_000;
    const admission = new RconAdmissionService(undefined, {
      now: () => now,
      bootStartedAt: 2_000 - RCON_BOOT_BARRIER_MS,
      allowLegacyUnorderedReserve: true,
    });
    const lease: RconSlotLease = admission.reserveSlot('telemetry-1', 'telemetry');
    expect(lease.lane).toBe('telemetry');
    const coordinator = new ShutdownCoordinator({
      admission,
      ownership: { teardown: jest.fn().mockResolvedValue({ drained: true }) },
      closeApp: jest.fn(),
      now: () => now,
      logger: silentLogger,
    });

    const pending = coordinator.shutdown('signal');
    expect(lease.signal.reason).toBe('shutdown');
    lease.cancelUnused();
    await expect(pending).resolves.toEqual({ drained: true, exitCode: 0 });
  });

  it('bounds a hung app close and still releases ownership with an unclean outcome', async () => {
    const admission: ShutdownAdmission = {
      beginShutdown: jest.fn(),
      drainUntil: jest.fn().mockResolvedValue(true),
    };
    const order: string[] = [];
    const ownership: ShutdownOwnership = {
      teardown: jest.fn(async (drain?: () => Promise<void> | void) => {
        order.push('ownership:start');
        let drained = true;
        try {
          await drain?.();
        } catch {
          drained = false;
          order.push('drain:failed');
        }
        order.push('ownership:release');
        return { drained };
      }),
    };
    const closeApp = jest.fn(() => new Promise<void>(() => {}));
    const coordinator = new ShutdownCoordinator({
      admission,
      ownership,
      closeApp,
      closeAppTimeoutMs: 25,
      logger: silentLogger,
    });

    const startedAt = Date.now();
    await expect(coordinator.shutdown('signal')).resolves.toEqual({
      drained: false,
      exitCode: 1,
    });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(closeApp).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['ownership:start', 'drain:failed', 'ownership:release']);
    expect(silentLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('app close exceeded 25ms'),
      'Shutdown',
    );
  });

  it('keeps the default app-close bound inside the lifecycle stop grace', () => {
    expect(DEFAULT_CLOSE_APP_TIMEOUT_MS).toBeGreaterThan(0);
    expect(DEFAULT_CLOSE_APP_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
  });
});
