/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import { performance } from 'node:perf_hooks';
import { Inject, Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import { AUDIT_ACTIONS, AUDIT_TARGET_TYPES } from 'src/audit/audit-actions';
import { SYSTEM_ACTOR } from 'src/common/event-record';
import { currentRequestId } from 'src/common/request-context';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { DockerService, type RestoreContainerInspect } from 'src/docker/docker.service';
import {
  EXTENSIONS_BOOT_SNAPSHOT,
  type ExtensionsBootSnapshot,
  resolveExtensionsBootSnapshot,
} from './extensions.config';
import { evaluateExtensionStoppedTarget } from './extensions.d8';
import { isSupportedExtensionProfile } from './extensions.profiles';
import { EXTENSIONS_MAX_JAR_BYTES } from './extensions.resources';
import { extensionInventoryRevision } from './extensions.service';
import type {
  ExtensionCatalogRelease,
  ExtensionHostRecord,
  ExtensionsCatalogSnapshot,
} from './extensions-control';
import { ExtensionsControlStore, isCanonicalExtensionUuid } from './extensions-control';
import {
  EXTENSIONS_CUSTODY_ACTIONS,
  EXTENSIONS_CUSTODY_MEMORY_BYTES,
  EXTENSIONS_CUSTODY_NANO_CPUS,
  EXTENSIONS_CUSTODY_PIDS,
  EXTENSIONS_CUSTODY_PUBLISH_PHASE,
  EXTENSIONS_CUSTODY_RECEIPT_MAX_BYTES,
  EXTENSIONS_CUSTODY_TIMEOUT_MS,
  type ExtensionCustodyAction,
  type ExtensionCustodyBaseVerb,
  type ExtensionCustodyExpectedLiveLeaf,
  type ExtensionCustodyFingerprint,
  type ExtensionCustodyPhase,
  type ExtensionCustodyPublishReceipt,
  type ExtensionCustodyPublishRequest,
  type ExtensionCustodyReceipt,
  type ExtensionCustodyRefusal,
  type ExtensionCustodyRequest,
  type ExtensionCustodyResult,
  type ExtensionCustodyVerb,
  extensionCustodyBinds,
  extensionCustodyContainerName,
  extensionCustodyEnv,
  extensionCustodyLabels,
  extensionCustodyPublishBinds,
  extensionCustodyPublishEnv,
  isExtensionCustodyBaseVerb,
  isExtensionCustodyPhase,
  isKnownExtensionCustodyHelperReason,
  isValidExtensionCustodyPublishRequest,
  isValidExtensionCustodyRequest,
  mapExtensionCustodyHelperRefusal,
  parseExtensionCustodyImage,
  parseExtensionCustodyPolicyRefusal,
  parseExtensionCustodyReceipt,
  parseExtensionCustodyReceiptLine,
  parseExtensionCustodyRoot,
  SERVER_EXTENSIONS_INBOX_DIR_ENV,
  verifyExtensionCustodyInspect,
} from './extensions-custody';
import {
  type ExtensionDispatchRefusal,
  type ExtensionEffectAuthorization,
  type ExtensionEffectInspectionExpectation,
  type ExtensionEffectInspectionProof,
  isDispatchEvidenceFresh,
  isEffectAuthorizationBound,
  isEffectAuthorizationFresh,
  isEffectInspectionBound,
} from './extensions-dispatch';
import { ExtensionsFenceService } from './extensions-fence.service';
import {
  EXTENSIONS_INSPECTOR_IMAGE_ENV,
  EXTENSIONS_INSPECTOR_POLICY,
  type ExtensionInspectorReceipt,
  type ExtensionInspectorTarget,
  extensionInspectorReceiptSha256,
  extensionInspectorSlotPath,
  SERVER_EXTENSIONS_STATE_DIR_ENV,
  validateExtensionInspectorReceipt,
} from './extensions-inspector';
import { EXTENSION_OPERATION_ACTIVE_STATES } from './extensions-operation-state';
import {
  extensionPrestartLoaderDir,
  parseExtensionPrestartBindSource,
} from './extensions-prestart';

const errorName = (error: unknown): string =>
  error instanceof Error ? error.name : 'unknown_error';

export interface ExtensionsCustodyRunInput {
  readonly operationId: string;
  /** Base verbs only; `publish` is refused and `runPublish` is its sole entry. */
  readonly verb: ExtensionCustodyBaseVerb;
  readonly phase?: ExtensionCustodyPhase;
  /**
   * Release the effect operates on when the operation row carries no release
   * (enable/disable/remove target the slot's current release). Only used by
   * the worker effect path; the catalog approval is still rechecked.
   */
  readonly releaseId?: string;
  /**
   * Live lease/authority/session/access/catalog gate re-checked immediately
   * before the helper container is started (never called on refusal paths).
   */
  readonly gate?: () => Promise<ExtensionCustodyGateResult>;
}

export type ExtensionCustodyGateResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly refusal: ExtensionCustodyRefusal };

export interface ExtensionsCustodyPublishRunInput {
  readonly operationId: string;
  /**
   * Effect-boundary authorization proof (session/policy/approval reads made by
   * `ExtensionsWorkerService.verifyEffectBoundary`); re-verified here at the
   * last gate before the helper container is created and again immediately
   * before it is started.
   */
  readonly authorization: ExtensionEffectAuthorization;
  /**
   * Attempt-scoped inspection proof bound to this operation attempt, package,
   * release, policy, catalog context, sealed digest/bytes and receipt
   * identity. Null only for quarantine-only `disable`/`remove` transitions,
   * which introduce or activate no bytes.
   */
  readonly inspection: ExtensionEffectInspectionProof | null;
  /** Parsed inspection receipt whose identity the proof binds (null for quarantine-only). */
  readonly inspectionReceipt: ExtensionInspectorReceipt | null;
  /**
   * Re-authorizes the exact attempt after the stopped helper container was
   * prepared and identity-proved, immediately before Docker start. Returns a
   * fresh authorization whose reads start at the gate, or a typed refusal.
   */
  readonly reauthorize: () => Promise<
    | { readonly ok: true; readonly authorization: ExtensionEffectAuthorization }
    | { readonly ok: false; readonly refusal: ExtensionDispatchRefusal }
  >;
}

export type ExtensionCustodyPublishResult =
  | { readonly ok: true; readonly receipt: ExtensionCustodyPublishReceipt }
  | {
      readonly ok: false;
      readonly refusal: ExtensionCustodyRefusal;
      readonly helperReason?: string;
    };

type CustodyHelperInvocation =
  | { readonly kind: 'base'; readonly request: ExtensionCustodyRequest }
  | { readonly kind: 'publish'; readonly request: ExtensionCustodyPublishRequest };

interface CustodyOperationRow extends Record<string, unknown> {
  readonly id: string;
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly state: string;
  readonly packageId: string | null;
  readonly releaseId: string | null;
  readonly targetContainerId: string | null;
}

/** Publish rows additionally carry the attempt/session identity to bind. */
interface CustodyPublishRow extends CustodyOperationRow {
  readonly action: string;
  readonly actorId: string | null;
  readonly refreshRowId: string | null;
  readonly attempts: number;
  readonly incarnation: string | null;
  readonly catalogRevision: string | null;
  readonly deadlineAt: string | Date | null;
  readonly accessLive: boolean;
  readonly deadlineWithinAccess: boolean;
}

interface CustodySlotRow extends Record<string, unknown> {
  readonly slotReleaseId: string | null;
  readonly slotState: string | null;
  readonly slotDigest: string | null;
  readonly slotSizeBytes: string | null;
  readonly enabledSiblings: unknown;
  readonly predecessorReleaseId: string | null;
  readonly predecessorEnabled: boolean | null;
  readonly enrollmentId: string;
  readonly bindingGeneration: string;
  readonly recoveryHold: boolean;
  readonly setRevision: string | null;
}

interface CustodyPublishPlan {
  readonly action: ExtensionCustodyAction;
  readonly targetEnabled: boolean;
  readonly previous: ExtensionCustodyFingerprint | null;
  readonly liveRoot: string;
  readonly liveDevice: string;
  readonly liveInode: string;
  readonly inventoryRevision: string;
}

interface CustodyAuditInput {
  readonly operationId: string;
  readonly verb: ExtensionCustodyVerb;
  readonly outcome: 'SUCCESS' | 'FAILURE';
  readonly phase?: ExtensionCustodyPhase | typeof EXTENSIONS_CUSTODY_PUBLISH_PHASE;
  readonly reason?: ExtensionCustodyRefusal;
}

const isActiveState = (state: string): boolean =>
  EXTENSION_OPERATION_ACTIVE_STATES.some((candidate) => candidate === state);

/**
 * Operation-scoped host custody boundary (Item 14 Gate B, flag-off).
 *
 * Builds the trusted helper request from committed DB state (operation row),
 * host custody control records, the boot catalog approval and validated
 * daemon-host roots, invokes the one-shot networkless helper container and
 * writes only a coarse operation-scoped audit row (no digests, paths or
 * raw bytes). `run()` serves only the base verbs (`intake`, `verify`,
 * `journal`); `runPublish()` is the sole publish/effect entry and is wired to
 * the effect pipeline (`ExtensionsEffectService.executeOperation`).
 *
 * No SQL transaction, lock or statement is open while the helper runs: the
 * operation row is a single bounded read that completes before the helper
 * container is created. With the extensions flags off (or the write path
 * uninstalled) it returns `WRITES_DISABLED` before any DB, control-dir,
 * Docker or filesystem work.
 */
@Injectable()
export class ExtensionsCustodyService {
  private readonly logger = new Logger('ExtensionsCustody');
  private readonly boot: ExtensionsBootSnapshot;
  private bootCatalog: ExtensionsCatalogSnapshot | null = null;
  private bootCatalogLoaded = false;

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly configService: ConfigService,
    private readonly fence: ExtensionsFenceService,
    @Optional()
    @Inject(EXTENSIONS_BOOT_SNAPSHOT)
    boot?: ExtensionsBootSnapshot,
    @Optional() @Inject(DockerService) private readonly dockerService?: DockerService | null,
    @Optional() @Inject(AuditService) private readonly audit?: AuditService,
  ) {
    this.boot = boot ?? resolveExtensionsBootSnapshot(configService);
  }

  /**
   * One validated catalog snapshot per process (design §2.1). The first call
   * pins the snapshot; every later call reuses it, so a rotated catalog is
   * never adopted live.
   */
  private async loadPinnedCatalog(): Promise<
    | { readonly ok: true; readonly snapshot: ExtensionsCatalogSnapshot }
    | { readonly ok: false; readonly refusal: ExtensionCustodyRefusal }
  > {
    if (this.bootCatalogLoaded) {
      if (this.bootCatalog === null) return { ok: false, refusal: 'CATALOG_UNAVAILABLE' };
      return { ok: true, snapshot: this.bootCatalog };
    }
    this.bootCatalogLoaded = true;
    const installationIdRaw = this.configService.get<string>('FS_DEPLOYMENT_ID');
    const installationId =
      typeof installationIdRaw === 'string' &&
      installationIdRaw.length > 0 &&
      installationIdRaw === installationIdRaw.trim()
        ? installationIdRaw
        : null;
    if (installationId === null) {
      this.bootCatalog = null;
      return { ok: false, refusal: 'CATALOG_UNAVAILABLE' };
    }
    try {
      const control = new ExtensionsControlStore(this.boot.controlDir, { installationId });
      this.bootCatalog = await control.loadCatalog();
    } catch (error) {
      this.bootCatalog = null;
      this.logger.warn(`custody catalog pin failed: ${errorName(error)}`);
      return { ok: false, refusal: 'CATALOG_UNAVAILABLE' };
    }
    return { ok: true, snapshot: this.bootCatalog };
  }

  /**
   * Boot-pinned catalog + live drift refusal, the same rule
   * `ExtensionsService` and `ExtensionsPrestartService` apply: a catalog
   * rotated while the process runs refuses `CATALOG_STALE` and no helper (and
   * therefore no store bytes) is touched for a release the boot snapshot did
   * not approve.
   */
  private async verifyPinnedCatalog(
    installationId: string,
  ): Promise<
    | { readonly ok: true; readonly snapshot: ExtensionsCatalogSnapshot }
    | { readonly ok: false; readonly refusal: ExtensionCustodyRefusal }
  > {
    const pinned = await this.loadPinnedCatalog();
    if (!pinned.ok) return pinned;
    const control = new ExtensionsControlStore(this.boot.controlDir, { installationId });
    let drift: 'stable' | 'drifted' | 'unavailable';
    try {
      drift = await control.verifyCatalogDrift(pinned.snapshot);
    } catch (error) {
      this.logger.warn(`custody catalog drift read failed: ${errorName(error)}`);
      return { ok: false, refusal: 'CATALOG_UNAVAILABLE' };
    }
    if (drift === 'unavailable') return { ok: false, refusal: 'CATALOG_UNAVAILABLE' };
    if (drift === 'drifted') return { ok: false, refusal: 'CATALOG_STALE' };
    return pinned;
  }

  async run(input: ExtensionsCustodyRunInput): Promise<ExtensionCustodyResult> {
    if (!this.boot.enabled || !this.boot.writesEnabled) {
      return { ok: false, refusal: 'WRITES_DISABLED' };
    }
    if (!isCanonicalExtensionUuid(input.operationId) || !isExtensionCustodyBaseVerb(input.verb)) {
      return { ok: false, refusal: 'INVALID_REQUEST' };
    }
    const phase: ExtensionCustodyPhase = input.phase ?? 'STAGED';
    if (!isExtensionCustodyPhase(phase)) return { ok: false, refusal: 'INVALID_REQUEST' };

    // 1) One bounded DB read of the operation row; no transaction or lock is
    //    held across the custody read or the helper invocation below.
    let row: CustodyOperationRow | undefined;
    try {
      const rows = await this.db.execute<CustodyOperationRow>(sql`
        SELECT
          id::text AS id,
          server_id AS "serverId",
          enrollment_id::text AS "enrollmentId",
          state,
          package_id::text AS "packageId",
          release_id::text AS "releaseId",
          target_container_id AS "targetContainerId"
        FROM server_extension_operations
        WHERE id = ${input.operationId}
        LIMIT 1
      `);
      row = rows[0];
    } catch (error) {
      this.logger.warn(`custody operation read failed: ${errorName(error)}`);
      return { ok: false, refusal: 'DB_UNAVAILABLE' };
    }
    if (row === undefined) return { ok: false, refusal: 'OPERATION_NOT_FOUND' };
    if (
      !isCanonicalExtensionUuid(row.serverId) ||
      !isCanonicalExtensionUuid(row.enrollmentId) ||
      row.targetContainerId === null ||
      !isActiveState(row.state)
    ) {
      return { ok: false, refusal: 'OPERATION_STALE' };
    }
    if (
      row.packageId === null ||
      !isCanonicalExtensionUuid(row.packageId) ||
      (row.releaseId === null && input.releaseId === undefined)
    ) {
      return { ok: false, refusal: 'INVALID_REQUEST' };
    }
    const releaseId = row.releaseId ?? input.releaseId ?? null;
    if (releaseId === null || !isCanonicalExtensionUuid(releaseId)) {
      return { ok: false, refusal: 'INVALID_REQUEST' };
    }

    // 2) Host custody record (read-only control directory, outside SQL).
    const custody = await this.fence.custody(row.serverId);
    if (custody.kind !== 'enrolled') return { ok: false, refusal: 'HOST_CUSTODY' };
    const record = custody.record;
    if (
      record.serverId !== row.serverId ||
      record.enrollmentId !== row.enrollmentId ||
      record.containerId !== row.targetContainerId ||
      record.state !== 'active' ||
      record.recoveryHold ||
      !isSupportedExtensionProfile(record.profile)
    ) {
      return { ok: false, refusal: 'HOST_CUSTODY' };
    }

    // 3) Boot-pinned catalog approval (drift-checked) for exactly this
    //    server/package/release. `intake`/`verify` introduce or activate
    //    bytes and require current approval; `journal` for a quarantine-only
    //    reduction may instead use the recorded slot digest/length of the
    //    outgoing slot (design §2.1).
    const pinned = await this.verifyPinnedCatalog(record.installationId);
    if (!pinned.ok) return { ok: false, refusal: pinned.refusal };
    const release = pinned.snapshot.catalog.releases.find(
      (candidate) =>
        candidate.releaseId === releaseId &&
        candidate.packageId === row.packageId &&
        candidate.serverIds.includes(row.serverId),
    );
    let requestDigest: string;
    let requestBytes: number;
    if (release !== undefined) {
      if (
        release.profile.provider !== record.profile.provider ||
        release.profile.minecraftVersion !== record.profile.minecraftVersion ||
        release.profile.loaderVersion !== record.profile.loaderVersion ||
        release.profile.jvmVersion !== record.profile.jvmVersion ||
        release.profile.image !== record.profile.image ||
        release.profile.platform !== record.profile.platform
      ) {
        return { ok: false, refusal: 'APPROVAL_REQUIRED' };
      }
      requestDigest = release.sha256;
      requestBytes = release.bytes;
    } else if (input.verb === 'journal') {
      let recorded:
        | { digest: string | null; sizeBytes: string | null; slotReleaseId: string | null }
        | undefined;
      try {
        const rows = await this.db.execute<{
          digest: string | null;
          sizeBytes: string | null;
          slotReleaseId: string | null;
        }>(sql`
          SELECT digest, size_bytes::text AS "sizeBytes", release_id::text AS "slotReleaseId"
          FROM server_extensions
          WHERE server_id = ${row.serverId} AND package_id = ${row.packageId}
          LIMIT 1
        `);
        recorded = rows[0];
      } catch (error) {
        this.logger.warn(`custody recorded slot read failed: ${errorName(error)}`);
        return { ok: false, refusal: 'DB_UNAVAILABLE' };
      }
      if (recorded === undefined || recorded.slotReleaseId !== releaseId) {
        return { ok: false, refusal: 'APPROVAL_REQUIRED' };
      }
      const parsed = parseRecordedSlot(recorded.digest, recorded.sizeBytes);
      if (parsed === null) return { ok: false, refusal: 'CUSTODY_UNSAFE' };
      requestDigest = parsed.sha256;
      requestBytes = parsed.bytes;
    } else {
      return { ok: false, refusal: 'APPROVAL_REQUIRED' };
    }

    // 4) Trusted daemon-host roots from configuration only.
    const stateRoot = parseExtensionCustodyRoot(
      this.configService.get<string>(SERVER_EXTENSIONS_STATE_DIR_ENV),
    );
    const inboxRoot = parseExtensionCustodyRoot(
      this.configService.get<string>(SERVER_EXTENSIONS_INBOX_DIR_ENV),
    );
    if (stateRoot === null) return { ok: false, refusal: 'CUSTODY_DIRS_UNAVAILABLE' };
    if (input.verb === 'intake' && inboxRoot === null) {
      return { ok: false, refusal: 'CUSTODY_DIRS_UNAVAILABLE' };
    }
    if (inboxRoot !== null && inboxRoot === stateRoot) {
      return { ok: false, refusal: 'CUSTODY_DIRS_UNAVAILABLE' };
    }

    const request: ExtensionCustodyRequest = {
      verb: input.verb,
      serverId: row.serverId,
      enrollmentId: row.enrollmentId,
      operationId: row.id,
      packageId: row.packageId,
      releaseId,
      sha256: requestDigest,
      bytes: requestBytes,
      phase,
      expected: null,
      actual: null,
      inboxRoot: input.verb === 'intake' ? inboxRoot : null,
      stateRoot,
    };
    if (!isValidExtensionCustodyRequest(request)) {
      return { ok: false, refusal: 'INVALID_REQUEST' };
    }
    if (
      !Number.isSafeInteger(request.bytes) ||
      request.bytes <= 0 ||
      request.bytes > EXTENSIONS_MAX_JAR_BYTES
    ) {
      return { ok: false, refusal: 'INVALID_REQUEST' };
    }

    const image = parseExtensionCustodyImage(
      this.configService.get<string>(EXTENSIONS_INSPECTOR_IMAGE_ENV),
    );
    if (image === null || this.dockerService === undefined || this.dockerService === null) {
      return { ok: false, refusal: 'HELPER_UNAVAILABLE' };
    }

    const result = await this.invokeHelper(
      { kind: 'base', request },
      image,
      input.gate === undefined ? undefined : input.gate,
    );
    if (!result.ok) {
      // Record only a coarse refusal code; never digests, paths or bytes.
      if (result.refusal !== 'INVALID_REQUEST') {
        await this.recordAudit({
          operationId: request.operationId,
          verb: request.verb,
          outcome: 'FAILURE',
          reason: result.refusal,
        });
      }
      return result;
    }
    await this.recordAudit({
      operationId: request.operationId,
      verb: request.verb,
      outcome: 'SUCCESS',
      phase: request.phase,
    });
    return { ok: true, receipt: result.receipt };
  }

  /**
   * Host effect boundary (design §3 action table): executes the admitted
   * publish/rollback through the existing `custody publish` helper mode. The
   * complete publish plan (action, desired orientation, release, previous
   * orientation, live root/device/inode, inventory revision) is rebuilt from
   * the locked RUNNING operation row, the persisted slot/set/enrollment rows,
   * the host custody record and the boot-pinned catalog approval; no plan field
   * is accepted from the caller. The attempt-scoped inspection proof and the
   * live authorization are re-verified before container creation and again
   * after the stopped helper container is identity-proved, immediately before
   * Docker start. Typed receipt only.
   */
  async runPublish(
    input: ExtensionsCustodyPublishRunInput,
  ): Promise<ExtensionCustodyPublishResult> {
    if (!this.boot.enabled || !this.boot.writesEnabled) {
      return { ok: false, refusal: 'WRITES_DISABLED' };
    }
    if (!isCanonicalExtensionUuid(input.operationId)) {
      return { ok: false, refusal: 'INVALID_REQUEST' };
    }

    let row: CustodyPublishRow | undefined;
    try {
      const rows = await this.db.execute<CustodyPublishRow>(sql`
        SELECT
          id::text AS id,
          server_id AS "serverId",
          enrollment_id::text AS "enrollmentId",
          state,
          action,
          package_id::text AS "packageId",
          release_id::text AS "releaseId",
          target_container_id AS "targetContainerId",
          actor_id AS "actorId",
          refresh_row_id AS "refreshRowId",
          attempts,
          incarnation,
          catalog_revision AS "catalogRevision",
          deadline_at AS "deadlineAt",
          (access_expires_at IS NOT NULL AND access_expires_at > clock_timestamp())
            AS "accessLive",
          (deadline_at IS NOT NULL AND access_expires_at IS NOT NULL
            AND deadline_at <= access_expires_at) AS "deadlineWithinAccess"
        FROM server_extension_operations
        WHERE id = ${input.operationId}
        LIMIT 1
      `);
      row = rows[0];
    } catch (error) {
      this.logger.warn(`publish operation read failed: ${errorName(error)}`);
      return { ok: false, refusal: 'DB_UNAVAILABLE' };
    }
    if (row === undefined) return { ok: false, refusal: 'OPERATION_NOT_FOUND' };
    if (
      !isCanonicalExtensionUuid(row.serverId) ||
      !isCanonicalExtensionUuid(row.enrollmentId) ||
      row.packageId === null ||
      !isCanonicalExtensionUuid(row.packageId) ||
      row.targetContainerId === null ||
      row.state !== 'RUNNING' ||
      !EXTENSIONS_CUSTODY_ACTIONS.some((candidate) => candidate === row.action)
    ) {
      return { ok: false, refusal: 'OPERATION_STALE' };
    }
    // SAFETY: the membership test above constrains the persisted action column
    // to the schema CHECK's six canonical actions.
    const action = row.action as ExtensionCustodyAction;
    const packageId = row.packageId;

    let slot: CustodySlotRow | undefined;
    try {
      const slotRows = await this.db.execute<CustodySlotRow>(sql`
        SELECT
          s.release_id::text AS "slotReleaseId",
          s.state AS "slotState",
          s.digest AS "slotDigest",
          s.size_bytes::text AS "slotSizeBytes",
          COALESCE((
            SELECT jsonb_agg(
              jsonb_build_object(
                'packageId', x.package_id::text,
                'digest', x.digest,
                'bytes', x.size_bytes::text
              ) ORDER BY x.package_id
            )
            FROM server_extensions x
            WHERE x.server_id = st.server_id
              AND x.state = 'enabled'
              AND x.package_id <> ${packageId}
          ), '[]'::jsonb) AS "enabledSiblings",
          s.predecessor_release_id::text AS "predecessorReleaseId",
          s.predecessor_enabled AS "predecessorEnabled",
          e.enrollment_id::text AS "enrollmentId",
          e.binding_generation AS "bindingGeneration",
          e.recovery_hold AS "recoveryHold",
          st.revision AS "setRevision"
        FROM server_extension_sets st
        JOIN server_extension_enrollments e ON e.server_id = st.server_id
        LEFT JOIN server_extensions s
          ON s.server_id = st.server_id AND s.package_id = ${packageId}
        WHERE st.server_id = ${row.serverId}
        LIMIT 1
      `);
      slot = slotRows[0];
    } catch (error) {
      this.logger.warn(`publish slot read failed: ${errorName(error)}`);
      return { ok: false, refusal: 'DB_UNAVAILABLE' };
    }
    if (slot === undefined || slot.recoveryHold || slot.enrollmentId !== row.enrollmentId) {
      return { ok: false, refusal: 'HOST_CUSTODY' };
    }

    const custody = await this.fence.custody(row.serverId);
    if (custody.kind !== 'enrolled') return { ok: false, refusal: 'HOST_CUSTODY' };
    const record = custody.record;
    if (
      record.serverId !== row.serverId ||
      record.enrollmentId !== row.enrollmentId ||
      record.containerId !== row.targetContainerId ||
      record.state !== 'active' ||
      record.recoveryHold ||
      !isSupportedExtensionProfile(record.profile) ||
      record.bindingGeneration !== slot.bindingGeneration
    ) {
      return { ok: false, refusal: 'HOST_CUSTODY' };
    }

    const pinned = await this.verifyPinnedCatalog(record.installationId);
    if (!pinned.ok) return { ok: false, refusal: pinned.refusal };
    const catalogSha256 = pinned.snapshot.sha256;
    if (row.catalogRevision === null || row.catalogRevision !== catalogSha256) {
      return { ok: false, refusal: 'CATALOG_STALE' };
    }
    const releases = pinned.snapshot.catalog.releases;
    const releaseId = planReleaseId(action, row, slot);
    if (releaseId === null) return { ok: false, refusal: 'INVALID_REQUEST' };
    const quarantineOnly = action === 'disable' || action === 'remove';
    const approved = releases.find(
      (candidate) =>
        candidate.releaseId === releaseId &&
        candidate.packageId === packageId &&
        candidate.serverIds.includes(row.serverId),
    );
    let release: ExtensionCatalogRelease | null = null;
    let releaseDigest: string;
    let releaseBytes: number;
    if (quarantineOnly) {
      // Quarantine-only reduction never introduces or activates bytes: use
      // the recorded slot digest/length and custody; current catalog approval
      // of the outgoing release is not required (design §2.1).
      const recorded = parseRecordedSlot(slot.slotDigest, slot.slotSizeBytes);
      if (recorded === null || slot.slotReleaseId !== releaseId) {
        return { ok: false, refusal: 'CUSTODY_UNSAFE' };
      }
      if (
        approved !== undefined &&
        (approved.sha256 !== recorded.sha256 ||
          approved.bytes !== recorded.bytes ||
          !extensionProfileMatchesRecord(approved.profile, record))
      ) {
        return { ok: false, refusal: 'APPROVAL_REQUIRED' };
      }
      releaseDigest = recorded.sha256;
      releaseBytes = recorded.bytes;
    } else {
      if (approved === undefined) return { ok: false, refusal: 'APPROVAL_REQUIRED' };
      if (!extensionProfileMatchesRecord(approved.profile, record)) {
        return { ok: false, refusal: 'APPROVAL_REQUIRED' };
      }
      release = approved;
      releaseDigest = approved.sha256;
      releaseBytes = approved.bytes;
    }
    const expectedLive = parseEnabledSiblings(slot.enabledSiblings, packageId);
    if (expectedLive === null) return { ok: false, refusal: 'CUSTODY_UNSAFE' };

    const derived = this.derivePublishPlan({
      action,
      packageId,
      releaseId,
      slot,
      record,
      serverId: row.serverId,
      catalogSha256,
    });
    if (!derived.ok) return { ok: false, refusal: derived.refusal };
    const plan = derived.plan;

    const stateRoot = parseExtensionCustodyRoot(
      this.configService.get<string>(SERVER_EXTENSIONS_STATE_DIR_ENV),
    );
    const liveRoot = parseExtensionCustodyRoot(plan.liveRoot);
    if (stateRoot === null || liveRoot === null || stateRoot === liveRoot) {
      return { ok: false, refusal: 'CUSTODY_DIRS_UNAVAILABLE' };
    }
    const request: ExtensionCustodyPublishRequest = {
      verb: 'publish',
      serverId: row.serverId,
      enrollmentId: row.enrollmentId,
      operationId: row.id,
      packageId,
      releaseId,
      sha256: releaseDigest,
      bytes: releaseBytes,
      phase: 'SUCCEEDED',
      expected: null,
      actual: null,
      inboxRoot: null,
      stateRoot,
      action,
      targetEnabled: plan.targetEnabled,
      previous: plan.previous,
      expectedLive,
      liveRoot,
      liveDevice: plan.liveDevice,
      liveInode: plan.liveInode,
      targetState: 'stopped',
    };
    if (!isValidExtensionCustodyPublishRequest(request)) {
      return { ok: false, refusal: 'INVALID_REQUEST' };
    }

    const image = parseExtensionCustodyImage(
      this.configService.get<string>(EXTENSIONS_INSPECTOR_IMAGE_ENV),
    );
    if (image === null || this.dockerService === undefined || this.dockerService === null) {
      return { ok: false, refusal: 'HELPER_UNAVAILABLE' };
    }
    const boundaryInput = {
      row,
      plan,
      release,
      record,
      stateRoot,
      catalogSha256,
      inspection: input.inspection,
      inspectionReceipt: input.inspectionReceipt,
    };
    const boundary = await this.verifyPublishBoundary(boundaryInput, input.authorization);
    if (boundary !== null) return { ok: false, refusal: boundary };
    // The final gate runs after the stopped helper container exists and was
    // identity-proved, immediately before Docker start: a slow create or a
    // revocation while create was outstanding refuses without starting.
    const gate = async (): Promise<
      { readonly ok: true } | { readonly ok: false; readonly refusal: ExtensionCustodyRefusal }
    > => {
      // The authorization that admitted the RUNNING transition must still be
      // within the monotonic 250 ms window at the start edge: a slow create
      // refuses even before re-reading authority.
      if (!isEffectAuthorizationFresh(input.authorization, Date.now(), performance.now())) {
        return { ok: false, refusal: 'CATALOG_STALE' };
      }
      const fresh = await input.reauthorize();
      if (!fresh.ok) return { ok: false, refusal: fresh.refusal };
      const refusal = await this.verifyPublishBoundary(boundaryInput, fresh.authorization);
      if (refusal !== null) return { ok: false, refusal };
      return { ok: true };
    };
    const result = await this.invokeHelper({ kind: 'publish', request }, image, gate);
    if (!result.ok) {
      if (result.refusal !== 'INVALID_REQUEST') {
        await this.recordAudit({
          operationId: request.operationId,
          verb: 'publish',
          outcome: 'FAILURE',
          reason: result.refusal,
        });
      }
      return result;
    }
    if (result.receipt.kind !== 'publish') {
      return { ok: false, refusal: 'RECEIPT_MISMATCH' };
    }
    await this.recordAudit({
      operationId: request.operationId,
      verb: 'publish',
      outcome: 'SUCCESS',
      phase: 'SUCCEEDED',
    });
    return { ok: true, receipt: result.receipt };
  }

  private derivePublishPlan(input: {
    readonly action: ExtensionCustodyAction;
    readonly packageId: string;
    readonly releaseId: string;
    readonly slot: CustodySlotRow;
    readonly record: ExtensionHostRecord;
    readonly serverId: string;
    readonly catalogSha256: string;
  }):
    | { readonly ok: true; readonly plan: CustodyPublishPlan }
    | {
        readonly ok: false;
        readonly refusal: ExtensionCustodyRefusal;
      } {
    const { action, slot, record } = input;
    const hasSlot = slot.slotReleaseId !== null && slot.slotState !== null;
    const currentEnabled = slot.slotState === 'enabled';
    let previous: ExtensionCustodyFingerprint | null = null;
    if (currentEnabled) {
      const recorded = parseRecordedSlot(slot.slotDigest, slot.slotSizeBytes);
      if (recorded === null) return { ok: false, refusal: 'CUSTODY_UNSAFE' };
      previous = {
        leaf: `mp-${input.packageId}.jar`,
        inode: '0',
        device: '0',
        bytes: recorded.bytes,
        sha256: recorded.sha256,
      };
    }
    let targetEnabled: boolean;
    switch (action) {
      case 'install':
        if (hasSlot) return { ok: false, refusal: 'INVALID_REQUEST' };
        targetEnabled = false;
        break;
      case 'update':
        if (!hasSlot || slot.slotState === 'removed') {
          return { ok: false, refusal: 'INVALID_REQUEST' };
        }
        targetEnabled = currentEnabled;
        break;
      case 'enable':
        if (slot.slotState !== 'disabled') return { ok: false, refusal: 'INVALID_REQUEST' };
        targetEnabled = true;
        break;
      case 'disable':
        if (slot.slotState !== 'enabled') return { ok: false, refusal: 'INVALID_REQUEST' };
        targetEnabled = false;
        break;
      case 'remove':
        if (!hasSlot || slot.slotState === 'removed') {
          return { ok: false, refusal: 'INVALID_REQUEST' };
        }
        targetEnabled = false;
        break;
      case 'rollback':
        if (!hasSlot || slot.slotState === 'removed') {
          return { ok: false, refusal: 'INVALID_REQUEST' };
        }
        if (slot.predecessorReleaseId === null || slot.predecessorReleaseId !== input.releaseId) {
          return { ok: false, refusal: 'INVALID_REQUEST' };
        }
        if (slot.predecessorEnabled === null) {
          return { ok: false, refusal: 'INVALID_REQUEST' };
        }
        targetEnabled = slot.predecessorEnabled;
        break;
    }
    const rawBind =
      this.configService.get<string>('MC_DATA_BIND_SOURCE') ??
      this.configService.get<string>('MC_DATA_PATH');
    const bindSource = parseExtensionPrestartBindSource(rawBind);
    if (bindSource === null) return { ok: false, refusal: 'CUSTODY_DIRS_UNAVAILABLE' };
    const liveRoot = extensionPrestartLoaderDir({
      bindSource,
      serverId: input.serverId,
      provider: record.profile.provider,
    });
    return {
      ok: true,
      plan: {
        action,
        targetEnabled,
        previous: action === 'install' || action === 'enable' ? null : previous,
        liveRoot,
        liveDevice: record.loaderBind.device,
        liveInode: record.loaderBind.inode,
        inventoryRevision: extensionInventoryRevision(
          slot.enrollmentId,
          slot.bindingGeneration,
          slot.setRevision,
          input.catalogSha256,
        ),
      },
    };
  }

  /**
   * Final pre-start / pre-create gateway for the publish effect. Every
   * condition here must hold with the authorization proof supplied:
   *
   * - the effect authorization is bound to this exact operation attempt
   *   (attempts/incarnation/actor/session row), its catalog snapshot is the
   *   boot-pinned one, and its inventory revision equals the revision rebuilt
   *   from the locked enrollment/set/catalog rows;
   * - the row's access expiry is still live and the lease deadline is capped
   *   within it;
   * - the attempt-scoped inspection proof and the parsed receipt bind this
   *   operation/attempt/incarnation, server, package/slot, release, policy,
   *   catalog context, sealed digest, byte length, profile and receipt
   *   identity, and the receipt descriptor matches the release approval;
   * - the live refresh-session row is still present, belongs to the actor and
   *   is unexpired, and the deadline does not exceed the refresh expiry;
   * - the 250 ms freshness window (monotonic clock) has not elapsed.
   *
   * Returns a typed refusal or null; no Docker call happens on refusal.
   */
  private async verifyPublishBoundary(
    input: {
      readonly row: CustodyPublishRow;
      readonly plan: CustodyPublishPlan;
      readonly release: ExtensionCatalogRelease | null;
      readonly record: ExtensionHostRecord;
      readonly stateRoot: string;
      readonly catalogSha256: string;
      readonly inspection: ExtensionEffectInspectionProof | null;
      readonly inspectionReceipt: ExtensionInspectorReceipt | null;
    },
    authorization: ExtensionEffectAuthorization,
  ): Promise<ExtensionCustodyRefusal | null> {
    const row = input.row;
    if (
      row.actorId === null ||
      row.refreshRowId === null ||
      row.incarnation === null ||
      row.packageId === null ||
      row.targetContainerId === null ||
      !Number.isSafeInteger(row.attempts)
    ) {
      return 'AUTHORITY_LOST';
    }
    if (!row.accessLive || !row.deadlineWithinAccess) return 'AUTHORITY_LOST';
    if (
      !isEffectAuthorizationBound(authorization, {
        operationId: row.id,
        serverId: row.serverId,
        actorId: row.actorId,
        attempts: row.attempts,
        incarnation: row.incarnation,
        refreshRowId: row.refreshRowId,
      })
    ) {
      return 'OPERATION_STALE';
    }
    if (authorization.catalogSha256 !== input.catalogSha256) {
      return 'CATALOG_STALE';
    }
    if (authorization.inventoryRevision !== input.plan.inventoryRevision) {
      return 'TARGET_CHANGED';
    }
    const quarantineOnly = input.plan.action === 'disable' || input.plan.action === 'remove';
    if (quarantineOnly) {
      // Reduction introduces or activates no bytes: no inspection proof is
      // required, and a proof cannot be smuggled in for a quarantine-only
      // transition.
      if (input.release !== null || input.inspection !== null || input.inspectionReceipt !== null) {
        return 'INVALID_REQUEST';
      }
    } else {
      if (input.release === null || input.inspection === null || input.inspectionReceipt === null) {
        return 'APPROVAL_REQUIRED';
      }
      const release = input.release;
      const slotPath = extensionInspectorSlotPath({
        stateRoot: input.stateRoot,
        serverId: row.serverId,
        packageId: row.packageId,
        sha256: release.sha256,
      });
      if (slotPath === null) return 'APPROVAL_REQUIRED';
      const target: ExtensionInspectorTarget = {
        serverId: row.serverId,
        operationId: row.id,
        packageId: row.packageId,
        profile: release.profile,
        slotPath,
        slotBytes: release.bytes,
        slotSha256: release.sha256,
      };
      const canonical = validateExtensionInspectorReceipt(input.inspectionReceipt, {
        target,
        expectation: {
          version: release.version,
          loaderIds: release.loaderIds,
          requires: release.requires,
          conflicts: release.conflicts,
        },
      });
      if (canonical === null) return 'APPROVAL_REQUIRED';
      if (
        canonical.policy !== EXTENSIONS_INSPECTOR_POLICY ||
        canonical.serverId !== row.serverId ||
        canonical.operationId !== row.id ||
        canonical.slotSha256 !== release.sha256 ||
        canonical.slotBytes !== release.bytes ||
        canonical.profile !== release.profile.provider
      ) {
        return 'APPROVAL_REQUIRED';
      }
      const expectation: ExtensionEffectInspectionExpectation = {
        operationId: row.id,
        serverId: row.serverId,
        attempts: row.attempts,
        incarnation: row.incarnation,
        packageId: row.packageId,
        releaseId: release.releaseId,
        policy: EXTENSIONS_INSPECTOR_POLICY,
        catalogSha256: input.catalogSha256,
        slotSha256: release.sha256,
        slotBytes: release.bytes,
        profile: release.profile.provider,
        receiptSha256: extensionInspectorReceiptSha256(canonical),
      };
      if (!isEffectInspectionBound(input.inspection, expectation)) {
        return 'APPROVAL_REQUIRED';
      }
    }
    // Fresh exact Docker stopped-target proof for EVERY publish action
    // (install/enable/disable included, P1-06): exact enrolled container id,
    // labels, genuinely stopped state, restart policy `no` and a real run
    // tuple are proven on the live daemon at this gate (and again right
    // before start).
    const docker = this.dockerService;
    if (docker === undefined || docker === null) return 'HELPER_UNAVAILABLE';
    if (
      input.record.serverId !== row.serverId ||
      input.record.enrollmentId !== row.enrollmentId ||
      input.record.containerId !== row.targetContainerId
    ) {
      return 'HOST_CUSTODY';
    }
    let run: Awaited<ReturnType<DockerService['inspectContainerRunEvidence']>>;
    try {
      run = await docker.inspectContainerRunEvidence(row.targetContainerId);
    } catch (error) {
      this.logger.warn(`publish target inspect failed: ${errorName(error)}`);
      return 'HELPER_UNAVAILABLE';
    }
    const stopped = evaluateExtensionStoppedTarget({
      containerId: run.id,
      expectedContainerId: row.targetContainerId,
      managedLabel: run.managedLabel,
      serverIdLabel: run.serverIdLabel,
      expectedServerId: row.serverId,
      running: run.running,
      paused: run.paused,
      restarting: run.restarting,
      dead: run.dead,
      status: run.status,
      pid: run.pid,
      restartPolicyName: run.restartPolicyName,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
    });
    if (!stopped.ok) {
      if (stopped.reason === 'NOT_STOPPED') return 'TARGET_BUSY';
      return 'HOST_CUSTODY';
    }
    // Fresh session-row validity at the last gate: a revoked or expired
    // refresh session cannot proceed to the Docker effect, and the lease
    // deadline must stay within the refresh expiry.
    try {
      const rows = await this.db.execute<{ live: number }>(sql`
        SELECT 1 AS live FROM refresh_tokens
        WHERE id = ${row.refreshRowId}
          AND user_id = ${row.actorId}
          AND expires_at > now()
          AND expires_at >= ${row.deadlineAt}::timestamptz
        LIMIT 1
      `);
      if (rows[0] === undefined) return 'AUTHORITY_LOST';
    } catch (error) {
      this.logger.warn(`publish boundary session read failed: ${errorName(error)}`);
      return 'DB_UNAVAILABLE';
    }
    if (
      !isEffectAuthorizationFresh(authorization, Date.now(), performance.now()) ||
      !isDispatchEvidenceFresh(authorization.checkedAtMs, Date.now())
    ) {
      return 'CATALOG_STALE';
    }
    return null;
  }

  private async invokeHelper(
    invocation: CustodyHelperInvocation,
    image: string,
    gate?: () => Promise<ExtensionCustodyGateResult>,
  ): Promise<ExtensionCustodyResult> {
    const docker = this.dockerService;
    if (docker === undefined || docker === null) {
      return { ok: false, refusal: 'HELPER_UNAVAILABLE' };
    }
    const request = invocation.request;
    const labels = extensionCustodyLabels(request);
    const binds =
      invocation.kind === 'publish'
        ? [...extensionCustodyPublishBinds(invocation.request)]
        : [...extensionCustodyBinds(invocation.request)];
    const env =
      invocation.kind === 'publish'
        ? extensionCustodyPublishEnv(invocation.request)
        : extensionCustodyEnv(invocation.request);
    let containerId: string | null = null;
    try {
      try {
        containerId = await docker.createRestoreContainer({
          name: extensionCustodyContainerName(request.operationId),
          image,
          cmd: ['custody', request.verb],
          env,
          labels,
          binds,
          memoryBytes: EXTENSIONS_CUSTODY_MEMORY_BYTES,
          nanoCpus: EXTENSIONS_CUSTODY_NANO_CPUS,
          pidsLimit: EXTENSIONS_CUSTODY_PIDS,
        });
      } catch (error) {
        this.logger.warn(`custody helper create failed: ${errorName(error)}`);
        return { ok: false, refusal: 'CONTAINER_CREATE_FAILED' };
      }
      // Prepare the exact stopped helper container first and prove its
      // identity (pinned image, labels, binds, env) before any live-session
      // gate or start: a mismatched container is never started.
      let prepared: RestoreContainerInspect;
      try {
        prepared = await docker.inspectRestoreContainer(containerId);
      } catch (error) {
        this.logger.warn(`custody helper pre-start inspect failed: ${errorName(error)}`);
        return { ok: false, refusal: 'PRE_START_IDENTITY_MISMATCH' };
      }
      if (
        prepared.id !== containerId ||
        !verifyExtensionCustodyInspect(prepared, {
          image,
          labels,
          binds,
          env,
          status: 'created',
        })
      ) {
        this.logger.warn('custody helper pre-start identity proof failed', 'ExtensionsCustody');
        return { ok: false, refusal: 'PRE_START_IDENTITY_MISMATCH' };
      }
      if (gate !== undefined) {
        const gated = await gate();
        if (!gated.ok) return { ok: false, refusal: gated.refusal };
      }
      try {
        await docker.startContainer(containerId);
      } catch (error) {
        this.logger.warn(`custody helper start failed: ${errorName(error)}`);
        return { ok: false, refusal: 'CONTAINER_FAILED' };
      }
      let exitCode: number;
      try {
        const wait = await docker.waitRestoreContainer(containerId, EXTENSIONS_CUSTODY_TIMEOUT_MS);
        exitCode = wait.exitCode;
      } catch (error) {
        if (error instanceof ServiceUnavailableException) {
          return { ok: false, refusal: 'CONTAINER_TIMEOUT' };
        }
        this.logger.warn(`custody helper wait failed: ${errorName(error)}`);
        return { ok: false, refusal: 'CONTAINER_FAILED' };
      }
      let inspect: RestoreContainerInspect;
      try {
        inspect = await docker.inspectRestoreContainer(containerId);
      } catch (error) {
        this.logger.warn(`custody helper inspect failed: ${errorName(error)}`);
        return { ok: false, refusal: 'CONTAINER_IDENTITY_MISMATCH' };
      }
      if (
        inspect.id !== containerId ||
        !verifyExtensionCustodyInspect(inspect, {
          image,
          labels,
          binds,
          env,
          status: 'exited',
        })
      ) {
        this.logger.warn('custody helper identity proof failed', 'ExtensionsCustody');
        return { ok: false, refusal: 'CONTAINER_IDENTITY_MISMATCH' };
      }
      let logs = '';
      try {
        logs = await docker.readRestoreContainerLogs(
          containerId,
          inspect.startedAt === '' ? new Date(0).toISOString() : inspect.startedAt,
          EXTENSIONS_CUSTODY_RECEIPT_MAX_BYTES,
        );
      } catch (error) {
        this.logger.warn(`custody helper receipt read failed: ${errorName(error)}`);
        return exitCode === 0
          ? { ok: false, refusal: 'RECEIPT_INVALID' }
          : { ok: false, refusal: 'CONTAINER_FAILED' };
      }
      if (exitCode !== 0) {
        const refused = parseExtensionCustodyPolicyRefusal(logs);
        if (refused !== null && isKnownExtensionCustodyHelperReason(refused)) {
          return {
            ok: false,
            refusal: mapExtensionCustodyHelperRefusal(refused),
            helperReason: refused,
          };
        }
        return { ok: false, refusal: 'CONTAINER_FAILED' };
      }
      const line = parseExtensionCustodyReceiptLine(logs);
      if (line === null) return { ok: false, refusal: 'RECEIPT_INVALID' };
      const parsed = parseExtensionCustodyReceipt(line, request);
      if (parsed.kind === 'ok') {
        const receipt: ExtensionCustodyReceipt = parsed.receipt;
        return { ok: true, receipt };
      }
      if (parsed.kind === 'refused') {
        return isKnownExtensionCustodyHelperReason(parsed.reason)
          ? {
              ok: false,
              refusal: mapExtensionCustodyHelperRefusal(parsed.reason),
              helperReason: parsed.reason,
            }
          : { ok: false, refusal: 'RECEIPT_MISMATCH' };
      }
      return { ok: false, refusal: 'RECEIPT_MISMATCH' };
    } finally {
      if (containerId !== null) await this.removeContainer(containerId);
    }
  }

  private async removeContainer(containerId: string): Promise<void> {
    if (this.dockerService === undefined || this.dockerService === null) return;
    try {
      await this.dockerService.removeContainer(containerId, true);
    } catch (error) {
      this.logger.warn(`custody helper cleanup failed: ${errorName(error)}`);
    }
  }

  private async recordAudit(input: CustodyAuditInput): Promise<void> {
    if (this.audit === undefined) return;
    const metadata: Record<string, string | null> =
      input.outcome === 'SUCCESS'
        ? { stage: 'custody', verb: input.verb, outcome: 'SUCCESS', phase: input.phase ?? null }
        : {
            stage: 'custody',
            verb: input.verb,
            outcome: 'FAILURE',
            reason: input.reason ?? 'CUSTODY_IO_FAILED',
          };
    try {
      await this.audit.record({
        actor: SYSTEM_ACTOR,
        action: AUDIT_ACTIONS.serverExtensionResult,
        targetType: AUDIT_TARGET_TYPES.serverExtensionOperation,
        targetId: input.operationId,
        outcome: input.outcome,
        requestId: currentRequestId(),
        metadata,
      });
    } catch (error) {
      this.logger.warn(`custody audit write failed: ${errorName(error)}`);
    }
  }
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const DIGITS_PATTERN = /^[0-9]{1,20}$/u;
const MAX_EXPECTED_LIVE_SIBLINGS = 24;

const parseRecordedSlot = (
  digest: string | null,
  sizeRaw: string | null,
): { readonly sha256: string; readonly bytes: number } | null => {
  if (digest === null || !SHA256_PATTERN.test(digest)) return null;
  if (sizeRaw === null || !DIGITS_PATTERN.test(sizeRaw)) return null;
  const bytes = Number(sizeRaw);
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > EXTENSIONS_MAX_JAR_BYTES) return null;
  return { sha256: digest, bytes };
};

const extensionProfileMatchesRecord = (
  releaseProfile: ExtensionCatalogRelease['profile'],
  record: ExtensionHostRecord,
): boolean =>
  releaseProfile.provider === record.profile.provider &&
  releaseProfile.minecraftVersion === record.profile.minecraftVersion &&
  releaseProfile.loaderVersion === record.profile.loaderVersion &&
  releaseProfile.jvmVersion === record.profile.jvmVersion &&
  releaseProfile.image === record.profile.image &&
  releaseProfile.platform === record.profile.platform;

const parseEnabledSiblings = (
  raw: unknown,
  targetPackageId: string,
): ExtensionCustodyExpectedLiveLeaf[] | null => {
  let value: unknown = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(value) || value.length > MAX_EXPECTED_LIVE_SIBLINGS) return null;
  const seen = new Set<string>();
  const result: ExtensionCustodyExpectedLiveLeaf[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    // SAFETY: parseEnabledSiblings is the JSON boundary and every field below
    // is read through the strict type/pattern guards in this function.
    const record = entry as Record<string, unknown>;
    const packageId = record.packageId;
    const digest = record.digest;
    const bytesRaw = record.bytes;
    if (
      typeof packageId !== 'string' ||
      !isCanonicalExtensionUuid(packageId) ||
      packageId === targetPackageId ||
      typeof digest !== 'string' ||
      !SHA256_PATTERN.test(digest)
    ) {
      return null;
    }
    const bytesText = typeof bytesRaw === 'string' ? bytesRaw : null;
    const parsed = parseRecordedSlot(digest, bytesText);
    if (parsed === null) return null;
    const leaf = `mp-${packageId}.jar`;
    if (seen.has(leaf)) return null;
    seen.add(leaf);
    result.push({ leaf, sha256: parsed.sha256, bytes: parsed.bytes });
  }
  return result;
};

/** Release the publish plan operates on, derived from the locked row and slot. */
const planReleaseId = (
  action: ExtensionCustodyAction,
  row: CustodyPublishRow,
  slot: CustodySlotRow,
): string | null => {
  if (action === 'install' || action === 'update' || action === 'rollback') {
    if (row.releaseId === null || !isCanonicalExtensionUuid(row.releaseId)) return null;
    return row.releaseId;
  }
  if (row.releaseId !== null) return null;
  if (slot.slotReleaseId === null || !isCanonicalExtensionUuid(slot.slotReleaseId)) return null;
  return slot.slotReleaseId;
};
