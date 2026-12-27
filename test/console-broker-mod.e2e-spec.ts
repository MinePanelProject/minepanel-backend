/**
 * MOD console authorization matrix (PostgreSQL e2e, mocked Docker transport).
 * Requires the CI e2e environment; see test/console-broker.e2e-spec.ts header.
 */
import crypto from 'node:crypto';
import { ConsoleLogger, type INestApplication, ValidationPipe } from '@nestjs/common';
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
import { AuthModule } from '../src/auth/auth.module';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../src/auth/guards/permissions.guard';
import { RolesGuard } from '../src/auth/guards/roles.guard';
import { DbExceptionFilter } from '../src/common/filters/db-exception.filter';
import { CsrfOriginGuard } from '../src/common/guards/csrf-origin.guard';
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
import type { ExecutionTicket } from '../src/servers/execution-receipt';
import { RconAdmissionService } from '../src/servers/rcon-admission.service';
import { ServersModule } from '../src/servers/servers.module';
import { SetupModule } from '../src/setup/setup.module';
import { UsersModule } from '../src/users/users.module';
import { TestOwnershipModule } from './fixtures/process-ownership';
import { deleteFixtureRows } from './support/fixture-cleanup';
import { trustedExecutionReceipt } from './support/trusted-receipt-factory';
import { assertSafeTestDatabase } from './test-database';

const E2E_SETUP_TOKEN = 'e2e-mod-console-setup-token-9f27c4d1a6b34802';
const containerIdFor = (seed: string): string =>
  crypto.createHash('sha256').update(seed).digest('hex');
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

type RegisteredUser = {
  id: string;
  username: string;
  password: string;
  agent: ReturnType<typeof request.agent>;
};
type ConsoleBody = { command?: string; extra?: string };

const successTransportResult = async (
  ticket: ExecutionTicket,
  output = 'ok\n',
): Promise<TransportResult> => ({
  ok: true,
  value: { output, truncated: false },
  receipt: await trustedExecutionReceipt(ticket, {
    runIdentity: '2026-01-01T00:00:00.000000000Z',
    execId: 'exec-e2e',
    phase: 'EXIT_CONFIRMED',
    exitCode: 0,
  }),
});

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

describe('Console broker MOD authorization (PostgreSQL e2e, mocked Docker transport)', () => {
  let sql: postgres.Sql;
  let db: PostgresJsDatabase<typeof schema>;
  let app: INestApplication;
  let adminAgent: ReturnType<typeof request.agent>;
  let adminId: string;
  let regularUser: RegisteredUser;
  let modGlobal: RegisteredUser;
  let modScoped: RegisteredUser;
  let modNoGrant: RegisteredUser;
  let modLifecycle: RegisteredUser;
  let modRevoked: RegisteredUser;
  let openRunningId: string;
  let secondOpenId: string;
  let privateUnapprovedId: string;
  let privateApprovedId: string;
  let requestUnapprovedId: string;
  let missingServerId: string;
  let transportExecute: jest.Mock;
  let requestSequence = 0;
  const trackedUserIds = new Set<string>();
  const trackedServerIds = new Set<string>();

  const nextRequestId = (label: string): string => {
    requestSequence += 1;
    return `e2e-console-mod-${label}-${requestSequence}-${Date.now()}`;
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

  const login = async (
    username: string,
    password: string,
  ): Promise<ReturnType<typeof request.agent>> => {
    const agent = request.agent(app.getHttpServer());
    await agent.post('/api/auth/login').send({ identifier: username, password }).expect(200);
    return agent;
  };

  const register = async (label: string, password: string): Promise<RegisteredUser> => {
    const username = `e2e_mod_${label}_${Date.now()}`;
    await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({ email: `${username}@example.com`, username, password })
      .expect(201);
    const [row] = await db.select().from(schema.users).where(eq(schema.users.username, username));
    if (!row) throw new Error('registered fixture missing');
    trackedUserIds.add(row.id);
    return {
      id: row.id,
      username,
      password,
      agent: request.agent(app.getHttpServer()),
    };
  };

  const makeMod = async (label: string): Promise<RegisteredUser> => {
    const user = await register(label, 'ModPassword123!');
    await db.update(schema.users).set({ role: 'MOD' }).where(eq(schema.users.id, user.id));
    user.agent = await login(user.username, user.password);
    return user;
  };

  const createServer = async (values: {
    name: string;
    port: number;
    status: schema.Server['status'];
    containerId: string | null;
    accessType: schema.Server['accessType'];
    ownerId?: string;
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
      ownerId: values.ownerId ?? adminId,
      accessType: values.accessType,
    });
    trackedServerIds.add(id);
    app.get(RconAdmissionService).markProvisionedAfterBoot(id);
    return id;
  };

  const grantPermission = async (
    userId: string,
    payload: { permission: schema.ModPermission; serverId?: string | null },
    requestId: string,
  ): Promise<schema.ModPermissionRow> => {
    const response = await adminAgent
      .post(`/api/admin/users/${userId}/permissions`)
      .set('X-Request-Id', requestId)
      .send(payload)
      .expect(201);
    // SAFETY: the ADMIN grant endpoint returns a ModPermissionRow (schema mod_permissions select shape).
    return response.body as schema.ModPermissionRow;
  };

  const grantConsole = async (
    user: RegisteredUser,
    serverId: string | null,
    label: string,
  ): Promise<schema.ModPermissionRow> => {
    const requestId = nextRequestId(`grant-${label}`);
    const grant = await grantPermission(
      user.id,
      serverId === null
        ? { permission: 'SERVER_CONSOLE_EXECUTE' }
        : { permission: 'SERVER_CONSOLE_EXECUTE', serverId },
      requestId,
    );
    const grantAudit = await auditRows(requestId);
    expect(grantAudit).toHaveLength(1);
    expect(grantAudit[0]).toMatchObject({
      action: 'admin.mod_permission.grant',
      targetType: 'mod_permission',
      targetId: grant.id,
      outcome: 'SUCCESS',
      metadata: {
        userId: user.id,
        permission: 'SERVER_CONSOLE_EXECUTE',
        serverId,
      },
    });
    expect(grant.serverId).toBe(serverId);
    return grant;
  };

  const setupDefaultTransport = (): void => {
    transportExecute.mockImplementation(
      async (
        _target: ConsoleTarget,
        _command: ConsoleCommand,
        options: ConsoleTransportOptions,
      ): Promise<TransportResult> => {
        await options.beforeStart();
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
    app.use(cookieParser());
    app.use(requestIdMiddleware);
    app.setGlobalPrefix('api', { exclude: ['/health'] });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
    );
    await app.init();

    const stamp = Date.now();
    const adminUsername = `e2e_mod_admin_${stamp}`;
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
    trackedUserIds.add(adminId);
    adminAgent = await login(adminUsername, 'AdminPassword123!');

    regularUser = await register('user', 'UserPassword123!');
    regularUser.agent = await login(regularUser.username, regularUser.password);
    modGlobal = await makeMod('global');
    modScoped = await makeMod('scoped');
    modNoGrant = await makeMod('nogrant');
    modLifecycle = await makeMod('lifecycle');
    modRevoked = await makeMod('revoked');

    openRunningId = await createServer({
      name: 'e2e-mod-open',
      port: 25601,
      status: 'RUNNING',
      containerId: containerIdFor('open'),
      accessType: 'OPEN',
    });
    secondOpenId = await createServer({
      name: 'e2e-mod-open-2',
      port: 25602,
      status: 'RUNNING',
      containerId: containerIdFor('open-2'),
      accessType: 'OPEN',
    });
    privateUnapprovedId = await createServer({
      name: 'e2e-mod-private',
      port: 25603,
      status: 'RUNNING',
      containerId: containerIdFor('private'),
      accessType: 'PRIVATE',
      ownerId: modScoped.id,
    });
    privateApprovedId = await createServer({
      name: 'e2e-mod-private-approved',
      port: 25604,
      status: 'RUNNING',
      containerId: containerIdFor('private-approved'),
      accessType: 'PRIVATE',
    });
    requestUnapprovedId = await createServer({
      name: 'e2e-mod-request',
      port: 25605,
      status: 'RUNNING',
      containerId: containerIdFor('request'),
      accessType: 'REQUEST',
    });
    missingServerId = crypto.randomUUID();
    await db.insert(schema.serverAccess).values({
      userId: modScoped.id,
      serverId: privateApprovedId,
      status: 'APPROVED',
      approvedAt: new Date(),
    });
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

  it('grants global and scoped SERVER_CONSOLE_EXECUTE via the existing ADMIN endpoints and records audits', async () => {
    const globalGrant = await grantConsole(modGlobal, null, 'global');
    expect(globalGrant.permission).toBe('SERVER_CONSOLE_EXECUTE');
    const openGrant = await grantConsole(modScoped, openRunningId, 'scoped-open');
    expect(openGrant.serverId).toBe(openRunningId);
    await grantConsole(modScoped, privateUnapprovedId, 'scoped-private-owner');
    await grantConsole(modScoped, privateApprovedId, 'scoped-private-approved');

    for (const permission of ['SERVER_LIFECYCLE', 'SERVER_CONFIG'] as const) {
      const requestId = nextRequestId(`grant-${permission}`);
      const grant = await grantPermission(
        modLifecycle.id,
        { permission, serverId: openRunningId },
        requestId,
      );
      expect(grant.permission).toBe(permission);
      expect(await auditRows(requestId)).toHaveLength(1);
    }
  });

  it('keeps ADMIN unchanged without a permission query and keeps visibility broad for ADMIN', async () => {
    const openId = nextRequestId('admin-open');
    await sendConsole(adminAgent, openRunningId, openId, { command: 'list' }).expect(200);
    expect(await auditRows(openId)).toHaveLength(2);

    const privateId = nextRequestId('admin-private');
    await sendConsole(adminAgent, privateUnapprovedId, privateId, { command: 'list' }).expect(200);
    const audits = await auditRows(privateId);
    expect(audits.map((row) => row.action)).toEqual([
      'server.console.dispatch',
      'server.console.execute',
    ]);
    expect(audits.every((row) => row.actorId === adminId)).toBe(true);
  });

  it('allows a globally granted MOD on OPEN with unchanged audit/sentinel behavior, and returns 404 for hidden targets', async () => {
    const sentinel = 'E2E_MOD_SENTINEL_SAY_TEXT_5521';
    const responseSentinel = 'E2E_MOD_SENTINEL_OUTPUT_7712';
    transportExecute.mockImplementation(
      async (
        _target: ConsoleTarget,
        command: ConsoleCommand,
        options: ConsoleTransportOptions,
      ): Promise<TransportResult> => {
        expect(command).toEqual({ verb: 'say', text: sentinel });
        await options.beforeStart();
        return successTransportResult(options.ticket, `${responseSentinel}\n`);
      },
    );
    const requestId = nextRequestId('global-open');
    const response = await sendConsole(modGlobal.agent, openRunningId, requestId, {
      command: `say ${sentinel}`,
    }).expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body.commandId).toMatch(UUID_PATTERN);
    expect(response.body.output).toBe(`${responseSentinel}\n`);

    const audits = await auditRows(requestId);
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({
      actorType: 'USER',
      actorId: modGlobal.id,
      action: 'server.console.dispatch',
      targetId: openRunningId,
      outcome: 'SUCCESS',
      metadata: { commandId: response.body.commandId, verb: 'say', transport: 'docker_exec' },
    });
    expect(audits[1]).toMatchObject({
      actorType: 'USER',
      actorId: modGlobal.id,
      action: 'server.console.execute',
      targetId: openRunningId,
      outcome: 'SUCCESS',
    });
    expect(JSON.stringify({ audits, events: await eventRows(requestId) })).not.toContain(sentinel);
    expect(JSON.stringify({ audits, events: await eventRows(requestId) })).not.toContain(
      responseSentinel,
    );
    transportExecute.mockReset();
    setupDefaultTransport();

    for (const targetId of [privateUnapprovedId, requestUnapprovedId, missingServerId]) {
      const hiddenRequestId = nextRequestId('global-hidden');
      const hidden = await sendConsole(modGlobal.agent, targetId, hiddenRequestId, {
        command: 'list',
      }).expect(404);
      expect(hidden.headers['cache-control']).toBe('no-store');
      expect(hidden.body).toEqual({
        statusCode: 404,
        error: 'NOT_FOUND',
        message: 'Not Found',
        details: {},
        requestId: hiddenRequestId,
      });
      expect(await auditRows(hiddenRequestId)).toHaveLength(0);
    }
    expect(transportExecute).not.toHaveBeenCalled();
  });

  it('enforces scoped grants, approved visibility, missing grants, non-equivalent permissions, owners and roles', async () => {
    const scopedOpenRequestId = nextRequestId('scoped-open');
    await sendConsole(modScoped.agent, openRunningId, scopedOpenRequestId, {
      command: 'list',
    }).expect(200);
    expect(await auditRows(scopedOpenRequestId)).toHaveLength(2);

    const approvedRequestId = nextRequestId('scoped-approved');
    await sendConsole(modScoped.agent, privateApprovedId, approvedRequestId, {
      command: 'list',
    }).expect(200);
    const approvedAudits = await auditRows(approvedRequestId);
    expect(approvedAudits).toHaveLength(2);
    expect(approvedAudits.every((row) => row.actorId === modScoped.id)).toBe(true);

    // ownerId + a scoped grant to this PRIVATE server still do not grant visibility
    const ownerHiddenId = nextRequestId('owner-hidden');
    await sendConsole(modScoped.agent, privateUnapprovedId, ownerHiddenId, {
      command: 'list',
    }).expect(404);
    expect(await auditRows(ownerHiddenId)).toHaveLength(0);

    transportExecute.mockClear();
    const outOfScopeId = nextRequestId('scoped-out-of-scope');
    const outOfScope = await sendConsole(modScoped.agent, secondOpenId, outOfScopeId, {
      command: 'list',
    }).expect(403);
    expect(outOfScope.headers['cache-control']).toBe('no-store');
    expect(outOfScope.body).toMatchObject({
      statusCode: 403,
      error: 'FORBIDDEN',
      requestId: outOfScopeId,
    });
    expect(await auditRows(outOfScopeId)).toHaveLength(0);

    const noGrantId = nextRequestId('no-grant-open');
    await sendConsole(modNoGrant.agent, openRunningId, noGrantId, {
      command: 'list',
    }).expect(403);
    expect(await auditRows(noGrantId)).toHaveLength(0);

    const noGrantHiddenId = nextRequestId('no-grant-hidden');
    await sendConsole(modNoGrant.agent, privateUnapprovedId, noGrantHiddenId, {
      command: 'list',
    }).expect(404);
    expect(await auditRows(noGrantHiddenId)).toHaveLength(0);

    const lifecycleId = nextRequestId('lifecycle-not-equivalent');
    await sendConsole(modLifecycle.agent, openRunningId, lifecycleId, {
      command: 'list',
    }).expect(403);
    expect(await auditRows(lifecycleId)).toHaveLength(0);

    for (const targetId of [openRunningId, privateUnapprovedId]) {
      const userId = nextRequestId('user-role');
      await sendConsole(regularUser.agent, targetId, userId, { command: 'list' }).expect(403);
      expect(await auditRows(userId)).toHaveLength(0);
    }
    expect(transportExecute).not.toHaveBeenCalled();
  });

  it('applies grant revocation to the next request and returns the uniform 404 for MOD when the flag is off', async () => {
    const grant = await grantConsole(modRevoked, openRunningId, 'revoked');
    const beforeRevokeId = nextRequestId('before-revoke');
    await sendConsole(modRevoked.agent, openRunningId, beforeRevokeId, {
      command: 'list',
    }).expect(200);

    const revokeRequestId = nextRequestId('revoke');
    await adminAgent
      .delete(`/api/admin/users/${modRevoked.id}/permissions/${grant.id}`)
      .set('X-Request-Id', revokeRequestId)
      .expect(204);
    const revokeAudit = await auditRows(revokeRequestId);
    expect(revokeAudit).toHaveLength(1);
    expect(revokeAudit[0]).toMatchObject({
      action: 'admin.mod_permission.revoke',
      outcome: 'SUCCESS',
      metadata: {
        userId: modRevoked.id,
        permission: 'SERVER_CONSOLE_EXECUTE',
        serverId: openRunningId,
      },
    });

    transportExecute.mockClear();
    const afterRevokeId = nextRequestId('after-revoke');
    await sendConsole(modRevoked.agent, openRunningId, afterRevokeId, {
      command: 'list',
    }).expect(403);
    expect(await auditRows(afterRevokeId)).toHaveLength(0);
    expect(transportExecute).not.toHaveBeenCalled();

    process.env.SERVER_CONSOLE_ENABLED = 'false';
    for (const body of [
      { command: 'list' },
      { command: 'NOT_A_VERB', extra: 'ignored-while-off' },
    ]) {
      const requestId = nextRequestId('flag-off-mod');
      const response = await sendConsole(modGlobal.agent, openRunningId, requestId, body).expect(
        404,
      );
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
    expect(transportExecute).not.toHaveBeenCalled();
  });
});
