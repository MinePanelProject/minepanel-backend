import crypto from 'node:crypto';
import { sql as drizzleSql, eq } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { AuditService } from '../src/audit/audit.service';
import * as schema from '../src/db/schema';
import { FileEnrollmentService } from '../src/filesystem/file-enrollment.service';
import {
  assertNoActiveLifecycle,
  hasActiveFileLease,
  hasActiveLifecycle,
  lockLifecycle,
} from '../src/servers/lifecycle-fence';
import { SystemEventsService } from '../src/system-events/system-events.service';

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
    service = new FileEnrollmentService(db, new AuditService(db), new SystemEventsService(db));
    await db.execute(drizzleSql`DELETE FROM server_file_enrollment`);
    await db.execute(drizzleSql`DELETE FROM server_file_operations`);
  }, 60_000);

  afterAll(async () => {
    if (db !== undefined) {
      await db.execute(drizzleSql`DELETE FROM server_file_enrollment`);
      await db.execute(drizzleSql`DELETE FROM server_file_operations`);
      await db.delete(schema.servers).where(eq(schema.servers.id, serverId));
      await db.delete(schema.users).where(eq(schema.users.id, adminId));
    }
    await sql.end({ timeout: 5 });
  });

  const fence = async (): Promise<{ lease: boolean; lifecycle: boolean; blocked: boolean }> =>
    db.transaction(async (tx) => {
      await lockLifecycle(tx);
      const lease = await hasActiveFileLease(tx, serverId);
      const lifecycle = await hasActiveLifecycle(tx, serverId);
      let blocked = false;
      try {
        await tx.execute(drizzleSql`SELECT 1`);
        await assertNoActiveLifecycle(tx, serverId);
      } catch {
        blocked = true;
      }
      return { lease, lifecycle, blocked };
    });

  it('enrolls under the lifecycle lock with audit/event and blocks lifecycle', async () => {
    const workspaceIdentity = crypto.randomUUID();
    const row = await service.enroll(adminId, serverId, workspaceIdentity);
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
    expect(await fence()).toEqual({ lease: true, lifecycle: true, blocked: true });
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
    await db
      .update(schema.serverFileOperations)
      .set({ state: 'SUCCEEDED', finishedAt: new Date() })
      .where(eq(schema.serverFileOperations.serverId, serverId));
    await service.retire(adminId, serverId);
    expect((await fence()).lease).toBe(false);
    const retirement = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, 'server.fs.retirement'));
    expect(retirement.length).toBeGreaterThanOrEqual(1);
  });
});
