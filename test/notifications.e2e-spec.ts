import crypto from 'node:crypto';
import { type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test, type TestingModule } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import cookieParser from 'cookie-parser';
import { eq } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import request from 'supertest';
import { AuthModule } from '../src/auth/auth.module';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../src/auth/guards/permissions.guard';
import { RolesGuard } from '../src/auth/guards/roles.guard';
import { ThrottlerExceptionFilter } from '../src/common/filters/throttler-exception.filter';
import { CsrfOriginGuard } from '../src/common/guards/csrf-origin.guard';
import { DbModule } from '../src/db/db.module';
import * as schema from '../src/db/schema';
import { NotificationIntakeService } from '../src/notifications/notification-intake.service';
import { notificationsIngress } from '../src/notifications/notifications.ingress';
import { NotificationsModule } from '../src/notifications/notifications.module';
import { SystemEventsService } from '../src/system-events/system-events.service';

const buildApp = async (enabled: boolean): Promise<INestApplication> => {
  const moduleFixture: TestingModule = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true }),
      ThrottlerModule.forRoot({ throttlers: [{ ttl: 60_000, limit: 1000 }] }),
      DbModule,
      AuthModule,
      NotificationsModule,
    ],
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
  app.use(notificationsIngress(enabled));
  app.use(cookieParser());
  app.setGlobalPrefix('api');
  await app.init();
  return app;
};

describe('Notifications increment A (PostgreSQL e2e)', () => {
  let app: INestApplication;
  let offApp: INestApplication;
  let sql: postgres.Sql;
  let db: PostgresJsDatabase<typeof schema>;
  let jwt: JwtService;
  let userId: string;
  let otherId: string;
  let raceId: string;
  let serverId: string;
  let privateId: string;
  let requestId: string;
  let cookie: string;
  let otherCookie: string;
  let raceCookie: string;
  let notificationId: string;

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (url === undefined) throw new Error('TEST_DATABASE_URL missing');
    process.env.DATABASE_URL = url;
    process.env.SERVER_NOTIFICATIONS_ENABLED = 'false';
    process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
    sql = postgres(url, { max: 2 });
    db = drizzle(sql, { schema });
    userId = crypto.randomUUID();
    otherId = crypto.randomUUID();
    raceId = crypto.randomUUID();
    serverId = crypto.randomUUID();
    privateId = crypto.randomUUID();
    requestId = crypto.randomUUID();
    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    await db.insert(schema.users).values([
      {
        id: userId,
        email: `notify-${suffix}@example.com`,
        username: `notify-${suffix}`,
        role: 'USER',
        status: 'ACTIVE',
      },
      {
        id: raceId,
        email: `notify-race-${suffix}@example.com`,
        username: `notify-race-${suffix}`,
        role: 'USER',
        status: 'ACTIVE',
      },
      {
        id: otherId,
        email: `notify-other-${suffix}@example.com`,
        username: `notify-other-${suffix}`,
        role: 'USER',
        status: 'ACTIVE',
      },
    ]);
    await db.insert(schema.servers).values([
      {
        id: serverId,
        name: 'notify-open',
        provider: 'VANILLA',
        version: '1.21.1',
        port: 45000 + Math.floor(Math.random() * 1000),
        status: 'RUNNING',
        ownerId: userId,
        accessType: 'OPEN',
      },
      {
        id: requestId,
        name: 'notify-request',
        provider: 'VANILLA',
        version: '1.21.1',
        port: 47000 + Math.floor(Math.random() * 1000),
        status: 'RUNNING',
        ownerId: otherId,
        accessType: 'REQUEST',
      },
      {
        id: privateId,
        name: 'notify-private',
        provider: 'VANILLA',
        version: '1.21.1',
        port: 46000 + Math.floor(Math.random() * 1000),
        status: 'RUNNING',
        ownerId: otherId,
        accessType: 'PRIVATE',
      },
    ]);
    await db.insert(schema.notificationPreferences).values({
      userId,
      version: 1,
      inAppEnabled: true,
    });
    await db.insert(schema.notificationRules).values({
      userId,
      topic: 'SERVER_LIFECYCLE',
      scopeKey: `server:${serverId}`,
      serverId,
      inApp: true,
    });
    await db.insert(schema.serverAccess).values({
      userId,
      serverId: requestId,
      status: 'PENDING',
    });
    notificationId = crypto.randomUUID();
    await db.insert(schema.notificationInbox).values({
      id: notificationId,
      userId,
      serverId,
      sourceEventId: crypto.randomUUID(),
      topic: 'SERVER_LIFECYCLE',
      kind: 'status.running',
      outcome: 'RUNNING',
      occurredAt: new Date(),
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    app = await buildApp(true);
    offApp = await buildApp(false);
    jwt = app.get(JwtService);
    cookie = `access_token=${await jwt.signAsync({ sub: userId, username: `notify-${suffix}`, type: 'access' })}`;
    otherCookie = `access_token=${await jwt.signAsync({ sub: otherId, username: `notify-other-${suffix}`, type: 'access' })}`;
    raceCookie = `access_token=${await jwt.signAsync({ sub: raceId, username: `notify-race-${suffix}`, type: 'access' })}`;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await offApp?.close();
    if (db !== undefined) {
      await db.delete(schema.servers).where(eq(schema.servers.id, serverId));
      await db.delete(schema.servers).where(eq(schema.servers.id, privateId));
      await db.delete(schema.servers).where(eq(schema.servers.id, requestId));
      await db.delete(schema.users).where(eq(schema.users.id, userId));
      await db.delete(schema.users).where(eq(schema.users.id, otherId));
      await db.delete(schema.users).where(eq(schema.users.id, raceId));
    }
    await sql.end({ timeout: 5 });
  });

  it('is a uniform no-store 404 for the whole subtree while disabled', async () => {
    for (const path of [
      '/api/notifications',
      '/API/notifications/',
      '/api/notifications/preferences/',
    ]) {
      const response = await request(offApp.getHttpServer()).get(path).set('Cookie', cookie);
      expect(response.status).toBe(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({ statusCode: 404, error: 'NOT_FOUND', message: 'Not Found' });
    }
  });

  it('lists only own unexpired visible inbox rows and unread count', async () => {
    const list = await request(app.getHttpServer())
      .get('/api/notifications')
      .set('Cookie', cookie)
      .expect(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0].id).toBe(notificationId);
    const unread = await request(app.getHttpServer())
      .get('/api/notifications/unread-count')
      .set('Cookie', cookie)
      .expect(200);
    expect(unread.body.unread).toBe(1);
    const other = await request(app.getHttpServer())
      .get('/api/notifications')
      .set('Cookie', otherCookie)
      .expect(200);
    expect(other.body.items).toEqual([]);
  });

  it('consumes committed events once, advances the cursor and coalesces repeats', async () => {
    await db
      .update(schema.notificationControl)
      .set({ sourceXid: null, sourceSeq: 0, activationXid: null, leaderOwner: null })
      .where(eq(schema.notificationControl.id, 'singleton'));
    const events = app.get(SystemEventsService);
    const intake = app.get(NotificationIntakeService);
    await intake.runOnce();
    await events.emit({
      type: 'scheduler.run.finished',
      targetType: 'scheduler_run',
      targetId: crypto.randomUUID(),
      payload: { to: 'SUCCEEDED' },
    });
    for (let index = 0; index < 15; index += 1) {
      await events.emit({ type: 'user.registered', targetType: 'user', targetId: otherId });
    }
    await events.emit({
      type: 'server.status.changed',
      targetType: 'server',
      targetId: serverId,
      payload: { from: 'STARTING', to: 'RUNNING' },
    });
    await intake.runOnce();
    await intake.runOnce();
    await intake.runOnce();
    const first = await db
      .select()
      .from(schema.notificationInbox)
      .where(eq(schema.notificationInbox.userId, userId));
    expect(first.filter((row) => row.coalesceKey !== null)).toHaveLength(1);
    await events.emit({
      type: 'server.status.changed',
      targetType: 'server',
      targetId: serverId,
      payload: { from: 'STOPPING', to: 'RUNNING' },
    });
    await intake.runOnce();
    const after = await db
      .select()
      .from(schema.notificationInbox)
      .where(eq(schema.notificationInbox.userId, userId));
    expect(after.filter((row) => row.coalesceKey !== null)).toHaveLength(1);
  });

  it('marks first read idempotently and isolates other users', async () => {
    await request(app.getHttpServer())
      .patch(`/api/notifications/${notificationId}`)
      .set('Cookie', cookie)
      .send({ read: true })
      .expect(204);
    await request(app.getHttpServer())
      .patch(`/api/notifications/${notificationId}`)
      .set('Cookie', cookie)
      .send({ read: true })
      .expect(204);
    await request(app.getHttpServer())
      .patch(`/api/notifications/${notificationId}`)
      .set('Cookie', otherCookie)
      .send({ read: true })
      .expect(404);
    const [row] = await db
      .select()
      .from(schema.notificationInbox)
      .where(eq(schema.notificationInbox.id, notificationId));
    expect(row?.readAt).not.toBeNull();
  });

  it('rejects admin-only topics for a USER and PENDING access for a REQUEST server', async () => {
    const current = await request(app.getHttpServer())
      .get('/api/notifications/preferences')
      .set('Cookie', cookie)
      .expect(200);
    await request(app.getHttpServer())
      .put('/api/notifications/preferences')
      .set('Cookie', cookie)
      .set('If-Match', `"${current.body.version}"`)
      .send({
        inAppEnabled: true,
        rules: [{ topic: 'BACKUP_RESTORE', serverId, inApp: true }],
      })
      .expect(400);
    await request(app.getHttpServer())
      .put('/api/notifications/preferences')
      .set('Cookie', cookie)
      .set('If-Match', `"${current.body.version}"`)
      .send({
        inAppEnabled: true,
        rules: [{ topic: 'SERVER_LIFECYCLE', serverId: requestId, inApp: true }],
      })
      .expect(400);
  });

  it('serializes first-time If-Match zero preference writes', async () => {
    const responses = await Promise.all([
      request(app.getHttpServer())
        .put('/api/notifications/preferences')
        .set('Cookie', raceCookie)
        .set('If-Match', '"0"')
        .send({ inAppEnabled: true, rules: [] }),
      request(app.getHttpServer())
        .put('/api/notifications/preferences')
        .set('Cookie', raceCookie)
        .set('If-Match', '"0"')
        .send({ inAppEnabled: true, rules: [] }),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 412]);
  });

  it('replaces preferences with a strong ETag and rejects hidden servers', async () => {
    const current = await request(app.getHttpServer())
      .get('/api/notifications/preferences')
      .set('Cookie', cookie)
      .expect(200);
    await request(app.getHttpServer())
      .put('/api/notifications/preferences')
      .set('Cookie', cookie)
      .set('If-Match', `"${current.body.version}"`)
      .send({
        inAppEnabled: true,
        rules: [{ topic: 'ACCOUNT_SECURITY', inApp: true }],
      })
      .expect(200);
    await request(app.getHttpServer())
      .put('/api/notifications/preferences')
      .set('Cookie', cookie)
      .send({ inAppEnabled: true, rules: [] })
      .expect(428);
    await request(app.getHttpServer())
      .put('/api/notifications/preferences')
      .set('Cookie', cookie)
      .set('If-Match', '"0"')
      .send({ inAppEnabled: true, rules: [] })
      .expect(412);
    await request(app.getHttpServer())
      .put('/api/notifications/preferences')
      .set('Cookie', cookie)
      .set('If-Match', `"${current.body.version + 1}"`)
      .send({
        inAppEnabled: true,
        rules: [{ topic: 'SERVER_LIFECYCLE', serverId: privateId, inApp: true }],
      })
      .expect(400);
  });
});
