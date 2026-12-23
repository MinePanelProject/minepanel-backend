/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
/**
 * B1 Phase 2 flag-off ingress, real Nest/Express bootstrap (PostgreSQL e2e).
 *
 * The dedicated `/api/servers/:id/player-management` subtree must be a uniform
 * bodyless no-store 404 before body parsing, guards, DB or Docker when
 * `SERVER_PLAYER_MANAGEMENT_ENABLED=false`. A test-only downstream trap
 * controller/middleware would touch SQL and Docker if reached; neighbor routes
 * must keep flowing to the real router.
 */
import 'reflect-metadata';
import { All, Controller, type INestApplication, Inject } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ApiExcludeController, DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test, type TestingModule } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import cookieParser from 'cookie-parser';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import request from 'supertest';
import { AppController } from '../src/app.controller';
import { AuthModule } from '../src/auth/auth.module';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../src/auth/guards/permissions.guard';
import { RolesGuard } from '../src/auth/guards/roles.guard';
import { Public } from '../src/common/decorators/public.decorator';
import { ThrottlerExceptionFilter } from '../src/common/filters/throttler-exception.filter';
import { CsrfOriginGuard } from '../src/common/guards/csrf-origin.guard';
import { DbModule, DRIZZLE, type DrizzleDB } from '../src/db/db.module';
import { DockerModule } from '../src/docker/docker.module';
import { DockerService } from '../src/docker/docker.service';
import { playerManagementIngress } from '../src/player-management/player-management.ingress';
import { ServersModule } from '../src/servers/servers.module';
import { TestOwnershipModule } from './fixtures/process-ownership';
import { assertSafeTestDatabase } from './test-database';

jest.setTimeout(30_000);

let trapHits = 0;

/** Test-only downstream trap: never a shipped route. */
@ApiExcludeController()
@Controller('servers/:serverId/player-management')
class PlayerManagementTrapController {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    @Inject(DockerService) private readonly docker: DockerService,
  ) {}

  @Public()
  @All()
  async trap(): Promise<{ reached: 'trap' }> {
    trapHits += 1;
    await this.db.execute(sql`SELECT 1`);
    await this.docker.ping();
    return { reached: 'trap' };
  }

  @Public()
  @All('*rest')
  async trapRest(): Promise<{ reached: 'trap' }> {
    trapHits += 1;
    await this.db.execute(sql`SELECT 1`);
    await this.docker.ping();
    return { reached: 'trap' };
  }
}

describe('Player Management floor-off ingress (PostgreSQL e2e)', () => {
  let app: INestApplication;
  let sqlClient: postgres.Sql;
  let dbSpies: jest.SpyInstance[];
  let dockerSpies: jest.SpyInstance[];
  const downstream: string[] = [];

  const buildApp = async (enabled: boolean): Promise<INestApplication> => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        ThrottlerModule.forRoot({ throttlers: [{ ttl: 60_000, limit: 10 }] }),
        DbModule,
        DockerModule,
        AuthModule,
        ServersModule,
        TestOwnershipModule,
      ],
      controllers: [AppController, PlayerManagementTrapController],
      providers: [
        { provide: APP_FILTER, useClass: ThrottlerExceptionFilter },
        { provide: APP_GUARD, useClass: CsrfOriginGuard },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_GUARD, useClass: PermissionsGuard },
        { provide: APP_GUARD, useClass: ThrottlerGuard },
      ],
    }).compile();
    const application = moduleFixture.createNestApplication();
    // Same order as main.ts: dedicated subtree ingress before body parsing.
    application.use(playerManagementIngress(enabled));
    application.use(cookieParser());
    // Downstream trap: any request that survives the ingress reaches this.
    application.use((req: { originalUrl?: string }, _res: unknown, next: () => void) => {
      downstream.push(req.originalUrl ?? '');
      next();
    });
    application.setGlobalPrefix('api', { exclude: ['/health'] });
    await application.init();
    return application;
  };

  beforeAll(async () => {
    const url = assertSafeTestDatabase();
    process.env.DATABASE_URL = url;
    process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
    sqlClient = postgres(url, { max: 1, onnotice: () => {} });
    await sqlClient`SELECT 1`;
    app = await buildApp(false);
    const db = app.get<DrizzleDB>(DRIZZLE);
    dbSpies = [jest.spyOn(db, 'execute'), jest.spyOn(db, 'transaction'), jest.spyOn(db, 'select')];
    const docker = app.get(DockerService);
    dockerSpies = [
      jest.spyOn(docker, 'ping'),
      jest.spyOn(docker, 'executePlayerRead'),
      jest.spyOn(docker, 'inspectRuntimeTarget'),
      jest.spyOn(docker, 'executeRconCommand'),
    ];
  });

  beforeEach(() => {
    trapHits = 0;
    downstream.length = 0;
    for (const spy of [...(dbSpies ?? []), ...(dockerSpies ?? [])]) spy.mockClear();
  });

  afterAll(async () => {
    for (const spy of [...(dbSpies ?? []), ...(dockerSpies ?? [])]) spy.mockRestore();
    if (app !== undefined) await app.close();
    await sqlClient.end({ timeout: 5 });
  });

  const expectSilent = (): void => {
    expect(trapHits).toBe(0);
    for (const spy of [...dbSpies, ...dockerSpies]) expect(spy).not.toHaveBeenCalled();
  };

  it('returns uniform bodyless no-store 404 for all methods, malformed bodies and preflight', async () => {
    const paths = [
      '/api/servers/abc/player-management',
      '/api/servers/abc/player-management/roster',
      '/api/servers/not-a-uuid/player-management/whitelist',
      '/API/servers/abc/Player-Management/roster',
      '/api/servers//abc//player-management/',
      '/api/servers/abc/player%2Dmanagement',
    ];
    for (const path of paths) {
      const get = await request(app.getHttpServer()).get(path).set('Cookie', 'access_token=forged');
      expect(get.status).toBe(404);
      expect(get.headers['cache-control']).toBe('no-store');
      expect(get.text).toBe('');
      const malformed = await request(app.getHttpServer())
        .post(path)
        .set('Content-Type', 'application/json')
        .set('Cookie', 'access_token=forged')
        .send('{malformed');
      expect(malformed.status).toBe(404);
      expect(malformed.headers['cache-control']).toBe('no-store');
      expect(malformed.text).toBe('');
      const preflight = await request(app.getHttpServer())
        .options(path)
        .set('Origin', 'https://app.example')
        .set('Access-Control-Request-Method', 'GET');
      expect(preflight.status).toBe(404);
      expect(preflight.headers['cache-control']).toBe('no-store');
      expect(preflight.text).toBe('');
      const del = await request(app.getHttpServer()).delete(path);
      expect(del.status).toBe(404);
      expect(del.headers['cache-control']).toBe('no-store');
      expect(del.text).toBe('');
      const patch = await request(app.getHttpServer())
        .patch(path)
        .set('Content-Type', 'application/json')
        .send('{}');
      expect(patch.status).toBe(404);
    }
    expect(downstream).toEqual([]);
    expectSilent();
  });

  it('leaves neighbor routes flowing to the router', async () => {
    for (const path of [
      '/api/servers/abc/players/summary',
      '/api/servers/abc/console',
      '/api/servers/abc/schedule',
      '/api/servers/abc/player-managementx',
      '/api/info',
    ]) {
      const response = await request(app.getHttpServer()).get(path);
      expect(response.status).not.toBe(500);
    }
    expect(downstream).toEqual([
      '/api/servers/abc/players/summary',
      '/api/servers/abc/console',
      '/api/servers/abc/schedule',
      '/api/servers/abc/player-managementx',
      '/api/info',
    ]);
    expect(trapHits).toBe(0);
  });

  it('exposes no player-management capability or Swagger surface', async () => {
    const info = await request(app.getHttpServer()).get('/api/info').expect(200);
    expect(info.body.capabilities.servers).toBeDefined();
    expect(Object.keys(info.body.capabilities.servers)).not.toContain('playerManagement');
    expect(Object.keys(info.body.capabilities.servers)).not.toContain('playerManagementWrites');
    expect(JSON.stringify(info.body)).not.toContain('playerManagement');

    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().setTitle('test').setVersion('1').build(),
    );
    const paths = Object.keys(document.paths);
    expect(paths.some((path) => path.toLowerCase().includes('player-management'))).toBe(false);
    expect(paths).toContain('/api/info');
  });

  it('passes the subtree only to the trap once the flag is enabled (no shipped route exists)', async () => {
    const enabledApp = await buildApp(true);
    try {
      const response = await request(enabledApp.getHttpServer())
        .get('/api/servers/abc/player-management')
        .expect(200);
      expect(response.body).toEqual({ reached: 'trap' });
    } finally {
      await enabledApp.close();
    }
  });
});
