import crypto from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { sql as drizzleSql, eq } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { AuditService } from '../src/audit/audit.service';
import * as schema from '../src/db/schema';
import { RestoreNotFoundError, RestoreValidationError } from '../src/filesystem/backup.errors';
import { FileEnrollmentService } from '../src/filesystem/file-enrollment.service';
import { RestoresService } from '../src/filesystem/restores.service';
import {
  assertNoActiveLifecycle,
  assertNoFileEnrollment,
  hasActiveFileLease,
  hasActiveLifecycle,
  lockLifecycle,
} from '../src/servers/lifecycle-fence';
import type { ServerPrincipal } from '../src/servers/server-access';
import type { ServersService } from '../src/servers/servers.service';
import { SystemEventsService } from '../src/system-events/system-events.service';
import { openTestAdmission } from './fixtures/admission';
import { deleteFixtureRows } from './support/fixture-cleanup';

const proof = { helperEpoch: 'epoch-1', workspaceDevice: '1', workspaceInode: '2' };

describe('Filesystem writes increment A (PostgreSQL e2e)', () => {
  let sql: postgres.Sql;
  let db: PostgresJsDatabase<typeof schema>;
  let service: FileEnrollmentService;
  let adminId: string;
  let serverId: string;

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (url === undefined) throw new Error('TEST_DATABASE_URL missing');
    sql = postgres(url, { max: 2 });
    db = drizzle(sql, { schema });
    adminId = crypto.randomUUID();
    serverId = crypto.randomUUID();
    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    await db.insert(schema.users).values({
      id: adminId,
      email: `files-${suffix}@example.com`,
      username: `files-${suffix}`,
      role: 'ADMIN',
      status: 'ACTIVE',
    });
    await db.insert(schema.servers).values({
      id: serverId,
      name: 'files-server',
      provider: 'VANILLA',
      version: '1.21.1',
      port: 44000 + Math.floor(Math.random() * 1000),
      status: 'STOPPED',
      ownerId: adminId,
      accessType: 'PRIVATE',
    });
    service = new FileEnrollmentService(
      db,
      new AuditService(db),
      new SystemEventsService(db),
      openTestAdmission(db),
    );
    await db.execute(drizzleSql`DELETE FROM server_file_enrollment`);
    await db.execute(drizzleSql`DELETE FROM server_file_operations`);
  }, 60_000);

  afterAll(async () => {
    try {
      if (db !== undefined) {
        await db.execute(drizzleSql`DELETE FROM server_file_enrollment`);
        await db.execute(drizzleSql`DELETE FROM server_file_operations`);
        await deleteFixtureRows(db, { serverIds: [serverId], userIds: [adminId] });
      }
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  const fence = async (): Promise<{
    lease: boolean;
    lifecycle: boolean;
    lifecycleBlocked: boolean;
    enrollmentBlocked: boolean;
  }> =>
    db.transaction(async (tx) => {
      await lockLifecycle(tx);
      const lease = await hasActiveFileLease(tx, serverId);
      const lifecycle = await hasActiveLifecycle(tx, serverId);
      let lifecycleBlocked = false;
      let enrollmentBlocked = false;
      try {
        await assertNoActiveLifecycle(tx, serverId);
      } catch {
        lifecycleBlocked = true;
      }
      try {
        await assertNoFileEnrollment(tx, serverId);
      } catch {
        enrollmentBlocked = true;
      }
      return { lease, lifecycle, lifecycleBlocked, enrollmentBlocked };
    });

  it('enrolls under the lifecycle lock with audit/event and blocks lifecycle', async () => {
    await db
      .update(schema.servers)
      .set({ status: 'RUNNING' })
      .where(eq(schema.servers.id, serverId));
    await expect(service.enroll(adminId, serverId, crypto.randomUUID(), proof)).rejects.toThrow();
    await db
      .update(schema.servers)
      .set({ status: 'STOPPED' })
      .where(eq(schema.servers.id, serverId));
    await expect(
      service.enroll(adminId, serverId, '00000000-0000-1000-8000-000000000000', proof),
    ).rejects.toThrow();
    const workspaceIdentity = crypto.randomUUID();
    const row = await service.enroll(adminId, serverId, workspaceIdentity, proof);
    expect(row.state).toBe('ACTIVE');
    expect(row.epoch).toBe(1);
    const audits = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, 'server.fs.enrollment'));
    const events = await db
      .select()
      .from(schema.systemEvents)
      .where(eq(schema.systemEvents.type, 'server.fs.enrollment.changed'));
    expect(audits.length).toBeGreaterThanOrEqual(1);
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(await fence()).toEqual({
      lease: false,
      lifecycle: false,
      lifecycleBlocked: false,
      enrollmentBlocked: true,
    });
    await expect(service.enroll(adminId, serverId, crypto.randomUUID(), proof)).rejects.toThrow();
  });

  it('keeps restore flag-off 404s uniform for an enrolled server without auth', async () => {
    const service = new RestoresService(
      db,
      new ConfigService({
        SERVER_FILESYSTEM_ENABLED: 'false',
        SERVER_FILESYSTEM_RESTORE_ENABLED: 'false',
      }),
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion
      {} as ServersService,
      new AuditService(db),
      new SystemEventsService(db),
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion
      {} as never,
      openTestAdmission(db),
    );
    for (const role of ['USER', 'MOD', 'ADMIN'] as const) {
      await expect(
        service.create(
          // SAFETY: ServerPrincipal is a plain { id, role } identity descriptor.
          { id: adminId, role } as ServerPrincipal,
          serverId,
          crypto.randomUUID(),
          crypto.randomUUID(),
        ),
      ).rejects.toBeInstanceOf(RestoreNotFoundError);
    }
    await expect(
      service.create(
        // SAFETY: ServerPrincipal is a plain { id, role } identity descriptor.
        { id: adminId, role: 'ADMIN' } as ServerPrincipal,
        serverId,
        'not-a-uuid',
        crypto.randomUUID(),
      ),
    ).rejects.toBeInstanceOf(RestoreValidationError);
  });

  it('enforces canonical name, preconditions and enrollment state constraints', async () => {
    await expect(
      db.insert(schema.serverFileOperations).values({
        serverId,
        actorId: adminId,
        idempotencyKey: crypto.randomUUID(),
        name: 'Bad.TXT',
        kind: 'CREATE',
        expectedAbsent: true,
        capturedServerId: serverId,
        capturedWorkspace: crypto.randomUUID(),
        epoch: 1,
      }),
    ).rejects.toThrow();
    await expect(
      db.insert(schema.serverFileOperations).values({
        serverId,
        actorId: adminId,
        idempotencyKey: crypto.randomUUID(),
        name: 'note.txt',
        kind: 'CREATE',
        expectedAbsent: false,
        expectedEtag: '"v1"',
        capturedServerId: serverId,
        capturedWorkspace: crypto.randomUUID(),
        epoch: 1,
      }),
    ).rejects.toThrow();
    await expect(
      db
        .update(schema.serverFileEnrollment)
        .set({ retiredAt: new Date() })
        .where(eq(schema.serverFileEnrollment.id, 'singleton')),
    ).rejects.toThrow();
  });

  it('refuses retirement while an active operation exists, then retires and clears the fence', async () => {
    await db.insert(schema.serverFileOperations).values({
      serverId,
      actorId: adminId,
      idempotencyKey: crypto.randomUUID(),
      name: 'note.txt',
      kind: 'CREATE',
      expectedAbsent: true,
      capturedServerId: serverId,
      capturedWorkspace: crypto.randomUUID(),
      epoch: 1,
      state: 'ADMITTED',
    });
    await expect(service.retire(adminId, serverId)).rejects.toThrow();
    expect(await fence()).toEqual({
      lease: true,
      lifecycle: true,
      lifecycleBlocked: true,
      enrollmentBlocked: true,
    });
    await db
      .update(schema.serverFileOperations)
      .set({ state: 'SUCCEEDED', finishedAt: new Date() })
      .where(eq(schema.serverFileOperations.serverId, serverId));
    await service.retire(adminId, serverId);
    expect(await fence()).toEqual({
      lease: false,
      lifecycle: false,
      lifecycleBlocked: false,
      enrollmentBlocked: false,
    });
    const retirement = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, 'server.fs.retirement'));
    expect(retirement.length).toBeGreaterThanOrEqual(1);
    const reenrolled = await service.enroll(adminId, serverId, crypto.randomUUID(), proof);
    expect(reenrolled.epoch).toBe(2);
    await service.retire(adminId, serverId);
  });
});
