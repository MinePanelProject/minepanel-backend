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
  deletedSessions: number;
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
  private stopping = false;

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly configService: ConfigService,
    private readonly clock: () => number = Date.now,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const enabled = parsePlayerTelemetryFlag(
      this.configService.get<string>('SERVER_PLAYER_TELEMETRY_ENABLED'),
    ).enabled;
    let hasData = false;
    try {
      hasData = await this.hasData();
    } catch {
      this.logger.warn('player telemetry cleanup bootstrap probe failed');
      return;
    }
    const shouldRun = enabled || hasData;
    if (!shouldRun) return;
    this.timer = setInterval(() => void this.runOnce(), PLAYER_TELEMETRY_CLEANUP_INTERVAL_MS);
    this.timer.unref();
    setImmediate(() => void this.runOnce());
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    if (this.timer !== null) clearInterval(this.timer);
    if (this.lease !== null && !this.running) {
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
      ) OR EXISTS (
        SELECT 1 FROM player_sessions LIMIT 1
      ) AS present
    `);
    // SAFETY: the query returns exactly one row with a boolean `present` column.
    const first = rows[0] as { present?: boolean } | undefined;
    return first?.present === true;
  }

  async runOnce(now = this.clock()): Promise<CleanupResult> {
    if (this.running || this.stopping) {
      return {
        ran: false,
        deletedEvents: 0,
        deletedSegments: 0,
        deletedSessions: 0,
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
        deletedSessions: 0,
        oldestExpiredAt: null,
        lagging: false,
      };
    }
    this.lease = lease;
    const cutoff = playerTelemetryRetentionCutoff(now);
    let deletedEvents = 0;
    let deletedSegments = 0;
    let deletedSessions = 0;
    try {
      await this.closeStaleOpenSegments(cutoff, now);
      await this.censorStaleOpenSessions(cutoff, now);
      for (let batch = 0; batch < PLAYER_TELEMETRY_CLEANUP_MAX_BATCHES; batch += 1) {
        if (this.stopping) break;
        if (!(await this.isCurrent(lease))) break;
        const events = await this.deleteEventsBatch(cutoff);
        const segments = await this.deleteSegmentsBatch(cutoff);
        const sessions = await this.deleteSessionsBatch(cutoff);
        deletedEvents += events.count;
        deletedSegments += segments.count;
        deletedSessions += sessions.count;
        if (events.count > 0) await this.advanceRetainedFrom(events.serverIds, cutoff);
        if (events.count === 0 && segments.count === 0 && sessions.count === 0) break;
        if (!(await this.renew(lease))) break;
      }
      const oldestExpiredAt = await this.oldestExpired(cutoff);
      const lagging =
        oldestExpiredAt !== null &&
        now - oldestExpiredAt.getTime() > PLAYER_TELEMETRY_CLEANUP_LAG_MS;
      if (lagging) {
        this.logger.warn('player telemetry cleanup lag exceeds 24h');
      }
      await this.finish(lease, oldestExpiredAt, deletedEvents, deletedSegments, now);
      return {
        ran: true,
        deletedEvents,
        deletedSegments,
        deletedSessions,
        oldestExpiredAt,
        lagging,
      };
    } catch {
      this.logger.warn('player telemetry cleanup pass failed');
      return {
        ran: false,
        deletedEvents,
        deletedSegments,
        deletedSessions,
        oldestExpiredAt: null,
        lagging: false,
      };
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

  private async isCurrent(lease: CleanupLease): Promise<boolean> {
    const now = this.clock();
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

  private async renew(lease: CleanupLease): Promise<boolean> {
    const result = await this.db
      .update(playerTelemetryCleanup)
      .set({ leaseExpiresAt: new Date(this.clock() + PLAYER_TELEMETRY_CLEANUP_LEASE_MS) })
      .where(
        and(
          eq(playerTelemetryCleanup.id, 'singleton'),
          eq(playerTelemetryCleanup.ownerId, lease.ownerId),
          eq(playerTelemetryCleanup.generation, lease.generation),
        ),
      );
    return result.count === 1;
  }

  private async release(lease: CleanupLease): Promise<void> {
    await this.db
      .update(playerTelemetryCleanup)
      .set({ leaseExpiresAt: new Date(this.clock()) })
      .where(
        and(
          eq(playerTelemetryCleanup.id, 'singleton'),
          eq(playerTelemetryCleanup.ownerId, lease.ownerId),
          eq(playerTelemetryCleanup.generation, lease.generation),
        ),
      );
  }

  private async closeStaleOpenSegments(cutoff: Date, now: number): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '500ms'`);
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      const rows = await tx.execute(sql`
        UPDATE player_observation_segments seg
        SET ended_at = COALESCE(seg.last_verified_at, seg.started_at),
            end_reason = 'retention'
        WHERE seg.id IN (
          SELECT seg.id
          FROM player_observation_segments seg
          LEFT JOIN player_collection_state state
            ON state.current_segment_id = seg.id
           AND state.collector_session_id = seg.collector_session_id
          LEFT JOIN player_collector_lease lease ON lease.id = 'singleton'
          WHERE seg.ended_at IS NULL
            AND seg.started_at < ${cutoff.toISOString()}
            AND NOT (
              lease.expires_at > ${new Date(now).toISOString()}
              AND state.current_segment_id IS NOT NULL
            )
          ORDER BY seg.started_at, seg.id
          LIMIT ${PLAYER_TELEMETRY_CLEANUP_BATCH}
        )
        RETURNING seg.id
      `);
      const ids = rows.map((row) => String(row.id));
      if (ids.length === 0) return;
      await tx.execute(sql`
        UPDATE player_collection_state
        SET current_segment_id = NULL,
            current_run_identity = NULL,
            collector_session_id = NULL,
            events_state = 'unavailable',
            updated_at = now()
        WHERE current_segment_id::text IN (${sql.join(
          ids.map((id) => sql`${id}`),
          sql`, `,
        )})
      `);
      await tx.execute(sql`
        UPDATE player_sessions session
        SET ended_at = COALESCE(state.events_last_verified_at, segment.ended_at, ${new Date(now).toISOString()}),
            quality = 'partial',
            closure_code = 'right_censored',
            end_segment_id = session.start_segment_id,
            duration_ms = NULL
        FROM player_observation_segments segment
        LEFT JOIN player_collection_state state
          ON state.current_segment_id::text = segment.id::text
        WHERE session.start_segment_id = segment.id::text
          AND session.ended_at IS NULL
          AND segment.id::text IN (${sql.join(
            ids.map((id) => sql`${id}`),
            sql`, `,
          )})
      `);
    });
  }

  private async censorStaleOpenSessions(cutoff: Date, now: number): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '500ms'`);
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await tx.execute(sql`
        UPDATE player_sessions session
        SET ended_at = COALESCE(state.events_last_verified_at, session.started_at, ${new Date(now).toISOString()}),
            quality = 'partial',
            closure_code = 'right_censored',
            end_segment_id = session.start_segment_id,
            duration_ms = NULL
        FROM player_sessions target
        LEFT JOIN player_collection_state state
          ON state.current_segment_id::text = target.start_segment_id
        LEFT JOIN player_collector_lease lease ON lease.id = 'singleton'
        WHERE target.id = session.id
          AND session.ended_at IS NULL
          AND session.started_at < ${cutoff.toISOString()}
          AND NOT (
            lease.expires_at > ${new Date(now).toISOString()}
            AND state.current_segment_id IS NOT NULL
          )
      `);
    });
  }

  private async deleteSessionsBatch(cutoff: Date): Promise<{ count: number }> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '500ms'`);
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      const rows = await tx.execute(sql`
        DELETE FROM player_sessions
        WHERE id IN (
          SELECT id FROM player_sessions
          WHERE ended_at IS NOT NULL AND ended_at < ${cutoff.toISOString()}
          ORDER BY ended_at, id
          LIMIT ${PLAYER_TELEMETRY_CLEANUP_BATCH}
        )
        RETURNING id
      `);
      return { count: rows.length };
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
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '500ms'`);
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await tx.execute(sql`
        UPDATE player_collection_state
        SET retained_from = GREATEST(COALESCE(retained_from, ${cutoff.toISOString()}), ${cutoff.toISOString()}),
            updated_at = now()
        WHERE server_id IN (${sql.join(
          unique.map((serverId) => sql`${serverId}`),
          sql`, `,
        )})
      `);
    });
  }

  private async oldestExpired(cutoff: Date): Promise<Date | null> {
    const rows = await this.db.execute(sql`
      SELECT min(value) AS oldest FROM (
        SELECT min(observed_at) AS value FROM player_events WHERE observed_at < ${cutoff.toISOString()}
        UNION ALL
        SELECT min(ended_at) AS value FROM player_observation_segments
          WHERE ended_at IS NOT NULL AND ended_at < ${cutoff.toISOString()}
        UNION ALL
        SELECT min(ended_at) AS value FROM player_sessions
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
