import { TextDecoder } from 'node:util';
import { sanitizeConsoleOutputText } from 'src/console/console-output';
import { ConsoleStreamSourceError } from './realtime.errors';

const STREAM_STDOUT = 1;
const STREAM_STDERR = 2;
const HEADER_BYTES = 8;

export type DockerLogChannel = 'stdout' | 'stderr';

export class DockerLogFrameDecoder {
  private readonly header = Buffer.alloc(HEADER_BYTES);
  private headerFill = 0;
  private frameType: 1 | 2 = STREAM_STDOUT;
  private frameRemaining = 0;

  constructor(private readonly maxFrameBytes: number) {}

  push(
    chunk: Buffer,
    onPayload: (channel: DockerLogChannel, data: Buffer) => void,
    onFrameEnd: () => void,
  ): void {
    let offset = 0;
    while (offset < chunk.length) {
      if (this.frameRemaining === 0) {
        const take = Math.min(HEADER_BYTES - this.headerFill, chunk.length - offset);
        chunk.copy(this.header, this.headerFill, offset, offset + take);
        this.headerFill += take;
        offset += take;
        if (this.headerFill < HEADER_BYTES) return;
        this.parseHeader();
        if (this.frameRemaining === 0) {
          onFrameEnd();
          this.headerFill = 0;
          continue;
        }
      }

      const payloadTake = Math.min(this.frameRemaining, chunk.length - offset);
      if (payloadTake > 0) {
        const channel: DockerLogChannel = this.frameType === STREAM_STDOUT ? 'stdout' : 'stderr';
        onPayload(channel, chunk.subarray(offset, offset + payloadTake));
        offset += payloadTake;
        this.frameRemaining -= payloadTake;
        if (this.frameRemaining === 0) onFrameEnd();
      }
    }
  }

  finish(): void {
    if (this.headerFill !== 0 || this.frameRemaining !== 0) {
      throw new ConsoleStreamSourceError('SOURCE_UNAVAILABLE');
    }
  }

  private parseHeader(): void {
    if (this.header[1] !== 0 || this.header[2] !== 0 || this.header[3] !== 0) {
      throw new ConsoleStreamSourceError('SOURCE_UNAVAILABLE');
    }
    const type = this.header[0];
    if (type !== STREAM_STDOUT && type !== STREAM_STDERR) {
      throw new ConsoleStreamSourceError('SOURCE_UNAVAILABLE');
    }
    this.frameType = type;
    const declared = this.header.readUInt32BE(4);
    if (declared > this.maxFrameBytes) {
      throw new ConsoleStreamSourceError('SOURCE_LIMIT');
    }
    this.frameRemaining = declared;
    this.headerFill = 0;
  }
}

export class StreamTokenBucket {
  private tokens: number;
  private lastRefill: number;

  constructor(
    private readonly ratePerSecond: number,
    private readonly burstBytes: number,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.tokens = burstBytes;
    this.lastRefill = now();
  }

  take(bytes: number): boolean {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.burstBytes) return false;
    const now = this.now();
    const elapsed = Math.max(0, now - this.lastRefill);
    this.lastRefill = now;
    this.tokens = Math.min(this.burstBytes, this.tokens + (elapsed / 1000) * this.ratePerSecond);
    if (bytes > this.tokens) return false;
    this.tokens -= bytes;
    return true;
  }
}

const sanitizeStreamLineText = (value: string): string => {
  const cleaned = sanitizeConsoleOutputText(value);
  let result = '';
  for (let index = 0; index < cleaned.length; index += 1) {
    const code = cleaned.charCodeAt(index);
    const isBidiControl =
      code === 0x200e ||
      code === 0x200f ||
      code === 0x061c ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    const isLineSeparator = code === 0x2028 || code === 0x2029;
    result += isBidiControl || isLineSeparator ? '\uFFFD' : cleaned[index];
  }
  return result;
};

export type StreamLine = Readonly<{ channel: DockerLogChannel; text: string }>;
type LineAssemblerFinish = Readonly<{ omittedLines: number }>;
type ChannelFills = { stdout: number; stderr: number };
type ChannelDiscarding = { stdout: boolean; stderr: boolean };

export class DockerLogLineAssembler {
  private readonly buffers: Record<DockerLogChannel, Buffer>;
  private readonly fills: ChannelFills = { stdout: 0, stderr: 0 };
  private readonly discarding: ChannelDiscarding = {
    stdout: false,
    stderr: false,
  };
  private omittedLines = 0;

  constructor(
    private readonly maxLineRawBytes: number,
    private readonly onLine: (line: StreamLine) => void,
  ) {
    this.buffers = {
      stdout: Buffer.alloc(maxLineRawBytes),
      stderr: Buffer.alloc(maxLineRawBytes),
    };
  }

  push(channel: DockerLogChannel, data: Buffer): void {
    let start = 0;
    while (start < data.length) {
      const lf = data.indexOf(0x0a, start);
      const end = lf === -1 ? data.length : lf;
      const segment = data.subarray(start, end);
      if (this.discarding[channel]) {
        // drop until LF
      } else if (this.fills[channel] + segment.length > this.maxLineRawBytes) {
        this.discarding[channel] = true;
        this.fills[channel] = 0;
      } else if (segment.length > 0) {
        segment.copy(this.buffers[channel], this.fills[channel]);
        this.fills[channel] += segment.length;
      }

      if (lf === -1) return;

      if (this.discarding[channel]) {
        this.discarding[channel] = false;
        this.fills[channel] = 0;
        this.omittedLines += 1;
      } else {
        this.emitCurrentLine(channel);
      }
      start = lf + 1;
    }
  }

  finish(): LineAssemblerFinish {
    // Incomplete trailing lines are never published on close.
    return { omittedLines: this.omittedLines };
  }

  get currentOmittedLines(): number {
    return this.omittedLines;
  }

  private emitCurrentLine(channel: DockerLogChannel): void {
    let length = this.fills[channel];
    if (length > 0 && this.buffers[channel][length - 1] === 0x0d) length -= 1;
    const raw = this.buffers[channel].subarray(0, length);
    const decoded = new TextDecoder('utf-8', { fatal: false }).decode(raw);
    this.fills[channel] = 0;
    this.onLine(Object.freeze({ channel, text: sanitizeStreamLineText(decoded) }));
  }
}

export const serializeStreamBatchBytes = <T>(payload: T): number =>
  Buffer.byteLength(JSON.stringify(payload), 'utf8');
