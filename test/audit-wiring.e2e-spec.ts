/**
 * Requires the CI e2e environment: TEST_DATABASE_URL (loopback Postgres),
 * JWT_SECRET, JWT_EXPIRES_IN, ENCRYPTION_KEY (64 hex chars), CORS_ORIGIN,
 * REQUIRE_ADMIN_APPROVAL=false, PANEL_VERSION=1.0.0. Leave DATABASE_URL unset
 * or use the migration sentinel from test/database-migration.e2e-spec.ts.
 */
import crypto from 'node:crypto';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { and, eq, inArray } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import request from 'supertest';
import { AdminModule } from '../src/admin/admin.module';
import { AuthModule } from '../src/auth/auth.module';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../src/auth/guards/permissions.guard';
import { RolesGuard } from '../src/auth/guards/roles.guard';
import { CsrfOriginGuard } from '../src/common/guards/csrf-origin.guard';
import { requestIdMiddleware } from '../src/common/request-id.middleware';
import { DbModule, DRIZZLE } from '../src/db/db.module';
import * as schema from '../src/db/schema';
import { DOCKERODE } from '../src/docker/docker.constants';
import { DockerModule } from '../src/docker/docker.module';
import { DockerService, RconUnavailableError } from '../src/docker/docker.service';
import { GatewayModule } from '../src/gateway/gateway.module';
import { ServersModule } from '../src/servers/servers.module';
import { SetupModule } from '../src/setup/setup.module';
import { UsersModule } from '../src/users/users.module';
import { TestOwnershipModule } from './fixtures/process-ownership';
import { deleteFixtureRows } from './support/fixture-cleanup';
import { assertSafeTestDatabase } from './test-database';

const E2E_SETUP_TOKEN = 'e2e-setup-token-9f27c4d1a6b34802';

type AuditExpectation = Partial<
  Omit<schema.AuditLogEntry, 'id' | 'seq' | 'occurredAt' | 'metadata'>
> & { metadata?: schema.AuditLogEntry['metadata'] | ReturnType<typeof expect.objectContaining> };
type EventExpectation = Partial<
  Omit<schema.SystemEventRow, 'id' | 'seq' | 'occurredAt' | 'payload'>
> & { payload?: schema.SystemEventRow['payload'] | ReturnType<typeof expect.objectContaining> };

const makeDockerDouble = () => ({
  ping: jest.fn().mockResolvedValue(true),
  createContainer: jest.fn().mockResolvedValue('container-audit-1'),
  startContainer: jest.fn().mockResolvedValue(undefined),
  stopContainer: jest.fn().mockResolvedValue('stopped'),
  executeRconCommand: jest.fn().mockRejectedValue(new RconUnavailableError()),
  removeContainer: jest.fn().mockResolvedValue(undefined),
  findManagedContainer: jest.fn().mockResolvedValue(null),
  inspectContainer: jest.fn().mockRejectedValue(new Error('unexpected inspect')),
  getHostInfo: jest.fn().mockResolvedValue({ totalRamMb: 8192, cpuCount: 8 }),
  getHostDiskInfo: jest.fn().mockResolvedValue({ totalDiskMb: 100000, freeDiskMb: 10000 }),
});

describe('Audit + system-event wiring (PostgreSQL e2e)', () => {
  let sql: postgres.Sql;
  let db: PostgresJsDatabase<typeof schema>;
  let app: INestApplication;
  let adminId: string;
  let userId: string;
  let serverId: string;
  let permissionId: string;
  let adminAgent: ReturnType<typeof request.agent>;
  let userAgent: ReturnType<typeof request.agent>;
  const trackedUserIds = new Set<string>();
  const trackedServerIds = new Set<string>();
  const trackedRequestIds: string[] = [];
  let requestSequence = 0;

  const nextRequestId = (label: string): string => {
    requestSequence += 1;
    const id = `e2e-audit-${label}-${requestSequence}-${Date.now()}`;
    trackedRequestIds.push(id);
    return id;
  };

  const auditRows = async (requestId: string) =>
    db.select().from(schema.auditLog).where(eq(schema.auditLog.requestId, requestId));

  const eventRows = async (requestId: string) =>
    db.select().from(schema.systemEvents).where(eq(schema.systemEvents.requestId, requestId));

  const expectAudit = async (
    requestId: string,
    expected: AuditExpectation,
  ): Promise<schema.AuditLogEntry> => {
    const rows = await auditRows(requestId);
    expect(rows).toEqual(expect.arrayContaining([expect.objectContaining(expected)]));
    const row = rows[0];
    if (!row) throw new Error('expected audit row missing');
    return row;
  };

  const expectEvent = async (requestId: string, expected: EventExpectation): Promise<void> => {
    const rows = await eventRows(requestId);
    expect(rows).toEqual(expect.arrayContaining([expect.objectContaining(expected)]));
  };

  beforeAll(async () => {
    process.env.SETUP_TOKEN = E2E_SETUP_TOKEN;
    process.env.REQUIRE_ADMIN_APPROVAL = 'false';
    process.env.STOP_WARN_SECONDS = '0';
    const databaseUrl = assertSafeTestDatabase();
    sql = postgres(databaseUrl, { max: 8 });
    db = drizzle(sql, { schema });
    await db.delete(schema.setupState).where(eq(schema.setupState.id, 'singleton'));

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
        GatewayModule,
      ],
      providers: [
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
      if (app) await app.close();
    } finally {
      if (sql) await sql.end();
    }
  });

  it('audits setup bootstrap success and invalid-token denials with the X-Request-Id propagated', async () => {
    const failedRequestId = nextRequestId('setup-fail');
    const missing = await request(app.getHttpServer())
      .post('/api/setup/init')
      .set('X-Setup-Token', 'wrong-token')
      .set('X-Request-Id', failedRequestId)
      .send({
        email: 'audit-denied@example.com',
        username: 'auditdenied',
        password: 'Password123!',
      })
      .expect(401);
    expect(missing.body).toEqual({ error: 'SetupTokenInvalid' });
    await expectAudit(failedRequestId, {
      actorType: 'SYSTEM',
      actorId: null,
      action: 'setup.admin.bootstrap',
      targetType: 'setup',
      targetId: 'singleton',
      outcome: 'FAILURE',
      metadata: { reason: 'invalid_setup_token' },
    });

    const adminUsername = `audit_admin_${Date.now()}`;
    const okRequestId = nextRequestId('setup-ok');
    const setup = await request(app.getHttpServer())
      .post('/api/setup/init')
      .set('X-Setup-Token', E2E_SETUP_TOKEN)
      .set('X-Request-Id', okRequestId)
      .send({
        email: `${adminUsername}@example.com`,
        username: adminUsername,
        password: 'AdminPassword123!',
      })
      .expect(201);
    expect(setup.body.message).toContain(adminUsername);

    const [admin] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.username, adminUsername));
    expect(admin.role).toBe('ADMIN');
    adminId = admin.id;
    trackedUserIds.add(adminId);

    await expectAudit(okRequestId, {
      actorType: 'SYSTEM',
      actorId: null,
      action: 'setup.admin.bootstrap',
      targetType: 'user',
      targetId: adminId,
      outcome: 'SUCCESS',
      requestId: okRequestId,
      metadata: { role: 'ADMIN', status: 'ACTIVE' },
    });
    await expectEvent(okRequestId, {
      type: 'setup.completed',
      actorType: 'SYSTEM',
      actorId: null,
      targetType: 'setup',
      targetId: 'singleton',
      requestId: okRequestId,
      payload: { adminUserId: adminId },
    });
  });

  it('audits registration, successful/failed login and logout-all with USER actors and request ids', async () => {
    const registerRequestId = nextRequestId('register');
    const userCredentials = {
      email: `audit_user_${Date.now()}@example.com`,
      username: `audituser${Date.now().toString().slice(-8)}`,
      password: 'UserPassword123!',
    };
    await request(app.getHttpServer())
      .post('/api/auth/register')
      .set('X-Request-Id', registerRequestId)
      .send(userCredentials)
      .expect(201);

    const [user] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.username, userCredentials.username));
    userId = user.id;
    trackedUserIds.add(userId);

    await expectAudit(registerRequestId, {
      actorType: 'USER',
      actorId: userId,
      action: 'auth.register',
      targetType: 'user',
      targetId: userId,
      outcome: 'SUCCESS',
      requestId: registerRequestId,
      metadata: { status: 'ACTIVE', role: 'USER' },
    });
    await expectEvent(registerRequestId, {
      type: 'user.registered',
      actorType: 'USER',
      actorId: userId,
      targetType: 'user',
      targetId: userId,
      requestId: registerRequestId,
      payload: { status: 'ACTIVE', role: 'USER' },
    });

    const failedLoginRequestId = nextRequestId('login-fail');
    await request(app.getHttpServer())
      .post('/api/auth/login')
      .set('X-Request-Id', failedLoginRequestId)
      .send({ identifier: userCredentials.username, password: 'wrong-password' })
      .expect(401);
    const failedLogin = await expectAudit(failedLoginRequestId, {
      actorType: 'USER',
      actorId: userId,
      action: 'auth.login',
      targetType: 'user',
      targetId: userId,
      outcome: 'FAILURE',
      requestId: failedLoginRequestId,
      metadata: { reason: 'wrong_credentials' },
    });
    expect(JSON.stringify(failedLogin.metadata ?? {})).not.toContain('wrong-password');

    userAgent = request.agent(app.getHttpServer());
    const loginRequestId = nextRequestId('login-ok');
    await userAgent
      .post('/api/auth/login')
      .set('X-Request-Id', loginRequestId)
      .send({ identifier: userCredentials.username, password: userCredentials.password })
      .expect(200);
    await expectAudit(loginRequestId, {
      actorType: 'USER',
      actorId: userId,
      action: 'auth.login',
      targetType: 'user',
      targetId: userId,
      outcome: 'SUCCESS',
      requestId: loginRequestId,
      metadata: { twoFactorRequired: false, temporaryAuth: false },
    });

    const logoutAllRequestId = nextRequestId('logout-all');
    await userAgent
      .post('/api/auth/logout-all')
      .set('X-Request-Id', logoutAllRequestId)
      .expect(200);
    await expectAudit(logoutAllRequestId, {
      actorType: 'USER',
      actorId: userId,
      action: 'auth.logout.all',
      targetType: 'user',
      targetId: userId,
      outcome: 'SUCCESS',
      requestId: logoutAllRequestId,
      metadata: { scope: 'all' },
    });
    await expectEvent(logoutAllRequestId, {
      type: 'auth.session.revoked',
      actorType: 'USER',
      actorId: userId,
      targetType: 'user',
      targetId: userId,
      requestId: logoutAllRequestId,
      payload: { scope: 'all' },
    });

    const adminLoginRequestId = nextRequestId('admin-login');
    adminAgent = request.agent(app.getHttpServer());
    const [admin] = await db.select().from(schema.users).where(eq(schema.users.id, adminId));
    await adminAgent
      .post('/api/auth/login')
      .set('X-Request-Id', adminLoginRequestId)
      .send({ identifier: admin.username, password: 'AdminPassword123!' })
      .expect(200);
    await expectAudit(adminLoginRequestId, {
      actorType: 'USER',
      actorId: adminId,
      action: 'auth.login',
      outcome: 'SUCCESS',
      requestId: adminLoginRequestId,
    });
  });

  it('audits admin role/status changes and MOD permission grant/revoke with the admin USER actor', async () => {
    const roleRequestId = nextRequestId('admin-role');
    await adminAgent
      .patch(`/api/admin/users/${userId}/role`)
      .set('X-Request-Id', roleRequestId)
      .send({ role: 'MOD' })
      .expect(200);
    await expectAudit(roleRequestId, {
      actorType: 'USER',
      actorId: adminId,
      action: 'admin.user.role.update',
      targetType: 'user',
      targetId: userId,
      outcome: 'SUCCESS',
      requestId: roleRequestId,
      metadata: { from: 'USER', to: 'MOD', modPermissionsRevoked: true },
    });
    await expectEvent(roleRequestId, {
      type: 'user.role.changed',
      actorType: 'USER',
      actorId: adminId,
      targetType: 'user',
      targetId: userId,
      requestId: roleRequestId,
      payload: { from: 'USER', to: 'MOD' },
    });

    const grantRequestId = nextRequestId('admin-grant');
    const granted = await adminAgent
      .post(`/api/admin/users/${userId}/permissions`)
      .set('X-Request-Id', grantRequestId)
      .send({ permission: 'SERVER_LIFECYCLE' })
      .expect(201);
    permissionId = granted.body.id;
    await expectAudit(grantRequestId, {
      actorType: 'USER',
      actorId: adminId,
      action: 'admin.mod_permission.grant',
      targetType: 'mod_permission',
      targetId: permissionId,
      outcome: 'SUCCESS',
      requestId: grantRequestId,
      metadata: { userId, permission: 'SERVER_LIFECYCLE', serverId: null },
    });
    await expectEvent(grantRequestId, {
      type: 'mod.permission.granted',
      actorType: 'USER',
      actorId: adminId,
      targetType: 'mod_permission',
      targetId: permissionId,
      requestId: grantRequestId,
      payload: { userId, permission: 'SERVER_LIFECYCLE', serverId: null },
    });

    const revokeRequestId = nextRequestId('admin-revoke');
    await adminAgent
      .delete(`/api/admin/users/${userId}/permissions/${permissionId}`)
      .set('X-Request-Id', revokeRequestId)
      .expect(204);
    await expectAudit(revokeRequestId, {
      actorType: 'USER',
      actorId: adminId,
      action: 'admin.mod_permission.revoke',
      targetType: 'mod_permission',
      targetId: permissionId,
      outcome: 'SUCCESS',
      requestId: revokeRequestId,
      metadata: { userId, permission: 'SERVER_LIFECYCLE', serverId: null },
    });
    await expectEvent(revokeRequestId, {
      type: 'mod.permission.revoked',
      actorType: 'USER',
      actorId: adminId,
      targetType: 'mod_permission',
      targetId: permissionId,
      requestId: revokeRequestId,
      payload: { userId, permission: 'SERVER_LIFECYCLE', serverId: null },
    });
  });

  it('audits server create, access request/approve/revoke, stop and delete with status-change events', async () => {
    const createRequestId = nextRequestId('server-create');
    const port = 25565 + crypto.randomInt(0, 101);
    const created = await adminAgent
      .post('/api/servers')
      .set('X-Request-Id', createRequestId)
      .send({
        name: `Audit e2e ${Date.now()}`,
        provider: 'PAPER',
        version: '1.21.1',
        port,
        accessType: 'REQUEST',
      })
      .expect(201);
    serverId = created.body.id;
    trackedServerIds.add(serverId);

    await expectAudit(createRequestId, {
      actorType: 'USER',
      actorId: adminId,
      action: 'server.create',
      targetType: 'server',
      targetId: serverId,
      outcome: 'SUCCESS',
      requestId: createRequestId,
      metadata: { status: 'RUNNING', accessType: 'REQUEST' },
    });
    await expectAudit(createRequestId, {
      action: 'server.lifecycle.transition',
      actorType: 'USER',
      actorId: adminId,
      targetType: 'server',
      targetId: serverId,
      metadata: expect.objectContaining({ from: 'CREATING', to: 'RUNNING' }),
    });
    await expectEvent(createRequestId, {
      type: 'server.status.changed',
      actorType: 'USER',
      actorId: adminId,
      targetType: 'server',
      targetId: serverId,
      payload: { from: 'CREATING', to: 'RUNNING' },
    });

    const userLoginRequestId = nextRequestId('user-login-access');
    const [user] = await db.select().from(schema.users).where(eq(schema.users.id, userId));
    await userAgent
      .post('/api/auth/login')
      .set('X-Request-Id', userLoginRequestId)
      .send({ identifier: user.username, password: 'UserPassword123!' })
      .expect(200);

    const accessRequestId = nextRequestId('access-request');
    await userAgent
      .post(`/api/servers/${serverId}/request-access`)
      .set('X-Request-Id', accessRequestId)
      .expect(201);
    const accessTargetId = `${serverId}:${userId}`;
    await expectAudit(accessRequestId, {
      actorType: 'USER',
      actorId: userId,
      action: 'server.access.request',
      targetType: 'server_access',
      targetId: accessTargetId,
      outcome: 'SUCCESS',
      requestId: accessRequestId,
      metadata: { serverId, userId, status: 'PENDING' },
    });
    await expectEvent(accessRequestId, {
      type: 'server.access.requested',
      actorType: 'USER',
      actorId: userId,
      targetType: 'server_access',
      targetId: accessTargetId,
      requestId: accessRequestId,
      payload: { serverId, userId, status: 'PENDING' },
    });

    const approveRequestId = nextRequestId('access-approve');
    await adminAgent
      .post(`/api/servers/${serverId}/access-requests/${userId}/approve`)
      .set('X-Request-Id', approveRequestId)
      .expect(200);
    await expectAudit(approveRequestId, {
      actorType: 'USER',
      actorId: adminId,
      action: 'server.access.approve',
      targetType: 'server_access',
      targetId: accessTargetId,
      outcome: 'SUCCESS',
      requestId: approveRequestId,
      metadata: { serverId, userId, status: 'APPROVED', accessType: 'REQUEST' },
    });
    await expectEvent(approveRequestId, {
      type: 'server.access.approved',
      actorType: 'USER',
      actorId: adminId,
      targetType: 'server_access',
      targetId: accessTargetId,
      requestId: approveRequestId,
      payload: { serverId, userId, status: 'APPROVED', accessType: 'REQUEST' },
    });

    const revokeRequestId = nextRequestId('access-revoke');
    await adminAgent
      .delete(`/api/servers/${serverId}/access-requests/${userId}`)
      .set('X-Request-Id', revokeRequestId)
      .expect(204);
    await expectAudit(revokeRequestId, {
      actorType: 'USER',
      actorId: adminId,
      action: 'server.access.revoke',
      targetType: 'server_access',
      targetId: accessTargetId,
      outcome: 'SUCCESS',
      requestId: revokeRequestId,
      metadata: { serverId, userId },
    });
    await expectEvent(revokeRequestId, {
      type: 'server.access.revoked',
      actorType: 'USER',
      actorId: adminId,
      targetType: 'server_access',
      targetId: accessTargetId,
      requestId: revokeRequestId,
      payload: { serverId, userId },
    });

    const stopRequestId = nextRequestId('server-stop');
    await adminAgent
      .post(`/api/servers/${serverId}/stop`)
      .set('X-Request-Id', stopRequestId)
      .expect(200);
    await expectAudit(stopRequestId, {
      actorType: 'USER',
      actorId: adminId,
      action: 'server.stop',
      targetType: 'server',
      targetId: serverId,
      outcome: 'SUCCESS',
      requestId: stopRequestId,
      metadata: { status: 'STOPPED' },
    });
    await expectAudit(stopRequestId, {
      action: 'server.lifecycle.transition',
      actorType: 'USER',
      actorId: adminId,
      targetId: serverId,
      metadata: expect.objectContaining({ from: 'RUNNING', to: 'STOPPING' }),
    });
    await expectAudit(stopRequestId, {
      action: 'server.lifecycle.transition',
      actorType: 'USER',
      actorId: adminId,
      targetId: serverId,
      metadata: expect.objectContaining({ from: 'STOPPING', to: 'STOPPED' }),
    });
    await expectEvent(stopRequestId, {
      type: 'server.status.changed',
      actorType: 'USER',
      actorId: adminId,
      targetId: serverId,
      payload: { from: 'STOPPING', to: 'STOPPED' },
    });

    const deleteRequestId = nextRequestId('server-delete');
    await adminAgent
      .delete(`/api/servers/${serverId}`)
      .set('X-Request-Id', deleteRequestId)
      .expect(202);
    await expectAudit(deleteRequestId, {
      actorType: 'USER',
      actorId: adminId,
      action: 'server.delete',
      targetType: 'server',
      targetId: serverId,
      outcome: 'SUCCESS',
      requestId: deleteRequestId,
    });
    await expectEvent(deleteRequestId, {
      type: 'server.deleted',
      actorType: 'USER',
      actorId: adminId,
      targetType: 'server',
      targetId: serverId,
      requestId: deleteRequestId,
    });
    const remaining = await db.select().from(schema.servers).where(eq(schema.servers.id, serverId));
    expect(remaining).toHaveLength(0);
  });

  it('audits admin user status changes and leaves append-only storage and JSON-only metadata intact', async () => {
    const statusRequestId = nextRequestId('admin-status');
    await adminAgent
      .patch(`/api/admin/users/${userId}/status`)
      .set('X-Request-Id', statusRequestId)
      .send({ status: 'BANNED' })
      .expect(200);
    await expectAudit(statusRequestId, {
      actorType: 'USER',
      actorId: adminId,
      action: 'admin.user.status.update',
      targetType: 'user',
      targetId: userId,
      outcome: 'SUCCESS',
      requestId: statusRequestId,
      metadata: { from: 'ACTIVE', to: 'BANNED', sessionsRevoked: true },
    });
    await expectEvent(statusRequestId, {
      type: 'user.status.changed',
      actorType: 'USER',
      actorId: adminId,
      targetType: 'user',
      targetId: userId,
      requestId: statusRequestId,
      payload: { from: 'ACTIVE', to: 'BANNED' },
    });

    const allAuditRows = await db
      .select()
      .from(schema.auditLog)
      .where(inArray(schema.auditLog.requestId, trackedRequestIds));
    const allEventRows = await db
      .select()
      .from(schema.systemEvents)
      .where(inArray(schema.systemEvents.requestId, trackedRequestIds));
    expect(allAuditRows.length).toBeGreaterThan(0);
    expect(allEventRows.length).toBeGreaterThan(0);

    const forbiddenMetadataFragments = [
      'AdminPassword123!',
      'UserPassword123!',
      E2E_SETUP_TOKEN,
      'wrong-token',
      'wrong-password',
      'passwordHash',
      'totpSecret',
      'totpBackupCodes',
    ];
    for (const row of allAuditRows) {
      expect(row.metadata).not.toBeNull();
      expect(Array.isArray(row.metadata)).toBe(false);
      expect(row.metadata).toEqual(expect.any(Object));
      expect(JSON.parse(JSON.stringify(row.metadata))).toEqual(row.metadata);
      const serialized = JSON.stringify(row.metadata);
      for (const fragment of forbiddenMetadataFragments) {
        expect(serialized).not.toContain(fragment);
      }
    }
    for (const row of allEventRows) {
      expect(row.payload).not.toBeNull();
      expect(Array.isArray(row.payload)).toBe(false);
      expect(row.payload).toEqual(expect.any(Object));
      expect(JSON.parse(JSON.stringify(row.payload))).toEqual(row.payload);
      const serialized = JSON.stringify(row.payload);
      for (const fragment of forbiddenMetadataFragments) {
        expect(serialized).not.toContain(fragment);
      }
    }

    const sampleAudit = allAuditRows[0];
    const sampleEvent = allEventRows[0];
    let auditUpdateRejected = false;
    try {
      await db
        .update(schema.auditLog)
        .set({ action: 'tampered.action' })
        .where(eq(schema.auditLog.id, sampleAudit.id));
    } catch {
      auditUpdateRejected = true;
    }
    expect(auditUpdateRejected).toBe(true);
    const [auditAfterUpdate] = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.id, sampleAudit.id));
    expect(auditAfterUpdate.action).toBe(sampleAudit.action);

    let auditDeleteRejected = false;
    try {
      await db.delete(schema.auditLog).where(eq(schema.auditLog.id, sampleAudit.id));
    } catch {
      auditDeleteRejected = true;
    }
    expect(auditDeleteRejected).toBe(true);
    const [auditAfterDelete] = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.id, sampleAudit.id));
    expect(auditAfterDelete).toBeDefined();

    let eventDeleteRejected = false;
    try {
      await db.delete(schema.systemEvents).where(eq(schema.systemEvents.id, sampleEvent.id));
    } catch {
      eventDeleteRejected = true;
    }
    expect(eventDeleteRejected).toBe(true);
    const [eventAfterDelete] = await db
      .select()
      .from(schema.systemEvents)
      .where(and(eq(schema.systemEvents.id, sampleEvent.id)));
    expect(eventAfterDelete).toBeDefined();
  });
});
