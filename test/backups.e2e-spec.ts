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
import { eq, inArray } from 'drizzle-orm';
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
import { FilesystemModule } from '../src/filesystem/filesystem.module';
import { GatewayModule } from '../src/gateway/gateway.module';
import { ServersModule } from '../src/servers/servers.module';
import { SetupModule } from '../src/setup/setup.module';
import { UsersModule } from '../src/users/users.module';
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
  const helperCalls: string[] = [];
  let tokenDir: string;
  let mcDataDir: string;
  let adminId: string;
  let adminAgent: ReturnType<typeof request.agent>;
  let userAgent: ReturnType<typeof request.agent>;
  let stoppedServerId: string;
  let runningServerId: string;
  let privateServerId: string;
  let downloadBackupId = '';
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
    checkBackupQuiescence: jest.fn(async (serverId: string) =>
      serverId === runningServerId ? { ok: false, code: 'NOT_STOPPED' } : { ok: true },
    ),
    findManagedContainer: jest.fn().mockResolvedValue(null),
    inspectContainer: jest.fn(),
    getHostInfo: jest.fn(),
    getHostDiskInfo: jest.fn(),
  });

  const createServerRow = async (values: {
    name: string;
    port: number;
    status: schema.Server['status'];
    containerId: string | null;
    accessType?: schema.Server['accessType'];
  }): Promise<string> => {
    const id = crypto.randomUUID();
    await db.insert(schema.servers).values({
      id,
      name: values.name,
      provider: 'PAPER',
      version: '1.21.1',
      port: values.port,
      containerId: values.containerId,
      status: values.status,
      ownerId: adminId,
      accessType: values.accessType ?? 'OPEN',
    });
    trackedServerIds.add(id);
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
    const adminUsername = `backup_admin_${stamp}`;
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
});
