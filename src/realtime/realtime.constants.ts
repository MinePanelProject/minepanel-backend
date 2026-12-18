export const CONSOLE_STREAM_EVENTS = {
  started: 'server.console.stream.started',
  chunk: 'server.console.stream.chunk',
  stopped: 'server.console.stream.stopped',
} as const;

export type ConsoleStreamStopCode =
  | 'STREAM_ENDED'
  | 'STREAM_EXPIRED'
  | 'STREAM_IDLE'
  | 'STREAM_REVOKED'
  | 'TARGET_UNAVAILABLE'
  | 'STREAM_BUSY'
  | 'RATE_LIMITED'
  | 'SOURCE_UNAVAILABLE'
  | 'SOURCE_LIMIT'
  | 'STREAM_OPEN_TIMEOUT'
  | 'SLOW_CONSUMER'
  | 'STATE_UNAVAILABLE'
  | 'AUDIT_UNAVAILABLE';

export type ConsoleStreamAuditReason = ConsoleStreamStopCode | 'client_disconnect' | 'shutdown';

export const CONSOLE_STREAM_READ_PERMISSION = 'SERVER_CONSOLE_READ';
export const CONSOLE_STREAM_SOURCE = 'docker_logs';

export const CONSOLE_STREAM_TICKET_MAX_PENDING = 128;
export const CONSOLE_STREAM_TICKET_REDEEM_MS = 60_000;
export const CONSOLE_STREAM_TICKET_TTL_MS = 60_000;
export const CONSOLE_STREAM_TICKET_PER_PRINCIPAL_LIMIT = 3;
export const CONSOLE_STREAM_TICKET_GLOBAL_LIMIT = 30;
export const CONSOLE_STREAM_TICKET_RATE_WINDOW_MS = 60_000;
export const CONSOLE_STREAM_TICKET_MAX_BUCKETS = 1024;

export const CONSOLE_STREAM_SLOTS_PER_SERVER = 1;
export const CONSOLE_STREAM_SLOTS_PER_USER = 1;
export const CONSOLE_STREAM_SLOTS_GLOBAL = 8;

export const CONSOLE_STREAM_RING_MAX_BYTES = 32 * 1024;
export const CONSOLE_STREAM_RING_MAX_LINES = 64;
export const CONSOLE_STREAM_BATCH_MAX_BYTES = 8 * 1024;
export const CONSOLE_STREAM_LINE_MAX_RAW_BYTES = 1024;
export const CONSOLE_STREAM_RAW_RATE_BYTES_PER_SEC = 64 * 1024;
export const CONSOLE_STREAM_RAW_BURST_BYTES = 128 * 1024;

export const CONSOLE_STREAM_POLLING_MESSAGE = 'CONNECT_ERROR';

export type ConsoleStreamTimings = Readonly<{
  setupDeadlineMs: number;
  maxDurationMs: number;
  idleMs: number;
  ackTimeoutMs: number;
  revalidateIntervalMs: number;
  revalidateTimeoutMs: number;
  minBatchIntervalMs: number;
  rawRateBytesPerSec: number;
  rawBurstBytes: number;
  lineMaxRawBytes: number;
  ringMaxBytes: number;
  ringMaxLines: number;
  batchMaxBytes: number;
  ticketTtlMs: number;
  ticketRedeemMs: number;
  ticketRateWindowMs: number;
  revalidateTickImmediateMs: number;
}>;

export const DEFAULT_CONSOLE_STREAM_TIMINGS: ConsoleStreamTimings = Object.freeze({
  setupDeadlineMs: 5_000,
  maxDurationMs: 5 * 60_000,
  idleMs: 45_000,
  ackTimeoutMs: 3_000,
  revalidateIntervalMs: 2_000,
  revalidateTimeoutMs: 1_000,
  minBatchIntervalMs: 1_000,
  rawRateBytesPerSec: CONSOLE_STREAM_RAW_RATE_BYTES_PER_SEC,
  rawBurstBytes: CONSOLE_STREAM_RAW_BURST_BYTES,
  lineMaxRawBytes: CONSOLE_STREAM_LINE_MAX_RAW_BYTES,
  ringMaxBytes: CONSOLE_STREAM_RING_MAX_BYTES,
  ringMaxLines: CONSOLE_STREAM_RING_MAX_LINES,
  batchMaxBytes: CONSOLE_STREAM_BATCH_MAX_BYTES,
  ticketTtlMs: CONSOLE_STREAM_TICKET_TTL_MS,
  ticketRedeemMs: CONSOLE_STREAM_TICKET_REDEEM_MS,
  ticketRateWindowMs: CONSOLE_STREAM_TICKET_RATE_WINDOW_MS,
  revalidateTickImmediateMs: 0,
});

export const CONSOLE_STREAM_TIMINGS = Symbol('CONSOLE_STREAM_TIMINGS');
