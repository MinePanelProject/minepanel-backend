/**
 * PostgreSQL e2e for D-8 backups with a fake filesystem helper and mocked Docker.
 * Requires the CI e2e environment (TEST_DATABASE_URL loopback, JWT_SECRET,
 * ENCRYPTION_KEY, CORS_ORIGIN); Docker and the helper are in-process doubles.
 */
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ConsoleLogger, type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { and, eq, inArray } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import request from 'supertest';
import { AdminModule } from '../src/admin/admin.module';
import { AppController } from '../src/app.controller';
import { AuthModule } from '../src/auth/auth.module';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../src/auth/guards/permissions.guard';
import { RolesGuard } from '../src/auth/guards/roles.guard';
import { DbExceptionFilter } from '../src/common/filters/db-exception.filter';
import { CsrfOriginGuard } from '../src/common/guards/csrf-origin.guard';
import { requestIdMiddleware } from '../src/common/request-id.middleware';
import { DbModule, DRIZZLE } from '../src/db/db.module';
import * as schema from '../src/db/schema';
import { DOCKERODE } from '../src/docker/docker.constants';
import { DockerModule } from '../src/docker/docker.module';
import { DockerService } from '../src/docker/docker.service';
import { BackupsService } from '../src/filesystem/backups.service';
import { FileCreateService } from '../src/filesystem/file-create.service';
import { FilesystemModule } from '../src/filesystem/filesystem.module';
import { GatewayModule } from '../src/gateway/gateway.module';
import { lockLifecycle } from '../src/servers/lifecycle-fence';
import { RconAdmissionService } from '../src/servers/rcon-admission.service';
import { ServersModule } from '../src/servers/servers.module';
import { SetupModule } from '../src/setup/setup.module';
import { UsersModule } from '../src/users/users.module';
import { TestOwnershipModule } from './fixtures/process-ownership';
import { assertSafeTestDatabase } from './test-database';

const E2E_SETUP_TOKEN = 'e2e-setup-token-8b45d0a1c9e34217';
const HELPER_TOKEN = 'e2e-helper-token-4c0f9a2d7b1e';
const manifest = {
  manifestVersion: 1,
  backupId: '00000000-0000-4000-8000-000000000000',
  serverId: '00000000-0000-4000-8000-000000000000',
  version: '1.21.1',
  createdAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
  format: 'tar.gz',
  archiveBytes: 1234,
  sourceBytes: 2345,
  largestFileBytes: 100,
  entries: 7,
  durationMs: 10,
  sha256: 'a'.repeat(64),
  exclusionPolicy: 'd8-v1',
};

describe('Server backups (PostgreSQL e2e, fake helper, mocked Docker)', () => {
  let sql: postgres.Sql;
  let db: PostgresJsDatabase<typeof schema>;
  let app: INestApplication;
  let helperServer: http.Server;
  let helperUrl: string;
  let helperDown = false;
  let verifyMode: 'verified' | 'verifying' | 'conflict' = 'verified';
  let filesHelperMode:
    | 'ok'
    | 'exists'
    | 'commit500'
    | 'edquot'
    | 'reserveDrop'
    | 'reserveDropNoSeal'
    | 'commitDrop' = 'ok';
  let dockerTargetMode: 'ok' | 'drift' | 'unavailable' | 'drift_commit' | 'runid_change' = 'ok';
  let dockerTargetCalls = 0;
  const dockerRunId = 'run-1';
  let filesPayloadHook: (() => Promise<void>) | null = null;
  let filesCapsEpoch = 'epoch-1';
  let filesCapacityMode: 'ok' | 'lowBytes' | 'lowInodes' | 'postOk' | 'postOver' = 'ok';
  const filesPayloads = new Map<string, Buffer>();
  const filesOpStates = new Map<
    string,
    { state: string; name?: string; sizeBytes?: number; etag?: string }
  >();
  const helperCalls: string[] = [];
  let tokenDir: string;
  let mcDataDir: string;
  let adminId: string;
  let userId: string;
  let filesServerId = '';
  let adminUsername = '';
  let adminAgent: ReturnType<typeof request.agent>;
  let userAgent: ReturnType<typeof request.agent>;
  let stoppedServerId: string;
  let runningServerId: string;
  let privateServerId: string;
  let downloadBackupId = '';
  let restoreServerId = '';
  let restoreBackupId = '';
  let restoreId = '';
  let restoreProofDir = '';
  let restoreStageRoot = '';
  let restoreDataRoot = '';
  let restoreBackupRoot = '';
  const trackedUserIds = new Set<string>();
  const trackedServerIds = new Set<string>();
  let requestSequence = 0;

  const nextKey = (): string => crypto.randomUUID();
  const nextRequestId = (label: string): string => {
    requestSequence += 1;
    return `e2e-backup-${label}-${requestSequence}-${Date.now()}`;
  };

  const startHelper = async (): Promise<void> => {
    const stat = await fs.stat(mcDataDir);
    helperServer = http.createServer((req, res) => {
      helperCalls.push(`${req.method ?? 'GET'} ${req.url ?? '/'}`);
      if (helperDown) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version: 1, error: 'NOT_READY' }));
        return;
      }
      if (req.headers.authorization !== `Bearer ${HELPER_TOKEN}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      const send = (status: number, body: string): void => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(body);
      };
      if (req.method === 'GET' && req.url === '/healthz') {
        send(
          200,
          JSON.stringify({
            version: 1,
            ready: true,
            sourceRoot: { device: String(stat.dev), inode: String(stat.ino) },
          }),
        );
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/capacity') {
        send(
          200,
          JSON.stringify({
            version: 1,
            quotaBytes: 1_000_000,
            usedBytes: 0,
            archiveBudgetBytes: 900_000,
          }),
        );
        return;
      }

      if (req.method === 'GET' && req.url === '/v1/files/capabilities') {
        send(
          200,
          JSON.stringify({
            profile: 'files-v1',
            epoch: filesCapsEpoch,
            workspace: { device: '1', inode: '2' },
            probes: { nodev: true },
            limits: { maxFileBytes: 4194304 },
          }),
        );
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/files/capacity') {
        send(
          200,
          JSON.stringify({
            version: 1,
            quotaBytes: 67108864,
            usedBytes:
              filesCapacityMode === 'postOk'
                ? 56 * 1024 * 1024
                : filesCapacityMode === 'postOver'
                  ? 56 * 1024 * 1024 + 1
                  : 100,
            quotaInodes: 256,
            usedInodes: 10,
            activeFiles: 1,
            reserveBytes: filesCapacityMode === 'lowBytes' ? 67108700 : 8388608,
            reserveInodes: filesCapacityMode === 'lowInodes' ? 250 : 32,
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/files/ops') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          let opId = '11111111-1111-4111-8111-111111111111';
          try {
            // SAFETY: request body is the bounded create-intent JSON fixture.
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              operationId?: string;
              name?: string;
            };
            if (parsed.operationId) opId = parsed.operationId;
            filesOpStates.set(opId, { state: 'RESERVED', name: parsed.name });
          } catch {}
          if (filesHelperMode === 'reserveDrop' || filesHelperMode === 'reserveDropNoSeal') {
            req.socket.destroy();
            return;
          }
          send(201, JSON.stringify({ operationId: opId, state: 'RESERVED' }));
        });
        return;
      }
      if (req.method === 'GET' && /\/v1\/files\/ops\/[^/]+$/.test(req.url ?? '')) {
        const id = (req.url ?? '').split('/')[4] ?? '';
        const st = filesOpStates.get(id);
        if (!st) {
          send(404, JSON.stringify({ error: 'NOT_FOUND' }));
          return;
        }
        send(
          200,
          JSON.stringify({
            operationId: id,
            state: st.state,
            entry: st.name
              ? {
                  name: st.name,
                  sizeBytes: st.sizeBytes ?? 5,
                  etag: st.etag ?? '"abcdef0123456789"',
                }
              : undefined,
          }),
        );
        return;
      }
      if (req.method === 'POST' && /\/v1\/files\/ops\/[^/]+\/seal$/.test(req.url ?? '')) {
        if (filesHelperMode === 'reserveDropNoSeal') {
          send(500, JSON.stringify({ error: 'SEAL_FAILED' }));
          return;
        }
        const sealId = (req.url ?? '').split('/')[4] ?? '';
        filesOpStates.delete(sealId);
        send(200, JSON.stringify({ operationId: sealId, state: 'SEALED' }));
        return;
      }
      if (req.method === 'PUT' && /\/v1\/files\/ops\/[^/]+\/payload$/.test(req.url ?? '')) {
        if (req.headers['x-minepanel-files-epoch'] !== 'epoch-1') {
          send(409, JSON.stringify({ error: 'EPOCH_MISMATCH' }));
          return;
        }
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const id = (req.url ?? '').split('/')[4] ?? 'op';
          filesPayloads.set(id, Buffer.concat(chunks));
          const finishPayload = (): void => {
            if (filesHelperMode === 'edquot') {
              send(409, JSON.stringify({ error: 'EDQUOT' }));
              return;
            }
            const buf = filesPayloads.get(id) ?? Buffer.alloc(0);
            const etag = `"v1.${'a'.repeat(64)}"`;
            const prior = filesOpStates.get(id);
            filesOpStates.set(id, {
              state: 'STAGED',
              name: prior?.name,
              sizeBytes: buf.length,
              etag,
            });
            send(
              200,
              JSON.stringify({ operationId: id, state: 'STAGED', sizeBytes: buf.length, etag }),
            );
          };
          if (filesPayloadHook === null) {
            finishPayload();
          } else {
            const hook = filesPayloadHook;
            filesPayloadHook = null;
            void hook().finally(finishPayload);
          }
        });
        return;
      }
      if (req.method === 'POST' && /\/v1\/files\/ops\/[^/]+\/commit$/.test(req.url ?? '')) {
        const id = (req.url ?? '').split('/')[4] ?? 'op';
        if (filesHelperMode === 'exists') {
          send(412, JSON.stringify({ error: 'TARGET_EXISTS' }));
          return;
        }
        if (filesHelperMode === 'commit500') {
          send(500, JSON.stringify({ error: 'BOOM' }));
          return;
        }
        const st = filesOpStates.get(id);
        const entry = {
          name: st?.name ?? 'notes.txt',
          sizeBytes: st?.sizeBytes ?? 5,
          etag: st?.etag ?? `"v1.${'a'.repeat(64)}"`,
        };
        filesOpStates.set(id, { state: 'COMMITTED', ...entry });
        if (filesHelperMode === 'commitDrop') {
          req.socket.destroy();
          return;
        }
        send(200, JSON.stringify({ state: 'COMMITTED', entry }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/backups') {
        send(
          202,
          JSON.stringify({
            version: 1,
            serverId: '00000000-0000-4000-8000-000000000000',
            backupId: '00000000-0000-4000-8000-000000000000',
            state: 'RUNNING',
            manifest: null,
            manifestSha256: null,
            error: null,
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url?.endsWith('/verify')) {
        let body = '';
        req.on('data', (chunk: Buffer) => {
          body += chunk.toString('utf8');
        });
        req.on('end', () => {
          req.resume();
          if (verifyMode === 'conflict') {
            send(409, JSON.stringify({ version: 1, error: 'CONFLICT' }));
            return;
          }
          if (verifyMode === 'verifying') {
            send(202, JSON.stringify({ version: 1, status: 'VERIFYING' }));
            return;
          }
          if (!body.includes('"archiveSha256"') || !body.includes('"manifestSha256"')) {
            send(400, JSON.stringify({ version: 1, error: 'INVALID_REQUEST' }));
            return;
          }
          send(200, JSON.stringify({ version: 1, status: 'VERIFIED' }));
        });
        return;
      }
      if (req.method === 'GET' && req.url?.endsWith('/archive')) {
        if (req.headers['x-minepanel-expected-manifest-sha256'] !== 'b'.repeat(64)) {
          send(409, JSON.stringify({ version: 1, error: 'PROOF_MISMATCH' }));
          return;
        }
        const bytes = Buffer.alloc(manifest.archiveBytes, 0x61);
        res.writeHead(200, {
          'content-type': 'application/gzip',
          'content-length': String(manifest.archiveBytes),
          'x-archive-sha256': 'a'.repeat(64),
        });
        res.end(bytes);
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/v1/backups/')) {
        const id = req.url.split('/').pop() ?? '00000000-0000-4000-8000-000000000000';
        const server = req.url.split('/')[3] ?? '00000000-0000-4000-8000-000000000000';
        send(
          200,
          JSON.stringify({
            version: 1,
            serverId: server,
            backupId: id,
            state: 'SUCCEEDED',
            manifest: { ...manifest, backupId: id, serverId: server },
            manifestSha256: 'b'.repeat(64),
            error: null,
          }),
        );
        return;
      }
      send(404, JSON.stringify({ version: 1, error: 'NOT_FOUND' }));
    });
    await new Promise<void>((resolve) => {
      helperServer.listen(0, '127.0.0.1', () => resolve());
    });
    // SAFETY: the HTTP server was just bound to a TCP port on 127.0.0.1, so address()
    // returns an AddressInfo (never a pipe name) once the listen callback fires.
    const address = helperServer.address() as AddressInfo;
    if (address === null) throw new Error('helper address missing');
    helperUrl = `http://127.0.0.1:${address.port}`;
  };

  const makeDockerDouble = () => ({
    ping: jest.fn().mockResolvedValue(true),
    verifyStoppedDataMount: jest.fn(async () => {
      dockerTargetCalls += 1;
      if (dockerTargetMode === 'drift_commit') {
        return dockerTargetCalls === 1
          ? { ok: true, runId: dockerRunId }
          : { ok: false, code: 'TARGET_MISMATCH' };
      }
      if (dockerTargetMode === 'runid_change') {
        return { ok: true, runId: dockerTargetCalls === 1 ? 'run-1' : 'run-2' };
      }
      return dockerTargetMode === 'drift'
        ? { ok: false, code: 'TARGET_MISMATCH' }
        : dockerTargetMode === 'unavailable'
          ? { ok: false, code: 'DAEMON_UNAVAILABLE' }
          : { ok: true, runId: dockerRunId };
    }),
    checkBackupQuiescence: jest.fn(async (serverId: string) =>
      serverId === runningServerId ? { ok: false, code: 'NOT_STOPPED' } : { ok: true },
    ),
    findManagedContainer: jest.fn().mockResolvedValue(null),
    removeContainer: jest.fn().mockResolvedValue(undefined),
    inspectContainer: jest.fn(),
    getHostInfo: jest.fn(),
    getHostDiskInfo: jest.fn(),
  });

  const createServerRow = async (values: {
    name: string;
    port: number;
    status: schema.Server['status'];
    containerId: string | null;
    provider?: schema.Server['provider'];
    version?: string;
    accessType?: schema.Server['accessType'];
  }): Promise<string> => {
    const id = crypto.randomUUID();
    await db.insert(schema.servers).values({
      id,
      name: values.name,
      provider: values.provider ?? 'PAPER',
      version: values.version ?? '1.21.1',
      port: values.port,
      containerId: values.containerId,
      status: values.status,
      ownerId: adminId,
      accessType: values.accessType ?? 'OPEN',
    });
    trackedServerIds.add(id);
    app.get(RconAdmissionService).markProvisionedAfterBoot(id);
    return id;
  };

  beforeAll(async () => {
    tokenDir = await fs.mkdtemp(path.join(os.tmpdir(), 'minepanel-backup-token-'));
    mcDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'minepanel-mc-data-'));
    await fs.writeFile(path.join(tokenDir, 'token'), `${HELPER_TOKEN}\n`, { mode: 0o600 });
    await startHelper();

    process.env.SETUP_TOKEN = E2E_SETUP_TOKEN;
    process.env.REQUIRE_ADMIN_APPROVAL = 'false';
    process.env.STOP_WARN_SECONDS = '0';
    process.env.SERVER_FILESYSTEM_ENABLED = 'false';
    process.env.FS_HELPER_URL = helperUrl;
    process.env.FS_HELPER_TOKEN_FILE = path.join(tokenDir, 'token');
    process.env.FS_FILES_HELPER_URL = helperUrl;
    process.env.FS_FILES_HELPER_TOKEN_FILE = path.join(tokenDir, 'token');
    process.env.FS_BACKUP_QUOTA_BYTES = '1000000';
    process.env.MC_DATA_PATH = mcDataDir;

    const databaseUrl = assertSafeTestDatabase();
    sql = postgres(databaseUrl, { max: 8 });
    db = drizzle(sql, { schema });
    await db.delete(schema.setupState).where(eq(schema.setupState.id, 'singleton'));

    const docker = makeDockerDouble();
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        DbModule,
        SetupModule,
        UsersModule,
        AuthModule,
        AdminModule,
        DockerModule,
        ServersModule,
        TestOwnershipModule,
        FilesystemModule,
        GatewayModule,
      ],
      controllers: [AppController],
      providers: [
        { provide: APP_FILTER, useClass: DbExceptionFilter },
        { provide: APP_GUARD, useClass: CsrfOriginGuard },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_GUARD, useClass: PermissionsGuard },
      ],
    })
      .overrideProvider(DRIZZLE)
      .useValue(db)
      .overrideProvider(DockerService)
      .useValue(docker)
      .overrideProvider(DOCKERODE)
      .useValue({})
      .setLogger(new ConsoleLogger())
      .compile();

    app = moduleFixture.createNestApplication();
    app.getHttpAdapter().getInstance().set('trust proxy', 1);
    app.use(cookieParser());
    app.use(requestIdMiddleware);
    app.setGlobalPrefix('api', { exclude: ['/health'] });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
    );
    await app.init();

    const stamp = Date.now();
    adminUsername = `backup_admin_${stamp}`;
    await request(app.getHttpServer())
      .post('/api/setup/init')
      .set('X-Setup-Token', E2E_SETUP_TOKEN)
      .send({
        email: `${adminUsername}@example.com`,
        username: adminUsername,
        password: 'AdminPassword123!',
      })
      .expect(201);
    const [admin] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.username, adminUsername));
    if (!admin) throw new Error('admin fixture missing');
    adminId = admin.id;
    trackedUserIds.add(adminId);
    adminAgent = request.agent(app.getHttpServer());
    await adminAgent
      .post('/api/auth/login')
      .send({ identifier: adminUsername, password: 'AdminPassword123!' })
      .expect(200);

    const username = `backup_user_${stamp}`;
    await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({ email: `${username}@example.com`, username, password: 'UserPassword123!' })
      .expect(201);
    const [row] = await db.select().from(schema.users).where(eq(schema.users.username, username));
    if (!row) throw new Error('user fixture missing');
    userId = row.id;
    trackedUserIds.add(row.id);
    userAgent = request.agent(app.getHttpServer());
    await userAgent
      .post('/api/auth/login')
      .send({ identifier: username, password: 'UserPassword123!' })
      .expect(200);

    stoppedServerId = await createServerRow({
      name: 'backup-stopped',
      port: 25581,
      status: 'STOPPED',
      containerId: null,
    });
    runningServerId = await createServerRow({
      name: 'backup-running',
      port: 25582,
      status: 'RUNNING',
      containerId: 'backup-container-1',
    });
    privateServerId = await createServerRow({
      name: 'backup-private',
      port: 25583,
      status: 'STOPPED',
      containerId: null,
      accessType: 'PRIVATE',
    });
    restoreServerId = await createServerRow({
      name: 'restore-vanilla',
      port: 25584,
      status: 'STOPPED',
      containerId: 'restore-container-1',
      provider: 'VANILLA',
      version: '1.21.1',
    });
    restoreBackupId = crypto.randomUUID();
    await db.insert(schema.serverBackups).values({
      id: restoreBackupId,
      serverId: restoreServerId,
      actorId: adminId,
      requestId: null,
      idempotencyKey: crypto.randomUUID(),
      minecraftVersionAtClaim: '1.21.1',
      archiveBudgetBytes: 10_000,
      status: 'SUCCEEDED',
      deadlineAt: new Date(Date.now() + 60_000),
      archiveBytes: 1234,
      sourceBytes: 2345,
      largestFileBytes: 100,
      entryCount: 7,
      archiveSha256: 'a'.repeat(64),
      manifestSha256: 'b'.repeat(64),
    });
    restoreId = crypto.randomUUID();
    restoreProofDir = await fs.mkdtemp(path.join(os.tmpdir(), 'minepanel-restore-proof-'));
    restoreStageRoot = path.join(restoreProofDir, 'stage');
    restoreDataRoot = path.join(restoreProofDir, 'data');
    restoreBackupRoot = path.join(restoreProofDir, 'backups');
    await fs.mkdir(path.join(restoreStageRoot, restoreServerId), { recursive: true });
    await fs.mkdir(restoreDataRoot, { recursive: true });
    await fs.mkdir(restoreBackupRoot, { recursive: true });
    process.env.FS_BACKUP_PATH_HOST = restoreBackupRoot;
    process.env.FS_RESTORE_STAGE_PATH_HOST = restoreStageRoot;
    process.env.MC_DATA_PATH_HOST = restoreDataRoot;
    process.env.MC_DATA_BIND_SOURCE = restoreDataRoot;
    process.env.FS_RESTORE_HOST_PROOF_DIR = restoreProofDir;
    process.env.SERVER_FILESYSTEM_RESTORE_ENABLED = 'false';
  }, 60_000);

  afterAll(async () => {
    await app.close();
    if (helperServer) await new Promise<void>((resolve) => helperServer.close(() => resolve()));
    if (trackedServerIds.size > 0) {
      await db.delete(schema.servers).where(inArray(schema.servers.id, [...trackedServerIds]));
    }
    if (trackedUserIds.size > 0) {
      await db.delete(schema.users).where(inArray(schema.users.id, [...trackedUserIds]));
    }
    await sql.end({ timeout: 5 });
  });

  const setRestoreFlag = (enabled: boolean): void => {
    process.env.SERVER_FILESYSTEM_RESTORE_ENABLED = enabled ? 'true' : 'false';
  };

  const writeRestoreProof = async (
    proofId: string,
    serverId = restoreServerId,
    backupId = restoreBackupId,
  ): Promise<void> => {
    const stageSlot = path.join(restoreStageRoot, serverId, proofId);
    await fs.mkdir(stageSlot, { recursive: true });
    const now = Date.now();
    await fs.writeFile(
      path.join(restoreProofDir, 'proof.json'),
      JSON.stringify({
        version: 1,
        deploymentId: 'e2e-deployment',
        bootId: 'e2e-boot',
        issuedAt: new Date(now - 60_000).toISOString(),
        expiresAt: new Date(now + 10 * 60_000).toISOString(),
        restoreId: proofId,
        serverId,
        backupId,
        backupManifestSha256: 'b'.repeat(64),
        backupArchiveSha256: 'a'.repeat(64),
        backupArchiveBytes: 1234,
        roots: {
          backup: restoreBackupRoot,
          stage: restoreStageRoot,
          data: restoreDataRoot,
        },
        stageSlot: { path: stageSlot, device: '1', inode: '2', empty: true },
        mounts: [
          {
            source: path.join(restoreBackupRoot, 'v1', serverId, backupId),
            destination: `/backups/v1/${serverId}/${backupId}`,
            mode: 'ro',
            device: '1',
            inode: '3',
          },
          {
            source: stageSlot,
            destination: `/restore-stage/${serverId}/${proofId}`,
            mode: 'rw',
            device: '1',
            inode: '4',
          },
          { source: restoreDataRoot, destination: '/data', mode: 'rw', device: '1', inode: '5' },
        ],
        quota: { bytes: 10_000, inodes: 100, headroomBytes: 5_000, headroomInodes: 50 },
        uidGid: [1000, 1000],
        writeSearch: true,
        probes: { openat2: true, exchange: true },
        imageDigest: `minepanel/helper@sha256:${'c'.repeat(64)}`,
      }),
      { mode: 0o600 },
    );
  };

  const setFlag = async (enabled: boolean): Promise<void> => {
    process.env.SERVER_FILESYSTEM_ENABLED = enabled ? 'true' : 'false';
    // capabilities and the guard read ConfigService at request time; the module
    // was configured from the same process env object
  };

  it('returns 404 uniformly while the flag is off', async () => {
    await setFlag(false);
    await adminAgent.get(`/api/servers/${stoppedServerId}/backups`).expect(404);
    await adminAgent
      .post(`/api/servers/${stoppedServerId}/backups`)
      .set('Idempotency-Key', nextKey())
      .send({})
      .expect(404);
  });

  it('rejects non-ADMIN callers with 403 on a visible server', async () => {
    await setFlag(true);
    await userAgent.get(`/api/servers/${stoppedServerId}/backups`).expect(403);
  });

  it('hides a private server with 404 and rejects a RUNNING server with 409', async () => {
    await userAgent.get(`/api/servers/${privateServerId}/backups`).expect(404);
    await adminAgent
      .post(`/api/servers/${runningServerId}/backups`)
      .set('Idempotency-Key', nextKey())
      .send({})
      .expect(409)
      .expect((response) => {
        if (response.body?.error !== 'BackupServerNotStopped') {
          throw new Error(`unexpected error ${response.body?.error}`);
        }
      });
  });

  it('creates a backup, runs it to SUCCEEDED, and replays the same key idempotently', async () => {
    const key = nextKey();
    const requestId = nextRequestId('create');
    const created = await adminAgent
      .post(`/api/servers/${stoppedServerId}/backups`)
      .set('Idempotency-Key', key)
      .set('X-Request-Id', requestId)
      .send({})
      .expect(202);
    // SAFETY: the 202 response body is the controller's { backupId, status } contract.
    const backupId = created.body.backupId as string;
    downloadBackupId = backupId;
    if (!created.headers.location?.endsWith(`/backups/${backupId}`)) {
      throw new Error('missing Location header');
    }

    let detail = await adminAgent
      .get(`/api/servers/${stoppedServerId}/backups/${backupId}`)
      .expect(200);
    for (let attempt = 0; attempt < 20 && detail.body.status !== 'SUCCEEDED'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      detail = await adminAgent
        .get(`/api/servers/${stoppedServerId}/backups/${backupId}`)
        .expect(200);
    }
    if (detail.body.status !== 'SUCCEEDED') {
      throw new Error(`expected SUCCEEDED, got ${detail.body.status}`);
    }
    if (detail.body.archiveBytes !== manifest.archiveBytes) {
      throw new Error('archive bytes mismatch');
    }

    const replay = await adminAgent
      .post(`/api/servers/${stoppedServerId}/backups`)
      .set('Idempotency-Key', key)
      .send({})
      .expect(202);
    if (replay.body.backupId !== backupId) throw new Error('idempotent replay changed the id');

    await db
      .update(schema.servers)
      .set({ status: 'RUNNING' })
      .where(eq(schema.servers.id, stoppedServerId));
    const replayWhileRunning = await adminAgent
      .post(`/api/servers/${stoppedServerId}/backups`)
      .set('Idempotency-Key', key)
      .send({})
      .expect(202);
    if (replayWhileRunning.body.backupId !== backupId) {
      throw new Error('idempotent replay while running changed the id');
    }
    await db
      .update(schema.servers)
      .set({ status: 'STOPPED' })
      .where(eq(schema.servers.id, stoppedServerId));

    const rows = await db
      .select()
      .from(schema.serverBackups)
      .where(eq(schema.serverBackups.serverId, stoppedServerId));
    if (rows.length !== 1) throw new Error(`expected one backup row, got ${rows.length}`);

    const audits = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.requestId, requestId));
    const actions = audits.map((row) => row.action);
    if (!actions.includes('server.fs.dispatch') || !actions.includes('server.backup.create')) {
      throw new Error(`missing backup audit rows: ${actions.join(',')}`);
    }
  });

  it('recovers interrupted rows: PENDING fails without dispatch, RUNNING resolves from the helper', async () => {
    const pendingId = crypto.randomUUID();
    const runningId = crypto.randomUUID();
    const base = {
      serverId: privateServerId,
      actorId: adminId,
      requestId: null,
      containerIdAtClaim: null,
      minecraftVersionAtClaim: '1.21.1',
      deadlineAt: new Date(Date.now() + 60_000),
    };
    await db.insert(schema.serverBackups).values({
      ...base,
      id: pendingId,
      idempotencyKey: crypto.randomUUID(),
      archiveBudgetBytes: 1000,
      status: 'PENDING',
    });
    await app.get(BackupsService).onModuleInit();

    const [pending] = await db
      .select()
      .from(schema.serverBackups)
      .where(eq(schema.serverBackups.id, pendingId));
    if (pending?.status !== 'FAILED' || pending.errorCode !== 'DISPATCH_ABORTED') {
      throw new Error(`pending recovery: ${pending?.status}/${pending?.errorCode}`);
    }

    await db.insert(schema.serverBackups).values({
      ...base,
      id: runningId,
      idempotencyKey: crypto.randomUUID(),
      archiveBudgetBytes: 100_000,
      status: 'RUNNING',
    });
    await app.get(BackupsService).onModuleInit();

    const [running] = await db
      .select()
      .from(schema.serverBackups)
      .where(eq(schema.serverBackups.id, runningId));
    if (running?.status !== 'SUCCEEDED') {
      throw new Error(`running recovery: ${running?.status}`);
    }
  });

  it('download is uniformly 404 while the flag is off, 403 for a visible non-ADMIN, and 404 for hidden/wrong IDs', async () => {
    await setFlag(false);
    await adminAgent
      .get(`/api/servers/${stoppedServerId}/backups/${downloadBackupId}/download`)
      .expect(404);
    await setFlag(true);
    await userAgent
      .get(`/api/servers/${stoppedServerId}/backups/${downloadBackupId}/download`)
      .expect(403);
    await userAgent
      .get(`/api/servers/${privateServerId}/backups/${downloadBackupId}/download`)
      .expect(404);
    await adminAgent
      .get(`/api/servers/${stoppedServerId}/backups/${crypto.randomUUID()}/download`)
      .expect(404);
  });

  it('returns 409 BackupNotReady for a non-complete row', async () => {
    const pendingId = crypto.randomUUID();
    await db.insert(schema.serverBackups).values({
      id: pendingId,
      serverId: stoppedServerId,
      actorId: adminId,
      idempotencyKey: crypto.randomUUID(),
      minecraftVersionAtClaim: '1.21.1',
      archiveBudgetBytes: 1000,
      status: 'PENDING',
      deadlineAt: new Date(Date.now() + 60_000),
    });
    await adminAgent
      .get(`/api/servers/${stoppedServerId}/backups/${pendingId}/download`)
      .expect(409)
      .expect((response) => {
        if (response.body?.error !== 'BackupNotReady') {
          throw new Error(`unexpected error ${response.body?.error}`);
        }
      });
    await db.delete(schema.serverBackups).where(eq(schema.serverBackups.id, pendingId));
  });

  it('returns 202 VERIFYING with Retry-After, then streams verified bytes with exact headers and audit', async () => {
    verifyMode = 'verifying';
    const pending = await adminAgent
      .get(`/api/servers/${stoppedServerId}/backups/${downloadBackupId}/download`)
      .expect(202);
    expect(pending.headers['retry-after']).toBe('6');
    expect(pending.body).toEqual({ status: 'VERIFYING' });

    verifyMode = 'verified';
    const requestId = nextRequestId('download');
    const downloaded = await adminAgent
      .get(`/api/servers/${stoppedServerId}/backups/${downloadBackupId}/download`)
      .set('X-Request-Id', requestId)
      .expect(200);
    expect(downloaded.headers['content-type']).toBe('application/gzip');
    expect(downloaded.headers['content-length']).toBe(String(manifest.archiveBytes));
    expect(downloaded.headers['content-disposition']).toBe(
      `attachment; filename="minepanel-${downloadBackupId}.tar.gz"`,
    );
    expect(downloaded.headers['x-archive-sha256']).toBe('a'.repeat(64));
    expect(downloaded.headers['x-content-type-options']).toBe('nosniff');
    expect(downloaded.headers['cache-control']).toBe('no-store, private');
    expect(downloaded.headers['accept-ranges']).toBe('none');
    expect(downloaded.body.length).toBe(manifest.archiveBytes);
    const auditRows = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.requestId, requestId));
    expect(auditRows.map((row) => row.action)).toContain('server.backup.download.started');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const finishedRows = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.requestId, requestId));
    expect(finishedRows.map((row) => row.action)).toContain('server.backup.download.finished');
  });

  it('rejects Range/If-Range with 416 and explicit HEAD with 405', async () => {
    await adminAgent
      .get(`/api/servers/${stoppedServerId}/backups/${downloadBackupId}/download`)
      .set('Range', 'bytes=0-1')
      .expect(416)
      .expect((response) => {
        if (response.body?.error !== 'RANGE_NOT_SUPPORTED') {
          throw new Error(`unexpected range error ${response.body?.error}`);
        }
      });
    await adminAgent
      .head(`/api/servers/${stoppedServerId}/backups/${downloadBackupId}/download`)
      .expect(405);
  });

  it('maps helper conflict to 409 and helper outage to 503', async () => {
    verifyMode = 'conflict';
    await adminAgent
      .get(`/api/servers/${stoppedServerId}/backups/${downloadBackupId}/download`)
      .expect(409)
      .expect((response) => {
        if (response.body?.error !== 'BackupArtifactUnavailable') {
          throw new Error(`unexpected conflict error ${response.body?.error}`);
        }
      });
    verifyMode = 'verified';
    helperDown = true;
    try {
      await adminAgent
        .get(`/api/servers/${stoppedServerId}/backups/${downloadBackupId}/download`)
        .expect(503);
    } finally {
      helperDown = false;
    }
  });

  it('refuses a refresh session below the 60s floor and a revoked session', async () => {
    await db
      .update(schema.refreshTokens)
      .set({ expiresAt: new Date(Date.now() + 30_000) })
      .where(eq(schema.refreshTokens.userId, adminId));
    await adminAgent
      .get(`/api/servers/${stoppedServerId}/backups/${downloadBackupId}/download`)
      .expect(401)
      .expect((response) => {
        if (response.body?.error !== 'DownloadSessionExpiring') {
          throw new Error(`unexpected expiry error ${response.body?.error}`);
        }
      });
    await db
      .update(schema.refreshTokens)
      .set({ expiresAt: new Date(Date.now() + 60 * 60 * 1000) })
      .where(eq(schema.refreshTokens.userId, adminId));
    await db.delete(schema.refreshTokens).where(eq(schema.refreshTokens.userId, adminId));
    await adminAgent
      .get(`/api/servers/${stoppedServerId}/backups/${downloadBackupId}/download`)
      .expect(401)
      .expect((response) => {
        if (response.body?.error !== 'DownloadSessionInvalid') {
          throw new Error(`unexpected revoked error ${response.body?.error}`);
        }
      });
  });

  it('keeps restore create uniformly 404 when either flag is off and status/rollback accessible', async () => {
    await setFlag(true);
    setRestoreFlag(false);
    await adminAgent
      .post(`/api/servers/${restoreServerId}/backups/${restoreBackupId}/restore`)
      .set('Idempotency-Key', nextKey())
      .send({})
      .expect(404);
    await writeRestoreProof(restoreId);
    setRestoreFlag(true);
    const created = await adminAgent
      .post(`/api/servers/${restoreServerId}/backups/${restoreBackupId}/restore`)
      .set('Idempotency-Key', nextKey())
      .send({})
      .expect(202);
    expect(created.body.restoreId).toBe(restoreId);
    expect(created.headers.location).toBe(`/api/servers/${restoreServerId}/restores/${restoreId}`);
    await adminAgent
      .get(`/api/servers/${restoreServerId}/restores/${restoreId}`)
      .expect(200)
      .expect((response) => {
        if (response.body.restoreId !== restoreId || response.body.status !== 'PENDING') {
          throw new Error('restore status mismatch');
        }
      });
    setRestoreFlag(false);
    await adminAgent.get(`/api/servers/${restoreServerId}/restores/${restoreId}`).expect(200);
    await adminAgent
      .post(`/api/servers/${restoreServerId}/restores/${restoreId}/rollback`)
      .set('Idempotency-Key', nextKey())
      .send({})
      .expect(409);

    await setFlag(false);
    const restoresBefore = await db
      .select()
      .from(schema.serverRestores)
      .where(eq(schema.serverRestores.serverId, restoreServerId));
    await setFlag(true);
    setRestoreFlag(false);
    await adminAgent
      .post(`/api/servers/${restoreServerId}/backups/${restoreBackupId}/restore`)
      .send({})
      .expect(404);
    await setFlag(false);
    setRestoreFlag(true);
    await adminAgent
      .post(`/api/servers/${restoreServerId}/backups/${restoreBackupId}/restore`)
      .send({})
      .expect(404);
    await setFlag(false);
    await request(app.getHttpServer())
      .post(`/api/servers/${restoreServerId}/backups/${restoreBackupId}/restore`)
      .set('Idempotency-Key', nextKey())
      .send({})
      .expect(401);
    const nonDisclosing = (response: { body?: { message?: string; restoreId?: string } }) => {
      if (response.body?.message !== 'Not Found' || response.body?.restoreId !== undefined) {
        throw new Error(`disclosing restore body ${JSON.stringify(response.body)}`);
      }
    };
    await adminAgent
      .post(`/api/servers/${restoreServerId}/backups/${restoreBackupId}/restore`)
      .send({})
      .expect(404)
      .expect(nonDisclosing);
    await adminAgent
      .post(`/api/servers/not-a-uuid/backups/not-a-uuid/restore`)
      .set('Idempotency-Key', nextKey())
      .send({})
      .expect(404)
      .expect(nonDisclosing);
    await adminAgent
      .post(`/api/servers/${crypto.randomUUID()}/backups/${crypto.randomUUID()}/restore`)
      .set('Idempotency-Key', nextKey())
      .send({})
      .expect(404)
      .expect(nonDisclosing);
    await userAgent
      .post(`/api/servers/${restoreServerId}/backups/${restoreBackupId}/restore`)
      .set('Idempotency-Key', nextKey())
      .send({})
      .expect(404)
      .expect(nonDisclosing);
    await adminAgent
      .post(`/api/servers/${restoreServerId}/backups/${restoreBackupId}/restore`)
      .set('Idempotency-Key', nextKey())
      .send({})
      .expect(404)
      .expect(nonDisclosing);
    const restoresAfter = await db
      .select()
      .from(schema.serverRestores)
      .where(eq(schema.serverRestores.serverId, restoreServerId));
    expect(restoresAfter).toHaveLength(restoresBefore.length);
    await adminAgent.get(`/api/servers/${restoreServerId}/restores/${restoreId}`).expect(200);
    await adminAgent
      .get(`/api/servers/${restoreServerId}/restores/${crypto.randomUUID()}`)
      .expect(404);
    await adminAgent
      .post(`/api/servers/${restoreServerId}/restores/${restoreId}/rollback`)
      .set('Idempotency-Key', nextKey())
      .send({})
      .expect(409);
    await adminAgent
      .post(`/api/servers/${restoreServerId}/backups/${downloadBackupId}/restore`)
      .set('Idempotency-Key', nextKey())
      .send({})
      .expect(404);
    await setFlag(true);
    setRestoreFlag(true);

    await db
      .update(schema.serverRestores)
      .set({ status: 'FAILED' })
      .where(eq(schema.serverRestores.id, restoreId));
    await db
      .update(schema.serverBackups)
      .set({ minecraftVersionAtClaim: '1.20.1' })
      .where(eq(schema.serverBackups.id, restoreBackupId));
    await adminAgent
      .post(`/api/servers/${restoreServerId}/backups/${restoreBackupId}/restore`)
      .set('Idempotency-Key', nextKey())
      .send({})
      .expect(409)
      .expect((response) => {
        if (response.body?.error !== 'RestoreUnsupportedProfile') {
          throw new Error(`unexpected version error ${response.body?.error}`);
        }
      });
    await db
      .update(schema.serverBackups)
      .set({ minecraftVersionAtClaim: '1.21.1', status: 'FAILED' })
      .where(eq(schema.serverBackups.id, restoreBackupId));
    await adminAgent
      .post(`/api/servers/${restoreServerId}/backups/${restoreBackupId}/restore`)
      .set('Idempotency-Key', nextKey())
      .send({})
      .expect(409)
      .expect((response) => {
        if (response.body?.error !== 'BackupArtifactUnavailable') {
          throw new Error(`unexpected archive error ${response.body?.error}`);
        }
      });
    await db
      .update(schema.serverBackups)
      .set({ status: 'SUCCEEDED' })
      .where(eq(schema.serverBackups.id, restoreBackupId));
  });

  it('replays restore admission by actor/server/backup key without duplicate effects', async () => {
    await setFlag(true);
    setRestoreFlag(true);
    const replayBackupId = crypto.randomUUID();
    const otherBackupId = crypto.randomUUID();
    const insertBackup = async (id: string, serverId: string): Promise<void> => {
      await db.insert(schema.serverBackups).values({
        id,
        serverId,
        actorId: adminId,
        idempotencyKey: crypto.randomUUID(),
        minecraftVersionAtClaim: '1.21.1',
        archiveBudgetBytes: 10_000,
        status: 'SUCCEEDED',
        deadlineAt: new Date(Date.now() + 60_000),
        archiveBytes: 1234,
        sourceBytes: 2345,
        largestFileBytes: 100,
        entryCount: 7,
        archiveSha256: 'a'.repeat(64),
        manifestSha256: 'b'.repeat(64),
      });
    };
    await insertBackup(replayBackupId, restoreServerId);
    await insertBackup(otherBackupId, restoreServerId);
    const key = crypto.randomUUID();
    const replayRestoreId = crypto.randomUUID();
    await writeRestoreProof(replayRestoreId, restoreServerId, replayBackupId);
    const first = await adminAgent
      .post(`/api/servers/${restoreServerId}/backups/${replayBackupId}/restore`)
      .set('Idempotency-Key', key)
      .send({})
      .expect(202);
    expect(first.body.restoreId).toBe(replayRestoreId);

    // Replay must survive proof removal and target/backup drift.
    await fs.unlink(path.join(restoreProofDir, 'proof.json'));
    await db
      .update(schema.serverBackups)
      .set({ status: 'FAILED' })
      .where(eq(schema.serverBackups.id, replayBackupId));
    const replay = await adminAgent
      .post(`/api/servers/${restoreServerId}/backups/${replayBackupId}/restore`)
      .set('Idempotency-Key', key)
      .send({})
      .expect(202);
    expect(replay.body.restoreId).toBe(replayRestoreId);
    await db
      .update(schema.serverBackups)
      .set({ status: 'SUCCEEDED' })
      .where(eq(schema.serverBackups.id, replayBackupId));

    await adminAgent
      .post(`/api/servers/${restoreServerId}/backups/${otherBackupId}/restore`)
      .set('Idempotency-Key', key)
      .send({})
      .expect(409)
      .expect((response) => {
        if (response.body?.error !== 'IdempotencyConflict') {
          throw new Error(`unexpected replay conflict ${response.body?.error}`);
        }
      });

    await db.delete(schema.serverRestores).where(eq(schema.serverRestores.id, replayRestoreId));
    const concurrentKey = crypto.randomUUID();
    const concurrentRestoreId = crypto.randomUUID();
    await writeRestoreProof(concurrentRestoreId, restoreServerId, replayBackupId);
    const [left, right] = await Promise.all([
      adminAgent
        .post(`/api/servers/${restoreServerId}/backups/${replayBackupId}/restore`)
        .set('Idempotency-Key', concurrentKey)
        .send({}),
      adminAgent
        .post(`/api/servers/${restoreServerId}/backups/${replayBackupId}/restore`)
        .set('Idempotency-Key', concurrentKey)
        .send({}),
    ]);
    expect([left.status, right.status].sort()).toEqual([202, 202].sort());
    expect([left.status, right.status]).not.toContain(500);
    const concurrentRows = await db
      .select()
      .from(schema.serverRestores)
      .where(eq(schema.serverRestores.serverId, restoreServerId));
    expect(concurrentRows.filter((row) => row.id === concurrentRestoreId)).toHaveLength(1);
    await db.delete(schema.serverRestores).where(eq(schema.serverRestores.id, concurrentRestoreId));

    const secondServerId = crypto.randomUUID();
    await db.insert(schema.servers).values({
      id: secondServerId,
      name: `restore-replay-${crypto.randomUUID()}`,
      port: 25591,
      status: 'STOPPED',
      containerId: 'replay-container',
      provider: 'VANILLA',
      version: '1.21.1',
      accessType: 'PRIVATE',
      ownerId: adminId,
    });
    trackedServerIds.add(secondServerId);
    app.get(RconAdmissionService).markProvisionedAfterBoot(secondServerId);
    const secondBackupId = crypto.randomUUID();
    await insertBackup(secondBackupId, secondServerId);
    const secondRestoreId = crypto.randomUUID();
    await writeRestoreProof(secondRestoreId, secondServerId, secondBackupId);
    const cross = await adminAgent
      .post(`/api/servers/${secondServerId}/backups/${secondBackupId}/restore`)
      .set('Idempotency-Key', key)
      .send({})
      .expect(202);
    expect(cross.body.restoreId).toBe(secondRestoreId);
    expect(cross.body.restoreId).not.toBe(replayRestoreId);
    await db.delete(schema.serverRestores).where(eq(schema.serverRestores.id, secondRestoreId));
    await db.delete(schema.serverBackups).where(eq(schema.serverBackups.id, secondBackupId));
    await db.delete(schema.serverBackups).where(eq(schema.serverBackups.id, replayBackupId));
    await db.delete(schema.serverBackups).where(eq(schema.serverBackups.id, otherBackupId));
  });

  it('keeps exact-op status readable and fails closed for recovery/approve without a profile', async () => {
    await db
      .update(schema.serverRestores)
      .set({ phase: 'SWAPPED', status: 'NEEDS_ROLLBACK', updatedAt: new Date() })
      .where(eq(schema.serverRestores.id, restoreId));
    setRestoreFlag(false);
    await adminAgent
      .get(`/api/servers/${restoreServerId}/restores/${restoreId}`)
      .expect(200)
      .expect((response) => {
        if (response.body.phase !== 'SWAPPED' || response.body.status !== 'NEEDS_ROLLBACK') {
          throw new Error('unexpected recovery status');
        }
      });
    await adminAgent
      .post(`/api/servers/${restoreServerId}/restores/${restoreId}/rollback`)
      .set('Idempotency-Key', nextKey())
      .send({})
      .expect(503);
    await db
      .update(schema.serverRestores)
      .set({ phase: 'SWAPPED', status: 'RUNNING', updatedAt: new Date() })
      .where(eq(schema.serverRestores.id, restoreId));
    await adminAgent
      .post(`/api/servers/${restoreServerId}/restores/${restoreId}/approve-start`)
      .set('Idempotency-Key', nextKey())
      .send({})
      .expect(503);
    await db
      .update(schema.serverRestores)
      .set({ phase: 'SWAPPED', status: 'RUNNING', updatedAt: new Date() })
      .where(eq(schema.serverRestores.id, restoreId));
    setRestoreFlag(true);
  });

  it('fences lifecycle/delete and refuses restore with an active backup, and backup with an active restore', async () => {
    await adminAgent.delete(`/api/servers/${restoreServerId}`).expect(409);
    await db
      .update(schema.serverRestores)
      .set({ status: 'FAILED', phase: 'FAILED', updatedAt: new Date() })
      .where(eq(schema.serverRestores.id, restoreId));
    const activeBackupId = crypto.randomUUID();
    await db.insert(schema.serverBackups).values({
      id: activeBackupId,
      serverId: stoppedServerId,
      actorId: adminId,
      idempotencyKey: crypto.randomUUID(),
      minecraftVersionAtClaim: '1.21.1',
      archiveBudgetBytes: 10_000,
      status: 'PENDING',
      deadlineAt: new Date(Date.now() + 60_000),
    });
    await writeRestoreProof(crypto.randomUUID());
    await adminAgent
      .post(`/api/servers/${restoreServerId}/backups/${restoreBackupId}/restore`)
      .set('Idempotency-Key', nextKey())
      .send({})
      .expect(409)
      .expect((response) => {
        if (response.body?.error !== 'RestoreInProgress') {
          throw new Error(`unexpected error ${response.body?.error}`);
        }
      });
    await db.delete(schema.serverBackups).where(eq(schema.serverBackups.id, activeBackupId));
    await db
      .update(schema.serverRestores)
      .set({ status: 'PENDING', phase: 'ADMITTED', updatedAt: new Date() })
      .where(eq(schema.serverRestores.id, restoreId));
    await adminAgent
      .post(`/api/servers/${stoppedServerId}/backups`)
      .set('Idempotency-Key', nextKey())
      .send({})
      .expect(429);
    await db
      .update(schema.serverRestores)
      .set({ status: 'FAILED', phase: 'FAILED', updatedAt: new Date() })
      .where(eq(schema.serverRestores.id, restoreId));
  });

  it('serializes backup-vs-restore admission across both tables in both lock orders', async () => {
    const admit = async (kind: 'backup' | 'restore', serverId: string, id: string): Promise<void> =>
      db.transaction(async (tx) => {
        await lockLifecycle(tx);
        const [backupActive] = await tx
          .select({ id: schema.serverBackups.id })
          .from(schema.serverBackups)
          .where(inArray(schema.serverBackups.status, ['PENDING', 'RUNNING', 'AMBIGUOUS']))
          .limit(1);
        const [restoreActive] = await tx
          .select({ id: schema.serverRestores.id })
          .from(schema.serverRestores)
          .where(
            inArray(schema.serverRestores.status, [
              'PENDING',
              'RUNNING',
              'AMBIGUOUS',
              'NEEDS_ROLLBACK',
            ]),
          )
          .limit(1);
        if (backupActive !== undefined || restoreActive !== undefined) {
          throw new Error('BUSY');
        }
        if (kind === 'backup') {
          await tx.insert(schema.serverBackups).values({
            id,
            serverId,
            actorId: adminId,
            idempotencyKey: crypto.randomUUID(),
            minecraftVersionAtClaim: '1.21.1',
            archiveBudgetBytes: 10_000,
            status: 'PENDING',
            deadlineAt: new Date(Date.now() + 60_000),
          });
          return;
        }
        await tx.insert(schema.serverRestores).values({
          id,
          serverId,
          backupId: restoreBackupId,
          actorId: adminId,
          idempotencyKey: crypto.randomUUID(),
          backupManifestSha256: 'b'.repeat(64),
          backupArchiveSha256: 'a'.repeat(64),
          backupArchiveBytes: 1234,
          capturedContainerId: 'restore-container-1',
          capturedTargetGeneration: 'restore-container-1:1',
          stageSlotId: crypto.randomUUID(),
          phase: 'ADMITTED',
          status: 'PENDING',
          deadlineAt: new Date(Date.now() + 60_000),
        });
      });

    for (const order of ['backup-first', 'restore-first'] as const) {
      const backupId = crypto.randomUUID();
      const restoreCandidateId = crypto.randomUUID();
      const calls =
        order === 'backup-first'
          ? [
              admit('backup', stoppedServerId, backupId),
              admit('restore', restoreServerId, restoreCandidateId),
            ]
          : [
              admit('restore', restoreServerId, restoreCandidateId),
              admit('backup', stoppedServerId, backupId),
            ];
      try {
        const results = await Promise.allSettled(calls);
        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
        expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
      } finally {
        await db.delete(schema.serverBackups).where(eq(schema.serverBackups.id, backupId));
        await db
          .delete(schema.serverRestores)
          .where(eq(schema.serverRestores.id, restoreCandidateId));
      }
    }
  });

  it('returns 503 when the helper is unavailable', async () => {
    helperDown = true;
    try {
      await adminAgent
        .post(`/api/servers/${stoppedServerId}/backups`)
        .set('Idempotency-Key', nextKey())
        .send({})
        .expect(503)
        .expect((response) => {
          if (response.body?.error !== 'BackupHelperUnavailable') {
            throw new Error(`unexpected error ${response.body?.error}`);
          }
        });
    } finally {
      helperDown = false;
    }
  });

  it('files create: flag-off 404, helper success and replay/conflict/idempotency', async () => {
    await refreshAdminLogin();
    filesServerId = await createServerRow({
      name: 'files-e2e',
      port: 25599,
      containerId: 'files-container-1',
      status: 'STOPPED',
    });
    process.env.SERVER_FILESYSTEM_ENABLED = 'false';
    process.env.SERVER_FILESYSTEM_WRITES_ENABLED = 'false';
    const key = nextKey();
    await adminAgent
      .put(`/api/servers/${filesServerId}/files/content`)
      .set('X-MinePanel-File-Name', 'notes.txt')
      .set('Idempotency-Key', key)
      .set('If-None-Match', '*')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('hello'))
      .expect(404);
    await db
      .insert(schema.serverFileEnrollment)
      .values({
        id: 'singleton',
        serverId: filesServerId,
        workspaceIdentity: '22222222-2222-4222-8222-222222222222',
        profile: 'files-v1',
        state: 'ACTIVE',
        epoch: 1,
        helperEpoch: 'epoch-1',
        workspaceDevice: '1',
        workspaceInode: '2',
        enrolledBy: adminId,
      })
      .onConflictDoUpdate({
        target: schema.serverFileEnrollment.id,
        set: {
          serverId: filesServerId,
          state: 'ACTIVE',
          retiredAt: null,
          helperEpoch: 'epoch-1',
          workspaceDevice: '1',
          workspaceInode: '2',
        },
      });
    process.env.SERVER_FILESYSTEM_ENABLED = 'true';
    process.env.SERVER_FILESYSTEM_WRITES_ENABLED = 'true';
    filesHelperMode = 'ok';
    const created = await adminAgent
      .put(`/api/servers/${filesServerId}/files/content`)
      .set('X-MinePanel-File-Name', 'notes.txt')
      .set('Idempotency-Key', key)
      .set('If-None-Match', '*')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('hello'))
      .expect(201);
    expect(created.body.status).toBe('SUCCEEDED');
    expect(created.headers.location).toBeUndefined();
    expect(created.body.entry?.name).toBe('notes.txt');
    const replay = await adminAgent
      .put(`/api/servers/${filesServerId}/files/content`)
      .set('X-MinePanel-File-Name', 'notes.txt')
      .set('Idempotency-Key', key)
      .set('If-None-Match', '*')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('hello'))
      .expect(201);
    expect(replay.body.operationId).toBe(created.body.operationId);
    await adminAgent
      .put(`/api/servers/${filesServerId}/files/content`)
      .set('X-MinePanel-File-Name', 'other.txt')
      .set('Idempotency-Key', key)
      .set('If-None-Match', '*')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('hello'))
      .expect(409);
    filesHelperMode = 'exists';
    await adminAgent
      .put(`/api/servers/${filesServerId}/files/content`)
      .set('X-MinePanel-File-Name', 'exists.txt')
      .set('Idempotency-Key', nextKey())
      .set('If-None-Match', '*')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('hello'))
      .expect(412);
    const [existsRow] = await db
      .select()
      .from(schema.serverFileOperations)
      .where(
        and(
          eq(schema.serverFileOperations.serverId, filesServerId),
          eq(schema.serverFileOperations.name, 'exists.txt'),
        ),
      );
    expect(existsRow?.state).toBe('FAILED');
    expect(existsRow?.reason).toBe('TARGET_EXISTS');
    filesHelperMode = 'ok';
    const beforeUnenrolled = helperCalls.length;
    await filesCreate(stoppedServerId, 'unenrolled.txt', nextKey()).expect(404);
    expect(helperCalls.slice(beforeUnenrolled).some((call) => call.includes('/v1/files/'))).toBe(
      false,
    );
    await adminAgent.get(`/api/servers/${filesServerId}/files/entries`).expect(404);
  });

  const refreshAdminLogin = async (): Promise<void> => {
    await db
      .delete(schema.serverFileOperations)
      .where(eq(schema.serverFileOperations.actorId, adminId));
    app.get(FileCreateService).resetRateBuckets();
    await adminAgent
      .post('/api/auth/login')
      .send({ identifier: adminUsername, password: 'AdminPassword123!' })
      .expect(200);
  };

  const filesCreate = (target: string, name: string, key: string, body = 'hello') =>
    adminAgent
      .put(`/api/servers/${target}/files/content`)
      .set('X-MinePanel-File-Name', name)
      .set('Idempotency-Key', key)
      .set('If-None-Match', '*')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from(body));

  it('files create: helper down 503 and no non-terminal row', async () => {
    await refreshAdminLogin();
    process.env.SERVER_FILESYSTEM_ENABLED = 'true';
    process.env.SERVER_FILESYSTEM_WRITES_ENABLED = 'true';
    helperDown = true;
    try {
      await filesCreate(filesServerId, 'down.txt', nextKey())
        .expect(503)
        .expect((r) => {
          if (r.body?.error !== 'FileHelperUnavailable')
            throw new Error(`unexpected ${r.body?.error}`);
        });
    } finally {
      helperDown = false;
    }
    const rows = await db
      .select()
      .from(schema.serverFileOperations)
      .where(
        and(
          eq(schema.serverFileOperations.serverId, filesServerId),
          inArray(schema.serverFileOperations.state, ['ADMITTED', 'RUNNING', 'AMBIGUOUS']),
        ),
      );
    expect(rows.length).toBe(0);
  });

  it('files create: oversized 413 and precondition/media 428/415 with no helper call', async () => {
    await refreshAdminLogin();
    const before = helperCalls.length;
    await adminAgent
      .put(`/api/servers/${filesServerId}/files/content`)
      .set('X-MinePanel-File-Name', 'big.txt')
      .set('Idempotency-Key', nextKey())
      .set('If-None-Match', '*')
      .set('Content-Type', 'application/octet-stream')
      .set('Content-Length', '4194305')
      .send(Buffer.from('x'))
      .expect(413);
    await adminAgent
      .put(`/api/servers/${filesServerId}/files/content`)
      .set('X-MinePanel-File-Name', 'nopre.txt')
      .set('Idempotency-Key', nextKey())
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('hello'))
      .expect(428);
    await adminAgent
      .put(`/api/servers/${filesServerId}/files/content`)
      .set('X-MinePanel-File-Name', 'media.txt')
      .set('Idempotency-Key', nextKey())
      .set('If-None-Match', '*')
      .set('Content-Type', 'text/plain')
      .send(Buffer.from('hello'))
      .expect(415);
    expect(helperCalls.slice(before).some((call) => call.includes('/v1/files/'))).toBe(false);
  });

  it('files create: IDOR 404 and USER/MOD visible pilot 403 without helper call', async () => {
    await refreshAdminLogin();
    const before = helperCalls.length;
    await adminAgent
      .get(`/api/servers/${runningServerId}/files/operations/11111111-1111-4111-8111-111111111111`)
      .expect(404);
    const modName = `files_mod_${Date.now()}`;
    await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({ email: `${modName}@example.com`, username: modName, password: 'ModPassword123!' })
      .expect(201);
    const [mod] = await db.select().from(schema.users).where(eq(schema.users.username, modName));
    if (!mod) throw new Error('mod fixture missing');
    trackedUserIds.add(mod.id);
    await db.update(schema.users).set({ role: 'MOD' }).where(eq(schema.users.id, mod.id));
    await db.insert(schema.serverAccess).values({
      id: crypto.randomUUID(),
      userId: mod.id,
      serverId: filesServerId,
      status: 'APPROVED',
      approvedAt: new Date(),
    });
    await db.insert(schema.serverAccess).values({
      id: crypto.randomUUID(),
      userId,
      serverId: filesServerId,
      status: 'APPROVED',
      approvedAt: new Date(),
    });
    const modAgent = request.agent(app.getHttpServer());
    await modAgent
      .post('/api/auth/login')
      .send({ identifier: modName, password: 'ModPassword123!' })
      .expect(200);
    await db.insert(schema.serverAccess).values({
      id: crypto.randomUUID(),
      userId: mod.id,
      serverId: runningServerId,
      status: 'APPROVED',
      approvedAt: new Date(),
    });
    await modAgent
      .put(`/api/servers/${filesServerId}/files/content`)
      .set('X-MinePanel-File-Name', 'mod.txt')
      .set('Idempotency-Key', nextKey())
      .set('If-None-Match', '*')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('hello'))
      .expect(403);
    await modAgent
      .put(`/api/servers/${runningServerId}/files/content`)
      .set('X-MinePanel-File-Name', 'mod.txt')
      .set('Idempotency-Key', nextKey())
      .set('If-None-Match', '*')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('hello'))
      .expect(404);
    await userAgent
      .put(`/api/servers/${filesServerId}/files/content`)
      .set('X-MinePanel-File-Name', 'user.txt')
      .set('Idempotency-Key', nextKey())
      .set('If-None-Match', '*')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('hello'))
      .expect(403);
    await userAgent
      .put(`/api/servers/${filesServerId}/files/content`)
      .set('X-MinePanel-File-Name', 'Bad Name.txt')
      .set('Idempotency-Key', nextKey())
      .set('If-None-Match', '*')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('hello'))
      .expect(403);
    expect(
      helperCalls.slice(before).filter((call) => /v1\/files\/.*(payload|commit)/.test(call)),
    ).toHaveLength(0);
  });

  it('files create: active backup 409 FileOperationBusy and reconcile AMBIGUOUS', async () => {
    await refreshAdminLogin();
    const backupId = crypto.randomUUID();
    await db.insert(schema.serverBackups).values({
      id: backupId,
      serverId: filesServerId,
      actorId: adminId,
      requestId: null,
      idempotencyKey: crypto.randomUUID(),
      minecraftVersionAtClaim: '1.21.1',
      archiveBudgetBytes: 10_000,
      status: 'PENDING',
      deadlineAt: new Date(Date.now() + 60_000),
    });
    try {
      await filesCreate(filesServerId, 'busy.txt', nextKey())
        .expect(409)
        .expect((r) => {
          if (r.body?.error !== 'FileOperationBusy') throw new Error(`unexpected ${r.body?.error}`);
        });
    } finally {
      await db.delete(schema.serverBackups).where(eq(schema.serverBackups.id, backupId));
    }
    const opId = crypto.randomUUID();
    const key = nextKey();
    await db.insert(schema.serverFileOperations).values({
      id: opId,
      serverId: filesServerId,
      actorId: adminId,
      idempotencyKey: key,
      name: 'admitted.txt',
      kind: 'CREATE',
      expectedAbsent: true,
      capturedServerId: filesServerId,
      capturedContainerId: 'files-container-1',
      capturedWorkspace: '22222222-2222-4222-8222-222222222222',
      epoch: 1,
      state: 'ADMITTED',
    });
    filesOpStates.set(opId, { state: 'AMBIGUOUS' });
    try {
      await app.get(FileCreateService).onModuleInit();
      const [row] = await db
        .select()
        .from(schema.serverFileOperations)
        .where(eq(schema.serverFileOperations.id, opId));
      expect(row?.state).toBe('AMBIGUOUS');
      expect(row?.reason).toBe('STARTUP_RECONCILE');
      const audit = await db
        .select()
        .from(schema.auditLog)
        .where(eq(schema.auditLog.action, 'server.fs.file.reconcile'));
      expect(audit.some((a) => a.targetId === opId)).toBe(true);
      await filesCreate(filesServerId, 'blocked.txt', nextKey()).expect(409);
    } finally {
      await db.delete(schema.serverFileOperations).where(eq(schema.serverFileOperations.id, opId));
    }
  });

  it('files create: helper 500 on commit becomes AMBIGUOUS with status event', async () => {
    await refreshAdminLogin();
    process.env.SERVER_FILESYSTEM_ENABLED = 'true';
    process.env.SERVER_FILESYSTEM_WRITES_ENABLED = 'true';
    filesHelperMode = 'commit500';
    const key = nextKey();
    try {
      await filesCreate(filesServerId, 'ambig.txt', key).expect(503);
    } finally {
      filesHelperMode = 'ok';
    }
    const [row] = await db
      .select()
      .from(schema.serverFileOperations)
      .where(
        and(
          eq(schema.serverFileOperations.serverId, filesServerId),
          eq(schema.serverFileOperations.idempotencyKey, key),
        ),
      );
    expect(row?.state).toBe('AMBIGUOUS');
    const events = await db.select().from(schema.systemEvents);
    expect(
      events.some((e) => e.type === 'server.fs.file.status.changed' && e.targetId === row?.id),
    ).toBe(true);
    await db
      .delete(schema.serverFileOperations)
      .where(eq(schema.serverFileOperations.id, row?.id ?? ''));
  });

  it('files create: startup reconcile uses exact helper evidence', async () => {
    await refreshAdminLogin();
    process.env.SERVER_FILESYSTEM_ENABLED = 'true';
    process.env.SERVER_FILESYSTEM_WRITES_ENABLED = 'true';
    const committedId = crypto.randomUUID();
    await db.insert(schema.serverFileOperations).values({
      id: committedId,
      serverId: filesServerId,
      actorId: adminId,
      idempotencyKey: nextKey(),
      name: 'committed.txt',
      kind: 'CREATE',
      expectedAbsent: true,
      capturedServerId: filesServerId,
      capturedContainerId: 'files-container-1',
      capturedWorkspace: '22222222-2222-4222-8222-222222222222',
      capturedProof: 'files-v1:epoch-1:1:2',
      stageCount: 5,
      stageDigest: 'abcdef0123456789',
      epoch: 1,
      state: 'ADMITTED',
    });
    filesOpStates.set(committedId, {
      state: 'COMMITTED',
      name: 'committed.txt',
      sizeBytes: 5,
      etag: '"abcdef0123456789"',
    });
    try {
      await app.get(FileCreateService).onModuleInit();
      const [row] = await db
        .select()
        .from(schema.serverFileOperations)
        .where(eq(schema.serverFileOperations.id, committedId));
      expect(row?.state).toBe('SUCCEEDED');
      const audits = await db
        .select()
        .from(schema.auditLog)
        .where(eq(schema.auditLog.targetId, committedId));
      expect(audits.some((a) => a.action === 'server.fs.file.create')).toBe(true);
      const events = await db.select().from(schema.systemEvents);
      expect(
        events.some(
          (e) => e.type === 'server.fs.file.status.changed' && e.targetId === committedId,
        ),
      ).toBe(true);
    } finally {
      await db
        .delete(schema.serverFileOperations)
        .where(eq(schema.serverFileOperations.id, committedId));
    }
    const missingId = crypto.randomUUID();
    await db.insert(schema.serverFileOperations).values({
      id: missingId,
      serverId: filesServerId,
      actorId: adminId,
      idempotencyKey: nextKey(),
      name: 'missing.txt',
      kind: 'CREATE',
      expectedAbsent: true,
      capturedServerId: filesServerId,
      capturedContainerId: 'files-container-1',
      capturedWorkspace: '22222222-2222-4222-8222-222222222222',
      epoch: 1,
      state: 'RUNNING',
    });
    try {
      await app.get(FileCreateService).onModuleInit();
      const [row] = await db
        .select()
        .from(schema.serverFileOperations)
        .where(eq(schema.serverFileOperations.id, missingId));
      expect(row?.state).toBe('AMBIGUOUS');
      expect(row?.reason).toBe('STARTUP_RECONCILE');
    } finally {
      await db
        .delete(schema.serverFileOperations)
        .where(eq(schema.serverFileOperations.id, missingId));
    }
  });

  it('files create: reconcile keeps unproven commit ambiguous', async () => {
    await refreshAdminLogin();
    process.env.SERVER_FILESYSTEM_ENABLED = 'true';
    process.env.SERVER_FILESYSTEM_WRITES_ENABLED = 'true';
    const unprovenId = crypto.randomUUID();
    await db.insert(schema.serverFileOperations).values({
      id: unprovenId,
      serverId: filesServerId,
      actorId: adminId,
      idempotencyKey: nextKey(),
      name: 'unproven.txt',
      kind: 'CREATE',
      expectedAbsent: true,
      capturedServerId: filesServerId,
      capturedContainerId: 'files-container-1',
      capturedWorkspace: '22222222-2222-4222-8222-222222222222',
      capturedProof: 'files-v1:epoch-1:1:2',
      epoch: 1,
      state: 'RUNNING',
    });
    filesOpStates.set(unprovenId, {
      state: 'COMMITTED',
      name: 'unproven.txt',
      sizeBytes: 5,
      etag: '"abcdef0123456789"',
    });
    try {
      await app.get(FileCreateService).onModuleInit();
      const [row] = await db
        .select()
        .from(schema.serverFileOperations)
        .where(eq(schema.serverFileOperations.id, unprovenId));
      expect(row?.state).toBe('AMBIGUOUS');
      expect(row?.reason).toBe('STARTUP_RECONCILE');
    } finally {
      await db
        .delete(schema.serverFileOperations)
        .where(eq(schema.serverFileOperations.id, unprovenId));
      filesOpStates.delete(unprovenId);
    }
  });

  it('files create: revoked refresh session is rejected with no admitted row', async () => {
    process.env.SERVER_FILESYSTEM_ENABLED = 'true';
    process.env.SERVER_FILESYSTEM_WRITES_ENABLED = 'true';
    await db.delete(schema.refreshTokens).where(eq(schema.refreshTokens.userId, adminId));
    const key = nextKey();
    await filesCreate(filesServerId, 'revoked.txt', key).expect(401);
    const rows = await db
      .select()
      .from(schema.serverFileOperations)
      .where(eq(schema.serverFileOperations.idempotencyKey, key));
    expect(rows.length).toBe(0);
  });

  it('files create: capability mismatch and target drift refusals', async () => {
    await refreshAdminLogin();
    process.env.SERVER_FILESYSTEM_ENABLED = 'true';
    process.env.SERVER_FILESYSTEM_WRITES_ENABLED = 'true';
    let before = helperCalls.length;
    filesCapsEpoch = 'wrong-epoch';
    try {
      await filesCreate(filesServerId, 'capmismatch.txt', nextKey()).expect(503);
    } finally {
      filesCapsEpoch = 'epoch-1';
    }
    expect(helperCalls.slice(before).some((c) => c === 'POST /v1/files/ops')).toBe(false);

    before = helperCalls.length;
    dockerTargetMode = 'drift';
    try {
      await filesCreate(filesServerId, 'driftpre.txt', nextKey()).expect(503);
    } finally {
      dockerTargetMode = 'ok';
    }
    expect(helperCalls.slice(before).some((c) => c === 'POST /v1/files/ops')).toBe(false);

    before = helperCalls.length;
    dockerTargetCalls = 0;
    dockerTargetMode = 'drift_commit';
    const key = nextKey();
    try {
      await filesCreate(filesServerId, 'driftcommit.txt', key).expect(503);
    } finally {
      dockerTargetMode = 'ok';
    }
    expect(helperCalls.slice(before).some((c) => c === 'POST /v1/files/ops')).toBe(true);
    expect(helperCalls.slice(before).some((c) => c.includes('/commit'))).toBe(false);
    const [row] = await db
      .select()
      .from(schema.serverFileOperations)
      .where(
        and(
          eq(schema.serverFileOperations.serverId, filesServerId),
          eq(schema.serverFileOperations.idempotencyKey, key),
        ),
      );
    expect(row?.state).toBe('FAILED');
    expect(row?.reason).toBe('TARGET_DRIFT');
  });

  it('files create: rate limits and host-wide admission fences', async () => {
    await refreshAdminLogin();
    process.env.SERVER_FILESYSTEM_ENABLED = 'true';
    process.env.SERVER_FILESYSTEM_WRITES_ENABLED = 'true';
    for (let i = 0; i < 4; i += 1) {
      await db.insert(schema.serverFileOperations).values({
        id: crypto.randomUUID(),
        serverId: filesServerId,
        actorId: adminId,
        idempotencyKey: nextKey(),
        name: 'old.txt',
        kind: 'CREATE',
        expectedAbsent: true,
        capturedServerId: filesServerId,
        capturedContainerId: 'files-container-1',
        capturedWorkspace: '22222222-2222-4222-8222-222222222222',
        epoch: 1,
        state: 'FAILED',
      });
    }
    const limited = await filesCreate(filesServerId, 'limited.txt', nextKey()).expect(429);
    expect(limited.body?.error).toBe('TooManyRequests');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    await db
      .delete(schema.serverFileOperations)
      .where(eq(schema.serverFileOperations.actorId, adminId));
    for (let i = 0; i < 60; i += 1) {
      await db.insert(schema.serverFileOperations).values({
        id: crypto.randomUUID(),
        serverId: filesServerId,
        actorId: adminId,
        idempotencyKey: nextKey(),
        name: 'day.txt',
        kind: 'CREATE',
        expectedAbsent: true,
        capturedServerId: filesServerId,
        capturedContainerId: 'files-container-1',
        capturedWorkspace: '22222222-2222-4222-8222-222222222222',
        epoch: 1,
        state: 'FAILED',
        createdAt: new Date(Date.now() - 3_600_000),
      });
    }
    await filesCreate(filesServerId, 'daily.txt', nextKey()).expect(429);
    await db
      .delete(schema.serverFileOperations)
      .where(eq(schema.serverFileOperations.actorId, adminId));

    const backupId = crypto.randomUUID();
    await db.insert(schema.serverBackups).values({
      id: backupId,
      serverId: stoppedServerId,
      actorId: adminId,
      requestId: null,
      idempotencyKey: crypto.randomUUID(),
      minecraftVersionAtClaim: '1.21.1',
      archiveBudgetBytes: 10_000,
      status: 'PENDING',
      deadlineAt: new Date(Date.now() + 60_000),
    });
    try {
      await filesCreate(filesServerId, 'hostbusy.txt', nextKey())
        .expect(409)
        .expect((r) => {
          if (r.body?.error !== 'FileOperationBusy')
            throw new Error(`unexpected ${String(r.body?.error)}`);
        });
    } finally {
      await db.delete(schema.serverBackups).where(eq(schema.serverBackups.id, backupId));
    }
    const otherOp = crypto.randomUUID();
    await db.insert(schema.serverFileOperations).values({
      id: otherOp,
      serverId: stoppedServerId,
      actorId: adminId,
      idempotencyKey: nextKey(),
      name: 'other.txt',
      kind: 'CREATE',
      expectedAbsent: true,
      capturedServerId: stoppedServerId,
      capturedContainerId: 'other',
      capturedWorkspace: '22222222-2222-4222-8222-222222222222',
      epoch: 1,
      state: 'ADMITTED',
    });
    try {
      await filesCreate(filesServerId, 'hostfilebusy.txt', nextKey()).expect(409);
    } finally {
      await db
        .delete(schema.serverFileOperations)
        .where(eq(schema.serverFileOperations.id, otherOp));
    }
  });

  it('files create: quota headroom refusal returns 422 with no admission or reserve', async () => {
    await refreshAdminLogin();
    process.env.SERVER_FILESYSTEM_ENABLED = 'true';
    process.env.SERVER_FILESYSTEM_WRITES_ENABLED = 'true';
    for (const mode of ['lowBytes', 'lowInodes'] as const) {
      filesCapacityMode = mode;
      const before = helperCalls.length;
      const key = nextKey();
      try {
        const response = await filesCreate(filesServerId, 'quota.txt', key).expect(422);
        expect(response.body?.error).toBe('InsufficientQuota');
      } finally {
        filesCapacityMode = 'ok';
      }
      expect(helperCalls.slice(before).some((c) => c === 'POST /v1/files/ops')).toBe(false);
      const rows = await db
        .select()
        .from(schema.serverFileOperations)
        .where(eq(schema.serverFileOperations.idempotencyKey, key));
      expect(rows.length).toBe(0);
    }
  });

  it('files create: EDQUOT is QUOTA_EXCEEDED and missing enrollment proof refuses', async () => {
    await refreshAdminLogin();
    process.env.SERVER_FILESYSTEM_ENABLED = 'true';
    process.env.SERVER_FILESYSTEM_WRITES_ENABLED = 'true';
    const key = nextKey();
    filesHelperMode = 'edquot';
    try {
      await filesCreate(filesServerId, 'quota-late.txt', key).expect(503);
    } finally {
      filesHelperMode = 'ok';
    }
    const [quotaRow] = await db
      .select()
      .from(schema.serverFileOperations)
      .where(eq(schema.serverFileOperations.idempotencyKey, key));
    expect(quotaRow?.state).toBe('FAILED');
    expect(quotaRow?.reason).toBe('QUOTA_EXCEEDED');

    await db
      .update(schema.serverFileEnrollment)
      .set({ helperEpoch: null })
      .where(eq(schema.serverFileEnrollment.serverId, filesServerId));
    const before = helperCalls.length;
    try {
      await filesCreate(filesServerId, 'noproof.txt', nextKey()).expect(503);
    } finally {
      await db
        .update(schema.serverFileEnrollment)
        .set({ helperEpoch: 'epoch-1' })
        .where(eq(schema.serverFileEnrollment.serverId, filesServerId));
    }
    expect(helperCalls.slice(before).some((c) => c === 'POST /v1/files/ops')).toBe(false);
  });

  it('files create: client abort mid-body records FAILED CLIENT_ABORTED without commit', async () => {
    await refreshAdminLogin();
    process.env.SERVER_FILESYSTEM_ENABLED = 'true';
    process.env.SERVER_FILESYSTEM_WRITES_ENABLED = 'true';
    await app.listen(0);
    // SAFETY: app.listen just bound a TCP loopback port, so address() is AddressInfo.
    const port = (app.getHttpServer().address() as AddressInfo).port;
    const login = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: adminUsername, password: 'AdminPassword123!' }),
    });
    expect(login.status).toBe(200);
    const cookies = login.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    const key = nextKey();
    const before = helperCalls.length;
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'PUT',
          path: `/api/servers/${filesServerId}/files/content`,
          headers: {
            cookie: cookies,
            'content-type': 'application/octet-stream',
            'x-minepanel-file-name': 'aborted.txt',
            'idempotency-key': key,
            'if-none-match': '*',
            'content-length': '100',
          },
        },
        () => resolve(),
      );
      req.on('error', () => resolve());
      req.on('socket', () => {
        req.write(Buffer.alloc(10, 0x61));
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 50);
      });
      req.on('error', reject);
      setTimeout(() => resolve(), 500);
    });
    let row: typeof schema.serverFileOperations.$inferSelect | undefined;
    for (let i = 0; i < 30; i += 1) {
      [row] = await db
        .select()
        .from(schema.serverFileOperations)
        .where(eq(schema.serverFileOperations.idempotencyKey, key));
      if (row !== undefined && (row.state === 'FAILED' || row.state === 'AMBIGUOUS')) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(helperCalls.slice(before).some((c) => c.includes('/commit'))).toBe(false);
    expect(row?.state).toBe('FAILED');
    expect(row?.reason).toBe('CLIENT_ABORTED');
  });

  it('files create: uncertain reserve is resolved by GET and seal', async () => {
    await refreshAdminLogin();
    process.env.SERVER_FILESYSTEM_ENABLED = 'true';
    process.env.SERVER_FILESYSTEM_WRITES_ENABLED = 'true';
    const droppedKey = nextKey();
    filesHelperMode = 'reserveDrop';
    try {
      await filesCreate(filesServerId, 'dropped.txt', droppedKey).expect(503);
    } finally {
      filesHelperMode = 'ok';
    }
    const [dropped] = await db
      .select()
      .from(schema.serverFileOperations)
      .where(eq(schema.serverFileOperations.idempotencyKey, droppedKey));
    expect(dropped?.state).toBe('FAILED');
    expect(dropped?.reason).toBe('HELPER_RESERVE_FAILED');
    await filesCreate(filesServerId, 'notes.txt', nextKey()).expect(201);

    const noSealKey = nextKey();
    filesHelperMode = 'reserveDropNoSeal';
    try {
      await filesCreate(filesServerId, 'noscale.txt', noSealKey).expect(503);
    } finally {
      filesHelperMode = 'ok';
    }
    const [noSeal] = await db
      .select()
      .from(schema.serverFileOperations)
      .where(eq(schema.serverFileOperations.idempotencyKey, noSealKey));
    expect(noSeal?.state).toBe('AMBIGUOUS');
  });

  it('files create: pre-commit enrollment retirement and run identity drift fail before commit', async () => {
    await refreshAdminLogin();
    process.env.SERVER_FILESYSTEM_ENABLED = 'true';
    process.env.SERVER_FILESYSTEM_WRITES_ENABLED = 'true';
    const retireKey = nextKey();
    let before = helperCalls.length;
    filesPayloadHook = async () => {
      await db
        .update(schema.serverFileEnrollment)
        .set({ state: 'RETIRED', retiredAt: new Date() })
        .where(eq(schema.serverFileEnrollment.serverId, filesServerId));
    };
    try {
      await filesCreate(filesServerId, 'retire.txt', retireKey).expect(503);
    } finally {
      filesPayloadHook = null;
      await db
        .update(schema.serverFileEnrollment)
        .set({ state: 'ACTIVE', retiredAt: null })
        .where(eq(schema.serverFileEnrollment.serverId, filesServerId));
    }
    const [retired] = await db
      .select()
      .from(schema.serverFileOperations)
      .where(eq(schema.serverFileOperations.idempotencyKey, retireKey));
    expect(retired?.state).toBe('FAILED');
    expect(retired?.reason).toBe('ENROLLMENT_RETIRED');
    expect(helperCalls.slice(before).some((c) => c.includes('/commit'))).toBe(false);

    before = helperCalls.length;
    dockerTargetCalls = 0;
    dockerTargetMode = 'runid_change';
    const runKey = nextKey();
    try {
      await filesCreate(filesServerId, 'runid.txt', runKey).expect(503);
    } finally {
      dockerTargetMode = 'ok';
    }
    const [drifted] = await db
      .select()
      .from(schema.serverFileOperations)
      .where(eq(schema.serverFileOperations.idempotencyKey, runKey));
    expect(drifted?.state).toBe('FAILED');
    expect(drifted?.reason).toBe('TARGET_DRIFT');
    expect(helperCalls.slice(before).some((c) => c.includes('/commit'))).toBe(false);
  });

  it('files create: post-stage boundary capacity and crash-after-commit reconcile', async () => {
    await refreshAdminLogin();
    process.env.SERVER_FILESYSTEM_ENABLED = 'true';
    process.env.SERVER_FILESYSTEM_WRITES_ENABLED = 'true';
    for (const mode of ['postOk', 'postOver'] as const) {
      filesCapacityMode = 'ok';
      filesPayloadHook = async () => {
        filesCapacityMode = mode;
      };
      try {
        if (mode === 'postOk') {
          await filesCreate(filesServerId, 'notes.txt', nextKey()).expect(201);
        } else {
          const response = await filesCreate(filesServerId, 'postover.txt', nextKey()).expect(422);
          expect(response.body?.error).toBe('InsufficientQuota');
        }
      } finally {
        filesPayloadHook = null;
        filesCapacityMode = 'ok';
      }
    }
    filesHelperMode = 'commitDrop';
    const dropKey = nextKey();
    try {
      await filesCreate(filesServerId, 'crashcommit.txt', dropKey).expect(503);
    } finally {
      filesHelperMode = 'ok';
    }
    const [dropped] = await db
      .select()
      .from(schema.serverFileOperations)
      .where(eq(schema.serverFileOperations.idempotencyKey, dropKey));
    expect(dropped?.state).toBe('AMBIGUOUS');
    expect(dropped?.stageDigest).not.toBeNull();
    await app.get(FileCreateService).onModuleInit();
    const [reconciled] = await db
      .select()
      .from(schema.serverFileOperations)
      .where(eq(schema.serverFileOperations.id, dropped?.id ?? ''));
    expect(reconciled?.state).toBe('SUCCEEDED');
    expect(reconciled?.reason).toBe('STARTUP_RECONCILED');
  });
});
