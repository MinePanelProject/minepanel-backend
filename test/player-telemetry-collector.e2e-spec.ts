import crypto from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { sql as drizzleSql, eq, inArray } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '../src/db/schema';
import {
  type CollectorLease,
  PlayerCollectorLeaseService,
} from '../src/player-telemetry/player-collector-lease.service';
import { PlayerTelemetryCollectorService } from '../src/player-telemetry/player-telemetry-collector.service';
import type {
  PlayerTelemetryListResult,
  PlayerTelemetryLogOpen,
  PlayerTelemetrySource,
} from '../src/player-telemetry/player-telemetry-source';
import { PlayerTelemetryWriter } from '../src/player-telemetry/player-telemetry-writer';

class FakeSource implements PlayerTelemetrySource {
  listResults: PlayerTelemetryListResult[] = [];
  lineBatches: string[][] = [];
  listCalls = 0;
  openCalls = 0;
  openFail = false;
  readonly streams: Array<{ closed: boolean }> = [];

  async inspectRun(): Promise<{ ok: true; runIdentity: string }> {
    return { ok: true, runIdentity: 'run-1' };
  }

  async sampleList(): Promise<PlayerTelemetryListResult> {
    this.listCalls += 1;
    return this.listResults.shift() ?? { ok: true, count: 0, observedAt: new Date() };
  }

  async openLog(): Promise<PlayerTelemetryLogOpen> {
    this.openCalls += 1;
    if (this.openFail) return { ok: false, reason: 'source_unavailable' };
    const lines = this.lineBatches.shift() ?? [];
    const holder = { closed: false };
    this.streams.push(holder);
    async function* stream(): AsyncGenerator<string> {
      for (const line of lines) yield line;
      while (!holder.closed) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return { ok: true, runIdentity: 'run-1', lines: stream() };
  }
}

const sleep = async (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (check: () => Promise<boolean>, timeoutMs = 2_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(20);
  }
  throw new Error('condition not reached');
};

describe('Player telemetry collector (PostgreSQL e2e, fake source)', () => {
  let sql: postgres.Sql;
  let db: PostgresJsDatabase<typeof schema>;
  let ownerId: string;
  let serverId: string;
  let secondServerId: string;
  let config: ConfigService;

  const collectorFor = (
    source: PlayerTelemetrySource,
    lease: PlayerCollectorLeaseService,
    writer: PlayerTelemetryWriter,
  ): PlayerTelemetryCollectorService =>
    new PlayerTelemetryCollectorService(db, config, lease, writer, source);

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (url === undefined) throw new Error('TEST_DATABASE_URL missing');
    process.env.SERVER_PLAYER_TELEMETRY_ENABLED = 'true';
    sql = postgres(url, { max: 2 });
    db = drizzle(sql, { schema });
    config = new ConfigService({ SERVER_PLAYER_TELEMETRY_ENABLED: 'true' });
    ownerId = crypto.randomUUID();
    serverId = crypto.randomUUID();
    secondServerId = crypto.randomUUID();
    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    await db.execute(drizzleSql`DELETE FROM player_collector_lease WHERE id = 'singleton'`);
    await db.insert(schema.users).values({
      id: ownerId,
      email: `collector-${suffix}@example.com`,
      username: `collector-${suffix}`,
      role: 'ADMIN',
      status: 'ACTIVE',
    });
    await db.insert(schema.servers).values([
      {
        id: serverId,
        name: 'collector-open',
        provider: 'VANILLA',
        version: '1.21.1',
        port: 30000 + Math.floor(Math.random() * 1000),
        status: 'RUNNING',
        containerId: 'container-one',
        ownerId,
        accessType: 'OPEN',
      },
      {
        id: secondServerId,
        name: 'collector-second',
        provider: 'VANILLA',
        version: '1.21.1',
        port: 31000 + Math.floor(Math.random() * 1000),
        status: 'RUNNING',
        containerId: 'container-two',
        ownerId,
        accessType: 'OPEN',
      },
    ]);
  }, 60_000);

  afterAll(async () => {
    if (db !== undefined) {
      await db.delete(schema.servers).where(inArray(schema.servers.id, [serverId, secondServerId]));
      await db.delete(schema.users).where(eq(schema.users.id, ownerId));
      await db.execute(drizzleSql`DELETE FROM player_collector_lease WHERE id = 'singleton'`);
    }
    await sql.end({ timeout: 5 });
  });

  it('samples, opens one segment, writes only parsed events and dedupes a retry', async () => {
    const source = new FakeSource();
    source.listResults.push({ ok: true, count: 2, observedAt: new Date() });
    source.lineBatches.push([
      '[12:00:00] [Server thread/INFO]: Alice joined the game',
      '[12:00:01] [Server thread/INFO]: <Alice> hello',
      '[12:00:02] [Server thread/INFO]: Bob left the game',
      '[12:00:03] [Server thread/INFO]: Alice joined the game extra',
    ]);
    const leaseService = new PlayerCollectorLeaseService(db);
    const writer = new PlayerTelemetryWriter(db);
    const collector = collectorFor(source, leaseService, writer);

    await collector.collectOnce(Date.now());
    await waitFor(async () => {
      const rows = await db
        .select({ id: schema.playerEvents.id })
        .from(schema.playerEvents)
        .where(eq(schema.playerEvents.serverId, serverId));
      return rows.length >= 2;
    });

    const [state] = await db
      .select()
      .from(schema.playerCollectionState)
      .where(eq(schema.playerCollectionState.serverId, serverId));
    expect(state.onlineCount).toBe(2);
    expect(state.eventsState).toBe('observing');
    expect(state.lastEventSequence).toBe(2);
    const [segment] = await db
      .select()
      .from(schema.playerObservationSegments)
      .where(eq(schema.playerObservationSegments.serverId, serverId));
    expect(segment?.runIdentity).toBe('run-1');
    expect(segment?.endedAt).toBeNull();
    const events = await db
      .select()
      .from(schema.playerEvents)
      .where(eq(schema.playerEvents.serverId, serverId))
      .orderBy(schema.playerEvents.seq);
    expect(events.map((event) => [event.kind, event.playerName, event.inputOrdinal])).toEqual([
      ['join', 'Alice', 0],
      ['leave', 'Bob', 1],
    ]);

    const [leaseRow] = await db
      .select()
      .from(schema.playerCollectorLease)
      .where(eq(schema.playerCollectorLease.id, 'singleton'));
    const lease: CollectorLease = {
      ownerId: leaseRow.ownerId,
      bootId: leaseRow.bootId,
      generation: leaseRow.generation,
      expiresAt: leaseRow.expiresAt,
    };
    const retried = await writer.recordEvents(
      serverId,
      { id: segment.id, sequence: segment.sequence, runIdentity: segment.runIdentity ?? 'run-1' },
      lease,
      [
        { kind: 'join', playerName: 'Alice', normalizedName: 'alice' },
        { kind: 'leave', playerName: 'Bob', normalizedName: 'bob' },
      ],
      new Date(),
    );
    expect(retried).toBe(0);
    expect(
      await db
        .select({ id: schema.playerEvents.id })
        .from(schema.playerEvents)
        .where(eq(schema.playerEvents.serverId, serverId)),
    ).toHaveLength(2);

    for (const stream of source.streams) stream.closed = true;
    await waitFor(async () => {
      const [closed] = await db
        .select({ endedAt: schema.playerObservationSegments.endedAt })
        .from(schema.playerObservationSegments)
        .where(eq(schema.playerObservationSegments.serverId, serverId));
      return closed?.endedAt !== null && closed?.endedAt !== undefined;
    });
    await collector.onModuleDestroy();
  }, 20_000);

  it('fences a second lease owner and takes over only after expiry', async () => {
    let now = 1_797_800_000_000;
    const first = new PlayerCollectorLeaseService(db, () => now);
    const second = new PlayerCollectorLeaseService(db, () => now);
    const leaseA = await first.acquire(15_000);
    expect(leaseA).not.toBeNull();
    expect(await second.acquire(15_000)).toBeNull();
    now += 16_000;
    const leaseB = await second.acquire(15_000);
    if (leaseA === null || leaseB === null) throw new Error('lease missing');
    expect(leaseB.generation).toBe(leaseA.generation + 1);
    expect(await first.renew(leaseA)).toBeNull();
    await second.release(leaseB);
  });

  it('does not start the collector or touch the lease when the flag is off', async () => {
    const offConfig = new ConfigService({ SERVER_PLAYER_TELEMETRY_ENABLED: 'false' });
    const source = new FakeSource();
    const writer = new PlayerTelemetryWriter(db);
    const lease = new PlayerCollectorLeaseService(db);
    const collector = new PlayerTelemetryCollectorService(db, offConfig, lease, writer, source);
    await collector.collectOnce(Date.now());
    expect(source.listCalls).toBe(0);
    expect(source.openCalls).toBe(0);
  });

  it('marks a gap when the count source fails and keeps the server visible', async () => {
    const source = new FakeSource();
    source.listResults.push({ ok: false, reason: 'unavailable' });
    source.openFail = true;
    const lease = new PlayerCollectorLeaseService(db);
    const writer = new PlayerTelemetryWriter(db);
    const collector = collectorFor(source, lease, writer);
    await collector.collectOnce(Date.now());
    await waitFor(async () => {
      const [row] = await db
        .select({ state: schema.playerCollectionState.eventsState })
        .from(schema.playerCollectionState)
        .where(eq(schema.playerCollectionState.serverId, serverId));
      return row?.state === 'unavailable';
    });
    for (const stream of source.streams) stream.closed = true;
    await collector.onModuleDestroy();
  }, 20_000);
});
