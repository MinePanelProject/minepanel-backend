/* eslint-disable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import {
  OFFLINE_PLAYER_LINKING_BOOT_EPOCH,
  OFFLINE_PLAYER_LINKING_BOOT_SNAPSHOT,
  type OfflinePlayerLinkingBootSnapshot,
} from './offline-player-linking.config';

const CLEANUP_INTERVAL_MS = 60_000;
const CLEANUP_BATCH_LIMIT = 128;
const CLEANUP_ADVISORY_LOCK_KEY = 7337;

@Injectable()
export class OfflinePlayerLinkingMaintenance implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(OfflinePlayerLinkingMaintenance.name);
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    @Inject(OFFLINE_PLAYER_LINKING_BOOT_SNAPSHOT)
    private readonly boot: OfflinePlayerLinkingBootSnapshot,
    @Inject(OFFLINE_PLAYER_LINKING_BOOT_EPOCH) private readonly bootEpoch: bigint,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.boot.enabled || this.timer !== null) return;
    void this.cleanupOnce();
    this.timer = setInterval(() => {
      void this.cleanupOnce();
    }, CLEANUP_INTERVAL_MS);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async cleanupOnce(): Promise<{ intents: number }> {
    if (!this.boot.enabled) return { intents: 0 };
    try {
      return await this.db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
        const lockRows = await tx.execute(
          sql`SELECT pg_try_advisory_xact_lock(${CLEANUP_ADVISORY_LOCK_KEY}) AS locked`,
        );
        const first = Array.isArray(lockRows) ? lockRows[0] : undefined;
        const locked =
          first !== null &&
          typeof first === 'object' &&
          (first as { locked?: unknown }).locked === true;
        if (!locked) return { intents: 0 };
        const deleted = await tx.execute(sql`
          DELETE FROM offline_player_link_intents
           WHERE ctid IN (
             SELECT ctid FROM offline_player_link_intents
              WHERE expires_at <= now() OR boot_epoch <> ${this.bootEpoch}
              ORDER BY expires_at
              LIMIT ${CLEANUP_BATCH_LIMIT}
           )
          RETURNING user_id
        `);
        const intents = Array.isArray(deleted) ? deleted.length : 0;
        if (intents > 0) {
          this.logger.log(JSON.stringify({ event: 'offline_player_link.cleanup', intents }));
        }
        return { intents };
      });
    } catch {
      this.logger.warn(
        JSON.stringify({ event: 'offline_player_link.cleanup_skipped', reason: 'db_unavailable' }),
      );
      return { intents: 0 };
    }
  }
}
