/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
/**
 * Focused B1 Phase 1 (chunk 4A) true-boundary PostgreSQL e2e: ordered
 * 7332 -> server FOR UPDATE -> local reservation, final synchronous re-read,
 * commit/rollback/unknown-ACK settlement and lifecycle/domain conflict gates.
 * Runs against real PG16/PG17 with migrations applied to TEST_DATABASE_URL.
 * Docker effects are stubbed; admission, locks, policy and SQL are real.
 */
import 'reflect-metadata';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { ConfigService } from '@nestjs/config';
import { eq } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { AuditService } from 'src/audit/audit.service';
import type { DrizzleDB } from 'src/db/db.module';
import * as schema from 'src/db/schema';
import type { DockerService } from 'src/docker/docker.service';
import { FileEnrollmentService } from 'src/filesystem/file-enrollment.service';
import { captureSealedEnrollment } from 'src/player-management/evidence/sealed-enrollment';
import { LIFECYCLE_LOCK_KEY } from 'src/servers/lifecycle-fence';
import type { ProcessOwnershipGuard } from 'src/servers/process-ownership';
import {
  RCON_BOOT_BARRIER_MS,
  type RconAdmissionOptions,
  RconAdmissionService,
  RconTargetBusyError,
} from 'src/servers/rcon-admission.service';
import { ServersService } from 'src/servers/servers.service';
import type { ServerTargetTuple } from 'src/servers/target-identity';
import { buildServerTargetTuple, SERVER_TARGET_TUPLE_FIELDS } from 'src/servers/target-identity';
import { SystemEventsService } from 'src/system-events/system-events.service';
import {
  makeSealedEnrollmentInput,
  makeSealedRegistryFor,
} from './support/player-read-enrollment-fixture';
import { assertSafeTestDatabase } from './test-database';

jest.setTimeout(40_000);

const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const tick = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 10));

const makeOwnership = (epoch: number | null = 1) => {
  let current = epoch;
  let admitting = epoch !== null;
  const guard: ProcessOwnershipGuard = {
    canAdmit: () => admitting,
    get ownerEpoch() {
      return current;
    },
  };
  return {
    guard,
    set(next: number | null) {
      current = next;
      admitting = next !== null;
    },
  };
};

const waitForLockWaiters = async (
  sql: postgres.Sql,
  expected: number,
  timeoutMs = 5_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count
        FROM pg_locks
       WHERE locktype = 'advisory'
         AND NOT granted
         AND classid::bigint = ${Math.floor(LIFECYCLE_LOCK_KEY / 4_294_967_296)}
         AND objid::bigint = ${LIFECYCLE_LOCK_KEY % 4_294_967_296}
    `;
    if ((rows[0]?.count ?? 0) >= expected) return;
    if (Date.now() > deadline) throw new Error(`expected ${expected} lock waiters`);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
};

describe('RCON ordered reservation and target fences (PostgreSQL e2e)', () => {
  let sql: postgres.Sql;
  let db: PostgresJsDatabase<typeof schema>;
  let ownerId: string;
  let nextPort = 28000;
  const trackedServers: string[] = [];
  const trackedUsers: string[] = [];

  const now = (): number => performance.now();

  const insertServer = async (
    overrides: Partial<schema.NewServer> = {},
  ): Promise<schema.Server> => {
    const id = crypto.randomUUID();
    const containerId = crypto.randomBytes(32).toString('hex');
    const [row] = await db
      .insert(schema.servers)
      .values({
        id,
        name: `e2e-${id.slice(0, 8)}`,
        provider: 'VANILLA',
        version: '1.21.1',
        port: nextPort++,
        containerId,
        status: 'RUNNING',
        maxPlayers: 20,
        difficulty: 'NORMAL',
        gamemode: 'SURVIVAL',
        pvp: true,
        memoryLimitMb: 1024,
        motd: null,
        levelSeed: null,
        onlineMode: true,
        viewDistance: 10,
        allowFlight: false,
        worldPath: '/data/world',
        ownerId,
        accessType: 'OPEN',
        ...overrides,
      })
      .returning();
    if (row === undefined) throw new Error('server insert failed');
    trackedServers.push(row.id);
    return row;
  };

  const tupleOf = (row: schema.Server): ServerTargetTuple => {
    const tuple = buildServerTargetTuple(row);
    if (tuple === null) throw new Error('invalid tuple fixture');
    return tuple;
  };

  const readEnrollmentFor = (row: schema.Server) => {
    const nowWall = Date.now();
    const nowMono = performance.now();
    const input = makeSealedEnrollmentInput({
      serverId: row.id,
      containerId: row.containerId ?? '',
      startedAt: '2026-01-01T00:00:00.000000000Z',
      imageId: `sha256:${'a'.repeat(64)}`,
      onlineMode: row.onlineMode === true,
      approvedAtEpochMs: nowWall - 1_000,
      expiresAtEpochMs: nowWall + 600_000,
    });
    const { registry, handle } = makeSealedRegistryFor(input);
    const captured = captureSealedEnrollment(registry, handle, 'roster.list', nowWall, nowMono);
    if (!captured.ok) throw new Error(`enrollment capture failed: ${captured.reason}`);
    return { capture: captured.capture, registry };
  };

  const admissionFor = (
    extra: Partial<RconAdmissionOptions> = {},
    ownership?: ProcessOwnershipGuard,
    dbOverride?: DrizzleDB,
  ): RconAdmissionService =>
    new RconAdmissionService(
      ownership,
      {
        now,
        bootStartedAt: now() - RCON_BOOT_BARRIER_MS,
        allowLegacyUnorderedReserve: true,
        ...extra,
      },
      dbOverride ?? (db as unknown as DrizzleDB),
    );

  type FakeDocker = {
    startContainer: jest.Mock<Promise<void>>;
    stopContainer: jest.Mock;
    executeRconCommand: jest.Mock;
    removeContainer: jest.Mock;
    findManagedContainer: jest.Mock;
    inspectContainer: jest.Mock;
    getHostInfo: jest.Mock;
    getHostDiskInfo: jest.Mock;
  };

  const fakeDocker = (overrides: Partial<FakeDocker> = {}): FakeDocker => ({
    startContainer: jest.fn(async (_id: string) => undefined),
    stopContainer: jest.fn().mockResolvedValue('stopped'),
    executeRconCommand: jest.fn().mockResolvedValue(undefined),
    removeContainer: jest.fn().mockResolvedValue(undefined),
    findManagedContainer: jest.fn().mockResolvedValue(null),
    inspectContainer: jest.fn().mockResolvedValue({
      id: 'unused',
      name: '/unused',
      image: 'itzg/minecraft-server',
      status: 'running',
      running: true,
      restartCount: 0,
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '',
      exitCode: 0,
      oomKilled: false,
    }),
    getHostInfo: jest.fn().mockResolvedValue({ totalRamMb: 8192, cpuCount: 8 }),
    getHostDiskInfo: jest.fn().mockResolvedValue({ totalDiskMb: 100_000, freeDiskMb: 50_000 }),
    ...overrides,
  });

  const serversService = (admission: RconAdmissionService, docker: FakeDocker): ServersService => {
    const config = new ConfigService({ STOP_WARN_SECONDS: '0' });
    return new ServersService(
      db as unknown as DrizzleDB,
      docker as unknown as DockerService,
      config,
      new AuditService(db as unknown as DrizzleDB),
      new SystemEventsService(db as unknown as DrizzleDB),
      admission,
    );
  };

  beforeAll(async () => {
    const url = assertSafeTestDatabase();
    sql = postgres(url, { max: 12, onnotice: () => {} });
    await sql`SELECT 1`;
    db = drizzle(sql, { schema });
    ownerId = crypto.randomUUID();
    const [owner] = await db
      .insert(schema.users)
      .values({
        id: ownerId,
        email: `${ownerId}@example.com`,
        username: `owner-${ownerId.slice(0, 8)}`,
        passwordHash: 'not-used',
        role: 'ADMIN',
        status: 'ACTIVE',
      })
      .returning();
    if (owner === undefined) throw new Error('owner insert failed');
    trackedUsers.push(owner.id);
  });

  afterEach(async () => {
    for (const id of trackedServers.splice(0)) {
      await db
        .delete(schema.serverBackups)
        .where(eq(schema.serverBackups.serverId, id))
        .catch(() => undefined);
      await db
        .delete(schema.serverRestores)
        .where(eq(schema.serverRestores.serverId, id))
        .catch(() => undefined);
      await db
        .delete(schema.serverFileOperations)
        .where(eq(schema.serverFileOperations.serverId, id))
        .catch(() => undefined);
      await db
        .delete(schema.serverFileEnrollment)
        .where(eq(schema.serverFileEnrollment.serverId, id))
        .catch(() => undefined);
      await db
        .delete(schema.schedulerRuns)
        .where(eq(schema.schedulerRuns.serverId, id))
        .catch(() => undefined);
      await db.delete(schema.servers).where(eq(schema.servers.id, id));
    }
  });

  afterAll(async () => {
    for (const id of trackedUsers.splice(0)) {
      await db.delete(schema.users).where(eq(schema.users.id, id));
    }
    await sql.end({ timeout: 5 });
  });

  it('grants only after real commit and charges capacity while commit acknowledgement is withheld', async () => {
    const server = await insertServer();
    const ackGate = deferred();
    let commitSeen = false;
    let withholdFirst = true;
    const realTransaction = db.transaction.bind(db);
    const seamDb = {
      ...(db as unknown as Record<string, unknown>),
      transaction: async (callback: Parameters<DrizzleDB['transaction']>[0]) => {
        const result = await realTransaction(callback as never);
        if (withholdFirst) {
          withholdFirst = false;
          commitSeen = true;
          await ackGate.promise;
        }
        return result;
      },
    } as unknown as DrizzleDB;
    const admission = admissionFor({ wallDeadlineMs: 400 }, undefined, seamDb);

    const pending = admission.reserve({
      lane: 'console',
      serverId: server.id,
      expectedTarget: tupleOf(server),
    });
    while (!commitSeen) await tick();
    // Real PG transaction has committed; the invocation has not seen the ACK.
    expect(() => admission.assertTargetIdleInTx({} as never, server.id)).toThrow(
      RconTargetBusyError,
    );
    const competing = await admission.reserve({
      lane: 'telemetry',
      serverId: server.id,
      expectedTarget: tupleOf(server),
    });
    expect(competing).toEqual({ granted: false, reason: 'busy' });

    const outcome = await pending;
    expect(outcome).toEqual({ granted: false, reason: 'unavailable' });
    ackGate.resolve();
    await tick();
    await tick();
    expect(() => admission.assertTargetIdleInTx({} as never, server.id)).not.toThrow();

    const successor = await admissionFor().reserve({
      lane: 'console',
      serverId: server.id,
      expectedTarget: tupleOf(server),
    });
    expect(successor.granted).toBe(true);
    if (successor.granted) successor.reservation.cancelUnused();
  });

  it('charges an installed provisional record until rollback settles, then revokes it', async () => {
    const server = await insertServer();
    const rollbackGate = deferred();
    let provisionalInstalled = false;
    const realTransaction = db.transaction.bind(db);
    // Force rollback after the callback installed its provisional record.
    const failingDb = {
      ...(db as unknown as Record<string, unknown>),
      transaction: async (callback: Parameters<DrizzleDB['transaction']>[0]) => {
        await realTransaction((async (tx) => {
          await (callback as (arg: unknown) => Promise<unknown>)(tx);
          provisionalInstalled = true;
          await rollbackGate.promise;
          throw new Error('forced rollback after provisional install');
        }) as never);
      },
    } as unknown as DrizzleDB;
    const admission = admissionFor({}, undefined, failingDb);

    const pending = admission.reserve({
      lane: 'console',
      serverId: server.id,
      expectedTarget: tupleOf(server),
    });
    while (!provisionalInstalled) await tick();
    expect(() => admission.assertTargetIdleInTx({} as never, server.id)).toThrow(
      RconTargetBusyError,
    );
    rollbackGate.resolve();
    const outcome = await pending;
    expect(outcome).toEqual({ granted: false, reason: 'unavailable' });
    expect(() => admission.assertTargetIdleInTx({} as never, server.id)).not.toThrow();
  });

  it('requires two lock waiters to deny after the final synchronous re-read (four records, no fifth)', async () => {
    const serverB = await insertServer();
    const serverC = await insertServer();
    const admission = admissionFor({ lockTimeoutMs: 3_000, statementTimeoutMs: 5_000 });
    const prefilled = [
      admission.reserveSlot(crypto.randomUUID(), 'console'),
      admission.reserveSlot(crypto.randomUUID(), 'telemetry'),
      admission.reserveSlot(crypto.randomUUID(), 'console'),
    ];

    const blocker = await sql.reserve();
    await blocker`BEGIN`;
    await blocker`SELECT pg_advisory_xact_lock(${LIFECYCLE_LOCK_KEY})`;

    const first = admission.reserve({
      lane: 'console',
      serverId: serverB.id,
      expectedTarget: tupleOf(serverB),
    });
    const second = admission.reserve({
      lane: 'console',
      serverId: serverC.id,
      expectedTarget: tupleOf(serverC),
    });
    await waitForLockWaiters(sql, 2);
    await blocker`COMMIT`;
    await blocker.release();

    const outcomes = await Promise.all([first, second]);
    const granted = outcomes.filter((outcome) => outcome.granted);
    const denied = outcomes.filter((outcome) => !outcome.granted);
    expect(granted).toHaveLength(1);
    expect(denied).toEqual([{ granted: false, reason: 'capacity' }]);

    const extraServer = await insertServer();
    const extra = await admission.reserve({
      lane: 'console',
      serverId: extraServer.id,
      expectedTarget: tupleOf(extraServer),
    });
    expect(extra).toEqual({ granted: false, reason: 'capacity' });

    for (const lease of prefilled) lease.cancelUnused();
    if (granted[0]?.granted) granted[0].reservation.cancelUnused();
  });

  it('installs one entry when two lanes on the same server race behind the real lock', async () => {
    const server = await insertServer();
    const admission = admissionFor({ lockTimeoutMs: 3_000, statementTimeoutMs: 5_000 });
    const blocker = await sql.reserve();
    await blocker`BEGIN`;
    await blocker`SELECT pg_advisory_xact_lock(${LIFECYCLE_LOCK_KEY})`;

    const consolePending = admission.reserve({
      lane: 'console',
      serverId: server.id,
      expectedTarget: tupleOf(server),
    });
    const telemetryPending = admission.reserve({
      lane: 'telemetry',
      serverId: server.id,
      expectedTarget: tupleOf(server),
    });
    await waitForLockWaiters(sql, 2);
    await blocker`COMMIT`;
    await blocker.release();

    const outcomes = await Promise.all([consolePending, telemetryPending]);
    expect(outcomes.filter((outcome) => outcome.granted)).toHaveLength(1);
    expect(outcomes.filter((outcome) => !outcome.granted)).toEqual([
      { granted: false, reason: 'busy' },
    ]);
    for (const outcome of outcomes) {
      if (outcome.granted) outcome.reservation.cancelUnused();
    }
  });

  it('never installs a provisional record when shutdown, ownership loss or abort flips while waiting on 7332', async () => {
    const server = await insertServer();
    const ownership = makeOwnership(1);
    const admission = admissionFor(
      { lockTimeoutMs: 3_000, statementTimeoutMs: 5_000 },
      ownership.guard,
    );
    const blocker = await sql.reserve();
    await blocker`BEGIN`;
    await blocker`SELECT pg_advisory_xact_lock(${LIFECYCLE_LOCK_KEY})`;

    const controller = new AbortController();
    const pending = admission.reserve({
      lane: 'console',
      serverId: server.id,
      expectedTarget: tupleOf(server),
      signal: controller.signal,
    });
    await waitForLockWaiters(sql, 1);
    controller.abort();
    await blocker`COMMIT`;
    await blocker.release();
    await expect(pending).resolves.toEqual({ granted: false, reason: 'unavailable' });
    expect(() => admission.assertTargetIdleInTx({} as never, server.id)).not.toThrow();

    const blocker2 = await sql.reserve();
    await blocker2`BEGIN`;
    await blocker2`SELECT pg_advisory_xact_lock(${LIFECYCLE_LOCK_KEY})`;
    const pending2 = admission.reserve({
      lane: 'console',
      serverId: server.id,
      expectedTarget: tupleOf(server),
      deadline: now() + 2_000,
    });
    await waitForLockWaiters(sql, 1);
    ownership.set(2);
    await blocker2`COMMIT`;
    await blocker2.release();
    await expect(pending2).resolves.toEqual({ granted: false, reason: 'unavailable' });
    expect(() => admission.assertTargetIdleInTx({} as never, server.id)).not.toThrow();
  });

  it('rejects every conflicting lifecycle claim with a typed 409 while a reservation is held', async () => {
    const running = await insertServer({ status: 'RUNNING' });
    const stopped = await insertServer({ status: 'STOPPED' });
    const admission = admissionFor();
    const docker = fakeDocker();
    const servers = serversService(admission, docker);
    const principal = { id: ownerId, role: 'ADMIN' as const };

    const granted = await admission.reserve({
      lane: 'console',
      serverId: running.id,
      expectedTarget: tupleOf(running),
    });
    expect(granted.granted).toBe(true);

    await expect(servers.stopServer(running.id, principal)).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ error: 'ServerBusy' }),
    });
    await expect(servers.restartServer(running.id, principal)).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ error: 'ServerBusy' }),
    });

    const stoppedLease = admission.reserveSlot(stopped.id, 'console');
    await expect(servers.startServer(stopped.id, principal)).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ error: 'ServerBusy' }),
    });
    await expect(servers.deleteServer(stopped.id, principal)).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ error: 'ServerBusy' }),
    });
    expect(docker.startContainer).not.toHaveBeenCalled();
    expect(docker.stopContainer).not.toHaveBeenCalled();
    expect(docker.removeContainer).not.toHaveBeenCalled();

    stoppedLease.cancelUnused();
    if (granted.granted) granted.reservation.cancelUnused();

    // After release the same claims proceed normally.
    await expect(servers.stopServer(running.id, principal)).resolves.toMatchObject({
      status: 'STOPPED',
    });
  });

  it('rejects a filesystem enrollment claim with FileEnrollmentBusy while a local ticket is held', async () => {
    const server = await insertServer({ status: 'STOPPED' });
    const admission = admissionFor();
    const enrollment = new FileEnrollmentService(
      db as unknown as DrizzleDB,
      new AuditService(db as unknown as DrizzleDB),
      new SystemEventsService(db as unknown as DrizzleDB),
      admission,
    );
    const lease = admission.reserveSlot(server.id, 'playerRead');
    await expect(
      enrollment.enroll(ownerId, server.id, crypto.randomUUID(), {
        helperEpoch: 'files-v1',
        workspaceDevice: '1',
        workspaceInode: '1',
      }),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ error: 'FileEnrollmentBusy' }),
    });
    lease.cancelUnused();
  });

  it('does not hold 7332 across blocked Docker I/O and excludes reads through the transitional status', async () => {
    const server = await insertServer({ status: 'STOPPED' });
    const admission = admissionFor({ lockTimeoutMs: 500, statementTimeoutMs: 1_500 });
    const startGate = deferred();
    const docker = fakeDocker({
      startContainer: jest.fn(async () => {
        await startGate.promise;
      }),
    });
    const servers = serversService(admission, docker);
    const principal = { id: ownerId, role: 'ADMIN' as const };

    const starting = servers.startServer(server.id, principal);
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (docker.startContainer.mock.calls.length > 0) break;
      await tick();
    }
    expect(docker.startContainer).toHaveBeenCalledTimes(1);

    // Server row is STARTING while Docker start is blocked; reserve does not wait on Docker.
    const [transitional] = await db
      .select()
      .from(schema.servers)
      .where(eq(schema.servers.id, server.id));
    expect(transitional?.status).toBe('STARTING');
    const deniedDuringStart = await admissionFor({ lockTimeoutMs: 500 }).reserve({
      lane: 'console',
      serverId: server.id,
      expectedTarget: tupleOf({ ...server, status: 'RUNNING' }),
    });
    expect(deniedDuringStart).toEqual({ granted: false, reason: 'target_unavailable' });

    // Conflicting lifecycle claim is rejected while transitional.
    await expect(servers.stopServer(server.id, principal)).rejects.toMatchObject({ status: 409 });

    startGate.resolve();
    await expect(starting).resolves.toMatchObject({ status: 'RUNNING' });
    const [running] = await db
      .select()
      .from(schema.servers)
      .where(eq(schema.servers.id, server.id));
    if (running === undefined) throw new Error('server missing');
    const granted = await admissionFor().reserve({
      lane: 'console',
      serverId: server.id,
      expectedTarget: tupleOf(running),
    });
    expect(granted.granted).toBe(true);
    if (granted.granted) granted.reservation.cancelUnused();
  });

  it('keeps reads excluded for RUNNING targets with an active durable fence until it is settled', async () => {
    const server = await insertServer({ status: 'RUNNING' });
    const admission = admissionFor();
    await db.insert(schema.serverBackups).values({
      id: crypto.randomUUID(),
      serverId: server.id,
      actorId: ownerId,
      requestId: null,
      idempotencyKey: crypto.randomUUID(),
      containerIdAtClaim: server.containerId,
      minecraftVersionAtClaim: server.version,
      archiveBudgetBytes: 1_000,
      status: 'AMBIGUOUS',
      deadlineAt: new Date(Date.now() + 60_000),
    });
    const enrollment = readEnrollmentFor(server);
    const blocked = await admission.reserve({
      lane: 'playerRead',
      serverId: server.id,
      expectedTarget: tupleOf(server),
      sealedEnrollment: enrollment.capture,
      sealedEnrollmentRegistry: enrollment.registry,
    });
    expect(blocked).toEqual({ granted: false, reason: 'busy' });

    await db
      .update(schema.serverBackups)
      .set({ status: 'SUCCEEDED' })
      .where(eq(schema.serverBackups.serverId, server.id));
    const granted = await admission.reserve({
      lane: 'playerRead',
      serverId: server.id,
      expectedTarget: tupleOf(server),
      sealedEnrollment: enrollment.capture,
      sealedEnrollmentRegistry: enrollment.registry,
    });
    expect(granted.granted).toBe(true);
    if (granted.granted) granted.reservation.cancelUnused();
  });

  it('rejects drift in each DB tuple field and ignores excluded display/timestamp fields', async () => {
    const server = await insertServer({ status: 'RUNNING' });
    const admission = admissionFor();
    let current = server;

    const reload = async (): Promise<schema.Server> => {
      const [row] = await db.select().from(schema.servers).where(eq(schema.servers.id, server.id));
      if (row === undefined) throw new Error('server missing');
      return row;
    };

    const mutations: Partial<Record<(typeof SERVER_TARGET_TUPLE_FIELDS)[number], unknown>> = {
      containerId: crypto.randomBytes(32).toString('hex'),
      status: 'STOPPED',
      provider: 'PAPER',
      version: '1.21.2',
      port: nextPort++,
      maxPlayers: 21,
      difficulty: 'HARD',
      gamemode: 'CREATIVE',
      pvp: false,
      memoryLimitMb: 1025,
      motd: 'changed',
      levelSeed: 'seed-2',
      onlineMode: false,
      viewDistance: 11,
      allowFlight: true,
      worldPath: '/data/world-2',
    };

    for (const field of SERVER_TARGET_TUPLE_FIELDS) {
      if (field === 'id') continue;
      const value = mutations[field];
      if (value === undefined) continue;
      const expected = tupleOf(current);
      await db
        .update(schema.servers)
        .set({ [field]: value } as Partial<schema.Server>)
        .where(eq(schema.servers.id, server.id));
      current = await reload();
      const outcome = await admission.reserve({
        lane: 'console',
        serverId: server.id,
        expectedTarget: expected,
      });
      expect(outcome).toEqual({ granted: false, reason: 'target_unavailable' });
      await db
        .update(schema.servers)
        .set({ [field]: server[field] } as Partial<schema.Server>)
        .where(eq(schema.servers.id, server.id));
      current = await reload();
    }

    // Excluded display/timestamp fields do not create a target conflict.
    const expected = tupleOf(current);
    await db
      .update(schema.servers)
      .set({ name: 'renamed display', accessType: 'PRIVATE', updatedAt: new Date() })
      .where(eq(schema.servers.id, server.id));
    const unchanged = await admission.reserve({
      lane: 'console',
      serverId: server.id,
      expectedTarget: expected,
    });
    expect(unchanged.granted).toBe(true);
    if (unchanged.granted) unchanged.reservation.cancelUnused();
  });

  it('enforces the boot barrier and ownership loss on both admission and conflicting claims', async () => {
    const server = await insertServer({ status: 'RUNNING' });
    const ownership = makeOwnership(null);
    const bootHeld = new RconAdmissionService(
      ownership.guard,
      { now: () => 1_000, bootStartedAt: 1_000 },
      db as unknown as DrizzleDB,
    );
    ownership.set(1);
    await expect(
      bootHeld.reserve({
        lane: 'console',
        serverId: server.id,
        expectedTarget: tupleOf(server),
      }),
    ).resolves.toEqual({ granted: false, reason: 'unavailable' });
    expect(() => bootHeld.assertTargetIdleInTx({} as never, server.id)).toThrow();

    const admission = admissionFor({}, ownership.guard);
    bootHeld.markProvisionedAfterBoot(server.id);
    ownership.set(null);
    await expect(
      admission.reserve({
        lane: 'console',
        serverId: server.id,
        expectedTarget: tupleOf(server),
      }),
    ).resolves.toEqual({ granted: false, reason: 'unavailable' });
    expect(() => admission.assertTargetIdleInTx({} as never, server.id)).toThrow();
  });
});
