/**
 * Read-only console streaming Slice 1 (PostgreSQL e2e, mocked Docker log seam,
 * real socket.io-client). Requires the CI e2e environment; see console-broker.e2e-spec.ts.
 */
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { ConsoleLogger, type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import * as bcrypt from 'bcrypt';
import cookieParser from 'cookie-parser';
import { eq, inArray } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import { AdminModule } from '../src/admin/admin.module';
import { AppController } from '../src/app.controller';
import { AuditService } from '../src/audit/audit.service';
import { AuthModule } from '../src/auth/auth.module';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../src/auth/guards/permissions.guard';
import { RolesGuard } from '../src/auth/guards/roles.guard';
import { DbExceptionFilter } from '../src/common/filters/db-exception.filter';
import { CsrfOriginGuard } from '../src/common/guards/csrf-origin.guard';
import { requestIdMiddleware } from '../src/common/request-id.middleware';
import { DbModule, DRIZZLE } from '../src/db/db.module';
import * as schema from '../src/db/schema';
import { DOCKERODE } from '../src/docker/docker.constants';
import { DockerModule } from '../src/docker/docker.module';
import { DockerService } from '../src/docker/docker.service';
import { GatewayModule } from '../src/gateway/gateway.module';
import { SocketIoAdapter } from '../src/gateway/socket-io.adapter';
import { SocketReservationService } from '../src/gateway/socket-reservation.service';
import {
  CONSOLE_STREAM_TIMINGS,
  type ConsoleStreamTimings,
  DEFAULT_CONSOLE_STREAM_TIMINGS,
} from '../src/realtime/realtime.constants';
import { RealtimeModule } from '../src/realtime/realtime.module';
import { ConsoleStreamTicketService } from '../src/realtime/stream-ticket.service';
import { SetupModule } from '../src/setup/setup.module';
import { UsersModule } from '../src/users/users.module';
import { TestOwnershipModule } from './fixtures/process-ownership';
import { assertSafeTestDatabase } from './test-database';

const E2E_SETUP_TOKEN = 'e2e-stream-setup-token-9f27c4d1a6b34802';
const password = 'StreamPassword123!';
const ORIGIN = process.env.CORS_ORIGIN ?? 'http://localhost:3000';

const isAddressInfo = (value: AddressInfo | string | null): value is AddressInfo =>
  typeof value === 'object' && value !== null;

type LoginTokens = { accessToken: string; refreshToken: string };
type StreamEvent = {
  streamId?: string;
  seq?: number;
  code?: string;
  lines?: unknown[];
  serverId?: string;
};
type MintedTicketResponse = { ticket: string; expiresAt: string };
type SystemStatsPayload = { totalRamMb?: number; cpuCount?: number };
type StreamLineView = Readonly<{ channel: string; text: string }>;
type ManagedStreamFixture = {
  stream: PassThrough;
  write: (text: string, channel?: 'stdout' | 'stderr') => void;
  end: () => void;
  destroy: jest.Mock;
};
type DockerMock = {
  ping: jest.Mock;
  getHostInfo: jest.Mock;
  getHostDiskInfo: jest.Mock;
  getHostFreeMemoryMb: jest.Mock;
  openManagedLogStream: jest.Mock;
};
type MutableStreamTimings = {
  -readonly [Key in keyof ConsoleStreamTimings]: ConsoleStreamTimings[Key];
};

const parseMintedTicket = (response: request.Response): MintedTicketResponse => {
  // SAFETY: controlled POST /api/realtime/ticket response contract is { ticket: string, expiresAt: string }.
  const body = response.body as { ticket?: unknown; expiresAt?: unknown };
  if (typeof body.ticket !== 'string' || typeof body.expiresAt !== 'string') {
    throw new Error('missing minted ticket');
  }
  return { ticket: body.ticket, expiresAt: body.expiresAt };
};
type SocketCollector = {
  client: Socket;
  started: Promise<StreamEvent>;
  stopped: Promise<StreamEvent>;
  chunks: StreamEvent[];
  errors: string[];
  connected: Promise<void>;
};

const frame = (type: 1 | 2, payload: Buffer): Buffer => {
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
};

const loginTokensFrom = (response: request.Response): LoginTokens => {
  const setCookie = response.headers['set-cookie'];
  const cookies = Array.isArray(setCookie) ? setCookie : setCookie === undefined ? [] : [setCookie];
  const read = (name: string): string => {
    const matched = cookies.find((cookie) => cookie.startsWith(`${name}=`));
    if (!matched) throw new Error(`missing ${name} cookie`);
    return decodeURIComponent(matched.slice(name.length + 1).split(';')[0]);
  };
  return { accessToken: read('access_token'), refreshToken: read('refresh_token') };
};

describe('Console log streaming Slice 1 (PostgreSQL e2e, mocked Docker log seam)', () => {
  let sql: postgres.Sql;
  let db: PostgresJsDatabase<typeof schema>;
  let app: INestApplication;
  let port: number;
  let docker: DockerMock;
  let adminAgent: ReturnType<typeof request.agent>;
  let adminTokens: LoginTokens;
  let adminId: string;
  let modScopedId: string;
  let modScopedUser: { id: string; agent: ReturnType<typeof request.agent> };
  let modNoGrant: { id: string; agent: ReturnType<typeof request.agent> };
  let modExecute: { id: string; agent: ReturnType<typeof request.agent> };
  let openServerId: string;
  let privateServerId: string;
  let stoppedServerId: string;
  let creatingServerId: string;
  const userIds: string[] = [];
  const serverIds: string[] = [];
  const clients: Socket[] = [];
  let requestSequence = 0;
  let loginSequence = 0;
  let ticketSourceSequence = 0;
  let testTimings: MutableStreamTimings;

  const nextRequestId = (label: string): string => {
    requestSequence += 1;
    return `e2e-stream-${label}-${requestSequence}-${Date.now()}`;
  };

  const createUser = async (
    role: 'ADMIN' | 'MOD' | 'USER',
  ): Promise<{
    id: string;
    username: string;
    password: string;
    tokens: LoginTokens;
    agent: ReturnType<typeof request.agent>;
  }> => {
    const id = crypto.randomUUID();
    const username = `e2e_stream_${role.toLowerCase()}_${id.slice(0, 8)}`;
    await db.insert(schema.users).values({
      id,
      email: `${username}@example.com`,
      username,
      passwordHash: await bcrypt.hash(password, 4),
      role,
      status: 'ACTIVE',
    });
    userIds.push(id);
    loginSequence += 1;
    const agent = request.agent(app.getHttpServer());
    const response = await agent
      .post('/api/auth/login')
      .set('X-Forwarded-For', `10.20.0.${loginSequence}`)
      .send({ identifier: username, password })
      .expect(200);
    const tokens = loginTokensFrom(response);
    return { id, username, password, tokens, agent };
  };

  const createServer = async (values: {
    name: string;
    port: number;
    status: schema.Server['status'];
    containerId: string | null;
    accessType: schema.Server['accessType'];
  }): Promise<string> => {
    const id = crypto.randomUUID();
    await db.insert(schema.servers).values({
      id,
      name: values.name,
      provider: 'PAPER',
      version: '1.21.1',
      port: values.port,
      containerId: values.containerId,
      status: values.status,
      ownerId: adminId,
      accessType: values.accessType,
    });
    serverIds.push(id);
    return id;
  };

  const grant = async (
    userIdToGrant: string,
    permission: 'SERVER_CONSOLE_READ' | 'SERVER_CONSOLE_EXECUTE',
    serverId: string | null,
  ): Promise<string> => {
    const response = await adminAgent
      .post(`/api/admin/users/${userIdToGrant}/permissions`)
      .set('X-Request-Id', nextRequestId('grant'))
      .send(
        permission === 'SERVER_CONSOLE_READ' && serverId === null
          ? { permission }
          : serverId === null
            ? { permission }
            : { permission, serverId },
      )
      .expect(201);
    // SAFETY: ADMIN grant endpoint returns a ModPermissionRow with id.
    const body = response.body as { id: string };
    return body.id;
  };

  const mintTicket = (
    agent: ReturnType<typeof request.agent>,
    serverId: string,
    requestId: string,
    options: { origin?: string; body?: object; headers?: Record<string, string> } = {},
  ): request.Test => {
    app.get(ConsoleStreamTicketService).resetRateLimits();
    ticketSourceSequence += 1;
    const caller = agent
      .post('/api/realtime/ticket')
      .set('X-Request-Id', requestId)
      .set('X-Forwarded-For', `10.30.0.${ticketSourceSequence}`);
    if (options.origin !== undefined) caller.set('Origin', options.origin);
    for (const [key, value] of Object.entries(options.headers ?? {})) caller.set(key, value);
    return caller.send(options.body ?? { serverId });
  };

  const createManagedStream = (): ManagedStreamFixture => {
    const stream = new PassThrough();
    const destroy = jest.fn(() => {
      if (!stream.destroyed) stream.destroy();
    });
    docker.openManagedLogStream.mockResolvedValueOnce({
      ok: true,
      handle: { stream, destroy },
    });
    return {
      stream,
      write: (text, channel = 'stdout') => {
        stream.write(frame(channel === 'stdout' ? 1 : 2, Buffer.from(text, 'utf8')));
      },
      end: () => stream.end(),
      destroy,
    };
  };

  const connectStream = (
    ticket: string,
    options: {
      origin?: string;
      cookie?: string;
      transports?: ('websocket' | 'polling')[];
      auth?: Record<string, string | boolean>;
      query?: Record<string, string>;
      ack?: boolean;
    } = {},
  ): SocketCollector => {
    const headers: Record<string, string> = {};
    if (options.origin !== undefined) headers.Origin = options.origin;
    if (options.cookie !== undefined) headers.Cookie = options.cookie;
    const client = io(`http://127.0.0.1:${port}/console-stream`, {
      auth: options.auth === undefined ? { ticket } : options.auth,
      transports: options.transports ?? ['websocket'],
      reconnection: false,
      query: options.query,
      extraHeaders: headers,
    });
    clients.push(client);
    const chunks: StreamEvent[] = [];
    const errors: string[] = [];
    client.on('server.console.stream.chunk', (payload: StreamEvent, ack?: () => void) => {
      chunks.push(payload);
      if (options.ack !== false) ack?.();
    });
    client.on('connect_error', (error: Error) => errors.push(error.message));
    const connected = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('connect timeout')), 2_500);
      timer.unref();
      const settle = (): void => clearTimeout(timer);
      client.once('connect', () => {
        settle();
        resolve();
      });
      client.once('connect_error', (error: Error) => {
        settle();
        reject(error);
      });
      client.once('disconnect', () => {
        settle();
        reject(new Error('disconnected before connect'));
      });
    });
    const started = new Promise<StreamEvent>((resolve) => {
      client.once('server.console.stream.started', (payload: StreamEvent) => resolve(payload));
    });
    const stopped = new Promise<StreamEvent>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('stopped timeout')), 8_000);
      timer.unref();
      client.once('server.console.stream.stopped', (payload: StreamEvent) => {
        clearTimeout(timer);
        resolve(payload);
      });
    });
    void stopped.catch(() => undefined);
    return { client, started, stopped, chunks, errors, connected };
  };

  const expectSlotReleased = async (
    label: string,
    targetServerId = openServerId,
  ): Promise<void> => {
    const minted = await mintTicket(
      adminAgent,
      targetServerId,
      nextRequestId(`slot-${label}`),
    ).expect(200);
    const managed = createManagedStream();
    const collector = connectStream(parseMintedTicket(minted).ticket);
    await collector.connected;
    const outcome = await Promise.race([
      collector.started.then((payload) => ({ kind: 'started' as const, payload })),
      collector.stopped.then((payload) => {
        throw new Error(`Slot was not released (${label}): ${payload.code}`);
      }),
    ]);
    expect(outcome.kind).toBe('started');
    if (outcome.kind !== 'started') throw new Error('unreachable');
    expect(outcome.payload.serverId).toBe(targetServerId);
    collector.client.close();
    managed.end();
    await new Promise((resolve) => setTimeout(resolve, 50));
  };

  const waitForSocketDisconnect = async (
    collector: SocketCollector,
    timeoutMs = 4_000,
  ): Promise<void> => {
    if (!collector.client.connected) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('socket disconnect timeout')), timeoutMs);
      collector.client.once('disconnect', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  const waitForStoppedAuditReason = async (
    requestId: string,
    reason: string,
    label: string,
  ): Promise<void> => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const rows = await auditRows(requestId);
      if (
        rows.some(
          (row) =>
            row.action === 'server.console.stream.stopped' &&
            row.metadata &&
            !Array.isArray(row.metadata) &&
            row.metadata.reason === reason,
        )
      ) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out waiting for ${label} audit reason ${reason}`);
  };

  const openFreshModStream = async (
    label: string,
    targetServerId = openServerId,
  ): Promise<{
    mod: { id: string; agent: ReturnType<typeof request.agent> };
    requestId: string;
    managed: ManagedStreamFixture;
    collector: SocketCollector;
  }> => {
    const mod = await createUser('MOD');
    await grant(mod.id, 'SERVER_CONSOLE_READ', targetServerId);
    const requestId = nextRequestId(label);
    const minted = await mintTicket(mod.agent, targetServerId, requestId).expect(200);
    const managed = createManagedStream();
    const collector = connectStream(parseMintedTicket(minted).ticket);
    await collector.connected;
    await collector.started;
    return { mod, requestId, managed, collector };
  };

  const expectNoChunkAfterStop = async (
    collector: SocketCollector,
    managed: ManagedStreamFixture,
  ): Promise<void> => {
    const before = collector.chunks.length;
    try {
      managed.write('after-negative-check\n');
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(collector.chunks.length).toBe(before);
  };
  const auditRows = async (requestId: string) =>
    db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.requestId, requestId))
      .orderBy(schema.auditLog.seq);

  const eventRows = async (requestId: string) =>
    db.select().from(schema.systemEvents).where(eq(schema.systemEvents.requestId, requestId));

  beforeAll(async () => {
    process.env.SETUP_TOKEN = E2E_SETUP_TOKEN;
    process.env.REQUIRE_ADMIN_APPROVAL = 'false';
    process.env.STOP_WARN_SECONDS = '0';
    process.env.SERVER_CONSOLE_ENABLED = 'false';
    process.env.SERVER_CONSOLE_STREAM_ENABLED = 'true';
    const databaseUrl = assertSafeTestDatabase();
    sql = postgres(databaseUrl, { max: 8 });
    db = drizzle(sql, { schema });
    await db.delete(schema.setupState).where(eq(schema.setupState.id, 'singleton'));

    docker = {
      ping: jest.fn().mockResolvedValue(true),
      getHostInfo: jest.fn().mockResolvedValue({ totalRamMb: 4096, cpuCount: 8 }),
      getHostDiskInfo: jest.fn().mockResolvedValue({ totalDiskMb: 100000, freeDiskMb: 50000 }),
      getHostFreeMemoryMb: jest.fn().mockReturnValue(2048),
      openManagedLogStream: jest.fn(),
    };

    testTimings = {
      ...DEFAULT_CONSOLE_STREAM_TIMINGS,
      setupDeadlineMs: 2_000,
      maxDurationMs: 10_000,
      idleMs: 4_000,
      ackTimeoutMs: 1_000,
      revalidateIntervalMs: 60,
      revalidateTimeoutMs: 300,
      minBatchIntervalMs: 10,
      revalidateTickImmediateMs: 0,
    };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1_000 }]),
        DbModule,
        SetupModule,
        UsersModule,
        AuthModule,
        AdminModule,
        DockerModule,
        GatewayModule,
        RealtimeModule,
        TestOwnershipModule,
      ],
      controllers: [AppController],
      providers: [
        { provide: APP_FILTER, useClass: DbExceptionFilter },
        { provide: APP_GUARD, useClass: CsrfOriginGuard },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_GUARD, useClass: PermissionsGuard },
        { provide: APP_GUARD, useClass: ThrottlerGuard },
        { provide: CONSOLE_STREAM_TIMINGS, useValue: testTimings },
      ],
    })
      .overrideProvider(CONSOLE_STREAM_TIMINGS)
      .useValue(testTimings)
      .overrideProvider(DRIZZLE)
      .useValue(db)
      .overrideProvider(DockerService)
      .useValue(docker)
      .overrideProvider(DOCKERODE)
      .useValue({})
      .setLogger(new ConsoleLogger())
      .compile();

    app = moduleFixture.createNestApplication();
    app.getHttpAdapter().getInstance().set('trust proxy', true);
    app.use(cookieParser());
    app.use(requestIdMiddleware);
    app.setGlobalPrefix('api', { exclude: ['/health'] });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
    );
    app.useWebSocketAdapter(
      new SocketIoAdapter(
        app.get(SocketReservationService),
        app.get(ConfigService),
        app.getHttpServer(),
      ),
    );
    await app.init();
    await app.listen(0);
    const address = app.getHttpServer().address();
    if (!isAddressInfo(address)) throw new Error('ephemeral listener did not expose a port');
    port = address.port;

    const stamp = Date.now();
    const adminUsername = `e2e_stream_admin_${stamp}`;
    await request(app.getHttpServer())
      .post('/api/setup/init')
      .set('X-Setup-Token', E2E_SETUP_TOKEN)
      .send({
        email: `${adminUsername}@example.com`,
        username: adminUsername,
        password: 'AdminPassword123!',
      })
      .expect(201);
    const [adminRow] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.username, adminUsername));
    if (!adminRow) throw new Error('admin fixture missing');
    adminId = adminRow.id;
    userIds.push(adminId);
    loginSequence += 1;
    adminAgent = request.agent(app.getHttpServer());
    const adminLogin = await adminAgent
      .post('/api/auth/login')
      .set('X-Forwarded-For', `10.20.0.${loginSequence}`)
      .send({ identifier: adminUsername, password: 'AdminPassword123!' })
      .expect(200);
    adminTokens = loginTokensFrom(adminLogin);

    modScopedUser = await createUser('MOD');
    modScopedId = modScopedUser.id;
    modNoGrant = await createUser('MOD');
    modExecute = await createUser('MOD');

    openServerId = await createServer({
      name: 'e2e-stream-open',
      port: 25611,
      status: 'RUNNING',
      containerId: 'e2e-stream-container-open',
      accessType: 'OPEN',
    });
    privateServerId = await createServer({
      name: 'e2e-stream-private',
      port: 25613,
      status: 'RUNNING',
      containerId: 'e2e-stream-container-private',
      accessType: 'PRIVATE',
    });
    stoppedServerId = await createServer({
      name: 'e2e-stream-stopped',
      port: 25614,
      status: 'STOPPED',
      containerId: 'e2e-stream-container-stopped',
      accessType: 'OPEN',
    });
    creatingServerId = await createServer({
      name: 'e2e-stream-creating',
      port: 25615,
      status: 'CREATING',
      containerId: null,
      accessType: 'OPEN',
    });

    await db.insert(schema.serverAccess).values({
      serverId: privateServerId,
      userId: modScopedId,
      status: 'APPROVED',
      approvedAt: new Date(),
    });
    await grant(modScopedId, 'SERVER_CONSOLE_READ', privateServerId);
    await grant(modExecute.id, 'SERVER_CONSOLE_EXECUTE', null);
    await grant(modExecute.id, 'SERVER_CONSOLE_EXECUTE', openServerId);
  });

  afterEach(async () => {
    await Promise.all(
      clients.splice(0).map(
        (client) =>
          new Promise<void>((resolve) => {
            client.close();
            setTimeout(resolve, 20);
          }),
      ),
    );
    app.get(ConsoleStreamTicketService).resetRateLimits();
  });

  afterAll(async () => {
    for (const client of clients.splice(0)) client.close();
    await app.close();
    if (serverIds.length > 0)
      await db.delete(schema.servers).where(inArray(schema.servers.id, serverIds));
    if (userIds.length > 0) await db.delete(schema.users).where(inArray(schema.users.id, userIds));
    await sql.end();
  });

  it('publishes consoleStream capability only when the flag is exact true and flag off returns 404', async () => {
    const info = await request(app.getHttpServer()).get('/api/info').expect(200);
    expect(info.body.capabilities.realtime).toEqual({
      websocketTicket: false,
      consoleStream: true,
    });
    expect(info.body.capabilities.servers.consoleCommands).toBe(false);
    expect(info.body.api.protocolVersion).toBe(1);

    process.env.SERVER_CONSOLE_STREAM_ENABLED = 'false';
    await request(app.getHttpServer())
      .get('/api/info')
      .expect(200)
      .expect((res) => {
        expect(res.body.capabilities.realtime.consoleStream).toBe(false);
      });
    await mintTicket(adminAgent, openServerId, nextRequestId('flag-off'), {
      body: { invalid: true },
    }).expect(404);
    process.env.SERVER_CONSOLE_STREAM_ENABLED = 'true';
  });

  it('validates the exact {serverId} body and enforces roles/visibility/permission without leaking hidden targets', async () => {
    await mintTicket(adminAgent, openServerId, nextRequestId('bad-extra'), {
      body: { serverId: openServerId, extra: true },
    }).expect(400);
    await mintTicket(adminAgent, openServerId, nextRequestId('bad-uuid'), {
      body: { serverId: 'not-a-uuid' },
    }).expect(400);
    const user = await createUser('USER');
    await mintTicket(user.agent, openServerId, nextRequestId('user-role')).expect(403);
    await mintTicket(adminAgent, privateServerId, nextRequestId('admin-private')).expect(200);

    await mintTicket(modNoGrant.agent, openServerId, nextRequestId('mod-no-grant')).expect(403);
    await mintTicket(modNoGrant.agent, privateServerId, nextRequestId('mod-hidden')).expect(404);
    await mintTicket(
      modNoGrant.agent,
      stoppedServerId,
      nextRequestId('visible-no-grant-stopped'),
    ).expect(403);
    await mintTicket(
      modNoGrant.agent,
      creatingServerId,
      nextRequestId('mod-hidden-creating'),
    ).expect(404);
    await mintTicket(
      modScopedUser.agent,
      privateServerId,
      nextRequestId('mod-scoped-private'),
    ).expect(200);
    await mintTicket(modScopedUser.agent, openServerId, nextRequestId('mod-scoped-other')).expect(
      403,
    );
    const globalMod = await createUser('MOD');
    await grant(globalMod.id, 'SERVER_CONSOLE_READ', null);
    await mintTicket(globalMod.agent, openServerId, nextRequestId('mod-global-open')).expect(200);
    await mintTicket(
      globalMod.agent,
      privateServerId,
      nextRequestId('mod-read-no-visibility'),
    ).expect(404);
    await mintTicket(modExecute.agent, openServerId, nextRequestId('execute-not-read')).expect(403);
    await mintTicket(adminAgent, stoppedServerId, nextRequestId('stopped')).expect(409);
    await mintTicket(adminAgent, creatingServerId, nextRequestId('creating')).expect(404);
  });

  it('requires a valid refresh cookie and rejects an invalid refresh without rotating sessions', async () => {
    const server = app.getHttpServer();
    const caller = request(server).post('/api/realtime/ticket');
    caller
      .set('Cookie', `access_token=${adminTokens.accessToken}`)
      .set('X-Request-Id', nextRequestId('no-refresh'));
    await caller
      .send({ serverId: openServerId })
      .expect(401)
      .expect((res) => {
        expect(res.body.error).toBe('ConsoleSessionInvalid');
        expect(res.headers['cache-control']).toBe('no-store');
      });
    const tampered = request(server).post('/api/realtime/ticket');
    tampered
      .set('Cookie', `access_token=${adminTokens.accessToken}; refresh_token=not-a-jwt`)
      .set('X-Request-Id', nextRequestId('bad-refresh'));
    await tampered.send({ serverId: openServerId }).expect(401);
    // The failed verification did not rotate the refresh row: login again still works.
    const refreshed = await adminAgent.post('/api/auth/refresh').expect(200);
    adminTokens = loginTokensFrom(refreshed);
  });

  it('streams framed stdout/stderr with sanitization, started before chunks, and persists only bounded audit metadata', async () => {
    const requestId = nextRequestId('admin-stream');
    const minted = await mintTicket(adminAgent, openServerId, requestId).expect(200);
    expect(minted.headers['cache-control']).toBe('no-store');
    const mintBody = parseMintedTicket(minted);

    const managed = createManagedStream();
    const collector = connectStream(mintBody.ticket, { transports: ['websocket'] });
    await collector.connected;
    await expect(collector.started).resolves.toMatchObject({
      serverId: openServerId,
    });
    const startedEvent = await collector.started;
    expect(startedEvent.streamId).toEqual(expect.any(String));

    const sentinel = 'SENTINEL_STREAM_TEXT_DO_NOT_PERSIST_7c1f';
    managed.write(`hello ${sentinel}\n\x1b[31mred\x1b[0m\n`);
    managed.write(`err-line\n`, 'stderr');
    const stoppedPromise = collector.stopped;
    managed.end();
    const stopped = await stoppedPromise;
    expect(stopped).toEqual({ streamId: startedEvent.streamId, code: 'STREAM_ENDED' });
    expect(collector.chunks.length).toBeGreaterThan(0);
    // SAFETY: console-stream.chunk line contract is { channel: 'stdout'|'stderr', text: string } asserted by this test.
    const allLines = collector.chunks.flatMap((chunk) => chunk.lines ?? []) as StreamLineView[];
    expect(allLines.some((line) => line.channel === 'stderr' && line.text === 'err-line')).toBe(
      true,
    );
    expect(allLines.some((line) => line.text.includes(sentinel))).toBe(true);
    expect(allLines.every((line) => !line.text.includes('\x1b'))).toBe(true);
    expect(JSON.stringify(collector.chunks)).not.toContain('[0m');

    const rows = await auditRows(requestId);
    const startedAudit = rows.filter((row) => row.action === 'server.console.stream.started');
    const stoppedAudit = rows.filter((row) => row.action === 'server.console.stream.stopped');
    expect(startedAudit).toHaveLength(1);
    expect(stoppedAudit).toHaveLength(1);
    expect(startedAudit[0]).toMatchObject({
      targetType: 'server',
      targetId: openServerId,
      outcome: 'SUCCESS',
      metadata: { streamId: startedEvent.streamId, source: 'docker_logs' },
    });
    expect(stoppedAudit[0]).toMatchObject({
      targetType: 'server',
      targetId: openServerId,
      outcome: 'SUCCESS',
      metadata: { streamId: startedEvent.streamId, reason: 'STREAM_ENDED' },
    });
    expect(JSON.stringify(rows)).not.toContain(sentinel);
    expect(JSON.stringify(rows)).not.toContain('e2e-stream-container-open');
    expect(JSON.stringify(rows)).not.toContain(mintBody.ticket);
    await expect(eventRows(requestId)).resolves.toHaveLength(0);
  });

  it('rejects replay, wrong raw Origin, query tickets, extra auth keys, polling and ticket auth on legacy /', async () => {
    const requestId = nextRequestId('origin-replay');
    const minted = await mintTicket(adminAgent, openServerId, requestId, { origin: ORIGIN }).expect(
      200,
    );
    const ticket = parseMintedTicket(minted).ticket;

    const wrongOrigin = connectStream(ticket, { origin: `${ORIGIN}/` });
    await expect(wrongOrigin.connected).rejects.toThrow();
    // Wrong origin consumes the ticket: a correct retry is rejected as replay.
    const replay = connectStream(ticket, { origin: ORIGIN });
    await expect(replay.connected).rejects.toThrow();

    const noOriginMint = await mintTicket(
      adminAgent,
      openServerId,
      nextRequestId('query-ticket'),
    ).expect(200);
    const noOriginTicket = parseMintedTicket(noOriginMint).ticket;
    const queryClient = connectStream(noOriginTicket, { query: { ticket: noOriginTicket } });
    await expect(queryClient.connected).rejects.toThrow();

    const extraAuthMint = await mintTicket(
      adminAgent,
      openServerId,
      nextRequestId('auth-extra'),
    ).expect(200);
    const extraAuthTicket = parseMintedTicket(extraAuthMint).ticket;
    const extraAuthClient = connectStream(extraAuthTicket, {
      auth: { ticket: extraAuthTicket, extra: true },
    });
    await expect(extraAuthClient.connected).rejects.toThrow();

    const pollingMint = await mintTicket(adminAgent, openServerId, nextRequestId('polling')).expect(
      200,
    );
    const pollingTicket = parseMintedTicket(pollingMint).ticket;
    const pollingClient = connectStream(pollingTicket, { transports: ['polling'] });
    await expect(pollingClient.connected).rejects.toThrow();

    const nativeMint = await mintTicket(
      adminAgent,
      openServerId,
      nextRequestId('legacy-ticket'),
    ).expect(200);
    const legacyTicket = parseMintedTicket(nativeMint).ticket;
    const legacy = io(`http://127.0.0.1:${port}/`, {
      auth: { ticket: legacyTicket },
      transports: ['websocket'],
      reconnection: false,
    });
    clients.push(legacy);
    const legacyData: unknown[] = [];
    legacy.on('system.stats', (payload: SystemStatsPayload) => legacyData.push(payload));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(legacyData).toHaveLength(0);
    expect(legacy.connected).toBe(true);
  });

  it('binds one ticket-server stream, rejects a second observer as STREAM_BUSY, and keeps legacy / cookie metrics intact', async () => {
    const requestId = nextRequestId('busy');
    const minted = await mintTicket(adminAgent, openServerId, requestId).expect(200);
    const ticket = parseMintedTicket(minted).ticket;
    const managed = createManagedStream();
    const first = connectStream(ticket);
    await first.connected;
    const started = await first.started;
    expect(started.serverId).toBe(openServerId);

    // Same server second observer with a fresh ticket (MOD scoped grant on open server).
    const mod = await createUser('MOD');
    await grant(mod.id, 'SERVER_CONSOLE_READ', openServerId);
    const secondMint = await mintTicket(
      mod.agent,
      openServerId,
      nextRequestId('busy-second'),
    ).expect(200);
    const secondTicket = parseMintedTicket(secondMint).ticket;
    const second = connectStream(secondTicket);
    await second.connected;
    await expect(second.stopped).resolves.toMatchObject({ code: 'STREAM_BUSY' });
    expect(second.chunks).toHaveLength(0);

    // Legacy / gateway still serves cookie-authenticated system.stats.
    const legacy = io(`http://127.0.0.1:${port}/`, {
      transports: ['polling', 'websocket'],
      reconnection: false,
      extraHeaders: { Origin: ORIGIN, Cookie: `access_token=${adminTokens.accessToken}` },
    });
    clients.push(legacy);
    const stats = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('legacy stats timeout')), 3000);
      legacy.once('system.stats', (payload: SystemStatsPayload) => {
        clearTimeout(timer);
        resolve(payload);
      });
    });
    expect(stats).toMatchObject({ totalRamMb: 4096, cpuCount: 8 });

    managed.end();
    await expect(first.stopped).resolves.toMatchObject({ code: 'STREAM_ENDED' });
  });

  it('revokes an in-flight stream on grant loss without any chunk after the negative check and audits the stop', async () => {
    const mod = await createUser('MOD');
    const requestId = nextRequestId('revoke');
    const grantId = await grant(mod.id, 'SERVER_CONSOLE_READ', openServerId);
    const minted = await mintTicket(mod.agent, openServerId, requestId).expect(200);
    const ticket = parseMintedTicket(minted).ticket;
    const managed = createManagedStream();
    const collector = connectStream(ticket);
    await collector.connected;
    await collector.started;

    const revokeStartedAt = Date.now();
    await adminAgent
      .delete(`/api/admin/users/${mod.id}/permissions/${grantId}`)
      .set('X-Request-Id', nextRequestId('revoke-grant'))
      .expect(204);

    const stopped = await collector.stopped;
    expect(Date.now() - revokeStartedAt).toBeLessThan(3_000);
    expect(stopped).toMatchObject({ code: 'STREAM_REVOKED' });
    const chunksBefore = collector.chunks.length;
    managed.write('after revoke\n');
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(collector.chunks.length).toBe(chunksBefore);

    const rows = await auditRows(requestId);
    expect(rows.filter((row) => row.action === 'server.console.stream.started')).toHaveLength(1);
    expect(rows.filter((row) => row.action === 'server.console.stream.stopped')[0]).toMatchObject({
      outcome: 'FAILURE',
      metadata: { reason: 'STREAM_REVOKED' },
    });
  });

  it('throttles ticket minting per source at five requests per minute', async () => {
    const source = '10.99.42.7';
    const directMint = (agent: ReturnType<typeof request.agent>) => {
      ticketSourceSequence += 1;
      return agent
        .post('/api/realtime/ticket')
        .set('X-Forwarded-For', source)
        .set('X-Request-Id', nextRequestId('throttle'))
        .send({ serverId: openServerId });
    };
    for (let index = 0; index < 3; index += 1) {
      await directMint(adminAgent).expect(200);
    }
    const mod = await createUser('MOD');
    await grant(mod.id, 'SERVER_CONSOLE_READ', openServerId);
    await directMint(mod.agent).expect(200);
    await directMint(mod.agent).expect(200);
    await directMint(mod.agent).expect(429);
  });

  it('revokes an in-flight stream on refresh-token rotation and releases the slot', async () => {
    const fixture = await openFreshModStream('revoke-refresh-rotation');
    await fixture.mod.agent.post('/api/auth/refresh').expect(200);
    await expect(fixture.collector.stopped).resolves.toMatchObject({ code: 'STREAM_REVOKED' });
    await expectNoChunkAfterStop(fixture.collector, fixture.managed);
    await expectSlotReleased('after-refresh-rotation');
  });

  it('revokes an in-flight stream when the account is banned and releases the slot', async () => {
    const fixture = await openFreshModStream('revoke-ban');
    await adminAgent
      .patch(`/api/admin/users/${fixture.mod.id}/status`)
      .send({ status: 'BANNED' })
      .expect(200);
    await expect(fixture.collector.stopped).resolves.toMatchObject({ code: 'STREAM_REVOKED' });
    await expectNoChunkAfterStop(fixture.collector, fixture.managed);
    await expectSlotReleased('after-ban');
  });

  it('revokes an in-flight stream on a direct status change that keeps the session and releases the slot', async () => {
    const fixture = await openFreshModStream('revoke-status-direct');
    await db
      .update(schema.users)
      .set({ status: 'BANNED' })
      .where(eq(schema.users.id, fixture.mod.id));
    await expect(fixture.collector.stopped).resolves.toMatchObject({ code: 'STREAM_REVOKED' });
    await expectNoChunkAfterStop(fixture.collector, fixture.managed);
    await expectSlotReleased('after-status-direct');
  });

  it('revokes an in-flight stream on a direct forced-recovery flag and releases the slot', async () => {
    const fixture = await openFreshModStream('revoke-recovery-direct');
    await db
      .update(schema.users)
      .set({ mustChangePassword: true })
      .where(eq(schema.users.id, fixture.mod.id));
    await expect(fixture.collector.stopped).resolves.toMatchObject({ code: 'STREAM_REVOKED' });
    await expectNoChunkAfterStop(fixture.collector, fixture.managed);
    await expectSlotReleased('after-recovery-direct');
  });

  it('revokes an in-flight stream when MOD is demoted to USER and releases the slot', async () => {
    const fixture = await openFreshModStream('revoke-demotion');
    await adminAgent
      .patch(`/api/admin/users/${fixture.mod.id}/role`)
      .send({ role: 'USER' })
      .expect(200);
    await expect(fixture.collector.stopped).resolves.toMatchObject({ code: 'STREAM_REVOKED' });
    await expectNoChunkAfterStop(fixture.collector, fixture.managed);
    await expectSlotReleased('after-demotion');
  });

  it('revokes an in-flight stream on forced password recovery and releases the slot', async () => {
    const fixture = await openFreshModStream('revoke-forced-recovery');
    await adminAgent.post(`/api/admin/users/${fixture.mod.id}/reset-password`).send({}).expect(200);
    await expect(fixture.collector.stopped).resolves.toMatchObject({ code: 'STREAM_REVOKED' });
    await expectNoChunkAfterStop(fixture.collector, fixture.managed);
    await expectSlotReleased('after-forced-recovery');
  });

  it('revokes an in-flight stream when the target container changes (TARGET_UNAVAILABLE) and releases the slot', async () => {
    const targetServerId = await createServer({
      name: `e2e-stream-target-change-${Date.now()}`,
      port: 25616,
      status: 'RUNNING',
      containerId: `e2e-stream-container-before-${Date.now()}`,
      accessType: 'OPEN',
    });
    const fixture = await openFreshModStream('revoke-target-change', targetServerId);
    await db
      .update(schema.servers)
      .set({ containerId: `e2e-stream-container-after-${Date.now()}` })
      .where(eq(schema.servers.id, targetServerId));
    await expect(fixture.collector.stopped).resolves.toMatchObject({ code: 'TARGET_UNAVAILABLE' });
    await expectNoChunkAfterStop(fixture.collector, fixture.managed);
    await expectSlotReleased('after-target-change', targetServerId);
  });

  it('revokes an in-flight stream on explicit logout and releases the slot', async () => {
    const fixture = await openFreshModStream('revoke-logout');
    await fixture.mod.agent.post('/api/auth/logout').expect(200);
    await expect(fixture.collector.stopped).resolves.toMatchObject({ code: 'STREAM_REVOKED' });
    await expectNoChunkAfterStop(fixture.collector, fixture.managed);
    await expectSlotReleased('after-logout');
  });

  it('closes an idle stream with STREAM_IDLE and releases the slot', async () => {
    const originalIdleMs = testTimings.idleMs;
    testTimings.idleMs = 150;
    try {
      const requestId = nextRequestId('idle');
      const minted = await mintTicket(adminAgent, openServerId, requestId).expect(200);
      createManagedStream();
      const collector = connectStream(parseMintedTicket(minted).ticket);
      await collector.connected;
      await collector.started;
      await expect(collector.stopped).resolves.toMatchObject({ code: 'STREAM_IDLE' });
    } finally {
      testTimings.idleMs = originalIdleMs;
    }
    await expectSlotReleased('after-idle');
  });

  it('closes a stream at the max-duration/expiry cap and releases the slot', async () => {
    const originalMaxDurationMs = testTimings.maxDurationMs;
    testTimings.maxDurationMs = 500;
    try {
      const requestId = nextRequestId('expiry');
      const minted = await mintTicket(adminAgent, openServerId, requestId).expect(200);
      createManagedStream();
      const collector = connectStream(parseMintedTicket(minted).ticket);
      await collector.connected;
      await collector.started;
      await expect(collector.stopped).resolves.toMatchObject({ code: 'STREAM_EXPIRED' });
    } finally {
      testTimings.maxDurationMs = originalMaxDurationMs;
    }
    await expectSlotReleased('after-expiry');
  });

  it('closes with STREAM_OPEN_TIMEOUT when the reader never opens, and releases the slot', async () => {
    const originalSetupDeadlineMs = testTimings.setupDeadlineMs;
    testTimings.setupDeadlineMs = 250;
    try {
      docker.openManagedLogStream.mockImplementationOnce(() => new Promise<never>(() => undefined));
      const requestId = nextRequestId('open-timeout');
      const minted = await mintTicket(adminAgent, openServerId, requestId).expect(200);
      const collector = connectStream(parseMintedTicket(minted).ticket);
      await collector.connected;
      await expect(collector.stopped).resolves.toMatchObject({ code: 'STREAM_OPEN_TIMEOUT' });
      expect(collector.chunks).toHaveLength(0);
    } finally {
      testTimings.setupDeadlineMs = originalSetupDeadlineMs;
    }
    await expectSlotReleased('after-open-timeout');
  });

  it('closes an unacknowledged batch with SLOW_CONSUMER and releases the slot', async () => {
    const originalAckTimeoutMs = testTimings.ackTimeoutMs;
    testTimings.ackTimeoutMs = 150;
    try {
      const requestId = nextRequestId('ack-stall');
      const minted = await mintTicket(adminAgent, openServerId, requestId).expect(200);
      const managed = createManagedStream();
      const collector = connectStream(parseMintedTicket(minted).ticket, { ack: false });
      await collector.connected;
      await collector.started;
      managed.write('ack-stall\n');
      await waitForSocketDisconnect(collector);
      expect(collector.chunks.length).toBeGreaterThan(0);
      await waitForStoppedAuditReason(requestId, 'SLOW_CONSUMER', 'ack-stall');
    } finally {
      testTimings.ackTimeoutMs = originalAckTimeoutMs;
    }
    await expectSlotReleased('after-ack-stall');
  });

  it('closes with AUDIT_UNAVAILABLE and delivers zero chunks when the start audit fails', async () => {
    const requestId = nextRequestId('audit-fail');
    const minted = await mintTicket(adminAgent, openServerId, requestId).expect(200);
    const ticket = parseMintedTicket(minted).ticket;
    const managed = createManagedStream();
    const auditSpy = jest
      .spyOn(app.get(AuditService), 'record')
      .mockRejectedValueOnce(new Error('audit down'));
    const collector = connectStream(ticket);
    await collector.connected;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => resolve(), 600);
      collector.client.once('disconnect', () => {
        clearTimeout(timer);
        resolve();
      });
      collector.client.once('connect_error', reject);
    });
    expect(collector.chunks).toHaveLength(0);
    expect(managed.destroy).toHaveBeenCalled();
    auditSpy.mockRestore();
    await expect(auditRows(requestId)).resolves.toHaveLength(0);
  });

  it('rejects a ticket on the /console-stream namespace after the flag is switched off', async () => {
    const minted = await mintTicket(
      adminAgent,
      openServerId,
      nextRequestId('toggle-ticket'),
    ).expect(200);
    const ticket = parseMintedTicket(minted).ticket;
    process.env.SERVER_CONSOLE_STREAM_ENABLED = 'false';
    const collector = connectStream(ticket);
    await expect(collector.connected).rejects.toThrow();
    process.env.SERVER_CONSOLE_STREAM_ENABLED = 'true';
  });
});
