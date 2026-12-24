/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
/**
 * B2.2 Stage 1 Player Management HTTP ingress, narrow module and route filter
 * (real Nest/Express bootstrap, PostgreSQL e2e).
 *
 * Flag off/invalid is a uniform bodyless no-store 404 for the dedicated
 * subtree before body parsing/auth/DB/Docker. With the flag on, only the exact
 * two GET routes exist; the normal production build (empty sealed enrollment
 * registry, shipped approved evidence) denies eligible calls as 409
 * PlayerCapabilityUnsupported with zero live proof or Docker exec work.
 */
import 'reflect-metadata';
import crypto from 'node:crypto';
import { Controller, Get, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test, type TestingModule } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import cookieParser from 'cookie-parser';
import type { Request, Response } from 'express';
import postgres from 'postgres';
import request from 'supertest';
import { AppController } from '../src/app.controller';
import { AuthModule } from '../src/auth/auth.module';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../src/auth/guards/permissions.guard';
import { RolesGuard } from '../src/auth/guards/roles.guard';
import { buildCorsOptions } from '../src/common/cors-options';
import { getCanonicalCorsOrigin } from '../src/common/cors-origin';
import { Public } from '../src/common/decorators/public.decorator';
import { ThrottlerExceptionFilter } from '../src/common/filters/throttler-exception.filter';
import { CsrfOriginGuard } from '../src/common/guards/csrf-origin.guard';
import { requestIdMiddleware } from '../src/common/request-id.middleware';
import { DbModule, DRIZZLE, type DrizzleDB } from '../src/db/db.module';
import { DOCKERODE } from '../src/docker/docker.constants';
import { DockerModule } from '../src/docker/docker.module';
import { DockerService } from '../src/docker/docker.service';
import {
  PLAYER_MANAGEMENT_BOOT_SNAPSHOT,
  type PlayerManagementBootSnapshot,
  resolvePlayerManagementBootSnapshot,
} from '../src/player-management/player-management.boot';
import {
  playerManagementCorsDelegate,
  playerManagementIngress,
} from '../src/player-management/player-management.ingress';
import { PlayerManagementModule } from '../src/player-management/player-management.module';
import { RconAdmissionService } from '../src/servers/rcon-admission.service';
import { ServersModule } from '../src/servers/servers.module';
import { TestOwnershipModule } from './fixtures/process-ownership';
import { assertSafeTestDatabase } from './test-database';

jest.setTimeout(40_000);

/** Test-only neighbor surface to prove adjacent routes are not fenced. */
@Controller('servers/:serverId/player-management-x')
class PlayerManagementNeighborController {
  @Public()
  @Get()
  probe(): { neighbor: true } {
    return { neighbor: true };
  }
}

interface TestApp {
  readonly app: INestApplication;
  readonly downstream: string[];
  readonly reset: () => void;
  readonly expectSilent: () => void;
  readonly expectDockerSilent: () => void;
}

interface BuildOptions {
  readonly enabled: boolean;
  readonly canonicalOrigin: string;
  readonly throttleLimit?: number;
  readonly snapshot?: PlayerManagementBootSnapshot;
}

const VALID_ID = '22222222-2222-4222-8222-222222222222';

describe('Player Management B2.2 Stage 1 HTTP surface (PostgreSQL e2e)', () => {
  let sqlClient: postgres.Sql;
  let offApp: TestApp;
  let invalidApp: TestApp;
  let onApp: TestApp;
  let throttleApp: TestApp;
  let canonicalOrigin: string;
  let adminId: string;
  let modId: string;
  let rosterModId: string;
  let pendingId: string;
  let bannedId: string;
  let mustChangeId: string;
  let userId: string;
  let serverId: string;
  let modCookie: string;
  let rosterModCookie: string;
  let pendingCookie: string;
  let bannedCookie: string;
  let mustChangeCookie: string;
  let userCookie: string;

  const buildApp = async (options: BuildOptions): Promise<TestApp> => {
    const snapshot =
      options.snapshot ??
      Object.freeze({
        enabled: options.enabled,
        writesRequested: process.env.SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED === 'true',
        warnings: Object.freeze([]),
      });
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        ThrottlerModule.forRoot({
          throttlers: [{ ttl: 60_000, limit: options.throttleLimit ?? 1000 }],
        }),
        DbModule,
        DockerModule,
        AuthModule,
        ServersModule,
        PlayerManagementModule.register(options.enabled),
        TestOwnershipModule,
      ],
      controllers: [AppController, PlayerManagementNeighborController],
      providers: [
        { provide: PLAYER_MANAGEMENT_BOOT_SNAPSHOT, useValue: snapshot },
        { provide: APP_FILTER, useClass: ThrottlerExceptionFilter },
        { provide: APP_GUARD, useClass: CsrfOriginGuard },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_GUARD, useClass: PermissionsGuard },
        { provide: APP_GUARD, useClass: ThrottlerGuard },
      ],
    })
      .overrideProvider(DOCKERODE)
      .useValue({ ping: jest.fn().mockResolvedValue(true) })
      .compile();
    const application = moduleFixture.createNestApplication();
    const httpAdapter = application.getHttpAdapter().getInstance() as {
      set: (key: string, value: number) => void;
    };
    httpAdapter.set('trust proxy', 1);
    const downstream: string[] = [];
    application.use(playerManagementIngress(options.enabled, options.canonicalOrigin));
    application.use((req: Request, _res: Response, next: () => void) => {
      downstream.push(req.originalUrl ?? '');
      next();
    });
    application.use(cookieParser());
    application.use(requestIdMiddleware);
    application.enableCors(
      playerManagementCorsDelegate(buildCorsOptions(options.canonicalOrigin, false)),
    );
    application.setGlobalPrefix('api', { exclude: ['/health'] });
    await application.init();

    const db = application.get<DrizzleDB>(DRIZZLE);
    const dbSpies = [
      jest.spyOn(db, 'execute'),
      jest.spyOn(db, 'transaction'),
      jest.spyOn(db, 'select'),
    ];
    const docker = application.get(DockerService);
    const dockerSpies = [
      jest.spyOn(docker, 'ping'),
      jest.spyOn(docker, 'executePlayerRead'),
      jest.spyOn(docker, 'inspectPlayerReadRuntime'),
      jest.spyOn(docker, 'executeRconCommand'),
    ];
    return {
      app: application,
      downstream,
      reset: () => {
        downstream.length = 0;
        for (const spy of [...dbSpies, ...dockerSpies]) spy.mockClear();
      },
      expectSilent: () => {
        for (const spy of [...dbSpies, ...dockerSpies]) expect(spy).not.toHaveBeenCalled();
      },
      expectDockerSilent: () => {
        for (const spy of dockerSpies) expect(spy).not.toHaveBeenCalled();
      },
    };
  };

  const cookieFor = async (
    app: INestApplication,
    id: string,
    username: string,
    temporaryAuth?: boolean,
  ): Promise<string> => {
    const jwt = app.get(JwtService);
    const claims =
      temporaryAuth === true
        ? { sub: id, username, type: 'access', temporaryAuth: true }
        : { sub: id, username, type: 'access' };
    const token = await jwt.signAsync(claims);
    return `access_token=${token}`;
  };

  const expectFixed = (
    response: request.Response,
    status: number,
    error: string,
    message: string,
  ): void => {
    expect(response.status).toBe(status);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(response.body).toEqual({ statusCode: status, error, message });
  };

  const expectBodyless404 = (response: request.Response): void => {
    expect(response.status).toBe(404);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.text ?? '').toBe('');
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    expect(response.headers['access-control-allow-methods']).toBeUndefined();
    expect(response.headers['access-control-allow-headers']).toBeUndefined();
  };

  beforeAll(async () => {
    process.env.JWT_SECRET ??= 'e2e-jwt-secret-must-be-at-least-some-characters-long';
    process.env.JWT_EXPIRES_IN ??= '15m';
    process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
    process.env.CORS_ORIGIN ??= 'http://localhost:3000';
    const databaseUrl = assertSafeTestDatabase();
    process.env.DATABASE_URL = databaseUrl;
    process.env.SERVER_PLAYER_MANAGEMENT_ENABLED = 'true';
    process.env.SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED = 'true';
    canonicalOrigin = getCanonicalCorsOrigin({
      get: (key, fallback) => process.env[key] ?? fallback,
    });
    sqlClient = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    await sqlClient`SELECT 1`;
    const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 8);
    adminId = crypto.randomUUID();
    modId = crypto.randomUUID();
    rosterModId = crypto.randomUUID();
    pendingId = crypto.randomUUID();
    bannedId = crypto.randomUUID();
    mustChangeId = crypto.randomUUID();
    userId = crypto.randomUUID();
    serverId = crypto.randomUUID();
    const db = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    try {
      await db`
        INSERT INTO users (id, email, username, password_hash, role, status, must_change_password)
        VALUES
          (${adminId}, ${`pm-admin-${suffix}@example.com`}, ${`pm-admin-${suffix}`}, 'not-used', 'ADMIN', 'ACTIVE', false),
          (${modId}, ${`pm-mod-${suffix}@example.com`}, ${`pm-mod-${suffix}`}, 'not-used', 'MOD', 'ACTIVE', false),
          (${rosterModId}, ${`pm-rmod-${suffix}@example.com`}, ${`pm-rmod-${suffix}`}, 'not-used', 'MOD', 'ACTIVE', false),
          (${pendingId}, ${`pm-pending-${suffix}@example.com`}, ${`pm-pending-${suffix}`}, 'not-used', 'USER', 'PENDING', false),
          (${bannedId}, ${`pm-banned-${suffix}@example.com`}, ${`pm-banned-${suffix}`}, 'not-used', 'USER', 'BANNED', false),
          (${mustChangeId}, ${`pm-change-${suffix}@example.com`}, ${`pm-change-${suffix}`}, 'not-used', 'ADMIN', 'ACTIVE', true),
          (${userId}, ${`pm-user-${suffix}@example.com`}, ${`pm-user-${suffix}`}, 'not-used', 'USER', 'ACTIVE', false)
      `;
      await db`
        INSERT INTO servers (id, name, provider, version, port, container_id, status, owner_id, access_type, online_mode)
        VALUES (${serverId}, ${`pm-server-${suffix}`}, 'VANILLA', '1.21.1', ${25000 + Math.floor(Math.random() * 1000)}, ${'a'.repeat(64)}, 'RUNNING', ${adminId}, 'OPEN', true)
      `;
      await db`
        INSERT INTO mod_permissions (id, user_id, permission, server_id)
        VALUES (${crypto.randomUUID()}, ${rosterModId}, 'SERVER_PLAYER_ROSTER_READ', ${serverId})
      `;
    } finally {
      await db.end({ timeout: 5 });
    }

    offApp = await buildApp({
      enabled: false,
      canonicalOrigin,
      snapshot: Object.freeze({
        enabled: false,
        writesRequested: true,
        warnings: Object.freeze([]),
      }),
    });
    const invalidSnapshot = resolvePlayerManagementBootSnapshot({
      get: (key) => {
        if (key === 'SERVER_PLAYER_MANAGEMENT_ENABLED') return 'invalid';
        if (key === 'SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED') return 'true';
        return undefined;
      },
    });
    invalidApp = await buildApp({
      enabled: false,
      canonicalOrigin,
      snapshot: invalidSnapshot,
    });
    onApp = await buildApp({
      enabled: true,
      canonicalOrigin,
      snapshot: Object.freeze({
        enabled: true,
        writesRequested: true,
        warnings: Object.freeze([]),
      }),
    });
    throttleApp = await buildApp({
      enabled: true,
      canonicalOrigin,
      throttleLimit: 1,
      snapshot: Object.freeze({
        enabled: true,
        writesRequested: true,
        warnings: Object.freeze([]),
      }),
    });
    for (const target of [onApp, throttleApp]) {
      target.app.get(RconAdmissionService).markProvisionedAfterBoot(serverId);
    }
    modCookie = await cookieFor(onApp.app, modId, `pm-mod-${suffix}`);
    rosterModCookie = await cookieFor(onApp.app, rosterModId, `pm-rmod-${suffix}`);
    pendingCookie = await cookieFor(onApp.app, pendingId, `pm-pending-${suffix}`);
    bannedCookie = await cookieFor(onApp.app, bannedId, `pm-banned-${suffix}`);
    mustChangeCookie = await cookieFor(onApp.app, mustChangeId, `pm-change-${suffix}`);
    userCookie = await cookieFor(onApp.app, userId, `pm-user-${suffix}`);
  });

  beforeEach(() => {
    for (const target of [offApp, invalidApp, onApp, throttleApp]) {
      if (target !== undefined) target.reset();
    }
  });

  afterAll(async () => {
    for (const target of [offApp, invalidApp, onApp, throttleApp]) {
      if (target !== undefined) await target.app.close();
    }
    if (sqlClient !== undefined) {
      await sqlClient`
        DELETE FROM mod_permissions WHERE user_id = ${rosterModId}
      `.catch(() => undefined);
      await sqlClient`DELETE FROM servers WHERE id = ${serverId}`.catch(() => undefined);
      await sqlClient`
        DELETE FROM users WHERE id IN (${adminId}, ${modId}, ${rosterModId}, ${pendingId}, ${bannedId}, ${mustChangeId}, ${userId})
      `.catch(() => undefined);
      await sqlClient.end({ timeout: 5 });
    }
  });

  it('returns uniform bodyless no-store 404 for off and invalid flags before parser/auth/DB/Docker', async () => {
    const online = `/api/servers/${serverId}/player-management/online`;
    const whitelist = `/api/servers/${serverId}/player-management/whitelist`;
    const paths = [
      '/api/servers/abc/player-management',
      online,
      whitelist,
      '/api/servers/not-a-uuid/player-management/status',
      '/API/servers/abc/Player-Management/online',
      '/api/servers//abc//player-management/',
      '/api/servers/abc/player%2Dmanagement/online',
      `/api/servers/${serverId}/player-management/online/`,
      `/api/servers/${serverId}/player-management/online?x=1`,
    ];
    for (const target of [offApp, invalidApp]) {
      target.reset();
      for (const path of paths) {
        const get = await request(target.app.getHttpServer())
          .get(path)
          .set('Cookie', 'access_token=forged')
          .set('Origin', canonicalOrigin);
        expectBodyless404(get);
        const post = await request(target.app.getHttpServer())
          .post(path)
          .set('Content-Type', 'application/json')
          .send('{malformed');
        expectBodyless404(post);
        const del = await request(target.app.getHttpServer()).delete(path);
        expectBodyless404(del);
        const head = await request(target.app.getHttpServer()).head(path);
        expectBodyless404(head);
        const preflight = await request(target.app.getHttpServer())
          .options(path)
          .set('Origin', canonicalOrigin)
          .set('Access-Control-Request-Method', 'GET')
          .set('Access-Control-Request-Headers', 'X-Request-Id');
        expectBodyless404(preflight);
      }
      expect(target.downstream).toEqual([]);
      target.expectSilent();
    }
  });

  it('leaves neighbor routes and info flowing in both states', async () => {
    for (const target of [offApp, invalidApp, onApp]) {
      const neighbor = await request(target.app.getHttpServer())
        .get(`/api/servers/${serverId}/player-management-x`)
        .expect(200);
      expect(neighbor.body).toEqual({ neighbor: true });
      const info = await request(target.app.getHttpServer()).get('/api/info').expect(200);
      expect(info.body.capabilities.servers).toBeDefined();
      expect(target.downstream).toEqual([
        `/api/servers/${serverId}/player-management-x`,
        '/api/info',
      ]);
    }
  });

  it('exposes boot playerManagement capability and always playerManagementWrites=false', async () => {
    for (const [target, expected] of [
      [offApp, false],
      [invalidApp, false],
      [onApp, true],
    ] as const) {
      const info = await request(target.app.getHttpServer()).get('/api/info').expect(200);
      expect(info.body.capabilities.servers.playerManagement).toBe(expected);
      expect(info.body.capabilities.servers.playerManagementWrites).toBe(false);
    }
  });

  it('omits Player Management Swagger when off/invalid and documents only the two GETs when on', async () => {
    for (const target of [offApp, invalidApp]) {
      const document = SwaggerModule.createDocument(
        target.app,
        new DocumentBuilder().setTitle('test').setVersion('1').build(),
      );
      const paths = Object.keys(document.paths);
      expect(paths.some((path) => path.toLowerCase().includes('/player-management/'))).toBe(false);
      expect(paths).toContain('/api/info');
    }
    const document = SwaggerModule.createDocument(
      onApp.app,
      new DocumentBuilder().setTitle('test').setVersion('1').addCookieAuth('access_token').build(),
    );
    const playerPaths = Object.keys(document.paths).filter((path) =>
      path.toLowerCase().includes('/player-management/'),
    );
    expect(playerPaths.sort()).toEqual([
      '/api/servers/{id}/player-management/online',
      '/api/servers/{id}/player-management/whitelist',
    ]);
    for (const path of playerPaths) {
      const item = document.paths[path];
      expect(item).toBeDefined();
      expect(Object.keys(item ?? {})).toEqual(['get']);
      expect(JSON.stringify(item)).toContain('access_token');
    }
  });

  it('normal production build admits the shape but denies with 409 unsupported and zero Docker exec', async () => {
    for (const path of ['online', 'whitelist']) {
      onApp.reset();
      const adminCookie = await cookieFor(onApp.app, adminId, 'pm-admin');
      const response = await request(onApp.app.getHttpServer())
        .get(`/api/servers/${serverId}/player-management/${path}`)
        .set('Cookie', adminCookie)
        .set('Origin', canonicalOrigin);
      expectFixed(response, 409, 'PlayerCapabilityUnsupported', 'Player read profile unsupported');
      expect(response.headers['access-control-allow-origin']).toBe(canonicalOrigin);
      expect(response.headers['access-control-allow-credentials']).toBe('true');
      expect(response.headers.vary).toContain('Origin');
      expect(response.headers['access-control-expose-headers']).toContain('Retry-After');
      expect(response.headers['access-control-expose-headers']).toContain('X-Request-Id');
      expect(response.headers['x-request-id']).toEqual(expect.any(String));
      expect(onApp.downstream).toEqual([`/api/servers/${serverId}/player-management/${path}`]);
      onApp.expectDockerSilent();
    }
  });

  it('returns fixed 409 unsupported for granted MOD roster and 403 for MOD whitelist/user/no-grant', async () => {
    onApp.reset();
    const online = `/api/servers/${serverId}/player-management/online`;
    const whitelist = `/api/servers/${serverId}/player-management/whitelist`;
    const roster = await request(onApp.app.getHttpServer())
      .get(online)
      .set('Cookie', rosterModCookie);
    expectFixed(roster, 409, 'PlayerCapabilityUnsupported', 'Player read profile unsupported');
    const modWhitelist = await request(onApp.app.getHttpServer())
      .get(whitelist)
      .set('Cookie', rosterModCookie);
    expectFixed(modWhitelist, 403, 'FORBIDDEN', 'Player read forbidden');
    const modNoGrant = await request(onApp.app.getHttpServer())
      .get(online)
      .set('Cookie', modCookie);
    expectFixed(modNoGrant, 403, 'FORBIDDEN', 'Player read forbidden');
    const user = await request(onApp.app.getHttpServer()).get(online).set('Cookie', userCookie);
    expectFixed(user, 403, 'FORBIDDEN', 'Player read forbidden');
    const missingServer = await request(onApp.app.getHttpServer())
      .get(`/api/servers/${VALID_ID}/player-management/online`)
      .set('Cookie', await cookieFor(onApp.app, adminId, 'pm-admin'));
    expectFixed(missingServer, 404, 'NOT_FOUND', 'Not Found');
  });

  it('normalizes cookie auth and account-state guard failures with fixed envelopes', async () => {
    onApp.reset();
    const online = `/api/servers/${serverId}/player-management/online`;
    const missing = await request(onApp.app.getHttpServer()).get(online);
    expectFixed(missing, 401, 'UNAUTHORIZED', 'Authentication required');
    const forged = await request(onApp.app.getHttpServer())
      .get(online)
      .set('Cookie', 'access_token=forged');
    expectFixed(forged, 401, 'UNAUTHORIZED', 'Authentication required');
    for (const [cookie, code] of [
      [pendingCookie, 'AccountPending'],
      [bannedCookie, 'AccountBanned'],
    ] as const) {
      const response = await request(onApp.app.getHttpServer()).get(online).set('Cookie', cookie);
      expectFixed(response, 403, code, 'Player read forbidden');
      expect(response.headers['cache-control']).toBe('no-store');
    }
    const mustChange = await request(onApp.app.getHttpServer())
      .get(online)
      .set('Cookie', mustChangeCookie);
    expectFixed(mustChange, 401, 'UNAUTHORIZED', 'Authentication required');
    const temporary = await request(onApp.app.getHttpServer())
      .get(online)
      .set('Cookie', await cookieFor(onApp.app, mustChangeId, 'pm-change', true));
    expectFixed(temporary, 403, 'PasswordChangeRequired', 'Player read forbidden');
  });

  it('returns fixed 400 at ingress for bad ID/query/framing/override before auth/DB/Docker', async () => {
    const online = `/api/servers/${serverId}/player-management/online`;
    const badRequests: (() => request.Test)[] = [
      () =>
        request(onApp.app.getHttpServer()).get('/api/servers/not-a-uuid/player-management/online'),
      () =>
        request(onApp.app.getHttpServer()).get(
          '/api/servers/AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA/player-management/online',
        ),
      () => request(onApp.app.getHttpServer()).get(`${online}?x=1`),
      () => request(onApp.app.getHttpServer()).get(online).set('Content-Length', '1').send('x'),
      () => request(onApp.app.getHttpServer()).get(online).set('Transfer-Encoding', 'chunked'),
      () => request(onApp.app.getHttpServer()).get(online).set('Content-Encoding', 'gzip'),
      () => request(onApp.app.getHttpServer()).get(online).set('X-HTTP-Method-Override', 'GET'),
      () => request(onApp.app.getHttpServer()).get(online).set('X-HTTP-Method', 'POST'),
      () => request(onApp.app.getHttpServer()).get(online).set('X-Method-Override', 'DELETE'),
    ];
    for (const makeRequest of badRequests) {
      const response = await makeRequest();
      expectFixed(response, 400, 'BAD_REQUEST', 'Invalid player read request');
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
    }
    expect(onApp.downstream).toEqual([]);
    onApp.expectSilent();
  });

  it('returns fixed 403 at ingress for disallowed Origin before auth/DB/Docker', async () => {
    const response = await request(onApp.app.getHttpServer())
      .get(`/api/servers/${serverId}/player-management/online`)
      .set('Origin', 'https://evil.example');
    expectFixed(response, 403, 'FORBIDDEN', 'Player read forbidden');
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    expect(onApp.downstream).toEqual([]);
    onApp.expectSilent();
  });

  it('handles valid preflight 204 and invalid preflight bodyless 404 without guards/DB', async () => {
    const online = `/api/servers/${serverId}/player-management/online`;
    const valid = await request(onApp.app.getHttpServer())
      .options(online)
      .set('Origin', canonicalOrigin)
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'X-Request-Id');
    expect(valid.status).toBe(204);
    expect(valid.text ?? '').toBe('');
    expect(valid.headers['cache-control']).toBe('no-store');
    expect(valid.headers['access-control-allow-origin']).toBe(canonicalOrigin);
    expect(valid.headers['access-control-allow-credentials']).toBe('true');
    expect(valid.headers['access-control-allow-methods']).toBe('GET');
    expect(valid.headers['access-control-allow-headers']).toBe('X-Request-Id');
    expect(valid.headers.vary).toContain('Access-Control-Request-Method');
    const invalid = await request(onApp.app.getHttpServer())
      .options(online)
      .set('Origin', canonicalOrigin)
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'Authorization');
    expectBodyless404(invalid);
    expect(onApp.downstream).toEqual([]);
    onApp.expectSilent();
  });

  it('returns bodyless 404 for HEAD, unsupported methods, aliases and unknown paths', async () => {
    const online = `/api/servers/${serverId}/player-management/online`;
    const aliasPaths = [
      `/API/servers/${serverId}/player-management/online`,
      `/api/servers/${serverId}/Player-Management/online`,
      `/api/servers/${serverId}/player-management/status`,
      `/api/servers/${serverId}/player-management/write`,
      `/api/servers/${serverId}/player-management/online/`,
      `/api/servers/${serverId}/player-management/online/extra`,
      `/api/servers/${serverId}/player-management`,
      `/api/servers/${serverId}%2Fabc/player-management/online`,
      `/api/servers/${serverId}/player%2Dmanagement/online`,
      `/api/servers/${serverId}/player-management/online%2Fextra`,
      `/api/servers/${serverId}/player-management%2Fonline`,
      '/api/servers/%E0%A4%A/player-management/online',
    ];
    for (const path of aliasPaths) {
      expectBodyless404(await request(onApp.app.getHttpServer()).get(path));
    }
    for (const method of ['post', 'put', 'patch', 'delete', 'head'] as const) {
      const response =
        method === 'post' || method === 'put' || method === 'patch'
          ? await request(onApp.app.getHttpServer())[method](online).send('{bad')
          : await request(onApp.app.getHttpServer())[method](online);
      expectBodyless404(response);
    }
    expect(onApp.downstream).toEqual([]);
    onApp.expectSilent();
  });

  it('returns filtered 429 RATE_LIMITED with Retry-After when the IP window is exhausted', async () => {
    const adminCookie = await cookieFor(onApp.app, adminId, 'pm-admin');
    const online = `/api/servers/${serverId}/player-management/online`;
    const first = await request(throttleApp.app.getHttpServer())
      .get(online)
      .set('Cookie', adminCookie)
      .set('Origin', canonicalOrigin);
    expectFixed(first, 409, 'PlayerCapabilityUnsupported', 'Player read profile unsupported');
    const second = await request(throttleApp.app.getHttpServer())
      .get(online)
      .set('Cookie', adminCookie)
      .set('Origin', canonicalOrigin);
    expectFixed(second, 429, 'RATE_LIMITED', 'Too many requests');
    expect(second.headers['retry-after']).toBe('60');
    expect(second.headers['access-control-allow-origin']).toBe(canonicalOrigin);
    expect(second.headers['access-control-expose-headers']).toContain('Retry-After');
  });
});
