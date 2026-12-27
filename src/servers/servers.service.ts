import {
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, asc, count, eq, exists, isNull, ne, or, type SQL, sql } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import {
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
  SYSTEM_EVENT_TYPES,
  userActor,
} from 'src/audit/audit-actions';
import { deferred } from 'src/common/deferred';
import { SYSTEM_ACTOR } from 'src/common/event-record';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import {
  type NewServer,
  type Server,
  type ServerStatus,
  serverAccess,
  serverRestores,
  servers,
  users,
} from 'src/db/schema';
import { DockerService } from 'src/docker/docker.service';
import {
  type ExtensionCustodyView,
  ExtensionsFenceService,
} from 'src/extensions/extensions-fence.service';
import type { ExtensionPrestartAdmission } from 'src/extensions/extensions-prestart';
import { ExtensionsPrestartService } from 'src/extensions/extensions-prestart.service';
import { readFilesystemConfig } from 'src/filesystem/filesystem-config';
import { SystemEventsService } from 'src/system-events/system-events.service';
import { CreateServerDto } from './dto/create-server.dto';
import { ListServersQueryDto } from './dto/list-servers-query.dto';
import {
  assertNoActiveExtensionOperation,
  assertNoActiveLifecycle,
  assertNoActiveRestore,
  assertNoFileEnrollment,
  hasActiveLifecycle,
  hasExtensionEnrollment,
  lockLifecycle,
  lockServerRowForUpdate,
  setClaimLockBudget,
} from './lifecycle-fence';
import { type PublicServer, toPublicServer } from './public-server';
import {
  RconAdmissionService,
  RconStateUnavailableError,
  RconTargetBusyError,
} from './rcon-admission.service';
import { type RequestableServerProjection, type ServerPrincipal } from './server-access';

type Tx = Parameters<Parameters<DrizzleDB['transaction']>[0]>[0];

// Serializes memory admission and create/start/restart claims across the
// backend. Distinct from AdminService's LAST_ADMIN_LOCK_KEY (7331).
const DEFAULT_MIN_FREE_DISK_MB = 2048;
const DEFAULT_MAX_MEMORY_RATIO = 0.9;

type ResourceConfig = {
  minFreeDiskMb: number;
  maxMemoryRatio: number;
};

type ReconciliationOutcome =
  | { kind: 'state'; status: ServerStatus; containerId: string | null }
  | { kind: 'unavailable' }
  | { kind: 'unchanged' };

type LifecycleUpdateSet = Partial<Omit<Server, 'updatedAt'>> & { updatedAt: SQL<unknown> };

export function isRestoreStopEligible(status: string, phase: string): boolean {
  return (
    (status === 'RUNNING' || status === 'NEEDS_ROLLBACK' || status === 'AMBIGUOUS') &&
    (phase === 'SWAPPED' ||
      phase === 'NEEDS_ROLLBACK' ||
      phase === 'AMBIGUOUS' ||
      phase === 'START_INTENT' ||
      phase === 'VERIFYING')
  );
}

@Injectable()
export class ServersService implements OnModuleInit {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly dockerService: DockerService,
    private readonly configService: ConfigService,
    private readonly audit: AuditService,
    private readonly systemEvents: SystemEventsService,
    private readonly admission: RconAdmissionService,
    @Optional() private readonly extensionsFence?: ExtensionsFenceService,
    @Optional() private readonly extensionsPrestart?: ExtensionsPrestartService,
  ) {}

  /**
   * Outside-lock prestart admission for enrolled targets (Gate B increment 6).
   * Positively unenrolled targets return undefined and keep the ordinary
   * lifecycle path byte-for-byte; when the verifier service is absent an
   * enrolled target stays fail-closed in `assertStartInTx`.
   */
  private async preparePrestartAdmission(
    serverId: string,
    containerId: string,
    custody: ExtensionCustodyView | undefined,
  ): Promise<ExtensionPrestartAdmission | undefined> {
    if (custody === undefined || custody.kind !== 'enrolled') return undefined;
    if (this.extensionsPrestart === undefined) return undefined;
    return this.extensionsPrestart.prepareStart({ serverId, containerId, custody });
  }

  private async preflightPrestartAdmission(
    serverId: string,
    containerId: string,
    custody: ExtensionCustodyView | undefined,
  ): Promise<ExtensionPrestartAdmission | undefined> {
    if (custody === undefined || custody.kind !== 'enrolled') return undefined;
    if (this.extensionsPrestart === undefined) return undefined;
    return this.extensionsPrestart.preflightStart({ serverId, containerId, custody });
  }

  private async finalizePrestart(
    serverId: string,
    containerId: string,
    expectedStatus: string,
    admission: ExtensionPrestartAdmission | undefined,
    actorId: string,
    actorRole: string,
    allowRestoreId?: string,
  ): Promise<void> {
    if (admission === undefined || admission.kind !== 'verified-start') return;
    if (this.extensionsPrestart === undefined) return;
    const input = {
      serverId,
      containerId,
      proof: admission.proof,
      actorId,
      actorRole,
      expectedStatus,
    };
    if (allowRestoreId === undefined) {
      await this.extensionsPrestart.finalRecheck(input);
      return;
    }
    await this.extensionsPrestart.finalRecheck({ ...input, allowRestoreId });
  }

  async onModuleInit(): Promise<void> {
    const rows = await this.db.select().from(servers).where(ne(servers.status, 'STOPPED'));

    const outcomes = await Promise.all(
      rows.map(async (row) => ({ row, outcome: await this.reconcileRow(row) })),
    );

    if (outcomes.some(({ outcome }) => outcome.kind === 'unavailable')) {
      Logger.warn(
        'Docker daemon unreachable during startup reconciliation; lifecycle rows left untouched',
        'ServersService',
      );
      return;
    }

    await Promise.all(
      outcomes.map(async ({ row, outcome }) => {
        if (outcome.kind !== 'state') return;
        if (row.status === outcome.status && row.containerId === outcome.containerId) return;

        const set: LifecycleUpdateSet = {
          status: outcome.status,
          containerId: outcome.containerId,
          updatedAt: sql`now()`,
        };

        await this.db.transaction(async (tx) => {
          await lockLifecycle(tx);
          await lockServerRowForUpdate(tx, row.id);
          // Reconciliation repairs from a Docker observation taken outside SQL; it
          // never dispatches, so the boot barrier does not gate the repair CAS.
          try {
            this.admission.assertTargetIdleInTx(tx, row.id, { skipBootBarrier: true });
          } catch {
            return;
          }
          if (await hasActiveLifecycle(tx, row.id)) return;
          if (await hasExtensionEnrollment(tx, row.id)) return;
          const [updated] = await tx
            .update(servers)
            .set(set)
            .where(
              and(
                eq(servers.id, row.id),
                eq(servers.status, row.status),
                row.containerId
                  ? eq(servers.containerId, row.containerId)
                  : isNull(servers.containerId),
                // now() stores microseconds; postgres-js reads millisecond Dates —
                // compare epoch milliseconds so the snapshot check is exact.
                sql`floor(extract(epoch from ${servers.updatedAt}) * 1000)::bigint = ${row.updatedAt.getTime()}`,
              ),
            )
            .returning({ id: servers.id });

          if (!updated) return;

          await this.audit.record(
            {
              actor: SYSTEM_ACTOR,
              action: AUDIT_ACTIONS.serverReconcile,
              targetType: AUDIT_TARGET_TYPES.server,
              targetId: row.id,
              outcome: 'SUCCESS',
              metadata: {
                from: row.status,
                to: outcome.status,
                containerChanged: row.containerId !== outcome.containerId,
              },
            },
            tx,
          );
          await this.systemEvents.emit(
            {
              type: SYSTEM_EVENT_TYPES.serverStatusChanged,
              actor: SYSTEM_ACTOR,
              targetType: AUDIT_TARGET_TYPES.server,
              targetId: row.id,
              payload: { from: row.status, to: outcome.status, reconciled: true },
            },
            tx,
          );
        });
      }),
    );
  }

  private async reconcileRow(row: Server): Promise<ReconciliationOutcome> {
    let inspectError: Error | null = null;

    if (row.containerId) {
      try {
        const state = await this.dockerService.inspectContainer(row.containerId);
        return {
          kind: 'state',
          status: state.running ? 'RUNNING' : 'STOPPED',
          containerId: state.id,
        };
      } catch (error) {
        if (error instanceof ServiceUnavailableException) {
          return { kind: 'unavailable' };
        }
        inspectError = error instanceof Error ? error : new Error(String(error));
      }
    }

    if (inspectError && !(inspectError instanceof NotFoundException)) {
      Logger.warn(
        'Startup reconciliation skipped a row due to an unexpected error',
        'ServersService',
      );
      return { kind: 'unchanged' };
    }

    const lookup = await this.dockerService.findManagedContainer(row.id);

    if (lookup && 'unavailable' in lookup) {
      return { kind: 'unavailable' };
    }

    if (lookup) {
      return {
        kind: 'state',
        status: lookup.running ? 'RUNNING' : 'STOPPED',
        containerId: lookup.id,
      };
    }

    return { kind: 'state', status: 'STOPPED', containerId: null };
  }

  /**
   * Restore-owned lifecycle claims are the only path a future worker may use
   * to start/stop a restored target. This increment validates the exact
   * restore op, phase and captured target under the lifecycle lock; it does
   * not start or stop anything.
   */
  async claimRestoreOwnedStart(
    serverId: string,
    restoreId: string,
    expectedPhase: 'START_INTENT' | 'VERIFYING',
    expectedContainerId: string,
  ): Promise<void> {
    await this.assertRestoreOwnedTarget(serverId, restoreId, expectedPhase, expectedContainerId);
  }

  async claimRestoreOwnedStop(
    serverId: string,
    restoreId: string,
    expectedPhase: 'NEEDS_ROLLBACK' | 'SWAPPED',
    expectedContainerId: string,
  ): Promise<void> {
    await this.assertRestoreOwnedTarget(serverId, restoreId, expectedPhase, expectedContainerId);
  }

  private assertRestoreOwnedTarget(
    serverId: string,
    restoreId: string,
    expectedPhase: string,
    expectedContainerId: string,
  ): Promise<void> {
    return this.db.transaction(async (tx) => {
      await setClaimLockBudget(tx);
      await lockLifecycle(tx);
      await lockServerRowForUpdate(tx, serverId);
      this.assertTargetIdle(tx, serverId);
      await assertNoActiveExtensionOperation(tx, serverId);
      const [row] = await tx
        .select({
          serverId: serverRestores.serverId,
          phase: serverRestores.phase,
          status: serverRestores.status,
          containerId: serverRestores.capturedContainerId,
        })
        .from(serverRestores)
        .where(eq(serverRestores.id, restoreId))
        .limit(1);
      if (
        row === undefined ||
        row.serverId !== serverId ||
        row.phase !== expectedPhase ||
        row.containerId !== expectedContainerId ||
        (row.status !== 'PENDING' &&
          row.status !== 'RUNNING' &&
          row.status !== 'AMBIGUOUS' &&
          row.status !== 'NEEDS_ROLLBACK')
      ) {
        throw new ConflictException({
          error: 'RestoreTargetMismatch',
          message: 'Restore operation does not own this lifecycle target',
        });
      }
    });
  }

  async startRestoreOwned(
    serverId: string,
    restoreId: string,
    attempt: number,
    approveActorId?: string,
  ): Promise<PublicServer> {
    const resourceConfig = this.parseResourceConfig();
    const [hostInfo, diskInfo] = await Promise.all([
      this.dockerService.getHostInfo(),
      this.dockerService.getHostDiskInfo(),
    ]);
    this.checkDisk(
      diskInfo,
      resourceConfig.minFreeDiskMb,
      'Insufficient disk space to start restore',
    );
    const extensionCustody = await this.extensionsFence?.assertStartCustody(serverId);
    const extensionAdmission = await this.preparePrestartAdmission(
      serverId,
      extensionCustody?.kind === 'enrolled' ? extensionCustody.record.containerId : '',
      extensionCustody,
    );
    const prepared = await this.db.transaction(async (tx) => {
      await setClaimLockBudget(tx);
      await lockLifecycle(tx);
      await lockServerRowForUpdate(tx, serverId);
      this.assertTargetIdle(tx, serverId);
      if (extensionCustody !== undefined) {
        await this.extensionsFence?.assertStartInTx(
          tx,
          serverId,
          extensionCustody,
          extensionAdmission,
        );
      }
      const [restore] = await tx
        .select()
        .from(serverRestores)
        .where(and(eq(serverRestores.id, restoreId), eq(serverRestores.serverId, serverId)))
        .limit(1);
      if (
        restore === undefined ||
        restore.status !== 'RUNNING' ||
        restore.phase !== 'START_INTENT' ||
        restore.attempts !== attempt ||
        restore.capturedContainerId === null
      ) {
        throw new ConflictException({ error: 'RestoreTargetMismatch' });
      }
      const [actor] = await tx
        .select({
          role: users.role,
          status: users.status,
          mustChangePassword: users.mustChangePassword,
        })
        .from(users)
        .where(eq(users.id, restore.actorId))
        .limit(1);
      const filesystem = readFilesystemConfig(this.configService);
      if (
        !filesystem.enabled ||
        !filesystem.restoreEnabled ||
        actor === undefined ||
        actor.role !== 'ADMIN' ||
        actor.status !== 'ACTIVE' ||
        actor.mustChangePassword
      ) {
        throw new ConflictException({ error: 'RestoreAuthorizationLost' });
      }
      const [server] = await tx.select().from(servers).where(eq(servers.id, serverId)).limit(1);
      if (
        server === undefined ||
        server.status !== 'STOPPED' ||
        server.containerId !== restore.capturedContainerId
      ) {
        throw new ConflictException({ error: 'RestoreTargetMismatch' });
      }
      const currentAllocationMb = await this.getCurrentAllocationMb(tx, {
        excludeServerId: serverId,
        includeStopped: false,
      });
      this.checkMemoryAdmission(
        hostInfo,
        resourceConfig.maxMemoryRatio,
        server.memoryLimitMb,
        currentAllocationMb,
        'Insufficient memory to start restored server',
      );
      const row = await this.transitionInTx(
        tx,
        serverId,
        'STOPPED',
        'STARTING',
        server.containerId,
        undefined,
        restore.actorId,
      );
      if (row === null) throw new ConflictException({ error: 'RestoreTargetMismatch' });
      if (approveActorId !== undefined) {
        await this.audit.record(
          {
            actor: userActor(approveActorId),
            action: AUDIT_ACTIONS.serverBackupRestoreApproveStart,
            targetType: AUDIT_TARGET_TYPES.server,
            targetId: serverId,
            outcome: 'SUCCESS',
            metadata: { restoreId, attempt, originalActorId: restore.actorId },
          },
          tx,
        );
      }
      return { row, actorId: restore.actorId };
    });
    const containerId = prepared.row.containerId;
    if (containerId === null) throw new InternalServerErrorException('Restore container missing');
    if (extensionCustody !== undefined) {
      try {
        await this.extensionsFence?.revalidateCustody(serverId, extensionCustody);
        await this.finalizePrestart(
          serverId,
          containerId,
          'STARTING',
          extensionAdmission,
          prepared.actorId,
          'ADMIN',
          restoreId,
        );
      } catch (error) {
        await this.transition(
          serverId,
          'STARTING',
          'STOPPED',
          containerId,
          undefined,
          prepared.actorId,
        );
        throw error;
      }
    }
    try {
      await this.dockerService.startContainer(containerId);
    } catch (error) {
      await this.transition(
        serverId,
        'STARTING',
        'ERROR',
        containerId,
        undefined,
        prepared.actorId,
      );
      throw error;
    }
    const running = await this.transition(
      serverId,
      'STARTING',
      'RUNNING',
      containerId,
      undefined,
      prepared.actorId,
    );
    if (running === null)
      throw new InternalServerErrorException('Failed to finalize restore start');
    await this.audit.record({
      actor: userActor(prepared.actorId),
      action: AUDIT_ACTIONS.serverStart,
      targetType: AUDIT_TARGET_TYPES.server,
      targetId: serverId,
      outcome: 'SUCCESS',
      metadata: { status: running.status, restoreId, attempt, actor: `restore:${restoreId}` },
    });
    return toPublicServer(running);
  }

  async stopRestoreOwned(
    serverId: string,
    restoreId: string,
    attempt: number,
  ): Promise<PublicServer> {
    const prepared = await this.db.transaction(async (tx) => {
      await setClaimLockBudget(tx);
      await lockLifecycle(tx);
      await lockServerRowForUpdate(tx, serverId);
      this.assertTargetIdle(tx, serverId);
      await assertNoActiveExtensionOperation(tx, serverId);
      const [restore] = await tx
        .select()
        .from(serverRestores)
        .where(and(eq(serverRestores.id, restoreId), eq(serverRestores.serverId, serverId)))
        .limit(1);
      if (
        restore === undefined ||
        !isRestoreStopEligible(restore.status, restore.phase) ||
        restore.attempts !== attempt ||
        restore.capturedContainerId === null
      ) {
        throw new ConflictException({ error: 'RestoreTargetMismatch' });
      }
      const [server] = await tx.select().from(servers).where(eq(servers.id, serverId)).limit(1);
      if (
        server === undefined ||
        server.status !== 'RUNNING' ||
        server.containerId !== restore.capturedContainerId
      ) {
        throw new ConflictException({ error: 'RestoreTargetMismatch' });
      }
      const row = await this.transitionInTx(
        tx,
        serverId,
        'RUNNING',
        'STOPPING',
        server.containerId,
        undefined,
        restore.actorId,
      );
      if (row === null) throw new ConflictException({ error: 'RestoreTargetMismatch' });
      return { row, actorId: restore.actorId };
    });
    const containerId = prepared.row.containerId;
    if (containerId === null) throw new InternalServerErrorException('Restore container missing');
    try {
      await this.gracefulStopContainer(containerId, this.parseStopWarnSeconds());
    } catch (error) {
      await this.transition(
        serverId,
        'STOPPING',
        'RUNNING',
        containerId,
        undefined,
        prepared.actorId,
      );
      throw error;
    }
    const stopped = await this.transition(
      serverId,
      'STOPPING',
      'STOPPED',
      containerId,
      undefined,
      prepared.actorId,
    );
    if (stopped === null) throw new InternalServerErrorException('Failed to finalize restore stop');
    return toPublicServer(stopped);
  }

  async createServer(dto: CreateServerDto, principal: ServerPrincipal): Promise<PublicServer> {
    const config = this.parseResourceConfig();
    const [hostInfo, diskInfo] = await Promise.all([
      this.dockerService.getHostInfo(),
      this.dockerService.getHostDiskInfo(),
    ]);
    this.checkDisk(diskInfo, config.minFreeDiskMb, 'Insufficient disk space to create server');

    const created = await this.db.transaction(async (tx) => {
      await setClaimLockBudget(tx);
      await lockLifecycle(tx);
      this.assertProvisioningAllowed();

      const currentAllocationMb = await this.getCurrentAllocationMb(tx);
      const requestedMb = dto.memoryLimitMb ?? 2048;

      this.checkMemoryAdmission(
        hostInfo,
        config.maxMemoryRatio,
        requestedMb,
        currentAllocationMb,
        'Insufficient memory to create server',
      );

      const newServer: NewServer = {
        name: dto.name,
        provider: dto.provider,
        version: dto.version,
        port: dto.port,
        status: 'CREATING',
        maxPlayers: dto.maxPlayers ?? 20,
        difficulty: dto.difficulty ?? 'NORMAL',
        gamemode: dto.gamemode ?? 'SURVIVAL',
        pvp: dto.pvp ?? true,
        memoryLimitMb: requestedMb,
        motd: dto.motd ?? null,
        levelSeed: dto.levelSeed ?? null,
        onlineMode: dto.onlineMode ?? true,
        viewDistance: dto.viewDistance ?? 10,
        allowFlight: dto.allowFlight ?? false,
        ownerId: principal.id,
        accessType: dto.accessType ?? 'OPEN',
      };

      const [row] = await tx.insert(servers).values(newServer).returning();
      return row;
    });

    let containerId: string;

    try {
      containerId = await this.dockerService.createContainer(created);
    } catch (error) {
      await this.compensateCreateFailure(created.id, principal.id);
      throw error;
    }

    const persisted = await this.claimContainerId(created.id, containerId);

    if (!persisted) {
      // The container exists but the claim lost its CAS: recover it via the
      // managed lookup instead of leaving a container untracked.
      await this.compensateCreateFailure(created.id, principal.id);
      throw new InternalServerErrorException('Failed to persist container id');
    }

    if (this.extensionsFence !== undefined) {
      if (this.extensionsPrestart !== undefined) {
        await this.extensionsPrestart.assertCreateStartAllowed(created.id);
      } else {
        const custody = await this.extensionsFence.assertStartCustody(created.id);
        if (custody.kind === 'enrolled') {
          throw new ConflictException({
            error: 'ExtensionQuarantined',
            message: 'Extension target is quarantined',
          });
        }
      }
    }

    try {
      await this.dockerService.startContainer(containerId);
    } catch (error) {
      await this.transition(created.id, 'CREATING', 'ERROR', containerId, undefined, principal.id);
      throw error;
    }

    const running = await this.transition(
      created.id,
      'CREATING',
      'RUNNING',
      containerId,
      undefined,
      principal.id,
    );

    if (!running) {
      throw new InternalServerErrorException('Failed to finalize running server state');
    }
    // Brand-new provisioning is not a pre-existing startup target and is not
    // held by the boot barrier after its managed start reaches RUNNING.
    this.admission.markProvisionedAfterBoot(running.id);

    await this.audit.record({
      actor: userActor(principal.id),
      action: AUDIT_ACTIONS.serverCreate,
      targetType: AUDIT_TARGET_TYPES.server,
      targetId: running.id,
      outcome: 'SUCCESS',
      metadata: { status: running.status, accessType: running.accessType },
    });
    return toPublicServer(running);
  }

  async listRequestableServers(
    query: ListServersQueryDto,
    principal: ServerPrincipal,
  ): Promise<{ data: RequestableServerProjection[]; total: number }> {
    // REQUEST servers the caller may discover purely to request access:
    // PRIVATE is never disclosed here (absent from the predicate), OPEN does
    // not belong (no request flow), CREATING is excluded like the normal list,
    // and servers the caller already has APPROVED access on are omitted because
    // they already appear in the normal GET /servers collection. A caller's own
    // PENDING row is surfaced as requestStatus so the UI can show "Pending".
    const hasAccessState = (status: 'PENDING' | 'APPROVED') =>
      sql`EXISTS (SELECT 1 FROM server_access WHERE server_access.server_id = ${servers.id} AND server_access.user_id = ${principal.id} AND server_access.status = ${status})`;

    // SAFETY: and() is called with three non-empty operands, so drizzle's AND
    // result is defined; the cast satisfies the typed predicate contract.
    const where = and(
      eq(servers.accessType, 'REQUEST'),
      ne(servers.status, 'CREATING'),
      sql`NOT ${hasAccessState('APPROVED')}`,
    ) as SQL;

    const [rows, [{ total }]] = await Promise.all([
      this.db
        .select({
          id: servers.id,
          name: servers.name,
          accessType: servers.accessType,
          requestStatus: sql<
            RequestableServerProjection['requestStatus']
          >`CASE WHEN ${hasAccessState('PENDING')} THEN 'PENDING' END`,
        })
        .from(servers)
        .where(where)
        .orderBy(asc(servers.createdAt), asc(servers.id))
        .limit(query.limit)
        .offset(query.offset),
      this.db.select({ total: count() }).from(servers).where(where),
    ]);

    const data = rows.map(
      (row): RequestableServerProjection => ({
        id: row.id,
        name: row.name,
        // SAFETY: the SQL predicate restricts this projection exclusively to REQUEST servers.
        accessType: 'REQUEST',
        requestStatus: row.requestStatus,
      }),
    );

    return { data, total: Number(total) };
  }

  async listServers(
    query: ListServersQueryDto,
    principal: ServerPrincipal,
  ): Promise<{ data: PublicServer[]; total: number }> {
    const where = this.buildVisibilityPredicate(principal);

    const [rows, [{ total }]] = await Promise.all([
      this.db
        .select()
        .from(servers)
        .where(where)
        .orderBy(asc(servers.createdAt), asc(servers.id))
        .limit(query.limit)
        .offset(query.offset),
      this.db.select({ total: count() }).from(servers).where(where),
    ]);

    return {
      data: rows.map(toPublicServer),
      total: Number(total),
    };
  }

  async getServer(id: string, principal: ServerPrincipal): Promise<PublicServer> {
    const row = await this.loadVisibleServer(id, principal);
    return toPublicServer(row);
  }

  async startServer(id: string, principal: ServerPrincipal): Promise<PublicServer> {
    const row = await this.loadVisibleServer(id, principal);

    if (row.status !== 'STOPPED') {
      throw new ConflictException('Server is not in STOPPED state');
    }

    const containerId = row.containerId;

    if (!containerId) {
      throw new ConflictException('Server container is not provisioned');
    }

    const extensionCustody = await this.extensionsFence?.assertStartCustody(id);
    const extensionAdmission = await this.preparePrestartAdmission(
      id,
      containerId,
      extensionCustody,
    );

    const config = this.parseResourceConfig();
    const [hostInfo, diskInfo] = await Promise.all([
      this.dockerService.getHostInfo(),
      this.dockerService.getHostDiskInfo(),
    ]);
    this.checkDisk(diskInfo, config.minFreeDiskMb, 'Insufficient disk space to start server');

    const started = await this.db.transaction(async (tx) => {
      await setClaimLockBudget(tx);
      await lockLifecycle(tx);
      await lockServerRowForUpdate(tx, id);
      this.assertTargetIdle(tx, id);
      await assertNoActiveLifecycle(tx, id);
      if (extensionCustody !== undefined) {
        await this.extensionsFence?.assertStartInTx(tx, id, extensionCustody, extensionAdmission);
      }

      const currentAllocationMb = await this.getCurrentAllocationMb(tx, {
        excludeServerId: id,
        includeStopped: false,
      });
      this.checkMemoryAdmission(
        hostInfo,
        config.maxMemoryRatio,
        row.memoryLimitMb,
        currentAllocationMb,
        'Insufficient memory to start server',
      );

      return this.transitionInTx(
        tx,
        id,
        'STOPPED',
        'STARTING',
        containerId,
        undefined,
        principal.id,
      );
    });

    if (!started) {
      throw new ConflictException('Server is not in STOPPED state');
    }

    if (extensionCustody !== undefined) {
      try {
        await this.extensionsFence?.revalidateCustody(id, extensionCustody);
        await this.finalizePrestart(
          id,
          containerId,
          'STARTING',
          extensionAdmission,
          principal.id,
          principal.role,
        );
      } catch (error) {
        await this.transition(id, 'STARTING', 'STOPPED', containerId, undefined, principal.id);
        throw error;
      }
    }

    try {
      await this.dockerService.startContainer(containerId);
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        await this.transition(id, 'STARTING', 'ERROR', containerId, undefined, principal.id);
      } else {
        await this.transition(id, 'STARTING', 'STOPPED', containerId, undefined, principal.id);
      }
      throw error;
    }

    const running = await this.transition(
      id,
      'STARTING',
      'RUNNING',
      containerId,
      undefined,
      principal.id,
    );

    if (!running) {
      await this.transition(id, 'STARTING', 'ERROR', containerId, undefined, principal.id);
      throw new InternalServerErrorException('Failed to finalize running server state');
    }

    await this.audit.record({
      actor: userActor(principal.id),
      action: AUDIT_ACTIONS.serverStart,
      targetType: AUDIT_TARGET_TYPES.server,
      targetId: running.id,
      outcome: 'SUCCESS',
      metadata: { status: running.status },
    });
    return toPublicServer(running);
  }

  async stopServer(id: string, principal: ServerPrincipal): Promise<PublicServer> {
    const row = await this.loadVisibleServer(id, principal);

    if (row.status !== 'RUNNING') {
      throw new ConflictException('Server is not in RUNNING state');
    }

    const containerId = row.containerId;

    if (!containerId) {
      throw new InternalServerErrorException('Running server has no container id');
    }

    const warnSeconds = this.parseStopWarnSeconds();

    const stopping = await this.db.transaction(async (tx) => {
      await setClaimLockBudget(tx);
      await lockLifecycle(tx);
      await lockServerRowForUpdate(tx, id);
      this.assertTargetIdle(tx, id);
      await assertNoActiveRestore(tx, id);
      return this.transitionInTx(
        tx,
        id,
        'RUNNING',
        'STOPPING',
        containerId,
        undefined,
        principal.id,
      );
    });

    if (!stopping) {
      throw new ConflictException('Server is not in RUNNING state');
    }

    try {
      await this.gracefulStopContainer(containerId, warnSeconds);
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        await this.transition(id, 'STOPPING', 'ERROR', containerId, undefined, principal.id);
      } else if (error instanceof NotFoundException) {
        // The container no longer exists (removed externally): the truthful
        // state is stopped, not running.
        await this.transition(id, 'STOPPING', 'STOPPED', containerId, undefined, principal.id);
      } else {
        // Known failure: the daemon answered and rejected the stop, so the
        // container is still running — restore the truthful prior state.
        await this.transition(id, 'STOPPING', 'RUNNING', containerId, undefined, principal.id);
      }
      throw error;
    }

    const stopped = await this.transition(
      id,
      'STOPPING',
      'STOPPED',
      containerId,
      undefined,
      principal.id,
    );

    if (!stopped) {
      throw new InternalServerErrorException('Failed to finalize stopped server state');
    }

    await this.audit.record({
      actor: userActor(principal.id),
      action: AUDIT_ACTIONS.serverStop,
      targetType: AUDIT_TARGET_TYPES.server,
      targetId: stopped.id,
      outcome: 'SUCCESS',
      metadata: { status: stopped.status },
    });
    return toPublicServer(stopped);
  }

  async restartServer(id: string, principal: ServerPrincipal): Promise<PublicServer> {
    const row = await this.loadVisibleServer(id, principal);

    if (row.status !== 'RUNNING') {
      throw new ConflictException('Server is not in RUNNING state');
    }

    const containerId = row.containerId;

    if (!containerId) {
      throw new InternalServerErrorException('Running server has no container id');
    }

    const extensionCustody = await this.extensionsFence?.assertStartCustody(id);
    const preflightAdmission = await this.preflightPrestartAdmission(
      id,
      containerId,
      extensionCustody,
    );

    const warnSeconds = this.parseStopWarnSeconds();

    const stopping = await this.db.transaction(async (tx) => {
      await setClaimLockBudget(tx);
      await lockLifecycle(tx);
      await lockServerRowForUpdate(tx, id);
      this.assertTargetIdle(tx, id);
      await assertNoActiveLifecycle(tx, id);
      if (extensionCustody !== undefined) {
        if (preflightAdmission !== undefined) {
          await this.extensionsFence?.assertRestartPreflightInTx(
            tx,
            id,
            extensionCustody,
            preflightAdmission,
          );
        } else {
          await this.extensionsFence?.assertStartInTx(tx, id, extensionCustody);
        }
      }
      return this.transitionInTx(
        tx,
        id,
        'RUNNING',
        'STOPPING',
        containerId,
        undefined,
        principal.id,
      );
    });

    if (!stopping) {
      throw new ConflictException('Server is not in RUNNING state');
    }

    try {
      await this.gracefulStopContainer(containerId, warnSeconds);
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        await this.transition(id, 'STOPPING', 'ERROR', containerId, undefined, principal.id);
      } else if (error instanceof NotFoundException) {
        // Container removed externally: nothing to stop — truthful STOPPED.
        await this.transition(id, 'STOPPING', 'STOPPED', containerId, undefined, principal.id);
      } else {
        // Known failure: the daemon rejected the stop, container still running.
        await this.transition(id, 'STOPPING', 'RUNNING', containerId, undefined, principal.id);
      }
      throw error;
    }

    try {
      // The stopped-tree scan runs only after the container stopped; every
      // precondition that can refuse before the stop was checked above.
      const startAdmission = await this.preparePrestartAdmission(id, containerId, extensionCustody);
      const config = this.parseResourceConfig();
      const [hostInfo, diskInfo] = await Promise.all([
        this.dockerService.getHostInfo(),
        this.dockerService.getHostDiskInfo(),
      ]);
      this.checkDisk(diskInfo, config.minFreeDiskMb, 'Insufficient disk space to restart server');

      const starting = await this.db.transaction(async (tx) => {
        await setClaimLockBudget(tx);
        await lockLifecycle(tx);
        await lockServerRowForUpdate(tx, id);
        this.assertTargetIdle(tx, id);
        if (extensionCustody !== undefined) {
          await this.extensionsFence?.assertStartInTx(tx, id, extensionCustody, startAdmission);
        }

        const currentAllocationMb = await this.getCurrentAllocationMb(tx, {
          excludeServerId: id,
          includeStopped: false,
        });
        this.checkMemoryAdmission(
          hostInfo,
          config.maxMemoryRatio,
          row.memoryLimitMb,
          currentAllocationMb,
          'Insufficient memory to restart server',
        );

        return this.transitionInTx(
          tx,
          id,
          'STOPPING',
          'STARTING',
          containerId,
          undefined,
          principal.id,
        );
      });

      if (!starting) {
        throw new ConflictException('Server is not in STOPPED state');
      }

      if (extensionCustody !== undefined) {
        try {
          await this.extensionsFence?.revalidateCustody(id, extensionCustody);
          await this.finalizePrestart(
            id,
            containerId,
            'STARTING',
            startAdmission,
            principal.id,
            principal.role,
          );
        } catch (error) {
          await this.transition(id, 'STARTING', 'STOPPED', containerId, undefined, principal.id);
          throw error;
        }
      }

      try {
        await this.dockerService.startContainer(containerId);
      } catch (error) {
        if (error instanceof ServiceUnavailableException) {
          // Ambiguous outcome: the start may have been accepted — never claim a
          // false terminal STOPPED; ERROR is reconciled on the next boot.
          await this.transition(id, 'STARTING', 'ERROR', containerId, undefined, principal.id);
        } else {
          // Known failure: the daemon answered and rejected the start, so the
          // container is confirmed stopped.
          await this.transition(id, 'STARTING', 'STOPPED', containerId, undefined, principal.id);
        }
        throw error;
      }

      const running = await this.transition(
        id,
        'STARTING',
        'RUNNING',
        containerId,
        undefined,
        principal.id,
      );

      if (!running) {
        await this.transition(id, 'STARTING', 'ERROR', containerId, undefined, principal.id);
        throw new InternalServerErrorException('Failed to finalize running server state');
      }

      await this.audit.record({
        actor: userActor(principal.id),
        action: AUDIT_ACTIONS.serverRestart,
        targetType: AUDIT_TARGET_TYPES.server,
        targetId: running.id,
        outcome: 'SUCCESS',
        metadata: { status: running.status },
      });
      return toPublicServer(running);
    } catch (error) {
      // Admission/pre-claim failures leave the row in STOPPING with the
      // container confirmed stopped by the stop phase — settle truthfully.
      await this.transition(id, 'STOPPING', 'STOPPED', containerId, undefined, principal.id);
      throw error;
    }
  }

  async deleteServer(id: string, principal: ServerPrincipal): Promise<void> {
    const row = await this.loadVisibleServer(id, principal);

    if (row.status !== 'STOPPED') {
      throw new ConflictException('Server is not in STOPPED state');
    }

    const extensionCustody = await this.extensionsFence?.assertDeleteCustody(id);

    const deleting = await this.db.transaction(async (tx) => {
      await setClaimLockBudget(tx);
      await lockLifecycle(tx);
      await lockServerRowForUpdate(tx, id);
      this.assertTargetIdle(tx, id);
      await assertNoActiveLifecycle(tx, id);
      await assertNoFileEnrollment(tx, id);
      if (extensionCustody !== undefined) {
        await this.extensionsFence?.assertDeleteInTx(tx, id, extensionCustody);
      }
      return this.transitionInTx(
        tx,
        id,
        'STOPPED',
        'STOPPING',
        row.containerId,
        undefined,
        principal.id,
      );
    });

    if (!deleting) {
      throw new ConflictException('Server is not in STOPPED state');
    }

    let removedByResolution = false;
    if (extensionCustody !== undefined) {
      try {
        await this.extensionsFence?.revalidateCustody(id, extensionCustody);
      } catch (error) {
        await this.transition(id, 'STOPPING', 'STOPPED', row.containerId, undefined, principal.id);
        throw error;
      }
    }
    if (deleting.containerId) {
      try {
        await this.dockerService.removeContainer(deleting.containerId);
      } catch (error) {
        const removed = await this.resolveDeleteRemoveFailure(
          id,
          deleting.containerId,
          principal.id,
        );
        if (!removed) throw error;
        removedByResolution = true;
      }
    }

    await this.db.transaction(async (tx) => {
      await setClaimLockBudget(tx);
      await lockLifecycle(tx);
      await lockServerRowForUpdate(tx, id);
      this.assertTargetIdle(tx, id);
      await assertNoActiveLifecycle(tx, id);
      await assertNoFileEnrollment(tx, id);
      if (extensionCustody !== undefined) {
        await this.extensionsFence?.assertDeleteInTx(tx, id, extensionCustody);
      }
      const [deleted] = await tx
        .delete(servers)
        .where(and(eq(servers.id, id), eq(servers.status, 'STOPPING')))
        .returning({ id: servers.id });
      if (!deleted && !removedByResolution) return;
      const actor = userActor(principal.id);
      await this.audit.record(
        {
          actor,
          action: AUDIT_ACTIONS.serverDelete,
          targetType: AUDIT_TARGET_TYPES.server,
          targetId: id,
          outcome: 'SUCCESS',
          metadata: { scope: 'server_and_container' },
        },
        tx,
      );
      await this.systemEvents.emit(
        {
          type: SYSTEM_EVENT_TYPES.serverDeleted,
          actor,
          targetType: AUDIT_TARGET_TYPES.server,
          targetId: id,
          payload: { scope: 'server_and_container' },
        },
        tx,
      );
    });
  }

  private assertTargetIdle(tx: Tx, serverId: string): void {
    try {
      this.admission.assertTargetIdleInTx(tx, serverId);
    } catch (error) {
      if (error instanceof RconTargetBusyError) {
        throw new ConflictException({
          error: 'ServerBusy',
          message: 'A conflicting operation is in progress for this server',
        });
      }
      if (error instanceof RconStateUnavailableError) {
        throw new ServiceUnavailableException({
          error: 'ServerStateUnavailable',
          message: 'Server state unavailable',
        });
      }
      throw error;
    }
  }

  private assertProvisioningAllowed(): void {
    try {
      this.admission.assertProcessAvailable();
    } catch (error) {
      if (error instanceof RconStateUnavailableError) {
        throw new ServiceUnavailableException({
          error: 'ServerStateUnavailable',
          message: 'Server state unavailable',
        });
      }
      throw error;
    }
  }

  private parseStopWarnSeconds(): number {
    const raw = String(this.configService.get<string>('STOP_WARN_SECONDS', '30'));

    if (!/^\d+$/.test(raw)) {
      throw new ServiceUnavailableException('Graceful shutdown configuration unavailable');
    }

    const value = Number(raw);

    if (!Number.isSafeInteger(value) || value > 300) {
      throw new ServiceUnavailableException('Graceful shutdown configuration unavailable');
    }

    return value;
  }

  private async gracefulStopContainer(containerId: string, warnSeconds: number): Promise<void> {
    let rconFailed = false;

    try {
      await this.dockerService.executeRconCommand(containerId, [
        'say',
        `§cServer closing in ${warnSeconds} seconds...`,
      ]);

      if (warnSeconds > 0) {
        await this.sleep(warnSeconds * 1000);
      }

      await this.dockerService.executeRconCommand(containerId, ['save-all']);
      await this.sleep(3000);
    } catch {
      // Any RCON-phase failure (unavailable CLI, transport, HTTP status, or
      // timeout) leaves the container state uncertain — degrade to the direct
      // Docker stop; only its result classifies the transition.
      rconFailed = true;
    }

    await this.dockerService.stopContainer(containerId, rconFailed ? 10 : 15);
  }

  private async sleep(ms: number): Promise<void> {
    const { promise, resolve } = deferred<void>();
    setTimeout(resolve, ms);
    return promise;
  }

  private async resolveDeleteRemoveFailure(
    id: string,
    containerId: string,
    actorId?: string,
  ): Promise<boolean> {
    try {
      const state = await this.dockerService.inspectContainer(containerId);

      if (state.running) {
        await this.transition(id, 'STOPPING', 'ERROR', containerId, undefined, actorId);
        return false;
      }

      await this.db.delete(servers).where(and(eq(servers.id, id), eq(servers.status, 'STOPPING')));
      return true;
    } catch (inspectError) {
      if (inspectError instanceof NotFoundException) {
        await this.db
          .delete(servers)
          .where(and(eq(servers.id, id), eq(servers.status, 'STOPPING')));
        return true;
      }

      await this.transition(id, 'STOPPING', 'ERROR', containerId, undefined, actorId);
      return false;
    }
  }

  private async compensateCreateFailure(serverId: string, actorId?: string): Promise<void> {
    const lookup = await this.dockerService.findManagedContainer(serverId);

    if (lookup && 'unavailable' in lookup) {
      return;
    }

    const actor = actorId ? userActor(actorId) : SYSTEM_ACTOR;
    if (lookup) {
      await this.db.transaction(async (tx) => {
        const [updated] = await tx
          .update(servers)
          .set({
            containerId: lookup.id,
            status: 'ERROR',
            updatedAt: sql`now()`,
          })
          .where(and(eq(servers.id, serverId), eq(servers.status, 'CREATING')))
          .returning({ id: servers.id });

        if (!updated) return;

        await this.audit.record(
          {
            actor,
            action: AUDIT_ACTIONS.serverCreateCompensate,
            targetType: AUDIT_TARGET_TYPES.server,
            targetId: serverId,
            outcome: 'SUCCESS',
            metadata: { resolution: 'error_marked', from: 'CREATING', to: 'ERROR' },
          },
          tx,
        );
        await this.systemEvents.emit(
          {
            type: SYSTEM_EVENT_TYPES.serverStatusChanged,
            actor,
            targetType: AUDIT_TARGET_TYPES.server,
            targetId: serverId,
            payload: { from: 'CREATING', to: 'ERROR', reconciled: false },
          },
          tx,
        );
      });
      return;
    }

    await this.db.transaction(async (tx) => {
      const [deleted] = await tx
        .delete(servers)
        .where(and(eq(servers.id, serverId), eq(servers.status, 'CREATING')))
        .returning({ id: servers.id });

      if (!deleted) return;

      await this.audit.record(
        {
          actor,
          action: AUDIT_ACTIONS.serverCreateCompensate,
          targetType: AUDIT_TARGET_TYPES.server,
          targetId: serverId,
          outcome: 'SUCCESS',
          metadata: { resolution: 'removed', reason: 'create_failed' },
        },
        tx,
      );
      await this.systemEvents.emit(
        {
          type: SYSTEM_EVENT_TYPES.serverDeleted,
          actor,
          targetType: AUDIT_TARGET_TYPES.server,
          targetId: serverId,
          payload: { reason: 'create_failed' },
        },
        tx,
      );
    });
  }

  private async claimContainerId(serverId: string, containerId: string): Promise<Server | null> {
    const [row] = await this.db
      .update(servers)
      .set({
        containerId,
        updatedAt: sql`now()`,
      })
      .where(
        and(eq(servers.id, serverId), eq(servers.status, 'CREATING'), isNull(servers.containerId)),
      )
      .returning();

    return row ?? null;
  }

  private async transition(
    id: string,
    expectedStatus: ServerStatus,
    nextStatus: ServerStatus,
    expectedContainerId: string | null,
    newContainerId: string | null | undefined,
    actorId?: string,
  ): Promise<Server | null> {
    return this.db.transaction(async (tx) => {
      return this.transitionInTx(
        tx,
        id,
        expectedStatus,
        nextStatus,
        expectedContainerId,
        newContainerId,
        actorId,
      );
    });
  }

  private async transitionInTx(
    tx: Tx,
    id: string,
    expectedStatus: ServerStatus,
    nextStatus: ServerStatus,
    expectedContainerId: string | null,
    newContainerId: string | null | undefined,
    actorId?: string,
  ): Promise<Server | null> {
    const set: LifecycleUpdateSet = {
      status: nextStatus,
      updatedAt: sql`now()`,
    };

    if (newContainerId !== undefined) {
      set.containerId = newContainerId;
    }

    const [row] = await tx
      .update(servers)
      .set(set)
      .where(
        and(
          eq(servers.id, id),
          eq(servers.status, expectedStatus),
          expectedContainerId
            ? eq(servers.containerId, expectedContainerId)
            : isNull(servers.containerId),
        ),
      )
      .returning();

    if (!row) return null;

    const actor = actorId ? userActor(actorId) : SYSTEM_ACTOR;
    await this.audit.record(
      {
        actor,
        action: AUDIT_ACTIONS.serverLifecycleTransition,
        targetType: AUDIT_TARGET_TYPES.server,
        targetId: id,
        outcome: 'SUCCESS',
        metadata: {
          from: expectedStatus,
          to: nextStatus,
          containerChanged: newContainerId !== undefined && newContainerId !== expectedContainerId,
        },
      },
      tx,
    );
    await this.systemEvents.emit(
      {
        type: SYSTEM_EVENT_TYPES.serverStatusChanged,
        actor,
        targetType: AUDIT_TARGET_TYPES.server,
        targetId: id,
        payload: { from: expectedStatus, to: nextStatus },
      },
      tx,
    );
    return row;
  }

  async schedulerEligibility(
    serverId: string,
    authorityUserId: string,
  ): Promise<
    | { kind: 'ABSENT' }
    | { kind: 'AUTHORITY_LOST' }
    | { kind: 'ELIGIBLE'; status: string }
    | { kind: 'NOT_ELIGIBLE'; reason: 'STATUS' | 'PROVIDER' | 'CREATING' }
  > {
    const [server] = await this.db
      .select({
        id: servers.id,
        status: servers.status,
        provider: servers.provider,
        version: servers.version,
      })
      .from(servers)
      .where(eq(servers.id, serverId))
      .limit(1);
    if (server === undefined) return { kind: 'ABSENT' };
    const [actor] = await this.db
      .select({
        id: users.id,
        role: users.role,
        status: users.status,
        mustChangePassword: users.mustChangePassword,
      })
      .from(users)
      .where(eq(users.id, authorityUserId))
      .limit(1);
    if (
      actor === undefined ||
      actor.status !== 'ACTIVE' ||
      actor.mustChangePassword ||
      actor.role !== 'ADMIN'
    ) {
      return { kind: 'AUTHORITY_LOST' };
    }
    if (server.status === 'CREATING') return { kind: 'NOT_ELIGIBLE', reason: 'CREATING' };
    if (server.status !== 'RUNNING' && server.status !== 'STOPPED') {
      return { kind: 'NOT_ELIGIBLE', reason: 'STATUS' };
    }
    if (server.provider !== 'VANILLA' || server.version !== '1.21.1') {
      return { kind: 'NOT_ELIGIBLE', reason: 'PROVIDER' };
    }
    return { kind: 'ELIGIBLE', status: server.status };
  }

  async findVisibleServerForConsole(
    id: string,
    principal: ServerPrincipal,
    executor: Pick<DrizzleDB, 'select'> = this.db,
  ): Promise<Server | null> {
    const [row] = await executor
      .select()
      .from(servers)
      .where(and(eq(servers.id, id), this.buildVisibilityPredicate(principal, executor)))
      .limit(1);

    return row ?? null;
  }

  private async loadVisibleServer(id: string, principal: ServerPrincipal): Promise<Server> {
    const row = await this.findVisibleServerForConsole(id, principal);

    if (!row) {
      throw new NotFoundException('Server not found');
    }

    return row;
  }

  private buildVisibilityPredicate(
    principal: ServerPrincipal,
    executor: Pick<DrizzleDB, 'select'> = this.db,
  ): SQL {
    const notCreating = ne(servers.status, 'CREATING');

    if (principal.role === 'ADMIN') {
      return notCreating;
    }

    const approvedAccess = executor
      .select()
      .from(serverAccess)
      .where(
        and(
          eq(serverAccess.userId, principal.id),
          eq(serverAccess.serverId, servers.id),
          eq(serverAccess.status, 'APPROVED'),
        ),
      );

    // SAFETY: Drizzle's and contract receives non-empty predicates, so its SQL result is defined.
    return and(notCreating, or(eq(servers.accessType, 'OPEN'), exists(approvedAccess))) as SQL;
  }

  private async getCurrentAllocationMb(
    tx: Tx,
    options: { excludeServerId?: string; includeStopped?: boolean } = { includeStopped: true },
  ): Promise<number> {
    const where = and(
      options.includeStopped ? undefined : ne(servers.status, 'STOPPED'),
      options.excludeServerId ? ne(servers.id, options.excludeServerId) : undefined,
    );
    const allocationQuery = tx
      .select({
        totalMemoryMb: sql<number>`coalesce(sum(${servers.memoryLimitMb}), 0)`,
      })
      .from(servers);
    const [row] = await (where ? allocationQuery.where(where) : allocationQuery);

    return Number(row?.totalMemoryMb ?? 0);
  }

  private parseResourceConfig(): ResourceConfig {
    const rawMinFreeDisk = this.configService.get<string>(
      'MIN_FREE_DISK_MB',
      String(DEFAULT_MIN_FREE_DISK_MB),
    );
    const rawRatio = this.configService.get<string>(
      'MAX_MEMORY_RATIO',
      String(DEFAULT_MAX_MEMORY_RATIO),
    );

    const minFreeDiskMb = Number(rawMinFreeDisk);
    const maxMemoryRatio = Number(rawRatio);

    if (
      !Number.isSafeInteger(minFreeDiskMb) ||
      minFreeDiskMb <= 0 ||
      !Number.isFinite(maxMemoryRatio) ||
      maxMemoryRatio <= 0 ||
      maxMemoryRatio > 1
    ) {
      throw new ServiceUnavailableException('Host resource information unavailable');
    }

    return { minFreeDiskMb, maxMemoryRatio };
  }

  private checkDisk(
    diskInfo: { totalDiskMb: number | null; freeDiskMb: number | null },
    minFreeDiskMb: number,
    message: string,
  ): void {
    if (diskInfo.totalDiskMb === null || diskInfo.freeDiskMb === null) {
      throw new ServiceUnavailableException('Host resource information unavailable');
    }

    if (diskInfo.freeDiskMb < minFreeDiskMb) {
      throw new HttpException(
        {
          statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
          error: 'InsufficientResources',
          message,
          details: {
            resource: 'disk',
            availableMb: diskInfo.freeDiskMb,
            requiredMb: minFreeDiskMb,
            totalMb: diskInfo.totalDiskMb,
          },
        },
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
  }

  private checkMemoryAdmission(
    hostInfo: { totalRamMb: number | null; cpuCount: number | null },
    maxMemoryRatio: number,
    requestedMb: number,
    currentAllocationMb: number,
    message: string,
  ): void {
    if (hostInfo.totalRamMb === null || hostInfo.cpuCount === null) {
      throw new ServiceUnavailableException('Host resource information unavailable');
    }

    const allocatableMb = Math.floor(hostInfo.totalRamMb * maxMemoryRatio);
    const availableMb = Math.max(allocatableMb - currentAllocationMb, 0);

    if (requestedMb > availableMb) {
      throw new HttpException(
        {
          statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
          error: 'InsufficientResources',
          message,
          details: {
            resource: 'memory',
            availableMb,
            requiredMb: requestedMb,
            totalMb: hostInfo.totalRamMb,
          },
        },
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
  }
}
