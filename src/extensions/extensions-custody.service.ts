/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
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
import { isSupportedExtensionProfile } from './extensions.profiles';
import { EXTENSIONS_MAX_JAR_BYTES } from './extensions.resources';
import type { ExtensionsCatalogSnapshot } from './extensions-control';
import { ExtensionsControlStore, isCanonicalExtensionUuid } from './extensions-control';
import {
  EXTENSIONS_CUSTODY_MEMORY_BYTES,
  EXTENSIONS_CUSTODY_NANO_CPUS,
  EXTENSIONS_CUSTODY_PIDS,
  EXTENSIONS_CUSTODY_PUBLISH_PHASE,
  EXTENSIONS_CUSTODY_RECEIPT_MAX_BYTES,
  EXTENSIONS_CUSTODY_TIMEOUT_MS,
  type ExtensionCustodyAction,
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
  isExtensionCustodyPhase,
  isExtensionCustodyVerb,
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
  type ExtensionEffectAuthorization,
  isDispatchEvidenceFresh,
  isEffectAuthorizationBound,
  isEffectInspectionBound,
} from './extensions-dispatch';
import { ExtensionsFenceService } from './extensions-fence.service';
import {
  EXTENSIONS_INSPECTOR_IMAGE_ENV,
  SERVER_EXTENSIONS_STATE_DIR_ENV,
} from './extensions-inspector';
import { EXTENSION_OPERATION_ACTIVE_STATES } from './extensions-operation-state';

const errorName = (error: unknown): string =>
  error instanceof Error ? error.name : 'unknown_error';

export interface ExtensionsCustodyRunInput {
  readonly operationId: string;
  readonly verb: ExtensionCustodyVerb;
  readonly phase?: ExtensionCustodyPhase;
  /**
   * Release the effect operates on when the operation row carries no release
   * (enable/disable/remove target the slot's current release). Only used by
   * the worker effect path; the catalog approval is still rechecked.
   */
  readonly releaseId?: string;
}

export interface ExtensionsCustodyPublishRunInput {
  readonly operationId: string;
  readonly action: ExtensionCustodyAction;
  readonly targetEnabled: boolean;
  readonly releaseId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly previous: ExtensionCustodyFingerprint | null;
  readonly liveRoot: string;
  readonly liveDevice: string;
  readonly liveInode: string;
  /**
   * Effect-boundary authorization proof (session/policy/approval reads made by
   * `ExtensionsWorkerService.verifyEffectBoundary`); re-verified here at the
   * last gate before the helper container is created.
   */
  readonly authorization: ExtensionEffectAuthorization;
  /**
   * Networkless inspector receipt that approved these exact sealed bytes; the
   * publish boundary refuses without a matching proof.
   */
  readonly inspection: {
    readonly operationId: string;
    readonly serverId: string;
    readonly slotSha256: string;
    readonly slotBytes: number;
  };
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
  readonly actorId: string | null;
  readonly refreshRowId: string | null;
  readonly attempts: number;
  readonly incarnation: string | null;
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
 * raw bytes). It is not wired to any effect/publish path.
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
    if (!isCanonicalExtensionUuid(input.operationId) || !isExtensionCustodyVerb(input.verb)) {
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
    //    server/package/release.
    const pinned = await this.verifyPinnedCatalog(record.installationId);
    if (!pinned.ok) return { ok: false, refusal: pinned.refusal };
    const release = pinned.snapshot.catalog.releases.find(
      (candidate) =>
        candidate.releaseId === releaseId &&
        candidate.packageId === row.packageId &&
        candidate.serverIds.includes(row.serverId),
    );
    if (release === undefined) return { ok: false, refusal: 'APPROVAL_REQUIRED' };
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
      sha256: release.sha256,
      bytes: release.bytes,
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

    const result = await this.invokeHelper({ kind: 'base', request }, image);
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
   * trusted request is rebuilt from committed DB state, the host custody
   * record and the boot-pinned catalog approval (never from caller-supplied
   * paths); the only caller inputs are the typed action, target enabled state
   * and expected previous live orientation of the operation being effected,
   * and the catalog digest/bytes must match. Typed receipt only.
   */
  async runPublish(
    input: ExtensionsCustodyPublishRunInput,
  ): Promise<ExtensionCustodyPublishResult> {
    if (!this.boot.enabled || !this.boot.writesEnabled) {
      return { ok: false, refusal: 'WRITES_DISABLED' };
    }
    if (
      !isCanonicalExtensionUuid(input.operationId) ||
      !isCanonicalExtensionUuid(input.releaseId) ||
      !/^[0-9a-f]{64}$/u.test(input.sha256) ||
      !Number.isSafeInteger(input.bytes) ||
      input.bytes <= 0 ||
      input.bytes > EXTENSIONS_MAX_JAR_BYTES
    ) {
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
          package_id::text AS "packageId",
          release_id::text AS "releaseId",
          target_container_id AS "targetContainerId",
          actor_id AS "actorId",
          refresh_row_id AS "refreshRowId",
          attempts,
          incarnation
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
      row.state !== 'RUNNING'
    ) {
      return { ok: false, refusal: 'OPERATION_STALE' };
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
      !isSupportedExtensionProfile(record.profile)
    ) {
      return { ok: false, refusal: 'HOST_CUSTODY' };
    }

    const pinned = await this.verifyPinnedCatalog(record.installationId);
    if (!pinned.ok) return { ok: false, refusal: pinned.refusal };
    const release = pinned.snapshot.catalog.releases.find(
      (candidate) =>
        candidate.releaseId === input.releaseId &&
        candidate.packageId === row.packageId &&
        candidate.serverIds.includes(row.serverId),
    );
    if (release === undefined) return { ok: false, refusal: 'APPROVAL_REQUIRED' };
    if (
      release.profile.provider !== record.profile.provider ||
      release.profile.minecraftVersion !== record.profile.minecraftVersion ||
      release.profile.loaderVersion !== record.profile.loaderVersion ||
      release.profile.jvmVersion !== record.profile.jvmVersion ||
      release.profile.image !== record.profile.image ||
      release.profile.platform !== record.profile.platform ||
      release.sha256 !== input.sha256 ||
      release.bytes !== input.bytes
    ) {
      return { ok: false, refusal: 'APPROVAL_REQUIRED' };
    }

    const stateRoot = parseExtensionCustodyRoot(
      this.configService.get<string>(SERVER_EXTENSIONS_STATE_DIR_ENV),
    );
    const liveRoot = parseExtensionCustodyRoot(input.liveRoot);
    if (stateRoot === null || liveRoot === null || stateRoot === liveRoot) {
      return { ok: false, refusal: 'CUSTODY_DIRS_UNAVAILABLE' };
    }
    if (input.action === 'install' && (input.targetEnabled || input.previous !== null)) {
      return { ok: false, refusal: 'INVALID_REQUEST' };
    }
    const request: ExtensionCustodyPublishRequest = {
      verb: 'publish',
      serverId: row.serverId,
      enrollmentId: row.enrollmentId,
      operationId: row.id,
      packageId: row.packageId,
      releaseId: release.releaseId,
      sha256: release.sha256,
      bytes: release.bytes,
      phase: 'SUCCEEDED',
      expected: null,
      actual: null,
      inboxRoot: null,
      stateRoot,
      action: input.action,
      targetEnabled: input.targetEnabled,
      previous: input.previous,
      liveRoot,
      liveDevice: input.liveDevice,
      liveInode: input.liveInode,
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
    // Last gate before the Docker effect: the inspection proof, the effect
    // authorization binding, the live refresh-session row and the 250 ms
    // freshness window are all re-verified here, immediately before the
    // helper container would be created.
    const boundary = await this.verifyPublishBoundary(row, {
      authorization: input.authorization,
      inspection: input.inspection,
      expectedSha256: release.sha256,
      expectedBytes: release.bytes,
      pinnedCatalogSha256: pinned.snapshot.sha256,
      operationId: input.operationId,
      serverId: row.serverId,
    });
    if (boundary !== null) return { ok: false, refusal: boundary };
    const result = await this.invokeHelper({ kind: 'publish', request }, image);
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

  /**
   * Final pre-Docker gateway for the publish effect. Every condition here
   * must hold immediately before the helper container is created:
   *
   * - the networkless inspection receipt is bound to this operation, server,
   *   sealed slot digest and byte length, and its catalog snapshot is the
   *   boot-pinned one that approved the release;
   * - the effect authorization proof is bound to this exact operation
   *   attempt (attempts/incarnation/actor/session row);
   * - the live refresh-session row the admission was verified against is
   *   still present, belongs to the actor and is unexpired (a revoked session
   *   between dispatch and effect refuses here);
   * - the 250 ms freshness window from the earliest fresh authorization read
   *   has not elapsed.
   *
   * Returns a typed refusal or null; no Docker call happens on refusal.
   */
  private async verifyPublishBoundary(
    row: CustodyPublishRow,
    input: {
      readonly authorization: ExtensionEffectAuthorization;
      readonly inspection: {
        readonly operationId: string;
        readonly serverId: string;
        readonly slotSha256: string;
        readonly slotBytes: number;
      };
      readonly expectedSha256: string;
      readonly expectedBytes: number;
      readonly pinnedCatalogSha256: string;
      readonly operationId: string;
      readonly serverId: string;
    },
  ): Promise<ExtensionCustodyRefusal | null> {
    const authorization = input.authorization;
    if (
      row.actorId === null ||
      row.refreshRowId === null ||
      row.incarnation === null ||
      !Number.isSafeInteger(row.attempts)
    ) {
      return 'AUTHORITY_LOST';
    }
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
    if (authorization.catalogSha256 !== input.pinnedCatalogSha256) {
      return 'CATALOG_STALE';
    }
    if (
      !isEffectInspectionBound(input.inspection, {
        operationId: input.operationId,
        serverId: input.serverId,
        sha256: input.expectedSha256,
        bytes: input.expectedBytes,
      })
    ) {
      return 'APPROVAL_REQUIRED';
    }
    // Fresh session-row validity at the last gate: a revoked or expired
    // refresh session cannot proceed to the Docker effect.
    try {
      const rows = await this.db.execute<{ live: number }>(sql`
        SELECT 1 AS live FROM refresh_tokens
        WHERE id = ${row.refreshRowId}
          AND user_id = ${row.actorId}
          AND expires_at > now()
        LIMIT 1
      `);
      if (rows[0] === undefined) return 'AUTHORITY_LOST';
    } catch (error) {
      this.logger.warn(`publish boundary session read failed: ${errorName(error)}`);
      return 'DB_UNAVAILABLE';
    }
    if (!isDispatchEvidenceFresh(authorization.checkedAtMs, Date.now())) {
      return 'CATALOG_STALE';
    }
    return null;
  }

  private async invokeHelper(
    invocation: CustodyHelperInvocation,
    image: string,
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
      if (!verifyExtensionCustodyInspect(inspect, { image, labels, binds })) {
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
