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
import { sendWebhook } from '../src/notifications/https-transport';
import {
  NOTIFICATIONS_SMTP_SEND,
  NOTIFICATIONS_WEBHOOK_SEND,
  NotificationDeliveryService,
} from '../src/notifications/notification-delivery.service';
import { NotificationIntakeService } from '../src/notifications/notification-intake.service';
import { notificationsIngress } from '../src/notifications/notifications.ingress';
import { NotificationsModule } from '../src/notifications/notifications.module';
import {
  verifyWebhookSignature,
  WEBHOOK_DELIVERY_ID_HEADER,
  WEBHOOK_KEY_ID_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from '../src/notifications/webhook-message';
import { SystemEventsService } from '../src/system-events/system-events.service';
import {
  type HttpsFixture,
  type HttpsFixtureMode,
  startHttpsFixture,
} from './support/https-fixture';

const LOOPBACK = [{ address: '127.0.0.1', prefix: 32, family: 4 as const }];
const WEBHOOK_SECRET = 'e2e-webhook-hmac-secret-0123456789abcdef-0123456789';
const WEBHOOK_HOST = 'hooks.test.invalid';
const WEBHOOK_PATH = '/hook/minepanel';
const WEBHOOK_KEY_ID = 'key-1';
const BINDING_ID = 'b1';
const INITIAL_REVISION = 'w1';

interface WebhookEnv {
  SERVER_NOTIFICATIONS_ENABLED: string;
  SERVER_NOTIFICATIONS_SMTP_ENABLED: string;
  SERVER_NOTIFICATIONS_WEBHOOK_ENABLED: string;
  NOTIFICATIONS_WEBHOOK_BINDINGS_FILE: string;
  NOTIFICATIONS_WEBHOOK_CONFIG_REVISION: string;
}

const buildApp = async (
  env: WebhookEnv,
  activeFixture: () => HttpsFixture,
): Promise<INestApplication> => {
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  const transport = (req: Parameters<typeof sendWebhook>[0]) => {
    const fixture = activeFixture();
    return sendWebhook({
      ...req,
      port: fixture.port,
      caPem: fixture.certPem,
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
    .useValue(async () => ({ status: 'FAILED', reason: 'mail_rejected' }))
    .overrideProvider(NOTIFICATIONS_WEBHOOK_SEND)
    .useValue(transport)
    .compile();
  const app = moduleFixture.createNestApplication();
  app.use(notificationsIngress(true, false));
  app.use(cookieParser());
  app.setGlobalPrefix('api');
  await app.init();
  app.get(NotificationDeliveryService).onModuleDestroy();
  app.get(NotificationIntakeService).onModuleDestroy();
  return app;
};

describe('Notifications increment C HTTPS webhook (PostgreSQL e2e, fake peer)', () => {
  let sql: postgres.Sql;
  let db: PostgresJsDatabase<typeof schema>;
  let app: INestApplication;
  let delivery: NotificationDeliveryService;
  let intake: NotificationIntakeService;
  let fixture: HttpsFixture | null = null;
  let tempDir: string;
  let bindingsFile: string;
  let secretFile: string;
  let baseEnv: WebhookEnv;
  let originalEnv: Record<string, string>;
  let userId: string;
  let otherId: string;
  let serverId: string;
  let serverIds: string[];
  let cookie: string;
  let userEmail: string;
  const serverNames = [
    'webhook-server-0',
    'webhook-server-1',
    'webhook-server-2',
    'webhook-server-3',
  ];

  const activeFixture = (): HttpsFixture => {
    if (fixture === null) throw new Error('https fixture not started');
    return fixture;
  };
  const resetFixture = async (
    mode: HttpsFixtureMode = 'accept',
    extra: { status?: number; certNames?: string[] } = {},
  ): Promise<void> => {
    if (fixture !== null) {
      await fixture.close();
      fixture = null;
    }
    fixture = await startHttpsFixture({ mode, ...extra });
  };

  const resetControl = async (): Promise<void> => {
    await sql`DELETE FROM notification_rate_buckets`;
    await sql`
      UPDATE notification_control
      SET source_xid = NULL, source_seq = 0, activation_xid = NULL, leader_owner = NULL,
          lease_expires_at = NULL, email_activation_xid = NULL, email_activation_revision = NULL,
          webhook_activation_xid = NULL, webhook_activation_revision = NULL,
          delivery_owner = NULL, delivery_lease_expires_at = NULL,
          delivery_generation = 0, delivery_starts = 0
      WHERE id = 'singleton'
    `;
  };

  const runIntake = async (service: NotificationIntakeService): Promise<void> => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const worked = await service.runOnce();
      if (!worked) break;
    }
  };

  const emitLifecycle = async (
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

  const currentPreferences = async (): Promise<{
    version: number;
    body: z.infer<typeof preferencesSchema>;
  }> => {
    const response = await request(app.getHttpServer())
      .get('/api/notifications/preferences')
      .set('Cookie', cookie)
      .expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const parsed = preferencesSchema.parse(response.body);
    return { version: parsed.version, body: parsed };
  };

  const enableWebhookPreferences = async (): Promise<void> => {
    const { version } = await currentPreferences();
    const response = await request(app.getHttpServer())
      .put('/api/notifications/preferences')
      .set('Cookie', cookie)
      .set('If-Match', `"${version}"`)
      .send({
        inAppEnabled: true,
        webhookEnabled: true,
        rules: serverIds.map((id) => ({
          topic: 'SERVER_LIFECYCLE',
          serverId: id,
          inApp: true,
          webhook: true,
        })),
      });
    expect(response.status).toBe(200);
  };

  const seedQueuedWebhook = async (options: {
    server: string;
    configRevision: string;
    state?: 'QUEUED' | 'RETRY_WAIT';
    expiresAt?: string;
  }): Promise<{ deliveryId: string; inboxId: string }> => {
    const eventId = crypto.randomUUID();
    const inboxId = crypto.randomUUID();
    const deliveryId = crypto.randomUUID();
    const [prefs] = await sql<{ version: number }[]>`
      SELECT version FROM notification_preferences WHERE user_id = ${userId}
    `;
    await sql`
      INSERT INTO system_events (id, type, actor_type, target_type, target_id, payload)
      VALUES (
        ${eventId}, 'server.status.changed', 'SYSTEM', 'server', ${options.server},
        ${JSON.stringify({ from: 'STARTING', to: 'RUNNING' })}::jsonb
      )
    `;
    await sql`
      INSERT INTO notification_inbox (
        id, user_id, server_id, source_event_id, topic, kind, outcome, occurred_at, expires_at
      ) VALUES (
        ${inboxId}, ${userId}, ${options.server}, ${eventId}, 'SERVER_LIFECYCLE',
        'status.running', 'RUNNING', clock_timestamp(), clock_timestamp() + interval '30 days'
      )
    `;
    await sql`
      INSERT INTO notification_deliveries (
        id, channel, target_kind, inbox_id, config_revision, preference_version, contact_revision,
        state, ready_at, expires_at
      ) VALUES (
        ${deliveryId}, 'webhook', 'NOTIFICATION', ${inboxId}, ${options.configRevision},
        ${prefs?.version ?? 1}, 1, ${options.state ?? 'QUEUED'}, clock_timestamp(),
        ${options.expiresAt ?? sql`clock_timestamp() + interval '1 hour'`}
      )
    `;
    return { deliveryId, inboxId };
  };

  const maintenanceOutput = z.object({
    ok: z.boolean(),
    counts: z.record(z.string(), z.number()),
  });
  const preferencesSchema = z
    .object({
      version: z.number(),
      webhookEnabled: z.boolean(),
      webhookReadiness: z.string(),
      emailEnabled: z.boolean(),
      emailReadiness: z.string(),
    })
    .passthrough();
  const webhookPayloadSchema = z
    .object({
      version: z.number(),
      deliveryId: z.string(),
      topic: z.string(),
      kind: z.string(),
      outcome: z.string(),
      occurredAt: z.string(),
      serverId: z.string(),
    })
    .strict();

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (url === undefined) throw new Error('TEST_DATABASE_URL missing');
    process.env.DATABASE_URL = url;
    process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
    process.env.JWT_SECRET ??= 'e2e-jwt-secret-must-be-at-least-some-characters-long';
    process.env.JWT_EXPIRES_IN ??= '15m';
    process.env.JWT_REFRESH_EXPIRES_IN ??= '7d';
    process.env.CORS_ORIGIN ??= 'http://localhost:3001';
    sql = postgres(url, { max: 4 });
    db = drizzle(sql, { schema });

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notif-webhook-e2e-'));
    secretFile = path.join(tempDir, 'webhook-secret');
    fs.writeFileSync(secretFile, `${WEBHOOK_SECRET}\n`, { mode: 0o600 });
    fs.chmodSync(secretFile, 0o600);
    bindingsFile = path.join(tempDir, 'bindings.json');
    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    userId = crypto.randomUUID();
    otherId = crypto.randomUUID();
    serverIds = Array.from({ length: 4 }, () => crypto.randomUUID());
    serverId = serverIds[0] ?? crypto.randomUUID();
    userEmail = `webhook-${suffix}@example.com`;
    await db.insert(schema.users).values([
      {
        id: userId,
        email: userEmail,
        username: `webhook-${suffix}`,
        role: 'USER',
        status: 'ACTIVE',
      },
      {
        id: otherId,
        email: `webhook-other-${suffix}@example.com`,
        username: `webhook-other-${suffix}`,
        role: 'USER',
        status: 'ACTIVE',
      },
    ]);
    await db.insert(schema.servers).values(
      serverIds.map((id, index) => ({
        id,
        name: serverNames[index] ?? `webhook-server-${index}`,
        provider: 'VANILLA' as const,
        version: '1.21.1',
        port: 48500 + index * 50 + Math.floor(Math.random() * 40),
        status: 'RUNNING' as const,
        ownerId: userId,
        accessType: 'OPEN' as const,
      })),
    );
    fs.writeFileSync(
      bindingsFile,
      JSON.stringify([
        {
          id: BINDING_ID,
          userId,
          url: `https://${WEBHOOK_HOST}${WEBHOOK_PATH}`,
          allowedIps: '8.8.8.8/32',
          secretFile,
          keyId: WEBHOOK_KEY_ID,
        },
      ]),
      { mode: 0o600 },
    );
    fs.chmodSync(bindingsFile, 0o600);

    baseEnv = {
      SERVER_NOTIFICATIONS_ENABLED: 'true',
      SERVER_NOTIFICATIONS_SMTP_ENABLED: 'false',
      SERVER_NOTIFICATIONS_WEBHOOK_ENABLED: 'true',
      NOTIFICATIONS_WEBHOOK_BINDINGS_FILE: bindingsFile,
      NOTIFICATIONS_WEBHOOK_CONFIG_REVISION: INITIAL_REVISION,
    };
    originalEnv = {};
    for (const key of Object.keys(baseEnv)) originalEnv[key] = process.env[key] ?? '';
    for (const key of ['NOTIFICATIONS_PUBLIC_URL', 'NOTIFICATIONS_SMTP_HOST']) {
      originalEnv[key] = process.env[key] ?? '';
      delete process.env[key];
    }

    await sql`DELETE FROM notification_rate_buckets`;
    await sql`DELETE FROM notification_deliveries`;
    await sql`DELETE FROM notification_email_challenges`;
    await sql`DELETE FROM notification_email_contacts`;
    await sql`DELETE FROM notification_inbox WHERE user_id IN (${userId}, ${otherId})`;
    await sql`DELETE FROM notification_rules WHERE user_id IN (${userId}, ${otherId})`;
    await sql`DELETE FROM notification_preferences WHERE user_id IN (${userId}, ${otherId})`;
    await resetControl();
    await resetFixture('accept');
    app = await buildApp(baseEnv, activeFixture);
    delivery = app.get(NotificationDeliveryService);
    intake = app.get(NotificationIntakeService);
    cookie = `access_token=${await app
      .get(JwtService)
      .signAsync({ sub: userId, username: `webhook-${suffix}`, type: 'access' })}`;
  }, 90_000);

  afterAll(async () => {
    await app?.close();
    if (fixture !== null) {
      await fixture.close();
      fixture = null;
    }
    if (db !== undefined) {
      await sql`DELETE FROM notification_rate_buckets`;
      await sql`DELETE FROM notification_deliveries`;
      await sql`DELETE FROM notification_email_challenges`;
      await sql`DELETE FROM notification_email_contacts`;
      await sql`DELETE FROM notification_inbox WHERE user_id IN (${userId}, ${otherId})`;
      await sql`DELETE FROM notification_rules WHERE user_id IN (${userId}, ${otherId})`;
      await sql`DELETE FROM notification_preferences WHERE user_id IN (${userId}, ${otherId})`;
      for (const id of serverIds) {
        await db.delete(schema.servers).where(eq(schema.servers.id, id));
      }
      await db.delete(schema.users).where(eq(schema.users.id, userId));
      await db.delete(schema.users).where(eq(schema.users.id, otherId));
    }
    await sql.end({ timeout: 5 });
    fs.rmSync(tempDir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === '') delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('publishes webhook readiness, enforces in-app/security/binding rules and fails off on flag off', async () => {
    const initial = await request(app.getHttpServer())
      .get('/api/notifications/preferences')
      .set('Cookie', cookie)
      .expect(200);
    expect(initial.headers['cache-control']).toBe('no-store');
    expect(initial.body).toMatchObject({
      webhookEnabled: false,
      webhookReadiness: 'ready',
      emailEnabled: false,
      emailReadiness: 'unavailable',
    });
    await request(app.getHttpServer())
      .put('/api/notifications/preferences')
      .set('Cookie', cookie)
      .set('If-Match', `"${initial.body.version}"`)
      .send({
        inAppEnabled: true,
        webhookEnabled: true,
        rules: [{ topic: 'SERVER_LIFECYCLE', serverId, inApp: true, webhook: true }],
      })
      .expect(200);
    const enabled = await currentPreferences();
    expect(enabled.body).toMatchObject({ webhookEnabled: true, webhookReadiness: 'ready' });
    expect(JSON.stringify(enabled.body)).not.toContain(WEBHOOK_SECRET);
    expect(JSON.stringify(enabled.body)).not.toContain(WEBHOOK_HOST);
    expect(JSON.stringify(enabled.body)).not.toContain(WEBHOOK_PATH);

    await request(app.getHttpServer())
      .put('/api/notifications/preferences')
      .set('Cookie', cookie)
      .set('If-Match', `"${enabled.version}"`)
      .send({ inAppEnabled: false, webhookEnabled: true, rules: [] })
      .expect(400);
    await request(app.getHttpServer())
      .put('/api/notifications/preferences')
      .set('Cookie', cookie)
      .set('If-Match', `"${enabled.version}"`)
      .send({
        inAppEnabled: true,
        webhookEnabled: true,
        rules: [{ topic: 'SERVER_LIFECYCLE', serverId, inApp: false, webhook: true }],
      })
      .expect(400);
    await request(app.getHttpServer())
      .put('/api/notifications/preferences')
      .set('Cookie', cookie)
      .set('If-Match', `"${enabled.version}"`)
      .send({
        inAppEnabled: true,
        webhookEnabled: true,
        rules: [{ topic: 'ACCOUNT_SECURITY', inApp: true, webhook: true }],
      })
      .expect(400);
    const otherCookie = `access_token=${await app
      .get(JwtService)
      .signAsync({ sub: otherId, username: 'webhook-other', type: 'access' })}`;
    const otherPrefs = await request(app.getHttpServer())
      .get('/api/notifications/preferences')
      .set('Cookie', otherCookie)
      .expect(200);
    expect(otherPrefs.body.webhookReadiness).toBe('unavailable');
    await request(app.getHttpServer())
      .put('/api/notifications/preferences')
      .set('Cookie', otherCookie)
      .set('If-Match', `"${otherPrefs.body.version}"`)
      .send({ inAppEnabled: true, webhookEnabled: true, rules: [] })
      .expect(400);

    process.env.SERVER_NOTIFICATIONS_WEBHOOK_ENABLED = 'false';
    try {
      const off = await request(app.getHttpServer())
        .get('/api/notifications/preferences')
        .set('Cookie', cookie)
        .expect(200);
      expect(off.headers['cache-control']).toBe('no-store');
      expect(off.body).toMatchObject({
        webhookEnabled: false,
        webhookReadiness: 'unavailable',
      });
      await request(app.getHttpServer())
        .put('/api/notifications/preferences')
        .set('Cookie', cookie)
        .set('If-Match', `"${off.body.version}"`)
        .send({ inAppEnabled: true, webhookEnabled: true, rules: [] })
        .expect(400);
      await request(app.getHttpServer())
        .post('/api/notifications/unsubscribe')
        .set('Cookie', cookie)
        .send({ channel: 'webhook' })
        .expect(204);
    } finally {
      process.env.SERVER_NOTIFICATIONS_WEBHOOK_ENABLED = 'true';
    }
    const audit = await sql<{ metadata: string }[]>`
      SELECT metadata::text AS metadata FROM audit_log
      WHERE action = 'notification.preferences.changed' AND target_id = ${userId}
      ORDER BY occurred_at DESC, seq DESC LIMIT 1
    `;
    expect(audit[0]?.metadata).toMatch(/"webhookEnabled":\s*true/u);
    expect(audit[0]?.metadata).not.toContain(WEBHOOK_SECRET);
  }, 60_000);

  it('delivers one signed v1 webhook over pinned TLS and never replays it', async () => {
    await enableWebhookPreferences();
    await resetControl();
    await resetFixture('accept');
    await runIntake(intake);
    await emitLifecycle(serverId, 'STARTING', 'RUNNING');
    await runIntake(intake);
    const [queued] = await sql<
      { id: string; channel: string; state: string; config_revision: string }[]
    >`
      SELECT id, channel, state, config_revision FROM notification_deliveries
      WHERE channel = 'webhook' AND state = 'QUEUED'
      ORDER BY created_at DESC LIMIT 1
    `;
    expect(queued).toMatchObject({ channel: 'webhook', state: 'QUEUED', config_revision: 'w1' });
    expect(await delivery.runOnce()).toBe(true);
    const transcript = activeFixture().transcript();
    expect(transcript.requests).toBe(1);
    expect(transcript.methods).toEqual(['POST']);
    expect(transcript.paths).toEqual([WEBHOOK_PATH]);
    expect(transcript.sni).toBe(WEBHOOK_HOST);
    expect(transcript.tlsVersion).toMatch(/^TLSv1\.[23]$/u);
    const sent = transcript.headers[0] ?? {};
    expect(sent['content-type']).toBe('application/json; charset=utf-8');
    expect(sent['idempotency-key']).toBe(queued?.id ?? '');
    expect(sent[WEBHOOK_DELIVERY_ID_HEADER.toLowerCase()]).toBe(queued?.id ?? '');
    expect(sent[WEBHOOK_KEY_ID_HEADER.toLowerCase()]).toBe(WEBHOOK_KEY_ID);
    const timestamp = Number(sent[WEBHOOK_TIMESTAMP_HEADER.toLowerCase()]);
    expect(Number.isInteger(timestamp)).toBe(true);
    const body = Buffer.from(transcript.bodies[0] ?? '', 'utf8');
    expect(body.length).toBeLessThanOrEqual(2_048);
    const payload = webhookPayloadSchema.parse(JSON.parse(body.toString('utf8')));
    expect(payload).toMatchObject({
      version: 1,
      deliveryId: queued?.id,
      topic: 'SERVER_LIFECYCLE',
      kind: 'status.running',
      outcome: 'RUNNING',
      serverId,
    });
    expect(payload.occurredAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    expect(body.toString('utf8')).not.toContain(userEmail);
    expect(body.toString('utf8')).not.toContain(serverNames[0] ?? 'webhook-server-0');
    const signature = (sent[WEBHOOK_SIGNATURE_HEADER.toLowerCase()] ?? '').replace(/^v1=/u, '');
    expect(
      verifyWebhookSignature(
        {
          secret: WEBHOOK_SECRET,
          timestamp,
          deliveryId: queued?.id ?? '',
          keyId: WEBHOOK_KEY_ID,
          body,
        },
        signature,
      ),
    ).toBe(true);

    const [delivered] = await sql<{ state: string; safe_reason: string | null }[]>`
      SELECT state, safe_reason FROM notification_deliveries WHERE id = ${queued?.id ?? ''}
    `;
    expect(delivered).toEqual({ state: 'DELIVERED', safe_reason: null });
    const [emailRows] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM notification_deliveries WHERE channel = 'email'
    `;
    expect(emailRows?.count).toBe(0);
    const [leak] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM notification_deliveries d
      JOIN notification_inbox i ON i.id = d.inbox_id
      WHERE row_to_json(d)::text LIKE ${`%${WEBHOOK_SECRET}%`}
         OR row_to_json(d)::text LIKE ${`%${userEmail}%`}
         OR row_to_json(i)::text LIKE ${`%${WEBHOOK_SECRET}%`}
    `;
    expect(leak?.count).toBe(0);
    await resetFixture('accept');
    expect(await delivery.runOnce()).toBe(false);
    expect(activeFixture().transcript().requests).toBe(0);
    await delivery.reaperPass();
    expect(await delivery.runOnce()).toBe(false);
    expect(activeFixture().transcript().requests).toBe(0);
  }, 60_000);

  it('never emits webhook deliveries for ACCOUNT_SECURITY and suppresses forged webhook rows', async () => {
    await sql`DELETE FROM notification_rules WHERE user_id = ${userId}`;
    await sql`
      INSERT INTO notification_preferences (user_id, version, in_app_enabled, webhook_enabled)
      VALUES (${userId}, 10, true, true)
      ON CONFLICT (user_id) DO UPDATE SET
        version = 10, in_app_enabled = true, webhook_enabled = true,
        start_xid = pg_current_xact_id(), webhook_start_xid = pg_current_xact_id()
    `;
    await sql`
      INSERT INTO notification_rules (user_id, topic, scope_key, server_id, in_app, webhook)
      VALUES
        (${userId}, 'ACCOUNT_SECURITY', 'self', NULL, true, true),
        (${userId}, 'SERVER_LIFECYCLE', ${`server:${serverId}`}, ${serverId}, true, true)
    `;
    await resetControl();
    await resetFixture('accept');
    await runIntake(intake);
    await app.get(SystemEventsService).emit({
      type: 'user.two_factor.changed',
      targetType: 'user',
      targetId: userId,
      payload: { enabled: false },
    });
    await runIntake(intake);
    const [securityInbox] = await sql<{ id: string }[]>`
      SELECT id FROM notification_inbox
      WHERE user_id = ${userId} AND topic = 'ACCOUNT_SECURITY'
      ORDER BY created_at DESC LIMIT 1
    `;
    expect(securityInbox?.id).toBeDefined();
    const [webhookCount] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM notification_deliveries
      WHERE inbox_id = ${securityInbox?.id ?? ''} AND channel = 'webhook'
    `;
    expect(webhookCount?.count).toBe(0);
    const forgedId = crypto.randomUUID();
    const [prefs] = await sql<{ version: number }[]>`
      SELECT version FROM notification_preferences WHERE user_id = ${userId}
    `;
    await sql`
      INSERT INTO notification_deliveries (
        id, channel, target_kind, inbox_id, config_revision, preference_version, contact_revision,
        state, ready_at, expires_at
      ) VALUES (
        ${forgedId}, 'webhook', 'NOTIFICATION', ${securityInbox?.id ?? ''}, 'w1',
        ${prefs?.version ?? 1}, 1, 'QUEUED', clock_timestamp(), clock_timestamp() + interval '1 hour'
      )
    `;
    expect(await delivery.runOnce()).toBe(true);
    const [suppressed] = await sql<{ state: string; safe_reason: string }[]>`
      SELECT state, safe_reason FROM notification_deliveries WHERE id = ${forgedId}
    `;
    expect(suppressed).toEqual({ state: 'SUPPRESSED', safe_reason: 'webhook_topic' });
    expect(activeFixture().transcript().requests).toBe(0);
    await enableWebhookPreferences();
  }, 60_000);

  it('classifies 4xx as FAILED and dropped or timed-out requests as UNKNOWN without retry', async () => {
    await enableWebhookPreferences();
    await resetControl();
    await resetFixture('status', { status: 400 });
    await runIntake(intake);
    await emitLifecycle(serverIds[1] ?? serverId, 'STARTING', 'RUNNING');
    await runIntake(intake);
    expect(await delivery.runOnce()).toBe(true);
    const [failed] = await sql<{ id: string; state: string; safe_reason: string }[]>`
      SELECT id, state, safe_reason FROM notification_deliveries
      WHERE channel = 'webhook' ORDER BY created_at DESC LIMIT 1
    `;
    expect(failed).toMatchObject({ state: 'FAILED', safe_reason: 'http_rejected' });
    await resetFixture('accept');
    expect(await delivery.runOnce()).toBe(false);
    expect(activeFixture().transcript().requests).toBe(0);

    await resetFixture('drop_after_request');
    await emitLifecycle(serverIds[2] ?? serverId, 'STOPPED', 'RUNNING');
    await runIntake(intake);
    expect(await delivery.runOnce()).toBe(true);
    expect(activeFixture().transcript().requests).toBe(1);
    const [unknown] = await sql<{ state: string; safe_reason: string; attempt_count: number }[]>`
      SELECT state, safe_reason, attempt_count FROM notification_deliveries
      WHERE channel = 'webhook' ORDER BY created_at DESC LIMIT 1
    `;
    expect(unknown).toMatchObject({ state: 'UNKNOWN', safe_reason: 'response_ambiguous' });
    await resetFixture('accept');
    expect(await delivery.runOnce()).toBe(false);
    await delivery.reaperPass();
    expect(await delivery.runOnce()).toBe(false);
    expect(activeFixture().transcript().requests).toBe(0);
  }, 60_000);

  it('rotates config revision, abandons pre-rotation work and keeps restore/maintenance safe', async () => {
    await enableWebhookPreferences();
    await resetControl();
    await resetFixture('accept');
    const queued = await seedQueuedWebhook({ server: serverId, configRevision: 'w1' });
    const retry = await seedQueuedWebhook({
      server: serverId,
      configRevision: 'w1',
      state: 'RETRY_WAIT',
    });
    const eventId = crypto.randomUUID();
    const intentInbox = crypto.randomUUID();
    const intentId = crypto.randomUUID();
    await sql`
      INSERT INTO system_events (id, type, actor_type, target_type, target_id, payload)
      VALUES (${eventId}, 'server.status.changed', 'SYSTEM', 'server', ${serverId},
        ${JSON.stringify({ from: 'STARTING', to: 'RUNNING' })}::jsonb)
    `;
    await sql`
      INSERT INTO notification_inbox (
        id, user_id, server_id, source_event_id, topic, kind, outcome, occurred_at, expires_at
      ) VALUES (${intentInbox}, ${userId}, ${serverId}, ${eventId}, 'SERVER_LIFECYCLE',
        'status.running', 'RUNNING', clock_timestamp(), clock_timestamp() + interval '30 days')
    `;
    await sql`
      INSERT INTO notification_deliveries (
        id, channel, target_kind, inbox_id, config_revision, preference_version, contact_revision,
        state, owner, claim_generation, attempt_count, lease_expires_at, intent_at, expires_at
      ) VALUES (${intentId}, 'webhook', 'NOTIFICATION', ${intentInbox}, 'w1', 1, 1,
        'INTENT', 'old-worker', 1, 1, clock_timestamp() + interval '20 seconds',
        clock_timestamp(), clock_timestamp() + interval '1 hour')
    `;
    await sql`
      UPDATE notification_control
      SET webhook_activation_xid = NULL, webhook_activation_revision = 'w1',
          delivery_owner = NULL, delivery_lease_expires_at = NULL,
          leader_owner = NULL, lease_expires_at = NULL
      WHERE id = 'singleton'
    `;
    const rotatedEnv = { ...baseEnv, NOTIFICATIONS_WEBHOOK_CONFIG_REVISION: 'w2' };
    await app.close();
    app = await buildApp(rotatedEnv, activeFixture);
    delivery = app.get(NotificationDeliveryService);
    intake = app.get(NotificationIntakeService);
    expect(await delivery.runOnce()).toBe(false);
    expect(activeFixture().transcript().requests).toBe(0);
    const [control] = await sql<{ webhook_activation_revision: string | null }[]>`
      SELECT webhook_activation_revision FROM notification_control WHERE id = 'singleton'
    `;
    expect(control?.webhook_activation_revision).toBe('w2');
    const [intentAfter] = await sql<{ state: string; safe_reason: string }[]>`
      SELECT state, safe_reason FROM notification_deliveries WHERE id = ${intentId}
    `;
    expect(intentAfter).toEqual({ state: 'UNKNOWN', safe_reason: 'config_revision_changed' });
    const suppressed = await sql<{ id: string; state: string; safe_reason: string }[]>`
      SELECT id, state, safe_reason FROM notification_deliveries
      WHERE id IN (${queued.deliveryId}, ${retry.deliveryId}) ORDER BY id
    `;
    expect(suppressed).toHaveLength(2);
    for (const row of suppressed) {
      expect(row.state).toBe('SUPPRESSED');
      expect(row.safe_reason).toBe('config_changed');
    }
    await runIntake(intake);
    await emitLifecycle(serverIds[3] ?? serverId, 'STARTING', 'RUNNING');
    await runIntake(intake);
    expect(await delivery.runOnce()).toBe(true);
    expect(activeFixture().transcript().requests).toBe(1);
    const [rotated] = await sql<{ state: string; config_revision: string }[]>`
      SELECT state, config_revision FROM notification_deliveries
      WHERE channel = 'webhook' AND config_revision = 'w2'
      ORDER BY created_at DESC LIMIT 1
    `;
    expect(rotated).toEqual({ state: 'DELIVERED', config_revision: 'w2' });

    // Owner maintenance while flags off: reap/expire only, never claim or send.
    const maintenanceInbox = crypto.randomUUID();
    const maintenanceIntent = crypto.randomUUID();
    const maintenanceEvent = crypto.randomUUID();
    await sql`
      INSERT INTO system_events (id, type, actor_type, target_type, target_id, payload)
      VALUES (${maintenanceEvent}, 'server.status.changed', 'SYSTEM', 'server', ${serverId},
        ${JSON.stringify({ from: 'STARTING', to: 'RUNNING' })}::jsonb)
    `;
    await sql`
      INSERT INTO notification_inbox (
        id, user_id, server_id, source_event_id, topic, kind, outcome, occurred_at, expires_at
      ) VALUES (${maintenanceInbox}, ${userId}, ${serverId}, ${maintenanceEvent},
        'SERVER_LIFECYCLE', 'status.running', 'RUNNING', clock_timestamp(),
        clock_timestamp() + interval '30 days')
    `;
    await sql`
      INSERT INTO notification_deliveries (
        id, channel, target_kind, inbox_id, config_revision, preference_version, contact_revision,
        state, owner, claim_generation, attempt_count, lease_expires_at, intent_at, expires_at
      ) VALUES (${maintenanceIntent}, 'webhook', 'NOTIFICATION', ${maintenanceInbox}, 'w2', 1, 1,
        'INTENT', 'crash', 1, 1, clock_timestamp() - interval '1 minute',
        clock_timestamp(), clock_timestamp() + interval '1 hour')
    `;
    // SAFETY: NotificationDeliveryService only reads static ConfigService.get values in this off-path test.
    const offConfig = {
      get: (key: string) => (key === 'SERVER_NOTIFICATIONS_ENABLED' ? 'false' : undefined),
    } as ConfigService;
    const offWorker = new NotificationDeliveryService(db, offConfig);
    const requestsBefore = activeFixture().transcript().requests;
    await offWorker.maintenancePass();
    const [maintenanceResult] = await sql<{ state: string; safe_reason: string }[]>`
      SELECT state, safe_reason FROM notification_deliveries WHERE id = ${maintenanceIntent}
    `;
    expect(maintenanceResult).toEqual({ state: 'UNKNOWN', safe_reason: 'lease_expired' });
    expect(activeFixture().transcript().requests).toBe(requestsBefore);
    const output = execFileSync('bun', ['scripts/notifications-maintenance.mjs'], {
      env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL },
      encoding: 'utf8',
    });
    const parsed = maintenanceOutput.parse(JSON.parse(output));
    expect(parsed.ok).toBe(true);
    expect(Object.keys(parsed.counts)).toEqual(
      expect.arrayContaining(['ambiguousIntents', 'purgedDeliveries', 'purgedChallenges']),
    );
    expect(activeFixture().transcript().requests).toBe(requestsBefore);
  }, 90_000);

  it('enforces webhook queue/dispatch caps, bounded cleanup and secret non-disclosure', async () => {
    await enableWebhookPreferences();
    await resetControl();
    await resetFixture('accept');
    await runIntake(intake);
    await sql`
      INSERT INTO notification_rate_buckets (bucket_key, count, expires_at, updated_at)
      VALUES (${`deliver:user:${userId}:day`}, 20, clock_timestamp() + interval '1 day', clock_timestamp())
      ON CONFLICT (bucket_key) DO UPDATE SET count = 20, expires_at = EXCLUDED.expires_at
    `;
    await emitLifecycle(serverId, 'RUNNING', 'ERROR');
    await runIntake(intake);
    const [capped] = await sql<{ state: string; safe_reason: string }[]>`
      SELECT state, safe_reason FROM notification_deliveries
      WHERE channel = 'webhook' ORDER BY created_at DESC LIMIT 1
    `;
    expect(capped).toEqual({ state: 'SUPPRESSED', safe_reason: 'capacity_suppressed' });
    await sql`DELETE FROM notification_rate_buckets`;

    const queued = await seedQueuedWebhook({
      server: serverIds[1] ?? serverId,
      configRevision: 'w2',
    });
    await sql`
      INSERT INTO notification_rate_buckets (bucket_key, count, expires_at, updated_at)
      VALUES (${`dispatch:binding:${BINDING_ID}:min`}, 3, clock_timestamp() + interval '5 minutes', clock_timestamp())
      ON CONFLICT (bucket_key) DO UPDATE SET count = 3
    `;
    expect(await delivery.runOnce()).toBe(false);
    expect(activeFixture().transcript().requests).toBe(0);
    const [notClaimed] = await sql<{ state: string; attempt_count: number }[]>`
      SELECT state, attempt_count FROM notification_deliveries WHERE id = ${queued.deliveryId}
    `;
    expect(notClaimed).toEqual({ state: 'QUEUED', attempt_count: 0 });
    await sql`DELETE FROM notification_rate_buckets WHERE bucket_key LIKE 'dispatch:%'`;
    expect(await delivery.runOnce()).toBe(true);
    expect(activeFixture().transcript().requests).toBe(1);

    const oldDelivery = crypto.randomUUID();
    await sql`
      INSERT INTO notification_deliveries (
        id, channel, target_kind, inbox_id, config_revision, preference_version, contact_revision,
        state, expires_at, created_at, updated_at, finished_at
      ) VALUES (
        ${oldDelivery}, 'webhook', 'NOTIFICATION', NULL, 'w1', 1, 1, 'DELIVERED',
        clock_timestamp() - interval '14 days', clock_timestamp() - interval '15 days',
        clock_timestamp() - interval '15 days', clock_timestamp() - interval '15 days'
      )
    `;
    await delivery.cleanupPass();
    const [purged] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM notification_deliveries WHERE id = ${oldDelivery}
    `;
    expect(purged?.count).toBe(0);
    const [secretLeak] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM audit_log
      WHERE metadata::text LIKE ${`%${WEBHOOK_SECRET}%`}
        OR metadata::text LIKE ${`%${userEmail}%`}
    `;
    expect(secretLeak?.count).toBe(0);
  }, 60_000);
});
