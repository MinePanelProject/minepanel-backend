/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
/**
 * Opt-in real-Caddy + real-Nest collision matrix audit harness (B2.2 §4).
 *
 * Run only with PLAYER_MANAGEMENT_CADDY_E2E=1 and a migrated disposable
 * TEST_DATABASE_URL on loopback. It starts a disposable caddy:2-alpine
 * container (host network, minimal reverse_proxy Caddyfile) in front of the
 * real Nest ingress/module/guards/filter boot and exercises the §4 collision
 * rows, including raw paths, aliases, methods, framing, overrides, CORS,
 * preflight, guard precedence and no-work guarantees. It never mutates game
 * data or drives a live Minecraft target.
 */
import 'reflect-metadata';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Controller, Get, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test, type TestingModule } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import cookieParser from 'cookie-parser';
import Dockerode from 'dockerode';
import postgres from 'postgres';
import { AppController } from '../src/app.controller';
import { AccessTokenService } from '../src/auth/access-token.service';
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
import { PlayerReadService } from '../src/player-management/player-read.service';
import { RconAdmissionService } from '../src/servers/rcon-admission.service';
import { ServersModule } from '../src/servers/servers.module';
import { TestOwnershipModule } from './fixtures/process-ownership';
import { assertSafeTestDatabase } from './test-database';

jest.setTimeout(120_000);

@Controller('servers/:serverId/player-management-x')
class NeighborController {
  @Public()
  @Get()
  probe(): { neighbor: true } {
    return { neighbor: true };
  }
}

const VALID_ID = '22222222-2222-4222-8222-222222222222';
const NEIGHBOR_PATH = `/api/servers/${VALID_ID}/player-management-x`;
const ONLINE_PATH = `/api/servers/${VALID_ID}/player-management/online`;
const CADDY_IMAGE = 'caddy:2-alpine';

type RawResponse = Readonly<{
  status: number;
  headers: Record<string, string>;
  body: string;
}>;

interface BuiltApp {
  readonly app: INestApplication;
  readonly port: number;
  readonly parserHrefs: string[];
  readonly downstream: string[];
  readonly serviceSpy: jest.SpyInstance;
  readonly dbSpies: jest.SpyInstance[];
  readonly dockerSpies: jest.SpyInstance[];
  readonly admissionSpies: jest.SpyInstance[];
  readonly jwtVerifySpy: jest.SpyInstance;
  readonly reset: () => void;
  readonly expectIngressNoWork: () => void;
  readonly expectNoControllerWork: () => void;
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(new Error('freePort: no TCP address'));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });

const waitTcp = async (port: number, timeoutMs = 15_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port });
      const done = (value: boolean): void => {
        socket.removeAllListeners();
        socket.destroy();
        resolve(value);
      };
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
      socket.setTimeout(500, () => done(false));
    });
    if (ok) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Caddy port ${port} did not become ready`);
};

const decodeChunked = (raw: Buffer): Buffer => {
  const chunks: Buffer[] = [];
  let offset = 0;
  for (;;) {
    const lineEnd = raw.indexOf('\r\n', offset);
    if (lineEnd === -1) break;
    const size = Number.parseInt(
      raw.subarray(offset, lineEnd).toString('ascii').split(';')[0] ?? '',
      16,
    );
    offset = lineEnd + 2;
    if (!Number.isFinite(size) || size <= 0) break;
    chunks.push(raw.subarray(offset, offset + size));
    offset += size + 2;
  }
  return Buffer.concat(chunks);
};

const rawRequest = (
  port: number,
  options: {
    readonly method?: string;
    readonly path: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  },
): Promise<RawResponse> =>
  new Promise((resolve, reject) => {
    const method = options.method ?? 'GET';
    const headers: Record<string, string> = {
      Connection: 'close',
    };
    if (options.headers !== undefined) Object.assign(headers, options.headers);
    if (
      options.body !== undefined &&
      headers['Content-Length'] === undefined &&
      headers['Transfer-Encoding'] === undefined
    ) {
      headers['Content-Length'] = String(Buffer.byteLength(options.body, 'utf8'));
    }
    let wireBody = options.body ?? '';
    if (options.body !== undefined && headers['Transfer-Encoding']?.toLowerCase() === 'chunked') {
      wireBody = `${options.body.length.toString(16)}\r\n${options.body}\r\n0\r\n\r\n`;
    }
    const lines = [
      `${method} ${options.path} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    ];
    const payload = Buffer.from(`${lines.join('\r\n')}\r\n\r\n${wireBody}`, 'utf8');
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.write(payload);
    });
    const responseChunks: Buffer[] = [];
    socket.setTimeout(5_000, () => {
      socket.destroy(new Error('raw request timed out'));
    });
    socket.on('data', (chunk: Buffer) => responseChunks.push(chunk));
    socket.on('error', reject);
    socket.on('end', () => {
      const raw = Buffer.concat(responseChunks);
      const firstLineEnd = raw.indexOf('\r\n');
      if (firstLineEnd === -1) {
        reject(new Error('invalid HTTP response'));
        return;
      }
      const statusLine = raw.subarray(0, firstLineEnd).toString('ascii');
      const status = Number.parseInt(statusLine.split(' ')[1] ?? '', 10);
      const headerEnd = raw.indexOf('\r\n\r\n');
      if (!Number.isFinite(status) || headerEnd === -1) {
        reject(new Error(`invalid HTTP response status: ${statusLine}`));
        return;
      }
      const responseHeaders: Record<string, string> = {};
      for (const line of raw
        .subarray(firstLineEnd + 2, headerEnd)
        .toString('ascii')
        .split('\r\n')) {
        const separator = line.indexOf(':');
        if (separator <= 0) continue;
        const name = line.slice(0, separator).trim().toLowerCase();
        const value = line.slice(separator + 1).trim();
        responseHeaders[name] =
          responseHeaders[name] === undefined ? value : `${responseHeaders[name]}, ${value}`;
      }
      const rawBody = raw.subarray(headerEnd + 4);
      const body =
        responseHeaders['transfer-encoding']?.toLowerCase().includes('chunked') === true
          ? decodeChunked(rawBody).toString('utf8')
          : rawBody.toString('utf8');
      resolve({ status, headers: responseHeaders, body });
    });
  });

const expectFixedJson = (
  response: RawResponse,
  status: number,
  error: string,
  message: string,
): void => {
  expect(response.status).toBe(status);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.headers['content-type']).toBe('application/json; charset=utf-8');
  expect(JSON.parse(response.body)).toEqual({ statusCode: status, error, message });
};

const expectCors = (response: RawResponse, origin: string): void => {
  expect(response.headers['access-control-allow-origin']).toBe(origin);
  expect(response.headers['access-control-allow-credentials']).toBe('true');
  expect(response.headers.vary).toContain('Origin');
  expect(response.headers['access-control-expose-headers']).toContain('Retry-After');
  expect(response.headers['access-control-expose-headers']).toContain('X-Request-Id');
};

const describeIfCaddy = process.env.PLAYER_MANAGEMENT_CADDY_E2E === '1' ? describe : describe.skip;

describeIfCaddy('Player Management B2.2 real Caddy collision matrix', () => {
  let sqlClient: postgres.Sql;
  let docker: Dockerode;
  let canonicalOrigin: string;
  let adminId: string;
  let modId: string;
  let pendingId: string;
  let openServerId: string;
  let privateServerId: string;
  let adminCookie: string;
  let modCookie: string;
  let pendingCookie: string;
  let offApp: BuiltApp;
  let invalidApp: BuiltApp;
  let onApp: BuiltApp;
  let throttleApp: BuiltApp;
  let caddyPorts: { off: number; invalid: number; on: number; throttle: number };
  let caddyContainerId: string | undefined;
  let caddyDir: string | undefined;

  const buildApp = async (options: {
    readonly enabled: boolean;
    readonly throttleLimit?: number;
    readonly snapshot?: PlayerManagementBootSnapshot;
  }): Promise<BuiltApp> => {
    const snapshot =
      options.snapshot ??
      Object.freeze({
        enabled: options.enabled,
        writesRequested: false,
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
      controllers: [AppController, NeighborController],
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
    const parserHrefs: string[] = [];
    const downstream: string[] = [];
    application.use(playerManagementIngress(options.enabled, canonicalOrigin));
    application.use((req: { originalUrl?: string }, _res: unknown, next: () => void) => {
      parserHrefs.push(req.originalUrl ?? '');
      next();
    });
    application.use((req: { originalUrl?: string }, _res: unknown, next: () => void) => {
      downstream.push(req.originalUrl ?? '');
      next();
    });
    application.use(cookieParser());
    application.use(requestIdMiddleware);
    application.enableCors(playerManagementCorsDelegate(buildCorsOptions(canonicalOrigin, false)));
    application.setGlobalPrefix('api', { exclude: ['/health'] });
    await application.init();
    await application.listen(0, '127.0.0.1');
    const address = application.getHttpServer().address();
    if (address === null || typeof address === 'string') {
      throw new Error('buildApp: Nest did not bind a TCP port');
    }
    const db = application.get<DrizzleDB>(DRIZZLE);
    const dbSpies = [
      jest.spyOn(db, 'execute'),
      jest.spyOn(db, 'transaction'),
      jest.spyOn(db, 'select'),
    ];
    const dockerService = application.get(DockerService);
    const dockerSpies = [
      jest.spyOn(dockerService, 'ping'),
      jest.spyOn(dockerService, 'executePlayerRead'),
      jest.spyOn(dockerService, 'inspectPlayerReadRuntime'),
      jest.spyOn(dockerService, 'executeRconCommand'),
    ];
    const serviceSpy = jest.spyOn(application.get(PlayerReadService), 'executePlayerRead');
    const admission = application.get(RconAdmissionService);
    const admissionSpies = [
      jest.spyOn(admission, 'reserve'),
      jest.spyOn(admission, 'handoff'),
      jest.spyOn(admission, 'finish'),
      jest.spyOn(admission, 'cancelUnused'),
    ];
    const jwtVerifySpy = jest.spyOn(application.get(AccessTokenService), 'verify');
    const jwtService = application.get(JwtService);
    const jwtTokenVerifySpy = jest.spyOn(jwtService, 'verifyAsync');
    const reset = (): void => {
      parserHrefs.length = 0;
      downstream.length = 0;
      for (const spy of [
        ...dbSpies,
        ...dockerSpies,
        ...admissionSpies,
        serviceSpy,
        jwtVerifySpy,
        jwtTokenVerifySpy,
      ]) {
        spy.mockClear();
      }
    };
    const expectNoControllerWork = (): void => {
      expect(serviceSpy).not.toHaveBeenCalled();
      for (const spy of admissionSpies) expect(spy).not.toHaveBeenCalled();
      for (const spy of dockerSpies) expect(spy).not.toHaveBeenCalled();
    };
    return {
      app: application,
      port: address.port,
      parserHrefs,
      downstream,
      serviceSpy,
      dbSpies,
      dockerSpies,
      admissionSpies,
      jwtVerifySpy,
      reset,
      expectIngressNoWork: () => {
        expect(parserHrefs).toEqual([]);
        expect(downstream).toEqual([]);
        expect(jwtVerifySpy).not.toHaveBeenCalled();
        for (const spy of dbSpies) expect(spy).not.toHaveBeenCalled();
        expectNoControllerWork();
      },
      expectNoControllerWork,
    };
  };

  const cookieFor = async (id: string, username: string): Promise<string> => {
    const jwt = onApp.app.get(JwtService);
    const token = await jwt.signAsync({ sub: id, username, type: 'access' });
    return `access_token=${token}`;
  };

  const ensureCaddyImage = async (): Promise<void> => {
    try {
      await docker.getImage(CADDY_IMAGE).inspect();
      return;
    } catch {
      // pull below
    }
    await new Promise<void>((resolve, reject) => {
      docker.pull(CADDY_IMAGE, (error, stream) => {
        if (error) {
          reject(error);
          return;
        }
        if (stream === undefined) {
          reject(new Error('caddy pull returned no stream'));
          return;
        }
        docker.modem.followProgress(
          stream,
          (finishedError) => {
            if (finishedError) reject(finishedError);
            else resolve();
          },
          () => undefined,
        );
      });
    });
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
    pendingId = crypto.randomUUID();
    openServerId = VALID_ID;
    privateServerId = crypto.randomUUID();
    const basePort = 26000 + Math.floor(Math.random() * 500);
    const db = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    try {
      await db`
        INSERT INTO users (id, email, username, password_hash, role, status, must_change_password)
        VALUES
          (${adminId}, ${`caddy-admin-${suffix}@example.com`}, ${`caddy-admin-${suffix}`}, 'not-used', 'ADMIN', 'ACTIVE', false),
          (${modId}, ${`caddy-mod-${suffix}@example.com`}, ${`caddy-mod-${suffix}`}, 'not-used', 'MOD', 'ACTIVE', false),
          (${pendingId}, ${`caddy-pending-${suffix}@example.com`}, ${`caddy-pending-${suffix}`}, 'not-used', 'USER', 'PENDING', false)
      `;
      await db`
        INSERT INTO servers (id, name, provider, version, port, container_id, status, owner_id, access_type, online_mode)
        VALUES
          (${openServerId}, ${`caddy-open-${suffix}`}, 'VANILLA', '1.21.1', ${basePort}, ${'c'.repeat(64)}, 'RUNNING', ${adminId}, 'OPEN', true),
          (${privateServerId}, ${`caddy-private-${suffix}`}, 'VANILLA', '1.21.1', ${basePort + 1}, ${'d'.repeat(64)}, 'RUNNING', ${adminId}, 'PRIVATE', true)
      `;
    } finally {
      await db.end({ timeout: 5 });
    }
    offApp = await buildApp({ enabled: false });
    const invalidSnapshot = resolvePlayerManagementBootSnapshot({
      get: (key) => {
        if (key === 'SERVER_PLAYER_MANAGEMENT_ENABLED') return 'invalid';
        if (key === 'SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED') return 'true';
        return undefined;
      },
    });
    invalidApp = await buildApp({ enabled: false, snapshot: invalidSnapshot });
    onApp = await buildApp({ enabled: true });
    throttleApp = await buildApp({ enabled: true, throttleLimit: 1 });
    for (const target of [onApp, throttleApp]) {
      target.app.get(RconAdmissionService).markProvisionedAfterBoot(openServerId);
      target.app.get(RconAdmissionService).markProvisionedAfterBoot(privateServerId);
    }
    adminCookie = await cookieFor(adminId, `caddy-admin-${suffix}`);
    modCookie = await cookieFor(modId, `caddy-mod-${suffix}`);
    pendingCookie = await cookieFor(pendingId, `caddy-pending-${suffix}`);

    caddyPorts = {
      off: await freePort(),
      invalid: await freePort(),
      on: await freePort(),
      throttle: await freePort(),
    };
    caddyDir = mkdtempSync(path.join(tmpdir(), 'pm-caddy-matrix-'));
    const caddyfilePath = path.join(caddyDir, 'Caddyfile');
    writeFileSync(
      caddyfilePath,
      `{
  admin off
  auto_https off
}
http://127.0.0.1:${caddyPorts.off} {
  reverse_proxy 127.0.0.1:${offApp.port}
}
http://127.0.0.1:${caddyPorts.invalid} {
  reverse_proxy 127.0.0.1:${invalidApp.port}
}
http://127.0.0.1:${caddyPorts.on} {
  reverse_proxy 127.0.0.1:${onApp.port}
}
http://127.0.0.1:${caddyPorts.throttle} {
  reverse_proxy 127.0.0.1:${throttleApp.port}
}
`,
      'utf8',
    );
    docker = new Dockerode({ socketPath: '/var/run/docker.sock' });
    await ensureCaddyImage();
    const container = await docker.createContainer({
      name: `pm-caddy-matrix-${process.pid}`,
      Image: CADDY_IMAGE,
      HostConfig: {
        NetworkMode: 'host',
        AutoRemove: false,
        Binds: [`${caddyfilePath}:/etc/caddy/Caddyfile:ro`],
      },
    });
    caddyContainerId = container.id;
    await container.start();
    for (const port of Object.values(caddyPorts)) await waitTcp(port);
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        const info = await rawRequest(caddyPorts.off, { path: '/api/info' });
        if (info.status === 200) break;
      } catch {
        // retry until Caddy proxy is ready
      }
      if (Date.now() > deadline) throw new Error('Caddy reverse proxy not ready');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });

  afterAll(async () => {
    if (caddyContainerId !== undefined) {
      try {
        await docker.getContainer(caddyContainerId).remove({ force: true });
      } catch {
        // already removed
      }
    }
    if (caddyDir !== undefined) rmSync(caddyDir, { recursive: true, force: true });
    for (const target of [offApp, invalidApp, onApp, throttleApp]) {
      if (target !== undefined) await target.app.close();
    }
    if (sqlClient !== undefined) {
      await sqlClient`
        DELETE FROM servers WHERE id IN (${openServerId}, ${privateServerId})
      `.catch(() => undefined);
      await sqlClient`
        DELETE FROM users WHERE id IN (${adminId}, ${modId}, ${pendingId})
      `.catch(() => undefined);
      await sqlClient.end({ timeout: 5 });
    }
  });

  beforeEach(() => {
    for (const target of [offApp, invalidApp, onApp, throttleApp]) {
      if (target !== undefined) target.reset();
    }
  });

  it('off/invalid flags return uniform bodyless 404 through Caddy for every shape with zero app work', async () => {
    const paths = [
      `/api/servers/${openServerId}/player-management/online`,
      `/api/servers/${openServerId}/player-management/whitelist`,
      `/api/servers/${openServerId}/player-management/online?x=1`,
      `/api/servers/not-a-uuid/player-management/online`,
      `/API/servers/${openServerId}/player-management/online`,
      `/api/servers/${openServerId}/Player-Management/online`,
      `/api/servers/${openServerId}/player-management/online/`,
      `/api/servers/${openServerId}/player-management/status`,
      `/api/servers/${openServerId}/player-management/online/extra`,
      `/api/servers/${openServerId}/player-management`,
      `/api/servers/${openServerId}%2Fabc/player-management/online`,
      `/api/servers/${openServerId}/player-management%2Fonline`,
      `/api/servers/%E0%A4%A/player-management/online`,
      `/api/servers/${openServerId}/../${openServerId}/player-management/online`,
      `/api/servers/${openServerId}\\player-management\\online`,
    ];
    const malformedPath = `/api/servers/%E0%A4%A/player-management/online`;
    const caddyParserRejects = new Set<string>();
    for (const port of [caddyPorts.off, caddyPorts.invalid]) {
      const target = port === caddyPorts.off ? offApp : invalidApp;
      for (const requestPath of paths) {
        for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
          target.reset();
          const requestHeaders: Record<string, string> = {
            Cookie: 'access_token=forged',
            Origin: canonicalOrigin,
          };
          if (method === 'OPTIONS') {
            requestHeaders['Access-Control-Request-Method'] = 'GET';
            requestHeaders['Access-Control-Request-Headers'] = 'X-Request-Id';
          }
          if (method === 'POST') requestHeaders['Content-Type'] = 'application/json';
          const requestOptions: {
            method: string;
            path: string;
            headers: Record<string, string>;
            body?: string;
          } = { method, path: requestPath, headers: requestHeaders };
          if (method === 'POST') requestOptions.body = '{malformed';
          let response: RawResponse;
          try {
            response = await rawRequest(port, requestOptions);
          } catch (error) {
            throw new Error(
              `request failed ${method} ${requestPath}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          if (response.status === 400) {
            // Go/Caddy rejects an invalid percent escape at its HTTP parser
            // before the reverse proxy reaches the Nest app (zero app work).
            expect(requestPath).toBe(malformedPath);
            caddyParserRejects.add(method);
            target.expectIngressNoWork();
            continue;
          }
          if (response.status !== 404) {
            throw new Error(
              `unexpected Caddy status ${response.status} for ${method} ${requestPath}`,
            );
          }
          expect(response.headers['cache-control']).toBe('no-store');
          expect(response.body).toBe('');
          expect(response.headers['access-control-allow-origin']).toBeUndefined();
          target.expectIngressNoWork();
        }
      }
    }
    expect([...caddyParserRejects].sort()).toEqual([
      'DELETE',
      'GET',
      'HEAD',
      'OPTIONS',
      'PATCH',
      'POST',
      'PUT',
    ]);
  });

  it('on aliases, escapes, raw backslash and unsupported methods are never admitted and do no app work', async () => {
    const aliasPaths = [
      `/api/servers/${openServerId}%2Fabc/player-management/online`,
      `/api/servers/${openServerId}/player-management%2Fonline`,
      `/api/servers/%E0%A4%A/player-management/online`,
      `/api/servers/${openServerId}/Player-Management/online`,
      `/API/servers/${openServerId}/player-management/online`,
      `/api/servers/${openServerId}/player-management/online/`,
      `/api/servers/${openServerId}/player-management/online/extra`,
      `/api/servers/${openServerId}/player-management/status`,
      `/api/servers/${openServerId}/player-management/write`,
      `/api/servers/${openServerId}/player-management`,
      `/api/servers/${openServerId}/../${openServerId}/player-management/online`,
      `/api/servers/${openServerId}/%2e%2e/${openServerId}/player-management/online`,
      `/api/servers/${openServerId}\\player-management\\online`,
      `/api/servers/${openServerId}\\player-management/online`,
    ];
    for (const requestPath of aliasPaths) {
      onApp.reset();
      const response = await rawRequest(caddyPorts.on, {
        path: requestPath,
        headers: { Origin: canonicalOrigin },
      });
      if (requestPath.includes('%E0%A4%A')) {
        expect(response.status).toBe(400);
      } else {
        expect(response.status).toBe(404);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.body).toBe('');
      }
      expect(response.body).not.toContain('"statusCode"');
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
      onApp.expectIngressNoWork();
    }
    for (const method of ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      const requestOptions: {
        method: string;
        path: string;
        headers: Record<string, string>;
        body?: string;
      } = {
        method,
        path: ONLINE_PATH,
        headers: {
          Origin: canonicalOrigin,
          'Content-Type': 'application/json',
          'X-HTTP-Method-Override': 'GET',
        },
      };
      if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        requestOptions.body = '{malformed';
      }
      const response = await rawRequest(caddyPorts.on, requestOptions);
      expect(response.status).toBe(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toBe('');
      onApp.expectIngressNoWork();
    }
  });

  it('on valid preflight is 204 with exact CORS and invalid preflight is bodyless 404 with no guards', async () => {
    const valid = await rawRequest(caddyPorts.on, {
      method: 'OPTIONS',
      path: ONLINE_PATH,
      headers: {
        Origin: canonicalOrigin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'X-Request-Id',
      },
    });
    expect(valid.status).toBe(204);
    expect(valid.body).toBe('');
    expect(valid.headers['cache-control']).toBe('no-store');
    expect(valid.headers['access-control-allow-origin']).toBe(canonicalOrigin);
    expect(valid.headers['access-control-allow-credentials']).toBe('true');
    expect(valid.headers['access-control-allow-methods']).toBe('GET');
    expect(valid.headers['access-control-allow-headers']).toBe('X-Request-Id');
    expect(valid.headers.vary).toContain('Access-Control-Request-Method');
    const invalidCases: readonly { headers: Record<string, string>; path: string }[] = [
      {
        path: ONLINE_PATH,
        headers: { Origin: canonicalOrigin, 'Access-Control-Request-Method': 'POST' },
      },
      {
        path: ONLINE_PATH,
        headers: {
          Origin: canonicalOrigin,
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'Authorization',
        },
      },
      {
        path: ONLINE_PATH,
        headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET' },
      },
      {
        path: `${ONLINE_PATH}?x=1`,
        headers: { Origin: canonicalOrigin, 'Access-Control-Request-Method': 'GET' },
      },
      {
        path: `/api/servers/not-a-uuid/player-management/online`,
        headers: { Origin: canonicalOrigin, 'Access-Control-Request-Method': 'GET' },
      },
      {
        path: ONLINE_PATH,
        headers: {
          Origin: canonicalOrigin,
          'Access-Control-Request-Method': 'GET',
          'X-HTTP-Method-Override': 'GET',
        },
      },
    ];
    for (const item of invalidCases) {
      onApp.reset();
      const response = await rawRequest(caddyPorts.on, {
        method: 'OPTIONS',
        path: item.path,
        headers: item.headers,
      });
      expect(response.status).toBe(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toBe('');
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
      onApp.expectIngressNoWork();
    }
  });

  it('on bad shape wins ingress 400 before Origin/auth/throttle with no CORS or app work', async () => {
    const badRequests: readonly {
      readonly name: string;
      readonly path: string;
      readonly headers: Record<string, string>;
      readonly body?: string;
    }[] = [
      {
        name: 'bad plain id',
        path: '/api/servers/not-a-uuid/player-management/online',
        headers: {},
      },
      {
        name: 'uppercase id',
        path: '/api/servers/AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA/player-management/online',
        headers: {},
      },
      { name: 'query', path: `${ONLINE_PATH}?x=1`, headers: {} },
      {
        name: 'bad origin + bad query',
        path: `${ONLINE_PATH}?x=1`,
        headers: { Origin: 'https://evil.example' },
      },
      {
        name: 'content length body',
        path: ONLINE_PATH,
        headers: { 'Content-Length': '1' },
        body: 'x',
      },
      {
        name: 'transfer encoding',
        path: ONLINE_PATH,
        headers: { 'Transfer-Encoding': 'chunked' },
        body: 'x',
      },
      { name: 'content encoding', path: ONLINE_PATH, headers: { 'Content-Encoding': 'gzip' } },
      { name: 'override 1', path: ONLINE_PATH, headers: { 'X-HTTP-Method-Override': 'GET' } },
      { name: 'override 2', path: ONLINE_PATH, headers: { 'X-HTTP-Method': 'POST' } },
      { name: 'override 3', path: ONLINE_PATH, headers: { 'X-Method-Override': 'DELETE' } },
    ];
    for (const item of badRequests) {
      for (const port of [caddyPorts.on, caddyPorts.throttle]) {
        const target = port === caddyPorts.on ? onApp : throttleApp;
        target.reset();
        const requestHeaders: Record<string, string> = { Origin: canonicalOrigin };
        Object.assign(requestHeaders, item.headers);
        const requestOptions: {
          path: string;
          headers: Record<string, string>;
          body?: string;
        } = { path: item.path, headers: requestHeaders };
        if (item.body !== undefined) requestOptions.body = item.body;
        const response = await rawRequest(port, requestOptions);
        expect(response.status).toBe(400);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(JSON.parse(response.body)).toEqual({
          statusCode: 400,
          error: 'BAD_REQUEST',
          message: 'Invalid player read request',
        });
        expect(response.headers['access-control-allow-origin']).toBeUndefined();
        target.expectIngressNoWork();
      }
    }
  });

  it('on disallowed Origin wins ingress 403 before auth/throttle with no CORS or app work', async () => {
    for (const port of [caddyPorts.on, caddyPorts.throttle]) {
      const target = port === caddyPorts.on ? onApp : throttleApp;
      target.reset();
      const response = await rawRequest(port, {
        path: ONLINE_PATH,
        headers: { Origin: 'https://evil.example' },
      });
      expect(response.status).toBe(403);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(JSON.parse(response.body)).toEqual({
        statusCode: 403,
        error: 'FORBIDDEN',
        message: 'Player read forbidden',
      });
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
      target.expectIngressNoWork();
    }
  });

  it('on auth guard precedes throttler and budget; missing/invalid/account-denied cookies normalize', async () => {
    for (const item of [
      { cookie: undefined, status: 401, error: 'UNAUTHORIZED', message: 'Authentication required' },
      {
        cookie: 'access_token=forged',
        status: 401,
        error: 'UNAUTHORIZED',
        message: 'Authentication required',
      },
      {
        cookie: pendingCookie,
        status: 403,
        error: 'AccountPending',
        message: 'Player read forbidden',
      },
    ] as const) {
      onApp.reset();
      const requestHeaders: Record<string, string> = { Origin: canonicalOrigin };
      if (item.cookie !== undefined) requestHeaders.Cookie = item.cookie;
      const response = await rawRequest(caddyPorts.on, {
        path: ONLINE_PATH,
        headers: requestHeaders,
      });
      expectFixedJson(response, item.status, item.error, item.message);
      expectCors(response, canonicalOrigin);
      expect(response.headers['retry-after']).toBeUndefined();
      onApp.expectNoControllerWork();
    }
  });

  it('on throttler guard 429 wins before controller/service lookup and JwtAuthGuard still precedes it', async () => {
    throttleApp.reset();
    const first = await rawRequest(caddyPorts.throttle, {
      path: ONLINE_PATH,
      headers: { Cookie: adminCookie, Origin: canonicalOrigin },
    });
    expectFixedJson(first, 409, 'PlayerCapabilityUnsupported', 'Player read profile unsupported');
    expect(throttleApp.serviceSpy).toHaveBeenCalledTimes(1);
    const hiddenSecond = await rawRequest(caddyPorts.throttle, {
      path: `/api/servers/${privateServerId}/player-management/online`,
      headers: { Cookie: adminCookie, Origin: canonicalOrigin },
    });
    expectFixedJson(hiddenSecond, 429, 'RATE_LIMITED', 'Too many requests');
    expect(hiddenSecond.headers['retry-after']).toBe('60');
    expect(hiddenSecond.headers['cache-control']).toBe('no-store');
    expectCors(hiddenSecond, canonicalOrigin);
    expect(throttleApp.serviceSpy).toHaveBeenCalledTimes(1);
    expect(throttleApp.admissionSpies[0]).not.toHaveBeenCalled();
    const missing = await rawRequest(caddyPorts.throttle, {
      path: ONLINE_PATH,
      headers: { Origin: canonicalOrigin },
    });
    expectFixedJson(missing, 401, 'UNAUTHORIZED', 'Authentication required');
    expectCors(missing, canonicalOrigin);
    expect(throttleApp.serviceSpy).toHaveBeenCalledTimes(1);
    // Valid preflight still succeeds on a throttle-exhausted handler without guards/budget.
    const preflight = await rawRequest(caddyPorts.throttle, {
      method: 'OPTIONS',
      path: ONLINE_PATH,
      headers: {
        Origin: canonicalOrigin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'X-Request-Id',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(canonicalOrigin);
    expect(throttleApp.serviceSpy).toHaveBeenCalledTimes(1);
  });

  it('on visible hidden and unsupported targets normalize service 404/409/403 through Caddy', async () => {
    onApp.reset();
    const unsupported = await rawRequest(caddyPorts.on, {
      path: ONLINE_PATH,
      headers: { Cookie: adminCookie, Origin: canonicalOrigin },
    });
    expectFixedJson(
      unsupported,
      409,
      'PlayerCapabilityUnsupported',
      'Player read profile unsupported',
    );
    expectCors(unsupported, canonicalOrigin);
    const hidden = await rawRequest(caddyPorts.on, {
      path: `/api/servers/${privateServerId}/player-management/online`,
      headers: { Cookie: modCookie, Origin: canonicalOrigin },
    });
    expectFixedJson(hidden, 404, 'NOT_FOUND', 'Not Found');
    expectCors(hidden, canonicalOrigin);
    const forbidden = await rawRequest(caddyPorts.on, {
      path: ONLINE_PATH,
      headers: { Cookie: modCookie, Origin: canonicalOrigin },
    });
    expectFixedJson(forbidden, 403, 'FORBIDDEN', 'Player read forbidden');
    expectCors(forbidden, canonicalOrigin);
    expect(onApp.serviceSpy).toHaveBeenCalledTimes(3);
  });

  it('neighbor routes and info remain unaffected through Caddy in both states', async () => {
    for (const port of [caddyPorts.off, caddyPorts.on]) {
      const neighbor = await rawRequest(port, { path: NEIGHBOR_PATH });
      expect(neighbor.status).toBe(200);
      expect(JSON.parse(neighbor.body)).toEqual({ neighbor: true });
      const info = await rawRequest(port, { path: '/api/info' });
      expect(info.status).toBe(200);
      const parsed = JSON.parse(info.body) as {
        capabilities: { servers: { playerManagement: boolean } };
      };
      expect(parsed.capabilities.servers.playerManagement).toBe(port === caddyPorts.on);
    }
  });
});
