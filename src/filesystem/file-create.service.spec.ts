import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { HttpException } from '@nestjs/common';
import {
  capacityHasHeadroom,
  FileExistsConflictError,
  FilePreconditionRequiredError,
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
        res.end(JSON.stringify({ state: 'STAGED' }));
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
      expect(outcome).toEqual({ kind: 'staged' });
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
    let pulled = 0;
    let requestSeen: (() => void) | null = null;
    const server = http.createServer((req, _res) => {
      req.pause();
      if (requestSeen) requestSeen();
      setTimeout(() => req.resume(), 150);
      req.on('end', () => {
        // response written by the request handler below
      });
    });
    const seen = new Promise<void>((resolve) => {
      requestSeen = resolve;
    });
    server.on('request', (req, res) => {
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ state: 'STAGED' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    // SAFETY: the server was just bound to a TCP loopback port, so address() is AddressInfo.
    const port = (server.address() as AddressInfo).port;
    const helper = new HelperApi(`http://127.0.0.1:${port}`, 'token');
    async function* source(): AsyncGenerator<Buffer> {
      for (let i = 0; i < 64; i += 1) {
        pulled += 1;
        yield Buffer.alloc(65536, i);
      }
    }
    try {
      const payloadPromise = helper.payload(
        'op-bp',
        'epoch-1',
        // SAFETY: async generator is an AsyncIterable accepted by the payload handler in this test.
        Readable.from(source()) as never,
        64 * 65536,
      );
      await seen;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(pulled).toBeLessThan(64);
      await expect(payloadPromise).resolves.toEqual({ kind: 'staged' });
      expect(pulled).toBe(64);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
