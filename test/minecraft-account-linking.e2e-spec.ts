/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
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
  MINECRAFT_ACCOUNT_LINKING_BOOT_EPOCH,
  type MinecraftAccountLinkingBootSnapshot,
} from '../src/minecraft-account-linking/minecraft-account-linking.config';
import { minecraftAccountLinkingIngress } from '../src/minecraft-account-linking/minecraft-account-linking.ingress';
import { MinecraftAccountLinkingMaintenance } from '../src/minecraft-account-linking/minecraft-account-linking.maintenance';
import { MinecraftAccountLinkingModule } from '../src/minecraft-account-linking/minecraft-account-linking.module';
import { setupSwagger } from '../src/swagger';
import { SystemEventsModule } from '../src/system-events/system-events.module';
import { assertSafeTestDatabase } from './test-database';

jest.setTimeout(120_000);

const ORIGIN = 'https://panel.example.com';
const GOOGLE_CLIENT_ID = 'item12-google-client.apps.googleusercontent.com';
const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const JWT_SECRET = 'item12-jwt-secret-0123456789abcdef-0123456789';
const REAL_MIGRATIONS = path.resolve(process.cwd(), 'drizzle');
const SENTINEL_PASSWORD = 'Item12-Password-Sentinel-42!';
const SENTINEL_GOOGLE_CREDENTIAL = 'item12-google-credential-sentinel';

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
  reset: () => void;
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
    reset: () => {
      callCount = 0;
      payloads.clear();
    },
    register: (token, payload) => {
      payloads.set(token, payload);
    },
    failNext: () => {
      fail = true;
    },
  };
};

const bootSnapshot = (
  enabled: boolean,
  providerEnabled = false,
): MinecraftAccountLinkingBootSnapshot =>
  Object.freeze({
    enabled,
    providerEnabled,
    providerRequested: providerEnabled,
    provider: null,
    warnings: Object.freeze([]),
  });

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

describe('Minecraft account linking Gate A (PostgreSQL 16 e2e)', () => {
  let adminSql: postgres.Sql;
  let ownerSql: postgres.Sql;
  let appSql: postgres.Sql;
  let ownerUrl: string;
  let appUrl: string;
  let featureDatabaseName: string;
  let createdDatabases: string[];
  let createdRoles: string[];
  let app: INestApplication;
  let jwtService: JwtService;
  let bootEpoch: bigint;
  const google = createGoogleVerifierDouble();
  const originalEnv: Record<string, string | undefined> = {};
  const nowSec = (): number => Math.floor(Date.now() / 1000);

  const withConnection = async <T>(
    url: string,
    fn: (sqlClient: postgres.Sql) => Promise<T>,
  ): Promise<T> => {
    const client = postgres(url, { max: 1 });
    try {
      return await fn(client);
    } finally {
      await client.end({ timeout: 5 });
    }
  };

  const makeRoleUrl = (role: string, password: string, database: string): string => {
    const base = new URL(process.env.TEST_DATABASE_URL ?? '');
    const port = base.port || '5432';
    return `${base.protocol}//${role}:${password}@${base.hostname}:${port}/${database}`;
  };

  const makeDatabaseUrl = (database: string): string => {
    const base = new URL(process.env.TEST_DATABASE_URL ?? '');
    const port = base.port || '5432';
    return `${base.protocol}//${base.username}:${base.password}@${base.hostname}:${port}/${database}`;
  };

  const createBlankDatabase = async (label: string): Promise<string> => {
    const name = `item12_${label}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    await adminSql.unsafe(`CREATE DATABASE "${name}"`);
    createdDatabases.push(name);
    return name;
  };

  const buildApp = async (
    boot: MinecraftAccountLinkingBootSnapshot,
    options: {
      readonly db?: DrizzleDB;
      readonly googleVerifier?: GoogleIdTokenVerifier;
    } = {},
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
      .useValue(options.googleVerifier ?? google.verifier)
      .compile();
    const nestApp = moduleFixture.createNestApplication();
    nestApp.getHttpAdapter().getInstance().set('trust proxy', 1);
    let sourceCounter = 0;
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
  }): Promise<FeatureUserRow> => {
    const id = crypto.randomUUID();
    const suffix = crypto.randomBytes(4).toString('hex');
    const email = overrides.email ?? `item12-${suffix}@example.test`;
    const username = overrides.username ?? `item12_${suffix}`;
    const [row] = await ownerSql<FeatureUserRow[]>`
      INSERT INTO users (id, email, username, password_hash, google_id, totp_enabled, totp_secret, status, must_change_password, minecraft_uuid)
      VALUES (
        ${id}, ${email}, ${username}, ${overrides.passwordHash ?? null}, ${overrides.googleId ?? null},
        ${overrides.totpEnabled ?? false}, ${overrides.totpSecret ?? null},
        ${overrides.status ?? 'ACTIVE'}, ${overrides.mustChangePassword ?? false},
        ${overrides.minecraftUuid ?? null}
      )
      RETURNING id, email, username, role, status, password_hash AS "passwordHash",
                google_id AS "googleId", totp_enabled AS "totpEnabled",
                totp_secret AS "totpSecret", must_change_password AS "mustChangePassword"
    `;
    if (row === undefined) throw new Error('user insert failed');
    return row;
  };

  const issueSession = async (user: FeatureUserRow): Promise<SessionTokens> => {
    const jti = crypto.randomBytes(32).toString('base64url');
    const accessToken = await jwtService.signAsync(
      { sub: user.id, type: 'access', username: user.username, role: user.role },
      { expiresIn: '15m' },
    );
    const refreshToken = await jwtService.signAsync(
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

  beforeAll(async () => {
    for (const key of [
      'JWT_SECRET',
      'JWT_EXPIRES_IN',
      'JWT_REFRESH_EXPIRES_IN',
      'ENCRYPTION_KEY',
      'GOOGLE_CLIENT_ID',
      'MINECRAFT_ACCOUNT_LINKING_ENABLED',
      'MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED',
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

    const databaseUrl = assertSafeTestDatabase();
    adminSql = postgres(databaseUrl, { max: 1 });
    await adminSql`SELECT 1`;
    createdDatabases = [];
    createdRoles = [];
    featureDatabaseName = await createBlankDatabase('app');
    const ownerRole = `item12_owner_${crypto.randomBytes(4).toString('hex')}`;
    const appRole = `item12_app_${crypto.randomBytes(4).toString('hex')}`;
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
    app = await buildApp(bootSnapshot(true, false));
    jwtService = app.get(JwtService);
    bootEpoch = app.get<bigint>(MINECRAFT_ACCOUNT_LINKING_BOOT_EPOCH);
  });

  afterAll(async () => {
    try {
      if (app !== undefined) await app.close();
    } finally {
      if (ownerSql !== undefined) await ownerSql.end({ timeout: 5 });
      if (appSql !== undefined) await appSql.end({ timeout: 5 });
      if (adminSql !== undefined) {
        for (const name of createdDatabases ?? []) {
          await adminSql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
        }
        for (const role of createdRoles ?? []) {
          try {
            await adminSql.unsafe(`DROP ROLE IF EXISTS "${role.replaceAll('"', '""')}"`);
          } catch {
            // role may still own objects if a cleanup failed; best effort only
          }
        }
        await adminSql.end({ timeout: 5 });
      }
      for (const key of Object.keys(originalEnv)) {
        const value = originalEnv[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  describe('migrations, constraints and runtime grants', () => {
    it('creates the additive 0035 schema with checks, indexes and restricted runtime grants', async () => {
      const tables = await ownerSql<{ table_name: string }[]>`
        SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public'
           AND table_name IN ('minecraft_account_links', 'minecraft_link_attempts', 'minecraft_link_stepups')
         ORDER BY table_name
      `;
      expect(tables.map((row) => row.table_name)).toEqual([
        'minecraft_account_links',
        'minecraft_link_attempts',
        'minecraft_link_stepups',
      ]);
      const legacyIndex = await ownerSql<{ indexname: string }[]>`
        SELECT indexname FROM pg_indexes
         WHERE schemaname = 'public' AND indexname = 'users_minecraft_uuid_normalized_idx'
      `;
      expect(legacyIndex).toHaveLength(1);
      const triggers = await ownerSql<{ relname: string }[]>`
        SELECT c.relname FROM pg_trigger t
          JOIN pg_class c ON c.oid = t.tgrelid
          JOIN pg_proc p ON p.oid = t.tgfoid
         WHERE NOT t.tgisinternal AND p.proname = 'minepanel_append_only_guard'
      `;
      expect(triggers.map((row) => row.relname)).toEqual(
        expect.arrayContaining(['audit_log', 'system_events']),
      );

      const appRole = decodeURIComponent(new URL(appUrl).username);
      const privilege = async (table: string, verb: string): Promise<boolean> =>
        withConnection(appUrl, async (sqlClient) => {
          const rows = await sqlClient<{ allowed: boolean }[]>`
            SELECT has_table_privilege(${appRole}, ${`public.${table}`}, ${verb}) AS allowed
          `;
          return rows[0]?.allowed === true;
        });
      const columnPrivilege = async (
        table: string,
        column: string,
        verb: string,
      ): Promise<boolean> =>
        withConnection(appUrl, async (sqlClient) => {
          const rows = await sqlClient<{ allowed: boolean }[]>`
            SELECT has_column_privilege(${appRole}, ${`public.${table}`}, ${column}, ${verb}) AS allowed
          `;
          return rows[0]?.allowed === true;
        });

      for (const table of [
        'minecraft_account_links',
        'minecraft_link_attempts',
        'minecraft_link_stepups',
      ]) {
        expect(await privilege(table, 'SELECT')).toBe(true);
        expect(await privilege(table, 'INSERT')).toBe(true);
        expect(await privilege(table, 'DELETE')).toBe(true);
        expect(await privilege(table, 'UPDATE')).toBe(false);
        expect(await privilege(table, 'TRUNCATE')).toBe(false);
        expect(await privilege(table, 'REFERENCES')).toBe(false);
        expect(await privilege(table, 'TRIGGER')).toBe(false);
      }
      expect(await columnPrivilege('minecraft_account_links', 'java_name', 'UPDATE')).toBe(true);
      expect(await columnPrivilege('minecraft_account_links', 'verified_at', 'UPDATE')).toBe(true);
      expect(await columnPrivilege('minecraft_account_links', 'provider', 'UPDATE')).toBe(false);
      expect(await columnPrivilege('minecraft_account_links', 'java_uuid', 'UPDATE')).toBe(false);
      expect(await columnPrivilege('minecraft_link_attempts', 'state', 'UPDATE')).toBe(true);
      expect(await columnPrivilege('minecraft_link_attempts', 'staged_java_uuid', 'UPDATE')).toBe(
        true,
      );
      expect(await columnPrivilege('minecraft_link_attempts', 'attempt_id', 'UPDATE')).toBe(false);
      expect(await columnPrivilege('minecraft_link_attempts', 'user_id', 'UPDATE')).toBe(false);
      for (const verb of ['UPDATE', 'DELETE', 'TRUNCATE']) {
        const rows = await withConnection(
          appUrl,
          async (sqlClient) =>
            sqlClient<{ allowed: boolean }[]>`
            SELECT has_table_privilege(${appRole}, 'public.audit_log', ${verb}) AS allowed
          `,
        );
        expect(rows[0]?.allowed).toBe(false);
      }

      const user = await createUser({});
      const linkId = await insertLink(user.id);
      await expect(
        withConnection(appUrl, async (sqlClient) => {
          await sqlClient`UPDATE minecraft_account_links SET provider = 'other' WHERE user_id = ${user.id}`;
        }),
      ).rejects.toMatchObject({ code: '42501' });
      await withConnection(appUrl, async (sqlClient) => {
        await sqlClient`
          UPDATE minecraft_account_links SET java_name = 'Alex', verified_at = now()
           WHERE user_id = ${user.id} AND link_id = ${linkId}::uuid
        `;
      });
      await expect(
        withConnection(appUrl, async (sqlClient) => {
          await sqlClient`TRUNCATE minecraft_link_stepups`;
        }),
      ).rejects.toMatchObject({ code: '42501' });

      const session = await issueSession(user);
      const base = postgres(appUrl, { max: 1 });
      try {
        const digestA = 'a'.repeat(64);
        await base`
          INSERT INTO minecraft_link_stepups (user_id, nonce_digest, refresh_row_id, boot_epoch, action, link_id, expires_at)
          VALUES (${user.id}, ${digestA}, ${session.refreshRowId}, ${bootEpoch.toString()}::bigint, 'unlink', ${linkId}::uuid, now() + interval '2 minutes')
        `;
        await expect(
          base`UPDATE minecraft_link_stepups SET action = 'confirm' WHERE user_id = ${user.id}`,
        ).rejects.toMatchObject({ code: '42501' });
        await base`DELETE FROM minecraft_link_stepups WHERE user_id = ${user.id}`;
      } finally {
        await base.end({ timeout: 5 });
      }

      await expect(
        ownerSql`
          INSERT INTO minecraft_account_links (user_id, provider, java_uuid, java_name, verified_at)
          VALUES (${user.id}, 'other', ${crypto.randomUUID()}::uuid, 'Steve', now())
        `,
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        ownerSql`
          INSERT INTO minecraft_account_links (user_id, provider, java_uuid, java_name, verified_at)
          VALUES (${user.id}, 'microsoft_java', ${crypto.randomUUID()}::uuid, 'bad name', now())
        `,
      ).rejects.toMatchObject({ code: '23514' });
      const secondUser = await createUser({});
      await expect(
        ownerSql`
          INSERT INTO minecraft_account_links (user_id, provider, java_uuid, java_name, verified_at)
          SELECT ${secondUser.id}, 'microsoft_java', java_uuid, java_name, now()
            FROM minecraft_account_links WHERE user_id = ${user.id}
        `,
      ).rejects.toMatchObject({ code: '23505' });

      const attemptBase = {
        refreshRowId: session.refreshRowId,
        attemptId: crypto.randomUUID(),
        stateDigest: crypto.randomUUID().replaceAll('-', '').padEnd(64, '0'),
      };
      await expect(
        ownerSql`
          INSERT INTO minecraft_link_attempts
            (user_id, attempt_id, refresh_row_id, boot_epoch, state_digest, state, staged_java_uuid, staged_java_name, verified_at, access_expires_at, refresh_expires_at, expires_at, created_at)
          VALUES
            (${secondUser.id}, ${crypto.randomUUID()}::uuid, ${attemptBase.refreshRowId}, ${bootEpoch.toString()}::bigint,
             ${attemptBase.stateDigest}, 'PROVED', ${crypto.randomUUID()}::uuid, 'Steve', now(),
             now() + interval '10 minutes', now() + interval '10 minutes', now() + interval '10 minutes', now())
        `,
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        ownerSql`
          INSERT INTO minecraft_link_attempts
            (user_id, attempt_id, refresh_row_id, boot_epoch, state_digest, state, access_expires_at, refresh_expires_at, expires_at)
          VALUES
            (${secondUser.id}, ${crypto.randomUUID()}::uuid, ${attemptBase.refreshRowId}, ${bootEpoch.toString()}::bigint,
             ${attemptBase.stateDigest}, 'AWAITING_PROVIDER',
             now() + interval '10 minutes', now() + interval '10 minutes', now() + interval '10 minutes')
        `,
      ).rejects.toMatchObject({ code: '23514' });

      const afterReapply = await withConnection(appUrl, async (sqlClient) => {
        const rows = await sqlClient<{ allowed: boolean }[]>`
          SELECT has_table_privilege(${appRole}, 'public.minecraft_account_links', 'UPDATE') AS allowed
        `;
        return rows[0]?.allowed === true;
      });
      await applyRuntimeGrants(ownerUrl, { appRole });
      expect(afterReapply).toBe(false);
      expect(
        await withConnection(appUrl, async (sqlClient) => {
          const rows = await sqlClient<{ allowed: boolean }[]>`
            SELECT has_table_privilege(${appRole}, 'public.minecraft_account_links', 'UPDATE') AS allowed
          `;
          return rows[0]?.allowed === true;
        }),
      ).toBe(false);
    });

    it('upgrades a pre-0035 database additively without touching legacy fields or data', async () => {
      const databaseName = await createBlankDatabase('upgrade');
      const ownerRole = `item12_up_owner_${crypto.randomBytes(4).toString('hex')}`;
      const appRole = `item12_up_app_${crypto.randomBytes(4).toString('hex')}`;
      createdRoles.push(ownerRole, appRole);
      const upOwnerUrl = makeRoleUrl(ownerRole, `owner_pw_${ownerRole}`, databaseName);
      const upAppUrl = makeRoleUrl(appRole, `app_pw_${appRole}`, databaseName);
      await provisionDatabaseRoles({
        adminUrl: makeDatabaseUrl(databaseName),
        ownerUrl: upOwnerUrl,
        appUrl: upAppUrl,
      });

      const journal = JSON.parse(
        await fs.readFile(path.join(REAL_MIGRATIONS, 'meta', '_journal.json'), 'utf8'),
      ) as { entries: Array<{ tag: string }> };
      const preEntries = journal.entries.filter(
        (entry) =>
          !entry.tag.startsWith('0035_') &&
          !entry.tag.startsWith('0036_') &&
          !entry.tag.startsWith('0037_') &&
          !entry.tag.startsWith('0038_') &&
          !entry.tag.startsWith('0039_') &&
          !entry.tag.startsWith('0040_') &&
          !entry.tag.startsWith('0041_') &&
          !entry.tag.startsWith('0042_'),
      );
      const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'item12-pre0035-'));
      try {
        await fs.mkdir(path.join(folder, 'meta'), { recursive: true });
        await fs.writeFile(
          path.join(folder, 'meta', '_journal.json'),
          JSON.stringify({ ...journal, entries: preEntries }),
          'utf8',
        );
        for (const entry of preEntries) {
          await fs.copyFile(
            path.join(REAL_MIGRATIONS, `${entry.tag}.sql`),
            path.join(folder, `${entry.tag}.sql`),
          );
        }
        await runProductionMigrations(upOwnerUrl, folder);
        await applyRuntimeGrants(upOwnerUrl, { appRole });
        const legacyUser = {
          id: crypto.randomUUID(),
          email: 'legacy-upgrade@example.test',
          username: 'legacy_upgrade',
        };
        await withConnection(upOwnerUrl, async (sqlClient) => {
          await sqlClient`
            INSERT INTO users (id, email, username, role, status, minecraft_uuid, minecraft_name, minecraft_verified)
            VALUES (${legacyUser.id}, ${legacyUser.email}, ${legacyUser.username}, 'USER', 'ACTIVE',
                    'AAAAAAAA-1111-4111-8111-111111111111', 'LegacyName', true)
          `;
        });
        await runProductionMigrations(upOwnerUrl, REAL_MIGRATIONS);
        await withConnection(upOwnerUrl, async (sqlClient) => {
          const [row] = await sqlClient<
            {
              minecraft_uuid: string;
              minecraft_name: string;
              minecraft_verified: boolean;
              email: string;
            }[]
          >`
            SELECT minecraft_uuid, minecraft_name, minecraft_verified, email FROM users WHERE id = ${legacyUser.id}
          `;
          expect(row).toEqual({
            minecraft_uuid: 'AAAAAAAA-1111-4111-8111-111111111111',
            minecraft_name: 'LegacyName',
            minecraft_verified: true,
            email: legacyUser.email,
          });
          const [counts] = await sqlClient<{ links: number; attempts: number; stepups: number }[]>`
            SELECT
              (SELECT count(*)::int FROM minecraft_account_links) AS links,
              (SELECT count(*)::int FROM minecraft_link_attempts) AS attempts,
              (SELECT count(*)::int FROM minecraft_link_stepups) AS stepups
          `;
          expect(counts).toEqual({ links: 0, attempts: 0, stepups: 0 });
        });
        // Old runtime role keeps working on pre-existing tables after the additive migration.
        await withConnection(upAppUrl, async (sqlClient) => {
          await sqlClient`
            INSERT INTO audit_log (id, actor_type, action, target_type, outcome, metadata)
            VALUES (${crypto.randomUUID()}, 'SYSTEM', 'server.create', 'server', 'SUCCESS', '{}'::jsonb)
          `;
          const rows = await sqlClient<{ email: string }[]>`
            SELECT email FROM users WHERE id = ${legacyUser.id}
          `;
          expect(rows[0]?.email).toBe(legacyUser.email);
        });
        await applyRuntimeGrants(upOwnerUrl, { appRole });
        const legacyIndex = await withConnection(upOwnerUrl, async (sqlClient) => {
          const rows = await sqlClient<{ indexname: string }[]>`
            SELECT indexname FROM pg_indexes
             WHERE schemaname = 'public' AND indexname = 'users_minecraft_uuid_normalized_idx'
          `;
          return rows.length;
        });
        expect(legacyIndex).toBe(1);
      } finally {
        await fs.rm(folder, { recursive: true, force: true });
      }
    });
  });

  it('returns uniform no-store 404 with zero auth, DB or provider work when master is off', async () => {
    const dbMocks = {
      select: jest.fn(),
      insert: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      execute: jest.fn(),
      transaction: jest.fn(),
    };
    // SAFETY: disabled ingress rejects before Nest routing; the stub only proves no Drizzle method is reached.
    const countingDb = dbMocks as unknown as DrizzleDB;
    const verifierBefore = google.calls();
    const auditBefore = await ownerSql<
      { count: number }[]
    >`SELECT count(*)::int AS count FROM audit_log`;
    const eventsBefore = await ownerSql<
      { count: number }[]
    >`SELECT count(*)::int AS count FROM system_events`;
    const disabledApp = await buildApp(bootSnapshot(false, false), {
      db: countingDb,
      googleVerifier: google.verifier,
    });
    try {
      const paths = [
        '/api/me/minecraft-account',
        '/api/me/minecraft-account/unlink',
        '/api/me/minecraft-account/step-up/google/challenge',
        '/api/me/minecraft-account/start',
        '/api/me/minecraft-account/callback?code=x',
        '/API/Me/Minecraft-Account/UNLINK',
        '/api/me/x/../minecraft-account',
      ];
      for (const method of ['get', 'post', 'put', 'delete', 'options'] as const) {
        for (const route of paths) {
          const res = await request(disabledApp.getHttpServer())
            [method](route)
            .send({ probe: true });
          expect(res.status).toBe(404);
          expect(res.text ?? '').toBe('');
          expectNoStoreHeaders(res);
        }
      }
      const head = await request(disabledApp.getHttpServer()).head('/api/me/minecraft-account');
      expect(head.status).toBe(404);
      expectNoStoreHeaders(head);
      for (const mock of Object.values(dbMocks)) expect(mock).not.toHaveBeenCalled();
      expect(google.calls()).toBe(verifierBefore);
      const [auditAfter] = await ownerSql<
        { count: number }[]
      >`SELECT count(*)::int AS count FROM audit_log`;
      const [eventsAfter] = await ownerSql<
        { count: number }[]
      >`SELECT count(*)::int AS count FROM system_events`;
      expect(auditAfter?.count).toBe(auditBefore[0]?.count);
      expect(eventsAfter?.count).toBe(eventsBefore[0]?.count);
      const info = await request(disabledApp.getHttpServer()).get('/api/info');
      expect(info.body.capabilities).not.toHaveProperty('identity');
      const spec = await request(disabledApp.getHttpServer()).get('/docs-json');
      expect(
        Object.keys(spec.body.paths).filter((entry) => entry.includes('/me/minecraft-account')),
      ).toEqual([]);
    } finally {
      await disabledApp.close();
    }
  });

  it('serves status with two-cookie auth, legacy authority isolation and capability/swagger gating', async () => {
    const info = await request(app.getHttpServer()).get('/api/info');
    expect(info.body.capabilities.identity).toEqual({
      minecraftAccountLinking: { version: 1, manage: true, microsoftProof: false },
    });
    const spec = await request(app.getHttpServer()).get('/docs-json');
    const minecraftPaths = Object.keys(spec.body.paths)
      .filter((entry) => entry.includes('/me/minecraft-account'))
      .sort();
    expect(minecraftPaths).toEqual([
      '/api/me/minecraft-account',
      '/api/me/minecraft-account/step-up/google/challenge',
      '/api/me/minecraft-account/unlink',
    ]);
    expect(spec.body.paths['/api/me/minecraft-account'].get).toMatchObject({
      security: expect.any(Array),
    });
    expect(JSON.stringify(spec.body.paths['/api/me/minecraft-account'].get)).toContain(
      'access_token',
    );
    expect(spec.body.paths['/api/me/minecraft-account/callback']).toBeUndefined();

    const legacyUuid = crypto.randomUUID();
    const legacyPasswordHash = await bcrypt.hash(SENTINEL_PASSWORD, 4);
    const user = await createUser({
      passwordHash: legacyPasswordHash,
      minecraftUuid: legacyUuid.toUpperCase(),
    });
    const session = await issueSession(user);
    const noCookies = await request(app.getHttpServer()).get('/api/me/minecraft-account');
    expect(noCookies.status).toBe(401);
    const accessOnly = await request(app.getHttpServer())
      .get('/api/me/minecraft-account')
      .set('Cookie', `access_token=${session.accessToken}`);
    expect(accessOnly.status).toBe(401);
    expect(accessOnly.body.error).toBe('MinecraftSessionInvalid');
    const ok = await request(app.getHttpServer())
      .get('/api/me/minecraft-account')
      .set('Cookie', session.cookie)
      .set('Origin', ORIGIN);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ link: null, stepUp: 'password', totpRequired: false });
    expectNoStoreHeaders(ok);
    expect(ok.headers['access-control-allow-origin']).toBe(ORIGIN);
    const [legacyRow] = await ownerSql<{ minecraft_uuid: string; minecraft_verified: boolean }[]>`
      SELECT minecraft_uuid, minecraft_verified FROM users WHERE id = ${user.id}
    `;
    expect(legacyRow).toEqual({
      minecraft_uuid: legacyUuid.toUpperCase(),
      minecraft_verified: false,
    });

    const uuid = crypto.randomUUID();
    const linkId = await insertLink(user.id, uuid, 'Steve');
    const withLink = await request(app.getHttpServer())
      .get('/api/me/minecraft-account')
      .set('Cookie', session.cookie);
    expect(withLink.status).toBe(200);
    expect(withLink.body).toEqual({
      link: {
        linkId,
        provider: 'microsoft_java',
        uuid,
        name: 'Steve',
        linkedAt: expect.any(String),
        verifiedAt: expect.any(String),
      },
      stepUp: 'password',
      totpRequired: false,
    });
    expect(new Date(withLink.body.link.linkedAt).toISOString()).toBe(withLink.body.link.linkedAt);
    expect(new Date(withLink.body.link.verifiedAt).toISOString()).toBe(
      withLink.body.link.verifiedAt,
    );

    const query = await request(app.getHttpServer())
      .get('/api/me/minecraft-account?x=1')
      .set('Cookie', session.cookie);
    expect(query.status).toBe(400);
    expect(query.body.error).toBe('ValidationError');
    expectNoStoreHeaders(query);
    const alias = await request(app.getHttpServer())
      .get('/API/ME/MINECRAFT-ACCOUNT')
      .set('Cookie', session.cookie);
    expect(alias.status).toBe(404);
    expect(alias.text ?? '').toBe('');
    expectNoStoreHeaders(alias);
    const head = await request(app.getHttpServer()).head('/api/me/minecraft-account');
    expect(head.status).toBe(404);
    expectNoStoreHeaders(head);

    const googleUser = await createUser({ googleId: `google-${crypto.randomUUID()}` });
    const googleSession = await issueSession(googleUser);
    const googleStatus = await request(app.getHttpServer())
      .get('/api/me/minecraft-account')
      .set('Cookie', googleSession.cookie);
    expect(googleStatus.body).toEqual({ link: null, stepUp: 'google', totpRequired: false });
    const unavailableUser = await createUser({});
    await ownerSql`UPDATE users SET password_hash = NULL WHERE id = ${unavailableUser.id}`;
    const unavailableSession = await issueSession(unavailableUser);
    const unavailableStatus = await request(app.getHttpServer())
      .get('/api/me/minecraft-account')
      .set('Cookie', unavailableSession.cookie);
    expect(unavailableStatus.body.stepUp).toBe('unavailable');

    await ownerSql`UPDATE users SET status = 'BANNED' WHERE id = ${user.id}`;
    const banned = await request(app.getHttpServer())
      .get('/api/me/minecraft-account')
      .set('Cookie', session.cookie);
    expect(banned.status).toBe(403);
    expect(banned.body.error).toBe('AccountBanned');
    await ownerSql`UPDATE users SET status = 'ACTIVE', must_change_password = true WHERE id = ${user.id}`;
    const recovery = await request(app.getHttpServer())
      .get('/api/me/minecraft-account')
      .set('Cookie', session.cookie);
    expect(recovery.status).toBe(401);
    await ownerSql`UPDATE users SET must_change_password = false WHERE id = ${user.id}`;
  });

  it('rotates refresh sessions and rejects stale or cross-user refresh cookies', async () => {
    const user = await createUser({});
    const other = await createUser({});
    const session = await issueSession(user);
    const otherSession = await issueSession(other);
    const rotated = await app
      .get(JwtService)
      .signAsync(
        { sub: user.id, type: 'refresh', jti: crypto.randomBytes(32).toString('base64url') },
        { expiresIn: '7d' },
      );
    const newJti = JSON.parse(
      Buffer.from(rotated.split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as { jti: string };
    await ownerSql`
      INSERT INTO refresh_tokens (id, token_id_hash, user_id, expires_at)
      VALUES (${crypto.randomUUID()}, ${hashRefreshTokenId(newJti.jti)}, ${user.id}, now() + interval '7 days')
    `;
    await ownerSql`DELETE FROM refresh_tokens WHERE id = ${session.refreshRowId}`;
    const rotatedCookie = `access_token=${await jwtService.signAsync(
      { sub: user.id, type: 'access', username: user.username, role: user.role },
      { expiresIn: '15m' },
    )}; refresh_token=${rotated}`;
    const stale = await request(app.getHttpServer())
      .get('/api/me/minecraft-account')
      .set('Cookie', session.cookie);
    expect(stale.status).toBe(401);
    expect(stale.body.error).toBe('MinecraftSessionInvalid');
    expectNoStoreHeaders(stale);
    const fresh = await request(app.getHttpServer())
      .get('/api/me/minecraft-account')
      .set('Cookie', rotatedCookie);
    expect(fresh.status).toBe(200);
    const cross = await request(app.getHttpServer())
      .get('/api/me/minecraft-account')
      .set(
        'Cookie',
        `access_token=${session.accessToken}; refresh_token=${otherSession.refreshToken}`,
      );
    expect(cross.status).toBe(401);
    expect(cross.body.error).toBe('MinecraftSessionInvalid');
  });

  it('unlinks a password account with exact incarnation, local step-up, atomic evidence and rollback', async () => {
    const passwordHash = await bcrypt.hash(SENTINEL_PASSWORD, 4);
    const user = await createUser({ passwordHash });
    const session = await issueSession(user);
    const auditBefore = (await auditRowsFor(user.id)).length;
    const eventsBefore = (await eventRowsFor(user.id)).length;

    const noLink = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', session.cookie)
      .send({
        expectedLinkId: crypto.randomUUID(),
        proof: { kind: 'password', password: 'wrong' },
      });
    expect(noLink.status).toBe(204);
    expect(noLink.text ?? '').toBe('');
    expectNoStoreHeaders(noLink);
    expect((await auditRowsFor(user.id)).length).toBe(auditBefore);

    const linkId = await insertLink(user.id, crypto.randomUUID(), 'Steve');
    const wrongIncarnation = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', session.cookie)
      .send({
        expectedLinkId: crypto.randomUUID(),
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
    expect(wrongIncarnation.status).toBe(409);
    expect(wrongIncarnation.body.error).toBe('MinecraftLinkChanged');
    expectNoStoreHeaders(wrongIncarnation);
    expect(
      await ownerSql`SELECT 1 FROM minecraft_account_links WHERE user_id = ${user.id}`,
    ).toHaveLength(1);

    const wrongPassword = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', session.cookie)
      .send({ expectedLinkId: linkId, proof: { kind: 'password', password: 'not-the-password' } });
    expect(wrongPassword.status).toBe(403);
    expect(wrongPassword.body.error).toBe('MinecraftStepUpRequired');
    expectNoStoreHeaders(wrongPassword);

    const googleKindForPasswordUser = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', session.cookie)
      .send({ expectedLinkId: linkId, proof: { kind: 'google', credential: 'x' } });
    expect(googleKindForPasswordUser.status).toBe(403);

    for (const invalidBody of [
      {},
      { expectedLinkId: linkId, proof: { kind: 'password', password: 'x', extra: true } },
      { expectedLinkId: linkId, proof: { kind: 'password', password: 'x'.repeat(73) } },
      {
        expectedLinkId: linkId,
        proof: { kind: 'password', password: SENTINEL_PASSWORD, totp: '12345' },
      },
      { expectedLinkId: 'not-a-uuid', proof: { kind: 'password', password: 'x' } },
    ]) {
      const invalid = await request(app.getHttpServer())
        .post('/api/me/minecraft-account/unlink')
        .set('Cookie', session.cookie)
        .send(invalidBody);
      expect(invalid.status).toBe(400);
      expect(invalid.body.error).toBe('ValidationError');
      expectNoStoreHeaders(invalid);
      expect(JSON.stringify(invalid.body)).not.toContain(SENTINEL_PASSWORD);
    }

    const wrongOrigin = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', session.cookie)
      .set('Origin', 'https://evil.example')
      .send({ expectedLinkId: linkId, proof: { kind: 'password', password: SENTINEL_PASSWORD } });
    expect(wrongOrigin.status).toBe(403);
    expect(wrongOrigin.body.error).toBe('CsrfOriginForbidden');
    expectNoStoreHeaders(wrongOrigin);

    const browserNoOrigin = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', session.cookie)
      .set('Sec-Fetch-Mode', 'cors')
      .send({ expectedLinkId: linkId, proof: { kind: 'password', password: SENTINEL_PASSWORD } });
    expect(browserNoOrigin.status).toBe(403);

    const success = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', session.cookie)
      .set('Origin', ORIGIN)
      .set('X-Request-Id', 'item12-unlink-request')
      .send({ expectedLinkId: linkId, proof: { kind: 'password', password: SENTINEL_PASSWORD } });
    expect(success.status).toBe(204);
    expect(success.text ?? '').toBe('');
    expectNoStoreHeaders(success);
    expect(success.headers['x-request-id']).toBe('item12-unlink-request');
    expect(success.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(
      await ownerSql`SELECT 1 FROM minecraft_account_links WHERE user_id = ${user.id}`,
    ).toHaveLength(0);

    const audits = await auditRowsFor(user.id);
    expect(audits).toHaveLength(auditBefore + 1);
    const audit = audits[audits.length - 1];
    expect(audit).toMatchObject({
      action: 'user.minecraft_link.unlink',
      outcome: 'SUCCESS',
      actor_type: 'USER',
      actor_id: user.id,
      target_type: 'user',
      target_id: user.id,
      request_id: 'item12-unlink-request',
    });
    expect(audit?.metadata).toEqual({
      provider: 'microsoft_java',
      from: 'LINKED',
      to: 'UNLINKED',
      changeKind: 'unlink',
    });
    const events = await eventRowsFor(user.id);
    expect(events).toHaveLength(eventsBefore + 1);
    expect(events[events.length - 1]).toMatchObject({
      type: 'user.minecraft_link.changed',
      actor_type: 'USER',
      actor_id: user.id,
      request_id: 'item12-unlink-request',
      payload: { provider: 'microsoft_java', from: 'LINKED', to: 'UNLINKED', changeKind: 'unlink' },
    });

    // Audit failure must roll back the link deletion (no partial mutation).
    const rollbackUser = await createUser({ passwordHash });
    const rollbackSession = await issueSession(rollbackUser);
    const rollbackLinkId = await insertLink(rollbackUser.id);
    await ownerSql.unsafe(`
      CREATE OR REPLACE FUNCTION public.item12_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action = 'user.minecraft_link.unlink' THEN RAISE EXCEPTION 'audit unavailable'; END IF; RETURN NEW; END $$
    `);
    await ownerSql.unsafe(
      'CREATE TRIGGER item12_fail_audit BEFORE INSERT ON public.audit_log FOR EACH ROW EXECUTE FUNCTION public.item12_fail_audit()',
    );
    try {
      const failed = await request(app.getHttpServer())
        .post('/api/me/minecraft-account/unlink')
        .set('Cookie', rollbackSession.cookie)
        .send({
          expectedLinkId: rollbackLinkId,
          proof: { kind: 'password', password: SENTINEL_PASSWORD },
        });
      expect(failed.status).toBe(503);
      expect(failed.body.error).toBe('MinecraftLinkUnavailable');
      expectNoStoreHeaders(failed);
      expect(
        await ownerSql`SELECT 1 FROM minecraft_account_links WHERE user_id = ${rollbackUser.id}`,
      ).toHaveLength(1);
      expect(await auditRowsFor(rollbackUser.id)).toHaveLength(0);
      expect(await eventRowsFor(rollbackUser.id)).toHaveLength(0);
    } finally {
      await ownerSql.unsafe('DROP TRIGGER IF EXISTS item12_fail_audit ON public.audit_log');
      await ownerSql.unsafe('DROP FUNCTION IF EXISTS public.item12_fail_audit()');
    }
    const afterAuditFix = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', rollbackSession.cookie)
      .send({
        expectedLinkId: rollbackLinkId,
        proof: { kind: 'password', password: SENTINEL_PASSWORD },
      });
    expect(afterAuditFix.status).toBe(204);

    // System event failure rolls back both audit and link deletion.
    const eventRollbackUser = await createUser({ passwordHash });
    const eventRollbackSession = await issueSession(eventRollbackUser);
    const eventRollbackLinkId = await insertLink(eventRollbackUser.id);
    await ownerSql.unsafe(`
      CREATE OR REPLACE FUNCTION public.item12_fail_event() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.type = 'user.minecraft_link.changed' THEN RAISE EXCEPTION 'events unavailable'; END IF; RETURN NEW; END $$
    `);
    await ownerSql.unsafe(
      'CREATE TRIGGER item12_fail_event BEFORE INSERT ON public.system_events FOR EACH ROW EXECUTE FUNCTION public.item12_fail_event()',
    );
    try {
      const failed = await request(app.getHttpServer())
        .post('/api/me/minecraft-account/unlink')
        .set('Cookie', eventRollbackSession.cookie)
        .send({
          expectedLinkId: eventRollbackLinkId,
          proof: { kind: 'password', password: SENTINEL_PASSWORD },
        });
      expect(failed.status).toBe(503);
      expect(failed.body.error).toBe('MinecraftLinkUnavailable');
      expect(
        await ownerSql`SELECT 1 FROM minecraft_account_links WHERE user_id = ${eventRollbackUser.id}`,
      ).toHaveLength(1);
      expect(await auditRowsFor(eventRollbackUser.id)).toHaveLength(0);
      expect(await eventRowsFor(eventRollbackUser.id)).toHaveLength(0);
    } finally {
      await ownerSql.unsafe('DROP TRIGGER IF EXISTS item12_fail_event ON public.system_events');
      await ownerSql.unsafe('DROP FUNCTION IF EXISTS public.item12_fail_event()');
    }
  });

  it('enforces TOTP presence and existing replay window semantics for enrolled accounts', async () => {
    const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    const encryptedSecret = encrypt(secret, ENCRYPTION_KEY);
    const user = await createUser({
      passwordHash: await bcrypt.hash(SENTINEL_PASSWORD, 4),
      totpEnabled: true,
      totpSecret: encryptedSecret,
    });
    const session = await issueSession(user);
    const linkId = await insertLink(user.id);
    const generate = (): string => {
      // SAFETY: otplib generateSync is the repository TOTP seam used by scripts/totp-smoke.mjs.
      const otplib = require('otplib') as { generateSync: (opts: { secret: string }) => string };
      return otplib.generateSync({ secret });
    };
    const absentTotp = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', session.cookie)
      .send({ expectedLinkId: linkId, proof: { kind: 'password', password: SENTINEL_PASSWORD } });
    expect(absentTotp.status).toBe(400);
    expect(absentTotp.body.error).toBe('ValidationError');
    const wrongTotp = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', session.cookie)
      .send({
        expectedLinkId: linkId,
        proof: { kind: 'password', password: SENTINEL_PASSWORD, totp: '000000' },
      });
    expect(wrongTotp.status).toBe(403);
    expect(wrongTotp.body.error).toBe('MinecraftStepUpRequired');
    const token = generate();
    const success = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', session.cookie)
      .send({
        expectedLinkId: linkId,
        proof: { kind: 'password', password: SENTINEL_PASSWORD, totp: token },
      });
    expect(success.status).toBe(204);

    const notEnrolledUser = await createUser({
      passwordHash: await bcrypt.hash(SENTINEL_PASSWORD, 4),
    });
    const notEnrolledSession = await issueSession(notEnrolledUser);
    const notEnrolledLink = await insertLink(notEnrolledUser.id);
    const unexpectedTotp = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', notEnrolledSession.cookie)
      .send({
        expectedLinkId: notEnrolledLink,
        proof: { kind: 'password', password: SENTINEL_PASSWORD, totp: '123456' },
      });
    expect(unexpectedTotp.status).toBe(400);
    expect(unexpectedTotp.body.error).toBe('ValidationError');

    // Existing TOTP window semantics: a second link can reuse the same valid token
    // within its window because Gate A adds no separate one-time TOTP replay store.
    const secondLinkId = await insertLink(user.id);
    const replay = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', session.cookie)
      .send({
        expectedLinkId: secondLinkId,
        proof: { kind: 'password', password: SENTINEL_PASSWORD, totp: token },
      });
    expect(replay.status).toBe(204);
  });

  it('runs the passwordless Google challenge/unlink flow with nonce binding and consumption', async () => {
    const googleSub = `google-sub-${crypto.randomUUID()}`;
    const user = await createUser({ googleId: googleSub });
    const session = await issueSession(user);
    const linkId = await insertLink(user.id);

    const confirmArm = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/step-up/google/challenge')
      .set('Cookie', session.cookie)
      .send({
        action: 'confirm',
        attemptId: crypto.randomUUID(),
        receipt: 'receipt-value',
      });
    expect(confirmArm.status).toBe(503);
    expect(confirmArm.body.error).toBe('MinecraftLinkUnavailable');
    expectNoStoreHeaders(confirmArm);
    expect(
      await ownerSql`SELECT 1 FROM minecraft_link_stepups WHERE user_id = ${user.id}`,
    ).toHaveLength(0);

    const passwordUser = await createUser({
      passwordHash: await bcrypt.hash(SENTINEL_PASSWORD, 4),
    });
    const passwordSession = await issueSession(passwordUser);
    const passwordLink = await insertLink(passwordUser.id);
    const passwordChallenge = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/step-up/google/challenge')
      .set('Cookie', passwordSession.cookie)
      .send({ action: 'unlink', expectedLinkId: passwordLink });
    expect(passwordChallenge.status).toBe(403);
    expect(passwordChallenge.body.error).toBe('MinecraftStepUpRequired');

    const wrongIncarnation = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/step-up/google/challenge')
      .set('Cookie', session.cookie)
      .send({ action: 'unlink', expectedLinkId: crypto.randomUUID() });
    expect(wrongIncarnation.status).toBe(409);
    expect(wrongIncarnation.body.error).toBe('MinecraftLinkChanged');

    const challenge = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/step-up/google/challenge')
      .set('Cookie', session.cookie)
      .send({ action: 'unlink', expectedLinkId: linkId });
    expect(challenge.status).toBe(201);
    expect(Object.keys(challenge.body).sort()).toEqual(['expiresAt', 'nonce']);
    const nonce = challenge.body.nonce as string;
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(new Date(challenge.body.expiresAt as string).getTime()).toBeGreaterThan(Date.now());
    expect(new Date(challenge.body.expiresAt as string).getTime()).toBeLessThanOrEqual(
      Date.now() + 120_000 + 1_000,
    );
    expectNoStoreHeaders(challenge);
    const [stepupRow] = await ownerSql<{ nonce_digest: string; action: string; link_id: string }[]>`
      SELECT nonce_digest, action, link_id FROM minecraft_link_stepups WHERE user_id = ${user.id}
    `;
    expect(stepupRow?.action).toBe('unlink');
    expect(stepupRow?.link_id).toBe(linkId);
    expect(stepupRow?.nonce_digest).not.toBe(nonce);

    const secondChallenge = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/step-up/google/challenge')
      .set('Cookie', session.cookie)
      .send({ action: 'unlink', expectedLinkId: linkId });
    expect(secondChallenge.status).toBe(201);
    const replacementNonce = secondChallenge.body.nonce as string;
    expect(replacementNonce).not.toBe(nonce);
    expect(
      await ownerSql`SELECT 1 FROM minecraft_link_stepups WHERE user_id = ${user.id}`,
    ).toHaveLength(1);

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

    const freshActor = async (
      label: string,
    ): Promise<{
      user: FeatureUserRow;
      session: SessionTokens;
      linkId: string;
      nonce: string;
      sub: string;
    }> => {
      const sub = `google-${label}-${crypto.randomUUID()}`;
      const actorUser = await createUser({ googleId: sub });
      const actorSession = await issueSession(actorUser);
      const actorLink = await insertLink(actorUser.id);
      const actorChallenge = await request(app.getHttpServer())
        .post('/api/me/minecraft-account/step-up/google/challenge')
        .set('Cookie', actorSession.cookie)
        .send({ action: 'unlink', expectedLinkId: actorLink });
      expect(actorChallenge.status).toBe(201);
      return {
        user: actorUser,
        session: actorSession,
        linkId: actorLink,
        nonce: actorChallenge.body.nonce as string,
        sub,
      };
    };

    const staleActor = await freshActor('stale');
    const staleSecond = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/step-up/google/challenge')
      .set('Cookie', staleActor.session.cookie)
      .send({ action: 'unlink', expectedLinkId: staleActor.linkId });
    expect(staleSecond.status).toBe(201);
    const staleNonceCredential = registerCredential(
      `${SENTINEL_GOOGLE_CREDENTIAL}-stale`,
      staleActor.nonce,
      staleActor.sub,
    );
    const staleNonce = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', staleActor.session.cookie)
      .send({
        expectedLinkId: staleActor.linkId,
        proof: { kind: 'google', credential: staleNonceCredential },
      });
    expect(staleNonce.status).toBe(403);
    expect(staleNonce.body.error).toBe('MinecraftStepUpRequired');

    const subjectActor = await freshActor('subject');
    const wrongSubjectCredential = registerCredential(
      `${SENTINEL_GOOGLE_CREDENTIAL}-wrong-sub`,
      subjectActor.nonce,
      `other-${subjectActor.sub}`,
    );
    const wrongSubject = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', subjectActor.session.cookie)
      .send({
        expectedLinkId: subjectActor.linkId,
        proof: { kind: 'google', credential: wrongSubjectCredential },
      });
    expect(wrongSubject.status).toBe(403);

    const nonceActor = await freshActor('nonce');
    const wrongNonceCredential = registerCredential(
      `${SENTINEL_GOOGLE_CREDENTIAL}-wrong-nonce`,
      crypto.randomBytes(32).toString('base64url'),
      nonceActor.sub,
    );
    const wrongNonce = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', nonceActor.session.cookie)
      .send({
        expectedLinkId: nonceActor.linkId,
        proof: { kind: 'google', credential: wrongNonceCredential },
      });
    expect(wrongNonce.status).toBe(403);

    const unavailableActor = await freshActor('unavailable');
    google.failNext();
    const unavailableCredential = registerCredential(
      `${SENTINEL_GOOGLE_CREDENTIAL}-unavailable`,
      unavailableActor.nonce,
      unavailableActor.sub,
    );
    const unavailable = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', unavailableActor.session.cookie)
      .send({
        expectedLinkId: unavailableActor.linkId,
        proof: { kind: 'google', credential: unavailableCredential },
      });
    expect(unavailable.status).toBe(403);
    expect(unavailable.text).not.toContain(SENTINEL_GOOGLE_CREDENTIAL);

    const bootActor = await freshActor('boot');
    await ownerSql`
      UPDATE minecraft_link_stepups
         SET boot_epoch = ${(bootEpoch + 1n).toString()}::bigint
       WHERE user_id = ${bootActor.user.id}
    `;
    const bootCredential = registerCredential(
      `${SENTINEL_GOOGLE_CREDENTIAL}-boot`,
      bootActor.nonce,
      bootActor.sub,
    );
    const wrongBoot = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', bootActor.session.cookie)
      .send({
        expectedLinkId: bootActor.linkId,
        proof: { kind: 'google', credential: bootCredential },
      });
    expect(wrongBoot.status).toBe(403);
    expect(wrongBoot.body.error).toBe('MinecraftStepUpRequired');
    const cleanup = await app.get(MinecraftAccountLinkingMaintenance).cleanupOnce();
    expect(cleanup.stepups).toBeGreaterThanOrEqual(1);
    expect(
      await ownerSql`SELECT 1 FROM minecraft_link_stepups WHERE user_id = ${bootActor.user.id}`,
    ).toHaveLength(0);

    const successCredential = registerCredential(
      `${SENTINEL_GOOGLE_CREDENTIAL}-success`,
      replacementNonce,
      googleSub,
    );
    const success = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', session.cookie)
      .set('Origin', ORIGIN)
      .send({ expectedLinkId: linkId, proof: { kind: 'google', credential: successCredential } });
    expect(success.status).toBe(204);
    expect(success.headers['access-control-allow-origin']).toBe(ORIGIN);
    expectNoStoreHeaders(success);
    expect(
      await ownerSql`SELECT 1 FROM minecraft_link_stepups WHERE user_id = ${user.id}`,
    ).toHaveLength(0);
    expect(
      await ownerSql`SELECT 1 FROM minecraft_account_links WHERE user_id = ${user.id}`,
    ).toHaveLength(0);
    const audits = await auditRowsFor(user.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.metadata).toEqual({
      provider: 'microsoft_java',
      from: 'LINKED',
      to: 'UNLINKED',
      changeKind: 'unlink',
    });
    const events = await eventRowsFor(user.id);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toContain(googleSub);
    expect(JSON.stringify(events)).not.toContain(googleSub);
    expect(JSON.stringify(audits)).not.toContain(SENTINEL_GOOGLE_CREDENTIAL);

    const replay = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', session.cookie)
      .send({ expectedLinkId: linkId, proof: { kind: 'google', credential: successCredential } });
    expect(replay.status).toBe(204);
    expect(await auditRowsFor(user.id)).toHaveLength(1);

    // Refresh rotation invalidates a pending challenge by cascade.
    const rotatingUser = await createUser({ googleId: `google-${crypto.randomUUID()}` });
    const rotatingSession = await issueSession(rotatingUser);
    const rotatingLink = await insertLink(rotatingUser.id);
    const rotatingChallenge = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/step-up/google/challenge')
      .set('Cookie', rotatingSession.cookie)
      .send({ action: 'unlink', expectedLinkId: rotatingLink });
    expect(rotatingChallenge.status).toBe(201);
    await ownerSql`DELETE FROM refresh_tokens WHERE id = ${rotatingSession.refreshRowId}`;
    expect(
      await ownerSql`SELECT 1 FROM minecraft_link_stepups WHERE user_id = ${rotatingUser.id}`,
    ).toHaveLength(0);
    const staleAfterRotation = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', rotatingSession.cookie)
      .send({
        expectedLinkId: rotatingLink,
        proof: { kind: 'google', credential: successCredential },
      });
    expect(staleAfterRotation.status).toBe(401);
    expect(staleAfterRotation.body.error).toBe('MinecraftSessionInvalid');

    // Expired step-up nonce is rejected even before cleanup runs.
    const expiringUser = await createUser({ googleId: `google-${crypto.randomUUID()}` });
    const expiringSession = await issueSession(expiringUser);
    const expiringLink = await insertLink(expiringUser.id);
    const expiringChallenge = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/step-up/google/challenge')
      .set('Cookie', expiringSession.cookie)
      .send({ action: 'unlink', expectedLinkId: expiringLink });
    expect(expiringChallenge.status).toBe(201);
    await ownerSql`
      UPDATE minecraft_link_stepups
         SET created_at = now() - interval '5 minutes', expires_at = now() - interval '1 minute'
       WHERE user_id = ${expiringUser.id}
    `;
    const expiredCredential = registerCredential(
      `${SENTINEL_GOOGLE_CREDENTIAL}-expired`,
      expiringChallenge.body.nonce as string,
      expiringUser.googleId ?? '',
    );
    const expired = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', expiringSession.cookie)
      .send({
        expectedLinkId: expiringLink,
        proof: { kind: 'google', credential: expiredCredential },
      });
    expect(expired.status).toBe(403);
    expect(expired.body.error).toBe('MinecraftStepUpRequired');
  });

  it('applies the per-route status throttle override above the global default', async () => {
    const user = await createUser({ passwordHash: await bcrypt.hash(SENTINEL_PASSWORD, 4) });
    const session = await issueSession(user);
    for (let index = 0; index < 20; index += 1) {
      const allowed = await request(app.getHttpServer())
        .get('/api/me/minecraft-account')
        .set('Cookie', session.cookie)
        .set('X-Item12-Source', '203.0.113.50');
      expect(allowed.status).toBe(200);
    }
    const limited = await request(app.getHttpServer())
      .get('/api/me/minecraft-account')
      .set('Cookie', session.cookie)
      .set('X-Item12-Source', '203.0.113.50');
    expect(limited.status).toBe(429);
    expect(limited.body.error).toBe('RATE_LIMITED');
    expect(limited.headers['retry-after']).toBeDefined();
    expectNoStoreHeaders(limited);
  });

  it('keeps provider seams fail-closed and rejects aliases, HEAD, oversized and non-JSON bodies', async () => {
    const user = await createUser({});
    const session = await issueSession(user);
    const routes: Array<['post', string, Record<string, unknown>]> = [
      ['post', '/api/me/minecraft-account/start', {}],
      ['post', '/api/me/minecraft-account/preview', { receipt: 'x' }],
      [
        'post',
        '/api/me/minecraft-account/confirm',
        {
          attemptId: crypto.randomUUID(),
          receipt: 'x',
          proof: { kind: 'password', password: 'x' },
        },
      ],
    ];
    for (const [method, route, validBody] of routes) {
      const nonJson = await request(app.getHttpServer())
        [method](route)
        .set('Cookie', session.cookie)
        .set('Origin', ORIGIN)
        .set('Content-Type', 'text/plain')
        .send('not-json');
      expect(nonJson.status).toBe(400);
      expect(nonJson.body.error).toBe('ValidationError');
      expect(nonJson.headers['access-control-allow-origin']).toBe(ORIGIN);
      expectNoStoreHeaders(nonJson);
      const res = await request(app.getHttpServer())
        [method](route)
        .set('Cookie', session.cookie)
        .send(validBody);
      expect(res.status).toBe(503);
      expect(res.body.error).toBe('MinecraftLinkUnavailable');
      expectNoStoreHeaders(res);
    }
    const callback = await request(app.getHttpServer())
      .get('/api/me/minecraft-account/callback?code=abc&state=def')
      .set('Cookie', session.cookie);
    expect(callback.status).toBe(503);
    expect(callback.body.error).toBe('MinecraftLinkUnavailable');
    expectNoStoreHeaders(callback);
    const providerPreflight = await request(app.getHttpServer())
      .options('/api/me/minecraft-account/start')
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'Content-Type');
    expect(providerPreflight.status).toBe(404);
    expect(providerPreflight.text ?? '').toBe('');
    expectNoStoreHeaders(providerPreflight);
    const callbackHead = await request(app.getHttpServer()).head(
      '/api/me/minecraft-account/callback',
    );
    expect(callbackHead.status).toBe(404);
    expectNoStoreHeaders(callbackHead);
    const trailing = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink/')
      .set('Cookie', session.cookie)
      .send({});
    expect(trailing.status).toBe(404);
    expectNoStoreHeaders(trailing);
    const encodedAlias = await request(app.getHttpServer())
      .post('/%61pi/me/minecraft-account/unlink')
      .set('Cookie', session.cookie)
      .send({});
    expect(encodedAlias.status).toBe(404);
    const dotAlias = await request(app.getHttpServer())
      .get('/api/me/x/..%2fminecraft-account')
      .set('Cookie', session.cookie);
    expect(dotAlias.status).toBe(404);
    expectNoStoreHeaders(dotAlias);
    const wrongType = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', session.cookie)
      .set('Content-Type', 'text/plain')
      .send('{}');
    expect(wrongType.status).toBe(400);
    expect(wrongType.body.error).toBe('ValidationError');
    expectNoStoreHeaders(wrongType);
    const oversized = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', session.cookie)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ pad: 'x'.repeat(17 * 1024) }));
    expect(oversized.status).toBe(400);
    expect(oversized.body.error).toBe('ValidationError');
    const preflight = await request(app.getHttpServer())
      .options('/api/me/minecraft-account/unlink')
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'Content-Type');
    expect(preflight.status).toBe(204);
    expectNoStoreHeaders(preflight);
    expect(preflight.headers['access-control-allow-origin']).toBe(ORIGIN);
    const wrongPreflight = await request(app.getHttpServer())
      .options('/api/me/minecraft-account/unlink')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(wrongPreflight.status).toBe(404);
    expectNoStoreHeaders(wrongPreflight);
  });

  it('serializes concurrent unlink, replaces challenges, enforces caps and bounded cleanup', async () => {
    const passwordHash = await bcrypt.hash(SENTINEL_PASSWORD, 4);
    const user = await createUser({ passwordHash });
    const session = await issueSession(user);
    const linkId = await insertLink(user.id);
    const [first, second] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/me/minecraft-account/unlink')
        .set('Cookie', session.cookie)
        .send({ expectedLinkId: linkId, proof: { kind: 'password', password: SENTINEL_PASSWORD } }),
      request(app.getHttpServer())
        .post('/api/me/minecraft-account/unlink')
        .set('Cookie', session.cookie)
        .send({ expectedLinkId: linkId, proof: { kind: 'password', password: SENTINEL_PASSWORD } }),
    ]);
    expect([first.status, second.status].sort()).toEqual([204, 204]);
    expect(
      (await auditRowsFor(user.id)).filter((r) => r.action === 'user.minecraft_link.unlink'),
    ).toHaveLength(1);
    expect(
      (await eventRowsFor(user.id)).filter((r) => r.type === 'user.minecraft_link.changed'),
    ).toHaveLength(1);
    expect(
      await ownerSql`SELECT 1 FROM minecraft_account_links WHERE user_id = ${user.id}`,
    ).toHaveLength(0);

    // Seed 128 non-expired step-ups to saturate the transient table cap.
    await ownerSql`DELETE FROM minecraft_link_stepups`;
    const capUser = await createUser({ googleId: `google-${crypto.randomUUID()}` });
    const capSession = await issueSession(capUser);
    const capLink = await insertLink(capUser.id);
    await ownerSql.unsafe(`
      INSERT INTO users (id, email, username, role, status)
      SELECT 'cap-u-' || g, 'cap-u-' || g || '@example.test', 'capu' || lpad(g::text, 4, '0'), 'USER', 'ACTIVE'
        FROM generate_series(1, 128) g;
      INSERT INTO refresh_tokens (id, token_id_hash, user_id, expires_at)
      SELECT 'cap-rt-' || g, md5('cap-rt-a-' || g) || md5('cap-rt-b-' || g), 'cap-u-' || g, now() + interval '1 day'
        FROM generate_series(1, 128) g;
      INSERT INTO minecraft_account_links (user_id, provider, java_uuid, java_name, verified_at)
      SELECT 'cap-u-' || g, 'microsoft_java', md5('cap-java-' || g)::uuid, 'CapUser' || lpad(g::text, 3, '0'), now()
        FROM generate_series(1, 128) g;
      INSERT INTO minecraft_link_stepups (user_id, nonce_digest, refresh_row_id, boot_epoch, action, link_id, expires_at)
      SELECT 'cap-u-' || g, md5('cap-nonce-a-' || g) || md5('cap-nonce-b-' || g), 'cap-rt-' || g,
             ${bootEpoch.toString()}::bigint, 'unlink',
             (SELECT link_id FROM minecraft_account_links WHERE user_id = 'cap-u-' || g),
             now() + interval '5 minutes'
        FROM generate_series(1, 128) g;
    `);
    const saturated = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/step-up/google/challenge')
      .set('Cookie', capSession.cookie)
      .send({ action: 'unlink', expectedLinkId: capLink });
    expect(saturated.status).toBe(429);
    expect(saturated.body.error).toBe('RATE_LIMITED');
    expect(saturated.headers['retry-after']).toBeDefined();
    expectNoStoreHeaders(saturated);
    expect(
      await ownerSql`SELECT 1 FROM minecraft_link_stepups WHERE user_id = ${capUser.id}`,
    ).toHaveLength(0);

    await ownerSql`
      UPDATE minecraft_link_stepups
         SET created_at = now() - interval '5 minutes', expires_at = now() - interval '1 minute'
       WHERE user_id = 'cap-u-1'
    `;
    const afterExpiry = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/step-up/google/challenge')
      .set('Cookie', capSession.cookie)
      .send({ action: 'unlink', expectedLinkId: capLink });
    expect(afterExpiry.status).toBe(201);
    expect(await ownerSql`SELECT count(*)::int AS count FROM minecraft_link_stepups`).toEqual([
      { count: 128 },
    ]);
    await ownerSql`DELETE FROM minecraft_link_stepups WHERE user_id LIKE 'cap-u-%'`;

    // Bounded cleanup: 130 expired attempts are removed in batches of at most 128.
    await ownerSql.unsafe(`
      INSERT INTO users (id, email, username, role, status)
      SELECT 'att-u-' || g, 'att-u-' || g || '@example.test', 'attu' || lpad(g::text, 4, '0'), 'USER', 'ACTIVE'
        FROM generate_series(1, 130) g;
      INSERT INTO refresh_tokens (id, token_id_hash, user_id, expires_at)
      SELECT 'att-rt-' || g, md5('att-rt-a-' || g) || md5('att-rt-b-' || g), 'att-u-' || g, now() + interval '1 day'
        FROM generate_series(1, 130) g;
      INSERT INTO minecraft_link_attempts
        (user_id, refresh_row_id, boot_epoch, state_digest, sealed_verifier, state, access_expires_at, refresh_expires_at, expires_at, created_at)
      SELECT 'att-u-' || g, 'att-rt-' || g, ${bootEpoch.toString()}::bigint,
             md5('att-digest-a-' || g) || md5('att-digest-b-' || g), 'v1.aa.bb.cc',
             'AWAITING_PROVIDER', now() + interval '10 minutes', now() + interval '1 hour',
             now() - interval '1 minute', now() - interval '5 minutes'
        FROM generate_series(1, 130) g;
    `);
    const maintenance = app.get(MinecraftAccountLinkingMaintenance);
    const firstPass = await maintenance.cleanupOnce();
    expect(firstPass.attempts).toBe(128);
    const secondPass = await maintenance.cleanupOnce();
    expect(secondPass.attempts).toBe(2);
    const [remainingAttempts] = await ownerSql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM minecraft_link_attempts WHERE user_id LIKE 'att-u-%'
    `;
    expect(remainingAttempts?.count).toBe(0);

    // Cascade behavior: deleting a user or refresh row removes transient state.
    const cascadeUser = await createUser({ googleId: `google-${crypto.randomUUID()}` });
    const cascadeSession = await issueSession(cascadeUser);
    const cascadeLink = await insertLink(cascadeUser.id);
    const cascadeChallenge = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/step-up/google/challenge')
      .set('Cookie', cascadeSession.cookie)
      .send({ action: 'unlink', expectedLinkId: cascadeLink });
    expect(cascadeChallenge.status).toBe(201);
    await ownerSql`DELETE FROM users WHERE id = ${cascadeUser.id}`;
    expect(
      await ownerSql`SELECT 1 FROM minecraft_account_links WHERE user_id = ${cascadeUser.id}`,
    ).toHaveLength(0);
    expect(
      await ownerSql`SELECT 1 FROM minecraft_link_stepups WHERE user_id = ${cascadeUser.id}`,
    ).toHaveLength(0);
  });

  it('rejects banned and recovery users after a challenge is created', async () => {
    const user = await createUser({ googleId: `google-${crypto.randomUUID()}` });
    const session = await issueSession(user);
    const linkId = await insertLink(user.id);
    const challenge = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/step-up/google/challenge')
      .set('Cookie', session.cookie)
      .send({ action: 'unlink', expectedLinkId: linkId });
    expect(challenge.status).toBe(201);
    await ownerSql`UPDATE users SET status = 'BANNED' WHERE id = ${user.id}`;
    const banned = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', session.cookie)
      .send({ expectedLinkId: linkId, proof: { kind: 'google', credential: 'x' } });
    expect(banned.status).toBe(403);
    expect(banned.body.error).toBe('AccountBanned');
    await ownerSql`UPDATE users SET status = 'ACTIVE', must_change_password = true WHERE id = ${user.id}`;
    const recovery = await request(app.getHttpServer())
      .post('/api/me/minecraft-account/unlink')
      .set('Cookie', session.cookie)
      .send({ expectedLinkId: linkId, proof: { kind: 'google', credential: 'x' } });
    expect(recovery.status).toBe(401);
  });
});
