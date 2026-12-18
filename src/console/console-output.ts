import { TextDecoder } from 'node:util';
import { CONSOLE_RAW_LIMIT_BYTES, CONSOLE_STDOUT_LIMIT_BYTES } from './console.constants';
import type { ConsoleOutput } from './console.types';

export type ConsoleStreamErrorKind = 'framing' | 'raw_limit' | 'incomplete_frame';

export class ConsoleStreamError extends Error {
  constructor(readonly kind: ConsoleStreamErrorKind) {
    super(`Invalid console stream: ${kind}`);
    this.name = 'ConsoleStreamError';
  }
}

export interface DockerStreamOutput {
  stdoutBytes: number;
  stdout: Buffer;
  stderrBytes: number;
  truncated: boolean;
}

const trimIncompleteUtf8Tail = (value: Buffer): Buffer => {
  if (value.length === 0) return value;

  let leadIndex = value.length - 1;
  let continuationCount = 0;
  while (leadIndex >= 0 && (value[leadIndex] & 0xc0) === 0x80 && continuationCount < 3) {
    leadIndex -= 1;
    continuationCount += 1;
  }
  if (leadIndex < 0) return value;

  const lead = value[leadIndex];
  let expectedLength = 0;
  if ((lead & 0xe0) === 0xc0) expectedLength = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLength = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLength = 4;
  if (expectedLength === 0) return value;

  const availableLength = value.length - leadIndex;
  if (availableLength < expectedLength) return value.subarray(0, leadIndex);
  return value;
};

export class DockerMultiplexParser {
  private readonly header = Buffer.alloc(8);
  private readonly stdoutStorage: Buffer;
  private readonly rawLimitBytes: number;
  private headerFill = 0;
  private frameType = 0;
  private frameRemaining = 0;
  private rawBytes = 0;
  private stdoutBytes = 0;
  private stdoutStored = 0;
  private stderrBytes = 0;
  private truncated = false;

  constructor(
    stdoutLimitBytes = CONSOLE_STDOUT_LIMIT_BYTES,
    rawLimitBytes = CONSOLE_RAW_LIMIT_BYTES,
  ) {
    if (!Number.isSafeInteger(stdoutLimitBytes) || stdoutLimitBytes <= 0) {
      throw new Error('Invalid stdout limit');
    }
    if (!Number.isSafeInteger(rawLimitBytes) || rawLimitBytes <= 0) {
      throw new Error('Invalid raw limit');
    }
    this.stdoutStorage = Buffer.alloc(stdoutLimitBytes);
    this.rawLimitBytes = rawLimitBytes;
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;

    this.rawBytes += chunk.length;
    if (this.rawBytes > this.rawLimitBytes) {
      throw new ConsoleStreamError('raw_limit');
    }

    let offset = 0;
    while (offset < chunk.length) {
      if (this.frameRemaining === 0) {
        const headerTake = Math.min(8 - this.headerFill, chunk.length - offset);
        chunk.copy(this.header, this.headerFill, offset, offset + headerTake);
        this.headerFill += headerTake;
        offset += headerTake;
        if (this.headerFill < 8) return;

        this.parseHeader();
        if (this.frameRemaining === 0) continue;
      }

      const payloadTake = Math.min(this.frameRemaining, chunk.length - offset);
      this.consumePayload(chunk, offset, payloadTake);
      offset += payloadTake;
      this.frameRemaining -= payloadTake;
    }
  }

  finish(): DockerStreamOutput {
    if (this.headerFill !== 0 || this.frameRemaining !== 0) {
      throw new ConsoleStreamError('incomplete_frame');
    }

    const rawStdout = this.stdoutStorage.subarray(0, this.stdoutStored);
    const stdout = this.truncated ? trimIncompleteUtf8Tail(rawStdout) : rawStdout;
    return {
      stdoutBytes: this.stdoutBytes,
      stdout: Buffer.from(stdout),
      stderrBytes: this.stderrBytes,
      truncated: this.truncated,
    };
  }

  private parseHeader(): void {
    if (this.header[1] !== 0 || this.header[2] !== 0 || this.header[3] !== 0) {
      throw new ConsoleStreamError('framing');
    }
    const streamType = this.header[0];
    if (streamType !== 1 && streamType !== 2) {
      throw new ConsoleStreamError('framing');
    }
    this.frameType = streamType;
    this.frameRemaining = this.header.readUInt32BE(4);
    this.headerFill = 0;
  }

  private consumePayload(chunk: Buffer, offset: number, length: number): void {
    if (length === 0) return;

    if (this.frameType === 1) {
      this.stdoutBytes += length;
      if (this.stdoutStored < this.stdoutStorage.length) {
        const room = this.stdoutStorage.length - this.stdoutStored;
        const stored = Math.min(length, room);
        chunk.copy(this.stdoutStorage, this.stdoutStored, offset, offset + stored);
        this.stdoutStored += stored;
        if (stored < length) this.truncated = true;
      } else {
        this.truncated = true;
      }
      return;
    }

    this.stderrBytes += length;
  }
}

export const sanitizeConsoleOutputText = (value: string): string => {
  let result = '';

  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);

    if (code === 0x1b && value.charCodeAt(index + 1) === 0x5b) {
      let cursor = index + 2;
      while (
        cursor < value.length &&
        value.charCodeAt(cursor) >= 0x30 &&
        value.charCodeAt(cursor) <= 0x3f
      ) {
        cursor += 1;
      }
      while (
        cursor < value.length &&
        value.charCodeAt(cursor) >= 0x20 &&
        value.charCodeAt(cursor) <= 0x2f
      ) {
        cursor += 1;
      }
      if (
        cursor < value.length &&
        value.charCodeAt(cursor) >= 0x40 &&
        value.charCodeAt(cursor) <= 0x7e
      ) {
        index = cursor;
        continue;
      }
    }

    if (code === 0x0a || code === 0x09) {
      result += value[index];
      continue;
    }

    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      result += '\uFFFD';
      continue;
    }

    result += value[index];
  }

  return result;
};

export const formatConsoleOutput = (parsed: DockerStreamOutput): ConsoleOutput => {
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(parsed.stdout);
  return {
    output: sanitizeConsoleOutputText(decoded),
    truncated: parsed.truncated,
  };
};

export const RCON_WRONG_REQUEST_WARNING = 'Weird. This response is for another request.';

export const hasReservedRconWarning = (output: string): boolean =>
  output.split('\n', 1)[0] === RCON_WRONG_REQUEST_WARNING;
