/* eslint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-known-value-widening, anti-slop/no-unsafe-dictionary-type */
import { createHash } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, asc, desc, eq, gte, inArray, lt, or, sql } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import {
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
  SYSTEM_EVENT_TYPES,
  userActor,
} from 'src/audit/audit-actions';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import {
  schedulerControl,
  schedulerDefinitions,
  schedulerRequests,
  schedulerRuns,
  serverAccess,
  servers,
  users,
} from 'src/db/schema';
import { ServersService } from 'src/servers/servers.service';
import { SystemEventsService } from 'src/system-events/system-events.service';
import { backupAdmissionEnabled, taskDefinition } from './scheduler-task-registry';
import {
  firstNominalAfter,
  isSupportedInterval,
  isSupportedTimeZone,
  nextNominalAfter,
} from './scheduler-time';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const CREATE_KEYS = new Set(['type', 'input', 'cadence']);
const CADENCE_KEYS = new Set(['kind', 'minutes', 'anchorAt', 'timeZone']);
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const RUN_NOW_CAP = 4;

export type SchedulerPrincipal = Readonly<{ id: string; role: string }>;
export type CreateScheduleBody = Readonly<{
  type?: unknown;
  input?: unknown;
  cadence?: unknown;
}>;

type ScheduleRow = typeof schedulerDefinitions.$inferSelect;
type RunRow = typeof schedulerRuns.$inferSelect;
type Tx = Parameters<Parameters<DrizzleDB['transaction']>[0]>[0];

const validation = (): never => {
  throw new BadRequestException({ error: 'ValidationError', message: 'Validation failed' });
};
const revisionRequired = (): never => {
  throw new HttpException(
    { error: 'SchedulerRevisionRequired', message: 'If-Match is required' },
    HttpStatus.PRECONDITION_REQUIRED,
  );
};
const revisionMismatch = (): never => {
  throw new HttpException(
    { error: 'SchedulerRevisionMismatch', message: 'Revision mismatch' },
    HttpStatus.PRECONDITION_FAILED,
  );
};
const idempotencyConflict = (): never => {
  throw new ConflictException({
    error: 'SchedulerIdempotencyConflict',
    message: 'Idempotency key conflict',
  });
};
const inactive = (): never => {
  throw new ConflictException({ error: 'SchedulerInactive', message: 'Schedule is not active' });
};

const parseRevision = (header: string | undefined): number => {
  if (header === undefined || header.length === 0) return revisionRequired();
  const match = /^"(\d+)"$/u.exec(header.trim());
  if (match === null) return revisionRequired();
  const revision = Number(match[1]);
  if (!Number.isSafeInteger(revision) || revision < 1) return revisionRequired();
  return revision;
};

const parseCadence = (
  value: unknown,
  minimum = 60,
): { minutes: number; anchorAt: Date | null; timeZone: string } => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return validation();
  const cadence = value as Record<string, unknown>;
  for (const key of Object.keys(cadence)) if (!CADENCE_KEYS.has(key)) return validation();
  if (cadence.kind !== undefined && cadence.kind !== 'INTERVAL') return validation();
  if (
    !Number.isInteger(cadence.minutes) ||
    !isSupportedInterval(Number(cadence.minutes)) ||
    Number(cadence.minutes) < minimum
  ) {
    return validation();
  }
  const timeZone = cadence.timeZone === undefined ? 'UTC' : cadence.timeZone;
  if (typeof timeZone !== 'string' || !isSupportedTimeZone(timeZone)) return validation();
  let anchorAt: Date | null = null;
  if (cadence.anchorAt !== undefined) {
    if (typeof cadence.anchorAt !== 'string' || cadence.anchorAt.length > 40) return validation();
    anchorAt = new Date(cadence.anchorAt);
    if (!Number.isFinite(anchorAt.getTime())) return validation();
  }
  return { minutes: Number(cadence.minutes), anchorAt, timeZone };
};

const view = (row: ScheduleRow) => ({
  id: row.id,
  serverId: row.serverId,
  type: row.taskType,
  input: row.input,
  revision: row.revision,
  state: row.state,
  cadence: {
    kind: row.cadenceKind,
    minutes: row.intervalMinutes,
    anchorAt: row.anchorAt.toISOString(),
    timeZone: row.timeZone,
  },
  nextNominalAt: row.state === 'ACTIVE' ? (row.nextNominalAt?.toISOString() ?? null) : null,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

const runView = (row: RunRow) => ({
  id: row.id,
  scheduleId: row.scheduleId,
  serverId: row.serverId,
  origin: row.origin,
  revision: row.definitionRevision,
  state: row.state,
  reason: row.reason,
  nominalAt: row.nominalAt.toISOString(),
  readyAt: row.readyAt.toISOString(),
  startBy: row.startBy.toISOString(),
  attempts: row.attempts,
  result: row.result,
  missedCount: row.missedCount,
  createdAt: row.createdAt.toISOString(),
  startedAt: row.startedAt?.toISOString() ?? null,
  finishedAt: row.finishedAt?.toISOString() ?? null,
});

@Injectable()
export class SchedulerService {
  private async boundedRead<T>(run: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      return run(tx);
    });
  }

  private async sampleDbNow(
    tx: Parameters<Parameters<DrizzleDB['transaction']>[0]>[0],
  ): Promise<Date> {
    const [row] = await tx.execute<{ now: string }>(sql`SELECT clock_timestamp()::text AS now`);
    return new Date(row?.now ?? 0);
  }

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly serversService: ServersService,
    private readonly audit: AuditService,
    private readonly events: SystemEventsService,
    private readonly configService: ConfigService,
  ) {}

  async create(
    principal: SchedulerPrincipal,
    serverId: string,
    body: CreateScheduleBody,
    idempotencyKey: string | undefined,
  ) {
    await this.requireAdmin(principal.id, serverId);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return validation();
    for (const key of Object.keys(body)) if (!CREATE_KEYS.has(key)) return validation();
    const taskType = body.type === undefined ? 'SERVER_CHECK' : body.type;
    if (taskType !== 'SERVER_CHECK' && taskType !== 'SERVER_BACKUP') return validation();
    const task = taskDefinition(taskType, 1);
    if (task === null || body.input === undefined) return validation();
    if (typeof body.input !== 'object' || body.input === null || Array.isArray(body.input)) {
      return validation();
    }
    if (Object.keys(body.input).length > 0) return validation();
    if (task.type === 'SERVER_BACKUP' && !backupAdmissionEnabled(this.configService)) {
      throw new ConflictException({
        error: 'SchedulerTaskUnavailable',
        message: 'Scheduled backup is not available',
      });
    }
    const cadence = parseCadence(body.cadence, task.minimumIntervalMinutes);
    const key = this.parseIdempotencyKey(idempotencyKey);
    const canonical = JSON.stringify({
      type: task.type,
      input: {},
      cadence: {
        kind: 'INTERVAL',
        minutes: cadence.minutes,
        anchorAt: cadence.anchorAt?.toISOString() ?? 'OMITTED',
        timeZone: cadence.timeZone,
      },
    });
    const hash = createHash('sha256').update(canonical).digest('hex');
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      await tx
        .select({ id: schedulerControl.id })
        .from(schedulerControl)
        .where(eq(schedulerControl.id, 'singleton'))
        .for('update');
      const now = await this.sampleDbNow(tx);
      const anchorAt = cadence.anchorAt ?? now;
      const nextNominalAt = firstNominalAfter(anchorAt, cadence.minutes, now);
      const existing = await tx
        .select()
        .from(schedulerRequests)
        .where(
          and(
            eq(schedulerRequests.actorId, principal.id),
            eq(schedulerRequests.serverId, serverId),
            eq(schedulerRequests.operation, 'CREATE'),
            eq(schedulerRequests.idempotencyKey, key),
          ),
        )
        .limit(1);
      if (existing[0] !== undefined && existing[0].expiresAt.getTime() > now.getTime()) {
        if (existing[0].inputHash !== hash) return idempotencyConflict();
        return existing[0].resultBody;
      }
      if (existing[0] !== undefined) {
        await tx.delete(schedulerRequests).where(eq(schedulerRequests.id, existing[0].id));
      }
      const [existingCount] = await tx
        .select({ value: sql<number>`count(*)` })
        .from(schedulerDefinitions)
        .where(
          and(
            eq(schedulerDefinitions.serverId, serverId),
            inArray(schedulerDefinitions.state, ['ACTIVE', 'PAUSED', 'SUSPENDED']),
          ),
        );
      const [activeCount] = await tx
        .select({ value: sql<number>`count(*)` })
        .from(schedulerDefinitions)
        .where(
          and(
            eq(schedulerDefinitions.serverId, serverId),
            eq(schedulerDefinitions.state, 'ACTIVE'),
          ),
        );
      const [globalCount] = await tx
        .select({ value: sql<number>`count(*)` })
        .from(schedulerDefinitions)
        .where(inArray(schedulerDefinitions.state, ['ACTIVE', 'PAUSED', 'SUSPENDED']));
      if (
        Number(globalCount?.value ?? 0) >= 8 ||
        Number(existingCount?.value ?? 0) >= 4 ||
        Number(activeCount?.value ?? 0) >= 2
      ) {
        throw new ConflictException({
          error: 'SchedulerCapacity',
          message: 'Scheduler capacity reached',
        });
      }
      const [definition] = await tx
        .insert(schedulerDefinitions)
        .values({
          serverId,
          taskType: task.type,
          handlerVersion: 1,
          input: {},
          revision: 1,
          state: 'ACTIVE',
          createdBy: principal.id,
          authorityUserId: principal.id,
          cadenceKind: 'INTERVAL',
          intervalMinutes: cadence.minutes,
          timeZone: cadence.timeZone,
          anchorAt,
          nextNominalAt,
          highWaterAt: null,
        })
        .returning();
      if (definition === undefined) return validation();
      const body = view(definition);
      await tx.insert(schedulerRequests).values({
        actorId: principal.id,
        serverId,
        operation: 'CREATE',
        idempotencyKey: key,
        inputHash: hash,
        targetId: definition.id,
        resultStatus: 201,
        resultBody: body,
        expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
      });
      await this.audit.record(
        {
          actor: userActor(principal.id),
          action: AUDIT_ACTIONS.schedulerDefinitionCreate,
          targetType: AUDIT_TARGET_TYPES.schedulerSchedule,
          targetId: definition.id,
          metadata: { revision: 1, state: 'ACTIVE', serverId },
        },
        tx,
      );
      await this.events.emit(
        {
          type: SYSTEM_EVENT_TYPES.schedulerDefinitionCreated,
          targetType: AUDIT_TARGET_TYPES.schedulerSchedule,
          targetId: definition.id,
          actor: userActor(principal.id),
          payload: { revision: 1, state: 'ACTIVE', serverId },
        },
        tx,
      );
      return body;
    });
  }

  async list(principal: SchedulerPrincipal, serverId: string) {
    await this.requireAdmin(principal.id, serverId);
    const rows = await this.boundedRead((tx) =>
      tx
        .select()
        .from(schedulerDefinitions)
        .where(
          and(
            eq(schedulerDefinitions.serverId, serverId),
            inArray(schedulerDefinitions.state, ['ACTIVE', 'PAUSED', 'SUSPENDED']),
          ),
        )
        .orderBy(asc(schedulerDefinitions.createdAt), asc(schedulerDefinitions.id)),
    );
    return rows.map(view);
  }

  async detail(principal: SchedulerPrincipal, serverId: string, scheduleId: string) {
    await this.requireAdmin(principal.id, serverId);
    const row = await this.getSchedule(serverId, scheduleId, false);
    return view(row);
  }

  async patch(
    principal: SchedulerPrincipal,
    serverId: string,
    scheduleId: string,
    body: unknown,
    ifMatch: string | undefined,
  ) {
    await this.requireAdmin(principal.id, serverId);
    const expected = parseRevision(ifMatch);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return validation();
    const patch = body as Record<string, unknown>;
    for (const key of Object.keys(patch)) {
      if (key !== 'cadence' && key !== 'timeZone') return validation();
    }
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      const row = await this.getScheduleTx(tx, serverId, scheduleId, false);
      if (row.revision !== expected) return revisionMismatch();
      const patchTask = taskDefinition(row.taskType, row.handlerVersion);
      const cadence = parseCadence(
        patch.cadence ?? {
          kind: 'INTERVAL',
          minutes: row.intervalMinutes,
          anchorAt: row.anchorAt.toISOString(),
          timeZone: row.timeZone,
        },
        patchTask?.minimumIntervalMinutes ?? 60,
      );
      if (patch.timeZone !== undefined) {
        if (typeof patch.timeZone !== 'string' || !isSupportedTimeZone(patch.timeZone)) {
          return validation();
        }
      }
      const now = await this.sampleDbNow(tx);
      const changedCadence =
        cadence.minutes !== row.intervalMinutes ||
        (cadence.anchorAt !== null && cadence.anchorAt.getTime() !== row.anchorAt.getTime());
      const cursorBase =
        row.highWaterAt !== null && row.highWaterAt.getTime() > now.getTime()
          ? row.highWaterAt
          : now;
      const nextNominalAt =
        row.state !== 'ACTIVE'
          ? null
          : changedCadence
            ? firstNominalAfter(cadence.anchorAt ?? row.anchorAt, cadence.minutes, cursorBase)
            : row.nextNominalAt;
      const [updated] = await tx
        .update(schedulerDefinitions)
        .set({
          intervalMinutes: cadence.minutes,
          timeZone: patch.timeZone === undefined ? row.timeZone : (patch.timeZone as string),
          anchorAt: cadence.anchorAt ?? row.anchorAt,
          nextNominalAt,
          revision: row.revision + 1,
          updatedAt: now,
        })
        .where(eq(schedulerDefinitions.id, row.id))
        .returning();
      if (changedCadence) {
        await this.cancelUnstarted(tx, row.id, principal.id, 'REVISION_CHANGED');
      }
      await this.audit.record(
        {
          actor: userActor(principal.id),
          action: AUDIT_ACTIONS.schedulerDefinitionUpdate,
          targetType: AUDIT_TARGET_TYPES.schedulerSchedule,
          targetId: row.id,
          metadata: { from: row.revision, to: row.revision + 1, state: row.state },
        },
        tx,
      );
      await this.events.emit(
        {
          type: SYSTEM_EVENT_TYPES.schedulerDefinitionChanged,
          targetType: AUDIT_TARGET_TYPES.schedulerSchedule,
          targetId: row.id,
          actor: userActor(principal.id),
          payload: { from: row.revision, to: row.revision + 1, state: row.state },
        },
        tx,
      );
      return view(updated as ScheduleRow);
    });
  }

  async pause(
    principal: SchedulerPrincipal,
    serverId: string,
    scheduleId: string,
    ifMatch: string | undefined,
  ) {
    return this.changeState(principal, serverId, scheduleId, ifMatch, 'PAUSED');
  }

  async resume(
    principal: SchedulerPrincipal,
    serverId: string,
    scheduleId: string,
    ifMatch: string | undefined,
  ) {
    await this.requireAdmin(principal.id, serverId);
    const expected = parseRevision(ifMatch);
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      const row = await this.getScheduleTx(tx, serverId, scheduleId, false);
      if (row.revision !== expected) return revisionMismatch();
      if (row.state === 'ACTIVE') return view(row);
      const eligibility = await this.serversService.schedulerEligibility(
        serverId,
        row.authorityUserId,
      );
      if (eligibility.kind !== 'ELIGIBLE') {
        throw new ConflictException({
          error: 'SchedulerInactive',
          message: 'Authority or server is not eligible',
        });
      }
      const now = await this.sampleDbNow(tx);
      const [updated] = await tx
        .update(schedulerDefinitions)
        .set({
          state: 'ACTIVE',
          revision: row.revision + 1,
          nextNominalAt: firstNominalAfter(
            row.anchorAt,
            row.intervalMinutes,
            row.highWaterAt !== null && row.highWaterAt.getTime() > now.getTime()
              ? row.highWaterAt
              : now,
          ),
          updatedAt: now,
        })
        .where(eq(schedulerDefinitions.id, row.id))
        .returning();
      await this.audit.record(
        {
          actor: userActor(principal.id),
          action: AUDIT_ACTIONS.schedulerDefinitionResume,
          targetType: AUDIT_TARGET_TYPES.schedulerSchedule,
          targetId: row.id,
          metadata: { from: row.revision, to: row.revision + 1, state: 'ACTIVE' },
        },
        tx,
      );
      await this.events.emit(
        {
          type: SYSTEM_EVENT_TYPES.schedulerDefinitionChanged,
          targetType: AUDIT_TARGET_TYPES.schedulerSchedule,
          targetId: row.id,
          actor: userActor(principal.id),
          payload: { from: row.revision, to: row.revision + 1, state: 'ACTIVE' },
        },
        tx,
      );
      return view(updated as ScheduleRow);
    });
  }

  async remove(
    principal: SchedulerPrincipal,
    serverId: string,
    scheduleId: string,
    ifMatch: string | undefined,
  ): Promise<void> {
    await this.requireAdmin(principal.id, serverId);
    const expected = parseRevision(ifMatch);
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      const row = await this.getScheduleTx(tx, serverId, scheduleId, false);
      if (row.revision !== expected) return revisionMismatch();
      const now = await this.sampleDbNow(tx);
      await tx
        .update(schedulerDefinitions)
        .set({
          state: 'DELETED',
          deletedAt: now,
          nextNominalAt: null,
          revision: row.revision + 1,
          updatedAt: now,
        })
        .where(eq(schedulerDefinitions.id, row.id));
      await this.cancelUnstarted(tx, row.id, principal.id, 'DELETED');
      await this.audit.record(
        {
          actor: userActor(principal.id),
          action: AUDIT_ACTIONS.schedulerDefinitionDelete,
          targetType: AUDIT_TARGET_TYPES.schedulerSchedule,
          targetId: row.id,
          metadata: { from: row.revision, to: row.revision + 1, state: 'DELETED' },
        },
        tx,
      );
      await this.events.emit(
        {
          type: SYSTEM_EVENT_TYPES.schedulerDefinitionChanged,
          targetType: AUDIT_TARGET_TYPES.schedulerSchedule,
          targetId: row.id,
          actor: userActor(principal.id),
          payload: { from: row.revision, to: row.revision + 1, state: 'DELETED' },
        },
        tx,
      );
    });
  }

  async preview(principal: SchedulerPrincipal, serverId: string, body: unknown) {
    await this.requireAdmin(principal.id, serverId);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return validation();
    for (const key of Object.keys(body)) {
      if (key !== 'type' && key !== 'cadence') return validation();
    }
    const taskType = (body as { type?: unknown }).type ?? 'SERVER_CHECK';
    if (taskType !== 'SERVER_CHECK' && taskType !== 'SERVER_BACKUP') return validation();
    const task = taskDefinition(String(taskType), 1);
    if (task === null) return validation();
    if (task.type === 'SERVER_BACKUP' && !backupAdmissionEnabled(this.configService)) {
      throw new ConflictException({
        error: 'SchedulerTaskUnavailable',
        message: 'Scheduled backup is not available',
      });
    }
    const cadence = parseCadence(
      (body as { cadence?: unknown }).cadence,
      task.minimumIntervalMinutes,
    );
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      await tx
        .select({ id: schedulerControl.id })
        .from(schedulerControl)
        .where(eq(schedulerControl.id, 'singleton'))
        .for('update');
      const asOf = await this.sampleDbNow(tx);
      const first = firstNominalAfter(cadence.anchorAt ?? asOf, cadence.minutes, asOf);
      const nominalTimes: string[] = [];
      let cursor = first;
      for (let index = 0; index < 5; index += 1) {
        nominalTimes.push(cursor.toISOString());
        cursor = nextNominalAfter(cursor, cadence.minutes);
      }
      return { asOf: asOf.toISOString(), nominalTimes };
    });
  }

  async runNow(
    principal: SchedulerPrincipal,
    serverId: string,
    scheduleId: string,
    ifMatch: string | undefined,
    idempotencyKey: string | undefined,
  ) {
    await this.requireAdmin(principal.id, serverId);
    const key = this.parseIdempotencyKey(idempotencyKey);
    const expected = parseRevision(ifMatch);
    const hash = createHash('sha256')
      .update(JSON.stringify({ operation: 'RUN_NOW', serverId, scheduleId, revision: expected }))
      .digest('hex');
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      await tx
        .select({ id: schedulerControl.id })
        .from(schedulerControl)
        .where(eq(schedulerControl.id, 'singleton'))
        .for('update');
      const now = await this.sampleDbNow(tx);
      const existing = await tx
        .select()
        .from(schedulerRequests)
        .where(
          and(
            eq(schedulerRequests.actorId, principal.id),
            eq(schedulerRequests.serverId, serverId),
            eq(schedulerRequests.operation, 'RUN_NOW'),
            eq(schedulerRequests.idempotencyKey, key),
          ),
        )
        .limit(1);
      if (existing[0] !== undefined && existing[0].expiresAt.getTime() > now.getTime()) {
        if (existing[0].inputHash !== hash) return idempotencyConflict();
        return existing[0].resultBody;
      }
      if (existing[0] !== undefined) {
        await tx.delete(schedulerRequests).where(eq(schedulerRequests.id, existing[0].id));
      }
      const schedule = await this.getScheduleTx(tx, serverId, scheduleId, false);
      if (schedule.revision !== expected) return revisionMismatch();
      if (schedule.state !== 'ACTIVE') return inactive();
      if (schedule.taskType === 'SERVER_BACKUP' && !backupAdmissionEnabled(this.configService)) {
        throw new ConflictException({
          error: 'SchedulerTaskUnavailable',
          message: 'Scheduled backup is not available',
        });
      }
      const eligibility = await this.serversService.schedulerEligibility(
        serverId,
        schedule.authorityUserId,
      );
      if (eligibility.kind === 'AUTHORITY_LOST' || eligibility.kind === 'ABSENT') {
        throw new ConflictException({
          error: 'SchedulerInactive',
          message: 'Schedule authority is unavailable',
        });
      }
      const [{ value: recent }] = await tx
        .select({ value: sql<number>`count(*)` })
        .from(schedulerRuns)
        .where(
          and(
            eq(schedulerRuns.origin, 'MANUAL'),
            eq(schedulerRuns.authorityUserId, principal.id),
            gte(schedulerRuns.createdAt, new Date(now.getTime() - IDEMPOTENCY_TTL_MS)),
          ),
        );
      const [{ value: panelRecent }] = await tx
        .select({ value: sql<number>`count(*)` })
        .from(schedulerRuns)
        .where(
          and(
            eq(schedulerRuns.origin, 'MANUAL'),
            gte(schedulerRuns.createdAt, new Date(now.getTime() - IDEMPOTENCY_TTL_MS)),
          ),
        );
      if (Number(recent) >= RUN_NOW_CAP || Number(panelRecent) >= 24) {
        throw new HttpException(
          { error: 'RATE_LIMITED', message: 'Too many run-now requests' },
          HttpStatus.TOO_MANY_REQUESTS,
          { cause: 'run-now cap' },
        );
      }
      const [run] = await tx
        .insert(schedulerRuns)
        .values({
          scheduleId: schedule.id,
          serverId,
          origin: 'MANUAL',
          definitionRevision: schedule.revision,
          taskType: schedule.taskType,
          handlerVersion: schedule.handlerVersion,
          inputSnapshot: schedule.input,
          authorityUserId: principal.id,
          nominalAt: now,
          readyAt: now,
          startBy: new Date(now.getTime() + 5 * 60_000),
          state: 'QUEUED',
        })
        .returning();
      const result = runView(run as RunRow);
      await tx.insert(schedulerRequests).values({
        actorId: principal.id,
        serverId,
        operation: 'RUN_NOW',
        idempotencyKey: key,
        inputHash: hash,
        targetId: run?.id ?? null,
        resultStatus: 202,
        resultBody: result,
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      });
      await this.audit.record(
        {
          actor: userActor(principal.id),
          action: AUDIT_ACTIONS.schedulerRunEnqueue,
          targetType: AUDIT_TARGET_TYPES.schedulerRun,
          targetId: run?.id,
          metadata: { scheduleId, origin: 'MANUAL', serverId },
        },
        tx,
      );
      await this.events.emit(
        {
          type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
          targetType: AUDIT_TARGET_TYPES.schedulerRun,
          targetId: run?.id,
          actor: userActor(principal.id),
          payload: { scheduleId, state: 'QUEUED', origin: 'MANUAL' },
        },
        tx,
      );
      return result;
    });
  }

  async runs(
    principal: SchedulerPrincipal,
    serverId: string,
    scheduleId: string,
    query: { limit?: unknown; cursor?: unknown } = {},
  ) {
    await this.requireAdmin(principal.id, serverId);
    await this.getSchedule(serverId, scheduleId, true);
    const rawLimit = query.limit === undefined ? 20 : Number(query.limit);
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 50) return validation();
    let after: { createdAt: Date; id: string } | null = null;
    if (query.cursor !== undefined) {
      if (typeof query.cursor !== 'string' || query.cursor.length === 0) return validation();
      try {
        const parsed = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8')) as {
          serverId: string;
          scheduleId: string;
          createdAt: string;
          id: string;
        };
        if (
          parsed.serverId !== serverId ||
          parsed.scheduleId !== scheduleId ||
          !UUID.test(parsed.id) ||
          !Number.isFinite(Date.parse(parsed.createdAt))
        ) {
          return validation();
        }
        after = { createdAt: new Date(parsed.createdAt), id: parsed.id };
      } catch {
        return validation();
      }
    }
    const conditions = [eq(schedulerRuns.scheduleId, scheduleId)];
    if (after !== null) {
      const keyset = or(
        lt(schedulerRuns.createdAt, after.createdAt),
        and(eq(schedulerRuns.createdAt, after.createdAt), lt(schedulerRuns.id, after.id)),
      );
      if (keyset !== undefined) conditions.push(keyset);
    }
    const rows = await this.boundedRead((tx) =>
      tx
        .select()
        .from(schedulerRuns)
        .where(and(...conditions))
        .orderBy(desc(schedulerRuns.createdAt), desc(schedulerRuns.id))
        .limit(rawLimit + 1),
    );
    const page = rows.slice(0, rawLimit);
    const last = page.at(-1);
    const nextCursor =
      rows.length > rawLimit && last !== undefined
        ? Buffer.from(
            JSON.stringify({
              serverId,
              scheduleId,
              createdAt: last.createdAt.toISOString(),
              id: last.id,
            }),
          ).toString('base64url')
        : null;
    return { items: page.map(runView), nextCursor };
  }

  async runDetail(
    principal: SchedulerPrincipal,
    serverId: string,
    scheduleId: string,
    runId: string,
  ) {
    await this.requireAdmin(principal.id, serverId);
    if (!UUID.test(runId))
      throw new BadRequestException({ error: 'ValidationError', message: 'Validation failed' });
    const { row, schedule } = await this.boundedRead(async (tx) => {
      const row = await tx
        .select()
        .from(schedulerRuns)
        .where(
          and(
            eq(schedulerRuns.id, runId),
            eq(schedulerRuns.scheduleId, scheduleId),
            eq(schedulerRuns.serverId, serverId),
          ),
        )
        .limit(1);
      const [schedule] = await tx
        .select({ id: schedulerDefinitions.id })
        .from(schedulerDefinitions)
        .where(eq(schedulerDefinitions.id, scheduleId))
        .limit(1);
      return { row, schedule };
    });
    if (row[0] === undefined || schedule === undefined) throw new NotFoundException();
    return runView(row[0]);
  }

  async cancel(
    principal: SchedulerPrincipal,
    serverId: string,
    scheduleId: string,
    runId: string,
    ifMatch: string | undefined,
  ) {
    await this.requireAdmin(principal.id, serverId);
    if (!UUID.test(runId))
      throw new BadRequestException({ error: 'ValidationError', message: 'Validation failed' });
    const expectedRevision = parseRevision(ifMatch);
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      const [run] = await tx
        .select()
        .from(schedulerRuns)
        .where(
          and(
            eq(schedulerRuns.id, runId),
            eq(schedulerRuns.scheduleId, scheduleId),
            eq(schedulerRuns.serverId, serverId),
          ),
        )
        .for('update');
      if (run === undefined) throw new NotFoundException();
      if (run.definitionRevision !== expectedRevision) return revisionMismatch();
      if (run.state === 'RUNNING') {
        throw new ConflictException({
          error: 'SchedulerDispatchCommitted',
          message: 'Run is already dispatched',
        });
      }
      if (run.state === 'QUEUED' || run.state === 'RETRY_WAIT') {
        const now = await this.sampleDbNow(tx);
        const [updated] = await tx
          .update(schedulerRuns)
          .set({
            state: 'CANCELLED',
            reason: 'USER_CANCELLED',
            finishedAt: now,
            leaseExpiresAt: null,
            workerId: null,
          })
          .where(eq(schedulerRuns.id, run.id))
          .returning();
        await this.audit.record(
          {
            actor: userActor(principal.id),
            action: AUDIT_ACTIONS.schedulerRunCancel,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: run.id,
            metadata: { scheduleId, state: 'CANCELLED' },
          },
          tx,
        );
        await this.events.emit(
          {
            type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
            targetType: AUDIT_TARGET_TYPES.schedulerRun,
            targetId: run.id,
            actor: userActor(principal.id),
            payload: { scheduleId, state: 'CANCELLED', to: 'CANCELLED' },
          },
          tx,
        );
        return runView(updated as RunRow);
      }
      return runView(run);
    });
  }

  private async changeState(
    principal: SchedulerPrincipal,
    serverId: string,
    scheduleId: string,
    ifMatch: string | undefined,
    state: 'PAUSED' | 'SUSPENDED',
  ) {
    await this.requireAdmin(principal.id, serverId);
    const expected = parseRevision(ifMatch);
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      const row = await this.getScheduleTx(tx, serverId, scheduleId, false);
      if (row.revision !== expected) return revisionMismatch();
      if (row.state === state) return view(row);
      const now = await this.sampleDbNow(tx);
      const [updated] = await tx
        .update(schedulerDefinitions)
        .set({
          state,
          revision: row.revision + 1,
          nextNominalAt: null,
          updatedAt: now,
        })
        .where(eq(schedulerDefinitions.id, row.id))
        .returning();
      await this.cancelUnstarted(tx, row.id, principal.id, 'PAUSED');
      await this.audit.record(
        {
          actor: userActor(principal.id),
          action:
            state === 'PAUSED'
              ? AUDIT_ACTIONS.schedulerDefinitionPause
              : AUDIT_ACTIONS.schedulerDefinitionUpdate,
          targetType: AUDIT_TARGET_TYPES.schedulerSchedule,
          targetId: row.id,
          metadata: { from: row.state, to: state, revision: row.revision + 1 },
        },
        tx,
      );
      await this.events.emit(
        {
          type: SYSTEM_EVENT_TYPES.schedulerDefinitionChanged,
          targetType: AUDIT_TARGET_TYPES.schedulerSchedule,
          targetId: row.id,
          actor: userActor(principal.id),
          payload: { from: row.state, to: state, revision: row.revision + 1 },
        },
        tx,
      );
      return view(updated as ScheduleRow);
    });
  }

  private async cancelUnstarted(
    tx: Tx,
    scheduleId: string,
    actorId: string,
    reason: string,
  ): Promise<void> {
    const rows = await tx
      .select({ id: schedulerRuns.id })
      .from(schedulerRuns)
      .where(
        and(
          eq(schedulerRuns.scheduleId, scheduleId),
          inArray(schedulerRuns.state, ['QUEUED', 'RETRY_WAIT']),
        ),
      )
      .for('update');
    if (rows.length === 0) return;
    const now = await this.sampleDbNow(tx);
    await tx
      .update(schedulerRuns)
      .set({ state: 'CANCELLED', reason, finishedAt: now })
      .where(
        inArray(
          schedulerRuns.id,
          rows.map((row) => row.id),
        ),
      );
    for (const row of rows) {
      await this.audit.record(
        {
          actor: userActor(actorId),
          action: AUDIT_ACTIONS.schedulerRunCancel,
          targetType: AUDIT_TARGET_TYPES.schedulerRun,
          targetId: row.id,
          metadata: { scheduleId, reason },
        },
        tx,
      );
      await this.events.emit(
        {
          type: SYSTEM_EVENT_TYPES.schedulerRunChanged,
          targetType: AUDIT_TARGET_TYPES.schedulerRun,
          targetId: row.id,
          actor: userActor(actorId),
          payload: { scheduleId, state: 'CANCELLED', reason, to: 'CANCELLED' },
        },
        tx,
      );
    }
  }

  private parseIdempotencyKey(value: string | undefined): string {
    const key = value?.trim();
    if (key === undefined || key.length === 0 || !UUID.test(key)) return validation();
    return key;
  }

  private async getSchedule(
    serverId: string,
    scheduleId: string,
    allowDeleted: boolean,
  ): Promise<ScheduleRow> {
    if (!UUID.test(scheduleId)) throw new NotFoundException();
    const [row] = await this.boundedRead((tx) =>
      tx
        .select()
        .from(schedulerDefinitions)
        .where(
          and(eq(schedulerDefinitions.id, scheduleId), eq(schedulerDefinitions.serverId, serverId)),
        )
        .limit(1),
    );
    if (row === undefined || (!allowDeleted && row.state === 'DELETED'))
      throw new NotFoundException();
    return row;
  }

  private async getScheduleTx(
    tx: Tx,
    serverId: string,
    scheduleId: string,
    allowDeleted: boolean,
  ): Promise<ScheduleRow> {
    if (!UUID.test(scheduleId)) throw new NotFoundException();
    const [row] = await tx
      .select()
      .from(schedulerDefinitions)
      .where(
        and(eq(schedulerDefinitions.id, scheduleId), eq(schedulerDefinitions.serverId, serverId)),
      )
      .for('update');
    if (row === undefined || (!allowDeleted && row.state === 'DELETED'))
      throw new NotFoundException();
    return row;
  }

  private async requireAdmin(userId: string, serverId: string) {
    return this.boundedRead(async (tx) => {
      if (!UUID.test(serverId)) throw new NotFoundException();
      const [server] = await tx
        .select({
          id: servers.id,
          status: servers.status,
          ownerId: servers.ownerId,
          accessType: servers.accessType,
        })
        .from(servers)
        .where(eq(servers.id, serverId))
        .limit(1);
      if (server === undefined || server.status === 'CREATING') throw new NotFoundException();
      const [principal] = await tx
        .select({
          id: users.id,
          role: users.role,
          status: users.status,
          mustChangePassword: users.mustChangePassword,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      if (principal === undefined) throw new ForbiddenException();
      let visible = principal.role === 'ADMIN';
      if (!visible) {
        const [access] = await tx
          .select({ status: serverAccess.status })
          .from(serverAccess)
          .where(and(eq(serverAccess.serverId, serverId), eq(serverAccess.userId, userId)))
          .limit(1);
        visible =
          server.ownerId === userId ||
          server.accessType === 'OPEN' ||
          access?.status === 'APPROVED';
      }
      if (!visible) throw new NotFoundException();
      if (
        principal.status !== 'ACTIVE' ||
        principal.mustChangePassword ||
        principal.role !== 'ADMIN'
      ) {
        throw new ForbiddenException();
      }
      return server;
    });
  }
}
