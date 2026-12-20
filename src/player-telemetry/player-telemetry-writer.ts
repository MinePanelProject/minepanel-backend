import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import {
  playerCollectionState,
  playerCollectorLease,
  playerEvents,
  playerObservationSegments,
  servers,
} from 'src/db/schema';
import type { CollectorLease } from './player-collector-lease.service';
import type { ParsedPlayerLogEvent } from './player-log-parser';

export const PLAYER_TELEMETRY_PROFILE = 'vanilla-java-1.21.1-list-logs';

export type PlayerSegment = Readonly<{
  id: string;
  sequence: number;
  runIdentity: string;
}>;

@Injectable()
export class PlayerTelemetryWriter {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async recordSample(
    serverId: string,
    lease: CollectorLease,
    count: number,
    observedAt: Date,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await this.lockEligibleServer(tx, serverId, lease))) return false;
      await tx
        .insert(playerCollectionState)
        .values({
          serverId,
          onlineState: 'fresh',
          onlineCount: count,
          onlineObservedAt: observedAt,
          eventsState: 'starting',
          lastEventSequence: 0,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: playerCollectionState.serverId,
          set: {
            onlineState: 'fresh',
            onlineCount: count,
            onlineObservedAt: observedAt,
            generation: sql`${playerCollectionState.generation} + 1`,
            updatedAt: new Date(),
          },
        });
      return true;
    });
  }

  async ensureSegment(
    serverId: string,
    lease: CollectorLease,
    runIdentity: string,
  ): Promise<PlayerSegment | null> {
    return this.db.transaction(async (tx) => {
      if (!(await this.lockEligibleServer(tx, serverId, lease))) return null;
      const [state] = await tx
        .select()
        .from(playerCollectionState)
        .where(eq(playerCollectionState.serverId, serverId))
        .for('update');
      if (state?.currentSegmentId && state.currentRunIdentity === runIdentity) {
        const [existing] = await tx
          .select()
          .from(playerObservationSegments)
          .where(eq(playerObservationSegments.id, state.currentSegmentId))
          .limit(1);
        if (existing !== undefined && existing.endedAt === null) {
          return { id: existing.id, sequence: existing.sequence, runIdentity };
        }
      }
      const now = new Date();
      const [max] = await tx
        .select({ value: sql<number>`coalesce(max(${playerObservationSegments.sequence}), 0)` })
        .from(playerObservationSegments)
        .where(eq(playerObservationSegments.serverId, serverId));
      const sequence = Number(max?.value ?? 0) + 1;
      const [segment] = await tx
        .insert(playerObservationSegments)
        .values({
          serverId,
          sequence,
          startedAt: now,
          parserProfile: PLAYER_TELEMETRY_PROFILE,
          runIdentity,
          lastVerifiedAt: now,
        })
        .returning();
      await tx
        .insert(playerCollectionState)
        .values({
          serverId,
          generation: 1,
          eventsState: 'observing',
          eventsCoverageSince: now,
          eventsLastVerifiedAt: now,
          currentSegmentId: segment.id,
          currentRunIdentity: runIdentity,
          lastEventSequence: 0,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: playerCollectionState.serverId,
          set: {
            generation: sql`${playerCollectionState.generation} + 1`,
            eventsState: 'observing',
            eventsCoverageSince: now,
            eventsLastVerifiedAt: now,
            currentSegmentId: segment.id,
            currentRunIdentity: runIdentity,
            updatedAt: now,
          },
        });
      return { id: segment.id, sequence: segment.sequence, runIdentity };
    });
  }

  async recordEvents(
    serverId: string,
    segment: PlayerSegment,
    lease: CollectorLease,
    events: readonly ParsedPlayerLogEvent[],
    observedAt: Date,
    baseOrdinal = 0,
  ): Promise<number> {
    if (events.length === 0) return 0;
    return this.db.transaction(async (tx) => {
      if (!(await this.lockEligibleServer(tx, serverId, lease))) return -1;
      const [state] = await tx
        .select()
        .from(playerCollectionState)
        .where(eq(playerCollectionState.serverId, serverId))
        .for('update');
      if (
        state === undefined ||
        state.currentSegmentId !== segment.id ||
        state.currentRunIdentity !== segment.runIdentity
      ) {
        return -1;
      }
      let lastSequence = state.lastEventSequence;
      let inserted = 0;
      for (const [ordinal, event] of events.entries()) {
        const inputOrdinal = baseOrdinal + ordinal;
        const seq = lastSequence + ordinal + 1;
        const rows = await tx
          .insert(playerEvents)
          .values({
            serverId,
            seq,
            segmentId: segment.id,
            inputOrdinal,
            kind: event.kind,
            playerName: event.playerName,
            normalizedName: event.normalizedName,
            observedAt,
          })
          .onConflictDoNothing()
          .returning({ seq: playerEvents.seq });
        if (rows.length > 0) {
          inserted += 1;
          lastSequence = Math.max(lastSequence, seq);
        }
      }
      await tx
        .update(playerCollectionState)
        .set({
          lastEventSequence: lastSequence,
          eventsState: 'observing',
          eventsLastVerifiedAt: observedAt,
          generation: sql`${playerCollectionState.generation} + 1`,
          updatedAt: observedAt,
        })
        .where(eq(playerCollectionState.serverId, serverId));
      return inserted;
    });
  }

  async closeSegment(
    serverId: string,
    segment: PlayerSegment,
    lease: CollectorLease,
    reason: string,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await this.lockEligibleServer(tx, serverId, lease, false))) return false;
      const now = new Date();
      await tx
        .update(playerObservationSegments)
        .set({ endedAt: now, endReason: reason })
        .where(
          and(
            eq(playerObservationSegments.id, segment.id),
            eq(playerObservationSegments.serverId, serverId),
            isNull(playerObservationSegments.endedAt),
          ),
        );
      await tx
        .update(playerCollectionState)
        .set({
          currentSegmentId: null,
          currentRunIdentity: null,
          eventsState: 'unavailable',
          eventsLastVerifiedAt: now,
          generation: sql`${playerCollectionState.generation} + 1`,
          updatedAt: now,
        })
        .where(eq(playerCollectionState.serverId, serverId));
      return true;
    });
  }

  async markGap(serverId: string, lease: CollectorLease, _reason: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await this.lockEligibleServer(tx, serverId, lease, false))) return false;
      const now = new Date();
      await tx
        .update(playerCollectionState)
        .set({
          eventsState: 'unavailable',
          eventsLastVerifiedAt: now,
          generation: sql`${playerCollectionState.generation} + 1`,
          updatedAt: now,
        })
        .where(eq(playerCollectionState.serverId, serverId));
      return true;
    });
  }

  private async lockEligibleServer(
    tx: Pick<DrizzleDB, 'select'>,
    serverId: string,
    lease: CollectorLease,
    requireRunning = true,
  ): Promise<boolean> {
    const [server] = await tx
      .select({ id: servers.id, status: servers.status, containerId: servers.containerId })
      .from(servers)
      .where(eq(servers.id, serverId))
      .for('update');
    if (server === undefined || (requireRunning && server.status !== 'RUNNING')) return false;
    if (requireRunning && server.containerId === null) return false;
    const [current] = await tx
      .select({
        ownerId: playerCollectorLease.ownerId,
        generation: playerCollectorLease.generation,
        expiresAt: playerCollectorLease.expiresAt,
      })
      .from(playerCollectorLease)
      .where(eq(playerCollectorLease.id, 'singleton'))
      .limit(1);
    return (
      current !== undefined &&
      current.ownerId === lease.ownerId &&
      current.generation === lease.generation &&
      current.expiresAt.getTime() > Date.now()
    );
  }
}
