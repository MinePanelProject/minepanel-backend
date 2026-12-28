import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { HttpException } from '@nestjs/common';
import type { PgTable } from 'drizzle-orm/pg-core';
import { serverFileEnrollment, serverFileOperations, servers, users } from 'src/db/schema';
import {
  ConsoleSessionInvalidError,
  ConsoleStreamStateUnavailableError,
} from 'src/realtime/realtime.errors';
import { RCON_BOOT_BARRIER_MS, RconAdmissionService } from 'src/servers/rcon-admission.service';
import {
  capacityHasHeadroom,
  FileCreateService,
  FileExistsConflictError,
  FileHelperUnavailableError,
  FilePreconditionRequiredError,
  FileTargetDriftError,
  FileUnsupportedMediaError,
  HelperApi,
  rateLimitRetrySeconds,
  readHelperJson,
  validateCommitReceipt,
  validateFileName,
} from './file-create.service';
import { isValidEnrollmentProof } from './file-enrollment.service';
import { FileWritesEnabledGuard } from './file-writes-enabled.guard';
import { mapError } from './files.controller';

const configFor = (values: Record<string, string>) =>
  // SAFETY: ConfigService is a narrow get(key) lookup for this guard test.
  ({ get: (key: string) => values[key] }) as never;

type PayloadResponseHandler = (response: http.IncomingMessage) => void;

describe('files create B2 guards', () => {
  it('accepts only canonical lower-case txt/json names', () => {
    expect(validateFileName('notes.txt')).toBe(true);
    expect(validateFileName('a-b_c.json')).toBe(true);
    for (const name of ['../a.txt', 'A.txt', 'a.sh', '.txt', 'a/b.txt', 'a..txt', 'a.txt/']) {
      expect(validateFileName(name)).toBe(false);
    }
  });

  it('returns not found when writes are off or the base flag is off', () => {
    expect(() =>
      new FileWritesEnabledGuard(
        configFor({
          SERVER_FILESYSTEM_ENABLED: 'false',
          SERVER_FILESYSTEM_WRITES_ENABLED: 'true',
        }),
      ).canActivate(),
    ).toThrow();
    expect(() =>
      new FileWritesEnabledGuard(
        configFor({
          SERVER_FILESYSTEM_ENABLED: 'true',
          SERVER_FILESYSTEM_WRITES_ENABLED: 'false',
        }),
      ).canActivate(),
    ).toThrow();
  });

  it('allows writes-enabled manager-off ingress', () => {
    expect(
      new FileWritesEnabledGuard(
        configFor({
          SERVER_FILESYSTEM_ENABLED: 'true',
          SERVER_FILESYSTEM_WRITES_ENABLED: 'true',
        }),
      ).canActivate(),
    ).toBe(true);
  });

  it('maps preconditions and media to design statuses', () => {
    // SAFETY: mapError always returns a Nest HttpException for these domain errors.
    expect((mapError(new FilePreconditionRequiredError()) as HttpException).getStatus()).toBe(428);
    // SAFETY: mapError always returns a Nest HttpException for these domain errors.
    expect((mapError(new FileUnsupportedMediaError()) as HttpException).getStatus()).toBe(415);
    // SAFETY: mapError always returns a Nest HttpException for these domain errors.
    expect((mapError(new FileExistsConflictError()) as HttpException).getStatus()).toBe(412);
  });

  it('streams payload with epoch header, idle timeout and hard cap', async () => {
    const headers: Record<string, string> = {};
    const server = http.createServer((req, res) => {
      for (const [key, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers[key] = Array.isArray(value) ? value.join(',') : value;
      }
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            state: 'STAGED',
            sizeBytes: 5,
            etag: '"v1.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    // SAFETY: the server was just bound to a TCP loopback port, so address() is AddressInfo.
    const port = (server.address() as AddressInfo).port;
    const helper = new HelperApi(`http://127.0.0.1:${port}`, 'token');
    try {
      // SAFETY: Readable is an AsyncIterable accepted by the payload handler in this test.
      // SAFETY: Readable is an AsyncIterable accepted by the payload handler in this test.
      const okReq = Readable.from([Buffer.from('hello')]) as never;
      const outcome = await helper.payload('op-1', 'epoch-1', okReq, 5);
      expect(outcome).toEqual({
        kind: 'staged',
        etag: '"v1.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
      });
      expect(headers['x-minepanel-files-epoch']).toBe('epoch-1');
      const idle = new Readable({ read() {} });
      // SAFETY: Readable is an AsyncIterable accepted by the payload handler in this test.
      const idleOutcome = await helper.payload('op-2', 'epoch-1', idle as never, 5);
      expect(idleOutcome).toEqual({ kind: 'aborted', reason: 'UPLOAD_IDLE_TIMEOUT' });
      const tooMany = Readable.from([Buffer.alloc(8)]);
      // SAFETY: Readable is an AsyncIterable accepted by the payload handler in this test.
      const overOutcome = await helper.payload('op-3', 'epoch-1', tooMany as never, 4);
      expect(overOutcome).toEqual({ kind: 'aborted', reason: 'PAYLOAD_TOO_LARGE' });
      const shortBody = Readable.from([Buffer.from('abc')]);
      // SAFETY: Readable is an AsyncIterable accepted by the payload handler in this test.
      const shortOutcome = await helper.payload('op-4', 'epoch-1', shortBody as never, 5);
      expect(shortOutcome).toEqual({ kind: 'aborted', reason: 'CLIENT_ABORTED' });
      async function* trickle(): AsyncGenerator<Buffer> {
        for (let i = 0; i < 10; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          yield Buffer.from('x');
        }
      }
      // SAFETY: async generator is an AsyncIterable accepted by the payload handler in this test.
      const slowOutcome = await helper.payload(
        'op-5',
        'epoch-1',
        Readable.from(trickle()) as never,
        100,
      );
      expect(slowOutcome).toEqual({ kind: 'aborted', reason: 'UPLOAD_TOTAL_TIMEOUT' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('validates strict commit receipts and bounded helper JSON', async () => {
    const good = {
      state: 'COMMITTED',
      entry: { name: 'a.txt', sizeBytes: 5, etag: '"abcdef0123456789"' },
    };
    expect(validateCommitReceipt(good, 'a.txt', 5)).toBe('"abcdef0123456789"');
    expect(validateCommitReceipt(good, 'b.txt', 5)).toBeNull();
    expect(validateCommitReceipt(good, 'a.txt', 6)).toBeNull();
    expect(validateCommitReceipt({ ...good, state: 'AMBIGUOUS' }, 'a.txt', 5)).toBeNull();
    expect(
      validateCommitReceipt({ ...good, entry: { ...good.entry, etag: 'unquoted' } }, 'a.txt', 5),
    ).toBeNull();
    expect(
      await readHelperJson(new Response('{"error":"TARGET_EXISTS"}', { status: 412 })),
    ).toEqual({ error: 'TARGET_EXISTS' });
    expect(await readHelperJson(new Response('not-json', { status: 500 }))).toBeNull();
    expect(await readHelperJson(new Response('x'.repeat(5000), { status: 500 }))).toBeNull();
  });

  it('validates enrollment helper proof fields strictly', () => {
    expect(
      isValidEnrollmentProof({ helperEpoch: 'epoch-1', workspaceDevice: '1', workspaceInode: '2' }),
    ).toBe(true);
    expect(
      isValidEnrollmentProof({ helperEpoch: '../x', workspaceDevice: '1', workspaceInode: '2' }),
    ).toBe(false);
    expect(
      isValidEnrollmentProof({
        helperEpoch: 'epoch-1',
        workspaceDevice: 'abc',
        workspaceInode: '2',
      }),
    ).toBe(false);
    expect(
      isValidEnrollmentProof({
        helperEpoch: 'epoch-1',
        workspaceDevice: '1',
        workspaceInode: '123456789012345678901',
      }),
    ).toBe(false);
  });

  it('computes retry-after seconds from the oldest counted row', () => {
    const now = 1_000_000;
    expect(rateLimitRetrySeconds(now - 30_000, 60_000, now)).toBe(30);
    expect(rateLimitRetrySeconds(now - 59_500, 60_000, now)).toBe(1);
    expect(rateLimitRetrySeconds(now - 60_000, 60_000, now)).toBe(1);
    expect(rateLimitRetrySeconds(now - 86_000_000, 86_400_000, now)).toBe(400);
  });

  it('checks workspace quota headroom arithmetic', () => {
    const base = {
      version: 1,
      quotaBytes: 67108864,
      usedBytes: 100,
      quotaInodes: 256,
      usedInodes: 10,
      activeFiles: 1,
      reserveBytes: 8388608,
      reserveInodes: 32,
    };
    expect(capacityHasHeadroom(base)).toBe(true);
    expect(capacityHasHeadroom({ ...base, usedBytes: 67108864 - 8388608 - 4194304 + 1 })).toBe(
      false,
    );
    expect(capacityHasHeadroom({ ...base, usedInodes: 256 - 32 - 2 + 1 })).toBe(false);
    expect(capacityHasHeadroom({ ...base, activeFiles: 32 })).toBe(false);
    expect(capacityHasHeadroom({ ...base, usedBytes: undefined })).toBe(false);
  });

  it('stops pulling the source while the outbound socket is paused and resumes on drain', async () => {
    // Deterministic backpressure: the outbound socket is a writable with a zero high-water mark
    // whose first write is held until the test releases the drain gate. A real loopback socket
    // cannot be used here because the kernel send/receive buffers absorb the whole 4 MiB
    // payload (MAX_FILE_BYTES) on some hosts, so the helper legitimately never sees backpressure.
    const CHUNK_BYTES = 65536;
    const CHUNK_COUNT = 64;
    const PAYLOAD_BYTES = CHUNK_COUNT * CHUNK_BYTES;
    const FIRST_WRITE_DEADLINE_MS = 2000;
    const expectedChunks: Buffer[] = [];
    for (let index = 0; index < CHUNK_COUNT; index += 1) {
      expectedChunks.push(Buffer.alloc(CHUNK_BYTES, index));
    }
    const expectedBuffer = Buffer.concat(expectedChunks);
    const expectedEtag = `"v1.${createHash('sha256').update(expectedBuffer).digest('hex')}"`;
    // The sink records only chunks whose write callback completed and derives the STAGED receipt
    // from exactly those bytes, so a dropped or substituted chunk cannot hide behind a fixed body.
    const sinkChunks: Buffer[] = [];
    let sinkBytes = 0;
    let pulled = 0;
    let stalled = false;
    let signalStalled: (() => void) | null = null;
    const outboundStalled = new Promise<void>((resolve) => {
      signalStalled = resolve;
    });
    let releaseWrite: (() => void) | null = null;
    let respond: (() => void) | null = null;
    const outbound = new Writable({
      highWaterMark: 0,
      write(chunk: Buffer, _encoding, callback: (error?: Error | null) => void) {
        const record = (): void => {
          sinkChunks.push(Buffer.from(chunk));
          sinkBytes += chunk.length;
        };
        if (stalled) {
          record();
          callback();
          return;
        }
        stalled = true;
        // Arm the release callback before signalling readiness so the held write is always releasable.
        releaseWrite = () => {
          releaseWrite = null;
          record();
          callback();
        };
        if (signalStalled !== null) signalStalled();
      },
      final(callback: (error?: Error | null) => void) {
        callback();
        if (respond !== null) respond();
      },
    });
    const receiptBody = (): string =>
      JSON.stringify({
        state: 'STAGED',
        sizeBytes: sinkBytes,
        etag: `"v1.${createHash('sha256').update(Buffer.concat(sinkChunks)).digest('hex')}"`,
      });
    const fakeRequestHandler = (
      _options: http.RequestOptions,
      onResponse: PayloadResponseHandler,
    ) => {
      respond = () => {
        const response = Object.assign(Readable.from([Buffer.from(receiptBody())]), {
          statusCode: 200,
        });
        // SAFETY: Readable.from produces the response stream; the helper reads statusCode, data/end/error and destroys it.
        onResponse(response as never);
      };
      // SAFETY: the helper uses only the writable surface (write/end/on/once/off/destroy) of the request.
      return outbound as never;
    };
    // SAFETY: the helper calls http.request(RequestOptions, responseHandler); the fake implements that call shape only.
    const fakeRequest = fakeRequestHandler as never;
    const requestSpy = jest.spyOn(http, 'request').mockImplementation(fakeRequest);
    const helper = new HelperApi('http://127.0.0.1:9', 'token');
    async function* source(): AsyncGenerator<Buffer> {
      for (let i = 0; i < CHUNK_COUNT; i += 1) {
        pulled += 1;
        yield Buffer.alloc(CHUNK_BYTES, i);
      }
    }
    type PayloadSettlement =
      | { kind: 'settled'; outcome: Awaited<ReturnType<HelperApi['payload']>> }
      | { kind: 'rejected' };
    let payloadSettled: Promise<PayloadSettlement> | null = null;
    let payloadDone = false;
    let watchdog: NodeJS.Timeout | null = null;
    try {
      const payloadPromise = helper.payload(
        'op-bp',
        'epoch-1',
        // SAFETY: async generator is an AsyncIterable accepted by the payload handler in this test.
        Readable.from(source()) as never,
        PAYLOAD_BYTES,
      );
      const settlementPromise: Promise<PayloadSettlement> = payloadPromise.then(
        (outcome): PayloadSettlement => {
          payloadDone = true;
          return { kind: 'settled', outcome };
        },
        (): PayloadSettlement => {
          payloadDone = true;
          return { kind: 'rejected' };
        },
      );
      payloadSettled = settlementPromise;
      // Bounded wait: an early payload settlement or a missing first write must fail the test
      // instead of hanging until the Jest timeout with the spy still installed.
      const deadline = new Promise<{ kind: 'deadline' }>((resolve) => {
        watchdog = setTimeout(() => resolve({ kind: 'deadline' }), FIRST_WRITE_DEADLINE_MS);
      });
      const gate = await Promise.race([
        outboundStalled.then(() => ({ kind: 'stalled' as const })),
        settlementPromise,
        deadline,
      ]);
      if (watchdog !== null) clearTimeout(watchdog);
      if (gate.kind !== 'stalled') {
        throw new Error(
          gate.kind === 'deadline'
            ? `no outbound write arrived within ${FIRST_WRITE_DEADLINE_MS}ms`
            : `payload exited before the first outbound write: ${JSON.stringify(gate)}`,
        );
      }
      const pulledAtStall = pulled;
      for (let turn = 0; turn < 5; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(pulled).toBe(pulledAtStall);
      expect(pulled).toBeLessThan(CHUNK_COUNT);
      // SAFETY: the write callback was armed before outboundStalled resolved.
      const openGate = releaseWrite as (() => void) | null;
      if (openGate === null) throw new Error('outbound write gate was not armed');
      openGate();
      const settlement = await settlementPromise;
      if (settlement.kind !== 'settled') {
        throw new Error('payload rejected before the outbound write completed');
      }
      expect(pulled).toBe(CHUNK_COUNT);
      expect(sinkChunks).toHaveLength(CHUNK_COUNT);
      expect(sinkBytes).toBe(PAYLOAD_BYTES);
      expect(Buffer.compare(Buffer.concat(sinkChunks), expectedBuffer)).toBe(0);
      expect(settlement.outcome).toEqual({ kind: 'staged', etag: expectedEtag });
    } finally {
      if (watchdog !== null) clearTimeout(watchdog);
      if (!payloadDone) {
        // SAFETY: releaseWrite is armed only by the outbound write callback, which TypeScript does not model.
        const releaseHeldWrite = releaseWrite as (() => void) | null;
        if (releaseHeldWrite !== null) releaseHeldWrite();
        if (payloadSettled !== null) {
          await Promise.race([
            payloadSettled,
            new Promise<void>((resolve) => {
              setTimeout(resolve, 500).unref();
            }),
          ]);
        }
      }
      requestSpy.mockRestore();
    }
  });
});

describe('FileCreateService session and pre-commit drift', () => {
  const adminId = '11111111-1111-4111-8111-111111111111';
  const serverId = '22222222-2222-4222-8222-222222222222';
  const key = '33333333-3333-4333-8333-333333333333';
  const generation = '44444444-4444-4444-8444-444444444444';
  let reserveMode: 'ok' | 'reserve500' | 'query404' | 'seal500' = 'ok';

  const makeDb = (
    updates: Array<Partial<typeof serverFileOperations.$inferSelect>>,
    inserts: Array<Partial<typeof serverFileOperations.$inferSelect>>,
  ) => {
    const rowsFor = (table: PgTable | undefined): object[] => {
      if (table === users) return [{ id: adminId, role: 'ADMIN', status: 'ACTIVE' }];
      if (table === servers)
        return [{ id: serverId, containerId: 'container-1', status: 'STOPPED' }];
      if (table === serverFileEnrollment) {
        return [
          {
            id: 'singleton',
            serverId,
            state: 'ACTIVE',
            workspaceIdentity: generation,
            epoch: 1,
            helperEpoch: 'epoch-1',
            workspaceDevice: '1',
            workspaceInode: '2',
          },
        ];
      }
      return [];
    };
    const makeChain = (table?: PgTable) => {
      let inserted: Partial<typeof serverFileOperations.$inferSelect> = { id: 'op-1' };
      const value = {
        from: (next: PgTable) => makeChain(next),
        where: () => value,
        orderBy: () => value,
        limit: (n: number) => Promise.resolve(rowsFor(table).slice(0, n)),
        returning: () => Promise.resolve([inserted]),
        values: (payload: Partial<typeof serverFileOperations.$inferSelect>) => {
          inserts.push(payload);
          inserted = { ...payload, id: 'op-1', generation: 0 };
          return value;
        },
        set: (patch: Partial<typeof serverFileOperations.$inferSelect>) => {
          updates.push(patch);
          return value;
        },
      };
      return value;
    };
    const db = {
      select: () => makeChain(),
      update: () => makeChain(),
      insert: () => makeChain(),
      transaction: async <T>(cb: (tx: typeof db) => Promise<T>): Promise<T> => cb(db),
      execute: async () => [],
    };
    return db;
  };

  const startHelper = async (timeline: string[], commitMode: 'fail500' | 'ok') => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const urlPath = req.url ?? '';
        timeline.push(`${req.method ?? ''} ${urlPath}`);
        if (req.method === 'GET' && urlPath === '/v1/files/capabilities') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              profile: 'files-v1',
              epoch: 'epoch-1',
              workspace: { device: '1', inode: '2' },
              probes: { nodev: true },
            }),
          );
          return;
        }
        if (req.method === 'GET' && urlPath === '/v1/files/capacity') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              version: 1,
              quotaBytes: 67108864,
              usedBytes: 1,
              quotaInodes: 256,
              usedInodes: 1,
              activeFiles: 1,
              reserveBytes: 8388608,
              reserveInodes: 32,
            }),
          );
          return;
        }
        if (req.method === 'POST' && urlPath === '/v1/files/ops') {
          if (reserveMode === 'reserve500') {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'BOOM' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ operationId: 'op-1', state: 'RESERVED' }));
          return;
        }
        if (req.method === 'GET' && /\/v1\/files\/ops\/[^/]+$/.test(urlPath)) {
          if (reserveMode === 'query404') {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'NOT_FOUND' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ operationId: 'op-1', state: 'RESERVED' }));
          return;
        }
        if (req.method === 'PUT' && urlPath.endsWith('/payload')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              operationId: 'op-1',
              state: 'STAGED',
              sizeBytes: 5,
              etag: '"v1.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
            }),
          );
          return;
        }
        if (req.method === 'POST' && urlPath.endsWith('/commit')) {
          if (commitMode === 'fail500') {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'BOOM' }));
          } else {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                state: 'COMMITTED',
                entry: {
                  name: 'notes.txt',
                  sizeBytes: 5,
                  etag: '"v1.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
                },
              }),
            );
          }
          return;
        }
        if (req.method === 'POST' && urlPath.endsWith('/seal')) {
          if (reserveMode === 'seal500') {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'SEAL_FAILED' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ operationId: 'op-1', state: 'FAILED' }));
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'NOT_FOUND' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    // SAFETY: the server was just bound to a TCP loopback port, so address() is AddressInfo.
    const port = (server.address() as AddressInfo).port;
    return { server, url: `http://127.0.0.1:${port}` };
  };

  const build = async (options: {
    timeline: string[];
    updates: Array<Partial<typeof serverFileOperations.$inferSelect>>;
    inserts: Array<Partial<typeof serverFileOperations.$inferSelect>>;
    verifier: { verify: jest.Mock };
    docker: { verifyStoppedDataMount: jest.Mock };
    commitMode?: 'fail500' | 'ok';
  }) => {
    const helper = await startHelper(options.timeline, options.commitMode ?? 'fail500');
    const tokenFile = `/tmp/files-helper-token-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    await fs.writeFile(tokenFile, 'token\n');
    const db = makeDb(options.updates, options.inserts);
    const config = configFor({
      SERVER_FILESYSTEM_ENABLED: 'true',
      SERVER_FILESYSTEM_WRITES_ENABLED: 'true',
      FS_FILES_HELPER_URL: helper.url,
      FS_FILES_HELPER_TOKEN_FILE: tokenFile,
      MC_DATA_PATH_HOST: '/srv/mc-data',
    });
    const audit = { record: jest.fn() };
    const events = { emit: jest.fn() };
    // SAFETY: these test doubles implement only the narrow collaborators FileCreateService calls in create().
    // SAFETY: test double implements the narrow db methods create() calls.
    const dbArg = db as never;
    // SAFETY: AuditService.record is replaced by a jest mock in this test.
    const auditArg = audit as never;
    // SAFETY: SystemEventsService.emit is replaced by a jest mock in this test.
    const eventsArg = events as never;
    // SAFETY: RefreshSessionVerifier.verify is replaced by a jest mock in this test.
    const verifierArg = options.verifier as never;
    // SAFETY: DockerService.verifyStoppedDataMount is replaced by a jest mock in this test.
    const dockerArg = options.docker as never;
    const service = new FileCreateService(
      dbArg,
      config,
      auditArg,
      eventsArg,
      verifierArg,
      dockerArg,
      // SAFETY: admission only reads its local slot map for this unit fixture.
      new RconAdmissionService(
        undefined,
        { now: () => RCON_BOOT_BARRIER_MS, bootStartedAt: 0 },
        dbArg,
      ),
    );
    return { service, helper, tokenFile };
  };

  const headers = {
    'x-minepanel-file-name': 'notes.txt',
    'idempotency-key': key,
    'if-none-match': '*',
    'content-type': 'application/octet-stream',
    'content-length': '5',
  };
  // SAFETY: the Express request body stream is replaced by an AsyncIterable in this test.
  const request = () => Readable.from([Buffer.from('hello')]) as never;

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('verifies after auth, before reserve and before commit', async () => {
    const timeline: string[] = [];
    const updates: Array<Partial<typeof serverFileOperations.$inferSelect>> = [];
    const inserts: Array<Partial<typeof serverFileOperations.$inferSelect>> = [];
    const verify = jest.fn(async () => {
      timeline.push('verify');
      return { refreshRowId: 'row-1', refreshExp: Date.now() + 60_000 };
    });
    const docker = { verifyStoppedDataMount: jest.fn(async () => ({ ok: true })) };
    const { service, helper, tokenFile } = await build({
      timeline,
      updates,
      inserts,
      verifier: { verify },
      docker,
      commitMode: 'fail500',
    });
    try {
      await expect(
        service.create(adminId, serverId, headers, {}, request(), 'refresh-token'),
      ).rejects.toBeInstanceOf(FileHelperUnavailableError);
      expect(verify).toHaveBeenCalledTimes(3);
      const verifyIdx = timeline.map((v, i) => (v === 'verify' ? i : -1)).filter((i) => i >= 0);
      const reserveIdx = timeline.indexOf('POST /v1/files/ops');
      const commitIdx = timeline.findIndex((v) => v.endsWith('/commit'));
      expect(verifyIdx[0]).toBeLessThan(reserveIdx);
      expect(verifyIdx[1]).toBeLessThan(commitIdx);
      expect(verifyIdx[2]).toBeLessThan(commitIdx);
      expect(updates.some((u) => u.state === 'AMBIGUOUS')).toBe(true);
    } finally {
      helper.server.close();
      await fs.rm(tokenFile, { force: true });
    }
  });

  it('rejects an invalid session after auth with no admission row and no helper call', async () => {
    const timeline: string[] = [];
    const updates: Array<Partial<typeof serverFileOperations.$inferSelect>> = [];
    const inserts: Array<Partial<typeof serverFileOperations.$inferSelect>> = [];
    const verify = jest.fn(async () => {
      throw new ConsoleSessionInvalidError();
    });
    const docker = { verifyStoppedDataMount: jest.fn(async () => ({ ok: true })) };
    const { service, helper, tokenFile } = await build({
      timeline,
      updates,
      inserts,
      verifier: { verify },
      docker,
    });
    try {
      await expect(
        service.create(adminId, serverId, headers, {}, request(), 'refresh-token'),
      ).rejects.toBeInstanceOf(ConsoleSessionInvalidError);
      expect(inserts.length).toBe(0);
      expect(timeline.some((v) => v.includes('/v1/files/'))).toBe(false);
    } finally {
      helper.server.close();
      await fs.rm(tokenFile, { force: true });
    }
  });

  it('seals and records FAILED SESSION_REVOKED on revocation before commit', async () => {
    const timeline: string[] = [];
    const updates: Array<Partial<typeof serverFileOperations.$inferSelect>> = [];
    const inserts: Array<Partial<typeof serverFileOperations.$inferSelect>> = [];
    let calls = 0;
    const verify = jest.fn(async () => {
      calls += 1;
      timeline.push('verify');
      return {
        refreshRowId: calls >= 3 ? 'rotated-row' : 'row-1',
        refreshExp: Date.now() + 60_000,
      };
    });
    const docker = { verifyStoppedDataMount: jest.fn(async () => ({ ok: true })) };
    const { service, helper, tokenFile } = await build({
      timeline,
      updates,
      inserts,
      verifier: { verify },
      docker,
      commitMode: 'ok',
    });
    try {
      await expect(
        service.create(adminId, serverId, headers, {}, request(), 'refresh-token'),
      ).rejects.toBeInstanceOf(ConsoleSessionInvalidError);
      expect(timeline.some((v) => v.endsWith('/seal'))).toBe(true);
      expect(timeline.some((v) => v.endsWith('/commit'))).toBe(false);
      expect(updates.some((u) => u.state === 'FAILED' && u.reason === 'SESSION_REVOKED')).toBe(
        true,
      );
    } finally {
      helper.server.close();
      await fs.rm(tokenFile, { force: true });
    }
  });

  it('marks AMBIGUOUS when revocation happens after commit was sent', async () => {
    const timeline: string[] = [];
    const updates: Array<Partial<typeof serverFileOperations.$inferSelect>> = [];
    const inserts: Array<Partial<typeof serverFileOperations.$inferSelect>> = [];
    const verify = jest.fn(async () => ({
      refreshRowId: 'row-1',
      refreshExp: Date.now() + 60_000,
    }));
    const docker = { verifyStoppedDataMount: jest.fn(async () => ({ ok: true })) };
    const { service, helper, tokenFile } = await build({
      timeline,
      updates,
      inserts,
      verifier: { verify },
      docker,
      commitMode: 'fail500',
    });
    try {
      await expect(
        service.create(adminId, serverId, headers, {}, request(), 'refresh-token'),
      ).rejects.toBeInstanceOf(FileHelperUnavailableError);
      expect(timeline.some((v) => v.endsWith('/commit'))).toBe(true);
      expect(updates.some((u) => u.state === 'AMBIGUOUS')).toBe(true);
    } finally {
      helper.server.close();
      await fs.rm(tokenFile, { force: true });
    }
  });

  it('refuses pre-commit target drift with seal, FAILED TARGET_DRIFT and no commit call', async () => {
    const timeline: string[] = [];
    const updates: Array<Partial<typeof serverFileOperations.$inferSelect>> = [];
    const inserts: Array<Partial<typeof serverFileOperations.$inferSelect>> = [];
    const verify = jest.fn(async () => ({
      refreshRowId: 'row-1',
      refreshExp: Date.now() + 60_000,
    }));
    let dockerCalls = 0;
    const docker = {
      verifyStoppedDataMount: jest.fn(async () => {
        dockerCalls += 1;
        return dockerCalls === 1 ? { ok: true } : { ok: false, code: 'TARGET_MISMATCH' };
      }),
    };
    const { service, helper, tokenFile } = await build({
      timeline,
      updates,
      inserts,
      verifier: { verify },
      docker,
      commitMode: 'ok',
    });
    try {
      await expect(
        service.create(adminId, serverId, headers, {}, request(), 'refresh-token'),
      ).rejects.toBeInstanceOf(FileTargetDriftError);
      expect(timeline.some((v) => v.endsWith('/commit'))).toBe(false);
      expect(timeline.some((v) => v.endsWith('/seal'))).toBe(true);
      expect(updates.some((u) => u.state === 'FAILED' && u.reason === 'TARGET_DRIFT')).toBe(true);
    } finally {
      helper.server.close();
      await fs.rm(tokenFile, { force: true });
    }
  });

  it('treats verifier infrastructure failure as 503 SESSION_CHECK_UNAVAILABLE not 401', async () => {
    const timeline: string[] = [];
    const updates: Array<Partial<typeof serverFileOperations.$inferSelect>> = [];
    const inserts: Array<Partial<typeof serverFileOperations.$inferSelect>> = [];
    let calls = 0;
    const verify = jest.fn(async () => {
      calls += 1;
      if (calls >= 2) throw new ConsoleStreamStateUnavailableError();
      return { refreshRowId: 'row-1', refreshExp: Date.now() + 60_000 };
    });
    const docker = { verifyStoppedDataMount: jest.fn(async () => ({ ok: true })) };
    const { service, helper, tokenFile } = await build({
      timeline,
      updates,
      inserts,
      verifier: { verify },
      docker,
      commitMode: 'ok',
    });
    try {
      await expect(
        service.create(adminId, serverId, headers, {}, request(), 'refresh-token'),
      ).rejects.toBeInstanceOf(FileHelperUnavailableError);
      expect(timeline.some((v) => v === 'POST /v1/files/ops')).toBe(false);
      expect(
        updates.some((u) => u.state === 'FAILED' && u.reason === 'SESSION_CHECK_UNAVAILABLE'),
      ).toBe(true);
    } finally {
      helper.server.close();
      await fs.rm(tokenFile, { force: true });
    }
  });

  it('rejects oversized or malformed capabilities and capacity responses', async () => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        if ((req.url ?? '').endsWith('/capabilities')) {
          res.end(
            JSON.stringify({
              profile: 'files-v1',
              epoch: 'e',
              workspace: { device: '1', inode: '2' },
              probes: { nodev: true },
              pad: 'x'.repeat(5000),
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              version: 1,
              quotaBytes: 1,
              usedBytes: 0,
              quotaInodes: 1,
              usedInodes: 0,
              activeFiles: 0,
              reserveBytes: 1,
              reserveInodes: 1,
              pad: 'x'.repeat(5000),
            }),
          );
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    // SAFETY: the server was just bound to a TCP loopback port, so address() is AddressInfo.
    const port = (server.address() as AddressInfo).port;
    const helper = new HelperApi(`http://127.0.0.1:${port}`, 'token');
    try {
      await expect(helper.capabilities()).resolves.toBeNull();
      await expect(helper.capacity()).resolves.toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('resolves uncertain reserve by query and seal', async () => {
    const timeline: string[] = [];
    const updates: Array<Partial<typeof serverFileOperations.$inferSelect>> = [];
    const inserts: Array<Partial<typeof serverFileOperations.$inferSelect>> = [];
    const verify = jest.fn(async () => ({
      refreshRowId: 'row-1',
      refreshExp: Date.now() + 60_000,
    }));
    const docker = { verifyStoppedDataMount: jest.fn(async () => ({ ok: true })) };
    reserveMode = 'reserve500';
    const { service, helper, tokenFile } = await build({
      timeline,
      updates,
      inserts,
      verifier: { verify },
      docker,
      commitMode: 'ok',
    });
    try {
      await expect(
        service.create(adminId, serverId, headers, {}, request(), 'refresh-token'),
      ).rejects.toBeInstanceOf(FileHelperUnavailableError);
      expect(timeline.some((v) => v.startsWith('GET /v1/files/ops/'))).toBe(true);
      expect(timeline.some((v) => v.endsWith('/seal'))).toBe(true);
      expect(
        updates.some((u) => u.state === 'FAILED' && u.reason === 'HELPER_RESERVE_FAILED'),
      ).toBe(true);
    } finally {
      reserveMode = 'ok';
      helper.server.close();
      await fs.rm(tokenFile, { force: true });
    }
  });
});

describe('HelperApi.reserve outcomes', () => {
  const opId = '55555555-5555-4555-8555-555555555555';
  const start = async (handler: (res: http.ServerResponse) => void) => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => handler(res));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    // SAFETY: the server was just bound to a TCP loopback port, so address() is AddressInfo.
    const port = (server.address() as AddressInfo).port;
    return { server, helper: new HelperApi(`http://127.0.0.1:${port}`, 'token') };
  };
  const json = (res: http.ServerResponse, status: number, body: string) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  };

  it('accepts only a matching operationId and reports strict outcomes', async () => {
    const cases: Array<{ handler: (res: http.ServerResponse) => void; expected: object }> = [
      {
        handler: (res) => json(res, 201, JSON.stringify({ operationId: opId })),
        expected: { kind: 'ok', operationId: opId },
      },
      {
        handler: (res) =>
          json(res, 200, JSON.stringify({ operationId: '66666666-6666-4666-8666-666666666666' })),
        expected: { kind: 'uncertain' },
      },
      { handler: (res) => json(res, 200, '{bad'), expected: { kind: 'uncertain' } },
      {
        handler: (res) => json(res, 500, JSON.stringify({ error: 'BOOM' })),
        expected: { kind: 'uncertain' },
      },
      {
        handler: (res) => json(res, 409, JSON.stringify({ error: 'STATE_CONFLICT' })),
        expected: { kind: 'refused', code: 'STATE_CONFLICT' },
      },
    ];
    for (const testCase of cases) {
      const { server, helper } = await start(testCase.handler);
      try {
        await expect(helper.reserve('epoch-1', 'notes.txt', opId)).resolves.toEqual(
          testCase.expected,
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
    const { server, helper } = await start((res) =>
      json(res, 200, JSON.stringify({ operationId: opId })),
    );
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await expect(helper.reserve('epoch-1', 'notes.txt', opId)).resolves.toEqual({
      kind: 'uncertain',
    });
  });
});

describe('HelperApi.payload staged validation', () => {
  const opId = '77777777-7777-4777-8777-777777777777';
  const serve = async (body: string) => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    // SAFETY: server was just bound to a TCP loopback port, so address() is AddressInfo.
    const port = (server.address() as AddressInfo).port;
    return { server, helper: new HelperApi(`http://127.0.0.1:${port}`, 'token') };
  };

  it('rejects wrong state and malformed ETag', async () => {
    const validEtag = `"v1.${'a'.repeat(64)}"`;
    const cases = [
      JSON.stringify({ state: 'FAILED', sizeBytes: 5, etag: validEtag }),
      JSON.stringify({ state: 'STAGED', sizeBytes: 5, etag: '"v1.abc"' }),
      JSON.stringify({ state: 'STAGED', sizeBytes: 5, etag: `"v1.${'A'.repeat(64)}"` }),
    ];
    for (const body of cases) {
      const { server, helper } = await serve(body);
      try {
        // SAFETY: Readable is an AsyncIterable accepted by the payload handler in this test.
        const outcome = await helper.payload(
          opId,
          'epoch-1',
          Readable.from([Buffer.from('hello')]) as never,
          5,
        );
        expect(outcome).toEqual({ kind: 'uncertain' });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });
});
