/* eslint-disable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-returns, anti-slop/no-conditional-empty-object-spread, anti-slop/no-unsafe-dictionary-type anti-slop/no-known-value-widening, anti-slop/no-chained-type-assertions, */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import {
  Inject,
  Injectable,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, sql as drizzleSql, eq, gte, inArray, ne } from 'drizzle-orm';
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
import { ExtensionsFenceService } from 'src/extensions/extensions-fence.service';
import {
  ConsoleSessionInvalidError,
  ConsoleStreamStateUnavailableError,
} from 'src/realtime/realtime.errors';
import {
  ACTIVE_FILE_OPERATION_STATES,
  type FenceTx,
  hasActiveBackup,
  hasActiveExtensionOperation,
  hasActiveFileLease,
  hasActiveFileOperation,
  hasActiveLifecycle,
  hasActiveRestore,
  hasAnyActiveBackup,
  hasAnyActiveFileOperation,
  hasAnyActiveRestore,
  hasExtensionEnrollment,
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
import { type FilesystemConfig, readFilesystemConfig } from './filesystem-config';

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const PAYLOAD_IDLE_MS = process.env.NODE_ENV === 'test' ? 250 : 5000;
const PAYLOAD_TOTAL_MS = process.env.NODE_ENV === 'test' ? 1500 : 30000;
const ACTIVE_FILES_CAP = 32;

type HelperCapacity = {
  version?: number;
  quotaBytes?: number;
  usedBytes?: number;
  quotaInodes?: number;
  usedInodes?: number;
  activeFiles?: number;
  reserveBytes?: number;
  reserveInodes?: number;
};

export const capacityHasHeadroom = (capacity: HelperCapacity | null): boolean => {
  if (capacity === null || capacity.version !== 1) return false;
  const nums = [
    capacity.quotaBytes,
    capacity.usedBytes,
    capacity.quotaInodes,
    capacity.usedInodes,
    capacity.activeFiles,
    capacity.reserveBytes,
    capacity.reserveInodes,
  ];
  if (nums.some((n) => n === undefined || !Number.isSafeInteger(n) || n < 0)) return false;
  if (
    capacity.quotaBytes === undefined ||
    capacity.usedBytes === undefined ||
    capacity.quotaInodes === undefined ||
    capacity.usedInodes === undefined ||
    capacity.activeFiles === undefined ||
    capacity.reserveBytes === undefined ||
    capacity.reserveInodes === undefined
  ) {
    return false;
  }
  if (capacity.quotaBytes - capacity.usedBytes < capacity.reserveBytes + MAX_FILE_BYTES)
    return false;
  if (capacity.quotaInodes - capacity.usedInodes < capacity.reserveInodes + 2) return false;
  return capacity.activeFiles < ACTIVE_FILES_CAP;
};
const FILE_NAME = /^[a-z0-9][a-z0-9_-]{0,62}\.(txt|json)$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export class FileValidationError extends Error {}
export class FileForbiddenError extends Error {}
export class FileNotFoundError extends Error {}
export class FileBusyError extends Error {}
export class FileHelperUnavailableError extends Error {}
export class FileIdempotencyConflictError extends Error {}
export class FileExistsConflictError extends Error {}
export class FilePreconditionFailedError extends Error {}
export class FileRangeNotSatisfiableError extends Error {}
export class FileTooLargeError extends Error {}
export class FilePreconditionRequiredError extends Error {}
export class FileUnsupportedMediaError extends Error {}
export class SessionRevokedError extends Error {}
export class FileTargetDriftError extends Error {}
export class FileQuotaExceededError extends Error {}
export class SessionCheckUnavailableError extends Error {}
export class FileRateLimitedError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('File operation rate limited');
  }
}

type OperationRow = typeof serverFileOperations.$inferSelect;
type Principal = { id: string; role: string };
type CreatedOperation = {
  operationId: string;
  kind?: string;
  status: string;
  entry?: { name: string; sizeBytes: number; etag: string };
};

export const capacityPostStageOk = (capacity: HelperCapacity | null): boolean => {
  if (capacity === null || capacity.version !== 1) return false;
  const fields = [
    capacity.quotaBytes,
    capacity.usedBytes,
    capacity.quotaInodes,
    capacity.usedInodes,
    capacity.activeFiles,
    capacity.reserveBytes,
    capacity.reserveInodes,
  ];
  if (fields.some((n) => n === undefined || !Number.isSafeInteger(n) || n < 0)) return false;
  if (
    capacity.quotaBytes === undefined ||
    capacity.usedBytes === undefined ||
    capacity.quotaInodes === undefined ||
    capacity.usedInodes === undefined ||
    capacity.activeFiles === undefined ||
    capacity.reserveBytes === undefined ||
    capacity.reserveInodes === undefined
  ) {
    return false;
  }
  return (
    capacity.usedBytes <= capacity.quotaBytes - capacity.reserveBytes &&
    capacity.usedInodes <= capacity.quotaInodes - capacity.reserveInodes &&
    capacity.activeFiles < ACTIVE_FILES_CAP
  );
};

export const rateLimitRetrySeconds = (oldestMs: number, windowMs: number, nowMs: number): number =>
  Math.max(1, Math.ceil((oldestMs + windowMs - nowMs) / 1000));

export const validateFileName = (value: string): boolean => FILE_NAME.test(value);

const READ_RATE_LIMIT = 30;
const ADMISSION_IP_RATE_LIMIT = 6;
const RATE_WINDOW_MS = 60_000;
const MAX_RATE_KEYS = 1000;

export const parseStreamPollMs = (raw: string | undefined): number => {
  if (raw === undefined || raw.trim() === '') return 4500;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 4500;
  return Math.min(5000, Math.max(50, Math.floor(parsed)));
};

@Injectable()
export class FileCreateService implements OnModuleInit {
  private readonly streamPollMs = parseStreamPollMs(process.env.FILE_MANAGER_STREAM_POLL_MS);
  private async managerContext(operatorId: string, serverId: string) {
    const principal = await this.loadPrincipal(operatorId);
    if (!principal) throw new FileNotFoundError();
    const visible = await this.serverVisible(principal, serverId);
    if (!visible) throw new FileNotFoundError();
    await this.extensionsFence?.assertFileCustody(serverId);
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
    const config = readFilesystemConfig(this.configService);
    if (!config.fileManagerEnabled) throw new FileNotFoundError();
    if (config.fsFilesHelperUrl === null || config.fsFilesHelperTokenFile === null) {
      throw new FileHelperUnavailableError();
    }
    let token: string;
    try {
      token = (await fs.readFile(config.fsFilesHelperTokenFile, 'utf8')).trimEnd();
    } catch {
      throw new FileHelperUnavailableError();
    }
    const helper = new HelperApi(config.fsFilesHelperUrl, token);
    const caps = await helper.capabilities();
    const proofOk =
      caps !== null &&
      caps.profile === 'files-v1' &&
      caps.epoch === (pilot.helperEpoch ?? '') &&
      caps.workspace?.device === (pilot.workspaceDevice ?? '') &&
      caps.workspace?.inode === (pilot.workspaceInode ?? '') &&
      caps.probes?.nodev === true;
    if (!proofOk) throw new FileHelperUnavailableError();
    if (caps === null) throw new FileHelperUnavailableError();
    return { principal, pilot, config, helper, helperEpoch: caps.epoch };
  }

  private async managerReadPreflight(
    context: {
      config: { dataPathHost: string | null };
      helper: HelperApi;
      helperEpoch: string;
      pilot: {
        helperEpoch: string | null;
        workspaceDevice: string | null;
        workspaceInode: string | null;
      };
    },
    serverId: string,
  ): Promise<{ containerId: string; runId: string }> {
    const [serverRow] = await this.db
      .select({ status: servers.status, containerId: servers.containerId })
      .from(servers)
      .where(eq(servers.id, serverId))
      .limit(1);
    if (serverRow === undefined) throw new FileNotFoundError();
    if (serverRow.status !== 'STOPPED' || serverRow.containerId === null) throw new FileBusyError();
    if (context.config.dataPathHost === null) throw new FileTargetDriftError();
    const mount = await this.docker.verifyStoppedDataMount(
      serverId,
      serverRow.containerId,
      context.config.dataPathHost,
    );
    if (!mount.ok) throw new FileTargetDriftError();
    const busy = await this.db.transaction(async (tx) => {
      await tx.execute(drizzleSql.raw("SET LOCAL lock_timeout = '250ms'"));
      await tx.execute(drizzleSql.raw("SET LOCAL statement_timeout = '2s'"));
      await lockLifecycle(tx);
      await lockServerRowForUpdate(tx, serverId);
      this.assertTargetIdle(tx, serverId);
      return (
        (await hasActiveBackup(tx, serverId)) ||
        (await hasActiveRestore(tx, serverId)) ||
        (await hasActiveFileOperation(tx, serverId)) ||
        (await hasAnyActiveBackup(tx)) ||
        (await hasAnyActiveRestore(tx)) ||
        (await hasAnyActiveFileOperation(tx)) ||
        (await hasActiveFileLease(tx, serverId)) ||
        (await hasActiveLifecycle(tx, serverId)) ||
        (await hasExtensionEnrollment(tx, serverId)) ||
        (await hasActiveExtensionOperation(tx, serverId))
      );
    });
    if (busy) throw new FileBusyError();
    const caps = await context.helper.capabilities();
    if (
      caps === null ||
      caps.profile !== 'files-v1' ||
      caps.epoch !== (context.pilot.helperEpoch ?? '') ||
      caps.workspace?.device !== (context.pilot.workspaceDevice ?? '') ||
      caps.workspace?.inode !== (context.pilot.workspaceInode ?? '') ||
      caps.probes?.nodev !== true
    ) {
      throw new FileHelperUnavailableError();
    }
    return { containerId: serverRow.containerId, runId: mount.runId };
  }

  private requireManagerName(headers: Record<string, string | string[] | undefined>): string {
    const raw = headers['x-minepanel-file-name'];
    if (typeof raw !== 'string' || !validateFileName(raw)) throw new FileValidationError();
    return raw;
  }

  private optionalStrongIfMatch(
    headers: Record<string, string | string[] | undefined>,
  ): string | undefined {
    const raw = headers['if-match'];
    if (raw === undefined) return undefined;
    if (typeof raw !== 'string' || !/^"v1\.[0-9a-f]{64}"$/u.test(raw))
      throw new FileValidationError();
    return raw;
  }

  async listEntries(operatorId: string, serverId: string, req: Request, refreshToken?: string) {
    const ipRetry = this.rateRetry(`list:${req.ip ?? 'unknown'}`, 20, true);
    if (ipRetry !== null) throw new FileRateLimitedError(ipRetry);
    this.enforceReadRate(operatorId);
    const prePrincipal = await this.loadPrincipal(operatorId);
    if (!prePrincipal) throw new FileNotFoundError();
    await this.verifySession(refreshToken, prePrincipal.id);
    const context = await this.managerContext(operatorId, serverId);
    await this.managerReadPreflight(context, serverId);
    const body = await context.helper.entries(context.helperEpoch);
    if (body === null) throw new FileHelperUnavailableError();
    return body;
  }

  async readEntry(
    operatorId: string,
    serverId: string,
    headers: Record<string, string | string[] | undefined>,
    req: Request,
    refreshToken?: string,
  ) {
    const ipRetry = this.rateRetry(`list:${req.ip ?? 'unknown'}`, 20, true);
    if (ipRetry !== null) throw new FileRateLimitedError(ipRetry);
    this.enforceReadRate(operatorId);
    const prePrincipal = await this.loadPrincipal(operatorId);
    if (!prePrincipal) throw new FileNotFoundError();
    await this.verifySession(refreshToken, prePrincipal.id);
    const context = await this.managerContext(operatorId, serverId);
    const name = this.requireManagerName(headers);
    const expected = this.optionalStrongIfMatch(headers);
    await this.managerReadPreflight(context, serverId);
    const outcome = await context.helper.entryOutcome(context.helperEpoch, name, expected);
    if (outcome.kind === 'not_found') throw new FileNotFoundError();
    if (outcome.kind === 'stale') throw new FilePreconditionFailedError();
    if (outcome.kind !== 'ok') throw new FileHelperUnavailableError();
    return outcome.body;
  }

  private readonly memoryRates = new Map<string, number[]>();

  public resetRateBuckets(): void {
    this.memoryRates.clear();
  }

  private rateRetry(key: string, limit: number, record: boolean): number | null {
    const now = Date.now();
    const cutoff = now - RATE_WINDOW_MS;
    const existing = this.memoryRates.get(key) ?? [];
    const fresh = existing.filter((stamp) => stamp > cutoff);
    if (fresh.length >= limit) {
      this.memoryRates.set(key, fresh);
      const oldest = fresh[0] ?? now;
      return Math.max(1, Math.ceil((oldest + RATE_WINDOW_MS - now) / 1000));
    }
    if (record) {
      fresh.push(now);
      if (!this.memoryRates.has(key) && this.memoryRates.size >= MAX_RATE_KEYS) {
        const first = this.memoryRates.keys().next().value;
        if (first !== undefined) this.memoryRates.delete(first);
      }
      this.memoryRates.set(key, fresh);
    }
    return null;
  }

  private enforceReadRate(actorId: string): void {
    const retry = this.rateRetry(`read:${actorId}`, READ_RATE_LIMIT, true);
    if (retry !== null) throw new FileRateLimitedError(retry);
  }

  private consumeAdmissionIp(ip: string): void {
    const retry = this.rateRetry(`admit:${ip}`, ADMISSION_IP_RATE_LIMIT, true);
    if (retry !== null) throw new FileRateLimitedError(retry);
  }

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly configService: ConfigService,
    private readonly audit: AuditService,
    private readonly events: SystemEventsService,
    private readonly refreshVerifier: RefreshSessionVerifier,
    private readonly docker: DockerService,
    private readonly admission: RconAdmissionService,
    @Optional() private readonly extensionsFence?: ExtensionsFenceService,
  ) {}

  private assertTargetIdle(tx: FenceTx, serverId: string): void {
    try {
      this.admission.assertTargetIdleInTx(tx, serverId);
    } catch (error) {
      if (error instanceof RconTargetBusyError) throw new FileBusyError();
      if (error instanceof RconStateUnavailableError) {
        throw new ServiceUnavailableException({
          error: 'FileOperationUnavailable',
          message: 'File operation unavailable',
        });
      }
      throw error;
    }
  }

  async onModuleInit(): Promise<void> {
    const rows = await this.db
      .select()
      .from(serverFileOperations)
      .where(
        inArray(serverFileOperations.state, [
          'ADMITTED',
          'STAGED',
          'PUBLISH_INTENT',
          'RUNNING',
          'AMBIGUOUS',
        ]),
      )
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
    let caps: HelperCapabilities | null = null;
    if (config.fsFilesHelperUrl !== null && token !== null) {
      const candidate = new HelperApi(config.fsFilesHelperUrl, token);
      const candidateCaps = await candidate.capabilities();
      if (candidateCaps !== null && candidateCaps.profile === 'files-v1') {
        helper = candidate;
        caps = candidateCaps;
      }
    }
    const [enrollment] = await this.db
      .select()
      .from(serverFileEnrollment)
      .where(eq(serverFileEnrollment.id, 'singleton'))
      .limit(1);
    for (const row of rows) {
      if (helper === null || caps === null) {
        await this.casTerminal(row, 'AMBIGUOUS', 'STARTUP_RECONCILE');
        continue;
      }
      const proof = row.capturedProof?.split(':') ?? [];
      const proofOk =
        caps.profile === 'files-v1' &&
        caps.epoch !== undefined &&
        proof[0] === 'files-v1' &&
        caps.epoch === proof[1] &&
        caps.workspace?.device !== undefined &&
        caps.workspace?.inode !== undefined &&
        caps.workspace.device === proof[2] &&
        caps.workspace.inode === proof[3] &&
        (enrollment === undefined ||
          enrollment.serverId !== row.serverId ||
          (enrollment.helperEpoch === null &&
            enrollment.workspaceDevice === null &&
            enrollment.workspaceInode === null) ||
          (caps.epoch === enrollment.helperEpoch &&
            caps.workspace?.device === enrollment.workspaceDevice &&
            caps.workspace?.inode === enrollment.workspaceInode)) &&
        caps.probes?.nodev === true;
      if (!proofOk) {
        await this.casTerminal(row, 'AMBIGUOUS', 'STARTUP_RECONCILE');
        continue;
      }
      const epoch = caps.epoch;
      const response = await helper.status(row.id, epoch);
      if (response === null || response.status >= 500) {
        await this.casTerminal(row, 'AMBIGUOUS', 'STARTUP_RECONCILE');
        continue;
      }
      if (response.status === 404) {
        if (row.state === 'ADMITTED') {
          await this.casTerminal(row, 'FAILED', 'STARTUP_ABORTED');
        } else {
          await this.casTerminal(row, 'AMBIGUOUS', 'STARTUP_RECONCILE');
        }
        continue;
      }
      const body = response.ok ? await readHelperJson(response) : null;
      if (body === null) {
        await this.casTerminal(row, 'AMBIGUOUS', 'STARTUP_RECONCILE');
        continue;
      }
      if (body.state === 'COMMITTED') {
        if (row.stageCount === null || row.stageDigest === null) {
          await this.casTerminal(row, 'AMBIGUOUS', 'STARTUP_RECONCILE');
          continue;
        }
        const expectedCount = row.stageCount;
        const etag = validateCommitReceipt(body, row.name, expectedCount);
        if (etag !== null && etag.slice(1, -1) === row.stageDigest) {
          await this.casTerminal(row, 'SUCCEEDED', 'STARTUP_RECONCILED', {
            stageDigest: row.stageDigest,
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
          if (row.state === 'ADMITTED') {
            await this.casTerminal(row, 'FAILED', 'STARTUP_ABORTED');
          } else {
            await this.casTerminal(row, 'AMBIGUOUS', 'STARTUP_RECONCILE');
          }
          continue;
        }
        const sealedBody = sealed.ok ? await readHelperJson(sealed) : null;
        if (sealedBody?.state === 'FAILED' || sealedBody?.state === 'SEALED') {
          if (row.state === 'ADMITTED') {
            await this.casTerminal(row, 'FAILED', 'STARTUP_ABORTED');
          } else {
            await this.casTerminal(row, 'AMBIGUOUS', 'STARTUP_RECONCILE');
          }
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
    const visible = await this.serverVisible(principal, serverId);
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
    const ifMatch = headers['if-match'];
    if (Array.isArray(ifMatch)) throw new FileValidationError();
    let kind: 'CREATE' | 'REPLACE';
    let expectedEtag: string | null = null;
    if (rawIfNoneMatch === '*' && ifMatch === undefined) {
      kind = 'CREATE';
    } else if (rawIfNoneMatch === undefined && ifMatch !== undefined) {
      if (!/^"v1\.[0-9a-f]{64}"$/u.test(ifMatch)) throw new FileValidationError();
      kind = 'REPLACE';
      expectedEtag = ifMatch;
    } else if (rawIfNoneMatch === undefined && ifMatch === undefined) {
      throw new FilePreconditionRequiredError();
    } else {
      throw new FileValidationError();
    }
    if (kind === 'REPLACE' && !readFilesystemConfig(this.configService).fileManagerEnabled) {
      throw new FileNotFoundError();
    }
    const encoding = headers['content-encoding'];
    if (encoding !== undefined && encoding !== '') throw new FileUnsupportedMediaError();
    if (headers['content-type'] !== 'application/octet-stream') {
      throw new FileUnsupportedMediaError();
    }
    const length = Number(headers['content-length'] ?? 'NaN');
    if (!Number.isSafeInteger(length) || length < 0) throw new FileValidationError();
    if (length > MAX_FILE_BYTES) throw new FileTooLargeError();

    const replayRow = await this.findReplay(serverId, operatorId, key ?? '');
    if (replayRow !== undefined) {
      this.enforceReadRate(operatorId);
      return this.replayResponse(replayRow, name ?? '', serverId, kind, expectedEtag);
    }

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
    if (config.fsFilesHelperUrl === null || config.fsFilesHelperTokenFile === null) {
      throw new FileHelperUnavailableError();
    }
    let token: string;
    try {
      token = (await fs.readFile(config.fsFilesHelperTokenFile, 'utf8')).trimEnd();
    } catch {
      throw new FileHelperUnavailableError();
    }
    const helper = new HelperApi(config.fsFilesHelperUrl, token);
    const caps = await helper.capabilities();
    const proofOk =
      caps !== null &&
      caps.profile === 'files-v1' &&
      caps.epoch === (pilot.helperEpoch ?? '') &&
      caps.workspace?.device === (pilot.workspaceDevice ?? '') &&
      caps.workspace?.inode === (pilot.workspaceInode ?? '') &&
      caps.probes?.nodev === true;
    if (!proofOk) throw new FileHelperUnavailableError();
    const capacity = await helper.capacity();
    if (!capacityHasHeadroom(capacity)) throw new FileQuotaExceededError();
    const helperEpoch = caps.epoch;

    const admission = await this.db.transaction(async (tx) => {
      await setClaimLockBudget(tx);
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
        this.enforceReadRate(operatorId);
        if (
          raced.name !== name ||
          raced.kind !== kind ||
          raced.expectedAbsent !== (kind === 'CREATE') ||
          raced.expectedEtag !== expectedEtag ||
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
      await lockServerRowForUpdate(tx, serverId);
      this.assertTargetIdle(tx, serverId);
      const [current] = await tx.select().from(servers).where(eq(servers.id, serverId)).limit(1);
      if (current === undefined) throw new FileNotFoundError();
      if (current.status !== 'STOPPED' || !current.containerId) throw new FileBusyError();
      if (await hasActiveBackup(tx, serverId)) throw new FileBusyError();
      if (await hasActiveRestore(tx, serverId)) throw new FileBusyError();
      if (await hasActiveFileOperation(tx, serverId)) throw new FileBusyError();
      if (await hasExtensionEnrollment(tx, serverId)) throw new FileBusyError();
      if (await hasActiveExtensionOperation(tx, serverId)) throw new FileBusyError();
      if (
        (await hasAnyActiveBackup(tx)) ||
        (await hasAnyActiveRestore(tx)) ||
        (await hasAnyActiveFileOperation(tx))
      ) {
        throw new FileBusyError();
      }
      await this.enforceActorRateLimit(tx, operatorId);
      this.consumeAdmissionIp(req.ip ?? 'unknown');
      const now = new Date();
      const [row] = await tx
        .insert(serverFileOperations)
        .values({
          id: randomUUID(),
          serverId,
          actorId: operatorId,
          idempotencyKey: key ?? '',
          name: name ?? '',
          kind,
          expectedAbsent: kind === 'CREATE',
          expectedEtag,
          capturedServerId: serverId,
          capturedContainerId: current.containerId,
          capturedRunId: admissionCheck.runId,
          capturedWorkspace: enrollment.workspaceIdentity,
          capturedProof: `files-v1:${enrollment.helperEpoch ?? ''}:${enrollment.workspaceDevice ?? ''}:${enrollment.workspaceInode ?? ''}`,
          stageCount: length,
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
          metadata: { kind, epoch: enrollment.epoch },
        },
        tx,
      );
      await this.events.emit(
        {
          type: SYSTEM_EVENT_TYPES.serverFsFileCreated,
          targetType: AUDIT_TARGET_TYPES.serverFileOperation,
          targetId: row.id,
          actor: userActor(operatorId),
          payload: { kind, state: 'ADMITTED' },
        },
        tx,
      );
      return { replay: row, created: true };
    });

    if (!admission.created) {
      return this.replayResponse(admission.replay, name ?? '', serverId, kind, expectedEtag);
    }
    const operation = admission.replay;
    let preReserveSession: boolean;
    try {
      preReserveSession = await this.sessionStillValid(refreshToken, principal.id, refreshRowId);
    } catch (error) {
      if (error instanceof SessionCheckUnavailableError) {
        await this.failOperation(operation, 'SESSION_CHECK_UNAVAILABLE');
        throw new FileHelperUnavailableError();
      }
      throw error;
    }
    if (!preReserveSession) {
      await this.failOperation(operation, 'SESSION_REVOKED');
      throw new ConsoleSessionInvalidError();
    }
    const reserved = await helper.reserve(
      helperEpoch,
      operation.name,
      operation.id,
      kind,
      expectedEtag ?? undefined,
    );
    if (reserved.kind === 'refused') {
      await this.failOperation(operation, `HELPER_${reserved.code}`.slice(0, 64));
      throw new FileHelperUnavailableError();
    }
    if (reserved.kind === 'uncertain') {
      const resolved = await this.resolveUncertainReserve(helper, operation, helperEpoch);
      if (!resolved) throw new FileHelperUnavailableError();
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
    if (running.length !== 1) {
      await this.resolveUncertainReserve(helper, operation, helperEpoch);
      throw new FileHelperUnavailableError();
    }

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
      if (payloadResponse.kind === 'aborted' || payloadResponse.kind === 'refused') {
        const reason =
          payloadResponse.kind === 'refused'
            ? payloadResponse.code === 'EDQUOT' || payloadResponse.code === 'ENOSPC'
              ? 'QUOTA_EXCEEDED'
              : `HELPER_${payloadResponse.code}`
            : payloadResponse.reason;
        const confirmed = await this.sealAndRecord(
          helper,
          helperOperationId,
          helperEpoch,
          operation,
          reason.slice(0, 64),
        );
        if (!confirmed) throw new FileHelperUnavailableError();
        if (reason === 'PAYLOAD_TOO_LARGE') throw new FileTooLargeError();
        throw new FileHelperUnavailableError();
      }
      if (payloadResponse.kind === 'uncertain') {
        await this.ambiguousOperation(operation, 'HELPER_TRANSPORT');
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
      const preCommitReason = await this.revalidateBeforeCommit(config, helper, operation, {
        digest: payloadResponse.etag.slice(1, -1),
        count: length,
      });
      if (preCommitReason !== null) {
        const confirmed = await this.sealAndRecord(
          helper,
          helperOperationId,
          helperEpoch,
          operation,
          preCommitReason,
        );
        if (preCommitReason === 'FENCE_BUSY' || preCommitReason === 'OPERATION_STALE') {
          throw new FileBusyError();
        }
        if (!confirmed) throw new FileHelperUnavailableError();
        if (preCommitReason === 'CAPACITY_LOW') throw new FileQuotaExceededError();
        if (
          preCommitReason === 'TARGET_DRIFT' ||
          preCommitReason === 'HELPER_PROOF_MISMATCH' ||
          preCommitReason === 'ENROLLMENT_RETIRED'
        ) {
          throw new FileTargetDriftError();
        }
        if (preCommitReason === 'FENCE_BUSY' || preCommitReason === 'OPERATION_STALE') {
          throw new FileBusyError();
        }
        throw new FileHelperUnavailableError();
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
        if (body?.error === 'TARGET_STALE' || body?.error === 'TARGET_ABSENT') {
          await this.sealAndRecord(
            helper,
            helperOperationId,
            helperEpoch,
            operation,
            String(body.error),
          ).catch(() => false);
          await this.casTerminal(operation, 'FAILED', String(body.error));
          throw new FilePreconditionFailedError();
        }
      }
      if (receipt.status === 409 || receipt.status === 400 || receipt.status === 403) {
        const body = await readHelperJson(receipt);
        const code = String(body?.error ?? `HTTP_${String(receipt.status)}`).slice(0, 64);
        await this.sealAndRecord(
          helper,
          helperOperationId,
          helperEpoch,
          operation,
          `HELPER_${code}`,
        );
        throw new FileHelperUnavailableError();
      }
      if (!receipt.ok) {
        await this.ambiguousOperation(operation, `HELPER_HTTP_${String(receipt.status)}`);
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
      return this.replayResponse(
        succeeded ?? operation,
        operation.name,
        operation.serverId,
        kind,
        expectedEtag,
      );
    } catch (error) {
      if (error instanceof SessionCheckUnavailableError) {
        const confirmed = await this.sealAndRecord(
          helper,
          helperOperationId,
          helperEpoch,
          operation,
          'SESSION_CHECK_UNAVAILABLE',
        );
        if (!confirmed) throw new FileHelperUnavailableError();
        throw new FileHelperUnavailableError();
      }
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
        error instanceof FilePreconditionFailedError ||
        error instanceof FileExistsConflictError ||
        error instanceof ConsoleSessionInvalidError ||
        error instanceof FileTargetDriftError ||
        error instanceof FileQuotaExceededError ||
        error instanceof FileBusyError
      )
        throw error;
      await this.ambiguousOperation(operation, 'HELPER_TRANSPORT');
      throw new FileHelperUnavailableError();
    }
  }

  async deleteEntry(
    operatorId: string,
    serverId: string,
    headers: Record<string, string | string[] | undefined>,
    req: Request,
    refreshToken: string | undefined,
  ): Promise<CreatedOperation> {
    const context = await this.managerContext(operatorId, serverId);
    const refreshRowId = await this.verifySession(refreshToken, context.principal.id);
    const name = this.requireManagerName(headers);
    const key = this.requireHeader(headers, 'idempotency-key');
    if (!UUID.test(key ?? '')) throw new FileValidationError();
    const expected = headers['if-match'];
    if (typeof expected !== 'string' || !/^"v1\.[0-9a-f]{64}"$/u.test(expected)) {
      throw new FileValidationError();
    }
    if (
      headers['content-type'] !== undefined ||
      (headers['content-length'] !== undefined && headers['content-length'] !== '0') ||
      headers['content-encoding'] !== undefined ||
      headers['if-none-match'] !== undefined ||
      headers['transfer-encoding'] !== undefined
    ) {
      throw new FileValidationError();
    }
    const replay = await this.findReplay(serverId, operatorId, key ?? '');
    if (replay !== undefined)
      return this.replayResponse(replay, name, serverId, 'DELETE', expected);
    const [serverRow] = await this.db
      .select({ containerId: servers.containerId })
      .from(servers)
      .where(eq(servers.id, serverId))
      .limit(1);
    if (context.config.dataPathHost === null || serverRow?.containerId == null) {
      throw new FileTargetDriftError();
    }
    const mount = await this.docker.verifyStoppedDataMount(
      serverId,
      serverRow.containerId,
      context.config.dataPathHost,
    );
    if (!mount.ok) throw new FileTargetDriftError();
    const admission = await this.db.transaction(async (tx) => {
      await setClaimLockBudget(tx);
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
      if (raced !== undefined) return { replay: raced, created: false };
      await lockServerRowForUpdate(tx, serverId);
      this.assertTargetIdle(tx, serverId);
      const [current] = await tx.select().from(servers).where(eq(servers.id, serverId)).limit(1);
      if (current === undefined) throw new FileNotFoundError();
      if (current.status !== 'STOPPED' || !current.containerId) throw new FileBusyError();
      if (
        (await hasActiveBackup(tx, serverId)) ||
        (await hasActiveRestore(tx, serverId)) ||
        (await hasActiveFileOperation(tx, serverId)) ||
        (await hasExtensionEnrollment(tx, serverId)) ||
        (await hasActiveExtensionOperation(tx, serverId)) ||
        (await hasAnyActiveBackup(tx)) ||
        (await hasAnyActiveRestore(tx)) ||
        (await hasAnyActiveFileOperation(tx))
      ) {
        throw new FileBusyError();
      }
      await this.enforceActorRateLimit(tx, operatorId);
      this.consumeAdmissionIp(req.ip ?? 'unknown');
      const now = new Date();
      const [row] = await tx
        .insert(serverFileOperations)
        .values({
          id: randomUUID(),
          serverId,
          actorId: operatorId,
          idempotencyKey: key ?? '',
          name,
          kind: 'DELETE',
          expectedAbsent: false,
          expectedEtag: expected,
          capturedServerId: serverId,
          capturedContainerId: current.containerId,
          capturedRunId: mount.runId,
          capturedWorkspace: context.pilot.workspaceIdentity,
          capturedProof: `files-v1:${context.pilot.helperEpoch ?? ''}:${context.pilot.workspaceDevice ?? ''}:${context.pilot.workspaceInode ?? ''}`,
          stageCount: 0,
          epoch: context.pilot.epoch,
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
          metadata: { kind: 'DELETE', epoch: context.pilot.epoch },
        },
        tx,
      );
      return { replay: row, created: true };
    });
    if (!admission.created)
      return this.replayResponse(admission.replay, name, serverId, 'DELETE', expected);
    const operation = admission.replay;
    const sessionOk = await this.sessionStillValid(
      refreshToken,
      context.principal.id,
      refreshRowId,
    );
    if (!sessionOk) {
      await this.failOperation(operation, 'SESSION_REVOKED');
      throw new ConsoleSessionInvalidError();
    }
    const reserved = await context.helper.reserve(
      context.helperEpoch,
      operation.name,
      operation.id,
      'DELETE',
      expected,
    );
    if (reserved.kind === 'refused') {
      await this.failOperation(operation, 'HELPER_RESERVE_REFUSED');
      throw new FileHelperUnavailableError();
    }
    if (reserved.kind === 'uncertain') {
      await this.resolveUncertainReserve(context.helper, operation, context.helperEpoch);
      throw new FileHelperUnavailableError();
    }
    const receipt = await context.helper.commit(operation.id, context.helperEpoch);
    if (receipt === null) {
      await this.ambiguousOperation(operation, 'HELPER_TRANSPORT');
      throw new FileHelperUnavailableError();
    }
    if (receipt.status === 412) {
      const body = await readHelperJson(receipt);
      const reason = body?.error === 'TARGET_ABSENT' ? 'TARGET_ABSENT' : 'TARGET_STALE';
      await this.sealAndRecord(
        context.helper,
        operation.id,
        context.helperEpoch,
        operation,
        reason,
      ).catch(() => false);
      await this.casTerminal(operation, 'FAILED', reason);
      throw new FilePreconditionFailedError();
    }
    if (!receipt.ok) {
      await this.ambiguousOperation(operation, `HELPER_HTTP_${String(receipt.status)}`);
      throw new FileHelperUnavailableError();
    }
    const body = await readHelperJson(receipt);
    const parsedReceipt = validateDeleteReceipt(body, operation.name);
    if (parsedReceipt === null) {
      await this.ambiguousOperation(operation, 'HELPER_INVALID_RECEIPT');
      throw new FileHelperUnavailableError();
    }
    const persisted = await this.casTerminal(operation, 'SUCCEEDED', null, {
      stageDigest: parsedReceipt.evidenceDigest,
      stageCount: 0,
    });
    if (!persisted) {
      await this.ambiguousOperation(operation, 'CAS_LOST');
      throw new FileHelperUnavailableError();
    }
    const terminal = { ...operation, state: 'SUCCEEDED' } as OperationRow;
    return this.replayResponse(terminal, operation.name, serverId, 'DELETE', expected);
  }

  async streamContent(
    operatorId: string,
    serverId: string,
    headers: Record<string, string | string[] | undefined>,
    req: Request,
    res: {
      setHeader(name: string, value: string): unknown;
      status(code: number): unknown;
      write(chunk: Buffer): boolean | unknown;
      end(): unknown;
      destroy(): unknown;
      once?: (event: string, listener: () => void) => unknown;
    },
    refreshToken: string | undefined,
  ): Promise<void> {
    const ipRetry = this.rateRetry(`admit:${req.ip ?? 'unknown'}`, ADMISSION_IP_RATE_LIMIT, true);
    if (ipRetry !== null) throw new FileRateLimitedError(ipRetry);
    this.enforceReadRate(operatorId);
    const context = await this.managerContext(operatorId, serverId);
    const refreshRowId = await this.verifySession(refreshToken, context.principal.id);
    if (headers['range'] !== undefined || headers['if-range'] !== undefined) {
      throw new FileRangeNotSatisfiableError();
    }
    if (headers['content-encoding'] !== undefined) throw new FileUnsupportedMediaError();
    const name = this.requireManagerName(headers);
    const expected = this.optionalStrongIfMatch(headers);
    const target = await this.managerReadPreflight(context, serverId);
    let lastPollAt = Date.now();
    const opened = await context.helper.openContent(context.helperEpoch, name, expected);
    if (opened === null) throw new FileHelperUnavailableError();
    const helperResponse = opened.response;
    if (helperResponse.status === 416) {
      opened.abort();
      throw new FileRangeNotSatisfiableError();
    }
    if (helperResponse.status === 404) {
      opened.abort();
      throw new FileNotFoundError();
    }
    if (helperResponse.status === 412) {
      opened.abort();
      throw new FilePreconditionFailedError();
    }
    if (!helperResponse.ok || helperResponse.body === null) {
      opened.abort();
      throw new FileHelperUnavailableError();
    }
    const etag = helperResponse.headers.get('etag');
    const lengthHeader = helperResponse.headers.get('content-length');
    if (
      etag === null ||
      !/^"v1\.[0-9a-f]{64}"$/u.test(etag) ||
      lengthHeader === null ||
      !/^[0-9]{1,8}$/u.test(lengthHeader) ||
      Number(lengthHeader) > MAX_FILE_BYTES
    ) {
      opened.abort();
      throw new FileHelperUnavailableError();
    }
    const expectedBytes = Number(lengthHeader);
    await this.audit.record({
      actor: userActor(operatorId),
      action: AUDIT_ACTIONS.serverFsFileDownload,
      targetType: AUDIT_TARGET_TYPES.server,
      targetId: serverId,
      metadata: { serverId, kind: 'DOWNLOAD_START', bytes: expectedBytes },
    });
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', 'attachment; filename="minepanel-file"');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Vary', 'Origin, X-MinePanel-File-Name');
    res.setHeader('ETag', etag);
    res.setHeader('Content-Length', lengthHeader);
    res.status(200);
    const reader = helperResponse.body.getReader();
    let written = 0;
    const totalDeadline = Date.now() + 300_000;
    const poll = async (): Promise<boolean> => {
      if (Date.now() > totalDeadline) return false;
      const valid = await this.sessionStillValid(refreshToken, context.principal.id, refreshRowId);
      if (!valid) return false;
      try {
        const current = await this.managerReadPreflight(context, serverId);
        return current.containerId === target.containerId && current.runId === target.runId;
      } catch {
        return false;
      }
    };
    let pendingRead: Promise<ReadableStreamReadResult<Uint8Array>> | null = reader.read();
    try {
      while (pendingRead !== null) {
        const remaining = totalDeadline - Date.now();
        if (remaining <= 0) {
          opened.abort();
          await reader.cancel().catch(() => undefined);
          await pendingRead.catch(() => undefined);
          res.destroy();
          return;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const raced = await Promise.race([
          pendingRead.then((chunk) => ({ kind: 'chunk' as const, chunk })),
          new Promise<{ kind: 'timeout' }>((resolve) => {
            timer = setTimeout(() => resolve({ kind: 'timeout' }), Math.min(4500, remaining));
          }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
        if (raced.kind === 'timeout') {
          if (!(await poll())) {
            opened.abort();
            await reader.cancel().catch(() => undefined);
            await pendingRead.catch(() => undefined);
            res.destroy();
            return;
          }
          lastPollAt = Date.now();
          continue;
        }
        const chunk = raced.chunk;
        pendingRead = null;
        if (chunk.done) break;
        if (Date.now() - lastPollAt >= this.streamPollMs) {
          if (!(await poll())) {
            opened.abort();
            await reader.cancel().catch(() => undefined);
            res.destroy();
            return;
          }
          lastPollAt = Date.now();
        }
        written += chunk.value.length;
        if (written > expectedBytes || written > MAX_FILE_BYTES || Date.now() > totalDeadline) {
          opened.abort();
          await reader.cancel().catch(() => undefined);
          res.destroy();
          return;
        }
        const ok = res.write(Buffer.from(chunk.value));
        if (ok === false && typeof res.once === 'function') {
          let drainTimer: ReturnType<typeof setTimeout> | undefined;
          const drained = await new Promise<boolean>((resolve) => {
            drainTimer = setTimeout(() => resolve(false), 4500);
            res.once?.('drain', () => resolve(true));
          });
          if (drainTimer !== undefined) clearTimeout(drainTimer);
          if (!drained) {
            opened.abort();
            await reader.cancel().catch(() => undefined);
            res.destroy();
            return;
          }
        }
        pendingRead = reader.read();
      }
      if (written !== expectedBytes) {
        opened.abort();
        res.destroy();
        return;
      }
      res.end();
    } catch {
      opened.abort();
      await reader.cancel().catch(() => undefined);
      res.destroy();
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
    this.enforceReadRate(operatorId);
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
    if (
      row.kind !== 'DELETE' &&
      row.state === 'SUCCEEDED' &&
      row.stageDigest &&
      row.stageCount !== null
    ) {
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

  private replayResponse(
    row: OperationRow,
    name: string,
    serverId: string,
    kind: 'CREATE' | 'REPLACE' | 'DELETE' = 'CREATE',
    expectedEtag: string | null = null,
  ): CreatedOperation {
    if (
      row.name !== name ||
      row.kind !== kind ||
      row.expectedAbsent !== (kind === 'CREATE') ||
      row.expectedEtag !== expectedEtag ||
      row.capturedServerId !== serverId
    ) {
      throw new FileIdempotencyConflictError();
    }
    const base = { operationId: row.id, kind: row.kind, status: row.state };
    if (
      row.kind !== 'DELETE' &&
      row.state === 'SUCCEEDED' &&
      row.stageDigest &&
      row.stageCount !== null
    ) {
      return {
        ...base,
        entry: { name: row.name, sizeBytes: row.stageCount, etag: `"${row.stageDigest}"` },
      };
    }
    return base;
  }

  private async enforceActorRateLimit(
    tx: Parameters<Parameters<DrizzleDB['transaction']>[0]>[0],
    actorId: string,
  ): Promise<void> {
    const now = Date.now();
    const minuteCutoff = new Date(now - 60_000);
    const recent = await tx
      .select({ createdAt: serverFileOperations.createdAt })
      .from(serverFileOperations)
      .where(
        and(
          eq(serverFileOperations.actorId, actorId),
          gte(serverFileOperations.createdAt, minuteCutoff),
        ),
      )
      .orderBy(serverFileOperations.createdAt)
      .limit(4);
    if (recent.length >= 4 && recent[0] !== undefined) {
      const retry = Math.max(1, Math.ceil((recent[0].createdAt.getTime() + 60_000 - now) / 1000));
      throw new FileRateLimitedError(retry);
    }
    const dayCutoff = new Date(now - 86_400_000);
    const daily = await tx
      .select({ createdAt: serverFileOperations.createdAt })
      .from(serverFileOperations)
      .where(
        and(
          eq(serverFileOperations.actorId, actorId),
          gte(serverFileOperations.createdAt, dayCutoff),
        ),
      )
      .orderBy(serverFileOperations.createdAt)
      .limit(60);
    if (daily.length >= 60 && daily[0] !== undefined) {
      throw new FileRateLimitedError(
        rateLimitRetrySeconds(daily[0].createdAt.getTime(), 86_400_000, now),
      );
    }
  }

  private async revalidateBeforeCommit(
    config: FilesystemConfig,
    helper: HelperApi,
    operation: OperationRow,
    stage: { digest: string; count: number },
  ): Promise<string | null> {
    const cas = await this.db
      .update(serverFileOperations)
      .set({ state: 'RUNNING', stageDigest: stage.digest, stageCount: stage.count })
      .where(
        and(
          eq(serverFileOperations.id, operation.id),
          eq(serverFileOperations.state, 'RUNNING'),
          eq(serverFileOperations.generation, operation.generation),
        ),
      )
      .returning({ id: serverFileOperations.id });
    if (cas.length !== 1) return 'OPERATION_STALE';
    const [enrollment] = await this.db
      .select()
      .from(serverFileEnrollment)
      .where(
        and(
          eq(serverFileEnrollment.id, 'singleton'),
          eq(serverFileEnrollment.state, 'ACTIVE'),
          eq(serverFileEnrollment.serverId, operation.serverId),
        ),
      )
      .limit(1);
    const proof = operation.capturedProof?.split(':') ?? [];
    if (
      enrollment === undefined ||
      enrollment.workspaceIdentity !== operation.capturedWorkspace ||
      enrollment.epoch !== operation.epoch ||
      enrollment.helperEpoch === null ||
      enrollment.workspaceDevice === null ||
      enrollment.workspaceInode === null ||
      enrollment.helperEpoch !== proof[1] ||
      enrollment.workspaceDevice !== proof[2] ||
      enrollment.workspaceInode !== proof[3]
    ) {
      return 'ENROLLMENT_RETIRED';
    }
    const fenceReason = await this.commitFencesValid(operation);
    if (fenceReason !== null) return fenceReason;
    if (config.dataPathHost === null) return 'TARGET_DRIFT';
    const target = await this.docker.verifyStoppedDataMount(
      operation.serverId,
      operation.capturedContainerId ?? '',
      config.dataPathHost,
    );
    if (
      !target.ok ||
      operation.capturedRunId === null ||
      target.runId !== operation.capturedRunId
    ) {
      return 'TARGET_DRIFT';
    }
    const caps = await helper.capabilities();
    if (
      caps === null ||
      caps.profile !== 'files-v1' ||
      caps.epoch !== enrollment.helperEpoch ||
      caps.workspace?.device !== enrollment.workspaceDevice ||
      caps.workspace?.inode !== enrollment.workspaceInode ||
      caps.probes?.nodev !== true
    ) {
      return 'HELPER_PROOF_MISMATCH';
    }
    const capacity = await helper.capacity();
    if (!capacityPostStageOk(capacity)) return 'CAPACITY_LOW';
    return null;
  }

  private async commitFencesValid(operation: OperationRow): Promise<string | null> {
    return this.db.transaction(async (tx) => {
      await lockLifecycle(tx);
      await lockServerRowForUpdate(tx, operation.serverId);
      try {
        this.admission.assertTargetIdleInTx(tx, operation.serverId);
      } catch (error) {
        if (error instanceof RconTargetBusyError) return 'FENCE_BUSY';
        if (error instanceof RconStateUnavailableError) return 'TARGET_DRIFT';
        throw error;
      }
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
        return 'TARGET_DRIFT';
      }
      if ((await hasAnyActiveBackup(tx)) || (await hasAnyActiveRestore(tx))) {
        return 'FENCE_BUSY';
      }
      if (await hasActiveBackup(tx, operation.serverId)) return 'FENCE_BUSY';
      if (await hasActiveRestore(tx, operation.serverId)) return 'FENCE_BUSY';
      const [other] = await tx
        .select({ id: serverFileOperations.id })
        .from(serverFileOperations)
        .where(
          and(
            inArray(serverFileOperations.state, [...ACTIVE_FILE_OPERATION_STATES]),
            ne(serverFileOperations.id, operation.id),
          ),
        )
        .limit(1);
      return other === undefined ? null : 'FENCE_BUSY';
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
    let verified: { refreshRowId: string };
    try {
      verified = await this.refreshVerifier.verify(refreshToken, principalId);
    } catch (error) {
      if (error instanceof ConsoleStreamStateUnavailableError) {
        throw new SessionCheckUnavailableError();
      }
      return false;
    }
    if (verified.refreshRowId !== refreshRowId) return false;
    let principal: Principal | null;
    try {
      principal = await this.loadPrincipal(principalId);
    } catch {
      throw new SessionCheckUnavailableError();
    }
    return principal !== null && principal.role === 'ADMIN';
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

  private async resolveUncertainReserve(
    helper: HelperApi,
    operation: OperationRow,
    epoch: string,
  ): Promise<boolean> {
    const status = await helper.status(operation.id, epoch);
    if (status === null || status.status >= 500) {
      await this.ambiguousOperation(operation, 'HELPER_RESERVE_UNCERTAIN');
      return false;
    }
    if (status.status === 404) {
      await this.failOperation(operation, 'HELPER_UNAVAILABLE');
      return true;
    }
    if (status.ok) {
      const body = await readBoundedFetchJson(status);
      if (body === null || body.state === undefined) {
        await this.ambiguousOperation(operation, 'HELPER_RESERVE_UNCERTAIN');
        return false;
      }
    } else {
      const body = await readBoundedFetchJson(status);
      if (body === null) {
        await this.ambiguousOperation(operation, 'HELPER_RESERVE_UNCERTAIN');
        return false;
      }
    }
    const confirmed = await this.sealAndRecord(
      helper,
      operation.id,
      epoch,
      operation,
      'HELPER_RESERVE_FAILED',
    );
    if (!confirmed) return false;
    return true;
  }

  private async sealAndRecord(
    helper: HelperApi,
    helperOperationId: string,
    epoch: string,
    operation: OperationRow,
    reason: string,
  ): Promise<boolean> {
    const response = await helper.seal(helperOperationId, epoch);
    const view = response?.ok ? await readHelperJson(response) : null;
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
            inArray(serverFileOperations.state, [...ACTIVE_FILE_OPERATION_STATES]),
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
              ? operation.kind === 'REPLACE'
                ? AUDIT_ACTIONS.serverFsFileReplace
                : operation.kind === 'DELETE'
                  ? AUDIT_ACTIONS.serverFsFileTrash
                  : AUDIT_ACTIONS.serverFsFileCreate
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

export type ReserveOutcome =
  | { kind: 'ok'; operationId: string }
  | { kind: 'refused'; code: string }
  | { kind: 'uncertain' };

type BoundedJson = {
  error?: string;
  etag?: string;
  sizeBytes?: number;
  operationId?: string;
  state?: string;
  profile?: string;
  epoch?: string;
  workspace?: { device?: string; inode?: string };
  probes?: { nodev?: boolean };
  version?: number;
  quotaBytes?: number;
  usedBytes?: number;
  quotaInodes?: number;
  usedInodes?: number;
  activeFiles?: number;
  reserveBytes?: number;
  reserveInodes?: number;
};

async function readBoundedFetchJson(response: Response, limit = 4096): Promise<BoundedJson | null> {
  if (response.body === null) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.length;
      if (total > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(part.value);
    }
  } catch {
    return null;
  }
  try {
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    const parsed: unknown = JSON.parse(new TextDecoder().decode(merged));
    if (parsed === null || Array.isArray(parsed)) return null;
    // SAFETY: the decoded helper response is validated field-by-field by callers.
    return parsed as BoundedJson;
  } catch {
    return null;
  }
}

type PayloadOutcome =
  | { kind: 'staged'; etag: string }
  | { kind: 'refused'; code: string }
  | { kind: 'aborted'; reason: string }
  | { kind: 'uncertain' };

async function readBoundedResponse(
  response: http.IncomingMessage,
  limit: number,
  timeoutMs: number,
): Promise<BoundedJson | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const timer = setTimeout(() => {
      response.destroy();
      resolve(null);
    }, timeoutMs);
    response.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > limit) {
        clearTimeout(timer);
        response.destroy();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    response.on('end', () => {
      clearTimeout(timer);
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (parsed !== null && !Array.isArray(parsed)) {
          // SAFETY: bounded helper error body is parsed as the error-code shape.
          resolve(parsed as BoundedJson);
        } else {
          resolve(null);
        }
      } catch {
        resolve(null);
      }
    });
    response.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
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
  evidence?: { entry?: { name?: string; etag?: string }; digest?: string; disposition?: string };
};

const validateDeleteReceipt = (
  body: HelperBody | null,
  name: string,
): { evidenceDigest: string } | null => {
  if (body === null || body.state !== 'COMMITTED') return null;
  const entry = body.entry;
  const evidence = body.evidence;
  if (
    entry === undefined ||
    entry.name !== name ||
    typeof entry.sizeBytes !== 'number' ||
    !Number.isSafeInteger(entry.sizeBytes) ||
    entry.sizeBytes < 0 ||
    entry.sizeBytes > MAX_FILE_BYTES ||
    typeof entry.etag !== 'string' ||
    !/^"v1\.[0-9a-f]{64}"$/u.test(entry.etag)
  ) {
    return null;
  }
  if (
    evidence === undefined ||
    evidence.disposition !== 'trash' ||
    evidence.entry === undefined ||
    evidence.entry.name !== name ||
    evidence.entry.etag !== entry.etag ||
    typeof evidence.digest !== 'string' ||
    !/^[0-9a-f]{64}$/u.test(evidence.digest)
  ) {
    return null;
  }
  return { evidenceDigest: evidence.digest };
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
      const body = await readBoundedFetchJson(response);
      if (
        body === null ||
        body.profile === undefined ||
        body.epoch === undefined ||
        body.workspace === undefined ||
        !/^[0-9]{1,20}$/u.test(body.workspace.device ?? '') ||
        !/^[0-9]{1,20}$/u.test(body.workspace.inode ?? '') ||
        body.probes === undefined ||
        (body.probes.nodev !== true && body.probes.nodev !== false)
      ) {
        return null;
      }
      if (body.profile !== 'files-v1') return null;
      return {
        profile: body.profile,
        epoch: body.epoch,
        workspace: { device: body.workspace.device, inode: body.workspace.inode },
        probes: { nodev: body.probes.nodev },
      };
    } catch {
      return null;
    }
  }

  async reserve(
    epoch: string,
    name: string,
    operationId: string,
    kind: 'CREATE' | 'REPLACE' | 'DELETE' = 'CREATE',
    expectedEtag?: string,
  ): Promise<ReserveOutcome> {
    try {
      const response = await fetch(`${this.baseUrl}/v1/files/ops`, {
        method: 'POST',
        headers: { ...this.headers(epoch), 'content-type': 'application/json' },
        body: JSON.stringify({
          kind,
          name,
          expectedAbsent: kind === 'CREATE',
          ...(expectedEtag === undefined ? {} : { expectedEtag }),
          deadlineSeconds: 1800,
          operationId,
        }),
        signal: AbortSignal.timeout(5_000),
      });
      if (response.status === 200 || response.status === 201) {
        const body = await readBoundedFetchJson(response);
        if (body === null || body.operationId !== operationId) return { kind: 'uncertain' };
        return { kind: 'ok', operationId };
      }
      if (response.status >= 400 && response.status < 500) {
        const body = await readBoundedFetchJson(response);
        const code =
          body?.error !== undefined && /^[A-Z0-9_]{1,64}$/u.test(body.error)
            ? body.error
            : `HTTP_${response.status}`;
        return { kind: 'refused', code };
      }
      return { kind: 'uncertain' };
    } catch {
      return { kind: 'uncertain' };
    }
  }

  async payload(
    operationId: string,
    epoch: string,
    req: Request,
    length: number,
    checkSession?: () => Promise<void>,
  ): Promise<PayloadOutcome> {
    const url = new URL(`${this.baseUrl}/v1/files/ops/${operationId}/payload`);
    const transport = url.protocol === 'https:' ? https : http;
    const headers: HelperHeaders & { 'content-type': string; 'content-length': string } = {
      ...this.headers(epoch),
      'content-type': 'application/octet-stream',
      'content-length': String(length),
    };
    return new Promise<PayloadOutcome>((resolve, reject) => {
      let settled = false;
      let idleTimer: NodeJS.Timeout | null = null;
      let totalTimer: NodeJS.Timeout | null = null;
      let lastSessionCheck = Date.now();
      let bytes = 0;
      const finish = (outcome: PayloadOutcome): void => {
        if (settled) return;
        settled = true;
        if (idleTimer !== null) clearTimeout(idleTimer);
        if (totalTimer !== null) clearTimeout(totalTimer);
        resolve(outcome);
      };
      const outbound = transport.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port,
          path: `${url.pathname}${url.search}`,
          method: 'PUT',
          headers,
        },
        (response) => {
          void (async () => {
            const body = await readBoundedResponse(response, 4096, 5000);
            const status = response.statusCode ?? 0;
            if (status >= 200 && status < 300) {
              if (
                body?.state === 'STAGED' &&
                body.etag !== undefined &&
                /^"v1\.[0-9a-f]{64}"$/u.test(body.etag) &&
                body.sizeBytes === length
              ) {
                finish({ kind: 'staged', etag: body.etag });
              } else {
                finish({ kind: 'uncertain' });
              }
              return;
            }
            if (status >= 400 && status < 500) {
              const code =
                body?.error !== undefined && /^[A-Z0-9_]{1,64}$/u.test(body.error)
                  ? body.error
                  : `HTTP_${status}`;
              finish({ kind: 'refused', code });
              return;
            }
            finish({ kind: 'uncertain' });
          })();
        },
      );
      const abortLocal = (reason: string): void => {
        if (settled) return;
        outbound.destroy();
        finish({ kind: 'aborted', reason });
      };
      const resetIdle = (): void => {
        if (idleTimer !== null) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => abortLocal('UPLOAD_IDLE_TIMEOUT'), PAYLOAD_IDLE_MS);
      };
      totalTimer = setTimeout(() => abortLocal('UPLOAD_TOTAL_TIMEOUT'), PAYLOAD_TOTAL_MS);
      resetIdle();
      outbound.on('error', () => finish({ kind: 'uncertain' }));
      // SAFETY: Express IncomingMessage exposes complete as a boolean after the message ends.
      const source = req as Request & { complete?: boolean };
      source.on('aborted', () => abortLocal('CLIENT_ABORTED'));
      void (async () => {
        try {
          for await (const chunk of req) {
            resetIdle();
            if (checkSession !== undefined && Date.now() - lastSessionCheck >= 4500) {
              lastSessionCheck = Date.now();
              await checkSession();
            }
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            bytes += buffer.length;
            if (bytes > MAX_FILE_BYTES || bytes > length) {
              abortLocal('PAYLOAD_TOO_LARGE');
              return;
            }
            for (let offset = 0; offset < buffer.length; offset += 65536) {
              const slice = buffer.subarray(offset, offset + 65536);
              const ok = outbound.write(slice);
              if (!ok) {
                await new Promise<void>((resolveDrain) => {
                  const onDrain = (): void => {
                    outbound.off('close', onClose);
                    resolveDrain();
                  };
                  const onClose = (): void => {
                    outbound.off('drain', onDrain);
                    resolveDrain();
                  };
                  outbound.once('drain', onDrain);
                  outbound.once('close', onClose);
                });
              }
              if (settled) return;
            }
          }
          if (source.complete === false || bytes !== length) {
            abortLocal('CLIENT_ABORTED');
            return;
          }
          outbound.end();
        } catch (error) {
          if (
            error instanceof SessionRevokedError ||
            error instanceof SessionCheckUnavailableError
          ) {
            if (!settled) {
              settled = true;
              if (idleTimer !== null) clearTimeout(idleTimer);
              if (totalTimer !== null) clearTimeout(totalTimer);
              outbound.destroy();
              reject(error);
            }
            return;
          }
          abortLocal('CLIENT_ABORTED');
        }
      })().catch((error) => {
        if (error instanceof SessionRevokedError || error instanceof SessionCheckUnavailableError) {
          reject(error);
          return;
        }
        abortLocal('CLIENT_ABORTED');
      });
    });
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

  async entries(epoch: string): Promise<{
    version: number;
    epoch: string;
    items: { name: string; sizeBytes: number }[];
  } | null> {
    try {
      const response = await fetch(`${this.baseUrl}/v1/files/entries`, {
        headers: this.headers(epoch),
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) return null;
      const body = await readBoundedFetchJson(response);
      if (body === null) return null;
      const record = body as unknown as Record<string, unknown>;
      if (Object.keys(record).sort().join(',') !== 'epoch,items,version') return null;
      if (
        body.version !== 1 ||
        body.epoch !== epoch ||
        !Array.isArray(record['items'] as unknown[])
      )
        return null;
      const rawItems = record['items'] as unknown[];
      if (rawItems.length > 64) return null;
      const items: { name: string; sizeBytes: number }[] = [];
      for (const item of rawItems) {
        if (typeof item !== 'object' || item === null) return null;
        const entry = item as Record<string, unknown>;
        if (Object.keys(entry).sort().join(',') !== 'name,sizeBytes') return null;
        const name = entry['name'];
        const size = entry['sizeBytes'];
        if (typeof name !== 'string' || !validateFileName(name)) return null;
        if (
          typeof size !== 'number' ||
          !Number.isSafeInteger(size) ||
          size < 0 ||
          size > MAX_FILE_BYTES
        )
          return null;
        items.push({ name, sizeBytes: size });
      }
      return { version: 1, epoch, items };
    } catch {
      return null;
    }
  }

  async entryOutcome(
    epoch: string,
    name: string,
    ifMatch?: string,
  ): Promise<
    | {
        kind: 'ok';
        body: {
          version: number;
          epoch: string;
          entry: { name: string; sizeBytes: number; etag: string };
        };
      }
    | { kind: 'not_found' | 'stale' | 'invalid' }
  > {
    try {
      const extra: Record<string, string> = { 'x-minepanel-file-name': name };
      if (ifMatch !== undefined) extra['if-match'] = ifMatch;
      const response = await fetch(`${this.baseUrl}/v1/files/entry`, {
        headers: { ...this.headers(epoch), ...extra },
        signal: AbortSignal.timeout(5_000),
      });
      if (response.status === 404) return { kind: 'not_found' };
      if (response.status === 412) return { kind: 'stale' };
      if (!response.ok) return { kind: 'invalid' };
      const body = await readBoundedFetchJson(response);
      if (body === null) return { kind: 'invalid' };
      const record = body as unknown as Record<string, unknown>;
      if (Object.keys(record).sort().join(',') !== 'entry,epoch,version')
        return { kind: 'invalid' };
      const entry = (record['entry'] ?? null) as Record<string, unknown> | null;
      if (entry === null || Object.keys(entry).sort().join(',') !== 'etag,name,sizeBytes')
        return { kind: 'invalid' };
      if (
        body.version !== 1 ||
        body.epoch !== epoch ||
        entry['name'] !== name ||
        typeof entry['sizeBytes'] !== 'number' ||
        !Number.isSafeInteger(entry['sizeBytes']) ||
        entry['sizeBytes'] < 0 ||
        entry['sizeBytes'] > MAX_FILE_BYTES ||
        typeof entry['etag'] !== 'string' ||
        !/^"v1\.[0-9a-f]{64}"$/u.test(entry['etag'])
      ) {
        return { kind: 'invalid' };
      }
      return {
        kind: 'ok',
        body: {
          version: 1,
          epoch,
          entry: { name, sizeBytes: entry['sizeBytes'], etag: entry['etag'] },
        },
      };
    } catch {
      return { kind: 'invalid' };
    }
  }

  async openContent(
    epoch: string,
    name: string,
    ifMatch?: string,
  ): Promise<{ response: Response; abort: () => void } | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const extra: Record<string, string> = { 'x-minepanel-file-name': name };
      if (ifMatch !== undefined) extra['if-match'] = ifMatch;
      const response = await fetch(`${this.baseUrl}/v1/files/content`, {
        headers: { ...this.headers(epoch), ...extra },
        signal: controller.signal,
      });
      return { response, abort: () => controller.abort() };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async capacity(): Promise<HelperCapacity | null> {
    try {
      const response = await fetch(`${this.baseUrl}/v1/files/capacity`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) return null;
      const body = await readBoundedFetchJson(response);
      if (body === null) return null;
      return {
        version: body.version,
        quotaBytes: body.quotaBytes,
        usedBytes: body.usedBytes,
        quotaInodes: body.quotaInodes,
        usedInodes: body.usedInodes,
        activeFiles: body.activeFiles,
        reserveBytes: body.reserveBytes,
        reserveInodes: body.reserveInodes,
      };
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
