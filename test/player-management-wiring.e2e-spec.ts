/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
/**
 * B2.2 production boot wiring e2e (Argus P2-2): exercises the real
 * `AppModule.forRoot` -> main.ts-equivalent ingress/guards/filters -> `setupSwagger`
 * path with both flag states built sequentially from explicit boot snapshots
 * (no global env mutation), against a real migrated PostgreSQL test database.
 * Off: bodyless no-store 404, `/api/info` false/false, Swagger omits the family.
 * On: `/api/info` true/false, both GETs behind real guards (fixed 401/fixed 409
 * with empty sealed registry and zero live proof/Docker work), Swagger only the
 * two GET paths.
 */
import 'reflect-metadata';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import postgres from 'postgres';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { buildCorsOptions } from '../src/common/cors-options';
import { getCanonicalCorsOrigin } from '../src/common/cors-origin';
import { DbExceptionFilter } from '../src/common/filters/db-exception.filter';
import { requestIdMiddleware } from '../src/common/request-id.middleware';
import { DRIZZLE, type DrizzleDB } from '../src/db/db.module';
import { DOCKERODE } from '../src/docker/docker.constants';
import { DockerService } from '../src/docker/docker.service';
import {
  type PlayerManagementBootSnapshot,
  resolvePlayerManagementBootSnapshot,
} from '../src/player-management/player-management.boot';
import {
  playerManagementCorsDelegate,
  playerManagementIngress,
} from '../src/player-management/player-management.ingress';
import { PlayerReadService } from '../src/player-management/player-read.service';
import { DockerPlayerReadProofSource } from '../src/player-management/player-read-proof-source';
import { ProcessOwnership, type ProcessOwnershipLogger } from '../src/servers/process-ownership';
import { RconAdmissionService } from '../src/servers/rcon-admission.service';
import { setupSwagger } from '../src/swagger';
import { assertSafeTestDatabase } from './test-database';

jest.setTimeout(120_000);

const CANONICAL_ORIGIN = 'http://localhost:3000';
const TEST_CONTAINER_ID = 'a'.repeat(64);
const SILENT_LOGGER: ProcessOwnershipLogger = { log: () => {}, warn: () => {}, error: () => {} };

const snapshotFor = (enabled: boolean): PlayerManagementBootSnapshot =>
  resolvePlayerManagementBootSnapshot({
    get: (key) => {
      if (key === 'SERVER_PLAYER_MANAGEMENT_ENABLED') return enabled ? 'true' : 'false';
      if (key === 'SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED') return 'false';
      return undefined;
    },
  });

interface WiringApp {
  readonly app: INestApplication;
  readonly configService: ConfigService;
  readonly adminCookie: string;
  readonly resetSpies: () => void;
  readonly expectServiceAndDockerSilent: () => void;
  readonly expectProofAndDockerSilent: () => void;
}

describe('Player Management B2.2 production boot wiring (PostgreSQL e2e)', () => {
  let databaseUrl: string;
  let sqlClient: postgres.Sql;
  let adminId: string;
  let serverId: string;
  let enabledApp: WiringApp;
  let ownership: ProcessOwnership | undefined;
  let disabledApp: WiringApp;

  const buildWiringApp = async (
    databaseUrl: string,
    enabled: boolean,
    adminIdForCookie: string,
  ): Promise<{ wiring: WiringApp; ownership: ProcessOwnership }> => {
    const snapshot = snapshotFor(enabled);
    const configService = new ConfigService({
      DATABASE_URL: databaseUrl,
      SERVER_PLAYER_MANAGEMENT_ENABLED: enabled ? 'true' : 'false',
      SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED: 'false',
      SWAGGER_ENABLED: 'true',
      NODE_ENV: 'test',
      PANEL_NAME: 'MinePanel',
      PANEL_DESCRIPTION: 'MinePanel Player Management wiring e2e',
      PANEL_VERSION: '1.0.0',
      CORS_ORIGIN: CANONICAL_ORIGIN,
      JWT_SECRET: 'player-management-wiring-e2e-secret-at-least-32-chars',
      JWT_EXPIRES_IN: '15m',
      ENCRYPTION_KEY: '0'.repeat(64),
      SETUP_TOKEN: 'wiring-e2e-fixture-setup-token',
    });
    const ownership = new ProcessOwnership({
      databaseUrl,
      logger: SILENT_LOGGER,
      connectTimeoutSeconds: 5,
    });
    const startup = await ownership.startup();
    if (!startup.ok) throw new Error(`ProcessOwnership startup failed: ${startup.reason}`);

    const dockerode = {
      ping: jest.fn().mockResolvedValue(true),
      listContainers: jest.fn().mockResolvedValue([]),
      getContainer: jest.fn().mockReturnValue({
        inspect: jest.fn().mockResolvedValue({
          Id: TEST_CONTAINER_ID,
          Name: '/pm-wiring-server',
          Config: { Image: 'minecraft:1.21.1' },
          State: { Status: 'running', Running: true, StartedAt: '2026-01-01T00:00:00.000000000Z' },
          RestartCount: 0,
        }),
      }),
    };
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forRoot(ownership, performance.now() - 120_000, snapshot)],
    })
      .overrideProvider(ConfigService)
      .useValue(configService)
      .overrideProvider(DOCKERODE)
      .useValue(dockerode)
      .compile();

    const app = moduleRef.createNestApplication();
    const httpAdapter = app.getHttpAdapter().getInstance() as {
      set: (key: string, value: number) => void;
    };
    httpAdapter.set('trust proxy', 1);
    const canonicalOrigin = getCanonicalCorsOrigin(configService);
    app.use(playerManagementIngress(snapshot.enabled, canonicalOrigin));
    app.use(cookieParser());
    app.use(requestIdMiddleware);
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
    );
    app.useGlobalFilters(new DbExceptionFilter());
    app.enableCors(playerManagementCorsDelegate(buildCorsOptions(canonicalOrigin, false)));
    app.setGlobalPrefix('api', { exclude: ['/health'] });
    setupSwagger(app, configService, snapshot.enabled);
    await app.init();

    const db = app.get<DrizzleDB>(DRIZZLE);
    const dbSpies = [
      jest.spyOn(db, 'execute'),
      jest.spyOn(db, 'transaction'),
      jest.spyOn(db, 'select'),
    ];
    const dockerService = app.get(DockerService);
    const dockerSpies = [
      jest.spyOn(dockerService, 'ping'),
      jest.spyOn(dockerService, 'executePlayerRead'),
      jest.spyOn(dockerService, 'inspectPlayerReadRuntime'),
      jest.spyOn(dockerService, 'executeRconCommand'),
    ];
    const proofSpy = jest.spyOn(app.get(DockerPlayerReadProofSource), 'inspect');
    const service = app.get(PlayerReadService);
    const serviceSpy = jest.spyOn(service, 'executePlayerRead');
    const admission = app.get(RconAdmissionService);
    const admissionSpies = [
      jest.spyOn(admission, 'reserve'),
      jest.spyOn(admission, 'handoff'),
      jest.spyOn(admission, 'finish'),
      jest.spyOn(admission, 'cancelUnused'),
    ];
    const allSpies = [...dbSpies, ...dockerSpies, proofSpy, serviceSpy, ...admissionSpies];
    const resetSpies = (): void => {
      for (const spy of allSpies) spy.mockClear();
    };
    resetSpies();
    const jwt = app.get(JwtService);
    const token = await jwt.signAsync({
      sub: adminIdForCookie,
      username: 'pm-wiring-admin',
      type: 'access',
    });
    const adminCookie = `access_token=${token}`;
    return {
      ownership,
      wiring: {
        app,
        configService,
        adminCookie,
        resetSpies,
        expectServiceAndDockerSilent: () => {
          expect(serviceSpy).not.toHaveBeenCalled();
          expect(proofSpy).not.toHaveBeenCalled();
          for (const spy of [...dockerSpies, ...admissionSpies]) {
            expect(spy).not.toHaveBeenCalled();
          }
        },
        expectProofAndDockerSilent: () => {
          expect(serviceSpy).toHaveBeenCalledTimes(1);
          expect(proofSpy).not.toHaveBeenCalled();
          for (const spy of [...dockerSpies, ...admissionSpies]) {
            expect(spy).not.toHaveBeenCalled();
          }
        },
      },
    };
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
    expect(response.headers['access-control-allow-credentials']).toBeUndefined();
  };

  beforeAll(async () => {
    databaseUrl = assertSafeTestDatabase();
    sqlClient = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    await sqlClient`SELECT 1`;
    const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 8);
    adminId = crypto.randomUUID();
    serverId = crypto.randomUUID();
    const basePort = 28000 + Math.floor(Math.random() * 900);
    await sqlClient`
      INSERT INTO users (id, email, username, password_hash, role, status, must_change_password)
      VALUES (${adminId}, ${`pm-wiring-${suffix}@example.com`}, ${`pm-wiring-${suffix}`}, 'not-used', 'ADMIN', 'ACTIVE', false)
    `;
    await sqlClient`
      INSERT INTO servers (id, name, provider, version, port, container_id, status, owner_id, access_type, online_mode)
      VALUES (${serverId}, ${`pm-wiring-${suffix}`}, 'VANILLA', '1.21.1', ${basePort}, ${TEST_CONTAINER_ID}, 'RUNNING', ${adminId}, 'OPEN', true)
    `;
  });

  afterAll(async () => {
    if (sqlClient !== undefined) {
      await sqlClient`DELETE FROM servers WHERE id = ${serverId}`.catch(() => undefined);
      await sqlClient`DELETE FROM users WHERE id = ${adminId}`.catch(() => undefined);
      await sqlClient.end({ timeout: 5 });
    }
  });

  describe('flag off', () => {
    beforeAll(async () => {
      const built = await buildWiringApp(databaseUrl, false, adminId);
      disabledApp = built.wiring;
      ownership = built.ownership;
    });

    afterAll(async () => {
      await disabledApp.app.close();
      if (ownership !== undefined) await ownership.teardown();
      ownership = undefined;
    });

    it('returns bodyless no-store 404 on the dedicated subtree before DB/Docker/service work', async () => {
      disabledApp.resetSpies();
      for (const route of ['online', 'whitelist']) {
        const response = await request(disabledApp.app.getHttpServer())
          .get(`/api/servers/${serverId}/player-management/${route}`)
          .set('Cookie', disabledApp.adminCookie)
          .set('Origin', CANONICAL_ORIGIN);
        expectBodyless404(response);
      }
      disabledApp.expectServiceAndDockerSilent();
    });

    it('reports playerManagement=false and playerManagementWrites=false on /api/info', async () => {
      const info = await request(disabledApp.app.getHttpServer()).get('/api/info').expect(200);
      expect(info.body.capabilities.servers.playerManagement).toBe(false);
      expect(info.body.capabilities.servers.playerManagementWrites).toBe(false);
    });

    it('omits the Player Management family from the served Swagger document', async () => {
      const spec = await request(disabledApp.app.getHttpServer()).get('/docs-json').expect(200);
      const paths = Object.keys(spec.body.paths as Record<string, unknown>);
      expect(paths.some((path) => path.toLowerCase().includes('/player-management/'))).toBe(false);
      expect(paths).toContain('/api/info');
    });
  });

  describe('flag on', () => {
    beforeAll(async () => {
      const built = await buildWiringApp(databaseUrl, true, adminId);
      enabledApp = built.wiring;
      ownership = built.ownership;
    });

    afterAll(async () => {
      await enabledApp.app.close();
      if (ownership !== undefined) await ownership.teardown();
      ownership = undefined;
    });

    it('reports playerManagement=true and playerManagementWrites=false on /api/info', async () => {
      const info = await request(enabledApp.app.getHttpServer()).get('/api/info').expect(200);
      expect(info.body.capabilities.servers.playerManagement).toBe(true);
      expect(info.body.capabilities.servers.playerManagementWrites).toBe(false);
    });

    it('registers exactly the two GETs behind real guards with fixed 401 unauthenticated', async () => {
      enabledApp.resetSpies();
      for (const route of ['online', 'whitelist']) {
        const response = await request(enabledApp.app.getHttpServer())
          .get(`/api/servers/${serverId}/player-management/${route}`)
          .set('Origin', CANONICAL_ORIGIN);
        expectFixed(response, 401, 'UNAUTHORIZED', 'Authentication required');
      }
      enabledApp.expectServiceAndDockerSilent();
    });

    it('returns fixed 409 PlayerCapabilityUnsupported on the normal build with zero live proof/Docker', async () => {
      for (const route of ['online', 'whitelist']) {
        enabledApp.resetSpies();
        const response = await request(enabledApp.app.getHttpServer())
          .get(`/api/servers/${serverId}/player-management/${route}`)
          .set('Cookie', enabledApp.adminCookie)
          .set('Origin', CANONICAL_ORIGIN);
        expectFixed(
          response,
          409,
          'PlayerCapabilityUnsupported',
          'Player read profile unsupported',
        );
        expect(response.headers['access-control-allow-origin']).toBe(CANONICAL_ORIGIN);
        expect(response.headers['access-control-allow-credentials']).toBe('true');
        expect(response.headers.vary).toContain('Origin');
        expect(response.headers['access-control-expose-headers']).toContain('Retry-After');
        expect(response.headers['access-control-expose-headers']).toContain('X-Request-Id');
        enabledApp.expectProofAndDockerSilent();
      }
    });

    it('serves Swagger with only the two GET player-management paths', async () => {
      const spec = await request(enabledApp.app.getHttpServer()).get('/docs-json').expect(200);
      const paths = Object.keys(spec.body.paths as Record<string, unknown>);
      const playerPaths = paths.filter((path) =>
        path.toLowerCase().includes('/player-management/'),
      );
      expect(playerPaths.sort()).toEqual([
        '/api/servers/{id}/player-management/online',
        '/api/servers/{id}/player-management/whitelist',
      ]);
      for (const playerPath of playerPaths) {
        const item = (spec.body.paths as Record<string, Record<string, unknown>>)[playerPath];
        expect(Object.keys(item ?? {})).toEqual(['get']);
        expect(JSON.stringify(item)).toContain('access_token');
      }
    });
  });
});
