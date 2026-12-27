/* eslint-disable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
import crypto from 'node:crypto';
import { promises as fs, type Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { type SQL, sql } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import { AUDIT_ACTIONS, AUDIT_TARGET_TYPES } from 'src/audit/audit-actions';
import type { EventActor } from 'src/common/event-record';
import type { DrizzleDB } from 'src/db/db.module';
import {
  type FenceTx,
  lockLifecycle,
  lockServerRowForUpdate,
  setClaimLockBudget,
} from 'src/servers/lifecycle-fence';
import {
  type ExtensionHostRecord,
  type ExtensionRetireEvidence,
  parseExtensionRetireEvidence,
} from './extensions-control';
import {
  EXTENSIONS_MAINTENANCE_ACTOR_ID,
  EXTENSIONS_MAINTENANCE_MAX_DRAIN_BATCH,
  EXTENSIONS_MAINTENANCE_MAX_ENROLLED,
  EXTENSIONS_MAINTENANCE_MAX_STATE_ENTRIES,
  type ExtensionsMaintenanceBindIdentity,
  type ExtensionsMaintenanceCommand,
  type ExtensionsMaintenanceContainerProbe,
  type ExtensionsMaintenanceDrainCommand,
  type ExtensionsMaintenanceEnv,
  ExtensionsMaintenanceError,
  type ExtensionsMaintenanceInventoryItem,
  type ExtensionsMaintenanceResolveAuditMeta,
  type ExtensionsMaintenanceVerb,
  extensionMaintenanceLoaderDir,
  extensionMaintenanceProfile,
  extensionsMaintenanceResolveMetadata,
  extensionsMaintenanceSetRevision,
  readExtensionsMaintenanceHostRecord,
  refuseExtensionsMaintenance,
  scanExtensionsMaintenanceLoaderDir,
  statExtensionsMaintenanceDir,
  verifyExtensionsMaintenanceLiveJar,
  writeExtensionsMaintenanceHostRecord,
} from './extensions-maintenance';
import { EXTENSION_OPERATION_ACTIVE_STATES } from './extensions-operation-state';

const ACTIVE_OPERATION_STATES = EXTENSION_OPERATION_ACTIVE_STATES;
const CONTAINER_ID_PATTERN = /^[0-9a-f]{64}$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

interface ServerRow {
  readonly id: string;
  readonly status: string;
  readonly containerId: string | null;
  readonly provider: string;
  readonly version: string;
}
type ServerRowRecord = ServerRow & Record<string, unknown>;

interface EnrollmentRow {
  readonly enrollmentId: string;
  readonly profile: string;
  readonly bindingGeneration: string;
  readonly recoveryHold: boolean;
}
type EnrollmentRowRecord = EnrollmentRow & Record<string, unknown>;

interface RowCount {
  readonly count: number;
}
type RowCountRecord = RowCount & Record<string, unknown>;

interface OperationStateRow {
  readonly id: string;
  readonly state: string;
}
type OperationStateRowRecord = OperationStateRow & Record<string, unknown>;

interface SlotRow {
  readonly packageId: string;
  readonly releaseId: string;
  readonly digest: string;
  readonly sizeBytes: string;
  readonly state: string;
  readonly liveLeaf: string;
}
type SlotRowRecord = SlotRow & Record<string, unknown>;

interface BackupRow {
  readonly id: string;
  readonly status: string;
  readonly containerIdAtClaim: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly finalBackup: boolean;
}
type BackupRowRecord = BackupRow & Record<string, unknown>;

interface AuditRow {
  readonly id: string;
  readonly outcome: string;
  readonly metadata: unknown;
}
type AuditRowRecord = AuditRow & Record<string, unknown>;

interface RoleRow {
  readonly superuser: boolean;
  readonly present: number;
  readonly owned: number;
}
type RoleRowRecord = RoleRow & Record<string, unknown>;

interface DbState {
  readonly enrollment: EnrollmentRow | undefined;
  readonly setRevision: string | null;
  readonly itemCount: number;
  readonly enrolledCount: number;
  readonly activeOperations: number;
}

export interface ExtensionsMaintenanceContext {
  readonly db: DrizzleDB;
  readonly env: ExtensionsMaintenanceEnv;
  readonly probe: ExtensionsMaintenanceContainerProbe;
  readonly expectedUid: number;
  readonly euid: number;
  readonly now: () => number;
}

export interface ExtensionsMaintenanceTargetResult {
  readonly ok: true;
  readonly verb: 'enroll' | 'rebaseline' | 'retire' | 'tombstone';
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly state: string;
}

export interface ExtensionsDrainOperationResult {
  readonly operationId: string;
  readonly ok: boolean;
  readonly state: string | null;
  readonly stage: string | null;
  readonly refusal: string | null;
}

export interface ExtensionsDrainWatchdogSummary {
  readonly examined: number;
  readonly failed: number;
  readonly ambiguous: number;
}

export interface ExtensionsMaintenanceDrainResult {
  readonly ok: true;
  readonly verb: 'drain';
  readonly examined: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly ambiguous: number;
  readonly refused: number;
  readonly remaining: number;
  readonly watchdog: ExtensionsDrainWatchdogSummary;
  readonly results: readonly ExtensionsDrainOperationResult[];
}

export type ExtensionsMaintenanceSuccess =
  | ExtensionsMaintenanceTargetResult
  | ExtensionsMaintenanceDrainResult;

export interface ExtensionsDrainWatchdogRunner {
  runWatchdog(limit?: number): Promise<ExtensionsDrainWatchdogSummary>;
}

export type ExtensionsDrainEffectOutcome =
  | { readonly ok: true; readonly operationId: string; readonly state: 'SUCCEEDED' }
  | {
      readonly ok: false;
      readonly operationId: string;
      readonly stage: string;
      readonly refusal: string;
      readonly state: string | null;
    };

export interface ExtensionsDrainEffectRunner {
  executeOperation(operationId: string): Promise<ExtensionsDrainEffectOutcome>;
}

export interface ExtensionsDrainDependencies {
  readonly db: Pick<DrizzleDB, 'execute'>;
  readonly worker: ExtensionsDrainWatchdogRunner;
  readonly effect: ExtensionsDrainEffectRunner;
  readonly limit: number;
}

const maintenanceActor: EventActor = Object.freeze({
  type: 'AGENT',
  id: EXTENSIONS_MAINTENANCE_ACTOR_ID,
});

const maintenanceAudit = (db: DrizzleDB): AuditService => new AuditService(db);

/**
 * Maintenance connections must be a separate owner/break-glass role (design
 * §2.1), never the runtime role. The runtime role owns none of the four
 * extension tables and is refused; a database without the migrations is
 * reported as unavailable.
 */
export const assertExtensionsMaintenanceDatabaseRole = async (db: DrizzleDB): Promise<void> => {
  let rows: RoleRowRecord[];
  try {
    rows = await db.execute<RoleRowRecord>(sql`
      SELECT
        coalesce((SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user), false)
          AS "superuser",
        (SELECT count(*)::int FROM pg_catalog.pg_tables
          WHERE schemaname = 'public'
            AND tablename IN ('server_extension_enrollments', 'server_extension_sets',
              'server_extensions', 'server_extension_operations')) AS "present",
        (SELECT count(*)::int FROM pg_catalog.pg_tables
          WHERE schemaname = 'public'
            AND tablename IN ('server_extension_enrollments', 'server_extension_sets',
              'server_extensions', 'server_extension_operations')
            AND tableowner = current_user) AS "owned"
    `);
  } catch {
    return refuseExtensionsMaintenance('DATABASE_UNAVAILABLE');
  }
  const row = rows[0];
  if (row === undefined || Number(row.present) < 4) {
    return refuseExtensionsMaintenance('DATABASE_UNAVAILABLE');
  }
  if (row.superuser !== true && Number(row.owned) < 4) {
    return refuseExtensionsMaintenance('DATABASE_ROLE_INSUFFICIENT');
  }
};

const readServer = async (
  executor: Pick<DrizzleDB, 'execute'>,
  serverId: string,
): Promise<ServerRow | undefined> => {
  const rows = await executor.execute<ServerRowRecord>(sql`
    SELECT id, status, container_id AS "containerId", provider, version
    FROM servers WHERE id = ${serverId} LIMIT 1
  `);
  return rows[0];
};

const readEnrollment = async (
  executor: Pick<DrizzleDB, 'execute'>,
  serverId: string,
): Promise<EnrollmentRow | undefined> => {
  const rows = await executor.execute<EnrollmentRowRecord>(sql`
    SELECT enrollment_id::text AS "enrollmentId", profile,
           binding_generation AS "bindingGeneration", recovery_hold AS "recoveryHold"
    FROM server_extension_enrollments WHERE server_id = ${serverId} LIMIT 1
  `);
  return rows[0];
};

const readSetRevision = async (
  executor: Pick<DrizzleDB, 'execute'>,
  serverId: string,
): Promise<string | null> => {
  const rows = await executor.execute<{ revision: string } & Record<string, unknown>>(sql`
    SELECT revision FROM server_extension_sets WHERE server_id = ${serverId} LIMIT 1
  `);
  return rows[0]?.revision ?? null;
};

const readCount = async (executor: Pick<DrizzleDB, 'execute'>, statement: SQL): Promise<number> => {
  const rows = await executor.execute<RowCountRecord>(statement);
  return Number(rows[0]?.count ?? 0);
};

const readSlots = async (
  executor: Pick<DrizzleDB, 'execute'>,
  serverId: string,
): Promise<readonly SlotRow[]> => {
  const rows = await executor.execute<SlotRowRecord>(sql`
    SELECT package_id::text AS "packageId", release_id::text AS "releaseId", digest,
           size_bytes::text AS "sizeBytes", state, live_leaf AS "liveLeaf"
    FROM server_extensions WHERE server_id = ${serverId}
    ORDER BY package_id, live_leaf
    LIMIT 25
  `);
  return rows;
};

const readDbState = async (
  executor: Pick<DrizzleDB, 'execute'>,
  serverId: string,
): Promise<DbState> => {
  const enrollment = await readEnrollment(executor, serverId);
  const setRevision = await readSetRevision(executor, serverId);
  const itemCount = await readCount(
    executor,
    sql`SELECT count(*)::int AS count FROM server_extensions WHERE server_id = ${serverId}`,
  );
  const enrolledCount = await readCount(
    executor,
    sql`SELECT count(*)::int AS count FROM server_extension_enrollments`,
  );
  const activeOperations = await readCount(
    executor,
    sql`SELECT count(*)::int AS count FROM server_extension_operations
        WHERE server_id = ${serverId}
          AND state IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING','AMBIGUOUS')`,
  );
  return { enrollment, setRevision, itemCount, enrolledCount, activeOperations };
};

const inventoryItems = (rows: readonly SlotRow[]): ExtensionsMaintenanceInventoryItem[] =>
  rows.map((row) => ({
    packageId: row.packageId,
    releaseId: row.releaseId,
    digest: row.digest,
    sizeBytes: Number(row.sizeBytes),
    state: row.state,
    liveLeaf: row.liveLeaf,
  }));

interface AssertedTarget {
  readonly server: ServerRow;
  readonly containerId: string;
  readonly provider: 'paper' | 'fabric';
  readonly profile: ReturnType<typeof extensionMaintenanceProfile>;
}

const assertStoppedTarget = async (
  ctx: ExtensionsMaintenanceContext,
  serverId: string,
): Promise<AssertedTarget> => {
  const server = await readServer(ctx.db, serverId);
  if (server === undefined) return refuseExtensionsMaintenance('SERVER_NOT_FOUND');
  if (server.status !== 'STOPPED') return refuseExtensionsMaintenance('SERVER_NOT_STOPPED');
  const decision = extensionMaintenanceProfile(server.provider, server.version);
  if (decision === null) return refuseExtensionsMaintenance('PROFILE_UNSUPPORTED');
  if (server.containerId === null || !CONTAINER_ID_PATTERN.test(server.containerId)) {
    return refuseExtensionsMaintenance('TARGET_CHANGED');
  }
  return {
    server,
    containerId: server.containerId,
    provider: decision.provider,
    profile: decision,
  };
};

const assertStoppedContainer = async (
  ctx: ExtensionsMaintenanceContext,
  input: { readonly serverId: string; readonly containerId: string },
): Promise<void> => {
  const inspected = await ctx.probe.inspectRun(input.containerId);
  if (inspected.kind === 'unavailable') {
    return refuseExtensionsMaintenance('TARGET_UNAVAILABLE');
  }
  if (inspected.kind === 'not_found') return refuseExtensionsMaintenance('TARGET_CHANGED');
  const run = inspected.run;
  if (
    run.id !== input.containerId ||
    run.managedLabel !== 'true' ||
    run.serverIdLabel !== input.serverId ||
    run.status !== 'exited' ||
    run.running ||
    run.paused ||
    run.restarting ||
    run.dead ||
    run.pid !== 0 ||
    run.restartPolicyName !== 'no'
  ) {
    return refuseExtensionsMaintenance('TARGET_CHANGED');
  }
};

const assertStateRoot = async (stateDir: string, serverId: string): Promise<string> => {
  let stats: Stats;
  try {
    stats = await fs.lstat(stateDir);
  } catch {
    return refuseExtensionsMaintenance('STATE_DIR_UNSAFE');
  }
  if (!stats.isDirectory() || stats.isSymbolicLink() || (stats.mode & 0o777) !== 0o700) {
    return refuseExtensionsMaintenance('STATE_DIR_UNSAFE');
  }
  return path.join(stateDir, serverId);
};

const assertEmptyLoaderDir = async (loaderDir: string): Promise<void> => {
  const scan = await scanExtensionsMaintenanceLoaderDir(loaderDir);
  if (scan.kind === 'missing' || scan.kind === 'unsafe') {
    return refuseExtensionsMaintenance('LOADER_DIR_INVALID');
  }
  if (scan.kind === 'overflow' || scan.entries.length > 0) {
    return refuseExtensionsMaintenance('EXECUTABLE_INVENTORY_PRESENT');
  }
};

const assertLoaderDirectory = async (input: {
  readonly bindSource: string;
  readonly serverId: string;
  readonly provider: 'paper' | 'fabric';
}): Promise<{
  readonly loaderDir: string;
  readonly dataBind: ExtensionsMaintenanceBindIdentity;
  readonly loaderBind: ExtensionsMaintenanceBindIdentity;
}> => {
  const dataIdentity = await statExtensionsMaintenanceDir(
    path.join(input.bindSource, input.serverId),
  );
  if (dataIdentity.kind !== 'ok') return refuseExtensionsMaintenance('LOADER_DIR_INVALID');
  const loaderDir = extensionMaintenanceLoaderDir(input);
  const loaderIdentity = await statExtensionsMaintenanceDir(loaderDir);
  if (loaderIdentity.kind !== 'ok') return refuseExtensionsMaintenance('LOADER_DIR_INVALID');
  return { loaderDir, dataBind: dataIdentity.bind, loaderBind: loaderIdentity.bind };
};

const assertOperatorIdentity = (ctx: ExtensionsMaintenanceContext): void => {
  if (ctx.euid !== ctx.expectedUid) refuseExtensionsMaintenance('CUSTODY_NOT_ROOT');
};

const readTargetHostRecord = async (
  ctx: ExtensionsMaintenanceContext,
  serverId: string,
): Promise<ExtensionHostRecord | 'absent'> => {
  const result = await readExtensionsMaintenanceHostRecord({
    controlDir: ctx.env.controlDir,
    installationId: ctx.env.installationId,
    expectedUid: ctx.expectedUid,
    serverId,
  });
  if (result.kind === 'record') return result.record;
  if (result.kind === 'absent') return 'absent';
  return refuseExtensionsMaintenance(
    result.kind === 'mismatch' ? 'CUSTODY_MISMATCH' : 'CUSTODY_UNAVAILABLE',
  );
};

const writeHostRecord = async (
  ctx: ExtensionsMaintenanceContext,
  record: ExtensionHostRecord,
): Promise<void> => {
  await writeExtensionsMaintenanceHostRecord({
    controlDir: ctx.env.controlDir,
    expectedUid: ctx.expectedUid,
    record,
  });
};

const recordResolveAudit = async (
  ctx: ExtensionsMaintenanceContext,
  tx: FenceTx,
  input: ExtensionsMaintenanceResolveAuditMeta & { readonly phase: 'hold' | 'release' },
): Promise<string> => {
  const metadataInput: ExtensionsMaintenanceResolveAuditMeta = input;
  const entry = await maintenanceAudit(ctx.db).record(
    {
      actor: maintenanceActor,
      action: AUDIT_ACTIONS.serverExtensionResolve,
      targetType: AUDIT_TARGET_TYPES.serverExtensionEnrollment,
      targetId: input.record.serverId,
      outcome: 'SUCCESS',
      requestId: null,
      metadata: extensionsMaintenanceResolveMetadata(metadataInput),
    },
    tx,
  );
  return entry.id;
};

// ── enroll ──────────────────────────────────────────────────────────────────

const enrollTarget = async (
  ctx: ExtensionsMaintenanceContext,
  command: { readonly serverId: string; readonly ticket: string },
): Promise<ExtensionsMaintenanceTargetResult> => {
  const existing = await readTargetHostRecord(ctx, command.serverId);
  if (existing !== 'absent') {
    if (existing.state === 'retired') return refuseExtensionsMaintenance('TOMBSTONE_PRESENT');
    return refuseExtensionsMaintenance('ALREADY_ENROLLED');
  }
  const target = await assertStoppedTarget(ctx, command.serverId);
  // SAFETY: assertStoppedTarget refuses PROFILE_UNSUPPORTED when the decision is null.
  const profileDecision = target.profile as NonNullable<typeof target.profile>;
  const dbState = await readDbState(ctx.db, command.serverId);
  if (dbState.enrollment !== undefined || dbState.setRevision !== null || dbState.itemCount > 0) {
    return refuseExtensionsMaintenance('ENROLLMENT_MISMATCH');
  }
  if (dbState.activeOperations > 0) return refuseExtensionsMaintenance('OPERATION_ACTIVE');
  if (dbState.enrolledCount >= EXTENSIONS_MAINTENANCE_MAX_ENROLLED) {
    return refuseExtensionsMaintenance('INSUFFICIENT_RESOURCES');
  }
  await assertStoppedContainer(ctx, {
    serverId: command.serverId,
    containerId: target.containerId,
  });
  const layout = await assertLoaderDirectory({
    bindSource: ctx.env.bindSource,
    serverId: command.serverId,
    provider: target.provider,
  });
  await assertEmptyLoaderDir(layout.loaderDir);
  const stateServerDir = await assertStateRoot(ctx.env.stateDir, command.serverId);
  const stateEntryPresent = await statExtensionsMaintenanceDir(stateServerDir);
  if (stateEntryPresent.kind === 'unsafe') {
    return refuseExtensionsMaintenance('STATE_DIR_UNSAFE');
  }
  if (stateEntryPresent.kind !== 'missing') {
    return refuseExtensionsMaintenance('CUSTODY_MISMATCH');
  }
  const enrollmentId = crypto.randomUUID();
  const bindingGeneration = `gen-${crypto.randomBytes(8).toString('hex')}`;
  const attestedAt = new Date(ctx.now()).toISOString();
  const record: ExtensionHostRecord = Object.freeze({
    version: 1,
    installationId: ctx.env.installationId,
    serverId: command.serverId,
    enrollmentId,
    state: 'active',
    recoveryHold: true,
    bindingGeneration,
    attestedAt,
    profile: profileDecision.profile,
    containerId: target.containerId,
    dataBind: layout.dataBind,
    loaderBind: layout.loaderBind,
  });
  // Host hold first (design §2.1/§3), then DB enrollment/baseline.
  await writeHostRecord(ctx, record);
  const baselineRevision = extensionsMaintenanceSetRevision({
    enrollmentId,
    bindingGeneration,
    profile: target.provider,
    items: [],
  });
  const holdResult = await ctx.db.transaction(async (tx) => {
    await setClaimLockBudget(tx);
    await lockLifecycle(tx);
    await lockServerRowForUpdate(tx, command.serverId);
    const server = await readServer(tx, command.serverId);
    const state = await readDbState(tx, command.serverId);
    if (
      server === undefined ||
      server.status !== 'STOPPED' ||
      server.containerId !== target.containerId
    ) {
      return { ok: false as const, refusal: 'TARGET_CHANGED' as const };
    }
    if (state.enrollment !== undefined || state.setRevision !== null || state.itemCount > 0) {
      return { ok: false as const, refusal: 'ENROLLMENT_MISMATCH' as const };
    }
    if (state.enrolledCount >= EXTENSIONS_MAINTENANCE_MAX_ENROLLED) {
      return { ok: false as const, refusal: 'INSUFFICIENT_RESOURCES' as const };
    }
    await tx.execute(sql`
      INSERT INTO server_extension_enrollments
        (server_id, enrollment_id, profile, binding_generation, recovery_hold)
      VALUES (${command.serverId}, ${enrollmentId}, ${target.provider}, ${bindingGeneration}, true)
    `);
    await tx.execute(sql`
      INSERT INTO server_extension_sets (server_id, revision, last_finalized_at)
      VALUES (${command.serverId}, ${baselineRevision}, clock_timestamp())
    `);
    await recordResolveAudit(ctx, tx, {
      kind: 'enroll',
      phase: 'hold',
      ticket: command.ticket,
      record,
    });
    return { ok: true as const };
  });
  if (!holdResult.ok) return refuseExtensionsMaintenance(holdResult.refusal);
  const releaseResult = await ctx.db.transaction(async (tx) => {
    await setClaimLockBudget(tx);
    await lockLifecycle(tx);
    await lockServerRowForUpdate(tx, command.serverId);
    const enrollment = await readEnrollment(tx, command.serverId);
    if (
      enrollment === undefined ||
      enrollment.enrollmentId !== enrollmentId ||
      enrollment.bindingGeneration !== bindingGeneration
    ) {
      return { ok: false as const, refusal: 'ENROLLMENT_MISMATCH' as const };
    }
    await tx.execute(sql`
      UPDATE server_extension_enrollments
      SET recovery_hold = false, updated_at = clock_timestamp()
      WHERE server_id = ${command.serverId}
        AND enrollment_id = ${enrollmentId}
        AND binding_generation = ${bindingGeneration}
    `);
    await recordResolveAudit(ctx, tx, {
      kind: 'enroll',
      phase: 'release',
      ticket: command.ticket,
      record,
    });
    return { ok: true as const };
  });
  if (!releaseResult.ok) return refuseExtensionsMaintenance(releaseResult.refusal);
  await writeHostRecord(ctx, Object.freeze({ ...record, recoveryHold: false }));
  return {
    ok: true,
    verb: 'enroll',
    serverId: command.serverId,
    enrollmentId,
    state: 'active',
  };
};

// ── rebaseline ──────────────────────────────────────────────────────────────

const verifyLoaderInventory = async (input: {
  readonly loaderDir: string;
  readonly slots: readonly SlotRow[];
}): Promise<boolean> => {
  const scan = await scanExtensionsMaintenanceLoaderDir(input.loaderDir);
  if (scan.kind !== 'ok') return false;
  const enabled = new Map<string, SlotRow>();
  for (const slot of input.slots) {
    if (slot.state === 'enabled') enabled.set(slot.liveLeaf, slot);
  }
  if (scan.entries.length !== enabled.size) return false;
  const seen = new Set<string>();
  for (const entry of scan.entries) {
    if (!entry.regular || !entry.oneLink || entry.executable || entry.packageId === null) {
      return false;
    }
    const slot = enabled.get(entry.name);
    if (slot === undefined || seen.has(entry.name)) return false;
    if (!SHA256_PATTERN.test(slot.digest)) return false;
    if (Number(slot.sizeBytes) !== entry.sizeBytes) return false;
    const verified = await verifyExtensionsMaintenanceLiveJar({
      loaderDir: input.loaderDir,
      entryName: entry.name,
      sha256: slot.digest,
      sizeBytes: entry.sizeBytes,
    });
    if (!verified) return false;
    seen.add(entry.name);
  }
  return seen.size === enabled.size;
};

const rebaselineTarget = async (
  ctx: ExtensionsMaintenanceContext,
  command: { readonly serverId: string; readonly ticket: string },
): Promise<ExtensionsMaintenanceTargetResult> => {
  const record = await readTargetHostRecord(ctx, command.serverId);
  if (record === 'absent') return refuseExtensionsMaintenance('NOT_ENROLLED');
  if (record.state === 'retired') return refuseExtensionsMaintenance('TOMBSTONE_PRESENT');
  if (record.state !== 'active') return refuseExtensionsMaintenance('CUSTODY_MISMATCH');
  const target = await assertStoppedTarget(ctx, command.serverId);
  // SAFETY: assertStoppedTarget refuses PROFILE_UNSUPPORTED when the decision is null.
  const profileDecision = target.profile as NonNullable<typeof target.profile>;
  if (record.profile.provider !== target.provider) {
    return refuseExtensionsMaintenance('ENROLLMENT_MISMATCH');
  }
  const dbState = await readDbState(ctx.db, command.serverId);
  if (dbState.enrollment === undefined || dbState.setRevision === null) {
    return refuseExtensionsMaintenance('ENROLLMENT_MISMATCH');
  }
  if (
    dbState.enrollment.enrollmentId !== record.enrollmentId ||
    dbState.enrollment.profile !== target.provider
  ) {
    return refuseExtensionsMaintenance('ENROLLMENT_MISMATCH');
  }
  if (dbState.activeOperations > 0) return refuseExtensionsMaintenance('OPERATION_ACTIVE');
  await assertStoppedContainer(ctx, {
    serverId: command.serverId,
    containerId: target.containerId,
  });
  const layout = await assertLoaderDirectory({
    bindSource: ctx.env.bindSource,
    serverId: command.serverId,
    provider: target.provider,
  });
  const slots = await readSlots(ctx.db, command.serverId);
  if (slots.length > 24) return refuseExtensionsMaintenance('INSUFFICIENT_RESOURCES');
  if (!(await verifyLoaderInventory({ loaderDir: layout.loaderDir, slots }))) {
    return refuseExtensionsMaintenance('LOADER_INVENTORY_MISMATCH');
  }
  await assertStateRoot(ctx.env.stateDir, command.serverId);
  const bindingGeneration = `gen-${crypto.randomBytes(8).toString('hex')}`;
  const attestedAt = new Date(ctx.now()).toISOString();
  const holdRecord: ExtensionHostRecord = Object.freeze({
    ...record,
    state: 'active',
    recoveryHold: true,
    bindingGeneration,
    attestedAt,
    profile: profileDecision.profile,
    containerId: target.containerId,
    dataBind: layout.dataBind,
    loaderBind: layout.loaderBind,
  });
  await writeHostRecord(ctx, holdRecord);
  const holdResult = await ctx.db.transaction(async (tx) => {
    await setClaimLockBudget(tx);
    await lockLifecycle(tx);
    await lockServerRowForUpdate(tx, command.serverId);
    const server = await readServer(tx, command.serverId);
    const state = await readDbState(tx, command.serverId);
    if (
      server === undefined ||
      server.status !== 'STOPPED' ||
      server.containerId !== target.containerId
    ) {
      return { ok: false as const, refusal: 'TARGET_CHANGED' as const };
    }
    if (state.enrollment === undefined || state.enrollment.enrollmentId !== record.enrollmentId) {
      return { ok: false as const, refusal: 'ENROLLMENT_MISMATCH' as const };
    }
    if (state.activeOperations > 0) {
      return { ok: false as const, refusal: 'OPERATION_ACTIVE' as const };
    }
    const txSlots = await readSlots(tx, command.serverId);
    if (txSlots.length > 24) {
      return { ok: false as const, refusal: 'INSUFFICIENT_RESOURCES' as const };
    }
    const revision = extensionsMaintenanceSetRevision({
      enrollmentId: record.enrollmentId,
      bindingGeneration,
      profile: target.provider,
      items: inventoryItems(txSlots),
    });
    await tx.execute(sql`
      UPDATE server_extension_enrollments
      SET binding_generation = ${bindingGeneration},
          recovery_hold = true,
          updated_at = clock_timestamp()
      WHERE server_id = ${command.serverId}
        AND enrollment_id = ${record.enrollmentId}
    `);
    const updatedSets = await tx.execute<{ serverId: string } & Record<string, unknown>>(sql`
      UPDATE server_extension_sets
      SET revision = ${revision}, updated_at = clock_timestamp()
      WHERE server_id = ${command.serverId}
      RETURNING server_id AS "serverId"
    `);
    if (updatedSets[0] === undefined) {
      return { ok: false as const, refusal: 'ENROLLMENT_MISMATCH' as const };
    }
    await recordResolveAudit(ctx, tx, {
      kind: 'rebaseline',
      phase: 'hold',
      ticket: command.ticket,
      record: holdRecord,
    });
    return { ok: true as const };
  });
  if (!holdResult.ok) return refuseExtensionsMaintenance(holdResult.refusal);
  const releaseResult = await ctx.db.transaction(async (tx) => {
    await setClaimLockBudget(tx);
    await lockLifecycle(tx);
    await lockServerRowForUpdate(tx, command.serverId);
    const enrollment = await readEnrollment(tx, command.serverId);
    if (
      enrollment === undefined ||
      enrollment.enrollmentId !== record.enrollmentId ||
      enrollment.bindingGeneration !== bindingGeneration
    ) {
      return { ok: false as const, refusal: 'ENROLLMENT_MISMATCH' as const };
    }
    await tx.execute(sql`
      UPDATE server_extension_enrollments
      SET recovery_hold = false, updated_at = clock_timestamp()
      WHERE server_id = ${command.serverId}
        AND enrollment_id = ${record.enrollmentId}
        AND binding_generation = ${bindingGeneration}
    `);
    await recordResolveAudit(ctx, tx, {
      kind: 'rebaseline',
      phase: 'release',
      ticket: command.ticket,
      record: holdRecord,
    });
    return { ok: true as const };
  });
  if (!releaseResult.ok) return refuseExtensionsMaintenance(releaseResult.refusal);
  await writeHostRecord(ctx, Object.freeze({ ...holdRecord, recoveryHold: false }));
  return {
    ok: true,
    verb: 'rebaseline',
    serverId: command.serverId,
    enrollmentId: record.enrollmentId,
    state: 'active',
  };
};

// ── retire ──────────────────────────────────────────────────────────────────

const readVerifiedBackup = async (
  executor: Pick<DrizzleDB, 'execute'>,
  input: {
    readonly serverId: string;
    readonly backupId: string;
    readonly attestedAt: string;
  },
): Promise<BackupRow | undefined> => {
  const rows = await executor.execute<BackupRowRecord>(sql`
    SELECT id::text AS "id", status,
           container_id_at_claim AS "containerIdAtClaim",
           started_at::text AS "startedAt",
           finished_at::text AS "finishedAt",
           (started_at IS NOT NULL
             AND finished_at IS NOT NULL
             AND finished_at <= clock_timestamp()
             AND started_at >= ${input.attestedAt}::timestamptz) AS "finalBackup"
    FROM server_backups
    WHERE id = ${input.backupId} AND server_id = ${input.serverId}
    LIMIT 1
  `);
  return rows[0];
};

const backupSatisfiesRetirement = (
  backup: BackupRow | undefined,
  input: { readonly containerId: string },
): boolean =>
  backup !== undefined &&
  backup.status === 'SUCCEEDED' &&
  backup.containerIdAtClaim === input.containerId &&
  backup.finalBackup === true &&
  backup.finishedAt !== null;

const assertPrivateCustodyDir = async (custodyDir: string, expectedUid: number): Promise<void> => {
  let stats: Stats;
  try {
    stats = await fs.lstat(custodyDir);
  } catch {
    return refuseExtensionsMaintenance('ESCROW_INVALID');
  }
  if (
    !stats.isDirectory() ||
    stats.isSymbolicLink() ||
    (stats.mode & 0o077) !== 0 ||
    stats.uid !== expectedUid
  ) {
    return refuseExtensionsMaintenance('ESCROW_INVALID');
  }
};

const assertStateTreeSafe = async (root: string): Promise<boolean> => {
  let count = 0;
  const queue: string[] = [root];
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined) break;
    let names: string[];
    try {
      names = await fs.readdir(current);
    } catch {
      return false;
    }
    for (const name of names) {
      count += 1;
      if (count > EXTENSIONS_MAINTENANCE_MAX_STATE_ENTRIES) return false;
      let stats: Stats;
      try {
        stats = await fs.lstat(path.join(current, name));
      } catch {
        return false;
      }
      if (stats.isSymbolicLink()) return false;
      if (stats.isDirectory()) queue.push(path.join(current, name));
    }
  }
  return true;
};

const fsyncDir = async (dir: string): Promise<void> => {
  const handle: FileHandle = await fs.open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

const escrowStateTree = async (input: {
  readonly stateServerDir: string;
  readonly stateDir: string;
  readonly custodyDir: string;
  readonly serverId: string;
  readonly expectedUid: number;
  readonly evidence: Readonly<Record<string, string>>;
}): Promise<{ readonly moved: boolean; readonly retireId: string }> => {
  await assertPrivateCustodyDir(input.custodyDir, input.expectedUid);
  const exists = await statExtensionsMaintenanceDir(input.stateServerDir);
  if (exists.kind === 'unsafe') return refuseExtensionsMaintenance('STATE_DIR_UNSAFE');
  if (exists.kind === 'ok') {
    const safe = await assertStateTreeSafe(input.stateServerDir);
    if (!safe) return refuseExtensionsMaintenance('STATE_DIR_UNSAFE');
  }
  const retireId = crypto.randomUUID();
  const serverCustodyRoot = path.join(input.custodyDir, input.serverId);
  const destRoot = path.join(serverCustodyRoot, retireId);
  try {
    await fs.mkdir(serverCustodyRoot, { mode: 0o700 });
    await fs.chmod(serverCustodyRoot, 0o700);
  } catch (error) {
    // SAFETY: Node filesystem errors carry an optional string code.
    const code = (error as { code?: string }).code;
    if (code !== 'EEXIST') return refuseExtensionsMaintenance('ESCROW_FAILED');
    const existing = await statExtensionsMaintenanceDir(serverCustodyRoot);
    if (existing.kind !== 'ok') return refuseExtensionsMaintenance('ESCROW_FAILED');
    await fs.chmod(serverCustodyRoot, 0o700).catch(() => undefined);
  }
  try {
    await fs.mkdir(destRoot, { mode: 0o700 });
  } catch {
    return refuseExtensionsMaintenance('ESCROW_FAILED');
  }
  const evidenceBytes = Buffer.from(
    `${JSON.stringify({
      version: 1,
      kind: 'extensions-retire',
      ...input.evidence,
      stateMoved: exists.kind === 'ok',
    })}\n`,
    'utf8',
  );
  try {
    const evidencePath = path.join(destRoot, 'evidence.json');
    const handle = await fs.open(evidencePath, 'wx', 0o600);
    try {
      await handle.writeFile(evidenceBytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.chmod(evidencePath, 0o400);
    await fsyncDir(destRoot);
    if (exists.kind === 'ok') {
      const destination = path.join(destRoot, 'state');
      await fs.rename(input.stateServerDir, destination);
      await fsyncDir(destRoot);
      await fsyncDir(input.stateDir);
    }
  } catch (error) {
    if (error instanceof ExtensionsMaintenanceError) throw error;
    return refuseExtensionsMaintenance('ESCROW_FAILED');
  }
  return { moved: exists.kind === 'ok', retireId };
};

const readRetireAudit = async (
  executor: Pick<DrizzleDB, 'execute'>,
  serverId: string,
): Promise<AuditRow | undefined> => {
  const rows = await executor.execute<AuditRowRecord>(sql`
    SELECT id, outcome, metadata
    FROM audit_log
    WHERE action = 'server.extension.resolve'
      AND metadata->>'kind' = 'retire'
      AND target_id = ${serverId}
    ORDER BY seq DESC
    LIMIT 1
  `);
  return rows[0];
};

const retireEvidenceMatchesRecord = (
  evidence: ExtensionRetireEvidence | null,
  record: ExtensionHostRecord,
): boolean => {
  if (evidence === null) return false;
  return (
    evidence.serverId === record.serverId &&
    evidence.installationId === record.installationId &&
    evidence.enrollmentId === record.enrollmentId &&
    evidence.bindingGeneration === record.bindingGeneration &&
    evidence.containerId === record.containerId &&
    evidence.profile === record.profile.provider
  );
};

const retireTarget = async (
  ctx: ExtensionsMaintenanceContext,
  command: {
    readonly serverId: string;
    readonly ticket: string;
    readonly backupId: string;
    readonly custodyDir: string;
  },
): Promise<ExtensionsMaintenanceTargetResult> => {
  const record = await readTargetHostRecord(ctx, command.serverId);
  if (record === 'absent') return refuseExtensionsMaintenance('NOT_ENROLLED');
  if (record.state === 'retired') return refuseExtensionsMaintenance('TOMBSTONE_PRESENT');
  if (record.state !== 'active' || record.recoveryHold) {
    return refuseExtensionsMaintenance('CUSTODY_MISMATCH');
  }
  const target = await assertStoppedTarget(ctx, command.serverId);
  if (target.provider !== record.profile.provider || target.containerId !== record.containerId) {
    return refuseExtensionsMaintenance('TARGET_CHANGED');
  }
  const dbState = await readDbState(ctx.db, command.serverId);
  if (dbState.enrollment === undefined) return refuseExtensionsMaintenance('ENROLLMENT_MISMATCH');
  if (
    dbState.enrollment.enrollmentId !== record.enrollmentId ||
    dbState.enrollment.profile !== record.profile.provider ||
    dbState.enrollment.bindingGeneration !== record.bindingGeneration ||
    dbState.enrollment.recoveryHold !== record.recoveryHold
  ) {
    return refuseExtensionsMaintenance('ENROLLMENT_MISMATCH');
  }
  if (dbState.activeOperations > 0) return refuseExtensionsMaintenance('OPERATION_ACTIVE');
  const backup = await readVerifiedBackup(ctx.db, {
    serverId: command.serverId,
    backupId: command.backupId,
    attestedAt: record.attestedAt,
  });
  if (!backupSatisfiesRetirement(backup, { containerId: record.containerId })) {
    return refuseExtensionsMaintenance('BACKUP_REQUIRED');
  }
  await assertStoppedContainer(ctx, {
    serverId: command.serverId,
    containerId: record.containerId,
  });
  const layout = await assertLoaderDirectory({
    bindSource: ctx.env.bindSource,
    serverId: command.serverId,
    provider: target.provider,
  });
  await assertEmptyLoaderDir(layout.loaderDir);
  const stateServerDir = await assertStateRoot(ctx.env.stateDir, command.serverId);
  // Preflight the offline custody destination and the retained tree before any
  // host hold is written: an invalid destination is a refusal with no side
  // effect; only an interruption after the hold stays fenced.
  await assertPrivateCustodyDir(command.custodyDir, ctx.expectedUid);
  const statePresent = await statExtensionsMaintenanceDir(stateServerDir);
  if (statePresent.kind === 'unsafe') return refuseExtensionsMaintenance('STATE_DIR_UNSAFE');
  if (statePresent.kind === 'ok' && !(await assertStateTreeSafe(stateServerDir))) {
    return refuseExtensionsMaintenance('STATE_DIR_UNSAFE');
  }
  const attestedAt = new Date(ctx.now()).toISOString();
  const retiringRecord: ExtensionHostRecord = Object.freeze({
    ...record,
    state: 'retiring',
    recoveryHold: true,
    attestedAt,
  });
  // Fsync the host `retiring` hold before moving retained bytes and committing.
  await writeHostRecord(ctx, retiringRecord);
  const escrow = await escrowStateTree({
    stateServerDir,
    stateDir: ctx.env.stateDir,
    custodyDir: command.custodyDir,
    serverId: command.serverId,
    expectedUid: ctx.expectedUid,
    evidence: {
      ticket: command.ticket,
      serverId: record.serverId,
      installationId: record.installationId,
      enrollmentId: record.enrollmentId,
      bindingGeneration: record.bindingGeneration,
      containerId: record.containerId,
      profile: record.profile.provider,
      backupId: command.backupId,
      attestedAt,
    },
  });
  const txResult = await ctx.db.transaction(async (tx) => {
    await setClaimLockBudget(tx);
    await lockLifecycle(tx);
    await lockServerRowForUpdate(tx, command.serverId);
    const server = await readServer(tx, command.serverId);
    if (
      server === undefined ||
      server.status !== 'STOPPED' ||
      server.containerId !== record.containerId
    ) {
      return { ok: false as const, refusal: 'TARGET_CHANGED' as const };
    }
    const operationRows = await tx.execute<OperationStateRowRecord>(sql`
      SELECT id::text AS id, state FROM server_extension_operations
      WHERE server_id = ${command.serverId}
      ORDER BY id
      FOR UPDATE
    `);
    if (operationRows.some((row) => ACTIVE_OPERATION_STATES.some((state) => state === row.state))) {
      return { ok: false as const, refusal: 'OPERATION_ACTIVE' as const };
    }
    const enrollment = await readEnrollment(tx, command.serverId);
    if (
      enrollment === undefined ||
      enrollment.enrollmentId !== record.enrollmentId ||
      enrollment.profile !== record.profile.provider ||
      enrollment.bindingGeneration !== record.bindingGeneration ||
      enrollment.recoveryHold !== record.recoveryHold
    ) {
      return { ok: false as const, refusal: 'ENROLLMENT_MISMATCH' as const };
    }
    await tx.execute(sql`DELETE FROM server_extensions WHERE server_id = ${command.serverId}`);
    await tx.execute(sql`DELETE FROM server_extension_sets WHERE server_id = ${command.serverId}`);
    await tx.execute(
      sql`DELETE FROM server_extension_enrollments WHERE server_id = ${command.serverId}`,
    );
    await recordResolveAudit(ctx, tx, {
      kind: 'retire',
      phase: 'hold',
      ticket: command.ticket,
      record: retiringRecord,
      backupId: command.backupId,
    });
    const residual = await readDbState(tx, command.serverId);
    if (
      residual.enrollment !== undefined ||
      residual.setRevision !== null ||
      residual.itemCount > 0 ||
      residual.activeOperations > 0
    ) {
      return { ok: false as const, refusal: 'READBACK_MISMATCH' as const };
    }
    const auditRow = await readRetireAudit(tx, command.serverId);
    if (
      auditRow === undefined ||
      auditRow.outcome !== 'SUCCESS' ||
      !retireEvidenceMatchesRecord(parseExtensionRetireEvidence(auditRow.metadata), retiringRecord)
    ) {
      return { ok: false as const, refusal: 'READBACK_MISMATCH' as const };
    }
    return { ok: true as const, escrowMoved: escrow.moved };
  });
  if (!txResult.ok) return refuseExtensionsMaintenance(txResult.refusal);
  const readback = await readDbState(ctx.db, command.serverId);
  const readbackAudit = await readRetireAudit(ctx.db, command.serverId);
  if (
    readback.enrollment !== undefined ||
    readback.setRevision !== null ||
    readback.itemCount > 0 ||
    readback.activeOperations > 0 ||
    readbackAudit === undefined ||
    readbackAudit.outcome !== 'SUCCESS' ||
    !retireEvidenceMatchesRecord(
      parseExtensionRetireEvidence(readbackAudit.metadata),
      retiringRecord,
    )
  ) {
    return refuseExtensionsMaintenance('READBACK_MISMATCH');
  }
  return {
    ok: true,
    verb: 'retire',
    serverId: command.serverId,
    enrollmentId: record.enrollmentId,
    state: 'retiring',
  };
};

// ── tombstone ───────────────────────────────────────────────────────────────

const tombstoneTarget = async (
  ctx: ExtensionsMaintenanceContext,
  command: { readonly serverId: string; readonly ticket: string },
): Promise<ExtensionsMaintenanceTargetResult> => {
  const record = await readTargetHostRecord(ctx, command.serverId);
  if (record === 'absent') return refuseExtensionsMaintenance('NOT_ENROLLED');
  if (record.state === 'retired') return refuseExtensionsMaintenance('TOMBSTONE_PRESENT');
  if (record.state !== 'retiring' || !record.recoveryHold) {
    return refuseExtensionsMaintenance('RETIREMENT_REQUIRED');
  }
  const dbState = await readDbState(ctx.db, command.serverId);
  if (
    dbState.enrollment !== undefined ||
    dbState.setRevision !== null ||
    dbState.itemCount > 0 ||
    dbState.activeOperations > 0
  ) {
    return refuseExtensionsMaintenance('RETIREMENT_REQUIRED');
  }
  const auditRow = await readRetireAudit(ctx.db, command.serverId);
  if (
    auditRow === undefined ||
    auditRow.outcome !== 'SUCCESS' ||
    !retireEvidenceMatchesRecord(parseExtensionRetireEvidence(auditRow.metadata), record)
  ) {
    return refuseExtensionsMaintenance('RETIREMENT_REQUIRED');
  }
  const attestedAt = new Date(ctx.now()).toISOString();
  const tombstone: ExtensionHostRecord = Object.freeze({
    ...record,
    state: 'retired',
    recoveryHold: false,
    attestedAt,
  });
  await writeHostRecord(ctx, tombstone);
  await maintenanceAudit(ctx.db).record({
    actor: maintenanceActor,
    action: AUDIT_ACTIONS.serverExtensionResolve,
    targetType: AUDIT_TARGET_TYPES.serverExtensionEnrollment,
    targetId: record.serverId,
    outcome: 'SUCCESS',
    requestId: null,
    metadata: {
      ...extensionsMaintenanceResolveMetadata({
        kind: 'retire',
        phase: 'release',
        ticket: command.ticket,
        record: tombstone,
      }),
      retirementAuditId: auditRow.id,
    },
  });
  return {
    ok: true,
    verb: 'tombstone',
    serverId: command.serverId,
    enrollmentId: record.enrollmentId,
    state: 'retired',
  };
};

// ── durable drain ───────────────────────────────────────────────────────────

const boundedDrainLimit = (limit: number): number => {
  if (!Number.isSafeInteger(limit) || limit < 1) return 1;
  return Math.min(limit, EXTENSIONS_MAINTENANCE_MAX_DRAIN_BATCH);
};

export const selectExtensionsDrainCandidates = async (
  db: Pick<DrizzleDB, 'execute'>,
  limit: number,
): Promise<readonly string[]> => {
  const bounded = boundedDrainLimit(limit);
  const rows = await db.execute<{ id: string } & Record<string, unknown>>(sql`
    SELECT id::text AS id FROM server_extension_operations
    WHERE state = 'ADMITTED'
      AND (incarnation IS NULL OR deadline_at IS NULL OR deadline_at <= clock_timestamp())
    ORDER BY created_at, id
    LIMIT ${bounded}
  `);
  return rows.map((row) => row.id);
};

export const countExtensionsDrainRemaining = async (
  db: Pick<DrizzleDB, 'execute'>,
): Promise<number> => {
  const rows = await db.execute<RowCountRecord>(sql`
    SELECT count(*)::int AS count FROM server_extension_operations
    WHERE state = 'ADMITTED'
      AND (incarnation IS NULL OR deadline_at IS NULL OR deadline_at <= clock_timestamp())
  `);
  return Number(rows[0]?.count ?? 0);
};

/**
 * Durable out-of-process operator drain (design §2.1/§3/§6). One bounded pass:
 * claim and run each pending admitted operation (`ADMITTED`, never claimed or
 * with an expired pre-intent lease, resumed through the bounded `attempts`
 * CAS) through the existing worker/effect state machine, then settle any
 * remaining expired leases through the shared watchdog. Terminal rows and live
 * leases are never selected; `STAGED`/`PUBLISH_INTENT`/`RUNNING` are never
 * re-executed (the watchdog fails an expired pre-intent `STAGED` and fences
 * `PUBLISH_INTENT`/`RUNNING` `AMBIGUOUS`). Every transition keeps its own
 * `7332` fence, CAS and lease; this pass adds no SQL write of its own and
 * reports only bounded codes.
 */
export const runExtensionsDurableDrain = async (
  deps: ExtensionsDrainDependencies,
): Promise<ExtensionsMaintenanceDrainResult> => {
  const bounded = boundedDrainLimit(deps.limit);
  let candidateIds: readonly string[];
  try {
    candidateIds = await selectExtensionsDrainCandidates(deps.db, bounded);
  } catch {
    return refuseExtensionsMaintenance('DATABASE_UNAVAILABLE');
  }
  const results: ExtensionsDrainOperationResult[] = [];
  let succeeded = 0;
  let failed = 0;
  let ambiguous = 0;
  let refused = 0;
  for (const operationId of candidateIds) {
    const outcome = await deps.effect.executeOperation(operationId);
    if (outcome.ok) {
      succeeded += 1;
      results.push({
        operationId,
        ok: true,
        state: 'SUCCEEDED',
        stage: null,
        refusal: null,
      });
      continue;
    }
    if (outcome.state === 'FAILED') failed += 1;
    else if (outcome.state === 'AMBIGUOUS') ambiguous += 1;
    else refused += 1;
    results.push({
      operationId,
      ok: false,
      state: outcome.state,
      stage: outcome.stage,
      refusal: outcome.refusal,
    });
    if (
      outcome.refusal === 'WRITES_DISABLED' ||
      outcome.refusal === 'WORKER_LANE' ||
      outcome.refusal === 'LEASE_ACTIVE' ||
      outcome.refusal === 'HOST_DRAIN'
    ) {
      break;
    }
  }
  const watchdog = await deps.worker.runWatchdog(bounded);
  let remaining: number;
  try {
    remaining = await countExtensionsDrainRemaining(deps.db);
  } catch {
    return refuseExtensionsMaintenance('DATABASE_UNAVAILABLE');
  }
  return {
    ok: true,
    verb: 'drain',
    examined: results.length,
    succeeded,
    failed,
    ambiguous,
    refused,
    remaining,
    watchdog: {
      examined: watchdog.examined,
      failed: watchdog.failed,
      ambiguous: watchdog.ambiguous,
    },
    results,
  };
};

export const runExtensionsMaintenance = async (
  command: Exclude<ExtensionsMaintenanceCommand, ExtensionsMaintenanceDrainCommand>,
  ctx: ExtensionsMaintenanceContext,
): Promise<ExtensionsMaintenanceTargetResult> => {
  assertOperatorIdentity(ctx);
  await assertExtensionsMaintenanceDatabaseRole(ctx.db);
  try {
    if (command.verb === 'enroll') {
      return await enrollTarget(ctx, { serverId: command.serverId, ticket: command.ticket });
    }
    if (command.verb === 'rebaseline') {
      return await rebaselineTarget(ctx, {
        serverId: command.serverId,
        ticket: command.ticket,
      });
    }
    if (command.verb === 'retire') {
      return await retireTarget(ctx, {
        serverId: command.serverId,
        ticket: command.ticket,
        backupId: command.backupId,
        custodyDir: command.custodyDir,
      });
    }
    return await tombstoneTarget(ctx, { serverId: command.serverId, ticket: command.ticket });
  } catch (error) {
    if (error instanceof ExtensionsMaintenanceError) throw error;
    return refuseExtensionsMaintenance('DATABASE_UNAVAILABLE');
  }
};

export const extensionsMaintenanceVerbOf = (
  command: ExtensionsMaintenanceCommand,
): ExtensionsMaintenanceVerb => command.verb;
