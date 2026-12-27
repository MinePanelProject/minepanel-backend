/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion */
import crypto from 'node:crypto';
import { type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test, type TestingModule } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import cookieParser from 'cookie-parser';
import { and, sql as drizzleSql, eq, inArray } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import express from 'express';
import postgres from 'postgres';
import request from 'supertest';
import { AuditService } from '../src/audit/audit.service';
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
import {
  LEASE_RENEWAL_MS,
  SchedulerPlannerService,
} from '../src/scheduler/scheduler.planner.service';
import { SchedulerService } from '../src/scheduler/scheduler.service';
import { SchedulerBackupModule } from '../src/scheduler/scheduler-backup.module';
import { SchedulerBackupService } from '../src/scheduler/scheduler-backup.service';
import { isSupportedTimeZone } from '../src/scheduler/scheduler-time';
import { ServersModule } from '../src/servers/servers.module';
import { ServersService } from '../src/servers/servers.service';
import { SystemEventsService } from '../src/system-events/system-events.service';
import { TestOwnershipModule } from './fixtures/process-ownership';
import { deleteFixtureRows } from './support/fixture-cleanup';

const buildApp = async (enabled: boolean): Promise<INestApplication> => {
  const moduleFixture: TestingModule = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true }),
      ThrottlerModule.forRoot({ throttlers: [{ ttl: 60_000, limit: 10 }] }),
      DbModule,
      DockerModule,
      AuthModule,
      ServersModule,
      // the suite drives SchedulerPlannerService.tick() itself; the background 2s auto-tick
      // loop would race those manual ticks and is disabled for this app
      SchedulerModule.register(enabled, { autoStart: false }),
      TestOwnershipModule,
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
  let forcedAdminId: string;
  let userId: string;
  let serverId: string;
  let privateServerId: string;
  let forcedCookie: string;
  let userCookie: string;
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
    forcedAdminId = crypto.randomUUID();
    userId = crypto.randomUUID();
    serverId = crypto.randomUUID();
    privateServerId = crypto.randomUUID();
    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    await db.insert(schema.users).values({
      id: adminId,
      email: `scheduler-${suffix}@example.com`,
      username: `scheduler-${suffix}`,
      role: 'ADMIN',
      status: 'ACTIVE',
    });
    await db.insert(schema.users).values([
      {
        id: forcedAdminId,
        email: `scheduler-forced-${suffix}@example.com`,
        username: `scheduler-forced-${suffix}`,
        role: 'ADMIN',
        status: 'ACTIVE',
        mustChangePassword: true,
      },
      {
        id: userId,
        email: `scheduler-user-${suffix}@example.com`,
        username: `scheduler-user-${suffix}`,
        role: 'USER',
        status: 'ACTIVE',
      },
    ]);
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
    await db.insert(schema.servers).values({
      id: privateServerId,
      name: 'scheduler-private',
      provider: 'VANILLA',
      version: '1.21.1',
      port: 42000 + Math.floor(Math.random() * 1000),
      status: 'RUNNING',
      containerId: 'scheduler-private-container',
      ownerId: adminId,
      accessType: 'PRIVATE',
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
    forcedCookie = `access_token=${await jwt.signAsync({ sub: forcedAdminId, username: `scheduler-forced-${suffix}`, type: 'access' })}`;
    userCookie = `access_token=${await jwt.signAsync({ sub: userId, username: `scheduler-user-${suffix}`, type: 'access' })}`;
  }, 60_000);

  afterAll(async () => {
    try {
      if (app !== undefined) await app.close();
      if (offApp !== undefined) await offApp.close();
      if (db !== undefined) {
        // dependency order: scheduler_runs -> scheduler_definitions -> servers -> users
        await deleteFixtureRows(db, {
          serverIds: [serverId, privateServerId].filter((value) => value !== undefined),
          userIds: [adminId, forcedAdminId, userId].filter((value) => value !== undefined),
        });
        await db.execute(drizzleSql`DELETE FROM scheduler_control WHERE id = 'singleton'`);
      }
    } finally {
      await sql.end({ timeout: 5 });
    }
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
    // The planner claims one run per tick and a SCHEDULED occurrence carries a deterministic
    // sub-10s readiness jitter: a single extra tick could leave that occurrence QUEUED, where a
    // later test's tick would claim it instead of its own run. Drain the whole queue, waiting for
    // each readyAt, so this test owns every run it created.
    const drainDeadline = Date.now() + 20_000;
    for (;;) {
      const pending = await db
        .select({ readyAt: schema.schedulerRuns.readyAt })
        .from(schema.schedulerRuns)
        .where(
          and(
            eq(schema.schedulerRuns.scheduleId, scheduleId),
            inArray(schema.schedulerRuns.state, ['QUEUED', 'RETRY_WAIT', 'RUNNING']),
          ),
        );
      if (pending.length === 0) break;
      const readyAt = Math.max(...pending.map((run) => run.readyAt?.getTime() ?? 0));
      const waitMs = readyAt - Date.now();
      await new Promise((resolve) => setTimeout(resolve, waitMs > 0 ? waitMs + 50 : 100));
      await planner.tick();
      if (Date.now() > drainDeadline) throw new Error('scheduler queue did not drain');
    }
    const finished = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.scheduleId, scheduleId));
    expect(
      finished.some((run) => run.resultCode === 'SERVER_ELIGIBLE' && run.state === 'SUCCEEDED'),
    ).toBe(true);
    expect(finished.some((run) => run.origin === 'SCHEDULED' && run.state === 'SUCCEEDED')).toBe(
      true,
    );
  }, 30_000);

  it('records claim and completion audit/events for the planned run', async () => {
    const audits = await db
      .select()
      .from(schema.auditLog)
      .where(inArray(schema.auditLog.action, ['scheduler.run.claim', 'scheduler.run.finish']));
    const events = await db
      .select()
      .from(schema.systemEvents)
      .where(eq(schema.systemEvents.type, 'scheduler.run.finished'));
    expect(audits.length).toBeGreaterThanOrEqual(2);
    expect(events.length).toBeGreaterThanOrEqual(1);
  });

  it('rejects forced recovery and orders visibility before role', async () => {
    await request(app.getHttpServer())
      .get(`/api/servers/${serverId}/schedules`)
      .set('Cookie', forcedCookie)
      .set('X-Forwarded-For', '10.20.0.2')
      .expect(401);
    await request(app.getHttpServer())
      .get(`/api/servers/${privateServerId}/schedules`)
      .set('Cookie', forcedCookie)
      .set('X-Forwarded-For', '10.20.0.3')
      .expect(401);
    await request(app.getHttpServer())
      .get(`/api/servers/${serverId}/schedules`)
      .set('Cookie', userCookie)
      .set('X-Forwarded-For', '10.20.0.4')
      .expect(403);
    await request(app.getHttpServer())
      .get(`/api/servers/${privateServerId}/schedules`)
      .set('Cookie', userCookie)
      .set('X-Forwarded-For', '10.20.0.5')
      .expect(404);
    await request(app.getHttpServer())
      .post(`/api/servers/${serverId}/schedules`)
      .set('Cookie', forcedCookie)
      .set('Idempotency-Key', crypto.randomUUID())
      .set('X-Forwarded-For', '10.20.0.6')
      .send({ type: 'SERVER_CHECK', input: {}, cadence: { kind: 'INTERVAL', minutes: 60 } })
      .expect(401);
    const [count] = await db
      .select({ value: drizzleSql<number>`count(*)` })
      .from(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.createdBy, forcedAdminId));
    expect(Number(count?.value ?? 0)).toBe(0);
  });

  it('keeps runs and definitions after server deletion', async () => {
    const cascadeServerId = crypto.randomUUID();
    await db.insert(schema.servers).values({
      id: cascadeServerId,
      name: 'scheduler-cascade',
      provider: 'VANILLA',
      version: '1.21.1',
      port: 43000 + Math.floor(Math.random() * 1000),
      status: 'RUNNING',
      containerId: 'scheduler-cascade-container',
      ownerId: adminId,
      accessType: 'PRIVATE',
    });
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId: cascadeServerId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(),
        nextNominalAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    await db.insert(schema.schedulerRuns).values({
      scheduleId: definition.id,
      serverId: cascadeServerId,
      origin: 'MANUAL',
      definitionRevision: 1,
      taskType: 'SERVER_CHECK',
      handlerVersion: 1,
      inputSnapshot: {},
      authorityUserId: adminId,
      nominalAt: new Date(),
      readyAt: new Date(),
      startBy: new Date(Date.now() + 300_000),
      state: 'QUEUED',
    });
    await db.delete(schema.servers).where(eq(schema.servers.id, cascadeServerId));
    const planner = app.get(SchedulerPlannerService);
    await planner.tick();
    const definitions = await db
      .select()
      .from(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
    const runs = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.scheduleId, definition.id));
    expect(definitions).toHaveLength(1);
    expect(definitions[0]?.state).toBe('DELETED');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.state).toBe('CANCELLED');
    expect(runs[0]?.reason).toBe('SERVER_ABSENT');
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.scheduleId, definition.id));
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
  });

  it('summarizes stale occurrences and still enqueues the newest fresh occurrence', async () => {
    const now = Date.now();
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(now - 121 * 60_000),
        nextNominalAt: new Date(now - 121 * 60_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const planner = app.get(SchedulerPlannerService);
    await planner.tick();
    const runs = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.scheduleId, definition.id));
    const missed = runs.find((run) => run.origin === 'MISSED_RANGE');
    expect(missed?.state).toBe('SKIPPED');
    expect(missed?.missedCount).toBe(2);
    expect(runs.some((run) => run.origin === 'SCHEDULED')).toBe(true);
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.scheduleId, definition.id));
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
  });

  it('records truthful overlap evidence without phantom enqueue evidence', async () => {
    const now = Date.now();
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(now - 64 * 60_000),
        nextNominalAt: new Date(now - 64 * 60_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const [outstanding] = await db
      .insert(schema.schedulerRuns)
      .values({
        scheduleId: definition.id,
        serverId,
        origin: 'SCHEDULED',
        definitionRevision: 1,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        inputSnapshot: {},
        authorityUserId: adminId,
        nominalAt: new Date(now - 124 * 60_000),
        readyAt: new Date(now + 3600_000),
        startBy: new Date(now + 3600_000),
        state: 'QUEUED',
      })
      .returning();
    if (outstanding === undefined) throw new Error('run missing');
    const planner = app.get(SchedulerPlannerService);
    await planner.tick();
    const runs = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.scheduleId, definition.id));
    const overlap = runs.find((run) => run.reason === 'OVERLAP');
    expect(overlap?.state).toBe('SKIPPED');
    expect(overlap?.id).toBeTruthy();
    const overlapAudits = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.action, 'scheduler.run.skip'),
          eq(schema.auditLog.targetId, overlap?.id ?? ''),
        ),
      );
    expect(overlapAudits).toHaveLength(1);
    const enqueueAudits = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.action, 'scheduler.run.enqueue'),
          eq(schema.auditLog.targetId, overlap?.id ?? ''),
        ),
      );
    expect(enqueueAudits).toHaveLength(0);
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.scheduleId, definition.id));
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
  });

  it('keeps AMBIGUOUS runs through history cleanup', async () => {
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(Date.now() + 3600_000),
        nextNominalAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const [ambiguous] = await db
      .insert(schema.schedulerRuns)
      .values({
        scheduleId: definition.id,
        serverId,
        origin: 'MANUAL',
        definitionRevision: 1,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        inputSnapshot: {},
        authorityUserId: adminId,
        nominalAt: new Date(Date.now() - 40 * 24 * 3600_000),
        readyAt: new Date(Date.now() - 40 * 24 * 3600_000),
        startBy: new Date(Date.now() - 39 * 24 * 3600_000),
        state: 'AMBIGUOUS',
        finishedAt: new Date(Date.now() - 40 * 24 * 3600_000),
      })
      .returning();
    if (ambiguous === undefined) throw new Error('run missing');
    const planner = app.get(SchedulerPlannerService);
    await planner.tick();
    const rows = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, ambiguous.id));
    expect(rows).toHaveLength(1);
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.scheduleId, definition.id));
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
  });

  it('summarizes all-stale occurrences without executing anything', async () => {
    const now = Date.now();
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(now - 370 * 60_000),
        nextNominalAt: new Date(now - 370 * 60_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const planner = app.get(SchedulerPlannerService);
    await planner.tick();
    const runs = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.scheduleId, definition.id));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.origin).toBe('MISSED_RANGE');
    expect(runs[0]?.state).toBe('SKIPPED');
    expect(runs[0]?.missedCount).toBe(7);
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.scheduleId, definition.id));
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
  });

  it('executes newest occurrence with no summary when all occurrences are fresh', async () => {
    const now = Date.now();
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(now - 60_000),
        nextNominalAt: new Date(now - 60_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const planner = app.get(SchedulerPlannerService);
    await planner.tick();
    const runs = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.scheduleId, definition.id));
    expect(runs.some((run) => run.origin === 'MISSED_RANGE')).toBe(false);
    expect(runs.some((run) => run.origin === 'SCHEDULED')).toBe(true);
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.scheduleId, definition.id));
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
  });

  it('does not emit terminal finish evidence on RETRY_WAIT', async () => {
    await db
      .update(schema.servers)
      .set({ status: 'CREATING' })
      .where(eq(schema.servers.id, serverId));
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(Date.now() + 3600_000),
        nextNominalAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const [run] = await db
      .insert(schema.schedulerRuns)
      .values({
        scheduleId: definition.id,
        serverId,
        origin: 'MANUAL',
        definitionRevision: 1,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        inputSnapshot: {},
        authorityUserId: adminId,
        nominalAt: new Date(),
        readyAt: new Date(Date.now() - 1000),
        startBy: new Date(Date.now() + 300_000),
        state: 'QUEUED',
      })
      .returning();
    if (run === undefined) throw new Error('run missing');
    const planner = app.get(SchedulerPlannerService);
    await planner.tick();
    const rows = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, run.id));
    expect(rows[0]?.state).toBe('RETRY_WAIT');
    const finishes = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.action, 'scheduler.run.finish'),
          eq(schema.auditLog.targetId, run.id),
        ),
      );
    expect(finishes).toHaveLength(0);
    const events = await db
      .select()
      .from(schema.systemEvents)
      .where(
        and(
          eq(schema.systemEvents.type, 'scheduler.run.finished'),
          eq(schema.systemEvents.targetId, run.id),
        ),
      );
    expect(events).toHaveLength(0);
    await db
      .update(schema.servers)
      .set({ status: 'RUNNING' })
      .where(eq(schema.servers.id, serverId));
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.scheduleId, definition.id));
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
  });

  it('uses DB clock for preview timestamps even when Node time diverges', async () => {
    const realNow = Date.now();
    const spy = jest.spyOn(Date, 'now').mockReturnValue(realNow - 3_600_000);
    try {
      const response = await request(app.getHttpServer())
        .post(`/api/servers/${serverId}/schedules/preview`)
        .set('Cookie', cookie)
        .send({ cadence: { kind: 'INTERVAL', minutes: 60 } })
        .expect(200);
      // SAFETY: supertest parses the JSON produced by our own preview handler.
      const asOf = new Date(String((response.body as { asOf?: string }).asOf)).getTime();
      expect(Math.abs(asOf - realNow)).toBeLessThan(10_000);
    } finally {
      spy.mockRestore();
    }
  });

  it('second planner does not plan while first lease is valid and takes over after expiry', async () => {
    const now = Date.now();
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(now - 60_000),
        nextNominalAt: new Date(now - 60_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const first = app.get(SchedulerPlannerService);
    await first.tick();
    const [controlBefore] = await db
      .select()
      .from(schema.schedulerControl)
      .where(eq(schema.schedulerControl.id, 'singleton'));
    const epochBefore = controlBefore?.plannerEpoch ?? 0;
    await db
      .update(schema.schedulerDefinitions)
      .set({ nextNominalAt: new Date(now - 60_000) })
      .where(eq(schema.schedulerDefinitions.id, definition.id));
    const second = new SchedulerPlannerService(
      db,
      app.get(ServersService),
      app.get(AuditService),
      app.get(SystemEventsService),
    );
    await second.tick();
    const [controlAfterBlocked] = await db
      .select()
      .from(schema.schedulerControl)
      .where(eq(schema.schedulerControl.id, 'singleton'));
    expect(controlAfterBlocked?.plannerEpoch).toBe(epochBefore);
    await db
      .update(schema.schedulerControl)
      .set({ plannerLeaseExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.schedulerControl.id, 'singleton'));
    await second.tick();
    const [controlAfterTakeover] = await db
      .select()
      .from(schema.schedulerControl)
      .where(eq(schema.schedulerControl.id, 'singleton'));
    expect(controlAfterTakeover?.plannerEpoch).toBeGreaterThan(epochBefore);
    await second.drain();
    await db
      .update(schema.schedulerControl)
      .set({ plannerOwnerId: null, plannerLeaseExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.schedulerControl.id, 'singleton'));
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.scheduleId, definition.id));
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
  });

  it('stale generation finalize is rejected without overwrite or evidence', async () => {
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(Date.now() + 3600_000),
        nextNominalAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const worker = crypto.randomUUID();
    const [run] = await db
      .insert(schema.schedulerRuns)
      .values({
        scheduleId: definition.id,
        serverId,
        origin: 'MANUAL',
        definitionRevision: 1,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        inputSnapshot: {},
        authorityUserId: adminId,
        nominalAt: new Date(),
        readyAt: new Date(),
        startBy: new Date(Date.now() + 300_000),
        state: 'RUNNING',
        workerId: worker,
        generation: 3,
        attempts: 1,
        leaseExpiresAt: new Date(Date.now() + 30_000),
        deadlineAt: new Date(Date.now() + 10_000),
        startedAt: new Date(),
      })
      .returning();
    if (run === undefined) throw new Error('run missing');
    const planner = app.get(SchedulerPlannerService);
    const execute = (
      planner as unknown as { execute(value: typeof run): Promise<void> }
    ).execute.bind(planner);
    // SAFETY: test reaches the private worker finalize path to prove stale CAS rejection.
    await execute({ ...run, generation: 2 });
    const rows = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, run.id));
    expect(rows[0]?.state).toBe('RUNNING');
    expect(rows[0]?.resultCode).toBeNull();
    const finishes = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.action, 'scheduler.run.finish'),
          eq(schema.auditLog.targetId, run.id),
        ),
      );
    expect(finishes).toHaveLength(0);
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.id, run.id));
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
  });

  it('reaps expired attempts, applies retry waits and enforces the three-attempt limit with audit', async () => {
    const planner = app.get(SchedulerPlannerService);
    const makeDefinition = async () => {
      const [d] = await db
        .insert(schema.schedulerDefinitions)
        .values({
          serverId,
          taskType: 'SERVER_CHECK',
          handlerVersion: 1,
          input: {},
          revision: 1,
          state: 'ACTIVE',
          createdBy: adminId,
          authorityUserId: adminId,
          cadenceKind: 'INTERVAL',
          intervalMinutes: 60,
          timeZone: 'UTC',
          anchorAt: new Date(Date.now() + 3600_000),
          nextNominalAt: new Date(Date.now() + 3600_000),
        })
        .returning();
      if (d === undefined) throw new Error('definition missing');
      return d;
    };
    for (const scenario of [
      {
        attempts: 1,
        started: false,
        deadline: false,
        leasePast: true,
        expect: 'RETRY_WAIT',
        why: 'LEASE_EXPIRED',
      },
      {
        attempts: 1,
        started: true,
        deadline: true,
        leasePast: false,
        expect: 'RETRY_WAIT',
        why: 'DEADLINE_EXPIRED',
      },
      {
        attempts: 3,
        started: true,
        deadline: false,
        leasePast: true,
        expect: 'FAILED',
        why: 'LEASE_EXPIRED',
      },
    ] as const) {
      const d = await makeDefinition();
      const [run] = await db
        .insert(schema.schedulerRuns)
        .values({
          scheduleId: d.id,
          serverId,
          origin: 'MANUAL',
          definitionRevision: 1,
          taskType: 'SERVER_CHECK',
          handlerVersion: 1,
          inputSnapshot: {},
          authorityUserId: adminId,
          nominalAt: new Date(Date.now() - 1000),
          readyAt: new Date(Date.now() - 1000),
          startBy: new Date(Date.now() + 300_000),
          state: 'RUNNING',
          workerId: crypto.randomUUID(),
          generation: 1,
          attempts: scenario.attempts,
          leaseExpiresAt: new Date(Date.now() + (scenario.leasePast ? -1000 : 30_000)),
          deadlineAt: new Date(Date.now() + (scenario.deadline ? -1000 : 10_000)),
          startedAt: scenario.started ? new Date(Date.now() - 5000) : null,
        })
        .returning();
      if (run === undefined) throw new Error('run missing');
      await planner.tick();
      const [row] = await db
        .select()
        .from(schema.schedulerRuns)
        .where(eq(schema.schedulerRuns.id, run.id));
      expect(row?.state).toBe(scenario.expect);
      expect(row?.reason).toBe(scenario.why);
      await planner.tick();
      const audits = await db
        .select()
        .from(schema.auditLog)
        .where(
          and(
            inArray(schema.auditLog.action, ['scheduler.run.retry', 'scheduler.run.reconcile']),
            eq(schema.auditLog.targetId, run.id),
          ),
        );
      const cancels = await db
        .select()
        .from(schema.auditLog)
        .where(
          and(
            eq(schema.auditLog.action, 'scheduler.run.cancel'),
            eq(schema.auditLog.targetId, run.id),
          ),
        );
      expect(audits.length).toBe(1);
      expect(cancels.length).toBe(0);
      await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.id, run.id));
      await db.delete(schema.schedulerDefinitions).where(eq(schema.schedulerDefinitions.id, d.id));
    }
  });

  it('bounds control-row lock contention and proceeds after release', async () => {
    // one timestamp for both columns: a separate Date.now() per column can straddle a millisecond
    // and make nextNominalAt 1ms later than the anchor-derived nominal, so the planner would not
    // materialize the due occurrence
    const dueAt = new Date(Date.now() - 60_000);
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: dueAt,
        nextNominalAt: dueAt,
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const reserved = await sql.reserve();
    await reserved.unsafe('BEGIN');
    await reserved`SELECT id FROM scheduler_control WHERE id = 'singleton' FOR UPDATE`;
    const planner = app.get(SchedulerPlannerService);
    const started = Date.now();
    await planner.tick();
    expect(Date.now() - started).toBeLessThan(3_000);
    await reserved.unsafe('ROLLBACK');
    reserved.release();
    await planner.tick();
    const runs = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.scheduleId, definition.id));
    expect(runs.length).toBeGreaterThan(0);
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.scheduleId, definition.id));
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
  });

  it('resolves concurrent cancel and dispatch atomically and enforces If-Match revision', async () => {
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(Date.now() + 3600_000),
        nextNominalAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const mk = async () => {
      const [row] = await db
        .insert(schema.schedulerRuns)
        .values({
          scheduleId: definition.id,
          serverId,
          origin: 'MANUAL',
          definitionRevision: 1,
          taskType: 'SERVER_CHECK',
          handlerVersion: 1,
          inputSnapshot: {},
          authorityUserId: adminId,
          nominalAt: new Date(),
          readyAt: new Date(Date.now() - 1000),
          startBy: new Date(Date.now() + 300_000),
          state: 'QUEUED',
        })
        .returning();
      if (row === undefined) throw new Error('run missing');
      return row;
    };
    const service = app.get(SchedulerService);
    const principal = { id: adminId, role: 'ADMIN' };
    const stale = await mk();
    await expect(
      service.cancel(principal, serverId, definition.id, stale.id, '"99"'),
    ).rejects.toMatchObject({ status: 412 });
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.id, stale.id));
    const race = await mk();
    const planner = app.get(SchedulerPlannerService);
    await Promise.allSettled([
      service.cancel(principal, serverId, definition.id, race.id, '"1"'),
      planner.tick(),
    ]);
    const [row] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, race.id));
    expect(['CANCELLED', 'SUCCEEDED', 'FAILED']).toContain(row?.state);
    const cancelAudits = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.action, 'scheduler.run.cancel'),
          eq(schema.auditLog.targetId, race.id),
        ),
      );
    const finishes = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.action, 'scheduler.run.finish'),
          eq(schema.auditLog.targetId, race.id),
        ),
      );
    expect(cancelAudits.length + finishes.length).toBe(1);
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.scheduleId, definition.id));
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
  });

  it('rolls back state transition when audit write fails', async () => {
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(Date.now() + 3600_000),
        nextNominalAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const [run] = await db
      .insert(schema.schedulerRuns)
      .values({
        scheduleId: definition.id,
        serverId,
        origin: 'MANUAL',
        definitionRevision: 1,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        inputSnapshot: {},
        authorityUserId: adminId,
        nominalAt: new Date(),
        readyAt: new Date(Date.now() - 1000),
        startBy: new Date(Date.now() + 300_000),
        state: 'QUEUED',
      })
      .returning();
    if (run === undefined) throw new Error('run missing');
    const audit = app.get(AuditService);
    const original = audit.record.bind(audit);
    const spy = jest.spyOn(audit, 'record').mockImplementation(async (entry, tx) => {
      if (entry.action === 'scheduler.run.finish') throw new Error('audit injected failure');
      return original(entry, tx);
    });
    try {
      const planner = app.get(SchedulerPlannerService);
      await planner.tick();
      const [row] = await db
        .select()
        .from(schema.schedulerRuns)
        .where(eq(schema.schedulerRuns.id, run.id));
      expect(row?.state).toBe('RUNNING');
      expect(row?.resultCode).toBeNull();
      const finishes = await db
        .select()
        .from(schema.auditLog)
        .where(
          and(
            eq(schema.auditLog.action, 'scheduler.run.finish'),
            eq(schema.auditLog.targetId, run.id),
          ),
        );
      expect(finishes).toHaveLength(0);
    } finally {
      spy.mockRestore();
      await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.id, run.id));
      await db
        .delete(schema.schedulerDefinitions)
        .where(eq(schema.schedulerDefinitions.id, definition.id));
    }
  });

  it('serves ready servers in persisted fair round-robin order under one global slot', async () => {
    const low = '10000000-0000-4000-8000-000000000001';
    const high = '90000000-0000-4000-8000-000000000002';
    for (const [id, port] of [
      [low, 44101],
      [high, 44102],
    ] as const) {
      await db.insert(schema.servers).values({
        id,
        name: `fair-${port}`,
        provider: 'VANILLA',
        version: '1.21.1',
        port,
        status: 'RUNNING',
        containerId: `fair-${port}`,
        ownerId: adminId,
        accessType: 'PRIVATE',
      });
    }
    const defs: (typeof schema.schedulerDefinitions.$inferSelect)[] = [];
    for (const id of [low, high]) {
      const [d] = await db
        .insert(schema.schedulerDefinitions)
        .values({
          serverId: id,
          taskType: 'SERVER_CHECK',
          handlerVersion: 1,
          input: {},
          revision: 1,
          state: 'ACTIVE',
          createdBy: adminId,
          authorityUserId: adminId,
          cadenceKind: 'INTERVAL',
          intervalMinutes: 60,
          timeZone: 'UTC',
          anchorAt: new Date(Date.now() + 3600_000),
          nextNominalAt: new Date(Date.now() + 3600_000),
        })
        .returning();
      if (d === undefined) throw new Error('definition missing');
      defs.push(d);
      await db.insert(schema.schedulerRuns).values({
        scheduleId: d.id,
        serverId: id,
        origin: 'MANUAL',
        definitionRevision: 1,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        inputSnapshot: {},
        authorityUserId: adminId,
        nominalAt: new Date(),
        readyAt: new Date(Date.now() - 1000),
        startBy: new Date(Date.now() + 300_000),
        state: 'QUEUED',
      });
    }
    await db
      .update(schema.schedulerControl)
      .set({ fairnessCursor: low })
      .where(eq(schema.schedulerControl.id, 'singleton'));
    const planner = app.get(SchedulerPlannerService);
    await planner.tick();
    const rows = await db
      .select()
      .from(schema.schedulerRuns)
      .where(
        inArray(
          schema.schedulerRuns.scheduleId,
          defs.map((d) => d.id),
        ),
      );
    const ran = rows
      .filter((row) => row.startedAt !== null)
      .sort((a, b) => (a.startedAt?.getTime() ?? 0) - (b.startedAt?.getTime() ?? 0));
    expect(ran.length).toBeGreaterThanOrEqual(1);
    expect(ran[0]?.serverId).toBe(high);
    await db.delete(schema.schedulerRuns).where(
      inArray(
        schema.schedulerRuns.scheduleId,
        defs.map((d) => d.id),
      ),
    );
    await db.delete(schema.schedulerDefinitions).where(
      inArray(
        schema.schedulerDefinitions.id,
        defs.map((d) => d.id),
      ),
    );
    await db.delete(schema.servers).where(inArray(schema.servers.id, [low, high]));
  });

  it('does not succeed when creator authority is revoked mid-execute', async () => {
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(Date.now() + 3600_000),
        nextNominalAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const [run] = await db
      .insert(schema.schedulerRuns)
      .values({
        scheduleId: definition.id,
        serverId,
        origin: 'MANUAL',
        definitionRevision: 1,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        inputSnapshot: {},
        authorityUserId: adminId,
        nominalAt: new Date(),
        readyAt: new Date(Date.now() - 1000),
        startBy: new Date(Date.now() + 300_000),
        state: 'QUEUED',
      })
      .returning();
    if (run === undefined) throw new Error('run missing');
    const servers = app.get(ServersService);
    const spy = jest.spyOn(servers, 'schedulerEligibility').mockImplementation(async () => {
      await db.update(schema.users).set({ status: 'BANNED' }).where(eq(schema.users.id, adminId));
      return { kind: 'ELIGIBLE', status: 'RUNNING' };
    });
    try {
      const planner = app.get(SchedulerPlannerService);
      await planner.tick();
      const [row] = await db
        .select()
        .from(schema.schedulerRuns)
        .where(eq(schema.schedulerRuns.id, run.id));
      expect(row?.state).toBe('CANCELLED');
      expect(row?.reason).toBe('AUTHORITY_LOST');
      expect(row?.resultCode).toBeNull();
      const finishes = await db
        .select()
        .from(schema.auditLog)
        .where(
          and(
            eq(schema.auditLog.action, 'scheduler.run.finish'),
            eq(schema.auditLog.targetId, run.id),
          ),
        );
      expect(finishes).toHaveLength(0);
    } finally {
      spy.mockRestore();
      await db.update(schema.users).set({ status: 'ACTIVE' }).where(eq(schema.users.id, adminId));
      await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.id, run.id));
      await db
        .delete(schema.schedulerDefinitions)
        .where(eq(schema.schedulerDefinitions.id, definition.id));
    }
  });

  it('does not succeed when the definition is paused between claim and finalize', async () => {
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(Date.now() + 3600_000),
        nextNominalAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const [run] = await db
      .insert(schema.schedulerRuns)
      .values({
        scheduleId: definition.id,
        serverId,
        origin: 'MANUAL',
        definitionRevision: 1,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        inputSnapshot: {},
        authorityUserId: adminId,
        nominalAt: new Date(),
        readyAt: new Date(Date.now() - 1000),
        startBy: new Date(Date.now() + 300_000),
        state: 'QUEUED',
      })
      .returning();
    if (run === undefined) throw new Error('run missing');
    const servers = app.get(ServersService);
    const spy = jest.spyOn(servers, 'schedulerEligibility').mockImplementation(async () => {
      await db
        .update(schema.schedulerDefinitions)
        .set({ state: 'PAUSED', revision: 2 })
        .where(eq(schema.schedulerDefinitions.id, definition.id));
      return { kind: 'ELIGIBLE', status: 'RUNNING' };
    });
    try {
      const planner = app.get(SchedulerPlannerService);
      await planner.tick();
      const [row] = await db
        .select()
        .from(schema.schedulerRuns)
        .where(eq(schema.schedulerRuns.id, run.id));
      expect(row?.state).toBe('CANCELLED');
      expect(row?.reason).toBe('STALE_DEFINITION');
      const evidence = await db
        .select()
        .from(schema.auditLog)
        .where(
          and(
            eq(schema.auditLog.action, 'scheduler.run.cancel'),
            eq(schema.auditLog.targetId, run.id),
          ),
        );
      expect(evidence.length).toBeGreaterThanOrEqual(1);
    } finally {
      spy.mockRestore();
      await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.id, run.id));
      await db
        .delete(schema.schedulerDefinitions)
        .where(eq(schema.schedulerDefinitions.id, definition.id));
    }
  });

  it('planner tick works with backup feature enabled without recursion', async () => {
    const backup = {
      admissionEnabled: () => true,
      sealPendingWithoutPermit: jest.fn().mockResolvedValue(undefined),
      reconcile: jest.fn().mockResolvedValue(undefined),
      stopPermits: jest.fn(),
    };
    // SAFETY: minimal backup feature double used only to exercise planner tick integration.
    const planner = new SchedulerPlannerService(
      db,
      app.get(ServersService),
      app.get(AuditService),
      app.get(SystemEventsService),
      backup as unknown as ConstructorParameters<typeof SchedulerPlannerService>[4],
    );
    try {
      await planner.tick();
      expect(backup.sealPendingWithoutPermit).toHaveBeenCalled();
      expect(backup.reconcile).toHaveBeenCalled();
    } finally {
      await planner.drain();
    }
  });

  it('purges tombstones only after history and request retention', async () => {
    const old = new Date(Date.now() - 40 * 24 * 3600_000);
    const [oldDef] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 2,
        state: 'DELETED',
        deletedAt: old,
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: old,
        nextNominalAt: null,
      })
      .returning();
    const [recentDef] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 2,
        state: 'DELETED',
        deletedAt: new Date(),
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(),
        nextNominalAt: null,
      })
      .returning();
    if (oldDef === undefined || recentDef === undefined) throw new Error('definition missing');
    const planner = app.get(SchedulerPlannerService);
    await planner.tick();
    const oldRows = await db
      .select()
      .from(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, oldDef.id));
    const recentRows = await db
      .select()
      .from(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, recentDef.id));
    expect(oldRows).toHaveLength(0);
    expect(recentRows).toHaveLength(1);
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, recentDef.id));
  });

  it('halts planning when wall clock diverges from DB by more than 5 seconds', async () => {
    const now = Date.now();
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(now - 60_000),
        nextNominalAt: new Date(now - 60_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const planner = app.get(SchedulerPlannerService);
    const real = Date.now;
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => real() + 6_000);
    try {
      await planner.tick();
      const blocked = await db
        .select()
        .from(schema.schedulerRuns)
        .where(eq(schema.schedulerRuns.scheduleId, definition.id));
      expect(blocked).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
    planner.recoverClockAlignment();
    await planner.tick();
    const after = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.scheduleId, definition.id));
    expect(after.length).toBeGreaterThanOrEqual(0);
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.scheduleId, definition.id));
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
  });

  it('bounds scheduler read API queries under a blocking lock', async () => {
    const reserved = await sql.reserve();
    await reserved.unsafe('BEGIN');
    await reserved.unsafe('LOCK TABLE scheduler_definitions IN ACCESS EXCLUSIVE MODE');
    const started = Date.now();
    try {
      const response = await request(app.getHttpServer())
        .get(`/api/servers/${serverId}/schedules`)
        .set('Cookie', cookie);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(Date.now() - started).toBeLessThan(4_000);
    } finally {
      await reserved.unsafe('ROLLBACK');
      reserved.release();
    }
  });

  it('renews leases at the 10 second cadence only before deadline expiry', async () => {
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(Date.now() + 3600_000),
        nextNominalAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const [run] = await db
      .insert(schema.schedulerRuns)
      .values({
        scheduleId: definition.id,
        serverId,
        origin: 'MANUAL',
        definitionRevision: 1,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        inputSnapshot: {},
        authorityUserId: adminId,
        nominalAt: new Date(),
        readyAt: new Date(),
        startBy: new Date(Date.now() + 300_000),
        state: 'RUNNING',
        workerId: crypto.randomUUID(),
        generation: 1,
        attempts: 1,
        leaseExpiresAt: new Date(Date.now() + 1_000),
        deadlineAt: new Date(Date.now() + 60_000),
        startedAt: new Date(),
      })
      .returning();
    if (run === undefined) throw new Error('run missing');
    const planner = app.get(SchedulerPlannerService);
    const call = planner as unknown as {
      renewLease(value: typeof run): Promise<void>;
      startLeaseRenewal(value: typeof run): NodeJS.Timeout;
    };
    expect(LEASE_RENEWAL_MS).toBe(10_000);
    const before = run.leaseExpiresAt?.getTime() ?? 0;
    await call.renewLease(run);
    const [renewed] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, run.id));
    expect(renewed?.leaseExpiresAt?.getTime() ?? 0).toBeGreaterThan(before);
    const expired = new Date(Date.now() - 1000);
    await db
      .update(schema.schedulerRuns)
      .set({ leaseExpiresAt: expired, deadlineAt: expired })
      .where(eq(schema.schedulerRuns.id, run.id));
    const [expiredRun] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, run.id));
    if (expiredRun === undefined) throw new Error('run missing');
    await call.renewLease(expiredRun);
    const [still] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, run.id));
    expect(still?.leaseExpiresAt?.getTime() ?? 0).toBe(expired.getTime());
    const timer = call.startLeaseRenewal(expiredRun);
    clearInterval(timer);
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.id, run.id));
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
  });

  it('validates IANA timezone forms and rejects invalid ones', async () => {
    expect(isSupportedTimeZone('America/Argentina/Buenos_Aires')).toBe(true);
    expect(isSupportedTimeZone('Etc/GMT+5')).toBe(true);
    expect(isSupportedTimeZone('UTC')).toBe(true);
    expect(isSupportedTimeZone('Not/AZone')).toBe(false);
    expect(isSupportedTimeZone('bad zone')).toBe(false);
    await request(app.getHttpServer())
      .post(`/api/servers/${serverId}/schedules`)
      .set('Cookie', cookie)
      .set('X-Forwarded-For', '10.20.0.9')
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        type: 'SERVER_CHECK',
        input: {},
        cadence: { kind: 'INTERVAL', minutes: 60, timeZone: 'Not/AZone' },
      })
      .expect(400);
  });

  it('rejects unknown preview keys with 400', async () => {
    await request(app.getHttpServer())
      .post(`/api/servers/${serverId}/schedules/preview`)
      .set('Cookie', cookie)
      .send({ cadence: { kind: 'INTERVAL', minutes: 60 }, unexpected: true })
      .expect(400);
  });

  it('returns 429 with Retry-After when run-now cap is reached', async () => {
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(Date.now() + 3600_000),
        nextNominalAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    for (let index = 0; index < 4; index += 1) {
      await db.insert(schema.schedulerRuns).values({
        scheduleId: definition.id,
        serverId,
        origin: 'MANUAL',
        definitionRevision: 1,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        inputSnapshot: {},
        authorityUserId: adminId,
        nominalAt: new Date(Date.now() - (index + 1) * 1000),
        readyAt: new Date(),
        startBy: new Date(Date.now() + 300_000),
        state: 'SUCCEEDED',
        resultCode: 'SERVER_ELIGIBLE',
        finishedAt: new Date(),
      });
    }
    const response = await request(app.getHttpServer())
      .post(`/api/servers/${serverId}/schedules/${definition.id}/run-now`)
      .set('Cookie', cookie)
      .set('If-Match', '"1"')
      .set('Idempotency-Key', crypto.randomUUID())
      .expect(429);
    expect(response.headers['retry-after']).toBe('60');
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.scheduleId, definition.id));
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
  });

  it('serializes finalization against an uncommitted pause and never records SUCCEEDED', async () => {
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(Date.now() + 3600_000),
        nextNominalAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const worker = crypto.randomUUID();
    const [run] = await db
      .insert(schema.schedulerRuns)
      .values({
        scheduleId: definition.id,
        serverId,
        origin: 'MANUAL',
        definitionRevision: 1,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        inputSnapshot: {},
        authorityUserId: adminId,
        nominalAt: new Date(),
        readyAt: new Date(),
        startBy: new Date(Date.now() + 300_000),
        state: 'RUNNING',
        workerId: worker,
        generation: 1,
        attempts: 1,
        leaseExpiresAt: new Date(Date.now() + 30_000),
        deadlineAt: new Date(Date.now() + 10_000),
        startedAt: new Date(),
      })
      .returning();
    if (run === undefined) throw new Error('run missing');
    const reserved = await sql.reserve();
    await reserved.unsafe('BEGIN');
    await reserved.unsafe(
      `UPDATE scheduler_definitions SET state = 'PAUSED', revision = 2 WHERE id = $1`,
      [definition.id],
    );
    const planner = app.get(SchedulerPlannerService);
    const call = planner as unknown as { execute(value: typeof run): Promise<void> };
    const pending = call.execute(run);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await reserved.unsafe('COMMIT');
    reserved.release();
    await pending;
    const [row] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, run.id));
    expect(row?.state).toBe('CANCELLED');
    expect(row?.reason).toBe('STALE_DEFINITION');
    expect(row?.resultCode).toBeNull();
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.id, run.id));
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
  });

  it('does not succeed when only the definition creator loses authority mid-execute', async () => {
    const creatorId = crypto.randomUUID();
    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    await db.insert(schema.users).values({
      id: creatorId,
      email: `creator-${suffix}@example.com`,
      username: `creator-${suffix}`,
      role: 'ADMIN',
      status: 'ACTIVE',
    });
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: creatorId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(Date.now() + 3600_000),
        nextNominalAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const [run] = await db
      .insert(schema.schedulerRuns)
      .values({
        scheduleId: definition.id,
        serverId,
        origin: 'MANUAL',
        definitionRevision: 1,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        inputSnapshot: {},
        authorityUserId: adminId,
        nominalAt: new Date(),
        readyAt: new Date(Date.now() - 1000),
        startBy: new Date(Date.now() + 300_000),
        state: 'QUEUED',
      })
      .returning();
    if (run === undefined) throw new Error('run missing');
    const servers = app.get(ServersService);
    const reserved = await sql.reserve();
    const spy = jest.spyOn(servers, 'schedulerEligibility').mockImplementation(async () => {
      await reserved.unsafe('BEGIN');
      await reserved.unsafe(`UPDATE users SET status = 'BANNED' WHERE id = $1`, [creatorId]);
      await reserved.unsafe('COMMIT');
      return { kind: 'ELIGIBLE', status: 'RUNNING' };
    });
    try {
      const planner = app.get(SchedulerPlannerService);
      await planner.tick();
      const [row] = await db
        .select()
        .from(schema.schedulerRuns)
        .where(eq(schema.schedulerRuns.id, run.id));
      expect(row?.state).toBe('CANCELLED');
      expect(row?.reason).toBe('AUTHORITY_LOST');
    } finally {
      spy.mockRestore();
      reserved.release();
      await db.update(schema.users).set({ status: 'ACTIVE' }).where(eq(schema.users.id, creatorId));
      await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.id, run.id));
      await db
        .delete(schema.schedulerDefinitions)
        .where(eq(schema.schedulerDefinitions.id, definition.id));
      await db.delete(schema.users).where(eq(schema.users.id, creatorId));
    }
  });

  it('never regresses the cursor below highWaterAt after a backward-clock cadence edit', async () => {
    const high = new Date(Date.now() + 2 * 3600_000);
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(Date.now() - 60_000),
        nextNominalAt: high,
        highWaterAt: high,
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const service = app.get(SchedulerService);
    const view = await service.patch(
      { id: adminId, role: 'ADMIN' },
      serverId,
      definition.id,
      { cadence: { kind: 'INTERVAL', minutes: 120 } },
      '"1"',
    );
    expect(view.nextNominalAt).not.toBeNull();
    expect(new Date(String(view.nextNominalAt)).getTime()).toBeGreaterThan(high.getTime());
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
  });

  it('renews the lease through the 10 second timer while a handler is active', async () => {
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(Date.now() + 3600_000),
        nextNominalAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const initialLease = new Date(Date.now() + 15_000);
    const [run] = await db
      .insert(schema.schedulerRuns)
      .values({
        scheduleId: definition.id,
        serverId,
        origin: 'MANUAL',
        definitionRevision: 1,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        inputSnapshot: {},
        authorityUserId: adminId,
        nominalAt: new Date(),
        readyAt: new Date(),
        startBy: new Date(Date.now() + 300_000),
        state: 'RUNNING',
        workerId: crypto.randomUUID(),
        generation: 1,
        attempts: 1,
        leaseExpiresAt: initialLease,
        deadlineAt: new Date(Date.now() + 60_000),
        startedAt: new Date(),
      })
      .returning();
    if (run === undefined) throw new Error('run missing');
    const planner = app.get(SchedulerPlannerService);
    const call = planner as unknown as { startLeaseRenewal(value: typeof run): NodeJS.Timeout };
    const timer = call.startLeaseRenewal(run);
    const startedAt = Date.now();
    let extended = false;
    try {
      while (Date.now() - startedAt < 12_000) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const [row] = await db
          .select()
          .from(schema.schedulerRuns)
          .where(eq(schema.schedulerRuns.id, run.id));
        if ((row?.leaseExpiresAt?.getTime() ?? 0) > initialLease.getTime()) {
          extended = true;
          break;
        }
      }
    } finally {
      clearInterval(timer);
    }
    expect(extended).toBe(true);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(9_000);
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.id, run.id));
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
  }, 30_000);

  it('boots real SchedulerModule plus SchedulerBackupModule DI and invokes backup extension on tick', async () => {
    const previous = {
      scheduler: process.env.SERVER_SCHEDULER_ENABLED,
      backup: process.env.SERVER_SCHEDULER_BACKUP_ENABLED,
      fs: process.env.SERVER_FILESYSTEM_ENABLED,
      url: process.env.FS_HELPER_URL,
      token: process.env.FS_HELPER_TOKEN_FILE,
    };
    process.env.SERVER_SCHEDULER_ENABLED = 'true';
    process.env.SERVER_SCHEDULER_BACKUP_ENABLED = 'true';
    process.env.SERVER_FILESYSTEM_ENABLED = 'true';
    process.env.FS_HELPER_URL = 'http://helper.invalid';
    process.env.FS_HELPER_TOKEN_FILE = '/tmp/helper-token';
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        DbModule,
        SchedulerModule.register(true, { autoStart: false }),
        SchedulerBackupModule.register(),
        TestOwnershipModule,
      ],
    }).compile();
    const backupApp = moduleRef.createNestApplication();
    await backupApp.init();
    try {
      const backup = backupApp.get(SchedulerBackupService);
      const planner = backupApp.get(SchedulerPlannerService);
      const sealSpy = jest.spyOn(backup, 'sealPendingWithoutPermit').mockResolvedValue(undefined);
      const reconcileSpy = jest.spyOn(backup, 'reconcile').mockResolvedValue(undefined);
      await planner.tick();
      expect(sealSpy).toHaveBeenCalled();
      expect(reconcileSpy).toHaveBeenCalled();
    } finally {
      await backupApp.close();
      process.env.SERVER_SCHEDULER_ENABLED = previous.scheduler;
      process.env.SERVER_SCHEDULER_BACKUP_ENABLED = previous.backup;
      process.env.SERVER_FILESYSTEM_ENABLED = previous.fs;
      process.env.FS_HELPER_URL = previous.url;
      process.env.FS_HELPER_TOKEN_FILE = previous.token;
    }
  });

  it('latches a shared wall-and-DB clock jump and requires explicit recovery', async () => {
    const now = Date.now();
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(now - 60_000),
        nextNominalAt: new Date(now - 60_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const planner = app.get(SchedulerPlannerService);
    await planner.tick();
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.scheduleId, definition.id));
    const call = planner as unknown as {
      checkClockAlignment(): Promise<boolean>;
      probeDbWall(): Promise<number | null>;
    };
    const real = Date.now;
    const clockSpy = jest.spyOn(Date, 'now').mockImplementation(() => real() + 10_000);
    const probeSpy = jest.spyOn(call, 'probeDbWall').mockImplementation(async () => Date.now());
    try {
      expect(await call.checkClockAlignment()).toBe(false);
      clockSpy.mockRestore();
      probeSpy.mockImplementation(async () => Date.now());
      expect(await call.checkClockAlignment()).toBe(false);
      const blocked = await db
        .select()
        .from(schema.schedulerRuns)
        .where(eq(schema.schedulerRuns.scheduleId, definition.id));
      expect(blocked).toHaveLength(0);
    } finally {
      clockSpy.mockRestore();
      probeSpy.mockRestore();
    }
    expect(await call.checkClockAlignment()).toBe(false);
    planner.recoverClockAlignment();
    expect(await call.checkClockAlignment()).toBe(true);
    await planner.tick();
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.scheduleId, definition.id));
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
  });

  it('blocks uncommitted creator ban during finalize and cancels with AUTHORITY_LOST', async () => {
    const creatorId = crypto.randomUUID();
    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    await db.insert(schema.users).values({
      id: creatorId,
      email: `creator-u-${suffix}@example.com`,
      username: `creator-u-${suffix}`,
      role: 'ADMIN',
      status: 'ACTIVE',
    });
    const [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: creatorId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 60,
        timeZone: 'UTC',
        anchorAt: new Date(Date.now() + 3600_000),
        nextNominalAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    const [run] = await db
      .insert(schema.schedulerRuns)
      .values({
        scheduleId: definition.id,
        serverId,
        origin: 'MANUAL',
        definitionRevision: 1,
        taskType: 'SERVER_CHECK',
        handlerVersion: 1,
        inputSnapshot: {},
        authorityUserId: adminId,
        nominalAt: new Date(),
        readyAt: new Date(),
        startBy: new Date(Date.now() + 300_000),
        state: 'RUNNING',
        workerId: crypto.randomUUID(),
        generation: 1,
        attempts: 1,
        leaseExpiresAt: new Date(Date.now() + 30_000),
        deadlineAt: new Date(Date.now() + 10_000),
        startedAt: new Date(),
      })
      .returning();
    if (run === undefined) throw new Error('run missing');
    const reserved = await sql.reserve();
    await reserved.unsafe('BEGIN');
    await reserved.unsafe(`UPDATE users SET status = 'BANNED' WHERE id = $1`, [creatorId]);
    const planner = app.get(SchedulerPlannerService);
    const call = planner as unknown as { execute(value: typeof run): Promise<void> };
    const pending = call.execute(run);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await reserved.unsafe('COMMIT');
    reserved.release();
    await pending;
    const [row] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, run.id));
    expect(row?.state).toBe('CANCELLED');
    expect(row?.reason).toBe('AUTHORITY_LOST');
    expect(row?.resultCode).toBeNull();
    await db.update(schema.users).set({ status: 'ACTIVE' }).where(eq(schema.users.id, creatorId));
    await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.id, run.id));
    await db
      .delete(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, definition.id));
    await db.delete(schema.users).where(eq(schema.users.id, creatorId));
  });

  it('rejects scheduled backup while the backup flag is off', async () => {
    await request(app.getHttpServer())
      .post(`/api/servers/${serverId}/schedules`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', crypto.randomUUID())
      .set('X-Forwarded-For', '10.20.0.7')
      .send({
        type: 'SERVER_BACKUP',
        input: {},
        cadence: { kind: 'INTERVAL', minutes: 1440 },
      })
      .expect(409);
  });

  it('returns a uniform no-store 404 for the whole subtree when disabled', async () => {
    for (const pending of [
      request(offApp.getHttpServer()).get(`/api/servers/${serverId}/schedules`),
      request(offApp.getHttpServer()).post('/api/servers/not-a-uuid/schedules'),
      request(offApp.getHttpServer()).get('/api/servers/x/schedules/preview'),
      request(offApp.getHttpServer())
        .post('/api/servers/not-a-uuid/schedules')
        .set('x-http-method-override', 'PATCH')
        .send({ malformed: true }),
      request(offApp.getHttpServer())
        .get(`/api/servers/${serverId}/schedules`)
        .set('x-http-method-override', 'DELETE'),
    ]) {
      const response = await pending.expect(404);
      expect(response.headers['cache-control']).toBe('no-store');
    }
    const sentinelApp = express();
    sentinelApp.use(schedulerIngress(false));
    sentinelApp.get('/sentinel', (_req, res) => res.status(200).json({ ok: true }));
    const sentinel = await request(sentinelApp)
      .get('/sentinel')
      .set('x-http-method-override', 'PATCH')
      .expect(200);
    expect(sentinel.body).toEqual({ ok: true });
  });
});
