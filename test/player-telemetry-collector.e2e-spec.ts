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
import { deleteFixtureRows } from './support/fixture-cleanup';

class FakeSource implements PlayerTelemetrySource {
  listResults: PlayerTelemetryListResult[] = [];
  lineBatches: string[][] = [];
  listCalls = 0;
  openCalls = 0;
  openFail = false;
  unapprovedServerId: string | null = null;
  readonly sampledServerIds: string[] = [];
  sampleDelayMs = 0;
  activeSamples = 0;
  maxActiveSamples = 0;
  readonly streams: Array<{ closed: boolean }> = [];

  async inspectRun(
    serverId: string,
  ): Promise<{ ok: true; runIdentity: string } | { ok: false; reason: 'unsupported' }> {
    if (this.unapprovedServerId === serverId) return { ok: false, reason: 'unsupported' };
    return { ok: true, runIdentity: 'run-1' };
  }

  async sampleList(serverId: string): Promise<PlayerTelemetryListResult> {
    this.listCalls += 1;
    this.sampledServerIds.push(serverId);
    this.activeSamples += 1;
    this.maxActiveSamples = Math.max(this.maxActiveSamples, this.activeSamples);
    if (this.sampleDelayMs > 0)
      await new Promise((resolve) => setTimeout(resolve, this.sampleDelayMs));
    this.activeSamples -= 1;
    return this.listResults.shift() ?? { ok: true, count: 0, observedAt: new Date() };
  }

  async openLog(
    _serverId: string,
    _containerId: string,
    signal: AbortSignal,
  ): Promise<PlayerTelemetryLogOpen> {
    this.openCalls += 1;
    if (this.openFail) return { ok: false, reason: 'source_unavailable' };
    const lines = this.lineBatches.shift() ?? [];
    const holder = { closed: false };
    this.streams.push(holder);
    async function* stream(): AsyncGenerator<string> {
      for (const line of lines) yield line;
      while (!holder.closed && !signal.aborted) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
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
  let extraServerIds: string[] = [];
  let config: ConfigService;
  const containerIdFor = (seed: string): string =>
    crypto.createHash('sha256').update(seed).digest('hex');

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
    extraServerIds = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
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
        port: 30001,
        status: 'RUNNING',
        containerId: containerIdFor('container-one'),
        ownerId,
        accessType: 'OPEN',
      },
      {
        id: secondServerId,
        name: 'collector-second',
        provider: 'VANILLA',
        version: '1.21.1',
        port: 31001,
        status: 'RUNNING',
        containerId: containerIdFor('container-two'),
        ownerId,
        accessType: 'OPEN',
      },
      ...extraServerIds.map((id, index) => ({
        id,
        name: `collector-extra-${index}`,
        provider: 'VANILLA' as const,
        version: '1.21.1',
        port: 32000 + index,
        status: 'RUNNING' as const,
        containerId: containerIdFor(`container-extra-${index}`),
        ownerId,
        accessType: 'OPEN' as const,
      })),
    ]);
  }, 60_000);

  afterAll(async () => {
    try {
      if (db !== undefined) {
        await deleteFixtureRows(db, {
          serverIds: [serverId, secondServerId, ...extraServerIds],
          userIds: [ownerId],
        });
        await db.execute(drizzleSql`DELETE FROM player_collector_lease WHERE id = 'singleton'`);
      }
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  beforeEach(async () => {
    await db.execute(drizzleSql`DELETE FROM player_collector_lease WHERE id = 'singleton'`);
  });

  it('samples, opens one segment, writes only parsed events and dedupes a retry', async () => {
    const source = new FakeSource();
    source.listResults.push({ ok: true, count: 2, observedAt: new Date() });
    source.listResults.push({ ok: true, count: 2, observedAt: new Date() });
    source.lineBatches.push([
      '[12:00:00] [Server thread/INFO]: Alice joined the game',
      '[12:00:01] [Server thread/INFO]: <Alice> hello',
      '[12:00:02] [Server thread/INFO]: Bob left the game',
      '[12:00:03] [Server thread/INFO]: Alice joined the game extra',
    ]);
    source.lineBatches.push([
      '[12:00:00] [Server thread/INFO]: Alice joined the game',
      '[12:00:02] [Server thread/INFO]: Bob left the game',
    ]);
    const leaseService = new PlayerCollectorLeaseService(db);
    const writer = new PlayerTelemetryWriter(db);
    const collector = collectorFor(source, leaseService, writer);
    await db
      .update(schema.servers)
      .set({ status: 'STOPPED' })
      .where(inArray(schema.servers.id, extraServerIds));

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
      {
        id: segment.id,
        sequence: segment.sequence,
        runIdentity: segment.runIdentity ?? 'run-1',
        collectorSessionId: segment.collectorSessionId ?? '',
        containerId: segment.containerId ?? containerIdFor('container-one'),
      },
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
    let now = Date.now();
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

  it('starts a new segment for a new collector session and fences the old session', async () => {
    let now = Date.now();
    const first = new PlayerCollectorLeaseService(db, () => now);
    const second = new PlayerCollectorLeaseService(db, () => now);
    const leaseA = await first.acquire(15_000);
    if (leaseA === null) throw new Error('lease missing');
    const writer = new PlayerTelemetryWriter(db);
    const oldSegment = await writer.ensureSegment(
      serverId,
      leaseA,
      'run-1',
      containerIdFor('container-one'),
    );
    if (oldSegment === null) throw new Error('segment missing');
    const coverageBefore = (
      await db
        .select({ since: schema.playerCollectionState.eventsCoverageSince })
        .from(schema.playerCollectionState)
        .where(eq(schema.playerCollectionState.serverId, serverId))
    )[0]?.since;
    now += 16_000;
    const leaseB = await second.acquire(15_000);
    if (leaseB === null) throw new Error('takeover missing');
    const newSegment = await writer.ensureSegment(
      serverId,
      leaseB,
      'run-1',
      containerIdFor('container-one'),
    );
    if (newSegment === null) throw new Error('new segment missing');
    expect(newSegment.id).not.toBe(oldSegment.id);
    const [closed] = await db
      .select()
      .from(schema.playerObservationSegments)
      .where(eq(schema.playerObservationSegments.id, oldSegment.id));
    expect(closed?.endedAt).not.toBeNull();
    expect(closed?.endReason).toBe('collector_restart');
    const [state] = await db
      .select()
      .from(schema.playerCollectionState)
      .where(eq(schema.playerCollectionState.serverId, serverId));
    expect(state.eventsCoverageSince?.toISOString()).toBe(coverageBefore?.toISOString());
    const staleWrite = await writer.recordEvents(
      serverId,
      oldSegment,
      leaseB,
      [{ kind: 'join', playerName: 'Stale', normalizedName: 'stale' }],
      new Date(),
    );
    expect(staleWrite).toBe(-1);
    await writer.closeSegment(serverId, oldSegment, leaseB, 'stale');
    const [stillCurrent] = await db
      .select({ id: schema.playerCollectionState.currentSegmentId })
      .from(schema.playerCollectionState)
      .where(eq(schema.playerCollectionState.serverId, serverId));
    expect(stillCurrent?.id).toBe(newSegment.id);
    const wrongContainer = await writer.recordEvents(
      serverId,
      { ...newSegment, containerId: 'other-container' },
      leaseB,
      [{ kind: 'join', playerName: 'Wrong', normalizedName: 'wrong' }],
      new Date(),
    );
    expect(wrongContainer).toBe(-1);
    await second.release(leaseB);
    await db.execute(drizzleSql`DELETE FROM player_collector_lease WHERE id = 'singleton'`);
  }, 20_000);

  it('serializes overlapping collectOnce calls and starts one sample', async () => {
    const source = new FakeSource();
    source.sampleDelayMs = 150;
    const lease = new PlayerCollectorLeaseService(db);
    const writer = new PlayerTelemetryWriter(db);
    const collector = collectorFor(source, lease, writer);
    const first = collector.collectOnce(Date.now());
    await sleep(20);
    const second = collector.collectOnce(Date.now());
    await Promise.all([first, second]);
    expect(source.maxActiveSamples).toBe(1);
    for (const stream of source.streams) stream.closed = true;
    await collector.onModuleDestroy();
  }, 20_000);

  it('classifies stopped and unsupported visible rows without touching eligible history', async () => {
    const source = new FakeSource();
    const lease = new PlayerCollectorLeaseService(db);
    const writer = new PlayerTelemetryWriter(db);
    const collector = collectorFor(source, lease, writer);
    await collector.collectOnce(Date.now());
    await db
      .update(schema.servers)
      .set({ status: 'STOPPED' })
      .where(eq(schema.servers.id, secondServerId));
    await collector.collectOnce(Date.now() + 20_000);
    const [stopped] = await db
      .select()
      .from(schema.playerCollectionState)
      .where(eq(schema.playerCollectionState.serverId, secondServerId));
    expect(stopped.onlineState).toBe('notRunning');
    expect(stopped.eventsState).toBe('notRunning');
    await db
      .update(schema.servers)
      .set({ status: 'RUNNING', provider: 'PAPER' })
      .where(eq(schema.servers.id, secondServerId));
    await collector.collectOnce(Date.now() + 40_000);
    const [unsupported] = await db
      .select()
      .from(schema.playerCollectionState)
      .where(eq(schema.playerCollectionState.serverId, secondServerId));
    expect(unsupported.onlineState).toBe('unsupported');
    expect(source.listCalls).toBeGreaterThan(0);
    for (const stream of source.streams) stream.closed = true;
    await collector.onModuleDestroy();
  }, 20_000);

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

  it('marks excess eligible servers capacityLimited', async () => {
    const source = new FakeSource();
    const lease = new PlayerCollectorLeaseService(db);
    const writer = new PlayerTelemetryWriter(db);
    const collector = collectorFor(source, lease, writer);
    await db
      .update(schema.servers)
      .set({ provider: 'VANILLA', status: 'RUNNING' })
      .where(inArray(schema.servers.id, [serverId, secondServerId, ...extraServerIds]));
    await collector.collectOnce(Date.now() + 60_000);
    const states = await db
      .select()
      .from(schema.playerCollectionState)
      .where(
        inArray(schema.playerCollectionState.serverId, [
          serverId,
          secondServerId,
          ...extraServerIds,
        ]),
      );
    expect(states.some((row) => row.onlineState === 'capacityLimited')).toBe(true);
    for (const stream of source.streams) stream.closed = true;
    await collector.onModuleDestroy();
  }, 20_000);

  it('never samples an unapproved image and reuses the freed slot only after approval', async () => {
    const source = new FakeSource();
    source.unapprovedServerId = serverId;
    const lease = new PlayerCollectorLeaseService(db);
    const writer = new PlayerTelemetryWriter(db);
    const collector = collectorFor(source, lease, writer);
    await db
      .update(schema.servers)
      .set({ provider: 'VANILLA', status: 'RUNNING' })
      .where(inArray(schema.servers.id, [serverId, secondServerId, ...extraServerIds]));
    await db
      .update(schema.servers)
      .set({ status: 'STOPPED' })
      .where(eq(schema.servers.id, extraServerIds[2]));
    await collector.collectOnce(Date.now() + 80_000);
    expect(source.sampledServerIds).not.toContain(serverId);
    const [unsupported] = await db
      .select()
      .from(schema.playerCollectionState)
      .where(eq(schema.playerCollectionState.serverId, serverId));
    expect(unsupported.onlineState).toBe('unsupported');
    source.unapprovedServerId = null;
    await collector.collectOnce(Date.now() + 140_000);
    expect(source.sampledServerIds).toContain(serverId);
    const [approved] = await db
      .select()
      .from(schema.playerCollectionState)
      .where(eq(schema.playerCollectionState.serverId, serverId));
    expect(approved.onlineState).not.toBe('unsupported');
    for (const stream of source.streams) stream.closed = true;
    await collector.onModuleDestroy();
  }, 20_000);

  it('does not let a sample failure alter active event coverage', async () => {
    const source = new FakeSource();
    source.listResults.push({ ok: true, count: 1, observedAt: new Date() });
    source.lineBatches.push(['[12:00:00] [Server thread/INFO]: Alice joined the game']);
    await db
      .update(schema.servers)
      .set({ status: 'STOPPED' })
      .where(inArray(schema.servers.id, [secondServerId, ...extraServerIds]));
    await db
      .update(schema.servers)
      .set({ status: 'RUNNING' })
      .where(eq(schema.servers.id, serverId));
    const lease = new PlayerCollectorLeaseService(db);
    const writer = new PlayerTelemetryWriter(db);
    const collector = collectorFor(source, lease, writer);
    const firstNow = Date.now();
    await collector.collectOnce(firstNow);
    await waitFor(async () => {
      const [row] = await db
        .select({ state: schema.playerCollectionState.eventsState })
        .from(schema.playerCollectionState)
        .where(eq(schema.playerCollectionState.serverId, serverId));
      return row?.state === 'observing';
    });
    source.listResults.push({ ok: false, reason: 'unavailable' });
    await collector.collectOnce(firstNow + 31_000);
    const [state] = await db
      .select()
      .from(schema.playerCollectionState)
      .where(eq(schema.playerCollectionState.serverId, serverId));
    expect(state.onlineState).toBe('unavailable');
    expect(state.onlineCount).toBeNull();
    expect(state.eventsState).toBe('observing');
    for (const stream of source.streams) stream.closed = true;
    await collector.onModuleDestroy();
  }, 20_000);

  it('records a first sample failure as unavailable without a prior state row', async () => {
    const source = new FakeSource();
    source.listResults.push({ ok: false, reason: 'unavailable' });
    source.listResults.push({ ok: false, reason: 'unavailable' });
    source.openFail = true;
    await db
      .update(schema.servers)
      .set({ status: 'STOPPED' })
      .where(inArray(schema.servers.id, [secondServerId, ...extraServerIds]));
    await db
      .update(schema.servers)
      .set({ status: 'RUNNING', provider: 'VANILLA' })
      .where(eq(schema.servers.id, serverId));
    const lease = new PlayerCollectorLeaseService(db);
    const writer = new PlayerTelemetryWriter(db);
    const collector = collectorFor(source, lease, writer);
    await db
      .update(schema.servers)
      .set({ status: 'STOPPED' })
      .where(inArray(schema.servers.id, [serverId, ...extraServerIds]));
    await db
      .update(schema.servers)
      .set({ status: 'RUNNING', provider: 'VANILLA' })
      .where(eq(schema.servers.id, secondServerId));
    await db
      .delete(schema.playerCollectionState)
      .where(eq(schema.playerCollectionState.serverId, secondServerId));
    await collector.collectOnce(Date.now());
    const [state] = await db
      .select()
      .from(schema.playerCollectionState)
      .where(eq(schema.playerCollectionState.serverId, secondServerId));
    expect(state.onlineState).toBe('unavailable');
    expect(state.onlineCount).toBeNull();
    expect(state.eventsState).toBe('unavailable');
    await collector.onModuleDestroy();
  }, 20_000);

  it('marks a gap when the count source fails and keeps the server visible', async () => {
    const source = new FakeSource();
    source.listResults.push({ ok: false, reason: 'unavailable' });
    source.openFail = true;
    await db
      .update(schema.servers)
      .set({ status: 'STOPPED' })
      .where(inArray(schema.servers.id, [secondServerId, ...extraServerIds]));
    await db
      .update(schema.servers)
      .set({ status: 'RUNNING', provider: 'VANILLA' })
      .where(eq(schema.servers.id, serverId));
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

  it('settles an ambiguous writer failure as unknown and keeps the existing unavailable fallback', async () => {
    const source = new FakeSource();
    const settled: boolean[] = [];
    source.listResults.push({
      ok: true,
      count: 3,
      observedAt: new Date(),
      completion: {
        settle: (value: boolean): void => {
          settled.push(value);
        },
      },
    });
    await db
      .update(schema.servers)
      .set({ status: 'STOPPED' })
      .where(inArray(schema.servers.id, [secondServerId, ...extraServerIds]));
    await db
      .update(schema.servers)
      .set({ status: 'RUNNING', provider: 'VANILLA' })
      .where(eq(schema.servers.id, serverId));
    const lease = new PlayerCollectorLeaseService(db);
    const writer = new PlayerTelemetryWriter(db);
    const recordSample = jest
      .spyOn(writer, 'recordSample')
      .mockRejectedValueOnce(new Error('commit outcome unknown'));
    const collector = collectorFor(source, lease, writer);

    await collector.collectOnce(Date.now());
    expect(recordSample).toHaveBeenCalledTimes(1);
    // Writer failure is ambiguous: never release capacity on the receipt.
    expect(settled).toEqual([false]);
    const [state] = await db
      .select()
      .from(schema.playerCollectionState)
      .where(eq(schema.playerCollectionState.serverId, serverId));
    expect(state?.onlineState).toBe('unavailable');
    expect(state?.onlineCount).toBeNull();
    await collector.onModuleDestroy();
  }, 20_000);

  it('starts the independent log follower even when sample admission is busy', async () => {
    const source = new FakeSource();
    source.listResults.push({ ok: false, reason: 'admission_busy' });
    source.lineBatches.push(['[12:00:00] [Server thread/INFO]: Alice joined the game']);
    await db
      .update(schema.servers)
      .set({ status: 'STOPPED' })
      .where(inArray(schema.servers.id, [secondServerId, ...extraServerIds]));
    await db
      .update(schema.servers)
      .set({ status: 'RUNNING', provider: 'VANILLA' })
      .where(eq(schema.servers.id, serverId));
    await db
      .delete(schema.playerCollectionState)
      .where(eq(schema.playerCollectionState.serverId, serverId));
    const lease = new PlayerCollectorLeaseService(db);
    const writer = new PlayerTelemetryWriter(db);
    const collector = collectorFor(source, lease, writer);

    await collector.collectOnce(Date.now());
    await waitFor(async () => {
      const [row] = await db
        .select({ state: schema.playerCollectionState.eventsState })
        .from(schema.playerCollectionState)
        .where(eq(schema.playerCollectionState.serverId, serverId));
      return row?.state === 'observing';
    });
    expect(source.sampledServerIds).toContain(serverId);
    expect(source.openCalls).toBe(1);
    const [state] = await db
      .select()
      .from(schema.playerCollectionState)
      .where(eq(schema.playerCollectionState.serverId, serverId));
    // Busy admission skips RCON only: no unavailable/fake-zero sample write.
    expect(state.onlineState).not.toBe('unavailable');
    expect(state.onlineCount).toBeNull();
    for (const stream of source.streams) stream.closed = true;
    await collector.onModuleDestroy();
  }, 20_000);
});
