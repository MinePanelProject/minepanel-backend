import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, inArray, ne } from 'drizzle-orm';
import type { Request } from 'express';
import { AuditService } from 'src/audit/audit.service';
import {
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
  SYSTEM_EVENT_TYPES,
  userActor,
} from 'src/audit/audit-actions';
import { RefreshSessionVerifier } from 'src/auth/refresh-session-verifier';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import {
  serverAccess,
  serverFileEnrollment,
  serverFileOperations,
  servers,
  users,
} from 'src/db/schema';
import { DockerService } from 'src/docker/docker.service';
import {
  ConsoleSessionInvalidError,
  ConsoleStreamStateUnavailableError,
} from 'src/realtime/realtime.errors';
import {
  hasActiveBackup,
  hasActiveFileOperation,
  hasActiveRestore,
  lockLifecycle,
} from 'src/servers/lifecycle-fence';
import { SystemEventsService } from 'src/system-events/system-events.service';
import { readFilesystemConfig } from './filesystem-config';

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const FILE_NAME = /^[a-z0-9][a-z0-9_-]{0,62}\.(txt|json)$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export class FileValidationError extends Error {}
export class FileForbiddenError extends Error {}
export class FileNotFoundError extends Error {}
export class FileBusyError extends Error {}
export class FileHelperUnavailableError extends Error {}
export class FileIdempotencyConflictError extends Error {}
export class FileExistsConflictError extends Error {}
export class FileTooLargeError extends Error {}
export class FilePreconditionRequiredError extends Error {}
export class FileUnsupportedMediaError extends Error {}
export class SessionRevokedError extends Error {}
export class FileTargetDriftError extends Error {}

type OperationRow = typeof serverFileOperations.$inferSelect;
type Principal = { id: string; role: string };
type CreatedOperation = {
  operationId: string;
  status: string;
  entry?: { name: string; sizeBytes: number; etag: string };
};

export const validateFileName = (value: string): boolean => FILE_NAME.test(value);

@Injectable()
export class FileCreateService implements OnModuleInit {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly configService: ConfigService,
    private readonly audit: AuditService,
    private readonly events: SystemEventsService,
    private readonly refreshVerifier: RefreshSessionVerifier,
    private readonly docker: DockerService,
  ) {}

  async onModuleInit(): Promise<void> {
    const rows = await this.db
      .select()
      .from(serverFileOperations)
      .where(inArray(serverFileOperations.state, ['ADMITTED', 'RUNNING', 'AMBIGUOUS']))
      .limit(50);
    if (rows.length === 0) return;
    const config = readFilesystemConfig(this.configService);
    let token: string | null = null;
    if (config.fsFilesHelperUrl !== null && config.fsFilesHelperTokenFile !== null) {
      try {
        token = (await fs.readFile(config.fsFilesHelperTokenFile, 'utf8')).trimEnd();
      } catch {
        token = null;
      }
    }
    let helper: HelperApi | null = null;
    let epoch: string | null = null;
    if (config.fsFilesHelperUrl !== null && token !== null) {
      const candidate = new HelperApi(config.fsFilesHelperUrl, token);
      const caps = await candidate.capabilities();
      if (caps !== null && caps.profile === 'files-v1') {
        helper = candidate;
        epoch = caps.epoch;
      }
    }
    for (const row of rows) {
      if (helper === null || epoch === null) {
        await this.casTerminal(row, 'AMBIGUOUS', 'STARTUP_RECONCILE');
        continue;
      }
      const response = await helper.status(row.id, epoch);
      if (response === null || response.status >= 500) {
        await this.casTerminal(row, 'AMBIGUOUS', 'STARTUP_RECONCILE');
        continue;
      }
      if (response.status === 404) {
        await this.casTerminal(row, 'FAILED', 'STARTUP_ABORTED');
        continue;
      }
      const body = response.ok ? await readHelperJson(response) : null;
      if (body === null) {
        await this.casTerminal(row, 'AMBIGUOUS', 'STARTUP_RECONCILE');
        continue;
      }
      if (body.state === 'COMMITTED') {
        const expectedCount = row.stageCount ?? body.entry?.sizeBytes ?? -1;
        const etag = validateCommitReceipt(body, row.name, expectedCount);
        const digestOk =
          row.stageDigest === null || (etag !== null && etag.slice(1, -1) === row.stageDigest);
        if (etag !== null && digestOk) {
          await this.casTerminal(row, 'SUCCEEDED', 'STARTUP_RECONCILED', {
            stageDigest: etag.slice(1, -1),
            stageCount: expectedCount,
          });
        } else {
          await this.casTerminal(row, 'AMBIGUOUS', 'STARTUP_RECONCILE');
        }
        continue;
      }
      if (body.state === 'AMBIGUOUS' || body.state === 'PUBLISH_INTENT') {
        await this.casTerminal(row, 'AMBIGUOUS', 'STARTUP_RECONCILE');
        continue;
      }
      if (body.state === 'FAILED' || body.state === 'RESERVED' || body.state === 'STAGED') {
        const sealed = await helper.seal(row.id, epoch);
        if (sealed === null) {
          await this.casTerminal(row, 'AMBIGUOUS', 'STARTUP_RECONCILE');
          continue;
        }
        if (sealed.status === 404) {
          await this.casTerminal(row, 'FAILED', 'STARTUP_ABORTED');
          continue;
        }
        const sealedBody = sealed.ok ? await readHelperJson(sealed) : null;
        if (sealedBody?.state === 'FAILED' || sealedBody?.state === 'SEALED') {
          await this.casTerminal(row, 'FAILED', 'STARTUP_ABORTED');
        } else {
          await this.casTerminal(row, 'AMBIGUOUS', 'STARTUP_RECONCILE');
        }
        continue;
      }
      await this.casTerminal(row, 'AMBIGUOUS', 'STARTUP_RECONCILE');
    }
  }

  async create(
    operatorId: string,
    serverId: string,
    headers: Record<string, string | string[] | undefined>,
    query: Record<string, string>,
    req: Request,
    refreshToken: string | undefined,
  ): Promise<CreatedOperation> {
    const principal = await this.loadPrincipal(operatorId);
    if (!principal) throw new FileNotFoundError();
    const visible =
      principal.role === 'ADMIN'
        ? (await this.loadVisibleAdminServer(serverId)) !== null
        : await this.serverVisible(principal, serverId);
    if (!visible) throw new FileNotFoundError();
    const [pilot] = await this.db
      .select()
      .from(serverFileEnrollment)
      .where(
        and(
          eq(serverFileEnrollment.id, 'singleton'),
          eq(serverFileEnrollment.state, 'ACTIVE'),
          eq(serverFileEnrollment.serverId, serverId),
        ),
      )
      .limit(1);
    if (pilot === undefined) throw new FileNotFoundError();
    if (principal.role !== 'ADMIN') throw new FileForbiddenError();
    const refreshRowId = await this.verifySession(refreshToken, principal.id);

    const name = this.requireHeader(headers, 'x-minepanel-file-name');
    if (!validateFileName(name ?? '')) throw new FileValidationError();
    const key = this.requireHeader(headers, 'idempotency-key');
    if (!UUID.test(key ?? '')) throw new FileValidationError();
    if (Object.keys(query).length > 0) throw new FileValidationError();
    const rawIfNoneMatch = headers['if-none-match'];
    if (Array.isArray(rawIfNoneMatch)) throw new FileValidationError();
    if (rawIfNoneMatch === undefined) throw new FilePreconditionRequiredError();
    const ifMatch = headers['if-match'];
    if (rawIfNoneMatch !== '*' || ifMatch !== undefined) throw new FileValidationError();
    const encoding = headers['content-encoding'];
    if (encoding !== undefined && encoding !== '') throw new FileUnsupportedMediaError();
    if (headers['content-type'] !== 'application/octet-stream') {
      throw new FileUnsupportedMediaError();
    }
    const length = Number(headers['content-length'] ?? 'NaN');
    if (!Number.isSafeInteger(length) || length < 0) throw new FileValidationError();
    if (length > MAX_FILE_BYTES) throw new FileTooLargeError();

    const replayRow = await this.findReplay(serverId, operatorId, key ?? '');
    if (replayRow !== undefined) return this.replayResponse(replayRow, name ?? '', serverId);

    const config = readFilesystemConfig(this.configService);
    const [serverRow] = await this.db
      .select({ containerId: servers.containerId })
      .from(servers)
      .where(eq(servers.id, serverId))
      .limit(1);
    if (config.dataPathHost === null || serverRow?.containerId == null) {
      throw new FileTargetDriftError();
    }
    const admissionCheck = await this.docker.verifyStoppedDataMount(
      serverId,
      serverRow.containerId,
      config.dataPathHost,
    );
    if (!admissionCheck.ok) throw new FileTargetDriftError();

    const admission = await this.db.transaction(async (tx) => {
      await lockLifecycle(tx);
      const [raced] = await tx
        .select()
        .from(serverFileOperations)
        .where(
          and(
            eq(serverFileOperations.serverId, serverId),
            eq(serverFileOperations.actorId, operatorId),
            eq(serverFileOperations.idempotencyKey, key ?? ''),
          ),
        )
        .limit(1);
      if (raced !== undefined) {
        if (
          raced.name !== name ||
          raced.kind !== 'CREATE' ||
          !raced.expectedAbsent ||
          raced.capturedServerId !== serverId
        ) {
          throw new FileIdempotencyConflictError();
        }
        return { replay: raced, created: false };
      }
      const [enrollment] = await tx
        .select()
        .from(serverFileEnrollment)
        .where(
          and(
            eq(serverFileEnrollment.id, 'singleton'),
            eq(serverFileEnrollment.state, 'ACTIVE'),
            eq(serverFileEnrollment.serverId, serverId),
          ),
        )
        .limit(1);
      if (enrollment === undefined) throw new FileNotFoundError();
      const [current] = await tx.select().from(servers).where(eq(servers.id, serverId)).limit(1);
      if (current === undefined) throw new FileNotFoundError();
      if (current.status !== 'STOPPED' || !current.containerId) throw new FileBusyError();
      if (await hasActiveBackup(tx, serverId)) throw new FileBusyError();
      if (await hasActiveRestore(tx, serverId)) throw new FileBusyError();
      if (await hasActiveFileOperation(tx, serverId)) throw new FileBusyError();
      const now = new Date();
      const [row] = await tx
        .insert(serverFileOperations)
        .values({
          id: randomUUID(),
          serverId,
          actorId: operatorId,
          idempotencyKey: key ?? '',
          name: name ?? '',
          kind: 'CREATE',
          expectedAbsent: true,
          capturedServerId: serverId,
          capturedContainerId: current.containerId,
          capturedWorkspace: enrollment.workspaceIdentity,
          capturedProof: `files-v1:${enrollment.helperEpoch ?? ''}:${enrollment.workspaceDevice ?? ''}:${enrollment.workspaceInode ?? ''}`,
          epoch: enrollment.epoch,
          state: 'ADMITTED',
          deadlineAt: new Date(now.getTime() + 30 * 60 * 1000),
        })
        .returning();
      await this.audit.record(
        {
          actor: userActor(operatorId),
          action: AUDIT_ACTIONS.serverFsDispatch,
          targetType: AUDIT_TARGET_TYPES.serverFileOperation,
          targetId: row.id,
          metadata: { kind: 'CREATE', epoch: enrollment.epoch },
        },
        tx,
      );
      await this.events.emit(
        {
          type: SYSTEM_EVENT_TYPES.serverFsFileCreated,
          targetType: AUDIT_TARGET_TYPES.serverFileOperation,
          targetId: row.id,
          actor: userActor(operatorId),
          payload: { kind: 'CREATE', state: 'ADMITTED' },
        },
        tx,
      );
      return { replay: row, created: true };
    });

    if (!admission.created) return this.replayResponse(admission.replay, name ?? '', serverId);
    const operation = admission.replay;
    if (config.fsFilesHelperUrl === null || config.fsFilesHelperTokenFile === null) {
      await this.failOperation(operation, 'HELPER_UNAVAILABLE');
      throw new FileHelperUnavailableError();
    }
    let token: string;
    try {
      token = (await fs.readFile(config.fsFilesHelperTokenFile, 'utf8')).trimEnd();
    } catch {
      await this.failOperation(operation, 'HELPER_UNAVAILABLE');
      throw new FileHelperUnavailableError();
    }
    const helper = new HelperApi(config.fsFilesHelperUrl, token);
    const caps = await helper.capabilities();
    const proofParts = operation.capturedProof?.split(':') ?? [];
    const expected = {
      epoch: proofParts[1] ?? '',
      device: proofParts[2] ?? '',
      inode: proofParts[3] ?? '',
    };
    const proofOk =
      caps !== null &&
      caps.profile === 'files-v1' &&
      caps.epoch === expected.epoch &&
      caps.workspace?.device === expected.device &&
      caps.workspace?.inode === expected.inode &&
      caps.probes?.nodev === true;
    if (!proofOk) {
      await this.failOperation(operation, 'HELPER_PROOF_MISMATCH');
      throw new FileHelperUnavailableError();
    }
    const helperEpoch = caps.epoch;
    if (!(await this.sessionStillValid(refreshToken, principal.id, refreshRowId))) {
      await this.failOperation(operation, 'SESSION_REVOKED');
      throw new ConsoleSessionInvalidError();
    }
    const reserved = await helper.reserve(helperEpoch, operation.name, operation.id);
    if (reserved === null) {
      await this.failOperation(operation, 'HELPER_UNAVAILABLE');
      throw new FileHelperUnavailableError();
    }
    const helperOperationId = reserved.operationId;
    const running = await this.db
      .update(serverFileOperations)
      .set({ requestId: helperOperationId, state: 'RUNNING', reason: null })
      .where(
        and(eq(serverFileOperations.id, operation.id), eq(serverFileOperations.state, 'ADMITTED')),
      )
      .returning({ id: serverFileOperations.id });
    if (running.length !== 1) throw new FileHelperUnavailableError();

    try {
      let lastCheck = Date.now();
      const checkSession = async (): Promise<void> => {
        if (Date.now() - lastCheck < 4500) return;
        lastCheck = Date.now();
        if (!(await this.sessionStillValid(refreshToken, principal.id, refreshRowId))) {
          throw new SessionRevokedError();
        }
      };
      const payloadResponse = await helper.payload(
        helperOperationId,
        helperEpoch,
        req,
        length,
        checkSession,
      );
      if (payloadResponse === null) {
        await this.sealAndRecord(
          helper,
          helperOperationId,
          helperEpoch,
          operation,
          'HELPER_TRANSPORT',
        );
        throw new FileHelperUnavailableError();
      }
      if (!payloadResponse.ok) {
        await this.sealAndRecord(
          helper,
          helperOperationId,
          helperEpoch,
          operation,
          'HELPER_REFUSED',
        );
        throw new FileHelperUnavailableError();
      }
      if (!(await this.sessionStillValid(refreshToken, principal.id, refreshRowId))) {
        const confirmed = await this.sealAndRecord(
          helper,
          helperOperationId,
          helperEpoch,
          operation,
          'SESSION_REVOKED',
        );
        if (!confirmed) throw new FileHelperUnavailableError();
        throw new ConsoleSessionInvalidError();
      }
      const preCommitTarget = await this.docker.verifyStoppedDataMount(
        operation.serverId,
        operation.capturedContainerId ?? '',
        config.dataPathHost ?? '',
      );
      if (!preCommitTarget.ok || !(await this.commitFencesValid(operation))) {
        const confirmed = await this.sealAndRecord(
          helper,
          helperOperationId,
          helperEpoch,
          operation,
          'TARGET_DRIFT',
        );
        if (!confirmed) throw new FileHelperUnavailableError();
        throw new FileTargetDriftError();
      }
      const receipt = await helper.commit(helperOperationId, helperEpoch);
      if (receipt === null) {
        await this.ambiguousOperation(operation, 'HELPER_TRANSPORT');
        throw new FileHelperUnavailableError();
      }
      if (receipt.status === 412) {
        const body = await readHelperJson(receipt);
        if (body?.error === 'TARGET_EXISTS') {
          const confirmed = await this.sealAndRecord(
            helper,
            helperOperationId,
            helperEpoch,
            operation,
            'TARGET_EXISTS',
          );
          if (!confirmed) throw new FileHelperUnavailableError();
          throw new FileExistsConflictError();
        }
      }
      if (receipt.status === 409 || receipt.status === 400 || receipt.status === 403) {
        const body = await readHelperJson(receipt);
        const code = String(body?.error ?? 'HTTP_' + String(receipt.status)).slice(0, 64);
        await this.sealAndRecord(
          helper,
          helperOperationId,
          helperEpoch,
          operation,
          'HELPER_' + code,
        );
        throw new FileHelperUnavailableError();
      }
      if (!receipt.ok) {
        await this.ambiguousOperation(operation, 'HELPER_HTTP_' + String(receipt.status));
        throw new FileHelperUnavailableError();
      }
      const body = await readHelperJson(receipt);
      const etag = validateCommitReceipt(body, operation.name, length);
      if (etag === null) {
        await this.ambiguousOperation(operation, 'HELPER_INVALID_RECEIPT');
        throw new FileHelperUnavailableError();
      }
      const persisted = await this.casTerminal(operation, 'SUCCEEDED', null, {
        stageDigest: etag.slice(1, -1),
        stageCount: length,
      });
      if (!persisted) {
        await this.ambiguousOperation(operation, 'CAS_LOST');
        throw new FileHelperUnavailableError();
      }
      const succeeded = await this.findReplay(
        operation.serverId,
        operation.actorId,
        operation.idempotencyKey,
      );
      return this.replayResponse(succeeded ?? operation, operation.name, operation.serverId);
    } catch (error) {
      if (error instanceof SessionRevokedError) {
        const confirmed = await this.sealAndRecord(
          helper,
          helperOperationId,
          helperEpoch,
          operation,
          'SESSION_REVOKED',
        );
        if (!confirmed) throw new FileHelperUnavailableError();
        throw new ConsoleSessionInvalidError();
      }
      if (
        error instanceof FileHelperUnavailableError ||
        error instanceof FileExistsConflictError ||
        error instanceof ConsoleSessionInvalidError ||
        error instanceof FileTargetDriftError
      )
        throw error;
      await this.ambiguousOperation(operation, 'HELPER_TRANSPORT');
      throw new FileHelperUnavailableError();
    }
  }

  async get(
    operatorId: string,
    serverId: string,
    operationId: string,
  ): Promise<{
    operationId: string;
    kind: string;
    status: string;
    reason: string | null;
    createdAt: Date;
    finishedAt: Date | null;
    entry?: { name: string; sizeBytes: number; etag: string };
  }> {
    if (!UUID.test(operationId)) throw new FileNotFoundError();
    const principal = await this.loadPrincipal(operatorId);
    if (!principal) throw new FileNotFoundError();
    const visible = await this.serverVisible(principal, serverId);
    if (!visible) throw new FileNotFoundError();
    const [pilot] = await this.db
      .select({ id: serverFileEnrollment.id })
      .from(serverFileEnrollment)
      .where(
        and(
          eq(serverFileEnrollment.id, 'singleton'),
          eq(serverFileEnrollment.state, 'ACTIVE'),
          eq(serverFileEnrollment.serverId, serverId),
        ),
      )
      .limit(1);
    if (pilot === undefined) throw new FileNotFoundError();
    if (principal.role !== 'ADMIN') throw new FileForbiddenError();
    const [row] = await this.db
      .select()
      .from(serverFileOperations)
      .where(
        and(eq(serverFileOperations.id, operationId), eq(serverFileOperations.serverId, serverId)),
      )
      .limit(1);
    if (row === undefined) throw new FileNotFoundError();
    const base = {
      operationId: row.id,
      kind: row.kind,
      status: row.state,
      reason: row.reason,
      createdAt: row.createdAt,
      finishedAt: row.finishedAt,
    };
    if (row.state === 'SUCCEEDED' && row.stageDigest && row.stageCount !== null) {
      return {
        ...base,
        entry: {
          name: row.name,
          sizeBytes: row.stageCount,
          etag: `"${row.stageDigest}"`,
        },
      };
    }
    return base;
  }

  private async findReplay(serverId: string, actorId: string, key: string) {
    const [row] = await this.db
      .select()
      .from(serverFileOperations)
      .where(
        and(
          eq(serverFileOperations.serverId, serverId),
          eq(serverFileOperations.actorId, actorId),
          eq(serverFileOperations.idempotencyKey, key),
        ),
      )
      .limit(1);
    return row;
  }

  private replayResponse(row: OperationRow, name: string, serverId: string): CreatedOperation {
    if (
      row.name !== name ||
      row.kind !== 'CREATE' ||
      !row.expectedAbsent ||
      row.capturedServerId !== serverId
    ) {
      throw new FileIdempotencyConflictError();
    }
    const base = { operationId: row.id, status: row.state };
    if (row.state === 'SUCCEEDED' && row.stageDigest && row.stageCount !== null) {
      return {
        ...base,
        entry: { name: row.name, sizeBytes: row.stageCount, etag: `"${row.stageDigest}"` },
      };
    }
    return base;
  }

  private async commitFencesValid(operation: OperationRow): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await lockLifecycle(tx);
      const [current] = await tx
        .select({ status: servers.status, containerId: servers.containerId })
        .from(servers)
        .where(eq(servers.id, operation.serverId))
        .limit(1);
      if (
        current === undefined ||
        current.status !== 'STOPPED' ||
        current.containerId === null ||
        current.containerId !== operation.capturedContainerId
      ) {
        return false;
      }
      if (await hasActiveBackup(tx, operation.serverId)) return false;
      if (await hasActiveRestore(tx, operation.serverId)) return false;
      const [other] = await tx
        .select({ id: serverFileOperations.id })
        .from(serverFileOperations)
        .where(
          and(
            eq(serverFileOperations.serverId, operation.serverId),
            inArray(serverFileOperations.state, ['ADMITTED', 'RUNNING', 'AMBIGUOUS']),
            ne(serverFileOperations.id, operation.id),
          ),
        )
        .limit(1);
      return other === undefined;
    });
  }

  private async verifySession(
    refreshToken: string | undefined,
    principalId: string,
  ): Promise<string> {
    try {
      const verified = await this.refreshVerifier.verify(refreshToken, principalId);
      return verified.refreshRowId;
    } catch (error) {
      if (error instanceof ConsoleStreamStateUnavailableError) {
        throw new FileHelperUnavailableError();
      }
      throw new ConsoleSessionInvalidError();
    }
  }

  private async sessionStillValid(
    refreshToken: string | undefined,
    principalId: string,
    refreshRowId: string,
  ): Promise<boolean> {
    try {
      const verified = await this.refreshVerifier.verify(refreshToken, principalId);
      if (verified.refreshRowId !== refreshRowId) return false;
      const principal = await this.loadPrincipal(principalId);
      return principal !== null && principal.role === 'ADMIN';
    } catch {
      return false;
    }
  }

  private requireHeader(
    headers: Record<string, string | string[] | undefined>,
    name: string,
  ): string | undefined {
    const value = headers[name];
    if (Array.isArray(value) || value === undefined) return undefined;
    return value;
  }

  private async loadPrincipal(userId: string): Promise<Principal | null> {
    const [row] = await this.db
      .select({ id: users.id, role: users.role })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.status, 'ACTIVE')))
      .limit(1);
    return row ?? null;
  }

  private async loadVisibleAdminServer(serverId: string): Promise<{ id: string } | null> {
    if (!UUID.test(serverId)) return null;
    const [row] = await this.db
      .select({ id: servers.id })
      .from(servers)
      .where(and(eq(servers.id, serverId), ne(servers.status, 'CREATING')))
      .limit(1);
    return row ?? null;
  }

  private async serverVisible(principal: Principal, serverId: string): Promise<boolean> {
    if (!UUID.test(serverId)) return false;
    const [server] = await this.db
      .select({ id: servers.id })
      .from(servers)
      .where(and(eq(servers.id, serverId), ne(servers.status, 'CREATING')))
      .limit(1);
    if (server === undefined) return false;
    if (principal.role === 'ADMIN') return true;
    const [access] = await this.db
      .select({ id: serverAccess.id })
      .from(serverAccess)
      .where(
        and(
          eq(serverAccess.userId, principal.id),
          eq(serverAccess.serverId, serverId),
          eq(serverAccess.status, 'APPROVED'),
        ),
      )
      .limit(1);
    return access !== undefined;
  }

  private async sealAndRecord(
    helper: HelperApi,
    helperOperationId: string,
    epoch: string,
    operation: OperationRow,
    reason: string,
  ): Promise<boolean> {
    const response = await helper.seal(helperOperationId, epoch);
    const view = response !== null && response.ok ? await readHelperJson(response) : null;
    if (view === null) {
      await this.ambiguousOperation(operation, 'HELPER_SEAL_FAILED');
      return false;
    }
    if (view.state === 'FAILED' || view.state === 'SEALED') {
      return this.failOperation(operation, reason);
    }
    await this.ambiguousOperation(operation, 'HELPER_SEAL_NOT_TERMINAL');
    return false;
  }

  private async failOperation(operation: OperationRow, reason: string): Promise<boolean> {
    return this.casTerminal(operation, 'FAILED', reason);
  }

  private async ambiguousOperation(operation: OperationRow, reason: string): Promise<boolean> {
    return this.casTerminal(operation, 'AMBIGUOUS', reason);
  }

  private async casTerminal(
    operation: OperationRow,
    state: 'SUCCEEDED' | 'FAILED' | 'AMBIGUOUS',
    reason: string | null,
    receipt?: { stageDigest: string | null; stageCount: number },
  ): Promise<boolean> {
    const now = new Date();
    return this.db.transaction(async (tx) => {
      const patch: Partial<typeof serverFileOperations.$inferInsert> = {
        state,
        reason,
        finishedAt: state === 'AMBIGUOUS' ? null : now,
        generation: operation.generation + 1,
      };
      if (receipt !== undefined) {
        patch.stageDigest = receipt.stageDigest;
        patch.stageCount = receipt.stageCount;
      }
      const updated = await tx
        .update(serverFileOperations)
        .set(patch)
        .where(
          and(
            eq(serverFileOperations.id, operation.id),
            inArray(serverFileOperations.state, ['ADMITTED', 'RUNNING', 'AMBIGUOUS']),
            eq(serverFileOperations.generation, operation.generation),
          ),
        )
        .returning({ id: serverFileOperations.id });
      if (updated.length !== 1) return false;
      await this.audit.record(
        {
          actor: userActor(operation.actorId),
          action:
            state === 'SUCCEEDED'
              ? AUDIT_ACTIONS.serverFsFileCreate
              : AUDIT_ACTIONS.serverFsFileReconcile,
          targetType: AUDIT_TARGET_TYPES.serverFileOperation,
          targetId: operation.id,
          metadata: { kind: operation.kind, from: operation.state, to: state },
        },
        tx,
      );
      await this.events.emit(
        {
          type: SYSTEM_EVENT_TYPES.serverFsFileStatusChanged,
          targetType: AUDIT_TARGET_TYPES.serverFileOperation,
          targetId: operation.id,
          actor: userActor(operation.actorId),
          payload: {
            operationId: operation.id,
            kind: operation.kind,
            from: operation.state,
            to: state,
            reason,
          },
        },
        tx,
      );
      return true;
    });
  }
}

type HelperCapabilities = {
  profile: string;
  epoch: string;
  workspace?: { device?: string; inode?: string };
  probes?: { nodev?: boolean };
};

type HelperBody = {
  error?: string;
  state?: string;
  entry?: { name?: string; sizeBytes?: number; etag?: string };
};

export const validateCommitReceipt = (
  body: HelperBody | null,
  name: string,
  sizeBytes: number,
): string | null => {
  const etag = body?.entry?.etag;
  if (
    body === null ||
    body.state !== 'COMMITTED' ||
    body.entry?.name !== name ||
    body.entry?.sizeBytes !== sizeBytes ||
    etag === undefined ||
    !/^"[A-Za-z0-9._:-]{8,256}"$/u.test(etag)
  ) {
    return null;
  }
  return etag;
};

export async function readHelperJson(response: Response): Promise<HelperBody | null> {
  const reader = response.body?.getReader();
  if (reader === undefined) return {};
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > 4096) {
      await reader.cancel();
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  try {
    // SAFETY: helper JSON is validated by callers as the bounded HelperBody shape.
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as HelperBody;
    return parsed ?? null;
  } catch {
    return null;
  }
}

type HelperHeaders = { authorization: string; 'x-minepanel-files-epoch'?: string };

export class HelperApi {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}

  private headers(epoch?: string) {
    const headers: HelperHeaders = {
      authorization: `Bearer ${this.token}`,
    };
    if (epoch !== undefined) headers['x-minepanel-files-epoch'] = epoch;
    return headers;
  }

  async capabilities(): Promise<HelperCapabilities | null> {
    try {
      const response = await fetch(`${this.baseUrl}/v1/files/capabilities`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) return null;
      // SAFETY: helper capabilities JSON is validated by the caller before use.
      return (await response.json()) as HelperCapabilities;
    } catch {
      return null;
    }
  }

  async reserve(
    epoch: string,
    name: string,
    operationId: string,
  ): Promise<{ operationId: string } | null> {
    try {
      const response = await fetch(`${this.baseUrl}/v1/files/ops`, {
        method: 'POST',
        headers: { ...this.headers(epoch), 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'CREATE',
          name,
          expectedAbsent: true,
          deadlineSeconds: 1800,
          operationId,
        }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) return null;
      // SAFETY: helper reserve response is a bounded protocol object.
      const body = (await response.json()) as { operationId?: string };
      return body.operationId === undefined ? null : { operationId: body.operationId };
    } catch {
      return null;
    }
  }

  async payload(
    operationId: string,
    epoch: string,
    req: Request,
    length: number,
    checkSession?: () => Promise<void>,
  ): Promise<Response | null> {
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      start: async (controller) => {
        try {
          for await (const chunk of req) {
            if (checkSession !== undefined) await checkSession();
            // SAFETY: Express request chunks are Buffer or Uint8Array by Node stream contract.
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
            sent += buffer.length;
            if (sent > MAX_FILE_BYTES) throw new Error('payload too large');
            controller.enqueue(buffer);
          }
          controller.close();
        } catch (error) {
          controller.error(error);
        }
      },
    });
    try {
      const init: RequestInit & { duplex: 'half' } = {
        method: 'PUT',
        headers: {
          ...this.headers(epoch),
          'content-type': 'application/octet-stream',
          'content-length': String(length),
        },
        body,
        duplex: 'half',
        signal: AbortSignal.timeout(30_000),
      };
      return await fetch(`${this.baseUrl}/v1/files/ops/${operationId}/payload`, init);
    } catch {
      return null;
    }
  }

  async commit(operationId: string, epoch: string): Promise<Response | null> {
    try {
      return await fetch(`${this.baseUrl}/v1/files/ops/${operationId}/commit`, {
        method: 'POST',
        headers: { ...this.headers(epoch), 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      return null;
    }
  }

  async status(operationId: string, epoch: string): Promise<Response | null> {
    try {
      return await fetch(`${this.baseUrl}/v1/files/ops/${operationId}`, {
        headers: this.headers(epoch),
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      return null;
    }
  }

  async seal(operationId: string, epoch: string): Promise<Response | null> {
    try {
      return await fetch(`${this.baseUrl}/v1/files/ops/${operationId}/seal`, {
        method: 'POST',
        headers: { ...this.headers(epoch), 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      return null;
    }
  }
}
