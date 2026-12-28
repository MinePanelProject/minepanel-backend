/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  PreconditionFailedException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { DockerService } from 'src/docker/docker.service';
import {
  hasActiveBackup,
  hasActiveExtensionOperation,
  hasActiveFileOperation,
  lockLifecycle,
  lockServerRowForUpdate,
  setClaimLockBudget,
} from 'src/servers/lifecycle-fence';
import {
  EXTENSIONS_BOOT_SNAPSHOT,
  type ExtensionsBootSnapshot,
  resolveExtensionsBootSnapshot,
} from './extensions.config';
import { isSupportedExtensionProfile, sameExtensionProfile } from './extensions.profiles';
import {
  EXTENSIONS_MAX_ACTIVE_JARS,
  EXTENSIONS_MAX_JAR_BYTES,
  EXTENSIONS_MAX_SLOTS,
  evaluateExtensionWorkerSlot,
} from './extensions.resources';
import {
  type ExtensionHostRecord,
  type ExtensionsCatalogSnapshot,
  ExtensionsControlStore,
  isCanonicalExtensionUuid,
} from './extensions-control';
import { parseExtensionCustodyImage, verifyExtensionCustodyInspect } from './extensions-custody';
import { type ExtensionCustodyView, ExtensionsFenceService } from './extensions-fence.service';
import { EXTENSIONS_INSPECTOR_IMAGE_ENV } from './extensions-inspector';
import { extensionWorkerSlotKey } from './extensions-operation-state';
import {
  EXTENSIONS_PRESTART_MEMORY_BYTES,
  EXTENSIONS_PRESTART_NANO_CPUS,
  EXTENSIONS_PRESTART_PIDS,
  EXTENSIONS_PRESTART_RECEIPT_MAX_BYTES,
  EXTENSIONS_PRESTART_TIMEOUT_MS,
  type ExtensionInventoryRow,
  type ExtensionPrestartAdmission,
  type ExtensionPrestartProof,
  type ExtensionPrestartReason,
  type ExtensionPrestartReceipt,
  type ExtensionPrestartRequest,
  ExtensionsPrestartLane,
  extensionInventoryDigest,
  extensionPrestartContainerName,
  extensionPrestartEnv,
  extensionPrestartLabels,
  extensionPrestartLoaderBind,
  extensionPrestartLoaderDir,
  isIssuedExtensionPrestartProof,
  isKnownPrestartHelperRefusal,
  isPrestartBindingFresh,
  issueExtensionPrestartPreflight,
  issueExtensionPrestartProof,
  isValidExtensionPrestartRequest,
  mapPrestartHelperRefusal,
  parseExtensionPrestartBindSource,
  parseExtensionPrestartPolicyRefusal,
  parseExtensionPrestartReceipt,
  parseExtensionPrestartReceiptLine,
} from './extensions-prestart';

const errorName = (error: unknown): string =>
  error instanceof Error ? error.name : 'unknown_error';

const refusalException = (reason: ExtensionPrestartReason): HttpException => {
  const body = (error: string, message: string) => ({ error, message, reason });
  switch (reason) {
    case 'CATALOG_DRIFT':
      return new PreconditionFailedException(
        body('ExtensionRevisionStale', 'Extension revision is stale'),
      );
    case 'APPROVAL_REQUIRED':
      return new ConflictException(
        body('ExtensionApprovalRequired', 'Extension approval required'),
      );
    case 'WORKER_LANE':
    case 'ACTIVE_OPERATION':
      return new ConflictException(body('ExtensionBusy', 'Extension target is busy'));
    case 'AUTHORITY_LOST':
      return new ForbiddenException(body('FORBIDDEN', 'Extension lifecycle authority lost'));
    case 'CUSTODY_UNAVAILABLE':
    case 'CATALOG_UNAVAILABLE':
    case 'INVENTORY_UNAVAILABLE':
    case 'LOADER_UNAVAILABLE':
    case 'HELPER_UNAVAILABLE':
    case 'SCAN_TIMEOUT':
    case 'PROOF_EXPIRED':
    case 'PROOF_INVALID':
    case 'CONTAINER_UNAVAILABLE':
    case 'CONTAINER_FAILED':
      return new ServiceUnavailableException(
        body('ExtensionUnavailable', 'Extension state unavailable'),
      );
    default:
      return new ConflictException(body('ExtensionQuarantined', 'Extension target is quarantined'));
  }
};

interface PrestartPreflightContext {
  readonly record: ExtensionHostRecord;
  readonly expected: readonly { leaf: string; sha256: string; bytes: number }[];
  readonly inventoryDigest: string;
  readonly catalog: ExtensionsCatalogSnapshot;
  readonly loaderDirHost: string;
  readonly provider: 'paper' | 'fabric';
}

interface PrestartInventoryQueryRow extends Record<string, unknown> {
  readonly package_id: string;
  readonly release_id: string;
  readonly digest: string;
  readonly size_bytes: string;
  readonly state: string;
  readonly live_leaf: string;
}

interface PrestartEnrollmentQueryRow extends Record<string, unknown> {
  readonly enrollment_id: string;
  readonly profile: string;
  readonly binding_generation: string;
  readonly recovery_hold: boolean;
}

export interface ExtensionPrestartStartInput {
  readonly serverId: string;
  readonly containerId: string;
  readonly custody: ExtensionCustodyView;
}

export interface ExtensionPrestartEffectScanInput {
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly containerId: string;
  readonly expected: readonly {
    readonly leaf: string;
    readonly sha256: string;
    readonly bytes: number;
  }[];
}

export interface ExtensionPrestartEffectScanResult {
  readonly entries: number;
  readonly rootDevice: string;
  readonly rootInode: string;
}

export interface ExtensionPrestartFinalInput {
  readonly serverId: string;
  readonly containerId: string;
  readonly proof: ExtensionPrestartProof;
  readonly actorId: string;
  readonly actorRole: string;
  readonly expectedStatus: string;
  readonly allowRestoreId?: string;
}

/**
 * Real prestart verifier service (Item 14 Gate B increment 6, design §3).
 *
 * For an enrolled target it runs the stopped-tree digest/layout/approval
 * check outside PG locks through the networkless `prestart` helper mode,
 * issues a short-lived typed proof, and performs the final pre-Docker-start
 * recheck (host custody, catalog identity, stopped container state, lifecycle
 * fence order 7332 -> server row -> enrollment/inventory/lease/authority).
 *
 * It runs even while the Item 14 API/write flags are off: an enrolled target
 * refuses on any failure and stays stopped. Positively unenrolled targets are
 * a no-op passthrough and keep the ordinary lifecycle behavior.
 */
@Injectable()
export class ExtensionsPrestartService {
  private readonly logger = new Logger('ExtensionsPrestart');
  private readonly boot: ExtensionsBootSnapshot;
  private readonly lane = new ExtensionsPrestartLane();
  private readonly activeProofs = new Map<string, string>();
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
  ) {
    this.boot = boot ?? resolveExtensionsBootSnapshot(configService);
  }

  private refuse(reason: ExtensionPrestartReason): never {
    this.logger.warn(`prestart refused: ${reason}`);
    throw refusalException(reason);
  }

  private async loadPinnedCatalog(): Promise<ExtensionsCatalogSnapshot> {
    if (this.bootCatalogLoaded) {
      if (this.bootCatalog === null) return this.refuse('CATALOG_UNAVAILABLE');
      return this.bootCatalog;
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
      return this.refuse('CATALOG_UNAVAILABLE');
    }
    try {
      const control = new ExtensionsControlStore(this.boot.controlDir, { installationId });
      this.bootCatalog = await control.loadCatalog();
    } catch {
      this.bootCatalog = null;
      return this.refuse('CATALOG_UNAVAILABLE');
    }
    return this.bootCatalog;
  }

  private async verifyPinnedCatalog(installationId: string): Promise<ExtensionsCatalogSnapshot> {
    const pinned = await this.loadPinnedCatalog();
    const control = new ExtensionsControlStore(this.boot.controlDir, { installationId });
    let drift: 'stable' | 'drifted' | 'unavailable';
    try {
      drift = await control.verifyCatalogDrift(pinned);
    } catch {
      return this.refuse('CATALOG_UNAVAILABLE');
    }
    if (drift === 'unavailable') return this.refuse('CATALOG_UNAVAILABLE');
    if (drift === 'drifted') return this.refuse('CATALOG_DRIFT');
    return pinned;
  }

  private async runPreflightChecks(input: {
    readonly serverId: string;
    readonly containerId: string;
    readonly custody: ExtensionCustodyView;
  }): Promise<PrestartPreflightContext> {
    const { custody } = input;
    if (custody.kind === 'unavailable') return this.refuse('CUSTODY_UNAVAILABLE');
    if (custody.kind === 'quarantined') return this.refuse('CUSTODY_MISMATCH');
    if (custody.kind !== 'enrolled') return this.refuse('TARGET_MISMATCH');
    const record = custody.record;
    if (record.state !== 'active' || record.recoveryHold) return this.refuse('HOLD_ACTIVE');
    if (record.containerId !== input.containerId) return this.refuse('TARGET_MISMATCH');
    if (!isSupportedExtensionProfile(record.profile)) return this.refuse('TARGET_MISMATCH');
    const provider = record.profile.provider;

    // 1) Bounded DB reads, no transaction or lock held across FS/Docker work.
    let enrollment: PrestartEnrollmentQueryRow | undefined;
    let inventoryRows: PrestartInventoryQueryRow[];
    let setRevision: string | null = null;
    try {
      const enrollments = await this.db.execute<PrestartEnrollmentQueryRow>(sql`
        SELECT enrollment_id::text AS enrollment_id, profile, binding_generation, recovery_hold
        FROM server_extension_enrollments
        WHERE server_id = ${input.serverId}
        LIMIT 1
      `);
      enrollment = enrollments[0];
      const sets = await this.db.execute<{ revision: string }>(sql`
        SELECT revision FROM server_extension_sets WHERE server_id = ${input.serverId} LIMIT 1
      `);
      setRevision = sets[0]?.revision ?? null;
      inventoryRows = await this.db.execute<PrestartInventoryQueryRow>(sql`
        SELECT package_id::text AS package_id, release_id::text AS release_id, digest,
               size_bytes::text AS size_bytes, state, live_leaf
        FROM server_extensions
        WHERE server_id = ${input.serverId}
        ORDER BY package_id, live_leaf
        LIMIT ${EXTENSIONS_MAX_SLOTS + 1}
      `);
    } catch (error) {
      this.logger.warn(`prestart inventory read failed: ${errorName(error)}`);
      return this.refuse('INVENTORY_UNAVAILABLE');
    }
    if (enrollment === undefined) return this.refuse('ENROLLMENT_MISMATCH');
    if (
      enrollment.enrollment_id !== record.enrollmentId ||
      enrollment.binding_generation !== record.bindingGeneration ||
      enrollment.profile !== provider ||
      enrollment.recovery_hold
    ) {
      return this.refuse('ENROLLMENT_MISMATCH');
    }
    if (inventoryRows.length > EXTENSIONS_MAX_SLOTS) return this.refuse('INVENTORY_MISMATCH');
    if (setRevision === null) return this.refuse('INVENTORY_UNAVAILABLE');

    const items: ExtensionInventoryRow[] = [];
    const expected: { leaf: string; sha256: string; bytes: number }[] = [];
    const enabledRows: {
      readonly packageId: string;
      readonly releaseId: string;
      readonly digest: string;
      readonly bytes: number;
    }[] = [];
    for (const row of inventoryRows) {
      if (
        !isCanonicalExtensionUuid(row.package_id) ||
        !isCanonicalExtensionUuid(row.release_id) ||
        !/^[0-9a-f]{64}$/u.test(row.digest) ||
        row.live_leaf !== `mp-${row.package_id}.jar` ||
        (row.state !== 'enabled' && row.state !== 'disabled' && row.state !== 'removed')
      ) {
        return this.refuse('INVENTORY_MISMATCH');
      }
      const bytes = Number(row.size_bytes);
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > EXTENSIONS_MAX_JAR_BYTES) {
        return this.refuse('INVENTORY_MISMATCH');
      }
      items.push({
        packageId: row.package_id,
        releaseId: row.release_id,
        digest: row.digest,
        sizeBytes: bytes,
        state: row.state,
        liveLeaf: row.live_leaf,
      });
      if (row.state === 'enabled') {
        if (bytes <= 0) return this.refuse('INVENTORY_MISMATCH');
        enabledRows.push({
          packageId: row.package_id,
          releaseId: row.release_id,
          digest: row.digest,
          bytes,
        });
      }
    }
    if (enabledRows.length > EXTENSIONS_MAX_ACTIVE_JARS) return this.refuse('INVENTORY_MISMATCH');
    for (const row of enabledRows) {
      expected.push({ leaf: `mp-${row.packageId}.jar`, sha256: row.digest, bytes: row.bytes });
    }
    const inventoryDigest = extensionInventoryDigest({
      enrollmentId: enrollment.enrollment_id,
      bindingGeneration: enrollment.binding_generation,
      profile: enrollment.profile,
      setRevision,
      items,
    });

    // 2) Boot-pinned catalog identity, drift and exact approvals (design §2.1).
    const catalog = await this.verifyPinnedCatalog(record.installationId);
    for (const row of enabledRows) {
      const release = catalog.catalog.releases.find(
        (candidate) =>
          candidate.releaseId === row.releaseId &&
          candidate.packageId === row.packageId &&
          candidate.serverIds.includes(input.serverId),
      );
      if (
        release === undefined ||
        release.sha256 !== row.digest ||
        release.bytes !== row.bytes ||
        !sameExtensionProfile(release.profile, record.profile)
      ) {
        return this.refuse('APPROVAL_REQUIRED');
      }
    }

    // 3) Host-global worker lane: no parallel heavy scan or active host worker.
    let activeWorkers = 0;
    try {
      const rows = await this.db.execute<{ count: number }>(sql`
        SELECT count(*)::int AS count
        FROM server_extension_operations
        WHERE worker_slot_key = ${extensionWorkerSlotKey(record.installationId)}
          AND state IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING','AMBIGUOUS')
      `);
      activeWorkers = Number(rows[0]?.count ?? 0);
    } catch (error) {
      this.logger.warn(`prestart worker lane read failed: ${errorName(error)}`);
      return this.refuse('INVENTORY_UNAVAILABLE');
    }
    if (!evaluateExtensionWorkerSlot(activeWorkers).ok) return this.refuse('WORKER_LANE');

    // 4) Trusted daemon-host roots and helper availability.
    const rawBindSource =
      this.configService.get<string>('MC_DATA_BIND_SOURCE') ??
      this.configService.get<string>('MC_DATA_PATH') ??
      '/mc-data';
    const bindSource = parseExtensionPrestartBindSource(rawBindSource);
    if (bindSource === null) return this.refuse('HELPER_UNAVAILABLE');
    const loaderDirHost = extensionPrestartLoaderDir({
      bindSource,
      serverId: input.serverId,
      provider,
    });
    const image = parseExtensionCustodyImage(
      this.configService.get<string>(EXTENSIONS_INSPECTOR_IMAGE_ENV),
    );
    if (image === null || this.dockerService === undefined || this.dockerService === null) {
      return this.refuse('HELPER_UNAVAILABLE');
    }
    return { record, expected, inventoryDigest, catalog, loaderDirHost, provider };
  }

  async preflightStart(
    input: ExtensionPrestartStartInput,
  ): Promise<ExtensionPrestartAdmission | undefined> {
    if (input.custody.kind !== 'enrolled') return undefined;
    const context = await this.runPreflightChecks(input);
    if (this.lane.busy) return this.refuse('WORKER_LANE');
    const preflight = issueExtensionPrestartPreflight({
      serverId: input.serverId,
      enrollmentId: context.record.enrollmentId,
      containerId: input.containerId,
      bindingGeneration: context.record.bindingGeneration,
      catalogSha256: context.catalog.sha256,
      catalogFileIdentity: context.catalog.fileIdentity,
      inventoryDigest: context.inventoryDigest,
      rootDevice: context.record.loaderBind.device,
      rootInode: context.record.loaderBind.inode,
      verifiedAtMs: Date.now(),
    });
    return { kind: 'restart-preflight', preflight };
  }

  async prepareStart(
    input: ExtensionPrestartStartInput,
  ): Promise<ExtensionPrestartAdmission | undefined> {
    if (input.custody.kind !== 'enrolled') return undefined;
    const context = await this.runPreflightChecks(input);
    const request: ExtensionPrestartRequest = {
      serverId: input.serverId,
      enrollmentId: context.record.enrollmentId,
      expected: context.expected,
    };
    if (!isValidExtensionPrestartRequest(request)) return this.refuse('INVENTORY_MISMATCH');
    if (!this.lane.tryAcquire()) return this.refuse('WORKER_LANE');
    let receipt: ExtensionPrestartReceipt;
    try {
      receipt = await this.runHelperScan(context, request);
    } finally {
      this.lane.release();
    }
    if (
      receipt.rootDevice !== context.record.loaderBind.device ||
      receipt.rootInode !== context.record.loaderBind.inode
    ) {
      return this.refuse('HOST_BINDING_MISMATCH');
    }
    const proof = issueExtensionPrestartProof({
      serverId: input.serverId,
      enrollmentId: context.record.enrollmentId,
      containerId: input.containerId,
      bindingGeneration: context.record.bindingGeneration,
      catalogSha256: context.catalog.sha256,
      catalogFileIdentity: context.catalog.fileIdentity,
      inventoryDigest: context.inventoryDigest,
      rootDevice: receipt.rootDevice,
      rootInode: receipt.rootInode,
      expectedEntries: receipt.entries,
      verifiedAtMs: Date.now(),
    });
    this.activeProofs.set(input.serverId, proof.id);
    return { kind: 'verified-start', proof };
  }

  /**
   * Post-effect verification boundary (design §3): rehashes the live loader
   * tree through the same stopped-tree `prestart` helper scan against the
   * proposed terminal enabled set, without reading or mutating the DB
   * inventory (the projection is committed only after this scan passes). The
   * helper receipt must still bind to the attested loader device/inode.
   */
  async scanEffectTree(
    input: ExtensionPrestartEffectScanInput,
  ): Promise<ExtensionPrestartEffectScanResult> {
    const custody = await this.fence.custody(input.serverId);
    if (custody.kind === 'unavailable') return this.refuse('CUSTODY_UNAVAILABLE');
    if (custody.kind === 'quarantined') return this.refuse('CUSTODY_MISMATCH');
    if (custody.kind !== 'enrolled') return this.refuse('TARGET_MISMATCH');
    const record = custody.record;
    if (record.state !== 'active' || record.recoveryHold) return this.refuse('HOLD_ACTIVE');
    if (record.enrollmentId !== input.enrollmentId) return this.refuse('ENROLLMENT_MISMATCH');
    if (record.containerId !== input.containerId) return this.refuse('TARGET_MISMATCH');
    if (!isSupportedExtensionProfile(record.profile)) return this.refuse('TARGET_MISMATCH');
    const provider = record.profile.provider;
    const request: ExtensionPrestartRequest = {
      serverId: input.serverId,
      enrollmentId: input.enrollmentId,
      expected: input.expected,
    };
    if (!isValidExtensionPrestartRequest(request)) return this.refuse('INVENTORY_MISMATCH');
    const rawBindSource =
      this.configService.get<string>('MC_DATA_BIND_SOURCE') ??
      this.configService.get<string>('MC_DATA_PATH') ??
      '/mc-data';
    const bindSource = parseExtensionPrestartBindSource(rawBindSource);
    if (bindSource === null) return this.refuse('HELPER_UNAVAILABLE');
    const loaderDirHost = extensionPrestartLoaderDir({
      bindSource,
      serverId: input.serverId,
      provider,
    });
    const image = parseExtensionCustodyImage(
      this.configService.get<string>(EXTENSIONS_INSPECTOR_IMAGE_ENV),
    );
    if (image === null || this.dockerService === undefined || this.dockerService === null) {
      return this.refuse('HELPER_UNAVAILABLE');
    }
    if (!this.lane.tryAcquire()) return this.refuse('WORKER_LANE');
    let receipt: ExtensionPrestartReceipt;
    try {
      receipt = await this.runHelperScan({ loaderDirHost }, request);
    } finally {
      this.lane.release();
    }
    if (
      receipt.rootDevice !== record.loaderBind.device ||
      receipt.rootInode !== record.loaderBind.inode
    ) {
      return this.refuse('HOST_BINDING_MISMATCH');
    }
    return {
      entries: receipt.entries,
      rootDevice: receipt.rootDevice,
      rootInode: receipt.rootInode,
    };
  }

  private async runHelperScan(
    context: { readonly loaderDirHost: string },
    request: ExtensionPrestartRequest,
  ): Promise<ExtensionPrestartReceipt> {
    const docker = this.dockerService;
    const image = parseExtensionCustodyImage(
      this.configService.get<string>(EXTENSIONS_INSPECTOR_IMAGE_ENV),
    );
    if (docker === undefined || docker === null || image === null) {
      return this.refuse('HELPER_UNAVAILABLE');
    }
    const labels = extensionPrestartLabels(request.serverId);
    const bind = extensionPrestartLoaderBind(context.loaderDirHost);
    const binds = [bind];
    let containerId: string | null = null;
    try {
      try {
        containerId = await docker.createRestoreContainer({
          name: extensionPrestartContainerName(request.serverId),
          image,
          cmd: ['prestart'],
          env: extensionPrestartEnv(request),
          labels,
          binds,
          memoryBytes: EXTENSIONS_PRESTART_MEMORY_BYTES,
          nanoCpus: EXTENSIONS_PRESTART_NANO_CPUS,
          pidsLimit: EXTENSIONS_PRESTART_PIDS,
        });
      } catch (error) {
        this.logger.warn(`prestart helper create failed: ${errorName(error)}`);
        return this.refuse('CONTAINER_FAILED');
      }
      try {
        await docker.startContainer(containerId);
      } catch (error) {
        this.logger.warn(`prestart helper start failed: ${errorName(error)}`);
        return this.refuse('CONTAINER_FAILED');
      }
      let exitCode: number;
      try {
        const wait = await docker.waitRestoreContainer(containerId, EXTENSIONS_PRESTART_TIMEOUT_MS);
        exitCode = wait.exitCode;
      } catch (error) {
        if (error instanceof ServiceUnavailableException) return this.refuse('SCAN_TIMEOUT');
        this.logger.warn(`prestart helper wait failed: ${errorName(error)}`);
        return this.refuse('CONTAINER_FAILED');
      }
      let inspect: Awaited<ReturnType<DockerService['inspectRestoreContainer']>>;
      try {
        inspect = await docker.inspectRestoreContainer(containerId);
      } catch (error) {
        this.logger.warn(`prestart helper inspect failed: ${errorName(error)}`);
        return this.refuse('HELPER_UNAVAILABLE');
      }
      if (
        !verifyExtensionCustodyInspect(inspect, {
          image,
          labels,
          binds,
          env: extensionPrestartEnv(request),
          status: 'exited',
        })
      ) {
        this.logger.warn('prestart helper identity proof failed');
        return this.refuse('HELPER_UNAVAILABLE');
      }
      let logs = '';
      try {
        logs = await docker.readRestoreContainerLogs(
          containerId,
          inspect.startedAt === '' ? new Date(0).toISOString() : inspect.startedAt,
          EXTENSIONS_PRESTART_RECEIPT_MAX_BYTES,
        );
      } catch (error) {
        this.logger.warn(`prestart helper receipt read failed: ${errorName(error)}`);
        return this.refuse(exitCode === 0 ? 'HELPER_UNAVAILABLE' : 'CONTAINER_FAILED');
      }
      if (exitCode !== 0) {
        const refused = parseExtensionPrestartPolicyRefusal(logs);
        if (refused !== null && isKnownPrestartHelperRefusal(refused)) {
          return this.refuse(mapPrestartHelperRefusal(refused));
        }
        return this.refuse('CONTAINER_FAILED');
      }
      const line = parseExtensionPrestartReceiptLine(logs);
      if (line === null) return this.refuse('HELPER_UNAVAILABLE');
      const parsed = parseExtensionPrestartReceipt(line, request);
      if (parsed.kind === 'ok') return parsed.receipt;
      if (parsed.kind === 'refused' && isKnownPrestartHelperRefusal(parsed.reason)) {
        return this.refuse(mapPrestartHelperRefusal(parsed.reason));
      }
      return this.refuse('HELPER_UNAVAILABLE');
    } finally {
      if (containerId !== null) {
        try {
          await docker.removeContainer(containerId, true);
        } catch (error) {
          this.logger.warn(`prestart helper cleanup failed: ${errorName(error)}`);
        }
      }
    }
  }

  /**
   * Final pre-Docker-start recheck (design §3): fresh host custody, catalog
   * identity/drift, stopped container state, then the lifecycle fence order
   * `7332 -> server row -> enrollment/inventory/lease/authority`. All
   * filesystem and Docker I/O completes before the transaction opens.
   */
  async finalRecheck(input: ExtensionPrestartFinalInput): Promise<void> {
    const proof = input.proof;
    if (
      !isIssuedExtensionPrestartProof(proof) ||
      proof.serverId !== input.serverId ||
      proof.containerId !== input.containerId ||
      this.activeProofs.get(input.serverId) !== proof.id ||
      !isPrestartBindingFresh(proof.verifiedAtMs, Date.now())
    ) {
      return this.refuse('PROOF_INVALID');
    }

    // 1) Fresh host custody record (outside SQL locks).
    let custody: ExtensionCustodyView;
    try {
      custody = await this.fence.custody(input.serverId);
    } catch {
      return this.refuse('CUSTODY_UNAVAILABLE');
    }
    if (custody.kind === 'unavailable') return this.refuse('CUSTODY_UNAVAILABLE');
    if (custody.kind === 'quarantined') return this.refuse('CUSTODY_MISMATCH');
    if (custody.kind !== 'enrolled') return this.refuse('CUSTODY_MISMATCH');
    const record = custody.record;
    if (record.state !== 'active' || record.recoveryHold) return this.refuse('HOLD_ACTIVE');
    if (
      record.enrollmentId !== proof.enrollmentId ||
      record.containerId !== proof.containerId ||
      record.bindingGeneration !== proof.bindingGeneration ||
      record.loaderBind.device !== proof.rootDevice ||
      record.loaderBind.inode !== proof.rootInode ||
      !isSupportedExtensionProfile(record.profile)
    ) {
      return this.refuse('CUSTODY_MISMATCH');
    }

    // 2) Fresh catalog identity/drift against the boot-pinned snapshot.
    const catalog = await this.verifyPinnedCatalog(record.installationId);
    if (
      catalog.sha256 !== proof.catalogSha256 ||
      catalog.fileIdentity.device !== proof.catalogFileIdentity.device ||
      catalog.fileIdentity.inode !== proof.catalogFileIdentity.inode ||
      catalog.fileIdentity.size !== proof.catalogFileIdentity.size ||
      catalog.fileIdentity.mtimeMs !== proof.catalogFileIdentity.mtimeMs ||
      catalog.fileIdentity.ctimeMs !== proof.catalogFileIdentity.ctimeMs
    ) {
      return this.refuse('CATALOG_DRIFT');
    }

    // 3) Docker target stopped state (outside SQL locks).
    const docker = this.dockerService;
    if (docker === undefined || docker === null) return this.refuse('CONTAINER_UNAVAILABLE');
    let inspected: Awaited<ReturnType<DockerService['inspectContainer']>>;
    try {
      inspected = await docker.inspectContainer(input.containerId);
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        return this.refuse('CONTAINER_UNAVAILABLE');
      }
      if (error instanceof NotFoundException) return this.refuse('TARGET_CHANGED');
      return this.refuse('CONTAINER_UNAVAILABLE');
    }
    if (inspected.id !== input.containerId) return this.refuse('TARGET_CHANGED');
    if (
      inspected.running ||
      inspected.status === 'running' ||
      inspected.status === 'restarting' ||
      inspected.status === 'paused'
    ) {
      return this.refuse('TARGET_CHANGED');
    }
    if (
      inspected.status !== 'exited' &&
      inspected.status !== 'created' &&
      inspected.status !== 'dead'
    ) {
      return this.refuse('TARGET_CHANGED');
    }

    // 4) Final transaction: 7332 -> server row -> checks, no I/O under locks.
    const admission: ExtensionPrestartAdmission = { kind: 'verified-start', proof };
    try {
      await this.db.transaction(async (tx) => {
        await setClaimLockBudget(tx);
        await lockLifecycle(tx);
        await lockServerRowForUpdate(tx, input.serverId);
        const checkedAtMs = Date.now();
        if (!isPrestartBindingFresh(proof.verifiedAtMs, checkedAtMs)) {
          this.refuse('PROOF_EXPIRED');
        }
        await this.fence.assertStartInTx(tx, input.serverId, custody, admission);
        const serverRows = await tx.execute<{ status: string; container_id: string | null }>(sql`
          SELECT status, container_id FROM servers WHERE id = ${input.serverId} LIMIT 1
        `);
        const serverRow = serverRows?.[0];
        if (
          serverRow === undefined ||
          serverRow.status !== input.expectedStatus ||
          serverRow.container_id !== input.containerId
        ) {
          this.refuse('TARGET_CHANGED');
        }
        const userRows = await tx.execute<{
          role: string;
          status: string;
          must_change_password: boolean;
        }>(sql`
          SELECT role, status, must_change_password FROM users WHERE id = ${input.actorId} LIMIT 1
        `);
        const actor = userRows?.[0];
        if (
          actor === undefined ||
          actor.status !== 'ACTIVE' ||
          actor.must_change_password ||
          actor.role !== input.actorRole
        ) {
          this.refuse('AUTHORITY_LOST');
        }
        if (
          (await hasActiveBackup(tx, input.serverId)) ||
          (await hasActiveFileOperation(tx, input.serverId)) ||
          (await hasActiveExtensionOperation(tx, input.serverId))
        ) {
          this.refuse('ACTIVE_OPERATION');
        }
        const restoreRows = await tx.execute<{ id: string }>(sql`
          SELECT id::text AS id FROM server_restores
          WHERE server_id = ${input.serverId}
            AND status IN ('PENDING','RUNNING','AMBIGUOUS','NEEDS_ROLLBACK')
        `);
        if ((restoreRows ?? []).some((row) => row.id !== input.allowRestoreId)) {
          this.refuse('ACTIVE_OPERATION');
        }
      });
    } catch (error) {
      this.activeProofs.delete(input.serverId);
      throw error;
    }
    this.activeProofs.delete(input.serverId);
  }

  /**
   * Create path gate: a fresh server is never an enrolled target; a host
   * record or DB enrollment for that ID refuses before any Docker start.
   */
  async assertCreateStartAllowed(serverId: string): Promise<void> {
    const custody = await this.fence.assertStartCustody(serverId);
    if (custody.kind === 'enrolled') return this.refuse('ENROLLMENT_MISMATCH');
    let rows: { present: number }[];
    try {
      rows = await this.db.execute<{ present: number }>(sql`
        SELECT 1 AS present FROM server_extension_enrollments
        WHERE server_id = ${serverId} LIMIT 1
      `);
    } catch (error) {
      this.logger.warn(`prestart create enrollment read failed: ${errorName(error)}`);
      return this.refuse('INVENTORY_UNAVAILABLE');
    }
    if ((rows?.length ?? 0) > 0) return this.refuse('ENROLLMENT_MISMATCH');
  }
}
