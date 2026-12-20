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
import type { PlayerEventsState, PlayerOnlineState } from './player-telemetry.config';

export const PLAYER_TELEMETRY_PROFILE = 'vanilla-java-1.21.1-list-logs';

export type PlayerSegment = Readonly<{
  id: string;
  sequence: number;
  runIdentity: string;
  collectorSessionId: string;
  containerId: string;
}>;

const sessionId = (lease: CollectorLease): string =>
  `${lease.ownerId}:${lease.bootId}:${lease.generation}`;

@Injectable()
export class PlayerTelemetryWriter {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async recordSample(
    serverId: string,
    lease: CollectorLease,
    count: number,
    observedAt: Date,
    containerId: string,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await this.lockServer(tx, serverId, lease, true, containerId))) return false;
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

  async recordSampleUnavailable(
    serverId: string,
    lease: CollectorLease,
    containerId: string,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await this.lockServer(tx, serverId, lease, false, containerId))) return false;
      await tx
        .insert(playerCollectionState)
        .values({
          serverId,
          onlineState: 'unavailable',
          eventsState: 'starting',
          lastEventSequence: 0,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: playerCollectionState.serverId,
          set: {
            onlineState: 'unavailable',
            onlineCount: null,
            onlineObservedAt: null,
            generation: sql`${playerCollectionState.generation} + 1`,
            updatedAt: new Date(),
          },
        });
      return true;
    });
  }

  async markEventsUnavailable(
    serverId: string,
    lease: CollectorLease,
    containerId: string,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await this.lockServer(tx, serverId, lease, false, containerId))) return false;
      await tx
        .insert(playerCollectionState)
        .values({
          serverId,
          onlineState: 'starting',
          eventsState: 'unavailable',
          lastEventSequence: 0,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: playerCollectionState.serverId,
          set: {
            eventsState: 'unavailable',
            generation: sql`${playerCollectionState.generation} + 1`,
            updatedAt: new Date(),
          },
        });
      return true;
    });
  }

  async recordEligibility(
    serverId: string,
    lease: CollectorLease,
    onlineState: PlayerOnlineState,
    eventsState: PlayerEventsState,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await this.lockServer(tx, serverId, lease, false))) return false;
      await tx
        .insert(playerCollectionState)
        .values({
          serverId,
          onlineState,
          onlineCount: null,
          onlineObservedAt: null,
          eventsState,
          lastEventSequence: 0,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: playerCollectionState.serverId,
          set: {
            onlineState,
            onlineCount: null,
            onlineObservedAt: null,
            eventsState,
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
    containerId: string,
  ): Promise<PlayerSegment | null> {
    return this.db.transaction(async (tx) => {
      if (!(await this.lockServer(tx, serverId, lease, true, containerId))) return null;
      const [state] = await tx
        .select()
        .from(playerCollectionState)
        .where(eq(playerCollectionState.serverId, serverId))
        .for('update');
      const currentSession = sessionId(lease);
      const now = new Date();
      if (state?.currentSegmentId) {
        const [existing] = await tx
          .select()
          .from(playerObservationSegments)
          .where(eq(playerObservationSegments.id, state.currentSegmentId))
          .limit(1);
        if (
          existing !== undefined &&
          existing.endedAt === null &&
          existing.runIdentity === runIdentity &&
          existing.collectorSessionId === currentSession &&
          existing.containerId === containerId &&
          state.currentRunIdentity === runIdentity &&
          state.collectorSessionId === currentSession
        ) {
          return this.toSegment(existing);
        }
        if (existing !== undefined && existing.endedAt === null) {
          const lastVerified = state.eventsLastVerifiedAt ?? existing.lastVerifiedAt ?? now;
          const endedAt = new Date(
            Math.max(existing.startedAt.getTime(), Math.min(lastVerified.getTime(), now.getTime())),
          );
          await tx
            .update(playerObservationSegments)
            .set({
              endedAt,
              endReason:
                state.collectorSessionId === currentSession ? 'run_changed' : 'collector_restart',
            })
            .where(
              and(
                eq(playerObservationSegments.id, existing.id),
                isNull(playerObservationSegments.endedAt),
              ),
            );
        }
      }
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
          collectorSessionId: currentSession,
          containerId,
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
          collectorSessionId: currentSession,
          lastEventSequence: 0,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: playerCollectionState.serverId,
          set: {
            generation: sql`${playerCollectionState.generation} + 1`,
            eventsState: 'observing',
            eventsCoverageSince: sql`coalesce(${playerCollectionState.eventsCoverageSince}, now())`,
            eventsLastVerifiedAt: now,
            currentSegmentId: segment.id,
            currentRunIdentity: runIdentity,
            collectorSessionId: currentSession,
            updatedAt: now,
          },
        });
      return this.toSegment(segment);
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
      if (!(await this.lockServer(tx, serverId, lease, true, segment.containerId))) return -1;
      const [state] = await tx
        .select()
        .from(playerCollectionState)
        .where(eq(playerCollectionState.serverId, serverId))
        .for('update');
      if (
        state === undefined ||
        state.currentSegmentId !== segment.id ||
        state.currentRunIdentity !== segment.runIdentity ||
        state.collectorSessionId !== segment.collectorSessionId ||
        state.collectorSessionId !== sessionId(lease)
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
      if (!(await this.lockServer(tx, serverId, lease, false))) return false;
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
          collectorSessionId: null,
          eventsState: 'unavailable',
          eventsLastVerifiedAt: now,
          generation: sql`${playerCollectionState.generation} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(playerCollectionState.serverId, serverId),
            eq(playerCollectionState.currentSegmentId, segment.id),
            eq(playerCollectionState.collectorSessionId, segment.collectorSessionId),
          ),
        );
      return true;
    });
  }

  private toSegment(row: typeof playerObservationSegments.$inferSelect): PlayerSegment {
    return {
      id: row.id,
      sequence: row.sequence,
      runIdentity: row.runIdentity ?? '',
      collectorSessionId: row.collectorSessionId ?? '',
      containerId: row.containerId ?? '',
    };
  }

  private async lockServer(
    tx: Pick<DrizzleDB, 'select'>,
    serverId: string,
    lease: CollectorLease,
    requireRunning: boolean,
    expectedContainerId?: string,
  ): Promise<boolean> {
    const [server] = await tx
      .select({ id: servers.id, status: servers.status, containerId: servers.containerId })
      .from(servers)
      .where(eq(servers.id, serverId))
      .for('update');
    if (server === undefined || (requireRunning && server.status !== 'RUNNING')) return false;
    if (requireRunning && server.containerId === null) return false;
    if (expectedContainerId !== undefined && server.containerId !== expectedContainerId)
      return false;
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
