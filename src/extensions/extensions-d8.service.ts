/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import { Inject, Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import { AUDIT_ACTIONS, AUDIT_TARGET_TYPES, SYSTEM_EVENT_TYPES } from 'src/audit/audit-actions';
import { SYSTEM_ACTOR } from 'src/common/event-record';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { DockerService } from 'src/docker/docker.service';
import {
  lockLifecycle,
  lockServerRowForUpdate,
  setClaimLockBudget,
} from 'src/servers/lifecycle-fence';
import { SystemEventsService } from 'src/system-events/system-events.service';
import {
  EXTENSIONS_BOOT_SNAPSHOT,
  type ExtensionsBootSnapshot,
  resolveExtensionsBootSnapshot,
} from './extensions.config';
import {
  buildExtensionD8Receipt,
  D8_CLOCK_MAX_SKEW_MS,
  type D8BackupEvidence,
  type D8ContainerEvidence,
  type ExtensionD8Receipt,
  evaluateD8BackupEvidence,
  evaluateExtensionStoppedTarget,
  extensionD8ReceiptSha256,
  parseExtensionD8Receipt,
} from './extensions.d8';
import { isSupportedExtensionProfile, sameExtensionProfile } from './extensions.profiles';
import {
  type ExtensionContainerReadinessInspect,
  type ExtensionHealthProbe,
  type ExtensionReadinessRefusal,
  evaluateExtensionReadiness,
} from './extensions.readiness';
import { EXTENSIONS_MAX_JAR_BYTES } from './extensions.resources';
import type { ExtensionProfilePin } from './extensions-control';
import {
  type ExtensionCatalogRelease,
  type ExtensionHostRecord,
  isCanonicalExtensionUuid,
} from './extensions-control';
import {
  EXTENSIONS_CUSTODY_MEMORY_BYTES,
  EXTENSIONS_CUSTODY_NANO_CPUS,
  EXTENSIONS_CUSTODY_PIDS,
  EXTENSIONS_CUSTODY_RECEIPT_MAX_BYTES,
  EXTENSIONS_CUSTODY_TIMEOUT_MS,
  type ExtensionCustodyReceipt,
  type ExtensionCustodyRequest,
  extensionCustodyBinds,
  extensionCustodyContainerName,
  extensionCustodyEnv,
  extensionCustodyLabels,
  isKnownExtensionCustodyHelperReason,
  isValidExtensionCustodyRequest,
  mapExtensionCustodyHelperRefusal,
  parseExtensionCustodyImage,
  parseExtensionCustodyPolicyRefusal,
  parseExtensionCustodyReceipt,
  parseExtensionCustodyReceiptLine,
  parseExtensionCustodyRoot,
  verifyExtensionCustodyInspect,
} from './extensions-custody';
import {
  EXTENSIONS_D8_VERIFY_MEMORY_BYTES,
  EXTENSIONS_D8_VERIFY_NANO_CPUS,
  EXTENSIONS_D8_VERIFY_PIDS,
  EXTENSIONS_D8_VERIFY_RECEIPT_MAX_BYTES,
  EXTENSIONS_D8_VERIFY_TIMEOUT_MS,
  type ExtensionD8VerifyReceipt,
  type ExtensionD8VerifyRequest,
  extensionD8PairDirHost,
  extensionD8VerifyContainerName,
  extensionD8VerifyEnv,
  extensionD8VerifyHelperRefusalIsUnavailable,
  extensionD8VerifyLabels,
  extensionD8VerifyPairBind,
  isValidExtensionD8VerifyRequest,
  parseExtensionD8BackupRoot,
  parseExtensionD8VerifyPolicyRefusal,
  parseExtensionD8VerifyReceipt,
  parseExtensionD8VerifyReceiptLine,
  verifyExtensionD8VerifyInspect,
} from './extensions-d8verify';
import {
  EXTENSIONS_INSPECTOR_IMAGE_ENV,
  SERVER_EXTENSIONS_STATE_DIR_ENV,
} from './extensions-inspector';

const errorName = (error: unknown): string =>
  error instanceof Error ? error.name : 'unknown_error';

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

export type ExtensionD8VerificationRefusal =
  | 'WRITES_DISABLED'
  | 'INVALID_REQUEST'
  | 'HOST_CUSTODY'
  | 'APPROVAL_REQUIRED'
  | 'BACKUP_REQUIRED'
  | 'CHECKPOINT_REQUIRED'
  | 'PREDECESSOR_PROTECTED'
  | 'UNAVAILABLE';

export type ExtensionD8Action = 'update' | 'remove' | 'rollback';

export type ExtensionStoppedTargetRefusal =
  | 'HOST_CUSTODY'
  | 'TARGET_BUSY'
  | 'TARGET_CHANGED'
  | 'CATALOG_UNAVAILABLE';

export type ExtensionStoppedTargetResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly refusal: ExtensionStoppedTargetRefusal };

export interface ExtensionD8VerifyInput {
  readonly operationId: string;
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly packageId: string;
  readonly releaseId?: string;
  readonly backupId: string;
  readonly action: ExtensionD8Action;
  readonly record: ExtensionHostRecord;
  readonly approvedReleases: readonly ExtensionCatalogRelease[];
}

/** Bounded binding snapshot rechecked inside the admission transaction. */
export interface ExtensionD8VerificationBinding {
  readonly operationId: string;
  readonly backupId: string;
  readonly packageId: string;
  readonly slotReleaseId: string;
  readonly checkpointReleaseId: string;
  readonly checkpointDigest: string;
  readonly checkpointBytes: number;
  readonly protectedUntilBoot: boolean;
  readonly predecessorReceiptSha256: string | null;
  readonly setRevision: string;
}

export type ExtensionD8VerificationResult =
  | {
      readonly ok: true;
      readonly receipt: ExtensionD8Receipt;
      readonly receiptSha256: string;
      readonly binding: ExtensionD8VerificationBinding;
      readonly checkedAtMs: number;
    }
  | { readonly ok: false; readonly refusal: ExtensionD8VerificationRefusal };

interface SlotQueryRow extends Record<string, unknown> {
  readonly releaseId: string;
  readonly digest: string;
  readonly sizeBytes: string;
  readonly state: string;
  readonly predecessorReleaseId: string | null;
  readonly predecessorEnabled: boolean | null;
  readonly predecessorBackupId: string | null;
  readonly predecessorReceiptSha256: string | null;
  readonly predecessorReceipt: unknown;
  readonly protectedUntilBoot: boolean;
}

interface SetQueryRow extends Record<string, unknown> {
  readonly revision: string;
  readonly verifiedBootGeneration: string | null;
}

interface BackupQueryRow extends Record<string, unknown> {
  readonly id: string;
  readonly serverId: string;
  readonly status: string;
  readonly containerIdAtClaim: string | null;
  readonly minecraftVersionAtClaim: string;
  readonly createdAt: Date | string | null;
  readonly startedAt: Date | string | null;
  readonly finishedAt: Date | string | null;
  readonly archiveBytes: string | null;
  readonly sourceBytes: string | null;
  readonly largestFileBytes: string | null;
  readonly entryCount: number | null;
  readonly archiveSha256: string | null;
  readonly manifestSha256: string | null;
}

const isoFromDbValue = (value: Date | string | null): string | null => {
  if (value === null) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
};

const parseTimeMs = (value: string | null): number | null => {
  if (value === null || value.length === 0 || value === '0001-01-01T00:00:00Z') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const parseStoredExtensionD8Receipt = (raw: unknown): ExtensionD8Receipt | null => {
  if (typeof raw !== 'string') return parseExtensionD8Receipt(raw);
  try {
    return parseExtensionD8Receipt(JSON.parse(raw));
  } catch {
    return null;
  }
};

const parsePositiveCount = (raw: string | number | null): number | null => {
  if (raw === null) return null;
  const parsed = typeof raw === 'number' ? raw : Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
};

export interface ExtensionD8BootCasInput {
  readonly serverId: string;
  readonly profile: ExtensionProfilePin;
  readonly expectedContainerId: string;
  readonly inspect: ExtensionContainerReadinessInspect;
  readonly probe: ExtensionHealthProbe;
  readonly reinspect: ExtensionContainerReadinessInspect;
  readonly prestartSetRevision: string | null;
}

export type ExtensionD8BootCasResult =
  | { readonly ok: true; readonly verifiedBootGeneration: string; readonly retired: number }
  | {
      readonly ok: false;
      readonly reason: ExtensionReadinessRefusal | 'REVISION_CHANGED' | 'UNAVAILABLE';
    };

interface MutableReceiptFields {
  serverId: string;
  enrollmentId: string;
  operationId: string;
  backupId: string;
  packageId: string;
  releaseId: string;
  jarSha256: string;
  jarBytes: number;
  minecraftVersion: string;
  bindingGeneration: string;
  containerId: string;
  startedAt: string;
  finishedAt: string;
  archiveSha256: string;
  manifestSha256: string;
  archiveBytes: number;
  sourceBytes: number;
  largestFileBytes: number;
  entries: number;
  archiveDevice: string;
  archiveInode: string;
  manifestDevice: string;
  manifestInode: string;
  predecessorReceiptSha256: string | null;
  verifiedAt: string;
}

type HelperVerifyOutcome =
  | { readonly ok: true; readonly receipt: ExtensionD8VerifyReceipt }
  | { readonly ok: false; readonly refusal: 'BACKUP_REQUIRED' | 'UNAVAILABLE' | 'INVALID_REQUEST' };

type CheckpointVerifyOutcome =
  | { readonly ok: true; readonly receipt: ExtensionCustodyReceipt }
  | {
      readonly ok: false;
      readonly refusal: 'CHECKPOINT_REQUIRED' | 'UNAVAILABLE' | 'INVALID_REQUEST';
    };

/**
 * Item 14 Gate B increment 7: dispatch-time D-8 pair verification, verified
 * receipt/checkpoint persistence support, update/remove/rollback gating and
 * the verified boot CAS (flag-off, no effect dispatch).
 *
 * All filesystem/helper/Docker I/O happens outside SQL transactions; the
 * narrow one-shot `verify-pair` helper mode never opens the long-lived D-8
 * `Store` or takes the shared helper flock. The checkpoint leaf is reverified
 * through the existing `custody verify` helper mode (no inbox/archive
 * fallback). Every refusal is a bounded typed code; no paths or digests leak.
 */
@Injectable()
export class ExtensionsD8Service {
  private readonly logger = new Logger('ExtensionsD8');
  private readonly boot: ExtensionsBootSnapshot;

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly configService: ConfigService,
    @Optional()
    @Inject(EXTENSIONS_BOOT_SNAPSHOT)
    boot?: ExtensionsBootSnapshot,
    @Optional() @Inject(DockerService) private readonly dockerService?: DockerService | null,
    @Optional() @Inject(AuditService) private readonly audit?: AuditService,
    @Optional() @Inject(SystemEventsService) private readonly events?: SystemEventsService,
  ) {
    this.boot = boot ?? resolveExtensionsBootSnapshot(configService);
  }

  private dockerAvailable(): DockerService | null {
    return this.dockerService === undefined || this.dockerService === null
      ? null
      : this.dockerService;
  }

  private helperImage(): string | null {
    return parseExtensionCustodyImage(
      this.configService.get<string>(EXTENSIONS_INSPECTOR_IMAGE_ENV),
    );
  }

  /**
   * Fresh exact Docker stopped-target proof required before every publish
   * action (P1-06): the enrolled host binding and container id must match the
   * trusted record, and the live daemon must report a genuinely stopped
   * managed container (`exited`, no PID, not paused/restarting/dead, restart
   * policy `no`) with a real completed run tuple. No backup age or
   * current-run comparison happens here; the historical D-8 receipt exemption
   * stays limited to the rollback backup evidence itself.
   */
  async verifyStoppedTarget(input: {
    readonly serverId: string;
    readonly containerId: string;
    readonly record: ExtensionHostRecord;
  }): Promise<ExtensionStoppedTargetResult> {
    const record = input.record;
    if (
      !isCanonicalExtensionUuid(input.serverId) ||
      !SHA256_PATTERN.test(input.containerId) ||
      record.serverId !== input.serverId ||
      record.containerId !== input.containerId ||
      record.state !== 'active' ||
      record.recoveryHold ||
      !isSupportedExtensionProfile(record.profile)
    ) {
      return { ok: false, refusal: 'HOST_CUSTODY' };
    }
    const docker = this.dockerAvailable();
    if (docker === null) return { ok: false, refusal: 'CATALOG_UNAVAILABLE' };
    let run: Awaited<ReturnType<DockerService['inspectContainerRunEvidence']>>;
    try {
      run = await docker.inspectContainerRunEvidence(input.containerId);
    } catch (error) {
      this.logger.warn(`stopped target inspect failed: ${errorName(error)}`);
      return { ok: false, refusal: 'CATALOG_UNAVAILABLE' };
    }
    const evidence: D8ContainerEvidence = {
      containerId: run.id,
      expectedContainerId: input.containerId,
      managedLabel: run.managedLabel,
      serverIdLabel: run.serverIdLabel,
      expectedServerId: input.serverId,
      running: run.running,
      paused: run.paused,
      restarting: run.restarting,
      dead: run.dead,
      status: run.status,
      pid: run.pid,
      restartPolicyName: run.restartPolicyName,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
    };
    const decision = evaluateExtensionStoppedTarget(evidence);
    if (decision.ok) return { ok: true };
    if (decision.reason === 'NOT_STOPPED') return { ok: false, refusal: 'TARGET_BUSY' };
    if (decision.reason === 'TARGET_MISMATCH') return { ok: false, refusal: 'HOST_CUSTODY' };
    return { ok: false, refusal: 'TARGET_CHANGED' };
  }

  /**
   * Verifies the exact predecessor/checkpoint D-8 evidence for one
   * update/remove/rollback transition: stopped run proof (or historical
   * receipt for rollback), fresh pair verification through the narrow dirfd
   * helper mode and reverified sealed off-tree checkpoint bytes. No SQL
   * transaction or lock is held across any helper/Docker I/O.
   */
  async verifyTransitionBackup(
    input: ExtensionD8VerifyInput,
  ): Promise<ExtensionD8VerificationResult> {
    if (!this.boot.writesEnabled) return { ok: false, refusal: 'WRITES_DISABLED' };
    if (
      !isCanonicalExtensionUuid(input.operationId) ||
      !isCanonicalExtensionUuid(input.serverId) ||
      !isCanonicalExtensionUuid(input.enrollmentId) ||
      !isCanonicalExtensionUuid(input.packageId) ||
      !isCanonicalExtensionUuid(input.backupId) ||
      (input.releaseId !== undefined && !isCanonicalExtensionUuid(input.releaseId))
    ) {
      return { ok: false, refusal: 'INVALID_REQUEST' };
    }
    if (input.action !== 'update' && input.action !== 'remove' && input.action !== 'rollback') {
      return { ok: false, refusal: 'INVALID_REQUEST' };
    }
    const record = input.record;
    if (
      record.serverId !== input.serverId ||
      record.enrollmentId !== input.enrollmentId ||
      record.state !== 'active' ||
      record.recoveryHold ||
      !isSupportedExtensionProfile(record.profile) ||
      !SHA256_PATTERN.test(record.containerId)
    ) {
      return { ok: false, refusal: 'HOST_CUSTODY' };
    }

    // 1) Bounded DB reads (no transaction or lock across helper/Docker work).
    let slot: SlotQueryRow | undefined;
    let set: SetQueryRow | undefined;
    let backup: BackupQueryRow | undefined;
    let dbNowIso: string;
    try {
      const slotRows = await this.db.execute<SlotQueryRow>(sql`
        SELECT release_id::text AS "releaseId", digest, size_bytes::text AS "sizeBytes", state,
               predecessor_release_id::text AS "predecessorReleaseId",
               predecessor_enabled AS "predecessorEnabled",
               predecessor_backup_id::text AS "predecessorBackupId",
               predecessor_receipt_sha256 AS "predecessorReceiptSha256",
               predecessor_receipt AS "predecessorReceipt",
               protected_until_boot AS "protectedUntilBoot"
        FROM server_extensions
        WHERE server_id = ${input.serverId} AND package_id = ${input.packageId}
        LIMIT 1
      `);
      slot = slotRows[0];
      const setRows = await this.db.execute<SetQueryRow>(sql`
        SELECT revision, verified_boot_generation AS "verifiedBootGeneration"
        FROM server_extension_sets
        WHERE server_id = ${input.serverId}
        LIMIT 1
      `);
      set = setRows[0];
      const backupRows = await this.db.execute<BackupQueryRow>(sql`
        SELECT id::text AS id, server_id AS "serverId", status,
               container_id_at_claim AS "containerIdAtClaim",
               minecraft_version_at_claim AS "minecraftVersionAtClaim",
               created_at AS "createdAt",
               started_at AS "startedAt", finished_at AS "finishedAt",
               archive_bytes::text AS "archiveBytes", source_bytes::text AS "sourceBytes",
               largest_file_bytes::text AS "largestFileBytes", entry_count AS "entryCount",
               archive_sha256 AS "archiveSha256", manifest_sha256 AS "manifestSha256"
        FROM server_backups
        WHERE id = ${input.backupId} AND server_id = ${input.serverId}
        LIMIT 1
      `);
      backup = backupRows[0];
      const nowRows = await this.db.execute<{ now: Date | string }>(sql`
        SELECT clock_timestamp() AS now
      `);
      const nowValue = isoFromDbValue(nowRows[0]?.now ?? null);
      if (nowValue === null) return { ok: false, refusal: 'UNAVAILABLE' };
      dbNowIso = nowValue;
    } catch (error) {
      this.logger.warn(`d8 evidence read failed: ${errorName(error)}`);
      return { ok: false, refusal: 'UNAVAILABLE' };
    }
    if (slot === undefined || set === undefined)
      return { ok: false, refusal: 'CHECKPOINT_REQUIRED' };

    // 2) Predecessor / checkpoint resolution and predecessor protection.
    let checkpointReleaseId: string;
    let checkpointDigest: string;
    let checkpointBytes: number;
    let predecessorReceiptSha256: string | null = null;
    let historicalReceipt: ExtensionD8Receipt | null = null;
    let tupleStartedAt: string;
    let tupleFinishedAt: string;

    if (input.action === 'update' || input.action === 'remove') {
      if (slot.state === 'removed') return { ok: false, refusal: 'CHECKPOINT_REQUIRED' };
      if (slot.protectedUntilBoot && set.verifiedBootGeneration !== set.revision) {
        return { ok: false, refusal: 'PREDECESSOR_PROTECTED' };
      }
      checkpointReleaseId = slot.releaseId;
      checkpointDigest = slot.digest;
      checkpointBytes = parsePositiveCount(slot.sizeBytes) ?? 0;
      if (
        !isCanonicalExtensionUuid(checkpointReleaseId) ||
        !SHA256_PATTERN.test(checkpointDigest) ||
        checkpointBytes < 1 ||
        checkpointBytes > EXTENSIONS_MAX_JAR_BYTES
      ) {
        return { ok: false, refusal: 'CHECKPOINT_REQUIRED' };
      }
      // If the predecessor release is still approved it must match the exact
      // recorded bytes; a revoked predecessor may be replaced without
      // reapproving unchanged surviving bytes.
      const approvedPredecessor = input.approvedReleases.find(
        (release) =>
          release.releaseId === checkpointReleaseId && release.packageId === input.packageId,
      );
      if (
        approvedPredecessor !== undefined &&
        (approvedPredecessor.sha256 !== checkpointDigest ||
          approvedPredecessor.bytes !== checkpointBytes)
      ) {
        return { ok: false, refusal: 'CHECKPOINT_REQUIRED' };
      }
      tupleStartedAt = '';
      tupleFinishedAt = '';
    } else {
      if (
        slot.predecessorReleaseId === null ||
        slot.predecessorEnabled === null ||
        slot.predecessorBackupId === null ||
        slot.predecessorReceiptSha256 === null ||
        slot.predecessorReceipt === null
      ) {
        return { ok: false, refusal: 'CHECKPOINT_REQUIRED' };
      }
      if (
        slot.predecessorBackupId !== input.backupId ||
        (input.releaseId !== undefined && input.releaseId !== slot.predecessorReleaseId)
      ) {
        return { ok: false, refusal: 'CHECKPOINT_REQUIRED' };
      }
      if (!SHA256_PATTERN.test(slot.predecessorReceiptSha256)) {
        return { ok: false, refusal: 'CHECKPOINT_REQUIRED' };
      }
      const parsedReceipt = parseStoredExtensionD8Receipt(slot.predecessorReceipt);
      if (parsedReceipt === null) return { ok: false, refusal: 'CHECKPOINT_REQUIRED' };
      if (extensionD8ReceiptSha256(parsedReceipt) !== slot.predecessorReceiptSha256) {
        return { ok: false, refusal: 'CHECKPOINT_REQUIRED' };
      }
      if (
        parsedReceipt.serverId !== input.serverId ||
        parsedReceipt.enrollmentId !== input.enrollmentId ||
        parsedReceipt.packageId !== input.packageId ||
        parsedReceipt.releaseId !== slot.predecessorReleaseId ||
        parsedReceipt.backupId !== input.backupId ||
        parsedReceipt.bindingGeneration !== record.bindingGeneration ||
        parsedReceipt.containerId !== record.containerId
      ) {
        return { ok: false, refusal: 'CHECKPOINT_REQUIRED' };
      }
      const approvedPredecessor = input.approvedReleases.find(
        (release) =>
          release.releaseId === slot.predecessorReleaseId && release.packageId === input.packageId,
      );
      if (approvedPredecessor === undefined) return { ok: false, refusal: 'APPROVAL_REQUIRED' };
      if (!sameExtensionProfile(approvedPredecessor.profile, record.profile)) {
        return { ok: false, refusal: 'APPROVAL_REQUIRED' };
      }
      if (
        parsedReceipt.jarSha256 !== approvedPredecessor.sha256 ||
        parsedReceipt.jarBytes !== approvedPredecessor.bytes
      ) {
        return { ok: false, refusal: 'CHECKPOINT_REQUIRED' };
      }
      checkpointReleaseId = slot.predecessorReleaseId;
      checkpointDigest = approvedPredecessor.sha256;
      checkpointBytes = approvedPredecessor.bytes;
      if (
        !SHA256_PATTERN.test(checkpointDigest) ||
        checkpointBytes < 1 ||
        checkpointBytes > EXTENSIONS_MAX_JAR_BYTES
      ) {
        return { ok: false, refusal: 'CHECKPOINT_REQUIRED' };
      }
      predecessorReceiptSha256 = slot.predecessorReceiptSha256;
      historicalReceipt = parsedReceipt;
      tupleStartedAt = parsedReceipt.startedAt;
      tupleFinishedAt = parsedReceipt.finishedAt;
    }

    if (
      input.releaseId !== undefined &&
      input.action === 'update' &&
      input.releaseId === checkpointReleaseId
    ) {
      return { ok: false, refusal: 'INVALID_REQUEST' };
    }

    // 3) Trusted backup row evidence.
    if (backup === undefined || backup.serverId !== input.serverId) {
      return { ok: false, refusal: 'BACKUP_REQUIRED' };
    }
    const archiveBytes = parsePositiveCount(backup.archiveBytes);
    const sourceBytes = parsePositiveCount(backup.sourceBytes);
    const largestFileBytes = parsePositiveCount(backup.largestFileBytes);
    const entries = parsePositiveCount(backup.entryCount);
    const backupCreatedIso = isoFromDbValue(backup.createdAt);
    const backupStartedIso = isoFromDbValue(backup.startedAt);
    const backupFinishedIso = isoFromDbValue(backup.finishedAt);
    if (
      backup.status !== 'SUCCEEDED' ||
      backup.containerIdAtClaim !== record.containerId ||
      backup.minecraftVersionAtClaim !== record.profile.minecraftVersion ||
      backup.archiveSha256 === null ||
      backup.manifestSha256 === null ||
      !SHA256_PATTERN.test(backup.archiveSha256) ||
      !SHA256_PATTERN.test(backup.manifestSha256) ||
      archiveBytes === null ||
      sourceBytes === null ||
      largestFileBytes === null ||
      entries === null ||
      backupCreatedIso === null ||
      backupStartedIso === null ||
      backupFinishedIso === null
    ) {
      return { ok: false, refusal: 'BACKUP_REQUIRED' };
    }

    const dbNowMs = parseTimeMs(dbNowIso);
    const nodeNowMs = Date.now();
    const attestedMs = parseTimeMs(record.attestedAt);

    if (input.action === 'update' || input.action === 'remove') {
      // 4a) Current stopped-run proof (design §3 D-8 evidence).
      const docker = this.dockerAvailable();
      if (docker === null) return { ok: false, refusal: 'UNAVAILABLE' };
      let run: Awaited<ReturnType<DockerService['inspectContainerRunEvidence']>>;
      try {
        run = await docker.inspectContainerRunEvidence(record.containerId);
      } catch (error) {
        this.logger.warn(`d8 container inspect failed: ${errorName(error)}`);
        return { ok: false, refusal: 'UNAVAILABLE' };
      }
      const containerEvidence: D8ContainerEvidence = {
        containerId: run.id,
        expectedContainerId: record.containerId,
        managedLabel: run.managedLabel,
        serverIdLabel: run.serverIdLabel,
        expectedServerId: input.serverId,
        running: run.running,
        paused: run.paused,
        restarting: run.restarting,
        dead: run.dead,
        status: run.status,
        pid: run.pid,
        restartPolicyName: run.restartPolicyName,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
      };
      const runStartedMs = parseTimeMs(run.startedAt);
      const runFinishedMs = parseTimeMs(run.finishedAt);
      const backupStartedMs = parseTimeMs(backupStartedIso);
      const backupFinishedMs = parseTimeMs(backupFinishedIso);
      const clockContinuityKnown =
        dbNowMs !== null &&
        attestedMs !== null &&
        attestedMs <= dbNowMs &&
        Math.abs(nodeNowMs - dbNowMs) <= D8_CLOCK_MAX_SKEW_MS &&
        runStartedMs !== null &&
        runFinishedMs !== null &&
        backupStartedMs !== null &&
        backupFinishedMs !== null &&
        runStartedMs <= dbNowMs &&
        runFinishedMs <= dbNowMs &&
        backupStartedMs <= dbNowMs &&
        backupFinishedMs <= dbNowMs;
      const backupEvidence: D8BackupEvidence = {
        backupId: backup.id,
        serverId: backup.serverId,
        expectedServerId: input.serverId,
        status: backup.status,
        containerIdAtClaim: backup.containerIdAtClaim,
        startedAt: backupStartedIso,
        finishedAt: backupFinishedIso,
        dispatchAt: backupCreatedIso,
        bindingAttestedAt: record.attestedAt,
        dbNow: dbNowIso,
        clockContinuityKnown,
      };
      const decision = evaluateD8BackupEvidence(containerEvidence, backupEvidence);
      if (!decision.ok) return { ok: false, refusal: 'BACKUP_REQUIRED' };
      tupleStartedAt = run.startedAt;
      tupleFinishedAt = run.finishedAt;
    } else {
      // 4b) Historical checkpoint receipt: same binding and matching current
      // backup row/evidence, without the 24h or current-run comparison.
      if (historicalReceipt === null) return { ok: false, refusal: 'CHECKPOINT_REQUIRED' };
      if (dbNowMs === null || attestedMs === null || attestedMs > dbNowMs) {
        return { ok: false, refusal: 'CHECKPOINT_REQUIRED' };
      }
      const historicalVerifiedMs = parseTimeMs(historicalReceipt.verifiedAt);
      if (historicalVerifiedMs === null || historicalVerifiedMs > dbNowMs) {
        return { ok: false, refusal: 'CHECKPOINT_REQUIRED' };
      }
      if (
        historicalReceipt.serverId !== input.serverId ||
        historicalReceipt.enrollmentId !== input.enrollmentId ||
        historicalReceipt.packageId !== input.packageId ||
        historicalReceipt.releaseId !== checkpointReleaseId ||
        historicalReceipt.backupId !== backup.id ||
        historicalReceipt.bindingGeneration !== record.bindingGeneration ||
        historicalReceipt.containerId !== record.containerId ||
        historicalReceipt.archiveSha256 !== backup.archiveSha256 ||
        historicalReceipt.manifestSha256 !== backup.manifestSha256 ||
        historicalReceipt.archiveBytes !== archiveBytes ||
        historicalReceipt.sourceBytes !== sourceBytes ||
        historicalReceipt.largestFileBytes !== largestFileBytes ||
        historicalReceipt.entries !== entries ||
        historicalReceipt.minecraftVersion !== backup.minecraftVersionAtClaim
      ) {
        return { ok: false, refusal: 'BACKUP_REQUIRED' };
      }
      tupleStartedAt = historicalReceipt.startedAt;
      tupleFinishedAt = historicalReceipt.finishedAt;
    }

    // 5) Fresh pair verification through the narrow pair-dirfd helper mode.
    const backupRoot = parseExtensionD8BackupRoot(
      this.configService.get<string>('FS_BACKUP_PATH_HOST'),
    );
    const stateRoot = parseExtensionCustodyRoot(
      this.configService.get<string>(SERVER_EXTENSIONS_STATE_DIR_ENV),
    );
    const image = this.helperImage();
    const docker = this.dockerAvailable();
    if (backupRoot === null || stateRoot === null || image === null || docker === null) {
      return { ok: false, refusal: 'UNAVAILABLE' };
    }
    const pairDirHost = extensionD8PairDirHost({
      backupRoot,
      serverId: input.serverId,
      backupId: input.backupId,
    });
    if (pairDirHost === null) return { ok: false, refusal: 'INVALID_REQUEST' };
    const verifyRequest: ExtensionD8VerifyRequest = {
      serverId: input.serverId,
      backupId: input.backupId,
      enrollmentId: input.enrollmentId,
      operationId: input.operationId,
      minecraftVersion: record.profile.minecraftVersion,
      archiveBytes,
      sourceBytes,
      largestFileBytes,
      entries,
      archiveSha256: backup.archiveSha256,
      manifestSha256: backup.manifestSha256,
      pairDirHost,
    };
    if (!isValidExtensionD8VerifyRequest(verifyRequest)) {
      return { ok: false, refusal: 'INVALID_REQUEST' };
    }
    const pairVerify = await this.runPairVerifyHelper(verifyRequest, image, docker);
    if (!pairVerify.ok) {
      return {
        ok: false,
        refusal: pairVerify.refusal === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'BACKUP_REQUIRED',
      };
    }

    // 6) Reverify the exact sealed off-tree checkpoint copy (no inbox/archive
    //    fallback; substitution or missing bytes refuse).
    const checkpointRequest: ExtensionCustodyRequest = {
      verb: 'verify',
      serverId: input.serverId,
      enrollmentId: input.enrollmentId,
      operationId: input.operationId,
      packageId: input.packageId,
      releaseId: checkpointReleaseId,
      sha256: checkpointDigest,
      bytes: checkpointBytes,
      phase: 'STAGED',
      expected: null,
      actual: null,
      inboxRoot: null,
      stateRoot,
    };
    if (!isValidExtensionCustodyRequest(checkpointRequest)) {
      return { ok: false, refusal: 'INVALID_REQUEST' };
    }
    const checkpointVerify = await this.runCheckpointVerifyHelper(checkpointRequest, image, docker);
    if (!checkpointVerify.ok) {
      return {
        ok: false,
        refusal:
          checkpointVerify.refusal === 'CHECKPOINT_REQUIRED'
            ? 'CHECKPOINT_REQUIRED'
            : 'UNAVAILABLE',
      };
    }

    // 7) Build and validate the typed receipt bound to server/enrollment/op/
    //    backup pair identity.
    const fields: MutableReceiptFields = {
      serverId: input.serverId,
      enrollmentId: input.enrollmentId,
      operationId: input.operationId,
      backupId: input.backupId,
      packageId: input.packageId,
      releaseId: checkpointReleaseId,
      jarSha256: checkpointDigest,
      jarBytes: checkpointBytes,
      minecraftVersion: record.profile.minecraftVersion,
      bindingGeneration: record.bindingGeneration,
      containerId: record.containerId,
      startedAt: tupleStartedAt,
      finishedAt: tupleFinishedAt,
      archiveSha256: backup.archiveSha256,
      manifestSha256: backup.manifestSha256,
      archiveBytes,
      sourceBytes,
      largestFileBytes,
      entries,
      archiveDevice: pairVerify.receipt.archiveDevice,
      archiveInode: pairVerify.receipt.archiveInode,
      manifestDevice: pairVerify.receipt.manifestDevice,
      manifestInode: pairVerify.receipt.manifestInode,
      predecessorReceiptSha256,
      verifiedAt: dbNowIso,
    };
    const receipt = buildExtensionD8Receipt(fields);
    if (receipt === null) return { ok: false, refusal: 'INVALID_REQUEST' };
    return {
      ok: true,
      receipt,
      receiptSha256: extensionD8ReceiptSha256(receipt),
      binding: {
        operationId: input.operationId,
        backupId: input.backupId,
        packageId: input.packageId,
        slotReleaseId: slot.releaseId,
        checkpointReleaseId,
        checkpointDigest,
        checkpointBytes,
        protectedUntilBoot: slot.protectedUntilBoot,
        predecessorReceiptSha256: slot.predecessorReceiptSha256,
        setRevision: set.revision,
      },
      checkedAtMs: Date.now(),
    };
  }

  private async runPairVerifyHelper(
    request: ExtensionD8VerifyRequest,
    image: string,
    docker: DockerService,
  ): Promise<HelperVerifyOutcome> {
    const labels = extensionD8VerifyLabels(request);
    const bind = extensionD8VerifyPairBind(request.pairDirHost);
    let containerId: string | null = null;
    try {
      try {
        containerId = await docker.createRestoreContainer({
          name: extensionD8VerifyContainerName(request.operationId),
          image,
          cmd: ['verify-pair'],
          env: extensionD8VerifyEnv(request),
          labels,
          binds: [bind],
          memoryBytes: EXTENSIONS_D8_VERIFY_MEMORY_BYTES,
          nanoCpus: EXTENSIONS_D8_VERIFY_NANO_CPUS,
          pidsLimit: EXTENSIONS_D8_VERIFY_PIDS,
        });
      } catch (error) {
        this.logger.warn(`d8 verify helper create failed: ${errorName(error)}`);
        return { ok: false, refusal: 'UNAVAILABLE' };
      }
      try {
        await docker.startContainer(containerId);
      } catch (error) {
        this.logger.warn(`d8 verify helper start failed: ${errorName(error)}`);
        return { ok: false, refusal: 'UNAVAILABLE' };
      }
      let exitCode: number;
      try {
        const wait = await docker.waitRestoreContainer(
          containerId,
          EXTENSIONS_D8_VERIFY_TIMEOUT_MS,
        );
        exitCode = wait.exitCode;
      } catch (error) {
        if (error instanceof ServiceUnavailableException) {
          return { ok: false, refusal: 'UNAVAILABLE' };
        }
        this.logger.warn(`d8 verify helper wait failed: ${errorName(error)}`);
        return { ok: false, refusal: 'UNAVAILABLE' };
      }
      let inspect: Awaited<ReturnType<DockerService['inspectRestoreContainer']>>;
      try {
        inspect = await docker.inspectRestoreContainer(containerId);
      } catch (error) {
        this.logger.warn(`d8 verify helper inspect failed: ${errorName(error)}`);
        return { ok: false, refusal: 'UNAVAILABLE' };
      }
      if (!verifyExtensionD8VerifyInspect(inspect, { image, labels, bind })) {
        this.logger.warn('d8 verify helper identity proof failed');
        return { ok: false, refusal: 'UNAVAILABLE' };
      }
      let logs = '';
      try {
        logs = await docker.readRestoreContainerLogs(
          containerId,
          inspect.startedAt === '' ? new Date(0).toISOString() : inspect.startedAt,
          EXTENSIONS_D8_VERIFY_RECEIPT_MAX_BYTES,
        );
      } catch (error) {
        this.logger.warn(`d8 verify helper receipt read failed: ${errorName(error)}`);
        return { ok: false, refusal: 'UNAVAILABLE' };
      }
      if (exitCode !== 0) {
        const refused = parseExtensionD8VerifyPolicyRefusal(logs);
        if (refused !== null) {
          return {
            ok: false,
            refusal: extensionD8VerifyHelperRefusalIsUnavailable(refused)
              ? 'UNAVAILABLE'
              : 'BACKUP_REQUIRED',
          };
        }
        return { ok: false, refusal: 'UNAVAILABLE' };
      }
      const line = parseExtensionD8VerifyReceiptLine(logs);
      if (line === null) return { ok: false, refusal: 'UNAVAILABLE' };
      const parsed = parseExtensionD8VerifyReceipt(line, request);
      if (parsed.kind === 'ok') return { ok: true, receipt: parsed.receipt };
      if (parsed.kind === 'refused') {
        return {
          ok: false,
          refusal: extensionD8VerifyHelperRefusalIsUnavailable(parsed.reason)
            ? 'UNAVAILABLE'
            : 'BACKUP_REQUIRED',
        };
      }
      return { ok: false, refusal: 'BACKUP_REQUIRED' };
    } finally {
      if (containerId !== null) {
        try {
          await docker.removeContainer(containerId, true);
        } catch (error) {
          this.logger.warn(`d8 verify helper cleanup failed: ${errorName(error)}`);
        }
      }
    }
  }

  private async runCheckpointVerifyHelper(
    request: ExtensionCustodyRequest,
    image: string,
    docker: DockerService,
  ): Promise<CheckpointVerifyOutcome> {
    const labels = extensionCustodyLabels(request);
    const binds = extensionCustodyBinds(request);
    let containerId: string | null = null;
    try {
      try {
        containerId = await docker.createRestoreContainer({
          name: extensionCustodyContainerName(request.operationId),
          image,
          cmd: ['custody', 'verify'],
          env: extensionCustodyEnv(request),
          labels,
          binds: [...binds],
          memoryBytes: EXTENSIONS_CUSTODY_MEMORY_BYTES,
          nanoCpus: EXTENSIONS_CUSTODY_NANO_CPUS,
          pidsLimit: EXTENSIONS_CUSTODY_PIDS,
        });
      } catch (error) {
        this.logger.warn(`checkpoint verify helper create failed: ${errorName(error)}`);
        return { ok: false, refusal: 'UNAVAILABLE' };
      }
      try {
        await docker.startContainer(containerId);
      } catch (error) {
        this.logger.warn(`checkpoint verify helper start failed: ${errorName(error)}`);
        return { ok: false, refusal: 'UNAVAILABLE' };
      }
      let exitCode: number;
      try {
        const wait = await docker.waitRestoreContainer(containerId, EXTENSIONS_CUSTODY_TIMEOUT_MS);
        exitCode = wait.exitCode;
      } catch (error) {
        if (error instanceof ServiceUnavailableException) {
          return { ok: false, refusal: 'UNAVAILABLE' };
        }
        this.logger.warn(`checkpoint verify helper wait failed: ${errorName(error)}`);
        return { ok: false, refusal: 'UNAVAILABLE' };
      }
      let inspect: Awaited<ReturnType<DockerService['inspectRestoreContainer']>>;
      try {
        inspect = await docker.inspectRestoreContainer(containerId);
      } catch (error) {
        this.logger.warn(`checkpoint verify helper inspect failed: ${errorName(error)}`);
        return { ok: false, refusal: 'UNAVAILABLE' };
      }
      if (
        !verifyExtensionCustodyInspect(inspect, {
          image,
          labels,
          binds,
          env: extensionCustodyEnv(request),
          status: 'exited',
        })
      ) {
        this.logger.warn('checkpoint verify helper identity proof failed');
        return { ok: false, refusal: 'UNAVAILABLE' };
      }
      let logs = '';
      try {
        logs = await docker.readRestoreContainerLogs(
          containerId,
          inspect.startedAt === '' ? new Date(0).toISOString() : inspect.startedAt,
          EXTENSIONS_CUSTODY_RECEIPT_MAX_BYTES,
        );
      } catch (error) {
        this.logger.warn(`checkpoint verify helper receipt read failed: ${errorName(error)}`);
        return { ok: false, refusal: 'UNAVAILABLE' };
      }
      if (exitCode !== 0) {
        const refused = parseExtensionCustodyPolicyRefusal(logs);
        if (refused !== null && isKnownExtensionCustodyHelperReason(refused)) {
          const mapped = mapExtensionCustodyHelperRefusal(refused);
          if (
            mapped === 'SLOT_MISSING' ||
            mapped === 'DIGEST_MISMATCH' ||
            mapped === 'CUSTODY_UNSAFE'
          ) {
            return { ok: false, refusal: 'CHECKPOINT_REQUIRED' };
          }
          return {
            ok: false,
            refusal: mapped === 'INVALID_REQUEST' ? 'INVALID_REQUEST' : 'UNAVAILABLE',
          };
        }
        return { ok: false, refusal: 'UNAVAILABLE' };
      }
      const line = parseExtensionCustodyReceiptLine(logs);
      if (line === null) return { ok: false, refusal: 'UNAVAILABLE' };
      const parsed = parseExtensionCustodyReceipt(line, request);
      if (parsed.kind === 'ok') return { ok: true, receipt: parsed.receipt };
      if (parsed.kind === 'refused') {
        if (
          parsed.reason === 'STORE_MISSING' ||
          parsed.reason === 'STORE_HASH_MISMATCH' ||
          parsed.reason === 'STORE_SIZE_MISMATCH' ||
          parsed.reason === 'STORE_CHANGED'
        ) {
          return { ok: false, refusal: 'CHECKPOINT_REQUIRED' };
        }
        return { ok: false, refusal: 'UNAVAILABLE' };
      }
      return { ok: false, refusal: 'CHECKPOINT_REQUIRED' };
    } finally {
      if (containerId !== null) {
        try {
          await docker.removeContainer(containerId, true);
        } catch (error) {
          this.logger.warn(`checkpoint verify helper cleanup failed: ${errorName(error)}`);
        }
      }
    }
  }

  /**
   * Verified boot CAS (design §3 predecessor protection): accepts `healthy`
   * only through the pure readiness proof (fresh exit-0 probe from the same
   * container ID/image/StartedAt/PID, matching reinspect and the exact
   * prestart set revision), then CAS-records `verified_boot_generation` on
   * the exact set revision and retires protected predecessors in one short
   * transaction with the audit row and system event. Anything stale or
   * replaced never retires a checkpoint.
   */
  async applyVerifiedBootCas(input: ExtensionD8BootCasInput): Promise<ExtensionD8BootCasResult> {
    if (!isCanonicalExtensionUuid(input.serverId)) {
      return { ok: false, reason: 'UNAVAILABLE' };
    }
    if (
      input.prestartSetRevision === null ||
      !SHA256_PATTERN.test(input.prestartSetRevision) ||
      input.expectedContainerId.length === 0 ||
      !SHA256_PATTERN.test(input.expectedContainerId)
    ) {
      return { ok: false, reason: 'revision_changed' };
    }
    let currentRevision: string | null;
    try {
      const rows = await this.db.execute<{ revision: string }>(sql`
        SELECT revision FROM server_extension_sets WHERE server_id = ${input.serverId} LIMIT 1
      `);
      currentRevision = rows[0]?.revision ?? null;
    } catch (error) {
      this.logger.warn(`verified boot read failed: ${errorName(error)}`);
      return { ok: false, reason: 'UNAVAILABLE' };
    }
    const decision = evaluateExtensionReadiness({
      profile: input.profile,
      expectedContainerId: input.expectedContainerId,
      inspect: input.inspect,
      probe: input.probe,
      reinspect: input.reinspect,
      prestartSetRevision: input.prestartSetRevision,
      currentSetRevision: currentRevision,
      nowMs: Date.now(),
    });
    if (!decision.retire) return { ok: false, reason: decision.reason };
    try {
      const outcome = await this.db.transaction(async (tx) => {
        await setClaimLockBudget(tx);
        await lockLifecycle(tx);
        await lockServerRowForUpdate(tx, input.serverId);
        const updated = await tx.execute<{ serverId: string }>(sql`
          UPDATE server_extension_sets
          SET verified_boot_generation = ${decision.verifiedBootGeneration},
              updated_at = clock_timestamp()
          WHERE server_id = ${input.serverId}
            AND revision = ${decision.verifiedBootGeneration}
            AND (verified_boot_generation IS NULL OR verified_boot_generation <> ${decision.verifiedBootGeneration})
          RETURNING server_id AS "serverId"
        `);
        if (updated[0] === undefined) return { retired: null as number | null };
        const retiredRows = await tx.execute<{ packageId: string }>(sql`
          UPDATE server_extensions
          SET protected_until_boot = false, updated_at = clock_timestamp()
          WHERE server_id = ${input.serverId} AND protected_until_boot = true
          RETURNING package_id::text AS "packageId"
        `);
        const retired = retiredRows.length;
        if (this.audit !== undefined) {
          await this.audit.record(
            {
              actor: SYSTEM_ACTOR,
              action: AUDIT_ACTIONS.serverExtensionResult,
              targetType: AUDIT_TARGET_TYPES.serverExtensionEnrollment,
              targetId: input.serverId,
              outcome: 'SUCCESS',
              requestId: null,
              metadata: { stage: 'boot', outcome: 'SUCCESS' },
            },
            tx,
          );
        }
        if (this.events !== undefined) {
          await this.events.emit(
            {
              type: SYSTEM_EVENT_TYPES.serverExtensionOperationChanged,
              targetType: AUDIT_TARGET_TYPES.serverExtensionEnrollment,
              targetId: input.serverId,
              actor: SYSTEM_ACTOR,
              requestId: null,
              payload: { stage: 'boot', from: 'PROTECTED', to: 'VERIFIED' },
            },
            tx,
          );
        }
        return { retired };
      });
      if (outcome.retired === null) return { ok: false, reason: 'REVISION_CHANGED' };
      return {
        ok: true,
        verifiedBootGeneration: decision.verifiedBootGeneration,
        retired: outcome.retired,
      };
    } catch (error) {
      this.logger.warn(`verified boot CAS failed: ${errorName(error)}`);
      return { ok: false, reason: 'UNAVAILABLE' };
    }
  }
}
