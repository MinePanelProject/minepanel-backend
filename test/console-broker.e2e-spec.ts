/**
 * Requires the CI e2e environment: TEST_DATABASE_URL (loopback Postgres),
 * JWT_SECRET, JWT_EXPIRES_IN, ENCRYPTION_KEY (64 hex chars), CORS_ORIGIN,
 * REQUIRE_ADMIN_APPROVAL=false, PANEL_VERSION=1.0.0. Leave DATABASE_URL unset
 * or use the migration sentinel from test/database-migration.e2e-spec.ts.
 * Docker is mocked in-process through the injectable CONSOLE_TRANSPORT token.
 */
import crypto from 'node:crypto';
import { ConsoleLogger, type INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { eq, inArray } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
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
import { currentRequestId } from '../src/common/request-context';
import { requestIdMiddleware } from '../src/common/request-id.middleware';
import { ConsoleModule } from '../src/console/console.module';
import {
  CONSOLE_TRANSPORT,
  type ConsoleCommand,
  type ConsoleTarget,
  type ConsoleTransport,
  type ConsoleTransportOptions,
  type TransportResult,
} from '../src/console/console.types';
import { DbModule, DRIZZLE } from '../src/db/db.module';
import * as schema from '../src/db/schema';
import { DOCKERODE } from '../src/docker/docker.constants';
import { DockerModule } from '../src/docker/docker.module';
import { DockerService } from '../src/docker/docker.service';
import { GatewayModule } from '../src/gateway/gateway.module';
import type { ExecutionReceipt, ExecutionTicket } from '../src/servers/execution-receipt';
import { RconAdmissionService } from '../src/servers/rcon-admission.service';
import { ServersModule } from '../src/servers/servers.module';
import { SetupModule } from '../src/setup/setup.module';
import { SystemEventsService } from '../src/system-events/system-events.service';
import { UsersModule } from '../src/users/users.module';
import { TestAdmissionOptionsModule } from './fixtures/admission-options';
import { TestOwnershipModule } from './fixtures/process-ownership';
import { deleteFixtureRows } from './support/fixture-cleanup';
import {
  type TrustedReceiptSpec,
  trustedExecutionReceipt,
} from './support/trusted-receipt-factory';
import { assertSafeTestDatabase } from './test-database';

const E2E_SETUP_TOKEN = 'e2e-setup-token-9f27c4d1a6b34802';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

type ConsoleBody = { command?: string; extra?: string };
type RegisteredUser = {
  id: string;
  username: string;
  password: string;
  agent: ReturnType<typeof request.agent>;
};
type CaptureLogs = {
  calls: string[];
};

const receiptFor = (
  ticket: ExecutionTicket,
  overrides: Partial<TrustedReceiptSpec> = {},
): Promise<ExecutionReceipt> =>
  trustedExecutionReceipt(ticket, {
    phase: 'OUTCOME_UNKNOWN',
    runIdentity: '2026-01-01T00:00:00.000000000Z',
    execId: 'exec-e2e',
    exitCode: null,
    ...overrides,
  });

const successTransportResult = async (
  ticket: ExecutionTicket,
  output = 'ok\n',
  truncated = false,
): Promise<TransportResult> => ({
  ok: true,
  value: { output, truncated },
  receipt: await receiptFor(ticket, { phase: 'EXIT_CONFIRMED', exitCode: 0 }),
});

const failureTransportResult = (
  ticket: ExecutionTicket,
  reason: 'target_changed' | 'daemon_unavailable' | 'rcon_failed' | 'timeout' | 'invalid_stream',
  phase: 'not_started' | 'unknown' | 'finished',
): Promise<TransportResult> => {
  if (phase === 'not_started') {
    return receiptFor(ticket, {
      phase: 'NEVER_INVOKED',
      execId: null,
    }).then((receipt) => ({ ok: false as const, failure: { reason, phase }, receipt }));
  }
  if (phase === 'finished') {
    return receiptFor(ticket, { phase: 'EXIT_CONFIRMED', exitCode: 0 }).then((receipt) => ({
      ok: false as const,
      failure: { reason, phase },
      receipt,
    }));
  }
  return receiptFor(ticket).then((receipt) => ({
    ok: false as const,
    failure: { reason, phase },
    receipt,
  }));
};

const makeDockerDouble = () => ({
  ping: jest.fn().mockResolvedValue(true),
  createContainer: jest.fn(),
  startContainer: jest.fn(),
  stopContainer: jest.fn(),
  executeRconCommand: jest.fn(),
  removeContainer: jest.fn(),
  findManagedContainer: jest.fn().mockResolvedValue(null),
  inspectContainer: jest.fn(),
  getHostInfo: jest.fn(),
  getHostDiskInfo: jest.fn(),
});

const CONTAINER_1 = 'a'.repeat(64);
const CONTAINER_2 = 'b'.repeat(64);
const CONTAINER_DRIFTED = 'c'.repeat(64);

describe('Console command broker (PostgreSQL e2e, mocked Docker transport)', () => {
  let sql: postgres.Sql;
  let db: PostgresJsDatabase<typeof schema>;
  let app: INestApplication;
  let adminAgent: ReturnType<typeof request.agent>;
  let modUser: RegisteredUser;
  let regularUser: RegisteredUser;
  let recoveryUser: RegisteredUser;
  let adminId: string;
  let runningServerId: string;
  let secondRunningServerId: string;
  let stoppedServerId: string;
  let creatingServerId: string;
  let missingServerId: string;
  const trackedUserIds = new Set<string>();
  const trackedServerIds = new Set<string>();
  let transportExecute: jest.Mock;
  let requestSequence = 0;

  const nextRequestId = (label: string): string => {
    requestSequence += 1;
    return `e2e-console-${label}-${requestSequence}-${Date.now()}`;
  };

  const sendConsole = (
    agent: ReturnType<typeof request.agent>,
    targetServerId: string,
    requestId: string,
    body: ConsoleBody,
  ) =>
    agent
      .post(`/api/servers/${targetServerId}/console/commands`)
      .set('X-Request-Id', requestId)
      .send(body);

  const auditRows = async (requestId: string) =>
    db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.requestId, requestId))
      .orderBy(schema.auditLog.seq);

  const eventRows = async (requestId: string) =>
    db
      .select()
      .from(schema.systemEvents)
      .where(eq(schema.systemEvents.requestId, requestId))
      .orderBy(schema.systemEvents.seq);

  const captureLogger = (): CaptureLogs => {
    const calls: string[] = [];
    for (const method of ['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const) {
      jest.spyOn(ConsoleLogger.prototype, method).mockImplementation((message, ...rest) => {
        calls.push([message, ...rest].map(String).join(' '));
      });
    }
    return { calls };
  };

  const restoreLogger = (): void => {
    jest.restoreAllMocks();
  };

  const createServerRow = async (values: {
    name: string;
    port: number;
    status: schema.Server['status'];
    containerId: string | null;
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
      accessType: 'OPEN',
    });
    trackedServerIds.add(id);
    app.get(RconAdmissionService).markProvisionedAfterBoot(id);
    return id;
  };

  const login = async (
    username: string,
    password: string,
  ): Promise<ReturnType<typeof request.agent>> => {
    const agent = request.agent(app.getHttpServer());
    await agent.post('/api/auth/login').send({ identifier: username, password }).expect(200);
    return agent;
  };

  const setupDefaultTransport = (): void => {
    transportExecute.mockImplementation(
      async (
        _target: ConsoleTarget,
        _command: ConsoleCommand,
        options: ConsoleTransportOptions,
      ): Promise<TransportResult> => {
        await options.beforeStart();
        options.assertStartAllowed?.();
        return successTransportResult(options.ticket);
      },
    );
  };

  beforeAll(async () => {
    process.env.SETUP_TOKEN = E2E_SETUP_TOKEN;
    process.env.REQUIRE_ADMIN_APPROVAL = 'false';
    process.env.STOP_WARN_SECONDS = '0';
    process.env.SERVER_CONSOLE_ENABLED = 'true';
    const databaseUrl = assertSafeTestDatabase();
    sql = postgres(databaseUrl, { max: 8 });
    db = drizzle(sql, { schema });
    await db.delete(schema.setupState).where(eq(schema.setupState.id, 'singleton'));

    transportExecute = jest.fn();
    setupDefaultTransport();
    const consoleTransport: ConsoleTransport = {
      execute: (target, command, options) => transportExecute(target, command, options),
    };
    const docker = makeDockerDouble();

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        DbModule,
        SetupModule,
        UsersModule,
        AuthModule,
        AdminModule,
        DockerModule,
        ServersModule,
        TestOwnershipModule,
        TestAdmissionOptionsModule,
        ConsoleModule,
        GatewayModule,
      ],
      controllers: [AppController],
      providers: [
        { provide: APP_FILTER, useClass: DbExceptionFilter },
        { provide: APP_GUARD, useClass: CsrfOriginGuard },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_GUARD, useClass: PermissionsGuard },
      ],
    })
      .overrideProvider(DRIZZLE)
      .useValue(db)
      .overrideProvider(DockerService)
      .useValue(docker)
      .overrideProvider(DOCKERODE)
      .useValue({})
      .overrideProvider(CONSOLE_TRANSPORT)
      .useValue(consoleTransport)
      .setLogger(new ConsoleLogger())
      .compile();

    app = moduleFixture.createNestApplication();
    app.getHttpAdapter().getInstance().set('trust proxy', 1);
    app.use(cookieParser());
    app.use(requestIdMiddleware);
    app.setGlobalPrefix('api', { exclude: ['/health'] });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
    );
    await app.init();

    const stamp = Date.now();
    const adminUsername = `console_admin_${stamp}`;
    await request(app.getHttpServer())
      .post('/api/setup/init')
      .set('X-Setup-Token', E2E_SETUP_TOKEN)
      .send({
        email: `${adminUsername}@example.com`,
        username: adminUsername,
        password: 'AdminPassword123!',
      })
      .expect(201);
    const [admin] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.username, adminUsername));
    if (!admin) throw new Error('admin fixture missing');
    adminId = admin.id;
    trackedUserIds.add(adminId);
    adminAgent = await login(adminUsername, 'AdminPassword123!');

    const register = async (label: string, password: string): Promise<RegisteredUser> => {
      const username = `console_${label}_${stamp}`;
      await request(app.getHttpServer())
        .post('/api/auth/register')
        .send({ email: `${username}@example.com`, username, password })
        .expect(201);
      const [row] = await db.select().from(schema.users).where(eq(schema.users.username, username));
      if (!row) throw new Error('registered fixture missing');
      trackedUserIds.add(row.id);
      return { id: row.id, username, password, agent: request.agent(app.getHttpServer()) };
    };

    modUser = await register('mod', 'ModPassword123!');
    await db.update(schema.users).set({ role: 'MOD' }).where(eq(schema.users.id, modUser.id));
    modUser.agent = await login(modUser.username, modUser.password);

    regularUser = await register('user', 'UserPassword123!');
    regularUser.agent = await login(regularUser.username, regularUser.password);

    recoveryUser = await register('recovery', 'RecoveryPassword123!');
    recoveryUser.agent = await login(recoveryUser.username, recoveryUser.password);

    runningServerId = await createServerRow({
      name: 'console-running',
      port: 25571,
      status: 'RUNNING',
      containerId: CONTAINER_1,
    });
    secondRunningServerId = await createServerRow({
      name: 'console-running-2',
      port: 25572,
      status: 'RUNNING',
      containerId: CONTAINER_2,
    });
    stoppedServerId = await createServerRow({
      name: 'console-stopped',
      port: 25573,
      status: 'STOPPED',
      containerId: null,
    });
    creatingServerId = await createServerRow({
      name: 'console-creating',
      port: 25574,
      status: 'CREATING',
      containerId: null,
    });
    missingServerId = crypto.randomUUID();
  });

  afterAll(async () => {
    try {
      if (trackedServerIds.size > 0) {
        await db
          .delete(schema.serverAccess)
          .where(inArray(schema.serverAccess.serverId, [...trackedServerIds]));
      }
      if (trackedUserIds.size > 0) {
        await db
          .delete(schema.refreshTokens)
          .where(inArray(schema.refreshTokens.userId, [...trackedUserIds]));
        await db
          .delete(schema.modPermissions)
          .where(inArray(schema.modPermissions.userId, [...trackedUserIds]));
        await db
          .delete(schema.serverAccess)
          .where(inArray(schema.serverAccess.userId, [...trackedUserIds]));
      }
      await deleteFixtureRows(db, {
        serverIds: [...trackedServerIds],
        userIds: [...trackedUserIds],
      });
      await db.delete(schema.setupState).where(eq(schema.setupState.id, 'singleton'));
    } finally {
      try {
        if (app) await app.close();
      } finally {
        if (sql) await sql.end();
        process.env.SERVER_CONSOLE_ENABLED = 'true';
      }
    }
  });

  afterEach(() => {
    const admission = app.get(RconAdmissionService);
    admission.onModuleDestroy();
    // Test-only reset: the shared singleton must stay usable in-process;
    // production onModuleDestroy (app close) keeps barring admission.
    Object.defineProperty(admission, 'shuttingDown', {
      value: false,
      writable: true,
      configurable: true,
    });
    for (const id of trackedServerIds) admission.markProvisionedAfterBoot(id);
    transportExecute.mockReset();
    setupDefaultTransport();
    jest.restoreAllMocks();
    process.env.SERVER_CONSOLE_ENABLED = 'true';
  });

  it('publishes the consoleCommands capability only while the flag is exactly true', async () => {
    const enabled = await request(app.getHttpServer()).get('/api/info').expect(200);
    expect(enabled.body.capabilities.servers.consoleCommands).toBe(true);

    for (const value of ['false', 'TRUE', '1']) {
      process.env.SERVER_CONSOLE_ENABLED = value;
      const info = await request(app.getHttpServer()).get('/api/info').expect(200);
      expect(info.body.capabilities.servers.consoleCommands).toBe(false);
      const requestId = nextRequestId('flag-off');
      const response = await sendConsole(adminAgent, runningServerId, requestId, {
        command: 'list',
      }).expect(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        statusCode: 404,
        error: 'NOT_FOUND',
        message: 'Not Found',
        details: {},
        requestId,
      });
      expect(transportExecute).not.toHaveBeenCalled();
      expect(await auditRows(requestId)).toHaveLength(0);

      const invalidRequestId = nextRequestId('flag-off-invalid');
      const invalidResponse = await sendConsole(adminAgent, runningServerId, invalidRequestId, {
        command: 'NOT_A_VERB',
        extra: 'ignored-while-off',
      }).expect(404);
      expect(invalidResponse.headers['cache-control']).toBe('no-store');
      expect(invalidResponse.body).toEqual({
        statusCode: 404,
        error: 'NOT_FOUND',
        message: 'Not Found',
        details: {},
        requestId: invalidRequestId,
      });
      expect(transportExecute).not.toHaveBeenCalled();
      expect(await auditRows(invalidRequestId)).toHaveLength(0);
    }

    delete process.env.SERVER_CONSOLE_ENABLED;
    const unset = await request(app.getHttpServer()).get('/api/info').expect(200);
    expect(unset.body.capabilities.servers.consoleCommands).toBe(false);
    process.env.SERVER_CONSOLE_ENABLED = 'true';
  });

  it('enforces existing auth, CSRF, ADMIN role and forced-recovery guards with no-store error envelopes', async () => {
    const unauthId = nextRequestId('unauth');
    const unauth = await request(app.getHttpServer())
      .post(`/api/servers/${runningServerId}/console/commands`)
      .set('X-Request-Id', unauthId)
      .send({ command: 'list' })
      .expect(401);
    expect(unauth.headers['cache-control']).toBe('no-store');
    expect(unauth.body).toMatchObject({
      statusCode: 401,
      error: 'UNAUTHORIZED',
      requestId: unauthId,
    });

    const csrfId = nextRequestId('csrf');
    const csrf = await adminAgent
      .post(`/api/servers/${runningServerId}/console/commands`)
      .set('Origin', 'https://evil.example')
      .set('X-Request-Id', csrfId)
      .send({ command: 'list' })
      .expect(403);
    expect(csrf.headers['cache-control']).toBe('no-store');
    expect(csrf.body).toMatchObject({
      statusCode: 403,
      error: 'CsrfOriginForbidden',
      requestId: csrfId,
    });

    for (const nonAdmin of [regularUser, modUser]) {
      const requestId = nextRequestId('role');
      const response = await sendConsole(nonAdmin.agent, runningServerId, requestId, {
        command: 'list',
      }).expect(403);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toMatchObject({
        statusCode: 403,
        error: 'FORBIDDEN',
        requestId,
      });
    }
    expect(transportExecute).not.toHaveBeenCalled();

    const reset = await adminAgent
      .post(`/api/admin/users/${recoveryUser.id}/reset-password`)
      .expect(200);
    const tempPassword = reset.body.tempPassword;
    expect(tempPassword).toEqual(expect.any(String));
    const recoveryAgent = request.agent(app.getHttpServer());
    await recoveryAgent
      .post('/api/auth/login')
      .send({ identifier: recoveryUser.username, password: tempPassword })
      .expect(200);
    const recoveryRequestId = nextRequestId('recovery');
    const forced = await sendConsole(recoveryAgent, runningServerId, recoveryRequestId, {
      command: 'list',
    }).expect(403);
    expect(forced.headers['cache-control']).toBe('no-store');
    expect(forced.body).toMatchObject({
      statusCode: 403,
      error: 'PasswordChangeRequired',
      requestId: recoveryRequestId,
    });
    expect(transportExecute).not.toHaveBeenCalled();
  });

  it('rejects invalid verbs, extra fields and malformed ids with a fixed ValidationError envelope and no input echo', async () => {
    const sentinel = 'SENTINEL_COMMAND_OR_FIELD_42';
    const variants: ConsoleBody[] = [
      { command: 'LIST' },
      { command: 'Say hello' },
      { command: ' list' },
      { command: '/list' },
      { command: 'say ' },
      { command: `say ${sentinel}\nsecond` },
      { command: `LIST ${sentinel}`, extra: sentinel },
      { extra: sentinel },
      {},
    ];
    for (const body of variants) {
      const requestId = nextRequestId('validation');
      const response = await sendConsole(adminAgent, runningServerId, requestId, body).expect(400);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        statusCode: 400,
        error: 'ValidationError',
        message: 'Validation failed',
        details: {},
        requestId,
      });
      expect(JSON.stringify(response.body)).not.toContain(sentinel);
    }

    const badIdRequestId = nextRequestId('bad-id');
    const badId = await sendConsole(adminAgent, 'not-a-uuid', badIdRequestId, {
      command: 'list',
    }).expect(400);
    expect(badId.headers['cache-control']).toBe('no-store');
    expect(badId.body).toMatchObject({
      statusCode: 400,
      error: 'ValidationError',
      message: 'Validation failed',
      requestId: badIdRequestId,
    });
    expect(transportExecute).not.toHaveBeenCalled();
  });

  it('maps missing/CREATING/hidden targets to 404 and non-RUNNING targets to 409', async () => {
    for (const targetId of [missingServerId, creatingServerId]) {
      const requestId = nextRequestId('not-found');
      const response = await sendConsole(adminAgent, targetId, requestId, {
        command: 'list',
      }).expect(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        statusCode: 404,
        error: 'NOT_FOUND',
        message: 'Not Found',
        details: {},
        requestId,
      });
      expect(await auditRows(requestId)).toHaveLength(0);
    }

    const stoppedId = nextRequestId('stopped');
    const stopped = await sendConsole(adminAgent, stoppedServerId, stoppedId, {
      command: 'list',
    }).expect(409);
    expect(stopped.headers['cache-control']).toBe('no-store');
    expect(stopped.body).toEqual({
      statusCode: 409,
      error: 'ConsoleTargetUnavailable',
      message: 'Console target unavailable',
      details: {},
      requestId: stoppedId,
    });
    expect(transportExecute).not.toHaveBeenCalled();
  });

  it('commits dispatch before start, then success audit and completed event with the same commandId and requestId, without sentinel leaks', async () => {
    const requestId = nextRequestId('success');
    const commandSentinel = 'SENTINEL_SAY_COMMAND_TEXT_7731';
    const responseSentinel = 'SENTINEL_OUTPUT_TOKEN_9917';
    const logs = captureLogger();
    let dispatchSeenBeforeStart = false;

    transportExecute.mockImplementation(
      async (
        target: ConsoleTarget,
        command: ConsoleCommand,
        options: ConsoleTransportOptions,
      ): Promise<TransportResult> => {
        expect(currentRequestId()).toBe(requestId);
        expect(target).toEqual({
          serverId: runningServerId,
          localContainerId: CONTAINER_1,
        });
        expect(command).toEqual({ verb: 'say', text: commandSentinel });
        await options.beforeStart();
        const dispatch = await auditRows(requestId);
        expect(dispatch).toHaveLength(1);
        expect(dispatch[0]?.action).toBe('server.console.dispatch');
        expect(dispatch[0]?.metadata).toEqual({
          commandId: expect.stringMatching(UUID_PATTERN),
          verb: 'say',
          transport: 'docker_exec',
        });
        expect(dispatch[0]?.metadata).not.toHaveProperty('text');
        dispatchSeenBeforeStart = true;
        return successTransportResult(options.ticket, `${responseSentinel}\n`, true);
      },
    );

    const response = await sendConsole(adminAgent, runningServerId, requestId, {
      command: `say ${commandSentinel}`,
    }).expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-request-id']).toBe(requestId);
    const commandId = response.body.commandId;
    expect(commandId).toMatch(UUID_PATTERN);
    expect(commandId).not.toBe(requestId);
    expect(response.body).toEqual({
      commandId,
      output: `${responseSentinel}\n`,
      truncated: true,
    });
    expect(dispatchSeenBeforeStart).toBe(true);

    const audits = await auditRows(requestId);
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({
      actorType: 'USER',
      actorId: adminId,
      action: 'server.console.dispatch',
      targetType: 'server',
      targetId: runningServerId,
      outcome: 'SUCCESS',
      requestId,
      metadata: { commandId, verb: 'say', transport: 'docker_exec' },
    });
    expect(audits[1]).toMatchObject({
      actorType: 'USER',
      actorId: adminId,
      action: 'server.console.execute',
      targetType: 'server',
      targetId: runningServerId,
      outcome: 'SUCCESS',
      requestId,
      metadata: {
        commandId,
        verb: 'say',
        transport: 'docker_exec',
        truncated: true,
      },
    });
    expect(audits[1]?.metadata.durationMs).toEqual(expect.any(Number));
    expect(Number.isInteger(audits[1]?.metadata.durationMs)).toBe(true);
    expect(audits[0]?.seq).toBeLessThan(audits[1]?.seq ?? 0);

    const events = await eventRows(requestId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'server.console.completed',
      actorType: 'USER',
      actorId: adminId,
      targetType: 'server',
      targetId: runningServerId,
      requestId,
      payload: {
        commandId,
        verb: 'say',
        transport: 'docker_exec',
        from: 'DISPATCH_AUTHORIZED',
        to: 'COMPLETED',
        truncated: true,
      },
    });

    const persisted = JSON.stringify({ audits, events });
    expect(persisted).not.toContain(commandSentinel);
    expect(persisted).not.toContain(responseSentinel);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 0));
    new Logger('ConsoleE2E').log('console log capture probe');
    expect(logs.calls).toEqual(
      expect.arrayContaining([expect.stringContaining('console log capture probe')]),
    );
    expect(logs.calls.some((entry) => entry.includes('"event":"http.request"'))).toBe(true);
    expect(logs.calls.join('\n')).not.toContain(commandSentinel);
    expect(logs.calls.join('\n')).not.toContain(responseSentinel);
    restoreLogger();
  });

  it('returns 503 ConsoleAuditUnavailable with zero start when pre-dispatch audit persistence fails', async () => {
    const requestId = nextRequestId('pre-audit-fail');
    let startAttempted = false;
    transportExecute.mockImplementation(
      async (
        _target: ConsoleTarget,
        _command: ConsoleCommand,
        options: ConsoleTransportOptions,
      ): Promise<TransportResult> => {
        await options.beforeStart();
        startAttempted = true;
        return successTransportResult(options.ticket, 'should-not-return', false);
      },
    );
    const auditService = app.get(AuditService);
    jest.spyOn(auditService, 'record').mockRejectedValueOnce(new Error('audit unavailable'));

    const response = await sendConsole(adminAgent, runningServerId, requestId, {
      command: 'list',
    }).expect(503);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      statusCode: 503,
      error: 'ConsoleAuditUnavailable',
      message: 'Console audit unavailable',
      details: {},
      requestId,
    });
    expect(response.body).not.toHaveProperty('output');
    expect(startAttempted).toBe(false);
    expect(await auditRows(requestId)).toHaveLength(0);
    expect(await eventRows(requestId)).toHaveLength(0);
  });

  it('rolls back terminal audit/event on persistence failure and returns ConsoleAuditUnavailable without output', async () => {
    const requestId = nextRequestId('terminal-audit-fail');
    let startAttempted = false;
    transportExecute.mockImplementation(
      async (
        _target: ConsoleTarget,
        _command: ConsoleCommand,
        options: ConsoleTransportOptions,
      ): Promise<TransportResult> => {
        await options.beforeStart();
        startAttempted = true;
        return successTransportResult(options.ticket, 'SENTINEL_OUTPUT_DISCARDED', false);
      },
    );
    const auditService = app.get(AuditService);
    const originalRecord = auditService.record.bind(auditService);
    jest.spyOn(auditService, 'record').mockImplementation(async (input, executor) => {
      if (input.action === 'server.console.execute') {
        throw new Error('terminal audit insert failed');
      }
      return originalRecord(input, executor);
    });

    const response = await sendConsole(adminAgent, runningServerId, requestId, {
      command: 'list',
    }).expect(503);
    expect(response.body).toEqual({
      statusCode: 503,
      error: 'ConsoleAuditUnavailable',
      message: 'Console audit unavailable',
      details: {},
      requestId,
    });
    expect(JSON.stringify(response.body)).not.toContain('SENTINEL_OUTPUT_DISCARDED');
    expect(startAttempted).toBe(true);

    const audits = await auditRows(requestId);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.action).toBe('server.console.dispatch');
    expect(await eventRows(requestId)).toHaveLength(0);
  });

  it('rolls back the terminal audit when completed event persistence fails', async () => {
    const requestId = nextRequestId('event-fail');
    const eventsService = app.get(SystemEventsService);
    const originalEmit = eventsService.emit.bind(eventsService);
    jest.spyOn(eventsService, 'emit').mockImplementation(async (input, executor) => {
      if (input.type === 'server.console.completed') {
        throw new Error('event insert failed');
      }
      return originalEmit(input, executor);
    });

    const response = await sendConsole(adminAgent, runningServerId, requestId, {
      command: 'list',
    }).expect(503);
    expect(response.body).toMatchObject({
      statusCode: 503,
      error: 'ConsoleAuditUnavailable',
      requestId,
    });
    const audits = await auditRows(requestId);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.action).toBe('server.console.dispatch');
    expect(await eventRows(requestId)).toHaveLength(0);
  });

  it('aborts before start when the target changes between preflight and beforeStart, with no audit', async () => {
    const requestId = nextRequestId('target-change');
    let startAttempted = false;
    transportExecute.mockImplementation(
      async (
        _target: ConsoleTarget,
        _command: ConsoleCommand,
        options: ConsoleTransportOptions,
      ): Promise<TransportResult> => {
        await db
          .update(schema.servers)
          .set({ status: 'STOPPING' })
          .where(eq(schema.servers.id, runningServerId));
        try {
          await options.beforeStart();
        } finally {
          await db
            .update(schema.servers)
            .set({ status: 'RUNNING' })
            .where(eq(schema.servers.id, runningServerId));
        }
        startAttempted = true;
        return successTransportResult(options.ticket, 'should-not-return', false);
      },
    );

    const response = await sendConsole(adminAgent, runningServerId, requestId, {
      command: 'list',
    }).expect(409);
    expect(response.body).toEqual({
      statusCode: 409,
      error: 'ConsoleTargetUnavailable',
      message: 'Console target unavailable',
      details: {},
      requestId,
    });
    expect(startAttempted).toBe(false);
    expect(await auditRows(requestId)).toHaveLength(0);
    expect(await eventRows(requestId)).toHaveLength(0);
  });

  it('records a FAILURE audit after dispatch when transport fails and preserves the mapped error', async () => {
    const requestId = nextRequestId('post-dispatch-failure');
    transportExecute.mockImplementation(
      async (
        _target: ConsoleTarget,
        _command: ConsoleCommand,
        options: ConsoleTransportOptions,
      ): Promise<TransportResult> => {
        await options.beforeStart();
        return failureTransportResult(options.ticket, 'rcon_failed', 'finished');
      },
    );

    const response = await sendConsole(adminAgent, runningServerId, requestId, {
      command: 'list',
    }).expect(503);
    expect(response.body).toEqual({
      statusCode: 503,
      error: 'RconUnavailable',
      message: 'RCON unavailable',
      details: {},
      requestId,
    });
    const audits = await auditRows(requestId);
    expect(audits).toHaveLength(2);
    expect(audits[0]?.action).toBe('server.console.dispatch');
    expect(audits[1]).toMatchObject({
      action: 'server.console.execute',
      outcome: 'FAILURE',
      metadata: {
        verb: 'list',
        transport: 'docker_exec',
        reason: 'rcon_failed',
        phase: 'finished',
      },
    });
    expect(audits[1]?.metadata.durationMs).toEqual(expect.any(Number));
    expect(audits[1]?.metadata).not.toHaveProperty('truncated');
    expect(await eventRows(requestId)).toHaveLength(0);
  });

  it.each([
    ['target_changed', 409, 'ConsoleTargetUnavailable'],
    ['daemon_unavailable', 503, 'DockerUnavailable'],
    ['rcon_failed', 503, 'RconUnavailable'],
    ['invalid_stream', 503, 'RconUnavailable'],
    ['timeout', 504, 'ConsoleTimeout'],
  ] as const)('maps pre-dispatch transport failure %s to %i %s without audit', async (reason, status, errorCode) => {
    const requestId = nextRequestId(`pre-failure-${reason}`);
    transportExecute.mockImplementation(
      async (
        _target: ConsoleTarget,
        _command: ConsoleCommand,
        options: ConsoleTransportOptions,
      ): Promise<TransportResult> => failureTransportResult(options.ticket, reason, 'not_started'),
    );

    const response = await sendConsole(adminAgent, runningServerId, requestId, {
      command: 'list',
    }).expect(status);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toMatchObject({ statusCode: status, error: errorCode, requestId });
    expect(await auditRows(requestId)).toHaveLength(0);
  });

  it('returns 429 without Retry-After when capacity is exhausted by held slots', async () => {
    const admission = app.get(RconAdmissionService);
    const held: Array<ReturnType<RconAdmissionService['reserveSlot']>> = [];
    for (let index = 0; index < 4; index += 1) {
      const id = crypto.randomUUID();
      admission.markProvisionedAfterBoot(id);
      held.push(admission.reserveSlot(id, 'console'));
    }
    const requestId = nextRequestId('capacity');
    const response = await sendConsole(adminAgent, runningServerId, requestId, {
      command: 'list',
    }).expect(429);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['retry-after']).toBeUndefined();
    expect(response.body).toEqual({
      statusCode: 429,
      error: 'RATE_LIMITED',
      message: 'Too many requests',
      details: {},
      requestId,
    });
    expect(transportExecute).not.toHaveBeenCalled();
    for (const lease of held) lease.cancelUnused();
  });

  it('keeps same-server retries busy after an unknown outcome and leaves audit phase unknown', async () => {
    const requestId = nextRequestId('unknown-hold');
    transportExecute.mockImplementation(
      async (
        _target: ConsoleTarget,
        _command: ConsoleCommand,
        options: ConsoleTransportOptions,
      ): Promise<TransportResult> => {
        await options.beforeStart();
        return failureTransportResult(options.ticket, 'rcon_failed', 'unknown');
      },
    );
    const response = await sendConsole(adminAgent, runningServerId, requestId, {
      command: 'list',
    }).expect(503);
    expect(response.headers['cache-control']).toBe('no-store');
    const audits = await auditRows(requestId);
    expect(audits).toHaveLength(2);
    expect(audits[1]).toMatchObject({
      action: 'server.console.execute',
      outcome: 'FAILURE',
      metadata: { phase: 'unknown' },
    });
    expect(await eventRows(requestId)).toHaveLength(0);

    const busyId = nextRequestId('unknown-busy');
    const busy = await sendConsole(adminAgent, runningServerId, busyId, {
      command: 'list',
    }).expect(409);
    expect(busy.body).toEqual({
      statusCode: 409,
      error: 'ConsoleBusy',
      message: 'Console busy',
      details: {},
      requestId: busyId,
    });
    expect(transportExecute).toHaveBeenCalledTimes(1);
  });

  it('enforces 6 attempts per user per 60 seconds and returns RATE_LIMITED with Retry-After without transport', async () => {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await sendConsole(adminAgent, runningServerId, nextRequestId(`rate-${attempt}`), {
        command: 'list',
      }).expect(200);
    }
    transportExecute.mockClear();
    const requestId = nextRequestId('rate-7');
    const response = await sendConsole(adminAgent, runningServerId, requestId, {
      command: 'list',
    }).expect(429);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      statusCode: 429,
      error: 'RATE_LIMITED',
      message: 'Too many requests',
      details: {},
      requestId,
    });
    expect(response.headers['retry-after']).toEqual(expect.stringMatching(/^\d+$/u));
    const retryAfter = Number(response.headers['retry-after']);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(transportExecute).not.toHaveBeenCalled();
    expect(await auditRows(requestId)).toHaveLength(0);
  });

  it('withholds reply output and records fixed failure audit when an ADMIN is revoked after reply', async () => {
    const requestId = nextRequestId('withheld-after-reply');
    const sentinelOutput = 'SENTINEL_WITHHELD_REPLY_OUTPUT';
    let started = false;
    transportExecute.mockImplementation(
      async (
        _target: ConsoleTarget,
        _command: ConsoleCommand,
        options: ConsoleTransportOptions,
      ): Promise<TransportResult> => {
        await options.beforeStart();
        options.assertStartAllowed?.();
        await db.update(schema.users).set({ role: 'USER' }).where(eq(schema.users.id, adminId));
        started = true;
        return successTransportResult(options.ticket, sentinelOutput, false);
      },
    );

    try {
      const response = await sendConsole(adminAgent, runningServerId, requestId, {
        command: 'list',
      }).expect(403);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toMatchObject({ statusCode: 403, error: 'FORBIDDEN', requestId });
      expect(JSON.stringify(response.body)).not.toContain(sentinelOutput);
    } finally {
      await db.update(schema.users).set({ role: 'ADMIN' }).where(eq(schema.users.id, adminId));
    }

    expect(started).toBe(true);
    const audits = await auditRows(requestId);
    expect(audits).toHaveLength(2);
    expect(audits[0]?.action).toBe('server.console.dispatch');
    expect(audits[1]).toMatchObject({
      action: 'server.console.execute',
      outcome: 'FAILURE',
      metadata: { reason: 'result_withheld', phase: 'finished' },
    });
    expect(JSON.stringify(audits)).not.toContain(sentinelOutput);
    expect(await eventRows(requestId)).toHaveLength(0);
  });

  it('denies revocation before the final start snapshot with no audit and zero start', async () => {
    const requestId = nextRequestId('revoked-before-snapshot');
    let started = false;
    transportExecute.mockImplementation(
      async (
        _target: ConsoleTarget,
        _command: ConsoleCommand,
        options: ConsoleTransportOptions,
      ): Promise<TransportResult> => {
        await db.update(schema.users).set({ role: 'USER' }).where(eq(schema.users.id, adminId));
        try {
          await options.beforeStart();
        } finally {
          await db.update(schema.users).set({ role: 'ADMIN' }).where(eq(schema.users.id, adminId));
        }
        started = true;
        return successTransportResult(options.ticket, 'should-not-return', false);
      },
    );

    const response = await sendConsole(adminAgent, runningServerId, requestId, {
      command: 'list',
    }).expect(403);
    expect(response.body).toMatchObject({ statusCode: 403, error: 'FORBIDDEN', requestId });
    expect(started).toBe(false);
    expect(await auditRows(requestId)).toHaveLength(0);
    expect(await eventRows(requestId)).toHaveLength(0);
  });

  it('withholds reply output when the target becomes hidden or drifts after start', async () => {
    const hiddenRequestId = nextRequestId('withheld-hidden');
    transportExecute.mockImplementation(
      async (
        _target: ConsoleTarget,
        _command: ConsoleCommand,
        options: ConsoleTransportOptions,
      ): Promise<TransportResult> => {
        await options.beforeStart();
        options.assertStartAllowed?.();
        await db
          .update(schema.servers)
          .set({ status: 'CREATING' })
          .where(eq(schema.servers.id, runningServerId));
        return successTransportResult(options.ticket, 'SENTINEL_HIDDEN_OUTPUT', false);
      },
    );
    try {
      const response = await sendConsole(adminAgent, runningServerId, hiddenRequestId, {
        command: 'list',
      }).expect(404);
      expect(response.body).toMatchObject({ statusCode: 404, error: 'NOT_FOUND' });
      expect(JSON.stringify(response.body)).not.toContain('SENTINEL_HIDDEN_OUTPUT');
    } finally {
      await db
        .update(schema.servers)
        .set({ status: 'RUNNING' })
        .where(eq(schema.servers.id, runningServerId));
    }
    const hiddenAudits = await auditRows(hiddenRequestId);
    expect(hiddenAudits).toHaveLength(2);
    expect(hiddenAudits[1]).toMatchObject({
      action: 'server.console.execute',
      outcome: 'FAILURE',
      metadata: { reason: 'result_withheld', phase: 'finished' },
    });
    expect(await eventRows(hiddenRequestId)).toHaveLength(0);

    const driftRequestId = nextRequestId('withheld-drift');
    transportExecute.mockImplementation(
      async (
        _target: ConsoleTarget,
        _command: ConsoleCommand,
        options: ConsoleTransportOptions,
      ): Promise<TransportResult> => {
        await options.beforeStart();
        options.assertStartAllowed?.();
        await db
          .update(schema.servers)
          .set({ containerId: CONTAINER_DRIFTED })
          .where(eq(schema.servers.id, runningServerId));
        return successTransportResult(options.ticket, 'SENTINEL_DRIFT_OUTPUT', false);
      },
    );
    try {
      const response = await sendConsole(adminAgent, runningServerId, driftRequestId, {
        command: 'list',
      }).expect(409);
      expect(response.body).toMatchObject({
        statusCode: 409,
        error: 'ConsoleTargetUnavailable',
      });
      expect(JSON.stringify(response.body)).not.toContain('SENTINEL_DRIFT_OUTPUT');
    } finally {
      await db
        .update(schema.servers)
        .set({ containerId: CONTAINER_1 })
        .where(eq(schema.servers.id, runningServerId));
    }
    const driftAudits = await auditRows(driftRequestId);
    expect(driftAudits).toHaveLength(2);
    expect(driftAudits[1]).toMatchObject({
      action: 'server.console.execute',
      outcome: 'FAILURE',
      metadata: { reason: 'result_withheld', phase: 'finished' },
    });
    expect(await eventRows(driftRequestId)).toHaveLength(0);
  });

  it('allows only one in-flight command per server and returns ConsoleBusy for concurrent attempts', async () => {
    const gate = (() => {
      let resolveGate: (() => void) | undefined;
      const promise = new Promise<void>((resolve) => {
        resolveGate = resolve;
      });
      return { promise, resolve: () => resolveGate?.() };
    })();
    let firstStarted = false;
    transportExecute.mockImplementation(
      async (
        _target: ConsoleTarget,
        _command: ConsoleCommand,
        options: ConsoleTransportOptions,
      ): Promise<TransportResult> => {
        await options.beforeStart();
        firstStarted = true;
        await gate.promise;
        return successTransportResult(options.ticket, 'first\n', false);
      },
    );
    const firstRequestId = nextRequestId('busy-first');
    const first = sendConsole(adminAgent, secondRunningServerId, firstRequestId, {
      command: 'list',
    }).then((response) => response);
    for (let attempt = 0; attempt < 100 && !firstStarted; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(firstStarted).toBe(true);

    const busyRequestId = nextRequestId('busy-second');
    const busy = await sendConsole(adminAgent, secondRunningServerId, busyRequestId, {
      command: 'list',
    }).expect(409);
    expect(busy.headers['cache-control']).toBe('no-store');
    expect(busy.body).toEqual({
      statusCode: 409,
      error: 'ConsoleBusy',
      message: 'Console busy',
      details: {},
      requestId: busyRequestId,
    });
    expect(transportExecute).toHaveBeenCalledTimes(1);

    gate.resolve();
    const firstResponse = await first;
    expect(firstResponse.status).toBe(200);
    expect(firstResponse.body.output).toBe('first\n');
  });
});
