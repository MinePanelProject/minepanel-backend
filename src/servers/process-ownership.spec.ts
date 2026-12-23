import { ConsoleStateUnavailableError } from 'src/console/console.errors';
import {
  PROCESS_OWNERSHIP_REFUSAL_MESSAGES,
  ProcessOwnership,
  type ProcessOwnershipLogger,
  type ProcessOwnershipRow,
  type ProcessOwnershipSession,
  type ProcessOwnershipSessionConfig,
} from './process-ownership';
import { RCON_BOOT_BARRIER_MS, RconAdmissionService } from './rcon-admission.service';
import { ShutdownCoordinator } from './shutdown-coordinator';

const makeLogger = (): jest.Mocked<ProcessOwnershipLogger> => ({
  log: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
});

const silentLogger: ProcessOwnershipLogger = {
  log: () => {},
  warn: () => {},
  error: () => {},
};

interface TestSession extends ProcessOwnershipSession {
  readonly queries: string[];
  releaseCalls: number;
  closeCalls: number;
}

type QueryHandler = (statement: string) => Promise<ProcessOwnershipRow[]>;

interface TestHarness {
  readonly session: TestSession;
  readonly emitClose: () => void;
  readonly setOnClose: (onClose: () => void) => void;
}

const makeSession = (handler: QueryHandler): TestHarness => {
  let onClose: () => void = () => {};
  const session: TestSession = {
    queries: [],
    releaseCalls: 0,
    closeCalls: 0,
    query: (statement) => {
      session.queries.push(statement);
      return handler(statement);
    },
    release: () => {
      session.releaseCalls += 1;
    },
    close: async () => {
      session.closeCalls += 1;
    },
  };
  return {
    session,
    emitClose: () => onClose(),
    setOnClose: (next) => {
      onClose = next;
    },
  };
};

const settledRows = (rows: ProcessOwnershipRow[]): Promise<ProcessOwnershipRow[]> =>
  Promise.resolve(rows);

const neverResolves = (): Promise<ProcessOwnershipRow[]> =>
  new Promise<ProcessOwnershipRow[]>(() => {});

describe('ProcessOwnership', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('does not admit work before the ownership lock is acquired', () => {
    const ownership = new ProcessOwnership({
      databaseUrl: 'postgresql://unused:***@127.0.0.1:1/unused',
      logger: makeLogger(),
    });

    expect(ownership.state).toBe('idle');
    expect(ownership.canAdmit()).toBe(false);
    expect(ownership.ownerEpoch).toBeNull();
  });

  it('fails closed with a safe log when the ownership database is unreachable', async () => {
    const logger = makeLogger();
    const ownership = new ProcessOwnership({
      databaseUrl: 'postgresql://secret_user:***@127.0.0.1:1/secret_db',
      logger,
      connectTimeoutSeconds: 1,
      queryTimeoutMs: 500,
    });

    await expect(ownership.startup()).resolves.toEqual({ ok: false, reason: 'error' });
    expect(ownership.state).toBe('idle');
    expect(ownership.canAdmit()).toBe(false);

    const logged = [...logger.log.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls]
      .flat()
      .join(' ');
    expect(logged).toContain(PROCESS_OWNERSHIP_REFUSAL_MESSAGES.error);
    expect(logged).not.toContain('secret_user');
    expect(logged).not.toContain('secret_pass');
    expect(logged).not.toContain('secret_db');
  });

  it('treats teardown before startup as a drained no-op', async () => {
    const ownership = new ProcessOwnership({
      databaseUrl: 'postgresql://unused:***@127.0.0.1:1/unused',
      logger: makeLogger(),
    });

    await expect(ownership.teardown()).resolves.toEqual({ drained: true });
    expect(ownership.canAdmit()).toBe(false);
  });

  it('invalidates ownership after a bounded silent heartbeat stall with no close event', async () => {
    jest.useFakeTimers();
    let monotonicNow = 0;
    const logger = makeLogger();
    const lost = jest.fn();
    const heartbeatQuery = neverResolves();
    let lockQueries = 0;
    let capturedConfig: ProcessOwnershipSessionConfig | undefined;
    const { session, setOnClose } = makeSession((statement) => {
      if (statement.includes('pg_try_advisory_lock')) {
        lockQueries += 1;
        return settledRows([{ acquired: true }]);
      }
      if (statement === 'SELECT 1 AS alive') return heartbeatQuery;
      return settledRows([]);
    });

    const ownership = new ProcessOwnership({
      databaseUrl: 'postgresql://unused:***@127.0.0.1:1/unused',
      logger,
      connectTimeoutSeconds: 3,
      queryTimeoutMs: 250,
      keepAliveSeconds: 15,
      heartbeatIntervalMs: 100,
      heartbeatTimeoutMs: 50,
      heartbeatFailureThreshold: 2,
      now: () => monotonicNow,
      sessionFactory: async (config) => {
        capturedConfig = config;
        setOnClose(config.onClose);
        return session;
      },
    });
    ownership.onOwnershipLost(lost);

    await expect(ownership.startup()).resolves.toEqual({ ok: true });
    expect(capturedConfig).toMatchObject({
      connectTimeoutSeconds: 3,
      queryTimeoutMs: 250,
      keepAliveSeconds: 15,
    });
    expect(ownership.state).toBe('owned');
    expect(ownership.ownerEpoch).toBe(1);
    expect(ownership.canAdmit()).toBe(true);
    expect(lockQueries).toBe(1);

    monotonicNow += 100;
    await jest.advanceTimersByTimeAsync(100);
    expect(session.queries.filter((query) => query === 'SELECT 1 AS alive')).toHaveLength(1);

    monotonicNow += 50;
    await jest.advanceTimersByTimeAsync(50);
    expect(ownership.state).toBe('owned');
    expect(lost).not.toHaveBeenCalled();

    monotonicNow += 100;
    await jest.advanceTimersByTimeAsync(100);
    monotonicNow += 50;
    await jest.advanceTimersByTimeAsync(50);

    // No close event was emitted: the timeout alone invalidated the owner epoch.
    expect(ownership.state).toBe('lost');
    expect(ownership.canAdmit()).toBe(false);
    expect(ownership.ownerEpoch).toBeNull();
    expect(lost).toHaveBeenCalledTimes(1);
    expect(session.closeCalls).toBe(0);
    expect(jest.getTimerCount()).toBe(0);

    // Never automatically reacquires or emits another heartbeat after loss.
    const heartbeatCalls = session.queries.filter((query) => query === 'SELECT 1 AS alive').length;
    const queriesAtLoss = session.queries.length;
    monotonicNow += 1_000;
    await jest.advanceTimersByTimeAsync(1_000);
    expect(lockQueries).toBe(1);
    expect(session.queries).toHaveLength(queriesAtLoss);
    expect(ownership.state).toBe('lost');

    await expect(ownership.teardown()).resolves.toEqual({ drained: true });
    expect(ownership.state).toBe('released');
    expect(session.closeCalls).toBe(1);
    expect(session.queries.some((query) => query.includes('pg_advisory_unlock'))).toBe(false);
    expect(heartbeatCalls).toBe(2);
  });

  it('invalidates ownership synchronously when the pinned connection emits close', async () => {
    jest.useFakeTimers();
    const monotonicNow = 0;
    const lost = jest.fn();
    const { session, emitClose, setOnClose } = makeSession((statement) => {
      if (statement.includes('pg_try_advisory_lock')) return settledRows([{ acquired: true }]);
      return settledRows([{ alive: true }]);
    });
    const ownership = new ProcessOwnership({
      databaseUrl: 'postgresql://unused:***@127.0.0.1:1/unused',
      logger: silentLogger,
      heartbeatIntervalMs: 100,
      heartbeatTimeoutMs: 50,
      now: () => monotonicNow,
      sessionFactory: async (config) => {
        setOnClose(config.onClose);
        return session;
      },
    });
    ownership.onOwnershipLost(lost);
    await ownership.startup();
    expect(jest.getTimerCount()).toBe(1);

    emitClose();

    expect(ownership.state).toBe('lost');
    expect(ownership.canAdmit()).toBe(false);
    expect(ownership.ownerEpoch).toBeNull();
    expect(lost).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);

    await ownership.teardown();
    expect(ownership.state).toBe('released');
    expect(session.releaseCalls).toBe(0);
    expect(session.closeCalls).toBe(1);
    expect(session.queries.some((query) => query.includes('pg_advisory_unlock'))).toBe(false);
  });

  it('keeps heartbeating while healthy and stops/unrefs timers on drain teardown', async () => {
    jest.useFakeTimers();
    let monotonicNow = 0;
    const { session, setOnClose } = makeSession((statement) => {
      if (statement.includes('pg_try_advisory_lock')) return settledRows([{ acquired: true }]);
      if (statement === 'SELECT 1 AS alive') return settledRows([{ alive: true }]);
      if (statement.includes('pg_advisory_unlock')) return settledRows([{ released: true }]);
      return settledRows([]);
    });
    const ownership = new ProcessOwnership({
      databaseUrl: 'postgresql://unused:***@127.0.0.1:1/unused',
      logger: silentLogger,
      heartbeatIntervalMs: 100,
      heartbeatTimeoutMs: 50,
      heartbeatFailureThreshold: 1,
      now: () => monotonicNow,
      sessionFactory: async (config) => {
        setOnClose(config.onClose);
        return session;
      },
    });
    await ownership.startup();
    expect(jest.getTimerCount()).toBe(1);

    for (let cycle = 0; cycle < 3; cycle += 1) {
      monotonicNow += 100;
      await jest.advanceTimersByTimeAsync(100);
    }
    expect(session.queries.filter((query) => query === 'SELECT 1 AS alive')).toHaveLength(3);
    expect(ownership.state).toBe('owned');

    let releaseDrain: () => void = () => {};
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const teardown = ownership.teardown(() => drain);
    expect(ownership.state).toBe('shutting-down');
    expect(ownership.canAdmit()).toBe(false);
    expect(ownership.ownerEpoch).toBeNull();
    expect(jest.getTimerCount()).toBe(0);
    expect(session.queries.some((query) => query.includes('pg_advisory_unlock'))).toBe(false);
    expect(session.closeCalls).toBe(0);

    releaseDrain();
    await expect(teardown).resolves.toEqual({ drained: true });
    expect(ownership.state).toBe('released');
    expect(session.queries.some((query) => query.includes('pg_advisory_unlock'))).toBe(true);
    expect(session.releaseCalls).toBe(1);
    expect(session.closeCalls).toBe(1);
    expect(jest.getTimerCount()).toBe(0);

    monotonicNow += 500;
    await jest.advanceTimersByTimeAsync(500);
    expect(session.queries.filter((query) => query === 'SELECT 1 AS alive')).toHaveLength(3);
  });

  it('unrefs heartbeat timers so ownership never holds the process open', async () => {
    const probe = setTimeout(() => {}, 1_000);
    const timerPrototype = Object.getPrototypeOf(probe);
    clearTimeout(probe);
    const unrefSpy = jest.spyOn(timerPrototype, 'unref');
    const { session, setOnClose } = makeSession((statement) => {
      if (statement.includes('pg_try_advisory_lock')) return settledRows([{ acquired: true }]);
      if (statement.includes('pg_advisory_unlock')) return settledRows([{ released: true }]);
      return settledRows([{ alive: true }]);
    });
    const ownership = new ProcessOwnership({
      databaseUrl: 'postgresql://unused:***@127.0.0.1:1/unused',
      logger: silentLogger,
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 1_000,
      sessionFactory: async (config) => {
        setOnClose(config.onClose);
        return session;
      },
    });
    await ownership.startup();
    expect(unrefSpy).toHaveBeenCalled();
    await ownership.teardown();
    expect(ownership.state).toBe('released');
  });

  it('fails startup closed when the pinned lock query exceeds its bounded timeout', async () => {
    jest.useFakeTimers();
    const logger = makeLogger();
    const { session, setOnClose } = makeSession((statement) => {
      if (statement.includes('pg_try_advisory_lock')) return neverResolves();
      return settledRows([]);
    });
    const ownership = new ProcessOwnership({
      databaseUrl: 'postgresql://unused:***@127.0.0.1:1/unused',
      logger,
      queryTimeoutMs: 40,
      sessionFactory: async (config) => {
        setOnClose(config.onClose);
        return session;
      },
    });

    const pending = ownership.startup();
    await jest.advanceTimersByTimeAsync(40);
    await expect(pending).resolves.toEqual({ ok: false, reason: 'error' });
    expect(ownership.state).toBe('idle');
    expect(ownership.canAdmit()).toBe(false);
    expect(session.closeCalls).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
    expect(logger.error.mock.calls.map(([message]) => message).join(' ')).toContain(
      PROCESS_OWNERSHIP_REFUSAL_MESSAGES.error,
    );
  });

  it('triggers synchronous shutdown admission abort when heartbeat loss occurs', async () => {
    jest.useFakeTimers();
    let monotonicNow = 1_000;
    const lost = jest.fn();
    const { session, setOnClose } = makeSession((statement) => {
      if (statement.includes('pg_try_advisory_lock')) return settledRows([{ acquired: true }]);
      if (statement === 'SELECT 1 AS alive') return neverResolves();
      return settledRows([]);
    });
    const ownership = new ProcessOwnership({
      databaseUrl: 'postgresql://unused:***@127.0.0.1:1/unused',
      logger: silentLogger,
      heartbeatIntervalMs: 100,
      heartbeatTimeoutMs: 50,
      heartbeatFailureThreshold: 1,
      now: () => monotonicNow,
      sessionFactory: async (config) => {
        setOnClose(config.onClose);
        return session;
      },
    });
    await expect(ownership.startup()).resolves.toEqual({ ok: true });

    const admission = new RconAdmissionService(ownership, {
      now: () => monotonicNow,
      bootStartedAt: 1_000 - RCON_BOOT_BARRIER_MS,
      allowLegacyUnorderedReserve: true,
    });
    const lease = admission.reserveSlot('server-1', 'console');
    const closeApp = jest.fn();
    const coordinator = new ShutdownCoordinator({
      admission,
      ownership,
      closeApp,
      now: () => monotonicNow,
      drainBudgetMs: 1_000,
      logger: silentLogger,
    });
    let shutdownOutcome: Promise<{ drained: boolean; exitCode: number }> | undefined;
    ownership.onOwnershipLost(() => {
      lost();
      shutdownOutcome = coordinator.shutdown('ownership_lost');
    });

    monotonicNow += 100;
    await jest.advanceTimersByTimeAsync(100);
    monotonicNow += 50;
    await jest.advanceTimersByTimeAsync(50);

    expect(lost).toHaveBeenCalledTimes(1);
    expect(ownership.state).toBe('lost');
    expect(ownership.canAdmit()).toBe(false);
    expect(admission.isShuttingDown).toBe(true);
    expect(lease.signal.aborted).toBe(true);
    expect(() => admission.reserveSlot('server-1', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );
    expect(closeApp).not.toHaveBeenCalled();
    expect(session.closeCalls).toBe(0);

    lease.cancelUnused();
    await Promise.resolve();
    await jest.advanceTimersByTimeAsync(0);
    if (shutdownOutcome === undefined) throw new Error('shutdown was not started');
    await expect(shutdownOutcome).resolves.toEqual({ drained: true, exitCode: 1 });
    expect(closeApp).toHaveBeenCalledTimes(1);
    expect(session.closeCalls).toBe(1);
    expect(ownership.state).toBe('released');
    expect(jest.getTimerCount()).toBe(0);
  });
});
