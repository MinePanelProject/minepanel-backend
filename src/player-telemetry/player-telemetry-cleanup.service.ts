import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { playerTelemetryCleanup } from 'src/db/schema';
import { parsePlayerTelemetryFlag } from './player-telemetry.config';
import {
  PLAYER_TELEMETRY_CLEANUP_BATCH,
  PLAYER_TELEMETRY_CLEANUP_INTERVAL_MS,
  PLAYER_TELEMETRY_CLEANUP_LAG_MS,
  PLAYER_TELEMETRY_CLEANUP_LEASE_MS,
  PLAYER_TELEMETRY_CLEANUP_MAX_BATCHES,
  playerTelemetryRetentionCutoff,
} from './player-telemetry-retention';

type CleanupLease = Readonly<{ ownerId: string; generation: number }>;
export type CleanupResult = Readonly<{
  ran: boolean;
  deletedEvents: number;
  deletedSegments: number;
  oldestExpiredAt: Date | null;
  lagging: boolean;
}>;

@Injectable()
export class PlayerTelemetryCleanupService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PlayerTelemetryCleanupService.name);
  private readonly ownerId = randomUUID();
  private timer: NodeJS.Timeout | null = null;
  private lease: CleanupLease | null = null;
  private running = false;

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly configService: ConfigService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const enabled = parsePlayerTelemetryFlag(
      this.configService.get<string>('SERVER_PLAYER_TELEMETRY_ENABLED'),
    ).enabled;
    const shouldRun = enabled || (await this.hasData());
    if (!shouldRun) return;
    this.timer = setInterval(() => void this.runOnce(), PLAYER_TELEMETRY_CLEANUP_INTERVAL_MS);
    this.timer.unref();
    setImmediate(() => void this.runOnce());
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    if (this.lease !== null) {
      await this.release(this.lease).catch(() => undefined);
      this.lease = null;
    }
  }

  async hasData(): Promise<boolean> {
    const rows = await this.db.execute(sql`
      SELECT EXISTS (
        SELECT 1 FROM player_events LIMIT 1
      ) OR EXISTS (
        SELECT 1 FROM player_observation_segments LIMIT 1
      ) AS present
    `);
    // SAFETY: the query returns exactly one row with a boolean `present` column.
    const first = rows[0] as { present?: boolean } | undefined;
    return first?.present === true;
  }

  async runOnce(now = Date.now()): Promise<CleanupResult> {
    if (this.running) {
      return {
        ran: false,
        deletedEvents: 0,
        deletedSegments: 0,
        oldestExpiredAt: null,
        lagging: false,
      };
    }
    this.running = true;
    const lease = await this.acquire(now).catch(() => null);
    if (lease === null) {
      this.running = false;
      return {
        ran: false,
        deletedEvents: 0,
        deletedSegments: 0,
        oldestExpiredAt: null,
        lagging: false,
      };
    }
    this.lease = lease;
    const cutoff = playerTelemetryRetentionCutoff(now);
    let deletedEvents = 0;
    let deletedSegments = 0;
    try {
      await this.closeStaleOpenSegments(cutoff);
      for (let batch = 0; batch < PLAYER_TELEMETRY_CLEANUP_MAX_BATCHES; batch += 1) {
        if (!(await this.isCurrent(lease, now))) break;
        const events = await this.deleteEventsBatch(cutoff);
        const segments = await this.deleteSegmentsBatch(cutoff);
        deletedEvents += events.count;
        deletedSegments += segments.count;
        if (events.count > 0) await this.advanceRetainedFrom(events.serverIds, cutoff);
        if (events.count === 0 && segments.count === 0) break;
        await this.renew(lease, now);
      }
      const oldestExpiredAt = await this.oldestExpired(cutoff);
      const lagging =
        oldestExpiredAt !== null &&
        now - oldestExpiredAt.getTime() > PLAYER_TELEMETRY_CLEANUP_LAG_MS;
      if (lagging) {
        this.logger.warn('player telemetry cleanup lag exceeds 24h');
      }
      await this.finish(lease, oldestExpiredAt, deletedEvents, deletedSegments, now);
      return { ran: true, deletedEvents, deletedSegments, oldestExpiredAt, lagging };
    } catch {
      this.logger.warn('player telemetry cleanup pass failed');
      return { ran: false, deletedEvents, deletedSegments, oldestExpiredAt: null, lagging: false };
    } finally {
      await this.release(lease).catch(() => undefined);
      this.lease = null;
      this.running = false;
    }
  }

  private async acquire(now: number): Promise<CleanupLease | null> {
    const expiresAt = new Date(now + PLAYER_TELEMETRY_CLEANUP_LEASE_MS);
    return this.db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(playerTelemetryCleanup)
        .where(eq(playerTelemetryCleanup.id, 'singleton'))
        .for('update');
      if (existing === undefined) {
        const [created] = await tx
          .insert(playerTelemetryCleanup)
          .values({
            id: 'singleton',
            ownerId: this.ownerId,
            generation: 1,
            leaseExpiresAt: expiresAt,
            lastStartedAt: new Date(now),
          })
          .returning();
        return { ownerId: created.ownerId, generation: created.generation };
      }
      if (existing.leaseExpiresAt.getTime() > now && existing.ownerId !== this.ownerId) return null;
      const [updated] = await tx
        .update(playerTelemetryCleanup)
        .set({
          ownerId: this.ownerId,
          generation: existing.generation + 1,
          leaseExpiresAt: expiresAt,
          lastStartedAt: new Date(now),
          updatedAt: new Date(now),
        })
        .where(eq(playerTelemetryCleanup.id, 'singleton'))
        .returning();
      return { ownerId: updated.ownerId, generation: updated.generation };
    });
  }

  private async isCurrent(lease: CleanupLease, now: number): Promise<boolean> {
    const [row] = await this.db
      .select({
        ownerId: playerTelemetryCleanup.ownerId,
        generation: playerTelemetryCleanup.generation,
        leaseExpiresAt: playerTelemetryCleanup.leaseExpiresAt,
      })
      .from(playerTelemetryCleanup)
      .where(eq(playerTelemetryCleanup.id, 'singleton'))
      .limit(1);
    return (
      row !== undefined &&
      row.ownerId === lease.ownerId &&
      row.generation === lease.generation &&
      row.leaseExpiresAt.getTime() > now
    );
  }

  private async renew(lease: CleanupLease, now: number): Promise<void> {
    await this.db
      .update(playerTelemetryCleanup)
      .set({ leaseExpiresAt: new Date(now + PLAYER_TELEMETRY_CLEANUP_LEASE_MS) })
      .where(
        and(
          eq(playerTelemetryCleanup.id, 'singleton'),
          eq(playerTelemetryCleanup.ownerId, lease.ownerId),
          eq(playerTelemetryCleanup.generation, lease.generation),
        ),
      );
  }

  private async release(lease: CleanupLease): Promise<void> {
    await this.db
      .update(playerTelemetryCleanup)
      .set({ leaseExpiresAt: new Date(Date.now()) })
      .where(
        and(
          eq(playerTelemetryCleanup.id, 'singleton'),
          eq(playerTelemetryCleanup.ownerId, lease.ownerId),
          eq(playerTelemetryCleanup.generation, lease.generation),
        ),
      );
  }

  private async closeStaleOpenSegments(cutoff: Date): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '500ms'`);
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await tx.execute(sql`
        UPDATE player_observation_segments
        SET ended_at = started_at, end_reason = 'retention'
        WHERE id IN (
          SELECT id FROM player_observation_segments
          WHERE ended_at IS NULL AND started_at < ${cutoff.toISOString()}
          ORDER BY started_at, id
          LIMIT ${PLAYER_TELEMETRY_CLEANUP_BATCH}
        )
      `);
      await tx.execute(sql`
        UPDATE player_collection_state s
        SET current_segment_id = NULL,
            current_run_identity = NULL,
            collector_session_id = NULL,
            events_state = 'unavailable',
            retained_from = GREATEST(COALESCE(s.retained_from, ${cutoff.toISOString()}), ${cutoff.toISOString()}),
            updated_at = now()
        WHERE s.current_segment_id IN (
          SELECT id FROM player_observation_segments
          WHERE ended_at IS NOT NULL AND ended_at < ${cutoff.toISOString()}
        )
      `);
    });
  }

  private async deleteEventsBatch(cutoff: Date): Promise<{ count: number; serverIds: string[] }> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '500ms'`);
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      const rows = await tx.execute(sql`
        DELETE FROM player_events
        WHERE id IN (
          SELECT id FROM player_events
          WHERE observed_at < ${cutoff.toISOString()}
          ORDER BY observed_at, id
          LIMIT ${PLAYER_TELEMETRY_CLEANUP_BATCH}
        )
        RETURNING server_id
      `);
      const serverIds = rows.map((row) => String(row.server_id));
      return { count: rows.length, serverIds };
    });
  }

  private async deleteSegmentsBatch(cutoff: Date): Promise<{ count: number; serverIds: string[] }> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '500ms'`);
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      const rows = await tx.execute(sql`
        DELETE FROM player_observation_segments
        WHERE id IN (
          SELECT id FROM player_observation_segments
          WHERE ended_at IS NOT NULL AND ended_at < ${cutoff.toISOString()}
          ORDER BY ended_at, id
          LIMIT ${PLAYER_TELEMETRY_CLEANUP_BATCH}
        )
        RETURNING server_id
      `);
      return { count: rows.length, serverIds: rows.map((row) => String(row.server_id)) };
    });
  }

  private async advanceRetainedFrom(serverIds: readonly string[], cutoff: Date): Promise<void> {
    if (serverIds.length === 0) return;
    const unique = [...new Set(serverIds)];
    await this.db.execute(sql`
      UPDATE player_collection_state
      SET retained_from = GREATEST(COALESCE(retained_from, ${cutoff.toISOString()}), ${cutoff.toISOString()}),
          updated_at = now()
      WHERE server_id IN (${sql.join(
        unique.map((serverId) => sql`${serverId}`),
        sql`, `,
      )})
    `);
  }

  private async oldestExpired(cutoff: Date): Promise<Date | null> {
    const rows = await this.db.execute(sql`
      SELECT min(value) AS oldest FROM (
        SELECT min(observed_at) AS value FROM player_events WHERE observed_at < ${cutoff.toISOString()}
        UNION ALL
        SELECT min(ended_at) AS value FROM player_observation_segments
          WHERE ended_at IS NOT NULL AND ended_at < ${cutoff.toISOString()}
      ) expired
    `);
    const value = rows[0]?.oldest;
    return value instanceof Date
      ? value
      : value === null || value === undefined
        ? null
        : new Date(String(value));
  }

  private async finish(
    lease: CleanupLease,
    oldestExpiredAt: Date | null,
    deletedEvents: number,
    deletedSegments: number,
    now: number,
  ): Promise<void> {
    await this.db
      .update(playerTelemetryCleanup)
      .set({
        lastFinishedAt: new Date(now),
        oldestExpiredAt,
        lastDeletedEvents: deletedEvents,
        lastDeletedSegments: deletedSegments,
      })
      .where(
        and(
          eq(playerTelemetryCleanup.id, 'singleton'),
          eq(playerTelemetryCleanup.ownerId, lease.ownerId),
          eq(playerTelemetryCleanup.generation, lease.generation),
        ),
      );
  }
}
