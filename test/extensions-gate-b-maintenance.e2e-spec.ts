/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import 'reflect-metadata';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { DRIZZLE, type DrizzleDB } from '../src/db/db.module';
import { runProductionMigrations } from '../src/db/migrate';
import { applyRuntimeGrants, provisionDatabaseRoles } from '../src/db/roles';
import * as schema from '../src/db/schema';
import { DOCKERODE } from '../src/docker/docker.constants';
import { type ExtensionsBootSnapshot } from '../src/extensions/extensions.config';
import { ExtensionsEffectService } from '../src/extensions/extensions-effect.service';
import {
  type ExtensionsMaintenanceContainerProbe,
  type ExtensionsMaintenanceEnv,
  type ExtensionsMaintenanceEnvSource,
  ExtensionsMaintenanceError,
  resolveExtensionsMaintenanceEnv,
} from '../src/extensions/extensions-maintenance';
import {
  buildExtensionsDrainDependencies,
  buildExtensionsMaintenanceModule,
} from '../src/extensions/extensions-maintenance-cli';
import {
  type ExtensionsMaintenanceDrainResult,
  runExtensionsDurableDrain,
  runExtensionsMaintenance,
} from '../src/extensions/extensions-maintenance-runner';
import { extensionWorkerSlotKey } from '../src/extensions/extensions-operation-state';
import { ExtensionsWorkerService } from '../src/extensions/extensions-worker.service';
import {
  acquireExtensionsWorkerGuard,
  type ExtensionsWorkerGuard,
  runExtensionsWorkerLane,
} from '../src/extensions/extensions-worker-cli';
import { assertSafeTestDatabase } from './test-database';

jest.setTimeout(240_000);

const INSTALLATION_ID = 'gate-b-maint-installation';
const SERVER_CONTAINER_ID = 'a'.repeat(64);
const containerIdFor = (serverId: string): string => sha(`container-${serverId}`);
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
const TICKET = 'OPS-2026-9001';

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

const envSourceOf = (
  map: Readonly<Record<string, string | undefined>>,
): ExtensionsMaintenanceEnvSource => ({
  get: (key: string): string | undefined => map[key],
});

interface RoleDatabase {
  readonly databaseName: string;
  readonly ownerRole: string;
  readonly appRole: string;
  readonly ownerUrl: string;
  readonly appUrl: string;
  ownerSql: postgres.Sql;
  appSql: postgres.Sql;
  ownerDb: DrizzleDB;
  appDb: DrizzleDB;
}

const createRoleDatabase = async (
  adminSql: postgres.Sql,
  prefix: string,
): Promise<RoleDatabase> => {
  const parsed = new URL(assertSafeTestDatabase());
  const host = parsed.hostname;
  const port = parsed.port.length > 0 ? parsed.port : '5432';
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 8);
  const databaseName = `${prefix}_${suffix}`;
  const ownerRole = `${prefix}_owner_${suffix}`;
  const appRole = `${prefix}_app_${suffix}`;
  await adminSql.unsafe(`CREATE DATABASE "${databaseName}"`);
  // The admin URL needs a non-empty password for role-URL validation; reuse
  // the throwaway server password when present, else a per-database sentinel
  // (trust authentication ignores it).
  const adminPassword = parsed.password.length > 0 ? parsed.password : `admin_${suffix}`;
  const adminBaseWithPassword = `${parsed.protocol}//${parsed.username}:${adminPassword}@${host}:${port}`;
  const adminUrl = `${adminBaseWithPassword}/${databaseName}`;
  const ownerUrl = `${parsed.protocol}//${ownerRole}:owner_${suffix}@${host}:${port}/${databaseName}`;
  const appUrl = `${parsed.protocol}//${appRole}:app_${suffix}@${host}:${port}/${databaseName}`;
  await provisionDatabaseRoles({ adminUrl, ownerUrl, appUrl });
  const realMigrations = path.resolve(process.cwd(), 'drizzle');
  await runProductionMigrations(ownerUrl, realMigrations);
  await applyRuntimeGrants(ownerUrl, { appRole });
  await applyRuntimeGrants(ownerUrl, { appRole });
  const ownerSql = postgres(ownerUrl, { max: 2, onnotice: () => {} });
  const appSql = postgres(appUrl, { max: 2, onnotice: () => {} });
  const journal = await ownerSql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations
  `;
  expect(journal[0]?.count).toBe(43);
  const ownerDb = drizzle(ownerSql, { schema }) as unknown as DrizzleDB;
  const appDb = drizzle(appSql, { schema }) as unknown as DrizzleDB;
  return {
    databaseName,
    ownerRole,
    appRole,
    ownerUrl,
    appUrl,
    ownerSql,
    appSql,
    ownerDb,
    appDb,
  };
};

interface ProbeFixture {
  mode:
    | 'stopped'
    | 'running'
    | 'paused'
    | 'not_found'
    | 'unavailable'
    | 'restart_policy'
    | 'unmanaged';
  readonly serverId: string;
}

const makeProbe = (
  serverId: string,
): { readonly state: ProbeFixture; readonly probe: ExtensionsMaintenanceContainerProbe } => {
  const state: ProbeFixture = { mode: 'stopped', serverId };
  const probe: ExtensionsMaintenanceContainerProbe = {
    inspectRun: async (containerId: string) => {
      if (state.mode === 'not_found') return { kind: 'not_found' };
      if (state.mode === 'unavailable') return { kind: 'unavailable' };
      return {
        kind: 'ok',
        run: {
          id: containerId,
          managedLabel: state.mode === 'unmanaged' ? null : 'true',
          serverIdLabel: state.serverId,
          status: state.mode === 'running' ? 'running' : 'exited',
          running: state.mode === 'running',
          paused: state.mode === 'paused',
          restarting: false,
          dead: false,
          pid: state.mode === 'running' ? 1234 : 0,
          restartPolicyName: state.mode === 'restart_policy' ? 'unless-stopped' : 'no',
          startedAt: '2026-12-27T09:00:00Z',
          finishedAt: '2026-12-27T09:30:00Z',
        },
      };
    },
  };
  return { state, probe };
};

const hostRecordOf = (input: {
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly state: 'active' | 'retiring' | 'retired';
  readonly recoveryHold: boolean;
  readonly bindingGeneration?: string;
  readonly attestedAt?: string;
  readonly containerId?: string;
}) => ({
  version: 1,
  installationId: INSTALLATION_ID,
  serverId: input.serverId,
  enrollmentId: input.enrollmentId,
  state: input.state,
  recoveryHold: input.recoveryHold,
  bindingGeneration: input.bindingGeneration ?? 'gen-1',
  attestedAt: input.attestedAt ?? '2026-12-27T10:00:00.000Z',
  profile: PROFILE,
  containerId: input.containerId ?? SERVER_CONTAINER_ID,
  dataBind: { device: LOADER_DEVICE, inode: LOADER_INODE },
  loaderBind: { device: LOADER_DEVICE, inode: LOADER_INODE },
});

const LEAF_BYTES = 2048;

/** Deterministic 2 KiB fixture artifact bytes for one release. */
const leafContent = (releaseId: string): Buffer => {
  const marker = Buffer.from(`\n${releaseId}\n`, 'utf8');
  return Buffer.concat([Buffer.alloc(LEAF_BYTES - marker.length, 0x2a), marker]);
};

/** Real SHA-256 of the sealed fixture leaf (the inspector rehashes it). */
const leafDigest = (releaseId: string): string =>
  crypto.createHash('sha256').update(leafContent(releaseId)).digest('hex');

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
  bytes: LEAF_BYTES,
  sha256: leafDigest(releaseId),
  requires: [],
  conflicts: [],
  provenance: 'operator-vetted',
  license: 'MIT',
});

/** Writes the sealed off-tree store leaf for one release (0400, one link). */
const materializeLeaf = async (
  stateRoot: string,
  serverId: string,
  packageId: string,
  releaseId: string,
): Promise<void> => {
  const dir = path.join(stateRoot, serverId, 'packages', packageId);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `${leafDigest(releaseId)}.jar`);
  await fsp.rm(target, { force: true });
  await fsp.writeFile(target, leafContent(releaseId), { mode: 0o400 });
  await fsp.chmod(target, 0o400);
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
  waitError?: Error;
}

interface HelperState {
  readonly containers: Map<string, MockContainer>;
  helperSpecs: Array<{ Cmd?: string[]; Env?: string[] }>;
  publishMode?: 'ok' | 'timeout';
  counter: number;
  /** Override for the bounded storage-probe helper receipt (design §4). */
  probeReceipt?: Record<string, unknown>;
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

const makeDockerode = (state: HelperState) => {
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
      entry.running = false;
      entry.status = 'exited';
      if (entry.waitError !== undefined) throw entry.waitError;
      return { StatusCode: entry.exitCode };
    }),
    logs: jest.fn(async () => Buffer.from(entry.logs, 'utf8')),
    inspect: jest.fn(async () => {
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
        Config: { Image: entry.image, Labels: entry.labels },
        HostConfig: { RestartPolicy: { Name: 'no' } },
        State: {
          Status: entry.status,
          Running: entry.running,
          Paused: false,
          Restarting: false,
          Dead: false,
          Pid: entry.running ? 1234 : 0,
          StartedAt: '2026-12-27T09:00:00Z',
          FinishedAt: '2026-12-27T09:30:00Z',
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
    if (cmd?.[0] === 'storage-probe') {
      return {
        exitCode: 0,
        logs: jsonLine({
          version: 1,
          status: 'OK',
          policy: env.FS_STORAGE_PROBE_POLICY,
          serverId: env.FS_STORAGE_PROBE_SERVER_ID,
          hostFreeBytes: 2 * 1024 * 1024 * 1024,
          hostFreeInodes: 4096,
          projectUsedBytes: 1024,
          projectUsedInodes: 4,
          loaderEntries: 1,
          ...state.probeReceipt,
        }),
      };
    }
    if (cmd?.[0] === 'inspect') {
      const idList = (value: string | undefined): string[] =>
        (value ?? '').split(',').filter((id) => id.length > 0);
      return {
        exitCode: 0,
        logs: jsonLine({
          version: 1,
          status: 'OK',
          policy: env.FS_INSPECT_POLICY,
          serverId: env.FS_INSPECT_SERVER_ID,
          operationId: env.FS_INSPECT_OPERATION_ID,
          slotSha256: env.FS_INSPECT_SHA256,
          slotBytes: Number(env.FS_INSPECT_BYTES),
          profile: env.FS_INSPECT_PROFILE,
          kind: env.FS_INSPECT_PROFILE === 'fabric' ? 'fabric_mod_json' : 'paper_plugin_yml',
          loaderIds: idList(env.FS_INSPECT_LOADER_IDS),
          artifactVersion: env.FS_INSPECT_VERSION,
          requires: idList(env.FS_INSPECT_REQUIRES),
          conflicts: idList(env.FS_INSPECT_CONFLICTS),
          entryClass: 'com.example.Main',
          zipEntries: 3,
          expandedBytes: 4096,
          descriptorBytes: 128,
        }),
      };
    }
    if (cmd?.[0] === 'custody' && cmd[1] === 'intake') {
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
          store: 'created',
          journal: 'written',
          phase: env.FS_CUSTODY_PHASE,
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
        env: envMap(spec.Env as string[] | undefined),
        mounts: (hostConfig.Binds ?? []).map(parseBind),
        exitCode: outcome.exitCode,
        logs: outcome.logs,
      };
      if (outcome.waitError !== undefined) entry.waitError = outcome.waitError;
      state.containers.set(id, entry);
      state.helperSpecs.push({ Cmd: cmd, Env: spec.Env as string[] | undefined });
      return { id };
    }),
  };
};

describe('Item 14 Gate B extensions maintenance and durable drain (PostgreSQL 16 e2e, runtime roles)', () => {
  let adminSql: postgres.Sql;
  let fixtures: string;
  let partA: RoleDatabase;
  let partB: RoleDatabase;
  let serverPort = 36000;
  const nextPort = (): number => {
    serverPort += 1;
    return serverPort;
  };
  let drainApp: { close: () => Promise<void> } | null = null;
  let drainEffect: ExtensionsEffectService;
  let drainWorker: ExtensionsWorkerService;
  let drainDb: DrizzleDB;
  let drainDockerState: HelperState;

  const operationRow = async (operationId: string) => {
    const rows = await partB.ownerSql<
      { state: string; reason: string | null; finished_at: string | null; attempts: number }[]
    >`SELECT state, reason, finished_at::text AS finished_at, attempts
      FROM server_extension_operations WHERE id = ${operationId}`;
    return rows[0];
  };

  const setRevisionB = async (): Promise<string> => {
    const rows = await partB.ownerSql<{ revision: string }[]>`
      SELECT revision FROM server_extension_sets WHERE server_id = ${partBServerId}
    `;
    return rows[0]?.revision ?? '';
  };

  const seedOperation = async (
    operationId: string,
    input: {
      readonly action: string;
      readonly packageIndex: number;
      readonly state: string;
      readonly attempts?: number;
      readonly incarnation?: string;
      readonly deadlineInPast?: boolean;
      readonly deadlineOffsetSeconds?: number;
      readonly finishedAt?: string;
    },
  ): Promise<void> => {
    const pkg = partBPackages[input.packageIndex];
    if (pkg === undefined) throw new Error('missing package fixture');
    const deadline =
      input.deadlineOffsetSeconds !== undefined
        ? new Date(Date.now() + input.deadlineOffsetSeconds * 1000).toISOString()
        : input.deadlineInPast === true
          ? new Date(Date.now() - 1000).toISOString()
          : null;
    await partB.ownerSql`
      INSERT INTO server_extension_operations (
        id, server_id, enrollment_id, actor_id, idempotency_key, action, package_id,
        release_id, state, reason, refresh_row_id, intent_hash, catalog_revision,
        target_container_id, worker_slot_key, attempts, incarnation, deadline_at,
        access_expires_at, created_at, finished_at
      ) VALUES (
        ${operationId}, ${partBServerId}, ${partBEnrollmentId}, ${partBAdminId},
        ${uuid()}, ${input.action}, ${pkg.packageId}, ${pkg.releaseId}, ${input.state},
        NULL, ${partBAdminTokenRowId}, ${sha(`intent-${operationId}`)}, ${partBCatalogSha},
        ${partBContainerId}, ${extensionWorkerSlotKey(INSTALLATION_ID)},
        ${input.attempts ?? 0}, ${input.incarnation ?? null}, ${deadline}::timestamptz,
        clock_timestamp() + interval '15 minutes',
        coalesce(${input.finishedAt ?? null}::timestamptz - interval '1 second', clock_timestamp()),
        ${input.finishedAt ?? null}::timestamptz
      )
    `;
  };

  const createServerRow = async (
    db: RoleDatabase,
    adminId: string,
    options: {
      readonly provider?: string;
      readonly version?: string;
      readonly status?: string;
    } = {},
  ): Promise<string> => {
    const serverId = uuid();
    await db.ownerSql`
      INSERT INTO servers (id, name, provider, version, port, container_id, status, owner_id, access_type, online_mode)
      VALUES (${serverId}, ${`maint-${serverId.slice(0, 8)}`}, ${options.provider ?? 'PAPER'},
        ${options.version ?? '1.21.1'}, ${nextPort()}, ${containerIdFor(serverId)},
        ${options.status ?? 'STOPPED'}, ${adminId}, 'OPEN', true)
    `;
    return serverId;
  };

  const createAdmin = async (db: RoleDatabase): Promise<string> => {
    const adminId = uuid();
    const suffix = adminId.slice(0, 8);
    await db.ownerSql`
      INSERT INTO users (id, email, username, password_hash, role, status, must_change_password)
      VALUES (${adminId}, ${`maint-admin-${suffix}@example.com`}, ${`maint-admin-${suffix}`},
        'not-used', 'ADMIN', 'ACTIVE', false)
    `;
    return adminId;
  };

  interface PartAFixture {
    readonly serverId: string;
    readonly probeState: ProbeFixture;
    readonly probe: ExtensionsMaintenanceContainerProbe;
    readonly env: ExtensionsMaintenanceEnv;
    readonly envMap: Record<string, string>;
    readonly loaderDir: string;
    readonly dataDir: string;
    readonly stateServerDir: string;
    readonly custodyDir: string;
    readonly controlDir: string;
  }

  const partAEnvMap = (overrides: Record<string, string> = {}): Record<string, string> => ({
    EXTENSIONS_MAINTENANCE_DATABASE_URL: partA.ownerUrl,
    FS_DEPLOYMENT_ID: INSTALLATION_ID,
    SERVER_EXTENSIONS_CONTROL_DIR: path.join(fixtures, 'a-control'),
    SERVER_EXTENSIONS_STATE_DIR: path.join(fixtures, 'a-state'),
    MC_DATA_BIND_SOURCE: path.join(fixtures, 'a-data'),
    ...overrides,
  });

  const prepareTarget = async (
    overrides: {
      readonly provider?: string;
      readonly version?: string;
      readonly status?: string;
      readonly controlDir?: string;
      readonly stateDir?: string;
      readonly bindSource?: string;
      readonly createLoaderDir?: boolean;
    } = {},
  ): Promise<PartAFixture> => {
    const serverId = await createServerRow(partA, partAAdminId, overrides);
    const bindSource = overrides.bindSource ?? path.join(fixtures, 'a-data');
    const controlDir = overrides.controlDir ?? path.join(fixtures, 'a-control');
    const stateDir = overrides.stateDir ?? path.join(fixtures, 'a-state');
    const custodyDir = path.join(fixtures, 'a-custody');
    const dataDir = path.join(bindSource, serverId);
    const loaderDir = path.join(dataDir, overrides.provider === 'FABRIC' ? 'mods' : 'plugins');
    if (overrides.createLoaderDir !== false) {
      await fsp.mkdir(loaderDir, { recursive: true, mode: 0o755 });
    }
    const { state: probeState, probe } = makeProbe(serverId);
    const rawEnv = partAEnvMap({
      SERVER_EXTENSIONS_CONTROL_DIR: controlDir,
      SERVER_EXTENSIONS_STATE_DIR: stateDir,
      MC_DATA_BIND_SOURCE: bindSource,
    });
    const env = resolveExtensionsMaintenanceEnv(envSourceOf(rawEnv));
    return {
      serverId,
      probeState,
      probe,
      env,
      envMap: rawEnv,
      loaderDir,
      dataDir,
      stateServerDir: path.join(stateDir, serverId),
      custodyDir,
      controlDir,
    };
  };

  const runA = async (
    target: PartAFixture,
    command: Parameters<typeof runExtensionsMaintenance>[0],
    options: {
      readonly db?: DrizzleDB;
      readonly euid?: number;
      readonly expectedUid?: number;
    } = {},
  ) => {
    const uid = process.getuid?.() ?? 0;
    return runExtensionsMaintenance(command, {
      db: options.db ?? partA.ownerDb,
      env: target.env,
      probe: target.probe,
      expectedUid: options.expectedUid ?? uid,
      euid: options.euid ?? uid,
      now: () => Date.now(),
    });
  };

  const refuseA = async (
    target: PartAFixture,
    command: Parameters<typeof runExtensionsMaintenance>[0],
    refusal: string,
    options: {
      readonly db?: DrizzleDB;
      readonly expectedUid?: number;
      readonly euid?: number;
    } = {},
  ): Promise<void> => {
    let caught: ExtensionsMaintenanceError | null = null;
    try {
      await runA(target, command, options);
    } catch (error) {
      if (error instanceof ExtensionsMaintenanceError) caught = error;
    }
    expect(caught?.refusal).toBe(refusal);
  };

  const releaseEnrollment = async (serverId: string): Promise<void> => {
    await partA.ownerSql`DELETE FROM server_extensions WHERE server_id = ${serverId}`;
    await partA.ownerSql`DELETE FROM server_extension_sets WHERE server_id = ${serverId}`;
    await partA.ownerSql`DELETE FROM server_extension_enrollments WHERE server_id = ${serverId}`;
  };

  const createBackup = async (
    serverId: string,
    containerId: string,
    options: {
      readonly status?: string;
      readonly startedAt?: string;
      readonly finishedAt?: string;
    } = {},
  ): Promise<string> => {
    const backupId = uuid();
    const startedAt = options.startedAt ?? null;
    const finishedAt = options.finishedAt ?? null;
    await partA.ownerSql`
      INSERT INTO server_backups (
        id, server_id, actor_id, idempotency_key, container_id_at_claim,
        minecraft_version_at_claim, archive_budget_bytes, status, deadline_at,
        started_at, finished_at
      ) VALUES (
        ${backupId}, ${serverId}, ${partAAdminId}, ${uuid()}, ${containerId},
        '1.21.1', 1024, ${options.status ?? 'SUCCEEDED'}, now(),
        ${startedAt}::timestamptz,
        coalesce(${finishedAt}::timestamptz, clock_timestamp())
      )
    `;
    return backupId;
  };

  let partAAdminId = '';
  let partBAdminId = '';
  let partBServerId = '';
  let partBEnrollmentId = '';
  let partBContainerId = '';
  let partBControlDir = '';
  let partBStateRoot = '';
  let partBBindSource = '';
  let partBCatalogSha = '';
  let partBAdminTokenRowId = '';
  const partBPackages: Array<{ packageId: string; releaseId: string }> = [];

  beforeAll(async () => {
    process.env.JWT_SECRET ??= 'e2e-jwt-secret-must-be-at-least-some-characters-long';
    process.env.JWT_EXPIRES_IN ??= '15m';
    process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
    process.env.CORS_ORIGIN ??= 'http://localhost:3000';
    const databaseUrl = assertSafeTestDatabase();
    adminSql = postgres(databaseUrl, { max: 2, onnotice: () => {} });
    await adminSql`SELECT 1`;
    fixtures = await fsp.mkdtemp(path.join(os.tmpdir(), 'extensions-maintenance-e2e-'));
    await fsp.chmod(fixtures, 0o711);
    partA = await createRoleDatabase(adminSql, 'ext_gate_bmnt_a');
    partB = await createRoleDatabase(adminSql, 'ext_gate_bmnt_b');
    partAAdminId = await createAdmin(partA);
    partBAdminId = await createAdmin(partB);
    // Part A control/state/data/custody roots owned by the test uid.
    const uid = process.getuid?.() ?? 0;
    const controlDir = path.join(fixtures, 'a-control');
    await fsp.mkdir(path.join(controlDir, 'enrollments'), { recursive: true, mode: 0o750 });
    await fsp.chmod(controlDir, 0o750);
    await fsp.chmod(path.join(controlDir, 'enrollments'), 0o750);
    const marker = path.join(controlDir, 'deployment.json');
    await fsp.writeFile(
      marker,
      `${JSON.stringify({ version: 1, installationId: INSTALLATION_ID })}\n`,
      {
        mode: 0o440,
      },
    );
    await fsp.chmod(marker, 0o440);
    await fsp.mkdir(path.join(fixtures, 'a-state'), { mode: 0o700 });
    await fsp.chmod(path.join(fixtures, 'a-state'), 0o700);
    await fsp.mkdir(path.join(fixtures, 'a-data'), { mode: 0o755 });
    await fsp.mkdir(path.join(fixtures, 'a-custody'), { mode: 0o700 });
    await fsp.chmod(path.join(fixtures, 'a-custody'), 0o700);
    expect(uid).toBeGreaterThanOrEqual(0);
  });

  afterAll(async () => {
    if (drainApp !== null) await drainApp.close().catch(() => undefined);
    drainApp = null;
    for (const db of [partA, partB]) {
      if (db === undefined) continue;
      await db.appSql?.end().catch(() => undefined);
      await db.ownerSql?.end().catch(() => undefined);
      await adminSql.unsafe(`DROP DATABASE IF EXISTS "${db.databaseName}"`).catch(() => undefined);
      for (const role of [db.appRole, db.ownerRole]) {
        await adminSql.unsafe(`DROP OWNED BY "${role}"`).catch(() => undefined);
        await adminSql.unsafe(`DROP ROLE IF EXISTS "${role}"`).catch(() => undefined);
      }
    }
    await adminSql?.end().catch(() => undefined);
    restoreOwnership(fixtures);
    if (fixtures !== undefined) {
      await fsp.rm(fixtures, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  describe('operator maintenance verbs (owner/break-glass role, host custody files)', () => {
    it('enrolls a stopped target: host hold first, DB baseline, release audit and ready record', async () => {
      const target = await prepareTarget();
      const result = await runA(target, {
        verb: 'enroll',
        serverId: target.serverId,
        ticket: TICKET,
      });
      expect(result).toMatchObject({
        ok: true,
        verb: 'enroll',
        serverId: target.serverId,
        state: 'active',
      });
      const recordPath = path.join(target.controlDir, 'enrollments', `${target.serverId}.json`);
      const record = JSON.parse(await fsp.readFile(recordPath, 'utf8'));
      expect(record).toMatchObject({
        serverId: target.serverId,
        installationId: INSTALLATION_ID,
        state: 'active',
        recoveryHold: false,
        enrollmentId: result.enrollmentId,
        containerId: containerIdFor(target.serverId),
        profile: PROFILE,
      });
      expect((await fsp.stat(recordPath)).mode & 0o777).toBe(0o440);
      const enrollment = await partA.ownerSql<
        { enrollment_id: string; binding_generation: string; recovery_hold: boolean }[]
      >`SELECT enrollment_id::text AS enrollment_id, binding_generation, recovery_hold
        FROM server_extension_enrollments WHERE server_id = ${target.serverId}`;
      expect(enrollment[0]?.enrollment_id).toBe(result.enrollmentId);
      expect(enrollment[0]?.recovery_hold).toBe(false);
      expect(enrollment[0]?.binding_generation).toBe(record.bindingGeneration);
      const sets = await partA.ownerSql<{ revision: string }[]>`
        SELECT revision FROM server_extension_sets WHERE server_id = ${target.serverId}
      `;
      expect(sets[0]?.revision).toMatch(/^[0-9a-f]{64}$/u);
      const audits = await partA.ownerSql<
        { outcome: string; metadata: Record<string, unknown> }[]
      >`SELECT outcome, metadata FROM audit_log
        WHERE action = 'server.extension.resolve' AND target_id = ${target.serverId}
        ORDER BY seq`;
      expect(audits.map((row) => row.metadata.phase)).toEqual(['hold', 'release']);
      for (const row of audits) {
        expect(row.outcome).toBe('SUCCESS');
        expect(row.metadata).toMatchObject({
          kind: 'enroll',
          ticket: TICKET,
          serverId: target.serverId,
          installationId: INSTALLATION_ID,
          enrollmentId: result.enrollmentId,
          bindingGeneration: record.bindingGeneration,
          containerId: containerIdFor(target.serverId),
          profile: 'paper',
        });
        const keys = Object.keys(row.metadata);
        expect(keys.some((key) => /digest|sha|bytes|path/i.test(key))).toBe(false);
      }
      await refuseA(
        target,
        { verb: 'enroll', serverId: target.serverId, ticket: TICKET },
        'ALREADY_ENROLLED',
      );
      await releaseEnrollment(target.serverId);
    });

    it('refuses enroll on authority, target, profile, inventory and flag preconditions', async () => {
      const running = await prepareTarget({ status: 'RUNNING' });
      await refuseA(
        running,
        { verb: 'enroll', serverId: running.serverId, ticket: TICKET },
        'SERVER_NOT_STOPPED',
      );
      const wrongVersion = await prepareTarget({ version: '1.20.1' });
      await refuseA(
        wrongVersion,
        { verb: 'enroll', serverId: wrongVersion.serverId, ticket: TICKET },
        'PROFILE_UNSUPPORTED',
      );
      const unsupportedProvider = await prepareTarget({ provider: 'PURPUR' });
      await refuseA(
        unsupportedProvider,
        { verb: 'enroll', serverId: unsupportedProvider.serverId, ticket: TICKET },
        'PROFILE_UNSUPPORTED',
      );
      const missingDir = await prepareTarget({ createLoaderDir: false });
      await refuseA(
        missingDir,
        { verb: 'enroll', serverId: missingDir.serverId, ticket: TICKET },
        'LOADER_DIR_INVALID',
      );
      const nonEmpty = await prepareTarget();
      await fsp.writeFile(path.join(nonEmpty.loaderDir, 'existing.jar'), 'x', { mode: 0o400 });
      await refuseA(
        nonEmpty,
        { verb: 'enroll', serverId: nonEmpty.serverId, ticket: TICKET },
        'EXECUTABLE_INVENTORY_PRESENT',
      );
      const probeCases: Array<ProbeFixture['mode']> = [
        'running',
        'paused',
        'not_found',
        'unavailable',
        'restart_policy',
        'unmanaged',
      ];
      for (const mode of probeCases) {
        const target = await prepareTarget();
        target.probeState.mode = mode;
        const expected = mode === 'unavailable' ? 'TARGET_UNAVAILABLE' : 'TARGET_CHANGED';
        await refuseA(
          target,
          { verb: 'enroll', serverId: target.serverId, ticket: TICKET },
          expected,
        );
      }
      const runtimeRole = await prepareTarget();
      await refuseA(
        runtimeRole,
        { verb: 'enroll', serverId: runtimeRole.serverId, ticket: TICKET },
        'DATABASE_ROLE_INSUFFICIENT',
        { db: partA.appDb },
      );
      const notRoot = await prepareTarget();
      const uid = process.getuid?.() ?? 0;
      await refuseA(
        notRoot,
        { verb: 'enroll', serverId: notRoot.serverId, ticket: TICKET },
        'CUSTODY_NOT_ROOT',
        { expectedUid: uid, euid: uid + 1 },
      );
      const badRoot = path.join(fixtures, 'a-control-bad');
      await fsp.mkdir(path.join(badRoot, 'enrollments'), { recursive: true, mode: 0o750 });
      await fsp.chmod(badRoot, 0o755);
      await fsp.chmod(path.join(badRoot, 'enrollments'), 0o750);
      await fsp.writeFile(
        path.join(badRoot, 'deployment.json'),
        `${JSON.stringify({ version: 1, installationId: INSTALLATION_ID })}\n`,
        { mode: 0o440 },
      );
      const badRootTarget = await prepareTarget({ controlDir: badRoot });
      await refuseA(
        badRootTarget,
        { verb: 'enroll', serverId: badRootTarget.serverId, ticket: TICKET },
        'CUSTODY_UNAVAILABLE',
      );
      const tombstoned = await prepareTarget();
      await fsp.writeFile(
        path.join(fixtures, 'a-control', 'enrollments', `${tombstoned.serverId}.json`),
        `${JSON.stringify(
          hostRecordOf({
            serverId: tombstoned.serverId,
            enrollmentId: uuid(),
            state: 'retired',
            recoveryHold: false,
          }),
        )}\n`,
        { mode: 0o440 },
      );
      await fsp.chmod(
        path.join(fixtures, 'a-control', 'enrollments', `${tombstoned.serverId}.json`),
        0o440,
      );
      await refuseA(
        tombstoned,
        { verb: 'enroll', serverId: tombstoned.serverId, ticket: TICKET },
        'TOMBSTONE_PRESENT',
      );
    });

    it('rebaselines the binding and inventory revision and refuses drift', async () => {
      const target = await prepareTarget();
      const enrolled = await runA(target, {
        verb: 'enroll',
        serverId: target.serverId,
        ticket: TICKET,
      });
      const packageId = uuid();
      const releaseId = uuid();
      const content = Buffer.from('enabled-extension-jar-bytes', 'utf8');
      const digest = sha('enabled-extension-jar-bytes');
      const leafName = `mp-${packageId}.jar`;
      const leafPath = path.join(target.loaderDir, leafName);
      await fsp.writeFile(leafPath, content, { mode: 0o400 });
      await fsp.chmod(leafPath, 0o400);
      await partA.ownerSql`
        INSERT INTO server_extensions (
          server_id, package_id, release_id, digest, size_bytes, state, live_leaf
        ) VALUES (${target.serverId}, ${packageId}, ${releaseId}, ${digest},
          ${content.length}, 'enabled', ${leafName})
      `;
      const beforeRevision = await partA.ownerSql<{ revision: string }[]>`
        SELECT revision FROM server_extension_sets WHERE server_id = ${target.serverId}
      `;
      const rebaselined = await runA(target, {
        verb: 'rebaseline',
        serverId: target.serverId,
        ticket: TICKET,
      });
      expect(rebaselined).toMatchObject({
        ok: true,
        verb: 'rebaseline',
        serverId: target.serverId,
        enrollmentId: enrolled.enrollmentId,
        state: 'active',
      });
      const record = JSON.parse(
        await fsp.readFile(
          path.join(target.controlDir, 'enrollments', `${target.serverId}.json`),
          'utf8',
        ),
      );
      expect(record.recoveryHold).toBe(false);
      expect(record.bindingGeneration).not.toBe('gen-1');
      const enrollment = await partA.ownerSql<
        { binding_generation: string; recovery_hold: boolean }[]
      >`SELECT binding_generation, recovery_hold FROM server_extension_enrollments
        WHERE server_id = ${target.serverId}`;
      expect(enrollment[0]?.binding_generation).toBe(record.bindingGeneration);
      expect(enrollment[0]?.recovery_hold).toBe(false);
      const afterRevision = await partA.ownerSql<{ revision: string }[]>`
        SELECT revision FROM server_extension_sets WHERE server_id = ${target.serverId}
      `;
      expect(afterRevision[0]?.revision).not.toBe(beforeRevision[0]?.revision);
      expect(afterRevision[0]?.revision).toMatch(/^[0-9a-f]{64}$/u);
      const audits = await partA.ownerSql<{ metadata: Record<string, unknown> }[]>`
        SELECT metadata FROM audit_log
        WHERE action = 'server.extension.resolve' AND target_id = ${target.serverId}
          AND metadata->>'kind' = 'rebaseline'
        ORDER BY seq
      `;
      expect(audits.map((row) => row.metadata.phase)).toEqual(['hold', 'release']);
      // Refusals: missing/altered/extra live bytes, active operation, not enrolled.
      await fsp.chmod(leafPath, 0o600);
      await fsp.rm(leafPath);
      await refuseA(
        target,
        { verb: 'rebaseline', serverId: target.serverId, ticket: TICKET },
        'LOADER_INVENTORY_MISMATCH',
      );
      await fsp.writeFile(leafPath, Buffer.from('tampered', 'utf8'), { mode: 0o400 });
      await fsp.chmod(leafPath, 0o400);
      await refuseA(
        target,
        { verb: 'rebaseline', serverId: target.serverId, ticket: TICKET },
        'LOADER_INVENTORY_MISMATCH',
      );
      await fsp.chmod(leafPath, 0o600);
      await fsp.writeFile(leafPath, content, { mode: 0o600 });
      await fsp.chmod(leafPath, 0o400);
      await partA.ownerSql`
        INSERT INTO server_extension_operations (
          id, server_id, enrollment_id, actor_id, idempotency_key, action, package_id,
          release_id, state, intent_hash
        ) VALUES (${uuid()}, ${target.serverId}, ${enrolled.enrollmentId}, ${partAAdminId},
          ${uuid()}, 'install', ${packageId}, ${releaseId}, 'ADMITTED', ${sha('intent')})
      `;
      await refuseA(
        target,
        { verb: 'rebaseline', serverId: target.serverId, ticket: TICKET },
        'OPERATION_ACTIVE',
      );
      const notEnrolled = await prepareTarget();
      await refuseA(
        notEnrolled,
        { verb: 'rebaseline', serverId: notEnrolled.serverId, ticket: TICKET },
        'NOT_ENROLLED',
      );
      const runningRebaseline = await prepareTarget({ status: 'RUNNING' });
      await refuseA(
        runningRebaseline,
        { verb: 'rebaseline', serverId: runningRebaseline.serverId, ticket: TICKET },
        'NOT_ENROLLED',
      );
      // Enroll then make the target RUNNING: rebaseline refuses SERVER_NOT_STOPPED.
      const runningEnrolled = await prepareTarget();
      await runA(runningEnrolled, {
        verb: 'enroll',
        serverId: runningEnrolled.serverId,
        ticket: TICKET,
      });
      await partA.ownerSql`UPDATE servers SET status = 'RUNNING' WHERE id = ${runningEnrolled.serverId}`;
      await refuseA(
        runningEnrolled,
        { verb: 'rebaseline', serverId: runningEnrolled.serverId, ticket: TICKET },
        'SERVER_NOT_STOPPED',
      );
      await partA.ownerSql`
        UPDATE server_extension_operations SET state = 'RESOLVED', finished_at = now()
        WHERE server_id = ${target.serverId}
      `;
      await releaseEnrollment(target.serverId);
      await releaseEnrollment(runningEnrolled.serverId);
    });

    it('retires an enrolled target: retiring hold, escrow move, owner transaction, audit and preserved history', async () => {
      const target = await prepareTarget();
      const enrolled = await runA(target, {
        verb: 'enroll',
        serverId: target.serverId,
        ticket: TICKET,
      });
      const record = JSON.parse(
        await fsp.readFile(
          path.join(target.controlDir, 'enrollments', `${target.serverId}.json`),
          'utf8',
        ),
      );
      // Mark the slot disabled and keep the loader empty (operator removed live files).
      const packageId = uuid();
      await partA.ownerSql`
        INSERT INTO server_extensions (
          server_id, package_id, release_id, digest, size_bytes, state, live_leaf
        ) VALUES (${target.serverId}, ${packageId}, ${uuid()}, ${sha('x')}, 3, 'disabled',
          ${`mp-${packageId}.jar`})
      `;
      // Retained store bytes and journals plus a terminal operation history row.
      await fsp.mkdir(path.join(target.stateServerDir, 'packages', packageId), {
        recursive: true,
        mode: 0o700,
      });
      await fsp.writeFile(
        path.join(target.stateServerDir, 'packages', packageId, `${sha('x')}.jar`),
        'xxx',
        { mode: 0o400 },
      );
      const historyId = uuid();
      await partA.ownerSql`
        INSERT INTO server_extension_operations (
          id, server_id, enrollment_id, actor_id, idempotency_key, action, state,
          intent_hash, finished_at
        ) VALUES (${historyId}, ${target.serverId}, ${enrolled.enrollmentId}, ${partAAdminId},
          ${uuid()}, 'install', 'SUCCEEDED', ${sha('history-intent')}, now())
      `;
      // Refusals first: no backup, pending backup, stale backup, loader content, active op, bad custody dir.
      await refuseA(
        target,
        {
          verb: 'retire',
          serverId: target.serverId,
          ticket: TICKET,
          backupId: uuid(),
          custodyDir: target.custodyDir,
        },
        'BACKUP_REQUIRED',
      );
      const pendingBackup = await createBackup(target.serverId, containerIdFor(target.serverId), {
        status: 'RUNNING',
        startedAt: record.attestedAt,
        finishedAt: record.attestedAt,
      });
      await refuseA(
        target,
        {
          verb: 'retire',
          serverId: target.serverId,
          ticket: TICKET,
          backupId: pendingBackup,
          custodyDir: target.custodyDir,
        },
        'BACKUP_REQUIRED',
      );
      const staleBackup = await createBackup(target.serverId, containerIdFor(target.serverId), {
        startedAt: new Date(Date.parse(record.attestedAt) - 60_000).toISOString(),
        finishedAt: new Date(Date.parse(record.attestedAt) - 1_000).toISOString(),
      });
      await refuseA(
        target,
        {
          verb: 'retire',
          serverId: target.serverId,
          ticket: TICKET,
          backupId: staleBackup,
          custodyDir: target.custodyDir,
        },
        'BACKUP_REQUIRED',
      );
      const backupId = await createBackup(target.serverId, containerIdFor(target.serverId), {
        startedAt: record.attestedAt,
      });
      const intruder = path.join(target.loaderDir, 'leftover.jar');
      await fsp.writeFile(intruder, 'x', { mode: 0o400 });
      await refuseA(
        target,
        {
          verb: 'retire',
          serverId: target.serverId,
          ticket: TICKET,
          backupId,
          custodyDir: target.custodyDir,
        },
        'EXECUTABLE_INVENTORY_PRESENT',
      );
      await fsp.rm(intruder);
      const publicCustody = path.join(fixtures, 'a-custody-public');
      await fsp.mkdir(publicCustody, { mode: 0o755 });
      await fsp.chmod(publicCustody, 0o755);
      await refuseA(
        target,
        {
          verb: 'retire',
          serverId: target.serverId,
          ticket: TICKET,
          backupId,
          custodyDir: publicCustody,
        },
        'ESCROW_INVALID',
      );
      const retired = await runA(target, {
        verb: 'retire',
        serverId: target.serverId,
        ticket: TICKET,
        backupId,
        custodyDir: target.custodyDir,
      });
      expect(retired).toMatchObject({
        ok: true,
        verb: 'retire',
        serverId: target.serverId,
        enrollmentId: enrolled.enrollmentId,
        state: 'retiring',
      });
      const retiringRecord = JSON.parse(
        await fsp.readFile(
          path.join(target.controlDir, 'enrollments', `${target.serverId}.json`),
          'utf8',
        ),
      );
      expect(retiringRecord).toMatchObject({ state: 'retiring', recoveryHold: true });
      const remaining = await partA.ownerSql<
        { enrollments: number; sets: number; items: number; ops: number }[]
      >`SELECT
          (SELECT count(*)::int FROM server_extension_enrollments WHERE server_id = ${target.serverId}) AS enrollments,
          (SELECT count(*)::int FROM server_extension_sets WHERE server_id = ${target.serverId}) AS sets,
          (SELECT count(*)::int FROM server_extensions WHERE server_id = ${target.serverId}) AS items,
          (SELECT count(*)::int FROM server_extension_operations WHERE server_id = ${target.serverId}) AS ops`;
      expect(remaining[0]).toEqual({ enrollments: 0, sets: 0, items: 0, ops: 1 });
      const retireAudit = await partA.ownerSql<
        { id: string; outcome: string; metadata: Record<string, unknown> }[]
      >`SELECT id, outcome, metadata FROM audit_log
        WHERE action = 'server.extension.resolve' AND target_id = ${target.serverId}
          AND metadata->>'kind' = 'retire'
        ORDER BY seq DESC LIMIT 1`;
      expect(retireAudit[0]?.outcome).toBe('SUCCESS');
      expect(retireAudit[0]?.metadata).toMatchObject({
        ticket: TICKET,
        serverId: target.serverId,
        installationId: INSTALLATION_ID,
        enrollmentId: enrolled.enrollmentId,
        bindingGeneration: retiringRecord.bindingGeneration,
        containerId: containerIdFor(target.serverId),
        profile: 'paper',
        backupId,
      });
      const custodyServerRoot = path.join(target.custodyDir, target.serverId);
      const retireIds = await fsp.readdir(custodyServerRoot);
      expect(retireIds).toHaveLength(1);
      const custodyRoot = path.join(custodyServerRoot, retireIds[0] ?? '');
      const evidence = JSON.parse(
        await fsp.readFile(path.join(custodyRoot, 'evidence.json'), 'utf8'),
      );
      expect(evidence).toMatchObject({
        version: 1,
        kind: 'extensions-retire',
        serverId: target.serverId,
        enrollmentId: enrolled.enrollmentId,
        backupId,
        ticket: TICKET,
        stateMoved: true,
      });
      await expect(
        fsp.stat(path.join(custodyRoot, 'state', 'packages', packageId, `${sha('x')}.jar`)),
      ).resolves.toBeDefined();
      await expect(fsp.stat(target.stateServerDir)).rejects.toBeDefined();
      await refuseA(
        target,
        {
          verb: 'retire',
          serverId: target.serverId,
          ticket: TICKET,
          backupId,
          custodyDir: target.custodyDir,
        },
        'CUSTODY_MISMATCH',
      );
      // Tombstone after the committed retirement; idempotent refusal afterwards.
      const tombstoned = await runA(target, {
        verb: 'tombstone',
        serverId: target.serverId,
        ticket: TICKET,
      });
      expect(tombstoned).toMatchObject({
        ok: true,
        verb: 'tombstone',
        serverId: target.serverId,
        enrollmentId: enrolled.enrollmentId,
        state: 'retired',
      });
      const tombstoneRecord = JSON.parse(
        await fsp.readFile(
          path.join(target.controlDir, 'enrollments', `${target.serverId}.json`),
          'utf8',
        ),
      );
      expect(tombstoneRecord).toMatchObject({
        state: 'retired',
        recoveryHold: false,
        enrollmentId: enrolled.enrollmentId,
        bindingGeneration: retiringRecord.bindingGeneration,
        containerId: containerIdFor(target.serverId),
        profile: PROFILE,
      });
      const tombstoneAudit = await partA.ownerSql<
        { metadata: Record<string, unknown> }[]
      >`SELECT metadata FROM audit_log
        WHERE action = 'server.extension.resolve' AND target_id = ${target.serverId}
          AND metadata->>'phase' = 'release'
        ORDER BY seq DESC LIMIT 1`;
      expect(tombstoneAudit[0]?.metadata.retirementAuditId).toBe(retireAudit[0]?.id);
      await refuseA(
        target,
        { verb: 'tombstone', serverId: target.serverId, ticket: TICKET },
        'TOMBSTONE_PRESENT',
      );
    });

    it('refuses retire on active work, tombstone before retirement and missing evidence', async () => {
      const activeTarget = await prepareTarget();
      const enrolled = await runA(activeTarget, {
        verb: 'enroll',
        serverId: activeTarget.serverId,
        ticket: TICKET,
      });
      const record = JSON.parse(
        await fsp.readFile(
          path.join(activeTarget.controlDir, 'enrollments', `${activeTarget.serverId}.json`),
          'utf8',
        ),
      );
      const backupId = await createBackup(
        activeTarget.serverId,
        containerIdFor(activeTarget.serverId),
        {
          startedAt: record.attestedAt,
        },
      );
      await partA.ownerSql`
        INSERT INTO server_extension_operations (
          id, server_id, enrollment_id, actor_id, idempotency_key, action, state,
          intent_hash, reason, deadline_at
        ) VALUES (${uuid()}, ${activeTarget.serverId}, ${enrolled.enrollmentId}, ${partAAdminId},
          ${uuid()}, 'install', 'AMBIGUOUS', ${sha('ambiguous-intent')}, 'EFFECT_UNCERTAIN', now())
      `;
      await refuseA(
        activeTarget,
        {
          verb: 'retire',
          serverId: activeTarget.serverId,
          ticket: TICKET,
          backupId,
          custodyDir: activeTarget.custodyDir,
        },
        'OPERATION_ACTIVE',
      );
      await refuseA(
        activeTarget,
        { verb: 'tombstone', serverId: activeTarget.serverId, ticket: TICKET },
        'RETIREMENT_REQUIRED',
      );
      await partA.ownerSql`
        UPDATE server_extension_operations SET state = 'RESOLVED', finished_at = now()
        WHERE server_id = ${activeTarget.serverId}
      `;
      await refuseA(
        activeTarget,
        { verb: 'tombstone', serverId: activeTarget.serverId, ticket: TICKET },
        'RETIREMENT_REQUIRED',
      );
      const notEnrolled = await prepareTarget();
      await refuseA(
        notEnrolled,
        { verb: 'tombstone', serverId: notEnrolled.serverId, ticket: TICKET },
        'NOT_ENROLLED',
      );
      await refuseA(
        notEnrolled,
        {
          verb: 'retire',
          serverId: notEnrolled.serverId,
          ticket: TICKET,
          backupId: uuid(),
          custodyDir: notEnrolled.custodyDir,
        },
        'NOT_ENROLLED',
      );
      // Retiring record without committed retirement evidence never tombstones.
      const orphanRetiring = await prepareTarget();
      await fsp.writeFile(
        path.join(fixtures, 'a-control', 'enrollments', `${orphanRetiring.serverId}.json`),
        `${JSON.stringify(
          hostRecordOf({
            serverId: orphanRetiring.serverId,
            enrollmentId: uuid(),
            state: 'retiring',
            recoveryHold: true,
          }),
        )}\n`,
        { mode: 0o440 },
      );
      await fsp.chmod(
        path.join(fixtures, 'a-control', 'enrollments', `${orphanRetiring.serverId}.json`),
        0o440,
      );
      await refuseA(
        orphanRetiring,
        { verb: 'tombstone', serverId: orphanRetiring.serverId, ticket: TICKET },
        'RETIREMENT_REQUIRED',
      );
      await releaseEnrollment(activeTarget.serverId);
    });

    it('refuses enrollment beyond the four-server pilot ceiling', async () => {
      const count = await partA.ownerSql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM server_extension_enrollments
      `;
      const need = Math.max(0, 4 - Number(count[0]?.count ?? 0));
      for (let index = 0; index < need; index += 1) {
        const serverId = await createServerRow(partA, partAAdminId);
        await partA.ownerSql`
          INSERT INTO server_extension_enrollments
            (server_id, enrollment_id, profile, binding_generation, recovery_hold)
          VALUES (${serverId}, ${uuid()}, 'paper', 'gen-cap', false)
        `;
      }
      const target = await prepareTarget();
      await refuseA(
        target,
        { verb: 'enroll', serverId: target.serverId, ticket: TICKET },
        'INSUFFICIENT_RESOURCES',
      );
    });
  });

  describe('durable out-of-process drain (real effect path, mocked Docker boundary)', () => {
    beforeAll(async () => {
      const dockerState: HelperState = { containers: new Map(), helperSpecs: [], counter: 0 };
      partBControlDir = path.join(fixtures, 'b-control');
      const stateRoot = path.join(fixtures, 'b-state');
      const inbox = path.join(fixtures, 'b-inbox');
      const bindSource = path.join(fixtures, 'b-data');
      partBStateRoot = stateRoot;
      partBBindSource = bindSource;
      partBServerId = await createServerRow(partB, partBAdminId);
      partBContainerId = containerIdFor(partBServerId);
      partBEnrollmentId = uuid();
      dockerState.containers.set(partBContainerId, {
        id: partBContainerId,
        helper: false,
        running: false,
        status: 'exited',
        image: PROFILE.image,
        labels: { 'minepanel.managed': 'true', 'minepanel.server-id': partBServerId },
        env: {},
        mounts: [],
        exitCode: 0,
        logs: '',
      });
      await partB.ownerSql`
        INSERT INTO server_extension_enrollments
          (server_id, enrollment_id, profile, binding_generation, recovery_hold)
        VALUES (${partBServerId}, ${partBEnrollmentId}, 'paper', 'gen-1', false)
      `;
      await partB.ownerSql`
        INSERT INTO server_extension_sets (server_id, revision, last_finalized_at)
        VALUES (${partBServerId}, ${sha('b-set-revision')}, now())
      `;
      await fsp.mkdir(stateRoot, { mode: 0o700 });
      await fsp.chmod(stateRoot, 0o700);
      await fsp.mkdir(inbox, { mode: 0o711 });
      await fsp.chmod(inbox, 0o711);
      await fsp.mkdir(path.join(bindSource, partBServerId, 'plugins'), {
        recursive: true,
        mode: 0o755,
      });
      await fsp.mkdir(path.join(partBControlDir, 'enrollments'), { recursive: true, mode: 0o750 });
      await fsp.chmod(partBControlDir, 0o750);
      await fsp.chmod(path.join(partBControlDir, 'enrollments'), 0o750);
      await fsp.writeFile(
        path.join(partBControlDir, 'deployment.json'),
        `${JSON.stringify({ version: 1, installationId: INSTALLATION_ID })}\n`,
        { mode: 0o440 },
      );
      await fsp.chmod(path.join(partBControlDir, 'deployment.json'), 0o440);
      for (let index = 0; index < 8; index += 1) {
        partBPackages.push({ packageId: uuid(), releaseId: uuid() });
      }
      const catalog = {
        version: 1,
        releases: partBPackages.map((entry, index) =>
          releaseFor(
            entry.packageId,
            entry.releaseId,
            [partBServerId],
            `maint-plugin-${index}`,
            '1.0.0',
          ),
        ),
      };
      const catalogJson = JSON.stringify(catalog);
      partBCatalogSha = sha(catalogJson);
      await fsp.writeFile(path.join(partBControlDir, 'catalog.json'), catalogJson, { mode: 0o440 });
      await fsp.chmod(path.join(partBControlDir, 'catalog.json'), 0o440);
      await fsp.writeFile(
        path.join(partBControlDir, 'enrollments', `${partBServerId}.json`),
        `${JSON.stringify(
          hostRecordOf({
            serverId: partBServerId,
            enrollmentId: partBEnrollmentId,
            state: 'active',
            recoveryHold: false,
            bindingGeneration: 'gen-1',
            attestedAt: '2026-12-27T12:00:00.000Z',
            containerId: partBContainerId,
          }),
        )}\n`,
        { mode: 0o440 },
      );
      await fsp.chmod(path.join(partBControlDir, 'enrollments', `${partBServerId}.json`), 0o440);
      chownRoot(partBControlDir);
      // The inspector gate rehashes the sealed store leaf from the host state
      // root, so every approved part-B release has a real 0400 fixture leaf.
      for (const entry of partBPackages) {
        await materializeLeaf(stateRoot, partBServerId, entry.packageId, entry.releaseId);
      }
      partBAdminTokenRowId = uuid();
      await partB.ownerSql`
        INSERT INTO refresh_tokens (id, token_id_hash, user_id, expires_at)
        VALUES (${partBAdminTokenRowId}, ${sha(`refresh-${partBAdminTokenRowId}`)},
          ${partBAdminId}, now() + interval '7 days')
      `;
      const configService = new ConfigService({
        DATABASE_URL: partB.ownerUrl,
        SERVER_EXTENSIONS_ENABLED: 'true',
        SERVER_EXTENSIONS_WRITES_ENABLED: 'true',
        SERVER_EXTENSIONS_CONTROL_DIR: partBControlDir,
        SERVER_EXTENSIONS_STATE_DIR: stateRoot,
        SERVER_EXTENSIONS_INBOX_DIR: inbox,
        EXTENSIONS_INSPECTOR_IMAGE: HELPER_IMAGE,
        FS_DEPLOYMENT_ID: INSTALLATION_ID,
        MC_DATA_BIND_SOURCE: bindSource,
        MC_DATA_PATH: bindSource,
        DOCKER_SOCKET: '/var/run/docker.sock',
      });
      const snapshot: ExtensionsBootSnapshot = {
        enabled: true,
        writesRequested: true,
        writesEnabled: true,
        controlDir: partBControlDir,
        warnings: [],
      };
      const moduleRef = await Test.createTestingModule({
        imports: [buildExtensionsMaintenanceModule(snapshot)],
      })
        .overrideProvider(ConfigService)
        .useValue(configService)
        .overrideProvider(DOCKERODE)
        .useValue(makeDockerode(dockerState))
        .compile();
      const app = moduleRef.createNestApplication();
      await app.init();
      drainApp = app;
      drainEffect = app.get(ExtensionsEffectService);
      drainWorker = app.get(ExtensionsWorkerService);
      drainDb = app.get<DrizzleDB>(DRIZZLE);
      drainDockerState = dockerState;
      expect(drainDb).toBeDefined();
    });

    it('drains an admitted install to SUCCEEDED with projection, audit and no duplicate effect', async () => {
      const op1 = uuid();
      await seedOperation(op1, {
        action: 'install',
        packageIndex: 0,
        state: 'ADMITTED',
      });
      const beforeRevision = await setRevisionB();
      const summary = await runExtensionsDurableDrain({
        db: drainDb,
        worker: drainWorker,
        effect: drainEffect,
        limit: 4,
      });
      expect(summary).toMatchObject({
        ok: true,
        verb: 'drain',
        examined: 1,
        succeeded: 1,
        failed: 0,
        ambiguous: 0,
        refused: 0,
        remaining: 0,
      });
      expect(summary.results[0]).toEqual({
        operationId: op1,
        ok: true,
        state: 'SUCCEEDED',
        stage: null,
        refusal: null,
      });
      const opRow = await operationRow(op1);
      expect(opRow?.state).toBe('SUCCEEDED');
      expect(opRow?.finished_at).not.toBeNull();
      const pkg = partBPackages[0];
      if (pkg === undefined) throw new Error('missing package fixture');
      const slot = await partB.ownerSql<
        { release_id: string; state: string; live_leaf: string }[]
      >`SELECT release_id::text AS release_id, state, live_leaf FROM server_extensions
        WHERE server_id = ${partBServerId} AND package_id = ${pkg.packageId}`;
      expect(slot[0]).toEqual({
        release_id: pkg.releaseId,
        state: 'disabled',
        live_leaf: `mp-${pkg.packageId}.jar`,
      });
      expect(await setRevisionB()).not.toBe(beforeRevision);
      const publishCalls = () =>
        drainDockerState.helperSpecs.filter(
          (spec) => spec.Cmd?.[0] === 'custody' && spec.Cmd[1] === 'publish',
        ).length;
      expect(publishCalls()).toBe(1);
      const transitions = await partB.ownerSql<
        { from_state: string | null; to_state: string | null }[]
      >`
        SELECT metadata->>'from' AS from_state, metadata->>'to' AS to_state
        FROM audit_log WHERE target_id = ${op1} AND metadata ? 'from'
        ORDER BY seq`;
      expect(transitions.map((row) => row.to_state)).toEqual([
        'STAGED',
        'PUBLISH_INTENT',
        'RUNNING',
        'SUCCEEDED',
      ]);
      const events = await partB.ownerSql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM system_events WHERE target_id = ${op1}
      `;
      expect(Number(events[0]?.count)).toBeGreaterThanOrEqual(4);
      const second = await runExtensionsDurableDrain({
        db: drainDb,
        worker: drainWorker,
        effect: drainEffect,
        limit: 4,
      });
      expect(second).toMatchObject({ examined: 0, succeeded: 0, remaining: 0 });
      expect(publishCalls()).toBe(1);
      expect((await operationRow(op1))?.finished_at).toBe(opRow?.finished_at);
    });

    it('never re-executes a post-intent attempt after a crash: fences AMBIGUOUS via the watchdog', async () => {
      const op = uuid();
      await seedOperation(op, {
        action: 'install',
        packageIndex: 1,
        state: 'PUBLISH_INTENT',
        attempts: 1,
        incarnation: 'b'.repeat(64),
        deadlineInPast: true,
      });
      const publishBefore = drainDockerState.helperSpecs.filter(
        (spec) => spec.Cmd?.[0] === 'custody' && spec.Cmd[1] === 'publish',
      ).length;
      const summary = await runExtensionsDurableDrain({
        db: drainDb,
        worker: drainWorker,
        effect: drainEffect,
        limit: 4,
      });
      expect(summary).toMatchObject({
        examined: 0,
        succeeded: 0,
        ambiguous: 0,
        watchdog: { examined: 1, failed: 0, ambiguous: 1 },
      });
      const row = await operationRow(op);
      expect(row).toMatchObject({ state: 'AMBIGUOUS', reason: 'LEASE_EXPIRED' });
      expect(row?.finished_at).toBeNull();
      const publishAfter = drainDockerState.helperSpecs.filter(
        (spec) => spec.Cmd?.[0] === 'custody' && spec.Cmd[1] === 'publish',
      ).length;
      expect(publishAfter).toBe(publishBefore);
      await partB.ownerSql`
        UPDATE server_extension_operations SET state = 'RESOLVED', finished_at = now()
        WHERE id = ${op}
      `;
    });

    it('skips a live lease and resumes an expired admitted attempt exactly once', async () => {
      const op = uuid();
      await seedOperation(op, {
        action: 'install',
        packageIndex: 2,
        state: 'ADMITTED',
        attempts: 1,
        incarnation: 'c'.repeat(64),
        deadlineOffsetSeconds: 60,
      });
      const livePass = await runExtensionsDurableDrain({
        db: drainDb,
        worker: drainWorker,
        effect: drainEffect,
        limit: 4,
      });
      expect(livePass).toMatchObject({ examined: 0, succeeded: 0, remaining: 0 });
      const liveRow = await operationRow(op);
      expect(liveRow).toMatchObject({ state: 'ADMITTED', attempts: 1 });
      await partB.ownerSql`
        UPDATE server_extension_operations
        SET deadline_at = clock_timestamp() - interval '1 second'
        WHERE id = ${op}
      `;
      const publishBefore = drainDockerState.helperSpecs.filter(
        (spec) => spec.Cmd?.[0] === 'custody' && spec.Cmd[1] === 'publish',
      ).length;
      const resumed = await runExtensionsDurableDrain({
        db: drainDb,
        worker: drainWorker,
        effect: drainEffect,
        limit: 4,
      });
      expect(resumed).toMatchObject({ examined: 1, succeeded: 1, remaining: 0 });
      const resumedRow = await operationRow(op);
      expect(resumedRow).toMatchObject({ state: 'SUCCEEDED', attempts: 2 });
      const publishAfter = drainDockerState.helperSpecs.filter(
        (spec) => spec.Cmd?.[0] === 'custody' && spec.Cmd[1] === 'publish',
      ).length;
      expect(publishAfter).toBe(publishBefore + 1);
    });

    it('never selects or overwrites a terminal operation', async () => {
      const op = uuid();
      await seedOperation(op, {
        action: 'install',
        packageIndex: 3,
        state: 'SUCCEEDED',
        finishedAt: '2026-01-01T00:00:00.000Z',
      });
      const before = await operationRow(op);
      const summary = await runExtensionsDurableDrain({
        db: drainDb,
        worker: drainWorker,
        effect: drainEffect,
        limit: 4,
      });
      expect(summary).toMatchObject({ examined: 0, succeeded: 0, remaining: 0 });
      const after = await operationRow(op);
      expect(after).toEqual(before);
    });

    it('refuses a pass under lifecycle fence contention without a duplicate effect', async () => {
      const op = uuid();
      await seedOperation(op, {
        action: 'install',
        packageIndex: 1,
        state: 'ADMITTED',
      });
      const blocker = postgres(partB.ownerUrl, { max: 1, onnotice: () => {} });
      const reserved = await blocker.reserve();
      await reserved`BEGIN`;
      await reserved`SELECT pg_advisory_xact_lock(7332)`;
      const publishBefore = drainDockerState.helperSpecs.filter(
        (spec) => spec.Cmd?.[0] === 'custody' && spec.Cmd[1] === 'publish',
      ).length;
      const contended = await runExtensionsDurableDrain({
        db: drainDb,
        worker: drainWorker,
        effect: drainEffect,
        limit: 1,
      });
      expect(contended).toMatchObject({ examined: 1, succeeded: 0, refused: 1 });
      expect(contended.results[0]?.operationId).toBe(op);
      expect(contended.results[0]?.ok).toBe(false);
      const blocked = await operationRow(op);
      expect(blocked).toMatchObject({ state: 'ADMITTED', attempts: 0 });
      const publishDuring = drainDockerState.helperSpecs.filter(
        (spec) => spec.Cmd?.[0] === 'custody' && spec.Cmd[1] === 'publish',
      ).length;
      expect(publishDuring).toBe(publishBefore);
      await reserved`ROLLBACK`;
      reserved.release();
      await blocker.end({ timeout: 5 }).catch(() => undefined);
      const retried = await runExtensionsDurableDrain({
        db: drainDb,
        worker: drainWorker,
        effect: drainEffect,
        limit: 1,
      });
      expect(retried).toMatchObject({ examined: 1, succeeded: 1, remaining: 0 });
      expect((await operationRow(op))?.state).toBe('SUCCEEDED');
      const publishAfter = drainDockerState.helperSpecs.filter(
        (spec) => spec.Cmd?.[0] === 'custody' && spec.Cmd[1] === 'publish',
      ).length;
      expect(publishAfter).toBe(publishBefore + 1);
    });
  });

  describe('long-lived worker lane (real roles, advisory guard, sentinels)', () => {
    const publishCount = (): number =>
      drainDockerState.helperSpecs.filter(
        (spec) => spec.Cmd?.[0] === 'custody' && spec.Cmd[1] === 'publish',
      ).length;

    const listTree = async (root: string): Promise<string[]> => {
      const entries: string[] = [];
      const walk = async (dir: string, prefix: string): Promise<void> => {
        let children: Array<{ name: string; isDirectory: () => boolean }> = [];
        try {
          const dirents = await fsp.readdir(dir, { withFileTypes: true });
          children = dirents.map((entry) => ({
            name: entry.name,
            isDirectory: () => entry.isDirectory(),
          }));
        } catch {
          return;
        }
        for (const child of [...children].sort((a, b) => a.name.localeCompare(b.name))) {
          const relative = prefix.length === 0 ? child.name : `${prefix}/${child.name}`;
          entries.push(child.isDirectory() ? `${relative}/` : relative);
          if (child.isDirectory()) await walk(path.join(dir, child.name), relative);
        }
      };
      await walk(root, '');
      return entries;
    };

    const operationSnapshot = async (operationId: string) => {
      const rows = await partB.ownerSql<
        {
          state: string;
          reason: string | null;
          finished_at: string | null;
          attempts: number;
          incarnation: string | null;
          deadline_at: string | null;
          updated_at: string;
        }[]
      >`SELECT state, reason, finished_at::text AS finished_at, attempts, incarnation,
          deadline_at::text AS deadline_at, updated_at::text AS updated_at
        FROM server_extension_operations WHERE id = ${operationId}`;
      return rows[0];
    };

    const realPass = (): Promise<ExtensionsMaintenanceDrainResult> =>
      runExtensionsDurableDrain(
        buildExtensionsDrainDependencies({
          db: drainDb,
          worker: drainWorker,
          effect: drainEffect,
          limit: 4,
        }),
      );

    const laneWithRealGuard = (input: {
      readonly signal: AbortSignal;
      readonly maxPasses: number;
      readonly runPass?: () => Promise<ExtensionsMaintenanceDrainResult>;
      readonly sleep?: (delayMs: number, signal: AbortSignal) => Promise<void>;
    }) => {
      let guard: ExtensionsWorkerGuard | null = null;
      return runExtensionsWorkerLane({
        runPass: input.runPass ?? realPass,
        acquire: async () => {
          const acquired = await acquireExtensionsWorkerGuard(partB.ownerUrl);
          guard = acquired;
          return acquired.kind;
        },
        release: async () => {
          const active = guard;
          guard = null;
          if (active !== null) await active.release();
        },
        intervalMs: 1_000,
        jitterMs: 0,
        maxPasses: input.maxPasses,
        signal: input.signal,
        random: () => 0,
        sleep: input.sleep ?? (async () => undefined),
      });
    };

    it('runs one bounded worker loop pass and refuses a second instance', async () => {
      const op = uuid();
      await seedOperation(op, { action: 'install', packageIndex: 4, state: 'ADMITTED' });
      const guard = await acquireExtensionsWorkerGuard(partB.ownerUrl);
      expect(guard.kind).toBe('acquired');
      const publishBefore = publishCount();
      await expect(
        laneWithRealGuard({ signal: new AbortController().signal, maxPasses: 1 }),
      ).rejects.toMatchObject({ refusal: 'WORKER_ALREADY_RUNNING', exitCode: 3 });
      expect(publishCount()).toBe(publishBefore);
      expect(await operationRow(op)).toMatchObject({ state: 'ADMITTED', attempts: 0 });
      await guard.release();
      const first = await laneWithRealGuard({
        signal: new AbortController().signal,
        maxPasses: 1,
      });
      expect(first).toMatchObject({
        ok: true,
        verb: 'worker',
        passes: 1,
        examined: 1,
        succeeded: 1,
        failed: 0,
        ambiguous: 0,
        refused: 0,
        remaining: 0,
        stopped: 'max_passes',
      });
      expect(await operationRow(op)).toMatchObject({ state: 'SUCCEEDED', attempts: 1 });
      expect(publishCount()).toBe(publishBefore + 1);
      const second = await laneWithRealGuard({
        signal: new AbortController().signal,
        maxPasses: 1,
      });
      expect(second).toMatchObject({
        passes: 1,
        examined: 0,
        succeeded: 0,
        remaining: 0,
        stopped: 'max_passes',
      });
      expect(publishCount()).toBe(publishBefore + 1);
      const reacquired = await acquireExtensionsWorkerGuard(partB.ownerUrl);
      expect(reacquired.kind).toBe('acquired');
      await reacquired.release();
    });

    it('fences a crashed post-intent operation once and a restart never duplicates it', async () => {
      const op = uuid();
      await seedOperation(op, {
        action: 'install',
        packageIndex: 5,
        state: 'PUBLISH_INTENT',
        attempts: 1,
        incarnation: 'd'.repeat(64),
        deadlineInPast: true,
      });
      const publishBefore = publishCount();
      const first = await laneWithRealGuard({
        signal: new AbortController().signal,
        maxPasses: 1,
      });
      expect(first).toMatchObject({
        passes: 1,
        examined: 0,
        succeeded: 0,
        ambiguous: 0,
        remaining: 0,
        stopped: 'max_passes',
      });
      expect(first.watchdog).toMatchObject({ examined: 1, failed: 0, ambiguous: 1 });
      expect(await operationRow(op)).toMatchObject({
        state: 'AMBIGUOUS',
        reason: 'LEASE_EXPIRED',
      });
      expect(publishCount()).toBe(publishBefore);
      const before = await operationSnapshot(op);
      const second = await laneWithRealGuard({
        signal: new AbortController().signal,
        maxPasses: 1,
      });
      expect(second).toMatchObject({ examined: 0, stopped: 'max_passes' });
      expect(second.watchdog).toMatchObject({ examined: 0, failed: 0, ambiguous: 0 });
      expect(await operationSnapshot(op)).toEqual(before);
      expect(publishCount()).toBe(publishBefore);
      await partB.ownerSql`
        UPDATE server_extension_operations SET state = 'RESOLVED', finished_at = now()
        WHERE id = ${op}
      `;
    });

    it('fences a helper timeout to AMBIGUOUS with no projection, residue or replay', async () => {
      const op = uuid();
      await seedOperation(op, { action: 'install', packageIndex: 6, state: 'ADMITTED' });
      const treeBefore = {
        state: await listTree(partBStateRoot),
        data: await listTree(partBBindSource),
      };
      const publishBefore = publishCount();
      drainDockerState.publishMode = 'timeout';
      try {
        const summary = await laneWithRealGuard({
          signal: new AbortController().signal,
          maxPasses: 1,
        });
        expect(summary).toMatchObject({
          passes: 1,
          examined: 1,
          succeeded: 0,
          failed: 0,
          ambiguous: 1,
          stopped: 'max_passes',
        });
        expect(await operationRow(op)).toMatchObject({
          state: 'AMBIGUOUS',
          reason: 'EFFECT_UNCERTAIN',
          finished_at: null,
        });
        const pkg = partBPackages[6];
        if (pkg === undefined) throw new Error('missing package fixture');
        const slots = await partB.ownerSql<{ count: number }[]>`
          SELECT count(*)::int AS count FROM server_extensions
          WHERE server_id = ${partBServerId} AND package_id = ${pkg.packageId}`;
        expect(Number(slots[0]?.count)).toBe(0);
        expect(publishCount()).toBe(publishBefore + 1);
        const retry = await laneWithRealGuard({
          signal: new AbortController().signal,
          maxPasses: 1,
        });
        expect(retry).toMatchObject({ examined: 0, ambiguous: 0, stopped: 'max_passes' });
        expect(publishCount()).toBe(publishBefore + 1);
      } finally {
        drainDockerState.publishMode = 'ok';
      }
      const treeAfter = {
        state: await listTree(partBStateRoot),
        data: await listTree(partBBindSource),
      };
      expect(treeAfter).toEqual(treeBefore);
      expect([...treeAfter.state, ...treeAfter.data].join('\n')).not.toMatch(
        /\.tmp|\.stage|minepanel-tmp/u,
      );
      for (const container of drainDockerState.containers.values()) {
        expect(container.running).toBe(false);
      }
      const auditRows = await partB.ownerSql<{ metadata: string }[]>`
        SELECT metadata::text AS metadata FROM audit_log WHERE target_id = ${op} ORDER BY seq`;
      const eventRows = await partB.ownerSql<{ payload: string }[]>`
        SELECT payload::text AS payload FROM system_events WHERE target_id = ${op} ORDER BY seq`;
      expect(auditRows.length).toBeGreaterThan(0);
      expect(eventRows.length).toBeGreaterThan(0);
      const evidenceText = [
        ...auditRows.map((row) => row.metadata),
        ...eventRows.map((row) => row.payload),
      ].join('\n');
      const password = new URL(partB.ownerUrl).password;
      expect(password.length).toBeGreaterThan(0);
      for (const forbidden of [
        partBStateRoot,
        partBBindSource,
        partBControlDir,
        fixtures,
        password,
        partB.ownerUrl,
      ]) {
        expect(evidenceText).not.toContain(forbidden);
      }
      expect(evidenceText).not.toMatch(/[0-9a-f]{64}/u);
      expect(evidenceText).not.toMatch(/sha256|digest/u);
      await partB.ownerSql`
        UPDATE server_extension_operations SET state = 'RESOLVED', finished_at = now()
        WHERE id = ${op}
      `;
    });

    it('settles an operation after SIGTERM and a restart does not duplicate the effect', async () => {
      const op = uuid();
      await seedOperation(op, { action: 'install', packageIndex: 7, state: 'ADMITTED' });
      const controller = new AbortController();
      const publishBefore = publishCount();
      let markStarted: () => void = () => undefined;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      let abortedInFlight = false;
      const sleep = jest.fn(async (): Promise<void> => {
        throw new Error('sleep must not run after abort');
      });
      const lanePromise = laneWithRealGuard({
        signal: controller.signal,
        maxPasses: 0,
        sleep,
        runPass: async () => {
          markStarted();
          await new Promise<void>((resolve) => {
            setImmediate(resolve);
          });
          const summary = await realPass();
          abortedInFlight = controller.signal.aborted;
          return summary;
        },
      });
      await started;
      controller.abort();
      const result = await lanePromise;
      expect(abortedInFlight).toBe(true);
      expect(result).toMatchObject({
        passes: 1,
        examined: 1,
        succeeded: 1,
        stopped: 'signal',
      });
      expect(sleep).not.toHaveBeenCalled();
      const row = await operationRow(op);
      expect(row).toMatchObject({ state: 'SUCCEEDED', attempts: 1 });
      expect(row?.finished_at).not.toBeNull();
      expect(publishCount()).toBe(publishBefore + 1);
      const snapshot = await operationSnapshot(op);
      const restart = await laneWithRealGuard({
        signal: new AbortController().signal,
        maxPasses: 1,
      });
      expect(restart).toMatchObject({ examined: 0, succeeded: 0, stopped: 'max_passes' });
      expect(publishCount()).toBe(publishBefore + 1);
      expect(await operationSnapshot(op)).toEqual(snapshot);
      const transitions = await partB.ownerSql<{ to_state: string | null }[]>`
        SELECT metadata->>'to' AS to_state FROM audit_log
        WHERE target_id = ${op} AND metadata ? 'from' ORDER BY seq`;
      expect(transitions.map((entry) => entry.to_state)).toEqual([
        'STAGED',
        'PUBLISH_INTENT',
        'RUNNING',
        'SUCCEEDED',
      ]);
    });

    it('leaves live leases and terminal rows untouched during a worker pass', async () => {
      const liveAdmitted = uuid();
      const terminal = uuid();
      await seedOperation(liveAdmitted, {
        action: 'install',
        packageIndex: 4,
        state: 'ADMITTED',
        attempts: 1,
        incarnation: 'e'.repeat(64),
        deadlineOffsetSeconds: 60,
      });
      await seedOperation(terminal, {
        action: 'install',
        packageIndex: 4,
        state: 'SUCCEEDED',
        finishedAt: '2026-01-01T00:00:00.000Z',
      });
      const admittedBefore = await operationSnapshot(liveAdmitted);
      const terminalBefore = await operationSnapshot(terminal);
      const publishBefore = publishCount();
      const first = await laneWithRealGuard({
        signal: new AbortController().signal,
        maxPasses: 1,
      });
      expect(first).toMatchObject({
        passes: 1,
        examined: 0,
        succeeded: 0,
        stopped: 'max_passes',
      });
      expect(first.watchdog).toEqual({ examined: 0, failed: 0, ambiguous: 0 });
      expect(await operationSnapshot(liveAdmitted)).toEqual(admittedBefore);
      expect(await operationSnapshot(terminal)).toEqual(terminalBefore);
      expect(publishCount()).toBe(publishBefore);
      await partB.ownerSql`
        UPDATE server_extension_operations SET state = 'RESOLVED', finished_at = now()
        WHERE id = ${liveAdmitted}
      `;
      const liveIntent = uuid();
      await seedOperation(liveIntent, {
        action: 'install',
        packageIndex: 4,
        state: 'PUBLISH_INTENT',
        attempts: 1,
        incarnation: 'f'.repeat(64),
        deadlineOffsetSeconds: 60,
      });
      const intentBefore = await operationSnapshot(liveIntent);
      const second = await laneWithRealGuard({
        signal: new AbortController().signal,
        maxPasses: 1,
      });
      expect(second).toMatchObject({ passes: 1, examined: 0, stopped: 'max_passes' });
      expect(second.watchdog).toEqual({ examined: 0, failed: 0, ambiguous: 0 });
      expect(await operationSnapshot(liveIntent)).toEqual(intentBefore);
      expect(await operationSnapshot(terminal)).toEqual(terminalBefore);
      expect(publishCount()).toBe(publishBefore);
      await partB.ownerSql`
        UPDATE server_extension_operations SET state = 'RESOLVED', finished_at = now()
        WHERE id = ${liveIntent}
      `;
    });

    it('worker CLI refuses the flag-off gate and usage without leaking env', () => {
      const spawnWorker = (args: string[], env: Record<string, string | undefined>) =>
        spawnSync('bun', ['scripts/extensions-worker.mjs', ...args], {
          cwd: process.cwd(),
          env: { ...process.env, ...env },
          encoding: 'utf8',
          timeout: 30_000,
        });
      const help = spawnWorker(['--help'], {});
      expect(help.status).toBe(0);
      expect(help.stdout).toContain('usage: bun run extensions:worker');
      const bad = spawnWorker(['--limit', '0'], {});
      expect(bad.status).toBe(2);
      expect(JSON.parse(bad.stderr.trim())).toEqual({
        ok: false,
        refusal: 'USAGE',
        reason: 'invalid_limit',
      });
      const password = new URL(partB.ownerUrl).password;
      expect(password.length).toBeGreaterThan(0);
      const gate = spawnWorker([], {
        EXTENSIONS_MAINTENANCE_DATABASE_URL: partB.ownerUrl,
        FS_DEPLOYMENT_ID: INSTALLATION_ID,
        SERVER_EXTENSIONS_CONTROL_DIR: partBControlDir,
        SERVER_EXTENSIONS_STATE_DIR: partBStateRoot,
        MC_DATA_BIND_SOURCE: partBBindSource,
        SERVER_EXTENSIONS_ENABLED: 'true',
        SERVER_EXTENSIONS_WRITES_ENABLED: 'true',
      });
      expect(gate.status).toBe(4);
      expect(JSON.parse(gate.stderr.trim())).toEqual({
        ok: false,
        verb: 'worker',
        refusal: 'WRITES_DISABLED',
      });
      expect(gate.stdout).toBe('');
      expect(gate.stderr.trim().split('\n')).toHaveLength(1);
      for (const text of [help.stdout, bad.stderr, gate.stdout, gate.stderr]) {
        expect(text).not.toContain(password);
        expect(text).not.toContain(partB.ownerUrl);
        expect(text).not.toContain(partBStateRoot);
        expect(text).not.toContain(partBControlDir);
        expect(text).not.toMatch(/[0-9a-f]{64}/u);
      }
    });
  });

  describe('operator CLI process (no write path installed)', () => {
    const runCli = (args: string[], env: Record<string, string | undefined>) =>
      spawnSync('bun', ['scripts/extensions-maintenance.mjs', ...args], {
        cwd: process.cwd(),
        env: { ...process.env, ...env },
        encoding: 'utf8',
        timeout: 30_000,
      });

    it('refuses usage and the drain gate with documented exit codes', () => {
      const noArgs = runCli([], {});
      expect(noArgs.status).toBe(2);
      expect(JSON.parse(noArgs.stderr.trim())).toEqual({
        ok: false,
        refusal: 'USAGE',
        reason: 'unknown_verb',
      });
      const drainEnv = {
        EXTENSIONS_MAINTENANCE_DATABASE_URL: 'postgresql://owner@127.0.0.1:1/never',
        FS_DEPLOYMENT_ID: INSTALLATION_ID,
        SERVER_EXTENSIONS_CONTROL_DIR: '/var/lib/minepanel/extensions-v1/control',
        SERVER_EXTENSIONS_STATE_DIR: '/var/lib/minepanel/extensions-v1/state',
        MC_DATA_BIND_SOURCE: '/srv/mc-data',
        SERVER_EXTENSIONS_ENABLED: 'true',
        SERVER_EXTENSIONS_WRITES_ENABLED: 'true',
      };
      const drain = runCli(['drain'], drainEnv);
      expect(drain.status).toBe(4);
      expect(JSON.parse(drain.stderr.trim())).toEqual({
        ok: false,
        verb: 'drain',
        refusal: 'WRITES_DISABLED',
      });
    });

    it('refuses missing configuration and non-root custody with documented exit codes', () => {
      const missing = runCli(['enroll', '--server', partBServerId, '--ticket', TICKET], {
        EXTENSIONS_MAINTENANCE_DATABASE_URL: undefined,
        FS_DEPLOYMENT_ID: undefined,
      });
      expect(missing.status).toBe(3);
      expect(JSON.parse(missing.stderr.trim())).toEqual({
        ok: false,
        verb: 'enroll',
        refusal: 'CONFIG_REQUIRED',
      });
      const nonRoot = runCli(['enroll', '--server', partBServerId, '--ticket', TICKET], {
        EXTENSIONS_MAINTENANCE_DATABASE_URL: 'postgresql://owner@127.0.0.1:1/never',
        FS_DEPLOYMENT_ID: INSTALLATION_ID,
        SERVER_EXTENSIONS_CONTROL_DIR: '/var/lib/minepanel/extensions-v1/control',
        SERVER_EXTENSIONS_STATE_DIR: '/var/lib/minepanel/extensions-v1/state',
        MC_DATA_BIND_SOURCE: '/srv/mc-data',
      });
      if ((process.geteuid?.() ?? 0) !== 0) {
        expect(nonRoot.status).toBe(5);
        expect(JSON.parse(nonRoot.stderr.trim())).toEqual({
          ok: false,
          verb: 'enroll',
          refusal: 'CUSTODY_NOT_ROOT',
        });
      }
      expect(nonRoot.stderr).not.toContain('owner@127.0.0.1');
    });
  });
});
