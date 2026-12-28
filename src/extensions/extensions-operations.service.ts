/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import crypto from 'node:crypto';
import { Inject, Injectable, Logger, type OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import {
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
  SYSTEM_EVENT_TYPES,
  userActor,
} from 'src/audit/audit-actions';
import { RefreshSessionVerifier } from 'src/auth/refresh-session-verifier';
import { currentRequestId } from 'src/common/request-context';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import {
  ConsoleSessionInvalidError,
  ConsoleStreamStateUnavailableError,
} from 'src/realtime/realtime.errors';
import {
  hasActiveLifecycle,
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
import {
  extensionApprovalRequired,
  extensionBackupRequired,
  extensionBusy,
  extensionDependencyConflict,
  extensionIdempotencyConflict,
  extensionNotFound,
  extensionProfileUnsupported,
  extensionQuarantined,
  extensionRateLimited,
  extensionRevisionStale,
  extensionTargetChanged,
  extensionUnauthorized,
  extensionUnavailable,
  extensionValidation,
  insufficientResources,
} from './extensions.errors';
import {
  evaluateExtensionAdmissionResources,
  evaluateExtensionWorkerSlot,
} from './extensions.resources';
import { ExtensionsService } from './extensions.service';
import type {
  ExtensionD8VerificationRefusal,
  ExtensionD8VerificationResult,
} from './extensions-d8.service';
import { ExtensionsD8Service } from './extensions-d8.service';
import { ExtensionsDrainState } from './extensions-drain';
import {
  EXTENSIONS_WORKER_LEASE_MS,
  type ExtensionOperationIntentInput,
  extensionWorkerSlotKey,
  hashExtensionOperationIntent,
} from './extensions-operation-state';
import { type ExtensionOperationRequest } from './extensions-operations.input';
import { ExtensionsStorageProbeService } from './extensions-storage-probe.service';
import {
  type ExtensionTransitionInput,
  type ExtensionTransitionRejection,
  evaluateExtensionTransition,
} from './extensions-transitions';

export const EXTENSIONS_OPERATION_RETENTION_DAYS = 7;
export const EXTENSIONS_OPERATION_RETENTION_MS =
  EXTENSIONS_OPERATION_RETENTION_DAYS * 24 * 60 * 60 * 1000;
export const EXTENSIONS_OPERATION_RETAINED_ROWS = 256;
export const EXTENSIONS_OPERATION_CLEANUP_BATCH = 100;

export interface ExtensionsOperationAdmitInput {
  readonly serverId: string;
  readonly userId: string;
  readonly request: ExtensionOperationRequest;
  readonly refreshToken: string | undefined;
  /** Verified access-token expiry (epoch ms) from the JwtAuthGuard; never the token. */
  readonly accessTokenExpiresAtMs: number | undefined;
  readonly requestId: string | null;
}

export interface ExtensionsOperationAdmitResult {
  readonly statusCode: 200 | 202;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}

type OperationReplayRow = Record<string, unknown> & {
  readonly id: string;
  readonly intentHash: string;
  readonly state: string;
};

interface MutableExtensionTransitionInput {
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

const NO_STORE_HEADERS = Object.freeze({
  'Cache-Control': 'no-store, private',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Type': 'application/json; charset=utf-8',
});

export { extensionWorkerSlotKey } from './extensions-operation-state';

const parsePostgresError = (
  error: unknown,
): { readonly code: string; readonly constraint: string | null } | null => {
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (typeof current !== 'object' || current === null) return null;
    // SAFETY: nested driver/Drizzle error values are inspected by own properties only.
    const record = current as { code?: unknown; constraint_name?: unknown; cause?: unknown };
    if (typeof record.code === 'string') {
      return {
        code: record.code,
        constraint: typeof record.constraint_name === 'string' ? record.constraint_name : null,
      };
    }
    current = record.cause;
  }
  return null;
};

const isPostgresUniqueViolation = (error: unknown): boolean => {
  const parsed = parsePostgresError(error);
  return parsed?.code === '23505';
};

const transitionError = (reasons: readonly ExtensionTransitionRejection[]) => {
  if (reasons.includes('INVALID_INPUT')) return extensionValidation();
  if (
    reasons.includes('BACKUP_REQUIRED') ||
    reasons.includes('BACKUP_MISMATCH') ||
    reasons.includes('CHECKPOINT_MISSING') ||
    reasons.includes('PREDECESSOR_PROTECTED')
  ) {
    return extensionBackupRequired();
  }
  if (reasons.includes('RELEASE_NOT_APPROVED') || reasons.includes('APPROVAL_REQUIRED')) {
    return extensionApprovalRequired();
  }
  if (reasons.includes('PROFILE_MISMATCH')) return extensionProfileUnsupported();
  if (
    reasons.includes('DEPENDENCY_UNSATISFIED') ||
    reasons.includes('CONFLICT_DETECTED') ||
    reasons.includes('DEPENDENCY_CYCLE') ||
    reasons.includes('DUPLICATE_PACKAGE') ||
    reasons.includes('DUPLICATE_LOADER_ID')
  ) {
    return extensionDependencyConflict();
  }
  if (reasons.includes('SLOT_CAP') || reasons.includes('ACTIVE_CAP')) {
    return insufficientResources();
  }
  return extensionTargetChanged();
};

const d8RefusalError = (refusal: ExtensionD8VerificationRefusal) => {
  if (
    refusal === 'BACKUP_REQUIRED' ||
    refusal === 'CHECKPOINT_REQUIRED' ||
    refusal === 'PREDECESSOR_PROTECTED'
  ) {
    return extensionBackupRequired();
  }
  if (refusal === 'HOST_CUSTODY') return extensionQuarantined();
  if (refusal === 'APPROVAL_REQUIRED') return extensionApprovalRequired();
  if (refusal === 'INVALID_REQUEST') return extensionValidation();
  return extensionUnavailable();
};

@Injectable()
export class ExtensionsOperationsService implements OnModuleInit {
  private readonly logger = new Logger(ExtensionsOperationsService.name);
  private readonly boot: ExtensionsBootSnapshot;

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    configService: ConfigService,
    private readonly extensions: ExtensionsService,
    private readonly audit: AuditService,
    private readonly events: SystemEventsService,
    private readonly refreshVerifier: RefreshSessionVerifier,
    private readonly admission: RconAdmissionService,
    @Optional()
    @Inject(EXTENSIONS_BOOT_SNAPSHOT)
    boot?: ExtensionsBootSnapshot,
    @Optional()
    private readonly drain?: ExtensionsDrainState,
    @Optional()
    private readonly d8?: ExtensionsD8Service,
    @Optional()
    @Inject(ExtensionsStorageProbeService)
    private readonly storageProbe?: ExtensionsStorageProbeService,
  ) {
    this.boot = boot ?? resolveExtensionsBootSnapshot(configService);
  }

  async onModuleInit(): Promise<void> {
    if (!this.boot.enabled || !this.boot.writesEnabled) return;
    try {
      await this.cleanupRetention(EXTENSIONS_OPERATION_CLEANUP_BATCH);
    } catch {
      this.logger.warn('Extension operation retention cleanup skipped at boot');
    }
  }

  private result(statusCode: 200 | 202, operationId: string, state: string) {
    const body = JSON.stringify({ operationId, state });
    return {
      statusCode,
      body,
      headers: Object.freeze({
        ...NO_STORE_HEADERS,
        'Content-Length': String(Buffer.byteLength(body, 'utf8')),
      }),
    } satisfies ExtensionsOperationAdmitResult;
  }

  private replayResult(
    row: OperationReplayRow,
    intentHash: string,
  ): ExtensionsOperationAdmitResult {
    if (row.intentHash !== intentHash) throw extensionIdempotencyConflict();
    return this.result(200, row.id, row.state);
  }

  private async findReplayRow(
    userId: string,
    serverId: string,
    idempotencyKey: string,
  ): Promise<OperationReplayRow | undefined> {
    let rows: OperationReplayRow[];
    try {
      rows = await this.db.execute<OperationReplayRow>(sql`
        SELECT id::text AS id, intent_hash AS "intentHash", state
        FROM server_extension_operations
        WHERE actor_id = ${userId}
          AND server_id = ${serverId}
          AND idempotency_key = ${idempotencyKey}
        LIMIT 1
      `);
    } catch {
      throw extensionUnavailable();
    }
    return rows[0];
  }

  private async verifyRefreshSession(
    refreshToken: string | undefined,
    userId: string,
  ): Promise<{ readonly refreshRowId: string; readonly refreshExp: number }> {
    try {
      const verified = await this.refreshVerifier.verify(refreshToken, userId);
      return { refreshRowId: verified.refreshRowId, refreshExp: verified.refreshExp };
    } catch (error) {
      if (error instanceof ConsoleSessionInvalidError) throw extensionUnauthorized();
      if (error instanceof ConsoleStreamStateUnavailableError) throw extensionUnavailable();
      throw extensionUnavailable();
    }
  }

  async admit(input: ExtensionsOperationAdmitInput): Promise<ExtensionsOperationAdmitResult> {
    if (!this.boot.writesEnabled) throw extensionNotFound();
    // Host drain closes admission (design §4): refuse before auth, DB or
    // Docker work so a draining host performs no new-operation SQL at all.
    if (this.drain?.isDrained() === true) throw extensionUnavailable();
    const { serverId, userId, request } = input;
    const intentInput: ExtensionOperationIntentInput = {
      ...request,
      serverId,
      actorId: userId,
      confirm: true,
    };
    const intentHash = hashExtensionOperationIntent(intentInput);
    if (intentHash === null) throw extensionValidation();
    if (
      input.accessTokenExpiresAtMs === undefined ||
      !Number.isSafeInteger(input.accessTokenExpiresAtMs) ||
      input.accessTokenExpiresAtMs <= Date.now()
    ) {
      throw extensionUnauthorized();
    }
    const accessExpiresAtMs = input.accessTokenExpiresAtMs;

    const caller = await this.extensions.authorizeAdminCaller(serverId, userId);
    const refreshSession = await this.verifyRefreshSession(input.refreshToken, userId);

    const existing = await this.findReplayRow(userId, serverId, request.idempotencyKey);
    if (existing !== undefined) return this.replayResult(existing, intentHash);

    if (caller.status !== 'STOPPED') throw extensionBusy();
    const context = await this.extensions.resolveMutationContext(serverId, caller);
    if (request.inventoryRevision !== context.inventoryRevision) {
      throw extensionRevisionStale();
    }

    const operationId = crypto.randomUUID();
    const d8Action =
      request.action === 'update' || request.action === 'remove' || request.action === 'rollback'
        ? request.action
        : null;
    let d8Verification: ExtensionD8VerificationResult | undefined;
    let backupReceiptSha256: string | undefined;
    if (d8Action !== null) {
      if (request.backupId === undefined || this.d8 === undefined) {
        throw extensionBackupRequired();
      }
      const verifyInput = {
        operationId,
        serverId,
        enrollmentId: context.enrollmentId,
        packageId: request.packageId,
        backupId: request.backupId,
        action: d8Action,
        record: context.hostRecord,
        approvedReleases: context.catalogReleases,
      };
      if (request.releaseId !== undefined) {
        Object.assign(verifyInput, { releaseId: request.releaseId });
      }
      const verification = await this.d8.verifyTransitionBackup(verifyInput);
      if (!verification.ok) throw d8RefusalError(verification.refusal);
      d8Verification = verification;
      backupReceiptSha256 = verification.receiptSha256;
    }

    const transitionInput: MutableExtensionTransitionInput = {
      action: request.action,
      serverId,
      profile: context.profile,
      packageId: request.packageId,
      items: context.items,
      approvedReleases: context.catalogReleases,
    };
    if (request.releaseId !== undefined) transitionInput.releaseId = request.releaseId;
    if (request.backupId !== undefined) transitionInput.backupId = request.backupId;
    if (backupReceiptSha256 !== undefined && request.action !== 'rollback') {
      transitionInput.backupReceiptSha256 = backupReceiptSha256;
    }
    const transition = evaluateExtensionTransition(transitionInput);
    if (!transition.ok) throw transitionError(transition.reasons);

    const selectedReleaseId =
      request.releaseId ??
      context.items.find((item) => item.packageId === request.packageId)?.releaseId;
    const selectedRelease =
      selectedReleaseId === undefined
        ? undefined
        : context.catalogReleases.find((release) => release.releaseId === selectedReleaseId);
    const jarBytes = selectedRelease?.bytes ?? 0;
    const workerSlotKey = extensionWorkerSlotKey(context.installationId);

    // Design §4 storage gate: one bounded, read-only measurement before any
    // admission write. A measured host floor or project quota failure refuses
    // `422 InsufficientResources`; an unmeasurable filesystem (unsupported
    // counters, missing helper/mount or invalid receipt) refuses
    // `503 ExtensionUnavailable`. Nothing has been persisted yet, so both are
    // proved pre-admission refusals with zero admission or filesystem effect.
    if (this.storageProbe === undefined) throw extensionUnavailable();
    const storage = await this.storageProbe.check({
      serverId,
      operationId,
      provider: context.provider,
    });
    if (!storage.ok) {
      if (storage.reason === 'INSUFFICIENT_RESOURCES') throw insufficientResources();
      throw extensionUnavailable();
    }

    const requestId = input.requestId ?? currentRequestId();
    try {
      const outcome = await this.db.transaction(async (tx) => {
        await setClaimLockBudget(tx);
        await lockLifecycle(tx);
        await lockServerRowForUpdate(tx, serverId);

        const raced = await tx.execute<OperationReplayRow>(sql`
          SELECT id::text AS id, intent_hash AS "intentHash", state
          FROM server_extension_operations
          WHERE actor_id = ${userId}
            AND server_id = ${serverId}
            AND idempotency_key = ${request.idempotencyKey}
          LIMIT 1
        `);
        const racedRow = raced[0];
        if (racedRow !== undefined) {
          if (racedRow.intentHash !== intentHash) throw extensionIdempotencyConflict();
          return { created: false as const, row: { ...racedRow, intentHash } };
        }

        const serverRows = await tx.execute<{
          status: string;
          containerId: string | null;
        }>(sql`
          SELECT status, container_id AS "containerId"
          FROM servers WHERE id = ${serverId} FOR UPDATE
        `);
        const server = serverRows[0];
        if (server === undefined) throw extensionNotFound();
        if (server.status !== 'STOPPED') throw extensionBusy();
        if (server.containerId !== context.targetContainerId) throw extensionTargetChanged();

        const enrollmentRows = await tx.execute<{
          enrollmentId: string;
          recoveryHold: boolean;
        }>(sql`
          SELECT enrollment_id::text AS "enrollmentId", recovery_hold AS "recoveryHold"
          FROM server_extension_enrollments
          WHERE server_id = ${serverId}
        `);
        const enrollment = enrollmentRows[0];
        if (
          enrollment === undefined ||
          enrollment.enrollmentId !== context.enrollmentId ||
          enrollment.recoveryHold
        ) {
          throw extensionQuarantined();
        }
        const setRows = await tx.execute<{
          revision: string;
          verifiedBootGeneration: string | null;
        }>(sql`
          SELECT revision, verified_boot_generation AS "verifiedBootGeneration"
          FROM server_extension_sets
          WHERE server_id = ${serverId} FOR UPDATE
        `);
        if (setRows[0] === undefined) throw extensionTargetChanged();
        if (setRows[0].revision !== context.setRevision) throw extensionRevisionStale();

        if (
          d8Action !== null &&
          d8Verification !== undefined &&
          d8Verification.ok &&
          request.backupId !== undefined
        ) {
          // Recheck the binding captured at verification under the same-server
          // reservation; any slot/protection/receipt change refuses closed.
          const binding = d8Verification.binding;
          const slotRows = await tx.execute<{
            releaseId: string;
            protectedUntilBoot: boolean;
            predecessorReleaseId: string | null;
            predecessorBackupId: string | null;
            predecessorReceiptSha256: string | null;
          }>(sql`
            SELECT release_id::text AS "releaseId",
                   protected_until_boot AS "protectedUntilBoot",
                   predecessor_release_id::text AS "predecessorReleaseId",
                   predecessor_backup_id::text AS "predecessorBackupId",
                   predecessor_receipt_sha256 AS "predecessorReceiptSha256"
            FROM server_extensions
            WHERE server_id = ${serverId} AND package_id = ${request.packageId}
            FOR UPDATE
          `);
          const slot = slotRows[0];
          if (slot === undefined || slot.releaseId !== binding.slotReleaseId) {
            throw extensionBackupRequired();
          }
          if (d8Action !== 'rollback' && slot.protectedUntilBoot) {
            if (setRows[0].verifiedBootGeneration !== setRows[0].revision) {
              throw extensionBackupRequired();
            }
          }
          if (d8Action === 'rollback') {
            if (
              slot.predecessorReleaseId !== binding.checkpointReleaseId ||
              slot.predecessorBackupId !== request.backupId ||
              slot.predecessorReceiptSha256 !== binding.predecessorReceiptSha256
            ) {
              throw extensionBackupRequired();
            }
          }
        }

        try {
          this.admission.assertTargetIdleInTx(tx, serverId);
        } catch (error) {
          if (error instanceof RconTargetBusyError) throw extensionBusy();
          if (error instanceof RconStateUnavailableError) throw extensionUnavailable();
          throw error;
        }
        if (await hasActiveLifecycle(tx, serverId)) throw extensionBusy();

        const activeActor = await tx.execute<{ present: number }>(sql`
          SELECT 1 AS present FROM server_extension_operations
          WHERE actor_id = ${userId}
            AND state IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING','AMBIGUOUS')
          LIMIT 1
        `);
        if ((activeActor?.length ?? 0) > 0) throw extensionBusy();
        const activeLane = await tx.execute<{ count: number }>(sql`
          SELECT count(*)::int AS count FROM server_extension_operations
          WHERE worker_slot_key = ${workerSlotKey}
            AND state IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING','AMBIGUOUS')
        `);
        if (!evaluateExtensionWorkerSlot(Number(activeLane[0]?.count ?? 0)).ok) {
          throw extensionBusy();
        }

        const dailyRows = await tx.execute<{ count: number; retryAfter: number }>(sql`
          SELECT
            count(*)::int AS count,
            COALESCE(
              GREATEST(
                1,
                CEIL(EXTRACT(EPOCH FROM (min(created_at) + interval '24 hours' - clock_timestamp())))
              )::int,
              86400
            ) AS "retryAfter"
          FROM server_extension_operations
          WHERE created_at >= clock_timestamp() - interval '24 hours'
        `);
        const dailyCount = Number(dailyRows[0]?.count ?? 0);
        const dailyRetry = Number(dailyRows[0]?.retryAfter ?? 86400);
        const enrolledRows = await tx.execute<{ count: number }>(sql`
          SELECT count(*)::int AS count FROM server_extension_enrollments
        `);
        const resources = evaluateExtensionAdmissionResources({
          enrolledServers: Number(enrolledRows[0]?.count ?? 0),
          slots: context.items.length,
          activeJars: context.items.filter((item) => item.state === 'enabled').length,
          jarBytes,
          admittedOperationsToday: dailyCount,
        });
        if (!resources.ok) {
          if (resources.reasons.includes('DAILY_OPERATION_CAP')) {
            throw extensionRateLimited(dailyRetry);
          }
          throw insufficientResources();
        }

        // A drain flipped while this transaction was acquiring fences must not
        // admit new work; nothing has been written yet, so the throw rolls
        // back an empty transaction (no audit/event is discarded).
        if (this.drain?.isDrained() === true) throw extensionUnavailable();

        await tx.execute(sql`
          INSERT INTO server_extension_operations (
            id, server_id, enrollment_id, actor_id, idempotency_key, action,
            package_id, release_id, backup_id, state, reason, request_id,
            refresh_row_id, access_expires_at, intent_hash, catalog_revision,
            d8_receipt, d8_receipt_sha256,
            target_container_id, worker_slot_key, deadline_at, created_at, updated_at
          ) VALUES (
            ${operationId}, ${serverId}, ${context.enrollmentId}, ${userId},
            ${request.idempotencyKey}, ${request.action}, ${request.packageId},
            ${request.releaseId ?? null}, ${request.backupId ?? null}, 'ADMITTED',
            NULL, ${requestId}, ${refreshSession.refreshRowId},
            to_timestamp(${accessExpiresAtMs} / 1000.0), ${intentHash},
            ${context.catalogSha256},
            ${d8Verification?.ok ? JSON.stringify(d8Verification.receipt) : null}::text::jsonb,
            ${d8Verification?.ok ? d8Verification.receiptSha256 : null},
            ${context.targetContainerId}, ${workerSlotKey},
            LEAST(
              clock_timestamp() + (${EXTENSIONS_WORKER_LEASE_MS} * interval '1 millisecond'),
              to_timestamp(${accessExpiresAtMs} / 1000.0),
              to_timestamp(${refreshSession.refreshExp} / 1000.0)
            ),
            clock_timestamp(), clock_timestamp()
          )
        `);
        await this.audit.record(
          {
            actor: userActor(userId),
            action: AUDIT_ACTIONS.serverExtensionIntent,
            targetType: AUDIT_TARGET_TYPES.serverExtensionOperation,
            targetId: operationId,
            outcome: 'SUCCESS',
            requestId,
            metadata: { action: request.action, state: 'ADMITTED' },
          },
          tx,
        );
        await this.events.emit(
          {
            type: SYSTEM_EVENT_TYPES.serverExtensionOperationChanged,
            targetType: AUDIT_TARGET_TYPES.serverExtensionOperation,
            targetId: operationId,
            actor: userActor(userId),
            requestId,
            payload: { action: request.action, from: 'NONE', to: 'ADMITTED' },
          },
          tx,
        );
        return {
          created: true as const,
          row: { id: operationId, intentHash, state: 'ADMITTED' },
        };
      });
      if (!outcome.created) return this.replayResult(outcome.row, intentHash);
      return this.result(202, outcome.row.id, 'ADMITTED');
    } catch (error) {
      if (isPostgresUniqueViolation(error)) {
        const parsed = parsePostgresError(error);
        if (parsed?.constraint === 'server_extension_operations_idempotency_unique') {
          const replay = await this.findReplayRow(userId, serverId, request.idempotencyKey);
          if (replay !== undefined) return this.replayResult(replay, intentHash);
          throw extensionIdempotencyConflict();
        }
        throw extensionBusy();
      }
      throw error;
    }
  }

  /**
   * Bounded retention cleanup (design §5): normal terminal replay/status rows
   * expire after 7 days via the indexed (finished_at, id) terminal index; rows
   * beyond 256 terminal rows keep only the newest. Unresolved active/AMBIGUOUS
   * rows are never aged out. No worker or effect is invoked.
   */
  async cleanupRetention(limit: number = EXTENSIONS_OPERATION_CLEANUP_BATCH): Promise<{
    readonly deleted: number;
  }> {
    if (!this.boot.writesEnabled) return { deleted: 0 };
    const bounded =
      Number.isSafeInteger(limit) && limit > 0
        ? Math.min(limit, EXTENSIONS_OPERATION_CLEANUP_BATCH)
        : EXTENSIONS_OPERATION_CLEANUP_BATCH;
    return this.db.transaction(async (tx) => {
      await setClaimLockBudget(tx, 250, 5_000);
      await lockLifecycle(tx);
      const expired = await tx.execute<{ id: string }>(sql`
        WITH victims AS (
          SELECT id FROM server_extension_operations
          WHERE state IN ('SUCCEEDED','FAILED','RESOLVED')
            AND finished_at IS NOT NULL
            AND finished_at < clock_timestamp() - interval '7 days'
          ORDER BY finished_at, id
          LIMIT ${bounded}
        )
        DELETE FROM server_extension_operations op
        USING victims
        WHERE op.id = victims.id
        RETURNING op.id
      `);
      let deleted = expired.length;
      const remaining = bounded - deleted;
      if (remaining > 0) {
        const overCap = await tx.execute<{ id: string }>(sql`
          WITH ranked AS (
            SELECT id FROM server_extension_operations
            WHERE state IN ('SUCCEEDED','FAILED','RESOLVED')
              AND finished_at IS NOT NULL
            ORDER BY finished_at DESC, id DESC
            OFFSET ${EXTENSIONS_OPERATION_RETAINED_ROWS}
            LIMIT ${remaining}
          )
          DELETE FROM server_extension_operations op
          USING ranked
          WHERE op.id = ranked.id
          RETURNING op.id
        `);
        deleted += overCap.length;
      }
      return { deleted };
    });
  }
}
