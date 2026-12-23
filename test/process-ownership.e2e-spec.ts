import { spawnSync } from 'node:child_process';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import postgres from 'postgres';
import { ConsoleStateUnavailableError } from 'src/console/console.errors';
import {
  openPostgresOwnershipSession,
  PROCESS_OWNERSHIP_LOCK_KEY,
  ProcessOwnership,
  type ProcessOwnershipLogger,
  type ProcessOwnershipOptions,
  type ProcessOwnershipRow,
  type ProcessOwnershipSessionConfig,
} from 'src/servers/process-ownership';
import { RCON_BOOT_BARRIER_MS, RconAdmissionService } from 'src/servers/rcon-admission.service';
import { ShutdownCoordinator } from 'src/servers/shutdown-coordinator';
import { assertSafeTestDatabase } from './test-database';

jest.setTimeout(20_000);

const silentLogger: ProcessOwnershipLogger = {
  log: () => {},
  warn: () => {},
  error: () => {},
};

const makeOwnership = (
  databaseUrl: string,
  options?: Partial<ProcessOwnershipOptions>,
): ProcessOwnership =>
  new ProcessOwnership({ databaseUrl, logger: silentLogger, connectTimeoutSeconds: 5, ...options });

const sleep = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const openAdmission = (ownership: ProcessOwnership): RconAdmissionService =>
  new RconAdmissionService(ownership, {
    now: () => RCON_BOOT_BARRIER_MS,
    bootStartedAt: 0,
    allowLegacyUnorderedReserve: true,
  });

const holdingLockCount = async (sql: postgres.Sql): Promise<number> => {
  const rows = await sql<{ count: number }[]>`
    SELECT count(*)::int AS count
      FROM pg_locks
     WHERE locktype = 'advisory'
       AND granted
       AND classid::bigint = ${Math.floor(PROCESS_OWNERSHIP_LOCK_KEY / 4_294_967_296)}
       AND objid::bigint = ${PROCESS_OWNERSHIP_LOCK_KEY % 4_294_967_296}
  `;
  return rows[0]?.count ?? 0;
};

const lockHolderPid = async (sql: postgres.Sql): Promise<number | undefined> => {
  const rows = await sql<{ pid: number }[]>`
    SELECT pid
      FROM pg_locks
     WHERE locktype = 'advisory'
       AND granted
       AND classid::bigint = ${Math.floor(PROCESS_OWNERSHIP_LOCK_KEY / 4_294_967_296)}
       AND objid::bigint = ${PROCESS_OWNERSHIP_LOCK_KEY % 4_294_967_296}
     LIMIT 1
  `;
  return rows[0]?.pid;
};

const deferred = () => {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const parseProbeOutput = (stdout: string): boolean => {
  const parsed: unknown = JSON.parse(stdout);
  if (typeof parsed !== 'object' || parsed === null || !('acquired' in parsed)) {
    throw new Error('unexpected advisory lock probe output');
  }
  return parsed.acquired === true;
};

/**
 * Literal second OS process: fresh session attempts pg_try_advisory_lock(7334)
 * and immediately releases it when granted.
 */
const probeAdvisoryLockInSecondProcess = (databaseUrl: string): boolean => {
  const script = [
    "import postgres from 'postgres';",
    'const sql = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });',
    'try {',
    '  const key = Number(process.env.PROBE_OWNERSHIP_LOCK_KEY);',
    "  const rows = await sql.unsafe('SELECT pg_try_advisory_lock($1::bigint) AS acquired', [key]);",
    '  const acquired = rows[0]?.acquired === true;',
    "  if (acquired) await sql.unsafe('SELECT pg_advisory_unlock($1::bigint)', [key]);",
    '  process.stdout.write(JSON.stringify({ acquired }));',
    '} finally {',
    '  await sql.end({ timeout: 2 });',
    '}',
  ].join('\n');

  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      TEST_DATABASE_URL: databaseUrl,
      PROBE_OWNERSHIP_LOCK_KEY: String(PROCESS_OWNERSHIP_LOCK_KEY),
    },
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (result.error !== undefined) {
    throw new Error(`advisory lock probe process failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`advisory lock probe process exited with status ${result.status}`);
  }
  return parseProbeOutput(result.stdout);
};

describe('Process ownership advisory lock 7334 (PostgreSQL e2e)', () => {
  let sql: postgres.Sql;
  let testDatabaseUrl: string;
  const created: ProcessOwnership[] = [];

  const track = (ownership: ProcessOwnership): ProcessOwnership => {
    created.push(ownership);
    return ownership;
  };

  beforeAll(async () => {
    testDatabaseUrl = assertSafeTestDatabase();
    sql = postgres(testDatabaseUrl, { max: 1, onnotice: () => {} });
    await sql`SELECT 1`;
  });

  afterEach(async () => {
    for (const ownership of created.splice(0)) {
      await ownership.teardown();
    }
  });

  afterAll(async () => {
    await sql.end({ timeout: 2 });
  });

  it('refuses an overlapping second owner and admission until the first tears down, then admits', async () => {
    const first = track(makeOwnership(testDatabaseUrl));
    const second = track(makeOwnership(testDatabaseUrl));

    await expect(first.startup()).resolves.toEqual({ ok: true });
    expect(first.state).toBe('owned');
    expect(first.canAdmit()).toBe(true);
    expect(first.ownerEpoch).toBe(1);
    expect(await holdingLockCount(sql)).toBe(1);

    await expect(second.startup()).resolves.toEqual({ ok: false, reason: 'contention' });
    expect(second.state).toBe('idle');
    expect(second.canAdmit()).toBe(false);
    expect(second.ownerEpoch).toBeNull();

    const firstAdmission = openAdmission(first);
    const secondAdmission = openAdmission(second);
    expect(() => secondAdmission.consumeRate('user-a')).toThrow(ConsoleStateUnavailableError);
    expect(() => secondAdmission.reserveSlot('server-1', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );
    const firstLease = firstAdmission.reserveSlot('server-1', 'console');
    firstLease.cancelUnused();

    expect(probeAdvisoryLockInSecondProcess(testDatabaseUrl)).toBe(false);

    await expect(first.teardown()).resolves.toEqual({ drained: true });
    expect(first.state).toBe('released');
    expect(first.canAdmit()).toBe(false);
    expect(await holdingLockCount(sql)).toBe(0);
    expect(probeAdvisoryLockInSecondProcess(testDatabaseUrl)).toBe(true);

    await expect(second.startup()).resolves.toEqual({ ok: true });
    expect(second.canAdmit()).toBe(true);
    expect(second.ownerEpoch).toBe(1);
    expect(await holdingLockCount(sql)).toBe(1);
    const secondLease = secondAdmission.reserveSlot('server-1', 'console');
    secondLease.cancelUnused();

    await expect(second.teardown()).resolves.toEqual({ drained: true });
    expect(await holdingLockCount(sql)).toBe(0);
  });

  it('bars admission and keeps the lock through drain, releasing only after drain resolves', async () => {
    const first = track(makeOwnership(testDatabaseUrl));
    const second = track(makeOwnership(testDatabaseUrl));
    await expect(first.startup()).resolves.toEqual({ ok: true });
    const admission = openAdmission(first);

    const drainEntered = deferred();
    const drainGate = deferred();
    const teardownPromise = first.teardown(async () => {
      drainEntered.resolve();
      await drainGate.promise;
    });
    await drainEntered.promise;

    expect(first.state).toBe('shutting-down');
    expect(first.canAdmit()).toBe(false);
    expect(first.ownerEpoch).toBeNull();
    expect(() => admission.reserveSlot('server-1', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );
    await expect(second.startup()).resolves.toEqual({ ok: false, reason: 'contention' });
    expect(probeAdvisoryLockInSecondProcess(testDatabaseUrl)).toBe(false);
    expect(await holdingLockCount(sql)).toBe(1);

    drainGate.resolve();
    await expect(teardownPromise).resolves.toEqual({ drained: true });
    expect(first.state).toBe('released');
    expect(await holdingLockCount(sql)).toBe(0);

    await expect(second.startup()).resolves.toEqual({ ok: true });
    expect(second.canAdmit()).toBe(true);
    await expect(second.teardown()).resolves.toEqual({ drained: true });
  });

  it('closes the pinned connection even when the drain hook fails', async () => {
    const first = track(makeOwnership(testDatabaseUrl));
    const second = track(makeOwnership(testDatabaseUrl));
    await expect(first.startup()).resolves.toEqual({ ok: true });

    await expect(
      first.teardown(async () => {
        throw new Error('drain failed');
      }),
    ).resolves.toEqual({ drained: false });
    expect(first.state).toBe('released');
    expect(await holdingLockCount(sql)).toBe(0);

    await expect(second.startup()).resolves.toEqual({ ok: true });
  });

  it('invalidates ownership immediately when the pinned connection is lost', async () => {
    const first = track(makeOwnership(testDatabaseUrl));
    const second = track(makeOwnership(testDatabaseUrl));
    await expect(first.startup()).resolves.toEqual({ ok: true });
    const admission = openAdmission(first);

    const lost = new Promise<void>((resolve) => {
      first.onOwnershipLost(resolve);
    });
    const pid = await lockHolderPid(sql);
    if (pid === undefined) throw new Error('advisory lock holder session missing');
    await sql`SELECT pg_terminate_backend(${pid})`;
    await lost;

    expect(first.state).toBe('lost');
    expect(first.canAdmit()).toBe(false);
    expect(first.ownerEpoch).toBeNull();
    expect(() => admission.reserveSlot('server-1', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );
    expect(await holdingLockCount(sql)).toBe(0);
    expect(probeAdvisoryLockInSecondProcess(testDatabaseUrl)).toBe(true);

    await expect(second.startup()).resolves.toEqual({ ok: true });
    expect(await holdingLockCount(sql)).toBe(1);
    let now = 1_000;
    const successorAdmission = new RconAdmissionService(second, {
      now: () => now,
      bootStartedAt: 1_000,
      allowLegacyUnorderedReserve: true,
    });
    expect(successorAdmission.isBootHeld('server-1')).toBe(true);
    expect(() => successorAdmission.reserveSlot('server-1', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );
    now = successorAdmission.bootNotBefore - 1;
    expect(() => successorAdmission.reserveSlot('server-1', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );
    expect(() => admission.reserveSlot('server-2', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );
    now = successorAdmission.bootNotBefore;
    successorAdmission.reserveSlot('server-1', 'console').cancelUnused();
    await expect(first.teardown()).resolves.toEqual({ drained: true });
    expect(first.state).toBe('released');
  });

  it('holds boot barrier across real ownership and opens at the monotonic boundary while exempting new provisioning', async () => {
    let now = 1_000;
    const first = track(makeOwnership(testDatabaseUrl));
    await expect(first.startup()).resolves.toEqual({ ok: true });
    const admission = new RconAdmissionService(first, {
      now: () => now,
      bootStartedAt: 1_000,
      allowLegacyUnorderedReserve: true,
    });

    expect(admission.isBootHeld('pre-existing-server')).toBe(true);
    expect(() => admission.reserveSlot('pre-existing-server', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );
    admission.markProvisionedAfterBoot('brand-new-server');
    admission.reserveSlot('brand-new-server', 'console').cancelUnused();

    now = admission.bootNotBefore;
    admission.reserveSlot('pre-existing-server', 'console').cancelUnused();
    await expect(first.teardown()).resolves.toEqual({ drained: true });
  });

  it('holds lock 7334 through the coordinator drain and bars admission before closing Nest', async () => {
    const now = 1_000;
    const first = track(makeOwnership(testDatabaseUrl));
    const second = track(makeOwnership(testDatabaseUrl));
    await expect(first.startup()).resolves.toEqual({ ok: true });
    const admission = new RconAdmissionService(first, {
      now: () => now,
      bootStartedAt: 1_000 - RCON_BOOT_BARRIER_MS,
      allowLegacyUnorderedReserve: true,
    });
    const lease = admission.reserveSlot('server-1', 'console');
    const order: string[] = [];
    const coordinator = new ShutdownCoordinator({
      admission,
      ownership: first,
      closeApp: async () => {
        order.push('app:close');
        expect(await holdingLockCount(sql)).toBe(1);
      },
      now: () => now,
      logger: silentLogger,
    });

    const shutdown = coordinator.shutdown('signal');
    expect(admission.isShuttingDown).toBe(true);
    expect(lease.signal.aborted).toBe(true);
    expect(() => admission.reserveSlot('server-2', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );
    expect(await holdingLockCount(sql)).toBe(1);
    await expect(second.startup()).resolves.toEqual({ ok: false, reason: 'contention' });

    lease.cancelUnused();
    await expect(shutdown).resolves.toEqual({ drained: true, exitCode: 0 });
    expect(order).toEqual(['app:close']);
    expect(first.state).toBe('released');
    expect(await holdingLockCount(sql)).toBe(0);
    await expect(second.startup()).resolves.toEqual({ ok: true });
  });

  it('keeps lock 7334 and refuses Nest close when the coordinator cannot prove drain', async () => {
    const first = track(makeOwnership(testDatabaseUrl));
    const second = track(makeOwnership(testDatabaseUrl));
    await expect(first.startup()).resolves.toEqual({ ok: true });
    const admission = new RconAdmissionService(first, {
      now: () => performance.now(),
      bootStartedAt: performance.now() - RCON_BOOT_BARRIER_MS,
      allowLegacyUnorderedReserve: true,
    });
    const lease = admission.reserveSlot('server-1', 'console');
    const closeApp = jest.fn();
    const coordinator = new ShutdownCoordinator({
      admission,
      ownership: first,
      closeApp,
      drainBudgetMs: 120,
      logger: silentLogger,
    });

    await expect(coordinator.shutdown('signal')).resolves.toEqual({
      drained: false,
      exitCode: 1,
    });
    expect(closeApp).not.toHaveBeenCalled();
    expect(first.state).toBe('owned');
    expect(lease.signal.aborted).toBe(true);
    expect(() => admission.reserveSlot('server-2', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );
    expect(await holdingLockCount(sql)).toBe(1);
    await expect(second.startup()).resolves.toEqual({ ok: false, reason: 'contention' });
    lease.cancelUnused();
  });

  it('runs bounded heartbeats on the pinned connection, configures TCP keepalive, and stops timers on teardown', async () => {
    let heartbeatQueries = 0;
    let capturedConfig: ProcessOwnershipSessionConfig | undefined;
    const keepAliveSpy = jest.spyOn(net.Socket.prototype, 'setKeepAlive');
    try {
      const ownership = track(
        makeOwnership(testDatabaseUrl, {
          keepAliveSeconds: 12,
          heartbeatIntervalMs: 70,
          heartbeatTimeoutMs: 500,
          heartbeatFailureThreshold: 2,
          sessionFactory: async (config) => {
            capturedConfig = config;
            const base = await openPostgresOwnershipSession(config);
            return {
              query: (statement) => {
                if (statement === 'SELECT 1 AS alive') heartbeatQueries += 1;
                return base.query(statement);
              },
              release: () => base.release(),
              close: () => base.close(),
            };
          },
        }),
      );

      await expect(ownership.startup()).resolves.toEqual({ ok: true });
      expect(capturedConfig).toMatchObject({
        connectTimeoutSeconds: 5,
        queryTimeoutMs: 2_000,
        keepAliveSeconds: 12,
      });
      expect(keepAliveSpy).toHaveBeenCalledWith(true, 12_000);
      expect(ownership.state).toBe('owned');

      await sleep(320);
      expect(heartbeatQueries).toBeGreaterThanOrEqual(2);
      expect(ownership.state).toBe('owned');
      expect(ownership.canAdmit()).toBe(true);

      await expect(ownership.teardown()).resolves.toEqual({ drained: true });
      expect(ownership.state).toBe('released');
      expect(await holdingLockCount(sql)).toBe(0);
      const afterTeardown = heartbeatQueries;
      await sleep(220);
      expect(heartbeatQueries).toBe(afterTeardown);
    } finally {
      keepAliveSpy.mockRestore();
    }
  });

  it('invalidates a silent heartbeat stall, aborts admission through shutdown, and never overlaps the successor', async () => {
    const stalledHeartbeat = new Promise<ProcessOwnershipRow[]>(() => {});
    const first = track(
      makeOwnership(testDatabaseUrl, {
        heartbeatIntervalMs: 80,
        heartbeatTimeoutMs: 40,
        heartbeatFailureThreshold: 1,
        sessionFactory: async (config) => {
          const base = await openPostgresOwnershipSession(config);
          return {
            query: (statement) =>
              statement === 'SELECT 1 AS alive' ? stalledHeartbeat : base.query(statement),
            release: () => base.release(),
            close: () => base.close(),
          };
        },
      }),
    );
    await expect(first.startup()).resolves.toEqual({ ok: true });

    const admission = new RconAdmissionService(first, {
      now: () => 1_000,
      bootStartedAt: 1_000 - RCON_BOOT_BARRIER_MS,
      allowLegacyUnorderedReserve: true,
    });
    const lease = admission.reserveSlot('server-1', 'console');
    const closeApp = jest.fn();
    const coordinator = new ShutdownCoordinator({
      admission,
      ownership: first,
      closeApp,
      now: () => 1_000,
      logger: silentLogger,
    });
    const lost = new Promise<void>((resolve) => {
      first.onOwnershipLost(() => {
        void coordinator.shutdown('ownership_lost');
        resolve();
      });
    });

    await lost;

    expect(first.state).toBe('lost');
    expect(first.canAdmit()).toBe(false);
    expect(first.ownerEpoch).toBeNull();
    expect(admission.isShuttingDown).toBe(true);
    expect(lease.signal.aborted).toBe(true);
    expect(() => admission.reserveSlot('server-1', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );
    expect(closeApp).not.toHaveBeenCalled();
    expect(await holdingLockCount(sql)).toBe(1);

    const second = track(makeOwnership(testDatabaseUrl));
    await expect(second.startup()).resolves.toEqual({ ok: false, reason: 'contention' });

    lease.cancelUnused();
    await expect(coordinator.shutdown('ownership_lost')).resolves.toEqual({
      drained: true,
      exitCode: 1,
    });
    expect(closeApp).toHaveBeenCalledTimes(1);
    expect(first.state).toBe('released');
    expect(await holdingLockCount(sql)).toBe(0);

    await expect(second.startup()).resolves.toEqual({ ok: true });
    expect(await holdingLockCount(sql)).toBe(1);
    let now = 1_000;
    const successorAdmission = new RconAdmissionService(second, {
      now: () => now,
      bootStartedAt: 1_000,
      allowLegacyUnorderedReserve: true,
    });
    expect(successorAdmission.isBootHeld('server-1')).toBe(true);
    expect(() => successorAdmission.reserveSlot('server-1', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );
    expect(() => admission.reserveSlot('server-2', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );
    now = successorAdmission.bootNotBefore - 1;
    expect(() => successorAdmission.reserveSlot('server-1', 'console')).toThrow(
      ConsoleStateUnavailableError,
    );
    now = successorAdmission.bootNotBefore;
    successorAdmission.reserveSlot('server-1', 'console').cancelUnused();
  });
});
