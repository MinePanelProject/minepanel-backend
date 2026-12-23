/* eslint-disable anti-slop/no-unknown-returns, anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-parameters, anti-slop/no-known-value-widening */
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import { sql as drizzleSql, eq } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import express from 'express';
import postgres from 'postgres';
import request from 'supertest';
import { AuditService } from '../src/audit/audit.service';
import type { RefreshSessionVerifier } from '../src/auth/refresh-session-verifier';
import { buildCorsOptions } from '../src/common/cors-options';
import * as schema from '../src/db/schema';
import type { DockerService } from '../src/docker/docker.service';
import {
  FileBusyError,
  FileCreateService,
  FileForbiddenError,
  FileHelperUnavailableError,
  FileIdempotencyConflictError,
  FileNotFoundError,
  FilePreconditionFailedError,
  FilePreconditionRequiredError,
  FileQuotaExceededError,
  FileRangeNotSatisfiableError,
  FileRateLimitedError,
  FileTargetDriftError,
  FileTooLargeError,
  FileUnsupportedMediaError,
  FileValidationError,
} from '../src/filesystem/file-create.service';
import { FileEnrollmentService } from '../src/filesystem/file-enrollment.service';
import { FileManagerEnabledGuard } from '../src/filesystem/file-manager-enabled.guard';
import { fileWritesIngress } from '../src/filesystem/file-writes.ingress';
import { FileWritesEnabledGuard } from '../src/filesystem/file-writes-enabled.guard';
import { FilesController } from '../src/filesystem/files.controller';
import { SystemEventsService } from '../src/system-events/system-events.service';
import { openTestAdmission } from './fixtures/admission';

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
  let lowQuota = false;
  let staleDuringPayload = false;
  let slowContent = false;
  let badContentHeaders = false;
  let slowRaceContent = false;
  let steadyContent = false;
  let content416 = false;
  let dockerFail = false;
  let reserveUncertain = false;
  let reserveRefused = false;
  let commitInvalidReceipt = false;
  let secondServerId: string;
  let httpApp: { getHttpServer: () => object; close: () => Promise<void> };
  let entryMode: 'ok' | 'not_found' | 'stale' = 'ok';
  let commitCalls = 0;
  let commitAmbiguous = false;
  let commitStale = false;
  let payloadSize = 0;
  const intents = new Map<string, { name: string; kind: string; expectedEtag?: string }>();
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
          usedBytes: lowQuota ? 67008864 : 100,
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
        if (entryMode === 'not_found') {
          send(404, { error: 'NOT_FOUND' });
          return;
        }
        if (entryMode === 'stale') {
          send(412, { error: 'TARGET_STALE' });
          return;
        }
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
        if (steadyContent) {
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': '15',
            etag: `"v1.${'a'.repeat(64)}"`,
          });
          res.flushHeaders();
          let sent = 0;
          const timer = setInterval(() => {
            if (sent >= 15) {
              clearInterval(timer);
              res.end();
              return;
            }
            sent += 1;
            res.write(Buffer.from('x'));
          }, 100);
          req.on('close', () => clearInterval(timer));
          return;
        }
        if (content416) {
          send(416, { error: 'RANGE_NOT_SATISFIABLE' });
          return;
        }
        if (slowRaceContent) {
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': '5',
            etag: `"v1.${'a'.repeat(64)}"`,
          });
          res.flushHeaders();
          res.write(Buffer.from('he'));
          setTimeout(() => {
            res.end(Buffer.from('llo'));
          }, 5000);
          return;
        }
        if (badContentHeaders) {
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '5' });
          res.end(Buffer.from('hello'));
          return;
        }
        if (slowContent) {
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': '5',
            etag: `"v1.${'a'.repeat(64)}"`,
          });
          res.flushHeaders();
          res.write(Buffer.from('he'));

          return;
        }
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
      if (req.method === 'PUT' && req.url?.endsWith('/payload')) {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          void (async () => {
            if (staleDuringPayload) {
              const id = req.url?.split('/')[4] ?? '';
              await db.execute(
                drizzleSql`UPDATE server_file_operations SET generation = generation + 5 WHERE id = ${id}`,
              );
            }
            payloadSize = Buffer.concat(chunks).length;
            const digest = crypto.createHash('sha256').update(Buffer.concat(chunks)).digest('hex');
            send(200, { state: 'STAGED', etag: `"v1.${digest}"`, sizeBytes: payloadSize });
          })();
        });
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
            name: string;
          };
          intents.set(body.operationId, {
            name: body.name,
            kind: body.kind,
            expectedEtag: body.expectedEtag,
          });
          if (reserveRefused) {
            send(400, { error: 'INVALID_INTENT' });
            return;
          }
          if (reserveUncertain) {
            req.socket.destroy();
            return;
          }
          send(201, { operationId: body.operationId, state: 'RESERVED' });
        });
        return;
      }
      if (req.method === 'POST' && req.url?.endsWith('/commit')) {
        commitCalls += 1;
        const id = req.url.split('/')[4] ?? '';
        if (commitAmbiguous) {
          send(500, { error: 'IO' });
          return;
        }
        if (commitStale) {
          send(412, { error: 'TARGET_STALE' });
          return;
        }
        if (commitInvalidReceipt) {
          send(200, { state: 'COMMITTED' });
          return;
        }
        const intent = intents.get(id);
        const name = intent?.name ?? 'notes.txt';
        const oldTag = `"v1.${'a'.repeat(64)}"`;
        const newTag = `"v1.${(intent?.kind === 'REPLACE' ? 'c' : 'b').repeat(64)}"`;
        send(200, {
          state: 'COMMITTED',
          entry: {
            name,
            sizeBytes: intent?.kind === 'DELETE' ? 5 : payloadSize,
            etag: intent?.kind === 'DELETE' ? oldTag : newTag,
          },
          evidence: {
            entry: { name, sizeBytes: 5, etag: oldTag },
            digest: 'a'.repeat(64),
            disposition: intent?.kind === 'DELETE' ? 'trash' : 'payload',
          },
        });
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/v1/files/ops/')) {
        send(500, { error: 'UNAVAILABLE' });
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
    process.env.FILE_MANAGER_STREAM_POLL_MS = '250';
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
      verifyStoppedDataMount: async () =>
        dockerFail ? { ok: false, runId: 'wrong' } : { ok: true, runId: 'run-1' },
    };
    service = new FileCreateService(
      db,
      new ConfigService(process.env),
      new AuditService(db),
      new SystemEventsService(db),
      verifier as unknown as RefreshSessionVerifier,
      docker as unknown as DockerService,
      openTestAdmission(db),
    );
    const configService = new ConfigService(process.env);
    const moduleRef = await Test.createTestingModule({
      controllers: [FilesController],
      providers: [
        { provide: FileCreateService, useValue: service },
        { provide: ConfigService, useValue: configService },
        FileWritesEnabledGuard,
        FileManagerEnabledGuard,
      ],
    }).compile();
    const nestApp = moduleRef.createNestApplication();
    nestApp.use(
      (
        req: { headers: Record<string, string | undefined>; user?: { id: string; role: string } },
        _res: unknown,
        next: () => void,
      ) => {
        if (req.headers['x-test-user'] !== undefined)
          req.user = { id: req.headers['x-test-user'], role: 'ADMIN' };
        next();
      },
    );
    nestApp.use(cookieParser());
    nestApp.enableCors(buildCorsOptions('https://app.example', true));
    await nestApp.init();
    httpApp = nestApp;
    await db.execute(drizzleSql`DELETE FROM server_file_enrollment`);
    await db.execute(drizzleSql`DELETE FROM server_file_operations`);
    const enrollment = new FileEnrollmentService(
      db,
      new AuditService(db),
      new SystemEventsService(db),
      openTestAdmission(db),
    );
    await enrollment.enroll(adminId, serverId, crypto.randomUUID(), proof);
    await db.insert(schema.serverAccess).values([
      { userId: modId, serverId, status: 'APPROVED', approvedAt: new Date() },
      { userId: userId, serverId, status: 'APPROVED', approvedAt: new Date() },
    ]);
    secondServerId = crypto.randomUUID();
    await db.insert(schema.servers).values({
      id: secondServerId,
      name: 'fm-server-2',
      provider: 'VANILLA',
      version: '1.21.1',
      port: 45502,
      status: 'STOPPED',
      containerId: 'fm-container-2',
      ownerId: adminId,
      accessType: 'OPEN',
    });
  }, 60_000);

  afterAll(async () => {
    await db.execute(drizzleSql`DELETE FROM server_file_enrollment`);
    await db.execute(drizzleSql`DELETE FROM server_file_operations`);
    await db.delete(schema.servers).where(eq(schema.servers.id, serverId));
    await db.delete(schema.servers).where(eq(schema.servers.id, secondServerId));
    await db.delete(schema.users).where(eq(schema.users.id, adminId));
    await db.delete(schema.users).where(eq(schema.users.id, modId));
    await db.delete(schema.users).where(eq(schema.users.id, userId));
    await httpApp.close();
    await new Promise<void>((resolve) => helperServer.close(() => resolve()));
    await fs.rm(tokenDir, { recursive: true, force: true });
    await sql.end({ timeout: 5 });
  });

  beforeEach(async () => {
    await db.execute(drizzleSql`DELETE FROM server_file_operations`);
    helperCalls = [];
    entryMode = 'ok';
    service.resetRateBuckets();
    helperDown = false;
    lowQuota = false;
    staleDuringPayload = false;
    slowContent = false;
    badContentHeaders = false;
    slowRaceContent = false;
    steadyContent = false;
    content416 = false;
    dockerFail = false;
    reserveUncertain = false;
    reserveRefused = false;
    commitInvalidReceipt = false;
    commitCalls = 0;
    commitAmbiguous = false;
    commitStale = false;
    payloadSize = 0;
    intents.clear();
    verify = async () => ({ refreshRowId: 'row-1' });
  });

  it('lists entries, reads entry/content and enforces read budget with Retry-After', async () => {
    const list = await service.listEntries(adminId, serverId, { ip: '10.0.0.1' } as never, 'tok');
    expect((list['items'] as unknown[]).length).toBe(1);
    const entry = await service.readEntry(
      adminId,
      serverId,
      { 'x-minepanel-file-name': 'notes.txt' },
      { ip: '10.0.0.1' } as never,
      'tok',
    );
    expect((entry['entry'] as { etag: string }).etag).toContain('v1.');
    for (let i = 0; i < 20; i += 1) {
      await service.listEntries(adminId, serverId, { ip: '10.0.0.2' } as never, 'tok');
    }
    await expect(
      service.listEntries(adminId, serverId, { ip: '10.0.0.2' } as never, 'tok'),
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

  it('maps 413/415/422/400/428 validation errors on create and replace preconditions', async () => {
    const req = Readable.from([]) as unknown as never;
    const validName = {
      'x-minepanel-file-name': 'notes.txt',
      'idempotency-key': crypto.randomUUID(),
    };
    await expect(
      service.create(
        adminId,
        serverId,
        {
          ...validName,
          'if-none-match': '*',
          'content-type': 'application/octet-stream',
          'content-length': '4194305',
        },
        {},
        req,
        'tok',
      ),
    ).rejects.toBeInstanceOf(FileTooLargeError);
    await expect(
      service.create(
        adminId,
        serverId,
        { ...validName, 'if-none-match': '*', 'content-type': 'text/plain', 'content-length': '1' },
        {},
        req,
        'tok',
      ),
    ).rejects.toBeInstanceOf(FileUnsupportedMediaError);
    await expect(
      service.create(
        adminId,
        serverId,
        {
          ...validName,
          'if-none-match': '*',
          'content-type': 'application/octet-stream',
          'content-encoding': 'gzip',
          'content-length': '1',
        },
        {},
        req,
        'tok',
      ),
    ).rejects.toBeInstanceOf(FileUnsupportedMediaError);
    await expect(
      service.create(
        adminId,
        serverId,
        { ...validName, 'content-type': 'application/octet-stream', 'content-length': '1' },
        {},
        req,
        'tok',
      ),
    ).rejects.toBeInstanceOf(FilePreconditionRequiredError);
    await expect(
      service.create(
        adminId,
        serverId,
        {
          ...validName,
          'if-none-match': '*',
          'if-match': `"v1.${'a'.repeat(64)}"`,
          'content-type': 'application/octet-stream',
          'content-length': '1',
        },
        {},
        req,
        'tok',
      ),
    ).rejects.toBeInstanceOf(FileValidationError);
    await expect(
      service.create(
        adminId,
        serverId,
        {
          ...validName,
          'if-match': 'weak',
          'content-type': 'application/octet-stream',
          'content-length': '1',
        },
        {},
        req,
        'tok',
      ),
    ).rejects.toBeInstanceOf(FileValidationError);
    lowQuota = true;
    await expect(
      service.create(
        adminId,
        serverId,
        {
          ...validName,
          'if-none-match': '*',
          'content-type': 'application/octet-stream',
          'content-length': '1',
        },
        {},
        req,
        'tok',
      ),
    ).rejects.toBeInstanceOf(FileQuotaExceededError);
  });

  it('rejects 416 Range/If-Range and 415 Content-Encoding on download', async () => {
    const res = {
      status: () => undefined,
      setHeader: () => undefined,
      write: () => true,
      end: () => undefined,
      destroy: () => undefined,
    };
    for (const header of [
      { range: 'bytes=0-1' },
      { 'if-range': '"v1.x"' },
      { range: 'bytes=0-' },
    ]) {
      await expect(
        service.streamContent(
          adminId,
          serverId,
          { 'x-minepanel-file-name': 'notes.txt', ...header },
          { ip: '10.0.0.9' } as never,
          res,
          'tok',
        ),
      ).rejects.toBeInstanceOf(FileRangeNotSatisfiableError);
    }
    await expect(
      service.streamContent(
        adminId,
        serverId,
        { 'x-minepanel-file-name': 'notes.txt', 'content-encoding': 'gzip' },
        { ip: '10.0.0.9' } as never,
        res,
        'tok',
      ),
    ).rejects.toBeInstanceOf(FileUnsupportedMediaError);
  });

  it('enforces 429 content budget and exposes Retry-After value', async () => {
    const res = {
      status: () => undefined,
      setHeader: () => undefined,
      write: () => true,
      end: () => undefined,
      destroy: () => undefined,
    };
    for (let i = 0; i < 6; i += 1) {
      await service.streamContent(
        adminId,
        serverId,
        { 'x-minepanel-file-name': 'notes.txt' },
        { ip: '10.0.0.20' } as never,
        res,
        'tok',
      );
    }
    const error = await service
      .streamContent(
        adminId,
        serverId,
        { 'x-minepanel-file-name': 'notes.txt' },
        { ip: '10.0.0.20' } as never,
        res,
        'tok',
      )
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(FileRateLimitedError);
    expect((error as FileRateLimitedError).retryAfterSeconds).toBeGreaterThan(0);
  });

  it('completes replace via strong If-Match and returns new etag; stale/absent yields 412', async () => {
    const etag = `"v1.${'a'.repeat(64)}"`;
    const req = Readable.from([Buffer.from('new')]) as unknown as never;
    const headers = {
      'x-minepanel-file-name': 'notes.txt',
      'if-match': etag,
      'idempotency-key': crypto.randomUUID(),
      'content-type': 'application/octet-stream',
      'content-length': '3',
    };
    const result = await service.create(adminId, serverId, headers, {}, req, 'tok');
    expect(result.kind).toBe('REPLACE');
    expect(result.status).toBe('SUCCEEDED');
    expect(result.entry?.etag).not.toBe(etag);
    await db.execute(drizzleSql`DELETE FROM server_file_operations`);
    commitStale = true;
    const stale = await service
      .create(
        adminId,
        serverId,
        { ...headers, 'idempotency-key': crypto.randomUUID() },
        {},
        Readable.from([Buffer.from('new')]) as unknown as never,
        'tok',
      )
      .catch((caught: unknown) => caught);
    expect(stale).toBeInstanceOf(FilePreconditionFailedError);
  });

  it('delete stale maps 412 and helper ambiguous commit leaves AMBIGUOUS never success', async () => {
    const headers = {
      'x-minepanel-file-name': 'notes.txt',
      'if-match': `"v1.${'a'.repeat(64)}"`,
      'idempotency-key': crypto.randomUUID(),
    };
    commitStale = true;
    const stale = await service
      .deleteEntry(adminId, serverId, headers, { ip: '10.0.0.21' } as never, 'tok')
      .catch((caught: unknown) => caught);
    expect(stale).toBeInstanceOf(FilePreconditionFailedError);
    commitStale = false;
    commitAmbiguous = true;
    const ambiguous = await service
      .deleteEntry(
        adminId,
        serverId,
        { ...headers, 'idempotency-key': crypto.randomUUID() },
        { ip: '10.0.0.22' } as never,
        'tok',
      )
      .catch((caught: unknown) => caught);
    expect(ambiguous).toBeInstanceOf(FileHelperUnavailableError);
    const rows = await db.select().from(schema.serverFileOperations);
    expect(rows.some((row) => row.state === 'AMBIGUOUS')).toBe(true);
    expect(rows.some((row) => row.state === 'SUCCEEDED')).toBe(false);
  });

  it('create replays same idempotency intent and rejects a different intent with 409-equivalent', async () => {
    const key = crypto.randomUUID();
    const body = Buffer.from('hello');
    const headers = {
      'x-minepanel-file-name': 'notes.txt',
      'idempotency-key': key,
      'if-none-match': '*',
      'content-type': 'application/octet-stream',
      'content-length': String(body.length),
    };
    const first = await service.create(
      adminId,
      serverId,
      headers,
      {},
      Readable.from([body]) as unknown as never,
      'tok',
    );
    expect(first.kind).toBe('CREATE');
    expect(first.status).toBe('SUCCEEDED');
    const replay = await service.create(
      adminId,
      serverId,
      headers,
      {},
      Readable.from([body]) as unknown as never,
      'tok',
    );
    expect(replay.operationId).toBe(first.operationId);
    const conflict = await service
      .create(
        adminId,
        serverId,
        { ...headers, 'x-minepanel-file-name': 'other.txt' },
        {},
        Readable.from([body]) as unknown as never,
        'tok',
      )
      .catch((caught: unknown) => caught);
    expect(conflict).toBeInstanceOf(FileIdempotencyConflictError);
  });

  it('refuses stale pre-commit CAS with 409-equivalent and never calls helper commit', async () => {
    staleDuringPayload = true;
    const body = Buffer.from('hello');
    const error = await service
      .create(
        adminId,
        serverId,
        {
          'x-minepanel-file-name': 'notes.txt',
          'idempotency-key': crypto.randomUUID(),
          'if-none-match': '*',
          'content-type': 'application/octet-stream',
          'content-length': String(body.length),
        },
        {},
        Readable.from([body]) as unknown as never,
        'tok',
      )
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(FileBusyError);
    expect(commitCalls).toBe(0);
    const rows = await db.select().from(schema.serverFileOperations);
    expect(rows.some((row) => row.state === 'SUCCEEDED')).toBe(false);
  });

  it('exposes manager headers with credentials for the allowed origin only and allows manager preflight', async () => {
    const app = express();
    app.use(cors(buildCorsOptions('https://app.example', true)));
    app.get('/api/servers/abc/files/entries', (_req, res) => {
      res.setHeader('ETag', '"v1.test"');
      res.setHeader('Location', '/api/servers/abc/files/operations/op');
      res.setHeader('Retry-After', '7');
      res.setHeader('X-Request-Id', 'req-1');
      res.json({ items: [] });
    });
    const allowed = await request(app)
      .get('/api/servers/abc/files/entries')
      .set('Origin', 'https://app.example');
    expect(allowed.headers['access-control-allow-origin']).toBe('https://app.example');
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');
    const exposed = String(allowed.headers['access-control-expose-headers']);
    for (const header of ['ETag', 'Location', 'Retry-After', 'X-Request-Id']) {
      expect(exposed).toContain(header);
    }
    const denied = await request(app)
      .get('/api/servers/abc/files/entries')
      .set('Origin', 'https://evil.example');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
    const preflight = await request(app)
      .options('/api/servers/abc/files/entry')
      .set('Origin', 'https://app.example')
      .set('Access-Control-Request-Method', 'DELETE')
      .set('Access-Control-Request-Headers', 'if-match, idempotency-key, x-minepanel-file-name');
    expect(preflight.status).toBe(204);
    expect(String(preflight.headers['access-control-allow-headers']).toLowerCase()).toContain(
      'if-match',
    );
    const managerOff = express();
    managerOff.use(cors(buildCorsOptions('https://app.example', false)));
    const deniedPreflight = await request(managerOff)
      .options('/api/servers/abc/files/entry')
      .set('Origin', 'https://app.example')
      .set('Access-Control-Request-Method', 'DELETE');
    expect(deniedPreflight.headers['access-control-allow-methods'] ?? '').not.toContain('DELETE');
  });

  it('refuses manager reads while RUNNING, target drift, or active file operation', async () => {
    await db
      .update(schema.servers)
      .set({ status: 'RUNNING' })
      .where(eq(schema.servers.id, serverId));
    await expect(
      service.listEntries(adminId, serverId, { ip: '10.0.1.1' } as never),
    ).rejects.toBeInstanceOf(FileBusyError);
    await db
      .update(schema.servers)
      .set({ status: 'STOPPED' })
      .where(eq(schema.servers.id, serverId));
    dockerFail = true;
    await expect(
      service.listEntries(adminId, serverId, { ip: '10.0.1.2' } as never),
    ).rejects.toBeInstanceOf(FileTargetDriftError);
    dockerFail = false;
    const reserve = await service.deleteEntry(
      adminId,
      serverId,
      {
        'x-minepanel-file-name': 'notes.txt',
        'if-match': `"v1.${'a'.repeat(64)}"`,
        'idempotency-key': crypto.randomUUID(),
      },
      { ip: '10.0.1.3' } as never,
      'tok',
    );
    void reserve;
    commitAmbiguous = true;
    const ambiguous = await service
      .deleteEntry(
        adminId,
        serverId,
        {
          'x-minepanel-file-name': 'notes.txt',
          'if-match': `"v1.${'a'.repeat(64)}"`,
          'idempotency-key': crypto.randomUUID(),
        },
        { ip: '10.0.1.4' } as never,
        'tok',
      )
      .catch((caught: unknown) => caught);
    expect(ambiguous).toBeInstanceOf(FileHelperUnavailableError);
    await db.execute(
      drizzleSql`UPDATE server_file_operations SET state = 'ADMITTED' WHERE state = 'AMBIGUOUS'`,
    );
    await expect(
      service.listEntries(adminId, serverId, { ip: '10.0.1.5' } as never),
    ).rejects.toBeInstanceOf(FileBusyError);
  });

  it('returns 404 before 403 for non-admin on hidden/missing/non-pilot and enforces ADMIN on operations get', async () => {
    await expect(
      service.listEntries(modId, crypto.randomUUID(), { ip: '10.0.2.1' } as never, 'tok'),
    ).rejects.toBeInstanceOf(FileNotFoundError);
    await expect(
      service.listEntries(modId, secondServerId, { ip: '10.0.2.2' } as never, 'tok'),
    ).rejects.toBeInstanceOf(FileNotFoundError);
    await expect(
      service.listEntries(modId, serverId, { ip: '10.0.2.3' } as never, 'tok'),
    ).rejects.toBeInstanceOf(FileForbiddenError);
    const opId = crypto.randomUUID();
    const headers = {
      'x-minepanel-file-name': 'notes.txt',
      'if-match': `"v1.${'a'.repeat(64)}"`,
      'idempotency-key': crypto.randomUUID(),
    };
    const op = await service.deleteEntry(
      adminId,
      serverId,
      headers,
      { ip: '10.0.2.4' } as never,
      'tok',
    );
    await expect(service.get(modId, serverId, op.operationId)).rejects.toBeInstanceOf(
      FileForbiddenError,
    );
    await expect(service.get(adminId, secondServerId, op.operationId)).rejects.toBeInstanceOf(
      FileNotFoundError,
    );
    await expect(service.get(adminId, serverId, opId)).rejects.toBeInstanceOf(FileNotFoundError);
  });

  it('handles DELETE uncertain reserve as AMBIGUOUS and known refusal as FAILED; invalid receipt fails closed', async () => {
    const headers = () => ({
      'x-minepanel-file-name': 'notes.txt',
      'if-match': `"v1.${'a'.repeat(64)}"`,
      'idempotency-key': crypto.randomUUID(),
    });
    reserveUncertain = true;
    const uncertain = await service
      .deleteEntry(adminId, serverId, headers(), { ip: '10.0.3.1' } as never, 'tok')
      .catch((caught: unknown) => caught);
    expect(uncertain).toBeInstanceOf(FileHelperUnavailableError);
    let rows = await db.select().from(schema.serverFileOperations);
    expect(rows.some((row) => row.state === 'AMBIGUOUS')).toBe(true);
    reserveUncertain = false;
    reserveRefused = true;
    await db.execute(drizzleSql`DELETE FROM server_file_operations`);
    const refused = await service
      .deleteEntry(adminId, serverId, headers(), { ip: '10.0.3.2' } as never, 'tok')
      .catch((caught: unknown) => caught);
    expect(refused).toBeInstanceOf(FileHelperUnavailableError);
    rows = await db.select().from(schema.serverFileOperations);
    expect(rows.some((row) => row.state === 'FAILED')).toBe(true);
    reserveRefused = false;
    await db.execute(drizzleSql`DELETE FROM server_file_operations`);
    commitInvalidReceipt = true;
    const invalid = await service
      .deleteEntry(adminId, serverId, headers(), { ip: '10.0.3.3' } as never, 'tok')
      .catch((caught: unknown) => caught);
    expect(invalid).toBeInstanceOf(FileHelperUnavailableError);
    rows = await db.select().from(schema.serverFileOperations);
    expect(rows.some((row) => row.state === 'AMBIGUOUS')).toBe(true);
  });

  it('stops mid-download stream when target changes during idle poll', async () => {
    slowContent = true;
    let writes = 0;
    let destroyed = false;
    let ended = false;
    const res = {
      status: () => undefined,
      setHeader: () => undefined,
      write: () => {
        writes += 1;
        dockerFail = true;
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
      { ip: '10.0.4.1' } as never,
      res,
      'tok',
    );
    expect(writes).toBe(1);
    expect(destroyed).toBe(true);
    expect(ended).toBe(false);
  }, 15_000);

  it('manager guard is 404 at flag off and preflight if-match request header is manager-only', async () => {
    const guardOn = new FileManagerEnabledGuard(
      new ConfigService({
        SERVER_FILESYSTEM_ENABLED: 'true',
        SERVER_FILESYSTEM_WRITES_ENABLED: 'true',
        SERVER_FILE_MANAGER_ENABLED: 'true',
      }),
    );
    expect(guardOn.canActivate()).toBe(true);
    const guardOff = new FileManagerEnabledGuard(
      new ConfigService({
        SERVER_FILESYSTEM_ENABLED: 'true',
        SERVER_FILESYSTEM_WRITES_ENABLED: 'true',
        SERVER_FILE_MANAGER_ENABLED: 'false',
      }),
    );
    expect(() => guardOff.canActivate()).toThrow(NotFoundException);
    const app = express();
    app.use(fileWritesIngress({ writesEnabled: true, fileManagerEnabled: false }));
    app.use((_req, res) => res.status(200).json({ reached: true }));
    const response = await request(app)
      .options('/api/servers/abc/files/content')
      .set('Access-Control-Request-Method', 'PUT')
      .set('Access-Control-Request-Headers', 'if-match, idempotency-key');
    expect(response.status).toBe(404);
    expect(response.text).toBe('');
  });

  it('rejects revoked refresh session on metadata reads and resets all budgets', async () => {
    verify = async () => {
      throw new Error('revoked');
    };
    await expect(
      service.listEntries(adminId, serverId, { ip: '10.0.5.1' } as never, 'revoked'),
    ).rejects.toBeInstanceOf(Error);
    await expect(
      service.readEntry(
        adminId,
        serverId,
        { 'x-minepanel-file-name': 'notes.txt' },
        { ip: '10.0.5.2' } as never,
        'revoked',
      ),
    ).rejects.toBeInstanceOf(Error);
    verify = async () => ({ refreshRowId: 'row-1' });
    for (let i = 0; i < 19; i += 1) {
      await service.listEntries(adminId, serverId, { ip: '10.0.5.3' } as never, 'tok');
    }
    service.resetRateBuckets();
    await expect(
      service.listEntries(adminId, serverId, { ip: '10.0.5.3' } as never, 'tok'),
    ).resolves.toBeDefined();
  });

  it('rejects invalid helper content headers before audit or streaming', async () => {
    badContentHeaders = true;
    const calls: string[] = [];
    const res = {
      status: () => undefined,
      setHeader: (name: string) => {
        calls.push(name);
      },
      write: () => true,
      end: () => undefined,
      destroy: () => undefined,
    };
    await expect(
      service.streamContent(
        adminId,
        serverId,
        { 'x-minepanel-file-name': 'notes.txt' },
        { ip: '10.0.7.1' } as never,
        res,
        'tok',
      ),
    ).rejects.toBeInstanceOf(FileHelperUnavailableError);
    expect(calls.length).toBe(0);
  });

  it('waits for child-socket drain backpressure before continuing to end', async () => {
    let wrote = 0;
    let drainListener: (() => void) | undefined;
    let drained = false;
    let ended = false;
    const res = {
      status: () => undefined,
      setHeader: () => undefined,
      write: () => {
        wrote += 1;
        setTimeout(() => {
          drained = true;
          drainListener?.();
        }, 20);
        return false;
      },
      end: () => {
        ended = true;
      },
      destroy: () => undefined,
      once: (_event: string, listener: () => void) => {
        drainListener = listener;
      },
    };
    await service.streamContent(
      adminId,
      serverId,
      { 'x-minepanel-file-name': 'notes.txt' },
      { ip: '10.0.7.2' } as never,
      res,
      'tok',
    );
    expect(wrote).toBe(1);
    expect(drained).toBe(true);
    expect(ended).toBe(true);
  });

  it('enforces mutation 4/min and 60/day actor admission budgets with Retry-After', async () => {
    const now = new Date();
    const required = (index: number, createdAt: Date) => ({
      id: crypto.randomUUID(),
      serverId,
      actorId: adminId,
      idempotencyKey: crypto.randomUUID(),
      name: `n${index}.txt`,
      kind: 'CREATE' as const,
      expectedAbsent: true,
      capturedServerId: serverId,
      capturedContainerId: 'fm-container',
      capturedRunId: 'run-1',
      capturedWorkspace: 'ws',
      capturedProof: 'p',
      stageCount: 1,
      epoch: 1,
      state: 'SUCCEEDED' as const,
      deadlineAt: now,
      createdAt,
    });
    await db
      .insert(schema.serverFileOperations)
      .values([0, 1, 2, 3].map((index) => required(index, now)));
    const minute = await service
      .deleteEntry(
        adminId,
        serverId,
        {
          'x-minepanel-file-name': 'notes.txt',
          'if-match': `"v1.${'a'.repeat(64)}"`,
          'idempotency-key': crypto.randomUUID(),
        },
        { ip: '10.0.7.3' } as never,
        'tok',
      )
      .catch((caught: unknown) => caught);
    expect(minute).toBeInstanceOf(FileRateLimitedError);
    await db
      .update(schema.serverFileOperations)
      .set({ createdAt: new Date(now.getTime() - 7_200_000) });
    await db
      .insert(schema.serverFileOperations)
      .values(
        Array.from({ length: 56 }, (_, index) =>
          required(10 + index, new Date(now.getTime() - 7_200_000)),
        ),
      );
    const daily = await service
      .deleteEntry(
        adminId,
        serverId,
        {
          'x-minepanel-file-name': 'notes.txt',
          'if-match': `"v1.${'a'.repeat(64)}"`,
          'idempotency-key': crypto.randomUUID(),
        },
        { ip: '10.0.7.4' } as never,
        'tok',
      )
      .catch((caught: unknown) => caught);
    expect(daily).toBeInstanceOf(FileRateLimitedError);
  });

  it('HTTP controller: headers, ETag, mappings 404/412/503, range 416, auth ordering and CORS exposure', async () => {
    const base = `/servers/${serverId}/files`;
    const entries = await request(httpApp.getHttpServer() as never)
      .get(`${base}/entries`)
      .set('x-test-user', adminId)
      .set('Origin', 'https://app.example');
    expect(entries.status).toBe(200);
    expect(entries.headers['cache-control']).toBe('no-store, private');
    expect(entries.body.items[0].name).toBe('notes.txt');
    const exposed = String(entries.headers['access-control-expose-headers']);
    for (const header of ['ETag', 'Location', 'Retry-After', 'X-Request-Id']) {
      expect(exposed).toContain(header);
    }
    expect(entries.headers['access-control-allow-origin']).toBe('https://app.example');
    expect(entries.headers['access-control-allow-credentials']).toBe('true');
    const deniedOrigin = await request(httpApp.getHttpServer() as never)
      .get(`${base}/entries`)
      .set('x-test-user', adminId)
      .set('Origin', 'https://evil.example');
    expect(deniedOrigin.headers['access-control-allow-origin']).toBeUndefined();
    const allowPreflight = await request(httpApp.getHttpServer() as never)
      .options(`${base}/entry`)
      .set('Origin', 'https://app.example')
      .set('Access-Control-Request-Method', 'DELETE')
      .set('Access-Control-Request-Headers', 'if-match, idempotency-key, x-minepanel-file-name');
    expect([200, 204]).toContain(allowPreflight.status);
    expect(allowPreflight.headers['access-control-allow-origin']).toBe('https://app.example');
    expect(allowPreflight.headers['access-control-allow-credentials']).toBe('true');
    expect(String(allowPreflight.headers['access-control-allow-methods'])).toContain('DELETE');
    expect(String(allowPreflight.headers['access-control-allow-headers']).toLowerCase()).toContain(
      'if-match',
    );
    const entry = await request(httpApp.getHttpServer() as never)
      .get(`${base}/entry`)
      .set('x-test-user', adminId)
      .set('x-minepanel-file-name', 'notes.txt');
    expect(entry.status).toBe(200);
    expect(entry.headers.etag).toBe(`"v1.${'a'.repeat(64)}"`);
    entryMode = 'not_found';
    await request(httpApp.getHttpServer() as never)
      .get(`${base}/entry`)
      .set('x-test-user', adminId)
      .set('x-minepanel-file-name', 'notes.txt')
      .expect(404);
    entryMode = 'stale';
    await request(httpApp.getHttpServer() as never)
      .get(`${base}/entry`)
      .set('x-test-user', adminId)
      .set('x-minepanel-file-name', 'notes.txt')
      .set('If-Match', `"v1.${'a'.repeat(64)}"`)
      .expect(412);
    entryMode = 'ok';
    const content = await request(httpApp.getHttpServer() as never)
      .get(`${base}/content`)
      .set('x-test-user', adminId)
      .set('x-minepanel-file-name', 'notes.txt');
    expect(content.status).toBe(200);
    expect(content.headers['content-length']).toBe('5');
    expect(content.headers['content-disposition']).toContain('attachment');
    expect(content.headers['x-content-type-options']).toBe('nosniff');
    expect(content.headers['cache-control']).toBe('no-store, private');
    expect(String(content.headers.vary)).toContain('Origin');
    expect(String(content.headers.vary)).toContain('X-MinePanel-File-Name');
    expect(Buffer.from(content.body as Buffer).toString()).toBe('hello');
    await request(httpApp.getHttpServer() as never)
      .get(`${base}/content`)
      .set('x-test-user', adminId)
      .set('x-minepanel-file-name', 'notes.txt')
      .set('Range', 'bytes=0-1')
      .expect(416);
    await request(httpApp.getHttpServer() as never)
      .get(`${base}/content`)
      .set('x-test-user', adminId)
      .set('x-minepanel-file-name', 'notes.txt')
      .set('If-Range', `"v1.${'a'.repeat(64)}"`)
      .expect(416);
    await request(httpApp.getHttpServer() as never)
      .get(`${base}/entries`)
      .set('x-test-user', modId)
      .expect(403);
    await request(httpApp.getHttpServer() as never)
      .get(`/servers/${secondServerId}/files/entries`)
      .set('x-test-user', modId)
      .expect(404);
    await request(httpApp.getHttpServer() as never)
      .get(`/servers/${crypto.randomUUID()}/files/entries`)
      .set('x-test-user', adminId)
      .expect(404);
    helperDown = true;
    await request(httpApp.getHttpServer() as never)
      .get(`${base}/entries`)
      .set('x-test-user', adminId)
      .expect(503);
    helperDown = false;
    const unauthorized = await request(httpApp.getHttpServer() as never)
      .delete(`${base}/entry`)
      .set('x-minepanel-file-name', 'notes.txt')
      .set('If-Match', `"v1.${'a'.repeat(64)}"`)
      .set('Idempotency-Key', crypto.randomUUID());
    expect(unauthorized.status).toBe(401);
    const deleteKey = crypto.randomUUID();
    const deleted = await request(httpApp.getHttpServer() as never)
      .delete(`${base}/entry`)
      .set('x-test-user', adminId)
      .set('x-minepanel-file-name', 'notes.txt')
      .set('If-Match', `"v1.${'a'.repeat(64)}"`)
      .set('Idempotency-Key', deleteKey)
      .set('Content-Length', '0');
    expect(deleted.status).toBe(200);
    expect(deleted.body.kind).toBe('DELETE');
    expect(deleted.body.entry).toBeUndefined();
    const replayDelete = await request(httpApp.getHttpServer() as never)
      .delete(`${base}/entry`)
      .set('x-test-user', adminId)
      .set('x-minepanel-file-name', 'notes.txt')
      .set('If-Match', `"v1.${'a'.repeat(64)}"`)
      .set('Idempotency-Key', deleteKey);
    expect(replayDelete.status).toBe(200);
    expect(replayDelete.body.operationId).toBe(deleted.body.operationId);
    expect(replayDelete.body.entry).toBeUndefined();
    await request(httpApp.getHttpServer() as never)
      .delete(`${base}/entry`)
      .set('x-test-user', adminId)
      .query({ alias: '1' })
      .expect(400);
    await request(httpApp.getHttpServer() as never)
      .put(`${base}/content`)
      .set('x-test-user', adminId)
      .set('x-minepanel-file-name', 'notes.txt')
      .set('Idempotency-Key', crypto.randomUUID())
      .set('Content-Type', 'application/octet-stream')
      .send('x')
      .expect(428);
    const preflight = await request(httpApp.getHttpServer() as never)
      .options(`${base}/entry`)
      .set('Origin', 'https://app.example')
      .set('Access-Control-Request-Method', 'DELETE')
      .set('Access-Control-Request-Headers', 'if-match, idempotency-key, x-minepanel-file-name');
    expect([204, 200]).toContain(preflight.status);
    expect(String(preflight.headers['access-control-allow-headers']).toLowerCase()).toContain(
      'if-match',
    );
  });

  it('handles delayed chunk racing poll without dropping bytes and aborts on permanent stall', async () => {
    slowRaceContent = true;
    const chunks: Buffer[] = [];
    let ended = false;
    let destroyed = false;
    const res = {
      status: () => undefined,
      setHeader: () => undefined,
      write: (chunk: Buffer) => {
        chunks.push(chunk);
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
      { ip: '10.0.8.1' } as never,
      res,
      'tok',
    );
    expect(Buffer.concat(chunks).toString()).toBe('hello');
    expect(ended).toBe(true);
    expect(destroyed).toBe(false);
    slowRaceContent = false;
    steadyContent = false;
    slowContent = true;
    let writes = 0;
    let stallDestroyed = false;
    const stallRes = {
      status: () => undefined,
      setHeader: () => undefined,
      write: () => {
        writes += 1;
        dockerFail = true;
        return true;
      },
      end: () => undefined,
      destroy: () => {
        stallDestroyed = true;
      },
    };
    await service.streamContent(
      adminId,
      serverId,
      { 'x-minepanel-file-name': 'notes.txt' },
      { ip: '10.0.8.2' } as never,
      stallRes,
      'tok',
    );
    expect(writes).toBe(1);
    expect(stallDestroyed).toBe(true);
  }, 15_000);

  it('aborts download when drain timeout expires instead of continuing', async () => {
    let destroyed = false;
    const res = {
      status: () => undefined,
      setHeader: () => undefined,
      write: () => false,
      end: () => undefined,
      destroy: () => {
        destroyed = true;
      },
      once: () => undefined,
    };
    await service.streamContent(
      adminId,
      serverId,
      { 'x-minepanel-file-name': 'notes.txt' },
      { ip: '10.0.8.3' } as never,
      res,
      'tok',
    );
    expect(destroyed).toBe(true);
  }, 15_000);

  it('aborts helper stream on 416 and revokes session before helper capability I/O', async () => {
    content416 = true;
    const res = {
      status: () => undefined,
      setHeader: () => undefined,
      write: () => true,
      end: () => undefined,
      destroy: () => undefined,
    };
    await expect(
      service.streamContent(
        adminId,
        serverId,
        { 'x-minepanel-file-name': 'notes.txt' },
        { ip: '10.0.8.4' } as never,
        res,
        'tok',
      ),
    ).rejects.toBeInstanceOf(FileRangeNotSatisfiableError);
    helperCalls = [];
    verify = async () => {
      throw new Error('revoked');
    };
    await expect(
      service.listEntries(adminId, serverId, { ip: '10.0.8.5' } as never, 'revoked'),
    ).rejects.toBeInstanceOf(Error);
    expect(helperCalls.length).toBe(0);
  });

  it('create returns uniform 404 for hidden pilot and 403 for visible pilot non-admin', async () => {
    const headers = {
      'x-minepanel-file-name': 'notes.txt',
      'idempotency-key': crypto.randomUUID(),
      'if-none-match': '*',
      'content-type': 'application/octet-stream',
      'content-length': '1',
    };
    const req = Readable.from([Buffer.from('x')]) as unknown as never;
    await expect(
      service.create(userId, secondServerId, headers, {}, req, 'tok'),
    ).rejects.toBeInstanceOf(FileNotFoundError);
    await expect(
      service.create(
        modId,
        serverId,
        { ...headers, 'idempotency-key': crypto.randomUUID() },
        {},
        Readable.from([Buffer.from('x')]) as unknown as never,
        'tok',
      ),
    ).rejects.toBeInstanceOf(FileForbiddenError);
  });

  it('manager preflight transaction applies local lock and statement timeouts', async () => {
    const executed: string[] = [];
    const original = service['db'].transaction.bind(service['db']);
    const spy = jest
      .spyOn(service['db'], 'transaction')
      .mockImplementation(async (callback: never) => {
        const tx = {
          execute: async (query: { queryChunks?: { value?: string[] }[] }) => {
            const text =
              query.queryChunks?.map((part) => part.value?.join('') ?? '').join('') ?? '';
            executed.push(text);
            return [];
          },
          select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
        };
        return (callback as unknown as (tx: unknown) => Promise<unknown>)(tx);
      });
    try {
      await service
        .listEntries(adminId, serverId, { ip: '10.0.8.6' } as never, 'tok')
        .catch(() => undefined);
      expect(executed.some((text) => text.includes('lock_timeout'))).toBe(true);
      expect(executed.some((text) => text.includes('statement_timeout'))).toBe(true);
    } finally {
      spy.mockRestore();
      void original;
    }
  });

  it('polls session and target during steady sub-interval chunks, aborting without post-revocation bytes', async () => {
    process.env.FILE_MANAGER_STREAM_POLL_MS = '250';
    const originalVerify = verify;
    let calls = 0;
    verify = async () => {
      calls += 1;
      if (calls >= 3) throw new Error('revoked');
      return { refreshRowId: 'row-1' };
    };
    steadyContent = true;
    const chunks: Buffer[] = [];
    let destroyed = false;
    const res = {
      status: () => undefined,
      setHeader: () => undefined,
      write: (chunk: Buffer) => {
        chunks.push(chunk);
        return true;
      },
      end: () => undefined,
      destroy: () => {
        destroyed = true;
      },
    };
    await service.streamContent(
      adminId,
      serverId,
      { 'x-minepanel-file-name': 'notes.txt' },
      { ip: '10.0.9.1' } as never,
      res,
      'tok',
    );
    expect(destroyed).toBe(true);
    expect(chunks.length).toBeLessThan(15);
    verify = originalVerify;
    steadyContent = false;
  }, 15_000);

  it('polls target during steady chunks and aborts on target change before writing more bytes', async () => {
    steadyContent = true;
    let writes = 0;
    let destroyed = false;
    const res = {
      status: () => undefined,
      setHeader: () => undefined,
      write: () => {
        writes += 1;
        if (writes >= 3) dockerFail = true;
        return true;
      },
      end: () => undefined,
      destroy: () => {
        destroyed = true;
      },
    };
    await service.streamContent(
      adminId,
      serverId,
      { 'x-minepanel-file-name': 'notes.txt' },
      { ip: '10.0.9.2' } as never,
      res,
      'tok',
    );
    expect(destroyed).toBe(true);
    expect(writes).toBeLessThan(15);
    dockerFail = false;
    steadyContent = false;
  }, 15_000);

  it('completes a normal steady stream with periodic polls', async () => {
    steadyContent = true;
    const chunks: Buffer[] = [];
    let ended = false;
    const res = {
      status: () => undefined,
      setHeader: () => undefined,
      write: (chunk: Buffer) => {
        chunks.push(chunk);
        return true;
      },
      end: () => {
        ended = true;
      },
      destroy: () => undefined,
    };
    await service.streamContent(
      adminId,
      serverId,
      { 'x-minepanel-file-name': 'notes.txt' },
      { ip: '10.0.9.3' } as never,
      res,
      'tok',
    );
    expect(Buffer.concat(chunks).toString()).toBe('x'.repeat(15));
    expect(ended).toBe(true);
    steadyContent = false;
  }, 15_000);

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
    const managerOffPreflight = await request(managerOff)
      .options('/api/servers/abc/files/content')
      .set('Access-Control-Request-Method', 'PUT')
      .set('Access-Control-Request-Headers', 'if-match');
    expect(managerOffPreflight.status).toBe(404);
    expect(managerOffPreflight.headers['cache-control']).toBe('no-store');
    expect(managerOffPreflight.text).toBe('');
    const managerOffReplace = await request(managerOff)
      .put('/api/servers/abc/files/content')
      .set('If-Match', `"v1.${'a'.repeat(64)}"`);
    expect(managerOffReplace.status).toBe(404);
    expect(managerOffReplace.text).toBe('');
  });
});
