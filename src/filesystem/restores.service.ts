import { ConflictException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import {
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
  SYSTEM_EVENT_TYPES,
  userActor,
} from 'src/audit/audit-actions';
import { currentRequestId } from 'src/common/request-context';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { serverBackups, serverRestores, servers, users } from 'src/db/schema';
import { ExtensionsFenceService } from 'src/extensions/extensions-fence.service';
import {
  assertNoActiveFileOperation,
  type FenceTx,
  hasAnyActiveBackup,
  hasAnyActiveFileOperation,
  hasAnyActiveRestore,
  hasFileEnrollment,
  lockLifecycle,
  lockServerRowForUpdate,
  setClaimLockBudget,
} from 'src/servers/lifecycle-fence';
import {
  RconAdmissionService,
  RconStateUnavailableError,
  RconTargetBusyError,
} from 'src/servers/rcon-admission.service';
import type { ServerPrincipal } from 'src/servers/server-access';
import { ServersService } from 'src/servers/servers.service';
import { SystemEventsService } from 'src/system-events/system-events.service';
import {
  RestoreArtifactUnavailableError,
  RestoreForbiddenError,
  RestoreIdempotencyConflictError,
  RestoreInProgressError,
  RestoreInsufficientResourcesError,
  RestoreNotFoundError,
  RestoreNotRollbackReadyError,
  RestoreRecoveryUnavailableError,
  RestoreStateUnavailableError,
  RestoreTargetNotStoppedError,
  RestoreUnsupportedProfileError,
  RestoreValidationError,
} from './backup.errors';
import { isCanonicalUuidV4, readFilesystemConfig } from './filesystem-config';
import { RestoreExecutionService } from './restore-execution.service';
import { loadHostProof } from './restore-host-proof';

const RESTORE_DURATION_MS = 30 * 60 * 1000;
const MAX_ARCHIVE_BYTES = 10 * 1024 * 1024 * 1024;
const MIN_HEADROOM_INODES = 1;

export type RestoreSummary = {
  restoreId: string;
  backupId: string;
  serverId: string;
  status: string;
  phase: string;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
};

type RestoreRow = typeof serverRestores.$inferSelect;

const toSummary = (row: RestoreRow): RestoreSummary => ({
  restoreId: row.id,
  backupId: row.backupId,
  serverId: row.serverId,
  status: row.status,
  phase: row.phase,
  error: row.errorCode,
  createdAt: row.createdAt.toISOString(),
  finishedAt: row.finishedAt?.toISOString() ?? null,
});

@Injectable()
export class RestoresService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly configService: ConfigService,
    private readonly serversService: ServersService,
    private readonly audit: AuditService,
    private readonly systemEvents: SystemEventsService,
    private readonly execution: RestoreExecutionService,
    private readonly admission: RconAdmissionService,
    @Optional() private readonly extensionsFence?: ExtensionsFenceService,
  ) {}

  private assertTargetIdle(tx: FenceTx, serverId: string): void {
    try {
      this.admission.assertTargetIdleInTx(tx, serverId);
    } catch (error) {
      if (error instanceof RconTargetBusyError) throw new RestoreInProgressError();
      if (error instanceof RconStateUnavailableError) throw new RestoreStateUnavailableError();
      throw error;
    }
  }

  async create(
    principal: ServerPrincipal,
    serverId: string,
    backupId: string,
    idempotencyKey: string,
  ): Promise<{ restoreId: string; status: string }> {
    if (
      !isCanonicalUuidV4(serverId) ||
      !isCanonicalUuidV4(backupId) ||
      !isCanonicalUuidV4(idempotencyKey)
    ) {
      throw new RestoreValidationError();
    }
    const config = readFilesystemConfig(this.configService);
    if (!config.enabled || !config.restoreEnabled) throw new RestoreNotFoundError();
    await this.assertVisibleAdmin(principal, serverId);
    const enrolled = await this.db.transaction(async (tx) => {
      await lockLifecycle(tx);
      const present = await hasFileEnrollment(tx, serverId);
      if (present) {
        await this.audit.record(
          {
            actor: userActor(principal.id),
            action: AUDIT_ACTIONS.serverFsDispatch,
            targetType: AUDIT_TARGET_TYPES.server,
            targetId: serverId,
            outcome: 'FAILURE',
            metadata: { reason: 'FILE_ENROLLMENT_ACTIVE' },
          },
          tx,
        );
      }
      return present;
    });
    if (enrolled) {
      throw new ConflictException({
        error: 'FileEnrollmentActive',
        message: 'The server is enrolled for filesystem writes',
      });
    }
    const extensionCustody = await this.extensionsFence?.assertRestoreCustody(serverId);
    const server = await this.loadServer(serverId);
    // Idempotent replay must not depend on a fresh host proof or a still-eligible
    // target: once a key was admitted, the same actor/server/backup/key returns
    // the same operation even after the proof expires or the target changes.
    const replay = await this.findIdempotentOutside(serverId, principal.id, idempotencyKey);
    if (replay !== undefined) {
      if (replay.backupId !== backupId) throw new RestoreIdempotencyConflictError();
      return { restoreId: replay.id, status: replay.status };
    }
    const backup = await this.loadBackup(serverId, backupId);
    const proof = await this.loadProof(config, server, backup);
    const requestId = currentRequestId() ?? null;
    if (extensionCustody !== undefined) {
      await this.extensionsFence?.revalidateCustody(serverId, extensionCustody);
    }

    const created = await this.db.transaction(async (tx) => {
      await setClaimLockBudget(tx);
      await lockLifecycle(tx);
      await lockServerRowForUpdate(tx, serverId);
      this.assertTargetIdle(tx, serverId);
      await assertNoActiveFileOperation(tx, serverId);
      if (extensionCustody !== undefined) {
        await this.extensionsFence?.assertRestoreInTx(tx, serverId, extensionCustody);
      }
      if (await hasFileEnrollment(tx, serverId)) {
        await this.audit.record(
          {
            actor: userActor(principal.id),
            action: AUDIT_ACTIONS.serverFsDispatch,
            targetType: AUDIT_TARGET_TYPES.server,
            targetId: serverId,
            outcome: 'FAILURE',
            metadata: { reason: 'FILE_ENROLLMENT_ACTIVE' },
          },
          tx,
        );
        return { refusal: true as const };
      }
      await this.assertFreshAdminInTx(tx, principal.id);
      const currentServer = await this.loadServerInTx(tx, serverId);
      const currentBackup = await this.loadBackupInTx(tx, serverId, backupId);
      this.assertEligible(currentServer, currentBackup);
      if (
        currentServer.containerId === null ||
        currentBackup.manifestSha256 === null ||
        currentBackup.archiveSha256 === null ||
        currentBackup.archiveBytes === null
      ) {
        throw new RestoreArtifactUnavailableError();
      }
      const existing = await this.findIdempotent(tx, serverId, principal.id, idempotencyKey);
      if (existing !== undefined) {
        if (existing.backupId !== backupId) throw new RestoreIdempotencyConflictError();
        return { refusal: false as const, restoreId: existing.id, status: existing.status };
      }
      const [claimed] = await tx
        .select({ id: serverRestores.id })
        .from(serverRestores)
        .where(eq(serverRestores.id, proof.restoreId))
        .limit(1);
      if (claimed !== undefined) throw new RestoreIdempotencyConflictError();
      if (
        (await hasAnyActiveBackup(tx)) ||
        (await hasAnyActiveRestore(tx)) ||
        (await hasAnyActiveFileOperation(tx))
      ) {
        throw new RestoreInProgressError();
      }
      const [row] = await tx
        .insert(serverRestores)
        .values({
          id: proof.restoreId,
          serverId,
          backupId,
          actorId: principal.id,
          requestId,
          idempotencyKey,
          backupManifestSha256: currentBackup.manifestSha256,
          backupArchiveSha256: currentBackup.archiveSha256,
          backupArchiveBytes: currentBackup.archiveBytes,
          capturedContainerId: currentServer.containerId,
          capturedTargetGeneration: `${currentServer.containerId}:${currentServer.updatedAt.getTime()}`,
          stageSlotId: proof.restoreId,
          attempts: 0,
          phase: 'ADMITTED',
          status: 'PENDING',
          deadlineAt: new Date(Date.now() + RESTORE_DURATION_MS),
        })
        .returning();
      const actor = userActor(principal.id);
      await this.audit.record(
        {
          actor,
          action: AUDIT_ACTIONS.serverFsDispatch,
          targetType: AUDIT_TARGET_TYPES.server,
          targetId: serverId,
          outcome: 'SUCCESS',
          metadata: { kind: 'restore', restoreId: row.id, backupId },
        },
        tx,
      );
      await this.systemEvents.emit(
        {
          type: SYSTEM_EVENT_TYPES.serverBackupRestoreStatusChanged,
          actor,
          targetType: AUDIT_TARGET_TYPES.server,
          targetId: serverId,
          payload: { restoreId: row.id, backupId, from: null, to: 'PENDING' },
        },
        tx,
      );
      return { refusal: false as const, restoreId: row.id, status: row.status };
    });
    if (created.refusal) {
      throw new ConflictException({
        error: 'FileEnrollmentActive',
        message: 'The server is enrolled for filesystem writes',
      });
    }
    if (config.workerImage !== null) {
      void this.execution.dispatch(created.restoreId);
    }
    return created;
  }

  async status(
    principal: ServerPrincipal,
    serverId: string,
    restoreId: string,
  ): Promise<RestoreSummary> {
    await this.assertVisibleAdmin(principal, serverId);
    if (!isCanonicalUuidV4(restoreId)) throw new RestoreNotFoundError();
    const [row] = await this.db
      .select()
      .from(serverRestores)
      .where(and(eq(serverRestores.serverId, serverId), eq(serverRestores.id, restoreId)))
      .limit(1);
    if (row === undefined) throw new RestoreNotFoundError();
    return toSummary(row);
  }

  async rollback(
    principal: ServerPrincipal,
    serverId: string,
    restoreId: string,
    idempotencyKey: string,
  ): Promise<{ restoreId: string; status: string }> {
    if (!isCanonicalUuidV4(restoreId) || !isCanonicalUuidV4(idempotencyKey)) {
      throw new RestoreValidationError();
    }
    await this.assertVisibleAdmin(principal, serverId);
    const [row] = await this.db
      .select()
      .from(serverRestores)
      .where(and(eq(serverRestores.serverId, serverId), eq(serverRestores.id, restoreId)))
      .limit(1);
    if (row === undefined) throw new RestoreNotFoundError();
    if (row.status !== 'NEEDS_ROLLBACK' && row.status !== 'AMBIGUOUS') {
      throw new RestoreNotRollbackReadyError();
    }
    // Increment C exposes the exact-op recovery route without an agent or
    // exchange implementation; fail closed until the recovery profile exists.
    throw new RestoreRecoveryUnavailableError();
  }

  private async assertVisibleAdmin(principal: ServerPrincipal, serverId: string): Promise<void> {
    // Resolve the DB-fresh principal before visibility so a stale USER token
    // cannot turn an admin-visible target into a misleading 404, and an active
    // demotion cannot retain the admin path.
    await this.assertFreshAdmin(principal.id);
    const server = await this.serversService.findVisibleServerForConsole(serverId, {
      id: principal.id,
      role: 'ADMIN',
    });
    if (server === null) throw new RestoreNotFoundError();
  }

  private async assertFreshAdmin(userId: string): Promise<void> {
    let row: { role: string; status: string; mustChangePassword: boolean } | undefined;
    try {
      [row] = await this.db
        .select({
          role: users.role,
          status: users.status,
          mustChangePassword: users.mustChangePassword,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
    } catch {
      throw new RestoreStateUnavailableError();
    }
    this.assertAdminRow(row);
  }

  private async assertFreshAdminInTx(tx: FenceTx, userId: string): Promise<void> {
    const [row] = await tx
      .select({
        role: users.role,
        status: users.status,
        mustChangePassword: users.mustChangePassword,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    this.assertAdminRow(row);
  }

  private assertAdminRow(
    row: { role: string; status: string; mustChangePassword: boolean } | undefined,
  ): void {
    if (row === undefined) throw new RestoreForbiddenError();
    if (row.role !== 'ADMIN' || row.status !== 'ACTIVE' || row.mustChangePassword) {
      throw new RestoreForbiddenError();
    }
  }

  private async loadServer(serverId: string) {
    const [row] = await this.db.select().from(servers).where(eq(servers.id, serverId)).limit(1);
    if (row === undefined) throw new RestoreNotFoundError();
    return row;
  }

  private async loadServerInTx(tx: FenceTx, serverId: string) {
    const [row] = await tx.select().from(servers).where(eq(servers.id, serverId)).limit(1);
    if (row === undefined) throw new RestoreNotFoundError();
    return row;
  }

  private async loadBackup(serverId: string, backupId: string) {
    const [row] = await this.db
      .select()
      .from(serverBackups)
      .where(and(eq(serverBackups.serverId, serverId), eq(serverBackups.id, backupId)))
      .limit(1);
    if (row === undefined) throw new RestoreNotFoundError();
    return row;
  }

  private async loadBackupInTx(tx: FenceTx, serverId: string, backupId: string) {
    const [row] = await tx
      .select()
      .from(serverBackups)
      .where(and(eq(serverBackups.serverId, serverId), eq(serverBackups.id, backupId)))
      .limit(1);
    if (row === undefined) throw new RestoreArtifactUnavailableError();
    return row;
  }

  private async findIdempotentOutside(
    serverId: string,
    actorId: string,
    idempotencyKey: string,
  ): Promise<RestoreRow | undefined> {
    const [row] = await this.db
      .select()
      .from(serverRestores)
      .where(
        and(
          eq(serverRestores.serverId, serverId),
          eq(serverRestores.actorId, actorId),
          eq(serverRestores.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1);
    return row;
  }

  private async findIdempotent(
    tx: FenceTx,
    serverId: string,
    actorId: string,
    idempotencyKey: string,
  ): Promise<RestoreRow | undefined> {
    const [row] = await tx
      .select()
      .from(serverRestores)
      .where(
        and(
          eq(serverRestores.serverId, serverId),
          eq(serverRestores.actorId, actorId),
          eq(serverRestores.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1);
    return row;
  }

  private assertEligible(
    server: Awaited<ReturnType<RestoresService['loadServer']>>,
    backup: Awaited<ReturnType<RestoresService['loadBackup']>>,
  ): void {
    if (server.status !== 'STOPPED' || server.containerId === null) {
      throw new RestoreTargetNotStoppedError();
    }
    if (server.provider !== 'VANILLA') throw new RestoreUnsupportedProfileError();
    if (server.version !== backup.minecraftVersionAtClaim) {
      throw new RestoreUnsupportedProfileError();
    }
    if (
      backup.status !== 'SUCCEEDED' ||
      backup.manifestSha256 === null ||
      backup.archiveSha256 === null ||
      backup.archiveBytes === null
    ) {
      throw new RestoreArtifactUnavailableError();
    }
  }

  private async loadProof(
    config: ReturnType<typeof readFilesystemConfig>,
    server: Awaited<ReturnType<RestoresService['loadServer']>>,
    backup: Awaited<ReturnType<RestoresService['loadBackup']>>,
  ) {
    this.assertEligible(server, backup);
    if (
      backup.manifestSha256 === null ||
      backup.archiveSha256 === null ||
      backup.archiveBytes === null
    ) {
      throw new RestoreArtifactUnavailableError();
    }
    if (backup.archiveBytes > MAX_ARCHIVE_BYTES) {
      throw new RestoreInsufficientResourcesError();
    }
    try {
      const proof = await loadHostProof(config, {
        serverId: server.id,
        backupId: backup.id,
        backupManifestSha256: backup.manifestSha256,
        backupArchiveSha256: backup.archiveSha256,
        backupArchiveBytes: backup.archiveBytes,
      });
      Logger.warn(
        `restore preflight proof quotaBytes=${String(proof.quota.bytes)} quotaInodes=${String(proof.quota.inodes)} headroomBytes=${String(proof.quota.headroomBytes)} headroomInodes=${String(proof.quota.headroomInodes)} archiveBytes=${String(backup.archiveBytes)}`,
        'RestoresService',
      );
      if (
        proof.quota.headroomBytes < backup.archiveBytes ||
        proof.quota.headroomInodes < MIN_HEADROOM_INODES
      ) {
        throw new RestoreInsufficientResourcesError();
      }
      return proof;
    } catch (error) {
      if (error instanceof RestoreInsufficientResourcesError) throw error;
      throw new RestoreInsufficientResourcesError();
    }
  }
}
