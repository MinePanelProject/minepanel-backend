import { Readable } from 'node:stream';
import { HttpException } from '@nestjs/common';
import {
  FileExistsConflictError,
  FilePreconditionRequiredError,
  FileUnsupportedMediaError,
  HelperApi,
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

  it('sends the helper epoch on payload requests', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const originalFetch = global.fetch;
    const stub = async (url: string, init?: RequestInit) => {
      const headers = init?.headers ?? {};
      // SAFETY: the stub receives the plain header object constructed by HelperApi.
      calls.push({ url: String(url), headers: headers as Record<string, string> });
      return new Response(JSON.stringify({ state: 'STAGED' }), { status: 200 });
    };
    Object.assign(globalThis, { fetch: stub });
    try {
      const helper = new HelperApi('http://helper.local', 'token');
      // SAFETY: Readable is an AsyncIterable body accepted by the payload handler in tests.
      const req = Readable.from([Buffer.from('hello')]);
      // SAFETY: Readable is an AsyncIterable accepted by the payload handler in this test.
      const payloadReq = req as never;
      await helper.payload('op-1', 'epoch-1', payloadReq, 5);
      expect(calls[0]?.url).toContain('/v1/files/ops/op-1/payload');
      expect(calls[0]?.headers['x-minepanel-files-epoch']).toBe('epoch-1');
    } finally {
      global.fetch = originalFetch;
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
});
