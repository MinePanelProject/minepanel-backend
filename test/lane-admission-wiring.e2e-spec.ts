/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
/**
 * B1 Phase 1 review fix: service-level true-boundary PostgreSQL e2e for the
 * shipped console and telemetry lanes. Exercises the real ConsoleBrokerService
 * and DockerPlayerTelemetrySource with the real ordered reservation, real
 * 7332/server-row locks and real DockerService transport (daemon stubbed), so
 * a lifecycle claim cannot commit between the idle check and the slot install,
 * and ownership/abort loss between reservation and exec.start dispatches zero
 * execs. Runs against PG16 and PG17.
 */
import 'reflect-metadata';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { ConfigService } from '@nestjs/config';
import { eq } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { AuditService } from 'src/audit/audit.service';
import { ConsoleTargetUnavailableError } from 'src/console/console.errors';
import { type ConsoleTransportOptions } from 'src/console/console.types';
import { ConsoleBrokerService } from 'src/console/console-broker.service';
import type { DrizzleDB } from 'src/db/db.module';
import * as schema from 'src/db/schema';
import { DockerService } from 'src/docker/docker.service';
import { DockerConsoleTransport } from 'src/docker/docker-console.transport';
import { DockerPlayerTelemetrySource } from 'src/player-telemetry/docker-player-telemetry-source';
import { PlayerCollectorLeaseService } from 'src/player-telemetry/player-collector-lease.service';
import { PlayerTelemetryCollectorService } from 'src/player-telemetry/player-telemetry-collector.service';
import { PlayerTelemetryWriter } from 'src/player-telemetry/player-telemetry-writer';
import {
  type FenceTx,
  LIFECYCLE_LOCK_KEY,
  lockLifecycle,
  lockServerRowForUpdate,
} from 'src/servers/lifecycle-fence';
import type { ProcessOwnershipGuard } from 'src/servers/process-ownership';
import {
  RCON_BOOT_BARRIER_MS,
  type RconAdmissionOptions,
  RconAdmissionService,
  RconTargetBusyError,
} from 'src/servers/rcon-admission.service';
import { ServersService } from 'src/servers/servers.service';
import { buildServerTargetTuple, type ServerTargetTuple } from 'src/servers/target-identity';
import { SystemEventsService } from 'src/system-events/system-events.service';
import { runtimeDriftCases } from './support/runtime-drift-cases';
import {
  makeRuntimeContainerInspect,
  RUNTIME_TEST_IMAGE_ID,
  RUNTIME_TEST_STARTED_AT_CANONICAL,
  runtimeBindSource,
  setInspectPath,
} from './support/runtime-inspect-fixture';
import { trustedExecutionReceipt } from './support/trusted-receipt-factory';
import { assertSafeTestDatabase } from './test-database';

jest.setTimeout(40_000);

const CONTAINER_STARTED_AT = '2026-01-01T00:00:00.000Z';
const CONTAINER_STARTED_AT_CANONICAL = RUNTIME_TEST_STARTED_AT_CANONICAL;

const tick = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 10));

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

const makeOwnership = () => {
  let epoch: number | null = 1;
  let admitting = true;
  const guard: ProcessOwnershipGuard = {
    canAdmit: () => admitting,
    get ownerEpoch() {
      return epoch;
    },
  };
  return {
    guard,
    lose(): void {
      admitting = false;
      epoch = 2;
    },
    restore(): void {
      admitting = true;
      epoch = 1;
    },
  };
};

type FakeDockerode = {
  getContainer: jest.Mock;
  getImage: jest.Mock;
};

const dockerServiceWith = (container: { inspect: jest.Mock; exec: jest.Mock }): DockerService => {
  const dockerode = {
    getContainer: jest.fn(() => container),
    getImage: jest.fn(() => ({
      inspect: jest.fn().mockResolvedValue({ Id: RUNTIME_TEST_IMAGE_ID }),
    })),
  } as FakeDockerode;
  return new DockerService(
    // SAFETY: DockerService only calls getContainer().inspect/exec and
    // getImage().inspect for the console/telemetry transport.
    dockerode as unknown as ConstructorParameters<typeof DockerService>[0],
    new ConfigService({}),
  );
};

describe('B1 Phase 1 service-level lane wiring (PostgreSQL e2e)', () => {
  let sql: postgres.Sql;
  let db: PostgresJsDatabase<typeof schema>;
  let ownerId: string;
  let nextPort = 29000;
  const trackedServers: string[] = [];
  let monotonicNow = performance.now();

  const insertServer = async (
    overrides: Partial<schema.NewServer> = {},
  ): Promise<schema.Server> => {
    const id = crypto.randomUUID();
    const containerId = crypto.randomBytes(32).toString('hex');
    const [row] = await db
      .insert(schema.servers)
      .values({
        id,
        name: `lane-${id.slice(0, 8)}`,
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

  const admissionFor = (
    ownership?: ProcessOwnershipGuard,
    extra: Partial<RconAdmissionOptions> = {},
  ): RconAdmissionService =>
    new RconAdmissionService(
      ownership,
      {
        now: () => monotonicNow,
        bootStartedAt: 0,
        lockTimeoutMs: 3_000,
        statementTimeoutMs: 5_000,
        wallDeadlineMs: 4_000,
        allowLegacyUnorderedReserve: false,
        ...extra,
      },
      db as unknown as DrizzleDB,
    );

  const serversServiceFor = (admission: RconAdmissionService): ServersService => {
    const docker = {
      startContainer: jest.fn(),
      stopContainer: jest.fn(),
      executeRconCommand: jest.fn(),
      removeContainer: jest.fn(),
      findManagedContainer: jest.fn(),
      inspectContainer: jest.fn(),
      getHostInfo: jest.fn(),
      getHostDiskInfo: jest.fn(),
    };
    return new ServersService(
      db as unknown as DrizzleDB,
      // SAFETY: only lifecycle Docker methods are called from ServersService; the broker never touches it.
      docker as unknown as DockerService,
      new ConfigService({ STOP_WARN_SECONDS: '0' }),
      new AuditService(db as unknown as DrizzleDB),
      new SystemEventsService(db as unknown as DrizzleDB),
      admission,
    );
  };

  const holdLifecycleLock = async () => {
    const blocker = await sql.reserve();
    await blocker`BEGIN`;
    await blocker`SELECT pg_advisory_xact_lock(${LIFECYCLE_LOCK_KEY})`;
    return blocker;
  };

  /**
   * Runs the same ordered lifecycle claim shape as ServersService
   * (7332 -> server row FOR UPDATE -> local admission idle gate -> CAS update)
   * against the real database and admission instance.
   */
  const attemptLifecycleClaim = async (
    admission: RconAdmissionService,
    serverId: string,
    status: schema.Server['status'] = 'STOPPING',
  ): Promise<'committed' | 'busy'> => {
    try {
      await db.transaction(async (tx) => {
        // SAFETY: drizzle transaction exposes the same FenceTx surface used by
        // lifecycle-fence helpers and ServersService claims.
        const fenceTx = tx as unknown as FenceTx;
        await lockLifecycle(fenceTx);
        await lockServerRowForUpdate(fenceTx, serverId);
        admission.assertTargetIdleInTx(fenceTx, serverId);
        await tx.update(schema.servers).set({ status }).where(eq(schema.servers.id, serverId));
      });
      return 'committed';
    } catch (error) {
      if (error instanceof RconTargetBusyError) return 'busy';
      throw error;
    }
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
        username: `lane-owner-${ownerId.slice(0, 8)}`,
        passwordHash: 'not-used',
        role: 'ADMIN',
        status: 'ACTIVE',
      })
      .returning();
    if (owner === undefined) throw new Error('owner insert failed');
  });

  beforeEach(() => {
    monotonicNow = RCON_BOOT_BARRIER_MS;
  });

  afterEach(async () => {
    for (const id of trackedServers.splice(0)) {
      await db
        .delete(schema.serverBackups)
        .where(eq(schema.serverBackups.serverId, id))
        .catch(() => undefined);
      await db
        .delete(schema.playerObservationSegments)
        .where(eq(schema.playerObservationSegments.serverId, id))
        .catch(() => undefined);
      await db
        .delete(schema.playerCollectionState)
        .where(eq(schema.playerCollectionState.serverId, id))
        .catch(() => undefined);
      await db.delete(schema.servers).where(eq(schema.servers.id, id));
    }
    await sql`DELETE FROM player_collector_lease WHERE id = 'singleton'`.catch(() => undefined);
  });

  afterAll(async () => {
    if (db !== undefined) {
      await db.delete(schema.users).where(eq(schema.users.id, ownerId));
    }
    await sql.end({ timeout: 5 });
  });

  const consoleBrokerFor = (
    admission: RconAdmissionService,
    transportExecute: jest.Mock,
  ): ConsoleBrokerService => {
    const transport = {
      execute: (target: unknown, command: unknown, options: ConsoleTransportOptions) =>
        transportExecute(target, command, options),
    };
    return new ConsoleBrokerService(
      new ConfigService({ SERVER_CONSOLE_ENABLED: 'true' }),
      serversServiceFor(admission),
      admission,
      // SAFETY: the transport double only forwards to the jest mock with the real typed options.
      transport as unknown as ConstructorParameters<typeof ConsoleBrokerService>[3],
      new AuditService(db as unknown as DrizzleDB),
      new SystemEventsService(db as unknown as DrizzleDB),
      db as unknown as DrizzleDB,
    );
  };

  it('console: a lifecycle claim committing while the reservation waits on 7332 denies with zero transport', async () => {
    const server = await insertServer();
    const admission = admissionFor();
    const transportExecute = jest.fn(
      async (_target: unknown, _command: unknown, options: ConsoleTransportOptions) => {
        await options.beforeStart();
        options.assertStartAllowed();
        return { ok: true, value: { output: 'ok\n', truncated: false } };
      },
    );
    const broker = consoleBrokerFor(admission, transportExecute);

    const blocker = await holdLifecycleLock();
    const execution = broker.execute(
      { kind: 'USER', userId: ownerId, accessExpiresAtEpochMs: Date.now() + 900_000 },
      server.id,
      { command: 'list' },
    );
    await waitForLockWaiters(sql, 1);
    // The conflicting lifecycle claim commits its status change while the
    // console reservation is still waiting on the real advisory lock.
    await blocker`UPDATE servers SET status = 'STOPPING' WHERE id = ${server.id}`;
    await blocker`COMMIT`;
    await blocker.release();

    await expect(execution).rejects.toBeInstanceOf(ConsoleTargetUnavailableError);
    expect(transportExecute).not.toHaveBeenCalled();
    expect(() => admission.assertTargetIdleInTx({} as never, server.id)).not.toThrow();
  });

  it('console: shipped path reserves through the ordered lock and fails closed on legacy slot API', async () => {
    const server = await insertServer();
    const admission = admissionFor();
    expect(() => admission.reserveSlot(server.id, 'console')).toThrow(
      'Unordered reserveSlot is disabled in shipped wiring',
    );

    const seen: string[] = [];
    const transportExecute = jest.fn(
      async (_target: unknown, _command: unknown, options: ConsoleTransportOptions) => {
        seen.push('before');
        await options.beforeStart();
        options.assertStartAllowed();
        seen.push('start');
        return {
          ok: true,
          value: { output: 'ok\n', truncated: false },
          receipt: await trustedExecutionReceipt(options.ticket, {
            runIdentity: CONTAINER_STARTED_AT,
            execId: 'exec-1',
            phase: 'EXIT_CONFIRMED',
            exitCode: 0,
          }),
        };
      },
    );
    const broker = consoleBrokerFor(admission, transportExecute);
    await expect(
      broker.execute(
        { kind: 'USER', userId: ownerId, accessExpiresAtEpochMs: Date.now() + 900_000 },
        server.id,
        { command: 'list' },
      ),
    ).resolves.toMatchObject({ output: 'ok\n' });
    expect(seen).toEqual(['before', 'start']);
    expect(transportExecute).toHaveBeenCalledTimes(1);
    // The proven receipt released the slot.
    expect(() => admission.assertTargetIdleInTx({} as never, server.id)).not.toThrow();
  });

  it('telemetry: a lifecycle claim committing while the reservation waits on 7332 denies target_changed with zero Docker calls', async () => {
    const server = await insertServer();
    const admission = admissionFor();
    const leaseService = new PlayerCollectorLeaseService(db as unknown as DrizzleDB);
    const lease = await leaseService.acquire(60_000);
    if (lease === null) throw new Error('lease missing');
    const seamCalls: string[] = [];
    const seam = {
      inspectRuntimeTarget: jest.fn(),
      samplePlayerList: jest.fn(async () => {
        seamCalls.push('sample');
        throw new Error('must not sample');
      }),
      openManagedLogStream: jest.fn(),
    };
    // SAFETY: the seam double implements only the three methods the telemetry source calls.
    const source = new DockerPlayerTelemetrySource(
      seam as unknown as ConstructorParameters<typeof DockerPlayerTelemetrySource>[0],
      admission,
      leaseService,
    );
    const context = {
      expectedTarget: tupleOf(server),
      expectedRunIdentity: CONTAINER_STARTED_AT_CANONICAL,
      lease,
    };

    const blocker = await holdLifecycleLock();
    const sampling = source.sampleList(
      server.id,
      server.containerId ?? '',
      new AbortController().signal,
      context,
    );
    await waitForLockWaiters(sql, 1);
    await blocker`UPDATE servers SET status = 'STOPPING' WHERE id = ${server.id}`;
    await blocker`COMMIT`;
    await blocker.release();

    await expect(sampling).resolves.toEqual({ ok: false, reason: 'target_changed' });
    expect(seamCalls).toEqual([]);
    expect(() => admission.assertTargetIdleInTx({} as never, server.id)).not.toThrow();
  });

  it('telemetry: an active durable backup fence denies before dispatch and releases once settled', async () => {
    const server = await insertServer();
    const admission = admissionFor();
    const leaseService = new PlayerCollectorLeaseService(db as unknown as DrizzleDB);
    const lease = await leaseService.acquire(60_000);
    if (lease === null) throw new Error('lease missing');
    await db.insert(schema.serverBackups).values({
      id: crypto.randomUUID(),
      serverId: server.id,
      actorId: ownerId,
      requestId: null,
      idempotencyKey: crypto.randomUUID(),
      containerIdAtClaim: server.containerId,
      minecraftVersionAtClaim: server.version,
      archiveBudgetBytes: 1_000,
      status: 'PENDING',
      deadlineAt: new Date(Date.now() + 60_000),
    });
    const sampleCalls: string[] = [];
    const seam = {
      inspectRuntimeTarget: jest.fn(),
      samplePlayerList: jest.fn(async () => {
        sampleCalls.push('sample');
        return { ok: false as const, reason: 'unavailable' as const };
      }),
      openManagedLogStream: jest.fn(),
    };
    // SAFETY: the seam double implements only the three methods the telemetry source calls.
    const source = new DockerPlayerTelemetrySource(
      seam as unknown as ConstructorParameters<typeof DockerPlayerTelemetrySource>[0],
      admission,
      leaseService,
    );
    const context = {
      expectedTarget: tupleOf(server),
      expectedRunIdentity: CONTAINER_STARTED_AT_CANONICAL,
      lease,
    };
    await expect(
      source.sampleList(server.id, server.containerId ?? '', new AbortController().signal, context),
    ).resolves.toEqual({ ok: false, reason: 'admission_busy' });
    expect(sampleCalls).toEqual([]);
  });

  it('telemetry: ownership loss between reservation and exec.start denies at the start edge with zero exec.start', async () => {
    const server = await insertServer();
    const containerId = server.containerId ?? '';
    const ownership = makeOwnership();
    const admission = admissionFor(ownership.guard);
    const leaseService = new PlayerCollectorLeaseService(db as unknown as DrizzleDB);
    const lease = await leaseService.acquire(60_000);
    if (lease === null) throw new Error('lease missing');

    let inspections = 0;
    const inspect = jest.fn(async () => {
      inspections += 1;
      if (inspections === 2) ownership.lose();
      return makeRuntimeContainerInspect({
        serverId: server.id,
        containerId,
        startedAt: CONTAINER_STARTED_AT,
      });
    });
    const execStart = jest.fn();
    const execCreate = jest.fn(async () => ({
      id: 'exec-1',
      start: execStart,
      inspect: jest.fn(),
    }));
    const docker = dockerServiceWith({ inspect, exec: execCreate });
    const source = new DockerPlayerTelemetrySource(docker, admission, leaseService);
    const context = {
      expectedTarget: tupleOf(server),
      expectedRunIdentity: CONTAINER_STARTED_AT_CANONICAL,
      lease,
    };

    const ownershipLost = await source.sampleList(
      server.id,
      containerId,
      new AbortController().signal,
      context,
    );
    expect(ownershipLost).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(inspections).toBe(2);
    expect(execCreate).toHaveBeenCalledTimes(1);
    expect(execStart).not.toHaveBeenCalled();
    // Ownership is restored, then the never-invoked completion releases the slot.
    ownership.restore();
    ownershipLost.completion?.settle(true);
    expect(() => admission.assertTargetIdleInTx({} as never, server.id)).not.toThrow();
  });

  it('telemetry: caller abort between reservation and exec.start denies with zero exec.start', async () => {
    const server = await insertServer();
    const containerId = server.containerId ?? '';
    const admission = admissionFor();
    const leaseService = new PlayerCollectorLeaseService(db as unknown as DrizzleDB);
    const lease = await leaseService.acquire(60_000);
    if (lease === null) throw new Error('lease missing');
    const controller = new AbortController();

    let inspections = 0;
    const inspect = jest.fn(async () => {
      inspections += 1;
      if (inspections === 2) controller.abort('caller');
      return makeRuntimeContainerInspect({
        serverId: server.id,
        containerId,
        startedAt: CONTAINER_STARTED_AT,
      });
    });
    const execStart = jest.fn();
    const execCreate = jest.fn(async () => ({
      id: 'exec-1',
      start: execStart,
      inspect: jest.fn(),
    }));
    const docker = dockerServiceWith({ inspect, exec: execCreate });
    const source = new DockerPlayerTelemetrySource(docker, admission, leaseService);
    const context = {
      expectedTarget: tupleOf(server),
      expectedRunIdentity: CONTAINER_STARTED_AT_CANONICAL,
      lease,
    };

    const aborted = await source.sampleList(server.id, containerId, controller.signal, context);
    expect(aborted).toMatchObject({ ok: false, reason: 'timeout' });
    expect(execStart).not.toHaveBeenCalled();
    aborted.completion?.settle(true);
    expect(() => admission.assertTargetIdleInTx({} as never, server.id)).not.toThrow();
    await tick();
  });

  const frame = (payload: Buffer): Buffer => {
    const header = Buffer.alloc(8);
    header[0] = 1;
    header.writeUInt32BE(payload.length, 4);
    return Buffer.concat([header, payload]);
  };

  const scriptedDocker = (
    inspections: ReadonlyArray<Record<string, unknown>>,
  ): { docker: DockerService; execStart: jest.Mock } => {
    const queue = [...inspections];
    const inspect = jest.fn(async () => {
      if (queue.length > 1) return queue.shift();
      return queue[0];
    });
    const execStart = jest.fn(async () =>
      Readable.from([frame(Buffer.from('There are 0 of a max of 20 players online:'))]),
    );
    const exec = jest.fn(async () => ({
      id: 'exec-drift',
      start: execStart,
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    }));
    return { docker: dockerServiceWith({ inspect, exec }), execStart };
  };

  const consoleBrokerWithDocker = (
    admission: RconAdmissionService,
    docker: DockerService,
  ): ConsoleBrokerService =>
    new ConsoleBrokerService(
      new ConfigService({ SERVER_CONSOLE_ENABLED: 'true' }),
      serversServiceFor(admission),
      admission,
      new DockerConsoleTransport(docker),
      new AuditService(db as unknown as DrizzleDB),
      new SystemEventsService(db as unknown as DrizzleDB),
      db as unknown as DrizzleDB,
    );

  const baseInspectFor = (server: schema.Server): Record<string, unknown> =>
    makeRuntimeContainerInspect({
      serverId: server.id,
      containerId: server.containerId ?? '',
      startedAt: CONTAINER_STARTED_AT,
    });

  const driftMutatorFor = (server: schema.Server, name: string) => {
    const context = {
      serverId: server.id,
      containerId: server.containerId ?? '',
      otherContainerId: crypto.randomBytes(32).toString('hex'),
      bindSource: runtimeBindSource(server.id),
    };
    const found = runtimeDriftCases(context).find(([caseName]) => caseName === name);
    if (found === undefined) throw new Error(`missing drift case ${name}`);
    return found[1];
  };

  const driftCaseNames = runtimeDriftCases({
    serverId: '11111111-1111-4111-8111-111111111111',
    containerId: 'a'.repeat(64),
    otherContainerId: 'b'.repeat(64),
    bindSource: '/mc-data/11111111-1111-4111-8111-111111111111',
  }).map(([name]) => name);

  it.each(
    driftCaseNames,
  )('console broker true-boundary drift on %s fails closed before start and after reply', async (name) => {
    const server = await insertServer();
    const base = baseInspectFor(server);
    const drifted = structuredClone(base);
    driftMutatorFor(server, name)(drifted);

    const preStart = scriptedDocker([base, drifted]);
    const preAdmission = admissionFor();
    const broker = consoleBrokerWithDocker(preAdmission, preStart.docker);
    await expect(
      broker.execute(
        { kind: 'USER', userId: ownerId, accessExpiresAtEpochMs: Date.now() + 900_000 },
        server.id,
        { command: 'list' },
      ),
    ).rejects.toBeInstanceOf(ConsoleTargetUnavailableError);
    expect(preStart.execStart).not.toHaveBeenCalled();
    expect(() => preAdmission.assertTargetIdleInTx({} as never, server.id)).not.toThrow();

    const postReply = scriptedDocker([base, base, drifted]);
    const postAdmission = admissionFor();
    const afterBroker = consoleBrokerWithDocker(postAdmission, postReply.docker);
    await expect(
      afterBroker.execute(
        { kind: 'USER', userId: ownerId, accessExpiresAtEpochMs: Date.now() + 900_000 },
        server.id,
        { command: 'list' },
      ),
    ).rejects.toBeInstanceOf(ConsoleTargetUnavailableError);
    expect(postReply.execStart).toHaveBeenCalledTimes(1);
    expect(() => postAdmission.assertTargetIdleInTx({} as never, server.id)).not.toThrow();
  });

  it.each(
    driftCaseNames,
  )('telemetry true-boundary drift on %s fails closed before start and after reply', async (name) => {
    const server = await insertServer();
    const base = baseInspectFor(server);
    const drifted = structuredClone(base);
    driftMutatorFor(server, name)(drifted);
    const leaseService = new PlayerCollectorLeaseService(db as unknown as DrizzleDB);
    const lease = await leaseService.acquire(60_000);
    if (lease === null) throw new Error('lease missing');
    const context = {
      expectedTarget: tupleOf(server),
      expectedRunIdentity: CONTAINER_STARTED_AT_CANONICAL,
      lease,
    };

    const preStart = scriptedDocker([base, drifted]);
    const preAdmission = admissionFor();
    const preSource = new DockerPlayerTelemetrySource(preStart.docker, preAdmission, leaseService);
    const preSample = await preSource.sampleList(
      server.id,
      server.containerId ?? '',
      new AbortController().signal,
      context,
    );
    expect(preSample).toMatchObject({ ok: false, reason: 'target_changed' });
    expect(preStart.execStart).not.toHaveBeenCalled();
    // The reservation stays held until the completion is settled.
    expect(() => preAdmission.assertTargetIdleInTx({} as never, server.id)).toThrow();
    preSample.completion?.settle(true);
    expect(() => preAdmission.assertTargetIdleInTx({} as never, server.id)).not.toThrow();

    const postReply = scriptedDocker([base, base, drifted]);
    const postAdmission = admissionFor();
    const postSource = new DockerPlayerTelemetrySource(
      postReply.docker,
      postAdmission,
      leaseService,
    );
    const postSample = await postSource.sampleList(
      server.id,
      server.containerId ?? '',
      new AbortController().signal,
      context,
    );
    expect(postSample).toMatchObject({ ok: false, reason: 'target_changed' });
    expect(postReply.execStart).toHaveBeenCalledTimes(1);
    expect(() => postAdmission.assertTargetIdleInTx({} as never, server.id)).toThrow();
    postSample.completion?.settle(true);
    expect(() => postAdmission.assertTargetIdleInTx({} as never, server.id)).not.toThrow();
    await db
      .delete(schema.playerObservationSegments)
      .where(eq(schema.playerObservationSegments.serverId, server.id));
  });

  it('console broker withholds output when the DB target tuple drifts after reply', async () => {
    const server = await insertServer();
    const base = baseInspectFor(server);
    let inspections = 0;
    const inspect = jest.fn(async () => {
      inspections += 1;
      if (inspections === 3) {
        await db
          .update(schema.servers)
          .set({ motd: 'changed-after-reply' })
          .where(eq(schema.servers.id, server.id));
      }
      return base;
    });
    const execStart = jest.fn(async () =>
      Readable.from([frame(Buffer.from('There are 0 of a max of 20 players online:'))]),
    );
    const exec = jest.fn(async () => ({
      id: 'exec-db-drift',
      start: execStart,
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    }));
    const docker = dockerServiceWith({ inspect, exec });
    const admission = admissionFor();
    const broker = consoleBrokerWithDocker(admission, docker);
    await expect(
      broker.execute(
        { kind: 'USER', userId: ownerId, accessExpiresAtEpochMs: Date.now() + 900_000 },
        server.id,
        { command: 'list' },
      ),
    ).rejects.toBeInstanceOf(ConsoleTargetUnavailableError);
    expect(execStart).toHaveBeenCalledTimes(1);
    expect(() => admission.assertTargetIdleInTx({} as never, server.id)).not.toThrow();
  });

  it('does not treat display or timestamp field changes as target drift on either shipped lane', async () => {
    const server = await insertServer();
    const base = baseInspectFor(server);
    const display = structuredClone(base);
    setInspectPath(display, ['Name'], '/renamed-display');
    setInspectPath(display, ['Config', 'Hostname'], 'other-host');
    setInspectPath(display, ['Config', 'Image'], 'declared/other:1');
    setInspectPath(display, ['Config', 'Labels', 'display'], 'ignored');
    setInspectPath(display, ['Config', 'Env'], ['OTHER=1']);
    setInspectPath(display, ['Created'], '2024-01-01T00:00:00.000Z');
    setInspectPath(display, ['State', 'FinishedAt'], '2026-01-01T00:00:05.000Z');
    setInspectPath(display, ['State', 'Pid'], 7777);
    setInspectPath(display, ['RestartCount'], 3);

    const consoleRun = scriptedDocker([base, display, display]);
    const broker = consoleBrokerWithDocker(admissionFor(), consoleRun.docker);
    await expect(
      broker.execute(
        { kind: 'USER', userId: ownerId, accessExpiresAtEpochMs: Date.now() + 900_000 },
        server.id,
        { command: 'list' },
      ),
    ).resolves.toMatchObject({ truncated: false });
    expect(consoleRun.execStart).toHaveBeenCalledTimes(1);

    const leaseService = new PlayerCollectorLeaseService(db as unknown as DrizzleDB);
    const lease = await leaseService.acquire(60_000);
    if (lease === null) throw new Error('lease missing');
    const telemetryRun = scriptedDocker([base, display, display]);
    const admission = admissionFor();
    const source = new DockerPlayerTelemetrySource(telemetryRun.docker, admission, leaseService);
    const displaySample = await source.sampleList(
      server.id,
      server.containerId ?? '',
      new AbortController().signal,
      {
        expectedTarget: tupleOf(server),
        expectedRunIdentity: CONTAINER_STARTED_AT_CANONICAL,
        lease,
      },
    );
    expect(displaySample).toMatchObject({ ok: true, count: 0, observedAt: expect.any(Date) });
    expect(telemetryRun.execStart).toHaveBeenCalledTimes(1);
    displaySample.completion?.settle(true);
    expect(() => admission.assertTargetIdleInTx({} as never, server.id)).not.toThrow();
  });

  const telemetryRaceSetup = async () => {
    const server = await insertServer();
    const containerId = server.containerId ?? '';
    const admission = admissionFor();
    const leaseService = new PlayerCollectorLeaseService(db as unknown as DrizzleDB);
    const lease = await leaseService.acquire(60_000);
    if (lease === null) throw new Error('lease missing');
    const writer = new PlayerTelemetryWriter(db as unknown as DrizzleDB);
    return { server, containerId, admission, leaseService, lease, writer };
  };

  it('telemetry: a lifecycle claim cannot interleave between sampleList return and the sample writer settlement', async () => {
    const { server, containerId, admission, leaseService, lease, writer } =
      await telemetryRaceSetup();
    const base = baseInspectFor(server);
    const run = scriptedDocker([base, base, base]);
    const source = new DockerPlayerTelemetrySource(run.docker, admission, leaseService);
    const sample = await source.sampleList(server.id, containerId, new AbortController().signal, {
      expectedTarget: tupleOf(server),
      expectedRunIdentity: CONTAINER_STARTED_AT_CANONICAL,
      lease,
    });
    if (!sample.ok) throw new Error(`sample failed: ${sample.reason}`);
    expect(sample.completion).toBeDefined();
    expect(run.execStart).toHaveBeenCalledTimes(1);

    // Reservation still counted after sampleList returned: a real lifecycle
    // claim (7332 -> row FOR UPDATE -> idle gate -> CAS) is refused busy.
    expect(() => admission.assertTargetIdleInTx({} as never, server.id)).toThrow(
      RconTargetBusyError,
    );
    expect(await attemptLifecycleClaim(admission, server.id)).toBe('busy');

    // Collector writer CAS/commit happens while the slot is still held.
    const recorded = await writer.recordSample(
      server.id,
      lease,
      sample.count,
      sample.observedAt,
      containerId,
    );
    expect(recorded).toBe(true);
    expect(await attemptLifecycleClaim(admission, server.id)).toBe('busy');

    // Completion settlement after writer commit releases capacity.
    sample.completion?.settle(true);
    expect(() => admission.assertTargetIdleInTx({} as never, server.id)).not.toThrow();
    expect(await attemptLifecycleClaim(admission, server.id)).toBe('committed');
    admission.onModuleDestroy();
  });

  it('telemetry: an ambiguous writer outcome keeps the reservation held and blocks lifecycle claims', async () => {
    const { server, containerId, admission, leaseService, lease } = await telemetryRaceSetup();
    const base = baseInspectFor(server);
    const run = scriptedDocker([base, base, base]);
    const source = new DockerPlayerTelemetrySource(run.docker, admission, leaseService);
    const sample = await source.sampleList(server.id, containerId, new AbortController().signal, {
      expectedTarget: tupleOf(server),
      expectedRunIdentity: CONTAINER_STARTED_AT_CANONICAL,
      lease,
    });
    if (!sample.ok) throw new Error(`sample failed: ${sample.reason}`);
    sample.completion?.settle(false);
    expect(() => admission.assertTargetIdleInTx({} as never, server.id)).toThrow(
      RconTargetBusyError,
    );
    expect(await attemptLifecycleClaim(admission, server.id)).toBe('busy');
    admission.onModuleDestroy();
  });

  it('telemetry collector keeps the reservation held through its writer commit and settles afterwards', async () => {
    const { server, admission, leaseService, writer } = await telemetryRaceSetup();
    const base = baseInspectFor(server);
    const run = scriptedDocker([base]);
    const source = new DockerPlayerTelemetrySource(run.docker, admission, leaseService);
    const heldDuringWriter: boolean[] = [];
    const originalRecordSample = writer.recordSample.bind(writer);
    const recordSampleSpy = jest
      .spyOn(writer, 'recordSample')
      .mockImplementation(async (serverId, sampleLease, count, observedAt, sampleContainerId) => {
        if (serverId === server.id) {
          let held = false;
          try {
            admission.assertTargetIdleInTx({} as never, serverId);
          } catch (error) {
            if (!(error instanceof RconTargetBusyError)) throw error;
            held = true;
          }
          heldDuringWriter.push(held);
        }
        return originalRecordSample(serverId, sampleLease, count, observedAt, sampleContainerId);
      });
    const collector = new PlayerTelemetryCollectorService(
      db as unknown as DrizzleDB,
      new ConfigService({ SERVER_PLAYER_TELEMETRY_ENABLED: 'true' }),
      leaseService,
      writer,
      source,
    );
    await collector.collectOnce(Date.now());
    expect(recordSampleSpy.mock.calls.some(([serverId]) => serverId === server.id)).toBe(true);
    expect(heldDuringWriter).toEqual([true]);
    const [state] = await db
      .select()
      .from(schema.playerCollectionState)
      .where(eq(schema.playerCollectionState.serverId, server.id));
    expect(state?.onlineState).toBe('fresh');
    expect(() => admission.assertTargetIdleInTx({} as never, server.id)).not.toThrow();
    await collector.onModuleDestroy();
    admission.onModuleDestroy();
  });
});
