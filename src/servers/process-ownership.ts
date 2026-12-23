import { Logger } from '@nestjs/common';
import postgres from 'postgres';

export const PROCESS_OWNERSHIP = Symbol('PROCESS_OWNERSHIP');
export const PROCESS_OWNERSHIP_LOCK_KEY = 7334;
export const PROCESS_OWNERSHIP_CONNECT_TIMEOUT_SECONDS = 5;
export const PROCESS_OWNERSHIP_QUERY_TIMEOUT_MS = 2_000;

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

export interface ProcessOwnershipOptions {
  databaseUrl: string;
  logger?: ProcessOwnershipLogger;
  connectTimeoutSeconds?: number;
  queryTimeoutMs?: number;
}

/**
 * Single-process ownership gate for RCON/HTTP admission.
 * Holds a PostgreSQL session advisory lock on a dedicated, pinned connection.
 */
export class ProcessOwnership implements ProcessOwnershipGuard {
  private readonly databaseUrl: string;
  private readonly logger: ProcessOwnershipLogger;
  private readonly connectTimeoutSeconds: number;
  private readonly queryTimeoutMs: number;

  private ownershipState: ProcessOwnershipState = 'idle';
  private grantedEpoch = 0;
  private sql: postgres.Sql | undefined;
  private reserved: postgres.ReservedSql | undefined;
  private pinnedConnectionClosed = false;
  private ownershipLostHandler: (() => void) | undefined;

  constructor(options: ProcessOwnershipOptions) {
    this.databaseUrl = options.databaseUrl;
    this.logger = options.logger ?? new Logger('ProcessOwnership');
    this.connectTimeoutSeconds =
      options.connectTimeoutSeconds ?? PROCESS_OWNERSHIP_CONNECT_TIMEOUT_SECONDS;
    this.queryTimeoutMs = options.queryTimeoutMs ?? PROCESS_OWNERSHIP_QUERY_TIMEOUT_MS;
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

    const sql = postgres(this.databaseUrl, {
      max: 1,
      connect_timeout: this.connectTimeoutSeconds,
      idle_timeout: 0,
      max_lifetime: null,
      connection: {
        application_name: 'minepanel-process-ownership',
        statement_timeout: this.queryTimeoutMs,
      },
      onnotice: () => {},
      onclose: () => this.handleConnectionClosed(),
    });

    this.sql = sql;
    this.pinnedConnectionClosed = false;

    try {
      const reserved = await sql.reserve();
      this.reserved = reserved;

      const rows = await reserved<{ acquired: boolean }[]>`
        SELECT pg_try_advisory_lock(${PROCESS_OWNERSHIP_LOCK_KEY}) AS acquired
      `;
      const acquired = rows[0]?.acquired;

      if (acquired === true) {
        this.grantedEpoch += 1;
        this.ownershipState = 'owned';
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
      const code = error instanceof postgres.PostgresError ? error.code : 'unknown';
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
   * and closes the pinned ownership connection.
   */
  async teardown(drain?: () => Promise<void> | void): Promise<ProcessOwnershipTeardownResult> {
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

  private handleConnectionClosed(): void {
    this.pinnedConnectionClosed = true;
    if (this.ownershipState !== 'owned') return;

    this.ownershipState = 'lost';
    this.logger.error(
      'Process ownership lost: pinned advisory lock 7334 connection closed',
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
    const reserved = this.reserved;
    const sql = this.sql;
    this.reserved = undefined;
    this.sql = undefined;

    if (reserved !== undefined && !this.pinnedConnectionClosed) {
      if (this.ownershipState === 'shutting-down') {
        try {
          const rows = await reserved<{ released: boolean }[]>`
            SELECT pg_advisory_unlock(${PROCESS_OWNERSHIP_LOCK_KEY}) AS released
          `;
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
        reserved.release();
      } catch {
        this.logger.warn('Process ownership pinned connection release failed', 'ProcessOwnership');
      }
    }

    if (sql !== undefined) {
      try {
        await sql.end({ timeout: 2 });
      } catch {
        this.logger.warn('Process ownership pinned connection close failed', 'ProcessOwnership');
      }
    }

    if (this.ownershipState === 'shutting-down' || this.ownershipState === 'lost') {
      this.ownershipState = 'released';
    }
  }
}
