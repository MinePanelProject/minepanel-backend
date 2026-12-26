/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-reflect-get */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type INestApplication, Logger, ValidationPipe } from '@nestjs/common';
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
  MINECRAFT_ACCOUNT_LINKING_BOOT_EPOCH,
  MINECRAFT_ACCOUNT_LINKING_CALLBACK_URI_ENV,
  MINECRAFT_ACCOUNT_LINKING_CLIENT_ID_ENV,
  MINECRAFT_ACCOUNT_LINKING_CLIENT_SECRET_FILE_ENV,
  MINECRAFT_ACCOUNT_LINKING_ENABLED_ENV,
  MINECRAFT_ACCOUNT_LINKING_LANDING_URI_ENV,
  MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED_ENV,
  type MinecraftAccountLinkingBootSnapshot,
  type MinecraftAccountLinkingProviderConfig,
  resolveMinecraftAccountLinkingBootSnapshot,
} from '../src/minecraft-account-linking/minecraft-account-linking.config';
import { sha256Hex } from '../src/minecraft-account-linking/minecraft-account-linking.crypto';
import { minecraftAccountLinkingIngress } from '../src/minecraft-account-linking/minecraft-account-linking.ingress';
import { MinecraftAccountLinkingModule } from '../src/minecraft-account-linking/minecraft-account-linking.module';
import {
  MINECRAFT_ACCOUNT_LINKING_PROVIDER_SEND,
  type MinecraftProviderSend,
  sendMinecraftProviderRequest,
} from '../src/minecraft-account-linking/minecraft-account-linking.provider-transport';
import { setupSwagger } from '../src/swagger';
import { SystemEventsModule } from '../src/system-events/system-events.module';
import {
  type MinecraftProviderFixture,
  type ProviderFixtureResponse,
  startMinecraftProviderFixture,
} from './support/minecraft-provider-fixture';
import { assertSafeTestDatabase } from './test-database';

jest.setTimeout(180_000);

const ORIGIN = 'https://panel.example.com';
const CALLBACK_URI = 'https://api.panel.example.com/api/me/minecraft-account/callback';
const LANDING_URI = 'https://panel.example.com/account/link/return';
const AUTHORIZE_ENDPOINT = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize';
const CLIENT_ID = '11111111-2222-4333-8444-555555555555';
const CLIENT_SECRET_SENTINEL = 'item12-b-client-secret-sentinel';
const GOOGLE_CLIENT_ID = 'item12-google-client.apps.googleusercontent.com';
const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const JWT_SECRET = 'item12-b-jwt-secret-0123456789abcdef-0123456789';
const REAL_MIGRATIONS = path.resolve(process.cwd(), 'drizzle');
const SENTINEL_PASSWORD = 'Item12B-Password-Sentinel-42!';
const SENTINEL_GOOGLE_CREDENTIAL = 'item12b-google-credential-sentinel';
const SENTINEL_CODE = 'item12b-auth-code-sentinel';
const LOOPBACK = [{ address: '127.0.0.1', prefix: 32, family: 4 as const }];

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

const bootSnapshot = (
  enabled: boolean,
  provider: MinecraftAccountLinkingProviderConfig | null,
): MinecraftAccountLinkingBootSnapshot =>
  Object.freeze({
    enabled,
    providerEnabled: enabled && provider !== null,
    providerRequested: provider !== null,
    provider,
    warnings: Object.freeze([]),
  });

describe('Minecraft account linking Gate B (PostgreSQL 16 e2e)', () => {
  let adminSql: postgres.Sql;
  let ownerSql: postgres.Sql;
  let appSql: postgres.Sql;
  let ownerUrl: string;
  let appUrl: string;
  let featureDatabaseName: string;
  const createdDatabases: string[] = [];
  const createdRoles: string[] = [];
  let fixture: MinecraftProviderFixture;
  let tempDir: string;
  let secretFile: string;
  let providerConfig: MinecraftAccountLinkingProviderConfig;
  let providerOnBoot: MinecraftAccountLinkingBootSnapshot;
  let providerOffBoot: MinecraftAccountLinkingBootSnapshot;
  let masterOffBoot: MinecraftAccountLinkingBootSnapshot;
  let defaultPasswordHash: string;
  let currentApp: INestApplication;
  let bootEpoch: bigint;
  const google = createGoogleVerifierDouble();
  const originalEnv: Record<string, string | undefined> = {};
  const nowSec = (): number => Math.floor(Date.now() / 1000);
  let sourceCounter = 0;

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
    const name = `item12b_${label}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    await adminSql.unsafe(`CREATE DATABASE "${name}"`);
    createdDatabases.push(name);
    return name;
  };

  const fixtureSend: MinecraftProviderSend = (req) => {
    const active = fixture;
    return sendMinecraftProviderRequest({
      ...req,
      port: active.port,
      caPem: active.certPem,
      allowedIps: LOOPBACK,
      resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
    });
  };

  const buildApp = async (
    boot: MinecraftAccountLinkingBootSnapshot,
    options: { readonly db?: DrizzleDB; readonly providerSend?: MinecraftProviderSend } = {},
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
        MinecraftAccountLinkingModule.register(boot),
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
      ],
    })
      .overrideProvider(DRIZZLE)
      .useValue(db)
      .overrideProvider(GOOGLE_ID_TOKEN_VERIFIER)
      .useValue(google.verifier)
      .overrideProvider(MINECRAFT_ACCOUNT_LINKING_PROVIDER_SEND)
      .useValue(options.providerSend ?? fixtureSend)
      .compile();
    const nestApp = moduleFixture.createNestApplication();
    nestApp.getHttpAdapter().getInstance().set('trust proxy', 1);
    nestApp.use((req: ExpressRequest, _res: unknown, next: () => void) => {
      const explicit = req.get('X-Item12-Source');
      if (typeof explicit === 'string' && explicit.length > 0) {
        req.headers['x-forwarded-for'] = explicit;
      } else {
        sourceCounter += 1;
        req.headers['x-forwarded-for'] = `198.51.100.${(sourceCounter % 200) + 1}`;
      }
      next();
    });
    nestApp.use(
      minecraftAccountLinkingIngress({
        enabled: boot.enabled,
        providerEnabled: boot.providerEnabled,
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
    setupSwagger(nestApp, nestApp.get(ConfigService), false, boot);
    await nestApp.init();
    return nestApp;
  };

  const createUser = async (overrides: {
    email?: string;
    username?: string;
    passwordHash?: string | null;
    googleId?: string | null;
    totpEnabled?: boolean;
    totpSecret?: string | null;
    status?: string;
    mustChangePassword?: boolean;
    minecraftUuid?: string | null;
    minecraftName?: string | null;
    minecraftVerified?: boolean;
  }): Promise<FeatureUserRow> => {
    const id = crypto.randomUUID();
    const suffix = crypto.randomBytes(4).toString('hex');
    const email = overrides.email ?? `item12b-${suffix}@example.test`;
    const username = overrides.username ?? `item12b_${suffix}`;
    const passwordHash =
      overrides.passwordHash === undefined ? defaultPasswordHash : overrides.passwordHash;
    const [row] = await ownerSql<FeatureUserRow[]>`
      INSERT INTO users (id, email, username, password_hash, google_id, totp_enabled, totp_secret, status, must_change_password, minecraft_uuid, minecraft_name, minecraft_verified)
      VALUES (
        ${id}, ${email}, ${username}, ${passwordHash}, ${overrides.googleId ?? null},
        ${overrides.totpEnabled ?? false}, ${overrides.totpSecret ?? null},
        ${overrides.status ?? 'ACTIVE'}, ${overrides.mustChangePassword ?? false},
        ${overrides.minecraftUuid ?? null}, ${overrides.minecraftName ?? null},
        ${overrides.minecraftVerified ?? false}
      )
      RETURNING id, email, username, role, status, password_hash AS "passwordHash",
                google_id AS "googleId", totp_enabled AS "totpEnabled",
                totp_secret AS "totpSecret", must_change_password AS "mustChangePassword"
    `;
    if (row === undefined) throw new Error('user insert failed');
    return row;
  };

  const issueSession = async (
    app: INestApplication,
    user: FeatureUserRow,
  ): Promise<SessionTokens> => {
    const jwt = app.get(JwtService);
    const jti = crypto.randomBytes(32).toString('base64url');
    const accessToken = await jwt.signAsync(
      { sub: user.id, type: 'access', username: user.username, role: user.role },
      { expiresIn: '15m' },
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
    javaUuid?: string,
    javaName = 'Steve',
  ): Promise<string> => {
    const uuid = javaUuid ?? crypto.randomUUID();
    const [row] = await ownerSql<{ link_id: string }[]>`
      INSERT INTO minecraft_account_links (user_id, provider, java_uuid, java_name, verified_at)
      VALUES (${userId}, 'microsoft_java', ${uuid}::uuid, ${javaName}, now())
      RETURNING link_id
    `;
    if (row === undefined) throw new Error('link insert failed');
    return row.link_id;
  };

  const auditRowsFor = async (userId: string) =>
    ownerSql<
      {
        action: string;
        outcome: string;
        metadata: Record<string, unknown>;
        request_id: string | null;
        actor_type: string;
        actor_id: string | null;
        target_type: string;
        target_id: string | null;
      }[]
    >`
      SELECT action, outcome, metadata, request_id, actor_type, actor_id, target_type, target_id
        FROM audit_log WHERE target_id = ${userId} ORDER BY seq
    `;

  const eventRowsFor = async (userId: string) =>
    ownerSql<
      {
        type: string;
        payload: Record<string, unknown>;
        request_id: string | null;
        actor_type: string;
        actor_id: string | null;
      }[]
    >`
      SELECT type, payload, request_id, actor_type, actor_id
        FROM system_events WHERE target_id = ${userId} ORDER BY seq
    `;

  const expectNoStoreHeaders = (res: request.Response): void => {
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  };

  const randomProfile = (): { id: string; name: string; uuid: string } => {
    const compact = crypto.randomBytes(16).toString('hex');
    const name = `P${crypto.randomBytes(4).toString('hex')}`;
    const uuid = `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20, 32)}`;
    return { id: compact, name, uuid };
  };

  const startAttempt = async (
    app: INestApplication,
    session: SessionTokens | { cookie: string },
    options: { origin?: string | null } = {},
  ) => {
    const req = request(app.getHttpServer())
      .post('/api/me/minecraft-account/start')
      .set('Cookie', session.cookie);
    if (options.origin === undefined) req.set('Origin', ORIGIN);
    else if (options.origin !== null) req.set('Origin', options.origin);
    const res = await req.send({});
    expect(res.status).toBe(201);
    expectNoStoreHeaders(res);
    const url = new URL(res.body.authorizationUrl as string);
    expect(`${url.origin}${url.pathname}`).toBe(AUTHORIZE_ENDPOINT);
    expect([...url.searchParams.keys()].sort()).toEqual(
      [
        'client_id',
        'code_challenge',
        'code_challenge_method',
        'prompt',
        'redirect_uri',
        'response_mode',
        'response_type',
        'scope',
        'state',
      ].sort(),
    );
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('redirect_uri')).toBe(CALLBACK_URI);
    expect(url.searchParams.get('response_mode')).toBe('query');
    expect(url.searchParams.get('scope')).toBe('XboxLive.signin');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('prompt')).toBe('select_account');
    const state = url.searchParams.get('state') ?? '';
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    return {
      attemptId: res.body.attemptId as string,
      authorizationUrl: res.body.authorizationUrl as string,
      expiresAt: res.body.expiresAt as string,
      state,
    };
  };

  const callbackUrl = (state: string, code = SENTINEL_CODE): string =>
    `/api/me/minecraft-account/callback?state=${state}&code=${encodeURIComponent(code)}`;

  const callbackWithError = async (
    app: INestApplication,
    state: string,
    error: string,
  ): Promise<request.Response> =>
    request(app.getHttpServer()).get(
      `/api/me/minecraft-account/callback?state=${state}&error=${encodeURIComponent(error)}`,
    );

  const receiptFromCallback = (res: request.Response): string => {
    expect(res.status).toBe(303);
    expect(res.text ?? '').toBe('');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expectNoStoreHeaders(res);
    const location = res.headers.location as string | undefined;
    expect(location).toBeDefined();
    expect(location?.startsWith(`${LANDING_URI}#receipt=`)).toBe(true);
    expect(location?.includes('?')).toBe(false);
    const receipt = (location ?? '').slice(`${LANDING_URI}#receipt=`.length);
    expect(receipt).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    return receipt;
  };

  const callback = async (
    app: INestApplication,
    state: string,
    code = SENTINEL_CODE,
  ): Promise<request.Response> => request(app.getHttpServer()).get(callbackUrl(state, code));

  const proveProfile = async (
    app: INestApplication,
    session: SessionTokens,
    profile = randomProfile(),
  ) => {
    fixture.setProfile({ id: profile.id, name: profile.name });
    const started = await startAttempt(app, session);
    const cb = await callback(app, started.state);
    const receipt = receiptFromCallback(cb);
    return { ...started, receipt, profile };
  };

  const preview = (
    app: INestApplication,
    session: SessionTokens | { cookie: string },
    body: unknown,
  ) =>
    request(app.getHttpServer())
      .post('/api/me/minecraft-account/preview')
      .set('Cookie', session.cookie)
      .send(body as Record<string, unknown>);

  const confirm = (
    app: INestApplication,
    session: SessionTokens | { cookie: string },
    body: unknown,
    options: { requestId?: string; source?: string } = {},
  ) => {
    const req = request(app.getHttpServer())
      .post('/api/me/minecraft-account/confirm')
      .set('Cookie', session.cookie)
      .set('Origin', ORIGIN);
    if (options.requestId !== undefined) req.set('X-Request-Id', options.requestId);
    if (options.source !== undefined) req.set('X-Item12-Source', options.source);
    return req.send(body as Record<string, unknown>);
  };

  const waitFor = async (predicate: () => boolean, timeoutMs = 5000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('waitFor timeout');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  const attemptRowFor = async (userId: string) => {
    const [row] = await ownerSql<
      {
        attempt_id: string;
        refresh_row_id: string;
        boot_epoch: string;
        captured_link_id: string | null;
        state_digest: string;
        sealed_verifier: string | null;
        state: string;
        failure_code: string | null;
        staged_java_uuid: string | null;
        staged_java_name: string | null;
        verified_at: Date | null;
        receipt_digest: string | null;
        expires_at: Date;
        created_at: Date;
        access_expires_at: Date;
        refresh_expires_at: Date;
      }[]
    >`
      SELECT attempt_id, refresh_row_id, boot_epoch::text, captured_link_id, state_digest,
             sealed_verifier, state, failure_code, staged_java_uuid, staged_java_name,
             verified_at, receipt_digest, expires_at, created_at, access_expires_at,
             refresh_expires_at
        FROM minecraft_link_attempts WHERE user_id = ${userId}
    `;
    return row ?? null;
  };

  beforeAll(async () => {
    for (const key of [
      'JWT_SECRET',
      'JWT_EXPIRES_IN',
      'JWT_REFRESH_EXPIRES_IN',
      'ENCRYPTION_KEY',
      'GOOGLE_CLIENT_ID',
      'MINECRAFT_ACCOUNT_LINKING_ENABLED',
      'MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED',
      'MINECRAFT_ACCOUNT_LINKING_MICROSOFT_CLIENT_ID',
      'MINECRAFT_ACCOUNT_LINKING_MICROSOFT_CLIENT_SECRET_FILE',
      'MINECRAFT_ACCOUNT_LINKING_CALLBACK_URI',
      'MINECRAFT_ACCOUNT_LINKING_LANDING_URI',
      'SWAGGER_ENABLED',
      'CORS_ORIGIN',
      'DATABASE_URL',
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
    delete process.env.MINECRAFT_ACCOUNT_LINKING_ENABLED;
    delete process.env.MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED;
    delete process.env.DATABASE_URL;

    fixture = await startMinecraftProviderFixture();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'item12b-secret-'));
    secretFile = path.join(tempDir, 'client-secret');
    fs.writeFileSync(secretFile, `${CLIENT_SECRET_SENTINEL}\n`, { mode: 0o600 });
    fs.chmodSync(secretFile, 0o600);
    const providerEnv: Record<string, string> = {
      CORS_ORIGIN: ORIGIN,
      [MINECRAFT_ACCOUNT_LINKING_ENABLED_ENV]: 'true',
      [MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED_ENV]: 'true',
      [MINECRAFT_ACCOUNT_LINKING_CLIENT_ID_ENV]: CLIENT_ID,
      [MINECRAFT_ACCOUNT_LINKING_CLIENT_SECRET_FILE_ENV]: secretFile,
      [MINECRAFT_ACCOUNT_LINKING_CALLBACK_URI_ENV]: CALLBACK_URI,
      [MINECRAFT_ACCOUNT_LINKING_LANDING_URI_ENV]: LANDING_URI,
    };
    providerOnBoot = resolveMinecraftAccountLinkingBootSnapshot({
      get: (key) => providerEnv[key],
    });
    expect(providerOnBoot.providerEnabled).toBe(true);
    expect(providerOnBoot.warnings).toEqual([]);
    providerConfig = providerOnBoot.provider as MinecraftAccountLinkingProviderConfig;
    providerOffBoot = bootSnapshot(true, null);
    masterOffBoot = bootSnapshot(false, null);

    defaultPasswordHash = await bcrypt.hash(SENTINEL_PASSWORD, 4);

    const databaseUrl = assertSafeTestDatabase();
    adminSql = postgres(databaseUrl, { max: 1 });
    await adminSql`SELECT 1`;
    featureDatabaseName = await createBlankDatabase('app');
    const ownerRole = `item12b_owner_${crypto.randomBytes(4).toString('hex')}`;
    const appRole = `item12b_app_${crypto.randomBytes(4).toString('hex')}`;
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
      if (fixture !== undefined) await fixture.close();
    } finally {
      try {
        if (ownerSql !== undefined) await ownerSql.end({ timeout: 5 });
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
        fs.rmSync(tempDir, { recursive: true, force: true });
        for (const key of Object.keys(originalEnv)) {
          const value = originalEnv[key];
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    }
  });

  beforeEach(async () => {
    fixture.reset();
    currentApp = await buildApp(providerOnBoot);
    bootEpoch = currentApp.get<bigint>(MINECRAFT_ACCOUNT_LINKING_BOOT_EPOCH);
  });

  afterEach(async () => {
    if (currentApp !== undefined) await currentApp.close();
  });

  it('gates provider-off discovery, ingress ordering, CORS, Swagger and capability', async () => {
    const offApp = await buildApp(providerOffBoot);
    const onApp = await buildApp(providerOnBoot);
    try {
      const offInfo = await request(offApp.getHttpServer()).get('/api/info');
      expect(offInfo.body.capabilities.identity).toEqual({
        minecraftAccountLinking: { version: 1, manage: true, microsoftProof: false },
      });
      const offSpec = await request(offApp.getHttpServer()).get('/docs-json');
      expect(
        Object.keys(offSpec.body.paths)
          .filter((entry) => entry.includes('/me/minecraft-account'))
          .sort(),
      ).toEqual([
        '/api/me/minecraft-account',
        '/api/me/minecraft-account/step-up/google/challenge',
        '/api/me/minecraft-account/unlink',
      ]);

      const onInfo = await request(onApp.getHttpServer()).get('/api/info');
      expect(onInfo.body.capabilities.identity).toEqual({
        minecraftAccountLinking: { version: 1, manage: true, microsoftProof: true },
      });
      const onSpec = await request(onApp.getHttpServer()).get('/docs-json');
      expect(
        Object.keys(onSpec.body.paths)
          .filter((entry) => entry.includes('/me/minecraft-account'))
          .sort(),
      ).toEqual([
        '/api/me/minecraft-account',
        '/api/me/minecraft-account/confirm',
        '/api/me/minecraft-account/preview',
        '/api/me/minecraft-account/start',
        '/api/me/minecraft-account/step-up/google/challenge',
        '/api/me/minecraft-account/unlink',
      ]);
      expect(onSpec.body.paths['/api/me/minecraft-account/callback']).toBeUndefined();
      for (const pathName of [
        '/api/me/minecraft-account/start',
        '/api/me/minecraft-account/preview',
      ]) {
        expect(JSON.stringify(onSpec.body.paths[pathName])).toContain('access_token');
      }

      const user = await createUser({});
      const session = await issueSession(offApp, user);
      const server = offApp.getHttpServer();
      for (const [method, route, body] of [
        ['post', '/api/me/minecraft-account/start', {}],
        ['post', '/api/me/minecraft-account/preview', { receipt: 'x' }],
        [
          'post',
          '/api/me/minecraft-account/confirm',
          {
            attemptId: crypto.randomUUID(),
            receipt: 'x',
            proof: { kind: 'password', password: SENTINEL_PASSWORD },
          },
        ],
      ] as const) {
        const denied = await request(server)
          [method](route)
          .set('Cookie', session.cookie)
          .send(body);
        expect(denied.status).toBe(503);
        expect(denied.body.error).toBe('MinecraftLinkUnavailable');
        expectNoStoreHeaders(denied);
        const unauth = await request(server)[method](route).send(body);
        expect(unauth.status).toBe(401);
        expectNoStoreHeaders(unauth);
        const foreign = await request(server)
          [method](route)
          .set('Cookie', session.cookie)
          .set('Origin', 'https://evil.example')
          .send(body);
        expect(foreign.status).toBe(403);
        expect(foreign.body.error).toBe('CsrfOriginForbidden');
        expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
        const nonJson = await request(server)
          [method](route)
          .set('Cookie', session.cookie)
          .set('Origin', ORIGIN)
          .set('Content-Type', 'text/plain')
          .send('x');
        expect(nonJson.status).toBe(400);
        expect(nonJson.headers['access-control-allow-origin']).toBe(ORIGIN);
        expectNoStoreHeaders(nonJson);
        const preflight = await request(server)
          .options(route)
          .set('Origin', ORIGIN)
          .set('Access-Control-Request-Method', 'POST')
          .set('Access-Control-Request-Headers', 'Content-Type');
        expect(preflight.status).toBe(404);
        expect(preflight.text ?? '').toBe('');
        expectNoStoreHeaders(preflight);
      }
      const offCallback = await request(server).get(
        '/api/me/minecraft-account/callback?state=x&code=y',
      );
      expect(offCallback.status).toBe(503);
      expect(offCallback.body.error).toBe('MinecraftLinkUnavailable');
      expectNoStoreHeaders(offCallback);

      const status = await request(server)
        .get('/api/me/minecraft-account')
        .set('Cookie', session.cookie);
      expect(status.status).toBe(200);
      expect(status.body).toEqual({ link: null, stepUp: 'password', totpRequired: false });
      const confirmArm = await request(server)
        .post('/api/me/minecraft-account/step-up/google/challenge')
        .set('Cookie', session.cookie)
        .send({ action: 'confirm', attemptId: crypto.randomUUID(), receipt: 'x' });
      expect(confirmArm.status).toBe(503);
      expect(confirmArm.body.error).toBe('MinecraftLinkUnavailable');

      const onPreflight = await request(onApp.getHttpServer())
        .options('/api/me/minecraft-account/start')
        .set('Origin', ORIGIN)
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'Content-Type');
      expect(onPreflight.status).toBe(204);
      expect(onPreflight.headers['access-control-allow-origin']).toBe(ORIGIN);

      const headCallback = await request(onApp.getHttpServer()).head(
        '/api/me/minecraft-account/callback',
      );
      expect(headCallback.status).toBe(404);
      expectNoStoreHeaders(headCallback);
      const callbackPreflight = await request(onApp.getHttpServer())
        .options('/api/me/minecraft-account/callback')
        .set('Origin', ORIGIN)
        .set('Access-Control-Request-Method', 'GET');
      expect(callbackPreflight.status).toBe(404);
      const encodedAlias = await request(onApp.getHttpServer())
        .post('/%61pi/me/minecraft-account/start')
        .set('Cookie', session.cookie)
        .send({});
      expect(encodedAlias.status).toBe(404);
      const trailing = await request(onApp.getHttpServer())
        .post('/api/me/minecraft-account/start/')
        .set('Cookie', session.cookie)
        .send({});
      expect(trailing.status).toBe(404);
      const masterOff = await buildApp(masterOffBoot);
      try {
        const disabled = await request(masterOff.getHttpServer())
          .post('/api/me/minecraft-account/start')
          .send({});
        expect(disabled.status).toBe(404);
        expectNoStoreHeaders(disabled);
      } finally {
        await masterOff.close();
      }
    } finally {
      await offApp.close();
      await onApp.close();
    }
  });

  it('runs the password happy path with exact pinned chain, receipt, preview, confirm, evidence and leaks check', async () => {
    const profile = randomProfile();
    const user = await createUser({});
    const session = await issueSession(currentApp, user);
    const other = await createUser({});
    const otherSession = await issueSession(currentApp, other);
    const secondSession = await issueSession(currentApp, user);
    fixture.setProfile({ id: profile.id, name: profile.name });
    const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const started = await startAttempt(currentApp, session);
      expect(started.attemptId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
      );
      const expiresMs = new Date(started.expiresAt).getTime();
      expect(expiresMs).toBeGreaterThan(Date.now());
      expect(expiresMs).toBeLessThanOrEqual(Date.now() + 10 * 60 * 1000 + 2000);
      const before = await attemptRowFor(user.id);
      expect(before).not.toBeNull();
      expect(before).toMatchObject({
        attempt_id: started.attemptId,
        refresh_row_id: session.refreshRowId,
        boot_epoch: bootEpoch.toString(),
        captured_link_id: null,
        state: 'AWAITING_PROVIDER',
        failure_code: null,
        staged_java_uuid: null,
        staged_java_name: null,
        verified_at: null,
        receipt_digest: null,
      });
      expect(before?.state_digest).toBe(sha256Hex(started.state));
      expect(before?.state_digest).not.toContain(started.state);
      expect(before?.sealed_verifier).toMatch(/^v1\.[0-9a-f]{24}\.[0-9a-f]{32}\.[0-9a-f]+$/u);
      expect(before?.sealed_verifier).not.toContain(started.state);
      expect(new Date(before?.expires_at ?? 0).getTime()).toBeLessThanOrEqual(
        new Date(before?.access_expires_at ?? 0).getTime(),
      );
      expect(new Date(before?.expires_at ?? 0).getTime()).toBeLessThanOrEqual(
        new Date(before?.refresh_expires_at ?? 0).getTime(),
      );

      const cb = await callback(currentApp, started.state);
      const receipt = receiptFromCallback(cb);
      const after = await attemptRowFor(user.id);
      expect(after).toMatchObject({
        attempt_id: started.attemptId,
        state: 'PROVED',
        sealed_verifier: null,
        failure_code: null,
        staged_java_uuid: profile.uuid,
        staged_java_name: profile.name,
        receipt_digest: sha256Hex(receipt),
      });
      expect(after?.receipt_digest).not.toContain(receipt);
      expect(after?.verified_at).not.toBeNull();

      const requests = fixture.requests();
      expect(requests.map((entry) => `${entry.method} ${entry.host}${entry.path}`)).toEqual([
        'POST login.microsoftonline.com/consumers/oauth2/v2.0/token',
        'POST user.auth.xboxlive.com/user/authenticate',
        'POST xsts.auth.xboxlive.com/xsts/authorize',
        'POST api.minecraftservices.com/authentication/login_with_xbox',
        'GET api.minecraftservices.com/minecraft/profile',
      ]);
      for (const entry of requests) {
        expect(entry.sni).toBe(entry.host);
        expect(entry.tlsVersion?.startsWith('TLSv1.')).toBe(true);
        expect(entry.headers['accept-encoding']).toBe('identity');
      }
      const tokenForm = new URLSearchParams(requests[0]?.body ?? '');
      expect(tokenForm.get('client_id')).toBe(CLIENT_ID);
      expect(tokenForm.get('client_secret')).toBe(CLIENT_SECRET_SENTINEL);
      expect(tokenForm.get('grant_type')).toBe('authorization_code');
      expect(tokenForm.get('code')).toBe(SENTINEL_CODE);
      expect(tokenForm.get('redirect_uri')).toBe(CALLBACK_URI);
      const verifier = tokenForm.get('code_verifier') ?? '';
      expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(requests[1]?.body).toContain('d=ms-access-token-sentinel');
      expect(requests[2]?.body).toContain('xbox-user-token-sentinel');
      expect(requests[2]?.body).toContain('rp://api.minecraftservices.com/');
      expect(requests[2]?.body).toContain('RETAIL');
      expect(requests[3]?.body).toContain('XBL3.0 x=0123456789abcdef;xsts-token-sentinel');
      expect(requests[4]?.headers.authorization).toBe('Bearer mc-access-token-sentinel');

      const tokens = fixture.tokens();
      const credentialSecrets = [
        SENTINEL_CODE,
        verifier,
        receipt,
        started.state,
        tokens.msAccessToken,
        tokens.refreshToken,
        tokens.xboxToken,
        tokens.xstsToken,
        tokens.mcAccessToken,
        CLIENT_SECRET_SENTINEL,
      ];
      const profileSecrets = [profile.uuid, profile.name];
      const stored = JSON.stringify(after);
      for (const secret of credentialSecrets) {
        expect(stored).not.toContain(secret);
      }
      const logged = [...logSpy.mock.calls, ...warnSpy.mock.calls]
        .map((args) => args.map((arg) => String(arg)).join(' '))
        .join('\n');
      for (const secret of [...credentialSecrets, ...profileSecrets]) {
        expect(logged).not.toContain(secret);
      }

      const previewRes = await preview(currentApp, session, { receipt });
      expect(previewRes.status).toBe(200);
      expectNoStoreHeaders(previewRes);
      expect(previewRes.body).toEqual({
        attemptId: started.attemptId,
        profile: { uuid: profile.uuid, name: profile.name },
        verifiedAt: after?.verified_at?.toISOString(),
        expiresAt: after?.expires_at?.toISOString(),
      });
      expect(previewRes.headers['access-control-allow-origin']).toBeUndefined();

      const wrongUserPreview = await preview(currentApp, otherSession, { receipt });
      expect(wrongUserPreview.status).toBe(404);
      expect(wrongUserPreview.body.error).toBe('MinecraftLinkAttemptNotFound');
      const wrongSessionPreview = await preview(currentApp, secondSession, { receipt });
      expect(wrongSessionPreview.status).toBe(404);
      const unknownReceipt = await preview(currentApp, session, { receipt: 'r'.repeat(43) });
      expect(unknownReceipt.status).toBe(404);

      const wrongPassword = await confirm(currentApp, session, {
        attemptId: started.attemptId,
        receipt,
        proof: { kind: 'password', password: 'wrong-password' },
      });
      expect(wrongPassword.status).toBe(403);
      expect(wrongPassword.body.error).toBe('MinecraftStepUpRequired');
      const googleForPassword = await confirm(currentApp, session, {
        attemptId: started.attemptId,
        receipt,
        proof: { kind: 'google', credential: 'x' },
      });
      expect(googleForPassword.status).toBe(403);
      const extraConfirm = await confirm(currentApp, session, {
        attemptId: started.attemptId,
        receipt,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
        extra: true,
      });
      expect(extraConfirm.status).toBe(400);

      const ok = await confirm(
        currentApp,
        session,
        {
          attemptId: started.attemptId,
          receipt,
          proof: { kind: 'password', password: SENTINEL_PASSWORD },
        },
        { requestId: 'item12b-confirm-request' },
      );
      expect(ok.status).toBe(200);
      expectNoStoreHeaders(ok);
      expect(ok.headers['x-request-id']).toBe('item12b-confirm-request');
      expect(ok.body.link).toMatchObject({
        provider: 'microsoft_java',
        uuid: profile.uuid,
        name: profile.name,
      });
      expect(new Date(ok.body.link.linkedAt).toISOString()).toBe(ok.body.link.linkedAt);
      expect(new Date(ok.body.link.verifiedAt).toISOString()).toBe(ok.body.link.verifiedAt);

      expect(await attemptRowFor(user.id)).toBeNull();
      const [linkRow] = await ownerSql<
        {
          link_id: string;
          provider: string;
          java_uuid: string;
          java_name: string;
          linked_at: Date;
          verified_at: Date;
        }[]
      >`
        SELECT link_id, provider, java_uuid, java_name, linked_at, verified_at
          FROM minecraft_account_links WHERE user_id = ${user.id}
      `;
      expect(linkRow).toMatchObject({
        link_id: ok.body.link.linkId,
        provider: 'microsoft_java',
        java_uuid: profile.uuid,
        java_name: profile.name,
      });
      const audits = await auditRowsFor(user.id);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        action: 'user.minecraft_link.link',
        outcome: 'SUCCESS',
        actor_type: 'USER',
        actor_id: user.id,
        target_type: 'user',
        target_id: user.id,
        request_id: 'item12b-confirm-request',
        metadata: {
          provider: 'microsoft_java',
          from: 'UNLINKED',
          to: 'LINKED',
          changeKind: 'link',
        },
      });
      expect(audits[0]?.metadata).toEqual({
        provider: 'microsoft_java',
        from: 'UNLINKED',
        to: 'LINKED',
        changeKind: 'link',
      });
      const events = await eventRowsFor(user.id);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'user.minecraft_link.changed',
        request_id: 'item12b-confirm-request',
        payload: { provider: 'microsoft_java', from: 'UNLINKED', to: 'LINKED', changeKind: 'link' },
      });
      const evidence = JSON.stringify({ audits, events });
      for (const secret of [
        ...credentialSecrets,
        ...profileSecrets,
        SENTINEL_PASSWORD,
        session.refreshRowId,
        '198.51.100.',
      ]) {
        expect(evidence).not.toContain(secret);
      }
      for (const secret of [...credentialSecrets, SENTINEL_PASSWORD, session.refreshRowId]) {
        expect(JSON.stringify(ok.body)).not.toContain(secret);
      }

      const status = await request(currentApp.getHttpServer())
        .get('/api/me/minecraft-account')
        .set('Cookie', session.cookie);
      expect(status.status).toBe(200);
      expect(status.body.link).toEqual(ok.body.link);

      const replayPreview = await preview(currentApp, session, { receipt });
      expect(replayPreview.status).toBe(404);
      const replayConfirm = await confirm(currentApp, session, {
        attemptId: started.attemptId,
        receipt,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(replayConfirm.status).toBe(404);
      const replayCallback = await callback(currentApp, started.state);
      expect(replayCallback.status).toBe(400);
      expect(replayCallback.body.error).toBe('MinecraftCallbackInvalid');
      expect(replayCallback.headers.location).toBeUndefined();
      expectNoStoreHeaders(replayCallback);
      expect(fixture.requests()).toHaveLength(5);
      expect(audits).toHaveLength(1);
      expect(await eventRowsFor(user.id)).toHaveLength(1);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('reverifies under the same linkId, blocks a different UUID until explicit unlink, and unlink retires pending proof', async () => {
    const user = await createUser({});
    const session = await issueSession(currentApp, user);
    const existingUuid = randomProfile().uuid;
    const linkId = await insertLink(user.id, existingUuid, 'OldName');
    const [oldLink] = await ownerSql<{ linked_at: Date; verified_at: Date }[]>`
      SELECT linked_at, verified_at FROM minecraft_account_links WHERE user_id = ${user.id}
    `;

    const sameProfile = { id: existingUuid.replaceAll('-', ''), name: 'NewName' };
    fixture.setProfile(sameProfile);
    const first = await startAttempt(currentApp, session);
    const firstRow = await attemptRowFor(user.id);
    expect(firstRow?.captured_link_id).toBe(linkId);
    const firstReceipt = receiptFromCallback(await callback(currentApp, first.state));
    const previewSame = await preview(currentApp, session, { receipt: firstReceipt });
    expect(previewSame.status).toBe(200);
    expect(previewSame.body.profile).toEqual({ uuid: existingUuid, name: 'NewName' });
    const reverified = await confirm(currentApp, session, {
      attemptId: first.attemptId,
      receipt: firstReceipt,
      proof: { kind: 'password', password: SENTINEL_PASSWORD },
    });
    expect(reverified.status).toBe(200);
    expect(reverified.body.link).toMatchObject({
      linkId,
      uuid: existingUuid,
      name: 'NewName',
    });
    expect(new Date(reverified.body.link.linkedAt).getTime()).toBe(
      new Date(oldLink?.linked_at ?? 0).getTime(),
    );
    const audits = await auditRowsFor(user.id);
    expect(audits[0]).toMatchObject({
      action: 'user.minecraft_link.reverify',
      metadata: {
        provider: 'microsoft_java',
        from: 'LINKED',
        to: 'LINKED',
        changeKind: 'reverify',
      },
    });
    const events = await eventRowsFor(user.id);
    expect(events[0]).toMatchObject({
      type: 'user.minecraft_link.changed',
      payload: { provider: 'microsoft_java', from: 'LINKED', to: 'LINKED', changeKind: 'reverify' },
    });

    const otherProfile = randomProfile();
    fixture.setProfile({ id: otherProfile.id, name: otherProfile.name });
    const second = await startAttempt(currentApp, session);
    const secondReceipt = receiptFromCallback(await callback(currentApp, second.state));
    const different = await confirm(currentApp, session, {
      attemptId: second.attemptId,
      receipt: secondReceipt,
      proof: { kind: 'password', password: SENTINEL_PASSWORD },
    });
    expect(different.status).toBe(409);
    expect(different.body.error).toBe('MinecraftLinkChanged');
    const stillOld = await ownerSql<{ java_uuid: string; java_name: string }[]>`
      SELECT java_uuid, java_name FROM minecraft_account_links WHERE user_id = ${user.id}
    `;
    expect(stillOld[0]).toEqual({ java_uuid: existingUuid, java_name: 'NewName' });
    expect(await auditRowsFor(user.id)).toHaveLength(1);

    const unlink = await request(currentApp.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', session.cookie)
      .send({
        expectedLinkId: linkId,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
    expect(unlink.status).toBe(204);
    expect(await attemptRowFor(user.id)).toBeNull();
    const fresh = await proveProfile(currentApp, session, otherProfile);
    const created = await confirm(currentApp, session, {
      attemptId: fresh.attemptId,
      receipt: fresh.receipt,
      proof: { kind: 'password', password: SENTINEL_PASSWORD },
    });
    expect(created.status).toBe(200);
    expect(created.body.link).toMatchObject({
      uuid: otherProfile.uuid,
      name: otherProfile.name,
    });
    expect(created.body.link.linkId).not.toBe(linkId);

    // Unlink during an in-flight attempt retires pending proof; old callback is invalid.
    const pendingUser = await createUser({});
    const pendingSession = await issueSession(currentApp, pendingUser);
    const pendingProfile = randomProfile();
    fixture.setProfile({ id: pendingProfile.id, name: pendingProfile.name });
    const pendingLink = await insertLink(pendingUser.id);
    const pending = await startAttempt(currentApp, pendingSession);
    fixture.reset();
    const unlinkAgain = await request(currentApp.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', pendingSession.cookie)
      .send({
        expectedLinkId: pendingLink,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
    expect(unlinkAgain.status).toBe(204);
    const staleCallback = await callback(currentApp, pending.state);
    expect(staleCallback.status).toBe(400);
    expect(staleCallback.headers.location).toBeUndefined();
    expect(fixture.requests()).toHaveLength(0);
  });

  it('serializes double callbacks and concurrent starts, caps provider slots and attempts, and charges lanes', async () => {
    const user = await createUser({});
    const session = await issueSession(currentApp, user);
    const profile = randomProfile();
    fixture.setProfile({ id: profile.id, name: profile.name });
    const started = await startAttempt(currentApp, session);
    const [firstCb, secondCb] = await Promise.all([
      callback(currentApp, started.state),
      callback(currentApp, started.state),
    ]);
    const statuses = [firstCb.status, secondCb.status].sort((a, b) => a - b);
    expect(statuses).toEqual([303, 400]);
    const winner = firstCb.status === 303 ? firstCb : secondCb;
    receiptFromCallback(winner);
    expect(fixture.requests()).toHaveLength(5);

    // Two concurrent starts supersede: exactly one attempt row remains.
    const startUser = await createUser({});
    const startSession = await issueSession(currentApp, startUser);
    const [s1, s2] = await Promise.all([
      request(currentApp.getHttpServer())
        .post('/api/me/minecraft-account/start')
        .set('Cookie', startSession.cookie)
        .set('Origin', ORIGIN)
        .send({}),
      request(currentApp.getHttpServer())
        .post('/api/me/minecraft-account/start')
        .set('Cookie', startSession.cookie)
        .set('Origin', ORIGIN)
        .send({}),
    ]);
    expect([s1.status, s2.status]).toEqual([201, 201]);
    const remaining = await attemptRowFor(startUser.id);
    expect(remaining).not.toBeNull();
    const remainingId = remaining?.attempt_id;
    const oldStart = s1.body.attemptId === remainingId ? s2 : s1;
    const oldState =
      new URL(oldStart.body.authorizationUrl as string).searchParams.get('state') ?? '';
    const staleCb = await callback(currentApp, oldState);
    expect(staleCb.status).toBe(400);
    expect(fixture.requests()).toHaveLength(5);

    // Concurrency cap: two slow exchanges occupy the global slots; third is 429 without claim.
    fixture.reset();
    const slowUsers = await Promise.all([createUser({}), createUser({}), createUser({})]);
    const slowSessions = await Promise.all(
      slowUsers.map((entry) => issueSession(currentApp, entry)),
    );
    const slowProfiles = slowUsers.map((_, index) => ({
      ...randomProfile(),
      name: `Slow${index}x`,
    }));
    const startedSlow = await Promise.all(
      slowUsers.map((_, index) => {
        fixture.setProfile({
          id: slowProfiles[index]?.id ?? '',
          name: slowProfiles[index]?.name ?? '',
        });
        return startAttempt(currentApp, slowSessions[index] as SessionTokens);
      }),
    );
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let heldTokens = 0;
    fixture.setHandler(async (requestEntry) => {
      if (requestEntry.path === '/consumers/oauth2/v2.0/token') {
        heldTokens += 1;
        await gate;
      }
      return null;
    });
    const slowCallbacks = slowUsers
      .slice(0, 2)
      .map((_, index) => callback(currentApp, startedSlow[index]?.state ?? 'x'));
    await waitFor(() => heldTokens === 2);
    const thirdAttempt = await attemptRowFor(slowUsers[2]?.id ?? '');
    expect(thirdAttempt?.state).toBe('AWAITING_PROVIDER');
    const saturated = await callback(currentApp, startedSlow[2]?.state ?? 'x');
    expect(saturated.status).toBe(429);
    expect(saturated.body.error).toBe('RATE_LIMITED');
    expect(saturated.headers['retry-after']).toBeDefined();
    expectNoStoreHeaders(saturated);
    const thirdAfterSaturation = await attemptRowFor(slowUsers[2]?.id ?? '');
    expect(thirdAfterSaturation?.state).toBe('AWAITING_PROVIDER');
    expect(thirdAfterSaturation?.sealed_verifier).not.toBeNull();
    expect(heldTokens).toBe(2);
    release();
    const slowResults = await Promise.all(slowCallbacks);
    expect(slowResults.map((entry) => entry.status)).toEqual([303, 303]);
    for (const [index, entry] of slowResults.entries()) {
      receiptFromCallback(entry);
      const row = await attemptRowFor(slowUsers[index]?.id ?? '');
      expect(row?.state).toBe('PROVED');
    }
    fixture.setHandler(null);
    const thirdRetry = await callback(currentApp, startedSlow[2]?.state ?? 'x');
    receiptFromCallback(thirdRetry);

    // Attempt table 128-row cap and bounded cleanup.
    await ownerSql`DELETE FROM minecraft_link_attempts`;
    await ownerSql.unsafe(`
      INSERT INTO users (id, email, username, role, status)
      SELECT 'bcap-u-' || g, 'bcap-u-' || g || '@example.test', 'bcapu' || lpad(g::text, 4, '0'), 'USER', 'ACTIVE'
        FROM generate_series(1, 128) g;
      INSERT INTO refresh_tokens (id, token_id_hash, user_id, expires_at)
      SELECT 'bcap-rt-' || g, md5('bcap-rt-a-' || g) || md5('bcap-rt-b-' || g), 'bcap-u-' || g, now() + interval '1 day'
        FROM generate_series(1, 128) g;
      INSERT INTO minecraft_link_attempts
        (user_id, attempt_id, refresh_row_id, boot_epoch, state_digest, sealed_verifier, state, access_expires_at, refresh_expires_at, expires_at, created_at)
      SELECT 'bcap-u-' || g, md5('bcap-att-' || g)::uuid, 'bcap-rt-' || g, ${bootEpoch.toString()}::bigint,
             md5('bcap-digest-a-' || g) || md5('bcap-digest-b-' || g), 'v1.aa.bb.cc',
             'AWAITING_PROVIDER', now() + interval '10 minutes', now() + interval '1 hour',
             now() + interval '10 minutes', now()
        FROM generate_series(1, 128) g;
    `);
    try {
      const capUser = await createUser({});
      const capSession = await issueSession(currentApp, capUser);
      const capped = await request(currentApp.getHttpServer())
        .post('/api/me/minecraft-account/start')
        .set('Cookie', capSession.cookie)
        .set('Origin', ORIGIN)
        .send({});
      expect(capped.status).toBe(429);
      expect(capped.body.error).toBe('RATE_LIMITED');
      expect(capped.headers['retry-after']).toBeDefined();
      expect(await attemptRowFor(capUser.id)).toBeNull();
      await ownerSql`
        UPDATE minecraft_link_attempts
           SET created_at = now() - interval '20 minutes',
               expires_at = now() - interval '1 minute'
         WHERE user_id = 'bcap-u-1'
      `;
      const afterCleanup = await request(currentApp.getHttpServer())
        .post('/api/me/minecraft-account/start')
        .set('Cookie', capSession.cookie)
        .set('Origin', ORIGIN)
        .send({});
      expect(afterCleanup.status).toBe(201);
      const [count] = await ownerSql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM minecraft_link_attempts WHERE user_id LIKE 'bcap-u-%'
      `;
      expect(count?.count).toBe(127);
      expect(
        await ownerSql`SELECT 1 FROM minecraft_link_attempts WHERE user_id = 'bcap-u-1'`,
      ).toHaveLength(0);
    } finally {
      await ownerSql`DELETE FROM users WHERE id LIKE 'bcap-u-%'`;
    }

    // Per-user start lane: 3/min, 4th is 429 with Retry-After.
    const laneUser = await createUser({});
    const laneSession = await issueSession(currentApp, laneUser);
    for (let index = 0; index < 3; index += 1) {
      const allowed = await request(currentApp.getHttpServer())
        .post('/api/me/minecraft-account/start')
        .set('Cookie', laneSession.cookie)
        .set('Origin', ORIGIN)
        .set('X-Item12-Source', `203.0.113.${10 + index}`)
        .send({});
      expect(allowed.status).toBe(201);
    }
    const limitedStart = await request(currentApp.getHttpServer())
      .post('/api/me/minecraft-account/start')
      .set('Cookie', laneSession.cookie)
      .set('Origin', ORIGIN)
      .set('X-Item12-Source', '203.0.113.99')
      .send({});
    expect(limitedStart.status).toBe(429);
    expect(limitedStart.body.error).toBe('RATE_LIMITED');
    expect(limitedStart.headers['retry-after']).toBeDefined();
    expectNoStoreHeaders(limitedStart);

    // Callback source lane: 12/min per source, 13th is 429 without state work.
    const source = '203.0.113.200';
    for (let index = 0; index < 12; index += 1) {
      const unknown = await request(currentApp.getHttpServer())
        .get('/api/me/minecraft-account/callback?state=unknown&code=x')
        .set('X-Item12-Source', source);
      expect(unknown.status).toBe(400);
    }
    const callbackLimited = await request(currentApp.getHttpServer())
      .get('/api/me/minecraft-account/callback?state=unknown&code=x')
      .set('X-Item12-Source', source);
    expect(callbackLimited.status).toBe(429);
    expect(callbackLimited.body.error).toBe('RATE_LIMITED');
    expect(callbackLimited.headers['retry-after']).toBeDefined();
    expectNoStoreHeaders(callbackLimited);
  });

  it('resolves two users claiming the same UUID through the unique index with generic conflict and release', async () => {
    const first = await createUser({});
    const second = await createUser({});
    const firstSession = await issueSession(currentApp, first);
    const secondSession = await issueSession(currentApp, second);
    const profile = randomProfile();
    const firstProof = await proveProfile(currentApp, firstSession, profile);
    const secondProof = await proveProfile(currentApp, secondSession, profile);
    const firstPreview = await preview(currentApp, firstSession, { receipt: firstProof.receipt });
    const secondPreview = await preview(currentApp, secondSession, {
      receipt: secondProof.receipt,
    });
    expect(firstPreview.status).toBe(200);
    expect(secondPreview.status).toBe(200);

    const [firstConfirm, secondConfirm] = await Promise.all([
      confirm(currentApp, firstSession, {
        attemptId: firstProof.attemptId,
        receipt: firstProof.receipt,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      }),
      confirm(currentApp, secondSession, {
        attemptId: secondProof.attemptId,
        receipt: secondProof.receipt,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      }),
    ]);
    const results = [firstConfirm, secondConfirm];
    const winner = results.find((res) => res.status === 200);
    const loser = results.find((res) => res.status === 409);
    expect(winner?.status).toBe(200);
    expect(loser?.body.error).toBe('MinecraftLinkConflict');
    expect(JSON.stringify(loser?.body)).not.toContain(profile.uuid);
    const ownerId = winner === firstConfirm ? first.id : second.id;
    const loserUser = winner === firstConfirm ? second : first;
    const loserSession = winner === firstConfirm ? secondSession : firstSession;
    const loserProof = winner === firstConfirm ? secondProof : firstProof;
    expect(
      await ownerSql`SELECT 1 FROM minecraft_account_links WHERE java_uuid = ${profile.uuid}::uuid`,
    ).toHaveLength(1);
    const ownerAudits = await auditRowsFor(ownerId);
    expect(ownerAudits.filter((row) => row.action === 'user.minecraft_link.link')).toHaveLength(1);
    expect(
      (await auditRowsFor(loserUser.id)).filter((row) => row.action === 'user.minecraft_link.link'),
    ).toHaveLength(0);
    expect((await attemptRowFor(loserUser.id))?.state).toBe('PROVED');

    const winnerStatus = await request(currentApp.getHttpServer())
      .get('/api/me/minecraft-account')
      .set('Cookie', (winner === firstConfirm ? firstSession : secondSession).cookie);
    expect(winnerStatus.status).toBe(200);
    const unlink = await request(currentApp.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', (winner === firstConfirm ? firstSession : secondSession).cookie)
      .send({
        expectedLinkId: winnerStatus.body.link.linkId,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
    expect(unlink.status).toBe(204);
    const retryLoser = await confirm(currentApp, loserSession, {
      attemptId: loserProof.attemptId,
      receipt: loserProof.receipt,
      proof: { kind: 'password', password: SENTINEL_PASSWORD },
    });
    expect(retryLoser.status).toBe(200);
    expect(retryLoser.body.link).toMatchObject({ uuid: profile.uuid, name: profile.name });
    expect(
      (await auditRowsFor(loserUser.id)).filter((row) => row.action === 'user.minecraft_link.link'),
    ).toHaveLength(1);
  });

  it('quarantines legacy UUID collisions generically and ignores malformed legacy/email data', async () => {
    const profile = randomProfile();
    const legacyUuid = profile.uuid.toUpperCase();
    const legacyOwner = await createUser({
      minecraftUuid: legacyUuid,
      minecraftName: 'LegacyOld',
      minecraftVerified: true,
    });
    const claimant = await createUser({});
    const claimantSession = await issueSession(currentApp, claimant);
    const proof = await proveProfile(currentApp, claimantSession, profile);
    const blocked = await confirm(currentApp, claimantSession, {
      attemptId: proof.attemptId,
      receipt: proof.receipt,
      proof: { kind: 'password', password: SENTINEL_PASSWORD },
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe('MinecraftLinkConflict');
    expect(JSON.stringify(blocked.body)).not.toContain(profile.uuid);
    expect(JSON.stringify(blocked.body)).not.toContain('LegacyOld');
    const [legacyRow] = await ownerSql<
      { minecraft_uuid: string; minecraft_name: string; minecraft_verified: boolean }[]
    >`SELECT minecraft_uuid, minecraft_name, minecraft_verified FROM users WHERE id = ${legacyOwner.id}`;
    expect(legacyRow).toEqual({
      minecraft_uuid: legacyUuid,
      minecraft_name: 'LegacyOld',
      minecraft_verified: true,
    });
    expect(await attemptRowFor(claimant.id)).toMatchObject({ state: 'PROVED' });

    // Compact legacy normalizes to the same collision.
    const compactProfile = randomProfile();
    await ownerSql`
      INSERT INTO users (id, email, username, role, status, minecraft_uuid)
      VALUES (${crypto.randomUUID()}, ${`item12b-compact-${crypto.randomBytes(4).toString('hex')}@example.test`}, ${`compact_${crypto.randomBytes(3).toString('hex')}`}, 'USER', 'ACTIVE', ${compactProfile.id.toUpperCase()})
    `;
    const compactClaimant = await createUser({});
    const compactSession = await issueSession(currentApp, compactClaimant);
    fixture.setProfile({ id: compactProfile.id, name: compactProfile.name });
    const compactStarted = await startAttempt(currentApp, compactSession);
    const compactReceipt = receiptFromCallback(await callback(currentApp, compactStarted.state));
    const compactBlocked = await confirm(currentApp, compactSession, {
      attemptId: compactStarted.attemptId,
      receipt: compactReceipt,
      proof: { kind: 'password', password: SENTINEL_PASSWORD },
    });
    expect(compactBlocked.status).toBe(409);
    expect(compactBlocked.body.error).toBe('MinecraftLinkConflict');

    // Own matching legacy data is not authority but allows the dedicated record; old fields untouched.
    const ownProfile = randomProfile();
    const ownLegacy = await createUser({
      minecraftUuid: ownProfile.uuid,
      minecraftName: 'OwnLegacy',
      minecraftVerified: true,
    });
    const ownSession = await issueSession(currentApp, ownLegacy);
    const ownProof = await proveProfile(currentApp, ownSession, ownProfile);
    const ownConfirm = await confirm(currentApp, ownSession, {
      attemptId: ownProof.attemptId,
      receipt: ownProof.receipt,
      proof: { kind: 'password', password: SENTINEL_PASSWORD },
    });
    expect(ownConfirm.status).toBe(200);
    const [ownRow] = await ownerSql<
      { minecraft_uuid: string; minecraft_name: string; minecraft_verified: boolean }[]
    >`SELECT minecraft_uuid, minecraft_name, minecraft_verified FROM users WHERE id = ${ownLegacy.id}`;
    expect(ownRow).toEqual({
      minecraft_uuid: ownProfile.uuid,
      minecraft_name: 'OwnLegacy',
      minecraft_verified: true,
    });

    // Malformed/unrelated legacy data and email matching never block or authorize.
    const malformedProfile = randomProfile();
    const unrelated = await createUser({
      email: 'steve@example.test',
      minecraftUuid: 'zzzz-not-a-uuid',
      minecraftName: 'Steve',
      minecraftVerified: true,
    });
    const ignoredUuid = randomProfile().uuid;
    await createUser({ minecraftUuid: ignoredUuid });
    const freeUser = await createUser({ email: 'steve2@example.test', username: 'steve2' });
    const freeSession = await issueSession(currentApp, freeUser);
    const freeProof = await proveProfile(currentApp, freeSession, {
      ...malformedProfile,
      name: 'Steve',
    });
    const freeConfirm = await confirm(currentApp, freeSession, {
      attemptId: freeProof.attemptId,
      receipt: freeProof.receipt,
      proof: { kind: 'password', password: SENTINEL_PASSWORD },
    });
    expect(freeConfirm.status).toBe(200);
    expect(unrelated.id).toBeTruthy();
  });

  it('denies callback and completion across rotation, logout, ban, recovery, delete, expiry and boot races', async () => {
    const scenario = async () => {
      const user = await createUser({});
      const session = await issueSession(currentApp, user);
      return { user, session };
    };

    // Refresh rotation deletes the attempt by cascade; old session is 401.
    const rotated = await scenario();
    const rotatedStart = await startAttempt(currentApp, rotated.session);
    await ownerSql`DELETE FROM refresh_tokens WHERE id = ${rotated.session.refreshRowId}`;
    expect(await attemptRowFor(rotated.user.id)).toBeNull();
    const rotatedCb = await callback(currentApp, rotatedStart.state);
    expect(rotatedCb.status).toBe(400);
    expect(rotatedCb.headers.location).toBeUndefined();
    expect(fixture.requests()).toHaveLength(0);
    const rotatedPreview = await preview(currentApp, rotated.session, { receipt: 'r'.repeat(43) });
    expect(rotatedPreview.status).toBe(401);
    expect(rotatedPreview.body.error).toBe('MinecraftSessionInvalid');
    const rotatedConfirm = await confirm(currentApp, rotated.session, {
      attemptId: rotatedStart.attemptId,
      receipt: 'r'.repeat(43),
      proof: { kind: 'password', password: SENTINEL_PASSWORD },
    });
    expect(rotatedConfirm.status).toBe(401);

    // Ban before callback: invalid callback, no exchange, no link.
    const banned = await scenario();
    const bannedStart = await startAttempt(currentApp, banned.session);
    await ownerSql`UPDATE users SET status = 'BANNED' WHERE id = ${banned.user.id}`;
    const bannedCb = await callback(currentApp, bannedStart.state);
    expect(bannedCb.status).toBe(400);
    expect(bannedCb.headers.location).toBeUndefined();
    expect(fixture.requests()).toHaveLength(0);
    expect(await attemptRowFor(banned.user.id)).toMatchObject({ state: 'AWAITING_PROVIDER' });
    const bannedStatus = await request(currentApp.getHttpServer())
      .get('/api/me/minecraft-account')
      .set('Cookie', banned.session.cookie);
    expect(bannedStatus.status).toBe(403);
    expect(bannedStatus.body.error).toBe('AccountBanned');

    // Recovery before callback: invalid callback, no exchange.
    const recovery = await scenario();
    const recoveryStart = await startAttempt(currentApp, recovery.session);
    await ownerSql`UPDATE users SET must_change_password = true WHERE id = ${recovery.user.id}`;
    const recoveryCb = await callback(currentApp, recoveryStart.state);
    expect(recoveryCb.status).toBe(400);
    expect(recoveryCb.headers.location).toBeUndefined();
    expect(fixture.requests()).toHaveLength(0);
    const recoveryStatus = await request(currentApp.getHttpServer())
      .get('/api/me/minecraft-account')
      .set('Cookie', recovery.session.cookie);
    expect([401, 403]).toContain(recoveryStatus.status);

    // Delete user: attempt cascades and callback is invalid.
    const deleted = await scenario();
    const deletedStart = await startAttempt(currentApp, deleted.session);
    await ownerSql`DELETE FROM users WHERE id = ${deleted.user.id}`;
    expect(await attemptRowFor(deleted.user.id)).toBeNull();
    const deletedCb = await callback(currentApp, deletedStart.state);
    expect(deletedCb.status).toBe(400);
    expect(deletedCb.headers.location).toBeUndefined();
    expect(fixture.requests()).toHaveLength(0);

    // Expired attempt before callback.
    const expired = await scenario();
    const expiredStart = await startAttempt(currentApp, expired.session);
    await ownerSql`
      UPDATE minecraft_link_attempts
         SET created_at = now() - interval '11 minutes',
             expires_at = now() - interval '1 minute',
             access_expires_at = now() + interval '5 minutes',
             refresh_expires_at = now() + interval '1 hour'
       WHERE user_id = ${expired.user.id}
    `;
    const expiredCb = await callback(currentApp, expiredStart.state);
    expect(expiredCb.status).toBe(400);
    expect(expiredCb.headers.location).toBeUndefined();
    expect(fixture.requests()).toHaveLength(0);

    // Boot epoch mismatch.
    const rebooted = await scenario();
    const rebootedStart = await startAttempt(currentApp, rebooted.session);
    await ownerSql`
      UPDATE minecraft_link_attempts
         SET boot_epoch = ${(bootEpoch + 1n).toString()}::bigint
       WHERE user_id = ${rebooted.user.id}
    `;
    const rebootedCb = await callback(currentApp, rebootedStart.state);
    expect(rebootedCb.status).toBe(400);
    expect(rebootedCb.headers.location).toBeUndefined();
    expect(fixture.requests()).toHaveLength(0);

    // Expired PROVED attempt: preview and confirm are 404.
    const provedExpired = await scenario();
    const proved = await proveProfile(currentApp, provedExpired.session);
    await ownerSql`
      UPDATE minecraft_link_attempts
         SET created_at = now() - interval '11 minutes',
             expires_at = now() - interval '1 minute',
             verified_at = now() - interval '1 minute',
             access_expires_at = now() + interval '5 minutes',
             refresh_expires_at = now() + interval '1 hour'
       WHERE user_id = ${provedExpired.user.id}
    `;
    const expiredPreview = await preview(currentApp, provedExpired.session, {
      receipt: proved.receipt,
    });
    expect(expiredPreview.status).toBe(404);
    const expiredConfirm = await confirm(currentApp, provedExpired.session, {
      attemptId: proved.attemptId,
      receipt: proved.receipt,
      proof: { kind: 'password', password: SENTINEL_PASSWORD },
    });
    expect(expiredConfirm.status).toBe(404);

    // Ban during the provider chain: final recheck rejects without a receipt.
    fixture.reset();
    const banMid = await scenario();
    const banProfile = randomProfile();
    fixture.setProfile({ id: banProfile.id, name: banProfile.name });
    const banStart = await startAttempt(currentApp, banMid.session);
    let releaseBan: () => void = () => {};
    const banGate = new Promise<void>((resolve) => {
      releaseBan = resolve;
    });
    let banTokenRequests = 0;
    fixture.setHandler(async (requestEntry) => {
      if (requestEntry.path === '/consumers/oauth2/v2.0/token') {
        banTokenRequests += 1;
        await banGate;
      }
      return null;
    });
    const banCbPromise = callback(currentApp, banStart.state);
    await waitFor(() => banTokenRequests === 1);
    await ownerSql`UPDATE users SET status = 'BANNED' WHERE id = ${banMid.user.id}`;
    releaseBan();
    const banMidCb = await banCbPromise;
    expect(banMidCb.status).toBe(400);
    expect(banMidCb.headers.location).toBeUndefined();
    expect(await attemptRowFor(banMid.user.id)).toMatchObject({ state: 'EXCHANGING' });
    expect(
      await ownerSql`SELECT 1 FROM minecraft_account_links WHERE user_id = ${banMid.user.id}`,
    ).toHaveLength(0);
    fixture.setHandler(null);

    // Refresh rotation during chain: attempt cascades away; callback does not redirect.
    fixture.reset();
    const rotateMid = await scenario();
    const rotateProfile = randomProfile();
    fixture.setProfile({ id: rotateProfile.id, name: rotateProfile.name });
    const rotateStart = await startAttempt(currentApp, rotateMid.session);
    let releaseRotate: () => void = () => {};
    const rotateGate = new Promise<void>((resolve) => {
      releaseRotate = resolve;
    });
    let rotateTokenRequests = 0;
    fixture.setHandler(async (requestEntry) => {
      if (requestEntry.path === '/consumers/oauth2/v2.0/token') {
        rotateTokenRequests += 1;
        await rotateGate;
      }
      return null;
    });
    const rotateCbPromise = callback(currentApp, rotateStart.state);
    await waitFor(() => rotateTokenRequests === 1);
    await ownerSql`DELETE FROM refresh_tokens WHERE id = ${rotateMid.session.refreshRowId}`;
    releaseRotate();
    const rotateMidCb = await rotateCbPromise;
    expect(rotateMidCb.status).toBe(400);
    expect(rotateMidCb.headers.location).toBeUndefined();
    expect(await attemptRowFor(rotateMid.user.id)).toBeNull();
    expect(fixture.requests()).toHaveLength(5);
    fixture.setHandler(null);
  });

  it('maps provider refusals, eligibility, transient errors, malformed responses and timeouts without retries', async () => {
    // Provider error callback (no exchange).
    {
      const user = await createUser({});
      const session = await issueSession(currentApp, user);
      const started = await startAttempt(currentApp, session);
      const cb = await callbackWithError(currentApp, started.state, 'access_denied');
      const receipt = receiptFromCallback(cb);
      expect(fixture.requests()).toHaveLength(0);
      const previewRes = await preview(currentApp, session, { receipt });
      expect(previewRes.status).toBe(422);
      expect(previewRes.body.error).toBe('MinecraftConsentNotGranted');
      const attempts = await auditRowsFor(user.id);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({
        action: 'user.minecraft_link.attempt',
        outcome: 'FAILURE',
        metadata: { provider: 'microsoft_java', reason: 'CONSENT_DENIED' },
      });
    }

    // Token consent denial: exactly one token request, no retry.
    {
      fixture.setHandler((entry) =>
        entry.path === '/consumers/oauth2/v2.0/token'
          ? {
              status: 400,
              body: JSON.stringify({ error: 'access_denied' }),
            }
          : null,
      );
      const user = await createUser({});
      const session = await issueSession(currentApp, user);
      const started = await startAttempt(currentApp, session);
      const receipt = receiptFromCallback(await callback(currentApp, started.state));
      expect(fixture.requests()).toHaveLength(1);
      const previewRes = await preview(currentApp, session, { receipt });
      expect(previewRes.status).toBe(422);
      expect(previewRes.body.error).toBe('MinecraftConsentNotGranted');
    }

    // Token 500 -> 503, one request.
    {
      fixture.reset();
      fixture.setHandler((entry) =>
        entry.path === '/consumers/oauth2/v2.0/token' ? { status: 500, body: '{}' } : null,
      );
      const user = await createUser({});
      const session = await issueSession(currentApp, user);
      const started = await startAttempt(currentApp, session);
      const receipt = receiptFromCallback(await callback(currentApp, started.state));
      expect(fixture.requests()).toHaveLength(1);
      const previewRes = await preview(currentApp, session, { receipt });
      expect(previewRes.status).toBe(503);
      expect(previewRes.body.error).toBe('MinecraftLinkUnavailable');
    }

    // XSTS eligibility error -> 422 ProfileUnavailable after three hops.
    {
      fixture.reset();
      fixture.setHandler((entry) =>
        entry.path === '/xsts/authorize'
          ? { status: 401, body: JSON.stringify({ XErr: 2148916233 }) }
          : null,
      );
      const user = await createUser({});
      const session = await issueSession(currentApp, user);
      const started = await startAttempt(currentApp, session);
      const receipt = receiptFromCallback(await callback(currentApp, started.state));
      expect(fixture.requests()).toHaveLength(3);
      const previewRes = await preview(currentApp, session, { receipt });
      expect(previewRes.status).toBe(422);
      expect(previewRes.body.error).toBe('MinecraftProfileUnavailable');
    }

    // Missing Java profile 404 -> 422 ProfileUnavailable after five hops.
    {
      fixture.reset();
      fixture.setHandler((entry) =>
        entry.path === '/minecraft/profile'
          ? { status: 404, body: JSON.stringify({ error: 'NOT_FOUND' }) }
          : null,
      );
      const user = await createUser({});
      const session = await issueSession(currentApp, user);
      const started = await startAttempt(currentApp, session);
      const receipt = receiptFromCallback(await callback(currentApp, started.state));
      expect(fixture.requests()).toHaveLength(5);
      const previewRes = await preview(currentApp, session, { receipt });
      expect(previewRes.status).toBe(422);
      expect(previewRes.body.error).toBe('MinecraftProfileUnavailable');
    }

    // Malformed JSON, redirect and oversize responses fail closed without token leakage.
    const badResponses: ProviderFixtureResponse[] = [
      { status: 200, headers: { 'Content-Type': 'application/json' }, body: '{"broken"' },
      { status: 200, headers: { 'Content-Type': 'text/html' }, body: '<html>login</html>' },
      { status: 302, headers: { Location: 'https://evil.example/steal' }, body: '' },
      { status: 200, body: JSON.stringify({ pad: 'x'.repeat(70 * 1024) }) },
    ];
    for (const badResponse of badResponses) {
      fixture.reset();
      fixture.setHandler((entry) =>
        entry.path === '/consumers/oauth2/v2.0/token' ? badResponse : null,
      );
      const user = await createUser({});
      const session = await issueSession(currentApp, user);
      const started = await startAttempt(currentApp, session);
      const cb = await callback(currentApp, started.state);
      const receipt = receiptFromCallback(cb);
      expect(fixture.requests()).toHaveLength(1);
      const previewRes = await preview(currentApp, session, { receipt });
      expect(previewRes.status).toBe(503);
      expect(previewRes.body.error).toBe('MinecraftLinkUnavailable');
      expect(JSON.stringify(previewRes.body)).not.toContain('evil.example');
    }

    // Timeout: per-hop <=3s, no retry, new interactive attempt after timeout.
    fixture.reset();
    fixture.setHandler((entry) =>
      entry.path === '/consumers/oauth2/v2.0/token' ? { silent: true } : null,
    );
    const timeoutUser = await createUser({});
    const timeoutSession = await issueSession(currentApp, timeoutUser);
    const timeoutStart = await startAttempt(currentApp, timeoutSession);
    const startedAt = Date.now();
    const timeoutCb = await callback(currentApp, timeoutStart.state);
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(2500);
    expect(elapsed).toBeLessThan(8000);
    const timeoutReceipt = receiptFromCallback(timeoutCb);
    expect(fixture.requests()).toHaveLength(1);
    const timeoutPreview = await preview(currentApp, timeoutSession, { receipt: timeoutReceipt });
    expect(timeoutPreview.status).toBe(503);
    expect(timeoutPreview.body.error).toBe('MinecraftLinkUnavailable');
    const timeoutAttempts = await auditRowsFor(timeoutUser.id);
    expect(timeoutAttempts).toHaveLength(1);
    expect(timeoutAttempts[0]).toMatchObject({
      action: 'user.minecraft_link.attempt',
      outcome: 'FAILURE',
      metadata: { provider: 'microsoft_java', reason: 'PROVIDER_TIMEOUT' },
    });
    fixture.setHandler(null);
    // Old code/state cannot be replayed; a fresh interactive start works.
    const replayOld = await callback(currentApp, timeoutStart.state);
    expect(replayOld.status).toBe(400);
    const freshStart = await startAttempt(currentApp, timeoutSession);
    expect(freshStart.attemptId).not.toBe(timeoutStart.attemptId);
    const freshCb = await callback(currentApp, freshStart.state);
    receiptFromCallback(freshCb);
  });

  it('supports passwordless Google confirm step-up with fresh nonce binding and consumption', async () => {
    const googleSub = `google-${crypto.randomUUID()}`;
    const user = await createUser({ passwordHash: null, googleId: googleSub });
    const session = await issueSession(currentApp, user);
    const proof = await proveProfile(currentApp, session);

    const badChallenge = await request(currentApp.getHttpServer())
      .post('/api/me/minecraft-account/step-up/google/challenge')
      .set('Cookie', session.cookie)
      .send({
        action: 'confirm',
        attemptId: crypto.randomUUID(),
        receipt: proof.receipt,
      });
    expect(badChallenge.status).toBe(404);
    expect(
      await ownerSql`SELECT 1 FROM minecraft_link_stepups WHERE user_id = ${user.id}`,
    ).toHaveLength(0);

    const challenge = await request(currentApp.getHttpServer())
      .post('/api/me/minecraft-account/step-up/google/challenge')
      .set('Cookie', session.cookie)
      .send({
        action: 'confirm',
        attemptId: proof.attemptId,
        receipt: proof.receipt,
      });
    expect(challenge.status).toBe(201);
    const nonce = challenge.body.nonce as string;
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    const [stepupRow] = await ownerSql<
      { nonce_digest: string; action: string; attempt_id: string; link_id: string | null }[]
    >`
      SELECT nonce_digest, action, attempt_id, link_id
        FROM minecraft_link_stepups WHERE user_id = ${user.id}
    `;
    expect(stepupRow).toMatchObject({
      action: 'confirm',
      attempt_id: proof.attemptId,
      link_id: null,
    });
    expect(stepupRow?.nonce_digest).toBe(sha256Hex(nonce));

    const secondChallenge = await request(currentApp.getHttpServer())
      .post('/api/me/minecraft-account/step-up/google/challenge')
      .set('Cookie', session.cookie)
      .send({
        action: 'confirm',
        attemptId: proof.attemptId,
        receipt: proof.receipt,
      });
    expect(secondChallenge.status).toBe(201);
    const replacementNonce = secondChallenge.body.nonce as string;
    expect(replacementNonce).not.toBe(nonce);

    const registerCredential = (token: string, payloadNonce: string, sub: string): string => {
      google.register(token, {
        iss: 'https://accounts.google.com',
        sub,
        email: 'google-owner@example.test',
        email_verified: true,
        nonce: payloadNonce,
        iat: nowSec(),
        exp: nowSec() + 300,
      });
      return token;
    };
    const wrongSubjectConfirm = await confirm(currentApp, session, {
      attemptId: proof.attemptId,
      receipt: proof.receipt,
      proof: {
        kind: 'google',
        credential: registerCredential(
          `${SENTINEL_GOOGLE_CREDENTIAL}-sub`,
          replacementNonce,
          `other-${googleSub}`,
        ),
      },
    });
    expect(wrongSubjectConfirm.status).toBe(403);

    const successCredential = registerCredential(
      `${SENTINEL_GOOGLE_CREDENTIAL}-success`,
      replacementNonce,
      googleSub,
    );
    const success = await confirm(
      currentApp,
      session,
      {
        attemptId: proof.attemptId,
        receipt: proof.receipt,
        proof: { kind: 'google', credential: successCredential },
      },
      { requestId: 'item12b-google-confirm' },
    );
    expect(success.status).toBe(200);
    expect(success.body.link).toMatchObject({
      uuid: proof.profile.uuid,
      name: proof.profile.name,
    });
    expect(
      await ownerSql`SELECT 1 FROM minecraft_link_stepups WHERE user_id = ${user.id}`,
    ).toHaveLength(0);
    expect(await attemptRowFor(user.id)).toBeNull();
    const audits = await auditRowsFor(user.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'user.minecraft_link.link',
      request_id: 'item12b-google-confirm',
      metadata: { provider: 'microsoft_java', from: 'UNLINKED', to: 'LINKED', changeKind: 'link' },
    });
    const evidence = JSON.stringify({ audits, events: await eventRowsFor(user.id) });
    expect(evidence).not.toContain(SENTINEL_GOOGLE_CREDENTIAL);
    expect(evidence).not.toContain(googleSub);
  });

  it('rejects expired attempts and expired Google step-up nonces (10-minute / 2-minute TTL)', async () => {
    const googleSub = `google-${crypto.randomUUID()}`;
    const user = await createUser({ passwordHash: null, googleId: googleSub });
    const session = await issueSession(currentApp, user);

    // Start TTL is 10 minutes (600 s), bounded by session expiry.
    const pending = await startAttempt(currentApp, session);
    const pendingTtlMs = new Date(pending.expiresAt).getTime() - Date.now();
    expect(pendingTtlMs).toBeGreaterThan(585_000);
    expect(pendingTtlMs).toBeLessThanOrEqual(600_000);

    // Expire the AWAITING_PROVIDER attempt: callback is rejected, no exchange, no receipt.
    await ownerSql`
      UPDATE minecraft_link_attempts
         SET created_at = now() - interval '20 minutes',
             expires_at = now() - interval '10 minutes',
             access_expires_at = now() - interval '9 minutes',
             refresh_expires_at = now() - interval '8 minutes'
       WHERE user_id = ${user.id}
    `;
    fixture.reset();
    const expiredCallback = await callback(currentApp, pending.state);
    expect(expiredCallback.status).toBe(400);
    expect(expiredCallback.headers.location).toBeUndefined();
    expect(expiredCallback.headers['set-cookie']).toBeUndefined();
    const pendingRow = await attemptRowFor(user.id);
    expect(pendingRow?.state).toBe('AWAITING_PROVIDER');
    expect(await auditRowsFor(user.id)).toHaveLength(0);
    expect(await eventRowsFor(user.id)).toHaveLength(0);

    // Expire a PROVED attempt: preview, confirm and Google confirm challenge reject it.
    const proof = await proveProfile(currentApp, session);
    const challengeBeforeExpiry = await request(currentApp.getHttpServer())
      .post('/api/me/minecraft-account/step-up/google/challenge')
      .set('Cookie', session.cookie)
      .send({ action: 'confirm', attemptId: proof.attemptId, receipt: proof.receipt });
    expect(challengeBeforeExpiry.status).toBe(201);
    const nonce = challengeBeforeExpiry.body.nonce as string;
    const challengeTtlMs =
      new Date(challengeBeforeExpiry.body.expiresAt as string).getTime() - Date.now();
    expect(challengeTtlMs).toBeGreaterThan(110_000);
    expect(challengeTtlMs).toBeLessThanOrEqual(120_000);
    const [stepupRow] = await ownerSql<{ expires_at: Date; created_at: Date }[]>`
      SELECT expires_at, created_at FROM minecraft_link_stepups WHERE user_id = ${user.id}
    `;
    expect(stepupRow).toBeDefined();
    expect(Math.abs((stepupRow?.expires_at.getTime() ?? 0) - Date.now() - 120_000)).toBeLessThan(
      5_000,
    );

    // Valid Google credential but expired step-up nonce: 403 before any proof consumption.
    google.register(`${SENTINEL_GOOGLE_CREDENTIAL}-expired`, {
      iss: 'https://accounts.google.com',
      sub: googleSub,
      email: 'google-owner@example.test',
      email_verified: true,
      nonce,
      iat: nowSec(),
      exp: nowSec() + 300,
    });
    await ownerSql`
      UPDATE minecraft_link_stepups
         SET created_at = now() - interval '5 minutes',
             expires_at = now() - interval '1 minute'
       WHERE user_id = ${user.id}
    `;
    const expiredStepup = await confirm(currentApp, session, {
      attemptId: proof.attemptId,
      receipt: proof.receipt,
      proof: { kind: 'google', credential: `${SENTINEL_GOOGLE_CREDENTIAL}-expired` },
    });
    expect(expiredStepup.status).toBe(403);
    expect(expiredStepup.body.error).toBe('MinecraftStepUpRequired');
    expect(
      await ownerSql`SELECT 1 FROM minecraft_account_links WHERE user_id = ${user.id}`,
    ).toHaveLength(0);
    expect(await auditRowsFor(user.id)).toHaveLength(0);

    await ownerSql`
      UPDATE minecraft_link_attempts
         SET created_at = now() - interval '20 minutes',
             expires_at = now() - interval '10 minutes'
       WHERE user_id = ${user.id}
    `;
    const expiredPreview = await preview(currentApp, session, { receipt: proof.receipt });
    expect(expiredPreview.status).toBe(404);
    expect(expiredPreview.body.error).toBe('MinecraftLinkAttemptNotFound');
    const expiredConfirm = await confirm(currentApp, session, {
      attemptId: proof.attemptId,
      receipt: proof.receipt,
      proof: { kind: 'google', credential: `${SENTINEL_GOOGLE_CREDENTIAL}-expired` },
    });
    expect(expiredConfirm.status).toBe(404);
    expect(expiredConfirm.body.error).toBe('MinecraftLinkAttemptNotFound');
    const expiredChallenge = await request(currentApp.getHttpServer())
      .post('/api/me/minecraft-account/step-up/google/challenge')
      .set('Cookie', session.cookie)
      .send({ action: 'confirm', attemptId: proof.attemptId, receipt: proof.receipt });
    expect(expiredChallenge.status).toBe(404);
    expect(expiredChallenge.body.error).toBe('MinecraftLinkAttemptNotFound');
    expect(
      await ownerSql`SELECT 1 FROM minecraft_account_links WHERE user_id = ${user.id}`,
    ).toHaveLength(0);
  });

  it('rolls back confirm on audit or event failure and maps lost transaction ack to 503', async () => {
    const auditUser = await createUser({});
    const auditSession = await issueSession(currentApp, auditUser);
    const auditProof = await proveProfile(currentApp, auditSession);
    await ownerSql.unsafe(`
      CREATE OR REPLACE FUNCTION public.item12b_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action = 'user.minecraft_link.link' THEN RAISE EXCEPTION 'audit unavailable'; END IF; RETURN NEW; END $$
    `);
    await ownerSql.unsafe(
      'CREATE TRIGGER item12b_fail_audit BEFORE INSERT ON public.audit_log FOR EACH ROW EXECUTE FUNCTION public.item12b_fail_audit()',
    );
    try {
      const failed = await confirm(currentApp, auditSession, {
        attemptId: auditProof.attemptId,
        receipt: auditProof.receipt,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(failed.status).toBe(503);
      expect(failed.body.error).toBe('MinecraftLinkUnavailable');
      expect(
        await ownerSql`SELECT 1 FROM minecraft_account_links WHERE user_id = ${auditUser.id}`,
      ).toHaveLength(0);
      expect(await attemptRowFor(auditUser.id)).toMatchObject({ state: 'PROVED' });
      expect(await auditRowsFor(auditUser.id)).toHaveLength(0);
      expect(await eventRowsFor(auditUser.id)).toHaveLength(0);
    } finally {
      await ownerSql.unsafe('DROP TRIGGER IF EXISTS item12b_fail_audit ON public.audit_log');
      await ownerSql.unsafe('DROP FUNCTION IF EXISTS public.item12b_fail_audit()');
    }
    const afterFix = await confirm(currentApp, auditSession, {
      attemptId: auditProof.attemptId,
      receipt: auditProof.receipt,
      proof: { kind: 'password', password: SENTINEL_PASSWORD },
    });
    expect(afterFix.status).toBe(200);

    const eventUser = await createUser({});
    const eventSession = await issueSession(currentApp, eventUser);
    const eventProof = await proveProfile(currentApp, eventSession);
    await ownerSql.unsafe(`
      CREATE OR REPLACE FUNCTION public.item12b_fail_event() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.type = 'user.minecraft_link.changed' THEN RAISE EXCEPTION 'events unavailable'; END IF; RETURN NEW; END $$
    `);
    await ownerSql.unsafe(
      'CREATE TRIGGER item12b_fail_event BEFORE INSERT ON public.system_events FOR EACH ROW EXECUTE FUNCTION public.item12b_fail_event()',
    );
    try {
      const failed = await confirm(currentApp, eventSession, {
        attemptId: eventProof.attemptId,
        receipt: eventProof.receipt,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(failed.status).toBe(503);
      expect(failed.body.error).toBe('MinecraftLinkUnavailable');
      expect(
        await ownerSql`SELECT 1 FROM minecraft_account_links WHERE user_id = ${eventUser.id}`,
      ).toHaveLength(0);
      expect(await attemptRowFor(eventUser.id)).toMatchObject({ state: 'PROVED' });
      expect(await auditRowsFor(eventUser.id)).toHaveLength(0);
      expect(await eventRowsFor(eventUser.id)).toHaveLength(0);
    } finally {
      await ownerSql.unsafe('DROP TRIGGER IF EXISTS item12b_fail_event ON public.system_events');
      await ownerSql.unsafe('DROP FUNCTION IF EXISTS public.item12b_fail_event()');
    }
    const eventAfterFix = await confirm(currentApp, eventSession, {
      attemptId: eventProof.attemptId,
      receipt: eventProof.receipt,
      proof: { kind: 'password', password: SENTINEL_PASSWORD },
    });
    expect(eventAfterFix.status).toBe(200);

    // Lost transaction ack: commit succeeded in PG but the app sees an error -> 503, link committed.
    const realDb = drizzle(appSql, { schema }) as DrizzleDB;
    let armed = false;
    const wrappedDb = new Proxy(realDb, {
      get(target, property, receiver) {
        if (property === 'transaction') {
          return async (...args: unknown[]) => {
            const transaction = (
              target as unknown as { transaction: (...a: unknown[]) => Promise<unknown> }
            ).transaction;
            const result = await transaction.apply(target, args);
            if (armed) {
              armed = false;
              const error = Object.assign(new Error('lost transaction ack'), { code: '08006' });
              throw error;
            }
            return result;
          };
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    }) as DrizzleDB;
    const lostApp = await buildApp(providerOnBoot, { db: wrappedDb });
    try {
      const lostUser = await createUser({});
      const lostSession = await issueSession(lostApp, lostUser);
      const lostProof = await proveProfile(lostApp, lostSession);
      // The next transaction is the confirm commit; the proxy reports a lost ack.
      armed = true;
      const lost = await confirm(lostApp, lostSession, {
        attemptId: lostProof.attemptId,
        receipt: lostProof.receipt,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
      expect(lost.status).toBe(503);
      expect(lost.body.error).toBe('MinecraftLinkUnavailable');
      const [link] = await ownerSql<{ link_id: string }[]>`
        SELECT link_id FROM minecraft_account_links WHERE user_id = ${lostUser.id}
      `;
      expect(link).toBeDefined();
      expect(await attemptRowFor(lostUser.id)).toBeNull();
      const lostStatus = await request(lostApp.getHttpServer())
        .get('/api/me/minecraft-account')
        .set('Cookie', lostSession.cookie);
      expect(lostStatus.status).toBe(200);
      expect(lostStatus.body.link?.linkId).toBe(link?.link_id);
      expect(
        (await auditRowsFor(lostUser.id)).filter(
          (row) => row.action === 'user.minecraft_link.link',
        ),
      ).toHaveLength(1);
    } finally {
      await lostApp.close();
    }
  });

  it('enforces TOTP presence and validation/caps on confirm/preview/start', async () => {
    const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    const encryptedSecret = encrypt(secret, ENCRYPTION_KEY);
    const user = await createUser({
      totpEnabled: true,
      totpSecret: encryptedSecret,
    });
    const session = await issueSession(currentApp, user);
    const proof = await proveProfile(currentApp, session);
    const otplib = require('otplib') as { generateSync: (opts: { secret: string }) => string };
    const token = otplib.generateSync({ secret });
    const absentTotp = await confirm(currentApp, session, {
      attemptId: proof.attemptId,
      receipt: proof.receipt,
      proof: { kind: 'password', password: SENTINEL_PASSWORD },
    });
    expect(absentTotp.status).toBe(400);
    expect(absentTotp.body.error).toBe('ValidationError');
    const wrongTotp = await confirm(currentApp, session, {
      attemptId: proof.attemptId,
      receipt: proof.receipt,
      proof: { kind: 'password', password: SENTINEL_PASSWORD, totp: '000000' },
    });
    expect(wrongTotp.status).toBe(403);
    const okTotp = await confirm(currentApp, session, {
      attemptId: proof.attemptId,
      receipt: proof.receipt,
      proof: { kind: 'password', password: SENTINEL_PASSWORD, totp: token },
    });
    expect(okTotp.status).toBe(200);

    const plainUser = await createUser({});
    const plainSession = await issueSession(currentApp, plainUser);
    const plainProof = await proveProfile(currentApp, plainSession);
    const unexpectedTotp = await confirm(currentApp, plainSession, {
      attemptId: plainProof.attemptId,
      receipt: plainProof.receipt,
      proof: { kind: 'password', password: SENTINEL_PASSWORD, totp: '123456' },
    });
    expect(unexpectedTotp.status).toBe(400);

    const startExtra = await request(currentApp.getHttpServer())
      .post('/api/me/minecraft-account/start')
      .set('Cookie', plainSession.cookie)
      .set('Origin', ORIGIN)
      .send({ extra: true });
    expect(startExtra.status).toBe(400);
    const previewExtra = await preview(currentApp, plainSession, {
      receipt: plainProof.receipt,
      extra: true,
    });
    expect(previewExtra.status).toBe(400);
    const oversized = await request(currentApp.getHttpServer())
      .post('/api/me/minecraft-account/preview')
      .set('Cookie', plainSession.cookie)
      .set('Origin', ORIGIN)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ receipt: 'x', pad: 'y'.repeat(17 * 1024) }));
    expect(oversized.status).toBe(400);
    expect(oversized.headers['access-control-allow-origin']).toBe(ORIGIN);
    const wrongOrigin = await request(currentApp.getHttpServer())
      .post('/api/me/minecraft-account/preview')
      .set('Cookie', plainSession.cookie)
      .set('Origin', 'https://evil.example')
      .send({ receipt: plainProof.receipt });
    expect(wrongOrigin.status).toBe(403);
    expect(wrongOrigin.headers['access-control-allow-origin']).toBeUndefined();
    const browserNoOrigin = await request(currentApp.getHttpServer())
      .post('/api/me/minecraft-account/preview')
      .set('Cookie', plainSession.cookie)
      .set('Sec-Fetch-Mode', 'cors')
      .send({ receipt: plainProof.receipt });
    expect(browserNoOrigin.status).toBe(403);
    const cliOriginless = await request(currentApp.getHttpServer())
      .post('/api/me/minecraft-account/preview')
      .set('Cookie', plainSession.cookie)
      .send({ receipt: plainProof.receipt });
    expect(cliOriginless.status).toBe(200);
    const badReceiptCallback = await request(currentApp.getHttpServer()).get(
      `/api/me/minecraft-account/callback?state=unknown&code=x&code=y`,
    );
    expect(badReceiptCallback.status).toBe(400);
    expect(badReceiptCallback.body.error).toBe('MinecraftCallbackInvalid');
    expectNoStoreHeaders(badReceiptCallback);
    expect(badReceiptCallback.headers['access-control-allow-origin']).toBeUndefined();
    expect(providerConfig.callbackUri).toBe(CALLBACK_URI);
  });
});
