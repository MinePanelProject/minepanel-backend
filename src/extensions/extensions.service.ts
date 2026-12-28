/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import crypto from 'node:crypto';
import { Inject, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import {
  serverExtensionEnrollments,
  serverExtensionOperations,
  serverExtensionSets,
  serverExtensions,
  servers,
} from 'src/db/schema';
import { queryCallerPolicySnapshot } from 'src/servers/caller-policy';
import {
  EXTENSIONS_BOOT_SNAPSHOT,
  type ExtensionsBootSnapshot,
  resolveExtensionsBootSnapshot,
} from './extensions.config';
import {
  ExtensionDomainError,
  extensionForbidden,
  extensionNotFound,
  extensionProfileUnsupported,
  extensionQuarantined,
  extensionRevisionStale,
  extensionTargetChanged,
  extensionUnavailable,
  extensionValidation,
  insufficientResources,
} from './extensions.errors';
import {
  isSupportedExtensionProfile,
  profileProviderForServerProvider,
  SUPPORTED_EXTENSION_PROFILES,
} from './extensions.profiles';
import {
  EXTENSIONS_GET_BUDGET_BYTES,
  EXTENSIONS_GET_HARD_CAP_BYTES,
  EXTENSIONS_ITEM_PROJECTION_MAX_BYTES,
  type ExtensionCatalogRelease,
  type ExtensionHostRecord,
  type ExtensionProfilePin,
  type ExtensionProfileProvider,
  ExtensionsControlStore,
  isCanonicalExtensionUuid,
} from './extensions-control';
import { type ExtensionSlotSnapshot } from './extensions-transitions';

export const EXTENSION_ACTIVE_STATES = [
  'ADMITTED',
  'STAGED',
  'PUBLISH_INTENT',
  'RUNNING',
  'AMBIGUOUS',
] as const;

export const EXTENSION_OPERATION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const EXTENSION_OPERATION_ACTIONS = [
  'install',
  'update',
  'enable',
  'disable',
  'remove',
  'rollback',
] as const;
export const EXTENSION_OPERATION_STATES = [
  'ADMITTED',
  'STAGED',
  'PUBLISH_INTENT',
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'AMBIGUOUS',
  'RESOLVED',
] as const;

export type ExtensionAvailability =
  | 'ready'
  | 'not_enrolled'
  | 'unsupported'
  | 'busy'
  | 'quarantined'
  | 'unavailable';

export interface ExtensionRollbackView {
  readonly releaseId: string;
  readonly enabled: boolean;
  readonly backupId: string;
}

export interface ExtensionInventoryItem {
  readonly packageId: string;
  readonly releaseId: string;
  readonly state: string;
  readonly rollback: ExtensionRollbackView | null;
}

export interface ExtensionApprovedReleaseView {
  readonly packageId: string;
  readonly releaseId: string;
  readonly version: string;
  readonly bytes: number;
  readonly requires: readonly string[];
  readonly conflicts: readonly string[];
}

export interface ExtensionInventoryView {
  readonly version: 1;
  readonly profile: ExtensionProfileProvider | null;
  readonly availability: ExtensionAvailability;
  readonly inventoryRevision: string | null;
  readonly items: readonly ExtensionInventoryItem[];
  readonly approvedReleases: readonly ExtensionApprovedReleaseView[];
}

export interface ExtensionOperationView {
  readonly operationId: string;
  readonly action: string;
  readonly state: string;
  readonly reason: string | null;
  readonly createdAt: string;
  readonly finishedAt: string | null;
}

export interface ExtensionsReadResult {
  readonly statusCode: 200;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface ExtensionAuthorizedCaller {
  readonly provider: string;
  readonly version: string;
  readonly status: string;
  readonly containerId: string | null;
}

export interface ExtensionMutationContext {
  readonly provider: ExtensionProfileProvider;
  readonly profile: ExtensionProfilePin;
  readonly enrollmentId: string;
  readonly bindingGeneration: string;
  readonly setRevision: string;
  readonly inventoryRevision: string;
  readonly catalogSha256: string;
  readonly catalogReleases: readonly ExtensionCatalogRelease[];
  readonly items: readonly ExtensionSlotSnapshot[];
  readonly hostRecord: ExtensionHostRecord;
  readonly targetContainerId: string;
  readonly installationId: string;
}

const NO_STORE_HEADERS = Object.freeze({
  'Cache-Control': 'no-store, private',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Type': 'application/json; charset=utf-8',
});

const compactJson = (value: unknown): string => JSON.stringify(value);

const assertBoundedInventory = (view: ExtensionInventoryView): string => {
  for (const item of view.items) {
    const itemBytes = Buffer.byteLength(compactJson(item), 'utf8');
    if (itemBytes > EXTENSIONS_ITEM_PROJECTION_MAX_BYTES) throw extensionUnavailable();
  }
  for (const release of view.approvedReleases) {
    const releaseBytes = Buffer.byteLength(compactJson(release), 'utf8');
    if (releaseBytes > 512) throw extensionUnavailable();
  }
  const body = compactJson(view);
  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes > EXTENSIONS_GET_BUDGET_BYTES || bytes > EXTENSIONS_GET_HARD_CAP_BYTES) {
    throw extensionUnavailable();
  }
  return body;
};

@Injectable()
export class ExtensionsService implements OnModuleInit {
  private readonly logger = new Logger(ExtensionsService.name);
  private readonly boot: ExtensionsBootSnapshot;
  private readonly control: ExtensionsControlStore;
  private catalog: Awaited<ReturnType<ExtensionsControlStore['loadCatalog']>> | null = null;
  private catalogLoaded = false;

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    configService: ConfigService,
    @Optional()
    @Inject(EXTENSIONS_BOOT_SNAPSHOT)
    boot?: ExtensionsBootSnapshot,
  ) {
    this.boot = boot ?? resolveExtensionsBootSnapshot(configService);
    const installationIdRaw = configService.get<string>('FS_DEPLOYMENT_ID');
    const installationId =
      typeof installationIdRaw === 'string' &&
      installationIdRaw.length > 0 &&
      installationIdRaw === installationIdRaw.trim()
        ? installationIdRaw
        : null;
    this.control = new ExtensionsControlStore(this.boot.controlDir, { installationId });
  }

  async onModuleInit(): Promise<void> {
    if (!this.boot.enabled || !this.control.configured) return;
    try {
      this.catalog = await this.control.loadCatalog();
      this.catalogLoaded = true;
    } catch {
      this.catalog = null;
      this.catalogLoaded = true;
      this.logger.warn('Extension catalog unavailable at boot; extension surface stays closed');
    }
  }

  async authorizeAdminCaller(serverId: string, userId: string): Promise<ExtensionAuthorizedCaller> {
    if (!isCanonicalExtensionUuid(serverId) || userId.length === 0) {
      throw extensionValidation();
    }
    let snapshot: Awaited<ReturnType<typeof queryCallerPolicySnapshot>>;
    try {
      snapshot = await queryCallerPolicySnapshot(this.db, {
        userId,
        serverId,
        modPermission: null,
      });
    } catch {
      throw extensionUnavailable();
    }
    if (snapshot.kind === 'not_found') throw extensionNotFound();
    if (snapshot.kind === 'forbidden') throw extensionForbidden();
    if (snapshot.role !== 'ADMIN') throw extensionForbidden();
    const [server] = await this.db
      .select({
        provider: servers.provider,
        version: servers.version,
        status: servers.status,
        containerId: servers.containerId,
      })
      .from(servers)
      .where(eq(servers.id, serverId))
      .limit(1)
      .catch(() => {
        throw extensionUnavailable();
      });
    if (server === undefined) throw extensionNotFound();
    return {
      provider: server.provider,
      version: server.version,
      status: server.status,
      containerId: server.containerId,
    };
  }

  private async assertCatalogFresh(): Promise<void> {
    if (!this.control.configured) return;
    if (!this.catalogLoaded) {
      await this.onModuleInit();
    }
    if (this.catalog === null) throw extensionUnavailable();
    const drift = await this.control.verifyCatalogDrift(this.catalog);
    if (drift === 'unavailable') throw extensionUnavailable();
    if (drift === 'drifted') throw extensionRevisionStale();
  }

  private async loadEnrollmentRow(serverId: string) {
    const [row] = await this.db
      .select()
      .from(serverExtensionEnrollments)
      .where(eq(serverExtensionEnrollments.serverId, serverId))
      .limit(1);
    return row;
  }

  private async loadSetRow(serverId: string) {
    const [row] = await this.db
      .select()
      .from(serverExtensionSets)
      .where(eq(serverExtensionSets.serverId, serverId))
      .limit(1);
    return row;
  }

  private async loadItems(serverId: string): Promise<ExtensionInventoryItem[]> {
    const rows = await this.db
      .select()
      .from(serverExtensions)
      .where(eq(serverExtensions.serverId, serverId))
      .orderBy(asc(serverExtensions.packageId))
      .limit(24);
    return rows.map((row) => {
      const rollback =
        row.predecessorReleaseId !== null &&
        row.predecessorEnabled !== null &&
        row.predecessorBackupId !== null &&
        row.predecessorReceiptSha256 !== null
          ? {
              releaseId: row.predecessorReleaseId,
              enabled: row.predecessorEnabled,
              backupId: row.predecessorBackupId,
            }
          : null;
      return {
        packageId: row.packageId,
        releaseId: row.releaseId,
        state: row.state,
        rollback,
      };
    });
  }

  private approvedReleasesFor(
    serverId: string,
    releases: readonly ExtensionCatalogRelease[],
  ): ExtensionApprovedReleaseView[] {
    return releases
      .filter((release) => release.serverIds.includes(serverId))
      .map((release) => ({
        packageId: release.packageId,
        releaseId: release.releaseId,
        version: release.version,
        bytes: release.bytes,
        requires: [...release.requires],
        conflicts: [...release.conflicts],
      }))
      .sort((a, b) =>
        a.packageId === b.packageId
          ? a.releaseId.localeCompare(b.releaseId)
          : a.packageId.localeCompare(b.packageId),
      )
      .slice(0, 24);
  }

  private inventoryRevision(
    enrollmentId: string,
    bindingGeneration: string,
    setRevision: string | null,
    catalogSha256: string,
  ): string {
    return extensionInventoryRevision(enrollmentId, bindingGeneration, setRevision, catalogSha256);
  }

  async getInventory(userId: string, serverId: string): Promise<ExtensionsReadResult> {
    const target = await this.authorizeAdminCaller(serverId, userId);
    if (!this.boot.enabled) throw extensionUnavailable();

    const provider = profileProviderForServerProvider(target.provider);
    if (provider === null) {
      return this.respond({
        version: 1,
        profile: null,
        availability: 'unsupported',
        inventoryRevision: null,
        items: [],
        approvedReleases: [],
      });
    }
    const expectedProfile = SUPPORTED_EXTENSION_PROFILES[provider];
    if (
      !isSupportedExtensionProfile(expectedProfile) ||
      target.version !== expectedProfile.minecraftVersion
    ) {
      return this.respond({
        version: 1,
        profile: provider,
        availability: 'unsupported',
        inventoryRevision: null,
        items: [],
        approvedReleases: [],
      });
    }
    if (!this.control.configured) {
      return this.respond({
        version: 1,
        profile: null,
        availability: 'unavailable',
        inventoryRevision: null,
        items: [],
        approvedReleases: [],
      });
    }
    await this.assertCatalogFresh();
    if (this.catalog === null) throw extensionUnavailable();

    const dbEnrollment = await this.loadEnrollmentRow(serverId).catch(() => {
      throw extensionUnavailable();
    });
    const dbSet =
      dbEnrollment === undefined
        ? undefined
        : await this.loadSetRow(serverId).catch(() => {
            throw extensionUnavailable();
          });
    const activeOp = await this.db
      .select({ id: serverExtensionOperations.id })
      .from(serverExtensionOperations)
      .where(
        and(
          eq(serverExtensionOperations.serverId, serverId),
          inArray(serverExtensionOperations.state, [...EXTENSION_ACTIVE_STATES]),
        ),
      )
      .limit(1)
      .catch(() => {
        throw extensionUnavailable();
      });

    let custody: Awaited<ReturnType<ExtensionsControlStore['loadEnrollment']>>;
    try {
      custody = await this.control.loadEnrollment(serverId);
    } catch (error) {
      if (error instanceof ExtensionDomainError && error.code === 'ExtensionQuarantined') {
        return this.quarantinedView(serverId, provider, dbEnrollment, dbSet);
      }
      throw error;
    }

    if (custody.kind === 'unconfigured' || custody.kind === 'unavailable') {
      return this.respond({
        version: 1,
        profile: null,
        availability: 'unavailable',
        inventoryRevision: null,
        items: [],
        approvedReleases: [],
      });
    }
    if (custody.kind === 'unenrolled') {
      if (dbEnrollment !== undefined)
        return this.quarantinedView(serverId, provider, dbEnrollment, dbSet);
      return this.respond({
        version: 1,
        profile: null,
        availability: 'not_enrolled',
        inventoryRevision: null,
        items: [],
        approvedReleases: [],
      });
    }
    const record = custody.record;
    if (this.recordMismatch(record, dbEnrollment, provider)) {
      return this.quarantinedView(serverId, provider, dbEnrollment, dbSet);
    }
    if (record.state !== 'active' || record.recoveryHold || dbEnrollment?.recoveryHold === true) {
      return this.quarantinedView(serverId, provider, dbEnrollment, dbSet);
    }
    if (!isSupportedExtensionProfile(record.profile)) {
      return this.respond({
        version: 1,
        profile: provider,
        availability: 'unsupported',
        inventoryRevision: null,
        items: [],
        approvedReleases: [],
      });
    }
    const items = dbSet === undefined ? [] : await this.loadItems(serverId);
    const releases = this.approvedReleasesFor(serverId, this.catalog.catalog.releases);
    const revision =
      dbSet === undefined
        ? null
        : this.inventoryRevision(
            record.enrollmentId,
            record.bindingGeneration,
            dbSet.revision,
            this.catalog.sha256,
          );
    const availability: ExtensionAvailability = activeOp.length > 0 ? 'busy' : 'ready';
    return this.respond({
      version: 1,
      profile: provider,
      availability,
      inventoryRevision: revision,
      items,
      approvedReleases: releases,
    });
  }

  private async loadSlotSnapshots(serverId: string): Promise<ExtensionSlotSnapshot[]> {
    const rows = await this.db
      .select()
      .from(serverExtensions)
      .where(eq(serverExtensions.serverId, serverId))
      .orderBy(asc(serverExtensions.packageId))
      .limit(25)
      .catch(() => {
        throw extensionUnavailable();
      });
    if (rows.length > 24) throw insufficientResources();
    return rows.map((row) => {
      // SAFETY: server_extensions.state CHECK constrains the column to enabled|disabled|removed.
      const state = row.state as ExtensionSlotSnapshot['state'];
      return {
        packageId: row.packageId,
        releaseId: row.releaseId,
        state,
        digest: row.digest,
        sizeBytes: row.sizeBytes,
        predecessorReleaseId: row.predecessorReleaseId,
        predecessorEnabled: row.predecessorEnabled,
        predecessorBackupId: row.predecessorBackupId,
        predecessorReceiptSha256: row.predecessorReceiptSha256,
        protectedUntilBoot: row.protectedUntilBoot,
      };
    });
  }

  /**
   * Resolves the mutable admission context after authorization and replay
   * checks. Rejects unsupported profiles, unavailable/quarantined/unenrolled
   * custody, catalog drift, target container mismatch and missing baseline.
   */
  async resolveMutationContext(
    serverId: string,
    caller: ExtensionAuthorizedCaller,
  ): Promise<ExtensionMutationContext> {
    const provider = profileProviderForServerProvider(caller.provider);
    if (provider === null) throw extensionProfileUnsupported();
    const expectedProfile = SUPPORTED_EXTENSION_PROFILES[provider];
    if (
      !isSupportedExtensionProfile(expectedProfile) ||
      caller.version !== expectedProfile.minecraftVersion
    ) {
      throw extensionProfileUnsupported();
    }
    if (!this.control.configured) throw extensionUnavailable();
    await this.assertCatalogFresh();
    if (this.catalog === null) throw extensionUnavailable();

    const dbEnrollment = await this.loadEnrollmentRow(serverId).catch(() => {
      throw extensionUnavailable();
    });
    const dbSet =
      dbEnrollment === undefined
        ? undefined
        : await this.loadSetRow(serverId).catch(() => {
            throw extensionUnavailable();
          });
    let custody: Awaited<ReturnType<ExtensionsControlStore['loadEnrollment']>>;
    try {
      custody = await this.control.loadEnrollment(serverId);
    } catch (error) {
      if (error instanceof ExtensionDomainError && error.code === 'ExtensionQuarantined') {
        throw extensionQuarantined();
      }
      throw extensionUnavailable();
    }
    if (custody.kind === 'unconfigured' || custody.kind === 'unavailable') {
      throw extensionUnavailable();
    }
    if (custody.kind === 'unenrolled') {
      if (dbEnrollment !== undefined) throw extensionQuarantined();
      throw extensionTargetChanged();
    }
    const record = custody.record;
    if (
      dbEnrollment === undefined ||
      this.recordMismatch(record, dbEnrollment, provider) ||
      record.state !== 'active' ||
      record.recoveryHold ||
      dbEnrollment.recoveryHold
    ) {
      throw extensionQuarantined();
    }
    if (!isSupportedExtensionProfile(record.profile)) throw extensionProfileUnsupported();
    if (record.containerId !== caller.containerId) throw extensionTargetChanged();
    if (dbSet === undefined) throw extensionTargetChanged();
    const items = await this.loadSlotSnapshots(serverId);
    const revision = this.inventoryRevision(
      record.enrollmentId,
      record.bindingGeneration,
      dbSet.revision,
      this.catalog.sha256,
    );
    return {
      provider,
      profile: record.profile,
      enrollmentId: dbEnrollment.enrollmentId,
      bindingGeneration: record.bindingGeneration,
      setRevision: dbSet.revision,
      inventoryRevision: revision,
      catalogSha256: this.catalog.sha256,
      catalogReleases: this.catalog.catalog.releases.filter((release) =>
        release.serverIds.includes(serverId),
      ),
      items,
      hostRecord: record,
      targetContainerId: record.containerId,
      installationId: record.installationId,
    };
  }

  private recordMismatch(
    record: ExtensionHostRecord,
    dbEnrollment: typeof serverExtensionEnrollments.$inferSelect | undefined,
    provider: ExtensionProfileProvider,
  ): boolean {
    if (dbEnrollment === undefined) return true;
    if (dbEnrollment.enrollmentId !== record.enrollmentId) return true;
    if (dbEnrollment.profile !== record.profile.provider) return true;
    if (record.profile.provider !== provider) return true;
    if (dbEnrollment.bindingGeneration !== record.bindingGeneration) return true;
    if (dbEnrollment.recoveryHold !== record.recoveryHold) return true;
    return false;
  }

  private async quarantinedView(
    serverId: string,
    provider: ExtensionProfileProvider,
    dbEnrollment: typeof serverExtensionEnrollments.$inferSelect | undefined,
    dbSet: typeof serverExtensionSets.$inferSelect | undefined,
  ): Promise<ExtensionsReadResult> {
    const items = dbSet === undefined ? [] : await this.loadItems(serverId);
    const releases =
      this.catalog === null
        ? []
        : this.approvedReleasesFor(serverId, this.catalog.catalog.releases);
    const revision =
      dbEnrollment !== undefined && dbSet !== undefined && this.catalog !== null
        ? this.inventoryRevision(
            dbEnrollment.enrollmentId,
            dbEnrollment.bindingGeneration,
            dbSet.revision,
            this.catalog.sha256,
          )
        : null;
    return this.respond({
      version: 1,
      profile: provider,
      availability: 'quarantined',
      inventoryRevision: revision,
      items,
      approvedReleases: releases,
    });
  }

  private respond(view: ExtensionInventoryView): ExtensionsReadResult {
    const body = assertBoundedInventory(view);
    return {
      statusCode: 200,
      body,
      headers: Object.freeze({
        ...NO_STORE_HEADERS,
        'Content-Length': String(Buffer.byteLength(body, 'utf8')),
      }),
    };
  }

  async getOperation(
    userId: string,
    serverId: string,
    operationId: string,
  ): Promise<ExtensionsReadResult> {
    if (!isCanonicalExtensionUuid(operationId)) throw extensionValidation();
    await this.authorizeAdminCaller(serverId, userId);
    const [row] = await this.db
      .select()
      .from(serverExtensionOperations)
      .where(
        and(
          eq(serverExtensionOperations.id, operationId),
          eq(serverExtensionOperations.serverId, serverId),
          eq(serverExtensionOperations.actorId, userId),
        ),
      )
      .limit(1)
      .catch(() => {
        throw extensionUnavailable();
      });
    if (row === undefined) throw extensionNotFound();
    const terminal = !(EXTENSION_ACTIVE_STATES as readonly string[]).includes(row.state);
    if (
      terminal &&
      row.finishedAt !== null &&
      Date.now() - row.finishedAt.getTime() > EXTENSION_OPERATION_RETENTION_MS
    ) {
      throw extensionNotFound();
    }
    if (
      !(EXTENSION_OPERATION_ACTIONS as readonly string[]).includes(row.action) ||
      !(EXTENSION_OPERATION_STATES as readonly string[]).includes(row.state)
    ) {
      throw extensionUnavailable();
    }
    const view: ExtensionOperationView = {
      operationId: row.id,
      action: row.action,
      state: row.state,
      reason: row.reason,
      createdAt: row.createdAt.toISOString(),
      finishedAt: row.finishedAt?.toISOString() ?? null,
    };
    const body = compactJson(view);
    if (Buffer.byteLength(body, 'utf8') > EXTENSIONS_GET_HARD_CAP_BYTES)
      throw extensionUnavailable();
    return {
      statusCode: 200,
      body,
      headers: Object.freeze({
        ...NO_STORE_HEADERS,
        'Content-Length': String(Buffer.byteLength(body, 'utf8')),
      }),
    };
  }
}

const cryptoHash = (value: string): string =>
  crypto.createHash('sha256').update(value, 'utf8').digest('hex');

/** Canonical inventory revision bound to enrollment, binding, set revision and catalog. */
export const extensionInventoryRevision = (
  enrollmentId: string,
  bindingGeneration: string,
  setRevision: string | null,
  catalogSha256: string,
): string =>
  cryptoHash(
    [
      'minepanel.extension-inventory.v1',
      enrollmentId,
      bindingGeneration,
      setRevision ?? '',
      catalogSha256,
    ].join('\n'),
  );
