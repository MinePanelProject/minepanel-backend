/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import 'reflect-metadata';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import postgres from 'postgres';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { RefreshSessionVerifier } from '../src/auth/refresh-session-verifier';
import { buildCorsOptions } from '../src/common/cors-options';
import { getCanonicalCorsOrigin } from '../src/common/cors-origin';
import { DbExceptionFilter } from '../src/common/filters/db-exception.filter';
import { requestIdMiddleware } from '../src/common/request-id.middleware';
import { DRIZZLE, type DrizzleDB } from '../src/db/db.module';
import { runProductionMigrations } from '../src/db/migrate';
import { applyRuntimeGrants, provisionDatabaseRoles } from '../src/db/roles';
import { DOCKERODE } from '../src/docker/docker.constants';
import { DockerService } from '../src/docker/docker.service';
import {
  type ExtensionsBootSnapshot,
  resolveExtensionsBootSnapshot,
} from '../src/extensions/extensions.config';
import { extensionsCorsDelegate, extensionsIngress } from '../src/extensions/extensions.ingress';
import {
  ExtensionsOperationsService,
  extensionWorkerSlotKey,
} from '../src/extensions/extensions-operations.service';
import { ExtensionsReadBudget } from '../src/extensions/extensions-read-budget';
import { setupSwagger } from '../src/swagger';
import { assertSafeTestDatabase } from './test-database';

jest.setTimeout(180_000);

const ORIGIN = 'http://localhost:3000';
const INSTALLATION_ID = 'gate-b-installation';
const CONTAINER_ID = 'a'.repeat(64);
const SECOND_CONTAINER_ID = 'b'.repeat(64);
const PRIVATE_CONTAINER_ID = 'c'.repeat(64);
const HELPER_IMAGE = `ghcr.io/minepanelproject/minepanel-fs-helper@sha256:${'d'.repeat(64)}`;
const PROFILE = {
  provider: 'paper',
  minecraftVersion: '1.21.1',
  loaderVersion: 'paper-133',
  jvmVersion: 'jdk-25.0.4+7',
  image:
    'itzg/minecraft-server:2026.8.2@sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4',
  platform: 'linux/arm64',
};

const uuid = (): string => crypto.randomUUID();
const sha = (value: string): string =>
  crypto.createHash('sha256').update(value, 'utf8').digest('hex');

const chownRoot = (target: string): void => {
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  if (uid === 0) {
    execFileSync('chown', ['-R', `0:${gid}`, target]);
    return;
  }
  execFileSync('sudo', ['-n', 'chown', '-R', `0:${gid}`, target]);
};

const restoreOwnership = (target: string): void => {
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  if (uid === 0) return;
  try {
    execFileSync('sudo', ['-n', 'chown', '-R', `${uid}:${gid}`, target]);
  } catch {
    // cleanup best-effort
  }
};

interface FixtureCatalog {
  readonly serverId: string;
  readonly secondServerId: string;
  readonly privateServerId: string;
  readonly adminId: string;
  readonly admin2Id: string;
  readonly modId: string;
  readonly userId: string;
  readonly enrollmentId: string;
  readonly secondEnrollmentId: string;
  readonly p1PackageId: string;
  readonly p1ReleaseId: string;
  readonly p2PackageId: string;
  readonly p2ReleaseId: string;
  readonly controlRoot: string;
  readonly fixtureParent: string;
  readonly setRevision: string;
  readonly adminCookie: string;
  readonly admin2Cookie: string;
  readonly modCookie: string;
  readonly userCookie: string;
  readonly adminAccessOnlyCookie: string;
  readonly invalidRefreshCookie: string;
  readonly databaseName: string;
  readonly ownerRole: string;
  readonly appRole: string;
}

interface BuiltApp {
  readonly app: INestApplication;
  readonly snapshot: ExtensionsBootSnapshot;
  readonly probeState: ProbeHelperState;
  readonly resetSpies: () => void;
  readonly expectDbAndDockerSilent: () => void;
  readonly expectNoNetwork: () => void;
  readonly helperCommands: () => string[];
}

/** Mutable storage-probe helper outcome for the bounded design §4 probe. */
interface ProbeHelperState {
  refusal: string | null;
  receipt: Record<string, unknown> | null;
}

describe('Item 14 Gate B operation admission (PostgreSQL 16 e2e, runtime roles)', () => {
  let databaseUrl: string;
  let adminSql: postgres.Sql;
  let ownerSql: postgres.Sql;
  let appSql: postgres.Sql;
  let ownerUrl: string;
  let appUrl: string;
  let fixture: FixtureCatalog;
  let offApp: BuiltApp;
  let writesOffApp: BuiltApp;
  let writesOnApp: BuiltApp;
  let ipCounter = 0;

  const nextIp = (): string => {
    ipCounter += 1;
    return `10.77.${Math.floor(ipCounter / 200) % 200}.${(ipCounter % 200) + 1}`;
  };

  const buildApp = async (snapshot: ExtensionsBootSnapshot): Promise<BuiltApp> => {
    const configService = new ConfigService({
      DATABASE_URL: appUrl,
      SERVER_EXTENSIONS_ENABLED: snapshot.enabled ? 'true' : 'false',
      SERVER_EXTENSIONS_WRITES_ENABLED: snapshot.writesEnabled ? 'true' : 'false',
      SERVER_EXTENSIONS_CONTROL_DIR: snapshot.controlDir ?? '',
      FS_DEPLOYMENT_ID: INSTALLATION_ID,
      SWAGGER_ENABLED: 'true',
      NODE_ENV: 'test',
      PANEL_NAME: 'MinePanel',
      PANEL_DESCRIPTION: 'MinePanel extensions Gate B e2e',
      PANEL_VERSION: '1.0.0',
      CORS_ORIGIN: ORIGIN,
      JWT_SECRET: 'extensions-gate-b-e2e-secret-at-least-32-chars',
      JWT_EXPIRES_IN: '15m',
      ENCRYPTION_KEY: '0'.repeat(64),
      SETUP_TOKEN: 'extensions-gate-b-e2e-setup-token',
      MC_DATA_PATH: os.tmpdir(),
      MC_DATA_BIND_SOURCE: os.tmpdir(),
      SERVER_EXTENSIONS_STATE_DIR: os.tmpdir(),
      EXTENSIONS_INSPECTOR_IMAGE: HELPER_IMAGE,
      MIN_FREE_DISK_MB: '1',
    });
    const ownership = { canAdmit: () => true, ownerEpoch: 1 };
    const containerDouble = {
      inspect: jest.fn().mockResolvedValue({
        Id: CONTAINER_ID,
        Name: '/extensions-server',
        Config: { Image: PROFILE.image },
        State: {
          Status: 'running',
          Running: true,
          StartedAt: '2026-01-01T00:00:00.000000000Z',
        },
        RestartCount: 0,
      }),
      start: jest.fn().mockResolvedValue(undefined),
      remove: jest.fn().mockResolvedValue(undefined),
    };
    const probeState: ProbeHelperState = { refusal: null, receipt: null };
    const helperCommands: string[] = [];
    const helperContainers = new Map<
      string,
      {
        readonly image: string;
        readonly labels: Record<string, string>;
        readonly mounts: Array<{ source: string; destination: string; rw: boolean }>;
        readonly logs: string;
        readonly exitCode: number;
      }
    >();
    let helperCounter = 0;
    const parseBind = (bind: string): { source: string; destination: string; rw: boolean } => {
      const first = bind.indexOf(':');
      const last = bind.lastIndexOf(':');
      return {
        source: bind.slice(0, first),
        destination: bind.slice(first + 1, last),
        rw: bind.slice(last + 1) === 'rw',
      };
    };
    const envMap = (env: string[] | undefined): Record<string, string> => {
      const map: Record<string, string> = {};
      for (const entry of env ?? []) {
        const index = entry.indexOf('=');
        if (index > 0) map[entry.slice(0, index)] = entry.slice(index + 1);
      }
      return map;
    };
    const helperObject = (id: string) => {
      const helper = helperContainers.get(id);
      if (helper === undefined) return null;
      return {
        start: jest.fn(async () => undefined),
        wait: jest.fn(async () => ({ StatusCode: helper.exitCode })),
        logs: jest.fn(async () => Buffer.from(helper.logs, 'utf8')),
        remove: jest.fn(async () => {
          helperContainers.delete(id);
        }),
        inspect: jest.fn(async () => ({
          Id: id,
          Config: { Image: helper.image, Labels: helper.labels },
          Mounts: helper.mounts.map((mount) => ({
            Type: 'bind',
            Source: mount.source,
            Destination: mount.destination,
            RW: mount.rw,
          })),
          State: {
            Status: 'exited',
            Running: false,
            StartedAt: '2026-01-01T00:00:00.000000000Z',
            Pid: 0,
            ExitCode: helper.exitCode,
          },
        })),
      };
    };
    const dockerode = {
      ping: jest.fn().mockResolvedValue(true),
      info: jest.fn().mockResolvedValue({ MemTotal: 16 * 1024 ** 3, NCPU: 4 }),
      listContainers: jest.fn().mockResolvedValue([]),
      createContainer: jest.fn(async (spec: Record<string, unknown>) => {
        helperCounter += 1;
        const id = `probe-helper-${helperCounter}`;
        const cmd = (spec.Cmd ?? []) as string[];
        const env = envMap(spec.Env as string[] | undefined);
        const hostConfig = (spec.HostConfig ?? {}) as { Binds?: string[] };
        helperCommands.push(cmd.join(' '));
        const refused = probeState.refusal !== null;
        const receipt = JSON.stringify({
          version: 1,
          status: 'OK',
          policy: env.FS_STORAGE_PROBE_POLICY,
          serverId: env.FS_STORAGE_PROBE_SERVER_ID,
          hostFreeBytes: 2 * 1024 * 1024 * 1024,
          hostFreeInodes: 4096,
          projectUsedBytes: 1024,
          projectUsedInodes: 4,
          loaderEntries: 1,
          ...probeState.receipt,
        });
        helperContainers.set(id, {
          image: String(spec.Image ?? ''),
          labels: { ...((spec.Labels ?? {}) as Record<string, string>) },
          mounts: (hostConfig.Binds ?? []).map(parseBind),
          logs: refused
            ? `${JSON.stringify({ version: 1, status: 'REFUSED', reason: probeState.refusal })}\n`
            : `${receipt}\n`,
          exitCode: refused ? 1 : 0,
        });
        return { id };
      }),
      getContainer: jest.fn((id: string) => helperObject(id) ?? containerDouble),
    };
    const moduleRef = await Test.createTestingModule({
      imports: [
        AppModule.forRoot(
          ownership,
          performance.now() - 120_000,
          undefined,
          undefined,
          undefined,
          snapshot,
        ),
      ],
    })
      .overrideProvider(ConfigService)
      .useValue(configService)
      .overrideProvider(DOCKERODE)
      .useValue(dockerode)
      .compile();
    const app = moduleRef.createNestApplication();
    const httpAdapter = app.getHttpAdapter().getInstance() as {
      set: (key: string, value: number) => void;
    };
    httpAdapter.set('trust proxy', 1);
    const canonicalOrigin = getCanonicalCorsOrigin(configService);
    app.use(
      extensionsIngress({
        enabled: snapshot.enabled,
        writesEnabled: snapshot.writesEnabled,
        canonicalOrigin,
      }),
    );
    app.use(cookieParser());
    app.use(requestIdMiddleware);
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
    );
    app.useGlobalFilters(new DbExceptionFilter());
    app.enableCors(extensionsCorsDelegate(buildCorsOptions(canonicalOrigin, false)));
    app.setGlobalPrefix('api', { exclude: ['/health'] });
    setupSwagger(app, configService, false, undefined, undefined, snapshot);
    await app.init();

    const db = app.get<DrizzleDB>(DRIZZLE);
    const dbSpies = [
      jest.spyOn(db, 'execute'),
      jest.spyOn(db, 'transaction'),
      jest.spyOn(db, 'select'),
    ];
    const docker = app.get(DockerService);
    const dockerSpies = [
      jest.spyOn(docker, 'ping'),
      jest.spyOn(docker, 'inspectContainer'),
      jest.spyOn(docker, 'executeRconCommand'),
    ];
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('network tripwire'));
    const httpsSpy = jest.spyOn(https, 'request');
    const dnsSpy = jest.spyOn(dns, 'lookup');
    const dnsPromiseSpy = jest.spyOn(dns.promises, 'lookup');
    const resetSpies = (): void => {
      for (const spy of [...dbSpies, ...dockerSpies, fetchSpy, httpsSpy, dnsSpy, dnsPromiseSpy]) {
        spy.mockClear();
      }
    };
    resetSpies();
    return {
      app,
      snapshot,
      probeState,
      resetSpies,
      helperCommands: () => [...helperCommands],
      expectDbAndDockerSilent: () => {
        for (const spy of [...dbSpies, ...dockerSpies]) expect(spy).not.toHaveBeenCalled();
      },
      expectNoNetwork: () => {
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(httpsSpy).not.toHaveBeenCalled();
        expect(dnsSpy).not.toHaveBeenCalled();
        expect(dnsPromiseSpy).not.toHaveBeenCalled();
      },
    };
  };

  const writeControlFile = async (
    root: string,
    relative: string,
    value: unknown,
  ): Promise<void> => {
    const target = path.join(root, relative);
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o750 });
    await fsp.chmod(path.dirname(target), 0o750);
    await fsp.writeFile(target, JSON.stringify(value), { mode: 0o440 });
    await fsp.chmod(target, 0o440);
  };

  const hostRecord = (serverId: string, enrollmentId: string, containerId: string) => ({
    version: 1,
    installationId: INSTALLATION_ID,
    serverId,
    enrollmentId,
    state: 'active',
    recoveryHold: false,
    bindingGeneration: 'gen-1',
    attestedAt: '2026-12-27T12:00:00.000Z',
    profile: PROFILE,
    containerId,
    dataBind: { device: '1', inode: '2' },
    loaderBind: { device: '1', inode: '3' },
  });

  const releaseFor = (
    packageId: string,
    releaseId: string,
    serverIds: string[],
    loaderId: string,
    version: string,
  ) => ({
    releaseId,
    packageId,
    serverIds,
    loaderIds: [loaderId],
    profile: PROFILE,
    version,
    bytes: 1024,
    sha256: sha(`${releaseId}-bytes`),
    requires: [],
    conflicts: [],
    provenance: 'operator-vetted',
    license: 'MIT',
  });

  const signCookie = async (
    jwt: JwtService,
    userId: string,
    username: string,
    refreshToken?: string,
  ): Promise<string> => {
    const access = await jwt.signAsync({ sub: userId, username, type: 'access' });
    return refreshToken === undefined
      ? `access_token=${access}`
      : `access_token=${access}; refresh_token=${refreshToken}`;
  };

  const issueRefreshCookie = async (
    jwt: JwtService,
    userId: string,
  ): Promise<{ readonly cookie: string; readonly jti: string }> => {
    const jti = crypto.randomBytes(32).toString('base64url');
    const token = await jwt.signAsync({ sub: userId, type: 'refresh', jti }, { expiresIn: '7d' });
    return { cookie: token, jti };
  };

  const basePath = (): string => `/api/servers/${fixture.serverId}/extensions`;
  const operationsPath = (): string => `${basePath()}/operations`;

  const validBody = (overrides: Record<string, unknown> = {}) => ({
    action: 'install',
    packageId: fixture.p1PackageId,
    releaseId: fixture.p1ReleaseId,
    confirm: true,
    ...overrides,
  });

  const postOperation = async (
    app: INestApplication,
    options: {
      readonly cookie?: string;
      readonly idempotencyKey?: string;
      readonly ifMatch?: string;
      readonly body?: unknown;
      readonly ip?: string;
      readonly origin?: string;
      readonly requestId?: string;
      readonly path?: string;
    } = {},
  ) => {
    let req = request(app.getHttpServer())
      .post(options.path ?? operationsPath())
      .set('Cookie', options.cookie ?? fixture.adminCookie)
      .set('X-Forwarded-For', options.ip ?? nextIp());
    if (options.idempotencyKey !== undefined) {
      req = req.set('Idempotency-Key', options.idempotencyKey);
    }
    if (options.ifMatch !== undefined) {
      req = req.set('If-Match', options.ifMatch);
    }
    if (options.origin !== undefined) req = req.set('Origin', options.origin);
    if (options.requestId !== undefined) req = req.set('X-Request-Id', options.requestId);
    return req.send(options.body ?? validBody());
  };

  const currentRevision = async (): Promise<string> => {
    const response = await request(writesOnApp.app.getHttpServer())
      .get(basePath())
      .set('Cookie', fixture.adminCookie)
      .set('X-Forwarded-For', nextIp());
    expect(response.status).toBe(200);
    const revision = response.body.inventoryRevision;
    expect(typeof revision).toBe('string');
    return revision;
  };

  beforeAll(async () => {
    process.env.JWT_SECRET ??= 'e2e-jwt-secret-must-be-at-least-some-characters-long';
    process.env.JWT_EXPIRES_IN ??= '15m';
    process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
    process.env.CORS_ORIGIN ??= ORIGIN;
    databaseUrl = assertSafeTestDatabase();
    process.env.DATABASE_URL = databaseUrl;
    adminSql = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    await adminSql`SELECT 1`;
    const parsed = new URL(databaseUrl);
    const host = parsed.hostname;
    const port = parsed.port.length > 0 ? parsed.port : '5432';
    const adminBase = `${parsed.protocol}//${parsed.username}:${parsed.password}@${host}:${port}`;
    const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 8);
    const databaseName = `ext_gate_b_${suffix}`;
    const ownerRole = `ext_b_owner_${suffix}`;
    const appRole = `ext_b_app_${suffix}`;
    await adminSql.unsafe(`CREATE DATABASE "${databaseName}"`);
    const adminUrl = `${adminBase}/${databaseName}`;
    ownerUrl = `${parsed.protocol}//${ownerRole}:owner_${suffix}@${host}:${port}/${databaseName}`;
    appUrl = `${parsed.protocol}//${appRole}:app_${suffix}@${host}:${port}/${databaseName}`;
    await provisionDatabaseRoles({ adminUrl, ownerUrl, appUrl });
    const realMigrations = path.resolve(process.cwd(), 'drizzle');
    await runProductionMigrations(ownerUrl, realMigrations);
    await applyRuntimeGrants(ownerUrl, { appRole });
    await applyRuntimeGrants(ownerUrl, { appRole });
    ownerSql = postgres(ownerUrl, { max: 1, onnotice: () => {} });
    appSql = postgres(appUrl, { max: 1, onnotice: () => {} });
    const journal = await ownerSql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations
    `;
    expect(journal[0]?.count).toBe(43);
    await expect(
      appSql`TRUNCATE server_extension_operations`.then(
        () => false,
        (error: { code?: string }) => error.code === '42501',
      ),
    ).resolves.toBe(true);

    const serverId = uuid();
    const secondServerId = uuid();
    const privateServerId = uuid();
    const adminId = uuid();
    const admin2Id = uuid();
    const modId = uuid();
    const userId = uuid();
    const enrollmentId = uuid();
    const secondEnrollmentId = uuid();
    const p1PackageId = uuid();
    const p1ReleaseId = uuid();
    const p2PackageId = uuid();
    const p2ReleaseId = uuid();
    const setRevision = sha('set-revision-main');
    const basePort = 31000 + Math.floor(Math.random() * 500);
    await ownerSql`
      INSERT INTO users (id, email, username, password_hash, role, status, must_change_password)
      VALUES
        (${adminId}, ${`ext-b-admin-${suffix}@example.com`}, ${`ext-b-admin-${suffix}`}, 'not-used', 'ADMIN', 'ACTIVE', false),
        (${admin2Id}, ${`ext-b-admin2-${suffix}@example.com`}, ${`ext-b-admin2-${suffix}`}, 'not-used', 'ADMIN', 'ACTIVE', false),
        (${modId}, ${`ext-b-mod-${suffix}@example.com`}, ${`ext-b-mod-${suffix}`}, 'not-used', 'MOD', 'ACTIVE', false),
        (${userId}, ${`ext-b-user-${suffix}@example.com`}, ${`ext-b-user-${suffix}`}, 'not-used', 'USER', 'ACTIVE', false)
    `;
    await ownerSql`
      INSERT INTO servers (id, name, provider, version, port, container_id, status, owner_id, access_type, online_mode)
      VALUES
        (${serverId}, ${`ext-b-paper-${suffix}`}, 'PAPER', '1.21.1', ${basePort}, ${CONTAINER_ID}, 'STOPPED', ${adminId}, 'OPEN', true),
        (${secondServerId}, ${`ext-b-paper2-${suffix}`}, 'PAPER', '1.21.1', ${basePort + 1}, ${SECOND_CONTAINER_ID}, 'STOPPED', ${adminId}, 'OPEN', true),
        (${privateServerId}, ${`ext-b-private-${suffix}`}, 'PAPER', '1.21.1', ${basePort + 2}, ${PRIVATE_CONTAINER_ID}, 'STOPPED', ${adminId}, 'PRIVATE', true)
    `;
    await ownerSql`
      INSERT INTO server_extension_enrollments (server_id, enrollment_id, profile, binding_generation, recovery_hold)
      VALUES
        (${serverId}, ${enrollmentId}, 'paper', 'gen-1', false),
        (${secondServerId}, ${secondEnrollmentId}, 'paper', 'gen-1', false)
    `;
    await ownerSql`
      INSERT INTO server_extension_sets (server_id, revision, last_finalized_at)
      VALUES (${serverId}, ${setRevision}, now()), (${secondServerId}, ${sha('set-revision-second')}, now())
    `;
    await ownerSql`
      INSERT INTO server_extensions (
        server_id, package_id, release_id, digest, size_bytes, state, live_leaf
      ) VALUES (
        ${serverId}, ${p2PackageId}, ${p2ReleaseId}, ${sha('p2-bytes')}, 1024, 'disabled',
        ${`mp-${p2PackageId}.jar`}
      )
    `;
    const fixtureParent = await fsp.mkdtemp(path.join(os.tmpdir(), 'extensions-gate-b-'));
    const controlRoot = path.join(fixtureParent, 'control');
    await fsp.mkdir(controlRoot, { mode: 0o750 });
    await fsp.chmod(controlRoot, 0o750);
    await fsp.mkdir(path.join(controlRoot, 'enrollments'), { mode: 0o750 });
    await fsp.chmod(path.join(controlRoot, 'enrollments'), 0o750);
    await writeControlFile(controlRoot, 'deployment.json', {
      version: 1,
      installationId: INSTALLATION_ID,
    });
    await writeControlFile(controlRoot, 'catalog.json', {
      version: 1,
      releases: [
        releaseFor(p1PackageId, p1ReleaseId, [serverId, secondServerId], 'plugin-p1', '1.0.0'),
        releaseFor(p2PackageId, p2ReleaseId, [serverId], 'plugin-p2', '1.0.0'),
      ],
    });
    await writeControlFile(
      controlRoot,
      `enrollments/${serverId}.json`,
      hostRecord(serverId, enrollmentId, CONTAINER_ID),
    );
    await writeControlFile(
      controlRoot,
      `enrollments/${secondServerId}.json`,
      hostRecord(secondServerId, secondEnrollmentId, SECOND_CONTAINER_ID),
    );
    chownRoot(controlRoot);

    const offSnapshot = resolveExtensionsBootSnapshot({ get: () => undefined });
    const writesOffSnapshot: ExtensionsBootSnapshot = {
      enabled: true,
      writesRequested: false,
      writesEnabled: false,
      controlDir: controlRoot,
      warnings: [],
    };
    const writesOnSnapshot: ExtensionsBootSnapshot = {
      enabled: true,
      writesRequested: true,
      writesEnabled: true,
      controlDir: controlRoot,
      warnings: [],
    };
    offApp = await buildApp(offSnapshot);
    writesOffApp = await buildApp(writesOffSnapshot);
    writesOnApp = await buildApp(writesOnSnapshot);

    const jwt = writesOnApp.app.get(JwtService);
    const refreshRows: Array<{ id: string; userId: string; jti: string }> = [];
    const makeRefresh = async (id: string, userIdValue: string) => {
      const issued = await issueRefreshCookie(jwt, userIdValue);
      refreshRows.push({ id, userId: userIdValue, jti: issued.jti });
      return issued.cookie;
    };
    const adminRefresh = await makeRefresh(uuid(), adminId);
    const admin2Refresh = await makeRefresh(uuid(), admin2Id);
    const modRefresh = await makeRefresh(uuid(), modId);
    const userRefresh = await makeRefresh(uuid(), userId);
    for (const row of refreshRows) {
      await ownerSql`
        INSERT INTO refresh_tokens (id, token_id_hash, user_id, expires_at)
        VALUES (${row.id}, ${sha(row.jti)}, ${row.userId}, now() + interval '7 days')
      `;
    }
    const adminAccessOnly = await signCookie(jwt, adminId, `ext-b-admin-${suffix}`);
    const adminCookie = await signCookie(jwt, adminId, `ext-b-admin-${suffix}`, adminRefresh);
    const admin2Cookie = await signCookie(jwt, admin2Id, `ext-b-admin2-${suffix}`, admin2Refresh);
    const modCookie = await signCookie(jwt, modId, `ext-b-mod-${suffix}`, modRefresh);
    const userCookie = await signCookie(jwt, userId, `ext-b-user-${suffix}`, userRefresh);
    const invalidRefreshToken = await jwt.signAsync(
      { sub: adminId, type: 'refresh', jti: crypto.randomBytes(32).toString('base64url') },
      { expiresIn: '7d' },
    );
    const invalidRefreshCookie = await signCookie(
      jwt,
      adminId,
      `ext-b-admin-${suffix}`,
      invalidRefreshToken,
    );
    fixture = {
      serverId,
      secondServerId,
      privateServerId,
      adminId,
      admin2Id,
      modId,
      userId,
      enrollmentId,
      secondEnrollmentId,
      p1PackageId,
      p1ReleaseId,
      p2PackageId,
      p2ReleaseId,
      controlRoot,
      fixtureParent,
      setRevision,
      adminCookie,
      admin2Cookie,
      modCookie,
      userCookie,
      adminAccessOnlyCookie: adminAccessOnly,
      invalidRefreshCookie,
      databaseName,
      ownerRole,
      appRole,
    };
  });

  beforeEach(async () => {
    if (ownerSql !== undefined) {
      await ownerSql`DELETE FROM server_extension_operations`;
    }
    if (writesOnApp !== undefined) {
      writesOnApp.app.get(ExtensionsReadBudget).reset();
      writesOnApp.resetSpies();
    }
    if (writesOffApp !== undefined) {
      writesOffApp.app.get(ExtensionsReadBudget).reset();
      writesOffApp.resetSpies();
    }
    if (offApp !== undefined) offApp.resetSpies();
    await ownerSql`
      UPDATE servers SET status = 'STOPPED'
      WHERE id IN (${fixture.serverId}, ${fixture.secondServerId})
    `;
  });

  afterAll(async () => {
    for (const built of [offApp, writesOffApp, writesOnApp]) {
      if (built === undefined) continue;
      await built.app.close().catch(() => undefined);
    }
    if (ownerSql !== undefined) await ownerSql.end({ timeout: 5 }).catch(() => undefined);
    if (appSql !== undefined) await appSql.end({ timeout: 5 }).catch(() => undefined);
    if (adminSql !== undefined) {
      try {
        if (fixture !== undefined) {
          await adminSql
            .unsafe(`DROP DATABASE IF EXISTS "${fixture.databaseName}" WITH (FORCE)`)
            .catch(() => undefined);
          for (const role of [fixture.ownerRole, fixture.appRole]) {
            await adminSql.unsafe(`DROP OWNED BY "${role}"`).catch(() => undefined);
            await adminSql.unsafe(`DROP ROLE IF EXISTS "${role}"`).catch(() => undefined);
          }
        }
      } finally {
        await adminSql.end({ timeout: 5 }).catch(() => undefined);
      }
    }
    if (fixture !== undefined) {
      restoreOwnership(fixture.fixtureParent);
      await fsp.rm(fixture.fixtureParent, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('master-off and writes-off are uniform bodyless 404 with zero route work; read remains', async () => {
    const offResponse = await postOperation(offApp.app, {
      cookie: fixture.adminCookie,
      idempotencyKey: uuid(),
      ifMatch: `"${sha('rev')}"`,
    });
    expect(offResponse.status).toBe(404);
    expect(offResponse.text ?? '').toBe('');
    expect(offResponse.headers['cache-control']).toBe('no-store, private');
    offApp.expectDbAndDockerSilent();
    offApp.expectNoNetwork();
    const offInfo = await request(offApp.app.getHttpServer()).get('/api/info').expect(200);
    expect(offInfo.body.capabilities.servers).not.toHaveProperty('extensions');

    const writesOffResponse = await postOperation(writesOffApp.app, {
      cookie: fixture.adminCookie,
      idempotencyKey: uuid(),
      ifMatch: `"${sha('rev')}"`,
    });
    expect(writesOffResponse.status).toBe(404);
    expect(writesOffResponse.text ?? '').toBe('');
    expect(writesOffResponse.headers['cache-control']).toBe('no-store, private');
    writesOffApp.expectDbAndDockerSilent();
    writesOffApp.expectNoNetwork();
    const read = await request(writesOffApp.app.getHttpServer())
      .get(basePath())
      .set('Cookie', fixture.adminCookie)
      .set('X-Forwarded-For', nextIp());
    expect(read.status).toBe(200);
    expect(read.body.inventoryRevision).toBe(await currentRevision());
    const info = await request(writesOffApp.app.getHttpServer()).get('/api/info').expect(200);
    expect(info.body.capabilities.servers.extensions).toEqual({
      version: 1,
      manage: true,
      writes: false,
    });
  });

  it('enforces auth/visibility/ADMIN ordering and refresh session requirements', async () => {
    const revision = await currentRevision();
    const unauth = await request(writesOnApp.app.getHttpServer())
      .post(operationsPath())
      .set('X-Forwarded-For', nextIp())
      .set('Idempotency-Key', uuid())
      .set('If-Match', `"${revision}"`)
      .send(validBody());
    expect(unauth.status).toBe(401);
    expect(unauth.body).toMatchObject({ statusCode: 401, error: 'UNAUTHORIZED' });

    const hidden = await postOperation(writesOnApp.app, {
      cookie: fixture.userCookie,
      idempotencyKey: uuid(),
      ifMatch: `"${revision}"`,
      path: `/api/servers/${fixture.privateServerId}/extensions/operations`,
    });
    expect(hidden.status).toBe(404);
    expect(hidden.body).toMatchObject({ statusCode: 404, error: 'NOT_FOUND' });

    const mod = await postOperation(writesOnApp.app, {
      cookie: fixture.modCookie,
      idempotencyKey: uuid(),
      ifMatch: `"${revision}"`,
    });
    expect(mod.status).toBe(403);
    expect(mod.body).toMatchObject({ statusCode: 403, error: 'FORBIDDEN' });

    const visibleUser = await postOperation(writesOnApp.app, {
      cookie: fixture.userCookie,
      idempotencyKey: uuid(),
      ifMatch: `"${revision}"`,
    });
    expect(visibleUser.status).toBe(403);

    const noRefresh = await postOperation(writesOnApp.app, {
      cookie: fixture.adminAccessOnlyCookie,
      idempotencyKey: uuid(),
      ifMatch: `"${revision}"`,
    });
    expect(noRefresh.status).toBe(401);
    expect(noRefresh.body).toMatchObject({ statusCode: 401, error: 'UNAUTHORIZED' });

    const badRefresh = await postOperation(writesOnApp.app, {
      cookie: fixture.invalidRefreshCookie,
      idempotencyKey: uuid(),
      ifMatch: `"${revision}"`,
    });
    expect(badRefresh.status).toBe(401);
  });

  it('validates missing/duplicate/invalid headers and exact body shape with 400 envelopes', async () => {
    const revision = await currentRevision();
    const call = (options: Parameters<typeof postOperation>[1] = {}) =>
      postOperation(writesOnApp.app, {
        cookie: fixture.adminCookie,
        ifMatch: `"${revision}"`,
        ip: nextIp(),
        ...options,
      });
    const cases = [
      await call(),
      await call({ idempotencyKey: 'not-a-uuid' }),
      await call({ idempotencyKey: uuid().toUpperCase() }),
      await call({ idempotencyKey: uuid(), ifMatch: revision }),
      await call({ idempotencyKey: uuid(), ifMatch: `W/"${revision}"` }),
      await call({ idempotencyKey: uuid(), ifMatch: `"${'a'.repeat(63)}"` }),
      await call({ idempotencyKey: uuid(), ifMatch: `"${revision}", "${revision}"` }),
      await call({
        idempotencyKey: uuid(),
        body: { action: 'install', packageId: fixture.p1PackageId, releaseId: fixture.p1ReleaseId },
      }),
      await call({
        idempotencyKey: uuid(),
        body: { ...validBody(), confirm: false },
      }),
      await call({
        idempotencyKey: uuid(),
        body: { ...validBody(), backupId: uuid() },
      }),
      await call({
        idempotencyKey: uuid(),
        body: {
          action: 'enable',
          packageId: fixture.p2PackageId,
          confirm: true,
          releaseId: fixture.p2ReleaseId,
        },
      }),
      await call({
        idempotencyKey: uuid(),
        body: { action: 'remove', packageId: fixture.p2PackageId, confirm: true },
      }),
    ];
    for (const response of cases) {
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ statusCode: 400, error: 'ValidationError' });
      expect(response.body.requestId).toEqual(expect.any(String));
      expect(response.text).not.toContain(revision);
      expect(response.headers['cache-control']).toContain('no-store');
    }
    const malformed = await request(writesOnApp.app.getHttpServer())
      .post(operationsPath())
      .set('Cookie', fixture.adminCookie)
      .set('X-Forwarded-For', nextIp())
      .set('Idempotency-Key', uuid())
      .set('If-Match', `"${revision}"`)
      .set('Content-Type', 'application/json')
      .send('{bad-json');
    expect(malformed.status).toBe(400);
    expect(malformed.body).toMatchObject({ statusCode: 400, error: 'ValidationError' });

    const duplicateServer = await new Promise<http.Server>((resolve) => {
      const listener = writesOnApp.app
        .getHttpServer()
        .listen(0, '127.0.0.1', () => resolve(listener));
    });
    try {
      const address = duplicateServer.address();
      if (address === null || typeof address === 'string') throw new Error('no port');
      const key = uuid();
      const status = await new Promise<number>((resolve, reject) => {
        const payload = Buffer.from(JSON.stringify(validBody()));
        const req = http.request(
          {
            host: '127.0.0.1',
            port: address.port,
            path: operationsPath(),
            method: 'POST',
            headers: {
              Cookie: fixture.adminCookie,
              'Content-Type': 'application/json',
              'Content-Length': payload.length,
              'Idempotency-Key': [key, key],
              'If-Match': `"${revision}"`,
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end(payload);
      });
      expect(status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => duplicateServer.close(() => resolve()));
    }
  });

  it('admits a durable ADMITTED operation, persists immutable fields and audit/event, and replays 200', async () => {
    const revision = await currentRevision();
    const key = uuid();
    const requestId = 'gate-b-admit-1';
    const created = await postOperation(writesOnApp.app, {
      idempotencyKey: key,
      ifMatch: `"${revision}"`,
      requestId,
    });
    expect(created.status).toBe(202);
    expect(created.body).toEqual({
      operationId: expect.any(String),
      state: 'ADMITTED',
    });
    expect(created.headers['cache-control']).toBe('no-store, private');
    const operationId = String(created.body.operationId);
    const rows = await ownerSql<
      {
        id: string;
        server_id: string;
        enrollment_id: string;
        actor_id: string;
        idempotency_key: string;
        action: string;
        package_id: string;
        release_id: string;
        state: string;
        request_id: string;
        intent_hash: string;
        catalog_revision: string;
        target_container_id: string;
        worker_slot_key: string;
      }[]
    >`
      SELECT id::text AS id, server_id, enrollment_id::text AS enrollment_id, actor_id,
             idempotency_key::text AS idempotency_key, action, package_id::text AS package_id,
             release_id::text AS release_id, state, request_id, intent_hash, catalog_revision,
             target_container_id, worker_slot_key
      FROM server_extension_operations WHERE id = ${operationId}
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: operationId,
      server_id: fixture.serverId,
      enrollment_id: fixture.enrollmentId,
      actor_id: fixture.adminId,
      idempotency_key: key,
      action: 'install',
      package_id: fixture.p1PackageId,
      release_id: fixture.p1ReleaseId,
      state: 'ADMITTED',
      request_id: requestId,
      target_container_id: CONTAINER_ID,
      worker_slot_key: extensionWorkerSlotKey(INSTALLATION_ID),
    });
    expect(rows[0]?.intent_hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(rows[0]?.catalog_revision).toMatch(/^[0-9a-f]{64}$/u);
    const audits = await ownerSql<{ outcome: string; request_id: string }[]>`
      SELECT outcome, request_id FROM audit_log
      WHERE action = 'server.extension.intent' AND target_id = ${operationId}
    `;
    expect(audits).toEqual([{ outcome: 'SUCCESS', request_id: requestId }]);
    const events = await ownerSql<{ type: string; request_id: string }[]>`
      SELECT type, request_id FROM system_events
      WHERE type = 'server.extension.operation.changed' AND target_id = ${operationId}
    `;
    expect(events).toEqual([{ type: 'server.extension.operation.changed', request_id: requestId }]);

    await ownerSql`UPDATE servers SET status = 'RUNNING' WHERE id = ${fixture.serverId}`;
    const replay = await postOperation(writesOnApp.app, {
      idempotencyKey: key,
      ifMatch: `"${revision}"`,
      requestId: 'gate-b-replay-2',
    });
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ operationId, state: 'ADMITTED' });
    const count = await ownerSql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM server_extension_operations WHERE server_id = ${fixture.serverId}
    `;
    expect(count[0]?.count).toBe(1);
    await ownerSql`UPDATE servers SET status = 'STOPPED' WHERE id = ${fixture.serverId}`;
  });

  it('rejects changed input under the same key with 409 IdempotencyConflict before mutable checks', async () => {
    const revision = await currentRevision();
    const key = uuid();
    const created = await postOperation(writesOnApp.app, {
      idempotencyKey: key,
      ifMatch: `"${revision}"`,
    });
    expect(created.status).toBe(202);
    const changedRevision = await postOperation(writesOnApp.app, {
      idempotencyKey: key,
      ifMatch: `"${sha('different-revision')}"`,
    });
    expect(changedRevision.status).toBe(409);
    expect(changedRevision.body).toMatchObject({
      statusCode: 409,
      error: 'ExtensionIdempotencyConflict',
    });
    const changedAction = await postOperation(writesOnApp.app, {
      idempotencyKey: key,
      ifMatch: `"${revision}"`,
      body: { action: 'enable', packageId: fixture.p2PackageId, confirm: true },
    });
    expect(changedAction.status).toBe(409);
    expect(changedAction.body).toMatchObject({ error: 'ExtensionIdempotencyConflict' });
  });

  it('returns 412 for stale If-Match and records no operation', async () => {
    const response = await postOperation(writesOnApp.app, {
      idempotencyKey: uuid(),
      ifMatch: `"${sha('stale-revision')}"`,
    });
    expect(response.status).toBe(412);
    expect(response.body).toMatchObject({ statusCode: 412, error: 'ExtensionRevisionStale' });
    expect(response.body.requestId).toEqual(expect.any(String));
    const count = await ownerSql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM server_extension_operations
    `;
    expect(count[0]?.count).toBe(0);
  });

  it('returns 422 InsufficientResources at the slot ceiling', async () => {
    const revision = await currentRevision();
    const extraPackages: string[] = [];
    try {
      for (let index = 0; index < 23; index += 1) {
        const packageId = uuid();
        extraPackages.push(packageId);
        await ownerSql`
          INSERT INTO server_extensions (
            server_id, package_id, release_id, digest, size_bytes, state, live_leaf
          ) VALUES (
            ${fixture.serverId}, ${packageId}, ${uuid()}, ${sha(`extra-${index}`)}, 1024,
            'disabled', ${`mp-${packageId}.jar`}
          )
        `;
      }
      const capped = await postOperation(writesOnApp.app, {
        idempotencyKey: uuid(),
        ifMatch: `"${revision}"`,
      });
      expect(capped.status).toBe(422);
      expect(capped.body).toMatchObject({ statusCode: 422, error: 'InsufficientResources' });
      expect(capped.body.requestId).toEqual(expect.any(String));
      expect(capped.text).not.toContain(fixture.controlRoot);
      expect(capped.text).not.toContain(CONTAINER_ID);
    } finally {
      if (extraPackages.length > 0) {
        for (const packageId of extraPackages) {
          await ownerSql`
            DELETE FROM server_extensions
            WHERE server_id = ${fixture.serverId} AND package_id = ${packageId}
          `;
        }
      }
    }
  });

  it('refuses admission with 422/503 when the storage probe fails the floor/quota or cannot measure', async () => {
    const revision = await currentRevision();
    const auditCount = async (): Promise<number> => {
      const rows = await ownerSql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM audit_log WHERE action LIKE 'server.extension.%'
      `;
      return Number(rows[0]?.count ?? 0);
    };
    const auditsBefore = await auditCount();
    const helperBefore = writesOnApp.helperCommands().length;
    writesOnApp.app.get(ExtensionsReadBudget).reset();
    writesOnApp.probeState.receipt = { projectUsedBytes: 512 * 1024 * 1024 };
    const quota = await postOperation(writesOnApp.app, {
      idempotencyKey: uuid(),
      ifMatch: `"${revision}"`,
    });
    expect(quota.status).toBe(422);
    expect(quota.body).toMatchObject({ statusCode: 422, error: 'InsufficientResources' });
    expect(quota.body.requestId).toEqual(expect.any(String));
    expect(writesOnApp.helperCommands().slice(helperBefore)).toEqual(['storage-probe']);
    writesOnApp.probeState.receipt = null;

    writesOnApp.app.get(ExtensionsReadBudget).reset();
    writesOnApp.probeState.refusal = 'COUNTERS_UNSUPPORTED';
    const unmeasurable = await postOperation(writesOnApp.app, {
      idempotencyKey: uuid(),
      ifMatch: `"${revision}"`,
    });
    expect(unmeasurable.status).toBe(503);
    expect(unmeasurable.body).toMatchObject({ statusCode: 503, error: 'ExtensionUnavailable' });
    expect(writesOnApp.helperCommands().slice(helperBefore)).toEqual([
      'storage-probe',
      'storage-probe',
    ]);
    writesOnApp.probeState.refusal = null;

    // Both refusals are pre-admission: no operation row and no new audit row.
    const count = await ownerSql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM server_extension_operations
    `;
    expect(count[0]?.count).toBe(0);
    expect(await auditCount()).toBe(auditsBefore);
  });

  it('returns 409 busy for active-target, active-actor/worker-slot and non-stopped target', async () => {
    const revision = await currentRevision();
    const first = await postOperation(writesOnApp.app, {
      idempotencyKey: uuid(),
      ifMatch: `"${revision}"`,
    });
    expect(first.status).toBe(202);
    const second = await postOperation(writesOnApp.app, {
      idempotencyKey: uuid(),
      ifMatch: `"${revision}"`,
    });
    expect(second.status).toBe(409);
    expect(second.body).toMatchObject({ statusCode: 409, error: 'ExtensionBusy' });

    await ownerSql`DELETE FROM server_extension_operations`;
    writesOnApp.app.get(ExtensionsReadBudget).reset();
    await ownerSql`
      INSERT INTO server_extension_operations (
        id, server_id, enrollment_id, actor_id, idempotency_key, action, package_id,
        release_id, state, intent_hash, worker_slot_key, created_at, updated_at
      ) VALUES (
        ${uuid()}, ${fixture.secondServerId}, ${fixture.secondEnrollmentId}, ${fixture.admin2Id},
        ${uuid()}, 'install', ${fixture.p1PackageId}, ${fixture.p1ReleaseId}, 'ADMITTED',
        ${sha('seeded-active')}, ${extensionWorkerSlotKey(INSTALLATION_ID)}, now(), now()
      )
    `;
    const laneBusy = await postOperation(writesOnApp.app, {
      cookie: fixture.adminCookie,
      idempotencyKey: uuid(),
      ifMatch: `"${revision}"`,
    });
    expect(laneBusy.status).toBe(409);
    expect(laneBusy.body).toMatchObject({ error: 'ExtensionBusy' });

    await ownerSql`DELETE FROM server_extension_operations`;
    writesOnApp.app.get(ExtensionsReadBudget).reset();
    await ownerSql`UPDATE servers SET status = 'RUNNING' WHERE id = ${fixture.serverId}`;
    const running = await postOperation(writesOnApp.app, {
      idempotencyKey: uuid(),
      ifMatch: `"${revision}"`,
    });
    expect(running.status).toBe(409);
    expect(running.body).toMatchObject({ error: 'ExtensionBusy' });

    await ownerSql`UPDATE servers SET status = 'STOPPED' WHERE id = ${fixture.serverId}`;
    writesOnApp.app.get(ExtensionsReadBudget).reset();
    const invalidAction = await postOperation(writesOnApp.app, {
      idempotencyKey: uuid(),
      ifMatch: `"${revision}"`,
      body: { action: 'enable', packageId: fixture.p1PackageId, confirm: true },
    });
    expect(invalidAction.status).toBe(409);
    expect(invalidAction.body).toMatchObject({ statusCode: 409 });
  });

  it('persists operation visibility by same server and original actor on GET', async () => {
    const revision = await currentRevision();
    const created = await postOperation(writesOnApp.app, {
      idempotencyKey: uuid(),
      ifMatch: `"${revision}"`,
    });
    expect(created.status).toBe(202);
    const operationId = String(created.body.operationId);
    const own = await request(writesOnApp.app.getHttpServer())
      .get(`${operationsPath()}/${operationId}`)
      .set('Cookie', fixture.adminCookie)
      .set('X-Forwarded-For', nextIp());
    expect(own.status).toBe(200);
    expect(own.body).toEqual({
      operationId,
      action: 'install',
      state: 'ADMITTED',
      reason: null,
      createdAt: expect.any(String),
      finishedAt: null,
    });
    const otherActor = await request(writesOnApp.app.getHttpServer())
      .get(`${operationsPath()}/${operationId}`)
      .set('Cookie', fixture.admin2Cookie)
      .set('X-Forwarded-For', nextIp());
    expect(otherActor.status).toBe(404);
    const otherServer = await request(writesOnApp.app.getHttpServer())
      .get(`/api/servers/${fixture.secondServerId}/extensions/operations/${operationId}`)
      .set('Cookie', fixture.adminCookie)
      .set('X-Forwarded-For', nextIp());
    expect(otherServer.status).toBe(404);
  });

  it('enforces write and daily budgets with real Retry-After envelopes', async () => {
    const revision = await currentRevision();
    const ip = nextIp();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await postOperation(writesOnApp.app, {
        idempotencyKey: uuid(),
        ifMatch: `"${sha(`stale-${attempt}`)}"`,
        ip,
      });
      expect(response.status).toBe(412);
    }
    const limited = await postOperation(writesOnApp.app, {
      idempotencyKey: uuid(),
      ifMatch: `"${revision}"`,
      ip,
    });
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ statusCode: 429, error: 'RATE_LIMITED' });
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);

    writesOnApp.app.get(ExtensionsReadBudget).reset();
    for (let index = 0; index < 24; index += 1) {
      await ownerSql`
        INSERT INTO server_extension_operations (
          id, server_id, enrollment_id, actor_id, idempotency_key, action, package_id,
          release_id, state, reason, intent_hash, created_at, finished_at
        ) VALUES (
          ${uuid()}, ${fixture.secondServerId}, ${fixture.secondEnrollmentId},
          ${fixture.admin2Id}, ${uuid()}, 'install', ${fixture.p1PackageId},
          ${fixture.p1ReleaseId}, 'SUCCEEDED', 'OK', ${sha(`daily-${index}`)},
          now() - interval '1 hour', now() - interval '1 hour'
        )
      `;
    }
    const dailyLimited = await postOperation(writesOnApp.app, {
      idempotencyKey: uuid(),
      ifMatch: `"${revision}"`,
      ip: nextIp(),
    });
    expect(dailyLimited.status).toBe(429);
    expect(dailyLimited.body).toMatchObject({ statusCode: 429, error: 'RATE_LIMITED' });
    expect(Number(dailyLimited.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('cleans expired terminal operations, keeps recent and unresolved rows and caps retained terminal rows', async () => {
    const expiredId = uuid();
    const recentId = uuid();
    const unresolvedId = uuid();
    const capServerId = uuid();
    await ownerSql`
      INSERT INTO server_extension_operations (
        id, server_id, enrollment_id, actor_id, idempotency_key, action, package_id,
        release_id, state, reason, intent_hash, created_at, finished_at
      ) VALUES (
        ${expiredId}, ${fixture.serverId}, ${fixture.enrollmentId}, ${fixture.adminId},
        ${uuid()}, 'install', ${fixture.p1PackageId}, ${fixture.p1ReleaseId}, 'SUCCEEDED',
        'OK', ${sha('expired')}, now() - interval '9 days', now() - interval '8 days'
      ), (
        ${recentId}, ${fixture.serverId}, ${fixture.enrollmentId}, ${fixture.adminId},
        ${uuid()}, 'install', ${fixture.p1PackageId}, ${fixture.p1ReleaseId}, 'FAILED',
        'TEST', ${sha('recent')}, now() - interval '1 hour', now() - interval '1 hour'
      ), (
        ${unresolvedId}, ${fixture.secondServerId}, ${fixture.secondEnrollmentId}, ${fixture.admin2Id},
        ${uuid()}, 'install', ${fixture.p1PackageId}, ${fixture.p1ReleaseId}, 'AMBIGUOUS',
        'UNKNOWN', ${sha('unresolved')}, now() - interval '30 days', null
      )
    `;
    await ownerSql`
      INSERT INTO server_extension_operations (
        id, server_id, enrollment_id, actor_id, idempotency_key, action, package_id,
        release_id, state, reason, intent_hash, created_at, finished_at
      )
      SELECT
        md5('cap-' || g)::uuid,
        ${capServerId},
        ${fixture.enrollmentId},
        ${fixture.admin2Id},
        md5('cap-key-' || g)::uuid,
        'install',
        ${fixture.p1PackageId},
        ${fixture.p1ReleaseId},
        'SUCCEEDED',
        'OK',
        md5('cap-hash-a-' || g) || md5('cap-hash-b-' || g),
        now() - (g || ' minutes')::interval,
        now() - (g || ' minutes')::interval
      FROM generate_series(1, 260) AS g
    `;
    const service = writesOnApp.app.get(ExtensionsOperationsService);
    const result = await service.cleanupRetention(100);
    expect(result.deleted).toBe(6);
    const remaining = await ownerSql<{ id: string }[]>`
      SELECT id::text AS id FROM server_extension_operations
      WHERE id IN (${expiredId}, ${recentId}, ${unresolvedId})
    `;
    const remainingIds = remaining.map((row) => row.id).sort();
    expect(remainingIds).toEqual([recentId, unresolvedId].sort());
    const capCount = await ownerSql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM server_extension_operations WHERE server_id = ${capServerId}
    `;
    expect(capCount[0]?.count).toBe(255);
  });

  it('rejects foreign browser Origin with 403 and allows canonical Origin', async () => {
    const revision = await currentRevision();
    const foreign = await postOperation(writesOnApp.app, {
      idempotencyKey: uuid(),
      ifMatch: `"${revision}"`,
      origin: 'https://evil.example',
    });
    expect(foreign.status).toBe(403);
    expect(foreign.body).toMatchObject({ statusCode: 403, error: 'FORBIDDEN' });
    const canonical = await postOperation(writesOnApp.app, {
      idempotencyKey: uuid(),
      ifMatch: `"${revision}"`,
      origin: ORIGIN,
    });
    expect(canonical.status).toBe(202);
    expect(canonical.headers['access-control-allow-origin']).toBe(ORIGIN);
  });

  it('exposes the mutation route in Swagger only when the write path snapshot is enabled', async () => {
    const writesDoc = await request(writesOnApp.app.getHttpServer()).get('/docs-json').expect(200);
    expect(writesDoc.body.paths['/api/servers/{id}/extensions/operations']).toHaveProperty('post');
    expect(writesDoc.body.paths['/api/servers/{id}/extensions']).not.toHaveProperty('post');
    const offDoc = await request(writesOffApp.app.getHttpServer()).get('/docs-json').expect(200);
    expect(offDoc.body.paths['/api/servers/{id}/extensions/operations']).toBeUndefined();
  });

  it('keeps the refresh verifier wired for the operations service', () => {
    expect(writesOnApp.app.get(RefreshSessionVerifier)).toBeDefined();
  });

  it('returns 503 ExtensionUnavailable when custody is unreadable (runs last: restores catalog file identity)', async () => {
    const revision = await currentRevision();
    const catalogPath = path.join(fixture.controlRoot, 'catalog.json');
    restoreOwnership(fixture.controlRoot);
    const originalCatalog = await fsp.readFile(catalogPath, 'utf8');
    try {
      await fsp.rm(catalogPath);
      chownRoot(fixture.controlRoot);
      writesOnApp.app.get(ExtensionsReadBudget).reset();
      const unavailable = await postOperation(writesOnApp.app, {
        idempotencyKey: uuid(),
        ifMatch: `"${revision}"`,
      });
      expect(unavailable.status).toBe(503);
      expect(unavailable.body).toMatchObject({ statusCode: 503, error: 'ExtensionUnavailable' });
      expect(unavailable.body.requestId).toEqual(expect.any(String));
      expect(unavailable.text).not.toContain(fixture.controlRoot);
    } finally {
      restoreOwnership(fixture.controlRoot);
      await fsp.writeFile(catalogPath, originalCatalog, { mode: 0o440 });
      await fsp.chmod(catalogPath, 0o440);
      chownRoot(fixture.controlRoot);
    }
  });
});
