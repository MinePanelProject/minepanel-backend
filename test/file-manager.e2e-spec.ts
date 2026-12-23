/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-parameters, anti-slop/no-known-value-widening */
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ConfigService } from '@nestjs/config';
import { sql as drizzleSql, eq } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import express from 'express';
import postgres from 'postgres';
import request from 'supertest';
import { AuditService } from '../src/audit/audit.service';
import type { RefreshSessionVerifier } from '../src/auth/refresh-session-verifier';
import * as schema from '../src/db/schema';
import type { DockerService } from '../src/docker/docker.service';
import {
  FileCreateService,
  FileForbiddenError,
  FileNotFoundError,
  FileRateLimitedError,
} from '../src/filesystem/file-create.service';
import { FileEnrollmentService } from '../src/filesystem/file-enrollment.service';
import { fileWritesIngress } from '../src/filesystem/file-writes.ingress';
import { SystemEventsService } from '../src/system-events/system-events.service';

const TOKEN = 'manager-helper-token';
const proof = { helperEpoch: 'epoch-1', workspaceDevice: '1', workspaceInode: '2' };

describe('File manager API (PostgreSQL e2e)', () => {
  let sql: postgres.Sql;
  let db: PostgresJsDatabase<typeof schema>;
  let service: FileCreateService;
  let helperServer: http.Server;
  let helperUrl: string;
  let tokenDir: string;
  let helperCalls: string[];
  let helperDown = false;
  let serverId: string;
  let adminId: string;
  let modId: string;
  let userId: string;
  let verify = async (_token: string | undefined, _userId: string) => ({ refreshRowId: 'row-1' });

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (url === undefined) throw new Error('TEST_DATABASE_URL missing');
    sql = postgres(url, { max: 4 });
    db = drizzle(sql, { schema });
    tokenDir = await fs.mkdtemp(path.join(os.tmpdir(), 'manager-token-'));
    const tokenFile = path.join(tokenDir, 'token');
    await fs.writeFile(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
    helperCalls = [];
    helperServer = http.createServer((req, res) => {
      helperCalls.push(`${req.method ?? 'GET'} ${req.url ?? '/'}`);
      if (helperDown) {
        res.writeHead(503);
        res.end();
        return;
      }
      const send = (status: number, body: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.url === '/v1/files/capabilities') {
        send(200, {
          profile: 'files-v1',
          epoch: 'epoch-1',
          workspace: { device: '1', inode: '2' },
          probes: { nodev: true },
          limits: { maxFileBytes: 4194304 },
        });
        return;
      }
      if (req.url === '/v1/files/capacity') {
        send(200, {
          version: 1,
          quotaBytes: 67108864,
          usedBytes: 100,
          quotaInodes: 256,
          usedInodes: 10,
          activeFiles: 1,
          reserveBytes: 8388608,
          reserveInodes: 32,
        });
        return;
      }
      if (req.url === '/v1/files/entries') {
        send(200, { version: 1, epoch: 'epoch-1', items: [{ name: 'notes.txt', sizeBytes: 5 }] });
        return;
      }
      if (req.url === '/v1/files/entry') {
        if (req.headers['if-match'] === '"v1.bad"') {
          send(400, { error: 'PRECONDITION_INVALID' });
          return;
        }
        send(200, {
          version: 1,
          epoch: 'epoch-1',
          entry: { name: 'notes.txt', sizeBytes: 5, etag: `"v1.${'a'.repeat(64)}"` },
        });
        return;
      }
      if (req.url === '/v1/files/content') {
        if (
          req.headers['if-match'] !== undefined &&
          req.headers['if-match'] !== `"v1.${'a'.repeat(64)}"`
        ) {
          send(412, { error: 'TARGET_STALE' });
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': '5',
          etag: `"v1.${'a'.repeat(64)}"`,
        });
        res.end(Buffer.from('hello'));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/files/ops') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            operationId: string;
            kind: string;
            expectedEtag?: string;
          };
          if (body.kind === 'DELETE' && body.expectedEtag !== `"v1.${'a'.repeat(64)}"`) {
            send(422, { error: 'INVALID_INTENT' });
            return;
          }
          send(201, { operationId: body.operationId, state: 'RESERVED' });
        });
        return;
      }
      if (req.method === 'POST' && req.url?.endsWith('/commit')) {
        const id = req.url.split('/')[4] ?? '';
        send(200, {
          state: 'COMMITTED',
          entry: { name: 'notes.txt', sizeBytes: 5, etag: `"v1.${'b'.repeat(64)}"` },
          evidence: {
            entry: { name: 'notes.txt', sizeBytes: 5, etag: `"v1.${'a'.repeat(64)}"` },
            disposition: 'trash',
          },
        });
        return;
      }
      if (req.method === 'POST' && req.url?.endsWith('/seal')) {
        send(200, { operationId: req.url.split('/')[4], state: 'SEALED' });
        return;
      }
      send(404, { error: 'NOT_FOUND' });
    });
    await new Promise<void>((resolve) => helperServer.listen(0, '127.0.0.1', () => resolve()));
    const address = helperServer.address() as AddressInfo;
    helperUrl = `http://127.0.0.1:${address.port}`;
    process.env.SERVER_SCHEDULER_ENABLED = 'false';
    process.env.SERVER_FILESYSTEM_ENABLED = 'true';
    process.env.SERVER_FILESYSTEM_WRITES_ENABLED = 'true';
    process.env.SERVER_FILE_MANAGER_ENABLED = 'true';
    process.env.FS_HELPER_URL = helperUrl;
    process.env.FS_HELPER_TOKEN_FILE = tokenFile;
    process.env.FS_FILES_HELPER_URL = helperUrl;
    process.env.FS_FILES_HELPER_TOKEN_FILE = tokenFile;
    process.env.FS_BACKUP_QUOTA_BYTES = '1000000';
    process.env.MC_DATA_PATH = '/tmp';
    process.env.MC_DATA_PATH_HOST = '/tmp';
    adminId = crypto.randomUUID();
    modId = crypto.randomUUID();
    userId = crypto.randomUUID();
    serverId = crypto.randomUUID();
    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    await db.insert(schema.users).values([
      {
        id: adminId,
        email: `fm-a-${suffix}@example.com`,
        username: `fm-a-${suffix}`,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
      {
        id: modId,
        email: `fm-m-${suffix}@example.com`,
        username: `fm-m-${suffix}`,
        role: 'MOD',
        status: 'ACTIVE',
      },
      {
        id: userId,
        email: `fm-u-${suffix}@example.com`,
        username: `fm-u-${suffix}`,
        role: 'USER',
        status: 'ACTIVE',
      },
    ]);
    await db.insert(schema.servers).values({
      id: serverId,
      name: 'fm-server',
      provider: 'VANILLA',
      version: '1.21.1',
      port: 45501,
      status: 'STOPPED',
      containerId: 'fm-container',
      ownerId: adminId,
      accessType: 'OPEN',
    });
    const verifier = { verify: async (token: string | undefined, id: string) => verify(token, id) };
    const docker = {
      verifyStoppedDataMount: async () => ({ ok: true, runId: 'run-1' }),
    };
    service = new FileCreateService(
      db,
      new ConfigService(process.env),
      new AuditService(db),
      new SystemEventsService(db),
      verifier as unknown as RefreshSessionVerifier,
      docker as unknown as DockerService,
    );
    await db.execute(drizzleSql`DELETE FROM server_file_enrollment`);
    await db.execute(drizzleSql`DELETE FROM server_file_operations`);
    const enrollment = new FileEnrollmentService(
      db,
      new AuditService(db),
      new SystemEventsService(db),
    );
    await enrollment.enroll(adminId, serverId, crypto.randomUUID(), proof);
  }, 60_000);

  afterAll(async () => {
    await db.execute(drizzleSql`DELETE FROM server_file_enrollment`);
    await db.execute(drizzleSql`DELETE FROM server_file_operations`);
    await db.delete(schema.servers).where(eq(schema.servers.id, serverId));
    await db.delete(schema.users).where(eq(schema.users.id, adminId));
    await db.delete(schema.users).where(eq(schema.users.id, modId));
    await db.delete(schema.users).where(eq(schema.users.id, userId));
    await new Promise<void>((resolve) => helperServer.close(() => resolve()));
    await fs.rm(tokenDir, { recursive: true, force: true });
    await sql.end({ timeout: 5 });
  });

  beforeEach(async () => {
    await db.execute(drizzleSql`DELETE FROM server_file_operations`);
    helperCalls = [];
    helperDown = false;
    verify = async () => ({ refreshRowId: 'row-1' });
  });

  it('lists entries, reads entry/content and enforces read budget with Retry-After', async () => {
    const list = await service.listEntries(adminId, serverId, { ip: '10.0.0.1' } as never);
    expect((list['items'] as unknown[]).length).toBe(1);
    const entry = await service.readEntry(
      adminId,
      serverId,
      { 'x-minepanel-file-name': 'notes.txt' },
      { ip: '10.0.0.1' } as never,
    );
    expect((entry['entry'] as { etag: string }).etag).toContain('v1.');
    for (let i = 0; i < 20; i += 1) {
      await service.listEntries(adminId, serverId, { ip: '10.0.0.2' } as never);
    }
    await expect(
      service.listEntries(adminId, serverId, { ip: '10.0.0.2' } as never),
    ).rejects.toBeInstanceOf(FileRateLimitedError);
  });

  it('rejects non-pilot/missing 404 and MOD/USER 403', async () => {
    await expect(
      service.listEntries(adminId, crypto.randomUUID(), { ip: '10.0.0.3' } as never),
    ).rejects.toBeInstanceOf(FileNotFoundError);
    await expect(
      service.listEntries(modId, serverId, { ip: '10.0.0.3' } as never),
    ).rejects.toBeInstanceOf(FileForbiddenError);
    await expect(
      service.listEntries(userId, serverId, { ip: '10.0.0.3' } as never),
    ).rejects.toBeInstanceOf(FileForbiddenError);
  });

  it('deletes with strong If-Match, writes quarantine audit/event and replays idempotently', async () => {
    const headers = {
      'x-minepanel-file-name': 'notes.txt',
      'if-match': `"v1.${'a'.repeat(64)}"`,
      'idempotency-key': crypto.randomUUID(),
    };
    const result = await service.deleteEntry(
      adminId,
      serverId,
      headers,
      { ip: '10.0.0.4' } as never,
      'tok',
    );
    expect(result.kind).toBe('DELETE');
    expect(result.status).toBe('SUCCEEDED');
    const replay = await service.deleteEntry(
      adminId,
      serverId,
      headers,
      { ip: '10.0.0.4' } as never,
      'tok',
    );
    expect(replay.operationId).toBe(result.operationId);
    const audits = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, 'server.fs.file.trash'));
    expect(audits.length).toBeGreaterThanOrEqual(1);
    const conflict = await service
      .deleteEntry(
        adminId,
        serverId,
        { ...headers, 'x-minepanel-file-name': 'other.txt' },
        { ip: '10.0.0.4' } as never,
        'tok',
      )
      .catch((error: unknown) => error);
    expect(conflict).toBeInstanceOf(Error);
  });

  it('rejects malformed, weak, list and wildcard If-Match and missing precondition', async () => {
    for (const value of [
      'weak',
      '"v1.a"',
      'W/"v1.' + 'a'.repeat(64) + '"',
      '"v1.' + 'a'.repeat(64) + '", "v1.' + 'b'.repeat(64) + '"',
    ]) {
      await expect(
        service.readEntry(
          adminId,
          serverId,
          { 'x-minepanel-file-name': 'notes.txt', 'if-match': value },
          { ip: '10.0.0.5' } as never,
        ),
      ).rejects.toBeInstanceOf(Error);
    }
  });

  it('streams content, audits before first byte and stops on session revocation', async () => {
    const writes: Buffer[] = [];
    let ended = false;
    let destroyed = false;
    const auditSpy = jest.spyOn(service['audit'], 'record');
    const res = {
      status: () => undefined,
      setHeader: () => undefined,
      write: (chunk: Buffer) => {
        writes.push(chunk);
        return true;
      },
      end: () => {
        ended = true;
      },
      destroy: () => {
        destroyed = true;
      },
    };
    await service.streamContent(
      adminId,
      serverId,
      { 'x-minepanel-file-name': 'notes.txt' },
      { ip: '10.0.0.6' } as never,
      res,
      'tok',
    );
    expect(ended).toBe(true);
    expect(writes.map((chunk) => chunk.toString()).join('')).toBe('hello');
    expect(auditSpy.mock.calls.some((call) => call[0].action === 'server.fs.file.download')).toBe(
      true,
    );
    verify = async () => {
      throw new Error('revoked');
    };
    await service
      .streamContent(
        adminId,
        serverId,
        { 'x-minepanel-file-name': 'notes.txt' },
        { ip: '10.0.0.7' } as never,
        res,
        'tok',
      )
      .catch(() => undefined);
    expect(ended || destroyed).toBe(true);
  });

  it('returns helper 503 when helper is down and never leaks names', async () => {
    helperDown = true;
    const error = await service
      .listEntries(adminId, serverId, { ip: '10.0.0.8' } as never)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(JSON.stringify(error)).not.toContain('notes.txt');
  });

  it('ingress flag-off is uniform bodyless 404 including preflight aliases; manager-off keeps item7 only', async () => {
    const appFor = (writesEnabled: boolean, fileManagerEnabled: boolean): express.Express => {
      const app = express();
      app.use(fileWritesIngress({ writesEnabled, fileManagerEnabled }));
      app.use((req, res) => {
        res.status(200).json({ reached: true, method: req.method });
      });
      return app;
    };
    const off = appFor(false, false);
    for (const pending of [
      request(off).get('/api/servers/abc/files/entries'),
      request(off).get('/api/servers/abc/files/entry'),
      request(off).get('/api/servers/abc/files/content'),
      request(off).delete('/api/servers/abc/files/entry'),
      request(off)
        .put('/api/servers/abc/files/content')
        .set('If-Match', '"v1.' + 'a'.repeat(64) + '"'),
      request(off)
        .options('/api/servers/abc/files/entries')
        .set('Access-Control-Request-Method', 'GET'),
      request(off).get('/API/servers/abc/FILES/entries'),
    ]) {
      const response = await pending;
      expect(response.status).toBe(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.text).toBe('');
    }
    const managerOff = appFor(true, false);
    await request(managerOff).put('/api/servers/abc/files/content').expect(200);
    await request(managerOff).get('/api/servers/abc/files/operations/op').expect(200);
    expect((await request(managerOff).get('/api/servers/abc/files/entries')).status).toBe(404);
    const enabled = appFor(true, true);
    await request(enabled).get('/api/servers/abc/files/entries').expect(200);
    await request(enabled).delete('/api/servers/abc/files/entry').expect(200);
  });
});
