import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type INestApplication } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test, type TestingModule } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import cookieParser from 'cookie-parser';
import { eq } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import request from 'supertest';
import { z } from 'zod';
import { AuthModule } from '../src/auth/auth.module';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../src/auth/guards/permissions.guard';
import { RolesGuard } from '../src/auth/guards/roles.guard';
import { ThrottlerExceptionFilter } from '../src/common/filters/throttler-exception.filter';
import { CsrfOriginGuard } from '../src/common/guards/csrf-origin.guard';
import { DbModule } from '../src/db/db.module';
import * as schema from '../src/db/schema';
import {
  NOTIFICATIONS_SMTP_SEND,
  NotificationDeliveryService,
} from '../src/notifications/notification-delivery.service';
import { NotificationIntakeService } from '../src/notifications/notification-intake.service';
import { notificationsIngress } from '../src/notifications/notifications.ingress';
import { NotificationsModule } from '../src/notifications/notifications.module';
import { type SmtpSendRequest, sendSmtp } from '../src/notifications/smtp-transport';
import { SystemEventsService } from '../src/system-events/system-events.service';
import { type SmtpFixture, startSmtpFixture } from './support/smtp-fixture';

const LOOPBACK = [{ address: '127.0.0.1', prefix: 32, family: 4 as const }];
const SMTP_USERNAME = 'relay-user';
const SMTP_CANARY = 'smtp-canary-secret-5d7b0e';
const SMTP_FROM = 'notify@example.com';
const SMTP_HOST = 'relay.test.invalid';
const PUBLIC_URL = 'https://panel.example.com';

interface NotificationEnv {
  SERVER_NOTIFICATIONS_ENABLED: string;
  SERVER_NOTIFICATIONS_SMTP_ENABLED: string;
  NOTIFICATIONS_SMTP_HOST: string;
  NOTIFICATIONS_SMTP_PORT: string;
  NOTIFICATIONS_SMTP_FROM: string;
  NOTIFICATIONS_SMTP_ALLOWED_IPS: string;
  NOTIFICATIONS_SMTP_USERNAME: string;
  NOTIFICATIONS_SMTP_PASSWORD_FILE: string;
  NOTIFICATIONS_SMTP_CONFIG_REVISION: string;
  NOTIFICATIONS_PUBLIC_URL: string;
}

const buildApp = async (
  env: NotificationEnv,
  fixture: () => SmtpFixture,
  emailFlag: boolean,
): Promise<INestApplication> => {
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  const transport = (request: SmtpSendRequest) => {
    const active = fixture();
    return sendSmtp({
      ...request,
      port: active.port,
      caPem: active.certPem,
      allowedIps: LOOPBACK,
      resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
    });
  };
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
  })
    .overrideProvider(NOTIFICATIONS_SMTP_SEND)
    .useValue(transport)
    .compile();
  const app = moduleFixture.createNestApplication();
  app.use(notificationsIngress(true, emailFlag));
  app.use(cookieParser());
  app.setGlobalPrefix('api');
  await app.init();
  // Stop background loops so each test drives intake/delivery explicitly.
  app.get(NotificationDeliveryService).onModuleDestroy();
  app.get(NotificationIntakeService).onModuleDestroy();
  return app;
};

describe('Notifications increment B SMTP (PostgreSQL e2e, fake peer)', () => {
  let adminSql: postgres.Sql;
  let sql: postgres.Sql;
  let db: PostgresJsDatabase<typeof schema>;
  let mainApp: INestApplication;
  let offEmailApp: INestApplication;
  let delivery: NotificationDeliveryService;
  let intake: NotificationIntakeService;
  let fixture: SmtpFixture | null = null;
  const activeFixture = (): SmtpFixture => {
    if (fixture === null) throw new Error('smtp fixture not started');
    return fixture;
  };
  const setFixture = (next: SmtpFixture | null): void => {
    fixture = next;
  };
  let tempDir: string;
  let secretFile: string;
  let originalEnv: Record<string, string>;
  let baseEnv: NotificationEnv;
  let userId: string;
  let otherId: string;
  let serverId: string;
  let serverIds: string[];
  let cookie: string;
  let userEmail: string;
  const serverName = 'smtp-open-server';

  const resetMail = async (): Promise<void> => {
    if (fixture !== null) {
      await fixture.close();
      setFixture(null);
    }
    setFixture(
      await startSmtpFixture({
        implicitTls: true,
        auth: { username: SMTP_USERNAME, password: SMTP_CANARY },
      }),
    );
    activeFixture().reset();
  };

  const resetControl = async (): Promise<void> => {
    await sql`
      UPDATE notification_control
      SET source_xid = NULL, source_seq = 0, activation_xid = NULL, leader_owner = NULL,
          lease_expires_at = NULL, email_activation_xid = NULL, email_activation_revision = NULL,
          delivery_owner = NULL, delivery_lease_expires_at = NULL
      WHERE id = 'singleton'
    `;
  };

  const emitLifecycle = async (
    app: INestApplication,
    targetId: string,
    from = 'STARTING',
    to = 'RUNNING',
  ): Promise<void> => {
    await app.get(SystemEventsService).emit({
      type: 'server.status.changed',
      targetType: 'server',
      targetId,
      payload: { from, to },
    });
  };

  const runIntake = async (service: NotificationIntakeService): Promise<void> => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const worked = await service.runOnce();
      if (!worked) break;
    }
  };

  const extractCode = (message: string): string => {
    const match = /([A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4})/u.exec(message);
    if (match?.[1] === undefined) throw new Error('verification code missing');
    return match[1];
  };

  const preferencesResponse = z.object({ version: z.number() });
  const maintenanceOutput = z.object({
    ok: z.boolean(),
    counts: z.record(z.string(), z.number()),
  });

  const preferencesEtags = async (app: INestApplication): Promise<{ version: number }> => {
    const current = await request(app.getHttpServer())
      .get('/api/notifications/preferences')
      .set('Cookie', cookie)
      .expect(200);
    return preferencesResponse.parse(current.body);
  };

  const enableEmailPreferences = async (app: INestApplication): Promise<void> => {
    const { version } = await preferencesEtags(app);
    await request(app.getHttpServer())
      .put('/api/notifications/preferences')
      .set('Cookie', cookie)
      .set('If-Match', `"${version}"`)
      .send({
        inAppEnabled: true,
        emailEnabled: true,
        rules: serverIds.map((id) => ({
          topic: 'SERVER_LIFECYCLE',
          serverId: id,
          inApp: true,
          email: true,
        })),
      })
      .expect(200);
  };

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (url === undefined) throw new Error('TEST_DATABASE_URL missing');
    process.env.DATABASE_URL = url;
    process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
    process.env.JWT_SECRET ??= 'e2e-jwt-secret-must-be-at-least-some-characters-long';
    process.env.JWT_EXPIRES_IN ??= '15m';
    process.env.JWT_REFRESH_EXPIRES_IN ??= '7d';
    process.env.CORS_ORIGIN ??= 'http://localhost:3001';
    originalEnv = {};
    adminSql = postgres(url, { max: 2 });
    sql = postgres(url, { max: 4 });
    db = drizzle(sql, { schema });

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notif-smtp-e2e-'));
    secretFile = path.join(tempDir, 'smtp-password');
    fs.writeFileSync(secretFile, `${SMTP_CANARY}\n`, { mode: 0o600 });
    fs.chmodSync(secretFile, 0o600);

    baseEnv = {
      SERVER_NOTIFICATIONS_ENABLED: 'true',
      SERVER_NOTIFICATIONS_SMTP_ENABLED: 'true',
      NOTIFICATIONS_SMTP_HOST: SMTP_HOST,
      NOTIFICATIONS_SMTP_PORT: '465',
      NOTIFICATIONS_SMTP_FROM: SMTP_FROM,
      NOTIFICATIONS_SMTP_ALLOWED_IPS: '8.8.8.8/32',
      NOTIFICATIONS_SMTP_USERNAME: SMTP_USERNAME,
      NOTIFICATIONS_SMTP_PASSWORD_FILE: secretFile,
      NOTIFICATIONS_SMTP_CONFIG_REVISION: 'r1',
      NOTIFICATIONS_PUBLIC_URL: PUBLIC_URL,
    } satisfies NotificationEnv;
    const envKeys = Object.keys(baseEnv);
    for (const key of envKeys) originalEnv[key] = process.env[key] ?? '';

    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    userId = crypto.randomUUID();
    otherId = crypto.randomUUID();
    serverIds = Array.from({ length: 4 }, () => crypto.randomUUID());
    serverId = serverIds[0] ?? crypto.randomUUID();
    userEmail = `smtp-${suffix}@example.com`;
    await db.insert(schema.users).values([
      {
        id: userId,
        email: userEmail,
        username: `smtp-${suffix}`,
        role: 'USER',
        status: 'ACTIVE',
      },
      {
        id: otherId,
        email: `smtp-other-${suffix}@example.com`,
        username: `smtp-other-${suffix}`,
        role: 'USER',
        status: 'ACTIVE',
      },
    ]);
    await db.insert(schema.servers).values(
      serverIds.map((id, index) => ({
        id,
        name: `${serverName}-${index}`,
        provider: 'VANILLA' as const,
        version: '1.21.1',
        port: 48000 + index * 50 + Math.floor(Math.random() * 40),
        status: 'RUNNING' as const,
        ownerId: userId,
        accessType: 'OPEN' as const,
      })),
    );
    await sql`DELETE FROM notification_rate_buckets`;
    await sql`DELETE FROM notification_deliveries`;
    await sql`DELETE FROM notification_email_challenges`;
    await sql`DELETE FROM notification_email_contacts`;
    await sql`DELETE FROM notification_inbox WHERE user_id IN (${userId}, ${otherId})`;
    await resetControl();

    await resetMail();
    offEmailApp = await buildApp(
      { ...baseEnv, SERVER_NOTIFICATIONS_SMTP_ENABLED: 'false' },
      activeFixture,
      false,
    );
    mainApp = await buildApp(baseEnv, activeFixture, true);
    delivery = mainApp.get(NotificationDeliveryService);
    intake = mainApp.get(NotificationIntakeService);
    const jwt = mainApp.get(JwtService);
    cookie = `access_token=${await jwt.signAsync({ sub: userId, username: `smtp-${suffix}`, type: 'access' })}`;
  }, 60_000);

  afterAll(async () => {
    await mainApp?.close();
    await offEmailApp?.close();
    if (fixture !== null) {
      await fixture.close();
      setFixture(null);
    }
    if (db !== undefined) {
      await sql`DELETE FROM notification_rate_buckets`;
      await sql`DELETE FROM notification_deliveries`;
      await sql`DELETE FROM notification_email_challenges`;
      await sql`DELETE FROM notification_email_contacts`;
      await sql`DELETE FROM notification_inbox WHERE user_id IN (${userId}, ${otherId})`;
      await db.delete(schema.servers).where(eq(schema.servers.id, serverId));
      for (const id of serverIds) {
        await db.delete(schema.servers).where(eq(schema.servers.id, id));
      }
      await db.delete(schema.users).where(eq(schema.users.id, userId));
      await db.delete(schema.users).where(eq(schema.users.id, otherId));
    }
    await sql.end({ timeout: 5 });
    await adminSql.end({ timeout: 5 });
    fs.rmSync(tempDir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === '') delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('blocks email surfaces with no-store 404 when SMTP is off and reports unavailable readiness', async () => {
    const response = await request(offEmailApp.getHttpServer())
      .post('/api/notifications/email/verification')
      .set('Cookie', cookie);
    expect(response.status).toBe(404);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.text ?? '').toBe('');
    const previous = process.env.SERVER_NOTIFICATIONS_SMTP_ENABLED;
    process.env.SERVER_NOTIFICATIONS_SMTP_ENABLED = 'false';
    try {
      const prefs = await request(offEmailApp.getHttpServer())
        .get('/api/notifications/preferences')
        .set('Cookie', cookie)
        .expect(200);
      expect(prefs.headers['cache-control']).toBe('no-store');
      expect(prefs.body.emailEnabled).toBe(false);
      expect(prefs.body.emailReadiness).toBe('unavailable');
    } finally {
      process.env.SERVER_NOTIFICATIONS_SMTP_ENABLED = previous;
    }
  });

  it('caps verification sends, delivers one code over verified TLS and confirms once', async () => {
    await resetMail();
    const requested = await request(mainApp.getHttpServer())
      .post('/api/notifications/email/verification')
      .set('Cookie', cookie)
      .expect(202);
    expect(requested.headers['cache-control']).toBe('no-store');
    expect(requested.body).toEqual({});
    const [challengeBefore] = await sql<
      { id: string; code_digest: string | null; closed_at: string | null }[]
    >`SELECT id, code_digest, closed_at FROM notification_email_challenges
      WHERE user_id = ${userId} AND closed_at IS NULL`;
    expect(challengeBefore?.code_digest).toBeNull();
    const [queued] = await sql<{ id: string; state: string }[]>`
      SELECT id, state FROM notification_deliveries
      WHERE challenge_id = ${challengeBefore?.id ?? ''} AND target_kind = 'VERIFICATION'
    `;
    expect(queued?.state).toBe('QUEUED');
    await request(mainApp.getHttpServer())
      .post('/api/notifications/email/verification')
      .set('Cookie', cookie)
      .expect(429);

    expect(await delivery.runOnce()).toBe(true);
    const transcript = activeFixture().transcript();
    expect(transcript.connections).toBe(1);
    expect(transcript.starttls).toBe(false);
    expect(transcript.authMechanism).toBe('PLAIN');
    expect(transcript.authOk).toBe(true);
    expect(transcript.plaintextAuthSeen).toBe(false);
    expect(transcript.sni).toBe(SMTP_HOST);
    expect(transcript.tlsVersion).toMatch(/^TLSv1\.[23]$/u);
    expect(transcript.mailFrom).toEqual([`<${SMTP_FROM}>`]);
    expect(transcript.rcptTo).toEqual([`<${userEmail}>`]);
    expect(transcript.dataCount).toBe(1);
    expect(transcript.message).not.toBeNull();
    const code = extractCode(transcript.message ?? '');
    const [challengeAfter] = await sql<
      { code_digest: string | null; closed_at: string | null; failures: number }[]
    >`SELECT code_digest, closed_at, failures FROM notification_email_challenges
      WHERE id = ${challengeBefore?.id ?? ''}`;
    expect(challengeAfter?.code_digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(challengeAfter?.code_digest).not.toBe(code.replace(/-/gu, ''));
    expect(challengeAfter?.closed_at).toBeNull();
    const [delivered] = await sql<{ state: string; safe_reason: string | null }[]>`
      SELECT state, safe_reason FROM notification_deliveries WHERE id = ${queued?.id ?? ''}
    `;
    expect(delivered).toEqual({ state: 'DELIVERED', safe_reason: null });

    await request(mainApp.getHttpServer())
      .post('/api/notifications/email/verification/confirm')
      .set('Cookie', cookie)
      .send({ code: 'AAAA-BBBB-CCCC' })
      .expect(400);
    const [failedOnce] = await sql<{ failures: number }[]>`
      SELECT failures FROM notification_email_challenges WHERE id = ${challengeBefore?.id ?? ''}
    `;
    expect(failedOnce?.failures).toBe(1);
    const confirmed = await request(mainApp.getHttpServer())
      .post('/api/notifications/email/verification/confirm')
      .set('Cookie', cookie)
      .send({ code })
      .expect(204);
    expect(confirmed.headers['cache-control']).toBe('no-store');
    await request(mainApp.getHttpServer())
      .post('/api/notifications/email/verification/confirm')
      .set('Cookie', cookie)
      .send({ code })
      .expect(400);
    const [contact] = await sql<
      { email_revision: number; lifetime_days: number }[]
    >`SELECT email_revision, extract(epoch FROM expires_at - verified_at)::bigint / 86400 AS lifetime_days
      FROM notification_email_contacts WHERE user_id = ${userId}`;
    expect(contact?.email_revision).toBe(1);
    expect(Number(contact?.lifetime_days)).toBe(180);
    const audit = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM audit_log
      WHERE action = 'notification.email.verified' AND target_id = ${userId}
    `;
    expect(audit[0]?.count).toBe(1);
    const leaked = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM audit_log
      WHERE metadata::text LIKE ${`%${SMTP_CANARY}%`}
    `;
    expect(leaked[0]?.count).toBe(0);
    const prefs = await request(mainApp.getHttpServer())
      .get('/api/notifications/preferences')
      .set('Cookie', cookie)
      .expect(200);
    expect(prefs.body.emailReadiness).toBe('verified');
    await resetMail();
    expect(await delivery.runOnce()).toBe(false);
    expect(activeFixture().transcript().connections).toBe(0);
  }, 60_000);

  it('requires in-app for email opt-in and delivers one fixed notification then never replays it', async () => {
    const { version } = await preferencesEtags(mainApp);
    await request(mainApp.getHttpServer())
      .put('/api/notifications/preferences')
      .set('Cookie', cookie)
      .set('If-Match', `"${version}"`)
      .send({
        inAppEnabled: false,
        emailEnabled: true,
        rules: [],
      })
      .expect(400);
    await enableEmailPreferences(mainApp);
    await resetControl();
    await resetMail();
    // Establish the activation floor in the same intake transaction as the event.
    await runIntake(intake);
    await emitLifecycle(mainApp, serverId);
    await runIntake(intake);
    const [queued] = await sql<{ id: string; state: string; config_revision: string }[]>`
      SELECT id, state, config_revision FROM notification_deliveries
      WHERE target_kind = 'NOTIFICATION' ORDER BY created_at DESC LIMIT 1
    `;
    expect(queued?.state).toBe('QUEUED');
    expect(queued?.config_revision).toBe('r1');
    expect(await delivery.runOnce()).toBe(true);
    const transcript = activeFixture().transcript();
    expect(transcript.connections).toBe(1);
    expect(transcript.rcptTo).toEqual([`<${userEmail}>`]);
    expect(transcript.dataCount).toBe(1);
    const message = transcript.message ?? '';
    expect(message).toContain('Subject: MinePanel server status update');
    expect(message).toContain('started and is running');
    expect(message).toContain(`${PUBLIC_URL}/notifications/preferences`);
    expect(message).toContain(`Message-ID: <${queued?.id ?? ''}@example.com>`);
    expect(message).not.toContain(serverId);
    expect(message).not.toContain(serverName);
    const [delivered] = await sql<{ state: string; safe_reason: string | null }[]>`
      SELECT state, safe_reason FROM notification_deliveries WHERE id = ${queued?.id ?? ''}
    `;
    expect(delivered).toEqual({ state: 'DELIVERED', safe_reason: null });
    await resetMail();
    expect(await delivery.runOnce()).toBe(false);
    expect(activeFixture().transcript().connections).toBe(0);
    const rowsWithCanary = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM notification_deliveries d
      CROSS JOIN notification_inbox i
      WHERE row_to_json(d)::text LIKE ${`%${SMTP_CANARY}%`}
    `;
    expect(rowsWithCanary[0]?.count).toBe(0);
  }, 60_000);

  it('suppresses queued mail and drops readiness when the verified address changes', async () => {
    await resetMail();
    await emitLifecycle(mainApp, serverIds[1] ?? serverId, 'RUNNING', 'STOPPED');
    await runIntake(intake);
    const [queued] = await sql<{ id: string }[]>`
      SELECT id FROM notification_deliveries
      WHERE target_kind = 'NOTIFICATION' AND state = 'QUEUED'
      ORDER BY created_at DESC LIMIT 1
    `;
    expect(queued?.id).toBeDefined();
    const movedEmail = userEmail.replace('@', '.moved@');
    await db.update(schema.users).set({ email: movedEmail }).where(eq(schema.users.id, userId));
    expect(await delivery.runOnce()).toBe(true);
    const [suppressed] = await sql<{ state: string; safe_reason: string }[]>`
      SELECT state, safe_reason FROM notification_deliveries WHERE id = ${queued?.id ?? ''}
    `;
    expect(suppressed).toEqual({ state: 'SUPPRESSED', safe_reason: 'contact_revision_mismatch' });
    expect(activeFixture().transcript().connections).toBe(0);
    const prefs = await request(mainApp.getHttpServer())
      .get('/api/notifications/preferences')
      .set('Cookie', cookie)
      .expect(200);
    expect(prefs.body.emailReadiness).toBe('unverified');
    // A changed address needs a fresh verification before email delivery resumes.
    await sql`DELETE FROM notification_rate_buckets`;
    await resetMail();
    await request(mainApp.getHttpServer())
      .post('/api/notifications/email/verification')
      .set('Cookie', cookie)
      .expect(202);
    expect(await delivery.runOnce()).toBe(true);
    const code = extractCode(activeFixture().transcript().message ?? '');
    await request(mainApp.getHttpServer())
      .post('/api/notifications/email/verification/confirm')
      .set('Cookie', cookie)
      .send({ code })
      .expect(204);
    const [contact] = await sql<{ email_revision: number }[]>`
      SELECT email_revision FROM notification_email_contacts WHERE user_id = ${userId}
    `;
    expect(contact?.email_revision).toBe(2);
    userEmail = movedEmail;
  }, 60_000);

  it('closes live challenges on email opt-out, suppresses pending verification and audits it', async () => {
    await sql`DELETE FROM notification_rate_buckets`;
    await resetMail();
    await request(mainApp.getHttpServer())
      .post('/api/notifications/email/verification')
      .set('Cookie', cookie)
      .expect(202);
    const [challenge] = await sql<{ id: string }[]>`
      SELECT id FROM notification_email_challenges
      WHERE user_id = ${userId} AND closed_at IS NULL
    `;
    const [verification] = await sql<{ id: string }[]>`
      SELECT id FROM notification_deliveries
      WHERE challenge_id = ${challenge?.id ?? ''} AND state = 'QUEUED'
    `;
    await request(mainApp.getHttpServer())
      .post('/api/notifications/unsubscribe')
      .set('Cookie', cookie)
      .send({ channel: 'email' })
      .expect(204);
    const [closed] = await sql<{ closed_at: string | null }[]>`
      SELECT closed_at FROM notification_email_challenges WHERE id = ${challenge?.id ?? ''}
    `;
    expect(closed?.closed_at).not.toBeNull();
    const [rule] = await sql<{ email: boolean; in_app: boolean }[]>`
      SELECT email, in_app FROM notification_rules
      WHERE user_id = ${userId} AND topic = 'SERVER_LIFECYCLE' AND server_id = ${serverId}
    `;
    expect(rule).toEqual({ email: false, in_app: true });
    expect(await delivery.runOnce()).toBe(true);
    const [suppressed] = await sql<{ state: string; safe_reason: string }[]>`
      SELECT state, safe_reason FROM notification_deliveries WHERE id = ${verification?.id ?? ''}
    `;
    expect(suppressed).toEqual({ state: 'SUPPRESSED', safe_reason: 'challenge_closed' });
    expect(activeFixture().transcript().connections).toBe(0);
    const audit = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM audit_log
      WHERE action = 'notification.unsubscribed' AND target_id = ${userId}
    `;
    expect(audit[0]?.count).toBeGreaterThan(0);
    await enableEmailPreferences(mainApp);
  }, 60_000);

  it('marks expired committed INTENT as UNKNOWN and never re-sends or replays it', async () => {
    const inboxId = crypto.randomUUID();
    const deliveryId = crypto.randomUUID();
    await sql`
      INSERT INTO notification_inbox (
        id, user_id, server_id, source_event_id, topic, kind, outcome, occurred_at, expires_at
      ) VALUES (
        ${inboxId}, ${userId}, ${serverId}, ${crypto.randomUUID()}, 'SERVER_LIFECYCLE',
        'status.running', 'RUNNING', clock_timestamp(), clock_timestamp() + interval '1 hour'
      )
    `;
    await sql`
      INSERT INTO notification_deliveries (
        id, channel, target_kind, inbox_id, config_revision, preference_version, contact_revision,
        state, owner, claim_generation, attempt_count, lease_expires_at, intent_at, expires_at
      ) VALUES (
        ${deliveryId}, 'email', 'NOTIFICATION', ${inboxId}, 'r1', 1, 2, 'INTENT', 'crashed-worker',
        1, 1, clock_timestamp() - interval '1 minute', clock_timestamp() - interval '2 minutes',
        clock_timestamp() + interval '1 hour'
      )
    `;
    const liveInbox = crypto.randomUUID();
    const liveIntent = crypto.randomUUID();
    await sql`
      INSERT INTO notification_inbox (
        id, user_id, server_id, source_event_id, topic, kind, outcome, occurred_at, expires_at
      ) VALUES (
        ${liveInbox}, ${userId}, ${serverId}, ${crypto.randomUUID()}, 'SERVER_LIFECYCLE',
        'status.running', 'RUNNING', clock_timestamp(), clock_timestamp() + interval '1 hour'
      )
    `;
    await sql`
      INSERT INTO notification_deliveries (
        id, channel, target_kind, inbox_id, config_revision, preference_version, contact_revision,
        state, owner, claim_generation, attempt_count, lease_expires_at, intent_at, expires_at
      ) VALUES (
        ${liveIntent}, 'email', 'NOTIFICATION', ${liveInbox}, 'r1', 1, 2, 'INTENT', 'other-worker',
        1, 1, clock_timestamp() + interval '20 seconds', clock_timestamp(),
        clock_timestamp() + interval '1 hour'
      )
    `;
    await resetMail();
    await delivery.reaperPass();
    const [expired] = await sql<{ state: string; safe_reason: string }[]>`
      SELECT state, safe_reason FROM notification_deliveries WHERE id = ${deliveryId}
    `;
    expect(expired).toEqual({ state: 'UNKNOWN', safe_reason: 'lease_expired' });
    const [stillIntent] = await sql<{ state: string }[]>`
      SELECT state FROM notification_deliveries WHERE id = ${liveIntent}
    `;
    expect(stillIntent?.state).toBe('INTENT');
    expect(await delivery.runOnce()).toBe(false);
    expect(activeFixture().transcript().connections).toBe(0);
    await sql`UPDATE notification_deliveries SET lease_expires_at = clock_timestamp() - interval '1 second'
      WHERE id = ${liveIntent}`;
    await delivery.reaperPass();
    const [nowUnknown] = await sql<{ state: string }[]>`
      SELECT state FROM notification_deliveries WHERE id = ${liveIntent}
    `;
    expect(nowUnknown?.state).toBe('UNKNOWN');
    expect(await delivery.runOnce()).toBe(false);
    expect(activeFixture().transcript().connections).toBe(0);
  }, 60_000);

  it('rotates the activation floor on config revision change and refuses pre-rotation work', async () => {
    await resetControl();
    await resetMail();
    await runIntake(intake);
    await emitLifecycle(mainApp, serverIds[2] ?? serverId, 'STARTING', 'ERROR');
    await runIntake(intake);
    const [preRotation] = await sql<{ id: string; state: string; config_revision: string }[]>`
      SELECT id, state, config_revision FROM notification_deliveries
      WHERE target_kind = 'NOTIFICATION' AND state = 'QUEUED'
      ORDER BY created_at DESC LIMIT 1
    `;
    expect(preRotation?.config_revision).toBe('r1');
    await mainApp.close();
    await sql`
      UPDATE notification_control
      SET delivery_owner = NULL, delivery_lease_expires_at = NULL,
          leader_owner = NULL, lease_expires_at = NULL
      WHERE id = 'singleton'
    `;
    await resetMail();
    const rotatedEnv = { ...baseEnv, NOTIFICATIONS_SMTP_CONFIG_REVISION: 'r2' };
    mainApp = await buildApp(rotatedEnv, activeFixture, true);
    delivery = mainApp.get(NotificationDeliveryService);
    intake = mainApp.get(NotificationIntakeService);
    expect(await delivery.runOnce()).toBe(false);
    expect(activeFixture().transcript().connections).toBe(0);
    const [control] = await sql<{ email_activation_revision: string | null }[]>`
      SELECT email_activation_revision FROM notification_control WHERE id = 'singleton'
    `;
    expect(control?.email_activation_revision).toBe('r2');
    const [suppressedRotation] = await sql<{ state: string; safe_reason: string }[]>`
      SELECT state, safe_reason FROM notification_deliveries WHERE id = ${preRotation?.id ?? ''}
    `;
    expect(suppressedRotation).toEqual({ state: 'SUPPRESSED', safe_reason: 'config_changed' });
    expect(await delivery.runOnce()).toBe(false);
    expect(activeFixture().transcript().connections).toBe(0);

    await resetMail();
    await emitLifecycle(mainApp, serverIds[3] ?? serverId, 'STARTING', 'RUNNING');
    await runIntake(intake);
    expect(await delivery.runOnce()).toBe(true);
    const transcript = activeFixture().transcript();
    expect(transcript.connections).toBe(1);
    expect(transcript.rcptTo).toEqual([`<${userEmail}>`]);
    const [rotated] = await sql<{ state: string; config_revision: string }[]>`
      SELECT state, config_revision FROM notification_deliveries
      WHERE target_kind = 'NOTIFICATION' AND config_revision = 'r2'
      ORDER BY created_at DESC LIMIT 1
    `;
    expect(rotated?.state).toBe('DELIVERED');
    expect(rotated?.config_revision).toBe('r2');
    expect(await delivery.runOnce()).toBe(false);
    expect(activeFixture().transcript().connections).toBe(1);
  }, 60_000);

  it('restore safety: rotated worker never sends restored live INTENT or queued rows and maintenance stays inert', async () => {
    await resetMail();
    await sql`DELETE FROM notification_rate_buckets`;
    await sql`
      UPDATE notification_deliveries
      SET state = 'EXPIRED', finished_at = clock_timestamp(), updated_at = clock_timestamp()
      WHERE state IN ('QUEUED','RETRY_WAIT','CLAIMED','INTENT')
    `;
    await sql`
      UPDATE notification_email_challenges SET closed_at = clock_timestamp()
      WHERE user_id = ${userId} AND closed_at IS NULL
    `;
    await resetControl();
    await sql`
      UPDATE notification_control
      SET email_activation_xid = NULL, email_activation_revision = 'r1'
      WHERE id = 'singleton'
    `;
    const inboxIntent = crypto.randomUUID();
    const inboxQueued = crypto.randomUUID();
    const inboxRetry = crypto.randomUUID();
    const intentId = crypto.randomUUID();
    const queuedId = crypto.randomUUID();
    const retryId = crypto.randomUUID();
    const verificationId = crypto.randomUUID();
    const challengeId = crypto.randomUUID();
    await sql`
      INSERT INTO notification_inbox (
        id, user_id, server_id, source_event_id, topic, kind, outcome, occurred_at, expires_at
      ) VALUES
        (${inboxIntent}, ${userId}, ${serverId}, ${crypto.randomUUID()}, 'SERVER_LIFECYCLE',
          'status.running', 'RUNNING', clock_timestamp(), clock_timestamp() + interval '1 hour'),
        (${inboxQueued}, ${userId}, ${serverId}, ${crypto.randomUUID()}, 'SERVER_LIFECYCLE',
          'status.running', 'RUNNING', clock_timestamp(), clock_timestamp() + interval '1 hour'),
        (${inboxRetry}, ${userId}, ${serverId}, ${crypto.randomUUID()}, 'SERVER_LIFECYCLE',
          'status.running', 'RUNNING', clock_timestamp(), clock_timestamp() + interval '1 hour')
    `;
    await sql`
      INSERT INTO notification_email_challenges (id, user_id, email_revision, expires_at)
      VALUES (${challengeId}, ${userId}, 1, clock_timestamp() + interval '15 minutes')
    `;
    await sql`
      INSERT INTO notification_deliveries (
        id, channel, target_kind, inbox_id, config_revision, preference_version, contact_revision,
        state, owner, claim_generation, attempt_count, lease_expires_at, intent_at, ready_at, expires_at
      ) VALUES
        (${intentId}, 'email', 'NOTIFICATION', ${inboxIntent}, 'r1', 1, 2, 'INTENT',
          'pre-restore-worker', 1, 1, clock_timestamp() + interval '20 seconds',
          clock_timestamp(), clock_timestamp(), clock_timestamp() + interval '1 hour'),
        (${queuedId}, 'email', 'NOTIFICATION', ${inboxQueued}, 'r1', 1, 2, 'QUEUED',
          NULL, 0, 0, NULL, NULL, clock_timestamp(), clock_timestamp() + interval '1 hour'),
        (${retryId}, 'email', 'NOTIFICATION', ${inboxRetry}, 'r1', 1, 2, 'RETRY_WAIT',
          NULL, 0, 1, NULL, NULL, clock_timestamp(), clock_timestamp() + interval '1 hour')
    `;
    await sql`
      INSERT INTO notification_deliveries (
        id, channel, target_kind, challenge_id, config_revision, preference_version, contact_revision,
        state, ready_at, expires_at
      ) VALUES (
        ${verificationId}, 'email', 'VERIFICATION', ${challengeId}, 'r1', 1, 1, 'QUEUED',
        clock_timestamp(), clock_timestamp() + interval '15 minutes'
      )
    `;
    // SAFETY: NotificationDeliveryService only reads static ConfigService.get values in this off-path test.
    const offConfig = {
      get: (key: string) => (key === 'SERVER_NOTIFICATIONS_ENABLED' ? 'false' : undefined),
    } as ConfigService;
    const offWorker = new NotificationDeliveryService(db, offConfig);
    await offWorker.maintenancePass();
    expect(activeFixture().transcript().connections).toBe(0);
    const [stillIntent] = await sql<{ state: string }[]>`
      SELECT state FROM notification_deliveries WHERE id = ${intentId}
    `;
    expect(stillIntent?.state).toBe('INTENT');

    const restoreApp = await buildApp(
      { ...baseEnv, NOTIFICATIONS_SMTP_CONFIG_REVISION: 'r2' },
      activeFixture,
      true,
    );
    try {
      const restoreDelivery = restoreApp.get(NotificationDeliveryService);
      expect(await restoreDelivery.runOnce()).toBe(false);
      expect(activeFixture().transcript().connections).toBe(0);
      const [intentAfter] = await sql<
        { state: string; safe_reason: string; finished_at: string | null }[]
      >`
        SELECT state, safe_reason, finished_at::text AS finished_at
        FROM notification_deliveries WHERE id = ${intentId}
      `;
      expect(intentAfter?.state).toBe('UNKNOWN');
      expect(intentAfter?.safe_reason).toBe('config_revision_changed');
      expect(intentAfter?.finished_at).not.toBeNull();
      const suppressed = await sql<{ id: string; state: string; safe_reason: string }[]>`
        SELECT id, state, safe_reason FROM notification_deliveries
        WHERE id IN (${queuedId}, ${retryId}, ${verificationId})
        ORDER BY id
      `;
      expect(suppressed).toHaveLength(3);
      for (const row of suppressed) {
        expect(row.state).toBe('SUPPRESSED');
        expect(row.safe_reason).toBe('config_changed');
      }
      const [challengeAfter] = await sql<{ closed_at: string | null }[]>`
        SELECT closed_at::text AS closed_at FROM notification_email_challenges WHERE id = ${challengeId}
      `;
      expect(challengeAfter?.closed_at).toBeNull();
      const [controlAfter] = await sql<{ email_activation_revision: string | null }[]>`
        SELECT email_activation_revision FROM notification_control WHERE id = 'singleton'
      `;
      expect(controlAfter?.email_activation_revision).toBe('r2');
      await offWorker.maintenancePass();
      expect(activeFixture().transcript().connections).toBe(0);
      const [intentStable] = await sql<{ state: string }[]>`
        SELECT state FROM notification_deliveries WHERE id = ${intentId}
      `;
      expect(intentStable?.state).toBe('UNKNOWN');
    } finally {
      await restoreApp.close();
      await sql`DELETE FROM notification_deliveries WHERE id IN (${intentId}, ${queuedId}, ${retryId}, ${verificationId})`;
      await sql`DELETE FROM notification_email_challenges WHERE id = ${challengeId}`;
      await sql`DELETE FROM notification_inbox WHERE id IN (${inboxIntent}, ${inboxQueued}, ${inboxRetry})`;
      await resetControl();
      await runIntake(intake);
    }
  }, 60_000);

  it('rolls back a committed challenge digest when the INTENT update affects zero rows', async () => {
    await resetMail();
    await sql`DELETE FROM notification_rate_buckets`;
    await sql`
      UPDATE notification_email_challenges SET closed_at = clock_timestamp()
      WHERE user_id = ${userId} AND closed_at IS NULL
    `;
    const [userRow] = await sql<{ email_revision: number }[]>`
      SELECT email_revision FROM users WHERE id = ${userId}
    `;
    const emailRevision = userRow?.email_revision ?? 1;
    const challengeId = crypto.randomUUID();
    await sql`
      INSERT INTO notification_email_challenges (id, user_id, email_revision, expires_at)
      VALUES (${challengeId}, ${userId}, ${emailRevision}, clock_timestamp() + interval '15 minutes')
    `;
    await sql`
      INSERT INTO notification_deliveries (
        channel, target_kind, challenge_id, config_revision, preference_version, contact_revision,
        state, ready_at, expires_at
      ) VALUES (
        'email', 'VERIFICATION', ${challengeId}, 'r2', 1, ${emailRevision}, 'QUEUED',
        clock_timestamp(), clock_timestamp() + interval '10 minutes'
      )
    `;
    await sql.unsafe(`
      CREATE OR REPLACE FUNCTION public.test_block_notif_intent() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.state = 'INTENT' THEN RAISE EXCEPTION 'blocked intent update'; END IF;
        RETURN NEW;
      END;
      $$
    `);
    await sql.unsafe('DROP TRIGGER IF EXISTS test_block_notif_intent ON notification_deliveries');
    await sql.unsafe(`
      CREATE TRIGGER test_block_notif_intent BEFORE UPDATE ON notification_deliveries
      FOR EACH ROW EXECUTE FUNCTION public.test_block_notif_intent()
    `);
    const [seeded] = await sql<{ id: string }[]>`
      SELECT id FROM notification_deliveries WHERE challenge_id = ${challengeId}
    `;
    try {
      expect(await delivery.runOnce()).toBe(true);
      expect(activeFixture().transcript().connections).toBe(0);
      const [deliveryRow] = await sql<{ state: string }[]>`
        SELECT state FROM notification_deliveries WHERE id = ${seeded?.id ?? ''}
      `;
      expect(deliveryRow?.state).toBe('CLAIMED');
      const [challengeRow] = await sql<
        { code_digest: string | null; digest_committed_at: string | null }[]
      >`
        SELECT code_digest, digest_committed_at::text AS digest_committed_at
        FROM notification_email_challenges WHERE id = ${challengeId}
      `;
      expect(challengeRow?.code_digest).toBeNull();
      expect(challengeRow?.digest_committed_at).toBeNull();
    } finally {
      await sql.unsafe('DROP TRIGGER IF EXISTS test_block_notif_intent ON notification_deliveries');
      await sql.unsafe('DROP FUNCTION IF EXISTS public.test_block_notif_intent()');
      await sql`DELETE FROM notification_deliveries WHERE challenge_id = ${challengeId}`;
      await sql`DELETE FROM notification_email_challenges WHERE id = ${challengeId}`;
      await sql`DELETE FROM notification_rate_buckets`;
      await resetControl();
      await runIntake(intake);
    }
  }, 60_000);

  it('enforces delivery capacity caps and bounded cleanup; maintenance never dispatches while off', async () => {
    await resetMail();
    await sql`
      INSERT INTO notification_rate_buckets (bucket_key, count, expires_at, updated_at)
      VALUES (${`deliver:user:${userId}:day`}, 20, clock_timestamp() + interval '1 day', clock_timestamp())
      ON CONFLICT (bucket_key) DO UPDATE SET count = 20, expires_at = EXCLUDED.expires_at
    `;
    await emitLifecycle(mainApp, serverId, 'STARTING', 'STOPPED');
    await runIntake(intake);
    const [capped] = await sql<{ state: string; safe_reason: string }[]>`
      SELECT state, safe_reason FROM notification_deliveries
      WHERE target_kind = 'NOTIFICATION' ORDER BY created_at DESC LIMIT 1
    `;
    expect(capped).toEqual({ state: 'SUPPRESSED', safe_reason: 'capacity_suppressed' });
    await sql`DELETE FROM notification_rate_buckets`;

    await emitLifecycle(mainApp, serverIds[1] ?? serverId, 'STOPPED', 'RUNNING');
    await runIntake(intake);
    const [queued] = await sql<{ id: string }[]>`
      SELECT id FROM notification_deliveries
      WHERE target_kind = 'NOTIFICATION' AND state = 'QUEUED'
      ORDER BY created_at DESC LIMIT 1
    `;
    await sql`
      INSERT INTO notification_rate_buckets (bucket_key, count, expires_at, updated_at)
      VALUES ('dispatch:deploy:min', 12, clock_timestamp() + interval '5 minutes', clock_timestamp())
      ON CONFLICT (bucket_key) DO UPDATE SET count = 12
    `;
    // A full anchored deploy-minute bucket blocks claims until it expires, not at a clock boundary.
    expect(await delivery.runOnce()).toBe(false);
    expect(activeFixture().transcript().connections).toBe(0);
    const [notClaimed] = await sql<{ state: string; attempt_count: number }[]>`
      SELECT state, attempt_count FROM notification_deliveries WHERE id = ${queued?.id ?? ''}
    `;
    expect(notClaimed).toEqual({ state: 'QUEUED', attempt_count: 0 });
    await sql`DELETE FROM notification_rate_buckets WHERE bucket_key LIKE 'dispatch:%'`;
    expect(await delivery.runOnce()).toBe(true);
    expect(activeFixture().transcript().connections).toBe(1);

    const oldDelivery = crypto.randomUUID();
    const oldChallenge = crypto.randomUUID();
    await sql`
      INSERT INTO notification_deliveries (
        id, channel, target_kind, inbox_id, config_revision, preference_version, contact_revision,
        state, expires_at, created_at, updated_at, finished_at
      ) VALUES (
        ${oldDelivery}, 'email', 'NOTIFICATION', NULL, 'r1', 1, 1, 'DELIVERED',
        clock_timestamp() - interval '14 days', clock_timestamp() - interval '15 days',
        clock_timestamp() - interval '15 days', clock_timestamp() - interval '15 days'
      )
    `;
    await sql`
      INSERT INTO notification_email_challenges (
        id, user_id, email_revision, failures, expires_at, closed_at, created_at
      ) VALUES (
        ${oldChallenge}, ${otherId}, 1, 0, clock_timestamp() - interval '2 days',
        clock_timestamp() - interval '2 days', clock_timestamp() - interval '3 days'
      )
    `;
    await sql`
      INSERT INTO notification_rate_buckets (bucket_key, count, expires_at, updated_at)
      VALUES ('cleanup:probe', 1, clock_timestamp() - interval '2 hours', clock_timestamp())
    `;
    await sql`
      DELETE FROM notification_email_contacts WHERE user_id = ${otherId}
    `;
    await sql`
      INSERT INTO notification_email_contacts (user_id, email_revision, verified_at, expires_at)
      VALUES (${otherId}, 1, clock_timestamp() - interval '200 days', clock_timestamp() - interval '20 days')
    `;
    await delivery.cleanupPass();
    const [purgedDelivery] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM notification_deliveries WHERE id = ${oldDelivery}
    `;
    expect(purgedDelivery?.count).toBe(0);
    const [purgedChallenge] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM notification_email_challenges WHERE id = ${oldChallenge}
    `;
    expect(purgedChallenge?.count).toBe(0);
    const [purgedBucket] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM notification_rate_buckets
      WHERE bucket_key = 'cleanup:probe'
    `;
    expect(purgedBucket?.count).toBe(0);
    const [purgedContact] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM notification_email_contacts WHERE user_id = ${otherId}
    `;
    expect(purgedContact?.count).toBe(0);
    const [kept] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM notification_deliveries WHERE id = ${queued?.id ?? ''}
    `;
    expect(kept?.count).toBe(1);

    // Owner maintenance path: no claims, no transport and no dispatch while flags are off.
    const maintenanceInbox = crypto.randomUUID();
    const maintenanceIntent = crypto.randomUUID();
    await sql`
      INSERT INTO notification_inbox (
        id, user_id, server_id, source_event_id, topic, kind, outcome, occurred_at, expires_at
      ) VALUES (
        ${maintenanceInbox}, ${userId}, ${serverId}, ${crypto.randomUUID()}, 'SERVER_LIFECYCLE',
        'status.running', 'RUNNING', clock_timestamp(), clock_timestamp() + interval '1 hour'
      )
    `;
    await sql`
      INSERT INTO notification_deliveries (
        id, channel, target_kind, inbox_id, config_revision, preference_version, contact_revision,
        state, owner, claim_generation, attempt_count, lease_expires_at, intent_at, expires_at
      ) VALUES (
        ${maintenanceIntent}, 'email', 'NOTIFICATION', ${maintenanceInbox}, 'r2', 1, 2, 'INTENT',
        'crash-2', 1, 1, clock_timestamp() - interval '1 minute', clock_timestamp(),
        clock_timestamp() + interval '1 hour'
      )
    `;
    // SAFETY: NotificationDeliveryService only calls ConfigService.get in this off-path test.
    const offConfig = {
      get: (key: string) => (key === 'SERVER_NOTIFICATIONS_ENABLED' ? 'false' : undefined),
    } as ConfigService;
    const offService = new NotificationDeliveryService(db, offConfig);
    await offService.maintenancePass();
    const [maintenanceResult] = await sql<{ state: string }[]>`
      SELECT state FROM notification_deliveries WHERE id = ${maintenanceIntent}
    `;
    expect(maintenanceResult?.state).toBe('UNKNOWN');
    expect(activeFixture().transcript().connections).toBe(1);
    const output = execFileSync('bun', ['scripts/notifications-maintenance.mjs'], {
      env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL },
      encoding: 'utf8',
    });
    const parsed = maintenanceOutput.parse(JSON.parse(output));
    expect(parsed.ok).toBe(true);
    expect(Object.keys(parsed.counts)).toEqual(
      expect.arrayContaining(['ambiguousIntents', 'purgedDeliveries', 'purgedChallenges']),
    );
    expect(activeFixture().transcript().connections).toBe(1);
  }, 60_000);
});
