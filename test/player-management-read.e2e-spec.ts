/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
/**
 * B1 Phase 2 internal read lane at the true boundary (PostgreSQL e2e).
 *
 * Real migrations, real Drizzle/SQL, real shared RconAdmissionService ordered
 * reservation and real DockerService transport with a scripted Dockerode
 * effect double; only the trusted proof source and the approved evidence
 * fingerprint are fixture-injected. Runs against PG16 and PG17.
 */
import 'reflect-metadata';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import { ConfigService } from '@nestjs/config';
import { eq } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import type { DrizzleDB } from 'src/db/db.module';
import * as schema from 'src/db/schema';
import { DockerService } from 'src/docker/docker.service';
import type { SealedEnrollmentRegistry } from 'src/player-management/evidence/sealed-enrollment';
import {
  computeStartupEnvelopeDigestV1,
  projectStartupEnvelopeV1,
} from 'src/player-management/evidence/startup-envelope';
import { StdinStartupEnvelopeKeyProvider } from 'src/player-management/evidence/startup-envelope-key';
import {
  type ApprovedCapabilityRecord,
  CapabilityLevel,
  PlayerProvider,
  type ProviderRuntimeProof,
} from 'src/player-management/player-management';
import { PlayerReadService } from 'src/player-management/player-read.service';
import {
  type BoundReadProof,
  PLAYER_READ_APPROVED_EVIDENCE,
  PlayerReadError,
  type PlayerReadKind,
  type PlayerReadOperation,
  type PlayerReadPreparedResponse,
  type PlayerReadProofResult,
  type PlayerReadProofSource,
} from 'src/player-management/player-read.types';
import {
  computePortableProfileDigestV2,
  PLAYER_READ_IMAGE_BASELINE_ENV_V2,
} from 'src/player-management/player-read-profile';
import { DockerPlayerReadProofSource } from 'src/player-management/player-read-proof-source';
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
import type { ServerTargetTuple } from 'src/servers/target-identity';
import {
  type EnrollmentFixtureOptions,
  FIXTURE_APPROVED_AT_MS,
  makeEnrollmentBoundProof,
  makePortableProfileV2,
  makeSealedEnrollmentInput,
  makeSealedRegistryFor,
} from './support/player-read-enrollment-fixture';
import {
  makeRuntimeContainerInspect,
  RUNTIME_TEST_IMAGE_ID,
  RUNTIME_TEST_STARTED_AT,
  RUNTIME_TEST_STARTED_AT_CANONICAL,
  runtimeBindSource,
  setInspectPath,
} from './support/runtime-inspect-fixture';
import { assertSafeTestDatabase } from './test-database';

jest.setTimeout(40_000);

const CONFIG_DIGEST = 'c'.repeat(64);
const BASE_WALL = FIXTURE_APPROVED_AT_MS + 1_000;
const WRAPPER = '\n';

const frame = (type: number, payload: string): Buffer => {
  const body = Buffer.from(payload, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
};

const rosterReply = (names: string[]): Buffer =>
  frame(
    1,
    `There are ${names.length} of a max of 20 players online:${names.length > 0 ? ` ${names.join(', ')}` : ''}${WRAPPER}`,
  );

const whitelistReply = (names: string[]): Buffer =>
  frame(
    1,
    names.length === 0
      ? `There are no whitelisted players${WRAPPER}`
      : `There are ${names.length} whitelisted player(s): ${names.join(', ')}${WRAPPER}`,
  );

const makeStream = (chunks: Buffer[], end = true): PassThrough => {
  const stream = new PassThrough();
  for (const chunk of chunks) stream.write(chunk);
  if (end) stream.end();
  return stream;
};

const portableDigestFor = (onlineMode: boolean): string => {
  const digest = computePortableProfileDigestV2(makePortableProfileV2({ onlineMode }));
  if (digest === null) throw new Error('e2e portable profile fixture invalid');
  return digest;
};

const profileProof = (onlineMode: boolean): ProviderRuntimeProof => ({
  artifactIdentity: RUNTIME_TEST_IMAGE_ID,
  runtimeIdentity: 'vanilla-1.21.1',
  configDigest: portableDigestFor(onlineMode),
  mode: onlineMode ? 'ONLINE' : 'OFFLINE',
  provenance: 'MANAGED_CONTAINER',
  modifiedOrOverridden: false,
  evidenceVersion: 2,
  profileSchema: 'minepanel.player-read-profile.v2',
});

const approvedFor = (onlineMode: boolean): ApprovedCapabilityRecord => ({
  provider: PlayerProvider.VANILLA,
  version: '1.21.1',
  level: CapabilityLevel.PILOT_VERIFIED,
  operations: ['roster.list', 'whitelist.list'],
  evidence: {
    source: 'REAL_PRODUCER_FIXTURE',
    realProducerProof: true,
    reference: 'e2e-fixture-vanilla-1.21.1',
    fixtureVersion: 2,
  },
  proof: profileProof(onlineMode),
});

interface EnrollmentFixture {
  readonly input: ReturnType<typeof makeSealedEnrollmentInput>;
  readonly registry: SealedEnrollmentRegistry;
  readonly handle: ReturnType<typeof makeSealedRegistryFor>['handle'];
}

const enrollmentForServer = (
  server: schema.Server,
  overrides?: Partial<EnrollmentFixtureOptions>,
): EnrollmentFixture => {
  const input = makeSealedEnrollmentInput({
    serverId: server.id,
    containerId: server.containerId ?? '',
    startedAt: RUNTIME_TEST_STARTED_AT_CANONICAL,
    imageId: RUNTIME_TEST_IMAGE_ID,
    onlineMode: server.onlineMode === true,
    runtimeConfigDigest: CONFIG_DIGEST,
    artifactRuntimeIdentity: 'vanilla-1.21.1',
    approvedAtEpochMs: FIXTURE_APPROVED_AT_MS,
    expiresAtEpochMs: FIXTURE_APPROVED_AT_MS + 600_000,
    ...overrides,
  });
  const { registry, handle } = makeSealedRegistryFor(input);
  return { input, registry, handle };
};

const proofFor = (
  server: schema.Server,
  kind: PlayerReadKind,
  enrollment: EnrollmentFixture,
): BoundReadProof =>
  makeEnrollmentBoundProof({
    input: enrollment.input,
    handle: enrollment.handle,
    kind,
    bindSource: runtimeBindSource(server.id),
  });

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
  };
};

const tick = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 10));

describe('B1 Phase 2 internal player read lane (PostgreSQL e2e)', () => {
  let sql: postgres.Sql;
  let db: PostgresJsDatabase<typeof schema>;
  let adminId: string;
  let modId: string;
  let nextPort = 27_000;
  let monotonicNow = performance.now();
  let wallNow = BASE_WALL;
  const trackedServers: string[] = [];

  let inspectImpl: (containerId: string) => Promise<unknown>;
  let execImpl: (execOptions: unknown, containerId: string) => Promise<unknown>;

  const insertServer = async (
    overrides: Partial<schema.NewServer> = {},
  ): Promise<schema.Server> => {
    const id = crypto.randomUUID();
    const containerId = crypto.randomBytes(32).toString('hex');
    const [row] = await db
      .insert(schema.servers)
      .values({
        id,
        name: `read-${id.slice(0, 8)}`,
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
        motd: 'hello',
        levelSeed: null,
        onlineMode: true,
        viewDistance: 10,
        allowFlight: false,
        worldPath: '/data/world',
        ownerId: adminId,
        accessType: 'OPEN',
        ...overrides,
      })
      .returning();
    if (row === undefined) throw new Error('server insert failed');
    trackedServers.push(row.id);
    return row;
  };

  const admissionFor = (
    ownership?: ProcessOwnershipGuard,
    extra: Partial<RconAdmissionOptions> = {},
  ): RconAdmissionService =>
    new RconAdmissionService(
      ownership,
      {
        now: () => monotonicNow,
        wallNow: () => wallNow,
        bootStartedAt: 0,
        lockTimeoutMs: 3_000,
        statementTimeoutMs: 5_000,
        wallDeadlineMs: 4_000,
        allowLegacyUnorderedReserve: false,
        ...extra,
      },
      db as unknown as DrizzleDB,
    );

  const dockerFor = (): DockerService => {
    const dockerode = {
      getContainer: jest.fn((containerId: string) => ({
        inspect: jest.fn(() => inspectImpl(containerId)),
        exec: jest.fn((execOptions: unknown) => execImpl(execOptions, containerId)),
      })),
      getImage: jest.fn(() => ({
        inspect: jest.fn().mockResolvedValue({ Id: RUNTIME_TEST_IMAGE_ID }),
      })),
    };
    return new DockerService(
      // SAFETY: DockerService only calls getContainer().inspect/exec and
      // getImage().inspect on the player-read transport path driven here.
      dockerode as unknown as ConstructorParameters<typeof DockerService>[0],
      new ConfigService({}),
    );
  };

  const defaultInspectFor = (server: schema.Server) => () =>
    Promise.resolve(
      makeRuntimeContainerInspect({
        serverId: server.id,
        containerId: server.containerId ?? '',
        startedAt: RUNTIME_TEST_STARTED_AT,
      }),
    );

  const execFor = (
    payload: Buffer,
    hooks?: {
      onStart?: () => void;
      onTerminalInspect?: () => Promise<void> | void;
      holdStream?: PassThrough;
    },
  ): ((execOptions: unknown) => Promise<unknown>) => {
    return (execOptions: unknown) =>
      Promise.resolve({
        id: 'exec-1',
        options: execOptions,
        start: jest.fn(async () => {
          hooks?.onStart?.();
          if (hooks?.holdStream !== undefined) return hooks.holdStream;
          return makeStream([payload]);
        }),
        inspect: jest.fn(async () => {
          await hooks?.onTerminalInspect?.();
          return { Running: false, ExitCode: 0 };
        }),
      });
  };

  const defer = (): { promise: Promise<void>; resolve: () => void } => {
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };

  const fixtureProofSource = (
    server: schema.Server,
    onInspect?: (
      call: number,
      target: ServerTargetTuple,
      kind: PlayerReadKind,
    ) => Promise<void> | void,
    enrollmentOverride?: EnrollmentFixture,
  ): PlayerReadProofSource & { inspect: jest.Mock; enrollment: EnrollmentFixture } => {
    const enrollment = enrollmentOverride ?? enrollmentForServer(server);
    let calls = 0;
    const inspect = jest.fn(
      async (target: ServerTargetTuple, kind: PlayerReadKind): Promise<PlayerReadProofResult> => {
        calls += 1;
        await onInspect?.(calls, target, kind);
        return { ok: true, proof: proofFor(server, kind, enrollment) };
      },
    );
    return { inspect, enrollment };
  };

  const serviceFor = (input: {
    admission: RconAdmissionService;
    proofSource: PlayerReadProofSource;
    docker?: DockerService;
    approved?: readonly ApprovedCapabilityRecord[];
    enrollment?: EnrollmentFixture;
  }): PlayerReadService => {
    const sourceEnrollment = (
      input.proofSource as PlayerReadProofSource & { enrollment?: EnrollmentFixture }
    ).enrollment;
    const enrollment = input.enrollment ?? sourceEnrollment;
    if (enrollment === undefined) {
      throw new Error('e2e service requires a sealed enrollment fixture');
    }
    return new PlayerReadService(
      new ConfigService({ SERVER_PLAYER_MANAGEMENT_ENABLED: 'true' }),
      input.admission,
      input.proofSource,
      input.docker ?? dockerFor(),
      db as unknown as DrizzleDB,
      input.approved ?? [approvedFor(true), approvedFor(false)],
      enrollment.registry,
      { wallNow: () => wallNow, monotonicNow: () => monotonicNow },
    );
  };

  const caller = (userId: string, expiresAt: number = Date.now() + 600_000) => ({
    userId,
    accessExpiresAtEpochMs: expiresAt,
  });
  const roster: PlayerReadOperation = { kind: 'roster.list' };
  const whitelist: PlayerReadOperation = { kind: 'whitelist.list' };

  type ReleasedRead = PlayerReadPreparedResponse & {
    readonly type: 'roster' | 'whitelist';
    readonly observedAt: Date;
  };

  const runRead = async (
    service: PlayerReadService,
    principal: { userId: string; accessExpiresAtEpochMs?: number },
    serverId: string,
    operation: PlayerReadOperation,
    extraOptions?: { signal?: AbortSignal },
  ): Promise<ReleasedRead> => {
    const releases: PlayerReadPreparedResponse[] = [];
    await service.executePlayerRead(principal, serverId, operation, {
      ...extraOptions,
      release: (prepared) => {
        releases.push(prepared);
      },
    });
    if (releases.length !== 1) throw new Error('expected exactly one release');
    const released = releases[0];
    if (released === undefined) throw new Error('expected release');
    const parsed = JSON.parse(released.body) as {
      observedAt?: unknown;
      [key: string]: unknown;
    };
    return {
      ...released,
      ...parsed,
      type: operation.kind === 'roster.list' ? 'roster' : 'whitelist',
      observedAt: new Date(String(parsed.observedAt)),
    };
  };

  const rejection = async (promise: Promise<unknown>): Promise<PlayerReadError> => {
    const error = await promise.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(PlayerReadError);
    return error as PlayerReadError;
  };

  beforeAll(async () => {
    const url = assertSafeTestDatabase();
    sql = postgres(url, { max: 12, onnotice: () => {} });
    await sql`SELECT 1`;
    db = drizzle(sql, { schema });
    adminId = crypto.randomUUID();
    modId = crypto.randomUUID();
    await db.insert(schema.users).values([
      {
        id: adminId,
        email: `${adminId}@example.com`,
        username: `read-admin-${adminId.slice(0, 8)}`,
        passwordHash: 'not-used',
        role: 'ADMIN',
        status: 'ACTIVE',
      },
      {
        id: modId,
        email: `${modId}@example.com`,
        username: `read-mod-${modId.slice(0, 8)}`,
        passwordHash: 'not-used',
        role: 'MOD',
        status: 'ACTIVE',
      },
    ]);
  });

  beforeEach(() => {
    monotonicNow = RCON_BOOT_BARRIER_MS;
    wallNow = BASE_WALL;
    inspectImpl = () => Promise.resolve({});
    execImpl = () => Promise.resolve({});
  });

  afterEach(async () => {
    for (const id of trackedServers.splice(0)) {
      await db
        .delete(schema.serverBackups)
        .where(eq(schema.serverBackups.serverId, id))
        .catch(() => undefined);
      await db
        .delete(schema.modPermissions)
        .where(eq(schema.modPermissions.serverId, id))
        .catch(() => undefined);
      await db.delete(schema.servers).where(eq(schema.servers.id, id));
    }
    await db.delete(schema.modPermissions).where(eq(schema.modPermissions.userId, modId));
  });

  afterAll(async () => {
    if (db !== undefined) {
      await db.delete(schema.modPermissions).where(eq(schema.modPermissions.userId, modId));
      await db.delete(schema.users).where(eq(schema.users.id, adminId));
      await db.delete(schema.users).where(eq(schema.users.id, modId));
    }
    await sql.end({ timeout: 5 });
  });

  it('executes a roster read through the real lane, returns typed names and writes no audit row', async () => {
    const server = await insertServer();
    inspectImpl = defaultInspectFor(server);
    const seenCmds: string[][] = [];
    execImpl = async (execOptions) => {
      seenCmds.push((execOptions as { Cmd: string[] }).Cmd);
      return execFor(rosterReply(['Alice', 'Bob_1']))(execOptions);
    };
    const admission = admissionFor();
    const proofSource = fixtureProofSource(server);
    const service = serviceFor({ admission, proofSource, approved: [approvedFor(true)] });

    const auditBefore = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.targetId, server.id));
    const result = await runRead(service, caller(adminId), server.id, roster);
    expect(result).toMatchObject({
      type: 'roster',
      count: 2,
      maxPlayers: 20,
      players: [{ name: 'Alice' }, { name: 'Bob_1' }],
    });
    expect(result.observedAt).toBeInstanceOf(Date);
    expect(seenCmds).toHaveLength(1);
    expect(seenCmds[0]?.slice(-1)).toEqual(['list']);
    expect(proofSource.inspect).toHaveBeenCalledTimes(3);
    const auditAfter = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.targetId, server.id));
    expect(auditAfter).toHaveLength(auditBefore.length);
    // Slot released by the terminal receipt: an immediate second read succeeds.
    await expect(runRead(service, caller(adminId), server.id, roster)).resolves.toMatchObject({
      type: 'roster',
      count: 2,
    });
  });

  it('keeps the final policy window valid when the pre-start proof exceeds 250 ms', async () => {
    const server = await insertServer();
    inspectImpl = defaultInspectFor(server);
    execImpl = execFor(rosterReply(['Alice']));
    const admission = admissionFor();
    const proofSource = fixtureProofSource(server, async (call) => {
      // Simulate a 251 ms pre-start proof (second proof) before confirm; the
      // policy-age window starts at confirm, so assertStartAllowed must pass.
      if (call === 2) monotonicNow += 251;
    });
    const service = serviceFor({
      admission,
      proofSource,
      approved: [approvedFor(true)],
    });
    const confirm = jest.spyOn(admission, 'confirmBeforeStart');
    const assertStart = jest.spyOn(admission, 'assertStartAllowed');
    const result = await runRead(service, caller(adminId), server.id, roster);
    expect(result).toMatchObject({ type: 'roster', count: 1 });
    expect(JSON.parse(result.body)).toMatchObject({
      count: 1,
      players: [{ name: 'Alice' }],
    });
    expect(proofSource.inspect).toHaveBeenCalledTimes(3);
    const proofOrder = (proofSource.inspect as jest.Mock).mock.invocationCallOrder;
    expect(proofOrder[1]).toBeLessThan(confirm.mock.invocationCallOrder[0] ?? 0);
    expect(confirm.mock.invocationCallOrder[0]).toBeLessThan(
      assertStart.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('applies ADMIN-only whitelist and MOD SERVER_PLAYER_ROSTER_READ ordering', async () => {
    const server = await insertServer();
    inspectImpl = defaultInspectFor(server);
    execImpl = execFor(whitelistReply(['Alice']));
    const service = serviceFor({
      admission: admissionFor(),
      proofSource: fixtureProofSource(server),
      approved: [approvedFor(true)],
    });

    await expect(runRead(service, caller(adminId), server.id, whitelist)).resolves.toMatchObject({
      type: 'whitelist',
      players: [{ name: 'Alice' }],
    });

    // No grant: forbidden before any proof or Docker work.
    const before = execImpl;
    let execCalls = 0;
    execImpl = (options, containerId) => {
      execCalls += 1;
      return before(options, containerId);
    };
    expect((await rejection(runRead(service, caller(modId), server.id, roster))).reason).toBe(
      'forbidden',
    );
    expect((await rejection(runRead(service, caller(modId), server.id, whitelist))).reason).toBe(
      'forbidden',
    );

    // Roster grant admits MOD roster reads only; whitelist stays ADMIN-only.
    await db.insert(schema.modPermissions).values({
      userId: modId,
      permission: 'SERVER_PLAYER_ROSTER_READ',
      serverId: server.id,
    });
    execImpl = execFor(rosterReply(['Alice']));
    await expect(runRead(service, caller(modId), server.id, roster)).resolves.toMatchObject({
      type: 'roster',
      count: 1,
    });
    expect((await rejection(runRead(service, caller(modId), server.id, whitelist))).reason).toBe(
      'forbidden',
    );
    expect(execCalls).toBe(0);

    // WHITELIST_MANAGEMENT never implies the new read permission or ADMIN-only whitelist.
    await db.delete(schema.modPermissions).where(eq(schema.modPermissions.userId, modId));
    await db.insert(schema.modPermissions).values({
      userId: modId,
      permission: 'WHITELIST_MANAGEMENT',
      serverId: server.id,
    });
    expect((await rejection(runRead(service, caller(modId), server.id, roster))).reason).toBe(
      'forbidden',
    );
    expect((await rejection(runRead(service, caller(modId), server.id, whitelist))).reason).toBe(
      'forbidden',
    );
  });

  it('fails closed for hidden, stopped and expired callers without touching Docker', async () => {
    const hidden = await insertServer({ accessType: 'PRIVATE' });
    inspectImpl = defaultInspectFor(hidden);
    let execCalls = 0;
    execImpl = (options) => {
      execCalls += 1;
      return execFor(rosterReply([]))(options);
    };
    const hiddenService = serviceFor({
      admission: admissionFor(),
      proofSource: fixtureProofSource(hidden),
      approved: [approvedFor(true)],
    });
    expect((await rejection(runRead(hiddenService, caller(modId), hidden.id, roster))).reason).toBe(
      'not_found',
    );
    const stopped = await insertServer({ status: 'STOPPED' });
    inspectImpl = defaultInspectFor(stopped);
    const stoppedService = serviceFor({
      admission: admissionFor(),
      proofSource: fixtureProofSource(stopped),
      approved: [approvedFor(true)],
    });
    expect(
      (await rejection(runRead(stoppedService, caller(adminId), stopped.id, roster))).reason,
    ).toBe('target_unavailable');
    expect(
      (
        await rejection(
          runRead(stoppedService, caller(adminId, Date.now() - 1), stopped.id, roster),
        )
      ).reason,
    ).toBe('session_expired');
    expect(execCalls).toBe(0);
  });

  it('honours the real 7332 lock budget and succeeds once the blocker commits', async () => {
    const server = await insertServer();
    inspectImpl = defaultInspectFor(server);
    execImpl = execFor(rosterReply([]));
    const proofSource = fixtureProofSource(server);

    const blocker = await sql.reserve();
    await blocker`BEGIN`;
    await blocker`SELECT pg_advisory_xact_lock(${LIFECYCLE_LOCK_KEY})`;
    try {
      const tight = serviceFor({
        admission: admissionFor(undefined, { lockTimeoutMs: 120, wallDeadlineMs: 1_500 }),
        proofSource,
        approved: [approvedFor(true)],
      });
      const denied = await rejection(runRead(tight, caller(adminId), server.id, roster));
      expect(denied.reason).toBe('busy');

      const waiting = serviceFor({
        admission: admissionFor(),
        proofSource,
        approved: [approvedFor(true)],
      });
      const pending = runRead(waiting, caller(adminId), server.id, roster);
      const waitForWaiter = async (): Promise<void> => {
        const deadline = Date.now() + 5_000;
        for (;;) {
          const rows = await sql<{ count: number }[]>`
            SELECT count(*)::int AS count
              FROM pg_locks
             WHERE locktype = 'advisory'
               AND NOT granted
               AND classid::bigint = ${Math.floor(LIFECYCLE_LOCK_KEY / 4_294_967_296)}
               AND objid::bigint = ${LIFECYCLE_LOCK_KEY % 4_294_967_296}
          `;
          if ((rows[0]?.count ?? 0) >= 1) return;
          if (Date.now() > deadline) throw new Error('expected a 7332 waiter');
          await tick();
        }
      };
      await waitForWaiter();
      await blocker`COMMIT`;
      await expect(pending).resolves.toMatchObject({ type: 'roster' });
    } finally {
      await blocker.release();
    }
  });

  it('denies on durable backup fence, boot barrier, shutdown and ownership loss before start', async () => {
    const server = await insertServer();
    inspectImpl = defaultInspectFor(server);
    let execCalls = 0;
    const started = { count: 0 };
    execImpl = (options) => {
      execCalls += 1;
      return execFor(rosterReply(['Alice']), {
        onStart: () => {
          started.count += 1;
        },
      })(options);
    };
    const proofSource = fixtureProofSource(server);

    const backup = await db
      .insert(schema.serverBackups)
      .values({
        id: crypto.randomUUID(),
        serverId: server.id,
        actorId: adminId,
        requestId: null,
        idempotencyKey: crypto.randomUUID(),
        containerIdAtClaim: server.containerId,
        minecraftVersionAtClaim: server.version,
        archiveBudgetBytes: 1_000,
        status: 'PENDING',
        deadlineAt: new Date(Date.now() + 60_000),
      })
      .returning();
    const fenced = serviceFor({
      admission: admissionFor(),
      proofSource,
      approved: [approvedFor(true)],
    });
    expect((await rejection(runRead(fenced, caller(adminId), server.id, roster))).reason).toBe(
      'busy',
    );
    await db.delete(schema.serverBackups).where(eq(schema.serverBackups.id, backup[0]!.id));

    const bootHeld = new RconAdmissionService(
      undefined,
      { now: () => monotonicNow, bootStartedAt: monotonicNow, allowLegacyUnorderedReserve: false },
      db as unknown as DrizzleDB,
    );
    const bootService = serviceFor({
      admission: bootHeld,
      proofSource,
      approved: [approvedFor(true)],
    });
    expect((await rejection(runRead(bootService, caller(adminId), server.id, roster))).reason).toBe(
      'unavailable',
    );

    const shuttingDown = admissionFor();
    const shutdownService = serviceFor({
      admission: shuttingDown,
      proofSource,
      approved: [approvedFor(true)],
    });
    shuttingDown.beginShutdown();
    expect(
      (await rejection(runRead(shutdownService, caller(adminId), server.id, roster))).reason,
    ).toBe('unavailable');

    const ownership = makeOwnership();
    const ownerService = serviceFor({
      admission: admissionFor(ownership.guard),
      proofSource,
      approved: [approvedFor(true)],
    });
    let inspections = 0;
    inspectImpl = () => {
      inspections += 1;
      // Ownership lost between the reserved ticket and the start edge.
      if (inspections === 2) ownership.lose();
      return defaultInspectFor(server)();
    };
    const denied = await rejection(runRead(ownerService, caller(adminId), server.id, roster));
    expect(denied.reason).toBe('unavailable');
    expect(started.count).toBe(0);
    expect(execCalls).toBe(1);
  });

  it('serializes the single playerRead slot across same-server and lane contention', async () => {
    const server = await insertServer();
    inspectImpl = defaultInspectFor(server);
    const held = new PassThrough();
    const started = defer();
    let execCalls = 0;
    execImpl = (options) => {
      execCalls += 1;
      if (execCalls === 1) {
        return execFor(rosterReply(['Alice']), {
          holdStream: held,
          onStart: () => started.resolve(),
        })(options);
      }
      return execFor(rosterReply(['Alice']))(options);
    };
    const service = serviceFor({
      admission: admissionFor(),
      proofSource: fixtureProofSource(server),
      approved: [approvedFor(true)],
    });
    const first = runRead(service, caller(adminId), server.id, roster);
    await started.promise;
    // The first read is inside exec.start holding the sole playerRead slot.
    try {
      const sameServer = await rejection(runRead(service, caller(adminId), server.id, roster));
      expect(sameServer.reason).toBe('busy');
    } finally {
      held.write(rosterReply(['Alice']));
      held.end();
    }
    await expect(first).resolves.toMatchObject({ type: 'roster', count: 1 });
    expect(execCalls).toBe(1);

    // Lane cap is global: while another server's read holds the single slot,
    // a different server denies capacity without a second start.
    const firstServer = await insertServer();
    const otherServer = await insertServer();
    const hold2 = new PassThrough();
    const firstStarted = defer();
    execCalls = 0;
    execImpl = (options, containerId) => {
      if (containerId !== firstServer.containerId) {
        return execFor(rosterReply([]))(options);
      }
      execCalls += 1;
      if (execCalls === 1) {
        return execFor(rosterReply([]), {
          holdStream: hold2,
          onStart: () => firstStarted.resolve(),
        })(options);
      }
      return execFor(rosterReply([]))(options);
    };
    inspectImpl = (containerId) =>
      defaultInspectFor(containerId === otherServer.containerId ? otherServer : firstServer)();
    const admission = admissionFor();
    const firstService = serviceFor({
      admission,
      proofSource: fixtureProofSource(firstServer),
      approved: [approvedFor(true)],
    });
    const secondService = serviceFor({
      admission,
      proofSource: fixtureProofSource(otherServer),
      approved: [approvedFor(true)],
    });
    const holding = runRead(firstService, caller(adminId), firstServer.id, roster);
    await firstStarted.promise;
    expect(
      (await rejection(runRead(secondService, caller(adminId), otherServer.id, roster))).reason,
    ).toBe('capacity');
    hold2.write(rosterReply([]));
    hold2.end();
    await expect(holding).resolves.toMatchObject({ type: 'roster' });
    expect(execCalls).toBe(1);
  });

  it('keeps a conflicting lifecycle claim out while the read holds the slot', async () => {
    const server = await insertServer();
    const admission = admissionFor();
    inspectImpl = defaultInspectFor(server);
    const held = new PassThrough();
    const started = defer();
    execImpl = execFor(rosterReply([]), { holdStream: held, onStart: () => started.resolve() });
    const service = serviceFor({
      admission,
      proofSource: fixtureProofSource(server),
      approved: [approvedFor(true)],
    });
    const pending = runRead(service, caller(adminId), server.id, roster);
    await started.promise;
    let outcome: 'committed' | 'busy' = 'committed';
    try {
      await db.transaction(async (tx) => {
        // SAFETY: drizzle transaction exposes the FenceTx surface used by lifecycle-fence.
        const fenceTx = tx as unknown as FenceTx;
        await lockLifecycle(fenceTx);
        await lockServerRowForUpdate(fenceTx, server.id);
        admission.assertTargetIdleInTx(fenceTx, server.id);
        await tx
          .update(schema.servers)
          .set({ status: 'STOPPING' })
          .where(eq(schema.servers.id, server.id));
      });
    } catch (error) {
      if (error instanceof RconTargetBusyError) outcome = 'busy';
      else throw error;
    } finally {
      held.write(rosterReply([]));
      held.end();
    }
    expect(outcome).toBe('busy');
    await expect(pending).resolves.toMatchObject({ type: 'roster' });
  });

  it('holds capacity on unknown outcome and releases only with terminal proof', async () => {
    const server = await insertServer();
    inspectImpl = defaultInspectFor(server);
    let starts = 0;
    let execCalls = 0;
    execImpl = (options) => {
      execCalls += 1;
      if (execCalls === 1) {
        return Promise.resolve({
          id: 'exec-1',
          start: jest.fn(async () => {
            starts += 1;
            throw new Error('start failed');
          }),
          inspect: jest.fn(async () => ({ Running: false, ExitCode: 0 })),
        });
      }
      return execFor(rosterReply([]), {
        onStart: () => {
          starts += 1;
        },
      })(options);
    };
    const admission = admissionFor();
    const service = serviceFor({
      admission,
      proofSource: fixtureProofSource(server),
      approved: [approvedFor(true)],
    });
    const failed = await rejection(runRead(service, caller(adminId), server.id, roster));
    expect(failed.reason).toBe('unavailable');
    expect(starts).toBe(1);
    // The unknown-outcome hold keeps the slot charged: no second start or retry.
    const contended = await rejection(runRead(service, caller(adminId), server.id, roster));
    expect(contended.reason).toBe('busy');
    expect(starts).toBe(1);
    expect(execCalls).toBe(1);
  });

  it('rejects target tuple drift under the lock but ignores display-only changes', async () => {
    const server = await insertServer();
    inspectImpl = defaultInspectFor(server);
    execImpl = execFor(rosterReply(['Alice']));
    const drifting = serviceFor({
      admission: admissionFor(),
      proofSource: fixtureProofSource(server, async (call) => {
        if (call === 1) {
          await db
            .update(schema.servers)
            .set({ motd: 'changed-under-read' })
            .where(eq(schema.servers.id, server.id));
        }
      }),
      approved: [approvedFor(true)],
    });
    expect((await rejection(runRead(drifting, caller(adminId), server.id, roster))).reason).toBe(
      'target_changed',
    );

    const displayOnly = await insertServer();
    inspectImpl = defaultInspectFor(displayOnly);
    execImpl = execFor(rosterReply(['Alice']));
    const display = serviceFor({
      admission: admissionFor(),
      proofSource: fixtureProofSource(displayOnly, async (call) => {
        if (call === 1) {
          await db
            .update(schema.servers)
            .set({ name: 'renamed-display' })
            .where(eq(schema.servers.id, displayOnly.id));
        }
      }),
      approved: [approvedFor(true)],
    });
    await expect(runRead(display, caller(adminId), displayOnly.id, roster)).resolves.toMatchObject({
      type: 'roster',
      count: 1,
    });
  });

  it('withholds output when the grant is revoked after reply and survives an over-age permit', async () => {
    const server = await insertServer();
    inspectImpl = defaultInspectFor(server);
    await db.insert(schema.modPermissions).values({
      userId: modId,
      permission: 'SERVER_PLAYER_ROSTER_READ',
      serverId: server.id,
    });
    execImpl = execFor(rosterReply(['Alice']), {
      onTerminalInspect: async () => {
        await db.delete(schema.modPermissions).where(eq(schema.modPermissions.userId, modId));
      },
    });
    const service = serviceFor({
      admission: admissionFor(),
      proofSource: fixtureProofSource(server),
      approved: [approvedFor(true)],
    });
    const withheld = await rejection(runRead(service, caller(modId), server.id, roster));
    expect(withheld.reason).toBe('forbidden');
    expect(JSON.stringify(withheld)).not.toContain('Alice');
    expect(withheld.message).toBe('Player read rejected: forbidden');

    // Over-age permit: the credential expires between the policy snapshot and the
    // synchronous exec.start gate.
    const expiring = await insertServer();
    inspectImpl = defaultInspectFor(expiring);
    let epochNow = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => epochNow);
    try {
      let starts = 0;
      execImpl = (options) => {
        const base = execFor(rosterReply(['Alice']), {
          onStart: () => {
            starts += 1;
          },
        });
        return base(options);
      };
      const proof = fixtureProofSource(expiring, async (call) => {
        if (call === 2) epochNow += 5_000;
      });
      const expiringService = serviceFor({
        admission: admissionFor(),
        proofSource: proof,
        approved: [approvedFor(true)],
      });
      const expired = await rejection(
        runRead(expiringService, caller(adminId, epochNow + 1_000), expiring.id, roster),
      );
      expect(expired.reason).toBe('session_expired');
      expect(starts).toBe(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('bounds stalled proofs and shutdown without stranding the slot or drain', async () => {
    // Stalled under-ticket proof with caller abort: settles and releases the reservation.
    const initialServer = await insertServer();
    inspectImpl = defaultInspectFor(initialServer);
    let execCalls = 0;
    execImpl = (options) => {
      execCalls += 1;
      return execFor(rosterReply(['Alice']))(options);
    };
    const initialAdmission = admissionFor();
    let initialSignal: AbortSignal | undefined;
    const stalledInitial: PlayerReadProofSource = {
      inspect: jest.fn((_target: ServerTargetTuple, _kind: PlayerReadKind, signal: AbortSignal) => {
        initialSignal = signal;
        return new Promise<PlayerReadProofResult>(() => undefined);
      }),
    };
    const initialService = serviceFor({
      admission: initialAdmission,
      proofSource: stalledInitial,
      approved: [approvedFor(true)],
      enrollment: enrollmentForServer(initialServer),
    });
    const callerAbort = new AbortController();
    const stalledPending = runRead(initialService, caller(adminId), initialServer.id, roster, {
      signal: callerAbort.signal,
    });
    const waitForInspect = async (mock: jest.Mock): Promise<void> => {
      const deadline = Date.now() + 5_000;
      while (mock.mock.calls.length === 0) {
        if (Date.now() > deadline) throw new Error('expected proof inspection');
        await tick();
      }
    };
    await waitForInspect(stalledInitial.inspect as jest.Mock);
    callerAbort.abort('caller');
    expect((await rejection(stalledPending)).reason).toBe('unavailable');
    expect(initialSignal?.aborted).toBe(true);
    expect(execCalls).toBe(0);
    const initialOkService = serviceFor({
      admission: initialAdmission,
      proofSource: fixtureProofSource(initialServer),
      approved: [approvedFor(true)],
    });
    await expect(
      runRead(initialOkService, caller(adminId), initialServer.id, roster),
    ).resolves.toMatchObject({ type: 'roster', count: 1 });

    // Shutdown during the under-ticket proof aborts the inspection and releases the slot.
    const shutdownServer = await insertServer();
    inspectImpl = defaultInspectFor(shutdownServer);
    const shutdownAdmission = admissionFor();
    let shutdownInitialSignal: AbortSignal | undefined;
    const shutdownInitial: PlayerReadProofSource = {
      inspect: jest.fn((_target: ServerTargetTuple, _kind: PlayerReadKind, signal: AbortSignal) => {
        shutdownInitialSignal = signal;
        return new Promise<PlayerReadProofResult>(() => undefined);
      }),
    };
    const shutdownInitialService = serviceFor({
      admission: shutdownAdmission,
      proofSource: shutdownInitial,
      approved: [approvedFor(true)],
      enrollment: enrollmentForServer(shutdownServer),
    });
    const shutdownInitialPending = runRead(
      shutdownInitialService,
      caller(adminId),
      shutdownServer.id,
      roster,
    );
    await waitForInspect(shutdownInitial.inspect as jest.Mock);
    shutdownAdmission.beginShutdown();
    expect((await rejection(shutdownInitialPending)).reason).toBe('unavailable');
    expect(shutdownInitialSignal?.aborted).toBe(true);
    expect(execCalls).toBe(1);

    // Shutdown during the beforeStart proof aborts it and releases with cancelUnused.
    const beforeServer = await insertServer();
    inspectImpl = defaultInspectFor(beforeServer);
    let beforeStarts = 0;
    execImpl = (options) =>
      execFor(rosterReply([]), {
        onStart: () => {
          beforeStarts += 1;
        },
      })(options);
    const beforeAdmission = admissionFor();
    const beforeEnrollment = enrollmentForServer(beforeServer);
    let beforeCalls = 0;
    let beforeSignal: AbortSignal | undefined;
    const beforeProof: PlayerReadProofSource = {
      inspect: jest.fn(
        async (target: ServerTargetTuple, kind: PlayerReadKind, signal: AbortSignal) => {
          beforeCalls += 1;
          if (beforeCalls === 2) {
            beforeSignal = signal;
            return new Promise<PlayerReadProofResult>(() => undefined);
          }
          return { ok: true as const, proof: proofFor(beforeServer, kind, beforeEnrollment) };
        },
      ),
    };
    const beforeService = serviceFor({
      admission: beforeAdmission,
      proofSource: beforeProof,
      approved: [approvedFor(true)],
      enrollment: beforeEnrollment,
    });
    const beforePending = runRead(beforeService, caller(adminId), beforeServer.id, roster);
    const deadline = Date.now() + 5_000;
    while (beforeCalls < 2) {
      if (Date.now() > deadline) throw new Error('expected beforeStart proof');
      await tick();
    }
    beforeAdmission.beginShutdown();
    expect((await rejection(beforePending)).reason).toBe('unavailable');
    expect(beforeSignal?.aborted).toBe(true);
    expect(beforeStarts).toBe(0);
    await expect(beforeAdmission.drainUntil(monotonicNow + 1_000)).resolves.toBe(true);
  });

  it('bounds policy reads on blocked auth/server rows without holding slot or drain', async () => {
    const server = await insertServer();
    inspectImpl = defaultInspectFor(server);
    let execCalls = 0;
    execImpl = (options) => {
      execCalls += 1;
      return execFor(rosterReply(['Alice']))(options);
    };
    const admission = admissionFor();
    const service = serviceFor({
      admission,
      proofSource: fixtureProofSource(server),
      approved: [approvedFor(true)],
    });

    // Initial policy query blocked on the auth table: lock_timeout maps to unavailable.
    const blocker = await sql.reserve();
    await blocker`BEGIN`;
    await blocker`LOCK TABLE users IN ACCESS EXCLUSIVE MODE`;
    const blockedStart = Date.now();
    try {
      const denied = await rejection(runRead(service, caller(adminId), server.id, roster));
      expect(denied.reason).toBe('unavailable');
    } finally {
      await blocker`ROLLBACK`;
      await blocker.release();
    }
    expect(Date.now() - blockedStart).toBeLessThan(4_000);
    expect(execCalls).toBe(0);
    await expect(runRead(service, caller(adminId), server.id, roster)).resolves.toMatchObject({
      type: 'roster',
      count: 1,
    });
    expect(execCalls).toBe(1);

    // After-reply policy recheck blocked while the slot is held: timeout withholds
    // the snapshot, releases the slot and leaves no drain hold.
    const replyServer = await insertServer();
    inspectImpl = defaultInspectFor(replyServer);
    let locker: Awaited<ReturnType<typeof sql.reserve>> | undefined;
    const replyAdmission = admissionFor();
    execImpl = (options) =>
      execFor(rosterReply(['Alice']), {
        onTerminalInspect: async () => {
          const reserved = await sql.reserve();
          await reserved`BEGIN`;
          await reserved`LOCK TABLE users IN ACCESS EXCLUSIVE MODE`;
          locker = reserved;
        },
      })(options);
    const replyService = serviceFor({
      admission: replyAdmission,
      proofSource: fixtureProofSource(replyServer),
      approved: [approvedFor(true)],
    });
    try {
      const withheld = await rejection(
        runRead(replyService, caller(adminId), replyServer.id, roster),
      );
      expect(withheld.reason).toBe('unavailable');
      expect(JSON.stringify(withheld)).not.toContain('Alice');
    } finally {
      if (locker !== undefined) {
        await locker`ROLLBACK`;
        await locker.release();
      }
    }
    await expect(replyAdmission.drainUntil(monotonicNow + 1_000)).resolves.toBe(true);
    execImpl = execFor(rosterReply(['Alice']));
    await expect(
      runRead(replyService, caller(adminId), replyServer.id, roster),
    ).resolves.toMatchObject({ type: 'roster', count: 1 });
  });

  it('binds the closed runtime/proof identity exactly under ticket after reserve and after reply', async () => {
    const mutations: Array<(proof: BoundReadProof) => BoundReadProof> = [
      (proof) => ({
        ...proof,
        runtime: { ...proof.runtime, imageId: `sha256:${'f'.repeat(64)}` },
      }),
      (proof) => ({
        ...proof,
        runtime: { ...proof.runtime, effectiveConfigDigest: 'f'.repeat(64) },
      }),
      (proof) => ({
        ...proof,
        runtime: { ...proof.runtime, dataMountSource: '/arbitrary/mount' },
      }),
      (proof) => ({
        ...proof,
        runtime: { ...proof.runtime, extra: 'field' } as unknown as BoundReadProof['runtime'],
      }),
    ];
    for (const mutate of mutations) {
      const server = await insertServer();
      const enrollment = enrollmentForServer(server);
      inspectImpl = defaultInspectFor(server);
      let execCalls = 0;
      execImpl = (options) => {
        execCalls += 1;
        return execFor(rosterReply([]))(options);
      };
      const proofSource: PlayerReadProofSource = {
        inspect: jest.fn(async (_target: ServerTargetTuple, kind: PlayerReadKind) => ({
          ok: true as const,
          proof: mutate(proofFor(server, kind, enrollment)),
        })),
      };
      const service = serviceFor({
        admission: admissionFor(),
        proofSource,
        approved: [approvedFor(true)],
        enrollment,
      });
      const error = await rejection(runRead(service, caller(adminId), server.id, roster));
      expect(error.reason).toBe('target_changed');
      expect(execCalls).toBe(0);
    }

    // After-reply mismatch withholds the snapshot and still releases the slot.
    const server = await insertServer();
    const enrollment = enrollmentForServer(server);
    inspectImpl = defaultInspectFor(server);
    let proofCalls = 0;
    const afterSource: PlayerReadProofSource = {
      inspect: jest.fn(async (_target: ServerTargetTuple, kind: PlayerReadKind) => {
        proofCalls += 1;
        const base = proofFor(server, kind, enrollment);
        const proof =
          proofCalls === 3
            ? {
                ...base,
                runtime: { ...base.runtime, imageId: `sha256:${'f'.repeat(64)}` },
              }
            : base;
        return { ok: true as const, proof };
      }),
    };
    const admission = admissionFor();
    execImpl = execFor(rosterReply(['Alice']));
    const service = serviceFor({
      admission,
      proofSource: afterSource,
      approved: [approvedFor(true)],
      enrollment,
    });
    const withheld = await rejection(runRead(service, caller(adminId), server.id, roster));
    expect(withheld.reason).toBe('target_changed');
    expect(JSON.stringify(withheld)).not.toContain('Alice');
    await expect(admission.drainUntil(monotonicNow + 1_000)).resolves.toBe(true);

    // Slot is free after the withheld proof rejection.
    proofCalls = 10;
    execImpl = execFor(rosterReply(['Alice']));
    await expect(runRead(service, caller(adminId), server.id, roster)).resolves.toMatchObject({
      type: 'roster',
      count: 1,
    });
  });

  it('enforces sealed enrollment expiry at exact boundaries, gate, after reply and clock faults', async () => {
    // Just before both wall and derived monotonic cuts succeeds.
    const beforeCuts = await insertServer();
    inspectImpl = defaultInspectFor(beforeCuts);
    const beforeEnrollment = enrollmentForServer(beforeCuts, {
      expiresAtEpochMs: FIXTURE_APPROVED_AT_MS + 600_000,
    });
    wallNow = beforeEnrollment.input.expiresAtEpochMs - 1;
    execImpl = execFor(rosterReply([]));
    const beforeService = serviceFor({
      admission: admissionFor(),
      proofSource: fixtureProofSource(beforeCuts, undefined, beforeEnrollment),
      approved: [approvedFor(true)],
    });
    await expect(
      runRead(beforeService, caller(adminId), beforeCuts.id, roster),
    ).resolves.toMatchObject({ type: 'roster', count: 0 });

    // Exact wall equality denies before proof/reserve with zero Docker work.
    const exactWall = await insertServer();
    inspectImpl = defaultInspectFor(exactWall);
    const exactWallEnrollment = enrollmentForServer(exactWall, {
      expiresAtEpochMs: BASE_WALL + 5_000,
    });
    wallNow = exactWallEnrollment.input.expiresAtEpochMs;
    let exactExecCalls = 0;
    execImpl = (options) => {
      exactExecCalls += 1;
      return execFor(rosterReply([]))(options);
    };
    const exactWallService = serviceFor({
      admission: admissionFor(),
      proofSource: fixtureProofSource(exactWall, undefined, exactWallEnrollment),
      approved: [approvedFor(true)],
      enrollment: exactWallEnrollment,
    });
    expect(
      (await rejection(runRead(exactWallService, caller(adminId), exactWall.id, roster))).reason,
    ).toBe('enrollment_expired');
    expect(exactExecCalls).toBe(0);

    // Exact monotonic cut equality denies under ticket after reserve with zero exec.
    const exactMono = await insertServer();
    inspectImpl = defaultInspectFor(exactMono);
    const exactMonoEnrollment = enrollmentForServer(exactMono, {
      expiresAtEpochMs: BASE_WALL + 50_000,
    });
    wallNow = exactMonoEnrollment.input.expiresAtEpochMs - 10_000;
    monotonicNow = RCON_BOOT_BARRIER_MS;
    const monoCut = monotonicNow + 10_000;
    let monoExecCalls = 0;
    execImpl = (options) => {
      monoExecCalls += 1;
      return execFor(rosterReply([]))(options);
    };
    const exactMonoService = serviceFor({
      admission: admissionFor(),
      proofSource: fixtureProofSource(
        exactMono,
        async (call) => {
          if (call === 1) monotonicNow = monoCut;
        },
        exactMonoEnrollment,
      ),
      approved: [approvedFor(true)],
      enrollment: exactMonoEnrollment,
    });
    expect(
      (await rejection(runRead(exactMonoService, caller(adminId), exactMono.id, roster))).reason,
    ).toBe('enrollment_expired');
    expect(monoExecCalls).toBe(0);

    // Exact immediate pre-exec.start gate: expiry lands on the final runtime
    // inspect after confirm/handoff, before assertStartAllowed and exec.start.
    const gated = await insertServer();
    wallNow = BASE_WALL;
    monotonicNow = RCON_BOOT_BARRIER_MS;
    const gatedEnrollment = enrollmentForServer(gated, {
      expiresAtEpochMs: BASE_WALL + 5_000,
    });
    let gatedInspects = 0;
    inspectImpl = () => {
      gatedInspects += 1;
      if (gatedInspects === 2) wallNow = gatedEnrollment.input.expiresAtEpochMs;
      return defaultInspectFor(gated)();
    };
    let starts = 0;
    execImpl = (options) =>
      execFor(rosterReply(['Alice']), {
        onStart: () => {
          starts += 1;
        },
      })(options);
    const gatedAdmission = admissionFor();
    const gatedService = serviceFor({
      admission: gatedAdmission,
      proofSource: fixtureProofSource(gated, undefined, gatedEnrollment),
      approved: [approvedFor(true)],
      enrollment: gatedEnrollment,
    });
    const gatedError = await rejection(runRead(gatedService, caller(adminId), gated.id, roster));
    expect(gatedError.reason).toBe('enrollment_expired');
    expect(gatedInspects).toBe(2);
    expect(starts).toBe(0);
    expect(JSON.stringify(gatedError)).not.toContain('Alice');
    await expect(gatedAdmission.drainUntil(monotonicNow + 1_000)).resolves.toBe(true);

    // Expiry between start and reply withholds the snapshot and preserves the receipt.
    const afterReply = await insertServer();
    inspectImpl = defaultInspectFor(afterReply);
    wallNow = BASE_WALL;
    monotonicNow = RCON_BOOT_BARRIER_MS;
    const replyEnrollment = enrollmentForServer(afterReply, {
      expiresAtEpochMs: BASE_WALL + 5_000,
    });
    let replyStarts = 0;
    execImpl = (options) =>
      execFor(rosterReply(['Alice']), {
        onStart: () => {
          replyStarts += 1;
        },
      })(options);
    const replyAdmission = admissionFor();
    const replyService = serviceFor({
      admission: replyAdmission,
      proofSource: fixtureProofSource(
        afterReply,
        async (call) => {
          if (call === 3) wallNow = replyEnrollment.input.expiresAtEpochMs;
        },
        replyEnrollment,
      ),
      approved: [approvedFor(true)],
      enrollment: replyEnrollment,
    });
    const withheld = await rejection(runRead(replyService, caller(adminId), afterReply.id, roster));
    expect(withheld.reason).toBe('enrollment_expired');
    expect(replyStarts).toBe(1);
    expect(JSON.stringify(withheld)).not.toContain('Alice');
    await expect(replyAdmission.drainUntil(monotonicNow + 1_000)).resolves.toBe(true);

    // Clock regression and invalid samples fail closed as untrusted time.
    const regression = await insertServer();
    inspectImpl = defaultInspectFor(regression);
    wallNow = BASE_WALL;
    monotonicNow = RCON_BOOT_BARRIER_MS;
    const regressionService = serviceFor({
      admission: admissionFor(),
      proofSource: fixtureProofSource(regression, async (call) => {
        if (call === 1) monotonicNow = RCON_BOOT_BARRIER_MS - 1;
      }),
      approved: [approvedFor(true)],
    });
    expect(
      (await rejection(runRead(regressionService, caller(adminId), regression.id, roster))).reason,
    ).toBe('enrollment_clock_untrusted');

    const invalidClock = await insertServer();
    inspectImpl = defaultInspectFor(invalidClock);
    wallNow = Number.NaN;
    monotonicNow = RCON_BOOT_BARRIER_MS;
    const invalidService = serviceFor({
      admission: admissionFor(),
      proofSource: fixtureProofSource(invalidClock),
      approved: [approvedFor(true)],
    });
    expect(
      (await rejection(runRead(invalidService, caller(adminId), invalidClock.id, roster))).reason,
    ).toBe('enrollment_clock_untrusted');
  });

  it('enforces the live startup-envelope projection and one-shot key at the production boundary', async () => {
    wallNow = BASE_WALL;
    monotonicNow = RCON_BOOT_BARRIER_MS;
    const server = await insertServer();
    const containerId = server.containerId ?? '';
    const liveEnv = [
      'EULA=TRUE',
      'ENABLE_RCON=TRUE',
      'TYPE=VANILLA',
      'VERSION=1.21.1',
      'MEMORY=1024M',
      'ONLINE_MODE=TRUE',
      'MOTD=Welcome secret-looking-value',
      'SEED=987654321',
      ...Object.entries(PLAYER_READ_IMAGE_BASELINE_ENV_V2).map(([key, value]) => `${key}=${value}`),
    ];
    const rawFor = (overrides: Partial<Parameters<typeof makeRuntimeContainerInspect>[0]> = {}) =>
      makeRuntimeContainerInspect({
        serverId: server.id,
        containerId,
        startedAt: RUNTIME_TEST_STARTED_AT,
        env: liveEnv,
        ...overrides,
      });
    const baseRaw = rawFor();
    inspectImpl = async () => baseRaw;
    const baseDocker = dockerFor();
    const baseInspect = await baseDocker.inspectRuntimeTarget(server.id, containerId);
    if (!baseInspect.ok) throw new Error('base runtime inspect failed');
    const keyHex = '7'.repeat(64);
    const keyBytes = Buffer.from(keyHex, 'hex');
    const runContext = {
      enrollmentId: 'fixture-enrollment-1',
      enrollmentRevision: 'enrollment-rev-1',
      serverId: server.id,
      containerId,
      startedAt: RUNTIME_TEST_STARTED_AT_CANONICAL,
      imageId: RUNTIME_TEST_IMAGE_ID,
    };
    const baseEnvelope = projectStartupEnvelopeV1(baseRaw);
    if (baseEnvelope === null) throw new Error('base envelope projection failed');
    const startupDigest = computeStartupEnvelopeDigestV1({
      runContext,
      envelope: baseEnvelope,
      hmacKey: keyBytes,
    });
    if (startupDigest === null) throw new Error('base startup digest failed');
    const input = makeSealedEnrollmentInput({
      serverId: server.id,
      containerId,
      startedAt: RUNTIME_TEST_STARTED_AT_CANONICAL,
      imageId: RUNTIME_TEST_IMAGE_ID,
      runtimeConfigDigest: baseInspect.tuple.effectiveConfigDigest,
      startupEnvelopeDigest: startupDigest,
      onlineMode: server.onlineMode === true,
      artifactRuntimeIdentity: 'vanilla-1.21.1',
    });

    const runScenario = async (
      inspectRaw: () => unknown,
      keyInput: string | null,
    ): Promise<{
      error: PlayerReadError | null;
      releases: PlayerReadPreparedResponse[];
      execCalls: number;
      inspectCalls: number;
    }> => {
      let inspectCalls = 0;
      inspectImpl = async () => {
        inspectCalls += 1;
        return inspectRaw();
      };
      let execCalls = 0;
      execImpl = (options) => {
        execCalls += 1;
        return execFor(rosterReply(['Alice']))(options);
      };
      const docker = dockerFor();
      const { registry } = makeSealedRegistryFor(input);
      const stream = new PassThrough();
      if (keyInput !== null) stream.write(keyInput);
      stream.end();
      const keyProvider = new StdinStartupEnvelopeKeyProvider({ input: stream, isTty: false });
      const proofSource = new DockerPlayerReadProofSource(docker, registry, keyProvider);
      await proofSource.bootstrapStartupKey();
      const service = new PlayerReadService(
        new ConfigService({ SERVER_PLAYER_MANAGEMENT_ENABLED: 'true' }),
        admissionFor(),
        proofSource,
        docker,
        db as unknown as DrizzleDB,
        [approvedFor(true)],
        registry,
        { wallNow: () => wallNow, monotonicNow: () => monotonicNow },
      );
      const releases: PlayerReadPreparedResponse[] = [];
      const error = (await service
        .executePlayerRead(caller(adminId), server.id, roster, {
          release: (prepared) => {
            releases.push(prepared);
          },
        })
        .then(
          () => null,
          (caught: unknown) => caught,
        )) as PlayerReadError | null;
      return { error, releases, execCalls, inspectCalls };
    };

    const ok = await runScenario(() => baseRaw, `${keyHex}\n`);
    expect(ok.error).toBeNull();
    expect(ok.execCalls).toBe(1);
    expect(ok.releases).toHaveLength(1);
    expect(JSON.parse(ok.releases[0]?.body ?? '{}')).toMatchObject({
      players: [{ name: 'Alice' }],
    });
    expect(JSON.stringify(ok)).not.toContain(keyHex);
    expect(JSON.stringify(ok)).not.toContain('secret-looking-value');

    const changedSecret = await runScenario(
      () =>
        rawFor({
          env: liveEnv.map((entry) =>
            entry.startsWith('MOTD=') ? 'MOTD=changed-secret-value' : entry,
          ),
        }),
      `${keyHex}\n`,
    );
    expect(changedSecret.error?.reason).toBe('enrollment_mismatch');
    expect(changedSecret.execCalls).toBe(0);
    expect(changedSecret.releases).toHaveLength(0);

    const unexpectedEnv = await runScenario(
      () => rawFor({ env: [...liveEnv, 'RCON_PASSWORD=secret'] }),
      `${keyHex}\n`,
    );
    expect(unexpectedEnv.error?.reason).toBe('unsupported');
    expect(unexpectedEnv.execCalls).toBe(0);
    expect(unexpectedEnv.releases).toHaveLength(0);

    const changedField = await runScenario(
      () => rawFor({ entrypoint: ['/changed-entrypoint.sh'] }),
      `${keyHex}\n`,
    );
    expect(changedField.error?.reason).toBe('enrollment_mismatch');
    expect(changedField.execCalls).toBe(0);

    const executionDrifts: ReadonlyArray<
      readonly [string, (raw: ReturnType<typeof rawFor>) => void]
    > = [
      ['runtime', (raw) => setInspectPath(raw, ['HostConfig', 'Runtime'], 'kata-runtime')],
      ['pid mode', (raw) => setInspectPath(raw, ['HostConfig', 'PidMode'], 'host')],
      ['ipc mode', (raw) => setInspectPath(raw, ['HostConfig', 'IpcMode'], 'host')],
      ['uts mode', (raw) => setInspectPath(raw, ['HostConfig', 'UTSMode'], 'host')],
      ['user namespace', (raw) => setInspectPath(raw, ['HostConfig', 'UsernsMode'], 'host')],
      ['cgroup namespace', (raw) => setInspectPath(raw, ['HostConfig', 'CgroupnsMode'], 'host')],
      ['cgroup parent', (raw) => setInspectPath(raw, ['HostConfig', 'CgroupParent'], '/other')],
      ['init', (raw) => setInspectPath(raw, ['HostConfig', 'Init'], true)],
      [
        'devices',
        (raw) => setInspectPath(raw, ['HostConfig', 'Devices'], [{ PathOnHost: '/dev/x' }]),
      ],
      [
        'device requests',
        (raw) => setInspectPath(raw, ['HostConfig', 'DeviceRequests'], [{ Driver: 'nvidia' }]),
      ],
      ['extra hosts', (raw) => setInspectPath(raw, ['HostConfig', 'ExtraHosts'], ['evil:1.2.3.4'])],
      ['dns', (raw) => setInspectPath(raw, ['HostConfig', 'Dns'], ['8.8.8.8'])],
      ['group add', (raw) => setInspectPath(raw, ['HostConfig', 'GroupAdd'], ['root'])],
      ['ulimits', (raw) => setInspectPath(raw, ['HostConfig', 'Ulimits'], [{ Name: 'nofile' }])],
      [
        'sysctls',
        (raw) => setInspectPath(raw, ['HostConfig', 'Sysctls'], { 'net.ipv4.ip_forward': '1' }),
      ],
      ['oom score', (raw) => setInspectPath(raw, ['HostConfig', 'OomScoreAdj'], 100)],
      ['oom kill disable', (raw) => setInspectPath(raw, ['HostConfig', 'OomKillDisable'], true)],
      ['readonly rootfs', (raw) => setInspectPath(raw, ['HostConfig', 'ReadonlyRootfs'], true)],
      [
        'unexpected host field',
        (raw) => setInspectPath(raw, ['HostConfig', 'SecretField'], 'secret-raw-echo'),
      ],
      [
        'unexpected config field',
        (raw) => setInspectPath(raw, ['Config', 'SecretOverride'], 'secret-raw-echo'),
      ],
      [
        'log config options',
        (raw) =>
          setInspectPath(raw, ['HostConfig', 'LogConfig', 'Config'], {
            'max-size': 'secret-raw-echo',
          }),
      ],
    ];
    for (const [name, mutate] of executionDrifts) {
      const driftedRaw = rawFor();
      mutate(driftedRaw);
      const drift = await runScenario(() => driftedRaw, `${keyHex}\n`);
      expect(`${name}:${String(drift.error?.reason)}`).toBe(`${name}:unsupported`);
      expect(drift.execCalls).toBe(0);
      expect(drift.releases).toHaveLength(0);
      const emitted = JSON.stringify(drift);
      expect(emitted).not.toContain(keyHex);
      expect(emitted).not.toContain('secret-raw-echo');
    }

    const pinnedDrifts: ReadonlyArray<readonly [string, (raw: ReturnType<typeof rawFor>) => void]> =
      [
        ...Object.entries(PLAYER_READ_IMAGE_BASELINE_ENV_V2).flatMap(([key, value]) => [
          [
            `baseline env drift ${key}`,
            (raw: ReturnType<typeof rawFor>) => {
              const config = raw.Config as Record<string, unknown>;
              config.Env = (config.Env as string[]).map((entry) =>
                entry.startsWith(`${key}=`) ? `${key}=${value}-drift` : entry,
              );
            },
          ] as const,
          [
            `baseline env missing ${key}`,
            (raw: ReturnType<typeof rawFor>) => {
              const config = raw.Config as Record<string, unknown>;
              config.Env = (config.Env as string[]).filter((entry) => !entry.startsWith(`${key}=`));
            },
          ] as const,
        ]),
        [
          'pinned image label drift',
          (raw: ReturnType<typeof rawFor>) => {
            const config = raw.Config as Record<string, unknown>;
            const labels = config.Labels as Record<string, string>;
            labels['org.opencontainers.image.revision'] = 'drifted';
          },
        ],
        [
          'extra fixture label',
          (raw: ReturnType<typeof rawFor>) => {
            const config = raw.Config as Record<string, unknown>;
            const labels = config.Labels as Record<string, string>;
            labels['b21cap.row'] = 'fixture';
          },
        ],
      ];
    for (const [name, mutate] of pinnedDrifts) {
      const driftedRaw = rawFor();
      mutate(driftedRaw);
      const drift = await runScenario(() => driftedRaw, `${keyHex}\n`);
      expect(`${name}:${String(drift.error?.reason)}`).toBe(`${name}:unsupported`);
      expect(drift.execCalls).toBe(0);
      expect(drift.releases).toHaveLength(0);
      const emitted = JSON.stringify(drift);
      expect(emitted).not.toContain(keyHex);
      expect(emitted).not.toContain('drifted');
    }

    const wrongKey = await runScenario(() => baseRaw, `${'9'.repeat(64)}\n`);
    expect(wrongKey.error?.reason).toBe('enrollment_mismatch');
    expect(wrongKey.execCalls).toBe(0);
    expect(wrongKey.releases).toHaveLength(0);

    const missingKey = await runScenario(() => baseRaw, null);
    expect(missingKey.error?.reason).toBe('unsupported');
    expect(missingKey.execCalls).toBe(0);
    expect(missingKey.inspectCalls).toBe(0);
    expect(missingKey.releases).toHaveLength(0);

    const runDrift = await runScenario(
      () => rawFor({ startedAt: '2026-02-02T00:00:00.000Z' }),
      `${keyHex}\n`,
    );
    expect(runDrift.error?.reason).toBe('target_changed');
    expect(runDrift.execCalls).toBe(0);
    expect(runDrift.releases).toHaveLength(0);
  });

  it('releases only through the synchronous sink and settles safely when the sink fails', async () => {
    const server = await insertServer();
    inspectImpl = defaultInspectFor(server);
    execImpl = execFor(rosterReply(['Alice']));
    const admission = admissionFor();
    const service = serviceFor({
      admission,
      proofSource: fixtureProofSource(server),
      approved: [approvedFor(true)],
    });
    const finishSpy = jest.spyOn(admission, 'finish');
    const releases: PlayerReadPreparedResponse[] = [];
    await service.executePlayerRead(caller(adminId), server.id, roster, {
      release: (prepared) => {
        expect(finishSpy).not.toHaveBeenCalled();
        releases.push(prepared);
      },
    });
    expect(releases).toHaveLength(1);
    expect(finishSpy).toHaveBeenCalledTimes(1);
    finishSpy.mockRestore();

    const failingServer = await insertServer();
    inspectImpl = defaultInspectFor(failingServer);
    execImpl = execFor(rosterReply(['Bob']));
    const failingAdmission = admissionFor();
    const failingService = serviceFor({
      admission: failingAdmission,
      proofSource: fixtureProofSource(failingServer),
      approved: [approvedFor(true)],
    });
    const failed = (await failingService
      .executePlayerRead(caller(adminId), failingServer.id, roster, {
        release: () => {
          throw new Error('sink write failure');
        },
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      )) as PlayerReadError | null;
    expect(failed?.reason).toBe('unavailable');
    await expect(failingAdmission.drainUntil(monotonicNow + 1_000)).resolves.toBe(true);
  });

  it('keeps the production proof adapter unsupported with zero exec in shipped wiring', async () => {
    const server = await insertServer();
    inspectImpl = defaultInspectFor(server);
    let execCalls = 0;
    execImpl = (options) => {
      execCalls += 1;
      return execFor(rosterReply([]))(options);
    };
    const admission = admissionFor();
    const service = new PlayerReadService(
      new ConfigService({ SERVER_PLAYER_MANAGEMENT_ENABLED: 'true' }),
      admission,
      new DockerPlayerReadProofSource(dockerFor()),
      dockerFor(),
      db as unknown as DrizzleDB,
      [approvedFor(true)],
    );
    const error = await rejection(runRead(service, caller(adminId), server.id, roster));
    expect(error.reason).toBe('unsupported');
    expect(execCalls).toBe(0);

    // Normal build + env overrides + main flag true still never admits or execs.
    process.env.SERVER_PLAYER_MANAGEMENT_ENABLED = 'true';
    process.env.SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED = 'true';
    process.env.PLAYER_READ_SEALED_ENROLLMENT = JSON.stringify(enrollmentForServer(server).input);
    try {
      const overrideProofSource = fixtureProofSource(server);
      const overrideService = new PlayerReadService(
        new ConfigService({ SERVER_PLAYER_MANAGEMENT_ENABLED: 'true' }),
        admission,
        overrideProofSource,
        dockerFor(),
        db as unknown as DrizzleDB,
        [approvedFor(true)],
      );
      const overridden = await rejection(
        runRead(overrideService, caller(adminId), server.id, roster),
      );
      expect(overridden.reason).toBe('unsupported');
      expect(overrideProofSource.inspect).not.toHaveBeenCalled();
      expect(execCalls).toBe(0);
    } finally {
      delete process.env.SERVER_PLAYER_MANAGEMENT_ENABLED;
      delete process.env.SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED;
      delete process.env.PLAYER_READ_SEALED_ENROLLMENT;
    }

    // Shipped construction without fixture evidence also never admits.
    const shipped = new PlayerReadService(
      new ConfigService({ SERVER_PLAYER_MANAGEMENT_ENABLED: 'true' }),
      admission,
      fixtureProofSource(server),
      dockerFor(),
      db as unknown as DrizzleDB,
      [],
    );
    expect((await rejection(runRead(shipped, caller(adminId), server.id, roster))).reason).toBe(
      'unsupported',
    );
    expect(execCalls).toBe(0);
    expect(PLAYER_READ_APPROVED_EVIDENCE).toBeDefined();
  });
});
