/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import {
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
  SYSTEM_EVENT_TYPES,
  userActor,
} from 'src/audit/audit-actions';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { type AuditOutcome, type EventMetadata } from 'src/db/schema';
import {
  type FenceTx,
  hasActiveBackup,
  hasActiveFileOperation,
  hasActiveRestore,
  lockLifecycle,
  lockServerRowForUpdate,
  setClaimLockBudget,
} from 'src/servers/lifecycle-fence';
import {
  RconAdmissionService,
  RconStateUnavailableError,
  RconTargetBusyError,
} from 'src/servers/rcon-admission.service';
import { SystemEventsService } from 'src/system-events/system-events.service';
import {
  EXTENSIONS_BOOT_SNAPSHOT,
  type ExtensionsBootSnapshot,
  resolveExtensionsBootSnapshot,
} from './extensions.config';
import type { ExtensionD8Receipt } from './extensions.d8';
import { ExtensionDomainError } from './extensions.errors';
import { evaluateExtensionDispatchResources } from './extensions.resources';
import {
  type ExtensionAuthorizedCaller,
  type ExtensionMutationContext,
  ExtensionsService,
} from './extensions.service';
import { isCanonicalExtensionUuid } from './extensions-control';
import type { ExtensionD8VerificationRefusal } from './extensions-d8.service';
import { ExtensionsD8Service } from './extensions-d8.service';
import {
  canFailPreEffect,
  dispatchRefusalForCustody,
  dispatchRefusalForResources,
  dispatchRefusalForTransition,
  dispatchRefusalReason,
  type ExtensionDispatchRefusal,
  type ExtensionEffectAuthorization,
  evaluateExtensionOperationLease,
  evaluateWorkerTransition,
  isDispatchEvidenceFresh,
  isEffectAuthorizationFresh,
} from './extensions-dispatch';
import { ExtensionsDrainState } from './extensions-drain';
import { ExtensionsFenceService } from './extensions-fence.service';
import {
  classifyExpiredOperationState,
  EXTENSIONS_MAX_OPERATION_ATTEMPTS,
  EXTENSIONS_WORKER_LEASE_MS,
  type ExtensionOperationReason,
  type ExtensionOperationState,
  extensionWorkerSlotKey,
  isExtensionOperationReason,
  isExtensionPreEffectState,
  isExtensionResumableState,
} from './extensions-operation-state';
import {
  EXTENSION_ACTIONS,
  type ExtensionAction,
  type ExtensionSlotSnapshot,
  type ExtensionTransitionInput,
  evaluateExtensionTransition,
} from './extensions-transitions';

/** Terminal inventory projection written in the same transaction as SUCCEEDED. */
export interface ExtensionEffectProjection {
  readonly slot: ExtensionSlotSnapshot;
  readonly digest: string;
  readonly sizeBytes: number;
  /** Canonical predecessor receipt JSON bound to a retained checkpoint. */
  readonly predecessorReceiptJson: string | null;
}

export type ExtensionEffectCompletion =
  | { readonly ok: true; readonly state: 'SUCCEEDED'; readonly revision: string }
  | {
      readonly ok: false;
      readonly refusal:
        | 'WRITES_DISABLED'
        | 'OPERATION_STALE'
        | 'LEASE_EXPIRED'
        | 'INVALID_TRANSITION'
        | 'TARGET_CHANGED'
        | 'HOST_CUSTODY'
        | 'UNKNOWN';
    };

interface MutableDispatchTransitionInput {
  action: ExtensionTransitionInput['action'];
  serverId: string;
  profile: ExtensionTransitionInput['profile'];
  packageId: string;
  releaseId?: string;
  backupId?: string;
  backupReceiptSha256?: string;
  items: ExtensionTransitionInput['items'];
  approvedReleases: ExtensionTransitionInput['approvedReleases'];
}

/** Bounded watchdog batch per pass (design §4 cleanup ≤100; scan is lighter). */
export const EXTENSIONS_WATCHDOG_BATCH = 32;

const ACTIVE_STATE_LIST = sql`('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING','AMBIGUOUS')`;

export interface ExtensionWorkerLease {
  readonly operationId: string;
  readonly serverId: string;
  readonly actorId: string;
  readonly state: ExtensionOperationState;
  readonly incarnation: string;
  readonly attempts: number;
  readonly expiresAt: string | null;
}

export const EXTENSION_CLAIM_REFUSALS = [
  'WRITES_DISABLED',
  'HOST_DRAIN',
  'OPERATION_STALE',
  'LEASE_ACTIVE',
  'ATTEMPTS_EXHAUSTED',
  'WORKER_LANE',
  'UNKNOWN',
] as const;
export type ExtensionClaimRefusal = (typeof EXTENSION_CLAIM_REFUSALS)[number];

export type ExtensionWorkerClaimResult =
  | { readonly ok: true; readonly lease: ExtensionWorkerLease }
  | { readonly ok: false; readonly refusal: ExtensionClaimRefusal };

export type ExtensionTransitionRefusal =
  | 'WRITES_DISABLED'
  | 'OPERATION_STALE'
  | 'LEASE_EXPIRED'
  | 'INVALID_TRANSITION'
  | 'HOST_CUSTODY'
  | 'TARGET_CHANGED'
  | 'TARGET_BUSY'
  | 'CATALOG_STALE'
  | 'UNKNOWN';

export type ExtensionTransitionOutcome =
  | {
      readonly ok: true;
      readonly operationId: string;
      readonly from: ExtensionOperationState;
      readonly to: ExtensionOperationState;
      readonly attempts: number;
      /** Lease with the expected state advanced, for the next CAS step. */
      readonly nextLease: ExtensionWorkerLease;
    }
  | { readonly ok: false; readonly refusal: ExtensionTransitionRefusal };

export interface ExtensionDispatchEvidence {
  readonly operationId: string;
  readonly serverId: string;
  readonly state: ExtensionOperationState;
  readonly catalogSha256: string;
  readonly inventoryRevision: string;
  readonly checkedAtMs: number;
  /** Monotonic read start (`performance.now()`), authoritative for the 250 ms window. */
  readonly checkedAtMonotonicMs: number;
  readonly attempts: number;
  readonly incarnation: string;
  readonly receiptSha256: string | null;
}

export type ExtensionDispatchAuthorization = ExtensionDispatchEvidence;

/** Pre-Docker effect-boundary decision (authorization freshness + session). */
export type ExtensionEffectBoundaryResult =
  | { readonly ok: true; readonly authorization: ExtensionEffectAuthorization }
  | { readonly ok: false; readonly refusal: ExtensionDispatchRefusal };

/** Expected catalog/inventory coordinates for a live boundary check. */
export interface ExtensionLiveBoundaryExpectation {
  readonly catalogSha256: string;
  readonly inventoryRevision: string;
}

export type ExtensionDispatchRecheck =
  | {
      readonly ok: true;
      readonly evidence: ExtensionDispatchEvidence;
    }
  | { readonly ok: false; readonly refusal: ExtensionDispatchRefusal };

export interface ExtensionRefusalSettlement {
  /** Null when the dispatch recheck passed and nothing was settled. */
  readonly refusal: ExtensionDispatchRefusal | null;
  readonly settled: boolean;
  readonly state: 'FAILED' | null;
  readonly reason: ExtensionOperationReason | null;
}

export interface ExtensionWatchdogResult {
  readonly examined: number;
  readonly failed: number;
  readonly ambiguous: number;
}

export type ExtensionAdvanceTarget = 'STAGED' | 'PUBLISH_INTENT' | 'RUNNING' | 'SUCCEEDED';

interface OperationRow {
  readonly id: string;
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly actorId: string;
  readonly action: string;
  readonly packageId: string | null;
  readonly releaseId: string | null;
  readonly backupId: string | null;
  readonly state: ExtensionOperationState;
  readonly attempts: number;
  readonly incarnation: string | null;
  readonly live: boolean;
  readonly accessLive: boolean;
  readonly deadlineWithinAccess: boolean;
  readonly deadlineAt: Date | string | null;
  readonly requestId: string | null;
  readonly refreshRowId: string | null;
  readonly d8ReceiptSha256: string | null;
  readonly catalogRevision: string | null;
  readonly targetContainerId: string | null;
  readonly workerSlotKey: string | null;
}

type OperationRowRecord = OperationRow & Record<string, unknown>;

const toIso = (value: Date | string | null): string | null => {
  if (value === null) return null;
  if (value instanceof Date) return value.toISOString();
  return value;
};

/**
 * Gate B worker state machine and dispatch boundary (flag-off, service level).
 *
 * Every transition runs in a short transaction holding the lifecycle fence
 * order `pg_advisory_xact_lock(7332) -> server row FOR UPDATE -> operation row
 * FOR UPDATE`, and persists the row with a strict CAS
 * (`WHERE id = $1 AND state = $expected AND attempts = $attempts AND
 * incarnation = $incarnation RETURNING`). No filesystem, helper or Docker I/O
 * runs inside or across these transactions. Each committed transition writes
 * the `server.extension.result` audit row and the
 * `server.extension.operation.changed` system event in the same transaction.
 * Terminal states are never matched by any update and therefore immutable.
 */
@Injectable()
export class ExtensionsWorkerService {
  private readonly logger = new Logger(ExtensionsWorkerService.name);
  private readonly boot: ExtensionsBootSnapshot;

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    configService: ConfigService,
    private readonly extensions: ExtensionsService,
    private readonly fence: ExtensionsFenceService,
    private readonly drain: ExtensionsDrainState,
    private readonly audit: AuditService,
    private readonly events: SystemEventsService,
    @Optional()
    @Inject(EXTENSIONS_BOOT_SNAPSHOT)
    boot?: ExtensionsBootSnapshot,
    @Optional()
    private readonly admission?: RconAdmissionService,
    @Optional()
    private readonly d8?: ExtensionsD8Service,
  ) {
    this.boot = boot ?? resolveExtensionsBootSnapshot(configService);
  }

  private operationSelect(operationId: string, lock: boolean) {
    return sql`
      SELECT id::text AS "id", server_id AS "serverId",
             enrollment_id::text AS "enrollmentId", actor_id AS "actorId",
             action, package_id::text AS "packageId", release_id::text AS "releaseId",
             backup_id::text AS "backupId", state, attempts, incarnation,
             (deadline_at IS NOT NULL AND deadline_at > clock_timestamp()) AS "live",
             (access_expires_at IS NOT NULL AND access_expires_at > clock_timestamp())
               AS "accessLive",
             (deadline_at IS NOT NULL AND access_expires_at IS NOT NULL
               AND deadline_at <= access_expires_at) AS "deadlineWithinAccess",
             deadline_at AS "deadlineAt", request_id AS "requestId",
             refresh_row_id AS "refreshRowId",
             d8_receipt_sha256 AS "d8ReceiptSha256",
             catalog_revision AS "catalogRevision",
             target_container_id AS "targetContainerId",
             worker_slot_key AS "workerSlotKey"
      FROM server_extension_operations
      WHERE id = ${operationId}
      ${lock ? sql`FOR UPDATE` : sql``}
    `;
  }

  private async lockOperation(tx: FenceTx, operationId: string): Promise<OperationRow | undefined> {
    const rows = await tx.execute<OperationRowRecord>(this.operationSelect(operationId, true));
    return rows[0];
  }

  private async serverIdFor(tx: FenceTx, operationId: string): Promise<string | undefined> {
    const rows = await tx.execute<{ serverId: string }>(sql`
      SELECT server_id AS "serverId"
      FROM server_extension_operations
      WHERE id = ${operationId}
    `);
    return rows[0]?.serverId;
  }

  private async activeWorkerCount(
    executor: Pick<DrizzleDB, 'execute'>,
    workerSlotKey: string | null,
    excludeOperationId: string,
  ): Promise<number> {
    if (workerSlotKey === null) return 0;
    const rows = await executor.execute<{ count: number }>(sql`
      SELECT count(*)::int AS count
      FROM server_extension_operations
      WHERE worker_slot_key = ${workerSlotKey}
        AND id <> ${excludeOperationId}
        AND state IN ${ACTIVE_STATE_LIST}
    `);
    return Number(rows[0]?.count ?? 0);
  }

  /**
   * Claims one bounded attempt for an operation. A new attempt may resume only
   * an `ADMITTED` operation (no durable stage or intent yet) once the prior
   * lease is expired or absent; attempts increment bounded. `STAGED` and later
   * states are refused `OPERATION_STALE`: a `STAGED` row belongs to the lease
   * that staged it and an expired one is failed by the watchdog. A live lease
   * (another incarnation with an unexpired deadline) refuses LEASE_ACTIVE, and
   * drained hosts refuse HOST_DRAIN. Claiming is lease bookkeeping, not a state
   * transition, so it writes no audit/event.
   */
  async claim(operationId: string): Promise<ExtensionWorkerClaimResult> {
    if (!this.boot.writesEnabled) return { ok: false, refusal: 'WRITES_DISABLED' };
    if (this.drain.isDrained()) return { ok: false, refusal: 'HOST_DRAIN' };
    if (!isCanonicalExtensionUuid(operationId)) return { ok: false, refusal: 'OPERATION_STALE' };
    try {
      return await this.db.transaction(async (tx) => {
        await setClaimLockBudget(tx);
        await lockLifecycle(tx);
        const serverId = await this.serverIdFor(tx, operationId);
        if (serverId === undefined)
          return { ok: false as const, refusal: 'OPERATION_STALE' as const };
        await lockServerRowForUpdate(tx, serverId);
        const row = await this.lockOperation(tx, operationId);
        if (row === undefined) return { ok: false as const, refusal: 'OPERATION_STALE' as const };
        if (!isExtensionResumableState(row.state)) {
          return { ok: false as const, refusal: 'OPERATION_STALE' as const };
        }
        if (row.attempts >= EXTENSIONS_MAX_OPERATION_ATTEMPTS) {
          return { ok: false as const, refusal: 'ATTEMPTS_EXHAUSTED' as const };
        }
        if (row.incarnation !== null && row.live) {
          return { ok: false as const, refusal: 'LEASE_ACTIVE' as const };
        }
        const lane = await this.activeWorkerCount(tx, row.workerSlotKey, row.id);
        if (lane > 0) return { ok: false as const, refusal: 'WORKER_LANE' as const };
        const incarnation = crypto.randomBytes(32).toString('hex');
        const updated = await tx.execute<{
          attempts: number;
          deadlineAt: Date | string | null;
        }>(sql`
          UPDATE server_extension_operations
          SET incarnation = ${incarnation},
              attempts = attempts + 1,
              deadline_at = clock_timestamp() + (${EXTENSIONS_WORKER_LEASE_MS} * interval '1 millisecond'),
              updated_at = clock_timestamp()
          WHERE id = ${operationId}
            AND state = ${row.state}
            AND attempts = ${row.attempts}
          RETURNING attempts, deadline_at AS "deadlineAt"
        `);
        const applied = updated[0];
        if (applied === undefined)
          return { ok: false as const, refusal: 'OPERATION_STALE' as const };
        return {
          ok: true as const,
          lease: {
            operationId: row.id,
            serverId: row.serverId,
            actorId: row.actorId,
            state: row.state,
            incarnation,
            attempts: Number(applied.attempts),
            expiresAt: toIso(applied.deadlineAt),
          },
        };
      });
    } catch {
      this.logger.warn('Extension operation claim failed on database access');
      return { ok: false, refusal: 'UNKNOWN' };
    }
  }

  /**
   * Workers a pre-effect progression step (or terminal completion) with the
   * strict CAS. `STAGED`, `PUBLISH_INTENT` and `RUNNING` require the in-tx
   * target preconditions (server stopped, same container, matching enrollment
   * without hold, no active backup/restore/file operation); `SUCCEEDED` is the
   * short postcondition settlement. Catalog/approval freshness is the dispatch
   * recheck boundary, not this transition.
   */
  async advance(
    lease: ExtensionWorkerLease,
    to: ExtensionAdvanceTarget,
    authorization?: ExtensionDispatchAuthorization,
  ): Promise<ExtensionTransitionOutcome> {
    if (!this.boot.writesEnabled) return { ok: false, refusal: 'WRITES_DISABLED' };
    if (!isCanonicalExtensionUuid(lease.operationId)) {
      return { ok: false, refusal: 'OPERATION_STALE' };
    }
    if (
      !isExtensionResumableState(lease.state) &&
      lease.state !== 'STAGED' &&
      lease.state !== 'PUBLISH_INTENT' &&
      lease.state !== 'RUNNING'
    ) {
      return { ok: false, refusal: 'INVALID_TRANSITION' };
    }
    if (to === 'RUNNING') {
      const check = this.checkDispatchAuthorization(lease, authorization, Date.now());
      if (check !== null) return { ok: false, refusal: check };
    }
    try {
      return await this.db.transaction(async (tx) => {
        await setClaimLockBudget(tx);
        await lockLifecycle(tx);
        await lockServerRowForUpdate(tx, lease.serverId);
        const row = await this.lockOperation(tx, lease.operationId);
        if (row === undefined || row.serverId !== lease.serverId) {
          return { ok: false as const, refusal: 'OPERATION_STALE' as const };
        }
        const ownership = evaluateExtensionOperationLease(lease, row);
        if (!ownership.ok) return { ok: false as const, refusal: ownership.refusal };
        const transition = evaluateWorkerTransition(row.state, to);
        if (!transition.ok) return { ok: false as const, refusal: transition.refusal };
        if (to === 'RUNNING') {
          // The effect-capable boundary re-checks the dispatch evidence after
          // the locks are held: evidence older than 250 ms refuses without any
          // effect or state write.
          const check = this.checkDispatchAuthorization(lease, authorization, Date.now());
          if (check !== null) return { ok: false as const, refusal: check };
        }
        if (to !== 'SUCCEEDED') {
          const gate = await this.assertTargetAdvanceableInTx(tx, row);
          if (gate !== null) return { ok: false as const, refusal: gate };
        }
        const finishedAt = to === 'SUCCEEDED' ? sql`clock_timestamp()` : sql`finished_at`;
        const updated = await tx.execute<{ state: ExtensionOperationState }>(sql`
          UPDATE server_extension_operations
          SET state = ${to},
              reason = NULL,
              finished_at = ${finishedAt},
              updated_at = clock_timestamp()
          WHERE id = ${row.id}
            AND state = ${lease.state}
            AND attempts = ${lease.attempts}
            AND incarnation = ${lease.incarnation}
          RETURNING state
        `);
        if (updated[0] === undefined) {
          return { ok: false as const, refusal: 'OPERATION_STALE' as const };
        }
        await this.recordTransition(tx, row, row.state, to, null);
        return {
          ok: true as const,
          operationId: row.id,
          from: row.state,
          to,
          attempts: row.attempts,
          nextLease: { ...lease, state: to },
        };
      });
    } catch {
      this.logger.warn('Extension operation advance failed on database access');
      return { ok: false, refusal: 'UNKNOWN' };
    }
  }

  /**
   * Records a proved pre-effect refusal as terminal FAILED with a stable
   * reason code, audit and system event in one short committed transaction.
   * The refusal is returned from the transaction (never thrown), so the audit
   * and status are never rolled back. Only a live lease may settle; a terminal
   * row is never updated again, and AMBIGUOUS is never set here.
   */
  async failPreEffect(
    lease: ExtensionWorkerLease,
    reason: ExtensionOperationReason,
  ): Promise<ExtensionTransitionOutcome> {
    if (!this.boot.writesEnabled) return { ok: false, refusal: 'WRITES_DISABLED' };
    if (!isExtensionOperationReason(reason)) return { ok: false, refusal: 'INVALID_TRANSITION' };
    if (!isExtensionPreEffectState(lease.state)) {
      return { ok: false, refusal: 'INVALID_TRANSITION' };
    }
    if (!isCanonicalExtensionUuid(lease.operationId)) {
      return { ok: false, refusal: 'OPERATION_STALE' };
    }
    try {
      return await this.db.transaction(async (tx) => {
        await setClaimLockBudget(tx);
        await lockLifecycle(tx);
        await lockServerRowForUpdate(tx, lease.serverId);
        const row = await this.lockOperation(tx, lease.operationId);
        if (row === undefined || row.serverId !== lease.serverId) {
          return { ok: false as const, refusal: 'OPERATION_STALE' as const };
        }
        const ownership = evaluateExtensionOperationLease(lease, row);
        if (!ownership.ok) return { ok: false as const, refusal: ownership.refusal };
        if (!canFailPreEffect(row.state)) {
          return { ok: false as const, refusal: 'INVALID_TRANSITION' as const };
        }
        const updated = await tx.execute<{ state: ExtensionOperationState }>(sql`
          UPDATE server_extension_operations
          SET state = 'FAILED',
              reason = ${reason},
              finished_at = clock_timestamp(),
              updated_at = clock_timestamp()
          WHERE id = ${row.id}
            AND state = ${lease.state}
            AND attempts = ${lease.attempts}
            AND incarnation = ${lease.incarnation}
          RETURNING state
        `);
        if (updated[0] === undefined) {
          return { ok: false as const, refusal: 'OPERATION_STALE' as const };
        }
        await this.recordTransition(tx, row, row.state, 'FAILED', reason);
        return {
          ok: true as const,
          operationId: row.id,
          from: row.state,
          to: 'FAILED',
          attempts: row.attempts,
          nextLease: { ...lease, state: 'FAILED' },
        };
      });
    } catch {
      this.logger.warn('Extension operation failure recording failed on database access');
      return { ok: false, refusal: 'UNKNOWN' };
    }
  }

  /**
   * Terminal SUCCEEDED settlement with the inventory projection in ONE short
   * transaction (design §3 commit): fence order `7332 -> server row -> set row
   * -> operation row`, strict CAS on `RUNNING + attempts + incarnation`, then
   * the slot projection and set revision bump, then the coarse audit row and
   * system event. A lost lease or watchdog AMBIGUOUS therefore never gets
   * overwritten and no partial projection is ever committed; a database error
   * after the CAS rolls the whole settlement back.
   */
  async completeEffect(
    lease: ExtensionWorkerLease,
    projection: ExtensionEffectProjection,
  ): Promise<ExtensionEffectCompletion> {
    if (!this.boot.writesEnabled) return { ok: false, refusal: 'WRITES_DISABLED' };
    if (!isCanonicalExtensionUuid(lease.operationId)) {
      return { ok: false, refusal: 'OPERATION_STALE' };
    }
    if (lease.state !== 'RUNNING') return { ok: false, refusal: 'INVALID_TRANSITION' };
    if (
      !isCanonicalExtensionUuid(projection.slot.packageId) ||
      !isCanonicalExtensionUuid(projection.slot.releaseId)
    ) {
      return { ok: false, refusal: 'INVALID_TRANSITION' };
    }
    try {
      return await this.db.transaction(async (tx) => {
        await setClaimLockBudget(tx);
        await lockLifecycle(tx);
        await lockServerRowForUpdate(tx, lease.serverId);
        const row = await this.lockOperation(tx, lease.operationId);
        if (row === undefined || row.serverId !== lease.serverId) {
          return { ok: false as const, refusal: 'OPERATION_STALE' as const };
        }
        const ownership = evaluateExtensionOperationLease(lease, row);
        if (!ownership.ok) return { ok: false as const, refusal: ownership.refusal };
        const transition = evaluateWorkerTransition(row.state, 'SUCCEEDED');
        if (!transition.ok) return { ok: false as const, refusal: transition.refusal };
        if (row.packageId === null || row.packageId !== projection.slot.packageId) {
          return { ok: false as const, refusal: 'TARGET_CHANGED' as const };
        }
        const setRows = await tx.execute<{ revision: string }>(sql`
          SELECT revision FROM server_extension_sets
          WHERE server_id = ${row.serverId} FOR UPDATE
        `);
        const currentRevision = setRows[0]?.revision;
        if (currentRevision === undefined) {
          return { ok: false as const, refusal: 'TARGET_CHANGED' as const };
        }
        const nextRevision = crypto
          .createHash('sha256')
          .update(
            [
              'minepanel.extension-set.v1',
              currentRevision,
              projection.slot.packageId,
              projection.slot.releaseId,
              projection.slot.state,
              row.id,
              String(row.attempts),
            ].join('\n'),
            'utf8',
          )
          .digest('hex');
        const updated = await tx.execute<{ id: string }>(sql`
          UPDATE server_extension_operations
          SET state = 'SUCCEEDED',
              reason = NULL,
              finished_at = clock_timestamp(),
              updated_at = clock_timestamp()
          WHERE id = ${row.id}
            AND state = ${lease.state}
            AND attempts = ${lease.attempts}
            AND incarnation = ${lease.incarnation}
          RETURNING id::text AS id
        `);
        if (updated[0] === undefined) {
          return { ok: false as const, refusal: 'OPERATION_STALE' as const };
        }
        const liveLeaf = `mp-${projection.slot.packageId}.jar`;
        const predecessor =
          projection.slot.predecessorReleaseId === null
            ? null
            : {
                releaseId: projection.slot.predecessorReleaseId,
                enabled: projection.slot.predecessorEnabled,
                backupId: projection.slot.predecessorBackupId,
                receiptSha256: projection.slot.predecessorReceiptSha256,
                receipt: projection.predecessorReceiptJson,
              };
        await tx.execute(sql`
          INSERT INTO server_extensions (
            server_id, package_id, release_id, digest, size_bytes, state, live_leaf,
            predecessor_release_id, predecessor_enabled, predecessor_backup_id,
            predecessor_receipt_sha256, predecessor_receipt, protected_until_boot,
            last_operation_id, updated_at
          ) VALUES (
            ${row.serverId}, ${projection.slot.packageId}, ${projection.slot.releaseId},
            ${projection.digest}, ${projection.sizeBytes}, ${projection.slot.state}, ${liveLeaf},
            ${predecessor?.releaseId ?? null}, ${predecessor?.enabled ?? null},
            ${predecessor?.backupId ?? null}, ${predecessor?.receiptSha256 ?? null},
            ${predecessor?.receipt ?? null}::text::jsonb,
            ${projection.slot.protectedUntilBoot === true}, ${row.id}, clock_timestamp()
          )
          ON CONFLICT (server_id, package_id) DO UPDATE SET
            release_id = EXCLUDED.release_id,
            digest = EXCLUDED.digest,
            size_bytes = EXCLUDED.size_bytes,
            state = EXCLUDED.state,
            live_leaf = EXCLUDED.live_leaf,
            predecessor_release_id = EXCLUDED.predecessor_release_id,
            predecessor_enabled = EXCLUDED.predecessor_enabled,
            predecessor_backup_id = EXCLUDED.predecessor_backup_id,
            predecessor_receipt_sha256 = EXCLUDED.predecessor_receipt_sha256,
            predecessor_receipt = CASE
              WHEN EXCLUDED.predecessor_receipt IS NOT NULL THEN EXCLUDED.predecessor_receipt
              WHEN server_extensions.predecessor_release_id IS NOT DISTINCT FROM EXCLUDED.predecessor_release_id
                AND server_extensions.predecessor_backup_id IS NOT DISTINCT FROM EXCLUDED.predecessor_backup_id
                AND server_extensions.predecessor_receipt_sha256 IS NOT DISTINCT FROM EXCLUDED.predecessor_receipt_sha256
              THEN server_extensions.predecessor_receipt
              ELSE EXCLUDED.predecessor_receipt
            END,
            protected_until_boot = EXCLUDED.protected_until_boot,
            last_operation_id = EXCLUDED.last_operation_id,
            updated_at = clock_timestamp()
        `);
        await tx.execute(sql`
          UPDATE server_extension_sets
          SET revision = ${nextRevision},
              last_finalized_at = clock_timestamp(),
              updated_at = clock_timestamp()
          WHERE server_id = ${row.serverId}
        `);
        await this.recordTransition(tx, row, row.state, 'SUCCEEDED', null);
        return { ok: true as const, state: 'SUCCEEDED' as const, revision: nextRevision };
      });
    } catch {
      this.logger.warn('Extension effect completion failed on database access');
      return { ok: false, refusal: 'UNKNOWN' };
    }
  }

  /**
   * Records a proved no-change effect refusal from `PUBLISH_INTENT`/`RUNNING`
   * as terminal FAILED with the stable typed reason. Only a live lease may
   * settle; terminal rows are never matched again.
   */
  async refuseEffect(
    lease: ExtensionWorkerLease,
    reason: ExtensionOperationReason,
  ): Promise<ExtensionTransitionOutcome> {
    if (!this.boot.writesEnabled) return { ok: false, refusal: 'WRITES_DISABLED' };
    if (!isExtensionOperationReason(reason)) return { ok: false, refusal: 'INVALID_TRANSITION' };
    if (lease.state !== 'RUNNING' && lease.state !== 'PUBLISH_INTENT') {
      return { ok: false, refusal: 'INVALID_TRANSITION' };
    }
    if (!isCanonicalExtensionUuid(lease.operationId)) {
      return { ok: false, refusal: 'OPERATION_STALE' };
    }
    try {
      return await this.db.transaction(async (tx) => {
        await setClaimLockBudget(tx);
        await lockLifecycle(tx);
        await lockServerRowForUpdate(tx, lease.serverId);
        const row = await this.lockOperation(tx, lease.operationId);
        if (row === undefined || row.serverId !== lease.serverId) {
          return { ok: false as const, refusal: 'OPERATION_STALE' as const };
        }
        const ownership = evaluateExtensionOperationLease(lease, row);
        if (!ownership.ok) return { ok: false as const, refusal: ownership.refusal };
        const transition = evaluateWorkerTransition(row.state, 'FAILED');
        if (!transition.ok) return { ok: false as const, refusal: transition.refusal };
        const updated = await tx.execute<{ state: ExtensionOperationState }>(sql`
          UPDATE server_extension_operations
          SET state = 'FAILED',
              reason = ${reason},
              finished_at = clock_timestamp(),
              updated_at = clock_timestamp()
          WHERE id = ${row.id}
            AND state = ${lease.state}
            AND attempts = ${lease.attempts}
            AND incarnation = ${lease.incarnation}
          RETURNING state
        `);
        if (updated[0] === undefined) {
          return { ok: false as const, refusal: 'OPERATION_STALE' as const };
        }
        await this.recordTransition(tx, row, row.state, 'FAILED', reason);
        return {
          ok: true as const,
          operationId: row.id,
          from: row.state,
          to: 'FAILED',
          attempts: row.attempts,
          nextLease: { ...lease, state: 'FAILED' },
        };
      });
    } catch {
      this.logger.warn('Extension effect refusal recording failed on database access');
      return { ok: false, refusal: 'UNKNOWN' };
    }
  }

  /**
   * Fences an uncertain post-intent outcome (helper timeout, lost reply,
   * failed post-effect verification) as `AMBIGUOUS` with a typed reason. No
   * projection, no finished_at, no automatic compensation: only an audited
   * operator disposition resolves it. Watchdog expiry remains the fallback.
   */
  async fenceAmbiguous(
    lease: ExtensionWorkerLease,
    reason: ExtensionOperationReason,
  ): Promise<ExtensionTransitionOutcome> {
    if (!this.boot.writesEnabled) return { ok: false, refusal: 'WRITES_DISABLED' };
    if (!isExtensionOperationReason(reason)) return { ok: false, refusal: 'INVALID_TRANSITION' };
    if (lease.state !== 'RUNNING' && lease.state !== 'PUBLISH_INTENT') {
      return { ok: false, refusal: 'INVALID_TRANSITION' };
    }
    if (!isCanonicalExtensionUuid(lease.operationId)) {
      return { ok: false, refusal: 'OPERATION_STALE' };
    }
    try {
      return await this.db.transaction(async (tx) => {
        await setClaimLockBudget(tx);
        await lockLifecycle(tx);
        await lockServerRowForUpdate(tx, lease.serverId);
        const row = await this.lockOperation(tx, lease.operationId);
        if (row === undefined || row.serverId !== lease.serverId) {
          return { ok: false as const, refusal: 'OPERATION_STALE' as const };
        }
        const ownership = evaluateExtensionOperationLease(lease, row);
        if (!ownership.ok) return { ok: false as const, refusal: ownership.refusal };
        const transition = evaluateWorkerTransition(row.state, 'AMBIGUOUS');
        if (!transition.ok) return { ok: false as const, refusal: transition.refusal };
        const updated = await tx.execute<{ state: ExtensionOperationState }>(sql`
          UPDATE server_extension_operations
          SET state = 'AMBIGUOUS',
              reason = ${reason},
              updated_at = clock_timestamp()
          WHERE id = ${row.id}
            AND state = ${lease.state}
            AND attempts = ${lease.attempts}
            AND incarnation = ${lease.incarnation}
          RETURNING state
        `);
        if (updated[0] === undefined) {
          return { ok: false as const, refusal: 'OPERATION_STALE' as const };
        }
        await this.recordTransition(tx, row, row.state, 'AMBIGUOUS', reason);
        return {
          ok: true as const,
          operationId: row.id,
          from: row.state,
          to: 'AMBIGUOUS',
          attempts: row.attempts,
          nextLease: { ...lease, state: 'AMBIGUOUS' },
        };
      });
    } catch {
      this.logger.warn('Extension effect fence failed on database access');
      return { ok: false, refusal: 'UNKNOWN' };
    }
  }

  /**
   * Dispatch-time pre-effect recheck boundary (design §2.1/§3). Re-reads
   * DB-fresh plus the host custody record: boot flag snapshot, drain, live
   * lease/attempt, ADMIN/visibility authority, catalog revision and exact
   * release approval (via the shared resolver and transition evaluator),
   * enrollment/custody hold, target server stopped state and container
   * identity, active slot ownership and host + worker lane counters through
   * the Gate A resource seam. For update/remove/rollback it also runs the
   * dispatch-time D-8 evidence + narrow pair-dirfd verification (outside any
   * SQL lock), persists the verified receipt bound to the operation under the
   * same-server reservation, and re-reads the final policy/approval snapshot
   * right before returning so the 250 ms freshness rule is enforced at this
   * real check boundary (and again at the effect-capable `RUNNING` transition).
   */
  async recheckDispatch(lease: ExtensionWorkerLease): Promise<ExtensionDispatchRecheck> {
    if (!this.boot.writesEnabled) return { ok: false, refusal: 'WRITES_DISABLED' };
    if (!isCanonicalExtensionUuid(lease.operationId)) {
      return { ok: false, refusal: 'OPERATION_STALE' };
    }
    if (this.drain.isDrained()) return { ok: false, refusal: 'HOST_DRAIN' };
    let row: OperationRow | undefined;
    try {
      const rows = await this.db.execute<OperationRowRecord>(
        this.operationSelect(lease.operationId, false),
      );
      row = rows[0];
    } catch {
      this.logger.warn('Extension dispatch recheck could not read operation state');
      return { ok: false, refusal: 'CATALOG_UNAVAILABLE' };
    }
    if (row === undefined) return { ok: false, refusal: 'OPERATION_STALE' };
    if (
      row.state !== lease.state ||
      row.attempts !== lease.attempts ||
      row.incarnation !== lease.incarnation
    ) {
      return { ok: false, refusal: 'OPERATION_STALE' };
    }
    if (!row.live) return { ok: false, refusal: 'LEASE_EXPIRED' };
    if (!isExtensionPreEffectState(row.state) && row.state !== 'RUNNING') {
      return { ok: false, refusal: 'OPERATION_STALE' };
    }
    if (!row.accessLive || !row.deadlineWithinAccess) {
      return { ok: false, refusal: 'AUTHORITY_LOST' };
    }

    const custody = await this.fence.custody(row.serverId);
    const custodyRefusal = dispatchRefusalForCustody(custody);
    if (custodyRefusal !== null) return { ok: false, refusal: custodyRefusal };
    if (custody.kind !== 'enrolled') return { ok: false, refusal: 'HOST_CUSTODY' };
    const record = custody.record;
    if (
      record.serverId !== row.serverId ||
      record.enrollmentId !== row.enrollmentId ||
      record.containerId !== row.targetContainerId ||
      extensionWorkerSlotKey(record.installationId) !== row.workerSlotKey
    ) {
      return { ok: false, refusal: 'HOST_CUSTODY' };
    }

    let serverRow: { status: string; containerId: string | null } | undefined;
    let enrollmentRow: { enrollmentId: string; recoveryHold: boolean } | undefined;
    let otherActive: { present: number }[];
    let counters: { enrolledServers: number; activeWorkers: number } | undefined;
    let refreshLive: { live: number } | undefined;
    try {
      // Live refresh-row recheck (design §3/§5): the exact refresh session row
      // the admission was verified against must still exist, belong to the
      // actor and be unexpired. No raw credential is stored or read.
      if (row.refreshRowId === null) return { ok: false, refusal: 'AUTHORITY_LOST' };
      const refreshRows = await this.db.execute<{ live: number }>(sql`
        SELECT 1 AS live FROM refresh_tokens
        WHERE id = ${row.refreshRowId}
          AND user_id = ${row.actorId}
          AND expires_at > now()
          AND expires_at >= ${toIso(row.deadlineAt)}::timestamptz
        LIMIT 1
      `);
      refreshLive = refreshRows[0];
      const serverRows = await this.db.execute<{ status: string; containerId: string | null }>(sql`
        SELECT status, container_id AS "containerId" FROM servers WHERE id = ${row.serverId}
      `);
      serverRow = serverRows[0];
      const enrollmentRows = await this.db.execute<{
        enrollmentId: string;
        recoveryHold: boolean;
      }>(sql`
        SELECT enrollment_id::text AS "enrollmentId", recovery_hold AS "recoveryHold"
        FROM server_extension_enrollments WHERE server_id = ${row.serverId}
      `);
      enrollmentRow = enrollmentRows[0];
      otherActive = await this.db.execute<{ present: number }>(sql`
        SELECT 1 AS present FROM server_extension_operations
        WHERE server_id = ${row.serverId}
          AND id <> ${row.id}
          AND state IN ${ACTIVE_STATE_LIST}
        LIMIT 1
      `);
      const counterRows = await this.db.execute<{
        enrolledServers: number;
        activeWorkers: number;
      }>(sql`
        SELECT
          (SELECT count(*)::int FROM server_extension_enrollments) AS "enrolledServers",
          (SELECT count(*)::int FROM server_extension_operations
           WHERE worker_slot_key = ${row.workerSlotKey}
             AND id <> ${row.id}
             AND state IN ${ACTIVE_STATE_LIST}) AS "activeWorkers"
      `);
      counters = counterRows[0];
    } catch {
      this.logger.warn('Extension dispatch recheck could not read target state');
      return { ok: false, refusal: 'CATALOG_UNAVAILABLE' };
    }
    if (serverRow === undefined || serverRow.containerId !== row.targetContainerId) {
      return { ok: false, refusal: 'TARGET_CHANGED' };
    }
    if (refreshLive === undefined) return { ok: false, refusal: 'AUTHORITY_LOST' };
    if (serverRow.status !== 'STOPPED') return { ok: false, refusal: 'TARGET_BUSY' };
    if (
      enrollmentRow === undefined ||
      enrollmentRow.enrollmentId !== row.enrollmentId ||
      enrollmentRow.recoveryHold
    ) {
      return { ok: false, refusal: 'HOST_CUSTODY' };
    }
    if (otherActive.length > 0) return { ok: false, refusal: 'TARGET_BUSY' };

    let caller: ExtensionAuthorizedCaller;
    try {
      caller = await this.extensions.authorizeAdminCaller(row.serverId, row.actorId);
    } catch (error) {
      return { ok: false, refusal: this.authorityRefusal(error) };
    }
    if (caller.status !== 'STOPPED') return { ok: false, refusal: 'TARGET_BUSY' };
    if (caller.containerId !== row.targetContainerId) {
      return { ok: false, refusal: 'TARGET_CHANGED' };
    }
    let context: ExtensionMutationContext;
    try {
      context = await this.extensions.resolveMutationContext(row.serverId, caller);
    } catch (error) {
      return { ok: false, refusal: this.contextRefusal(error) };
    }
    if (context.catalogSha256 !== row.catalogRevision) {
      return { ok: false, refusal: 'CATALOG_STALE' };
    }
    if (context.targetContainerId !== row.targetContainerId) {
      return { ok: false, refusal: 'TARGET_CHANGED' };
    }
    if (context.enrollmentId !== row.enrollmentId) {
      return { ok: false, refusal: 'HOST_CUSTODY' };
    }
    if (extensionWorkerSlotKey(context.installationId) !== row.workerSlotKey) {
      return { ok: false, refusal: 'HOST_CUSTODY' };
    }
    if (!EXTENSION_ACTIONS.some((candidate) => candidate === row.action)) {
      return { ok: false, refusal: 'TARGET_CHANGED' };
    }
    if (row.packageId === null) return { ok: false, refusal: 'TARGET_CHANGED' };
    // SAFETY: the membership check above constrains the persisted action column
    // to the schema CHECK's six canonical actions.
    const action = row.action as ExtensionAction;
    const transitionInput: MutableDispatchTransitionInput = {
      action,
      serverId: row.serverId,
      profile: context.profile,
      packageId: row.packageId,
      items: context.items,
      approvedReleases: context.catalogReleases,
    };
    if (row.releaseId !== null) transitionInput.releaseId = row.releaseId;
    if (row.backupId !== null) transitionInput.backupId = row.backupId;

    let verifiedReceipt: ExtensionD8Receipt | null = null;
    let verifiedReceiptSha256: string | null = null;
    if (action === 'update' || action === 'remove' || action === 'rollback') {
      if (row.backupId === null || this.d8 === undefined) {
        return { ok: false, refusal: 'BACKUP_REQUIRED' };
      }
      const verifyInput = {
        operationId: row.id,
        serverId: row.serverId,
        enrollmentId: row.enrollmentId,
        packageId: row.packageId,
        backupId: row.backupId,
        action,
        record: context.hostRecord,
        approvedReleases: context.catalogReleases,
      };
      if (row.releaseId !== null) {
        Object.assign(verifyInput, { releaseId: row.releaseId });
      }
      const verified = await this.d8.verifyTransitionBackup(verifyInput);
      if (!verified.ok) {
        return { ok: false, refusal: this.d8Refusal(verified.refusal) };
      }
      verifiedReceipt = verified.receipt;
      verifiedReceiptSha256 = verified.receiptSha256;
      if (action !== 'rollback') {
        transitionInput.backupReceiptSha256 = verified.receiptSha256;
      }
    }
    const transition = evaluateExtensionTransition(transitionInput);
    if (!transition.ok) {
      return { ok: false, refusal: dispatchRefusalForTransition(transition.reasons) };
    }

    const selectedRelease =
      row.releaseId === null
        ? undefined
        : context.catalogReleases.find((release) => release.releaseId === row.releaseId);
    const resources = evaluateExtensionDispatchResources({
      enrolledServers: Number(counters?.enrolledServers ?? 0),
      slots: context.items.length,
      activeJars: context.items.filter((item) => item.state === 'enabled').length,
      jarBytes: selectedRelease?.bytes ?? 0,
      activeWorkers: Number(counters?.activeWorkers ?? 0),
    });
    const resourceRefusal = dispatchRefusalForResources(resources);
    if (resourceRefusal !== null) return { ok: false, refusal: resourceRefusal };

    // Fresh exact Docker stopped-target proof for EVERY publish action
    // (install/enable/disable included, P1-06): stopped state, run state,
    // restart policy `no` and the enrolled container/host binding must be
    // proven on the live daemon before the dispatch evidence is issued.
    if (this.d8 === undefined) return { ok: false, refusal: 'CATALOG_UNAVAILABLE' };
    const stoppedTarget = await this.d8.verifyStoppedTarget({
      serverId: row.serverId,
      containerId: row.targetContainerId,
      record: context.hostRecord,
    });
    if (!stoppedTarget.ok) return { ok: false, refusal: stoppedTarget.refusal };

    // Final policy/approval/custody read after every helper/Docker call; the
    // 250 ms freshness window starts when this final read begins and is
    // enforced right here and again at the effect-capable `RUNNING` transition.
    const checkedAtMs = Date.now();
    const checkedAtMonotonicMs = performance.now();
    let finalContext: ExtensionMutationContext;
    try {
      finalContext = await this.extensions.resolveMutationContext(row.serverId, caller);
    } catch (error) {
      return { ok: false, refusal: this.contextRefusal(error) };
    }
    if (
      !isEffectAuthorizationFresh(
        { checkedAtMs, checkedAtMonotonicMs },
        Date.now(),
        performance.now(),
      )
    ) {
      return { ok: false, refusal: 'CATALOG_STALE' };
    }
    if (finalContext.catalogSha256 !== row.catalogRevision) {
      return { ok: false, refusal: 'CATALOG_STALE' };
    }
    if (finalContext.targetContainerId !== row.targetContainerId) {
      return { ok: false, refusal: 'TARGET_CHANGED' };
    }
    if (finalContext.enrollmentId !== row.enrollmentId) {
      return { ok: false, refusal: 'HOST_CUSTODY' };
    }
    if (finalContext.inventoryRevision !== context.inventoryRevision) {
      return { ok: false, refusal: 'TARGET_CHANGED' };
    }

    if (verifiedReceipt !== null && verifiedReceiptSha256 !== null) {
      const persisted = await this.persistD8Receipt(
        lease,
        row,
        verifiedReceipt,
        verifiedReceiptSha256,
      );
      if (persisted !== null) return { ok: false, refusal: persisted };
      if (
        !isEffectAuthorizationFresh(
          { checkedAtMs, checkedAtMonotonicMs },
          Date.now(),
          performance.now(),
        )
      ) {
        return { ok: false, refusal: 'CATALOG_STALE' };
      }
    }

    return {
      ok: true,
      evidence: {
        operationId: row.id,
        serverId: row.serverId,
        state: row.state,
        catalogSha256: finalContext.catalogSha256,
        inventoryRevision: finalContext.inventoryRevision,
        checkedAtMs,
        checkedAtMonotonicMs,
        attempts: row.attempts,
        incarnation: lease.incarnation,
        receiptSha256: verifiedReceiptSha256,
      },
    };
  }

  /**
   * Effect-boundary authorization gate (design §3 dispatch, final gate before
   * the Docker effect). Called after the `RUNNING` transition and again by the
   * publish boundary immediately before Docker start. It refuses closed when:
   *
   * - the dispatch authorization record handed to `advance(RUNNING)` is older
   *   than the 250 ms freshness window (delayed dispatch);
   * - the live refresh-session row the admission was verified against is gone
   *   or expired, or the tracked access expiry passed / the lease deadline is
   *   not capped within it (revoked session or expired access credential);
   * - the DB-fresh ADMIN/visibility authority, target, enrollment, custody
   *   record or catalog approval no longer match this operation attempt.
   *
   * It then performs fresh session/policy/approval reads itself and returns a
   * new `ExtensionEffectAuthorization` whose `checkedAtMs`/monotonic start
   * begin at the earliest of those reads; the publish boundary re-verifies
   * that proof immediately before it creates or starts the helper container.
   * No SQL transaction or lock is held across this method and no Docker/FS I/O
   * happens here.
   */
  async verifyEffectBoundary(
    lease: ExtensionWorkerLease,
    dispatch: ExtensionDispatchEvidence,
    expected: ExtensionLiveBoundaryExpectation,
  ): Promise<ExtensionEffectBoundaryResult> {
    if (!this.boot.writesEnabled) return { ok: false, refusal: 'WRITES_DISABLED' };
    if (!isCanonicalExtensionUuid(lease.operationId)) {
      return { ok: false, refusal: 'OPERATION_STALE' };
    }
    if (this.drain.isDrained()) return { ok: false, refusal: 'HOST_DRAIN' };
    if (lease.state !== 'RUNNING') return { ok: false, refusal: 'OPERATION_STALE' };
    if (
      dispatch.operationId !== lease.operationId ||
      dispatch.serverId !== lease.serverId ||
      dispatch.attempts !== lease.attempts ||
      dispatch.incarnation !== lease.incarnation
    ) {
      return { ok: false, refusal: 'OPERATION_STALE' };
    }
    // Delayed dispatch: the authorization record itself is too old to start a
    // Docker effect any more; refuse before any DB/helper work.
    if (!isEffectAuthorizationFresh(dispatch, Date.now(), performance.now())) {
      return { ok: false, refusal: 'CATALOG_STALE' };
    }
    return this.resolveLiveAuthorization(lease, expected, true);
  }

  /**
   * Live lease/authority/session/access/catalog gate for a mutating pre-effect
   * helper dispatch (private store/journal staging or inspector) and for the
   * effect-capable start. Same fresh reads as the effect boundary, without the
   * `RUNNING`-only restriction or the dispatch-record freshness pre-check the
   * caller already enforced through the dispatch recheck.
   */
  async verifyLiveBoundary(
    lease: ExtensionWorkerLease,
    expected: ExtensionLiveBoundaryExpectation,
  ): Promise<ExtensionEffectBoundaryResult> {
    if (!this.boot.writesEnabled) return { ok: false, refusal: 'WRITES_DISABLED' };
    if (!isCanonicalExtensionUuid(lease.operationId)) {
      return { ok: false, refusal: 'OPERATION_STALE' };
    }
    if (this.drain.isDrained()) return { ok: false, refusal: 'HOST_DRAIN' };
    if (!isExtensionPreEffectState(lease.state) && lease.state !== 'RUNNING') {
      return { ok: false, refusal: 'OPERATION_STALE' };
    }
    return this.resolveLiveAuthorization(lease, expected, false);
  }

  private async resolveLiveAuthorization(
    lease: ExtensionWorkerLease,
    expected: ExtensionLiveBoundaryExpectation,
    requireRunning: boolean,
  ): Promise<ExtensionEffectBoundaryResult> {
    let row: OperationRow | undefined;
    try {
      const rows = await this.db.execute<OperationRowRecord>(
        this.operationSelect(lease.operationId, false),
      );
      row = rows[0];
    } catch {
      this.logger.warn('Extension effect boundary could not read operation state');
      return { ok: false, refusal: 'CATALOG_UNAVAILABLE' };
    }
    if (row === undefined) return { ok: false, refusal: 'OPERATION_STALE' };
    if (
      row.state !== lease.state ||
      row.attempts !== lease.attempts ||
      row.incarnation !== lease.incarnation ||
      row.serverId !== lease.serverId
    ) {
      return { ok: false, refusal: 'OPERATION_STALE' };
    }
    if (requireRunning && row.state !== 'RUNNING') {
      return { ok: false, refusal: 'OPERATION_STALE' };
    }
    if (!isExtensionPreEffectState(row.state) && row.state !== 'RUNNING') {
      return { ok: false, refusal: 'OPERATION_STALE' };
    }
    if (!row.live) return { ok: false, refusal: 'LEASE_EXPIRED' };
    if (!row.accessLive || !row.deadlineWithinAccess) {
      return { ok: false, refusal: 'AUTHORITY_LOST' };
    }
    if (row.refreshRowId === null) return { ok: false, refusal: 'AUTHORITY_LOST' };
    if (row.catalogRevision === null || expected.catalogSha256 !== row.catalogRevision) {
      return { ok: false, refusal: 'CATALOG_STALE' };
    }

    const custody = await this.fence.custody(row.serverId);
    const custodyRefusal = dispatchRefusalForCustody(custody);
    if (custodyRefusal !== null) return { ok: false, refusal: custodyRefusal };
    if (custody.kind !== 'enrolled') return { ok: false, refusal: 'HOST_CUSTODY' };
    const record = custody.record;
    if (
      record.serverId !== row.serverId ||
      record.enrollmentId !== row.enrollmentId ||
      record.containerId !== row.targetContainerId ||
      extensionWorkerSlotKey(record.installationId) !== row.workerSlotKey
    ) {
      return { ok: false, refusal: 'HOST_CUSTODY' };
    }

    // Freshness window for the Docker boundary starts at the earliest of the
    // fresh session/policy/approval reads below (wall and monotonic clocks).
    const checkedAtMs = Date.now();
    const checkedAtMonotonicMs = performance.now();
    let refreshLive: { live: number } | undefined;
    let serverRow: { status: string; containerId: string | null } | undefined;
    let enrollmentRow: { enrollmentId: string; recoveryHold: boolean } | undefined;
    try {
      // Fresh live refresh-row check: a session revoked between dispatch and
      // effect (or a lease deadline beyond the refresh expiry) cannot proceed.
      const refreshRows = await this.db.execute<{ live: number }>(sql`
        SELECT 1 AS live FROM refresh_tokens
        WHERE id = ${row.refreshRowId}
          AND user_id = ${row.actorId}
          AND expires_at > now()
          AND expires_at >= ${toIso(row.deadlineAt)}::timestamptz
        LIMIT 1
      `);
      refreshLive = refreshRows[0];
      const serverRows = await this.db.execute<{ status: string; containerId: string | null }>(sql`
        SELECT status, container_id AS "containerId" FROM servers WHERE id = ${row.serverId}
      `);
      serverRow = serverRows[0];
      const enrollmentRows = await this.db.execute<{
        enrollmentId: string;
        recoveryHold: boolean;
      }>(sql`
        SELECT enrollment_id::text AS "enrollmentId", recovery_hold AS "recoveryHold"
        FROM server_extension_enrollments WHERE server_id = ${row.serverId}
      `);
      enrollmentRow = enrollmentRows[0];
    } catch {
      this.logger.warn('Extension effect boundary could not read session/target state');
      return { ok: false, refusal: 'CATALOG_UNAVAILABLE' };
    }
    if (refreshLive === undefined) return { ok: false, refusal: 'AUTHORITY_LOST' };
    if (serverRow === undefined || serverRow.containerId !== row.targetContainerId) {
      return { ok: false, refusal: 'TARGET_CHANGED' };
    }
    if (serverRow.status !== 'STOPPED') return { ok: false, refusal: 'TARGET_BUSY' };
    if (
      enrollmentRow === undefined ||
      enrollmentRow.enrollmentId !== row.enrollmentId ||
      enrollmentRow.recoveryHold
    ) {
      return { ok: false, refusal: 'HOST_CUSTODY' };
    }

    let caller: ExtensionAuthorizedCaller;
    try {
      caller = await this.extensions.authorizeAdminCaller(row.serverId, row.actorId);
    } catch (error) {
      return { ok: false, refusal: this.authorityRefusal(error) };
    }
    if (caller.status !== 'STOPPED') return { ok: false, refusal: 'TARGET_BUSY' };
    if (caller.containerId !== row.targetContainerId) {
      return { ok: false, refusal: 'TARGET_CHANGED' };
    }
    let context: ExtensionMutationContext;
    try {
      context = await this.extensions.resolveMutationContext(row.serverId, caller);
    } catch (error) {
      return { ok: false, refusal: this.contextRefusal(error) };
    }
    if (context.catalogSha256 !== row.catalogRevision) {
      return { ok: false, refusal: 'CATALOG_STALE' };
    }
    if (context.catalogSha256 !== expected.catalogSha256) {
      return { ok: false, refusal: 'CATALOG_STALE' };
    }
    if (context.inventoryRevision !== expected.inventoryRevision) {
      return { ok: false, refusal: 'TARGET_CHANGED' };
    }
    if (context.targetContainerId !== row.targetContainerId) {
      return { ok: false, refusal: 'TARGET_CHANGED' };
    }
    if (context.enrollmentId !== row.enrollmentId) {
      return { ok: false, refusal: 'HOST_CUSTODY' };
    }
    if (extensionWorkerSlotKey(context.installationId) !== row.workerSlotKey) {
      return { ok: false, refusal: 'HOST_CUSTODY' };
    }
    if (
      !isEffectAuthorizationFresh(
        { checkedAtMs, checkedAtMonotonicMs },
        Date.now(),
        performance.now(),
      )
    ) {
      return { ok: false, refusal: 'CATALOG_STALE' };
    }
    return {
      ok: true,
      authorization: {
        operationId: row.id,
        serverId: row.serverId,
        actorId: row.actorId,
        attempts: row.attempts,
        incarnation: lease.incarnation,
        catalogSha256: context.catalogSha256,
        inventoryRevision: context.inventoryRevision,
        refreshRowId: row.refreshRowId,
        checkedAtMs,
        checkedAtMonotonicMs,
      },
    };
  }

  private d8Refusal(refusal: ExtensionD8VerificationRefusal): ExtensionDispatchRefusal {
    if (
      refusal === 'BACKUP_REQUIRED' ||
      refusal === 'CHECKPOINT_REQUIRED' ||
      refusal === 'PREDECESSOR_PROTECTED'
    ) {
      return 'BACKUP_REQUIRED';
    }
    if (refusal === 'HOST_CUSTODY') return 'HOST_CUSTODY';
    if (refusal === 'APPROVAL_REQUIRED') return 'APPROVAL_REQUIRED';
    if (refusal === 'WRITES_DISABLED') return 'WRITES_DISABLED';
    if (refusal === 'INVALID_REQUEST') return 'TARGET_CHANGED';
    return 'CATALOG_UNAVAILABLE';
  }

  private checkDispatchAuthorization(
    lease: ExtensionWorkerLease,
    authorization: ExtensionDispatchAuthorization | undefined,
    nowMs: number,
  ): ExtensionTransitionRefusal | null {
    if (authorization === undefined) return 'OPERATION_STALE';
    if (
      authorization.operationId !== lease.operationId ||
      authorization.serverId !== lease.serverId ||
      authorization.state !== lease.state ||
      authorization.attempts !== lease.attempts ||
      authorization.incarnation !== lease.incarnation
    ) {
      return 'OPERATION_STALE';
    }
    if (!isDispatchEvidenceFresh(authorization.checkedAtMs, nowMs)) {
      return 'CATALOG_STALE';
    }
    return null;
  }

  /**
   * Persists the verified D-8 receipt bound to the operation row in a short
   * transaction under the same-server reservation (no helper/Docker I/O).
   * Emits a coarse typed audit row + system event in the same transaction;
   * no digest, path, bytes or raw evidence is written to audit/event.
   */
  private async persistD8Receipt(
    lease: ExtensionWorkerLease,
    row: OperationRow,
    receipt: ExtensionD8Receipt,
    receiptSha256: string,
  ): Promise<ExtensionDispatchRefusal | null> {
    try {
      const refusal = await this.db.transaction(async (tx) => {
        await setClaimLockBudget(tx);
        await lockLifecycle(tx);
        await lockServerRowForUpdate(tx, row.serverId);
        const locked = await this.lockOperation(tx, row.id);
        if (locked === undefined || locked.serverId !== lease.serverId) {
          return 'OPERATION_STALE' as const;
        }
        const ownership = evaluateExtensionOperationLease(lease, locked);
        if (!ownership.ok) return ownership.refusal;
        const updated = await tx.execute<{ id: string }>(sql`
          UPDATE server_extension_operations
          SET d8_receipt = ${JSON.stringify(receipt)}::text::jsonb,
              d8_receipt_sha256 = ${receiptSha256},
              updated_at = clock_timestamp()
          WHERE id = ${row.id}
            AND state = ${lease.state}
            AND attempts = ${lease.attempts}
            AND incarnation = ${lease.incarnation}
          RETURNING id::text AS id
        `);
        if (updated[0] === undefined) return 'OPERATION_STALE' as const;
        await this.audit.record(
          {
            actor: userActor(locked.actorId),
            action: AUDIT_ACTIONS.serverExtensionResult,
            targetType: AUDIT_TARGET_TYPES.serverExtensionOperation,
            targetId: locked.id,
            outcome: 'SUCCESS',
            requestId: locked.requestId,
            metadata: { stage: 'd8_verify', outcome: 'SUCCESS', action: locked.action },
          },
          tx,
        );
        await this.events.emit(
          {
            type: SYSTEM_EVENT_TYPES.serverExtensionOperationChanged,
            targetType: AUDIT_TARGET_TYPES.serverExtensionOperation,
            targetId: locked.id,
            actor: userActor(locked.actorId),
            requestId: locked.requestId,
            payload: {
              stage: 'd8_verify',
              action: locked.action,
              from: locked.state,
              to: locked.state,
            },
          },
          tx,
        );
        return null;
      });
      if (refusal === null) return null;
      if (refusal === 'LEASE_EXPIRED' || refusal === 'OPERATION_STALE') return refusal;
      return 'OPERATION_STALE';
    } catch {
      this.logger.warn('Extension D-8 receipt persistence failed on database access');
      return 'CATALOG_UNAVAILABLE';
    }
  }

  /**
   * Combined pre-effect refusal handling after `202`: run the dispatch recheck
   * and, when it refuses with a settleable code, commit the terminal FAILED
   * row with its audit/event in a separate short transaction. Writes-off,
   * expired/stale lease refusals cannot settle (the write path is off or the
   * attempt lost ownership; the watchdog or operator disposition handles it).
   */
  async settlePreEffectRefusal(lease: ExtensionWorkerLease): Promise<ExtensionRefusalSettlement> {
    const recheck = await this.recheckDispatch(lease);
    if (recheck.ok) return { refusal: null, settled: false, state: null, reason: null };
    const reason = dispatchRefusalReason(recheck.refusal);
    if (reason === null) {
      return { refusal: recheck.refusal, settled: false, state: null, reason: null };
    }
    const outcome = await this.failPreEffect(lease, reason);
    if (outcome.ok) {
      return { refusal: recheck.refusal, settled: true, state: 'FAILED', reason };
    }
    return { refusal: recheck.refusal, settled: false, state: null, reason: null };
  }

  /**
   * Bounded stale-operation watchdog: scans active operations whose deadline
   * expired and settles each in its own short transaction with audit/event.
   * Expired ADMITTED/STAGED (no durable intent, so no effect could have been
   * attempted) become FAILED `LEASE_EXPIRED`; expired PUBLISH_INTENT/RUNNING
   * fence to AMBIGUOUS `LEASE_EXPIRED` (unknown outcome, resolved only by an
   * audited operator disposition). Terminal rows are never touched.
   */
  async runWatchdog(limit: number = EXTENSIONS_WATCHDOG_BATCH): Promise<ExtensionWatchdogResult> {
    if (!this.boot.writesEnabled) return { examined: 0, failed: 0, ambiguous: 0 };
    const bounded =
      Number.isSafeInteger(limit) && limit > 0
        ? Math.min(limit, EXTENSIONS_WATCHDOG_BATCH)
        : EXTENSIONS_WATCHDOG_BATCH;
    let candidates: { id: string }[];
    try {
      candidates = await this.db.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM server_extension_operations
        WHERE state IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING')
          AND deadline_at IS NOT NULL
          AND deadline_at <= clock_timestamp()
        ORDER BY deadline_at, id
        LIMIT ${bounded}
      `);
    } catch {
      this.logger.warn('Extension watchdog scan failed on database access');
      return { examined: 0, failed: 0, ambiguous: 0 };
    }
    let failed = 0;
    let ambiguous = 0;
    for (const candidate of candidates) {
      const outcome = await this.expireOperation(candidate.id);
      if (outcome === 'FAILED') failed += 1;
      if (outcome === 'AMBIGUOUS') ambiguous += 1;
    }
    return { examined: candidates.length, failed, ambiguous };
  }

  private async expireOperation(operationId: string): Promise<'FAILED' | 'AMBIGUOUS' | null> {
    try {
      return await this.db.transaction(async (tx) => {
        await setClaimLockBudget(tx);
        await lockLifecycle(tx);
        const serverId = await this.serverIdFor(tx, operationId);
        if (serverId === undefined) return null;
        await lockServerRowForUpdate(tx, serverId);
        const row = await this.lockOperation(tx, operationId);
        if (row === undefined || row.deadlineAt === null || row.live) return null;
        const target = classifyExpiredOperationState(row.state);
        if (target === null) return null;
        const finishedAt = target === 'FAILED' ? sql`clock_timestamp()` : sql`finished_at`;
        const updated = await tx.execute<{ state: ExtensionOperationState }>(sql`
          UPDATE server_extension_operations
          SET state = ${target},
              reason = 'LEASE_EXPIRED',
              finished_at = ${finishedAt},
              updated_at = clock_timestamp()
          WHERE id = ${row.id}
            AND state = ${row.state}
            AND attempts = ${row.attempts}
            AND incarnation IS NOT DISTINCT FROM ${row.incarnation}
            AND deadline_at IS NOT NULL
            AND deadline_at <= clock_timestamp()
          RETURNING state
        `);
        if (updated[0] === undefined) return null;
        await this.recordTransition(tx, row, row.state, target, 'LEASE_EXPIRED');
        return target;
      });
    } catch {
      this.logger.warn('Extension watchdog could not settle an expired operation');
      return null;
    }
  }

  private async assertTargetAdvanceableInTx(
    tx: FenceTx,
    row: OperationRow,
  ): Promise<'TARGET_CHANGED' | 'TARGET_BUSY' | 'HOST_CUSTODY' | 'UNKNOWN' | null> {
    if (this.admission !== undefined) {
      try {
        this.admission.assertTargetIdleInTx(tx, row.serverId);
      } catch (error) {
        if (error instanceof RconTargetBusyError) return 'TARGET_BUSY';
        if (error instanceof RconStateUnavailableError) return 'UNKNOWN';
        throw error;
      }
    }
    const serverRows = await tx.execute<{ status: string; containerId: string | null }>(sql`
      SELECT status, container_id AS "containerId" FROM servers WHERE id = ${row.serverId}
    `);
    const server = serverRows[0];
    if (server === undefined || server.containerId !== row.targetContainerId) {
      return 'TARGET_CHANGED';
    }
    if (server.status !== 'STOPPED') return 'TARGET_BUSY';
    const enrollmentRows = await tx.execute<{ enrollmentId: string; recoveryHold: boolean }>(sql`
      SELECT enrollment_id::text AS "enrollmentId", recovery_hold AS "recoveryHold"
      FROM server_extension_enrollments WHERE server_id = ${row.serverId}
    `);
    const enrollment = enrollmentRows[0];
    if (
      enrollment === undefined ||
      enrollment.enrollmentId !== row.enrollmentId ||
      enrollment.recoveryHold
    ) {
      return 'HOST_CUSTODY';
    }
    const setRows = await tx.execute<{ revision: string }>(sql`
      SELECT revision FROM server_extension_sets WHERE server_id = ${row.serverId} FOR UPDATE
    `);
    if (setRows[0] === undefined) return 'TARGET_CHANGED';
    if (await hasActiveBackup(tx, row.serverId)) return 'TARGET_BUSY';
    if (await hasActiveRestore(tx, row.serverId)) return 'TARGET_BUSY';
    if (await hasActiveFileOperation(tx, row.serverId)) return 'TARGET_BUSY';
    return null;
  }

  private async recordTransition(
    tx: FenceTx,
    row: OperationRow,
    from: ExtensionOperationState,
    to: ExtensionOperationState,
    reason: ExtensionOperationReason | null,
  ): Promise<void> {
    const metadata: EventMetadata = { action: row.action, from, to };
    if (reason !== null) metadata.reason = reason;
    const outcome: AuditOutcome = to === 'FAILED' || to === 'AMBIGUOUS' ? 'FAILURE' : 'SUCCESS';
    await this.audit.record(
      {
        actor: userActor(row.actorId),
        action: AUDIT_ACTIONS.serverExtensionResult,
        targetType: AUDIT_TARGET_TYPES.serverExtensionOperation,
        targetId: row.id,
        outcome,
        requestId: row.requestId,
        metadata,
      },
      tx,
    );
    await this.events.emit(
      {
        type: SYSTEM_EVENT_TYPES.serverExtensionOperationChanged,
        targetType: AUDIT_TARGET_TYPES.serverExtensionOperation,
        targetId: row.id,
        actor: userActor(row.actorId),
        requestId: row.requestId,
        payload: metadata,
      },
      tx,
    );
  }

  private authorityRefusal(error: unknown): ExtensionDispatchRefusal {
    if (error instanceof ExtensionDomainError) {
      if (error.code === 'ExtensionUnavailable') return 'CATALOG_UNAVAILABLE';
      if (error.code === 'ExtensionQuarantined') return 'HOST_CUSTODY';
    }
    return 'AUTHORITY_LOST';
  }

  private contextRefusal(error: unknown): ExtensionDispatchRefusal {
    if (error instanceof ExtensionDomainError) {
      if (error.code === 'ExtensionRevisionStale') return 'CATALOG_STALE';
      if (error.code === 'ExtensionQuarantined') return 'HOST_CUSTODY';
      if (error.code === 'ExtensionApprovalRequired') return 'APPROVAL_REQUIRED';
      if (error.code === 'ExtensionProfileUnsupported') return 'TARGET_CHANGED';
      if (error.code === 'ExtensionTargetChanged') return 'TARGET_CHANGED';
      if (error.code === 'ExtensionBusy') return 'TARGET_BUSY';
      if (error.code === 'InsufficientResources') return 'INSUFFICIENT_RESOURCES';
      if (error.code === 'ExtensionUnavailable') return 'CATALOG_UNAVAILABLE';
    }
    return 'CATALOG_UNAVAILABLE';
  }
}
