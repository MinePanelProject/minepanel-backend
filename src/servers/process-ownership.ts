import { performance } from 'node:perf_hooks';
import { Logger } from '@nestjs/common';
import postgres from 'postgres';

export const PROCESS_OWNERSHIP = Symbol('PROCESS_OWNERSHIP');
export const PROCESS_OWNERSHIP_LOCK_KEY = 7334;
export const PROCESS_OWNERSHIP_CONNECT_TIMEOUT_SECONDS = 5;
export const PROCESS_OWNERSHIP_QUERY_TIMEOUT_MS = 2_000;
export const PROCESS_OWNERSHIP_KEEP_ALIVE_SECONDS = 10;
export const PROCESS_OWNERSHIP_HEARTBEAT_INTERVAL_MS = 2_000;
export const PROCESS_OWNERSHIP_HEARTBEAT_TIMEOUT_MS = 1_000;
export const PROCESS_OWNERSHIP_HEARTBEAT_FAILURE_THRESHOLD = 2;

export type ProcessOwnershipState = 'idle' | 'owned' | 'shutting-down' | 'released' | 'lost';

export type ProcessOwnershipStartupResult =
  | { ok: true }
  | { ok: false; reason: 'contention' | 'error' | 'already_started' };

export type ProcessOwnershipTeardownResult = { drained: boolean };

export const PROCESS_OWNERSHIP_REFUSAL_MESSAGES = {
  contention:
    'Process ownership refused: another process holds advisory lock 7334; refusing to start',
  error: 'Process ownership refused: advisory lock 7334 could not be verified; refusing to start',
  unmapped: 'Process ownership refused: advisory lock state is unknown; refusing to start',
} as const;

export interface ProcessOwnershipGuard {
  canAdmit(): boolean;
  readonly ownerEpoch: number | null;
}

export interface ProcessOwnershipLogger {
  log(message: string, context?: string): void;
  warn(message: string, context?: string): void;
  error(message: string, context?: string): void;
}

export interface ProcessOwnershipRow {
  acquired?: boolean;
  released?: boolean;
  alive?: boolean;
}

/**
 * Injectable seam around the dedicated pinned session. Tests supply a stalled
 * session with no close event to exercise half-open detection deterministically.
 */
export interface ProcessOwnershipSession {
  query(statement: string): Promise<ProcessOwnershipRow[]>;
  release(): void;
  close(): Promise<void>;
}

export interface ProcessOwnershipSessionConfig {
  databaseUrl: string;
  connectTimeoutSeconds: number;
  queryTimeoutMs: number;
  keepAliveSeconds: number;
  onClose: () => void;
}

export type ProcessOwnershipSessionFactory = (
  config: ProcessOwnershipSessionConfig,
) => Promise<ProcessOwnershipSession>;

export const openPostgresOwnershipSession: ProcessOwnershipSessionFactory = async (config) => {
  const sql = postgres(config.databaseUrl, {
    max: 1,
    connect_timeout: config.connectTimeoutSeconds,
    idle_timeout: 0,
    max_lifetime: null,
    keep_alive: config.keepAliveSeconds,
    connection: {
      application_name: 'minepanel-process-ownership',
      statement_timeout: config.queryTimeoutMs,
    },
    onnotice: () => {},
    onclose: () => config.onClose(),
  });

  let reserved: postgres.ReservedSql;
  try {
    reserved = await sql.reserve();
  } catch (error) {
    try {
      await sql.end({ timeout: 2 });
    } catch {
      // The failing open already refuses startup; close failures add no state.
    }
    throw error;
  }

  let closed = false;
  return {
    query: async (statement) => {
      const rows = await reserved.unsafe<ProcessOwnershipRow[]>(statement);
      return Array.from(rows);
    },
    release: () => {
      try {
        reserved.release();
      } catch {
        // The caller closes the pinned connection immediately afterwards.
      }
    },
    close: async () => {
      if (closed) return;
      closed = true;
      await sql.end({ timeout: 2 });
    },
  };
};

export interface ProcessOwnershipOptions {
  databaseUrl: string;
  logger?: ProcessOwnershipLogger;
  connectTimeoutSeconds?: number;
  queryTimeoutMs?: number;
  keepAliveSeconds?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  heartbeatFailureThreshold?: number;
  sessionFactory?: ProcessOwnershipSessionFactory;
  now?: () => number;
}

class ProcessOwnershipQueryTimeoutError extends Error {
  constructor() {
    super('process ownership query timed out');
    this.name = 'ProcessOwnershipQueryTimeoutError';
  }
}

const boundedOption = (value: number | undefined, fallback: number, max: number): number => {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0 || value > max) return fallback;
  return value;
};

/**
 * Single-process ownership gate for RCON/HTTP admission.
 * Holds a PostgreSQL session advisory lock on a dedicated, pinned connection
 * with a bounded monotonic heartbeat and explicit drain-then-release teardown.
 */
export class ProcessOwnership implements ProcessOwnershipGuard {
  private readonly databaseUrl: string;
  private readonly logger: ProcessOwnershipLogger;
  private readonly connectTimeoutSeconds: number;
  private readonly queryTimeoutMs: number;
  private readonly keepAliveSeconds: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly heartbeatFailureThreshold: number;
  private readonly sessionFactory: ProcessOwnershipSessionFactory;
  private readonly now: () => number;

  private ownershipState: ProcessOwnershipState = 'idle';
  private grantedEpoch = 0;
  private session: ProcessOwnershipSession | undefined;
  private sessionToken = 0;
  private sessionClosed = false;
  private ownershipLostHandler: (() => void) | undefined;
  private heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeatMisses = 0;
  private lastHeartbeatSuccessAt = 0;

  constructor(options: ProcessOwnershipOptions) {
    this.databaseUrl = options.databaseUrl;
    this.logger = options.logger ?? new Logger('ProcessOwnership');
    this.connectTimeoutSeconds = boundedOption(
      options.connectTimeoutSeconds,
      PROCESS_OWNERSHIP_CONNECT_TIMEOUT_SECONDS,
      60,
    );
    this.queryTimeoutMs = boundedOption(
      options.queryTimeoutMs,
      PROCESS_OWNERSHIP_QUERY_TIMEOUT_MS,
      10_000,
    );
    this.keepAliveSeconds = boundedOption(
      options.keepAliveSeconds,
      PROCESS_OWNERSHIP_KEEP_ALIVE_SECONDS,
      300,
    );
    this.heartbeatIntervalMs = boundedOption(
      options.heartbeatIntervalMs,
      PROCESS_OWNERSHIP_HEARTBEAT_INTERVAL_MS,
      10_000,
    );
    this.heartbeatTimeoutMs = boundedOption(
      options.heartbeatTimeoutMs,
      PROCESS_OWNERSHIP_HEARTBEAT_TIMEOUT_MS,
      5_000,
    );
    this.heartbeatFailureThreshold = boundedOption(
      options.heartbeatFailureThreshold,
      PROCESS_OWNERSHIP_HEARTBEAT_FAILURE_THRESHOLD,
      5,
    );
    this.sessionFactory = options.sessionFactory ?? openPostgresOwnershipSession;
    this.now = options.now ?? (() => performance.now());
  }

  get state(): ProcessOwnershipState {
    return this.ownershipState;
  }

  get ownerEpoch(): number | null {
    return this.ownershipState === 'owned' ? this.grantedEpoch : null;
  }

  canAdmit(): boolean {
    return this.ownershipState === 'owned';
  }

  onOwnershipLost(handler: () => void): void {
    this.ownershipLostHandler = handler;
    if (this.ownershipState === 'lost') {
      this.notifyOwnershipLost();
    }
  }

  async startup(): Promise<ProcessOwnershipStartupResult> {
    if (this.ownershipState !== 'idle') {
      return { ok: false, reason: 'already_started' };
    }

    const token = this.sessionToken + 1;
    this.sessionToken = token;
    let session: ProcessOwnershipSession;
    try {
      session = await this.sessionFactory({
        databaseUrl: this.databaseUrl,
        connectTimeoutSeconds: this.connectTimeoutSeconds,
        queryTimeoutMs: this.queryTimeoutMs,
        keepAliveSeconds: this.keepAliveSeconds,
        onClose: () => this.handleConnectionClosed(token),
      });
    } catch (error) {
      const code = error instanceof postgres.PostgresError ? error.code : 'unknown';
      this.logger.error(
        `${PROCESS_OWNERSHIP_REFUSAL_MESSAGES.error} (code=${code})`,
        'ProcessOwnership',
      );
      return { ok: false, reason: 'error' };
    }

    this.session = session;
    this.sessionClosed = false;

    try {
      const rows = await this.runBoundedSessionQuery(
        session,
        `SELECT pg_try_advisory_lock(${PROCESS_OWNERSHIP_LOCK_KEY}) AS acquired`,
        this.queryTimeoutMs,
      );
      const acquired = rows[0]?.acquired;

      if (acquired === true) {
        this.grantedEpoch += 1;
        this.ownershipState = 'owned';
        this.startHeartbeat();
        this.logger.log('Process ownership acquired (advisory lock 7334)', 'ProcessOwnership');
        return { ok: true };
      }

      await this.closePinnedConnection();
      if (acquired === false) {
        this.logger.error(PROCESS_OWNERSHIP_REFUSAL_MESSAGES.contention, 'ProcessOwnership');
        return { ok: false, reason: 'contention' };
      }

      this.logger.error(PROCESS_OWNERSHIP_REFUSAL_MESSAGES.unmapped, 'ProcessOwnership');
      return { ok: false, reason: 'error' };
    } catch (error) {
      const code =
        error instanceof postgres.PostgresError
          ? error.code
          : error instanceof ProcessOwnershipQueryTimeoutError
            ? 'timeout'
            : 'unknown';
      await this.closePinnedConnection();
      this.logger.error(
        `${PROCESS_OWNERSHIP_REFUSAL_MESSAGES.error} (code=${code})`,
        'ProcessOwnership',
      );
      return { ok: false, reason: 'error' };
    }
  }

  /**
   * Bars new admission synchronously, runs the caller's drain hook, then unlocks
   * and closes the pinned ownership connection. Heartbeat failure never unlocks
   * or reacquires; teardown still closes only after the drain hook settles.
   */
  async teardown(drain?: () => Promise<void> | void): Promise<ProcessOwnershipTeardownResult> {
    this.stopHeartbeat();

    if (this.ownershipState === 'released' || this.ownershipState === 'idle') {
      await this.closePinnedConnection();
      if (this.ownershipState === 'idle') this.ownershipState = 'released';
      return { drained: true };
    }

    if (this.ownershipState === 'owned') {
      this.ownershipState = 'shutting-down';
    }

    let drained = true;
    if (drain !== undefined) {
      try {
        await drain();
      } catch {
        drained = false;
        this.logger.warn('Process ownership shutdown drain did not complete', 'ProcessOwnership');
      }
    }

    await this.closePinnedConnection();
    return { drained };
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    if (this.ownershipState !== 'owned') return;
    this.heartbeatMisses = 0;
    this.lastHeartbeatSuccessAt = this.now();
    this.scheduleHeartbeat();
  }

  private scheduleHeartbeat(): void {
    if (this.ownershipState !== 'owned' || this.heartbeatTimer !== undefined) return;
    const timer = this.armUnrefedTimer(() => {
      this.heartbeatTimer = undefined;
      void this.runHeartbeat();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer = timer;
  }

  private async runHeartbeat(): Promise<void> {
    const session = this.session;
    if (this.ownershipState !== 'owned' || session === undefined) return;
    const epoch = this.grantedEpoch;

    let failed = false;
    try {
      await this.runBoundedSessionQuery(session, 'SELECT 1 AS alive', this.heartbeatTimeoutMs);
    } catch {
      failed = true;
    }

    // Teardown, loss, or a replacement session bars any late heartbeat effect.
    if (
      this.ownershipState !== 'owned' ||
      this.grantedEpoch !== epoch ||
      this.session !== session
    ) {
      return;
    }

    if (!failed) {
      this.heartbeatMisses = 0;
      this.lastHeartbeatSuccessAt = this.now();
      this.scheduleHeartbeat();
      return;
    }

    this.heartbeatMisses += 1;
    const silentForMs = this.now() - this.lastHeartbeatSuccessAt;
    const maxSilenceMs =
      this.heartbeatIntervalMs * this.heartbeatFailureThreshold + this.heartbeatTimeoutMs;
    if (this.heartbeatMisses >= this.heartbeatFailureThreshold || silentForMs >= maxSilenceMs) {
      this.loseOwnership('heartbeat');
      return;
    }
    this.scheduleHeartbeat();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.heartbeatMisses = 0;
  }

  private runBoundedSessionQuery(
    session: ProcessOwnershipSession,
    statement: string,
    timeoutMs: number,
  ): Promise<ProcessOwnershipRow[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = this.armUnrefedTimer(() => {
        reject(new ProcessOwnershipQueryTimeoutError());
      }, timeoutMs);
    });
    return Promise.race([session.query(statement), timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }

  private armUnrefedTimer(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(callback, delayMs);
    timer.unref();
    return timer;
  }

  private handleConnectionClosed(token: number): void {
    if (token !== this.sessionToken) return;
    this.sessionClosed = true;
    if (this.ownershipState !== 'owned') return;
    this.loseOwnership('connection_closed');
  }

  private loseOwnership(reason: 'heartbeat' | 'connection_closed'): void {
    if (this.ownershipState !== 'owned') return;
    this.ownershipState = 'lost';
    this.stopHeartbeat();
    this.logger.error(
      reason === 'heartbeat'
        ? 'Process ownership lost: bounded heartbeat failed on pinned advisory lock 7334 connection'
        : 'Process ownership lost: pinned advisory lock 7334 connection closed',
      'ProcessOwnership',
    );
    this.notifyOwnershipLost();
  }

  private notifyOwnershipLost(): void {
    const handler = this.ownershipLostHandler;
    if (handler === undefined) return;
    this.ownershipLostHandler = undefined;
    try {
      handler();
    } catch {
      this.logger.error('Process ownership loss handler failed', 'ProcessOwnership');
    }
  }

  private async closePinnedConnection(): Promise<void> {
    const session = this.session;
    const closed = this.sessionClosed;
    this.session = undefined;
    this.sessionToken += 1;

    if (session !== undefined && !closed) {
      if (this.ownershipState === 'shutting-down') {
        try {
          const rows = await this.runBoundedSessionQuery(
            session,
            `SELECT pg_advisory_unlock(${PROCESS_OWNERSHIP_LOCK_KEY}) AS released`,
            this.queryTimeoutMs,
          );
          if (rows[0]?.released !== true) {
            this.logger.warn(
              'Process ownership release did not hold advisory lock 7334',
              'ProcessOwnership',
            );
          }
        } catch {
          this.logger.warn(
            'Process ownership release failed before closing the pinned connection',
            'ProcessOwnership',
          );
        }
      }
      try {
        session.release();
      } catch {
        this.logger.warn('Process ownership pinned connection release failed', 'ProcessOwnership');
      }
    }

    if (session !== undefined) {
      try {
        await session.close();
      } catch {
        this.logger.warn('Process ownership pinned connection close failed', 'ProcessOwnership');
      }
    }

    if (this.ownershipState === 'shutting-down' || this.ownershipState === 'lost') {
      this.ownershipState = 'released';
    }
  }
}
