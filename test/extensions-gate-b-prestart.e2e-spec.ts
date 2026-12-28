/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import 'reflect-metadata';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import postgres from 'postgres';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { buildCorsOptions } from '../src/common/cors-options';
import { getCanonicalCorsOrigin } from '../src/common/cors-origin';
import { DbExceptionFilter } from '../src/common/filters/db-exception.filter';
import { requestIdMiddleware } from '../src/common/request-id.middleware';
import { runProductionMigrations } from '../src/db/migrate';
import { applyRuntimeGrants, provisionDatabaseRoles } from '../src/db/roles';
import { DOCKERODE } from '../src/docker/docker.constants';
import { DockerService } from '../src/docker/docker.service';
import {
  type ExtensionsBootSnapshot,
  resolveExtensionsBootSnapshot,
} from '../src/extensions/extensions.config';
import { extensionsCorsDelegate, extensionsIngress } from '../src/extensions/extensions.ingress';
import { ExtensionsPrestartService } from '../src/extensions/extensions-prestart.service';
import { ServersService } from '../src/servers/servers.service';
import { setupSwagger } from '../src/swagger';
import { assertSafeTestDatabase } from './test-database';

jest.setTimeout(240_000);

const ORIGIN = 'http://localhost:3000';
const INSTALLATION_ID = 'gate-b-prestart-installation';
const HELPER_IMAGE = `ghcr.io/minepanelproject/minepanel-fs-helper@sha256:${'c'.repeat(64)}`;
const PROFILE = {
  provider: 'paper',
  minecraftVersion: '1.21.1',
  loaderVersion: 'paper-133',
  jvmVersion: 'jdk-25.0.4+7',
  image:
    'itzg/minecraft-server:2026.8.2@sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4',
  platform: 'linux/arm64',
};
const LOADER_DEVICE = '10';
const LOADER_INODE = '20';

const uuid = (): string => crypto.randomUUID();
const sha = (value: string): string =>
  crypto.createHash('sha256').update(value, 'utf8').digest('hex');
const JAR_BYTES = Buffer.from('prestart-jar-bytes');
const JAR_SHA = crypto.createHash('sha256').update(JAR_BYTES).digest('hex');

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
    // best effort cleanup
  }
};

interface MockContainer {
  id: string;
  helper: boolean;
  running: boolean;
  status: string;
  image: string;
  labels: Record<string, string>;
  env: Record<string, string>;
  mounts: Array<{ source: string; destination: string; rw: boolean }>;
  exitCode: number;
  logs: string;
  createdSpec?: {
    name?: string;
    Image?: string;
    Cmd?: string[];
    Env?: string[];
    Labels?: Record<string, string>;
    HostConfig?: { Binds?: string[]; NetworkMode?: string; CapDrop?: string[] };
  };
}

const parseBind = (bind: string): { source: string; destination: string; rw: boolean } => {
  const last = bind.lastIndexOf(':');
  const first = bind.indexOf(':');
  const mode = bind.slice(last + 1);
  return {
    source: bind.slice(0, first),
    destination: bind.slice(first + 1, last),
    rw: mode === 'rw',
  };
};

interface DockerMockState {
  readonly containers: Map<string, MockContainer>;
  helperSpecs: Array<Record<string, unknown>>;
  helperScript: { exitCode: number; logs: string };
  inspectHook: ((containerId: string) => Promise<void> | void) | null;
  counter: number;
}

const makeDockerode = (state: DockerMockState) => {
  const containerObject = (entry: MockContainer) => ({
    start: jest.fn(async () => {
      entry.running = true;
      entry.status = 'running';
      if (!entry.helper) {
        entry.logs = '';
      }
    }),
    stop: jest.fn(async () => {
      entry.running = false;
      entry.status = 'exited';
    }),
    remove: jest.fn(async () => {
      state.containers.delete(entry.id);
    }),
    wait: jest.fn(async () => {
      entry.running = false;
      entry.status = 'exited';
      return { StatusCode: entry.exitCode };
    }),
    logs: jest.fn(async () => Buffer.from(entry.logs, 'utf8')),
    inspect: jest.fn(async () => {
      if (state.inspectHook !== null && !entry.helper) {
        const hook = state.inspectHook;
        state.inspectHook = null;
        await hook(entry.id);
      }
      if (entry.helper) {
        return {
          Id: entry.id,
          Config: {
            Image: entry.image,
            Labels: entry.labels,
            Env: Object.entries(entry.env).map(([key, value]) => `${key}=${value}`),
          },
          Mounts: entry.mounts.map((mount) => ({
            Type: 'bind',
            Source: mount.source,
            Destination: mount.destination,
            RW: mount.rw,
          })),
          State: {
            Status: entry.status,
            Running: entry.running,
            StartedAt: '2026-01-01T00:00:00.000000000Z',
            Pid: 0,
            ExitCode: entry.exitCode,
          },
        };
      }
      return {
        Id: entry.id,
        Name: `/mc-${entry.id}`,
        Config: { Image: entry.image },
        State: {
          Status: entry.status,
          Running: entry.running,
          StartedAt: '2026-01-01T00:00:00.000000000Z',
          FinishedAt: entry.status === 'exited' ? '2026-01-01T00:01:00.000000000Z' : '',
          ExitCode: 0,
          OOMKilled: false,
        },
        RestartCount: 0,
      };
    }),
  });
  const get = (id: string) => {
    const entry = state.containers.get(id);
    if (entry === undefined) {
      const error = new Error('No such container') as Error & { statusCode?: number };
      error.statusCode = 404;
      throw error;
    }
    return containerObject(entry);
  };
  return {
    ping: jest.fn().mockResolvedValue(true),
    info: jest.fn().mockResolvedValue({ MemTotal: 16 * 1024 ** 3, NCPU: 4 }),
    listContainers: jest.fn().mockResolvedValue([]),
    getContainer: jest.fn((id: string) => get(id)),
    createContainer: jest.fn(async (spec: Record<string, unknown>) => {
      state.counter += 1;
      const id = `helper-${state.counter}`;
      const hostConfig = (spec.HostConfig ?? {}) as {
        Binds?: string[];
        NetworkMode?: string;
        CapDrop?: string[];
      };
      const entry: MockContainer = {
        id,
        helper: true,
        running: false,
        status: 'created',
        image: String(spec.Image ?? ''),
        labels: { ...((spec.Labels ?? {}) as Record<string, string>) },
        env: (() => {
          const map: Record<string, string> = {};
          for (const value of (spec.Env as string[] | undefined) ?? []) {
            const index = value.indexOf('=');
            if (index > 0) map[value.slice(0, index)] = value.slice(index + 1);
          }
          return map;
        })(),
        mounts: (hostConfig.Binds ?? []).map(parseBind),
        exitCode: state.helperScript.exitCode,
        logs: state.helperScript.logs,
        createdSpec: {
          name: spec.name as string | undefined,
          Image: spec.Image as string | undefined,
          Cmd: spec.Cmd as string[] | undefined,
          Env: spec.Env as string[] | undefined,
          Labels: spec.Labels as Record<string, string> | undefined,
          HostConfig: {
            Binds: hostConfig.Binds,
            NetworkMode: hostConfig.NetworkMode,
            CapDrop: hostConfig.CapDrop,
          },
        },
      };
      state.containers.set(id, entry);
      state.helperSpecs.push({
        name: spec.name,
        Image: spec.Image,
        Cmd: spec.Cmd,
        Env: spec.Env,
        Labels: spec.Labels,
        User: spec.User,
        Binds: hostConfig.Binds,
        NetworkMode: hostConfig.NetworkMode,
        CapDrop: hostConfig.CapDrop,
        SecurityOpt: (spec.HostConfig as { SecurityOpt?: string[] } | undefined)?.SecurityOpt,
        ReadonlyRootfs: (spec.HostConfig as { ReadonlyRootfs?: boolean } | undefined)
          ?.ReadonlyRootfs,
      });
      return { id };
    }),
  };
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
  dataBind: { device: LOADER_DEVICE, inode: LOADER_INODE },
  loaderBind: { device: LOADER_DEVICE, inode: LOADER_INODE },
});

const okReceipt = (serverId: string, enrollmentId: string): string =>
  `${JSON.stringify({
    version: 1,
    status: 'OK',
    policy: 'extensions-prestart-v1',
    serverId,
    enrollmentId,
    entries: 1,
    rootDevice: LOADER_DEVICE,
    rootInode: LOADER_INODE,
  })}\n`;

const refusedReceipt = (reason: string): string =>
  `${JSON.stringify({ version: 1, status: 'REFUSED', reason })}\n`;

interface BuiltApp {
  readonly app: INestApplication;
  readonly servers: ServersService;
  readonly docker: DockerService;
  readonly prestart: ExtensionsPrestartService;
}

describe('Item 14 Gate B prestart verifier wiring (PostgreSQL 16 e2e, runtime roles)', () => {
  let databaseUrl: string;
  let adminSql: postgres.Sql;
  let ownerSql: postgres.Sql;
  let appSql: postgres.Sql;
  let appUrl: string;
  let fixtureParent: string;
  let controlRoot: string;
  let driftControlRoot: string;
  let missingApprovalControlRoot: string;
  let bindSource: string;
  let primaryApp: BuiltApp;
  let driftApp: BuiltApp;
  let missingApprovalApp: BuiltApp;
  let adminId: string;
  let enrolledServerId: string;
  let unenrolledServerId: string;
  let enrolledEnrollmentId: string;
  let enrolledContainerId: string;
  let unenrolledContainerId: string;
  let packageId: string;
  let releaseId: string;
  let databaseName: string;
  let ownerRole: string;
  let appRole: string;
  let dockerState: DockerMockState;

  const seedContainer = (id: string, running: boolean): void => {
    dockerState.containers.set(id, {
      id,
      helper: false,
      running,
      status: running ? 'running' : 'exited',
      image: PROFILE.image,
      labels: {},
      env: {},
      mounts: [],
      exitCode: 0,
      logs: '',
    });
  };

  const releaseEntry = (serverIds: string[]) => ({
    releaseId,
    packageId,
    serverIds,
    loaderIds: ['prestart-plugin'],
    profile: PROFILE,
    version: '1.0.0',
    bytes: JAR_BYTES.length,
    sha256: JAR_SHA,
    requires: [],
    conflicts: [],
    provenance: 'operator-vetted',
    license: 'MIT',
  });

  const writeControlRoot = async (
    root: string,
    options: { readonly catalogReleases: number } | { readonly catalog: unknown },
  ): Promise<void> => {
    await fsp.mkdir(root, { mode: 0o750 });
    await fsp.chmod(root, 0o750);
    await fsp.mkdir(path.join(root, 'enrollments'), { mode: 0o750 });
    await fsp.chmod(path.join(root, 'enrollments'), 0o750);
    const writeFile = async (relative: string, value: unknown): Promise<void> => {
      const target = path.join(root, relative);
      await fsp.writeFile(target, JSON.stringify(value), { mode: 0o440 });
      await fsp.chmod(target, 0o440);
    };
    await writeFile('deployment.json', { version: 1, installationId: INSTALLATION_ID });
    const catalog =
      'catalog' in options
        ? options.catalog
        : { version: 1, releases: [releaseEntry([enrolledServerId])] };
    await writeFile('catalog.json', catalog);
    await writeFile(
      `enrollments/${enrolledServerId}.json`,
      hostRecord(enrolledServerId, enrolledEnrollmentId, enrolledContainerId),
    );
    chownRoot(root);
  };

  const buildApp = async (controlDir: string): Promise<BuiltApp> => {
    const snapshot: ExtensionsBootSnapshot = resolveExtensionsBootSnapshot({
      get: (key) => {
        if (key === 'SERVER_EXTENSIONS_ENABLED') return 'false';
        if (key === 'SERVER_EXTENSIONS_WRITES_ENABLED') return 'false';
        if (key === 'SERVER_EXTENSIONS_CONTROL_DIR') return controlDir;
        return undefined;
      },
    });
    const configService = new ConfigService({
      DATABASE_URL: appUrl,
      SERVER_EXTENSIONS_ENABLED: 'false',
      SERVER_EXTENSIONS_WRITES_ENABLED: 'false',
      SERVER_EXTENSIONS_CONTROL_DIR: controlDir,
      EXTENSIONS_INSPECTOR_IMAGE: HELPER_IMAGE,
      FS_DEPLOYMENT_ID: INSTALLATION_ID,
      SWAGGER_ENABLED: 'true',
      NODE_ENV: 'test',
      PANEL_NAME: 'MinePanel',
      PANEL_DESCRIPTION: 'MinePanel extensions prestart e2e',
      PANEL_VERSION: '1.0.0',
      CORS_ORIGIN: ORIGIN,
      JWT_SECRET: 'extensions-gate-b-prestart-e2e-secret-at-least-32',
      JWT_EXPIRES_IN: '15m',
      ENCRYPTION_KEY: '0'.repeat(64),
      SETUP_TOKEN: 'extensions-gate-b-prestart-e2e-setup-token',
      MC_DATA_PATH: os.tmpdir(),
      MC_DATA_BIND_SOURCE: bindSource,
      MIN_FREE_DISK_MB: '1',
    });
    const ownership = { canAdmit: () => true, ownerEpoch: 1 };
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
      .useValue(makeDockerode(dockerState))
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
    return {
      app,
      servers: app.get(ServersService),
      docker: app.get(DockerService),
      prestart: app.get(ExtensionsPrestartService),
    };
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
    databaseName = `ext_gate_pb_${suffix}`;
    ownerRole = `ext_pb_owner_${suffix}`;
    appRole = `ext_pb_app_${suffix}`;
    await adminSql.unsafe(`CREATE DATABASE "${databaseName}"`);
    const adminUrl = `${adminBase}/${databaseName}`;
    const ownerUrl = `${parsed.protocol}//${ownerRole}:owner_${suffix}@${host}:${port}/${databaseName}`;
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

    adminId = uuid();
    enrolledServerId = uuid();
    unenrolledServerId = uuid();
    enrolledEnrollmentId = uuid();
    packageId = uuid();
    releaseId = uuid();
    enrolledContainerId = 'a'.repeat(64);
    unenrolledContainerId = 'b'.repeat(64);
    const basePort = 33000 + Math.floor(Math.random() * 500);
    await ownerSql`
      INSERT INTO users (id, email, username, password_hash, role, status, must_change_password)
      VALUES (${adminId}, ${`ext-pb-admin-${suffix}@example.com`}, ${`ext-pb-admin-${suffix}`}, 'not-used', 'ADMIN', 'ACTIVE', false)
    `;
    await ownerSql`
      INSERT INTO servers (id, name, provider, version, port, container_id, status, owner_id, access_type, online_mode)
      VALUES
        (${enrolledServerId}, ${`ext-pb-enrolled-${suffix}`}, 'PAPER', '1.21.1', ${basePort}, ${enrolledContainerId}, 'STOPPED', ${adminId}, 'OPEN', true),
        (${unenrolledServerId}, ${`ext-pb-plain-${suffix}`}, 'PAPER', '1.21.1', ${basePort + 1}, ${unenrolledContainerId}, 'STOPPED', ${adminId}, 'OPEN', true)
    `;
    await ownerSql`
      INSERT INTO server_extension_enrollments (server_id, enrollment_id, profile, binding_generation, recovery_hold)
      VALUES (${enrolledServerId}, ${enrolledEnrollmentId}, 'paper', 'gen-1', false)
    `;
    await ownerSql`
      INSERT INTO server_extension_sets (server_id, revision, last_finalized_at)
      VALUES (${enrolledServerId}, ${sha('set-revision')}, now())
    `;
    await ownerSql`
      INSERT INTO server_extensions (
        server_id, package_id, release_id, digest, size_bytes, state, live_leaf
      ) VALUES (
        ${enrolledServerId}, ${packageId}, ${releaseId}, ${JAR_SHA}, ${JAR_BYTES.length}, 'enabled',
        ${`mp-${packageId}.jar`}
      )
    `;

    fixtureParent = await fsp.mkdtemp(path.join(os.tmpdir(), 'extensions-prestart-e2e-'));
    controlRoot = path.join(fixtureParent, 'control');
    driftControlRoot = path.join(fixtureParent, 'control-drift');
    missingApprovalControlRoot = path.join(fixtureParent, 'control-no-approval');
    bindSource = path.join(fixtureParent, 'mc-data');
    await fsp.mkdir(path.join(bindSource, enrolledServerId, 'plugins'), { recursive: true });
    await fsp.mkdir(path.join(bindSource, unenrolledServerId, 'plugins'), { recursive: true });
    await writeControlRoot(controlRoot, { catalogReleases: 1 });
    await writeControlRoot(driftControlRoot, { catalogReleases: 1 });
    await writeControlRoot(missingApprovalControlRoot, {
      catalog: { version: 1, releases: [] },
    });

    dockerState = {
      containers: new Map(),
      helperSpecs: [],
      helperScript: { exitCode: 0, logs: okReceipt(enrolledServerId, enrolledEnrollmentId) },
      inspectHook: null,
      counter: 0,
    };
    seedContainer(enrolledContainerId, false);
    seedContainer(unenrolledContainerId, false);
    primaryApp = await buildApp(controlRoot);
    driftApp = await buildApp(driftControlRoot);
    missingApprovalApp = await buildApp(missingApprovalControlRoot);
  });

  beforeEach(async () => {
    dockerState.helperSpecs.length = 0;
    dockerState.helperScript = {
      exitCode: 0,
      logs: okReceipt(enrolledServerId, enrolledEnrollmentId),
    };
    dockerState.inspectHook = null;
    seedContainer(enrolledContainerId, false);
    seedContainer(unenrolledContainerId, false);
    await ownerSql`
      UPDATE servers SET status = 'STOPPED'
      WHERE id IN (${enrolledServerId}, ${unenrolledServerId})
    `;
    await ownerSql`UPDATE users SET status = 'ACTIVE' WHERE id = ${adminId}`;
  });

  afterAll(async () => {
    for (const built of [primaryApp, driftApp, missingApprovalApp]) {
      if (built === undefined) continue;
      await built.app.close().catch(() => undefined);
    }
    if (ownerSql !== undefined) await ownerSql.end({ timeout: 5 }).catch(() => undefined);
    if (appSql !== undefined) await appSql.end({ timeout: 5 }).catch(() => undefined);
    if (adminSql !== undefined) {
      try {
        await adminSql.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
        for (const role of [ownerRole, appRole]) {
          await adminSql.unsafe(`DROP OWNED BY "${role}"`).catch(() => undefined);
          await adminSql.unsafe(`DROP ROLE IF EXISTS "${role}"`).catch(() => undefined);
        }
      } finally {
        await adminSql.end({ timeout: 5 }).catch(() => undefined);
      }
    }
    if (fixtureParent !== undefined) {
      restoreOwnership(fixtureParent);
      await fsp.rm(fixtureParent, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  const principal = () => ({ id: adminId, role: 'ADMIN' as const });
  const serverStatus = async (serverId: string): Promise<string> => {
    const rows = await ownerSql<{ status: string }[]>`
      SELECT status FROM servers WHERE id = ${serverId}
    `;
    return rows[0]?.status ?? '';
  };

  it('starts an enrolled server through the real verifier while both flags are off', async () => {
    const startContainer = jest.spyOn(primaryApp.docker, 'startContainer');
    const finalRecheck = jest.spyOn(primaryApp.prestart, 'finalRecheck');
    const response = await primaryApp.servers.startServer(enrolledServerId, principal());
    expect(response.status).toBe('RUNNING');
    expect(await serverStatus(enrolledServerId)).toBe('RUNNING');
    expect(dockerState.helperSpecs).toHaveLength(1);
    const spec = dockerState.helperSpecs[0];
    expect(spec?.name).toBe(`minepanel-ext-prestart-${enrolledServerId}`);
    expect(spec?.Image).toBe(HELPER_IMAGE);
    expect(spec?.Cmd).toEqual(['prestart']);
    expect(spec?.User).toBe('1000:1000');
    expect(spec?.Binds).toEqual([`${bindSource}/${enrolledServerId}/plugins:/loader:ro`]);
    expect(spec?.NetworkMode).toBe('none');
    expect(spec?.CapDrop).toEqual(['ALL']);
    expect(spec?.ReadonlyRootfs).toBe(true);
    expect(spec?.Labels).toMatchObject({
      'minepanel.ops': 'extensions:prestart',
      'minepanel.extension-server': enrolledServerId,
      'minepanel.extension-policy': 'extensions-prestart-v1',
      'minepanel.extension-verb': 'prestart',
    });
    expect(spec?.Env).toEqual(
      expect.arrayContaining([
        'FS_PRESTART_POLICY=extensions-prestart-v1',
        `FS_PRESTART_SERVER_ID=${enrolledServerId}`,
        `FS_PRESTART_ENROLLMENT_ID=${enrolledEnrollmentId}`,
        'FS_PRESTART_EXPECTED_COUNT=1',
        `FS_PRESTART_EXPECTED_0_LEAF=mp-${packageId}.jar`,
        `FS_PRESTART_EXPECTED_0_SHA256=${JAR_SHA}`,
        `FS_PRESTART_EXPECTED_0_BYTES=${JAR_BYTES.length}`,
      ]),
    );
    expect(finalRecheck).toHaveBeenCalledTimes(1);
    expect(finalRecheck.mock.invocationCallOrder[0]).toBeLessThan(
      startContainer.mock.invocationCallOrder.at(-1) as number,
    );
    expect(startContainer).toHaveBeenCalledWith(enrolledContainerId);
    expect(dockerState.containers.size).toBe(2);
    startContainer.mockRestore();
    finalRecheck.mockRestore();
    const info = await request(primaryApp.app.getHttpServer()).get('/api/info').expect(200);
    expect(info.body.capabilities.servers).not.toHaveProperty('extensions');
  });

  it('refuses an enrolled start with the typed reason and zero Docker start', async () => {
    dockerState.helperScript = { exitCode: 1, logs: refusedReceipt('DIGEST_MISMATCH') };
    const startContainer = jest.spyOn(primaryApp.docker, 'startContainer');
    await expect(
      primaryApp.servers.startServer(enrolledServerId, principal()),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({
        error: 'ExtensionQuarantined',
        reason: 'DIGEST_MISMATCH',
      }),
    });
    expect(startContainer).not.toHaveBeenCalledWith(enrolledContainerId);
    expect(await serverStatus(enrolledServerId)).toBe('STOPPED');
    expect(dockerState.helperSpecs).toHaveLength(1);
    expect(dockerState.containers.size).toBe(2);
    startContainer.mockRestore();
  });

  it('keeps the unenrolled start path byte-for-byte without any helper container', async () => {
    const startContainer = jest.spyOn(primaryApp.docker, 'startContainer');
    const createContainer = jest.spyOn(primaryApp.docker, 'createRestoreContainer');
    const response = await primaryApp.servers.startServer(unenrolledServerId, principal());
    expect(response.status).toBe('RUNNING');
    expect(await serverStatus(unenrolledServerId)).toBe('RUNNING');
    expect(createContainer).not.toHaveBeenCalled();
    expect(dockerState.helperSpecs).toHaveLength(0);
    expect(startContainer).toHaveBeenCalledWith(unenrolledContainerId);
    startContainer.mockRestore();
    createContainer.mockRestore();
  });

  it('runs the final recheck after Docker inspection and before Docker start', async () => {
    const startContainer = jest.spyOn(primaryApp.docker, 'startContainer');
    const inspectContainer = jest.spyOn(primaryApp.docker, 'inspectContainer');
    const response = await primaryApp.servers.startServer(enrolledServerId, principal());
    expect(response.status).toBe('RUNNING');
    expect(inspectContainer).toHaveBeenCalledWith(enrolledContainerId);
    expect(inspectContainer.mock.invocationCallOrder[0]).toBeLessThan(
      startContainer.mock.invocationCallOrder.at(-1) as number,
    );
    startContainer.mockRestore();
    inspectContainer.mockRestore();
  });

  it('refuses at the final check when the target is running or fresh authority is lost', async () => {
    const startContainer = jest.spyOn(primaryApp.docker, 'startContainer');
    dockerState.containers.get(enrolledContainerId)!.running = true;
    dockerState.containers.get(enrolledContainerId)!.status = 'running';
    await expect(
      primaryApp.servers.startServer(enrolledServerId, principal()),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({
        error: 'ExtensionQuarantined',
        reason: 'TARGET_CHANGED',
      }),
    });
    expect(startContainer).not.toHaveBeenCalledWith(enrolledContainerId);
    expect(await serverStatus(enrolledServerId)).toBe('STOPPED');
    expect(dockerState.containers.size).toBe(2);
    seedContainer(enrolledContainerId, false);

    dockerState.inspectHook = async (containerId) => {
      if (containerId !== enrolledContainerId) return;
      await ownerSql`UPDATE users SET status = 'BANNED' WHERE id = ${adminId}`;
    };
    await expect(
      primaryApp.servers.startServer(enrolledServerId, principal()),
    ).rejects.toMatchObject({
      status: 403,
      response: expect.objectContaining({ error: 'FORBIDDEN', reason: 'AUTHORITY_LOST' }),
    });
    expect(startContainer).not.toHaveBeenCalledWith(enrolledContainerId);
    expect(await serverStatus(enrolledServerId)).toBe('STOPPED');
    await ownerSql`UPDATE users SET status = 'ACTIVE' WHERE id = ${adminId}`;
    startContainer.mockRestore();
  });

  it('gates restart: preflight pass, post-stop scan refusal settles STOPPED, scan pass restarts', async () => {
    const service = primaryApp.servers;
    const executeRconCommand = jest
      .spyOn(primaryApp.docker, 'executeRconCommand')
      .mockRejectedValue(new Error('rcon unavailable'));
    const stopContainer = jest.spyOn(primaryApp.docker, 'stopContainer');
    const startContainer = jest.spyOn(primaryApp.docker, 'startContainer');
    await ownerSql`UPDATE servers SET status = 'RUNNING' WHERE id = ${enrolledServerId}`;
    seedContainer(enrolledContainerId, true);
    dockerState.helperScript = { exitCode: 1, logs: refusedReceipt('DIGEST_MISMATCH') };
    await expect(service.restartServer(enrolledServerId, principal())).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({
        error: 'ExtensionQuarantined',
        reason: 'DIGEST_MISMATCH',
      }),
    });
    expect(stopContainer).toHaveBeenCalledTimes(1);
    expect(startContainer).not.toHaveBeenCalledWith(enrolledContainerId);
    expect(await serverStatus(enrolledServerId)).toBe('STOPPED');
    expect(dockerState.helperSpecs).toHaveLength(1);

    await ownerSql`UPDATE servers SET status = 'RUNNING' WHERE id = ${enrolledServerId}`;
    seedContainer(enrolledContainerId, true);
    dockerState.helperScript = {
      exitCode: 0,
      logs: okReceipt(enrolledServerId, enrolledEnrollmentId),
    };
    const restarted = await service.restartServer(enrolledServerId, principal());
    expect(restarted.status).toBe('RUNNING');
    expect(stopContainer).toHaveBeenCalledTimes(2);
    expect(startContainer).toHaveBeenLastCalledWith(enrolledContainerId);
    expect(dockerState.helperSpecs).toHaveLength(2);
    executeRconCommand.mockRestore();
    stopContainer.mockRestore();
    startContainer.mockRestore();
  });

  it('gates the restore-owned start path for an enrolled target', async () => {
    const startContainer = jest.spyOn(primaryApp.docker, 'startContainer');
    dockerState.helperScript = { exitCode: 1, logs: refusedReceipt('SCRATCH_PRESENT') };
    await expect(
      primaryApp.servers.startRestoreOwned(enrolledServerId, uuid(), 1),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({
        error: 'ExtensionQuarantined',
        reason: 'SCRATCH_PRESENT',
      }),
    });
    expect(startContainer).not.toHaveBeenCalledWith(enrolledContainerId);
    expect(await serverStatus(enrolledServerId)).toBe('STOPPED');
    startContainer.mockRestore();
  });

  it('refuses a missing approval at start without Docker start', async () => {
    const noApprovalStart = jest.spyOn(missingApprovalApp.docker, 'startContainer');
    const noApprovalCreate = jest.spyOn(missingApprovalApp.docker, 'createRestoreContainer');
    dockerState.helperScript = {
      exitCode: 0,
      logs: okReceipt(enrolledServerId, enrolledEnrollmentId),
    };
    await expect(
      missingApprovalApp.servers.startServer(enrolledServerId, principal()),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({
        error: 'ExtensionApprovalRequired',
        reason: 'APPROVAL_REQUIRED',
      }),
    });
    expect(noApprovalCreate).not.toHaveBeenCalled();
    expect(noApprovalStart).not.toHaveBeenCalled();
    noApprovalStart.mockRestore();
    noApprovalCreate.mockRestore();
  });

  it('refuses a drifted catalog start and restart preflight before any Docker side effect', async () => {
    const startContainer = jest.spyOn(driftApp.docker, 'startContainer');
    const stopContainer = jest.spyOn(driftApp.docker, 'stopContainer');
    dockerState.helperScript = {
      exitCode: 0,
      logs: okReceipt(enrolledServerId, enrolledEnrollmentId),
    };
    const first = await driftApp.servers.startServer(enrolledServerId, principal());
    expect(first.status).toBe('RUNNING');
    expect(await serverStatus(enrolledServerId)).toBe('RUNNING');

    await ownerSql`UPDATE servers SET status = 'STOPPED' WHERE id = ${enrolledServerId}`;
    seedContainer(enrolledContainerId, false);
    const catalogPath = path.join(driftControlRoot, 'catalog.json');
    restoreOwnership(driftControlRoot);
    await fsp.rm(catalogPath);
    await fsp.writeFile(
      catalogPath,
      JSON.stringify({ version: 1, releases: [releaseEntry([enrolledServerId])] }),
      { mode: 0o440 },
    );
    await fsp.chmod(catalogPath, 0o440);
    chownRoot(driftControlRoot);

    startContainer.mockClear();
    dockerState.helperSpecs.length = 0;
    await expect(driftApp.servers.startServer(enrolledServerId, principal())).rejects.toMatchObject(
      {
        status: 412,
        response: expect.objectContaining({
          error: 'ExtensionRevisionStale',
          reason: 'CATALOG_DRIFT',
        }),
      },
    );
    expect(startContainer).not.toHaveBeenCalled();
    expect(dockerState.helperSpecs).toHaveLength(0);
    expect(await serverStatus(enrolledServerId)).toBe('STOPPED');

    await ownerSql`UPDATE servers SET status = 'RUNNING' WHERE id = ${enrolledServerId}`;
    seedContainer(enrolledContainerId, true);
    await expect(
      driftApp.servers.restartServer(enrolledServerId, principal()),
    ).rejects.toMatchObject({
      status: 412,
      response: expect.objectContaining({
        error: 'ExtensionRevisionStale',
        reason: 'CATALOG_DRIFT',
      }),
    });
    expect(stopContainer).not.toHaveBeenCalled();
    expect(startContainer).not.toHaveBeenCalled();
    expect(await serverStatus(enrolledServerId)).toBe('RUNNING');
    await ownerSql`UPDATE servers SET status = 'STOPPED' WHERE id = ${enrolledServerId}`;
    startContainer.mockRestore();
    stopContainer.mockRestore();
  });
});
