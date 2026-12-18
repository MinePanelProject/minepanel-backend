import { ConsoleStreamSourceError } from './realtime.errors';
import {
  DockerLogFrameDecoder,
  DockerLogLineAssembler,
  type StreamLine,
  StreamTokenBucket,
  serializeStreamBatchBytes,
} from './stream-output';

const frame = (type: number, payload: Buffer, declared?: number): Buffer => {
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(declared ?? payload.length, 4);
  return Buffer.concat([header, payload]);
};

const decodeAll = (
  decoder: DockerLogFrameDecoder,
  chunks: Buffer[],
): Array<{ channel: string; data: string }> => {
  const seen: Array<{ channel: string; data: string }> = [];
  for (const chunk of chunks) {
    decoder.push(
      chunk,
      (channel, data) => seen.push({ channel, data: data.toString('utf8') }),
      () => undefined,
    );
  }
  decoder.finish();
  return seen;
};

describe('stream-output', () => {
  it('parses partial, interleaved and zero-length Docker multiplex frames without allocating from declared length', () => {
    const decoder = new DockerLogFrameDecoder(128);
    const stream = Buffer.concat([
      frame(1, Buffer.from('out')),
      frame(2, Buffer.from('err')),
      frame(1, Buffer.alloc(0)),
      frame(1, Buffer.from('tail')),
    ]);
    const chunks: Buffer[] = [];
    for (let index = 0; index < stream.length; index += 3)
      chunks.push(stream.subarray(index, index + 3));
    const pieces = decodeAll(decoder, chunks);
    const assembled: Array<{ channel: string; data: string }> = [];
    for (const piece of pieces) {
      const last = assembled[assembled.length - 1];
      if (last !== undefined && last.channel === piece.channel) last.data += piece.data;
      else assembled.push({ ...piece });
    }
    expect(assembled).toEqual([
      { channel: 'stdout', data: 'out' },
      { channel: 'stderr', data: 'err' },
      { channel: 'stdout', data: 'tail' },
    ]);
  });

  it.each([
    ['unknown type', () => frame(3, Buffer.from('x'))],
    [
      'non-zero padding',
      () => {
        const raw = frame(1, Buffer.from('x'));
        raw[2] = 1;
        return raw;
      },
    ],
    ['truncated header', () => Buffer.from([1, 0, 0])],
    ['truncated payload', () => frame(1, Buffer.from('abc')).subarray(0, 9)],
  ])('rejects %s framing as SOURCE_UNAVAILABLE', (_label, make) => {
    const decoder = new DockerLogFrameDecoder(128);
    expect(() => decodeAll(decoder, [make()])).toThrow(ConsoleStreamSourceError);
    try {
      decodeAll(decoder, [make()]);
    } catch (error) {
      expect(error).toMatchObject({ code: 'SOURCE_UNAVAILABLE' });
    }
  });

  it('rejects a declared frame length above the burst budget as SOURCE_LIMIT without allocation', () => {
    const decoder = new DockerLogFrameDecoder(128);
    const header = frame(1, Buffer.alloc(0), 129);
    expect(() => decodeAll(decoder, [header])).toThrow(ConsoleStreamSourceError);
    try {
      decodeAll(decoder, [header]);
    } catch (error) {
      expect(error).toMatchObject({ code: 'SOURCE_LIMIT' });
    }
  });

  it('assembles lines across torn UTF-8, ANSI, CRLF and overlong-line segments and never publishes EOF partials', () => {
    const lines: StreamLine[] = [];
    const assembler = new DockerLogLineAssembler(1024, (line) => lines.push(line));
    const decoder = new DockerLogFrameDecoder(4096);
    const unicode = Buffer.from('café \x1b[31mred\x1b[0m\r\n', 'utf8');
    const first = frame(1, unicode.subarray(0, 4));
    const second = frame(
      1,
      Buffer.concat([unicode.subarray(4), Buffer.from(`${'x'.repeat(1030)}\npartial`)]),
    );
    const chunks = [first.subarray(0, 5), Buffer.concat([first.subarray(5), second])];
    for (const chunk of chunks) {
      decoder.push(
        chunk,
        (channel, data) => assembler.push(channel, data),
        () => undefined,
      );
    }
    decoder.finish();
    assembler.finish();
    expect(lines[0]).toEqual({ channel: 'stdout', text: 'café red' });
    expect(assembler.currentOmittedLines).toBe(1);
    expect(lines).toHaveLength(1);
  });

  it('strips ANSI and replaces bidi controls and Unicode line separators with U+FFFD', () => {
    const lines: StreamLine[] = [];
    const assembler = new DockerLogLineAssembler(1024, (line) => lines.push(line));
    assembler.push('stdout', Buffer.from('a\u202eb\u2028c\u001b[0m\n', 'utf8'));
    assembler.finish();
    expect(lines[0]?.text).toBe('a\uFFFDb\uFFFDc');
  });

  it('refills and enforces the raw token bucket burst budget', () => {
    let now = 0;
    const bucket = new StreamTokenBucket(100, 128, () => now);
    expect(bucket.take(128)).toBe(true);
    expect(bucket.take(1)).toBe(false);
    now = 1000;
    expect(bucket.take(100)).toBe(true);
    expect(bucket.take(100)).toBe(false);
    expect(bucket.take(129)).toBe(false);
  });

  it('measures escaped JSON bytes rather than raw text length', () => {
    const line = { channel: 'stdout', text: '\u0001'.repeat(10) };
    const plain = { channel: 'stdout', text: 'x'.repeat(10) };
    const bytes = serializeStreamBatchBytes(line);
    expect(bytes).toBeGreaterThan(serializeStreamBatchBytes(plain));
    expect(bytes).toBe(Buffer.byteLength(JSON.stringify(line), 'utf8'));
  });
});
