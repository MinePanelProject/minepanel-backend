import crypto from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { sql as drizzleSql, eq, inArray } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '../src/db/schema';
import { PlayerTelemetryCleanupService } from '../src/player-telemetry/player-telemetry-cleanup.service';
import { PLAYER_TELEMETRY_RETENTION_MS } from '../src/player-telemetry/player-telemetry-retention';
import { deleteFixtureRows } from './support/fixture-cleanup';

describe('Player telemetry retention (PostgreSQL e2e)', () => {
  let sql: postgres.Sql;
  let db: PostgresJsDatabase<typeof schema>;
  let ownerId: string;
  let serverId: string;
  let oldSegmentId: string;
  let boundarySegmentId: string;
  let newSegmentId: string;
  let oldEventId: string;
  let boundaryEventId: string;
  let newEventId: string;
  const now = Date.now();
  const cutoff = new Date(now - PLAYER_TELEMETRY_RETENTION_MS);

  const service = (enabled = false): PlayerTelemetryCleanupService =>
    new PlayerTelemetryCleanupService(
      db,
      new ConfigService({ SERVER_PLAYER_TELEMETRY_ENABLED: enabled ? 'true' : 'false' }),
    );

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (url === undefined) throw new Error('TEST_DATABASE_URL missing');
    sql = postgres(url, { max: 2 });
    db = drizzle(sql, { schema });
    ownerId = crypto.randomUUID();
    serverId = crypto.randomUUID();
    oldSegmentId = crypto.randomUUID();
    boundarySegmentId = crypto.randomUUID();
    newSegmentId = crypto.randomUUID();
    oldEventId = crypto.randomUUID();
    boundaryEventId = crypto.randomUUID();
    newEventId = crypto.randomUUID();
    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    await db.execute(drizzleSql`DELETE FROM player_telemetry_cleanup WHERE id = 'singleton'`);
    await db.insert(schema.users).values({
      id: ownerId,
      email: `retention-${suffix}@example.com`,
      username: `retention-${suffix}`,
      role: 'ADMIN',
      status: 'ACTIVE',
    });
    await db.insert(schema.servers).values({
      id: serverId,
      name: 'retention-server',
      provider: 'VANILLA',
      version: '1.21.1',
      port: 34000 + Math.floor(Math.random() * 1000),
      status: 'STOPPED',
      ownerId,
      accessType: 'OPEN',
    });
    await db.insert(schema.playerObservationSegments).values([
      {
        id: oldSegmentId,
        serverId,
        sequence: 1,
        startedAt: new Date(cutoff.getTime() - 10 * 24 * 3600_000),
        endedAt: new Date(cutoff.getTime() - 1),
        endReason: 'eof',
        parserProfile: 'test',
      },
      {
        id: boundarySegmentId,
        serverId,
        sequence: 2,
        startedAt: new Date(cutoff.getTime() - 3600_000),
        endedAt: new Date(cutoff.getTime() - 1),
        endReason: 'eof',
        parserProfile: 'test',
      },
      {
        id: newSegmentId,
        serverId,
        sequence: 3,
        startedAt: new Date(now - 24 * 3600_000),
        endedAt: new Date(now - 3600_000),
        endReason: 'eof',
        parserProfile: 'test',
      },
    ]);
    await db.insert(schema.playerEvents).values([
      {
        id: oldEventId,
        serverId,
        seq: 1,
        segmentId: oldSegmentId,
        inputOrdinal: 0,
        kind: 'join',
        playerName: 'Old',
        normalizedName: 'old',
        observedAt: new Date(cutoff.getTime() - 1),
      },
      {
        id: boundaryEventId,
        serverId,
        seq: 2,
        segmentId: boundarySegmentId,
        inputOrdinal: 0,
        kind: 'join',
        playerName: 'Boundary',
        normalizedName: 'boundary',
        observedAt: cutoff,
      },
      {
        id: newEventId,
        serverId,
        seq: 3,
        segmentId: newSegmentId,
        inputOrdinal: 0,
        kind: 'join',
        playerName: 'New',
        normalizedName: 'new',
        observedAt: new Date(now - 3600_000),
      },
    ]);
    await db.insert(schema.playerCollectionState).values({
      serverId,
      eventsState: 'notRunning',
      eventsCoverageSince: new Date(now - 40 * 24 * 3600_000),
      lastEventSequence: 3,
    });
  }, 60_000);

  afterAll(async () => {
    try {
      if (db !== undefined) {
        await deleteFixtureRows(db, { serverIds: [serverId], userIds: [ownerId] });
        await db.execute(drizzleSql`DELETE FROM player_telemetry_cleanup WHERE id = 'singleton'`);
      }
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  beforeEach(async () => {
    await db.execute(drizzleSql`DELETE FROM player_telemetry_cleanup WHERE id = 'singleton'`);
  });

  it('deletes strictly old rows, retains the boundary and advances retained-from', async () => {
    const result = await service(false).runOnce(now);
    expect(result.ran).toBe(true);
    expect(result.deletedEvents).toBe(1);
    expect(result.deletedSegments).toBe(2);
    const events = await db
      .select()
      .from(schema.playerEvents)
      .where(eq(schema.playerEvents.serverId, serverId));
    expect(events.map((row) => row.id)).toEqual(
      expect.arrayContaining([boundaryEventId, newEventId]),
    );
    expect(events.some((row) => row.id === oldEventId)).toBe(false);
    const segments = await db
      .select()
      .from(schema.playerObservationSegments)
      .where(eq(schema.playerObservationSegments.serverId, serverId));
    expect(segments.map((row) => row.id)).toEqual(expect.arrayContaining([newSegmentId]));
    const [state] = await db
      .select()
      .from(schema.playerCollectionState)
      .where(eq(schema.playerCollectionState.serverId, serverId));
    expect(state.retainedFrom?.toISOString()).toBe(cutoff.toISOString());
    const [cleanup] = await db
      .select()
      .from(schema.playerTelemetryCleanup)
      .where(eq(schema.playerTelemetryCleanup.id, 'singleton'));
    expect(cleanup.lastDeletedEvents).toBe(1);
    expect(cleanup.lastDeletedSegments).toBe(2);
    const second = await service(false).runOnce(now);
    expect(second.deletedEvents).toBe(0);
  }, 20_000);

  it('leaves an active long segment, state pointer and retained-from untouched', async () => {
    const activeId = crypto.randomUUID();
    await db.execute(drizzleSql`DELETE FROM player_collector_lease WHERE id = 'singleton'`);
    await db.insert(schema.playerCollectorLease).values({
      id: 'singleton',
      ownerId: 'live-collector',
      bootId: 'boot-1',
      generation: 1,
      expiresAt: new Date(now + 3600_000),
      heartbeatAt: new Date(now - 120_000),
    });
    await db.insert(schema.playerObservationSegments).values({
      id: activeId,
      serverId,
      sequence: 5,
      startedAt: new Date(cutoff.getTime() - 10 * 24 * 3600_000),
      lastVerifiedAt: new Date(now - 3600_000),
      collectorSessionId: 'live-session',
      parserProfile: 'test',
    });
    await db.insert(schema.playerEvents).values({
      serverId,
      seq: 5,
      segmentId: activeId,
      inputOrdinal: 0,
      kind: 'join',
      playerName: 'Live',
      normalizedName: 'live',
      observedAt: new Date(now - 3600_000),
    });
    await db.insert(schema.playerSessions).values({
      serverId,
      nameKey: 'liveplayer',
      playerName: 'Liveplayer',
      startedAt: new Date(cutoff.getTime() - 3600_000),
      quality: 'open',
      startSegmentId: activeId,
    });
    await db
      .update(schema.playerCollectionState)
      .set({
        currentSegmentId: activeId,
        currentRunIdentity: 'live-run',
        collectorSessionId: 'live-session',
        eventsState: 'observing',
        retainedFrom: null,
      })
      .where(eq(schema.playerCollectionState.serverId, serverId));
    const result = await service(false).runOnce(now);
    expect(result.ran).toBe(true);
    const [segment] = await db
      .select()
      .from(schema.playerObservationSegments)
      .where(eq(schema.playerObservationSegments.id, activeId));
    expect(segment?.endedAt).toBeNull();
    const [state] = await db
      .select()
      .from(schema.playerCollectionState)
      .where(eq(schema.playerCollectionState.serverId, serverId));
    expect(state.currentSegmentId).toBe(activeId);
    expect(state.eventsState).toBe('observing');
    expect(state.retainedFrom).toBeNull();
    const [activeSession] = await db
      .select()
      .from(schema.playerSessions)
      .where(eq(schema.playerSessions.nameKey, 'liveplayer'));
    expect(activeSession?.endedAt).toBeNull();
    await db.execute(drizzleSql`DELETE FROM player_collector_lease WHERE id = 'singleton'`);
  }, 20_000);

  it('closes an orphan open segment at its last verified time', async () => {
    const orphanId = crypto.randomUUID();
    const verified = new Date(now - 24 * 3600_000);
    await db.insert(schema.playerObservationSegments).values({
      id: orphanId,
      serverId,
      sequence: 6,
      startedAt: new Date(cutoff.getTime() - 24 * 3600_000),
      lastVerifiedAt: verified,
      parserProfile: 'test',
    });
    await service(false).runOnce(now);
    const [segment] = await db
      .select()
      .from(schema.playerObservationSegments)
      .where(eq(schema.playerObservationSegments.id, orphanId));
    expect(segment?.endedAt?.toISOString()).toBe(verified.toISOString());
    expect(segment?.endReason).toBe('retention');
  }, 20_000);

  it('keeps retained-from and rows when event deletion is blocked', async () => {
    const blockedId = crypto.randomUUID();
    await db.insert(schema.playerEvents).values({
      id: blockedId,
      serverId,
      seq: 7,
      segmentId: crypto.randomUUID(),
      inputOrdinal: 0,
      kind: 'join',
      playerName: 'Blocked',
      normalizedName: 'blocked',
      observedAt: new Date(cutoff.getTime() - 3600_000),
    });
    const before = await db
      .select({ retainedFrom: schema.playerCollectionState.retainedFrom })
      .from(schema.playerCollectionState)
      .where(eq(schema.playerCollectionState.serverId, serverId));
    const lockUrl = process.env.TEST_DATABASE_URL;
    if (lockUrl === undefined) throw new Error('TEST_DATABASE_URL missing');
    const lockSql = postgres(lockUrl, { max: 1 });
    await lockSql.unsafe('BEGIN');
    await lockSql.unsafe('LOCK TABLE player_events IN ACCESS EXCLUSIVE MODE');
    try {
      const result = await service(false).runOnce(now);
      expect(result.ran).toBe(false);
    } finally {
      await lockSql.unsafe('ROLLBACK');
      await lockSql.end({ timeout: 5 });
    }
    const [row] = await db
      .select()
      .from(schema.playerEvents)
      .where(eq(schema.playerEvents.id, blockedId));
    expect(row?.id).toBe(blockedId);
    const after = await db
      .select({ retainedFrom: schema.playerCollectionState.retainedFrom })
      .from(schema.playerCollectionState)
      .where(eq(schema.playerCollectionState.serverId, serverId));
    expect(after[0]?.retainedFrom?.toISOString()).toBe(before[0]?.retainedFrom?.toISOString());
  }, 20_000);

  it('deletes closed sessions after retention and censors stale open sessions', async () => {
    const oldClosed = crypto.randomUUID();
    const oldOpen = crypto.randomUUID();
    await db.insert(schema.playerSessions).values([
      {
        id: oldClosed,
        serverId,
        nameKey: 'oldclosed',
        playerName: 'Oldclosed',
        startedAt: new Date(cutoff.getTime() - 3600_000),
        endedAt: new Date(cutoff.getTime() - 1),
        quality: 'complete',
        closureCode: 'complete',
        durationMs: 3600_000,
      },
      {
        id: oldOpen,
        serverId,
        nameKey: 'oldopen',
        playerName: 'Oldopen',
        startedAt: new Date(cutoff.getTime() - 3600_000),
        quality: 'open',
        startSegmentId: crypto.randomUUID(),
      },
    ]);
    const result = await service(false).runOnce(now);
    expect(result.ran).toBe(true);
    expect(result.deletedSessions).toBeGreaterThanOrEqual(1);
    const rows = await db
      .select()
      .from(schema.playerSessions)
      .where(inArray(schema.playerSessions.id, [oldClosed, oldOpen]));
    expect(rows).toHaveLength(0);
  }, 20_000);

  it('serializes concurrent cleanup attempts without double-deleting', async () => {
    const [first, second] = await Promise.all([
      service(false).runOnce(now),
      service(false).runOnce(now),
    ]);
    expect(first.ran || second.ran).toBe(true);
    const rows = await db
      .select({ id: schema.playerEvents.id })
      .from(schema.playerEvents)
      .where(inArray(schema.playerEvents.id, [boundaryEventId, newEventId]));
    expect(rows).toHaveLength(2);
  }, 20_000);

  it('works with the telemetry flag off and clamps a stale open segment', async () => {
    const openId = crypto.randomUUID();
    await db.insert(schema.playerObservationSegments).values({
      id: openId,
      serverId,
      sequence: 4,
      startedAt: new Date(cutoff.getTime() - 3600_000),
      parserProfile: 'test',
    });
    const result = await service(false).runOnce(now);
    expect(result.ran).toBe(true);
    const closed = await db
      .select()
      .from(schema.playerObservationSegments)
      .where(eq(schema.playerObservationSegments.id, openId));
    expect(closed).toHaveLength(0);
  }, 20_000);
});
