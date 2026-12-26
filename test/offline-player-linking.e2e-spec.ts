/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import crypto from 'node:crypto';
import path from 'node:path';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test, type TestingModule } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import * as bcrypt from 'bcrypt';
import cookieParser from 'cookie-parser';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { Request as ExpressRequest } from 'express';
import postgres from 'postgres';
import request from 'supertest';
import { AppController } from '../src/app.controller';
import { AuditModule } from '../src/audit/audit.module';
import { AuthModule } from '../src/auth/auth.module';
import {
  GOOGLE_ID_TOKEN_VERIFIER,
  type GoogleIdTokenVerifier,
} from '../src/auth/google-token.service';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../src/auth/guards/permissions.guard';
import { RolesGuard } from '../src/auth/guards/roles.guard';
import { hashRefreshTokenId } from '../src/auth/refresh-token-id';
import { encrypt } from '../src/common/crypto.util';
import { DbExceptionFilter } from '../src/common/filters/db-exception.filter';
import { ThrottlerExceptionFilter } from '../src/common/filters/throttler-exception.filter';
import { CsrfOriginGuard } from '../src/common/guards/csrf-origin.guard';
import { requestIdMiddleware } from '../src/common/request-id.middleware';
import { DbModule, DRIZZLE, type DrizzleDB } from '../src/db/db.module';
import { runProductionMigrations } from '../src/db/migrate';
import { applyRuntimeGrants, provisionDatabaseRoles } from '../src/db/roles';
import * as schema from '../src/db/schema';
import { DockerService } from '../src/docker/docker.service';
import {
  MINECRAFT_ACCOUNT_LINKING_BOOT_SNAPSHOT,
  type MinecraftAccountLinkingBootSnapshot,
} from '../src/minecraft-account-linking/minecraft-account-linking.config';
import {
  OFFLINE_PLAYER_LINKING_BOOT_EPOCH,
  type OfflinePlayerLinkingBootSnapshot,
} from '../src/offline-player-linking/offline-player-linking.config';
import { offlinePlayerUuid } from '../src/offline-player-linking/offline-player-linking.identity';
import { offlinePlayerLinkingIngress } from '../src/offline-player-linking/offline-player-linking.ingress';
import { OfflinePlayerLinkingModule } from '../src/offline-player-linking/offline-player-linking.module';
import { OfflinePlayerRateLimiter } from '../src/offline-player-linking/offline-player-linking.rate-limit';
import { OfflinePlayerLinkingService } from '../src/offline-player-linking/offline-player-linking.service';
import { setupSwagger } from '../src/swagger';
import { SystemEventsModule } from '../src/system-events/system-events.module';
import { assertSafeTestDatabase } from './test-database';

jest.setTimeout(180_000);

const ORIGIN = 'https://panel.example.com';
const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const JWT_SECRET = 'item13-jwt-secret-0123456789abcdef-0123456789';
const GOOGLE_CLIENT_ID = 'item13-google-client.apps.googleusercontent.com';
const SENTINEL_PASSWORD = 'Item13-Password-Sentinel-42!';
const REAL_MIGRATIONS = path.resolve(process.cwd(), 'drizzle');
const BOOT_EPOCH = 13n;
const SERVER_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const SERVER_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const SERVER_OFFLIST = 'cccccccc-3333-4333-8333-333333333333';

interface GooglePayload {
  iss: string;
  sub: string;
  email: string;
  email_verified: boolean;
  nonce: string;
  iat: number;
  exp: number;
}

interface GoogleVerifierDouble {
  verifier: GoogleIdTokenVerifier;
  calls: () => number;
  register: (token: string, payload: GooglePayload) => void;
  failNext: () => void;
}

const createGoogleVerifierDouble = (): GoogleVerifierDouble => {
  let callCount = 0;
  let fail = false;
  const payloads = new Map<string, GooglePayload>();
  const verifier: GoogleIdTokenVerifier = {
    verifyIdToken: async (options) => {
      callCount += 1;
      if (fail) {
        fail = false;
        throw new Error('verifier unavailable');
      }
      const payload = payloads.get(options.idToken);
      if (payload === undefined) throw new Error('unknown credential');
      return { getPayload: () => payload };
    },
  };
  return {
    verifier,
    calls: () => callCount,
    register: (token, payload) => {
      payloads.set(token, payload);
    },
    failNext: () => {
      fail = true;
    },
  };
};

interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  refreshRowId: string;
  cookie: string;
}

interface FeatureUserRow {
  id: string;
  email: string;
  username: string;
  role: string;
  status: string;
  passwordHash: string | null;
  googleId: string | null;
  totpEnabled: boolean;
  totpSecret: string | null;
  mustChangePassword: boolean;
}

interface ServerRowFixture {
  id: string;
  provider?: string;
  version?: string;
  onlineMode?: boolean;
  status?: string;
  accessType?: string;
  ownerId: string;
}

const bootSnapshot = (
  enabled: boolean,
  claims: boolean,
  serverIds: string[],
): OfflinePlayerLinkingBootSnapshot =>
  Object.freeze({
    enabled,
    claimsRequested: claims,
    claimsEnabled: enabled && claims && serverIds.length > 0,
    serverIds: Object.freeze([...serverIds]),
    warnings: Object.freeze([]),
  });

const minecraftBoot = (enabled: boolean): MinecraftAccountLinkingBootSnapshot =>
  Object.freeze({
    enabled,
    providerEnabled: false,
    providerRequested: false,
    provider: null,
    warnings: Object.freeze([]),
  });

const nowSec = (): number => Math.floor(Date.now() / 1000);

const mintTotp = (secret: string): string => {
  // SAFETY: otplib generateSync is the repository TOTP seam used by the auth e2e suites.
  const otplib = require('otplib') as { generateSync: (options: { secret: string }) => string };
  return otplib.generateSync({ secret });
};

describe('Offline player UUID linking (PostgreSQL 16 e2e)', () => {
  let adminSql: postgres.Sql;
  let ownerSql: postgres.Sql;
  let appSql: postgres.Sql;
  let ownerUrl: string;
  let appUrl: string;
  const createdDatabases: string[] = [];
  const createdRoles: string[] = [];
  const trackedUsers: string[] = [];
  const trackedServers: string[] = [];
  const google = createGoogleVerifierDouble();
  const originalEnv: Record<string, string | undefined> = {};
  let defaultPasswordHash: string;
  let sourceCounter = 0;
  const bootOn = bootSnapshot(true, true, [SERVER_A, SERVER_B]);
  const bootIntakeOff = bootSnapshot(true, false, [SERVER_A, SERVER_B]);
  const bootOff = bootSnapshot(false, false, []);

  const makeRoleUrl = (role: string, password: string, database: string): string => {
    const base = new URL(process.env.TEST_DATABASE_URL ?? '');
    const port = base.port || '5432';
    return `${base.protocol}//${role}:${encodeURIComponent(password)}@${base.hostname}:${port}/${database}`;
  };

  const makeDatabaseUrl = (database: string): string => {
    const base = new URL(process.env.TEST_DATABASE_URL ?? '');
    const port = base.port || '5432';
    return `${base.protocol}//${base.username}:${base.password}@${base.hostname}:${port}/${database}`;
  };

  const createBlankDatabase = async (label: string): Promise<string> => {
    const name = `item13_${label}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    await adminSql.unsafe(`CREATE DATABASE "${name}"`);
    createdDatabases.push(name);
    return name;
  };

  interface BuildOptions {
    readonly db?: DrizzleDB;
    readonly mincap?: MinecraftAccountLinkingBootSnapshot;
  }

  const buildApp = async (
    boot: OfflinePlayerLinkingBootSnapshot,
    options: BuildOptions = {},
  ): Promise<INestApplication> => {
    const db = options.db ?? (drizzle(appSql, { schema }) as DrizzleDB);
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        ThrottlerModule.forRoot({ throttlers: [{ ttl: 60_000, limit: 1000 }] }),
        DbModule,
        AuditModule,
        SystemEventsModule,
        AuthModule,
        OfflinePlayerLinkingModule.register(boot),
      ],
      controllers: [AppController],
      providers: [
        { provide: APP_FILTER, useClass: ThrottlerExceptionFilter },
        { provide: APP_GUARD, useClass: CsrfOriginGuard },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_GUARD, useClass: PermissionsGuard },
        { provide: APP_GUARD, useClass: ThrottlerGuard },
        { provide: DockerService, useValue: { ping: jest.fn().mockResolvedValue(true) } },
        {
          provide: MINECRAFT_ACCOUNT_LINKING_BOOT_SNAPSHOT,
          useValue: options.mincap ?? minecraftBoot(false),
        },
      ],
    })
      .overrideProvider(DRIZZLE)
      .useValue(db)
      .overrideProvider(GOOGLE_ID_TOKEN_VERIFIER)
      .useValue(google.verifier)
      .overrideProvider(OFFLINE_PLAYER_LINKING_BOOT_EPOCH)
      .useValue(BOOT_EPOCH)
      .overrideProvider(OfflinePlayerRateLimiter)
      .useValue(new OfflinePlayerRateLimiter())
      .compile();
    const nestApp = moduleFixture.createNestApplication();
    nestApp.getHttpAdapter().getInstance().set('trust proxy', 1);
    nestApp.use((req: ExpressRequest, _res: unknown, next: () => void) => {
      const explicit = req.get('X-Item13-Source');
      if (typeof explicit === 'string' && explicit.length > 0) {
        req.headers['x-forwarded-for'] = explicit;
      } else {
        sourceCounter += 1;
        req.headers['x-forwarded-for'] = `198.51.100.${(sourceCounter % 200) + 1}`;
      }
      next();
    });
    nestApp.use(
      offlinePlayerLinkingIngress({
        enabled: boot.enabled,
        canonicalOrigin: ORIGIN,
      }),
    );
    nestApp.use(cookieParser());
    nestApp.use(requestIdMiddleware);
    nestApp.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
    );
    nestApp.setGlobalPrefix('api', { exclude: ['/health'] });
    nestApp.useGlobalFilters(new DbExceptionFilter());
    setupSwagger(
      nestApp,
      nestApp.get(ConfigService),
      false,
      options.mincap ?? minecraftBoot(false),
      boot,
    );
    await nestApp.init();
    return nestApp;
  };

  const createUser = async (
    overrides: {
      role?: string;
      passwordHash?: string | null;
      googleId?: string | null;
      totpEnabled?: boolean;
      totpSecret?: string | null;
      status?: string;
      mustChangePassword?: boolean;
      minecraftUuid?: string | null;
      minecraftName?: string | null;
      minecraftVerified?: boolean;
    } = {},
  ): Promise<FeatureUserRow> => {
    const id = crypto.randomUUID();
    const suffix = crypto.randomBytes(4).toString('hex');
    const email = `item13-${suffix}@example.test`;
    const username = `item13_${suffix}`;
    const passwordHash =
      overrides.passwordHash === undefined ? defaultPasswordHash : overrides.passwordHash;
    const [row] = await ownerSql<FeatureUserRow[]>`
      INSERT INTO users (id, email, username, role, password_hash, google_id, totp_enabled,
                         totp_secret, status, must_change_password, minecraft_uuid,
                         minecraft_name, minecraft_verified)
      VALUES (
        ${id}, ${email}, ${username}, ${overrides.role ?? 'USER'}, ${passwordHash},
        ${overrides.googleId ?? null}, ${overrides.totpEnabled ?? false},
        ${overrides.totpSecret ?? null}, ${overrides.status ?? 'ACTIVE'},
        ${overrides.mustChangePassword ?? false}, ${overrides.minecraftUuid ?? null},
        ${overrides.minecraftName ?? null}, ${overrides.minecraftVerified ?? false}
      )
      RETURNING id, email, username, role, status, password_hash AS "passwordHash",
                google_id AS "googleId", totp_enabled AS "totpEnabled",
                totp_secret AS "totpSecret", must_change_password AS "mustChangePassword"
    `;
    if (row === undefined) throw new Error('user insert failed');
    trackedUsers.push(id);
    return row;
  };

  let portCounter = 0;
  const createServer = async (fixture: ServerRowFixture): Promise<string> => {
    await ownerSql`DELETE FROM servers WHERE id = ${fixture.id}`;
    portCounter += 1;
    const port = 30000 + (process.pid % 2000) + portCounter;
    await ownerSql`
      INSERT INTO servers (id, name, provider, version, port, status, online_mode, owner_id, access_type)
      VALUES (${fixture.id}, ${`srv-${fixture.id.slice(0, 8)}`}, ${fixture.provider ?? 'VANILLA'},
              ${fixture.version ?? '1.21.1'}, ${port}, ${fixture.status ?? 'STOPPED'},
              ${fixture.onlineMode ?? false}, ${fixture.ownerId}, ${fixture.accessType ?? 'OPEN'})
    `;
    trackedServers.push(fixture.id);
    return fixture.id;
  };

  const grantAccess = async (
    userId: string,
    serverId: string,
    status: 'PENDING' | 'APPROVED',
  ): Promise<void> => {
    await ownerSql`
      INSERT INTO server_access (id, user_id, server_id, status, approved_at)
      VALUES (${crypto.randomUUID()}, ${userId}, ${serverId}, ${status}, ${status === 'APPROVED' ? new Date() : null})
      ON CONFLICT (user_id, server_id) DO UPDATE SET status = EXCLUDED.status, approved_at = EXCLUDED.approved_at
    `;
  };

  const issueSession = async (
    app: INestApplication,
    user: FeatureUserRow,
    options: { readonly accessExpiresIn?: '15m' | '2s' } = {},
  ): Promise<SessionTokens> => {
    const jwt = app.get(JwtService);
    const jti = crypto.randomBytes(32).toString('base64url');
    const expiresIn: '15m' | '2s' = options.accessExpiresIn ?? '15m';
    const accessToken = await jwt.signAsync(
      { sub: user.id, type: 'access', username: user.username, role: user.role },
      { expiresIn },
    );
    const refreshToken = await jwt.signAsync(
      { sub: user.id, type: 'refresh', jti },
      { expiresIn: '7d' },
    );
    const rowId = crypto.randomUUID();
    await ownerSql`
      INSERT INTO refresh_tokens (id, token_id_hash, user_id, expires_at)
      VALUES (${rowId}, ${hashRefreshTokenId(jti)}, ${user.id}, now() + interval '7 days')
    `;
    return {
      accessToken,
      refreshToken,
      refreshRowId: rowId,
      cookie: `access_token=${accessToken}; refresh_token=${refreshToken}`,
    };
  };

  const insertLink = async (
    userId: string,
    serverId: string,
    name: string,
    offlineUuid: string,
  ): Promise<string> => {
    const [row] = await ownerSql<{ link_id: string }[]>`
      INSERT INTO offline_player_links (user_id, server_id, kind, name, offline_uuid)
      VALUES (${userId}, ${serverId}, 'offline_self_asserted', ${name}, ${offlineUuid}::uuid)
      RETURNING link_id
    `;
    if (row === undefined) throw new Error('link insert failed');
    return row.link_id;
  };

  const insertIntent = async (input: {
    userId: string;
    refreshRowId: string;
    serverId: string;
    action: 'link' | 'rename' | 'unlink';
    expectedLinkId?: string | null;
    name?: string | null;
    offlineUuid?: string | null;
    stepUpKind?: 'password' | 'google';
    nonceDigest?: string | null;
    expiresInMs?: number;
    bootEpoch?: bigint;
  }): Promise<string> => {
    const intentId = crypto.randomUUID();
    await ownerSql`
      INSERT INTO offline_player_link_intents
        (user_id, intent_id, refresh_row_id, server_id, boot_epoch, action, expected_link_id,
         name, offline_uuid, step_up_kind, nonce_digest, expires_at)
      VALUES (
        ${input.userId}, ${intentId}, ${input.refreshRowId}, ${input.serverId},
        ${(input.bootEpoch ?? BOOT_EPOCH).toString()}::bigint, ${input.action},
        ${input.expectedLinkId ?? null}, ${input.name ?? null}, ${input.offlineUuid ?? null},
        ${input.stepUpKind ?? 'password'}, ${input.nonceDigest ?? null},
        now() + (${input.expiresInMs ?? 120_000} || ' milliseconds')::interval
      )
    `;
    return intentId;
  };

  const auditRowsFor = async (userId: string) =>
    ownerSql<
      {
        action: string;
        outcome: string;
        metadata: Record<string, unknown>;
        actor_type: string;
        actor_id: string | null;
        target_type: string;
        target_id: string | null;
      }[]
    >`
      SELECT action, outcome, metadata, actor_type, actor_id, target_type, target_id
        FROM audit_log WHERE target_id = ${userId} ORDER BY seq
    `;

  const eventRowsFor = async (userId: string) =>
    ownerSql<{ type: string; payload: Record<string, unknown> }[]>`
      SELECT type, payload FROM system_events WHERE target_id = ${userId} ORDER BY seq
    `;

  const expectNoStoreHeaders = (res: request.Response): void => {
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  };

  const getLinks = (app: INestApplication, session: { cookie: string }) =>
    request(app.getHttpServer())
      .get('/api/me/offline-player-links')
      .set('Cookie', session.cookie)
      .set('Origin', ORIGIN);

  const prepare = (
    app: INestApplication,
    session: { cookie: string },
    body: Record<string, unknown>,
    source?: string,
  ) => {
    const req = request(app.getHttpServer())
      .post('/api/me/offline-player-links/prepare')
      .set('Cookie', session.cookie)
      .set('Origin', ORIGIN);
    if (source !== undefined) req.set('X-Item13-Source', source);
    return req.send(body);
  };

  const confirm = (
    app: INestApplication,
    session: { cookie: string },
    body: Record<string, unknown>,
  ) =>
    request(app.getHttpServer())
      .post('/api/me/offline-player-links/confirm')
      .set('Cookie', session.cookie)
      .set('Origin', ORIGIN)
      .send(body);

  const confirmUnlink = (app: INestApplication, session: { cookie: string }, intentId: string) =>
    confirm(app, session, { intentId, proof: { kind: 'password', password: SENTINEL_PASSWORD } });

  const linkOnce = async (
    app: INestApplication,
    session: { cookie: string },
    serverId: string,
    name: string,
  ): Promise<{ linkId: string; offlineUuid: string }> => {
    const prepared = await prepare(app, session, { action: 'link', serverId, name });
    expect(prepared.status).toBe(201);
    const confirmed = await confirm(app, session, {
      intentId: prepared.body.intentId as string,
      proof: { kind: 'password', password: SENTINEL_PASSWORD },
    });
    expect(confirmed.status).toBe(200);
    return {
      linkId: confirmed.body.link.linkId as string,
      offlineUuid: confirmed.body.link.offlineUuid as string,
    };
  };

  beforeAll(async () => {
    for (const key of [
      'JWT_SECRET',
      'JWT_EXPIRES_IN',
      'JWT_REFRESH_EXPIRES_IN',
      'ENCRYPTION_KEY',
      'GOOGLE_CLIENT_ID',
      'SWAGGER_ENABLED',
      'CORS_ORIGIN',
      'DATABASE_URL',
      'MINECRAFT_OFFLINE_PLAYER_LINKING_ENABLED',
      'MINECRAFT_OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED',
      'MINECRAFT_OFFLINE_PLAYER_LINKING_SERVER_IDS',
      'MINECRAFT_ACCOUNT_LINKING_ENABLED',
      'MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED',
    ]) {
      originalEnv[key] = process.env[key];
    }
    process.env.JWT_SECRET = JWT_SECRET;
    process.env.JWT_EXPIRES_IN = '15m';
    process.env.JWT_REFRESH_EXPIRES_IN = '7d';
    process.env.ENCRYPTION_KEY = ENCRYPTION_KEY;
    process.env.GOOGLE_CLIENT_ID = GOOGLE_CLIENT_ID;
    process.env.SWAGGER_ENABLED = 'true';
    process.env.CORS_ORIGIN = ORIGIN;
    delete process.env.MINECRAFT_OFFLINE_PLAYER_LINKING_ENABLED;
    delete process.env.MINECRAFT_OFFLINE_PLAYER_LINKING_CLAIMS_ENABLED;
    delete process.env.MINECRAFT_OFFLINE_PLAYER_LINKING_SERVER_IDS;
    delete process.env.DATABASE_URL;

    defaultPasswordHash = await bcrypt.hash(SENTINEL_PASSWORD, 4);

    const databaseUrl = assertSafeTestDatabase();
    adminSql = postgres(databaseUrl, { max: 1 });
    await adminSql`SELECT 1`;
    const featureDatabaseName = await createBlankDatabase('app');
    const ownerRole = `item13_owner_${crypto.randomBytes(4).toString('hex')}`;
    const appRole = `item13_app_${crypto.randomBytes(4).toString('hex')}`;
    createdRoles.push(ownerRole, appRole);
    ownerUrl = makeRoleUrl(ownerRole, `owner_pw_${ownerRole}`, featureDatabaseName);
    appUrl = makeRoleUrl(appRole, `app_pw_${appRole}`, featureDatabaseName);
    const adminFeatureUrl = makeDatabaseUrl(featureDatabaseName);
    await provisionDatabaseRoles({ adminUrl: adminFeatureUrl, ownerUrl, appUrl });
    await runProductionMigrations(ownerUrl, REAL_MIGRATIONS);
    await applyRuntimeGrants(ownerUrl, { appRole });
    process.env.DATABASE_URL = appUrl;
    ownerSql = postgres(ownerUrl, { max: 8 });
    appSql = postgres(appUrl, { max: 8 });
  });

  afterAll(async () => {
    try {
      if (ownerSql !== undefined) {
        await ownerSql`DELETE FROM offline_player_link_intents`.catch(() => {});
        await ownerSql`DELETE FROM offline_player_links`.catch(() => {});
        await ownerSql.end({ timeout: 5 });
      }
      if (appSql !== undefined) await appSql.end({ timeout: 5 });
      if (adminSql !== undefined) {
        for (const name of createdDatabases) {
          await adminSql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
        }
        for (const role of createdRoles) {
          try {
            await adminSql.unsafe(`DROP ROLE IF EXISTS "${role.replaceAll('"', '""')}"`);
          } catch {
            // best effort
          }
        }
        await adminSql.end({ timeout: 5 });
      }
    } finally {
      for (const key of Object.keys(originalEnv)) {
        const value = originalEnv[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  afterEach(async () => {
    const servers = [...trackedServers];
    trackedServers.length = 0;
    for (const serverId of servers) {
      await ownerSql`DELETE FROM servers WHERE id = ${serverId}`.catch(() => {});
    }
    const users = trackedUsers.splice(0);
    for (const userId of users) {
      await ownerSql`DELETE FROM users WHERE id = ${userId}`.catch(() => {});
    }
    await ownerSql`DELETE FROM offline_player_link_intents`.catch(() => {});
  });

  const throwingDb = {
    select: () => {
      throw new Error('item13 db select must not run');
    },
    execute: () => {
      throw new Error('item13 db execute must not run');
    },
    transaction: () => {
      throw new Error('item13 db transaction must not run');
    },
  } as unknown as DrizzleDB;

  it('exposes the additive identity capability and Swagger per master flag; off is a uniform 404 with zero DB or network work', async () => {
    const offApp = await buildApp(bootOff, { db: throwingDb, mincap: minecraftBoot(false) });
    const onApp = await buildApp(bootOn, { mincap: minecraftBoot(false) });
    const bothApp = await buildApp(bootOn, { mincap: minecraftBoot(true) });
    const mcOnlyApp = await buildApp(bootOff, { mincap: minecraftBoot(true) });
    const intakeOffApp = await buildApp(bootIntakeOff, { mincap: minecraftBoot(false) });
    try {
      const offInfo = await request(offApp.getHttpServer()).get('/api/info');
      expect(offInfo.status).toBe(200);
      expect(offInfo.body.capabilities.identity).toBeUndefined();
      const offSpec = await request(offApp.getHttpServer()).get('/docs-json');
      expect(
        Object.keys(offSpec.body.paths).filter((entry) => entry.includes('offline-player-links')),
      ).toEqual([]);

      const paths = [
        '/api/me/offline-player-links',
        '/api/me/offline-player-links/prepare',
        '/api/me/offline-player-links/confirm',
        '/API/ME/OFFLINE-PLAYER-LINKS',
        '/api/me/x/../offline-player-links/prepare',
        '/%61pi/me/offline-player-links/confirm',
        '/api/me/offline-player-links?query=1',
      ];
      for (const method of ['get', 'post', 'put', 'patch', 'delete', 'options'] as const) {
        for (const apiPath of paths) {
          const response = await request(offApp.getHttpServer())[method](apiPath).send({});
          expect(response.status).toBe(404);
          expect(response.text ?? '').toBe('');
          expectNoStoreHeaders(response);
        }
      }
      const head = await request(offApp.getHttpServer()).head('/api/me/offline-player-links');
      expect(head.status).toBe(404);
      expect(google.calls()).toBe(0);

      const onInfo = await request(onApp.getHttpServer()).get('/api/info');
      expect(onInfo.body.capabilities.identity).toEqual({
        offlinePlayerUuidLinking: { version: 1, manage: true, claims: true },
      });
      const onSpec = await request(onApp.getHttpServer()).get('/docs-json');
      expect(
        Object.keys(onSpec.body.paths)
          .filter((entry) => entry.includes('offline-player-links'))
          .sort(),
      ).toEqual([
        '/api/me/offline-player-links',
        '/api/me/offline-player-links/confirm',
        '/api/me/offline-player-links/prepare',
      ]);

      const bothInfo = await request(bothApp.getHttpServer()).get('/api/info');
      expect(bothInfo.body.capabilities.identity).toEqual({
        minecraftAccountLinking: { version: 1, manage: true, microsoftProof: false },
        offlinePlayerUuidLinking: { version: 1, manage: true, claims: true },
      });
      const mcOnlyInfo = await request(mcOnlyApp.getHttpServer()).get('/api/info');
      expect(mcOnlyInfo.body.capabilities.identity).toEqual({
        minecraftAccountLinking: { version: 1, manage: true, microsoftProof: false },
      });
      const intakeInfo = await request(intakeOffApp.getHttpServer()).get('/api/info');
      expect(intakeInfo.body.capabilities.identity).toEqual({
        offlinePlayerUuidLinking: { version: 1, manage: true, claims: false },
      });
    } finally {
      await offApp.close();
      await onApp.close();
      await bothApp.close();
      await mcOnlyApp.close();
      await intakeOffApp.close();
    }
  });

  it('links a self-asserted offline claim end to end with preview, consumption and evidence', async () => {
    const app = await buildApp(bootOn);
    try {
      const owner = await createUser({});
      await createServer({ id: SERVER_A, ownerId: owner.id });
      const user = await createUser({});
      const session = await issueSession(app, user);

      const unauthenticated = await request(app.getHttpServer())
        .get('/api/me/offline-player-links')
        .set('Origin', ORIGIN);
      expect(unauthenticated.status).toBe(401);

      const empty = await getLinks(app, session);
      expect(empty.status).toBe(200);
      expect(empty.body).toEqual({
        links: [],
        claimableServerIds: [SERVER_A],
        stepUp: 'password',
        totpRequired: false,
      });
      expectNoStoreHeaders(empty);

      const malformed = await prepare(app, session, {
        action: 'link',
        serverId: SERVER_A,
        name: 'Alice',
        offlineUuid: '10920508-d5d8-3eed-93d2-92f193afe7d7',
      });
      expect(malformed.status).toBe(400);
      expect(malformed.body.error).toBe('ValidationError');
      const badName = await prepare(app, session, {
        action: 'link',
        serverId: SERVER_A,
        name: 'Alice\n',
      });
      expect(badName.status).toBe(400);

      const query = await request(app.getHttpServer())
        .get('/api/me/offline-player-links?serverId=x')
        .set('Cookie', session.cookie)
        .set('Origin', ORIGIN);
      expect(query.status).toBe(400);

      const prepared = await prepare(app, session, {
        action: 'link',
        serverId: SERVER_A,
        name: 'Alice',
      });
      expect(prepared.status).toBe(201);
      expectNoStoreHeaders(prepared);
      expect(prepared.body).toMatchObject({
        action: 'link',
        current: null,
        proposed: {
          serverId: SERVER_A,
          name: 'Alice',
          offlineUuid: '10920508-d5d8-3eed-93d2-92f193afe7d7',
          kind: 'offline_self_asserted',
        },
        stepUp: { kind: 'password', totpRequired: false },
      });
      expect(prepared.body.stepUp).not.toHaveProperty('nonce');
      const intentId = prepared.body.intentId as string;
      const [intentRow] = await ownerSql<{ step_up_kind: string; nonce_digest: string | null }[]>`
        SELECT step_up_kind, nonce_digest FROM offline_player_link_intents WHERE user_id = ${user.id}
      `;
      expect(intentRow?.step_up_kind).toBe('password');
      expect(intentRow?.nonce_digest).toBeNull();

      const wrong = await confirm(app, session, {
        intentId,
        proof: { kind: 'password', password: 'wrong-password' },
      });
      expect(wrong.status).toBe(403);
      expect(wrong.body.error).toBe('OfflinePlayerStepUpRequired');
      expectNoStoreHeaders(wrong);
      expect(
        await ownerSql`SELECT 1 FROM offline_player_links WHERE user_id = ${user.id}`,
      ).toHaveLength(0);
      expect(await auditRowsFor(user.id)).toHaveLength(0);

      const confirmed = await confirm(app, session, {
        intentId,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(confirmed.status).toBe(200);
      expectNoStoreHeaders(confirmed);
      expect(confirmed.body.link).toMatchObject({
        serverId: SERVER_A,
        kind: 'offline_self_asserted',
        name: 'Alice',
        offlineUuid: '10920508-d5d8-3eed-93d2-92f193afe7d7',
      });
      expect(confirmed.body.link.recordedAt).toEqual(expect.any(String));

      expect(
        await ownerSql`SELECT 1 FROM offline_player_link_intents WHERE user_id = ${user.id}`,
      ).toHaveLength(0);
      const replay = await confirm(app, session, {
        intentId,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(replay.status).toBe(404);
      expect(replay.body.error).toBe('OfflinePlayerLinkNotFound');

      const audits = await auditRowsFor(user.id);
      expect(audits.map((row) => row.action)).toEqual(['user.offline_player_link.link']);
      expect(audits[0]?.metadata).toEqual({
        action: 'link',
        kind: 'offline_self_asserted',
        serverId: SERVER_A,
        from: 'UNLINKED',
        to: 'LINKED',
      });
      expect(JSON.stringify(audits[0]?.metadata)).not.toContain('Alice');
      const events = await eventRowsFor(user.id);
      expect(events.map((row) => row.type)).toEqual(['user.offline_player_link.changed']);

      const read = await getLinks(app, session);
      expect(read.body.links).toEqual([
        {
          linkId: confirmed.body.link.linkId,
          serverId: SERVER_A,
          kind: 'offline_self_asserted',
          name: 'Alice',
          offlineUuid: '10920508-d5d8-3eed-93d2-92f193afe7d7',
          recordedAt: confirmed.body.link.recordedAt,
        },
      ]);
    } finally {
      await app.close();
    }
  });

  it('separates exact-case UUID twins while rejecting a case-folded reservation generically and rolling back', async () => {
    const app = await buildApp(bootOn);
    try {
      const owner = await createUser({});
      await createServer({ id: SERVER_A, ownerId: owner.id });
      await createServer({ id: SERVER_B, ownerId: owner.id });
      const first = await createUser({});
      const second = await createUser({});
      const third = await createUser({});
      const firstSession = await issueSession(app, first);
      const secondSession = await issueSession(app, second);
      const thirdSession = await issueSession(app, third);

      const alice = await linkOnce(app, firstSession, SERVER_A, 'Alice');
      expect(alice.offlineUuid).toBe('10920508-d5d8-3eed-93d2-92f193afe7d7');

      const prepared = await prepare(app, secondSession, {
        action: 'link',
        serverId: SERVER_A,
        name: 'Alice',
      });
      expect(prepared.status).toBe(201);
      const blocked = await confirm(app, secondSession, {
        intentId: prepared.body.intentId as string,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(blocked.status).toBe(409);
      expect(blocked.body.error).toBe('OfflinePlayerLinkConflict');
      expect(JSON.stringify(blocked.body)).not.toContain('Alice');
      expect(
        await ownerSql`SELECT 1 FROM offline_player_links WHERE user_id = ${second.id}`,
      ).toHaveLength(0);
      // Rollback restores the staged intent and writes no evidence.
      expect(
        await ownerSql`SELECT 1 FROM offline_player_link_intents WHERE user_id = ${second.id} AND intent_id = ${prepared.body.intentId as string}`,
      ).toHaveLength(1);
      expect(await auditRowsFor(second.id)).toHaveLength(0);
      expect(await eventRowsFor(second.id)).toHaveLength(0);
      // A fresh prepare supersedes the rolled-back intent; the old intent then 404s.
      const fresh = await prepare(app, secondSession, {
        action: 'link',
        serverId: SERVER_A,
        name: 'Alice',
      });
      expect(fresh.status).toBe(201);
      expect(fresh.body.intentId).not.toBe(prepared.body.intentId);
      const stale = await confirm(app, secondSession, {
        intentId: prepared.body.intentId as string,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(stale.status).toBe(404);

      const foldedPrepare = await prepare(app, thirdSession, {
        action: 'link',
        serverId: SERVER_A,
        name: 'ALICE',
      });
      expect(foldedPrepare.status).toBe(201);
      expect(foldedPrepare.body.proposed.offlineUuid).toBe('81b5a0ee-ef3e-349d-9a7e-1a5138d5583b');
      const folded = await confirm(app, thirdSession, {
        intentId: foldedPrepare.body.intentId as string,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(folded.status).toBe(409);
      expect(folded.body.error).toBe('OfflinePlayerLinkConflict');
      expect(await auditRowsFor(third.id)).toHaveLength(0);

      // Same exact name is independent on another eligible server.
      const otherServer = await linkOnce(app, firstSession, SERVER_B, 'Alice');
      expect(otherServer.linkId).not.toBe(alice.linkId);
      expect(otherServer.offlineUuid).toBe(alice.offlineUuid);

      const service = app.get(OfflinePlayerLinkingService);
      expect(service.probeCounts().reservation_conflict).toBeGreaterThanOrEqual(2);
      expect(service.probeCounts().step_up_denied ?? 0).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('renames the exact own incarnation, allows case-only renames and rolls back a foreign conflict completely', async () => {
    const app = await buildApp(bootOn);
    const owner = await createUser({});
    await createServer({ id: SERVER_A, ownerId: owner.id });
    const user = await createUser({});
    const other = await createUser({});
    let linked: { linkId: string; offlineUuid: string };
    try {
      const session = await issueSession(app, user);
      const otherSession = await issueSession(app, other);
      linked = await linkOnce(app, session, SERVER_A, 'Alice');

      const noop = await prepare(app, session, {
        action: 'rename',
        linkId: linked.linkId,
        name: 'Alice',
      });
      expect(noop.status).toBe(409);
      expect(noop.body.error).toBe('OfflinePlayerLinkChanged');

      await linkOnce(app, otherSession, SERVER_A, 'Bob');

      const toBob = await prepare(app, session, {
        action: 'rename',
        linkId: linked.linkId,
        name: 'Bob',
      });
      expect(toBob.status).toBe(201);
      expect(toBob.body.current).toMatchObject({ linkId: linked.linkId, name: 'Alice' });
      expect(toBob.body.proposed).toEqual({
        serverId: SERVER_A,
        name: 'Bob',
        offlineUuid: offlinePlayerUuid('Bob'),
        kind: 'offline_self_asserted',
      });
      const conflict = await confirm(app, session, {
        intentId: toBob.body.intentId as string,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(conflict.status).toBe(409);
      expect(conflict.body.error).toBe('OfflinePlayerLinkConflict');
      const rows = await ownerSql<{ link_id: string; name: string }[]>`
        SELECT link_id, name FROM offline_player_links WHERE user_id = ${user.id}
      `;
      expect(rows).toEqual([{ link_id: linked.linkId, name: 'Alice' }]);
      expect(
        await ownerSql`SELECT 1 FROM offline_player_link_intents WHERE user_id = ${user.id} AND intent_id = ${toBob.body.intentId as string}`,
      ).toHaveLength(1);
      expect((await auditRowsFor(user.id)).map((row) => row.action)).toEqual([
        'user.offline_player_link.link',
      ]);
    } finally {
      await app.close();
    }

    const app2 = await buildApp(bootOn);
    try {
      const session = await issueSession(app2, user);
      const caseOnly = await prepare(app2, session, {
        action: 'rename',
        linkId: (
          await ownerSql<
            { link_id: string }[]
          >`SELECT link_id FROM offline_player_links WHERE user_id = ${user.id}`
        )[0]?.link_id as string,
        name: 'alice',
      });
      expect(caseOnly.status).toBe(201);
      const renamed = await confirm(app2, session, {
        intentId: caseOnly.body.intentId as string,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(renamed.status).toBe(200);
      expect(renamed.body.link.name).toBe('alice');
      expect(renamed.body.link.offlineUuid).toBe('40f5db53-a47a-33ee-b1f6-db0e20deded4');
      expect(renamed.body.link.linkId).not.toBe(linked.linkId);
      const rows = await ownerSql<{ link_id: string; name: string; offline_uuid: string }[]>`
        SELECT link_id, name, offline_uuid::text AS offline_uuid FROM offline_player_links WHERE user_id = ${user.id}
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.name).toBe('alice');
      expect(rows[0]?.link_id).toBe(renamed.body.link.linkId);
      expect((await auditRowsFor(user.id)).map((row) => row.action)).toEqual([
        'user.offline_player_link.link',
        'user.offline_player_link.rename',
      ]);
    } finally {
      await app2.close();
    }
  });

  it('unlinks the exact own incarnation with re-auth and rejects stale or foreign link ids', async () => {
    const app = await buildApp(bootOn);
    const owner = await createUser({});
    await createServer({ id: SERVER_A, ownerId: owner.id });
    const user = await createUser({});
    const other = await createUser({});
    let linked: { linkId: string; offlineUuid: string };
    let previewIntentId = '';
    let session: SessionTokens;
    try {
      session = await issueSession(app, user);
      const otherSession = await issueSession(app, other);
      linked = await linkOnce(app, session, SERVER_A, 'Alice');
      const otherLink = await linkOnce(app, otherSession, SERVER_A, 'Bob');

      const foreign = await prepare(app, session, { action: 'unlink', linkId: otherLink.linkId });
      expect(foreign.status).toBe(404);
      expect(foreign.body.error).toBe('OfflinePlayerLinkNotFound');

      const preview = await prepare(app, session, { action: 'unlink', linkId: linked.linkId });
      expect(preview.status).toBe(201);
      expect(preview.body.current).toMatchObject({
        linkId: linked.linkId,
        serverId: SERVER_A,
        name: 'Alice',
      });
      expect(preview.body.proposed).toBeNull();
      previewIntentId = preview.body.intentId as string;

      const notYet = await confirm(app, session, {
        intentId: previewIntentId,
        proof: { kind: 'password', password: 'wrong-password' },
      });
      expect(notYet.status).toBe(403);
      expect(
        await ownerSql`SELECT 1 FROM offline_player_links WHERE link_id = ${linked.linkId}`,
      ).toHaveLength(1);
    } finally {
      await app.close();
    }

    const app2 = await buildApp(bootOn);
    try {
      const done = await confirmUnlink(app2, session, previewIntentId);
      expect(done.status).toBe(204);
      expect(done.text ?? '').toBe('');
      expectNoStoreHeaders(done);
      expect(
        await ownerSql`SELECT 1 FROM offline_player_links WHERE link_id = ${linked.linkId}`,
      ).toHaveLength(0);
      expect((await auditRowsFor(user.id)).map((row) => row.action)).toEqual([
        'user.offline_player_link.link',
        'user.offline_player_link.unlink',
      ]);

      const stale = await prepare(app2, session, { action: 'unlink', linkId: linked.linkId });
      expect(stale.status).toBe(404);
      const read = await getLinks(app2, session);
      expect(read.body.links).toEqual([]);
    } finally {
      await app2.close();
    }
  });

  it('enforces visibility, role separation and target eligibility before target-specific results', async () => {
    const app = await buildApp(bootOn);
    const admin = await createUser({ role: 'ADMIN' });
    const mod = await createUser({ role: 'MOD' });
    const user = await createUser({});
    const adminSession = await issueSession(app, admin);
    const modSession = await issueSession(app, mod);
    const userSession = await issueSession(app, user);
    let linkedOnB: { linkId: string; offlineUuid: string };
    try {
      await createServer({ id: SERVER_A, ownerId: admin.id, accessType: 'OPEN' });
      await createServer({ id: SERVER_B, ownerId: admin.id, accessType: 'REQUEST' });
      const offListOwner = await createUser({ role: 'ADMIN' });
      await createServer({
        id: SERVER_OFFLIST,
        ownerId: offListOwner.id,
        accessType: 'OPEN',
      });

      // Admin sees every non-creating server; mod/user see OPEN or approved REQUEST.
      const adminRead = await getLinks(app, adminSession);
      expect(adminRead.body.claimableServerIds).toEqual([SERVER_A, SERVER_B]);
      const userRead = await getLinks(app, userSession);
      expect(userRead.body.claimableServerIds).toEqual([SERVER_A]);

      // Hidden REQUEST server is indistinguishable from an absent one.
      const hidden = await prepare(app, userSession, {
        action: 'link',
        serverId: SERVER_B,
        name: 'Alice',
      });
      expect(hidden.status).toBe(404);
      expect(hidden.body).toMatchObject({
        statusCode: 404,
        error: 'OfflinePlayerLinkNotFound',
      });
      const absent = await prepare(app, userSession, {
        action: 'link',
        serverId: crypto.randomUUID(),
        name: 'Alice',
      });
      expect(absent.status).toBe(404);
      expect(absent.body).toMatchObject({
        statusCode: 404,
        error: 'OfflinePlayerLinkNotFound',
      });
      expect(absent.body.message).toBe(hidden.body.message);

      // Pending access does not grant visibility; approved access does.
      await grantAccess(user.id, SERVER_B, 'PENDING');
      expect(
        (await prepare(app, userSession, { action: 'link', serverId: SERVER_B, name: 'Alice' }))
          .status,
      ).toBe(404);
      await grantAccess(user.id, SERVER_B, 'APPROVED');
      const approvedRead = await getLinks(app, userSession);
      expect(approvedRead.body.claimableServerIds).toEqual([SERVER_A, SERVER_B]);
      linkedOnB = await linkOnce(app, userSession, SERVER_B, 'Alice');

      // MOD has no global override without access.
      const modHidden = await prepare(app, modSession, {
        action: 'link',
        serverId: SERVER_B,
        name: 'Moddy',
      });
      expect(modHidden.status).toBe(404);
    } finally {
      await app.close();
    }

    const app2 = await buildApp(bootOn);
    try {
      const session = await issueSession(app2, user);
      const modSession2 = await issueSession(app2, mod);
      // Revoking access redacts the server and blocks rename, while unlink stays available.
      await ownerSql`DELETE FROM server_access WHERE user_id = ${user.id} AND server_id = ${SERVER_B}`;
      const redacted = await getLinks(app2, session);
      expect(redacted.body.links).toEqual([
        expect.objectContaining({ linkId: linkedOnB.linkId, serverId: null, name: 'Alice' }),
      ]);
      expect(redacted.body.claimableServerIds).toEqual([SERVER_A]);
      const renameHidden = await prepare(app2, session, {
        action: 'rename',
        linkId: linkedOnB.linkId,
        name: 'Alicia',
      });
      expect(renameHidden.status).toBe(404);
      const unlinkHidden = await prepare(app2, session, {
        action: 'unlink',
        linkId: linkedOnB.linkId,
      });
      expect(unlinkHidden.status).toBe(201);
      expect(unlinkHidden.body.current).toMatchObject({ linkId: linkedOnB.linkId, serverId: null });
      expect(JSON.stringify(unlinkHidden.body)).not.toContain(SERVER_B);
      const released = await confirmUnlink(app2, session, unlinkHidden.body.intentId as string);
      expect(released.status).toBe(204);

      await grantAccess(mod.id, SERVER_B, 'APPROVED');
      const modAllowed = await linkOnce(app2, modSession2, SERVER_B, 'Moddy');
      expect(modAllowed.linkId).toBeDefined();
      const adminSession2 = await issueSession(app2, admin);
      const adminReadsOwnOnly = await getLinks(app2, adminSession2);
      expect(adminReadsOwnOnly.body.links).toEqual([]);
    } finally {
      await app2.close();
    }
  });

  it('rejects targets that are offline-mode false violations, wrong profile, non-enrolled, creating or transitioning', async () => {
    let app = await buildApp(bootOn);
    try {
      const admin = await createUser({ role: 'ADMIN' });
      const user = await createUser({});
      const session = await issueSession(app, user);

      const cases: Array<{ fixture: Omit<ServerRowFixture, 'ownerId'>; expected: number }> = [
        { fixture: { id: SERVER_A, onlineMode: true }, expected: 409 },
        { fixture: { id: SERVER_A, version: '1.20.4' }, expected: 409 },
        { fixture: { id: SERVER_A, provider: 'PAPER' }, expected: 409 },
        { fixture: { id: SERVER_A, status: 'ERROR' }, expected: 409 },
        { fixture: { id: SERVER_A, status: 'CREATING' }, expected: 404 },
        { fixture: { id: SERVER_OFFLIST }, expected: 409 },
      ];
      for (const [index, testCase] of cases.entries()) {
        if (index === 3) {
          // Fresh app resets the per-user 5/min POST budget; the refresh row stays live.
          await app.close();
          app = await buildApp(bootOn);
        }
        await createServer({ ...testCase.fixture, ownerId: admin.id, accessType: 'OPEN' });
        const response = await prepare(app, session, {
          action: 'link',
          serverId: testCase.fixture.id,
          name: 'Alice',
        });
        expect(response.status).toBe(testCase.expected);
        expect(response.body.error).toBe(
          testCase.expected === 404 ? 'OfflinePlayerLinkNotFound' : 'OfflinePlayerLinkUnavailable',
        );
        await ownerSql`DELETE FROM servers WHERE id = ${testCase.fixture.id}`;
      }
      expect(await ownerSql`SELECT 1 FROM offline_player_links`).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('keeps own claims readable and new claims closed when intake is off', async () => {
    const app = await buildApp(bootIntakeOff);
    try {
      const owner = await createUser({ role: 'ADMIN' });
      await createServer({ id: SERVER_A, ownerId: owner.id });
      await createServer({ id: SERVER_B, ownerId: owner.id });
      const user = await createUser({});
      const session = await issueSession(app, user);
      const existing = await insertLink(
        user.id,
        SERVER_A,
        'Alice',
        '10920508-d5d8-3eed-93d2-92f193afe7d7',
      );

      const read = await getLinks(app, session);
      expect(read.status).toBe(200);
      expect(read.body.claimableServerIds).toEqual([]);
      expect(read.body.links).toEqual([
        expect.objectContaining({ linkId: existing, name: 'Alice' }),
      ]);

      const link = await prepare(app, session, {
        action: 'link',
        serverId: SERVER_B,
        name: 'Bob',
      });
      expect(link.status).toBe(409);
      expect(link.body.error).toBe('OfflinePlayerLinkUnavailable');
      const rename = await prepare(app, session, {
        action: 'rename',
        linkId: existing,
        name: 'Alicia',
      });
      expect(rename.status).toBe(409);
      expect(rename.body.error).toBe('OfflinePlayerLinkUnavailable');

      const unlink = await prepare(app, session, { action: 'unlink', linkId: existing });
      expect(unlink.status).toBe(201);
      const done = await confirmUnlink(app, session, unlink.body.intentId as string);
      expect(done.status).toBe(204);
      expect(
        await ownerSql`SELECT 1 FROM offline_player_links WHERE user_id = ${user.id}`,
      ).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('binds confirm to live auth state: retained password session rejects old proof, revocation cascades intents', async () => {
    const app = await buildApp(bootOn);
    const owner = await createUser({ role: 'ADMIN' });
    await createServer({ id: SERVER_A, ownerId: owner.id });
    const user = await createUser({});
    const rotated = await createUser({});
    const loggedOut = await createUser({});
    const expiredAccess = await createUser({});
    try {
      const session = await issueSession(app, user);
      const prepared = await prepare(app, session, {
        action: 'link',
        serverId: SERVER_A,
        name: 'Alice',
      });
      expect(prepared.status).toBe(201);
      const newHash = await bcrypt.hash('Rotated-Password-99!', 4);
      await ownerSql`UPDATE users SET password_hash = ${newHash} WHERE id = ${user.id}`;
      const oldProof = await confirm(app, session, {
        intentId: prepared.body.intentId as string,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(oldProof.status).toBe(403);
      expect(oldProof.body.error).toBe('OfflinePlayerStepUpRequired');
      const newProof = await confirm(app, session, {
        intentId: prepared.body.intentId as string,
        proof: { kind: 'password', password: 'Rotated-Password-99!' },
      });
      expect(newProof.status).toBe(200);
      expect(newProof.body.link.name).toBe('Alice');

      // Rotation deletes and reinserts the refresh row: the intent cascades away.
      const rotatedSession = await issueSession(app, rotated);
      const staged = await prepare(app, rotatedSession, {
        action: 'link',
        serverId: SERVER_A,
        name: 'Rotated',
      });
      expect(staged.status).toBe(201);
      const [beforeRotation] = await ownerSql<{ token_id_hash: string }[]>`
        SELECT token_id_hash FROM refresh_tokens WHERE id = ${rotatedSession.refreshRowId}
      `;
      expect(beforeRotation?.token_id_hash).toBeDefined();
      await ownerSql`
        DELETE FROM refresh_tokens WHERE id = ${rotatedSession.refreshRowId}
      `;
      await ownerSql`
        INSERT INTO refresh_tokens (id, token_id_hash, user_id, expires_at)
        VALUES (${crypto.randomUUID()}, ${beforeRotation?.token_id_hash ?? ''}, ${rotated.id}, now() + interval '7 days')
      `;
      const afterRotation = await confirm(app, rotatedSession, {
        intentId: staged.body.intentId as string,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(afterRotation.status).toBe(404);
      expect(
        await ownerSql`SELECT 1 FROM offline_player_links WHERE user_id = ${rotated.id}`,
      ).toHaveLength(0);

      // Logout (refresh row deleted) is an invalid session.
      const loggedOutSession = await issueSession(app, loggedOut);
      const logoutIntent = await prepare(app, loggedOutSession, {
        action: 'link',
        serverId: SERVER_A,
        name: 'Logout',
      });
      expect(logoutIntent.status).toBe(201);
      await ownerSql`DELETE FROM refresh_tokens WHERE id = ${loggedOutSession.refreshRowId}`;
      const afterLogout = await confirm(app, loggedOutSession, {
        intentId: logoutIntent.body.intentId as string,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(afterLogout.status).toBe(401);
      expect(afterLogout.body.error).toBe('OfflinePlayerSessionInvalid');

      // An access token expiring inside the two-minute window clamps the intent and
      // the expired access token is rejected before feature work (P2-R2).
      const shortSession = await issueSession(app, expiredAccess, {
        accessExpiresIn: '2s',
      });
      const beforeMs = Date.now();
      const clampedIntent = await prepare(app, shortSession, {
        action: 'link',
        serverId: SERVER_A,
        name: 'Clocky',
      });
      expect(clampedIntent.status).toBe(201);
      const expiresAtMs = Date.parse(clampedIntent.body.expiresAt as string);
      expect(expiresAtMs).toBeLessThanOrEqual(beforeMs + 3_000);
      expect(expiresAtMs).toBeLessThan(beforeMs + 120_000);
      await new Promise((resolve) => setTimeout(resolve, 2_200));
      const lateConfirm = await confirm(app, shortSession, {
        intentId: clampedIntent.body.intentId as string,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(lateConfirm.status).toBe(401);
      expect(
        await ownerSql`SELECT 1 FROM offline_player_links WHERE user_id = ${expiredAccess.id}`,
      ).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('verifies live TOTP in both directions between prepare and confirm and requires omission when disabled', async () => {
    const app = await buildApp(bootOn);
    const owner = await createUser({ role: 'ADMIN' });
    await createServer({ id: SERVER_A, ownerId: owner.id });
    const totpSecret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    const encryptedSecret = encrypt(totpSecret, ENCRYPTION_KEY);
    const totpUser = await createUser({ totpEnabled: true, totpSecret: encryptedSecret });
    const enabling = await createUser({ totpEnabled: false });
    const code = mintTotp(totpSecret);
    try {
      const totpSession = await issueSession(app, totpUser);
      const prepared = await prepare(app, totpSession, {
        action: 'link',
        serverId: SERVER_A,
        name: 'TotpOne',
      });
      expect(prepared.body.stepUp.totpRequired).toBe(true);
      const missingCode = await confirm(app, totpSession, {
        intentId: prepared.body.intentId as string,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(missingCode.status).toBe(403);
      const wrongCode = await confirm(app, totpSession, {
        intentId: prepared.body.intentId as string,
        proof: { kind: 'password', password: SENTINEL_PASSWORD, totp: '000000' },
      });
      expect(wrongCode.status).toBe(403);
      const withCode = await confirm(app, totpSession, {
        intentId: prepared.body.intentId as string,
        proof: { kind: 'password', password: SENTINEL_PASSWORD, totp: code },
      });
      expect(withCode.status).toBe(200);
      expect(withCode.body.link.name).toBe('TotpOne');

      // TOTP enabled between prepare and confirm requires a valid live code.
      const enablingSession = await issueSession(app, enabling);
      const noTotp = await prepare(app, enablingSession, {
        action: 'link',
        serverId: SERVER_A,
        name: 'TotpTwo',
      });
      expect(noTotp.body.stepUp.totpRequired).toBe(false);
      await ownerSql`
        UPDATE users SET totp_enabled = true, totp_secret = ${encryptedSecret}
         WHERE id = ${enabling.id}
      `;
      const omitted = await confirm(app, enablingSession, {
        intentId: noTotp.body.intentId as string,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(omitted.status).toBe(403);
      const live = await confirm(app, enablingSession, {
        intentId: noTotp.body.intentId as string,
        proof: { kind: 'password', password: SENTINEL_PASSWORD, totp: code },
      });
      expect(live.status).toBe(200);
      expect(live.body.link.name).toBe('TotpTwo');

      // TOTP disabled between prepare and confirm requires omission; supplying one is a shape error.
      const disabling = await createUser({ totpEnabled: true, totpSecret: encryptedSecret });
      const disablingSession = await issueSession(app, disabling);
      const disablingPrepare = await prepare(app, disablingSession, {
        action: 'link',
        serverId: SERVER_A,
        name: 'TotpThree',
      });
      await ownerSql`
        UPDATE users SET totp_enabled = false, totp_secret = NULL WHERE id = ${disabling.id}
      `;
      const stillSupply = await confirm(app, disablingSession, {
        intentId: disablingPrepare.body.intentId as string,
        proof: { kind: 'password', password: SENTINEL_PASSWORD, totp: code },
      });
      expect(stillSupply.status).toBe(400);
      expect(stillSupply.body.error).toBe('ValidationError');
      const cleaner = await createUser({ totpEnabled: true, totpSecret: encryptedSecret });
      const cleanerSession = await issueSession(app, cleaner);
      const cleanerPrepare = await prepare(app, cleanerSession, {
        action: 'link',
        serverId: SERVER_A,
        name: 'TotpFour',
      });
      await ownerSql`
        UPDATE users SET totp_enabled = false, totp_secret = NULL WHERE id = ${cleaner.id}
      `;
      const omittedAfterDisable = await confirm(app, cleanerSession, {
        intentId: cleanerPrepare.body.intentId as string,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(omittedAfterDisable.status).toBe(200);
      expect(omittedAfterDisable.body.link.name).toBe('TotpFour');
    } finally {
      await app.close();
    }
  });

  it('supports the passwordless Google nonce flow and pins the proof kind and password-first policy', async () => {
    const app = await buildApp(bootOn);
    const owner = await createUser({ role: 'ADMIN' });
    await createServer({ id: SERVER_A, ownerId: owner.id });
    const googleSub = 'google-sub-item13-1';
    const googleUser = await createUser({ passwordHash: null, googleId: googleSub });
    const wrongSubjectUser = await createUser({
      passwordHash: null,
      googleId: 'google-sub-item13-2',
    });
    const flippedUser = await createUser({ passwordHash: null, googleId: 'google-sub-item13-3' });
    const noFactorUser = await createUser({ passwordHash: null, googleId: null });
    try {
      const session = await issueSession(app, googleUser);
      const prepared = await prepare(app, session, {
        action: 'link',
        serverId: SERVER_A,
        name: 'Googler',
      });
      expect(prepared.status).toBe(201);
      expect(prepared.body.stepUp.kind).toBe('google');
      expect(prepared.body.stepUp.totpRequired).toBe(false);
      const nonce = prepared.body.stepUp.nonce as string;
      expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      const [row] = await ownerSql<{ nonce_digest: string }[]>`
        SELECT nonce_digest FROM offline_player_link_intents WHERE user_id = ${googleUser.id}
      `;
      expect(row?.nonce_digest).not.toBe(nonce);
      expect(row?.nonce_digest).toMatch(/^[0-9a-f]{64}$/u);

      const token = 'item13-google-credential-ok';
      google.register(token, {
        iss: 'https://accounts.google.com',
        sub: googleSub,
        email: 'googler@example.test',
        email_verified: true,
        nonce,
        iat: nowSec(),
        exp: nowSec() + 300,
      });
      const confirmed = await confirm(app, session, {
        intentId: prepared.body.intentId as string,
        proof: { kind: 'google', credential: token },
      });
      expect(confirmed.status).toBe(200);
      expect(confirmed.body.link.name).toBe('Googler');
      expect(google.calls()).toBe(1);

      // Wrong nonce is a wrong-factor failure.
      const second = await prepare(app, session, {
        action: 'link',
        serverId: SERVER_A,
        name: 'Googler',
      });
      expect(second.status).toBe(409);
      const unlinkPrepare = await prepare(app, session, {
        action: 'unlink',
        linkId: confirmed.body.link.linkId as string,
      });
      expect(unlinkPrepare.status).toBe(201);
      const unlinkNonce = unlinkPrepare.body.stepUp.nonce as string;
      const wrongNonceToken = 'item13-google-credential-wrong-nonce';
      google.register(wrongNonceToken, {
        iss: 'https://accounts.google.com',
        sub: googleSub,
        email: 'googler@example.test',
        email_verified: true,
        nonce: 'A'.repeat(43),
        iat: nowSec(),
        exp: nowSec() + 300,
      });
      const wrongNonce = await confirm(app, session, {
        intentId: unlinkPrepare.body.intentId as string,
        proof: { kind: 'google', credential: wrongNonceToken },
      });
      expect(wrongNonce.status).toBe(403);
      expect(wrongNonce.body.error).toBe('OfflinePlayerStepUpRequired');

      // A token for another subject is rejected even with the right nonce.
      const othersSession = await issueSession(app, wrongSubjectUser);
      const othersPrepare = await prepare(app, othersSession, {
        action: 'link',
        serverId: SERVER_A,
        name: 'OtherSub',
      });
      const otherNonce = othersPrepare.body.stepUp.nonce as string;
      const crossToken = 'item13-google-credential-cross-subject';
      google.register(crossToken, {
        iss: 'https://accounts.google.com',
        sub: googleSub,
        email: 'googler@example.test',
        email_verified: true,
        nonce: otherNonce,
        iat: nowSec(),
        exp: nowSec() + 300,
      });
      const crossSubject = await confirm(app, othersSession, {
        intentId: othersPrepare.body.intentId as string,
        proof: { kind: 'google', credential: crossToken },
      });
      expect(crossSubject.status).toBe(403);

      // P2-R1: a proof kind flip since prepare is a changed link state (409); a
      // request presenting another factor than the pinned kind is 403.
      const flippedSession = await issueSession(app, flippedUser);
      const flippedPrepare = await prepare(app, flippedSession, {
        action: 'link',
        serverId: SERVER_A,
        name: 'Flipped',
      });
      expect(flippedPrepare.status).toBe(201);
      const flippedNonce = flippedPrepare.body.stepUp.nonce as string;
      const flipToken = 'item13-google-credential-flip';
      google.register(flipToken, {
        iss: 'https://accounts.google.com',
        sub: 'google-sub-item13-3',
        email: 'flipped@example.test',
        email_verified: true,
        nonce: flippedNonce,
        iat: nowSec(),
        exp: nowSec() + 300,
      });
      const passwordHash = await bcrypt.hash('Now-Has-Password-1!', 4);
      await ownerSql`UPDATE users SET password_hash = ${passwordHash} WHERE id = ${flippedUser.id}`;
      const flipped = await confirm(app, flippedSession, {
        intentId: flippedPrepare.body.intentId as string,
        proof: { kind: 'google', credential: flipToken },
      });
      expect(flipped.status).toBe(409);
      expect(flipped.body.error).toBe('OfflinePlayerLinkChanged');

      const passwordUser = await createUser({});
      const passwordSession = await issueSession(app, passwordUser);
      const pinnedPassword = await prepare(app, passwordSession, {
        action: 'link',
        serverId: SERVER_A,
        name: 'Pinned',
      });
      const wrongFactorKind = await confirm(app, passwordSession, {
        intentId: pinnedPassword.body.intentId as string,
        proof: { kind: 'google', credential: 'not-a-real-token' },
      });
      expect(wrongFactorKind.status).toBe(403);
      expect(wrongFactorKind.body.error).toBe('OfflinePlayerStepUpRequired');

      const noFactorSession = await issueSession(app, noFactorUser);
      const unavailable = await prepare(app, noFactorSession, {
        action: 'link',
        serverId: SERVER_A,
        name: 'NoFactor',
      });
      expect(unavailable.status).toBe(403);
      expect(unavailable.body.error).toBe('OfflinePlayerStepUpRequired');
      const read = await getLinks(app, noFactorSession);
      expect(read.status).toBe(200);
      expect(read.body.stepUp).toBe('unavailable');
    } finally {
      await app.close();
    }
  });

  it('denies banned, pending and forced-recovery accounts and foreign or expired intents', async () => {
    const app = await buildApp(bootOn);
    const owner = await createUser({ role: 'ADMIN' });
    await createServer({ id: SERVER_A, ownerId: owner.id });
    const banned = await createUser({ status: 'BANNED' });
    const pending = await createUser({ status: 'PENDING' });
    const recovery = await createUser({ mustChangePassword: true });
    const active = await createUser({});
    try {
      for (const blocked of [banned, pending]) {
        const session = await issueSession(app, blocked);
        const response = await getLinks(app, session);
        expect(response.status).toBe(403);
        expect(['AccountBanned', 'AccountPending']).toContain(response.body.error);
        const prepareAttempt = await prepare(app, session, {
          action: 'link',
          serverId: SERVER_A,
          name: 'Blocked',
        });
        expect(prepareAttempt.status).toBe(403);
      }
      const recoverySession = await issueSession(app, recovery);
      const recoveryRead = await getLinks(app, recoverySession);
      expect(recoveryRead.status).toBe(401);
      expect(await ownerSql`SELECT 1 FROM offline_player_link_intents`).toHaveLength(0);
      expect(await ownerSql`SELECT 1 FROM offline_player_links`).toHaveLength(0);

      const session = await issueSession(app, active);
      const prepared = await prepare(app, session, {
        action: 'link',
        serverId: SERVER_A,
        name: 'Alice',
      });
      expect(prepared.status).toBe(201);
      const intentId = prepared.body.intentId as string;

      // Foreign user cannot confirm the intent.
      const foreign = await createUser({});
      const foreignSession = await issueSession(app, foreign);
      const foreignConfirm = await confirm(app, foreignSession, {
        intentId,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(foreignConfirm.status).toBe(404);

      // Expired intent (DB clock) is a uniform 404.
      await ownerSql`
        UPDATE offline_player_link_intents
           SET created_at = now() - interval '10 minutes',
               expires_at = now() - interval '1 minute'
         WHERE user_id = ${active.id}
      `;
      const expired = await confirm(app, session, {
        intentId,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(expired.status).toBe(404);
      expect(expired.body.error).toBe('OfflinePlayerLinkNotFound');

      // Stale boot epoch intent is a uniform 404.
      await ownerSql`DELETE FROM offline_player_link_intents WHERE user_id = ${active.id}`;
      const staleEpoch = await insertIntent({
        userId: active.id,
        refreshRowId: session.refreshRowId,
        serverId: SERVER_A,
        action: 'link',
        name: 'Alice',
        offlineUuid: '10920508-d5d8-3eed-93d2-92f193afe7d7',
        bootEpoch: BOOT_EPOCH + 1n,
      });
      const stale = await confirm(app, session, {
        intentId: staleEpoch,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(stale.status).toBe(404);
      expect(await ownerSql`SELECT 1 FROM offline_player_links`).toHaveLength(0);
      expect(await auditRowsFor(active.id)).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('enforces the own 32-claim cap, the 128-intent panel cap under a 127+2 race, and bounded cleanup', async () => {
    const app = await buildApp(bootOn);
    const owner = await createUser({ role: 'ADMIN' });
    await createServer({ id: SERVER_A, ownerId: owner.id });
    await createServer({ id: SERVER_B, ownerId: owner.id });
    const heavy = await createUser({});
    try {
      for (let index = 0; index < 32; index += 1) {
        const serverId = `dddddddd-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
        const name = `Heavy${String(index).padStart(2, '0')}`;
        await createServer({ id: serverId, ownerId: owner.id, accessType: 'OPEN' });
        await insertLink(heavy.id, serverId, name, offlinePlayerUuid(name));
      }
      const heavySession = await issueSession(app, heavy);
      const capped = await prepare(app, heavySession, {
        action: 'link',
        serverId: SERVER_A,
        name: 'ThirtyThird',
      });
      expect(capped.status).toBe(409);
      expect(capped.body.error).toBe('OfflinePlayerLinkLimit');

      await ownerSql.unsafe(`
        INSERT INTO users (id, email, username, role, status)
        SELECT 'ocap-u-' || g, 'ocap-u-' || g || '@example.test', 'ocapu' || lpad(g::text, 4, '0'), 'USER', 'ACTIVE'
          FROM generate_series(1, 127) g;
        INSERT INTO refresh_tokens (id, token_id_hash, user_id, expires_at)
        SELECT 'ocap-rt-' || g, md5('ocap-rt-a-' || g) || md5('ocap-rt-b-' || g), 'ocap-u-' || g, now() + interval '1 day'
          FROM generate_series(1, 127) g;
        INSERT INTO offline_player_link_intents
          (user_id, intent_id, refresh_row_id, server_id, boot_epoch, action, name, offline_uuid, step_up_kind, expires_at)
        SELECT 'ocap-u-' || g, md5('ocap-it-' || g)::uuid, 'ocap-rt-' || g, '${SERVER_A}', ${BOOT_EPOCH.toString()}::bigint,
               'link', 'Seed' || lpad(g::text, 4, '0'), 'b50ad385-829d-3141-a216-7e7d7539ba7f'::uuid, 'password',
               now() + interval '2 minutes'
          FROM generate_series(1, 127) g;
      `);
      const racerA = await createUser({});
      const racerB = await createUser({});
      const racerASession = await issueSession(app, racerA);
      const racerBSession = await issueSession(app, racerB);
      const raced = await Promise.all([
        prepare(app, racerASession, { action: 'link', serverId: SERVER_B, name: 'RacerA' }),
        prepare(app, racerBSession, { action: 'link', serverId: SERVER_B, name: 'RacerB' }),
      ]);
      const statuses = raced.map((response) => response.status).sort((a, b) => a - b);
      expect(statuses).toEqual([201, 429]);
      const rateLimited = raced.find((response) => response.status === 429);
      expect(rateLimited?.body.error).toBe('RATE_LIMITED');
      expect(rateLimited?.headers['retry-after']).toBeDefined();
      const [total] = await ownerSql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM offline_player_link_intents
      `;
      expect(total?.count).toBe(128);

      await ownerSql`
        UPDATE offline_player_link_intents
           SET created_at = now() - interval '10 minutes',
               expires_at = now() - interval '1 minute'
         WHERE user_id = 'ocap-u-1'
      `;
      const service = app.get(OfflinePlayerLinkingService);
      const cleaned = await service.cleanupExpiredBounded();
      expect(cleaned.intents).toBe(1);
      const [afterCleanup] = await ownerSql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM offline_player_link_intents
      `;
      expect(afterCleanup?.count).toBe(127);
    } finally {
      await ownerSql`DELETE FROM users WHERE id LIKE 'ocap-u-%'`.catch(() => {});
      await app.close();
    }
  });

  it('cascades links and unlink intents when the target server is deleted and returns 404 afterwards', async () => {
    const app = await buildApp(bootOn);
    const owner = await createUser({ role: 'ADMIN' });
    const user = await createUser({});
    const user2 = await createUser({});
    try {
      await createServer({ id: SERVER_A, ownerId: owner.id });
      await createServer({ id: SERVER_B, ownerId: owner.id });
      const session = await issueSession(app, user);
      const session2 = await issueSession(app, user2);
      const linked = await linkOnce(app, session, SERVER_A, 'Alice');
      const unlinkPrepare = await prepare(app, session, {
        action: 'unlink',
        linkId: linked.linkId,
      });
      expect(unlinkPrepare.status).toBe(201);
      const [unlinkRow] = await ownerSql<{ server_id: string }[]>`
        SELECT server_id FROM offline_player_link_intents WHERE user_id = ${user.id}
      `;
      expect(unlinkRow?.server_id).toBe(SERVER_A);

      await ownerSql`DELETE FROM servers WHERE id = ${SERVER_A}`;
      expect(
        await ownerSql`SELECT 1 FROM offline_player_links WHERE user_id = ${user.id}`,
      ).toHaveLength(0);
      expect(
        await ownerSql`SELECT 1 FROM offline_player_link_intents WHERE user_id = ${user.id}`,
      ).toHaveLength(0);
      const afterDelete = await confirmUnlink(app, session, unlinkPrepare.body.intentId as string);
      expect(afterDelete.status).toBe(404);
      expect(afterDelete.body.error).toBe('OfflinePlayerLinkNotFound');

      const linkPrepare = await prepare(app, session2, {
        action: 'link',
        serverId: SERVER_B,
        name: 'Bob',
      });
      expect(linkPrepare.status).toBe(201);
      await ownerSql`DELETE FROM servers WHERE id = ${SERVER_B}`;
      const afterDelete2 = await confirm(app, session2, {
        intentId: linkPrepare.body.intentId as string,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(afterDelete2.status).toBe(404);
      expect(await ownerSql`SELECT 1 FROM offline_player_links`).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('coexists with Item 12 links, legacy user fields and both insertion orders in separate namespaces', async () => {
    const app = await buildApp(bootOn);
    const owner = await createUser({ role: 'ADMIN' });
    await createServer({ id: SERVER_A, ownerId: owner.id });
    const aliceUuid = offlinePlayerUuid('Alice');
    const frankUuid = offlinePlayerUuid('Frank');
    const graceUuid = offlinePlayerUuid('Grace');
    const item12First = await createUser({});
    const item13First = await createUser({});
    const legacyCarrier = await createUser({
      minecraftUuid: graceUuid,
      minecraftName: 'Grace',
      minecraftVerified: true,
    });
    const grace = await createUser({});
    const legacyOwner = await createUser({ minecraftUuid: frankUuid, minecraftName: 'Frank' });
    try {
      await ownerSql`
        INSERT INTO minecraft_account_links (user_id, provider, java_uuid, java_name, verified_at)
        VALUES (${item12First.id}, 'microsoft_java', ${aliceUuid}::uuid, 'Alice', now())
      `;
      const sessionA = await issueSession(app, item12First);
      const linkedA = await linkOnce(app, sessionA, SERVER_A, 'Alice');
      expect(linkedA.offlineUuid).toBe(aliceUuid);
      expect(
        await ownerSql`SELECT 1 FROM minecraft_account_links WHERE user_id = ${item12First.id}`,
      ).toHaveLength(1);

      const sessionF = await issueSession(app, item13First);
      const linkedF = await linkOnce(app, sessionF, SERVER_A, 'Frank');
      expect(linkedF.offlineUuid).toBe(frankUuid);
      await ownerSql`
        INSERT INTO minecraft_account_links (user_id, provider, java_uuid, java_name, verified_at)
        VALUES (${item13First.id}, 'microsoft_java', ${frankUuid}::uuid, 'Frank', now())
      `;
      expect(
        await ownerSql`SELECT 1 FROM minecraft_account_links WHERE user_id = ${item13First.id}`,
      ).toHaveLength(1);

      // Legacy fields (including minecraft_verified=true) never reserve or block an Item 13 claim.
      const sessionG = await issueSession(app, grace);
      const linkedG = await linkOnce(app, sessionG, SERVER_A, 'Grace');
      expect(linkedG.offlineUuid).toBe(graceUuid);
      expect(
        await ownerSql`SELECT 1 FROM offline_player_links WHERE user_id = ${grace.id}`,
      ).toHaveLength(1);
      const [legacyRow] = await ownerSql<{ minecraft_verified: boolean; minecraft_uuid: string }[]>`
        SELECT minecraft_verified, minecraft_uuid FROM users WHERE id = ${legacyCarrier.id}
      `;
      expect(legacyRow?.minecraft_verified).toBe(true);
      expect(legacyRow?.minecraft_uuid).toBe(graceUuid);
      const [legacyOther] = await ownerSql<{ minecraft_uuid: string }[]>`
        SELECT minecraft_uuid FROM users WHERE id = ${legacyOwner.id}
      `;
      expect(legacyOther?.minecraft_uuid).toBe(frankUuid);
    } finally {
      await app.close();
    }
  });

  it('enforces the per-user read and combined POST budgets with Retry-After', async () => {
    const app = await buildApp(bootOn);
    const owner = await createUser({ role: 'ADMIN' });
    await createServer({ id: SERVER_A, ownerId: owner.id });
    const user = await createUser({});
    try {
      const session = await issueSession(app, user);
      for (let index = 0; index < 10; index += 1) {
        const response = await getLinks(app, session);
        expect(response.status).toBe(200);
      }
      const readLimited = await getLinks(app, session);
      expect(readLimited.status).toBe(429);
      expect(readLimited.body.error).toBe('RATE_LIMITED');
      expect(readLimited.headers['retry-after']).toBeDefined();
      expectNoStoreHeaders(readLimited);

      for (let index = 0; index < 5; index += 1) {
        const response = await prepare(app, session, {
          action: 'link',
          serverId: SERVER_A,
          name: `Budget${index}`,
        });
        expect(response.status).toBe(201);
      }
      const postLimited = await prepare(app, session, {
        action: 'link',
        serverId: SERVER_A,
        name: 'BudgetSix',
      });
      expect(postLimited.status).toBe(429);
      expect(postLimited.body.error).toBe('RATE_LIMITED');
      expect(postLimited.headers['retry-after']).toBeDefined();
      expectNoStoreHeaders(postLimited);
      expect(
        await ownerSql`SELECT 1 FROM offline_player_link_intents WHERE user_id = ${user.id}`,
      ).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  // __E2E_TESTS_4__
});
