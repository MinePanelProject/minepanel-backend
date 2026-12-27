/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import 'reflect-metadata';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { INestApplication, ServiceUnavailableException, ValidationPipe } from '@nestjs/common';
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
import {
  type ExtensionsBootSnapshot,
  resolveExtensionsBootSnapshot,
} from '../src/extensions/extensions.config';
import { extensionsCorsDelegate, extensionsIngress } from '../src/extensions/extensions.ingress';
import { ExtensionsEffectService } from '../src/extensions/extensions-effect.service';
import { ExtensionsReadBudget } from '../src/extensions/extensions-read-budget';
import { ExtensionsWorkerService } from '../src/extensions/extensions-worker.service';
import { setupSwagger } from '../src/swagger';
import { assertSafeTestDatabase } from './test-database';

jest.setTimeout(240_000);

const ORIGIN = 'http://localhost:3000';
const INSTALLATION_ID = 'gate-b-effect-installation';
const SERVER_CONTAINER_ID = 'a'.repeat(64);
const LOADER_DEVICE = '7';
const LOADER_INODE = '9';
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
  mounts: Array<{ source: string; destination: string; rw: boolean }>;
  exitCode: number;
  logs: string;
  waitError?: Error;
  restartPolicyName: string;
  startedAt: string;
  finishedAt: string;
}

interface HelperResponderState {
  readonly containers: Map<string, MockContainer>;
  helperSpecs: Array<{
    name?: string;
    Image?: string;
    Cmd?: string[];
    Env?: string[];
    Labels?: Record<string, string>;
    User?: string;
    Binds?: string[];
    NetworkMode?: string;
    CapDrop?: string[];
  }>;
  /** Override for the custody publish helper outcome. */
  publishMode: 'ok' | 'timeout' | { readonly refusal: string };
  /** Override for the post-effect prestart scan outcome. */
  scanRefusal: string | null;
  /** Content-addressed store leaves already present (packageId:sha256). */
  readonly intaken: Set<string>;
  counter: number;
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

const envMap = (env: string[] | undefined): Record<string, string> => {
  const map: Record<string, string> = {};
  for (const entry of env ?? []) {
    const index = entry.indexOf('=');
    if (index > 0) map[entry.slice(0, index)] = entry.slice(index + 1);
  }
  return map;
};

const jsonLine = (value: Record<string, unknown>): string => `${JSON.stringify(value)}\n`;

const helperRuns = jest.fn();

const makeDockerode = (state: HelperResponderState) => {
  const containerObject = (entry: MockContainer) => ({
    start: jest.fn(async () => {
      entry.running = true;
      entry.status = 'running';
    }),
    stop: jest.fn(async () => {
      entry.running = false;
      entry.status = 'exited';
    }),
    remove: jest.fn(async () => {
      state.containers.delete(entry.id);
    }),
    wait: jest.fn(async () => {
      if (entry.waitError !== undefined) throw entry.waitError;
      return { StatusCode: entry.exitCode };
    }),
    logs: jest.fn(async () => Buffer.from(entry.logs, 'utf8')),
    inspect: jest.fn(async () => {
      if (entry.helper) {
        return {
          Id: entry.id,
          Config: { Image: entry.image, Labels: entry.labels },
          Mounts: entry.mounts.map((mount) => ({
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
            ExitCode: entry.exitCode,
          },
        };
      }
      return {
        Id: entry.id,
        Name: `/mc-${entry.id}`,
        Config: { Image: entry.image, Labels: { ...entry.labels } },
        HostConfig: { RestartPolicy: { Name: entry.restartPolicyName } },
        State: {
          Status: entry.status,
          Running: entry.running,
          Paused: false,
          Restarting: false,
          Dead: false,
          Pid: 0,
          StartedAt: entry.startedAt,
          FinishedAt: entry.finishedAt,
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
  const helperOutcome = (
    cmd: string[] | undefined,
    env: Record<string, string>,
  ): { exitCode: number; logs: string; waitError?: Error } => {
    helperRuns(cmd, env);
    if (cmd?.[0] === 'custody' && cmd[1] === 'intake') {
      // Content-addressed store: the first intake seals the leaf, a repeat
      // intake of the same digest verifies it without rewriting it.
      const key = `${env.FS_CUSTODY_PACKAGE_ID}:${env.FS_CUSTODY_SHA256}`;
      const repeat = state.intaken.has(key);
      state.intaken.add(key);
      return {
        exitCode: 0,
        logs: jsonLine({
          version: 1,
          status: 'OK',
          verb: 'intake',
          policy: 'extensions-custody-v1',
          serverId: env.FS_CUSTODY_SERVER_ID,
          enrollmentId: env.FS_CUSTODY_ENROLLMENT_ID,
          operationId: env.FS_CUSTODY_OPERATION_ID,
          packageId: env.FS_CUSTODY_PACKAGE_ID,
          sha256: env.FS_CUSTODY_SHA256,
          bytes: Number(env.FS_CUSTODY_BYTES),
          inode: '11',
          device: '12',
          store: repeat ? 'verified' : 'created',
          journal: repeat ? 'verified' : 'written',
          phase: env.FS_CUSTODY_PHASE,
        }),
      };
    }
    if (cmd?.[0] === 'custody' && cmd[1] === 'verify') {
      return {
        exitCode: 0,
        logs: jsonLine({
          version: 1,
          status: 'OK',
          verb: 'verify',
          policy: 'extensions-custody-v1',
          serverId: env.FS_CUSTODY_SERVER_ID,
          enrollmentId: env.FS_CUSTODY_ENROLLMENT_ID,
          operationId: env.FS_CUSTODY_OPERATION_ID,
          packageId: env.FS_CUSTODY_PACKAGE_ID,
          sha256: env.FS_CUSTODY_SHA256,
          bytes: Number(env.FS_CUSTODY_BYTES),
          inode: '11',
          device: '12',
          store: 'verified',
        }),
      };
    }
    if (cmd?.[0] === 'verify-pair') {
      return {
        exitCode: 0,
        logs: jsonLine({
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
        }),
      };
    }
    if (cmd?.[0] === 'custody' && cmd[1] === 'journal') {
      return {
        exitCode: 0,
        logs: jsonLine({
          version: 1,
          status: 'OK',
          verb: 'journal',
          policy: 'extensions-custody-v1',
          serverId: env.FS_CUSTODY_SERVER_ID,
          enrollmentId: env.FS_CUSTODY_ENROLLMENT_ID,
          operationId: env.FS_CUSTODY_OPERATION_ID,
          packageId: env.FS_CUSTODY_PACKAGE_ID,
          journal: 'written',
          phase: env.FS_CUSTODY_PHASE,
        }),
      };
    }
    if (cmd?.[0] === 'custody' && cmd[1] === 'publish') {
      if (state.publishMode === 'timeout') {
        return {
          exitCode: -1,
          logs: '',
          waitError: new ServiceUnavailableException('Container operation exceeded its deadline'),
        };
      }
      if (state.publishMode !== 'ok') {
        return {
          exitCode: 1,
          logs: jsonLine({ version: 1, status: 'REFUSED', reason: state.publishMode.refusal }),
        };
      }
      const enabled = env.FS_CUSTODY_TARGET_ENABLED === 'true';
      return {
        exitCode: 0,
        logs: jsonLine({
          version: 1,
          status: 'OK',
          verb: 'publish',
          policy: 'extensions-custody-v1',
          serverId: env.FS_CUSTODY_SERVER_ID,
          enrollmentId: env.FS_CUSTODY_ENROLLMENT_ID,
          operationId: env.FS_CUSTODY_OPERATION_ID,
          packageId: env.FS_CUSTODY_PACKAGE_ID,
          sha256: env.FS_CUSTODY_SHA256,
          bytes: Number(env.FS_CUSTODY_BYTES),
          inode: enabled ? '21' : '',
          device: enabled ? '22' : '',
          entries: enabled ? 1 : 0,
          journal: 'written',
          phase: 'SUCCEEDED',
        }),
      };
    }
    if (cmd?.[0] === 'prestart') {
      if (state.scanRefusal !== null) {
        return {
          exitCode: 1,
          logs: jsonLine({ version: 1, status: 'REFUSED', reason: state.scanRefusal }),
        };
      }
      return {
        exitCode: 0,
        logs: jsonLine({
          version: 1,
          status: 'OK',
          policy: 'extensions-prestart-v1',
          serverId: env.FS_PRESTART_SERVER_ID,
          enrollmentId: env.FS_PRESTART_ENROLLMENT_ID,
          entries: Number(env.FS_PRESTART_EXPECTED_COUNT ?? '0'),
          rootDevice: LOADER_DEVICE,
          rootInode: LOADER_INODE,
        }),
      };
    }
    return { exitCode: 2, logs: '' };
  };
  return {
    ping: jest.fn().mockResolvedValue(true),
    info: jest.fn().mockResolvedValue({ MemTotal: 16 * 1024 ** 3, NCPU: 4 }),
    listContainers: jest.fn().mockResolvedValue([]),
    getContainer: jest.fn((id: string) => get(id)),
    createContainer: jest.fn(async (spec: Record<string, unknown>) => {
      state.counter += 1;
      const id = `helper-${state.counter}`;
      const hostConfig = (spec.HostConfig ?? {}) as { Binds?: string[] };
      const cmd = spec.Cmd as string[] | undefined;
      const env = envMap(spec.Env as string[] | undefined);
      const outcome = helperOutcome(cmd, env);
      const entry: MockContainer = {
        id,
        helper: true,
        running: false,
        status: 'created',
        image: String(spec.Image ?? ''),
        labels: { ...((spec.Labels ?? {}) as Record<string, string>) },
        mounts: (hostConfig.Binds ?? []).map(parseBind),
        exitCode: outcome.exitCode,
        logs: outcome.logs,
        restartPolicyName: 'no',
        startedAt: '2026-01-01T00:00:00.000000000Z',
        finishedAt: '2026-01-01T00:00:01.000000000Z',
      };
      if (outcome.waitError !== undefined) entry.waitError = outcome.waitError;
      state.containers.set(id, entry);
      state.helperSpecs.push({
        name: spec.name as string | undefined,
        Image: spec.Image as string | undefined,
        Cmd: cmd,
        Env: spec.Env as string[] | undefined,
        Labels: spec.Labels as Record<string, string> | undefined,
        User: spec.User as string | undefined,
        Binds: hostConfig.Binds,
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
  bytes: 2048,
  sha256: sha(`${releaseId}-bytes`),
  requires: [],
  conflicts: [],
  provenance: 'operator-vetted',
  license: 'MIT',
});

const writeControlFile = async (root: string, relative: string, value: unknown): Promise<void> => {
  const target = path.join(root, relative);
  await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o750 });
  await fsp.chmod(path.dirname(target), 0o750);
  await fsp.writeFile(target, JSON.stringify(value), { mode: 0o440 });
  await fsp.chmod(target, 0o440);
};

interface BuiltApp {
  readonly app: INestApplication;
  readonly dockerState: HelperResponderState;
  readonly effect: ExtensionsEffectService;
  readonly worker: ExtensionsWorkerService;
  readonly snapshot: ExtensionsBootSnapshot;
  readonly dbSpy: jest.SpyInstance;
}

interface Fixture {
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly adminId: string;
  readonly adminCookie: string;
  readonly controlRoot: string;
  readonly stateRoot: string;
  readonly bindSource: string;
  readonly p1: { readonly packageId: string; readonly releaseId: string };
  readonly p2: { readonly packageId: string; readonly releaseId: string };
  readonly p3: { readonly packageId: string; readonly releaseId: string };
  readonly p4: { readonly packageId: string; readonly releaseId: string };
  readonly p5: { readonly packageId: string; readonly releaseId: string };
  /** Rollback staircase: one package with two approved releases (A then B). */
  readonly p6: {
    readonly packageId: string;
    readonly releaseId: string;
    readonly nextReleaseId: string;
  };
  readonly p7: { readonly packageId: string; readonly releaseId: string };
  readonly catalogSha: string;
}

describe('Item 14 Gate B worker effect dispatch (PostgreSQL 16 e2e, runtime roles)', () => {
  let databaseUrl: string;
  let databaseName: string;
  let ownerRole: string;
  let appRole: string;
  let adminSql: postgres.Sql;
  let ownerSql: postgres.Sql;
  let appSql: postgres.Sql;
  let appUrl: string;
  let fixtureParent: string;
  let fixture: Fixture;
  let writesOnApp: BuiltApp;
  let offApp: BuiltApp;
  let ipCounter = 0;

  const nextIp = (): string => {
    ipCounter += 1;
    return `10.88.${Math.floor(ipCounter / 200) % 200}.${(ipCounter % 200) + 1}`;
  };

  const buildApp = async (
    snapshot: ExtensionsBootSnapshot,
    controlDir: string,
  ): Promise<BuiltApp> => {
    const dockerState: HelperResponderState = {
      containers: new Map(),
      helperSpecs: [],
      publishMode: 'ok',
      scanRefusal: null,
      intaken: new Set<string>(),
      counter: 0,
    };
    const configService = new ConfigService({
      DATABASE_URL: appUrl,
      SERVER_EXTENSIONS_ENABLED: snapshot.enabled ? 'true' : 'false',
      SERVER_EXTENSIONS_WRITES_ENABLED: snapshot.writesEnabled ? 'true' : 'false',
      SERVER_EXTENSIONS_CONTROL_DIR: snapshot.controlDir ?? '',
      SERVER_EXTENSIONS_STATE_DIR: fixture.stateRoot,
      SERVER_EXTENSIONS_INBOX_DIR: fixture.stateRoot.replace(/state$/u, 'inbox'),
      FS_BACKUP_PATH_HOST: path.join(fixture.stateRoot, '..', 'backups'),
      EXTENSIONS_INSPECTOR_IMAGE: HELPER_IMAGE,
      FS_DEPLOYMENT_ID: INSTALLATION_ID,
      SWAGGER_ENABLED: 'true',
      NODE_ENV: 'test',
      PANEL_NAME: 'MinePanel',
      PANEL_DESCRIPTION: 'MinePanel extensions effect e2e',
      PANEL_VERSION: '1.0.0',
      CORS_ORIGIN: ORIGIN,
      JWT_SECRET: 'extensions-gate-b-effect-e2e-secret-at-least-32',
      JWT_EXPIRES_IN: '15m',
      ENCRYPTION_KEY: '0'.repeat(64),
      SETUP_TOKEN: 'extensions-gate-b-effect-e2e-setup-token',
      MC_DATA_PATH: fixture.bindSource,
      MC_DATA_BIND_SOURCE: fixture.bindSource,
      MIN_FREE_DISK_MB: '1',
    });
    void controlDir;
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
    const effect = app.get(ExtensionsEffectService);
    const worker = app.get(ExtensionsWorkerService);
    const db = app.get<DrizzleDB>(DRIZZLE);
    const dbSpy = jest.spyOn(db, 'execute');
    return { app, dockerState, effect, worker, snapshot, dbSpy };
  };

  const basePath = (): string => `/api/servers/${fixture.serverId}/extensions`;
  const operationsPath = (): string => `${basePath()}/operations`;

  const currentRevision = async (): Promise<string> => {
    const response = await request(writesOnApp.app.getHttpServer())
      .get(basePath())
      .set('Cookie', fixture.adminCookie)
      .set('X-Forwarded-For', nextIp());
    expect(response.status).toBe(200);
    return String(response.body.inventoryRevision);
  };

  const admit = async (body: Record<string, unknown>): Promise<string> => {
    const revision = await currentRevision();
    writesOnApp.app.get(ExtensionsReadBudget).reset();
    const response = await request(writesOnApp.app.getHttpServer())
      .post(operationsPath())
      .set('Cookie', fixture.adminCookie)
      .set('X-Forwarded-For', nextIp())
      .set('Idempotency-Key', uuid())
      .set('If-Match', `"${revision}"`)
      .send(body);
    if (response.status !== 202) {
      throw new Error(`admit failed: ${response.status} ${JSON.stringify(response.body)}`);
    }
    return String(response.body.operationId);
  };

  const operationRow = (operationId: string) =>
    ownerSql<
      {
        state: string;
        reason: string | null;
        finished_at: string | null;
        attempts: number;
        refresh_row_id: string | null;
      }[]
    >`
      SELECT state, reason, finished_at::text AS finished_at, attempts,
             refresh_row_id
      FROM server_extension_operations WHERE id = ${operationId}
    `;

  const slotRow = (packageId: string) =>
    ownerSql<
      {
        release_id: string;
        digest: string;
        size_bytes: string;
        state: string;
        live_leaf: string;
        last_operation_id: string | null;
        predecessor_release_id: string | null;
        predecessor_backup_id: string | null;
        predecessor_receipt_sha256: string | null;
        protected_until_boot: boolean;
      }[]
    >`
      SELECT release_id::text AS release_id, digest, size_bytes::text AS size_bytes, state,
             live_leaf, last_operation_id::text AS last_operation_id,
             predecessor_release_id::text AS predecessor_release_id,
             predecessor_backup_id::text AS predecessor_backup_id,
             predecessor_receipt_sha256, protected_until_boot
      FROM server_extensions WHERE server_id = ${fixture.serverId} AND package_id = ${packageId}
    `;

  const setRevision = async (): Promise<string> => {
    const rows = await ownerSql<{ revision: string }[]>`
      SELECT revision FROM server_extension_sets WHERE server_id = ${fixture.serverId}
    `;
    return rows[0]?.revision ?? '';
  };

  // An unresolved AMBIGUOUS operation intentionally occupies the actor/lane
  // slot; later cases in this shared-server fixture settle it as RESOLVED so
  // admission is not blocked by the previous fence.
  const resolveOperation = async (operationId: string): Promise<void> => {
    await ownerSql`
      UPDATE server_extension_operations
      SET state = 'RESOLVED', finished_at = now(), updated_at = now()
      WHERE id = ${operationId} AND state = 'AMBIGUOUS'
    `;
  };

  const auditTransitions = (operationId: string) =>
    ownerSql<
      {
        outcome: string;
        from_state: string | null;
        to_state: string | null;
        reason: string | null;
      }[]
    >`
      SELECT outcome, metadata->>'from' AS from_state, metadata->>'to' AS to_state,
             metadata->>'reason' AS reason
      FROM audit_log
      WHERE target_id = ${operationId}
        AND metadata ? 'from'
        AND metadata ? 'to'
      ORDER BY seq
    `;

  const auditStageRows = (operationId: string) =>
    ownerSql<{ stage: string | null; verb: string | null; outcome: string }[]>`
      SELECT metadata->>'stage' AS stage, metadata->>'verb' AS verb, outcome
      FROM audit_log
      WHERE target_id = ${operationId} AND metadata ? 'stage'
      ORDER BY seq
    `;

  const eventTransitions = (operationId: string) =>
    ownerSql<{ from_state: string | null; to_state: string | null; reason: string | null }[]>`
      SELECT payload->>'from' AS from_state, payload->>'to' AS to_state,
             payload->>'reason' AS reason
      FROM system_events WHERE target_id = ${operationId} ORDER BY seq
    `;

  const helperSpecs = (app: BuiltApp, verb: string) =>
    app.dockerState.helperSpecs.filter((spec) => spec.Cmd?.[1] === verb);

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
    databaseName = `ext_gate_be_${suffix}`;
    ownerRole = `ext_be_owner_${suffix}`;
    appRole = `ext_be_app_${suffix}`;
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
    expect(journal[0]?.count).toBe(42);

    const serverId = uuid();
    const adminId = uuid();
    const enrollmentId = uuid();
    const p1 = { packageId: uuid(), releaseId: uuid() };
    const p2 = { packageId: uuid(), releaseId: uuid() };
    const p3 = { packageId: uuid(), releaseId: uuid() };
    const p4 = { packageId: uuid(), releaseId: uuid() };
    const p5 = { packageId: uuid(), releaseId: uuid() };
    const p6 = { packageId: uuid(), releaseId: uuid(), nextReleaseId: uuid() };
    const p7 = { packageId: uuid(), releaseId: uuid() };
    const basePort = 34000 + Math.floor(Math.random() * 500);
    await ownerSql`
      INSERT INTO users (id, email, username, password_hash, role, status, must_change_password)
      VALUES (${adminId}, ${`ext-be-admin-${suffix}@example.com`}, ${`ext-be-admin-${suffix}`}, 'not-used', 'ADMIN', 'ACTIVE', false)
    `;
    await ownerSql`
      INSERT INTO servers (id, name, provider, version, port, container_id, status, owner_id, access_type, online_mode)
      VALUES (${serverId}, ${`ext-be-paper-${suffix}`}, 'PAPER', '1.21.1', ${basePort}, ${SERVER_CONTAINER_ID}, 'STOPPED', ${adminId}, 'OPEN', true)
    `;
    await ownerSql`
      INSERT INTO server_extension_enrollments (server_id, enrollment_id, profile, binding_generation, recovery_hold)
      VALUES (${serverId}, ${enrollmentId}, 'paper', 'gen-1', false)
    `;
    await ownerSql`
      INSERT INTO server_extension_sets (server_id, revision, last_finalized_at)
      VALUES (${serverId}, ${sha('set-revision')}, now())
    `;

    const catalog = {
      version: 1,
      releases: [
        releaseFor(p1.packageId, p1.releaseId, [serverId], 'plugin-p1', '1.0.0'),
        releaseFor(p2.packageId, p2.releaseId, [serverId], 'plugin-p2', '1.0.0'),
        releaseFor(p3.packageId, p3.releaseId, [serverId], 'plugin-p3', '1.0.0'),
        releaseFor(p4.packageId, p4.releaseId, [serverId], 'plugin-p4', '1.0.0'),
        releaseFor(p5.packageId, p5.releaseId, [serverId], 'plugin-p5', '1.0.0'),
        releaseFor(p6.packageId, p6.releaseId, [serverId], 'plugin-p6', '1.0.0'),
        releaseFor(p6.packageId, p6.nextReleaseId, [serverId], 'plugin-p6b', '2.0.0'),
        releaseFor(p7.packageId, p7.releaseId, [serverId], 'plugin-p7', '1.0.0'),
      ],
    };
    const catalogJson = JSON.stringify(catalog);

    fixtureParent = await fsp.mkdtemp(path.join(os.tmpdir(), 'extensions-effect-e2e-'));
    const controlRoot = path.join(fixtureParent, 'control');
    const stateRoot = path.join(fixtureParent, 'state');
    const bindSource = path.join(fixtureParent, 'mc-data');
    await fsp.mkdir(stateRoot, { mode: 0o700 });
    await fsp.chmod(stateRoot, 0o700);
    await fsp.mkdir(path.join(fixtureParent, 'inbox'), { mode: 0o711 });
    await fsp.chmod(path.join(fixtureParent, 'inbox'), 0o711);
    await fsp.mkdir(path.join(bindSource, serverId, 'plugins'), { recursive: true, mode: 0o755 });
    await fsp.mkdir(path.join(controlRoot, 'enrollments'), { recursive: true, mode: 0o750 });
    await fsp.chmod(controlRoot, 0o750);
    await fsp.chmod(path.join(controlRoot, 'enrollments'), 0o750);
    await writeControlFile(controlRoot, 'deployment.json', {
      version: 1,
      installationId: INSTALLATION_ID,
    });
    await writeControlFile(controlRoot, 'catalog.json', catalog);
    await writeControlFile(
      controlRoot,
      `enrollments/${serverId}.json`,
      hostRecord(serverId, enrollmentId, SERVER_CONTAINER_ID),
    );
    chownRoot(controlRoot);

    const jwt = new JwtService({ secret: 'extensions-gate-b-effect-e2e-secret-at-least-32' });
    const refreshJti = crypto.randomBytes(32).toString('base64url');
    const refreshToken = jwt.sign(
      { sub: adminId, type: 'refresh', jti: refreshJti },
      { expiresIn: '7d' },
    );
    await ownerSql`
      INSERT INTO refresh_tokens (id, token_id_hash, user_id, expires_at)
      VALUES (${uuid()}, ${sha(refreshJti)}, ${adminId}, now() + interval '7 days')
    `;
    const access = jwt.sign(
      { sub: adminId, username: `ext-be-admin-${suffix}`, type: 'access' },
      { expiresIn: '15m' },
    );
    fixture = {
      serverId,
      enrollmentId,
      adminId,
      adminCookie: `access_token=${access}; refresh_token=${refreshToken}`,
      controlRoot,
      stateRoot,
      bindSource,
      p1,
      p2,
      p3,
      p4,
      p5,
      p6,
      p7,
      catalogSha: sha(catalogJson),
    };
    const writesOnSnapshot: ExtensionsBootSnapshot = {
      enabled: true,
      writesRequested: true,
      writesEnabled: true,
      controlDir: controlRoot,
      warnings: [],
    };
    offApp = await buildApp(resolveExtensionsBootSnapshot({ get: () => undefined }), controlRoot);
    writesOnApp = await buildApp(writesOnSnapshot, controlRoot);
    dockerStateSeed(writesOnApp, SERVER_CONTAINER_ID);
  });

  const dockerStateSeed = (app: BuiltApp, containerId: string): void => {
    app.dockerState.containers.set(containerId, {
      id: containerId,
      helper: false,
      running: false,
      status: 'exited',
      image: PROFILE.image,
      labels: { 'minepanel.managed': 'true', 'minepanel.server-id': fixture.serverId },
      mounts: [],
      exitCode: 0,
      logs: '',
      restartPolicyName: 'no',
      startedAt: '2026-01-01T00:00:00.000000000Z',
      finishedAt: '2026-01-01T00:01:00.000000000Z',
    });
  };

  /** D-8 current-run evidence for the stopped managed container. */
  const setRunWindow = (containerId: string, startedMsAgo: number, finishedMsAgo: number): void => {
    const entry = writesOnApp.dockerState.containers.get(containerId);
    if (entry === undefined) throw new Error('missing managed container fixture');
    entry.startedAt = new Date(Date.now() - startedMsAgo).toISOString();
    entry.finishedAt = new Date(Date.now() - finishedMsAgo).toISOString();
  };

  /** Seeds one SUCCEEDED same-server backup row for the D-8 evidence path. */
  const seedD8Backup = async (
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
        ${id}, ${fixture.serverId}, ${fixture.adminId}, ${uuid()}, ${containerId},
        '1.21.1', 20000000000, 'SUCCEEDED', ${finishedAt},
        ${createdAt}, ${startedAt}, ${finishedAt}, ${finishedAt}, 2048, 4096,
        1024, 3, ${'c'.repeat(64)}, ${'d'.repeat(64)}
      )
    `;
    return id;
  };

  beforeEach(() => {
    writesOnApp.dockerState.helperSpecs.length = 0;
    writesOnApp.dockerState.publishMode = 'ok';
    writesOnApp.dockerState.scanRefusal = null;
    writesOnApp.dbSpy.mockClear();
    dockerStateSeed(writesOnApp, SERVER_CONTAINER_ID);
  });

  afterAll(async () => {
    await writesOnApp?.app.close().catch(() => undefined);
    await offApp?.app.close().catch(() => undefined);
    if (appSql !== undefined) await appSql.end().catch(() => undefined);
    if (ownerSql !== undefined) await ownerSql.end().catch(() => undefined);
    if (adminSql !== undefined && databaseName !== undefined) {
      await adminSql.unsafe(`DROP DATABASE IF EXISTS "${databaseName}"`).catch(() => undefined);
      for (const role of [appRole, ownerRole]) {
        if (role === undefined) continue;
        await adminSql.unsafe(`DROP OWNED BY "${role}"`).catch(() => undefined);
        await adminSql.unsafe(`DROP ROLE IF EXISTS "${role}"`).catch(() => undefined);
      }
      await adminSql.end().catch(() => undefined);
    }
    restoreOwnership(fixtureParent);
    if (fixtureParent !== undefined) {
      await fsp.rm(fixtureParent, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('does zero effect work with the write path off or flags off', async () => {
    const result = await offApp.effect.executeOperation(uuid());
    expect(result).toMatchObject({ ok: false, refusal: 'WRITES_DISABLED' });
    expect(offApp.dbSpy).not.toHaveBeenCalled();
    expect(helperRuns).not.toHaveBeenCalled();
  });

  it('runs admitted install -> effect -> SUCCEEDED with terminal inventory projection, audit/event and no replay', async () => {
    const beforeRevision = await setRevision();
    const operationId = await admit({
      action: 'install',
      packageId: fixture.p1.packageId,
      releaseId: fixture.p1.releaseId,
      confirm: true,
    });
    const [admittedRow] = await operationRow(operationId);
    expect(admittedRow?.state).toBe('ADMITTED');
    expect(admittedRow?.refresh_row_id).not.toBeNull();

    const result = await writesOnApp.effect.executeOperation(operationId);
    expect(result).toMatchObject({ ok: true, state: 'SUCCEEDED', entries: 0 });

    const [row] = await operationRow(operationId);
    expect(row).toMatchObject({ state: 'SUCCEEDED', reason: null });
    expect(row?.finished_at).not.toBeNull();

    const [slot] = await slotRow(fixture.p1.packageId);
    expect(slot).toMatchObject({
      release_id: fixture.p1.releaseId,
      digest: sha(`${fixture.p1.releaseId}-bytes`),
      size_bytes: '2048',
      state: 'disabled',
      live_leaf: `mp-${fixture.p1.packageId}.jar`,
      last_operation_id: operationId,
      predecessor_release_id: null,
      predecessor_backup_id: null,
      predecessor_receipt_sha256: null,
      protected_until_boot: false,
    });
    expect(await setRevision()).not.toBe(beforeRevision);

    const audit = await auditTransitions(operationId);
    expect(audit.map((entry) => `${entry.from_state}->${entry.to_state}`)).toEqual([
      'ADMITTED->STAGED',
      'STAGED->PUBLISH_INTENT',
      'PUBLISH_INTENT->RUNNING',
      'RUNNING->SUCCEEDED',
    ]);
    expect(audit.at(-1)).toMatchObject({ outcome: 'SUCCESS' });
    expect(await auditStageRows(operationId)).toEqual([
      { stage: 'custody', verb: 'intake', outcome: 'SUCCESS' },
      { stage: 'custody', verb: 'journal', outcome: 'SUCCESS' },
      { stage: 'custody', verb: 'publish', outcome: 'SUCCESS' },
    ]);
    const intentAudits = await ownerSql<{ action: string; state: string | null }[]>`
      SELECT action, metadata->>'state' AS state FROM audit_log
      WHERE target_id = ${operationId} AND action = 'server.extension.intent'
    `;
    expect(intentAudits).toEqual([{ action: 'server.extension.intent', state: 'ADMITTED' }]);
    const events = await eventTransitions(operationId);
    expect(events.map((entry) => `${entry.from_state ?? 'NONE'}->${entry.to_state}`)).toEqual([
      'NONE->ADMITTED',
      'ADMITTED->STAGED',
      'STAGED->PUBLISH_INTENT',
      'PUBLISH_INTENT->RUNNING',
      'RUNNING->SUCCEEDED',
    ]);

    // Helper order and trusted publish request: intake (STAGED) -> journal
    // (PUBLISH_INTENT) -> publish (install disabled) -> prestart scan.
    expect(writesOnApp.dockerState.helperSpecs.map((spec) => spec.Cmd?.join(' '))).toEqual([
      'custody intake',
      'custody journal',
      'custody publish',
      'prestart',
    ]);
    const publishSpec = helperSpecs(writesOnApp, 'publish')[0];
    const publishEnv = envMap(publishSpec?.Env);
    expect(publishEnv).toMatchObject({
      FS_CUSTODY_ACTION: 'install',
      FS_CUSTODY_TARGET_ENABLED: 'false',
      FS_CUSTODY_TARGET_STATE: 'stopped',
      FS_CUSTODY_LIVE_ROOT: '/loader',
      FS_CUSTODY_LIVE_DEVICE: LOADER_DEVICE,
      FS_CUSTODY_LIVE_INODE: LOADER_INODE,
      FS_CUSTODY_PHASE: 'SUCCEEDED',
      FS_CUSTODY_SHA256: sha(`${fixture.p1.releaseId}-bytes`),
      FS_CUSTODY_BYTES: '2048',
    });
    expect(publishEnv.FS_CUSTODY_PREVIOUS_LEAF).toBeUndefined();
    expect(publishSpec?.Binds).toEqual([
      `${fixture.bindSource}/${fixture.serverId}/plugins:/loader:rw`,
      `${fixture.stateRoot}:/state:rw`,
    ]);
    expect(publishSpec?.User).toBe('1000:1000');
    const scanSpec = writesOnApp.dockerState.helperSpecs.at(-1);
    expect(envMap(scanSpec?.Env).FS_PRESTART_EXPECTED_COUNT).toBe('0');

    // Inventory read reflects the projection with the new revision.
    const inventory = await request(writesOnApp.app.getHttpServer())
      .get(basePath())
      .set('Cookie', fixture.adminCookie)
      .set('X-Forwarded-For', nextIp());
    expect(inventory.status).toBe(200);
    expect(inventory.body.items).toEqual([
      {
        packageId: fixture.p1.packageId,
        releaseId: fixture.p1.releaseId,
        state: 'disabled',
        rollback: null,
      },
    ]);

    // A second pass on a terminal operation claims nothing and never repeats
    // the effect or the audit/event trail.
    const auditBefore = (await auditTransitions(operationId)).length;
    const helperBefore = writesOnApp.dockerState.helperSpecs.length;
    const replay = await writesOnApp.effect.executeOperation(operationId);
    expect(replay).toMatchObject({ ok: false, stage: 'claim', refusal: 'OPERATION_STALE' });
    expect(writesOnApp.dockerState.helperSpecs).toHaveLength(helperBefore);
    expect((await auditTransitions(operationId)).length).toBe(auditBefore);
  });

  it('enables and disables through the real effect and projects each terminal state', async () => {
    const enableId = await admit({
      action: 'enable',
      packageId: fixture.p1.packageId,
      confirm: true,
    });
    const enabled = await writesOnApp.effect.executeOperation(enableId);
    expect(enabled).toMatchObject({ ok: true, state: 'SUCCEEDED', entries: 1 });
    expect((await slotRow(fixture.p1.packageId))[0]).toMatchObject({
      state: 'enabled',
      release_id: fixture.p1.releaseId,
      predecessor_release_id: null,
    });
    const enablePublish = helperSpecs(writesOnApp, 'publish')[0];
    const enableEnv = envMap(enablePublish?.Env);
    expect(enableEnv).toMatchObject({
      FS_CUSTODY_ACTION: 'enable',
      FS_CUSTODY_TARGET_ENABLED: 'true',
      FS_CUSTODY_SHA256: sha(`${fixture.p1.releaseId}-bytes`),
    });
    expect(enableEnv.FS_CUSTODY_PREVIOUS_LEAF).toBeUndefined();
    const enableScan = writesOnApp.dockerState.helperSpecs.at(-1);
    expect(envMap(enableScan?.Env).FS_PRESTART_EXPECTED_COUNT).toBe('1');

    writesOnApp.dockerState.helperSpecs.length = 0;
    const disableId = await admit({
      action: 'disable',
      packageId: fixture.p1.packageId,
      confirm: true,
    });
    const disabled = await writesOnApp.effect.executeOperation(disableId);
    expect(disabled).toMatchObject({ ok: true, state: 'SUCCEEDED', entries: 0 });
    expect((await slotRow(fixture.p1.packageId))[0]).toMatchObject({ state: 'disabled' });
    const disableEnv = envMap(helperSpecs(writesOnApp, 'publish')[0]?.Env);
    expect(disableEnv).toMatchObject({
      FS_CUSTODY_ACTION: 'disable',
      FS_CUSTODY_TARGET_ENABLED: 'false',
      FS_CUSTODY_PREVIOUS_LEAF: `mp-${fixture.p1.packageId}.jar`,
      FS_CUSTODY_PREVIOUS_SHA256: sha(`${fixture.p1.releaseId}-bytes`),
      FS_CUSTODY_PREVIOUS_BYTES: '2048',
      FS_CUSTODY_PREVIOUS_INODE: '0',
      FS_CUSTODY_PREVIOUS_DEVICE: '0',
    });
    expect(writesOnApp.dockerState.helperSpecs.map((spec) => spec.Cmd?.join(' '))).toEqual([
      'custody journal',
      'custody journal',
      'custody publish',
      'prestart',
    ]);
  });

  it('refuses pre-effect when the live refresh row is expired, with zero helper calls', async () => {
    const operationId = await admit({
      action: 'install',
      packageId: fixture.p2.packageId,
      releaseId: fixture.p2.releaseId,
      confirm: true,
    });
    const [row] = await operationRow(operationId);
    const refreshRowId = row?.refresh_row_id ?? '';
    await ownerSql`
      UPDATE refresh_tokens SET expires_at = now() - interval '1 minute'
      WHERE id = ${refreshRowId}
    `;
    try {
      const result = await writesOnApp.effect.executeOperation(operationId);
      expect(result).toMatchObject({
        ok: false,
        stage: 'recheck',
        refusal: 'AUTHORITY_LOST',
        state: 'FAILED',
      });
      expect(writesOnApp.dockerState.helperSpecs).toHaveLength(0);
      const [settled] = await operationRow(operationId);
      expect(settled).toMatchObject({ state: 'FAILED', reason: 'AUTHORITY_LOST' });
      expect(await slotRow(fixture.p2.packageId)).toHaveLength(0);
    } finally {
      await ownerSql`
        UPDATE refresh_tokens SET expires_at = now() + interval '7 days'
        WHERE id = ${refreshRowId}
      `;
    }
  });

  it('fences AMBIGUOUS when the publish helper times out (no projection, no replay)', async () => {
    const operationId = await admit({
      action: 'install',
      packageId: fixture.p3.packageId,
      releaseId: fixture.p3.releaseId,
      confirm: true,
    });
    writesOnApp.dockerState.publishMode = 'timeout';
    const result = await writesOnApp.effect.executeOperation(operationId);
    expect(result).toMatchObject({
      ok: false,
      stage: 'effect',
      refusal: 'CONTAINER_TIMEOUT',
      state: 'AMBIGUOUS',
    });
    const [row] = await operationRow(operationId);
    expect(row).toMatchObject({ state: 'AMBIGUOUS', reason: 'EFFECT_UNCERTAIN' });
    expect(row?.finished_at).toBeNull();
    expect(await slotRow(fixture.p3.packageId)).toHaveLength(0);
    const audit = await auditTransitions(operationId);
    expect(audit.at(-1)).toMatchObject({ to_state: 'AMBIGUOUS', outcome: 'FAILURE' });
    const events = await eventTransitions(operationId);
    expect(events.at(-1)).toMatchObject({ to_state: 'AMBIGUOUS' });

    const helperBefore = writesOnApp.dockerState.helperSpecs.length;
    const replay = await writesOnApp.effect.executeOperation(operationId);
    expect(replay).toMatchObject({ ok: false, stage: 'claim', refusal: 'OPERATION_STALE' });
    expect(writesOnApp.dockerState.helperSpecs).toHaveLength(helperBefore);
    await resolveOperation(operationId);
  });

  it('fences AMBIGUOUS when post-effect live verification fails', async () => {
    const operationId = await admit({
      action: 'install',
      packageId: fixture.p4.packageId,
      releaseId: fixture.p4.releaseId,
      confirm: true,
    });
    writesOnApp.dockerState.scanRefusal = 'DIGEST_MISMATCH';
    const result = await writesOnApp.effect.executeOperation(operationId);
    expect(result).toMatchObject({
      ok: false,
      stage: 'verify',
      refusal: 'POST_VERIFY_REFUSED',
      state: 'AMBIGUOUS',
    });
    const [row] = await operationRow(operationId);
    expect(row).toMatchObject({ state: 'AMBIGUOUS', reason: 'EFFECT_UNCERTAIN' });
    expect(await slotRow(fixture.p4.packageId)).toHaveLength(0);
    await resolveOperation(operationId);
  });

  it('refuses a quota closure between admission and effect pre-effect with zero helper calls', async () => {
    const operationId = await admit({
      action: 'install',
      packageId: fixture.p5.packageId,
      releaseId: fixture.p5.releaseId,
      confirm: true,
    });
    // Fill the server to the 24-slot ceiling after admission: the effect path
    // must refuse before any stage/custody/helper work.
    const fillers = Array.from(
      { length: 24 },
      (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    );
    for (const packageId of fillers) {
      await ownerSql`
        INSERT INTO server_extensions (
          server_id, package_id, release_id, digest, size_bytes, state, live_leaf
        ) VALUES (
          ${fixture.serverId}, ${packageId}, ${fixture.p1.releaseId},
          ${sha('filler')}, 2048, 'disabled', ${`mp-${packageId}.jar`}
        )
        ON CONFLICT (server_id, package_id) DO NOTHING
      `;
    }
    const result = await writesOnApp.effect.executeOperation(operationId);
    expect(result).toMatchObject({
      ok: false,
      refusal: 'INSUFFICIENT_RESOURCES',
      state: 'FAILED',
    });
    expect(writesOnApp.dockerState.helperSpecs).toHaveLength(0);
    const [row] = await operationRow(operationId);
    expect(row).toMatchObject({ state: 'FAILED', reason: 'INSUFFICIENT_RESOURCES' });
    expect(await slotRow(fixture.p5.packageId)).toHaveLength(0);
    // Drop the synthetic fillers so later cases on the shared server can admit
    // again (the 24-slot ceiling is global per server).
    await ownerSql`
      DELETE FROM server_extensions
      WHERE server_id = ${fixture.serverId}
        AND package_id::text LIKE '00000000-0000-4000-8000-%'
    `;
  });

  it('installs A, updates to B and rolls back to A reusing the verified store leaf', async () => {
    // 1) install A (disabled): the intake seals A's store leaf.
    const installId = await admit({
      action: 'install',
      packageId: fixture.p6.packageId,
      releaseId: fixture.p6.releaseId,
      confirm: true,
    });
    const installed = await writesOnApp.effect.executeOperation(installId);
    expect(installed).toMatchObject({ ok: true, state: 'SUCCEEDED', entries: 0 });
    expect((await slotRow(fixture.p6.packageId))[0]).toMatchObject({
      release_id: fixture.p6.releaseId,
      state: 'disabled',
      predecessor_release_id: null,
    });
    const digestA = sha(`${fixture.p6.releaseId}-bytes`);

    // 2) update to B with real D-8 evidence (stopped run + SUCCEEDED backup).
    const backupId = await seedD8Backup(SERVER_CONTAINER_ID, {
      createdAtMs: 240_000,
      startedAtMs: 120_000,
      finishedAtMs: 60_000,
    });
    setRunWindow(SERVER_CONTAINER_ID, 300_000, 200_000);
    const updateId = await admit({
      action: 'update',
      packageId: fixture.p6.packageId,
      releaseId: fixture.p6.nextReleaseId,
      backupId,
      confirm: true,
    });
    const updated = await writesOnApp.effect.executeOperation(updateId);
    expect(updated).toMatchObject({ ok: true, state: 'SUCCEEDED', entries: 0 });
    const [updatedSlot] = await slotRow(fixture.p6.packageId);
    expect(updatedSlot).toMatchObject({
      release_id: fixture.p6.nextReleaseId,
      digest: sha(`${fixture.p6.nextReleaseId}-bytes`),
      state: 'disabled',
      predecessor_release_id: fixture.p6.releaseId,
      predecessor_backup_id: backupId,
    });
    expect(updatedSlot?.predecessor_receipt_sha256).toMatch(/^[0-9a-f]{64}$/u);

    // 3) rollback to A: the re-intake of A's digest is a verified repeat.
    writesOnApp.dockerState.helperSpecs.length = 0;
    const rollbackId = await admit({
      action: 'rollback',
      packageId: fixture.p6.packageId,
      releaseId: fixture.p6.releaseId,
      backupId,
      confirm: true,
    });
    const rolledBack = await writesOnApp.effect.executeOperation(rollbackId);
    expect(rolledBack).toMatchObject({ ok: true, state: 'SUCCEEDED', entries: 0 });
    const [finalSlot] = await slotRow(fixture.p6.packageId);
    expect(finalSlot).toMatchObject({
      release_id: fixture.p6.releaseId,
      digest: digestA,
      state: 'disabled',
      predecessor_release_id: null,
      predecessor_backup_id: null,
      predecessor_receipt_sha256: null,
    });
    const rollbackIntake = helperSpecs(writesOnApp, 'intake')[0];
    expect(envMap(rollbackIntake?.Env)).toMatchObject({
      FS_CUSTODY_SHA256: digestA,
      FS_CUSTODY_RELEASE_ID: fixture.p6.releaseId,
    });
    // Rollback order: D-8 pair/checkpoint verification at admission and at the
    // dispatch rechecks, the intake (verified repeat), the intent journal, the
    // publish/rollback and the post-effect prestart scan.
    expect(writesOnApp.dockerState.helperSpecs.map((spec) => spec.Cmd?.join(' '))).toEqual([
      'verify-pair',
      'custody verify',
      'verify-pair',
      'custody verify',
      'custody intake',
      'custody journal',
      'verify-pair',
      'custody verify',
      'custody publish',
      'prestart',
    ]);
  });

  it('retries an install after a refused publish using the verified store leaf', async () => {
    const firstId = await admit({
      action: 'install',
      packageId: fixture.p7.packageId,
      releaseId: fixture.p7.releaseId,
      confirm: true,
    });
    writesOnApp.dockerState.publishMode = { refusal: 'LIVE_LEAF_UNEXPECTED' };
    const failed = await writesOnApp.effect.executeOperation(firstId);
    expect(failed).toMatchObject({
      ok: false,
      stage: 'effect',
      refusal: 'LIVE_TREE_REFUSED',
      state: 'FAILED',
    });
    const [failedRow] = await operationRow(firstId);
    expect(failedRow).toMatchObject({ state: 'FAILED', reason: 'HOST_CUSTODY' });
    expect(await slotRow(fixture.p7.packageId)).toHaveLength(0);
    const digest = sha(`${fixture.p7.releaseId}-bytes`);
    const intakeCalls = () =>
      helperSpecs(writesOnApp, 'intake').filter(
        (spec) => envMap(spec.Env).FS_CUSTODY_SHA256 === digest,
      ).length;
    expect(intakeCalls()).toBe(1);

    writesOnApp.dockerState.publishMode = 'ok';
    writesOnApp.dockerState.helperSpecs.length = 0;
    const retryId = await admit({
      action: 'install',
      packageId: fixture.p7.packageId,
      releaseId: fixture.p7.releaseId,
      confirm: true,
    });
    const retried = await writesOnApp.effect.executeOperation(retryId);
    expect(retried).toMatchObject({ ok: true, state: 'SUCCEEDED', entries: 0 });
    expect((await slotRow(fixture.p7.packageId))[0]).toMatchObject({
      release_id: fixture.p7.releaseId,
      digest,
      state: 'disabled',
    });
    // The retry re-intakes the same digest; the helper reports the verified
    // leaf and the effect completes without a rewrite or a second seal.
    expect(intakeCalls()).toBe(1);
    expect(writesOnApp.dockerState.helperSpecs.map((spec) => spec.Cmd?.join(' '))).toEqual([
      'custody intake',
      'custody journal',
      'custody publish',
      'prestart',
    ]);
  });
});
