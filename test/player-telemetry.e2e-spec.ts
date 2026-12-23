import crypto from 'node:crypto';
import { type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test, type TestingModule } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import cookieParser from 'cookie-parser';
import { eq, inArray } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import request from 'supertest';
import { AppController } from '../src/app.controller';
import { AuthModule } from '../src/auth/auth.module';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../src/auth/guards/permissions.guard';
import { RolesGuard } from '../src/auth/guards/roles.guard';
import { ThrottlerExceptionFilter } from '../src/common/filters/throttler-exception.filter';
import { CsrfOriginGuard } from '../src/common/guards/csrf-origin.guard';
import { DbModule } from '../src/db/db.module';
import * as schema from '../src/db/schema';
import { DockerModule } from '../src/docker/docker.module';
import { PlayerTelemetryModule } from '../src/player-telemetry/player-telemetry.module';
import { PlayerTelemetryService } from '../src/player-telemetry/player-telemetry.service';
import { playerTelemetryIngress } from '../src/player-telemetry/player-telemetry-ingress';
import { ServersModule } from '../src/servers/servers.module';
import { TestOwnershipModule } from './fixtures/process-ownership';

const buildApp = async (enabled: boolean): Promise<INestApplication> => {
  const moduleFixture: TestingModule = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true }),
      ThrottlerModule.forRoot({ throttlers: [{ ttl: 60_000, limit: 10 }] }),
      DbModule,
      DockerModule,
      AuthModule,
      ServersModule,
      PlayerTelemetryModule.register(enabled, false),
      TestOwnershipModule,
    ],
    controllers: [AppController],
    providers: [
      { provide: APP_FILTER, useClass: ThrottlerExceptionFilter },
      { provide: APP_GUARD, useClass: CsrfOriginGuard },
      { provide: APP_GUARD, useClass: JwtAuthGuard },
      { provide: APP_GUARD, useClass: RolesGuard },
      { provide: APP_GUARD, useClass: PermissionsGuard },
      { provide: APP_GUARD, useClass: ThrottlerGuard },
    ],
  }).compile();
  const app = moduleFixture.createNestApplication();
  app.use(playerTelemetryIngress(enabled));
  app.use(cookieParser());
  app.getHttpAdapter().getInstance().set('trust proxy', true);
  app.setGlobalPrefix('api');
  await app.init();
  return app;
};

describe('Player telemetry Slice 1 increment A (PostgreSQL e2e)', () => {
  let app: INestApplication;
  let offApp: INestApplication;
  let throttleApp: INestApplication;
  let sql: postgres.Sql;
  let db: PostgresJsDatabase<typeof schema>;
  let adminId: string;
  let modId: string;
  let userId: string;
  let cursorAdminId: string;
  let eventsAdminId: string;
  let statsAdminId: string;
  let openServerId: string;
  let privateServerId: string;
  let adminCookie: string;
  let modCookie: string;
  let userCookie: string;
  let cursorAdminCookie: string;
  let eventsAdminCookie: string;
  let statsAdminCookie: string;

  const cookieFor = async (id: string, username: string): Promise<string> => {
    const jwt = app.get(JwtService);
    const token = await jwt.signAsync({ sub: id, username, type: 'access' });
    return `access_token=${token}`;
  };

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (url === undefined) throw new Error('TEST_DATABASE_URL missing');
    process.env.DATABASE_URL = url;
    process.env.SERVER_PLAYER_TELEMETRY_ENABLED = 'true';
    process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
    sql = postgres(url, { max: 1 });
    db = drizzle(sql, { schema });
    adminId = crypto.randomUUID();
    modId = crypto.randomUUID();
    userId = crypto.randomUUID();
    cursorAdminId = crypto.randomUUID();
    eventsAdminId = crypto.randomUUID();
    statsAdminId = crypto.randomUUID();
    openServerId = crypto.randomUUID();
    privateServerId = crypto.randomUUID();
    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    await db.insert(schema.users).values([
      {
        id: adminId,
        email: `pt-admin-${suffix}@example.com`,
        username: `pt-admin-${suffix}`,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
      {
        id: modId,
        email: `pt-mod-${suffix}@example.com`,
        username: `pt-mod-${suffix}`,
        role: 'MOD',
        status: 'ACTIVE',
      },
      {
        id: userId,
        email: `pt-user-${suffix}@example.com`,
        username: `pt-user-${suffix}`,
        role: 'USER',
        status: 'ACTIVE',
      },
      {
        id: cursorAdminId,
        email: `pt-cursor-admin-${suffix}@example.com`,
        username: `pt-cursor-admin-${suffix}`,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
      {
        id: eventsAdminId,
        email: `pt-events-admin-${suffix}@example.com`,
        username: `pt-events-admin-${suffix}`,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
      {
        id: statsAdminId,
        email: `pt-stats-admin-${suffix}@example.com`,
        username: `pt-stats-admin-${suffix}`,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    ]);
    await db.insert(schema.servers).values([
      {
        id: openServerId,
        name: 'pt-open',
        provider: 'VANILLA',
        version: '1.21.1',
        port: 25565 + Math.floor(Math.random() * 1000),
        status: 'STOPPED',
        ownerId: adminId,
        accessType: 'OPEN',
      },
      {
        id: privateServerId,
        name: 'pt-private',
        provider: 'VANILLA',
        version: '1.21.1',
        port: 26565 + Math.floor(Math.random() * 1000),
        status: 'STOPPED',
        ownerId: adminId,
        accessType: 'PRIVATE',
      },
    ]);
    app = await buildApp(true);
    offApp = await buildApp(false);
    await offApp.listen(0);
    throttleApp = await buildApp(true);
    adminCookie = await cookieFor(adminId, `pt-admin-${suffix}`);
    modCookie = await cookieFor(modId, `pt-mod-${suffix}`);
    userCookie = await cookieFor(userId, `pt-user-${suffix}`);
    cursorAdminCookie = await cookieFor(cursorAdminId, `pt-cursor-admin-${suffix}`);
    eventsAdminCookie = await cookieFor(eventsAdminId, `pt-events-admin-${suffix}`);
    statsAdminCookie = await cookieFor(statsAdminId, `pt-stats-admin-${suffix}`);
  }, 60_000);

  afterAll(async () => {
    if (db !== undefined) {
      await db
        .delete(schema.servers)
        .where(inArray(schema.servers.id, [openServerId, privateServerId]));
      await db
        .delete(schema.users)
        .where(
          inArray(schema.users.id, [
            adminId,
            modId,
            userId,
            cursorAdminId,
            eventsAdminId,
            statsAdminId,
          ]),
        );
    }
    if (app !== undefined) await app.close();
    if (offApp !== undefined) await offApp.close();
    if (throttleApp !== undefined) await throttleApp.close();
    if (sql !== undefined) await sql.end({ timeout: 5 });
  });

  it('returns explicit starting/no-collector state and no invented counts', async () => {
    const response = await request(app.getHttpServer())
      .get(`/api/servers/${openServerId}/players/summary`)
      .set('Cookie', adminCookie)
      .set('X-Forwarded-For', '10.0.0.1')
      .expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      online: { count: null, observedAt: null, state: 'starting' },
      events: {
        state: 'starting',
        coverageSince: null,
        retainedFrom: expect.any(String),
        lastVerifiedAt: null,
      },
    });
  });

  it('serves fresh count and exact event/cursor pagination', async () => {
    const now = new Date();
    await db.insert(schema.playerCollectionState).values({
      serverId: openServerId,
      onlineState: 'fresh',
      onlineCount: 3,
      onlineObservedAt: now,
      eventsState: 'observing',
      eventsCoverageSince: new Date(now.getTime() - 60_000),
      eventsLastVerifiedAt: now,
      lastEventSequence: 3,
    });
    const segmentId = crypto.randomUUID();
    await db.insert(schema.playerEvents).values([
      {
        id: crypto.randomUUID(),
        serverId: openServerId,
        seq: 1,
        segmentId,
        inputOrdinal: 0,
        kind: 'join',
        playerName: 'Alice',
        normalizedName: 'alice',
        observedAt: new Date(now.getTime() - 30_000),
      },
      {
        id: crypto.randomUUID(),
        serverId: openServerId,
        seq: 2,
        segmentId,
        inputOrdinal: 1,
        kind: 'leave',
        playerName: 'Alice',
        normalizedName: 'alice',
        observedAt: new Date(now.getTime() - 20_000),
      },
      {
        id: crypto.randomUUID(),
        serverId: openServerId,
        seq: 3,
        segmentId,
        inputOrdinal: 2,
        kind: 'join',
        playerName: 'Bob_1',
        normalizedName: 'bob_1',
        observedAt: new Date(now.getTime() - 10_000),
      },
    ]);
    const summary = await request(app.getHttpServer())
      .get(`/api/servers/${openServerId}/players/summary`)
      .set('Cookie', adminCookie)
      .set('X-Forwarded-For', '10.0.0.2')
      .expect(200);
    expect(summary.body.online).toEqual({
      count: 3,
      observedAt: now.toISOString(),
      state: 'fresh',
    });
    const first = await request(app.getHttpServer())
      .get(`/api/servers/${openServerId}/players/events?limit=2`)
      .set('Cookie', adminCookie)
      .set('X-Forwarded-For', '10.0.0.3')
      .expect(200);
    expect(first.body.items.map((item: { playerName: string }) => item.playerName)).toEqual([
      'Bob_1',
      'Alice',
    ]);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    const second = await request(app.getHttpServer())
      .get(
        `/api/servers/${openServerId}/players/events?limit=2&cursor=${encodeURIComponent(first.body.nextCursor)}`,
      )
      .set('Cookie', adminCookie)
      .set('X-Forwarded-For', '10.0.0.4')
      .expect(200);
    expect(second.body.items).toHaveLength(1);
    expect(second.body.items[0].playerName).toBe('Alice');
    expect(second.body.nextCursor).toBeNull();
  });

  it('clamps reads to the retention horizon and reports retainedfrom', async () => {
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    const id = crypto.randomUUID();
    await db.insert(schema.playerEvents).values({
      id,
      serverId: openServerId,
      seq: 4,
      segmentId: crypto.randomUUID(),
      inputOrdinal: 0,
      kind: 'join',
      playerName: 'Old',
      normalizedName: 'old',
      observedAt: old,
    });
    await db
      .update(schema.playerCollectionState)
      .set({ lastEventSequence: 4 })
      .where(eq(schema.playerCollectionState.serverId, openServerId));
    const response = await request(app.getHttpServer())
      .get(
        `/api/servers/${openServerId}/players/events?from=${encodeURIComponent(
          old.toISOString(),
        )}&to=${encodeURIComponent(new Date(old.getTime() + 3600_000).toISOString())}`,
      )
      .set('Cookie', adminCookie)
      .set('X-Forwarded-For', '10.0.0.40')
      .expect(200);
    expect(response.body.items.some((item: { id: string }) => item.id === id)).toBe(false);
    expect(response.body.coverage.retainedFrom).toEqual(expect.any(String));
    expect(response.body.clamped).toBe(true);
    expect(Date.parse(response.body.window.from)).toBeGreaterThan(old.getTime());
  });

  it('returns partial-aware windowed statistics with a statistics coverage floor', async () => {
    const now = Date.now();
    const statsServerId = crypto.randomUUID();
    const noFloorServerId = crypto.randomUUID();
    await db.insert(schema.servers).values([
      {
        id: statsServerId,
        name: 'stats-server',
        provider: 'VANILLA',
        version: '1.21.1',
        port: 37000 + Math.floor(Math.random() * 1000),
        status: 'STOPPED',
        ownerId: adminId,
        accessType: 'OPEN',
      },
      {
        id: noFloorServerId,
        name: 'stats-no-floor',
        provider: 'VANILLA',
        version: '1.21.1',
        port: 38000 + Math.floor(Math.random() * 1000),
        status: 'STOPPED',
        ownerId: adminId,
        accessType: 'OPEN',
      },
    ]);
    await db.insert(schema.playerCollectionState).values([
      {
        serverId: statsServerId,
        eventsState: 'observing',
        eventsCoverageSince: new Date(now - 3 * 3600_000),
        statsCoverageSince: new Date(now - 2 * 3600_000),
        lastEventSequence: 3,
      },
      {
        serverId: noFloorServerId,
        eventsState: 'observing',
        eventsCoverageSince: new Date(now - 3 * 3600_000),
        lastEventSequence: 0,
      },
    ]);
    await db.insert(schema.playerEvents).values([
      {
        serverId: statsServerId,
        seq: 1,
        segmentId: crypto.randomUUID(),
        inputOrdinal: 0,
        kind: 'join',
        playerName: 'Alice',
        normalizedName: 'alice',
        observedAt: new Date(now - 3600_000),
      },
      {
        serverId: statsServerId,
        seq: 2,
        segmentId: crypto.randomUUID(),
        inputOrdinal: 0,
        kind: 'leave',
        playerName: 'Alice',
        normalizedName: 'alice',
        observedAt: new Date(now - 3000_000),
      },
      {
        serverId: statsServerId,
        seq: 3,
        segmentId: crypto.randomUUID(),
        inputOrdinal: 0,
        kind: 'leave',
        playerName: 'Bob',
        normalizedName: 'bob',
        observedAt: new Date(now - 2400_000),
      },
    ]);
    await db.insert(schema.playerSessions).values([
      {
        serverId: statsServerId,
        nameKey: 'alice',
        playerName: 'Alice',
        startedAt: new Date(now - 3600_000),
        endedAt: new Date(now - 3000_000),
        quality: 'complete',
        closureCode: 'complete',
        durationMs: 600_000,
      },
      {
        serverId: statsServerId,
        nameKey: 'bob',
        playerName: 'Bob',
        startedAt: null,
        endedAt: new Date(now - 2400_000),
        quality: 'partial',
        closureCode: 'left_censored',
        durationMs: null,
      },
      {
        serverId: statsServerId,
        nameKey: 'old',
        playerName: 'Old',
        startedAt: new Date(now - 4 * 3600_000),
        endedAt: new Date(now - 3 * 3600_000),
        quality: 'complete',
        closureCode: 'complete',
        durationMs: 3600_000,
      },
    ]);
    const response = await request(app.getHttpServer())
      .get(
        `/api/servers/${statsServerId}/players/statistics?from=${encodeURIComponent(
          new Date(now - 2 * 3600_000).toISOString(),
        )}&to=${encodeURIComponent(new Date(now).toISOString())}`,
      )
      .set('Cookie', adminCookie)
      .set('X-Forwarded-For', '10.0.0.43')
      .expect(200);
    expect(response.body.observed).toEqual({
      joins: 1,
      leaves: 2,
      distinctJoiningNames: 1,
      completeSessions: 1,
      partialSessions: 1,
      completeDurationMs: 600_000,
    });
    expect(response.body.incomplete).toBe(false);
    expect(response.body.coverage.statisticsSince).toEqual(expect.any(String));
    const noFloor = await request(app.getHttpServer())
      .get(`/api/servers/${noFloorServerId}/players/statistics`)
      .set('Cookie', adminCookie)
      .set('X-Forwarded-For', '10.0.0.44')
      .expect(200);
    expect(noFloor.body.observed).toEqual({
      joins: 0,
      leaves: 0,
      distinctJoiningNames: 0,
      completeSessions: 0,
      partialSessions: 0,
      completeDurationMs: 0,
    });
    expect(noFloor.body.incomplete).toBe(true);
    await db
      .delete(schema.servers)
      .where(inArray(schema.servers.id, [statsServerId, noFloorServerId]));
  });

  it('returns stale/null rather than an old count and bounds the event window', async () => {
    await db
      .update(schema.playerCollectionState)
      .set({ onlineObservedAt: new Date(Date.now() - 120_000) })
      .where(eq(schema.playerCollectionState.serverId, openServerId));
    const stale = await request(app.getHttpServer())
      .get(`/api/servers/${openServerId}/players/summary`)
      .set('Cookie', adminCookie)
      .set('X-Forwarded-For', '10.0.0.15')
      .expect(200);
    expect(stale.body.online).toEqual({
      count: null,
      observedAt: expect.any(String),
      state: 'stale',
    });
    await request(app.getHttpServer())
      .get(
        `/api/servers/${openServerId}/players/events?from=2020-01-01T00:00:00Z&to=2020-02-01T00:00:00Z`,
      )
      .set('Cookie', adminCookie)
      .set('X-Forwarded-For', '10.0.0.16')
      .expect(400);
    await request(app.getHttpServer())
      .get(
        `/api/servers/${openServerId}/players/events?from=2020-02-01T00:00:00Z&to=2020-01-01T00:00:00Z`,
      )
      .set('Cookie', adminCookie)
      .set('X-Forwarded-For', '10.0.0.17')
      .expect(400);
  });

  it('bounds lock waits to a 503 telemetry state error', async () => {
    const lockSql = postgres(process.env.TEST_DATABASE_URL ?? '', { max: 1 });
    await lockSql.unsafe('BEGIN');
    await lockSql.unsafe('LOCK TABLE player_collection_state IN ACCESS EXCLUSIVE MODE');
    try {
      const started = Date.now();
      const response = await request(app.getHttpServer())
        .get(`/api/servers/${openServerId}/players/summary`)
        .set('Cookie', adminCookie)
        .set('X-Forwarded-For', '10.0.0.19')
        .expect(503);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(response.body).toEqual({
        error: 'PlayerTelemetryStateUnavailable',
        message: 'Player telemetry state unavailable',
      });
    } finally {
      await lockSql.unsafe('ROLLBACK');
      await lockSql.end({ timeout: 5 });
    }
  });

  it('maps an events query failure to 503 telemetry state', async () => {
    const lockSql = postgres(process.env.TEST_DATABASE_URL ?? '', { max: 1 });
    await lockSql.unsafe('BEGIN');
    await lockSql.unsafe('LOCK TABLE player_events IN ACCESS EXCLUSIVE MODE');
    try {
      await request(app.getHttpServer())
        .get(`/api/servers/${openServerId}/players/events?limit=1`)
        .set('Cookie', adminCookie)
        .set('X-Forwarded-For', '10.0.0.21')
        .expect(503);
    } finally {
      await lockSql.unsafe('ROLLBACK');
      await lockSql.end({ timeout: 5 });
    }
  });

  it('enforces visibility, role and MOD grant ordering', async () => {
    await request(app.getHttpServer())
      .get(`/api/servers/${privateServerId}/players/summary`)
      .set('Cookie', modCookie)
      .set('X-Forwarded-For', '10.0.0.5')
      .expect(404);
    await request(app.getHttpServer())
      .get(`/api/servers/${openServerId}/players/summary`)
      .set('Cookie', modCookie)
      .set('X-Forwarded-For', '10.0.0.6')
      .expect(403);
    await db.insert(schema.modPermissions).values({
      userId: modId,
      permission: 'SERVER_PLAYER_TELEMETRY_READ',
      serverId: openServerId,
    });
    await request(app.getHttpServer())
      .get(`/api/servers/${openServerId}/players/summary`)
      .set('Cookie', modCookie)
      .set('X-Forwarded-For', '10.0.0.7')
      .expect(200);
    await request(app.getHttpServer())
      .get(`/api/servers/${openServerId}/players/summary`)
      .set('Cookie', userCookie)
      .set('X-Forwarded-For', '10.0.0.8')
      .expect(403);
  });

  it('rejects tampered and wrong-server cursors and applies the request limit', async () => {
    const first = await request(app.getHttpServer())
      .get(`/api/servers/${openServerId}/players/events?limit=1`)
      .set('Cookie', cursorAdminCookie)
      .set('X-Forwarded-For', '10.0.0.9')
      .expect(200);
    await request(app.getHttpServer())
      .get(
        `/api/servers/${openServerId}/players/events?limit=1&cursor=${encodeURIComponent(`${first.body.nextCursor.slice(0, -1)}A`)}`,
      )
      .set('Cookie', cursorAdminCookie)
      .set('X-Forwarded-For', '10.0.0.10')
      .expect(400);
    await request(app.getHttpServer())
      .get(
        `/api/servers/${privateServerId}/players/events?limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`,
      )
      .set('Cookie', cursorAdminCookie)
      .set('X-Forwarded-For', '10.0.0.11')
      .expect(400);
    await request(app.getHttpServer())
      .get(`/api/servers/${openServerId}/players/events?limit=101`)
      .set('Cookie', cursorAdminCookie)
      .set('X-Forwarded-For', '10.0.0.12')
      .expect(400);
  });

  it('enforces the statistics 30/min boundary', async () => {
    for (let index = 0; index < 30; index += 1) {
      await request(app.getHttpServer())
        .get(`/api/servers/${openServerId}/players/statistics`)
        .set('Cookie', statsAdminCookie)
        .set('X-Forwarded-For', '10.0.0.55')
        .expect(200);
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    await request(app.getHttpServer())
      .get(`/api/servers/${openServerId}/players/statistics`)
      .set('Cookie', statsAdminCookie)
      .set('X-Forwarded-For', '10.0.0.55')
      .expect(429);
  }, 20_000);

  it('enforces the events 30/min boundary', async () => {
    for (let index = 0; index < 30; index += 1) {
      await request(app.getHttpServer())
        .get(`/api/servers/${openServerId}/players/events?limit=1`)
        .set('Cookie', eventsAdminCookie)
        .set('X-Forwarded-For', '10.0.0.30')
        .expect(200);
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    const limited = await request(app.getHttpServer())
      .get(`/api/servers/${openServerId}/players/events?limit=1`)
      .set('Cookie', eventsAdminCookie)
      .set('X-Forwarded-For', '10.0.0.30')
      .expect(429);
    expect(limited.body).toEqual({
      statusCode: 429,
      error: 'RATE_LIMITED',
      message: 'Too many requests',
    });
  }, 30_000);

  it('keeps the disabled subtree uniformly 404/no-store before body parsing or auth', async () => {
    const service = offApp.get(PlayerTelemetryService);
    const summaryProbe = jest.spyOn(service, 'summary');
    const cases = [
      request(offApp.getHttpServer())
        .get(`/api/servers/${openServerId}/players/summary?from=2026-01-01T00:00:00Z`)
        .set('Cookie', adminCookie),
      request(offApp.getHttpServer()).get('/api/servers/not-a-uuid/players/events'),
      request(offApp.getHttpServer())
        .get(`/api/servers/${openServerId}/players/statistics?from=2026-01-01T00:00:00Z`)
        .set('Cookie', adminCookie),
      request(offApp.getHttpServer())
        .post('/api/servers/not-a-uuid/players/summary')
        .set('Content-Type', 'application/json')
        .send('{malformed'),
    ];
    for (const pending of cases) {
      const response = await pending.expect(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        statusCode: 404,
        error: 'NOT_FOUND',
        message: 'Not Found',
      });
    }
    expect(summaryProbe).not.toHaveBeenCalled();
  });

  it('enforces summary throttle boundary and leaves unrelated default at ten', async () => {
    for (let index = 0; index < 12; index += 1) {
      await request(throttleApp.getHttpServer())
        .get(`/api/servers/${openServerId}/players/summary`)
        .set('Cookie', adminCookie)
        .set('X-Forwarded-For', '10.0.0.13')
        .expect(200);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    const limited = await request(throttleApp.getHttpServer())
      .get(`/api/servers/${openServerId}/players/summary`)
      .set('Cookie', adminCookie)
      .set('X-Forwarded-For', '10.0.0.13')
      .expect(429);
    expect(limited.headers['retry-after']).toBeDefined();
    expect(limited.body).toEqual({
      statusCode: 429,
      error: 'RATE_LIMITED',
      message: 'Too many requests',
    });
    for (let index = 0; index < 10; index += 1) {
      await request(throttleApp.getHttpServer())
        .get('/api/info')
        .set('X-Forwarded-For', '10.0.0.14')
        .expect(200);
    }
    await request(throttleApp.getHttpServer())
      .get('/api/info')
      .set('X-Forwarded-For', '10.0.0.14')
      .expect(429);
  }, 30_000);
});
