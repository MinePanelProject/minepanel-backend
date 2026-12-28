/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import 'reflect-metadata';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fsp from 'node:fs/promises';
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
import { buildCorsOptions } from '../src/common/cors-options';
import { getCanonicalCorsOrigin } from '../src/common/cors-origin';
import { DbExceptionFilter } from '../src/common/filters/db-exception.filter';
import { requestIdMiddleware } from '../src/common/request-id.middleware';
import { DRIZZLE, type DrizzleDB } from '../src/db/db.module';
import { runProductionMigrations } from '../src/db/migrate';
import { applyRuntimeGrants, provisionDatabaseRoles } from '../src/db/roles';
import { DOCKERODE } from '../src/docker/docker.constants';
import type {
  ContainerRunEvidence,
  RestoreContainerInspect,
  RestoreContainerSpec,
} from '../src/docker/docker.service';
import { DockerService } from '../src/docker/docker.service';
import {
  type ExtensionsBootSnapshot,
  resolveExtensionsBootSnapshot,
} from '../src/extensions/extensions.config';
import {
  buildExtensionD8Receipt,
  extensionD8ReceiptSha256,
  parseExtensionD8Receipt,
} from '../src/extensions/extensions.d8';
import { extensionsCorsDelegate, extensionsIngress } from '../src/extensions/extensions.ingress';
import { SUPPORTED_EXTENSION_PROFILES } from '../src/extensions/extensions.profiles';
import {
  EXTENSIONS_CUSTODY_POLICY,
  type ExtensionCustodyRequest,
  extensionCustodyBinds,
  extensionCustodyEnv,
  extensionCustodyLabels,
} from '../src/extensions/extensions-custody';
import { ExtensionsCustodyService } from '../src/extensions/extensions-custody.service';
import { ExtensionsDrainState } from '../src/extensions/extensions-drain';
import { ExtensionsInspectorService } from '../src/extensions/extensions-inspector.service';
import {
  EXTENSIONS_MAX_OPERATION_ATTEMPTS,
  extensionWorkerSlotKey,
} from '../src/extensions/extensions-operation-state';
import { ExtensionsReadBudget } from '../src/extensions/extensions-read-budget';
import {
  ExtensionsWorkerService,
  type ExtensionWorkerLease,
} from '../src/extensions/extensions-worker.service';
import { setupSwagger } from '../src/swagger';
import { assertSafeTestDatabase } from './test-database';

jest.setTimeout(240_000);

const ORIGIN = 'http://localhost:3000';
const INSTALLATION_ID = 'gate-b-installation';
const CONTAINER_ID = 'a'.repeat(64);
const SECOND_CONTAINER_ID = 'b'.repeat(64);
const ALT_CONTAINER_ID = 'd'.repeat(64);
const PRIVATE_CONTAINER_ID = 'c'.repeat(64);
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
  readonly enrollmentId: string;
  readonly secondEnrollmentId: string;
  readonly p1PackageId: string;
  readonly p1ReleaseId: string;
  readonly p2PackageId: string;
  readonly p2ReleaseId: string;
  readonly p2bReleaseId: string;
  readonly controlRoot: string;
  readonly controlRoot2: string;
  readonly fixtureParent: string;
  readonly catalogSha: string;
  readonly adminCookie: string;
  readonly admin2Cookie: string;
  readonly adminRefreshRowId: string;
  readonly admin2RefreshRowId: string;
  readonly databaseName: string;
  readonly ownerRole: string;
  readonly appRole: string;
}

interface BuiltApp {
  readonly app: INestApplication;
  readonly snapshot: ExtensionsBootSnapshot;
  readonly resetSpies: () => void;
  readonly expectDbAndDockerSilent: () => void;
  readonly expectAdmissionSilent: () => void;
  readonly expectNoNetwork: () => void;
}

describe('Item 14 Gate B worker and dispatch (PostgreSQL 16 e2e, runtime roles)', () => {
  let databaseUrl: string;
  let adminSql: postgres.Sql;
  let ownerSql: postgres.Sql;
  let appSql: postgres.Sql;
  let appUrl: string;
  let fixture: FixtureCatalog;
  let offApp: BuiltApp;
  let writesOffApp: BuiltApp;
  let writesOnApp: BuiltApp;
  let catalogApp: BuiltApp;
  let ipCounter = 0;
  let custodyStateRoot = '/srv/minepanel/extensions-v1/state';
  let custodyInboxRoot = '/srv/minepanel/extensions-v1/inbox';
  let backupPathHost = '/srv/minepanel/backups';
  const CUSTODY_HELPER_IMAGE = `ghcr.io/minepanelproject/minepanel-fs-helper@sha256:${'c'.repeat(64)}`;
  const DEFAULT_CONTAINER_INSPECT = {
    Id: CONTAINER_ID,
    Name: '/extensions-server',
    Config: {
      Image: PROFILE.image,
      Labels: { 'minepanel.managed': 'true', 'minepanel.server-id': '' },
    },
    HostConfig: { RestartPolicy: { Name: 'no' } },
    State: {
      Status: 'exited',
      Running: false,
      Paused: false,
      Restarting: false,
      Dead: false,
      Pid: 0,
      StartedAt: '2026-01-01T00:00:00.000000000Z',
      FinishedAt: '2026-01-01T00:01:00.000000000Z',
    },
    RestartCount: 0,
  };
  const setDefaultContainerInspect = (serverId: string): void => {
    DEFAULT_CONTAINER_INSPECT.Config.Labels['minepanel.server-id'] = serverId;
  };
  let containerInspectValue: unknown = DEFAULT_CONTAINER_INSPECT;

  const nextIp = (): string => {
    ipCounter += 1;
    return `10.88.${Math.floor(ipCounter / 200) % 200}.${(ipCounter % 200) + 1}`;
  };

  const buildApp = async (snapshot: ExtensionsBootSnapshot): Promise<BuiltApp> => {
    const configService = new ConfigService({
      DATABASE_URL: appUrl,
      SERVER_EXTENSIONS_ENABLED: snapshot.enabled ? 'true' : 'false',
      SERVER_EXTENSIONS_WRITES_ENABLED: snapshot.writesEnabled ? 'true' : 'false',
      SERVER_EXTENSIONS_CONTROL_DIR: snapshot.controlDir ?? '',
      SERVER_EXTENSIONS_STATE_DIR: custodyStateRoot,
      SERVER_EXTENSIONS_INBOX_DIR: custodyInboxRoot,
      FS_BACKUP_PATH_HOST: backupPathHost,
      EXTENSIONS_INSPECTOR_IMAGE: CUSTODY_HELPER_IMAGE,
      FS_DEPLOYMENT_ID: INSTALLATION_ID,
      SWAGGER_ENABLED: 'true',
      NODE_ENV: 'test',
      PANEL_NAME: 'MinePanel',
      PANEL_DESCRIPTION: 'MinePanel extensions Gate B worker e2e',
      PANEL_VERSION: '1.0.0',
      CORS_ORIGIN: ORIGIN,
      JWT_SECRET: 'extensions-gate-b-worker-e2e-secret-at-least-32',
      JWT_EXPIRES_IN: '15m',
      ENCRYPTION_KEY: '0'.repeat(64),
      SETUP_TOKEN: 'extensions-gate-b-worker-e2e-setup-token',
      MC_DATA_PATH: os.tmpdir(),
      MC_DATA_BIND_SOURCE: os.tmpdir(),
      MIN_FREE_DISK_MB: '1',
    });
    const ownership = { canAdmit: () => true, ownerEpoch: 1 };
    const containerDouble = {
      inspect: jest.fn().mockImplementation(async () => containerInspectValue),
      start: jest.fn().mockResolvedValue(undefined),
      remove: jest.fn().mockResolvedValue(undefined),
    };
    // Bounded storage-probe helper responder (design §4): the admission-time
    // probe must measure, never fail closed, for the admission cases below.
    const probeContainers = new Map<
      string,
      {
        readonly image: string;
        readonly labels: Record<string, string>;
        readonly mounts: Array<{ source: string; destination: string; rw: boolean }>;
        readonly logs: string;
      }
    >();
    let probeCounter = 0;
    const probeEnvMap = (env: string[] | undefined): Record<string, string> => {
      const map: Record<string, string> = {};
      for (const entry of env ?? []) {
        const index = entry.indexOf('=');
        if (index > 0) map[entry.slice(0, index)] = entry.slice(index + 1);
      }
      return map;
    };
    const probeObject = (id: string) => {
      const helper = probeContainers.get(id);
      if (helper === undefined) return null;
      return {
        start: jest.fn(async () => undefined),
        wait: jest.fn(async () => ({ StatusCode: 0 })),
        logs: jest.fn(async () => Buffer.from(helper.logs, 'utf8')),
        remove: jest.fn(async () => {
          probeContainers.delete(id);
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
            ExitCode: 0,
          },
        })),
      };
    };
    const dockerode = {
      ping: jest.fn().mockResolvedValue(true),
      info: jest.fn().mockResolvedValue({ MemTotal: 16 * 1024 ** 3, NCPU: 4 }),
      listContainers: jest.fn().mockResolvedValue([]),
      createContainer: jest.fn(async (spec: Record<string, unknown>) => {
        probeCounter += 1;
        const id = `probe-helper-${probeCounter}`;
        const env = probeEnvMap(spec.Env as string[] | undefined);
        const hostConfig = (spec.HostConfig ?? {}) as { Binds?: string[] };
        probeContainers.set(id, {
          image: String(spec.Image ?? ''),
          labels: { ...((spec.Labels ?? {}) as Record<string, string>) },
          mounts: (hostConfig.Binds ?? []).map((bind) => {
            const first = bind.indexOf(':');
            const last = bind.lastIndexOf(':');
            return {
              source: bind.slice(0, first),
              destination: bind.slice(first + 1, last),
              rw: bind.slice(last + 1) === 'rw',
            };
          }),
          logs: `${JSON.stringify({
            version: 1,
            status: 'OK',
            policy: env.FS_STORAGE_PROBE_POLICY,
            serverId: env.FS_STORAGE_PROBE_SERVER_ID,
            hostFreeBytes: 2 * 1024 * 1024 * 1024,
            hostFreeInodes: 4096,
            projectUsedBytes: 1024,
            projectUsedInodes: 4,
            loaderEntries: 1,
          })}\n`,
        });
        return { id };
      }),
      getContainer: jest.fn((id: string) => probeObject(id) ?? containerDouble),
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
    const admissionSpies = [jest.spyOn(db, 'execute'), jest.spyOn(db, 'transaction')];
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
      for (const spy of [
        ...dbSpies,
        ...admissionSpies,
        ...dockerSpies,
        fetchSpy,
        httpsSpy,
        dnsSpy,
        dnsPromiseSpy,
      ]) {
        spy.mockClear();
      }
    };
    resetSpies();
    return {
      app,
      snapshot,
      resetSpies,
      expectDbAndDockerSilent: () => {
        for (const spy of [...dbSpies, ...dockerSpies]) expect(spy).not.toHaveBeenCalled();
      },
      expectAdmissionSilent: () => {
        // The authenticated request still resolves its access token in the JWT
        // guard (a users select); admission itself must run no transaction or
        // statement and no Docker call.
        for (const spy of [...admissionSpies, ...dockerSpies]) {
          expect(spy).not.toHaveBeenCalled();
        }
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
    attestedAt: new Date(Date.now() - 3_600_000).toISOString(),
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

  const issueRefreshCookie = async (
    jwt: JwtService,
    userId: string,
  ): Promise<{ readonly cookie: string; readonly jti: string }> => {
    const jti = crypto.randomBytes(32).toString('base64url');
    const token = await jwt.signAsync({ sub: userId, type: 'refresh', jti }, { expiresIn: '7d' });
    return { cookie: token, jti };
  };

  const signCookie = async (
    jwt: JwtService,
    userId: string,
    username: string,
    refreshToken: string,
  ): Promise<string> => {
    const access = await jwt.signAsync({ sub: userId, username, type: 'access' });
    return `access_token=${access}; refresh_token=${refreshToken}`;
  };

  const basePath = (): string => `/api/servers/${fixture.serverId}/extensions`;
  const operationsPath = (): string => `${basePath()}/operations`;

  const validBody = () => ({
    action: 'install',
    packageId: fixture.p1PackageId,
    releaseId: fixture.p1ReleaseId,
    confirm: true,
  });

  const postOperation = async (
    app: INestApplication,
    options: {
      readonly cookie?: string;
      readonly idempotencyKey?: string;
      readonly ifMatch?: string;
      readonly body?: unknown;
      readonly path?: string;
    } = {},
  ) => {
    let req = request(app.getHttpServer())
      .post(options.path ?? operationsPath())
      .set('Cookie', options.cookie ?? fixture.adminCookie)
      .set('X-Forwarded-For', nextIp());
    req = req.set('Idempotency-Key', options.idempotencyKey ?? uuid());
    if (options.ifMatch !== undefined) req = req.set('If-Match', options.ifMatch);
    return req.send(options.body ?? validBody());
  };

  const currentRevision = async (): Promise<string> => {
    const response = await request(writesOnApp.app.getHttpServer())
      .get(basePath())
      .set('Cookie', fixture.adminCookie)
      .set('X-Forwarded-For', nextIp());
    expect(response.status).toBe(200);
    return String(response.body.inventoryRevision);
  };

  // Revision served by one specific app instance (per-root catalog fixtures).
  const revisionFor = async (instance: BuiltApp): Promise<string> => {
    const response = await request(instance.app.getHttpServer())
      .get(basePath())
      .set('Cookie', fixture.adminCookie)
      .set('X-Forwarded-For', nextIp());
    expect(response.status).toBe(200);
    return String(response.body.inventoryRevision);
  };

  const worker = (): ExtensionsWorkerService => writesOnApp.app.get(ExtensionsWorkerService);
  const catalogWorker = (): ExtensionsWorkerService => catalogApp.app.get(ExtensionsWorkerService);
  const drainState = (): ExtensionsDrainState => writesOnApp.app.get(ExtensionsDrainState);

  const admit = async (options: Parameters<typeof postOperation>[1] = {}): Promise<string> => {
    const revision = await currentRevision();
    // Keep the per-user write budget out of these lifecycle assertions; the
    // budget itself is covered by the admission suite.
    writesOnApp.app.get(ExtensionsReadBudget).reset();
    const response = await postOperation(writesOnApp.app, {
      ifMatch: `"${revision}"`,
      ...options,
    });
    if (response.status !== 202) {
      throw new Error(`admit failed: ${response.status} ${JSON.stringify(response.body)}`);
    }
    expect(response.status).toBe(202);
    return String(response.body.operationId);
  };

  const claim = async (
    instance: ExtensionsWorkerService,
    operationId: string,
  ): Promise<ExtensionWorkerLease> => {
    const claimed = await instance.claim(operationId);
    if (!claimed.ok) throw new Error(`claim refused: ${claimed.refusal}`);
    return claimed.lease;
  };

  const advanceTo = async (
    instance: ExtensionsWorkerService,
    lease: ExtensionWorkerLease,
    targets: readonly ('STAGED' | 'PUBLISH_INTENT')[],
  ): Promise<ExtensionWorkerLease> => {
    let current = lease;
    for (const target of targets) {
      const moved = await instance.advance(current, target);
      if (!moved.ok) throw new Error(`advance refused: ${moved.refusal}`);
      current = moved.nextLease;
    }
    return current;
  };

  const expireLease = async (operationId: string): Promise<void> => {
    await ownerSql`
      UPDATE server_extension_operations
      SET deadline_at = clock_timestamp() - interval '1 second'
      WHERE id = ${operationId}
    `;
  };

  const auditRows = (operationId: string) =>
    ownerSql<
      {
        action: string;
        outcome: string;
        from_state: string | null;
        to_state: string | null;
        reason: string | null;
      }[]
    >`
      SELECT action, outcome, metadata->>'from' AS from_state,
             metadata->>'to' AS to_state, metadata->>'reason' AS reason
      FROM audit_log
      WHERE target_id = ${operationId}
      ORDER BY seq
    `;

  const eventRows = (operationId: string) =>
    ownerSql<
      { type: string; from_state: string | null; to_state: string | null; reason: string | null }[]
    >`
      SELECT type, payload->>'from' AS from_state, payload->>'to' AS to_state,
             payload->>'reason' AS reason
      FROM system_events
      WHERE target_id = ${operationId}
      ORDER BY seq
    `;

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
    const databaseName = `ext_gate_bw_${suffix}`;
    const ownerRole = `ext_bw_owner_${suffix}`;
    const appRole = `ext_bw_app_${suffix}`;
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

    const serverId = uuid();
    const secondServerId = uuid();
    const privateServerId = uuid();
    const adminId = uuid();
    const admin2Id = uuid();
    const enrollmentId = uuid();
    const secondEnrollmentId = uuid();
    const p1PackageId = uuid();
    const p1ReleaseId = uuid();
    const p2PackageId = uuid();
    const p2ReleaseId = uuid();
    const p2bReleaseId = uuid();
    const basePort = 32000 + Math.floor(Math.random() * 500);
    await ownerSql`
      INSERT INTO users (id, email, username, password_hash, role, status, must_change_password)
      VALUES
        (${adminId}, ${`ext-bw-admin-${suffix}@example.com`}, ${`ext-bw-admin-${suffix}`}, 'not-used', 'ADMIN', 'ACTIVE', false),
        (${admin2Id}, ${`ext-bw-admin2-${suffix}@example.com`}, ${`ext-bw-admin2-${suffix}`}, 'not-used', 'ADMIN', 'ACTIVE', false)
    `;
    await ownerSql`
      INSERT INTO servers (id, name, provider, version, port, container_id, status, owner_id, access_type, online_mode)
      VALUES
        (${serverId}, ${`ext-bw-paper-${suffix}`}, 'PAPER', '1.21.1', ${basePort}, ${CONTAINER_ID}, 'STOPPED', ${adminId}, 'OPEN', true),
        (${secondServerId}, ${`ext-bw-paper2-${suffix}`}, 'PAPER', '1.21.1', ${basePort + 1}, ${SECOND_CONTAINER_ID}, 'STOPPED', ${adminId}, 'OPEN', true),
        (${privateServerId}, ${`ext-bw-private-${suffix}`}, 'PAPER', '1.21.1', ${basePort + 2}, ${PRIVATE_CONTAINER_ID}, 'STOPPED', ${adminId}, 'PRIVATE', true)
    `;
    await ownerSql`
      INSERT INTO server_extension_enrollments (server_id, enrollment_id, profile, binding_generation, recovery_hold)
      VALUES
        (${serverId}, ${enrollmentId}, 'paper', 'gen-1', false),
        (${secondServerId}, ${secondEnrollmentId}, 'paper', 'gen-1', false)
    `;
    await ownerSql`
      INSERT INTO server_extension_sets (server_id, revision, last_finalized_at)
      VALUES (${serverId}, ${sha('set-revision-main')}, now()), (${secondServerId}, ${sha('set-revision-second')}, now())
    `;
    await ownerSql`
      INSERT INTO server_extensions (
        server_id, package_id, release_id, digest, size_bytes, state, live_leaf
      ) VALUES (
        ${serverId}, ${p2PackageId}, ${p2ReleaseId}, ${sha(`${p2ReleaseId}-bytes`)}, 1024, 'disabled',
        ${`mp-${p2PackageId}.jar`}
      )
    `;
    const catalog = {
      version: 1,
      releases: [
        releaseFor(p1PackageId, p1ReleaseId, [serverId, secondServerId], 'plugin-p1', '1.0.0'),
        releaseFor(p2PackageId, p2ReleaseId, [serverId], 'plugin-p2', '1.0.0'),
        releaseFor(p2PackageId, p2bReleaseId, [serverId], 'plugin-p2b', '1.1.0'),
      ],
    };
    const catalogJson = JSON.stringify(catalog);
    const fixtureParent = await fsp.mkdtemp(path.join(os.tmpdir(), 'extensions-gate-bw-'));
    custodyStateRoot = path.join(fixtureParent, 'state');
    custodyInboxRoot = path.join(fixtureParent, 'inbox');
    backupPathHost = path.join(fixtureParent, 'backups');
    await fsp.mkdir(custodyStateRoot, { mode: 0o700 });
    await fsp.chmod(custodyStateRoot, 0o700);
    await fsp.mkdir(custodyInboxRoot, { mode: 0o711 });
    await fsp.chmod(custodyInboxRoot, 0o711);
    await fsp.mkdir(backupPathHost, { mode: 0o755 });
    await fsp.chmod(backupPathHost, 0o755);
    const rootFor = async (name: string): Promise<string> => {
      const root = path.join(fixtureParent, name);
      await fsp.mkdir(root, { mode: 0o750 });
      await fsp.chmod(root, 0o750);
      await fsp.mkdir(path.join(root, 'enrollments'), { mode: 0o750 });
      await fsp.chmod(path.join(root, 'enrollments'), 0o750);
      await writeControlFile(root, 'deployment.json', {
        version: 1,
        installationId: INSTALLATION_ID,
      });
      await writeControlFile(root, 'catalog.json', catalog);
      await writeControlFile(
        root,
        `enrollments/${serverId}.json`,
        hostRecord(serverId, enrollmentId, CONTAINER_ID),
      );
      await writeControlFile(
        root,
        `enrollments/${secondServerId}.json`,
        hostRecord(secondServerId, secondEnrollmentId, SECOND_CONTAINER_ID),
      );
      return root;
    };
    const controlRoot = await rootFor('control');
    const controlRoot2 = await rootFor('control2');
    chownRoot(controlRoot);
    chownRoot(controlRoot2);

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
    const catalogSnapshot: ExtensionsBootSnapshot = {
      enabled: true,
      writesRequested: true,
      writesEnabled: true,
      controlDir: controlRoot2,
      warnings: [],
    };
    offApp = await buildApp(offSnapshot);
    writesOffApp = await buildApp(writesOffSnapshot);
    writesOnApp = await buildApp(writesOnSnapshot);
    catalogApp = await buildApp(catalogSnapshot);

    const jwt = writesOnApp.app.get(JwtService);
    const makeRefresh = async (id: string, userIdValue: string) => {
      const issued = await issueRefreshCookie(jwt, userIdValue);
      await ownerSql`
        INSERT INTO refresh_tokens (id, token_id_hash, user_id, expires_at)
        VALUES (${id}, ${sha(issued.jti)}, ${userIdValue}, now() + interval '7 days')
      `;
      return issued.cookie;
    };
    const adminRefreshRowId = uuid();
    const admin2RefreshRowId = uuid();
    const adminRefresh = await makeRefresh(adminRefreshRowId, adminId);
    const admin2Refresh = await makeRefresh(admin2RefreshRowId, admin2Id);
    fixture = {
      serverId,
      secondServerId,
      privateServerId,
      adminId,
      admin2Id,
      enrollmentId,
      secondEnrollmentId,
      p1PackageId,
      p1ReleaseId,
      p2PackageId,
      p2ReleaseId,
      p2bReleaseId,
      controlRoot,
      controlRoot2,
      fixtureParent,
      catalogSha: sha(catalogJson),
      adminCookie: await signCookie(jwt, adminId, `ext-bw-admin-${suffix}`, adminRefresh),
      admin2Cookie: await signCookie(jwt, admin2Id, `ext-bw-admin2-${suffix}`, admin2Refresh),
      adminRefreshRowId,
      admin2RefreshRowId,
      databaseName,
      ownerRole,
      appRole,
    };
  });

  beforeEach(async () => {
    if (ownerSql !== undefined) await ownerSql`DELETE FROM server_extension_operations`;
    if (fixture !== undefined) setDefaultContainerInspect(fixture.serverId);
    containerInspectValue = DEFAULT_CONTAINER_INSPECT;
    for (const built of [writesOnApp, writesOffApp, catalogApp]) {
      if (built === undefined) continue;
      built.app.get(ExtensionsReadBudget).reset();
      built.resetSpies();
    }
    if (offApp !== undefined) offApp.resetSpies();
    if (writesOnApp !== undefined) writesOnApp.app.get(ExtensionsDrainState).resume();
    if (fixture === undefined) return;
    await ownerSql`
      UPDATE servers SET status = 'STOPPED' WHERE id IN (${fixture.serverId}, ${fixture.secondServerId})
    `;
    await ownerSql`
      UPDATE servers SET container_id = ${CONTAINER_ID} WHERE id = ${fixture.serverId}
    `;
    await ownerSql`
      UPDATE servers SET container_id = ${SECOND_CONTAINER_ID} WHERE id = ${fixture.secondServerId}
    `;
    await ownerSql`
      UPDATE server_extension_enrollments SET recovery_hold = false
      WHERE server_id IN (${fixture.serverId}, ${fixture.secondServerId})
    `;
    await ownerSql`
      UPDATE users SET role = 'ADMIN', status = 'ACTIVE'
      WHERE id IN (${fixture.adminId}, ${fixture.admin2Id})
    `;
  });

  afterAll(async () => {
    for (const built of [offApp, writesOffApp, writesOnApp, catalogApp]) {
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

  interface D8VerifyOptions {
    readonly runEvidence?: ContainerRunEvidence;
    readonly pairRefusal?: string;
    readonly custodyRefusal?: string;
  }

  interface D8VerifySpies {
    readonly createRestoreContainer: jest.SpyInstance;
    readonly inspectContainerRunEvidence: jest.SpyInstance;
    readonly removeContainer: jest.SpyInstance;
    readonly specs: RestoreContainerSpec[];
    readonly setOptions: (options: D8VerifyOptions) => void;
    readonly restore: () => void;
  }

  const stoppedRunEvidence = (
    serverId: string,
    containerId: string,
    offsets: { readonly startedMs?: number; readonly finishedMs?: number } = {},
  ): ContainerRunEvidence => ({
    id: containerId,
    managedLabel: 'true',
    serverIdLabel: serverId,
    status: 'exited',
    running: false,
    paused: false,
    restarting: false,
    dead: false,
    pid: 0,
    restartPolicyName: 'no',
    startedAt: new Date(Date.now() - (offsets.startedMs ?? 120_000)).toISOString(),
    finishedAt: new Date(Date.now() - (offsets.finishedMs ?? 90_000)).toISOString(),
  });

  const seedD8Backup = async (
    serverId: string,
    containerId: string,
    offsets: {
      readonly createdAtMs: number;
      readonly startedAtMs: number;
      readonly finishedAtMs: number;
    },
  ): Promise<string> => {
    const id = uuid();
    const createdAt = new Date(Date.now() - offsets.createdAtMs).toISOString();
    const startedAt = new Date(Date.now() - offsets.startedAtMs).toISOString();
    const finishedAt = new Date(Date.now() - offsets.finishedAtMs).toISOString();
    await ownerSql`
      INSERT INTO server_backups (
        id, server_id, actor_id, idempotency_key, container_id_at_claim,
        minecraft_version_at_claim, archive_budget_bytes, status, deadline_at,
        created_at, started_at, finished_at, updated_at, archive_bytes, source_bytes,
        largest_file_bytes, entry_count, archive_sha256, manifest_sha256
      ) VALUES (
        ${id}, ${serverId}, ${fixture.adminId}, ${uuid()}, ${containerId},
        '1.21.1', 20000000000, 'SUCCEEDED', ${finishedAt},
        ${createdAt}, ${startedAt}, ${finishedAt}, ${finishedAt}, 2048, 4096,
        1024, 3, ${'c'.repeat(64)}, ${'d'.repeat(64)}
      )
    `;
    return id;
  };

  const installD8VerifyDoubles = (
    built: BuiltApp,
    initial: D8VerifyOptions = {},
  ): D8VerifySpies => {
    let options: D8VerifyOptions = initial;
    const docker = built.app.get(DockerService);
    const specsById = new Map<string, RestoreContainerSpec>();
    const specs: RestoreContainerSpec[] = [];
    let counter = 0;
    const exitedIds = new Set<string>();
    const createSpy = jest
      .spyOn(docker, 'createRestoreContainer')
      .mockImplementation(async (spec: RestoreContainerSpec) => {
        counter += 1;
        const id = `d8-helper-${counter}`;
        specsById.set(id, spec);
        specs.push(spec);
        return id;
      });
    const startSpy = jest.spyOn(docker, 'startContainer').mockResolvedValue(undefined);
    const waitSpy = jest
      .spyOn(docker, 'waitRestoreContainer')
      .mockImplementation(async (id: string) => {
        exitedIds.add(id);
        const spec = specsById.get(id);
        const refusal =
          spec?.cmd[0] === 'verify-pair'
            ? options.pairRefusal
            : spec?.cmd[0] === 'storage-probe'
              ? undefined
              : options.custodyRefusal;
        return { exitCode: refusal !== undefined ? 1 : 0 };
      });
    const inspectRestoreSpy = jest
      .spyOn(docker, 'inspectRestoreContainer')
      .mockImplementation(async (id: string): Promise<RestoreContainerInspect> => {
        const spec = specsById.get(id);
        if (spec === undefined) throw new Error('unknown helper');
        return {
          id,
          image: spec.image,
          labels: { ...spec.labels },
          env: { ...spec.env },
          mounts: spec.binds.map((bind) => {
            const first = bind.indexOf(':');
            const last = bind.lastIndexOf(':');
            return {
              source: bind.slice(0, first),
              destination: bind.slice(first + 1, last),
              rw: bind.slice(last + 1) === 'rw',
            };
          }),
          running: false,
          status: exitedIds.has(id) ? 'exited' : 'created',
          startedAt: '2026-01-01T00:00:00.000000000Z',
          pid: 0,
          exitCode: 0,
        };
      });
    const logsSpy = jest
      .spyOn(docker, 'readRestoreContainerLogs')
      .mockImplementation(async (id: string) => {
        const spec = specsById.get(id);
        if (spec === undefined) throw new Error('unknown helper');
        const env = spec.env;
        if (spec.cmd[0] === 'storage-probe') {
          return JSON.stringify({
            version: 1,
            status: 'OK',
            policy: env.FS_STORAGE_PROBE_POLICY,
            serverId: env.FS_STORAGE_PROBE_SERVER_ID,
            hostFreeBytes: 2 * 1024 * 1024 * 1024,
            hostFreeInodes: 4096,
            projectUsedBytes: 1024,
            projectUsedInodes: 4,
            loaderEntries: 1,
          });
        }
        if (spec.cmd[0] === 'verify-pair') {
          if (options.pairRefusal !== undefined) {
            return JSON.stringify({ version: 1, status: 'REFUSED', reason: options.pairRefusal });
          }
          return JSON.stringify({
            version: 1,
            status: 'OK',
            policy: env.FS_VERIFY_POLICY,
            serverId: env.FS_VERIFY_SERVER_ID,
            backupId: env.FS_VERIFY_BACKUP_ID,
            enrollmentId: env.FS_VERIFY_ENROLLMENT_ID,
            operationId: env.FS_VERIFY_OPERATION_ID,
            archiveBytes: Number(env.FS_VERIFY_ARCHIVE_BYTES),
            sourceBytes: Number(env.FS_VERIFY_SOURCE_BYTES),
            largestFileBytes: Number(env.FS_VERIFY_LARGEST_FILE_BYTES),
            entries: Number(env.FS_VERIFY_ENTRIES),
            archiveDevice: '10',
            archiveInode: '11',
            manifestDevice: '10',
            manifestInode: '12',
          });
        }
        if (options.custodyRefusal !== undefined) {
          return JSON.stringify({ version: 1, status: 'REFUSED', reason: options.custodyRefusal });
        }
        return JSON.stringify({
          version: 1,
          status: 'OK',
          verb: 'verify',
          policy: env.FS_CUSTODY_POLICY,
          serverId: env.FS_CUSTODY_SERVER_ID,
          enrollmentId: env.FS_CUSTODY_ENROLLMENT_ID,
          operationId: env.FS_CUSTODY_OPERATION_ID,
          packageId: env.FS_CUSTODY_PACKAGE_ID,
          sha256: env.FS_CUSTODY_SHA256,
          bytes: Number(env.FS_CUSTODY_BYTES),
          inode: '21',
          device: '20',
          store: 'verified',
        });
      });
    const removeSpy = jest.spyOn(docker, 'removeContainer').mockResolvedValue(undefined);
    const runSpy = jest
      .spyOn(docker, 'inspectContainerRunEvidence')
      .mockImplementation(
        async () => options.runEvidence ?? stoppedRunEvidence(fixture.serverId, CONTAINER_ID),
      );
    return {
      createRestoreContainer: createSpy,
      inspectContainerRunEvidence: runSpy,
      removeContainer: removeSpy,
      specs,
      setOptions: (next) => {
        options = next;
      },
      restore: () => {
        createSpy.mockRestore();
        startSpy.mockRestore();
        waitSpy.mockRestore();
        inspectRestoreSpy.mockRestore();
        logsSpy.mockRestore();
        removeSpy.mockRestore();
        runSpy.mockRestore();
      },
    };
  };

  it('keeps flag-off uniform 404, zero worker DB work and unchanged capability/Swagger surface', async () => {
    const revision = await currentRevision();
    const offResponse = await postOperation(offApp.app, {
      ifMatch: `"${revision}"`,
    });
    expect(offResponse.status).toBe(404);
    expect(offResponse.text ?? '').toBe('');
    expect(offResponse.headers['cache-control']).toBe('no-store, private');
    offApp.expectDbAndDockerSilent();
    offApp.expectNoNetwork();

    const writesOffResponse = await postOperation(writesOffApp.app, {
      ifMatch: `"${revision}"`,
    });
    expect(writesOffResponse.status).toBe(404);
    expect(writesOffResponse.text ?? '').toBe('');
    writesOffApp.expectDbAndDockerSilent();
    writesOffApp.expectNoNetwork();

    const fallingBack = writesOffApp.app.get(ExtensionsWorkerService);
    expect(await fallingBack.claim(uuid())).toEqual({ ok: false, refusal: 'WRITES_DISABLED' });
    expect(
      await fallingBack.recheckDispatch({
        operationId: uuid(),
        serverId: fixture.serverId,
        actorId: fixture.adminId,
        state: 'ADMITTED',
        incarnation: 'a'.repeat(64),
        attempts: 1,
        expiresAt: null,
      }),
    ).toEqual({ ok: false, refusal: 'WRITES_DISABLED' });
    expect(await fallingBack.runWatchdog()).toEqual({ examined: 0, failed: 0, ambiguous: 0 });
    writesOffApp.expectDbAndDockerSilent();
    writesOffApp.expectNoNetwork();

    const inspector = writesOffApp.app.get(ExtensionsInspectorService);
    const inspectorOperationId = uuid();
    const inspectorPackageId = uuid();
    const inspectorSha = 'c'.repeat(64);
    expect(
      await inspector.inspectSealedSlot({
        target: {
          serverId: fixture.serverId,
          operationId: inspectorOperationId,
          packageId: inspectorPackageId,
          profile: SUPPORTED_EXTENSION_PROFILES.paper,
          slotPath: `/var/lib/minepanel/extensions-v1/state/${fixture.serverId}/packages/${inspectorPackageId}/${inspectorSha}.jar`,
          slotBytes: 1024,
          slotSha256: inspectorSha,
        },
        expectation: {
          version: '1.0.0',
          loaderIds: ['ExamplePlugin'],
          requires: [],
          conflicts: [],
        },
      }),
    ).toEqual({ ok: false, refusal: 'WRITES_DISABLED' });
    writesOffApp.expectDbAndDockerSilent();
    writesOffApp.expectNoNetwork();

    const info = await request(writesOffApp.app.getHttpServer()).get('/api/info').expect(200);
    expect(info.body.capabilities.servers.extensions).toEqual({
      version: 1,
      manage: true,
      writes: false,
    });

    const writesDoc = await request(writesOnApp.app.getHttpServer()).get('/docs-json').expect(200);
    const extensionPaths = Object.keys(writesDoc.body.paths)
      .filter((key) => key.includes('/extensions'))
      .sort();
    expect(extensionPaths).toEqual([
      '/api/servers/{id}/extensions',
      '/api/servers/{id}/extensions/operations',
      '/api/servers/{id}/extensions/operations/{operationId}',
    ]);
    const offDoc = await request(writesOffApp.app.getHttpServer()).get('/docs-json').expect(200);
    const offExtensionPaths = Object.keys(offDoc.body.paths)
      .filter((key) => key.includes('/extensions'))
      .sort();
    expect(offExtensionPaths).toEqual([
      '/api/servers/{id}/extensions',
      '/api/servers/{id}/extensions/operations/{operationId}',
    ]);
    const masterOffDoc = await request(offApp.app.getHttpServer()).get('/docs-json').expect(200);
    expect(
      Object.keys(masterOffDoc.body.paths).filter((key) => key.includes('/extensions')),
    ).toEqual([]);
  });

  it('progresses ADMITTED -> STAGED -> PUBLISH_INTENT -> SUCCEEDED with audit and event per transition in the same transaction', async () => {
    const operationId = await admit();
    const instance = worker();
    let lease = await claim(instance, operationId);
    expect(lease.attempts).toBe(1);
    expect(lease.incarnation).toMatch(/^[0-9a-f]{64}$/u);

    const staged = await instance.advance(lease, 'STAGED');
    expect(staged).toMatchObject({ ok: true, from: 'ADMITTED', to: 'STAGED', attempts: 1 });
    if (!staged.ok) throw new Error('stage failed');
    lease = staged.nextLease;

    const intent = await instance.advance(lease, 'PUBLISH_INTENT');
    expect(intent).toMatchObject({ ok: true, from: 'STAGED', to: 'PUBLISH_INTENT' });
    if (!intent.ok) throw new Error('intent failed');
    lease = intent.nextLease;

    const recheck = await instance.recheckDispatch(lease);
    expect(recheck.ok).toBe(true);
    if (recheck.ok) {
      expect(recheck.evidence.operationId).toBe(operationId);
      expect(recheck.evidence.catalogSha256).toBe(fixture.catalogSha);
      expect(recheck.evidence.inventoryRevision).toMatch(/^[0-9a-f]{64}$/u);
    }

    const done = await instance.advance(lease, 'SUCCEEDED');
    expect(done).toMatchObject({ ok: true, from: 'PUBLISH_INTENT', to: 'SUCCEEDED' });
    if (!done.ok) throw new Error('complete failed');
    lease = done.nextLease;

    const rows = await ownerSql<
      {
        state: string;
        reason: string | null;
        attempts: number;
        incarnation: string;
        finished_at: Date | null;
      }[]
    >`
      SELECT state, reason, attempts, incarnation, finished_at
      FROM server_extension_operations WHERE id = ${operationId}
    `;
    expect(rows[0]?.state).toBe('SUCCEEDED');
    expect(rows[0]?.reason).toBeNull();
    expect(rows[0]?.attempts).toBe(1);
    expect(rows[0]?.incarnation).toBe(lease.incarnation);
    expect(rows[0]?.finished_at).not.toBeNull();

    const audits = await auditRows(operationId);
    expect(audits).toEqual([
      {
        action: 'server.extension.intent',
        outcome: 'SUCCESS',
        from_state: null,
        to_state: null,
        reason: null,
      },
      {
        action: 'server.extension.result',
        outcome: 'SUCCESS',
        from_state: 'ADMITTED',
        to_state: 'STAGED',
        reason: null,
      },
      {
        action: 'server.extension.result',
        outcome: 'SUCCESS',
        from_state: 'STAGED',
        to_state: 'PUBLISH_INTENT',
        reason: null,
      },
      {
        action: 'server.extension.result',
        outcome: 'SUCCESS',
        from_state: 'PUBLISH_INTENT',
        to_state: 'SUCCEEDED',
        reason: null,
      },
    ]);
    const events = await eventRows(operationId);
    expect(events).toEqual([
      {
        type: 'server.extension.operation.changed',
        from_state: 'NONE',
        to_state: 'ADMITTED',
        reason: null,
      },
      {
        type: 'server.extension.operation.changed',
        from_state: 'ADMITTED',
        to_state: 'STAGED',
        reason: null,
      },
      {
        type: 'server.extension.operation.changed',
        from_state: 'STAGED',
        to_state: 'PUBLISH_INTENT',
        reason: null,
      },
      {
        type: 'server.extension.operation.changed',
        from_state: 'PUBLISH_INTENT',
        to_state: 'SUCCEEDED',
        reason: null,
      },
    ]);

    const view = await request(writesOnApp.app.getHttpServer())
      .get(`${operationsPath()}/${operationId}`)
      .set('Cookie', fixture.adminCookie)
      .set('X-Forwarded-For', nextIp());
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ operationId, state: 'SUCCEEDED', reason: null });
    expect(view.body.finishedAt).toEqual(expect.any(String));

    // Terminal immutability: no CAS can move a terminal row or add audit rows.
    expect(await instance.advance(lease, 'STAGED')).toEqual({
      ok: false,
      refusal: 'INVALID_TRANSITION',
    });
    expect(await instance.failPreEffect(lease, 'CATALOG_STALE')).toEqual({
      ok: false,
      refusal: 'INVALID_TRANSITION',
    });
    expect(await instance.claim(operationId)).toEqual({ ok: false, refusal: 'OPERATION_STALE' });
    const afterTerminal = await ownerSql<{ state: string; reason: string | null }[]>`
      SELECT state, reason FROM server_extension_operations WHERE id = ${operationId}
    `;
    expect(afterTerminal[0]).toEqual({ state: 'SUCCEEDED', reason: null });
    expect(await auditRows(operationId)).toHaveLength(4);
    expect(await eventRows(operationId)).toHaveLength(4);
  });

  it('serializes concurrent claims and advances so only one attempt wins and audit is not duplicated', async () => {
    const operationId = await admit();
    const instance = worker();
    const claims = await Promise.all([instance.claim(operationId), instance.claim(operationId)]);
    const winners = claims.filter((claimResult) => claimResult.ok);
    expect(winners).toHaveLength(1);
    const loser = claims.find((claimResult) => !claimResult.ok);
    expect(loser).toEqual({ ok: false, refusal: 'LEASE_ACTIVE' });
    if (winners.length !== 1 || !winners[0].ok) throw new Error('no claim winner');
    const lease = winners[0].lease;
    const attemptsAfterRace = await ownerSql<{ attempts: number }[]>`
      SELECT attempts FROM server_extension_operations WHERE id = ${operationId}
    `;
    expect(attemptsAfterRace[0]?.attempts).toBe(1);

    const moves = await Promise.all([
      instance.advance(lease, 'STAGED'),
      instance.advance(lease, 'STAGED'),
    ]);
    expect(moves.filter((move) => move.ok)).toHaveLength(1);
    const moveLoser = moves.find((move) => !move.ok);
    expect(moveLoser).toEqual({ ok: false, refusal: 'OPERATION_STALE' });
    const stagedAudits = (await auditRows(operationId)).filter((row) => row.to_state === 'STAGED');
    expect(stagedAudits).toHaveLength(1);
    const stagedEvents = (await eventRows(operationId)).filter((row) => row.to_state === 'STAGED');
    expect(stagedEvents).toHaveLength(1);

    // Wrong expected attempts and wrong expected state refuse without writing audit.
    expect(
      await instance.advance({ ...lease, state: 'STAGED', attempts: 0 }, 'PUBLISH_INTENT'),
    ).toEqual({
      ok: false,
      refusal: 'OPERATION_STALE',
    });
    expect(await instance.advance(lease, 'PUBLISH_INTENT')).toEqual({
      ok: false,
      refusal: 'OPERATION_STALE',
    });
    expect(
      (await auditRows(operationId)).filter((row) => row.to_state === 'PUBLISH_INTENT'),
    ).toHaveLength(0);
    const state = await ownerSql<{ state: string }[]>`
      SELECT state FROM server_extension_operations WHERE id = ${operationId}
    `;
    expect(state[0]?.state).toBe('STAGED');
  });

  it('refuses expired leases, runs the watchdog (pre-intent FAILED, post-intent AMBIGUOUS) and bounds attempts', async () => {
    const instance = worker();
    const firstId = await admit();
    let firstLease = await claim(instance, firstId);
    firstLease = await advanceTo(instance, firstLease, ['STAGED']);
    await expireLease(firstId);
    expect(await instance.advance(firstLease, 'PUBLISH_INTENT')).toEqual({
      ok: false,
      refusal: 'LEASE_EXPIRED',
    });
    expect(await instance.recheckDispatch(firstLease)).toEqual({
      ok: false,
      refusal: 'LEASE_EXPIRED',
    });
    expect(await instance.failPreEffect(firstLease, 'LEASE_EXPIRED')).toEqual({
      ok: false,
      refusal: 'LEASE_EXPIRED',
    });
    expect(await instance.runWatchdog()).toEqual({ examined: 1, failed: 1, ambiguous: 0 });
    const firstRows = await ownerSql<
      { state: string; reason: string | null; finished_at: Date | null }[]
    >`
      SELECT state, reason, finished_at FROM server_extension_operations WHERE id = ${firstId}
    `;
    expect(firstRows[0]?.state).toBe('FAILED');
    expect(firstRows[0]?.reason).toBe('LEASE_EXPIRED');
    expect(firstRows[0]?.finished_at).not.toBeNull();
    const firstAudits = await auditRows(firstId);
    expect(firstAudits[firstAudits.length - 1]).toMatchObject({
      action: 'server.extension.result',
      outcome: 'FAILURE',
      from_state: 'STAGED',
      to_state: 'FAILED',
      reason: 'LEASE_EXPIRED',
    });
    const firstEvents = await eventRows(firstId);
    expect(firstEvents[firstEvents.length - 1]).toMatchObject({
      to_state: 'FAILED',
      reason: 'LEASE_EXPIRED',
    });

    const secondId = await admit();
    let secondLease = await claim(instance, secondId);
    secondLease = await advanceTo(instance, secondLease, ['STAGED', 'PUBLISH_INTENT']);
    await expireLease(secondId);
    expect(await instance.runWatchdog()).toEqual({ examined: 1, failed: 0, ambiguous: 1 });
    const secondRows = await ownerSql<
      { state: string; reason: string | null; finished_at: Date | null }[]
    >`
      SELECT state, reason, finished_at FROM server_extension_operations WHERE id = ${secondId}
    `;
    expect(secondRows[0]?.state).toBe('AMBIGUOUS');
    expect(secondRows[0]?.reason).toBe('LEASE_EXPIRED');
    expect(secondRows[0]?.finished_at).toBeNull();
    const secondAudits = await auditRows(secondId);
    expect(secondAudits[secondAudits.length - 1]).toMatchObject({
      outcome: 'FAILURE',
      to_state: 'AMBIGUOUS',
      reason: 'LEASE_EXPIRED',
    });
    expect(await instance.runWatchdog()).toEqual({ examined: 0, failed: 0, ambiguous: 0 });
    expect(await auditRows(secondId)).toHaveLength(secondAudits.length);
    await ownerSql`DELETE FROM server_extension_operations WHERE id = ${secondId}`;

    const thirdId = await admit();
    for (let attempt = 1; attempt <= EXTENSIONS_MAX_OPERATION_ATTEMPTS; attempt += 1) {
      const claimed = await instance.claim(thirdId);
      expect(claimed.ok).toBe(true);
      if (claimed.ok) expect(claimed.lease.attempts).toBe(attempt);
      await expireLease(thirdId);
    }
    expect(await instance.claim(thirdId)).toEqual({ ok: false, refusal: 'ATTEMPTS_EXHAUSTED' });
    const thirdRows = await ownerSql<{ state: string; attempts: number }[]>`
      SELECT state, attempts FROM server_extension_operations WHERE id = ${thirdId}
    `;
    expect(thirdRows[0]).toEqual({
      state: 'ADMITTED',
      attempts: EXTENSIONS_MAX_OPERATION_ATTEMPTS,
    });
    expect(await instance.runWatchdog()).toEqual({ examined: 1, failed: 1, ambiguous: 0 });
    const thirdFinal = await ownerSql<{ state: string; reason: string }[]>`
      SELECT state, reason FROM server_extension_operations WHERE id = ${thirdId}
    `;
    expect(thirdFinal[0]).toEqual({ state: 'FAILED', reason: 'LEASE_EXPIRED' });
  });

  it('records a post-202 custody refusal as committed FAILED with audit/event and frees slots for a new admission', async () => {
    const instance = worker();
    const operationId = await admit();
    let lease = await claim(instance, operationId);
    lease = await advanceTo(instance, lease, ['STAGED']);
    await ownerSql`
      UPDATE server_extension_enrollments SET recovery_hold = true WHERE server_id = ${fixture.serverId}
    `;
    const settled = await instance.settlePreEffectRefusal(lease);
    expect(settled).toEqual({
      refusal: 'HOST_CUSTODY',
      settled: true,
      state: 'FAILED',
      reason: 'HOST_CUSTODY',
    });
    const rows = await ownerSql<
      { state: string; reason: string | null; finished_at: Date | null }[]
    >`
      SELECT state, reason, finished_at FROM server_extension_operations WHERE id = ${operationId}
    `;
    expect(rows[0]?.state).toBe('FAILED');
    expect(rows[0]?.reason).toBe('HOST_CUSTODY');
    expect(rows[0]?.finished_at).not.toBeNull();
    const audits = await auditRows(operationId);
    expect(audits[audits.length - 1]).toEqual({
      action: 'server.extension.result',
      outcome: 'FAILURE',
      from_state: 'STAGED',
      to_state: 'FAILED',
      reason: 'HOST_CUSTODY',
    });
    const events = await eventRows(operationId);
    expect(events[events.length - 1]).toMatchObject({
      type: 'server.extension.operation.changed',
      from_state: 'STAGED',
      to_state: 'FAILED',
      reason: 'HOST_CUSTODY',
    });
    const ambiguous = await ownerSql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM server_extension_operations WHERE state = 'AMBIGUOUS'
    `;
    expect(ambiguous[0]?.count).toBe(0);

    // Second settlement with the same stale lease must not duplicate audit rows.
    expect(await instance.settlePreEffectRefusal(lease)).toEqual({
      refusal: 'OPERATION_STALE',
      settled: false,
      state: null,
      reason: null,
    });
    expect(await auditRows(operationId)).toHaveLength(audits.length);

    // The terminal row releases actor/target/worker-slot: a fresh admission succeeds.
    await ownerSql`
      UPDATE server_extension_enrollments SET recovery_hold = false WHERE server_id = ${fixture.serverId}
    `;
    const secondId = await admit({ cookie: fixture.adminCookie });
    expect(secondId).not.toBe(operationId);
    const count = await ownerSql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM server_extension_operations
      WHERE server_id = ${fixture.serverId}
    `;
    expect(count[0]?.count).toBe(2);
  });

  it('refuses dispatch for authority loss, target drift, busy target and resources, settling each pre-effect', async () => {
    const instance = worker();
    const scenarios: Array<{
      readonly refusal: string;
      readonly mutate: () => Promise<unknown>;
      readonly revert: () => Promise<unknown>;
    }> = [
      {
        refusal: 'AUTHORITY_LOST',
        mutate: () => ownerSql`UPDATE users SET role = 'USER' WHERE id = ${fixture.adminId}`,
        revert: () => ownerSql`UPDATE users SET role = 'ADMIN' WHERE id = ${fixture.adminId}`,
      },
      {
        refusal: 'TARGET_BUSY',
        mutate: () =>
          ownerSql`UPDATE servers SET status = 'RUNNING' WHERE id = ${fixture.serverId}`,
        revert: () =>
          ownerSql`UPDATE servers SET status = 'STOPPED' WHERE id = ${fixture.serverId}`,
      },
      {
        refusal: 'TARGET_CHANGED',
        mutate: () =>
          ownerSql`UPDATE servers SET container_id = ${ALT_CONTAINER_ID} WHERE id = ${fixture.serverId}`,
        revert: () =>
          ownerSql`UPDATE servers SET container_id = ${CONTAINER_ID} WHERE id = ${fixture.serverId}`,
      },
      {
        refusal: 'TARGET_BUSY',
        mutate: async () => {
          containerInspectValue = {
            ...DEFAULT_CONTAINER_INSPECT,
            State: {
              ...DEFAULT_CONTAINER_INSPECT.State,
              Status: 'running',
              Running: true,
              Pid: 4242,
              FinishedAt: '0001-01-01T00:00:00Z',
            },
          };
        },
        revert: async () => {
          containerInspectValue = DEFAULT_CONTAINER_INSPECT;
        },
      },
      {
        refusal: 'TARGET_BUSY',
        mutate: async () => {
          containerInspectValue = {
            ...DEFAULT_CONTAINER_INSPECT,
            HostConfig: { RestartPolicy: { Name: 'unless-stopped' } },
          };
        },
        revert: async () => {
          containerInspectValue = DEFAULT_CONTAINER_INSPECT;
        },
      },
      {
        refusal: 'HOST_CUSTODY',
        mutate: async () => {
          containerInspectValue = {
            ...DEFAULT_CONTAINER_INSPECT,
            Config: {
              ...DEFAULT_CONTAINER_INSPECT.Config,
              Labels: { 'minepanel.managed': 'true', 'minepanel.server-id': 'not-this-server' },
            },
          };
        },
        revert: async () => {
          containerInspectValue = DEFAULT_CONTAINER_INSPECT;
        },
      },
      {
        refusal: 'INSUFFICIENT_RESOURCES',
        mutate: async () => {
          await ownerSql`
            INSERT INTO server_extensions (
              server_id, package_id, release_id, digest, size_bytes, state, live_leaf
            )
            SELECT ${fixture.serverId}, v.id, gen_random_uuid(),
                   md5('extra-' || v.n) || md5('extra-b-' || v.n), 1024, 'disabled',
                   'mp-' || v.id::text || '.jar'
            FROM (SELECT gen_random_uuid() AS id, g AS n FROM generate_series(1, 24) AS g) AS v
          `;
        },
        revert: () => ownerSql`
          DELETE FROM server_extensions
          WHERE server_id = ${fixture.serverId} AND package_id <> ${fixture.p2PackageId}
        `,
      },
    ];
    for (const scenario of scenarios) {
      const operationId = await admit();
      let lease = await claim(instance, operationId);
      lease = await advanceTo(instance, lease, ['STAGED', 'PUBLISH_INTENT']);
      expect(await instance.recheckDispatch(lease)).toMatchObject({ ok: true });
      await scenario.mutate();
      try {
        expect(await instance.recheckDispatch(lease)).toEqual({
          ok: false,
          refusal: scenario.refusal,
        });
        const settled = await instance.settlePreEffectRefusal(lease);
        expect(settled).toEqual({
          refusal: scenario.refusal,
          settled: true,
          state: 'FAILED',
          reason: scenario.refusal,
        });
        const audits = await auditRows(operationId);
        expect(audits[audits.length - 1]).toEqual({
          action: 'server.extension.result',
          outcome: 'FAILURE',
          from_state: 'PUBLISH_INTENT',
          to_state: 'FAILED',
          reason: scenario.refusal,
        });
        const events = await eventRows(operationId);
        expect(events[events.length - 1]).toMatchObject({
          to_state: 'FAILED',
          reason: scenario.refusal,
        });
      } finally {
        await scenario.revert();
      }
    }
  });

  it('detects missing approval, catalog drift and missing catalog at dispatch and settles each with its reason', async () => {
    const instance = worker();
    const catalogInstance = catalogWorker();

    // Missing approval: a seeded operation whose release is not in the catalog.
    const unknownPackageId = uuid();
    const unknownReleaseId = uuid();
    const seededId = uuid();
    await ownerSql`
      INSERT INTO server_extension_operations (
        id, server_id, enrollment_id, actor_id, idempotency_key, action, package_id,
        release_id, state, refresh_row_id, intent_hash, catalog_revision, target_container_id,
        worker_slot_key, deadline_at, access_expires_at, created_at, updated_at
      ) VALUES (
        ${seededId}, ${fixture.secondServerId}, ${fixture.secondEnrollmentId}, ${fixture.admin2Id},
        ${uuid()}, 'install', ${unknownPackageId}, ${unknownReleaseId}, 'ADMITTED',
        ${fixture.admin2RefreshRowId},
        ${sha('seeded-approval')}, ${fixture.catalogSha}, ${SECOND_CONTAINER_ID},
        ${extensionWorkerSlotKey(INSTALLATION_ID)},
        clock_timestamp() + interval '90 seconds',
        clock_timestamp() + interval '15 minutes', clock_timestamp(), clock_timestamp()
      )
    `;
    let lease = await claim(instance, seededId);
    lease = await advanceTo(instance, lease, ['STAGED', 'PUBLISH_INTENT']);
    expect(await instance.recheckDispatch(lease)).toEqual({
      ok: false,
      refusal: 'APPROVAL_REQUIRED',
    });
    expect(await instance.settlePreEffectRefusal(lease)).toEqual({
      refusal: 'APPROVAL_REQUIRED',
      settled: true,
      state: 'FAILED',
      reason: 'APPROVAL_REQUIRED',
    });
    const approvalAudits = await auditRows(seededId);
    expect(approvalAudits[approvalAudits.length - 1]).toMatchObject({
      outcome: 'FAILURE',
      to_state: 'FAILED',
      reason: 'APPROVAL_REQUIRED',
    });

    // Catalog drift: the second control root is rotated after a valid recheck.
    const driftId = await admit();
    let driftLease = await claim(catalogInstance, driftId);
    driftLease = await advanceTo(catalogInstance, driftLease, ['STAGED', 'PUBLISH_INTENT']);
    expect(await catalogInstance.recheckDispatch(driftLease)).toMatchObject({ ok: true });
    restoreOwnership(fixture.controlRoot2);
    await fsp.rm(path.join(fixture.controlRoot2, 'catalog.json'), { force: true });
    await writeControlFile(fixture.controlRoot2, 'catalog.json', {
      version: 1,
      releases: [
        releaseFor(
          fixture.p1PackageId,
          fixture.p1ReleaseId,
          [fixture.serverId],
          'plugin-p1',
          '1.0.1',
        ),
        releaseFor(
          fixture.p2PackageId,
          fixture.p2ReleaseId,
          [fixture.serverId],
          'plugin-p2',
          '1.0.0',
        ),
      ],
    });
    chownRoot(fixture.controlRoot2);
    expect(await catalogInstance.recheckDispatch(driftLease)).toEqual({
      ok: false,
      refusal: 'CATALOG_STALE',
    });
    expect(await catalogInstance.settlePreEffectRefusal(driftLease)).toEqual({
      refusal: 'CATALOG_STALE',
      settled: true,
      state: 'FAILED',
      reason: 'CATALOG_STALE',
    });
    const driftAudits = await auditRows(driftId);
    expect(driftAudits[driftAudits.length - 1]).toMatchObject({
      outcome: 'FAILURE',
      to_state: 'FAILED',
      reason: 'CATALOG_STALE',
    });

    // Missing catalog: refuse CATALOG_UNAVAILABLE and settle the same way.
    const missingId = await admit();
    let missingLease = await claim(catalogInstance, missingId);
    missingLease = await advanceTo(catalogInstance, missingLease, ['STAGED', 'PUBLISH_INTENT']);
    restoreOwnership(fixture.controlRoot2);
    await fsp.rm(path.join(fixture.controlRoot2, 'catalog.json'));
    chownRoot(fixture.controlRoot2);
    expect(await catalogInstance.recheckDispatch(missingLease)).toEqual({
      ok: false,
      refusal: 'CATALOG_UNAVAILABLE',
    });
    expect(await catalogInstance.settlePreEffectRefusal(missingLease)).toEqual({
      refusal: 'CATALOG_UNAVAILABLE',
      settled: true,
      state: 'FAILED',
      reason: 'CATALOG_UNAVAILABLE',
    });
    const missingAudits = await auditRows(missingId);
    expect(missingAudits[missingAudits.length - 1]).toMatchObject({
      outcome: 'FAILURE',
      to_state: 'FAILED',
      reason: 'CATALOG_UNAVAILABLE',
    });
  });

  it('refuses admission for a quarantined target with no operation row written', async () => {
    const revision = await currentRevision();
    await ownerSql`
      UPDATE server_extension_enrollments SET recovery_hold = true WHERE server_id = ${fixture.serverId}
    `;
    const quarantined = await postOperation(writesOnApp.app, {
      idempotencyKey: uuid(),
      ifMatch: `"${revision}"`,
    });
    expect(quarantined.status).toBe(409);
    expect(quarantined.body).toMatchObject({ statusCode: 409, error: 'ExtensionQuarantined' });
    expect(quarantined.text).not.toContain(fixture.controlRoot);
    const count = await ownerSql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM server_extension_operations
    `;
    expect(count[0]?.count).toBe(0);
  });

  it('drain refuses new admission with zero DB work while the existing operation settles to FAILED HOST_DRAIN', async () => {
    const instance = worker();
    const operationId = await admit();
    let lease = await claim(instance, operationId);
    lease = await advanceTo(instance, lease, ['STAGED']);
    drainState().drain('catalog-rotation');

    const revision = await currentRevision();
    writesOnApp.resetSpies();
    const refused = await postOperation(writesOnApp.app, {
      idempotencyKey: uuid(),
      ifMatch: `"${revision}"`,
    });
    expect(refused.status).toBe(503);
    expect(refused.body).toMatchObject({ statusCode: 503, error: 'ExtensionUnavailable' });
    writesOnApp.expectAdmissionSilent();
    writesOnApp.expectNoNetwork();

    // A new worker claim is refused while drained, but the admitted operation settles.
    expect(await instance.claim(operationId)).toEqual({ ok: false, refusal: 'HOST_DRAIN' });
    const settled = await instance.settlePreEffectRefusal(lease);
    expect(settled).toEqual({
      refusal: 'HOST_DRAIN',
      settled: true,
      state: 'FAILED',
      reason: 'HOST_DRAIN',
    });
    const audits = await auditRows(operationId);
    expect(audits[audits.length - 1]).toMatchObject({
      outcome: 'FAILURE',
      from_state: 'STAGED',
      to_state: 'FAILED',
      reason: 'HOST_DRAIN',
    });
    const row = await ownerSql<{ state: string; reason: string }[]>`
      SELECT state, reason FROM server_extension_operations WHERE id = ${operationId}
    `;
    expect(row[0]).toEqual({ state: 'FAILED', reason: 'HOST_DRAIN' });

    drainState().resume();
    const admitted = await admit();
    expect(admitted).not.toBe(operationId);
    // Terminal evidence is not mutated by drain/resume.
    const preserved = await ownerSql<{ state: string; reason: string }[]>`
      SELECT state, reason FROM server_extension_operations WHERE id = ${operationId}
    `;
    expect(preserved[0]).toEqual({ state: 'FAILED', reason: 'HOST_DRAIN' });
  });

  it('builds the custody helper request from DB state and does zero work while flags are off', async () => {
    // Flag-off: zero helper, DB, filesystem and audit work.
    const staleId = uuid();
    const offDocker = offApp.app.get(DockerService);
    const offCreate = jest.spyOn(offDocker, 'createRestoreContainer');
    const offResult = await offApp.app
      .get(ExtensionsCustodyService)
      .run({ operationId: staleId, verb: 'intake' });
    expect(offResult).toEqual({ ok: false, refusal: 'WRITES_DISABLED' });
    expect(offCreate).not.toHaveBeenCalled();
    offApp.expectDbAndDockerSilent();
    offCreate.mockRestore();

    const writesOffDocker = writesOffApp.app.get(DockerService);
    const writesOffCreate = jest.spyOn(writesOffDocker, 'createRestoreContainer');
    const writesOffResult = await writesOffApp.app
      .get(ExtensionsCustodyService)
      .run({ operationId: staleId, verb: 'intake' });
    expect(writesOffResult).toEqual({ ok: false, refusal: 'WRITES_DISABLED' });
    expect(writesOffCreate).not.toHaveBeenCalled();
    writesOffApp.expectDbAndDockerSilent();
    writesOffCreate.mockRestore();
    const offAudit = await ownerSql`SELECT 1 FROM audit_log WHERE target_id = ${staleId}`;
    expect(offAudit.length).toBe(0);

    // Admitted operation (real runtime-role app + real PG rows): the request is
    // derived from committed DB state, host custody and the boot catalog.
    const operationId = await admit();
    const expectedRequest: ExtensionCustodyRequest = {
      verb: 'intake',
      serverId: fixture.serverId,
      enrollmentId: fixture.enrollmentId,
      operationId,
      packageId: fixture.p1PackageId,
      releaseId: fixture.p1ReleaseId,
      sha256: sha(`${fixture.p1ReleaseId}-bytes`),
      bytes: 1024,
      phase: 'STAGED',
      expected: null,
      actual: null,
      inboxRoot: custodyInboxRoot,
      stateRoot: custodyStateRoot,
    };
    const docker = writesOnApp.app.get(DockerService);
    const createSpy = jest
      .spyOn(docker, 'createRestoreContainer')
      .mockResolvedValue('custody-container-id');
    const startSpy = jest.spyOn(docker, 'startContainer').mockResolvedValue(undefined);
    const waitSpy = jest.spyOn(docker, 'waitRestoreContainer').mockResolvedValue({ exitCode: 0 });
    let lookups = 0;
    const inspectSpy = jest
      .spyOn(docker, 'inspectRestoreContainer')
      .mockImplementation(async () => {
        lookups += 1;
        return {
          id: 'custody-container-id',
          image: CUSTODY_HELPER_IMAGE,
          labels: { ...extensionCustodyLabels(expectedRequest) },
          env: { ...extensionCustodyEnv(expectedRequest) },
          mounts: extensionCustodyBinds(expectedRequest).map((bind) => {
            const first = bind.indexOf(':');
            const last = bind.lastIndexOf(':');
            return {
              source: bind.slice(0, first),
              destination: bind.slice(first + 1, last),
              rw: bind.slice(last + 1) === 'rw',
            };
          }),
          running: false,
          status: lookups === 1 ? 'created' : 'exited',
          startedAt: '2026-01-01T00:00:00.000000000Z',
          pid: 0,
          exitCode: 0,
        };
      });
    const receipt = {
      version: 1,
      status: 'OK',
      verb: 'intake',
      policy: EXTENSIONS_CUSTODY_POLICY,
      serverId: fixture.serverId,
      enrollmentId: fixture.enrollmentId,
      operationId,
      packageId: fixture.p1PackageId,
      sha256: expectedRequest.sha256,
      bytes: expectedRequest.bytes,
      inode: '12345',
      device: '2049',
      store: 'created',
      journal: 'written',
      phase: 'STAGED',
    };
    const logsSpy = jest
      .spyOn(docker, 'readRestoreContainerLogs')
      .mockResolvedValue(`2026-01-01T00:00:00Z ${JSON.stringify(receipt)}\n`);
    const removeSpy = jest.spyOn(docker, 'removeContainer').mockResolvedValue(undefined);
    const db = writesOnApp.app.get<DrizzleDB>(DRIZZLE);
    const execSpy = jest.spyOn(db, 'execute');
    const txSpy = jest.spyOn(db, 'transaction');
    const execBefore = execSpy.mock.calls.length;
    const txBefore = txSpy.mock.calls.length;
    try {
      const result = await writesOnApp.app
        .get(ExtensionsCustodyService)
        .run({ operationId, verb: 'intake' });
      expect(result.ok).toBe(true);
      if (result.ok && result.receipt.kind === 'intake') {
        expect(result.receipt.sha256).toBe(expectedRequest.sha256);
        expect(result.receipt.bytes).toBe(1024);
        expect(result.receipt.inode).toBe('12345');
        expect(result.receipt.store).toBe('created');
        expect(result.receipt.journal).toBe('written');
        expect(result.receipt.phase).toBe('STAGED');
      }
      expect(createSpy).toHaveBeenCalledTimes(1);
      // SAFETY: the custody service's only createRestoreContainer call passes a
      // RestoreContainerSpec; the spy records the spec as the first argument.
      const spec = createSpy.mock.calls[0]?.[0] as {
        name: string;
        image: string;
        cmd: readonly string[];
        env: Readonly<Record<string, string>>;
        labels: Readonly<Record<string, string>>;
        binds: readonly string[];
        memoryBytes: number;
        nanoCpus: number;
        pidsLimit: number;
      };
      expect(spec.name).toBe(`minepanel-ext-custody-${operationId}`);
      expect(spec.image).toBe(CUSTODY_HELPER_IMAGE);
      expect(spec.cmd).toEqual(['custody', 'intake']);
      expect(spec.binds).toEqual([
        `${custodyInboxRoot}/${fixture.p1ReleaseId}.jar:/inbox/${fixture.p1ReleaseId}.jar:ro`,
        `${custodyStateRoot}:/state:rw`,
      ]);
      expect(spec.labels).toEqual({ ...extensionCustodyLabels(expectedRequest) });
      expect(spec.env.FS_CUSTODY_POLICY).toBe(EXTENSIONS_CUSTODY_POLICY);
      expect(spec.env.FS_CUSTODY_SERVER_ID).toBe(fixture.serverId);
      expect(spec.env.FS_CUSTODY_ENROLLMENT_ID).toBe(fixture.enrollmentId);
      expect(spec.env.FS_CUSTODY_OPERATION_ID).toBe(operationId);
      expect(spec.env.FS_CUSTODY_PACKAGE_ID).toBe(fixture.p1PackageId);
      expect(spec.env.FS_CUSTODY_RELEASE_ID).toBe(fixture.p1ReleaseId);
      expect(spec.env.FS_CUSTODY_SHA256).toBe(sha(`${fixture.p1ReleaseId}-bytes`));
      expect(spec.env.FS_CUSTODY_BYTES).toBe('1024');
      expect(spec.env.FS_CUSTODY_PHASE).toBe('STAGED');
      expect(spec.env.FS_CUSTODY_DEADLINE_SECONDS).toBe('20');
      expect(startSpy).toHaveBeenCalledWith('custody-container-id');
      expect(waitSpy).toHaveBeenCalledWith('custody-container-id', 20_000);
      expect(inspectSpy).toHaveBeenCalledWith('custody-container-id');
      expect(logsSpy).toHaveBeenCalledWith(
        'custody-container-id',
        '2026-01-01T00:00:00.000000000Z',
        4_096,
      );
      expect(removeSpy).toHaveBeenCalledWith('custody-container-id', true);
      // No SQL transaction/lock is open across the helper call: exactly one
      // bounded read completed before the helper was created.
      expect(txSpy.mock.calls.length).toBe(txBefore);
      expect(execSpy.mock.calls.length).toBe(execBefore + 1);
      expect(execSpy.mock.invocationCallOrder[execBefore]).toBeLessThan(
        createSpy.mock.invocationCallOrder[0],
      );
      // The audit projection is coarse: no digest, inode, path or byte count.
      const auditRowsResult = await ownerSql<{ outcome: string; metadata: string }[]>`
        SELECT outcome, metadata::text AS metadata FROM audit_log
        WHERE target_id = ${operationId} AND action = 'server.extension.result'
      `;
      expect(auditRowsResult.length).toBe(1);
      expect(auditRowsResult[0]?.outcome).toBe('SUCCESS');
      expect(JSON.parse(auditRowsResult[0]?.metadata ?? '{}')).toEqual({
        stage: 'custody',
        verb: 'intake',
        outcome: 'SUCCESS',
        phase: 'STAGED',
      });
      const metadataText = auditRowsResult[0]?.metadata ?? '';
      expect(metadataText).not.toContain(expectedRequest.sha256);
      expect(metadataText).not.toContain('12345');
      expect(metadataText).not.toContain(custodyStateRoot);
      expect(metadataText).not.toContain('1024');
    } finally {
      createSpy.mockRestore();
      startSpy.mockRestore();
      waitSpy.mockRestore();
      inspectSpy.mockRestore();
      logsSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  const parseStoredReceipt = (value: unknown) => {
    const raw = typeof value === 'string' ? JSON.parse(value) : value;
    return parseExtensionD8Receipt(raw);
  };

  const operationReceipt = async (operationId: string) => {
    const rows = await ownerSql<
      { receipt: unknown; sha: string | null; state: string; reason: string | null }[]
    >`
      SELECT d8_receipt AS receipt, d8_receipt_sha256 AS sha, state, reason
      FROM server_extension_operations WHERE id = ${operationId}
    `;
    return rows[0];
  };

  it('verifies D-8 pair evidence at admission and dispatch, persists the receipt and enforces the 250 ms boundary', async () => {
    const d8 = installD8VerifyDoubles(writesOnApp);
    try {
      const backupId = await seedD8Backup(fixture.serverId, CONTAINER_ID, {
        createdAtMs: 50_000,
        startedAtMs: 45_000,
        finishedAtMs: 35_000,
      });
      d8.setOptions({
        runEvidence: stoppedRunEvidence(fixture.serverId, CONTAINER_ID, {
          startedMs: 120_000,
          finishedMs: 90_000,
        }),
      });

      // No backup row: admission refuses before any helper call, no op row.
      {
        const revision = await currentRevision();
        writesOnApp.app.get(ExtensionsReadBudget).reset();
        const missing = await postOperation(writesOnApp.app, {
          idempotencyKey: uuid(),
          ifMatch: `"${revision}"`,
          body: {
            action: 'update',
            packageId: fixture.p2PackageId,
            releaseId: fixture.p2bReleaseId,
            backupId: uuid(),
            confirm: true,
          },
        });
        expect(missing.status).toBe(409);
        expect(missing.body).toMatchObject({ statusCode: 409, error: 'ExtensionBackupRequired' });
        expect(d8.createRestoreContainer).not.toHaveBeenCalled();
        const count = await ownerSql<{ count: number }[]>`
          SELECT count(*)::int AS count FROM server_extension_operations
        `;
        expect(count[0]?.count).toBe(0);
      }

      // Changed/missing pair: helper refusal maps to ExtensionBackupRequired.
      d8.setOptions({
        runEvidence: stoppedRunEvidence(fixture.serverId, CONTAINER_ID, {
          startedMs: 120_000,
          finishedMs: 90_000,
        }),
        pairRefusal: 'PAIR_CHANGED',
      });
      {
        const revision = await currentRevision();
        writesOnApp.app.get(ExtensionsReadBudget).reset();
        const changed = await postOperation(writesOnApp.app, {
          idempotencyKey: uuid(),
          ifMatch: `"${revision}"`,
          body: {
            action: 'update',
            packageId: fixture.p2PackageId,
            releaseId: fixture.p2bReleaseId,
            backupId,
            confirm: true,
          },
        });
        expect(changed.status).toBe(409);
        expect(changed.body).toMatchObject({ statusCode: 409, error: 'ExtensionBackupRequired' });
        expect(d8.createRestoreContainer).toHaveBeenCalledTimes(1);
        expect(d8.removeContainer).toHaveBeenCalledTimes(1);
      }

      // Valid evidence: admission verifies pair + checkpoint and persists the
      // bound receipt, then dispatch re-verifies and replaces it.
      d8.setOptions({
        runEvidence: stoppedRunEvidence(fixture.serverId, CONTAINER_ID, {
          startedMs: 120_000,
          finishedMs: 90_000,
        }),
      });
      d8.createRestoreContainer.mockClear();
      const specsBeforeAdmission = d8.specs.length;
      const operationId = await admit({
        body: {
          action: 'update',
          packageId: fixture.p2PackageId,
          releaseId: fixture.p2bReleaseId,
          backupId,
          confirm: true,
        },
      });
      expect(d8.createRestoreContainer).toHaveBeenCalledTimes(3);
      const admissionSpecs = d8.specs.slice(specsBeforeAdmission);
      const pairSpec = admissionSpecs[0];
      const checkpointSpec = admissionSpecs[1];
      // Design §4 storage probe: one bounded read-only measurement per admission.
      expect(admissionSpecs[2]?.cmd).toEqual(['storage-probe']);
      expect(admissionSpecs[2]?.binds).toEqual([
        `${custodyStateRoot}:/state:ro`,
        `${os.tmpdir()}/${fixture.serverId}/plugins:/loader:ro`,
      ]);
      expect(pairSpec?.cmd).toEqual(['verify-pair']);
      expect(pairSpec?.binds).toEqual([
        `${backupPathHost}/v1/${fixture.serverId}/${backupId}:/pair:ro`,
      ]);
      expect(pairSpec?.env.FS_VERIFY_POLICY).toBe('extensions-d8-verify-v1');
      expect(pairSpec?.env.FS_VERIFY_SERVER_ID).toBe(fixture.serverId);
      expect(pairSpec?.env.FS_VERIFY_BACKUP_ID).toBe(backupId);
      expect(pairSpec?.env.FS_VERIFY_ENROLLMENT_ID).toBe(fixture.enrollmentId);
      expect(pairSpec?.env.FS_VERIFY_OPERATION_ID).toBe(operationId);
      expect(checkpointSpec?.cmd).toEqual(['custody', 'verify']);
      expect(checkpointSpec?.binds).toEqual([`${custodyStateRoot}:/state:rw`]);
      expect(checkpointSpec?.env.FS_CUSTODY_SHA256).toBe(sha(`${fixture.p2ReleaseId}-bytes`));

      const admittedRow = await operationReceipt(operationId);
      expect(admittedRow?.state).toBe('ADMITTED');
      const admittedReceipt = parseStoredReceipt(admittedRow?.receipt);
      expect(admittedReceipt).not.toBeNull();
      if (admittedReceipt === null) throw new Error('admitted receipt');
      expect(admittedReceipt).toMatchObject({
        serverId: fixture.serverId,
        enrollmentId: fixture.enrollmentId,
        operationId,
        backupId,
        packageId: fixture.p2PackageId,
        releaseId: fixture.p2ReleaseId,
        jarSha256: sha(`${fixture.p2ReleaseId}-bytes`),
        jarBytes: 1024,
        containerId: CONTAINER_ID,
        archiveSha256: 'c'.repeat(64),
        manifestSha256: 'd'.repeat(64),
        predecessorReceiptSha256: null,
      });
      expect(admittedRow?.sha).toBe(extensionD8ReceiptSha256(admittedReceipt));
      expect(JSON.stringify(admittedReceipt)).not.toContain(backupPathHost);
      expect(JSON.stringify(admittedReceipt)).not.toContain('archive.tar.gz');

      const instance = worker();
      let lease = await claim(instance, operationId);
      lease = await advanceTo(instance, lease, ['STAGED', 'PUBLISH_INTENT']);
      const specsBeforeRecheck = d8.specs.length;
      const rechecked = await instance.recheckDispatch(lease);
      expect(rechecked.ok).toBe(true);
      if (!rechecked.ok) throw new Error(`recheck refused: ${rechecked.refusal}`);
      expect(d8.specs.length).toBe(specsBeforeRecheck + 2);
      expect(rechecked.evidence.state).toBe('PUBLISH_INTENT');
      expect(rechecked.evidence.receiptSha256).toMatch(/^[0-9a-f]{64}$/u);

      const dispatchedRow = await operationReceipt(operationId);
      const dispatchedReceipt = parseStoredReceipt(dispatchedRow?.receipt);
      expect(dispatchedReceipt).not.toBeNull();
      if (dispatchedReceipt === null) throw new Error('dispatched receipt');
      expect(dispatchedReceipt.operationId).toBe(operationId);
      expect(dispatchedRow?.sha).toBe(rechecked.evidence.receiptSha256);
      expect(dispatchedRow?.sha).toBe(extensionD8ReceiptSha256(dispatchedReceipt));

      const verifyAudits = await ownerSql<{ metadata: string }[]>`
        SELECT metadata::text AS metadata FROM audit_log
        WHERE target_id = ${operationId} AND metadata->>'stage' = 'd8_verify'
        ORDER BY seq
      `;
      expect(verifyAudits.length).toBe(1);
      expect(verifyAudits[0]?.metadata).not.toContain(rechecked.evidence.receiptSha256 ?? '');
      expect(verifyAudits[0]?.metadata).not.toContain(sha(`${fixture.p2ReleaseId}-bytes`));
      expect(verifyAudits[0]?.metadata).not.toContain('c'.repeat(64));
      expect(verifyAudits[0]?.metadata).not.toContain(backupPathHost);
      const verifyEvents = await ownerSql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM system_events
        WHERE target_id = ${operationId} AND payload->>'stage' = 'd8_verify'
      `;
      expect(verifyEvents[0]?.count).toBe(1);

      // Stale evidence refuses the effect-capable boundary with no state/audit change.
      const auditBefore = await ownerSql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM audit_log WHERE target_id = ${operationId}
      `;
      const stale = await instance.advance(lease, 'RUNNING', {
        ...rechecked.evidence,
        checkedAtMs: Date.now() - 10_000,
      });
      expect(stale).toEqual({ ok: false, refusal: 'CATALOG_STALE' });
      expect((await operationReceipt(operationId))?.state).toBe('PUBLISH_INTENT');
      const auditAfterStale = await ownerSql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM audit_log WHERE target_id = ${operationId}
      `;
      expect(auditAfterStale[0]?.count).toBe(auditBefore[0]?.count);

      // Fresh evidence passes the same boundary.
      const fresh = await instance.recheckDispatch(lease);
      expect(fresh.ok).toBe(true);
      if (!fresh.ok) throw new Error(`fresh refused: ${fresh.refusal}`);
      const advanced = await instance.advance(lease, 'RUNNING', fresh.evidence);
      expect(advanced.ok).toBe(true);
      if (!advanced.ok) throw new Error(`advance refused: ${advanced.refusal}`);
      expect(advanced.nextLease.state).toBe('RUNNING');
      expect((await operationReceipt(operationId))?.state).toBe('RUNNING');

      // Changed/missing pair at the real dispatch boundary refuses without
      // touching the persisted receipt or audit trail.
      const shaBeforeRefusal = (await operationReceipt(operationId))?.sha;
      const dispatchAuditBefore = await ownerSql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM audit_log WHERE target_id = ${operationId}
      `;
      d8.setOptions({
        runEvidence: stoppedRunEvidence(fixture.serverId, CONTAINER_ID, {
          startedMs: 120_000,
          finishedMs: 90_000,
        }),
        pairRefusal: 'PAIR_MISSING',
      });
      expect(await instance.recheckDispatch(advanced.nextLease)).toEqual({
        ok: false,
        refusal: 'BACKUP_REQUIRED',
      });
      d8.setOptions({
        runEvidence: stoppedRunEvidence(fixture.serverId, CONTAINER_ID, {
          startedMs: 120_000,
          finishedMs: 90_000,
        }),
      });
      expect((await operationReceipt(operationId))?.sha).toBe(shaBeforeRefusal);
      const dispatchAuditAfter = await ownerSql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM audit_log WHERE target_id = ${operationId}
      `;
      expect(dispatchAuditAfter[0]?.count).toBe(dispatchAuditBefore[0]?.count);
    } finally {
      d8.restore();
    }
  });

  it('rolls back only a verified historical checkpoint receipt and refuses substitution or missing bytes', async () => {
    const d8 = installD8VerifyDoubles(writesOnApp);
    const originalSlot = await ownerSql<
      {
        release_id: string;
        state: string;
        predecessor_release_id: string | null;
        predecessor_enabled: boolean | null;
        predecessor_backup_id: string | null;
        predecessor_receipt: unknown;
        predecessor_receipt_sha256: string | null;
        protected_until_boot: boolean;
      }[]
    >`
      SELECT release_id, state, predecessor_release_id, predecessor_enabled,
             predecessor_backup_id, predecessor_receipt, predecessor_receipt_sha256,
             protected_until_boot
      FROM server_extensions
      WHERE server_id = ${fixture.serverId} AND package_id = ${fixture.p2PackageId}
    `;
    try {
      const thirtyHours = 30 * 60 * 60 * 1000;
      const backupId = await seedD8Backup(fixture.serverId, CONTAINER_ID, {
        createdAtMs: thirtyHours + 60_000,
        startedAtMs: thirtyHours + 50_000,
        finishedAtMs: thirtyHours + 40_000,
      });
      const historical = buildExtensionD8Receipt({
        serverId: fixture.serverId,
        enrollmentId: fixture.enrollmentId,
        operationId: uuid(),
        backupId,
        packageId: fixture.p2PackageId,
        releaseId: fixture.p2ReleaseId,
        jarSha256: sha(`${fixture.p2ReleaseId}-bytes`),
        jarBytes: 1024,
        minecraftVersion: '1.21.1',
        bindingGeneration: 'gen-1',
        containerId: CONTAINER_ID,
        startedAt: new Date(Date.now() - thirtyHours - 120_000).toISOString(),
        finishedAt: new Date(Date.now() - thirtyHours - 80_000).toISOString(),
        archiveSha256: 'c'.repeat(64),
        manifestSha256: 'd'.repeat(64),
        archiveBytes: 2048,
        sourceBytes: 4096,
        largestFileBytes: 1024,
        entries: 3,
        archiveDevice: '10',
        archiveInode: '11',
        manifestDevice: '10',
        manifestInode: '12',
        predecessorReceiptSha256: null,
        verifiedAt: new Date(Date.now() - thirtyHours).toISOString(),
      });
      if (historical === null) throw new Error('historical receipt');
      const historicalSha = extensionD8ReceiptSha256(historical);
      await ownerSql`
        UPDATE server_extensions
        SET release_id = ${fixture.p2bReleaseId},
            predecessor_release_id = ${fixture.p2ReleaseId},
            predecessor_enabled = false,
            predecessor_backup_id = ${backupId},
            predecessor_receipt = ${JSON.stringify(historical)}::text::jsonb,
            predecessor_receipt_sha256 = ${historicalSha},
            protected_until_boot = true
        WHERE server_id = ${fixture.serverId} AND package_id = ${fixture.p2PackageId}
      `;
      // Current run evidence is unrelated/invalid for a rollback: the stored
      // historical receipt is used instead and the current-run check is skipped.
      d8.setOptions({
        runEvidence: stoppedRunEvidence(fixture.serverId, CONTAINER_ID, {
          startedMs: 120_000,
          finishedMs: 90_000,
        }),
      });
      const operationId = await admit({
        body: {
          action: 'rollback',
          packageId: fixture.p2PackageId,
          releaseId: fixture.p2ReleaseId,
          backupId,
          confirm: true,
        },
      });
      expect(d8.inspectContainerRunEvidence).not.toHaveBeenCalled();
      // D-8 pair verification, sealed checkpoint verify and the design §4
      // storage probe (one bounded read-only measurement at admission).
      expect(d8.createRestoreContainer).toHaveBeenCalledTimes(3);
      expect(d8.specs.at(-1)?.cmd).toEqual(['storage-probe']);
      const row = await operationReceipt(operationId);
      const receipt = parseStoredReceipt(row?.receipt);
      expect(receipt).not.toBeNull();
      if (receipt === null) throw new Error('rollback receipt');
      expect(receipt).toMatchObject({
        operationId,
        backupId,
        packageId: fixture.p2PackageId,
        releaseId: fixture.p2ReleaseId,
        jarSha256: sha(`${fixture.p2ReleaseId}-bytes`),
        jarBytes: 1024,
        predecessorReceiptSha256: historicalSha,
      });
      expect(row?.sha).toBe(extensionD8ReceiptSha256(receipt));
      expect(row?.sha).not.toBe(historicalSha);

      const instance = worker();
      let lease = await claim(instance, operationId);
      lease = await advanceTo(instance, lease, ['STAGED', 'PUBLISH_INTENT']);
      const rechecked = await instance.recheckDispatch(lease);
      expect(rechecked.ok).toBe(true);
      if (!rechecked.ok) throw new Error(`rollback recheck refused: ${rechecked.refusal}`);
      // P1-06: every publish action, rollback included, needs a fresh exact
      // stopped-target Docker proof; the historical receipt age/run exemption
      // applies only to the D-8 backup evidence itself.
      expect(d8.inspectContainerRunEvidence).toHaveBeenCalledWith(CONTAINER_ID);
      const dispatchedRow = await operationReceipt(operationId);
      expect(dispatchedRow?.sha).toBe(rechecked.evidence.receiptSha256);

      // Substituted/tampered stored receipt refuses CHECKPOINT_REQUIRED.
      await ownerSql`
        UPDATE server_extensions
        SET predecessor_receipt_sha256 = ${'7'.repeat(64)}
        WHERE server_id = ${fixture.serverId} AND package_id = ${fixture.p2PackageId}
      `;
      {
        const revision = await currentRevision();
        writesOnApp.app.get(ExtensionsReadBudget).reset();
        const createsBefore = d8.createRestoreContainer.mock.calls.length;
        const tampered = await postOperation(writesOnApp.app, {
          idempotencyKey: uuid(),
          ifMatch: `"${revision}"`,
          body: {
            action: 'rollback',
            packageId: fixture.p2PackageId,
            releaseId: fixture.p2ReleaseId,
            backupId,
            confirm: true,
          },
        });
        expect(tampered.status).toBe(409);
        expect(tampered.body).toMatchObject({ statusCode: 409, error: 'ExtensionBackupRequired' });
        expect(d8.createRestoreContainer.mock.calls.length).toBe(createsBefore);
      }
      await ownerSql`
        UPDATE server_extensions
        SET predecessor_receipt_sha256 = ${historicalSha}
        WHERE server_id = ${fixture.serverId} AND package_id = ${fixture.p2PackageId}
      `;

      // Missing checkpoint bytes: the custody verify helper refuses.
      d8.setOptions({
        runEvidence: stoppedRunEvidence(fixture.serverId, CONTAINER_ID, {
          startedMs: 120_000,
          finishedMs: 90_000,
        }),
        custodyRefusal: 'STORE_MISSING',
      });
      {
        const revision = await currentRevision();
        writesOnApp.app.get(ExtensionsReadBudget).reset();
        const missingBytes = await postOperation(writesOnApp.app, {
          idempotencyKey: uuid(),
          ifMatch: `"${revision}"`,
          body: {
            action: 'rollback',
            packageId: fixture.p2PackageId,
            releaseId: fixture.p2ReleaseId,
            backupId,
            confirm: true,
          },
        });
        expect(missingBytes.status).toBe(409);
        expect(missingBytes.body).toMatchObject({
          statusCode: 409,
          error: 'ExtensionBackupRequired',
        });
      }
    } finally {
      const slot = originalSlot[0];
      if (slot !== undefined) {
        await ownerSql`
          UPDATE server_extensions
          SET release_id = ${slot.release_id},
              state = ${slot.state},
              predecessor_release_id = ${slot.predecessor_release_id},
              predecessor_enabled = ${slot.predecessor_enabled},
              predecessor_backup_id = ${slot.predecessor_backup_id},
              predecessor_receipt = ${slot.predecessor_receipt === null ? null : JSON.stringify(slot.predecessor_receipt)}::text::jsonb,
              predecessor_receipt_sha256 = ${slot.predecessor_receipt_sha256},
              protected_until_boot = ${slot.protected_until_boot}
          WHERE server_id = ${fixture.serverId} AND package_id = ${fixture.p2PackageId}
        `;
      }
      d8.restore();
    }
  });

  it('refuses rotated catalogs (atomic and in-place), old revisions after restart and revoked reductions', async () => {
    const makeRoot = async (name: string, releases: unknown[]): Promise<string> => {
      const root = path.join(fixture.fixtureParent, name);
      await fsp.mkdir(root, { mode: 0o750 });
      await fsp.chmod(root, 0o750);
      await fsp.mkdir(path.join(root, 'enrollments'), { mode: 0o750 });
      await fsp.chmod(path.join(root, 'enrollments'), 0o750);
      await writeControlFile(root, 'deployment.json', {
        version: 1,
        installationId: INSTALLATION_ID,
      });
      await writeControlFile(root, 'catalog.json', { version: 1, releases });
      await writeControlFile(
        root,
        `enrollments/${fixture.serverId}.json`,
        hostRecord(fixture.serverId, fixture.enrollmentId, CONTAINER_ID),
      );
      await writeControlFile(
        root,
        `enrollments/${fixture.secondServerId}.json`,
        hostRecord(fixture.secondServerId, fixture.secondEnrollmentId, SECOND_CONTAINER_ID),
      );
      chownRoot(root);
      return root;
    };
    const writesSnapshotFor = (root: string): ExtensionsBootSnapshot => ({
      enabled: true,
      writesRequested: true,
      writesEnabled: true,
      controlDir: root,
      warnings: [],
    });
    const releaseP1 = releaseFor(
      fixture.p1PackageId,
      fixture.p1ReleaseId,
      [fixture.serverId],
      'plugin-p1',
      '1.0.0',
    );
    const releaseP2 = releaseFor(
      fixture.p2PackageId,
      fixture.p2ReleaseId,
      [fixture.serverId],
      'plugin-p2',
      '1.0.0',
    );
    const releaseP2b = releaseFor(
      fixture.p2PackageId,
      fixture.p2bReleaseId,
      [fixture.serverId],
      'plugin-p2b',
      '1.1.0',
    );
    const releaseP1Rotated = releaseFor(
      fixture.p1PackageId,
      fixture.p1ReleaseId,
      [fixture.serverId],
      'plugin-p1',
      '1.0.1',
    );
    const backupId = await seedD8Backup(fixture.serverId, CONTAINER_ID, {
      createdAtMs: 50_000,
      startedAtMs: 45_000,
      finishedAtMs: 35_000,
    });

    // Atomic rotation between admission and dispatch (disabled-only remove).
    const rootA = await makeRoot('d8-rotate-atomic', [releaseP1, releaseP2, releaseP2b]);
    const appA = await buildApp(writesSnapshotFor(rootA));
    const d8A = installD8VerifyDoubles(appA);
    try {
      d8A.setOptions({
        runEvidence: stoppedRunEvidence(fixture.serverId, CONTAINER_ID, {
          startedMs: 120_000,
          finishedMs: 90_000,
        }),
      });
      appA.app.get(ExtensionsReadBudget).reset();
      const revisionA = await revisionFor(appA);
      const created = await postOperation(appA.app, {
        idempotencyKey: uuid(),
        ifMatch: `"${revisionA}"`,
        body: { action: 'remove', packageId: fixture.p2PackageId, backupId, confirm: true },
      });
      expect(created.status).toBe(202);
      const operationId = String(created.body.operationId);
      const instanceA = appA.app.get(ExtensionsWorkerService);
      let lease = await claim(instanceA, operationId);
      lease = await advanceTo(instanceA, lease, ['STAGED', 'PUBLISH_INTENT']);
      restoreOwnership(rootA);
      const tempPath = path.join(rootA, 'catalog.next');
      await fsp.writeFile(
        tempPath,
        JSON.stringify({ version: 1, releases: [releaseP1Rotated, releaseP2, releaseP2b] }),
        { mode: 0o440 },
      );
      await fsp.chmod(tempPath, 0o440);
      await fsp.rename(tempPath, path.join(rootA, 'catalog.json'));
      chownRoot(rootA);
      const createsBefore = d8A.createRestoreContainer.mock.calls.length;
      expect(await instanceA.recheckDispatch(lease)).toEqual({
        ok: false,
        refusal: 'CATALOG_STALE',
      });
      expect(d8A.createRestoreContainer.mock.calls.length).toBe(createsBefore);
      expect(await instanceA.settlePreEffectRefusal(lease)).toEqual({
        refusal: 'CATALOG_STALE',
        settled: true,
        state: 'FAILED',
        reason: 'CATALOG_STALE',
      });
      const failedRow = await operationReceipt(operationId);
      expect(failedRow?.state).toBe('FAILED');
      expect(failedRow?.reason).toBe('CATALOG_STALE');
    } finally {
      d8A.restore();
      await appA.app.close().catch(() => undefined);
    }

    // In-place rewrite (same inode, new bytes) of the same disabled-only action.
    const rootB = await makeRoot('d8-rotate-inplace', [releaseP1, releaseP2, releaseP2b]);
    const appB = await buildApp(writesSnapshotFor(rootB));
    const d8B = installD8VerifyDoubles(appB);
    try {
      d8B.setOptions({
        runEvidence: stoppedRunEvidence(fixture.serverId, CONTAINER_ID, {
          startedMs: 120_000,
          finishedMs: 90_000,
        }),
      });
      appB.app.get(ExtensionsReadBudget).reset();
      const revisionB = await revisionFor(appB);
      const created = await postOperation(appB.app, {
        idempotencyKey: uuid(),
        ifMatch: `"${revisionB}"`,
        body: { action: 'remove', packageId: fixture.p2PackageId, backupId, confirm: true },
      });
      expect(created.status).toBe(202);
      const operationId = String(created.body.operationId);
      const instanceB = appB.app.get(ExtensionsWorkerService);
      let lease = await claim(instanceB, operationId);
      lease = await advanceTo(instanceB, lease, ['STAGED', 'PUBLISH_INTENT']);
      restoreOwnership(rootB);
      const catalogPath = path.join(rootB, 'catalog.json');
      const statBefore = await fsp.stat(catalogPath);
      await fsp.chmod(catalogPath, 0o600);
      await fsp.writeFile(
        catalogPath,
        JSON.stringify({ version: 1, releases: [releaseP1Rotated, releaseP2, releaseP2b] }),
        { mode: 0o440 },
      );
      await fsp.chmod(catalogPath, 0o440);
      const statAfter = await fsp.stat(catalogPath);
      expect(statAfter.ino).toBe(statBefore.ino);
      chownRoot(rootB);
      expect(await instanceB.recheckDispatch(lease)).toEqual({
        ok: false,
        refusal: 'CATALOG_STALE',
      });
      expect(await instanceB.settlePreEffectRefusal(lease)).toEqual({
        refusal: 'CATALOG_STALE',
        settled: true,
        state: 'FAILED',
        reason: 'CATALOG_STALE',
      });
    } finally {
      d8B.restore();
      await appB.app.close().catch(() => undefined);
    }

    // Old catalog revision after restart: the operation was admitted under v1,
    // the restarted app boots with v2 and refuses the stale revision.
    const rootC = await makeRoot('d8-old-revision', [releaseP1, releaseP2, releaseP2b]);
    const appC1 = await buildApp(writesSnapshotFor(rootC));
    const d8C = installD8VerifyDoubles(appC1);
    const appC2 = await buildApp(writesSnapshotFor(rootC));
    try {
      d8C.setOptions({
        runEvidence: stoppedRunEvidence(fixture.serverId, CONTAINER_ID, {
          startedMs: 120_000,
          finishedMs: 90_000,
        }),
      });
      appC1.app.get(ExtensionsReadBudget).reset();
      const revisionC = await revisionFor(appC1);
      const created = await postOperation(appC1.app, {
        idempotencyKey: uuid(),
        ifMatch: `"${revisionC}"`,
        body: { action: 'remove', packageId: fixture.p2PackageId, backupId, confirm: true },
      });
      expect(created.status).toBe(202);
      const operationId = String(created.body.operationId);
      restoreOwnership(rootC);
      const tempPath = path.join(rootC, 'catalog.next');
      await fsp.writeFile(
        tempPath,
        JSON.stringify({ version: 1, releases: [releaseP1Rotated, releaseP2, releaseP2b] }),
        { mode: 0o440 },
      );
      await fsp.chmod(tempPath, 0o440);
      await fsp.rename(tempPath, path.join(rootC, 'catalog.json'));
      chownRoot(rootC);
      const restarted = appC2.app.get(ExtensionsWorkerService);
      let lease = await claim(restarted, operationId);
      lease = await advanceTo(restarted, lease, ['STAGED', 'PUBLISH_INTENT']);
      expect(await restarted.recheckDispatch(lease)).toEqual({
        ok: false,
        refusal: 'CATALOG_STALE',
      });
      expect(await restarted.settlePreEffectRefusal(lease)).toEqual({
        refusal: 'CATALOG_STALE',
        settled: true,
        state: 'FAILED',
        reason: 'CATALOG_STALE',
      });
    } finally {
      d8C.restore();
      await appC1.app.close().catch(() => undefined);
      await appC2.app.close().catch(() => undefined);
    }

    // Revoked reduction: a catalog without the p1 approval refuses to publish
    // while p1 stays enabled, refuses install of the revoked release, and
    // allows removing the revoked disabled package with verified evidence.
    const rootD = await makeRoot('d8-revoked', [releaseP2, releaseP2b]);
    const appD = await buildApp(writesSnapshotFor(rootD));
    const d8D = installD8VerifyDoubles(appD);
    try {
      d8D.setOptions({
        runEvidence: stoppedRunEvidence(fixture.serverId, CONTAINER_ID, {
          startedMs: 120_000,
          finishedMs: 90_000,
        }),
      });
      // Install of the revoked release is refused before any worker work; the
      // package is absent here so the refusal is the missing approval, not a
      // PACKAGE_EXISTS transition.
      {
        const revision = await revisionFor(appD);
        appD.app.get(ExtensionsReadBudget).reset();
        const revokedInstall = await postOperation(appD.app, {
          idempotencyKey: uuid(),
          ifMatch: `"${revision}"`,
          body: {
            action: 'install',
            packageId: fixture.p1PackageId,
            releaseId: fixture.p1ReleaseId,
            confirm: true,
          },
        });
        expect(revokedInstall.status).toBe(409);
        expect(revokedInstall.body).toMatchObject({
          statusCode: 409,
          error: 'ExtensionApprovalRequired',
        });
      }
      await ownerSql`
        INSERT INTO server_extensions (
          server_id, package_id, release_id, digest, size_bytes, state, live_leaf
        ) VALUES (
          ${fixture.serverId}, ${fixture.p1PackageId}, ${fixture.p1ReleaseId},
          ${sha(`${fixture.p1ReleaseId}-bytes`)}, 1024, 'enabled', ${`mp-${fixture.p1PackageId}.jar`}
        )
      `;
      // Reduction stays allowed while the revoked enabled p1 remains in the
      // set: no outgoing/unchanged bytes are re-approved here, boot refuses
      // the remaining revoked enabled item instead.
      let blockedOperationId: string | null = null;
      {
        const revision = await revisionFor(appD);
        appD.app.get(ExtensionsReadBudget).reset();
        const blocked = await postOperation(appD.app, {
          idempotencyKey: uuid(),
          ifMatch: `"${revision}"`,
          body: { action: 'remove', packageId: fixture.p2PackageId, backupId, confirm: true },
        });
        expect(blocked.status).toBe(202);
        blockedOperationId = String(blocked.body.operationId);
      }
      if (blockedOperationId !== null) {
        await ownerSql`DELETE FROM server_extension_operations WHERE id = ${blockedOperationId}`;
      }
      // Removing the revoked p1 package (disabled-only outcome after removal) succeeds.
      {
        const revision = await revisionFor(appD);
        appD.app.get(ExtensionsReadBudget).reset();
        const removed = await postOperation(appD.app, {
          idempotencyKey: uuid(),
          ifMatch: `"${revision}"`,
          body: { action: 'remove', packageId: fixture.p1PackageId, backupId, confirm: true },
        });
        expect(removed.status).toBe(202);
      }
    } finally {
      await ownerSql`
        DELETE FROM server_extensions
        WHERE server_id = ${fixture.serverId} AND package_id = ${fixture.p1PackageId}
      `;
      d8D.restore();
      await appD.app.close().catch(() => undefined);
    }
  });

  it('verifies D-8 pairs for another target while the real helper flock is held with no extra 503', async () => {
    const lockDir = path.join(backupPathHost, '.ops');
    await fsp.mkdir(lockDir, { recursive: true, mode: 0o750 });
    const lockPath = path.join(lockDir, 'helper.lock');
    await fsp.writeFile(lockPath, '', { mode: 0o600 });
    const holder = spawn('flock', ['-n', lockPath, 'sleep', '30'], { stdio: 'ignore' });
    const d8 = installD8VerifyDoubles(writesOnApp);
    try {
      // Wait until the real flock is held.
      let held = false;
      for (let attempt = 0; attempt < 80; attempt += 1) {
        if (holder.exitCode !== null) break;
        try {
          execFileSync('flock', ['-n', lockPath, 'true'], { stdio: 'ignore' });
          await new Promise((resolve) => setTimeout(resolve, 25));
        } catch {
          held = true;
          break;
        }
      }
      expect(held).toBe(true);
      expect(holder.exitCode).toBeNull();

      const backupId = await seedD8Backup(fixture.serverId, CONTAINER_ID, {
        createdAtMs: 50_000,
        startedAtMs: 45_000,
        finishedAtMs: 35_000,
      });
      d8.setOptions({
        runEvidence: stoppedRunEvidence(fixture.serverId, CONTAINER_ID, {
          startedMs: 120_000,
          finishedMs: 90_000,
        }),
      });
      const specsBefore = d8.specs.length;
      const created = await (async () => {
        const revision = await currentRevision();
        writesOnApp.app.get(ExtensionsReadBudget).reset();
        return postOperation(writesOnApp.app, {
          idempotencyKey: uuid(),
          ifMatch: `"${revision}"`,
          body: {
            action: 'update',
            packageId: fixture.p2PackageId,
            releaseId: fixture.p2bReleaseId,
            backupId,
            confirm: true,
          },
        });
      })();
      expect(created.status).toBe(202);
      expect(holder.exitCode).toBeNull();
      const specs = d8.specs.slice(specsBefore);
      expect(specs.length).toBe(3);
      const pairSpec = specs[0];
      expect(pairSpec?.binds).toEqual([
        `${backupPathHost}/v1/${fixture.serverId}/${backupId}:/pair:ro`,
      ]);
      expect(pairSpec?.binds.join(',')).not.toContain('.ops');
      expect(pairSpec?.cmd).toEqual(['verify-pair']);
      expect(specs[1]?.binds.join(',')).not.toContain('.ops');
      // The storage probe follows the D-8 pair/checkpoint verification.
      expect(specs[2]?.cmd).toEqual(['storage-probe']);
    } finally {
      if (holder.exitCode === null) {
        holder.kill('SIGKILL');
        await new Promise((resolve) => holder.once('exit', resolve));
      }
      d8.restore();
    }
  });
});
