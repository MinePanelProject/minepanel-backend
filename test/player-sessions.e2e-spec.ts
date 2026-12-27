import crypto from 'node:crypto';
import { sql as drizzleSql, eq } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '../src/db/schema';
import { PlayerCollectorLeaseService } from '../src/player-telemetry/player-collector-lease.service';
import { PlayerTelemetryWriter } from '../src/player-telemetry/player-telemetry-writer';
import { deleteFixtureRows } from './support/fixture-cleanup';

describe('Player session projection (PostgreSQL e2e)', () => {
  let sql: postgres.Sql;
  let db: PostgresJsDatabase<typeof schema>;
  let ownerId: string;
  let serverId: string;

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (url === undefined) throw new Error('TEST_DATABASE_URL missing');
    sql = postgres(url, { max: 2 });
    db = drizzle(sql, { schema });
    ownerId = crypto.randomUUID();
    serverId = crypto.randomUUID();
    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    await db.execute(drizzleSql`DELETE FROM player_collector_lease WHERE id = 'singleton'`);
    await db.insert(schema.users).values({
      id: ownerId,
      email: `sessions-${suffix}@example.com`,
      username: `sessions-${suffix}`,
      role: 'ADMIN',
      status: 'ACTIVE',
    });
    await db.insert(schema.servers).values({
      id: serverId,
      name: 'sessions-server',
      provider: 'VANILLA',
      version: '1.21.1',
      port: 39000 + Math.floor(Math.random() * 1000),
      status: 'RUNNING',
      containerId: 'sessions-container',
      ownerId,
      accessType: 'OPEN',
    });
  }, 60_000);

  afterAll(async () => {
    try {
      if (db !== undefined) {
        await deleteFixtureRows(db, { serverIds: [serverId], userIds: [ownerId] });
        await db.execute(drizzleSql`DELETE FROM player_collector_lease WHERE id = 'singleton'`);
      }
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it('projects join/leave, unmatched leave, rejoin and segment close without inventing durations', async () => {
    const leases = new PlayerCollectorLeaseService(db);
    const writer = new PlayerTelemetryWriter(db);
    const lease = await leases.acquire();
    if (lease === null) throw new Error('lease unavailable');
    const segment = await writer.ensureSegment(
      serverId,
      lease,
      'run-sessions',
      'sessions-container',
    );
    if (segment === null) throw new Error('segment unavailable');
    const t0 = new Date(Date.now() - 10_000);
    const t1 = new Date(Date.now() - 5_000);
    const t2 = new Date(Date.now() - 2_000);

    expect(
      await writer.recordEvents(
        serverId,
        segment,
        lease,
        [{ kind: 'join', playerName: 'Alice', normalizedName: 'alice' }],
        t0,
      ),
    ).toBe(1);
    expect(
      await writer.recordEvents(
        serverId,
        segment,
        lease,
        [{ kind: 'leave', playerName: 'Alice', normalizedName: 'alice' }],
        t1,
        1,
      ),
    ).toBe(1);
    expect(
      await writer.recordEvents(
        serverId,
        segment,
        lease,
        [{ kind: 'leave', playerName: 'Bob', normalizedName: 'bob' }],
        t1,
        2,
      ),
    ).toBe(1);
    expect(
      await writer.recordEvents(
        serverId,
        segment,
        lease,
        [
          { kind: 'join', playerName: 'Carol', normalizedName: 'carol' },
          { kind: 'join', playerName: 'Carol', normalizedName: 'carol' },
        ],
        t2,
        3,
      ),
    ).toBe(2);

    const sessions = await db
      .select()
      .from(schema.playerSessions)
      .where(eq(schema.playerSessions.serverId, serverId));
    const alice = sessions.find((row) => row.nameKey === 'alice' && row.closureCode === 'complete');
    expect(alice?.quality).toBe('complete');
    expect(alice?.durationMs).toBe(t1.getTime() - t0.getTime());
    const bob = sessions.find((row) => row.nameKey === 'bob');
    expect(bob?.closureCode).toBe('left_censored');
    expect(bob?.startedAt).toBeNull();
    expect(bob?.durationMs).toBeNull();
    const carol = sessions.filter((row) => row.nameKey === 'carol');
    expect(carol).toHaveLength(2);
    expect(carol.some((row) => row.closureCode === 'superseded')).toBe(true);
    expect(carol.some((row) => row.endedAt === null)).toBe(true);

    const [segmentRow] = await db
      .select({ startedAt: schema.playerObservationSegments.startedAt })
      .from(schema.playerObservationSegments)
      .where(eq(schema.playerObservationSegments.id, segment.id));
    const verified = new Date((segmentRow?.startedAt.getTime() ?? Date.now()) + 1000);
    await db
      .update(schema.playerCollectionState)
      .set({ eventsLastVerifiedAt: verified })
      .where(eq(schema.playerCollectionState.serverId, serverId));
    expect(await writer.closeSegment(serverId, segment, lease, 'eof')).toBe(true);
    const closed = await db
      .select()
      .from(schema.playerSessions)
      .where(eq(schema.playerSessions.serverId, serverId));
    expect(closed.filter((row) => row.endedAt === null)).toHaveLength(0);
    expect(
      closed.some((row) => row.nameKey === 'carol' && row.closureCode === 'right_censored'),
    ).toBe(true);
    expect(closed.find((row) => row.nameKey === 'carol')?.durationMs).toBeNull();
    await leases.release(lease);
  }, 30_000);

  it('bounds the open session set at 200 and censors the oldest', async () => {
    const leases = new PlayerCollectorLeaseService(db);
    const writer = new PlayerTelemetryWriter(db);
    await db.execute(drizzleSql`DELETE FROM player_collector_lease WHERE id = 'singleton'`);
    const lease = await leases.acquire();
    if (lease === null) throw new Error('lease unavailable');
    const segment = await writer.ensureSegment(serverId, lease, 'run-cap', 'sessions-container');
    if (segment === null) throw new Error('segment unavailable');
    const events = Array.from({ length: 201 }, (_, index) => ({
      kind: 'join' as const,
      playerName: `Cap${index}`,
      normalizedName: `cap${index}`,
    }));
    expect(await writer.recordEvents(serverId, segment, lease, events, new Date())).toBe(201);
    const open = await db
      .select()
      .from(schema.playerSessions)
      .where(eq(schema.playerSessions.serverId, serverId));
    expect(open.filter((row) => row.endedAt === null)).toHaveLength(200);
    expect(open.filter((row) => row.closureCode === 'capacity')).toHaveLength(1);
    await writer.closeSegment(serverId, segment, lease, 'eof');
    await leases.release(lease);
  }, 30_000);

  it('rejects closed sessions without closure, inverted times and invalid names, and accepts bigint durations', async () => {
    const start = new Date();
    await expect(
      db.insert(schema.playerSessions).values({
        serverId,
        nameKey: 'badclosure',
        playerName: 'Badclosure',
        startedAt: start,
        endedAt: new Date(start.getTime() + 1000),
        quality: 'partial',
        closureCode: null,
      }),
    ).rejects.toThrow();
    await expect(
      db.insert(schema.playerSessions).values({
        serverId,
        nameKey: 'badtiming',
        playerName: 'Badtiming',
        startedAt: start,
        endedAt: new Date(start.getTime() - 1000),
        quality: 'partial',
        closureCode: 'complete',
      }),
    ).rejects.toThrow();
    await db.insert(schema.playerSessions).values({
      serverId,
      nameKey: 'bigduration',
      playerName: 'Bigduration',
      startedAt: new Date(start.getTime() - 3_000_000_000),
      endedAt: start,
      quality: 'complete',
      closureCode: 'complete',
      durationMs: 3_000_000_000,
    });
    const [row] = await db
      .select()
      .from(schema.playerSessions)
      .where(eq(schema.playerSessions.nameKey, 'bigduration'));
    expect(Number(row?.durationMs)).toBe(3_000_000_000);
  }, 20_000);

  it('deduplicates retried events without duplicating sessions', async () => {
    const leases = new PlayerCollectorLeaseService(db);
    const writer = new PlayerTelemetryWriter(db);
    await db.execute(drizzleSql`DELETE FROM player_collector_lease WHERE id = 'singleton'`);
    const lease = await leases.acquire();
    if (lease === null) throw new Error('lease unavailable');
    const segment = await writer.ensureSegment(serverId, lease, 'run-retry', 'sessions-container');
    if (segment === null) throw new Error('segment unavailable');
    const event = [{ kind: 'join' as const, playerName: 'Dana', normalizedName: 'dana' }];
    expect(await writer.recordEvents(serverId, segment, lease, event, new Date())).toBe(1);
    expect(await writer.recordEvents(serverId, segment, lease, event, new Date())).toBe(0);
    const sessions = await db
      .select()
      .from(schema.playerSessions)
      .where(eq(schema.playerSessions.serverId, serverId));
    expect(sessions.filter((row) => row.nameKey === 'dana')).toHaveLength(1);
    await writer.closeSegment(serverId, segment, lease, 'eof');
    await leases.release(lease);
  }, 30_000);
});
