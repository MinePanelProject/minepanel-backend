import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import {
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
  SYSTEM_EVENT_TYPES,
  userActor,
} from 'src/audit/audit-actions';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { serverFileEnrollment, serverFileOperations, servers, users } from 'src/db/schema';
import { ExtensionsFenceService } from 'src/extensions/extensions-fence.service';
import {
  ACTIVE_FILE_OPERATION_STATES,
  assertNoActiveExtensionOperation,
  assertNoExtensionEnrollment,
  hasActiveBackup,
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
import { isCanonicalUuidV4 } from './filesystem-config';

const PROOF_EPOCH = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const PROOF_ID = /^[0-9]{1,20}$/u;

export type FileEnrollmentProof = {
  helperEpoch: string;
  workspaceDevice: string;
  workspaceInode: string;
};
export const isValidEnrollmentProof = (proof: FileEnrollmentProof): boolean =>
  PROOF_EPOCH.test(proof.helperEpoch) &&
  PROOF_ID.test(proof.workspaceDevice) &&
  PROOF_ID.test(proof.workspaceInode);

@Injectable()
export class FileEnrollmentService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly audit: AuditService,
    private readonly events: SystemEventsService,
    private readonly admission: RconAdmissionService,
    @Optional() private readonly extensionsFence?: ExtensionsFenceService,
  ) {}

  async enroll(
    operatorId: string,
    serverId: string,
    workspaceIdentity: string,
    proof: FileEnrollmentProof,
  ): Promise<typeof serverFileEnrollment.$inferSelect> {
    if (!isCanonicalUuidV4(serverId) || !isCanonicalUuidV4(workspaceIdentity)) {
      throw new ConflictException({ error: 'FileEnrollmentInvalid' });
    }
    if (!isValidEnrollmentProof(proof)) {
      throw new ConflictException({ error: 'FileEnrollmentProofInvalid' });
    }
    await this.extensionsFence?.assertFileCustody(serverId);
    return this.db.transaction(async (tx) => {
      await setClaimLockBudget(tx);
      await lockLifecycle(tx);
      await this.requireOperator(tx, operatorId);
      await lockServerRowForUpdate(tx, serverId);
      await assertNoExtensionEnrollment(tx, serverId);
      await assertNoActiveExtensionOperation(tx, serverId);
      try {
        this.admission.assertTargetIdleInTx(tx, serverId);
      } catch (error) {
        if (error instanceof RconTargetBusyError) {
          throw new ConflictException({ error: 'FileEnrollmentBusy' });
        }
        if (error instanceof RconStateUnavailableError) {
          throw new ServiceUnavailableException({
            error: 'FileEnrollmentStateUnavailable',
            message: 'File enrollment state unavailable',
          });
        }
        throw error;
      }
      const [server] = await tx
        .select({ id: servers.id, status: servers.status })
        .from(servers)
        .where(eq(servers.id, serverId))
        .limit(1);
      if (server === undefined) throw new NotFoundException();
      if (server.status !== 'STOPPED') {
        throw new ConflictException({ error: 'FileEnrollmentServerNotStopped' });
      }
      if ((await hasActiveBackup(tx, serverId)) || (await hasActiveRestore(tx, serverId))) {
        throw new ConflictException({ error: 'FileEnrollmentBusy' });
      }
      const [activeOperation] = await tx
        .select({ id: serverFileOperations.id })
        .from(serverFileOperations)
        .where(
          and(
            eq(serverFileOperations.serverId, serverId),
            inArray(serverFileOperations.state, [...ACTIVE_FILE_OPERATION_STATES]),
          ),
        )
        .limit(1);
      if (activeOperation !== undefined) {
        throw new ConflictException({ error: 'FileOperationsActive' });
      }
      const [existing] = await tx
        .select()
        .from(serverFileEnrollment)
        .where(eq(serverFileEnrollment.id, 'singleton'))
        .for('update');
      if (existing !== undefined && existing.state === 'ACTIVE') {
        throw new ConflictException({
          error:
            existing.serverId === serverId
              ? 'FileEnrollmentAlreadyActive'
              : 'FileEnrollmentCapacity',
        });
      }
      const [row] = await tx
        .insert(serverFileEnrollment)
        .values({
          id: 'singleton',
          serverId,
          workspaceIdentity,
          profile: 'files-v1',
          state: 'ACTIVE',
          epoch: (existing?.epoch ?? 0) + 1,
          helperEpoch: proof.helperEpoch,
          workspaceDevice: proof.workspaceDevice,
          workspaceInode: proof.workspaceInode,
          enrolledBy: operatorId,
          retiredAt: null,
        })
        .onConflictDoUpdate({
          target: serverFileEnrollment.id,
          set: {
            serverId,
            workspaceIdentity,
            state: 'ACTIVE',
            epoch: (existing?.epoch ?? 0) + 1,
            helperEpoch: proof.helperEpoch,
            workspaceDevice: proof.workspaceDevice,
            workspaceInode: proof.workspaceInode,
            enrolledBy: operatorId,
            retiredAt: null,
          },
        })
        .returning();
      await this.audit.record(
        {
          actor: userActor(operatorId),
          action: AUDIT_ACTIONS.serverFsEnrollment,
          targetType: AUDIT_TARGET_TYPES.serverFileEnrollment,
          targetId: serverId,
          metadata: { epoch: row?.epoch ?? 1 },
        },
        tx,
      );
      await this.events.emit(
        {
          type: SYSTEM_EVENT_TYPES.serverFileEnrollmentChanged,
          targetType: AUDIT_TARGET_TYPES.serverFileEnrollment,
          targetId: serverId,
          actor: userActor(operatorId),
          payload: { from: existing?.state ?? 'NONE', to: 'ACTIVE', epoch: row?.epoch ?? 1 },
        },
        tx,
      );
      if (row === undefined) throw new ConflictException({ error: 'FileEnrollmentInvalid' });
      return row;
    });
  }

  async retire(operatorId: string, serverId: string): Promise<void> {
    const extensionCustody = await this.extensionsFence?.assertFileCustody(serverId);
    await this.db.transaction(async (tx) => {
      await lockLifecycle(tx);
      await this.requireOperator(tx, operatorId);
      if (extensionCustody !== undefined) {
        await this.extensionsFence?.assertFileInTx(tx, serverId, extensionCustody);
      }
      await assertNoExtensionEnrollment(tx, serverId);
      await assertNoActiveExtensionOperation(tx, serverId);
      const [row] = await tx
        .select()
        .from(serverFileEnrollment)
        .where(eq(serverFileEnrollment.id, 'singleton'))
        .for('update');
      if (row === undefined || row.state !== 'ACTIVE' || row.serverId !== serverId) {
        throw new NotFoundException();
      }
      const [active] = await tx
        .select({ id: serverFileOperations.id })
        .from(serverFileOperations)
        .where(
          and(
            eq(serverFileOperations.serverId, serverId),
            inArray(serverFileOperations.state, [...ACTIVE_FILE_OPERATION_STATES]),
          ),
        )
        .limit(1);
      if (active !== undefined) throw new ConflictException({ error: 'FileOperationsActive' });
      await tx
        .update(serverFileEnrollment)
        .set({ state: 'RETIRED', retiredAt: new Date() })
        .where(eq(serverFileEnrollment.id, 'singleton'));
      await this.audit.record(
        {
          actor: userActor(operatorId),
          action: AUDIT_ACTIONS.serverFsRetirement,
          targetType: AUDIT_TARGET_TYPES.serverFileEnrollment,
          targetId: serverId,
          metadata: { epoch: row.epoch },
        },
        tx,
      );
      await this.events.emit(
        {
          type: SYSTEM_EVENT_TYPES.serverFileEnrollmentChanged,
          targetType: AUDIT_TARGET_TYPES.serverFileEnrollment,
          targetId: serverId,
          actor: userActor(operatorId),
          payload: { from: 'ACTIVE', to: 'RETIRED', epoch: row.epoch },
        },
        tx,
      );
    });
  }

  private async requireOperator(
    tx: Parameters<Parameters<DrizzleDB['transaction']>[0]>[0],
    operatorId: string,
  ): Promise<void> {
    const [operator] = await tx
      .select({
        role: users.role,
        status: users.status,
        mustChangePassword: users.mustChangePassword,
      })
      .from(users)
      .where(eq(users.id, operatorId))
      .limit(1);
    if (
      operator === undefined ||
      operator.role !== 'ADMIN' ||
      operator.status !== 'ACTIVE' ||
      operator.mustChangePassword
    ) {
      throw new ForbiddenException();
    }
  }
}
