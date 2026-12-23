/**
 * One-shot bootstrap provider for the dedicated per-run 256-bit
 * startup-envelope HMAC key (B2 design §2.2).
 *
 * Only a nonempty reviewed canary build needs the key: the supervisor writes
 * exactly one 64-hex-character key (optionally followed by one newline) to a
 * bounded non-TTY stdin pipe at bootstrap. Environment variables, the database,
 * request input, files and runtime configuration are never consulted and the
 * key is never logged, stored in enrollment/evidence or returned to callers.
 * Normal empty builds never read the input at all.
 */
export const STARTUP_ENVELOPE_KEY_HEX_LENGTH = 64;
export const STARTUP_ENVELOPE_KEY_BYTES = 32;
const MAX_BOOTSTRAP_INPUT_BYTES = 128;
const DEFAULT_BOOTSTRAP_TIMEOUT_MS = 5_000;
const KEY_HEX_PATTERN = /^[0-9a-fA-F]{64}$/u;

export interface StartupEnvelopeKeyProvider {
  /** Loads the key once when the sealed registry is nonempty; no-op otherwise. */
  bootstrap(required: boolean): Promise<void>;
  /** Returns a copy of the in-memory key or null when unavailable/faulted. */
  currentKey(): Uint8Array | null;
  /** Discards the in-memory key material at teardown. */
  dispose(): void;
}

export interface StdinStartupEnvelopeKeyProviderOptions {
  readonly input?: NodeJS.ReadableStream;
  readonly isTty?: boolean;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

const destroyStream = (stream: NodeJS.ReadableStream): void => {
  // SAFETY: Node readable streams handed to this bootstrap reader expose destroy at runtime.
  const destroyable = stream as NodeJS.ReadableStream & { destroy?: () => void };
  try {
    destroyable.destroy?.();
  } catch {
    // Already closed/destroyed.
  }
};

const isReadableEnded = (stream: NodeJS.ReadableStream): boolean => {
  // SAFETY: Node readable streams expose readableEnded on their runtime stream state.
  const state = stream as NodeJS.ReadableStream & { readableEnded?: boolean };
  return state.readableEnded === true;
};

const readBoundedBootstrapInput = (
  stream: NodeJS.ReadableStream,
  maxBytes: number,
  timeoutMs: number,
): Promise<Buffer | null> => {
  if (isReadableEnded(stream)) return Promise.resolve(Buffer.alloc(0));
  return new Promise<Buffer | null>((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('close', onClose);
      stream.removeListener('error', onError);
    };
    const finish = (value: Buffer | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        stream.pause();
      } catch {
        // Stream already closed/destroyed; nothing to pause.
      }
      resolve(value);
    };
    const onData = (chunk: Buffer | string): void => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      total += buffer.length;
      if (total > maxBytes) {
        destroyStream(stream);
        finish(null);
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = (): void => finish(total > 0 ? Buffer.concat(chunks, total) : Buffer.alloc(0));
    const onClose = (): void => onEnd();
    const onError = (): void => finish(null);

    timer = setTimeout(() => {
      destroyStream(stream);
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('close', onClose);
    stream.once('error', onError);
    try {
      stream.resume();
    } catch {
      finish(null);
    }
  });
};

const parseBootstrapKey = (raw: Buffer): Buffer | null => {
  if (raw.length === 0) return null;
  const text = raw.toString('utf8');
  let value = text;
  if (value.endsWith('\r\n')) value = value.slice(0, -2);
  else if (value.endsWith('\n')) value = value.slice(0, -1);
  if (!KEY_HEX_PATTERN.test(value)) return null;
  const key = Buffer.from(value, 'hex');
  if (key.length !== STARTUP_ENVELOPE_KEY_BYTES) return null;
  return key;
};

export class StdinStartupEnvelopeKeyProvider implements StartupEnvelopeKeyProvider {
  private readonly input: NodeJS.ReadableStream;
  private readonly isTty: boolean;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private key: Buffer | null = null;
  private attempted = false;

  constructor(options: StdinStartupEnvelopeKeyProviderOptions = {}) {
    this.input = options.input ?? process.stdin;
    // SAFETY: Node process.stdin is the runtime TTY-capable ReadStream for bootstrap input.
    const stdinTty = process.stdin as NodeJS.ReadableStream & { isTTY?: boolean };
    this.isTty = options.isTty ?? Boolean(stdinTty.isTTY);
    const timeoutMs = options.timeoutMs;
    this.timeoutMs =
      timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : DEFAULT_BOOTSTRAP_TIMEOUT_MS;
    const maxBytes = options.maxBytes;
    this.maxBytes =
      maxBytes !== undefined &&
      Number.isFinite(maxBytes) &&
      maxBytes >= STARTUP_ENVELOPE_KEY_HEX_LENGTH &&
      maxBytes <= 1024
        ? Math.floor(maxBytes)
        : MAX_BOOTSTRAP_INPUT_BYTES;
  }

  async bootstrap(required: boolean): Promise<void> {
    if (this.attempted) return;
    this.attempted = true;
    if (!required) return;
    if (this.isTty) return;
    let raw: Buffer | null = null;
    try {
      raw = await readBoundedBootstrapInput(this.input, this.maxBytes, this.timeoutMs);
    } catch {
      raw = null;
    }
    destroyStream(this.input);
    if (raw === null) return;
    this.key = parseBootstrapKey(raw);
  }

  currentKey(): Uint8Array | null {
    return this.key === null ? null : Buffer.from(this.key);
  }

  dispose(): void {
    if (this.key !== null) {
      this.key.fill(0);
      this.key = null;
    }
    this.attempted = true;
  }
}
