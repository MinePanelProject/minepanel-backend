import crypto from 'node:crypto';
import { type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test, type TestingModule } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import cookieParser from 'cookie-parser';
import { sql as drizzleSql, eq } from 'drizzle-orm';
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
import { DockerModule } from '../src/docker/docker.module';
import { schedulerIngress } from '../src/scheduler/scheduler.ingress';
import { SchedulerModule } from '../src/scheduler/scheduler.module';
import { SchedulerPlannerService } from '../src/scheduler/scheduler.planner.service';
import { ServersModule } from '../src/servers/servers.module';

const buildApp = async (enabled: boolean): Promise<INestApplication> => {
  const moduleFixture: TestingModule = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true }),
      ThrottlerModule.forRoot({ throttlers: [{ ttl: 60_000, limit: 10 }] }),
      DbModule,
      DockerModule,
      AuthModule,
      ServersModule,
      SchedulerModule.register(enabled),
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
  app.use(schedulerIngress(enabled));
  app.use(cookieParser());
  app.getHttpAdapter().getInstance().set('trust proxy', true);
  app.setGlobalPrefix('api');
  await app.init();
  return app;
};

describe('Scheduler Slice 1 (PostgreSQL e2e)', () => {
  let app: INestApplication;
  let offApp: INestApplication;
  let sql: postgres.Sql;
  let db: PostgresJsDatabase<typeof schema>;
  let adminId: string;
  let serverId: string;
  let cookie: string;
  let scheduleId: string;
  let revision = 1;

  const auth = (req: request.Test): request.Test =>
    req.set('Cookie', cookie).set('X-Forwarded-For', '10.20.0.1');

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (url === undefined) throw new Error('TEST_DATABASE_URL missing');
    process.env.DATABASE_URL = url;
    process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
    sql = postgres(url, { max: 2 });
    db = drizzle(sql, { schema });
    adminId = crypto.randomUUID();
    serverId = crypto.randomUUID();
    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    await db.insert(schema.users).values({
      id: adminId,
      email: `scheduler-${suffix}@example.com`,
      username: `scheduler-${suffix}`,
      role: 'ADMIN',
      status: 'ACTIVE',
    });
    await db.insert(schema.servers).values({
      id: serverId,
      name: 'scheduler-server',
      provider: 'VANILLA',
      version: '1.21.1',
      port: 41000 + Math.floor(Math.random() * 1000),
      status: 'RUNNING',
      containerId: 'scheduler-container',
      ownerId: adminId,
      accessType: 'OPEN',
    });
    app = await buildApp(true);
    offApp = await buildApp(false);
    await offApp.listen(0);
    const jwt = app.get(JwtService);
    const token = await jwt.signAsync({
      sub: adminId,
      username: `scheduler-${suffix}`,
      type: 'access',
    });
    cookie = `access_token=${token}`;
  }, 60_000);

  afterAll(async () => {
    if (db !== undefined) {
      await db.delete(schema.servers).where(eq(schema.servers.id, serverId));
      await db.delete(schema.users).where(eq(schema.users.id, adminId));
      await db.execute(drizzleSql`DELETE FROM scheduler_control WHERE id = 'singleton'`);
    }
    await sql.end({ timeout: 5 });
  });

  it('creates, replays idempotently, lists and details', async () => {
    const key = crypto.randomUUID();
    const body = {
      type: 'SERVER_CHECK',
      input: {},
      cadence: { kind: 'INTERVAL', minutes: 60, timeZone: 'UTC' },
    };
    const created = await auth(
      request(app.getHttpServer())
        .post(`/api/servers/${serverId}/schedules`)
        .set('Idempotency-Key', key)
        .send(body),
    ).expect(201);
    expect(created.headers.etag).toBe('"1"');
    expect(created.headers['cache-control']).toBe('no-store');
    scheduleId = created.body.id;
    revision = created.body.revision;
    const replay = await auth(
      request(app.getHttpServer())
        .post(`/api/servers/${serverId}/schedules`)
        .set('Idempotency-Key', key)
        .send(body),
    ).expect(201);
    expect(replay.body.id).toBe(scheduleId);
    await auth(
      request(app.getHttpServer())
        .post(`/api/servers/${serverId}/schedules`)
        .set('Idempotency-Key', key)
        .send({ ...body, cadence: { ...body.cadence, minutes: 120 } }),
    ).expect(409);
    const list = await auth(
      request(app.getHttpServer()).get(`/api/servers/${serverId}/schedules`),
    ).expect(200);
    expect(list.body.items.some((item: { id: string }) => item.id === scheduleId)).toBe(true);
    const detail = await auth(
      request(app.getHttpServer()).get(`/api/servers/${serverId}/schedules/${scheduleId}`),
    ).expect(200);
    expect(detail.body.revision).toBe(revision);
    expect(detail.headers.etag).toBe('"1"');
  });

  it('requires and enforces strong revision preconditions', async () => {
    await auth(
      request(app.getHttpServer())
        .patch(`/api/servers/${serverId}/schedules/${scheduleId}`)
        .send({ timeZone: 'Europe/Rome' }),
    ).expect(428);
    const patched = await auth(
      request(app.getHttpServer())
        .patch(`/api/servers/${serverId}/schedules/${scheduleId}`)
        .set('If-Match', `"${revision}"`)
        .send({ timeZone: 'Europe/Rome' }),
    ).expect(200);
    revision = patched.body.revision;
    expect(revision).toBe(2);
    await auth(
      request(app.getHttpServer())
        .patch(`/api/servers/${serverId}/schedules/${scheduleId}`)
        .set('If-Match', '"1"')
        .send({ timeZone: 'UTC' }),
    ).expect(412);
    const paused = await auth(
      request(app.getHttpServer())
        .post(`/api/servers/${serverId}/schedules/${scheduleId}/pause`)
        .set('If-Match', `"${revision}"`),
    ).expect(200);
    expect(paused.body.state).toBe('PAUSED');
    revision = paused.body.revision;
    const resumed = await auth(
      request(app.getHttpServer())
        .post(`/api/servers/${serverId}/schedules/${scheduleId}/resume`)
        .set('If-Match', `"${revision}"`),
    ).expect(200);
    expect(resumed.body.state).toBe('ACTIVE');
    revision = resumed.body.revision;
  });

  it('previews and accepts an idempotent run-now with history', async () => {
    const preview = await auth(
      request(app.getHttpServer())
        .post(`/api/servers/${serverId}/schedules/preview`)
        .send({ cadence: { kind: 'INTERVAL', minutes: 60 } }),
    ).expect(200);
    expect(preview.body.nominalTimes).toHaveLength(5);
    const key = crypto.randomUUID();
    const run = await auth(
      request(app.getHttpServer())
        .post(`/api/servers/${serverId}/schedules/${scheduleId}/run-now`)
        .set('If-Match', `"${revision}"`)
        .set('Idempotency-Key', key),
    ).expect(202);
    expect(run.body.origin).toBe('MANUAL');
    const replay = await auth(
      request(app.getHttpServer())
        .post(`/api/servers/${serverId}/schedules/${scheduleId}/run-now`)
        .set('If-Match', `"${revision}"`)
        .set('Idempotency-Key', key),
    ).expect(202);
    expect(replay.body.id).toBe(run.body.id);
    const history = await auth(
      request(app.getHttpServer()).get(`/api/servers/${serverId}/schedules/${scheduleId}/runs`),
    ).expect(200);
    expect(history.body.items.some((item: { id: string }) => item.id === run.body.id)).toBe(true);
    const detail = await auth(
      request(app.getHttpServer()).get(
        `/api/servers/${serverId}/schedules/${scheduleId}/runs/${run.body.id}`,
      ),
    ).expect(200);
    expect(detail.body.id).toBe(run.body.id);
  });

  it('plans a due schedule and executes SERVER_CHECK without Docker', async () => {
    const definition = await db
      .select()
      .from(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, scheduleId));
    if (definition[0] === undefined) throw new Error('definition missing');
    await db
      .update(schema.schedulerDefinitions)
      .set({ nextNominalAt: new Date(Date.now() - 60_000), updatedAt: new Date() })
      .where(eq(schema.schedulerDefinitions.id, scheduleId));
    const planner = app.get(SchedulerPlannerService);
    await planner.tick();
    const runs = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.scheduleId, scheduleId));
    expect(runs.some((run) => run.origin === 'SCHEDULED' || run.origin === 'MANUAL')).toBe(true);
    await planner.tick();
    const finished = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.scheduleId, scheduleId));
    expect(
      finished.some((run) => run.resultCode === 'SERVER_ELIGIBLE' && run.state === 'SUCCEEDED'),
    ).toBe(true);
  }, 30_000);

  it('returns a uniform no-store 404 for the whole subtree when disabled', async () => {
    for (const pending of [
      request(offApp.getHttpServer()).get(`/api/servers/${serverId}/schedules`),
      request(offApp.getHttpServer()).post('/api/servers/not-a-uuid/schedules'),
      request(offApp.getHttpServer()).get('/api/servers/x/schedules/preview'),
    ]) {
      const response = await pending.expect(404);
      expect(response.headers['cache-control']).toBe('no-store');
    }
  });
});
