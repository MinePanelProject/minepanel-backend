/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import 'reflect-metadata';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fsp from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import postgres from 'postgres';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { AuditService } from '../src/audit/audit.service';
import { buildCorsOptions } from '../src/common/cors-options';
import { getCanonicalCorsOrigin } from '../src/common/cors-origin';
import { DbExceptionFilter } from '../src/common/filters/db-exception.filter';
import { requestIdMiddleware } from '../src/common/request-id.middleware';
import { DRIZZLE, type DrizzleDB } from '../src/db/db.module';
import { runProductionMigrations } from '../src/db/migrate';
import { applyRuntimeGrants, provisionDatabaseRoles } from '../src/db/roles';
import { DOCKERODE } from '../src/docker/docker.constants';
import { DockerService } from '../src/docker/docker.service';
import {
  type ExtensionsBootSnapshot,
  resolveExtensionsBootSnapshot,
} from '../src/extensions/extensions.config';
import { extensionsCorsDelegate, extensionsIngress } from '../src/extensions/extensions.ingress';
import { ExtensionsFenceService } from '../src/extensions/extensions-fence.service';
import { ExtensionsReadBudget } from '../src/extensions/extensions-read-budget';
import { FileEnrollmentService } from '../src/filesystem/file-enrollment.service';
import {
  assertNoActiveLifecycle,
  hasActiveLifecycle,
  hasExtensionEnrollment,
} from '../src/servers/lifecycle-fence';
import { type ProcessOwnershipGuard } from '../src/servers/process-ownership';
import { RconAdmissionService } from '../src/servers/rcon-admission.service';
import { ServersService } from '../src/servers/servers.service';
import { setupSwagger } from '../src/swagger';
import { SystemEventsService } from '../src/system-events/system-events.service';
import { assertSafeTestDatabase } from './test-database';

jest.setTimeout(180_000);

const ORIGIN = 'http://localhost:3000';
const INSTALLATION_ID = 'gate-a-installation';
const CONTAINER_ID = 'a'.repeat(64);
const PROFILE = {
  provider: 'paper',
  minecraftVersion: '1.21.1',
  loaderVersion: 'paper-133',
  jvmVersion: 'jdk-25.0.4+7',
  image:
    'itzg/minecraft-server:2026.8.2@sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4',
  platform: 'linux/arm64',
};

const uuid = (): string => crypto.randomUUID();
const sha = (): string => crypto.createHash('sha256').update(uuid()).digest('hex');

const chownRoot = (target: string): void => {
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  if (uid === 0) {
    execFileSync('chown', ['-R', `0:${gid}`, target]);
    return;
  }
  execFileSync('sudo', ['-n', 'chown', '-R', `0:${gid}`, target]);
};

const restoreOwnership = (target: string): void => {
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  if (uid === 0) return;
  try {
    execFileSync('sudo', ['-n', 'chown', '-R', `${uid}:${gid}`, target]);
  } catch {
    // cleanup best-effort
  }
};

const releaseFor = (serverId: string, index: number) => ({
  releaseId: uuid(),
  packageId: uuid(),
  serverIds: [serverId],
  loaderIds: [`plugin-${index}`],
  profile: PROFILE,
  version: `1.0.${index}`,
  bytes: 1024 + index,
  sha256: sha(),
  requires: [],
  conflicts: [],
  provenance: 'operator-vetted',
  license: 'MIT',
});

const hostRecord = (serverId: string, enrollmentId: string) => ({
  version: 1,
  installationId: INSTALLATION_ID,
  serverId,
  enrollmentId,
  state: 'active',
  recoveryHold: false,
  bindingGeneration: 'gen-1',
  attestedAt: '2026-12-26T12:00:00.000Z',
  profile: PROFILE,
  containerId: CONTAINER_ID,
  dataBind: { device: '1', inode: '2' },
  loaderBind: { device: '1', inode: '3' },
});

interface BuiltApp {
  readonly app: INestApplication;
  readonly teardown: () => Promise<void>;
  readonly adminCookie: string;
  readonly modCookie: string;
  readonly userCookie: string;
  readonly resetSpies: () => void;
  readonly expectDbAndDockerSilent: () => void;
  readonly expectNoNetwork: () => void;
}

describe('Item 14 Gate A extensions (PostgreSQL 16 e2e)', () => {
  let databaseUrl: string;
  let sqlClient: postgres.Sql;
  let adminId: string;
  let modId: string;
  let userId: string;
  let serverId: string;
  let privateServerId: string;
  let controlRoot: string;
  let fixtureParent: string;
  let adminCookie: string;
  let modCookie: string;
  let userCookie: string;
  let offApp: BuiltApp;
  let enabledApp: BuiltApp;

  const writeControlFile = async (relative: string, value: unknown): Promise<void> => {
    const target = path.join(controlRoot, relative);
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o750 });
    await fsp.chmod(path.dirname(target), 0o750);
    await fsp.writeFile(target, JSON.stringify(value), { mode: 0o440 });
    await fsp.chmod(target, 0o440);
  };

  const buildApp = async (
    enabled: boolean,
    writes: boolean,
    controlDir: string | null,
    cookieSource?: { admin: string; mod: string; user: string },
  ): Promise<BuiltApp> => {
    const snapshot: ExtensionsBootSnapshot = resolveExtensionsBootSnapshot({
      get: (key) => {
        if (key === 'SERVER_EXTENSIONS_ENABLED') return enabled ? 'true' : 'false';
        if (key === 'SERVER_EXTENSIONS_WRITES_ENABLED') return writes ? 'true' : 'false';
        if (key === 'SERVER_EXTENSIONS_CONTROL_DIR') return controlDir ?? undefined;
        return undefined;
      },
    });
    const configService = new ConfigService({
      DATABASE_URL: databaseUrl,
      SERVER_EXTENSIONS_ENABLED: enabled ? 'true' : 'false',
      SERVER_EXTENSIONS_WRITES_ENABLED: writes ? 'true' : 'false',
      SERVER_EXTENSIONS_CONTROL_DIR: controlDir ?? '',
      FS_DEPLOYMENT_ID: INSTALLATION_ID,
      SWAGGER_ENABLED: 'true',
      NODE_ENV: 'test',
      PANEL_NAME: 'MinePanel',
      PANEL_DESCRIPTION: 'MinePanel extensions Gate A e2e',
      PANEL_VERSION: '1.0.0',
      CORS_ORIGIN: ORIGIN,
      JWT_SECRET: 'extensions-gate-a-e2e-secret-at-least-32-chars',
      JWT_EXPIRES_IN: '15m',
      ENCRYPTION_KEY: '0'.repeat(64),
      SETUP_TOKEN: 'extensions-gate-a-e2e-setup-token',
      MC_DATA_PATH: os.tmpdir(),
      MIN_FREE_DISK_MB: '1',
    });
    const ownership: ProcessOwnershipGuard = { canAdmit: () => true, ownerEpoch: 1 };
    const containerDouble = {
      inspect: jest.fn().mockResolvedValue({
        Id: CONTAINER_ID,
        Name: '/extensions-server',
        Config: { Image: PROFILE.image },
        State: {
          Status: 'running',
          Running: true,
          StartedAt: '2026-01-01T00:00:00.000000000Z',
        },
        RestartCount: 0,
      }),
      start: jest.fn().mockResolvedValue(undefined),
      remove: jest.fn().mockResolvedValue(undefined),
    };
    const dockerode = {
      ping: jest.fn().mockResolvedValue(true),
      info: jest.fn().mockResolvedValue({ MemTotal: 16 * 1024 ** 3, NCPU: 4 }),
      listContainers: jest.fn().mockResolvedValue([]),
      getContainer: jest.fn().mockReturnValue(containerDouble),
    };
    const moduleRef = await Test.createTestingModule({
      imports: [
        AppModule.forRoot(
          ownership,
          performance.now() - 120_000,
          undefined,
          undefined,
          undefined,
          snapshot,
        ),
      ],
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
    app.use(
      extensionsIngress({
        enabled: snapshot.enabled,
        writesEnabled: snapshot.writesEnabled,
        canonicalOrigin,
      }),
    );
    app.use(cookieParser());
    app.use(requestIdMiddleware);
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
    );
    app.useGlobalFilters(new DbExceptionFilter());
    app.enableCors(extensionsCorsDelegate(buildCorsOptions(canonicalOrigin, false)));
    app.setGlobalPrefix('api', { exclude: ['/health'] });
    setupSwagger(app, configService, false, undefined, undefined, snapshot);
    await app.init();

    const db = app.get<DrizzleDB>(DRIZZLE);
    const dbSpies = [
      jest.spyOn(db, 'execute'),
      jest.spyOn(db, 'transaction'),
      jest.spyOn(db, 'select'),
    ];
    const docker = app.get(DockerService);
    const dockerSpies = [
      jest.spyOn(docker, 'ping'),
      jest.spyOn(docker, 'inspectContainer'),
      jest.spyOn(docker, 'executeRconCommand'),
    ];
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('network tripwire'));
    const httpsSpy = jest.spyOn(https, 'request');
    const dnsSpy = jest.spyOn(dns, 'lookup');
    const dnsPromiseSpy = jest.spyOn(dns.promises, 'lookup');
    const resetSpies = (): void => {
      for (const spy of [...dbSpies, ...dockerSpies, fetchSpy, httpsSpy, dnsSpy, dnsPromiseSpy]) {
        spy.mockClear();
      }
    };
    resetSpies();
    let cookies = cookieSource;
    if (cookies === undefined) {
      const jwt = app.get(JwtService);
      const sign = async (id: string, username: string) =>
        `access_token=${await jwt.signAsync({ sub: id, username, type: 'access' })}`;
      cookies = {
        admin: await sign(adminId, 'ext-admin'),
        mod: await sign(modId, 'ext-mod'),
        user: await sign(userId, 'ext-user'),
      };
    }
    return {
      app,
      teardown: async () => {},
      adminCookie: cookies.admin,
      modCookie: cookies.mod,
      userCookie: cookies.user,
      resetSpies,
      expectDbAndDockerSilent: () => {
        for (const spy of [...dbSpies, ...dockerSpies]) expect(spy).not.toHaveBeenCalled();
      },
      expectNoNetwork: () => {
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(httpsSpy).not.toHaveBeenCalled();
        expect(dnsSpy).not.toHaveBeenCalled();
        expect(dnsPromiseSpy).not.toHaveBeenCalled();
      },
    };
  };

  beforeAll(async () => {
    process.env.JWT_SECRET ??= 'e2e-jwt-secret-must-be-at-least-some-characters-long';
    process.env.JWT_EXPIRES_IN ??= '15m';
    process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
    process.env.CORS_ORIGIN ??= ORIGIN;
    databaseUrl = assertSafeTestDatabase();
    process.env.DATABASE_URL = databaseUrl;
    sqlClient = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    await sqlClient`SELECT 1`;
    const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 8);
    adminId = uuid();
    modId = uuid();
    userId = uuid();
    serverId = uuid();
    privateServerId = uuid();
    const basePort = 29000 + Math.floor(Math.random() * 800);
    await sqlClient`
      INSERT INTO users (id, email, username, password_hash, role, status, must_change_password)
      VALUES
        (${adminId}, ${`ext-admin-${suffix}@example.com`}, ${`ext-admin-${suffix}`}, 'not-used', 'ADMIN', 'ACTIVE', false),
        (${modId}, ${`ext-mod-${suffix}@example.com`}, ${`ext-mod-${suffix}`}, 'not-used', 'MOD', 'ACTIVE', false),
        (${userId}, ${`ext-user-${suffix}@example.com`}, ${`ext-user-${suffix}`}, 'not-used', 'USER', 'ACTIVE', false)
    `;
    await sqlClient`
      INSERT INTO servers (id, name, provider, version, port, container_id, status, owner_id, access_type, online_mode)
      VALUES
        (${serverId}, ${`ext-paper-${suffix}`}, 'PAPER', '1.21.1', ${basePort}, ${CONTAINER_ID}, 'STOPPED', ${adminId}, 'OPEN', true),
        (${privateServerId}, ${`ext-private-${suffix}`}, 'PAPER', '1.21.1', ${basePort + 1}, ${'b'.repeat(64)}, 'STOPPED', ${adminId}, 'PRIVATE', true)
    `;
    await sqlClient`
      INSERT INTO mod_permissions (id, user_id, permission, server_id)
      VALUES (${uuid()}, ${modId}, 'PLUGIN_MANAGEMENT', ${serverId})
    `;

    fixtureParent = await fsp.mkdtemp(path.join(os.tmpdir(), 'extensions-e2e-'));
    controlRoot = path.join(fixtureParent, 'control');
    await fsp.mkdir(controlRoot, { mode: 0o750 });
    await fsp.chmod(controlRoot, 0o750);
    await fsp.mkdir(path.join(controlRoot, 'enrollments'), { mode: 0o750 });
    await fsp.chmod(path.join(controlRoot, 'enrollments'), 0o750);
    await writeControlFile('deployment.json', { version: 1, installationId: INSTALLATION_ID });
    const releases = Array.from({ length: 24 }, (_, index) => releaseFor(serverId, index));
    await writeControlFile('catalog.json', { version: 1, releases });
    const enrollmentId = uuid();
    await writeControlFile(`enrollments/${serverId}.json`, hostRecord(serverId, enrollmentId));
    chownRoot(controlRoot);
    await sqlClient`
      INSERT INTO server_extension_enrollments (server_id, enrollment_id, profile, binding_generation, recovery_hold)
      VALUES (${serverId}, ${enrollmentId}, 'paper', 'gen-1', false)
    `;
    const setRevision = sha();
    await sqlClient`
      INSERT INTO server_extension_sets (server_id, revision, last_finalized_at)
      VALUES (${serverId}, ${setRevision}, now())
    `;
    for (let index = 0; index < 24; index += 1) {
      const release = releases[index];
      if (release === undefined) continue;
      await sqlClient`
        INSERT INTO server_extensions (
          server_id, package_id, release_id, digest, size_bytes, state, live_leaf,
          predecessor_release_id, predecessor_enabled, predecessor_backup_id, predecessor_receipt_sha256
        ) VALUES (
          ${serverId}, ${release.packageId}, ${release.releaseId}, ${sha()}, 1024, 'disabled',
          ${`mp-${release.packageId}.jar`}, ${uuid()}, true, ${uuid()}, ${sha()}
        )
      `;
    }

    offApp = await buildApp(false, true, controlRoot);
    adminCookie = offApp.adminCookie;
    modCookie = offApp.modCookie;
    userCookie = offApp.userCookie;
    enabledApp = await buildApp(true, false, controlRoot, {
      admin: adminCookie,
      mod: modCookie,
      user: userCookie,
    });
  });

  beforeEach(() => {
    if (enabledApp !== undefined) enabledApp.app.get(ExtensionsReadBudget).reset();
  });

  afterAll(async () => {
    for (const built of [offApp, enabledApp]) {
      if (built === undefined) continue;
      await built.app.close().catch(() => undefined);
      await built.teardown().catch(() => undefined);
    }
    if (sqlClient !== undefined) {
      await sqlClient`DELETE FROM server_extension_operations WHERE server_id = ${serverId}`.catch(
        () => undefined,
      );
      await sqlClient`DELETE FROM server_extensions WHERE server_id = ${serverId}`.catch(
        () => undefined,
      );
      await sqlClient`DELETE FROM server_extension_sets WHERE server_id = ${serverId}`.catch(
        () => undefined,
      );
      await sqlClient`DELETE FROM server_extension_enrollments WHERE server_id = ${serverId}`.catch(
        () => undefined,
      );
      await sqlClient`DELETE FROM mod_permissions WHERE user_id = ${modId}`.catch(() => undefined);
      await sqlClient`DELETE FROM servers WHERE id IN (${serverId}, ${privateServerId})`.catch(
        () => undefined,
      );
      await sqlClient`DELETE FROM users WHERE id IN (${adminId}, ${modId}, ${userId})`.catch(
        () => undefined,
      );
      await sqlClient.end({ timeout: 5 });
    }
    if (fixtureParent !== undefined) {
      restoreOwnership(fixtureParent);
      await fsp.rm(fixtureParent, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('off/invalid bootstrap is uniform bodyless 404 with zero route work, CORS/CSRF/Swagger closed', async () => {
    const exact = `/api/servers/${serverId}/extensions`;
    const paths = [
      exact,
      `${exact}/operations/${uuid()}`,
      '/api/servers/abc/extensions',
      '/API/servers/abc/Extensions',
      '/api/servers//abc//extensions/',
      '/api/servers/abc/extensions%2Foperations/x',
      '/api/servers/abc/extensions/../extensions',
      `${exact}?x=1`,
    ];
    for (const built of [offApp]) {
      built.resetSpies();
      for (const path of paths) {
        for (const method of ['get', 'post', 'delete', 'head'] as const) {
          const response = await request(built.app.getHttpServer())
            [method](path)
            .set('Cookie', built.adminCookie)
            .set('Origin', ORIGIN)
            .set('X-HTTP-Method-Override', 'GET');
          expect(response.status).toBe(404);
          expect(response.headers['cache-control']).toBe('no-store, private');
          expect(response.text ?? '').toBe('');
          expect(response.headers['access-control-allow-origin']).toBeUndefined();
        }
        const preflight = await request(built.app.getHttpServer())
          .options(path)
          .set('Origin', ORIGIN)
          .set('Access-Control-Request-Method', 'GET');
        expect(preflight.status).toBe(404);
        expect(preflight.text ?? '').toBe('');
      }
      const malformed = await request(built.app.getHttpServer())
        .post(exact)
        .set('Cookie', built.adminCookie)
        .set('Origin', 'https://evil.example')
        .set('Content-Type', 'application/json')
        .send('{malformed');
      expect(malformed.status).toBe(404);
      expect(malformed.text ?? '').toBe('');
      built.expectDbAndDockerSilent();
      built.expectNoNetwork();
      const info = await request(built.app.getHttpServer()).get('/api/info').expect(200);
      expect(info.body.capabilities.servers).not.toHaveProperty('extensions');
      const document = await request(built.app.getHttpServer()).get('/docs-json').expect(200);
      expect(
        Object.keys(document.body.paths).filter((path) => /\/extensions(?:\/|$)/u.test(path)),
      ).toEqual([]);
    }
  });

  it('enabled read surface exposes bounded inventory, capability, Swagger and no-store headers', async () => {
    const info = await request(enabledApp.app.getHttpServer()).get('/api/info').expect(200);
    expect(info.body.capabilities.servers.extensions).toEqual({
      version: 1,
      manage: true,
      writes: false,
    });
    const document = await request(enabledApp.app.getHttpServer()).get('/docs-json').expect(200);
    const extensionPaths = Object.keys(document.body.paths)
      .filter((path) => /\/extensions(?:\/|$)/u.test(path))
      .sort();
    expect(extensionPaths).toEqual([
      '/api/servers/{id}/extensions',
      '/api/servers/{id}/extensions/operations/{operationId}',
    ]);
    for (const path of extensionPaths) {
      expect(Object.keys(document.body.paths[path])).toEqual(['get']);
    }
    enabledApp.resetSpies();
    const response = await request(enabledApp.app.getHttpServer())
      .get(`/api/servers/${serverId}/extensions`)
      .set('Cookie', enabledApp.adminCookie)
      .set('Origin', ORIGIN);
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store, private');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(response.headers['access-control-allow-credentials']).toBe('true');
    expect(response.headers.etag).toBeUndefined();
    const bodyBytes = Buffer.byteLength(response.text, 'utf8');
    expect(bodyBytes).toBeLessThanOrEqual(18_688);
    expect(response.body.version).toBe(1);
    expect(response.body.profile).toBe('paper');
    expect(response.body.availability).toBe('ready');
    expect(response.body.inventoryRevision).toMatch(/^[0-9a-f]{64}$/u);
    expect(response.body.items).toHaveLength(24);
    expect(response.body.approvedReleases).toHaveLength(24);
    expect(response.body.items[0]).toEqual({
      packageId: expect.any(String),
      releaseId: expect.any(String),
      state: 'disabled',
      rollback: {
        releaseId: expect.any(String),
        enabled: true,
        backupId: expect.any(String),
      },
    });
    const serialized = response.text;
    expect(serialized).not.toContain(CONTAINER_ID);
    expect(serialized).not.toContain(controlRoot);
    expect(serialized).not.toContain('sha256');
    expect(serialized).not.toContain('provenance');
    enabledApp.expectNoNetwork();
  });

  it('enforces auth/visibility/role/query/HEAD/preflight/origin and bounded errors', async () => {
    const exact = `/api/servers/${serverId}/extensions`;
    const unauth = await request(enabledApp.app.getHttpServer()).get(exact);
    expect(unauth.status).toBe(401);
    const mod = await request(enabledApp.app.getHttpServer())
      .get(exact)
      .set('Cookie', enabledApp.modCookie);
    expect(mod.status).toBe(403);
    const user = await request(enabledApp.app.getHttpServer())
      .get(exact)
      .set('Cookie', enabledApp.userCookie);
    expect(user.status).toBe(403);
    const hidden = await request(enabledApp.app.getHttpServer())
      .get(`/api/servers/${privateServerId}/extensions`)
      .set('Cookie', enabledApp.userCookie);
    expect(hidden.status).toBe(404);
    const missing = await request(enabledApp.app.getHttpServer())
      .get(`/api/servers/${uuid()}/extensions`)
      .set('Cookie', enabledApp.adminCookie);
    expect(missing.status).toBe(404);
    const query = await request(enabledApp.app.getHttpServer())
      .get(`${exact}?x=1`)
      .set('Cookie', enabledApp.adminCookie);
    expect(query.status).toBe(400);
    expect(query.body).toMatchObject({ statusCode: 400, error: 'ValidationError' });
    const head = await request(enabledApp.app.getHttpServer())
      .head(exact)
      .set('Cookie', enabledApp.adminCookie);
    expect(head.status).toBe(404);
    const foreign = await request(enabledApp.app.getHttpServer())
      .get(exact)
      .set('Cookie', enabledApp.adminCookie)
      .set('Origin', 'https://evil.example');
    expect(foreign.status).toBe(403);
    const preflight = await request(enabledApp.app.getHttpServer())
      .options(exact)
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'X-Request-Id');
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-methods']).toBe('GET');
    const post = await request(enabledApp.app.getHttpServer())
      .post(exact)
      .set('Cookie', enabledApp.adminCookie)
      .send({ action: 'install' });
    expect(post.status).toBe(404);
    expect(post.text ?? '').toBe('');
  });

  it('reports catalog drift as 412 and missing catalog as 503', async () => {
    const catalogPath = path.join(controlRoot, 'catalog.json');
    const original = await fsp.readFile(catalogPath, 'utf8');
    restoreOwnership(controlRoot);
    await fsp.rm(catalogPath);
    await fsp.writeFile(catalogPath, JSON.stringify({ version: 1, releases: [] }), { mode: 0o440 });
    await fsp.chmod(catalogPath, 0o440);
    chownRoot(controlRoot);
    const drifted = await request(enabledApp.app.getHttpServer())
      .get(`/api/servers/${serverId}/extensions`)
      .set('Cookie', enabledApp.adminCookie);
    expect(drifted.status).toBe(412);
    expect(drifted.body).toMatchObject({ statusCode: 412, error: 'ExtensionRevisionStale' });
    restoreOwnership(controlRoot);
    await fsp.rm(catalogPath);
    chownRoot(controlRoot);
    const missing = await request(enabledApp.app.getHttpServer())
      .get(`/api/servers/${serverId}/extensions`)
      .set('Cookie', enabledApp.adminCookie);
    expect(missing.status).toBe(503);
    expect(missing.body).toMatchObject({ statusCode: 503, error: 'ExtensionUnavailable' });
    restoreOwnership(controlRoot);
    await fsp.writeFile(catalogPath, original, { mode: 0o440 });
    await fsp.chmod(catalogPath, 0o440);
    chownRoot(controlRoot);
  });

  it('GET operation is same-server and same-actor only, with 7d terminal retention', async () => {
    const visibleId = uuid();
    const otherActorId = uuid();
    const otherServerId = uuid();
    const expiredId = uuid();
    const unresolvedId = uuid();
    const enrollmentId = (
      await sqlClient<{ enrollment_id: string }[]>`
        SELECT enrollment_id FROM server_extension_enrollments WHERE server_id = ${serverId}
      `
    )[0]?.enrollment_id;
    if (enrollmentId === undefined) throw new Error('missing enrollment fixture');
    await sqlClient`
      INSERT INTO server_extension_operations (
        id, server_id, enrollment_id, actor_id, idempotency_key, action, state, reason,
        intent_hash, created_at, finished_at
      ) VALUES
        (${visibleId}, ${serverId}, ${enrollmentId}, ${adminId}, ${uuid()}, 'install', 'SUCCEEDED', 'OK', ${sha()}, now() - interval '1 day', now() - interval '1 day'),
        (${otherActorId}, ${serverId}, ${enrollmentId}, ${modId}, ${uuid()}, 'install', 'SUCCEEDED', 'OK', ${sha()}, now(), now()),
        (${otherServerId}, ${privateServerId}, ${enrollmentId}, ${adminId}, ${uuid()}, 'install', 'SUCCEEDED', 'OK', ${sha()}, now(), now()),
        (${expiredId}, ${serverId}, ${enrollmentId}, ${adminId}, ${uuid()}, 'install', 'SUCCEEDED', 'OK', ${sha()}, now() - interval '8 days', now() - interval '8 days'),
        (${unresolvedId}, ${serverId}, ${enrollmentId}, ${adminId}, ${uuid()}, 'install', 'AMBIGUOUS', 'UNKNOWN', ${sha()}, now() - interval '30 days', null)
    `;
    const base = `/api/servers/${serverId}/extensions/operations`;
    const ok = await request(enabledApp.app.getHttpServer())
      .get(`${base}/${visibleId}`)
      .set('Cookie', enabledApp.adminCookie);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({
      operationId: visibleId,
      action: 'install',
      state: 'SUCCEEDED',
      reason: 'OK',
      createdAt: expect.any(String),
      finishedAt: expect.any(String),
    });
    for (const id of [otherActorId, otherServerId, expiredId, uuid()]) {
      const response = await request(enabledApp.app.getHttpServer())
        .get(`${base}/${id}`)
        .set('Cookie', enabledApp.adminCookie);
      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ statusCode: 404, error: 'NOT_FOUND' });
    }
    const unresolved = await request(enabledApp.app.getHttpServer())
      .get(`${base}/${unresolvedId}`)
      .set('Cookie', enabledApp.adminCookie);
    expect(unresolved.status).toBe(200);
    expect(unresolved.body.state).toBe('AMBIGUOUS');
    const invalid = await request(enabledApp.app.getHttpServer())
      .get(`${base}/not-a-uuid`)
      .set('Cookie', enabledApp.adminCookie);
    expect(invalid.status).toBe(404);
    expect(invalid.text ?? '').toBe('');
    await sqlClient`
      DELETE FROM server_extension_operations
      WHERE id IN (${visibleId}, ${otherActorId}, ${otherServerId}, ${expiredId}, ${unresolvedId})
    `;
  });

  it('reciprocal fences block lifecycle/backup/restore/file work on active extension ops and enrollment', async () => {
    const enrollmentId = (
      await sqlClient<{ enrollment_id: string }[]>`
        SELECT enrollment_id FROM server_extension_enrollments WHERE server_id = ${serverId}
      `
    )[0]?.enrollment_id;
    if (enrollmentId === undefined) throw new Error('missing enrollment fixture');
    await sqlClient`
      DELETE FROM server_extension_operations
      WHERE server_id = ${serverId} AND state IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING','AMBIGUOUS')
    `;
    const opId = uuid();
    await sqlClient`
      INSERT INTO server_extension_operations (
        id, server_id, enrollment_id, actor_id, idempotency_key, action, state, intent_hash
      ) VALUES (${opId}, ${serverId}, ${enrollmentId}, ${adminId}, ${uuid()}, 'install', 'ADMITTED', ${sha()})
    `;
    const db = enabledApp.app.get<DrizzleDB>(DRIZZLE);
    await db.transaction(async (tx) => {
      await expect(hasActiveLifecycle(tx, serverId)).resolves.toBe(true);
      await expect(assertNoActiveLifecycle(tx, serverId)).rejects.toMatchObject({
        response: { error: 'ExtensionBusy' },
      });
    });
    await sqlClient`DELETE FROM server_extension_operations WHERE id = ${opId}`;
    await db.transaction(async (tx) => {
      await expect(hasExtensionEnrollment(tx, serverId)).resolves.toBe(true);
    });
    const fence = enabledApp.app.get(ExtensionsFenceService);
    await expect(fence.assertStartCustody(serverId)).resolves.toMatchObject({
      kind: 'enrolled',
      state: 'active',
    });
    await expect(fence.assertRestoreCustody(serverId)).rejects.toMatchObject({
      response: { error: 'ExtensionQuarantined' },
    });
    await expect(fence.assertFileCustody(serverId)).rejects.toMatchObject({
      response: { error: 'ExtensionQuarantined' },
    });
    await expect(fence.assertDeleteCustody(serverId)).rejects.toMatchObject({
      response: { error: 'ExtensionQuarantined' },
    });
  });

  it('in-tx start/restart refusals for enrolled targets leave state and Docker untouched', async () => {
    const fence = enabledApp.app.get(ExtensionsFenceService);
    const serversService = enabledApp.app.get(ServersService);
    const docker = enabledApp.app.get(DockerService);
    const startSpy = jest.spyOn(docker, 'startContainer');
    const stopSpy = jest.spyOn(docker, 'stopContainer');
    const principal = { id: adminId, role: 'ADMIN' as const };
    const custody = await fence.custody(serverId);
    expect(custody).toMatchObject({ kind: 'enrolled', state: 'active' });
    const db = enabledApp.app.get<DrizzleDB>(DRIZZLE);
    await db.transaction(async (tx) => {
      await expect(fence.assertStartInTx(tx, serverId, custody)).rejects.toMatchObject({
        status: 503,
        response: expect.objectContaining({ error: 'ExtensionUnavailable' }),
      });
    });
    await expect(serversService.startServer(serverId, principal)).rejects.toMatchObject({
      status: 503,
      response: expect.objectContaining({ error: 'ExtensionUnavailable' }),
    });
    expect(startSpy).not.toHaveBeenCalled();
    const stopped = await sqlClient<{ status: string }[]>`
      SELECT status FROM servers WHERE id = ${serverId}
    `;
    expect(stopped[0]?.status).toBe('STOPPED');
    await sqlClient`UPDATE servers SET status = 'RUNNING' WHERE id = ${serverId}`;
    await expect(serversService.restartServer(serverId, principal)).rejects.toMatchObject({
      status: 503,
      response: expect.objectContaining({ error: 'ExtensionUnavailable' }),
    });
    expect(stopSpy).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();
    const running = await sqlClient<{ status: string }[]>`
      SELECT status FROM servers WHERE id = ${serverId}
    `;
    expect(running[0]?.status).toBe('RUNNING');
    await sqlClient`UPDATE servers SET status = 'STOPPED' WHERE id = ${serverId}`;
    startSpy.mockRestore();
    stopSpy.mockRestore();
  });

  it('in-tx hold/custody mismatch refusals and changed custody between reads fail closed', async () => {
    const fence = enabledApp.app.get(ExtensionsFenceService);
    const db = enabledApp.app.get<DrizzleDB>(DRIZZLE);
    const hostPath = path.join(controlRoot, 'enrollments', `${serverId}.json`);
    restoreOwnership(controlRoot);
    const originalHost = await fsp.readFile(hostPath, 'utf8');
    chownRoot(controlRoot);
    const enrollmentId = (
      await sqlClient<{ enrollment_id: string }[]>`
        SELECT enrollment_id FROM server_extension_enrollments WHERE server_id = ${serverId}
      `
    )[0]?.enrollment_id;
    if (enrollmentId === undefined) throw new Error('missing enrollment fixture');
    const writeHost = async (value: unknown): Promise<void> => {
      restoreOwnership(controlRoot);
      await fsp.rm(hostPath, { force: true });
      await writeControlFile(`enrollments/${serverId}.json`, value);
      chownRoot(controlRoot);
    };
    try {
      const custody = await fence.custody(serverId);
      expect(custody.kind).toBe('enrolled');
      await writeHost(hostRecord(serverId, enrollmentId));
      const rebuilt = await fence.custody(serverId);
      await writeHost({ ...hostRecord(serverId, enrollmentId), bindingGeneration: 'gen-2' });
      await expect(fence.revalidateCustody(serverId, rebuilt)).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({ error: 'ExtensionQuarantined' }),
      });
      await writeHost({ ...hostRecord(serverId, enrollmentId), recoveryHold: true });
      const held = await fence.custody(serverId);
      expect(held).toMatchObject({ kind: 'enrolled', state: 'active', hold: true });
      await expect(fence.assertBackupCustody(serverId)).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({ error: 'ExtensionQuarantined' }),
      });
      await db.transaction(async (tx) => {
        await expect(fence.assertStartInTx(tx, serverId, held)).rejects.toMatchObject({
          status: 409,
          response: expect.objectContaining({ error: 'ExtensionQuarantined' }),
        });
        await expect(fence.assertBackupInTx(tx, serverId, held)).rejects.toMatchObject({
          status: 409,
          response: expect.objectContaining({ error: 'ExtensionQuarantined' }),
        });
        await expect(fence.assertRestoreInTx(tx, serverId, held)).rejects.toMatchObject({
          status: 409,
          response: expect.objectContaining({ error: 'ExtensionQuarantined' }),
        });
        await expect(fence.assertFileInTx(tx, serverId, held)).rejects.toMatchObject({
          status: 409,
          response: expect.objectContaining({ error: 'ExtensionQuarantined' }),
        });
        await expect(fence.assertDeleteInTx(tx, serverId, held)).rejects.toMatchObject({
          status: 409,
          response: expect.objectContaining({ error: 'ExtensionQuarantined' }),
        });
      });

      const dbOnlyServerId = uuid();
      const dbOnlyPort = 39000 + Math.floor(Math.random() * 800);
      await sqlClient`
        INSERT INTO servers (id, name, provider, version, port, container_id, status, owner_id, access_type, online_mode)
        VALUES (${dbOnlyServerId}, ${`ext-db-only-${dbOnlyServerId.slice(0, 8)}`}, 'PAPER', '1.21.1', ${dbOnlyPort}, ${'e'.repeat(64)}, 'STOPPED', ${adminId}, 'OPEN', true)
      `;
      await sqlClient`
        INSERT INTO server_extension_enrollments (server_id, enrollment_id, profile, binding_generation, recovery_hold)
        VALUES (${dbOnlyServerId}, ${uuid()}, 'paper', 'gen-1', false)
      `;
      try {
        const unenrolled = await fence.custody(dbOnlyServerId);
        expect(unenrolled.kind).toBe('unenrolled');
        await db.transaction(async (tx) => {
          await expect(fence.assertStartInTx(tx, dbOnlyServerId, unenrolled)).rejects.toMatchObject(
            {
              status: 409,
              response: expect.objectContaining({ error: 'ExtensionQuarantined' }),
            },
          );
          await expect(
            fence.assertBackupInTx(tx, dbOnlyServerId, unenrolled),
          ).rejects.toMatchObject({
            status: 409,
            response: expect.objectContaining({ error: 'ExtensionQuarantined' }),
          });
          await expect(
            fence.assertRestoreInTx(tx, dbOnlyServerId, unenrolled),
          ).rejects.toMatchObject({
            status: 409,
            response: expect.objectContaining({ error: 'ExtensionQuarantined' }),
          });
          await expect(fence.assertFileInTx(tx, dbOnlyServerId, unenrolled)).rejects.toMatchObject({
            status: 409,
            response: expect.objectContaining({ error: 'ExtensionQuarantined' }),
          });
          await expect(
            fence.assertDeleteInTx(tx, dbOnlyServerId, unenrolled),
          ).rejects.toMatchObject({
            status: 409,
            response: expect.objectContaining({ error: 'ExtensionQuarantined' }),
          });
        });
      } finally {
        await sqlClient`DELETE FROM server_extension_enrollments WHERE server_id = ${dbOnlyServerId}`;
        await sqlClient`DELETE FROM servers WHERE id = ${dbOnlyServerId}`;
      }
    } finally {
      restoreOwnership(controlRoot);
      await fsp.rm(hostPath, { force: true });
      await fsp.writeFile(hostPath, originalHost, { mode: 0o440 });
      await fsp.chmod(hostPath, 0o440);
      chownRoot(controlRoot);
    }
  });

  it('retire refuses enrolled or active-extension-operation targets without partial updates', async () => {
    const db = enabledApp.app.get<DrizzleDB>(DRIZZLE);
    const enrollmentService = new FileEnrollmentService(
      db,
      enabledApp.app.get(AuditService),
      enabledApp.app.get(SystemEventsService),
      enabledApp.app.get(RconAdmissionService),
      enabledApp.app.get(ExtensionsFenceService),
    );
    const fenceServerId = uuid();
    const fencePort = 39800 + Math.floor(Math.random() * 800);
    await sqlClient`DELETE FROM server_file_enrollment`;
    await sqlClient`
      INSERT INTO server_file_enrollment (
        id, server_id, workspace_identity, profile, state, epoch,
        helper_epoch, workspace_device, workspace_inode, enrolled_by
      ) VALUES (
        'singleton', ${serverId}, ${uuid()}, 'files-v1', 'ACTIVE', 1,
        'epoch-1', '1', '2', ${adminId}
      )
    `;
    try {
      await expect(enrollmentService.retire(adminId, serverId)).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({ error: 'ExtensionQuarantined' }),
      });
      const afterEnrolledRefusal = await sqlClient<{ state: string }[]>`
        SELECT state FROM server_file_enrollment WHERE id = 'singleton'
      `;
      expect(afterEnrolledRefusal[0]?.state).toBe('ACTIVE');

      await sqlClient`
        INSERT INTO servers (id, name, provider, version, port, container_id, status, owner_id, access_type, online_mode)
        VALUES (${fenceServerId}, ${`ext-retire-${fenceServerId.slice(0, 8)}`}, 'PAPER', '1.21.1', ${fencePort}, ${'f'.repeat(64)}, 'STOPPED', ${adminId}, 'OPEN', true)
      `;
      const activeOpId = uuid();
      await sqlClient`
        INSERT INTO server_extension_operations (
          id, server_id, enrollment_id, actor_id, idempotency_key, action, state, intent_hash
        ) VALUES (${activeOpId}, ${fenceServerId}, ${uuid()}, ${adminId}, ${uuid()}, 'install', 'ADMITTED', ${sha()})
      `;
      await sqlClient`
        UPDATE server_file_enrollment
        SET server_id = ${fenceServerId}, workspace_identity = ${uuid()}
        WHERE id = 'singleton'
      `;
      await expect(enrollmentService.retire(adminId, fenceServerId)).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({ error: 'ExtensionBusy' }),
      });
      const afterBusyRefusal = await sqlClient<{ state: string }[]>`
        SELECT state FROM server_file_enrollment WHERE id = 'singleton'
      `;
      expect(afterBusyRefusal[0]?.state).toBe('ACTIVE');
      await sqlClient`DELETE FROM server_extension_operations WHERE id = ${activeOpId}`;
    } finally {
      await sqlClient`DELETE FROM server_file_enrollment`;
      await sqlClient`DELETE FROM server_extension_operations WHERE server_id = ${fenceServerId}`;
      await sqlClient`DELETE FROM servers WHERE id = ${fenceServerId}`;
    }
  });

  it('delete requires a retired tombstone matching committed retirement evidence and no live operations', async () => {
    const serversService = enabledApp.app.get(ServersService);
    const docker = enabledApp.app.get(DockerService);
    const removeSpy = jest.spyOn(docker, 'removeContainer');
    const delServerId = uuid();
    const delPort = 40100 + Math.floor(Math.random() * 800);
    const delEnrollmentId = uuid();
    const delContainerId = 'd'.repeat(64);
    await sqlClient`
      INSERT INTO servers (id, name, provider, version, port, container_id, status, owner_id, access_type, online_mode)
      VALUES (${delServerId}, ${`ext-delete-${delServerId.slice(0, 8)}`}, 'PAPER', '1.21.1', ${delPort}, ${delContainerId}, 'STOPPED', ${adminId}, 'OPEN', true)
    `;
    restoreOwnership(controlRoot);
    await writeControlFile(`enrollments/${delServerId}.json`, {
      ...hostRecord(delServerId, delEnrollmentId),
      state: 'retired',
      containerId: delContainerId,
    });
    chownRoot(controlRoot);
    const insertRetireAudit = async (bindingGeneration: string): Promise<void> => {
      const metadata = {
        kind: 'retire',
        serverId: delServerId,
        installationId: INSTALLATION_ID,
        enrollmentId: delEnrollmentId,
        bindingGeneration,
        containerId: delContainerId,
        profile: PROFILE.provider,
      };
      await sqlClient`
        INSERT INTO audit_log (id, actor_type, action, target_type, target_id, outcome, metadata)
        VALUES (
          ${uuid()}, 'SYSTEM', 'server.extension.resolve', 'server_extension_enrollment',
          ${delServerId}, 'SUCCESS', ${sqlClient.json(metadata)}
        )
      `;
    };
    const principal = { id: adminId, role: 'ADMIN' as const };
    try {
      await expect(serversService.deleteServer(delServerId, principal)).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({ error: 'ExtensionQuarantined' }),
      });
      await insertRetireAudit('gen-wrong');
      await expect(serversService.deleteServer(delServerId, principal)).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({ error: 'ExtensionQuarantined' }),
      });
      await insertRetireAudit('gen-1');
      const activeOpId = uuid();
      await sqlClient`
        INSERT INTO server_extension_operations (
          id, server_id, enrollment_id, actor_id, idempotency_key, action, state, intent_hash
        ) VALUES (${activeOpId}, ${delServerId}, ${delEnrollmentId}, ${adminId}, ${uuid()}, 'install', 'ADMITTED', ${sha()})
      `;
      await expect(serversService.deleteServer(delServerId, principal)).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({ error: 'ExtensionBusy' }),
      });
      expect(removeSpy).not.toHaveBeenCalled();
      await sqlClient`DELETE FROM server_extension_operations WHERE id = ${activeOpId}`;
      await serversService.deleteServer(delServerId, principal);
      expect(removeSpy).toHaveBeenCalledWith(delContainerId);
      const remaining = await sqlClient<{ id: string }[]>`
        SELECT id FROM servers WHERE id = ${delServerId}
      `;
      expect(remaining).toHaveLength(0);
    } finally {
      removeSpy.mockRestore();
      await sqlClient`DELETE FROM server_extension_operations WHERE server_id = ${delServerId}`;
      await sqlClient`DELETE FROM servers WHERE id = ${delServerId}`;
    }
  });

  it('fresh/upgrade/regrant migrations and least-privilege grants on disposable PG16', async () => {
    const parsed = new URL(databaseUrl);
    const host = parsed.hostname;
    const port = parsed.port.length > 0 ? parsed.port : '5432';
    const adminBase = `${parsed.protocol}//${parsed.username}:${parsed.password}@${host}:${port}`;
    const adminSql = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 8);
    const ownerRole = `ext_owner_${suffix}`;
    const appRole = `ext_app_${suffix}`;
    const dbNames: string[] = [];
    const roles = [ownerRole, appRole];
    const createDb = async (label: string) => {
      const name = `ext_gate_a_${label}_${suffix}`;
      await adminSql.unsafe(`CREATE DATABASE "${name}"`);
      dbNames.push(name);
      return { name, adminUrl: `${adminBase}/${name}` };
    };
    const makeUrl = (role: string, password: string, db: string) =>
      `${parsed.protocol}//${role}:${password}@${host}:${port}/${db}`;
    const realMigrations = path.resolve(process.cwd(), 'drizzle');
    const tempMigrations = await fsp.mkdtemp(path.join(os.tmpdir(), 'ext-migrations-'));
    try {
      await fsp.cp(realMigrations, tempMigrations, { recursive: true });
      const journalPath = path.join(tempMigrations, 'meta', '_journal.json');
      const journal = JSON.parse(await fsp.readFile(journalPath, 'utf8')) as {
        entries: Array<{ tag: string }>;
      };
      journal.entries = journal.entries.filter(
        (entry) =>
          !entry.tag.startsWith('0037_') &&
          !entry.tag.startsWith('0038_') &&
          !entry.tag.startsWith('0039_') &&
          !entry.tag.startsWith('0040_') &&
          !entry.tag.startsWith('0041_') &&
          !entry.tag.startsWith('0042_'),
      );
      await fsp.writeFile(journalPath, JSON.stringify(journal), 'utf8');
      await fsp.rm(path.join(tempMigrations, '0037_extensions_gate_a.sql'));
      await fsp.rm(path.join(tempMigrations, '0038_extensions_gate_b_operations.sql'));
      await fsp.rm(path.join(tempMigrations, '0039_even_speedball.sql'));
      await fsp.rm(path.join(tempMigrations, '0040_whole_calypso.sql'));
      await fsp.rm(path.join(tempMigrations, '0041_sticky_toxin.sql'));
      await fsp.rm(path.join(tempMigrations, '0042_concerned_wilson_fisk.sql'));

      const fresh = await createDb('fresh');
      const ownerUrl = makeUrl(ownerRole, `owner_${suffix}`, fresh.name);
      const appUrl = makeUrl(appRole, `app_${suffix}`, fresh.name);
      await provisionDatabaseRoles({ adminUrl: fresh.adminUrl, ownerUrl, appUrl });
      await runProductionMigrations(ownerUrl, realMigrations);
      await applyRuntimeGrants(ownerUrl, { appRole });
      await applyRuntimeGrants(ownerUrl, { appRole });

      const upgrade = await createDb('upgrade');
      const upgradeOwnerUrl = makeUrl(ownerRole, `owner_${suffix}`, upgrade.name);
      const upgradeAppUrl = makeUrl(appRole, `app_${suffix}`, upgrade.name);
      await provisionDatabaseRoles({
        adminUrl: upgrade.adminUrl,
        ownerUrl: upgradeOwnerUrl,
        appUrl: upgradeAppUrl,
      });
      await runProductionMigrations(upgradeOwnerUrl, tempMigrations);
      await runProductionMigrations(upgradeOwnerUrl, realMigrations);
      await applyRuntimeGrants(upgradeOwnerUrl, { appRole });

      const appSql = postgres(appUrl, { max: 1, onnotice: () => {} });
      const ownerSql = postgres(ownerUrl, { max: 1, onnotice: () => {} });
      try {
        const privileges = async (table: string, privilege: string) => {
          const rows = await ownerSql<{ allowed: boolean }[]>`
            SELECT has_table_privilege(${appRole}, ${`public.${table}`}, ${privilege}) AS allowed
          `;
          return rows[0]?.allowed === true;
        };
        for (const privilege of ['SELECT']) {
          await expect(privileges('server_extension_enrollments', privilege)).resolves.toBe(true);
        }
        for (const privilege of [
          'INSERT',
          'UPDATE',
          'DELETE',
          'TRUNCATE',
          'REFERENCES',
          'TRIGGER',
        ]) {
          await expect(privileges('server_extension_enrollments', privilege)).resolves.toBe(false);
        }
        for (const table of ['server_extension_sets', 'server_extensions']) {
          for (const privilege of ['SELECT', 'INSERT', 'UPDATE']) {
            await expect(privileges(table, privilege)).resolves.toBe(true);
          }
          for (const privilege of ['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
            await expect(privileges(table, privilege)).resolves.toBe(false);
          }
        }
        for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
          await expect(privileges('server_extension_operations', privilege)).resolves.toBe(true);
        }
        for (const privilege of ['TRUNCATE', 'REFERENCES', 'TRIGGER']) {
          await expect(privileges('server_extension_operations', privilege)).resolves.toBe(false);
        }
        const serverIdLocal = uuid();
        const userIdLocal = uuid();
        await appSql`
          INSERT INTO users (id, email, username, password_hash, role, status, must_change_password)
          VALUES (${userIdLocal}, ${`ext-${suffix}@example.com`}, ${`ext-${suffix}`}, 'not-used', 'ADMIN', 'ACTIVE', false)
        `;
        await appSql`
          INSERT INTO servers (id, name, provider, version, port, container_id, status, owner_id, access_type, online_mode)
          VALUES (${serverIdLocal}, ${`ext-${suffix}`}, 'PAPER', '1.21.1', 29999, ${CONTAINER_ID}, 'STOPPED', ${userIdLocal}, 'OPEN', true)
        `;
        await expect(
          appSql`
            INSERT INTO server_extension_enrollments (server_id, enrollment_id, profile, binding_generation)
            VALUES (${serverIdLocal}, ${uuid()}, 'paper', 'gen-1')
          `,
        ).rejects.toMatchObject({ code: '42501' });
        await ownerSql`
          INSERT INTO server_extension_enrollments (server_id, enrollment_id, profile, binding_generation)
          VALUES (${serverIdLocal}, ${uuid()}, 'paper', 'gen-1')
        `;
        await expect(
          appSql`DELETE FROM server_extension_enrollments WHERE server_id = ${serverIdLocal}`,
        ).rejects.toMatchObject({ code: '42501' });
        await expect(
          ownerSql`DELETE FROM servers WHERE id = ${serverIdLocal}`,
        ).rejects.toMatchObject({ code: '23503' });
        await ownerSql`DELETE FROM server_extension_enrollments WHERE server_id = ${serverIdLocal}`;
        await ownerSql`DELETE FROM servers WHERE id = ${serverIdLocal}`;
        await ownerSql`DELETE FROM users WHERE id = ${userIdLocal}`;
      } finally {
        await appSql.end({ timeout: 5 });
        await ownerSql.end({ timeout: 5 });
      }
    } finally {
      await fsp.rm(tempMigrations, { recursive: true, force: true }).catch(() => undefined);
      for (const name of dbNames) {
        await adminSql
          .unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
          .catch(() => undefined);
      }
      for (const role of roles) {
        await adminSql.unsafe(`DROP OWNED BY "${role}"`).catch(() => undefined);
        await adminSql.unsafe(`DROP ROLE IF EXISTS "${role}"`).catch(() => undefined);
      }
      await adminSql.end({ timeout: 5 });
    }
  });
});
