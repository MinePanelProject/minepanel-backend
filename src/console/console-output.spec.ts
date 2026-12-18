import { CONSOLE_RAW_LIMIT_BYTES, CONSOLE_STDOUT_LIMIT_BYTES } from './console.constants';
import {
  ConsoleStreamError,
  DockerMultiplexParser,
  formatConsoleOutput,
  hasReservedRconWarning,
  RCON_WRONG_REQUEST_WARNING,
  sanitizeConsoleOutputText,
} from './console-output';

const frame = (type: number, payload: Buffer | string): Buffer => {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
};

const parseChunks = (chunks: Buffer[], stdoutLimit = CONSOLE_STDOUT_LIMIT_BYTES) => {
  const parser = new DockerMultiplexParser(stdoutLimit, CONSOLE_RAW_LIMIT_BYTES);
  for (const chunk of chunks) parser.push(chunk);
  return parser.finish();
};

describe('Docker multiplex parser and output sanitizer', () => {
  it('parses fragmented headers, split payloads and multiple frames per chunk', () => {
    const stream = Buffer.concat([
      frame(1, 'Hello '),
      frame(2, 'ignored stderr'),
      frame(1, 'world\n'),
    ]);
    const chunks: Buffer[] = [];
    for (let index = 0; index < stream.length; index += 3) {
      chunks.push(stream.subarray(index, index + 3));
    }
    const parsed = parseChunks(chunks);
    expect(parsed.stdout.toString('utf8')).toBe('Hello world\n');
    expect(parsed.stdoutBytes).toBe(12);
    expect(parsed.stderrBytes).toBe(14);
    expect(parsed.truncated).toBe(false);
    expect(formatConsoleOutput(parsed).output).toBe('Hello world\n');
  });

  it('rejects malformed headers, invalid stream types and incomplete frames', () => {
    const reserved = Buffer.from(frame(1, 'x'));
    reserved[1] = 1;
    expect(() => parseChunks([reserved])).toThrow(ConsoleStreamError);

    expect(() => parseChunks([frame(3, 'error frame')])).toThrow(ConsoleStreamError);
    expect(() => parseChunks([frame(1, 'partial').subarray(0, 10)])).toThrow(ConsoleStreamError);
    expect(() => parseChunks([Buffer.from([1, 0, 0])])).toThrow(ConsoleStreamError);
    expect(() => parseChunks([Buffer.concat([frame(1, 'ok'), Buffer.from([1, 0])])])).toThrow(
      ConsoleStreamError,
    );
  });

  it('keeps at most 16 KiB of stdout, drains stderr and marks truncation', () => {
    const payload = Buffer.alloc(CONSOLE_STDOUT_LIMIT_BYTES + 64, 0x61);
    const parsed = parseChunks([frame(1, payload), frame(2, 'e')]);
    expect(parsed.truncated).toBe(true);
    expect(parsed.stdout.length).toBe(CONSOLE_STDOUT_LIMIT_BYTES);
    expect(parsed.stdoutBytes).toBe(payload.length);
    expect(parsed.stderrBytes).toBe(1);
  });

  it('trims an incomplete UTF-8 sequence cut by the stdout cap', () => {
    const prefix = 'ok';
    const storedPrefixLength = CONSOLE_STDOUT_LIMIT_BYTES - prefix.length - 1;
    const payload = Buffer.concat([
      Buffer.from(prefix, 'utf8'),
      Buffer.alloc(storedPrefixLength, 0x61),
      Buffer.from('é', 'utf8'),
      Buffer.from('tail', 'utf8'),
    ]);
    const parsed = parseChunks([frame(1, payload)]);
    expect(parsed.truncated).toBe(true);
    const formatted = formatConsoleOutput(parsed);
    expect(formatted.output.endsWith('\uFFFD')).toBe(false);
    expect(formatted.output).toBe(`${prefix}${'a'.repeat(storedPrefixLength)}`);
  });

  it('stops when the 1 MiB raw budget is exceeded', () => {
    const parser = new DockerMultiplexParser(CONSOLE_STDOUT_LIMIT_BYTES, CONSOLE_RAW_LIMIT_BYTES);
    const chunk = Buffer.alloc(1024 * 1024, 0x61);
    expect(() => parser.push(frame(1, chunk))).toThrow(ConsoleStreamError);
  });

  it('strips rcon-cli ANSI CSI output before control replacement', () => {
    const realBytes = Buffer.concat([
      frame(1, 'There are 0 players online.\n\x1b[0m'),
      frame(1, '\x1b[31mred\x1b[0m\n\x1b[1;32mgreen\x1b[0m'),
    ]);
    const parsed = parseChunks([realBytes]);
    const formatted = formatConsoleOutput(parsed);
    expect(formatted.output).toBe('There are 0 players online.\nred\ngreen');
    expect(formatted.output).not.toContain('\x1b');
    expect(formatted.output).not.toContain('[0m');
    expect(formatted.output).not.toContain('[31m');
    expect(formatted.output).not.toContain('[1;32m');
  });

  it('sanitizes C0/C1/DEL except LF/TAB and decodes invalid UTF-8 safely', () => {
    const payload = Buffer.concat([
      Buffer.from('Line1\r\n\tTab\x00\x07\x7f', 'utf8'),
      Buffer.from('\u0085\u009f', 'utf8'),
      Buffer.from([0xff]),
    ]);
    const formatted = formatConsoleOutput(parseChunks([frame(1, payload)]));
    expect(formatted.output).toBe('Line1\uFFFD\n\tTab\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD');
    expect(sanitizeConsoleOutputText('ok\n\t')).toBe('ok\n\t');
  });

  it('detects the reserved rcon-cli wrong-request warning on the first line', () => {
    expect(hasReservedRconWarning(`${RCON_WRONG_REQUEST_WARNING}\n`)).toBe(true);
    expect(hasReservedRconWarning(`prefix${RCON_WRONG_REQUEST_WARNING}`)).toBe(false);
    expect(hasReservedRconWarning(`safe line\n${RCON_WRONG_REQUEST_WARNING}`)).toBe(false);
  });

  it('accepts an empty RCON response encoded as a single LF and reports no stdout', () => {
    const lf = formatConsoleOutput(parseChunks([frame(1, '\n')]));
    expect(lf.output).toBe('\n');
    const empty = parseChunks([frame(2, 'only stderr')]);
    expect(empty.stdoutBytes).toBe(0);
    expect(formatConsoleOutput(empty).output).toBe('');
  });
});
