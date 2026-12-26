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
  MINECRAFT_ACCOUNT_LINKING_BOOT_EPOCH,
  MINECRAFT_ACCOUNT_LINKING_BOOT_SNAPSHOT,
  type MinecraftAccountLinkingBootSnapshot,
} from './minecraft-account-linking.config';

const CLEANUP_INTERVAL_MS = 60_000;
const CLEANUP_BATCH_LIMIT = 128;
const CLEANUP_ADVISORY_LOCK_KEY = 7336;

@Injectable()
export class MinecraftAccountLinkingMaintenance implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MinecraftAccountLinkingMaintenance.name);
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    @Inject(MINECRAFT_ACCOUNT_LINKING_BOOT_SNAPSHOT)
    private readonly boot: MinecraftAccountLinkingBootSnapshot,
    @Inject(MINECRAFT_ACCOUNT_LINKING_BOOT_EPOCH) private readonly bootEpoch: bigint,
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

  async cleanupOnce(): Promise<{ attempts: number; stepups: number }> {
    if (!this.boot.enabled) return { attempts: 0, stepups: 0 };
    try {
      return await this.db.transaction(async (tx) => {
        const lockRows = await tx.execute(
          sql`SELECT pg_try_advisory_xact_lock(${CLEANUP_ADVISORY_LOCK_KEY}) AS locked`,
        );
        const first = Array.isArray(lockRows) ? lockRows[0] : undefined;
        const locked =
          first !== null &&
          typeof first === 'object' &&
          (first as { locked?: unknown }).locked === true;
        if (!locked) return { attempts: 0, stepups: 0 };
        const attempts = await tx.execute(sql`
          DELETE FROM minecraft_link_attempts
           WHERE ctid IN (
             SELECT ctid FROM minecraft_link_attempts
              WHERE expires_at <= now() OR boot_epoch <> ${this.bootEpoch}
              ORDER BY expires_at
              LIMIT ${CLEANUP_BATCH_LIMIT}
           )
          RETURNING user_id
        `);
        const stepups = await tx.execute(sql`
          DELETE FROM minecraft_link_stepups
           WHERE ctid IN (
             SELECT ctid FROM minecraft_link_stepups
              WHERE expires_at <= now() OR boot_epoch <> ${this.bootEpoch}
              ORDER BY expires_at
              LIMIT ${CLEANUP_BATCH_LIMIT}
           )
          RETURNING user_id
        `);
        const counts = {
          attempts: Array.isArray(attempts) ? attempts.length : 0,
          stepups: Array.isArray(stepups) ? stepups.length : 0,
        };
        if (counts.attempts > 0 || counts.stepups > 0) {
          this.logger.log(
            JSON.stringify({
              event: 'minecraft_link.cleanup',
              attempts: counts.attempts,
              stepups: counts.stepups,
            }),
          );
        }
        return counts;
      });
    } catch {
      this.logger.warn(
        JSON.stringify({ event: 'minecraft_link.cleanup_skipped', reason: 'db_unavailable' }),
      );
      return { attempts: 0, stepups: 0 };
    }
  }
}
