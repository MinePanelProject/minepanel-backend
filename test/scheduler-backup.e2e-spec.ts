/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion anti-slop/no-known-value-widening, */
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, inArray } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { AuditService } from '../src/audit/audit.service';
import * as schema from '../src/db/schema';
import type { DockerService } from '../src/docker/docker.service';
import type { HelperClient } from '../src/filesystem/helper-client';
import { SchedulerPlannerService } from '../src/scheduler/scheduler.planner.service';
import { detectAuthorityLoss } from '../src/scheduler/scheduler-authority';
import { SchedulerBackupService } from '../src/scheduler/scheduler-backup.service';
import { SystemEventsService } from '../src/system-events/system-events.service';
import { openTestAdmission } from './fixtures/admission';

describe('Scheduled backup safety core (PostgreSQL e2e)', () => {
  let sql: postgres.Sql;
  let db: PostgresJsDatabase<typeof schema>;
  let service: SchedulerBackupService;
  const docker = { checkBackupQuiescence: jest.fn() };
  const helper = { health: jest.fn(), capacity: jest.fn(), create: jest.fn() };
  let adminId: string;
  let serverId: string;
  let scheduleId: string;
  let definition: typeof schema.schedulerDefinitions.$inferSelect;

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (url === undefined) throw new Error('TEST_DATABASE_URL missing');
    sql = postgres(url, { max: 4 });
    db = drizzle(sql, { schema });
    process.env.SERVER_SCHEDULER_BACKUP_ENABLED = 'true';
    process.env.SERVER_SCHEDULER_ENABLED = 'true';
    process.env.SERVER_FILESYSTEM_ENABLED = 'true';
    process.env.FS_HELPER_URL = 'http://helper.invalid';
    process.env.FS_HELPER_TOKEN_FILE = '/tmp/helper-token';
    process.env.FS_BACKUP_QUOTA_BYTES = '1000000000';
    process.env.MC_DATA_PATH = '/tmp';
    const data = await fs.stat('/tmp', { bigint: true });
    helper.health.mockResolvedValue({
      sourceRoot: { device: data.dev.toString(), inode: data.ino.toString() },
    });
    adminId = crypto.randomUUID();
    serverId = crypto.randomUUID();
    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    await sql`INSERT INTO scheduler_control (id) VALUES ('singleton') ON CONFLICT (id) DO NOTHING`;
    await db.insert(schema.users).values({
      id: adminId,
      email: `sched-b-${suffix}@example.com`,
      username: `sched-b-${suffix}`,
      role: 'ADMIN',
      status: 'ACTIVE',
    });
    await db.insert(schema.servers).values({
      id: serverId,
      name: 'sched-backup',
      provider: 'VANILLA',
      version: '1.21.1',
      port: 48000 + Math.floor(Math.random() * 1000),
      status: 'STOPPED',
      containerId: 'sched-backup-container',
      ownerId: adminId,
      accessType: 'PRIVATE',
    });
    docker.checkBackupQuiescence.mockResolvedValue({ ok: true });
    helper.capacity.mockResolvedValue({ quotaBytes: 1_000_000_000, archiveBudgetBytes: 500 });
    helper.create.mockResolvedValue({ state: 'RUNNING' });
    // SAFETY: test doubles implement only the adapter methods exercised here.
    service = new SchedulerBackupService(
      db,
      new ConfigService(process.env),
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
      docker as unknown as DockerService,
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
      helper as unknown as HelperClient,
      new AuditService(db),
      new SystemEventsService(db),
      openTestAdmission(db),
    );
  }, 60_000);

  beforeEach(async () => {
    await sql`DELETE FROM scheduler_runs`;
    await sql`DELETE FROM scheduler_definitions`;
    await sql`DELETE FROM server_backups`;
    [definition] = await db
      .insert(schema.schedulerDefinitions)
      .values({
        serverId,
        taskType: 'SERVER_BACKUP',
        handlerVersion: 1,
        input: {},
        revision: 1,
        state: 'ACTIVE',
        createdBy: adminId,
        authorityUserId: adminId,
        cadenceKind: 'INTERVAL',
        intervalMinutes: 1440,
        timeZone: 'UTC',
        anchorAt: new Date(),
        nextNominalAt: new Date(Date.now() + 86_400_000),
      })
      .returning();
    if (definition === undefined) throw new Error('definition missing');
    scheduleId = definition.id;
    docker.checkBackupQuiescence.mockResolvedValue({ ok: true });
    helper.capacity.mockResolvedValue({ quotaBytes: 1_000_000_000, archiveBudgetBytes: 500 });
    helper.create.mockClear();
  });

  afterAll(async () => {
    await sql`DELETE FROM scheduler_runs`;
    await sql`DELETE FROM scheduler_definitions`;
    await sql`DELETE FROM server_backups`;
    await db.delete(schema.servers).where(eq(schema.servers.id, serverId));
    await db.delete(schema.servers).where(eq(schema.servers.name, 'sched-fail'));
    await db.delete(schema.users).where(eq(schema.users.id, adminId));
    await sql.end({ timeout: 5 });
  });

  const runRow = async (overrides: Partial<typeof schema.schedulerRuns.$inferInsert> = {}) => {
    const [row] = await db
      .insert(schema.schedulerRuns)
      .values({
        scheduleId,
        serverId,
        origin: 'MISSED_RANGE',
        definitionRevision: definition.revision,
        taskType: 'SERVER_BACKUP',
        handlerVersion: 1,
        inputSnapshot: {},
        authorityUserId: adminId,
        nominalAt: new Date(),
        readyAt: new Date(),
        startBy: new Date(Date.now() + 300_000),
        state: 'RUNNING',
        workerId: crypto.randomUUID(),
        generation: 1,
        leaseExpiresAt: new Date(Date.now() + 30_000),
        ...overrides,
      })
      .returning();
    if (row === undefined) throw new Error('run missing');
    return row;
  };

  const backupRow = async (
    status: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'AMBIGUOUS',
  ) => {
    const id = crypto.randomUUID();
    await db.insert(schema.serverBackups).values({
      id,
      serverId,
      actorId: adminId,
      idempotencyKey: crypto.randomUUID(),
      minecraftVersionAtClaim: '1.21.1',
      containerIdAtClaim: 'sched-backup-container',
      archiveBudgetBytes: 500,
      status,
      deadlineAt: new Date(Date.now() + 1_800_000),
    });
    return id;
  };

  it('rolls back joint admission on a failed precondition', async () => {
    await db
      .update(schema.servers)
      .set({ status: 'RUNNING' })
      .where(eq(schema.servers.id, serverId));
    const run = await runRow();
    await service.execute(run);
    const backups = await db.select().from(schema.serverBackups);
    expect(backups).toHaveLength(0);
    expect(helper.create).not.toHaveBeenCalled();
    await db
      .update(schema.servers)
      .set({ status: 'STOPPED' })
      .where(eq(schema.servers.id, serverId));
  });

  it('grants exactly one permit and one helper create under concurrent workers', async () => {
    const run = await runRow();
    await Promise.all([service.execute(run), service.execute(run)]);
    const [current] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, run.id));
    expect(current?.dispatchPermitAt).not.toBeNull();
    expect(current?.state).toBe('AWAITING_DOMAIN');
    expect(helper.create).toHaveBeenCalledTimes(1);
    const backups = await db.select().from(schema.serverBackups);
    expect(backups).toHaveLength(1);
  });

  it('seals PENDING without permit and blocks a late permit', async () => {
    const backupId = await backupRow('PENDING');
    const run = await runRow({
      scheduledBackupId: backupId,
      leaseExpiresAt: new Date(Date.now() - 1000),
    });
    await service.sealPendingWithoutPermit();
    const [backup] = await db
      .select()
      .from(schema.serverBackups)
      .where(eq(schema.serverBackups.id, backupId));
    const [sealed] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, run.id));
    expect(backup?.status).toBe('FAILED');
    expect(sealed?.state).toBe('SKIPPED');
    await service.execute(run);
    expect(helper.create).not.toHaveBeenCalled();
  });

  it('keeps AWAITING_DOMAIN after worker lease expiry without retry', async () => {
    const backupId = await backupRow('RUNNING');
    const run = await runRow({
      state: 'AWAITING_DOMAIN',
      scheduledBackupId: backupId,
      dispatchPermitAt: new Date(),
      domainDeadlineAt: new Date(Date.now() + 300_000),
      leaseExpiresAt: new Date(Date.now() - 1000),
    });
    await service.reconcile();
    const [current] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, run.id));
    expect(current?.state).toBe('AWAITING_DOMAIN');
    expect(helper.create).not.toHaveBeenCalled();
  });

  it('marks domain deadline ambiguous and retains evidence', async () => {
    const backupId = await backupRow('RUNNING');
    const run = await runRow({
      state: 'AWAITING_DOMAIN',
      scheduledBackupId: backupId,
      dispatchPermitAt: new Date(Date.now() - 1_900_000),
      domainDeadlineAt: new Date(Date.now() - 1000),
    });
    await service.reconcile();
    const [current] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, run.id));
    const [backup] = await db
      .select()
      .from(schema.serverBackups)
      .where(eq(schema.serverBackups.id, backupId));
    expect(current?.state).toBe('AMBIGUOUS');
    expect(backup?.status).toBe('AMBIGUOUS');
    expect(await service.ambiguousCount()).toBe(1);
  });

  it('settles only the exact linked backup success or failure', async () => {
    const successId = await backupRow('SUCCEEDED');
    const successRun = await runRow({
      state: 'AWAITING_DOMAIN',
      scheduledBackupId: successId,
      dispatchPermitAt: new Date(),
      domainDeadlineAt: new Date(Date.now() + 300_000),
    });
    const failServerId = crypto.randomUUID();
    await db.insert(schema.servers).values({
      id: failServerId,
      name: 'sched-fail',
      provider: 'VANILLA',
      version: '1.21.1',
      port: 50000 + Math.floor(Math.random() * 1000),
      status: 'STOPPED',
      ownerId: adminId,
      accessType: 'PRIVATE',
    });
    const failId = await backupRow('FAILED');
    const failRun = await runRow({
      serverId: failServerId,
      state: 'AWAITING_DOMAIN',
      scheduledBackupId: failId,
      dispatchPermitAt: new Date(),
      domainDeadlineAt: new Date(Date.now() + 300_000),
    });
    const unrelated = await backupRow('SUCCEEDED');
    await service.reconcile();
    const rows = await db
      .select()
      .from(schema.schedulerRuns)
      .where(inArray(schema.schedulerRuns.id, [successRun.id, failRun.id]));
    expect(rows.find((row) => row.id === successRun.id)?.state).toBe('SUCCEEDED');
    expect(rows.find((row) => row.id === failRun.id)?.state).toBe('FAILED');
    const [other] = await db
      .select()
      .from(schema.serverBackups)
      .where(eq(schema.serverBackups.id, unrelated));
    expect(other?.status).toBe('SUCCEEDED');
  });

  it('refuses the second admission inside the 23 h cooldown', async () => {
    await runRow({ state: 'SUCCEEDED', backupAdmittedAt: new Date(), finishedAt: new Date() });
    const run = await runRow();
    await service.execute(run);
    expect(helper.create).not.toHaveBeenCalled();
    const backups = await db.select().from(schema.serverBackups);
    expect(backups).toHaveLength(0);
  });

  it('refuses when another server holds the shared backup slot', async () => {
    const otherServerId = crypto.randomUUID();
    await db.insert(schema.servers).values({
      id: otherServerId,
      name: 'other-slot',
      provider: 'VANILLA',
      version: '1.21.1',
      port: 49000 + Math.floor(Math.random() * 1000),
      status: 'STOPPED',
      ownerId: adminId,
      accessType: 'PRIVATE',
    });
    await db.insert(schema.serverBackups).values({
      id: crypto.randomUUID(),
      serverId: otherServerId,
      actorId: adminId,
      idempotencyKey: crypto.randomUUID(),
      minecraftVersionAtClaim: '1.21.1',
      archiveBudgetBytes: 500,
      status: 'PENDING',
      deadlineAt: new Date(Date.now() + 300_000),
    });
    const run = await runRow();
    await service.execute(run);
    expect(helper.create).not.toHaveBeenCalled();
    await db.delete(schema.servers).where(eq(schema.servers.id, otherServerId));
  });

  it('suspends on authority loss, cancels only queued work and leaves admitted work', async () => {
    await db
      .update(schema.schedulerControl)
      .set({ plannerOwnerId: 'test-owner', plannerLeaseExpiresAt: new Date(Date.now() + 60_000) })
      .where(eq(schema.schedulerControl.id, 'singleton'));
    await db.update(schema.users).set({ status: 'BANNED' }).where(eq(schema.users.id, adminId));
    const queued = await runRow({ state: 'QUEUED' });
    const backupId = await backupRow('RUNNING');
    const admitted = await runRow({
      state: 'AWAITING_DOMAIN',
      scheduledBackupId: backupId,
      dispatchPermitAt: new Date(),
      domainDeadlineAt: new Date(Date.now() + 300_000),
    });
    await detectAuthorityLoss(db, 'test-owner', new AuditService(db), new SystemEventsService(db));
    const [def] = await db
      .select()
      .from(schema.schedulerDefinitions)
      .where(eq(schema.schedulerDefinitions.id, scheduleId));
    const rows = await db
      .select()
      .from(schema.schedulerRuns)
      .where(inArray(schema.schedulerRuns.id, [queued.id, admitted.id]));
    expect(def?.state).toBe('SUSPENDED');
    expect(def?.revision).toBe(2);
    expect(rows.find((row) => row.id === queued.id)?.state).toBe('CANCELLED');
    expect(rows.find((row) => row.id === admitted.id)?.state).toBe('AWAITING_DOMAIN');
    await db.update(schema.users).set({ status: 'ACTIVE' }).where(eq(schema.users.id, adminId));
  });

  it('does not dispatch an existing queued backup when the backup flag is off', async () => {
    process.env.SERVER_SCHEDULER_BACKUP_ENABLED = 'false';
    const run = await runRow();
    await service.execute(run);
    expect(await db.select().from(schema.serverBackups)).toHaveLength(0);
    expect(helper.create).not.toHaveBeenCalled();
    process.env.SERVER_SCHEDULER_BACKUP_ENABLED = 'true';
  });

  it('rejects unsupported provider/version before admission', async () => {
    await db
      .update(schema.servers)
      .set({ provider: 'PAPER' })
      .where(eq(schema.servers.id, serverId));
    const run = await runRow();
    await service.execute(run);
    expect(await db.select().from(schema.serverBackups)).toHaveLength(0);
    await db
      .update(schema.servers)
      .set({ provider: 'VANILLA' })
      .where(eq(schema.servers.id, serverId));
  });

  it('rejects a source-root identity mismatch before admission', async () => {
    helper.health.mockResolvedValueOnce({ sourceRoot: { device: '0', inode: '0' } });
    const run = await runRow();
    await service.execute(run);
    expect(await db.select().from(schema.serverBackups)).toHaveLength(0);
  });

  it('enforces one run per linked scheduled backup', async () => {
    const backupId = await backupRow('PENDING');
    await runRow({ scheduledBackupId: backupId });
    await expect(runRow({ scheduledBackupId: backupId })).rejects.toThrow();
  });

  it('does not overwrite a terminal backup when marked ambiguous', async () => {
    const backupId = await backupRow('SUCCEEDED');
    const run = await runRow({
      state: 'AWAITING_DOMAIN',
      scheduledBackupId: backupId,
      dispatchPermitAt: new Date(),
      domainDeadlineAt: new Date(Date.now() + 300_000),
    });
    await service.markAmbiguous(run.id, 'RACE');
    const [current] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, run.id));
    const [backup] = await db
      .select()
      .from(schema.serverBackups)
      .where(eq(schema.serverBackups.id, backupId));
    expect(current?.state).toBe('AMBIGUOUS');
    expect(backup?.status).toBe('SUCCEEDED');
  });

  it('refuses a permit after the target container identity changes', async () => {
    const backupId = await backupRow('PENDING');
    await db
      .update(schema.serverBackups)
      .set({ containerIdAtClaim: 'old-container' })
      .where(eq(schema.serverBackups.id, backupId));
    const run = await runRow({ scheduledBackupId: backupId });
    expect(await service.permit(run.id, backupId, run.workerId, run.generation)).toBe(false);
  });

  it('refuses a permit when the definition creator loses authority', async () => {
    const creatorId = crypto.randomUUID();
    await db.insert(schema.users).values({
      id: creatorId,
      email: `creator-${creatorId.slice(0, 8)}@example.com`,
      username: `creator-${creatorId.slice(0, 8)}`,
      role: 'ADMIN',
      status: 'BANNED',
    });
    await db
      .update(schema.schedulerDefinitions)
      .set({ createdBy: creatorId, authorityUserId: creatorId })
      .where(eq(schema.schedulerDefinitions.id, scheduleId));
    const backupId = await backupRow('PENDING');
    await db
      .update(schema.serverBackups)
      .set({ containerIdAtClaim: 'sched-backup-container' })
      .where(eq(schema.serverBackups.id, backupId));
    const run = await runRow({ scheduledBackupId: backupId });
    expect(await service.permit(run.id, backupId, run.workerId, run.generation)).toBe(false);
    await db.delete(schema.users).where(eq(schema.users.id, creatorId));
  });

  it('blocks new permits after drain and reports the unresolved gauge', async () => {
    service.stopPermits();
    const backupId = await backupRow('RUNNING');
    const run = await runRow({
      state: 'AWAITING_DOMAIN',
      scheduledBackupId: backupId,
      dispatchPermitAt: new Date(),
      domainDeadlineAt: new Date(Date.now() - 1000),
    });
    await expect(service.permit(run.id, backupId, run.workerId, run.generation)).resolves.toBe(
      false,
    );
    await service.reconcile();
    expect(await service.ambiguousCount()).toBe(1);
    expect(
      (await db.select().from(schema.schedulerRuns).where(eq(schema.schedulerRuns.id, run.id)))[0]
        ?.state,
    ).toBe('AMBIGUOUS');
  });
  it('sealPermitRefused writes audit and event atomically and refuses non-PENDING backup', async () => {
    const backupId = await backupRow('PENDING');
    const run = await runRow({ scheduledBackupId: backupId });
    const call = service as unknown as {
      sealPermitRefused(
        runId: string,
        backupId: string,
        workerId: string | null,
        generation: number,
      ): Promise<void>;
    };
    await call.sealPermitRefused(run.id, backupId, run.workerId, run.generation);
    const [backup] = await db
      .select()
      .from(schema.serverBackups)
      .where(eq(schema.serverBackups.id, backupId));
    const [row] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, run.id));
    expect(backup?.status).toBe('FAILED');
    expect(row?.state).toBe('SKIPPED');
    expect(row?.reason).toBe('BACKUP_PERMIT_REFUSED');
    const audits = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.targetId, run.id),
          eq(schema.auditLog.action, 'scheduler.backup.state'),
        ),
      );
    expect(
      audits.filter((audit) => (audit.metadata as { backupId?: string }).backupId === backupId),
    ).toHaveLength(1);
    const events = await db
      .select()
      .from(schema.systemEvents)
      .where(
        and(
          eq(schema.systemEvents.targetId, run.id),
          eq(schema.systemEvents.type, 'scheduler.run.changed'),
        ),
      );
    expect(
      events.some((event) => {
        const payload = event.payload as { backupId?: string; to?: string };
        return payload.backupId === backupId && payload.to === 'SKIPPED';
      }),
    ).toBe(true);
    const busyBackup = await backupRow('SUCCEEDED');
    const busyRun = await runRow({ scheduledBackupId: busyBackup });
    await call.sealPermitRefused(busyRun.id, busyBackup, busyRun.workerId, busyRun.generation);
    const [busyRunRow] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, busyRun.id));
    const [busyBackupRow] = await db
      .select()
      .from(schema.serverBackups)
      .where(eq(schema.serverBackups.id, busyBackup));
    expect(busyRunRow?.state).toBe('RUNNING');
    expect(busyBackupRow?.status).toBe('SUCCEEDED');
    const busyAudits = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.targetId, busyRun.id),
          eq(schema.auditLog.action, 'scheduler.backup.state'),
        ),
      );
    expect(busyAudits).toHaveLength(0);
  });

  it('retries transient pre-effect unavailability with bounded 15s/60s delays and then skips', async () => {
    const run = await runRow();
    docker.checkBackupQuiescence.mockRejectedValueOnce(new Error('helper unavailable'));
    await service.execute(run);
    const retryRow = async (id: string) => {
      const [row] = await db
        .select()
        .from(schema.schedulerRuns)
        .where(eq(schema.schedulerRuns.id, id));
      return row;
    };
    const first = await retryRow(run.id);
    expect(first?.state).toBe('RETRY_WAIT');
    expect(first?.reason).toBe('BACKUP_PREFLIGHT_UNAVAILABLE');
    const firstWait = (first?.readyAt?.getTime() ?? 0) - Date.now();
    expect(firstWait).toBeGreaterThanOrEqual(13_000);
    expect(helper.create).not.toHaveBeenCalled();
    const retries = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.targetId, run.id),
          eq(schema.auditLog.action, 'scheduler.run.retry'),
        ),
      );
    expect(retries).toHaveLength(1);
    await db
      .update(schema.schedulerRuns)
      .set({
        state: 'RUNNING',
        attempts: 2,
        workerId: crypto.randomUUID(),
        generation: run.generation + 1,
        leaseExpiresAt: new Date(Date.now() + 30_000),
        deadlineAt: new Date(Date.now() + 10_000),
      })
      .where(eq(schema.schedulerRuns.id, run.id));
    const second = await retryRow(run.id);
    if (second === undefined) throw new Error('run missing');
    docker.checkBackupQuiescence.mockRejectedValueOnce(new Error('helper unavailable'));
    await service.execute(second);
    const secondRow = await retryRow(run.id);
    expect(secondRow?.state).toBe('RETRY_WAIT');
    expect((secondRow?.readyAt?.getTime() ?? 0) - Date.now()).toBeGreaterThanOrEqual(58_000);
    await db
      .update(schema.schedulerRuns)
      .set({
        state: 'RUNNING',
        attempts: 3,
        workerId: crypto.randomUUID(),
        generation: second.generation + 1,
        leaseExpiresAt: new Date(Date.now() + 30_000),
        deadlineAt: new Date(Date.now() + 10_000),
      })
      .where(eq(schema.schedulerRuns.id, run.id));
    const third = await retryRow(run.id);
    if (third === undefined) throw new Error('run missing');
    docker.checkBackupQuiescence.mockRejectedValueOnce(new Error('helper unavailable'));
    await service.execute(third);
    const thirdRow = await retryRow(run.id);
    expect(thirdRow?.state).toBe('SKIPPED');
    expect(thirdRow?.reason).toBe('BACKUP_PREFLIGHT_UNAVAILABLE');
    expect(helper.create).not.toHaveBeenCalled();
  });
  it('lets exactly one of two reconcile instances mark a deadline ambiguous', async () => {
    const backupId = await backupRow('RUNNING');
    const run = await runRow({
      state: 'AWAITING_DOMAIN',
      scheduledBackupId: backupId,
      dispatchPermitAt: new Date(),
      domainDeadlineAt: new Date(Date.now() - 1000),
    });
    const second = new SchedulerBackupService(
      db,
      new ConfigService({
        SERVER_SCHEDULER_ENABLED: 'true',
        SERVER_SCHEDULER_BACKUP_ENABLED: 'true',
        SERVER_FILESYSTEM_ENABLED: 'true',
        FS_HELPER_URL: 'http://helper.invalid',
        FS_HELPER_TOKEN_FILE: '/tmp/helper-token',
        FS_BACKUP_QUOTA_BYTES: '1000000000',
      }),
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
      docker as unknown as DockerService,
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
      helper as unknown as HelperClient,
      new AuditService(db),
      new SystemEventsService(db),
      openTestAdmission(db),
    );
    await Promise.all([service.reconcile(), second.reconcile()]);
    const [row] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, run.id));
    expect(row?.state).toBe('AMBIGUOUS');
    const audits = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.targetId, run.id),
          eq(schema.auditLog.action, 'scheduler.backup.ambiguous'),
        ),
      );
    expect(audits).toHaveLength(1);
  });
  it('drives materialize to claim to permit and send through the real planner tick', async () => {
    const servers = {
      schedulerEligibility: jest.fn(async () => ({ kind: 'ELIGIBLE', status: 'STOPPED' })),
    };
    // SAFETY: narrow adapter fake used only for planner eligibility calls in this test.
    const planner = new SchedulerPlannerService(
      db,
      servers as unknown as ConstructorParameters<typeof SchedulerPlannerService>[1],
      new AuditService(db),
      new SystemEventsService(db),
      new SchedulerBackupService(
        db,
        new ConfigService(process.env),
        // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
        docker as unknown as DockerService,
        // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
        helper as unknown as HelperClient,
        new AuditService(db),
        new SystemEventsService(db),
        openTestAdmission(db),
      ),
    );
    await db
      .update(schema.schedulerControl)
      .set({ plannerOwnerId: null, plannerLeaseExpiresAt: null })
      .where(eq(schema.schedulerControl.id, 'singleton'));
    await db
      .update(schema.schedulerDefinitions)
      .set({
        anchorAt: new Date(Date.now() - 60_000),
        nextNominalAt: new Date(Date.now() - 60_000),
      })
      .where(eq(schema.schedulerDefinitions.id, scheduleId));
    helper.create.mockClear();
    try {
      await planner.tick();
      const runs = await db
        .select()
        .from(schema.schedulerRuns)
        .where(eq(schema.schedulerRuns.scheduleId, scheduleId));
      const scheduled = runs.filter((run) => run.taskType === 'SERVER_BACKUP');
      expect(scheduled).toHaveLength(1);
      expect(scheduled[0]?.scheduledBackupId).not.toBeNull();
      expect(helper.create).toHaveBeenCalledTimes(1);
      const backups = await db
        .select()
        .from(schema.serverBackups)
        .where(eq(schema.serverBackups.id, scheduled[0]?.scheduledBackupId ?? ''));
      expect(backups).toHaveLength(1);
      expect(['AWAITING_DOMAIN', 'SUCCEEDED']).toContain(scheduled[0]?.state);
      const enqueues = await db
        .select()
        .from(schema.auditLog)
        .where(eq(schema.auditLog.targetId, scheduled[0]?.id ?? ''));
      expect(enqueues.length).toBeGreaterThanOrEqual(1);
    } finally {
      await planner.drain();
    }
    const [scheduled] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.scheduleId, scheduleId));
    if (scheduled === undefined || scheduled.scheduledBackupId === null)
      throw new Error('run missing');
    await db
      .update(schema.serverBackups)
      .set({ status: 'SUCCEEDED', finishedAt: new Date() })
      .where(eq(schema.serverBackups.id, scheduled.scheduledBackupId));
    await service.reconcile();
    const [settled] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, scheduled.id));
    expect(settled?.state).toBe('SUCCEEDED');
    expect(helper.create).toHaveBeenCalledTimes(1);
  });

  it('serializes manual backup creation against scheduled permit on advisory lock 7332', async () => {
    const backupId = await backupRow('PENDING');
    const run = await runRow({ scheduledBackupId: backupId });
    const freshService = new SchedulerBackupService(
      db,
      new ConfigService(process.env),
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
      docker as unknown as DockerService,
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
      helper as unknown as HelperClient,
      new AuditService(db),
      new SystemEventsService(db),
      openTestAdmission(db),
    );
    const reserved = await sql.reserve();
    await reserved.unsafe('BEGIN');
    await reserved.unsafe('SELECT pg_advisory_xact_lock(7332)');
    const pending = freshService.permit(run.id, backupId, run.workerId, run.generation);
    const manualServerId = crypto.randomUUID();
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      await db.insert(schema.servers).values({
        id: manualServerId,
        name: 'manual-barrier',
        provider: 'VANILLA',
        version: '1.21.1',
        port: 49123,
        status: 'STOPPED',
        containerId: 'manual-barrier-container',
        ownerId: adminId,
        accessType: 'PRIVATE',
      });
      await expect(
        db.insert(schema.serverBackups).values({
          id: crypto.randomUUID(),
          serverId: manualServerId,
          actorId: adminId,
          requestId: null,
          idempotencyKey: crypto.randomUUID(),
          containerIdAtClaim: 'manual-barrier-container',
          minecraftVersionAtClaim: '1.21.1',
          archiveBudgetBytes: 500,
          status: 'PENDING',
          deadlineAt: new Date(Date.now() + 1_800_000),
          createdAt: new Date(),
        }),
      ).rejects.toThrow();
      await reserved.unsafe('COMMIT');
      reserved.release();
    } catch (error) {
      await reserved.unsafe('ROLLBACK').catch(() => undefined);
      reserved.release();
      throw error;
    } finally {
      await db
        .delete(schema.servers)
        .where(eq(schema.servers.id, manualServerId))
        .catch(() => undefined);
    }
    await expect(pending).resolves.toBe(true);
    const [scheduledBackup] = await db
      .select()
      .from(schema.serverBackups)
      .where(eq(schema.serverBackups.id, backupId));
    expect(scheduledBackup?.status).toBe('RUNNING');
    const active = await db
      .select()
      .from(schema.serverBackups)
      .where(inArray(schema.serverBackups.status, ['PENDING', 'RUNNING', 'AMBIGUOUS']));
    expect(active).toHaveLength(1);
  });

  it('emits the unresolved ambiguous gauge on transition, boot and reconcile with structured log', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn');
    const error = jest.spyOn(Logger.prototype, 'error');
    const ambiguousBackup = await backupRow('AMBIGUOUS');
    await runRow({
      state: 'AMBIGUOUS',
      scheduledBackupId: ambiguousBackup,
      dispatchPermitAt: new Date(),
      domainDeadlineAt: new Date(),
      finishedAt: new Date(),
    });
    try {
      await service.onApplicationBootstrap();
      expect(
        warn.mock.calls.some((call) =>
          String(call[0]).includes('scheduler_backup_ambiguous_unresolved count=1 context=boot'),
        ),
      ).toBe(true);
      await sql`DELETE FROM scheduler_runs`;
      await sql`DELETE FROM server_backups`;
      const backupId = await backupRow('RUNNING');
      const run = await runRow({
        state: 'AWAITING_DOMAIN',
        scheduledBackupId: backupId,
        dispatchPermitAt: new Date(),
        domainDeadlineAt: new Date(Date.now() - 1000),
      });
      await service.markAmbiguous(run.id, 'BACKUP_DOMAIN_DEADLINE');
      expect(
        error.mock.calls.some((call) => String(call[0]).includes('scheduler.backup.ambiguous')),
      ).toBe(true);
      expect(
        warn.mock.calls.some(
          (call) =>
            String(call[0]).includes('scheduler_backup_ambiguous_unresolved') &&
            String(call[0]).includes('context=transition'),
        ),
      ).toBe(true);
      await service.reconcile();
      expect(
        warn.mock.calls.some(
          (call) =>
            String(call[0]).includes('scheduler_backup_ambiguous_unresolved') &&
            String(call[0]).includes('context=reconcile'),
        ),
      ).toBe(true);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });
  it('reaper settles expired admitted backups atomically without orphan PENDING', async () => {
    const servers = {
      schedulerEligibility: jest.fn(async () => ({ kind: 'ELIGIBLE', status: 'STOPPED' })),
    };
    const freshService = new SchedulerBackupService(
      db,
      new ConfigService(process.env),
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
      docker as unknown as DockerService,
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
      helper as unknown as HelperClient,
      new AuditService(db),
      new SystemEventsService(db),
      openTestAdmission(db),
    );
    // SAFETY: narrow adapter fake used only for planner eligibility calls in this test.
    const planner = new SchedulerPlannerService(
      db,
      servers as unknown as ConstructorParameters<typeof SchedulerPlannerService>[1],
      new AuditService(db),
      new SystemEventsService(db),
      freshService,
    );
    try {
      for (const attempts of [1, 2, 3] as const) {
        await db
          .update(schema.schedulerControl)
          .set({ plannerOwnerId: null, plannerLeaseExpiresAt: null })
          .where(eq(schema.schedulerControl.id, 'singleton'));
        const backupId = await backupRow('PENDING');
        const run = await runRow({
          scheduledBackupId: backupId,
          attempts,
          leaseExpiresAt: new Date(Date.now() - 1000),
          deadlineAt: new Date(Date.now() + 10_000),
          dispatchPermitAt: null,
        });
        helper.create.mockClear();
        await planner.tick();
        const [row] = await db
          .select()
          .from(schema.schedulerRuns)
          .where(eq(schema.schedulerRuns.id, run.id));
        const [backup] = await db
          .select()
          .from(schema.serverBackups)
          .where(eq(schema.serverBackups.id, backupId));
        if (attempts < 3) {
          expect(row?.state).toBe('RETRY_WAIT');
          expect(row?.reason).toBe('BACKUP_NOT_DISPATCHED');
          expect(backup?.status).toBe('PENDING');
        } else {
          expect(row?.state).toBe('FAILED');
          expect(row?.reason).toBe('BACKUP_NOT_DISPATCHED');
          expect(backup?.status).toBe('FAILED');
          expect(backup?.errorCode).toBe('BACKUP_NOT_DISPATCHED');
        }
        expect(helper.create).not.toHaveBeenCalled();
        const evidence = await db
          .select()
          .from(schema.auditLog)
          .where(eq(schema.auditLog.targetId, run.id));
        expect(evidence.length).toBeGreaterThanOrEqual(1);
        await db.delete(schema.schedulerRuns).where(eq(schema.schedulerRuns.id, run.id));
        await db.delete(schema.serverBackups).where(eq(schema.serverBackups.id, backupId));
      }
    } finally {
      await planner.drain();
    }
  });

  it('reuses the admitted PENDING backup on transient permit retry without second admit/create', async () => {
    const freshService = new SchedulerBackupService(
      db,
      new ConfigService(process.env),
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
      docker as unknown as DockerService,
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
      helper as unknown as HelperClient,
      new AuditService(db),
      new SystemEventsService(db),
      openTestAdmission(db),
    );
    const run = await runRow();
    const call = freshService as unknown as { permit: (...args: unknown[]) => Promise<boolean> };
    const permitSpy = jest
      .spyOn(call, 'permit')
      .mockRejectedValueOnce(new Error('transient'))
      .mockImplementation(async (...args: unknown[]) => {
        const [runId, backupId, workerId, generation] = args as [
          string,
          string,
          string | null,
          number,
        ];
        const [backup] = await db
          .select()
          .from(schema.serverBackups)
          .where(eq(schema.serverBackups.id, backupId));
        expect(backup?.status).toBe('PENDING');
        // SAFETY: test double delegates to the real permit path after verifying same backup reuse.
        const original = Object.getPrototypeOf(freshService).permit as (
          ...values: unknown[]
        ) => Promise<boolean>;
        return original.call(freshService, runId, backupId, workerId, generation);
      });
    await freshService.execute(run);
    const [retry] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, run.id));
    expect(retry?.state).toBe('RETRY_WAIT');
    expect(retry?.reason).toBe('BACKUP_PERMIT_UNAVAILABLE');
    expect(retry?.scheduledBackupId).not.toBeNull();
    const backupId = retry?.scheduledBackupId ?? '';
    const backups = await db.select().from(schema.serverBackups);
    expect(backups).toHaveLength(1);
    expect(backups[0]?.id).toBe(backupId);
    expect(backups[0]?.status).toBe('PENDING');
    expect(helper.create).not.toHaveBeenCalled();
    await db
      .update(schema.schedulerRuns)
      .set({
        state: 'RUNNING',
        attempts: 2,
        workerId: crypto.randomUUID(),
        generation: run.generation + 1,
        leaseExpiresAt: new Date(Date.now() + 30_000),
        deadlineAt: new Date(Date.now() + 10_000),
      })
      .where(eq(schema.schedulerRuns.id, run.id));
    const [second] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, run.id));
    if (second === undefined) throw new Error('run missing');
    helper.create.mockClear();
    await freshService.execute(second);
    expect(helper.create).toHaveBeenCalledTimes(1);
    const backupsAfter = await db.select().from(schema.serverBackups);
    expect(backupsAfter).toHaveLength(1);
    expect(backupsAfter[0]?.id).toBe(backupId);
    permitSpy.mockRestore();
  });

  it('skips permanently refused backups and fails retry when startBy is too close', async () => {
    await db
      .update(schema.servers)
      .set({ status: 'RUNNING' })
      .where(eq(schema.servers.id, serverId));
    const permanent = await runRow();
    await service.execute(permanent);
    const [perm] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, permanent.id));
    expect(perm?.state).toBe('SKIPPED');
    expect(perm?.reason).toBe('SERVER_NOT_STOPPED');
    const permRetries = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.targetId, permanent.id),
          eq(schema.auditLog.action, 'scheduler.run.retry'),
        ),
      );
    expect(permRetries).toHaveLength(0);
    await db
      .update(schema.servers)
      .set({ status: 'STOPPED' })
      .where(eq(schema.servers.id, serverId));
    const freshService = new SchedulerBackupService(
      db,
      new ConfigService(process.env),
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
      docker as unknown as DockerService,
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
      helper as unknown as HelperClient,
      new AuditService(db),
      new SystemEventsService(db),
      openTestAdmission(db),
    );
    const close = await runRow({ startBy: new Date(Date.now() + 1000) });
    docker.checkBackupQuiescence.mockRejectedValueOnce(new Error('helper unavailable'));
    await freshService.execute(close);
    const [closeRow] = await db
      .select()
      .from(schema.schedulerRuns)
      .where(eq(schema.schedulerRuns.id, close.id));
    expect(closeRow?.state).toBe('SKIPPED');
    expect(closeRow?.reason).toBe('BACKUP_PREFLIGHT_UNAVAILABLE');
  });

  it('does not warn repeatedly for zero unresolved ambiguous gauge', async () => {
    await sql`DELETE FROM scheduler_runs`;
    await sql`DELETE FROM server_backups`;
    const freshService = new SchedulerBackupService(
      db,
      new ConfigService(process.env),
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
      docker as unknown as DockerService,
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
      helper as unknown as HelperClient,
      new AuditService(db),
      new SystemEventsService(db),
      openTestAdmission(db),
    );
    const warn = jest.spyOn(Logger.prototype, 'warn');
    try {
      await freshService.reconcile();
      await freshService.reconcile();
      expect(warn.mock.calls.some((call) => String(call[0]).includes('count=0'))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
});
