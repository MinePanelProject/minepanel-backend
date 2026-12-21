import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { HttpException, Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import {
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
  SYSTEM_EVENT_TYPES,
  userActor,
} from 'src/audit/audit-actions';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { serverBackups, serverRestores, servers, users } from 'src/db/schema';
import { DockerService, type RestoreContainerInspect } from 'src/docker/docker.service';
import { ServersService } from 'src/servers/servers.service';
import { SystemEventsService } from 'src/system-events/system-events.service';
import { z } from 'zod';
import {
  RestoreAuthorizationLostError,
  RestoreNotRollbackReadyError,
  RestoreOrientationUnknownError,
  RestoreRecoveryUnavailableError,
  RestoreStateUnavailableError,
  RestoreWorkerExitError,
} from './backup.errors';
import type { FilesystemConfig } from './filesystem-config';
import { isCanonicalUuidV4, readFilesystemConfig } from './filesystem-config';

const WORKER_MEMORY_BYTES = 512 * 1024 * 1024;
const WORKER_NANO_CPUS = 1_000_000_000;
const WORKER_PIDS = 64;
const AGENT_MEMORY_BYTES = 256 * 1024 * 1024;
const AGENT_NANO_CPUS = 500_000_000;
const AGENT_PIDS = 32;
const AGENT_TIMEOUT_MS = 14 * 60 * 1000;
const HOST_PROOF_MAX_AGE_MS = 15 * 60 * 1000;
const STARTUP_RECONCILE_LOCK_KEY = 7334;

export function restoreStageSlot(
  stagePathHost: string,
  serverId: string,
  restoreId: string,
): string {
  return `${stagePathHost}/${serverId}/${restoreId}`;
}

export function restoreWorkerStageBind(
  stagePathHost: string,
  serverId: string,
  restoreId: string,
): string {
  const slot = restoreStageSlot(stagePathHost, serverId, restoreId);
  return `${slot}:/restore-stage/${serverId}/${restoreId}:rw`;
}

export function restoreAgentStageBind(
  stagePathHost: string,
  serverId: string,
  restoreId: string,
): string {
  return `${restoreStageSlot(stagePathHost, serverId, restoreId)}:/stage:ro`;
}
const WORKER_TIMEOUT_MS = 31 * 60 * 1000;
const BOOT_TIMEOUT_MS = 10 * 60 * 1000;

export const sanitizeRestoreContainerLog = (detail: string): string =>
  detail
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, '<id>')
    .replace(/Bearer\s+[A-Za-z0-9._~-]+/giu, 'Bearer <redacted>')
    .replace(/(?:\/(?:[A-Za-z0-9._-]+)){2,}/gu, '<path>')
    .replace(/\b([A-Z][A-Z0-9_]{2,})=([^\s]+)/gu, '$1=<redacted>')
    .slice(-4000);

export const parseRestoreBind = (bind: string) => {
  const first = bind.indexOf(':');
  const last = bind.lastIndexOf(':');
  if (first <= 0 || last <= first) throw new RestoreStateUnavailableError();
  const source = bind.slice(0, first);
  const destination = bind.slice(first + 1, last);
  const mode = bind.slice(last + 1);
  if (destination.length === 0 || (mode !== 'ro' && mode !== 'rw')) {
    throw new RestoreStateUnavailableError();
  }
  return { source, destination, rw: mode === 'rw' };
};

type RestoreRow = typeof serverRestores.$inferSelect;
type Phase = RestoreRow['phase'];

type WorkerReceipt = {
  status?: string;
  files?: number;
  directories?: number;
  entries?: number;
  payloadBytes?: number;
};

type AgentReceipt = {
  version?: number;
  verb?: string;
  server_id?: string;
  restore_id?: string;
  status?: string;
  phase?: string;
  attempt?: number;
  live_device?: number;
  live_inode?: number;
  candidate_device?: number;
  candidate_inode?: number;
  live_sentinel?: string;
  candidate_sentinel?: string;
};

type HostProofRow = Pick<RestoreRow, 'id' | 'serverId' | 'attempts'>;
type HostProofConfig = Pick<FilesystemConfig, 'deploymentId' | 'bootId'>;

export function verifyHostBootProof(
  bytes: string,
  row: HostProofRow,
  config: HostProofConfig,
  startedAt: string,
  pid: number,
  nowMs: number = Date.now(),
): boolean {
  if (bytes.length > 16 * 1024 || config.deploymentId === null || config.bootId === null) {
    return false;
  }
  const parsed = z
    .object({
      version: z.literal(1),
      deployment_id: z.string().min(1),
      boot_id: z.string().min(1),
      restore_id: z.string().uuid(),
      server_id: z.string().uuid(),
      attempt: z.number().int().positive(),
      pid: z.number().int().positive(),
      started_at: z.string().min(1),
      pid_start_time: z.number().int().positive(),
      device: z.number().int().positive(),
      inode: z.number().int().positive(),
      sentinel: z.string().min(1),
      sentinel_inode: z.number().int().positive(),
      checked_at: z.string().regex(/^\d+$/u),
      receipt_sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    })
    .strict()
    .safeParse(JSON.parse(bytes));
  if (!parsed.success) return false;
  const proof = parsed.data;
  const digest = createHash('sha256')
    .update(JSON.stringify({ ...proof, receipt_sha256: '' }))
    .digest('hex');
  const checkedAt = Number(proof.checked_at);
  return (
    proof.restore_id === row.id &&
    proof.server_id === row.serverId &&
    proof.attempt === Math.max(1, row.attempts) &&
    proof.pid === pid &&
    sameStartTime(proof.started_at, startedAt) &&
    proof.sentinel === `.minepanel-restore-sentinel-${row.id}` &&
    proof.deployment_id === config.deploymentId &&
    proof.boot_id === config.bootId &&
    proof.receipt_sha256 === digest &&
    checkedAt * 1000 >= Date.parse(startedAt) &&
    checkedAt * 1000 <= nowMs + 60_000 &&
    nowMs - checkedAt * 1000 <= HOST_PROOF_MAX_AGE_MS
  );
}

export const sameStartTime = (expected: string, observed: string): boolean => {
  if (expected === observed) return true;
  const canonical = (value: string): string | null => {
    const match =
      /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/u.exec(value);
    if (match === null) return null;
    const base = Date.parse(`${match[1]}${match[3]}`);
    if (!Number.isFinite(base)) return null;
    return `${base}:${(match[2] ?? '').padEnd(9, '0')}`;
  };
  const left = canonical(expected);
  const right = canonical(observed);
  return left !== null && right !== null && left === right;
};

export const isFreshReadinessLine = (line: string, startedMs: number): boolean => {
  const match = /^(\S+)\s+(.*)$/u.exec(line.trim());
  if (match === null) return false;
  const timestamp = Date.parse(match[1]);
  return (
    Number.isFinite(timestamp) &&
    timestamp >= startedMs &&
    /^\[\d{2}:\d{2}:\d{2}\] \[Server thread\/INFO\]: Done \(\d+(?:\.\d+)?s\)! For help, type "help"$/u.test(
      match[2],
    )
  );
};

@Injectable()
export class RestoreExecutionService implements OnModuleInit {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly configService: ConfigService,
    private readonly dockerService: DockerService,
    private readonly serversService: ServersService,
    private readonly audit: AuditService,
    private readonly systemEvents: SystemEventsService,
  ) {}

  async onModuleInit(): Promise<void> {
    const config = readFilesystemConfig(this.configService);
    const rows = await this.db
      .select()
      .from(serverRestores)
      .where(inArray(serverRestores.status, ['PENDING', 'RUNNING']));
    for (const row of rows) {
      let to: 'FAILED' | 'NEEDS_ROLLBACK' | 'AMBIGUOUS';
      if (row.phase === 'ADMITTED' || row.phase === 'EXTRACTING' || row.phase === 'STAGED') {
        to = 'FAILED';
      } else if (row.phase === 'EXCHANGE_INTENT') {
        const outcome = await this.startupExchangeOutcome(row, config);
        if (outcome === null) continue;
        to = outcome;
      } else if (
        row.phase === 'SWAPPED' ||
        row.phase === 'START_INTENT' ||
        row.phase === 'VERIFYING'
      ) {
        to = 'NEEDS_ROLLBACK';
      } else {
        to = 'AMBIGUOUS';
      }
      await this.applyStartupAbort(row, to);
    }
  }

  private async startupExchangeOutcome(
    row: RestoreRow,
    config: FilesystemConfig,
  ): Promise<'FAILED' | 'NEEDS_ROLLBACK' | 'AMBIGUOUS' | null> {
    if (config.workerImage === null || config.restoreStagePathHost === null) return 'AMBIGUOUS';
    return this.db.transaction(async (tx) => {
      const [lock] = await tx.execute<{ locked: boolean }>(
        sql`SELECT pg_try_advisory_xact_lock(${STARTUP_RECONCILE_LOCK_KEY}) AS locked`,
      );
      if (lock?.locked !== true) return null;
      const [current] = await tx
        .select()
        .from(serverRestores)
        .where(eq(serverRestores.id, row.id))
        .limit(1);
      if (
        current === undefined ||
        current.phase !== row.phase ||
        current.attempts !== row.attempts ||
        (current.status !== 'PENDING' && current.status !== 'RUNNING')
      ) {
        return null;
      }
      try {
        const receipt = await this.runAgent(row, config, 'inspect');
        this.assertAgentReceipt(receipt, 'inspect', ['EXCHANGED', 'PREPARED'], row);
        if (receipt.status === 'EXCHANGED') return 'NEEDS_ROLLBACK';
        if (receipt.status === 'PREPARED') return 'FAILED';
        return 'AMBIGUOUS';
      } catch (error) {
        Logger.warn(
          `restore ${row.id} startup orientation unknown: ${error instanceof Error ? error.name : 'unknown'}`,
          'RestoreExecution',
        );
        return 'AMBIGUOUS';
      }
    });
  }

  private async applyStartupAbort(
    row: RestoreRow,
    to: 'FAILED' | 'NEEDS_ROLLBACK' | 'AMBIGUOUS',
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [locked] = await tx
        .select()
        .from(serverRestores)
        .where(eq(serverRestores.id, row.id))
        .for('update');
      if (
        locked === undefined ||
        (locked.status !== 'PENDING' && locked.status !== 'RUNNING') ||
        locked.phase !== row.phase ||
        locked.attempts !== row.attempts
      ) {
        return;
      }
      const [updated] = await tx
        .update(serverRestores)
        .set({
          status: to,
          phase: to,
          errorCode: 'RESTORE_ABORTED',
          updatedAt: sql`clock_timestamp()`,
          finishedAt: sql`clock_timestamp()`,
        })
        .where(
          and(
            eq(serverRestores.id, row.id),
            eq(serverRestores.phase, row.phase),
            eq(serverRestores.attempts, row.attempts),
            inArray(serverRestores.status, ['PENDING', 'RUNNING']),
          ),
        )
        .returning();
      if (updated === undefined) return;
      await this.systemEvents.emit(
        {
          type: SYSTEM_EVENT_TYPES.serverBackupRestoreStatusChanged,
          actor: userActor(locked.actorId),
          targetType: AUDIT_TARGET_TYPES.server,
          targetId: locked.serverId,
          payload: {
            restoreId: locked.id,
            backupId: locked.backupId,
            from: locked.phase,
            to,
            reason: 'STARTUP_ABORTED',
          },
        },
        tx,
      );
      await this.audit.record(
        {
          actor: userActor(locked.actorId),
          action: AUDIT_ACTIONS.serverBackupRestore,
          targetType: AUDIT_TARGET_TYPES.server,
          targetId: locked.serverId,
          outcome: to === 'NEEDS_ROLLBACK' ? 'SUCCESS' : 'FAILURE',
          metadata: { restoreId: locked.id, phase: locked.phase, status: to },
        },
        tx,
      );
      Logger.warn(
        `restore ${locked.id} aborted by restart at ${locked.phase} -> ${to}`,
        'RestoreExecution',
      );
    });
  }

  async dispatch(restoreId: string): Promise<void> {
    const config = readFilesystemConfig(this.configService);
    if (!config.enabled || !config.restoreEnabled || config.workerImage === null) return;
    try {
      await this.run(restoreId, config);
    } catch (error) {
      Logger.warn(
        `restore ${restoreId} execution stopped: ${this.errorCode(error)}`,
        'RestoreExecution',
      );
    }
  }

  async rollback(
    restoreId: string,
    actorId: string,
  ): Promise<{ restoreId: string; status: string }> {
    const row = await this.load(restoreId);
    if (row.status !== 'NEEDS_ROLLBACK' && row.status !== 'AMBIGUOUS') {
      throw new RestoreNotRollbackReadyError();
    }
    const config = readFilesystemConfig(this.configService);
    if (
      config.workerImage === null ||
      config.backupPathHost === null ||
      config.dataPathHost === null
    ) {
      throw new RestoreRecoveryUnavailableError();
    }
    if (row.capturedContainerId !== null) {
      const running = await this.dockerService.inspectContainer(row.capturedContainerId);
      if (running.running) {
        await this.serversService.stopRestoreOwned(row.serverId, row.id, Math.max(1, row.attempts));
      }
    }
    const rollbackReceipt = await this.runAgent(row, config, 'rollback');
    this.assertAgentReceipt(rollbackReceipt, 'rollback', ['ROLLED_BACK'], row);
    await this.updatePhase(
      row,
      row.phase,
      'ROLLED_BACK',
      'ROLLED_BACK',
      null,
      row.attempts,
      AUDIT_ACTIONS.serverBackupRestoreRollback,
      {
        restoreId: row.id,
        attempt: row.attempts,
        originalActorId: row.actorId,
        rollbackActorId: actorId,
        liveInode: rollbackReceipt.live_inode ?? 0,
        candidateInode: rollbackReceipt.candidate_inode ?? 0,
      },
    );
    return { restoreId: row.id, status: 'ROLLED_BACK' };
  }

  async approveStart(
    restoreId: string,
    actorId: string,
  ): Promise<{ restoreId: string; status: string }> {
    const row = await this.load(restoreId);
    if (row.phase !== 'SWAPPED' || row.status !== 'RUNNING') {
      throw new RestoreStateUnavailableError();
    }
    const config = readFilesystemConfig(this.configService);
    if (!config.enabled || !config.restoreEnabled || !this.executionProfileComplete(config)) {
      throw new RestoreStateUnavailableError();
    }
    const started = await this.updatePhase(row, 'SWAPPED', 'START_INTENT', 'RUNNING', null);
    try {
      await this.startAndFinish(started, config, actorId);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error('restore start failed');
      if (this.isAuthorizationLost(failure)) {
        try {
          const reverted = await this.updatePhase(
            started,
            'START_INTENT',
            'SWAPPED',
            'RUNNING',
            null,
            started.attempts,
          );
          return { restoreId: row.id, status: reverted.status };
        } catch {
          await this.classifyFailure(row.id, 'START_INTENT', config, failure);
          const current = await this.load(row.id);
          return { restoreId: row.id, status: current.status };
        }
      }
      await this.classifyFailure(row.id, 'START_INTENT', config, failure);
      throw failure;
    }
    const current = await this.load(row.id);
    return { restoreId: row.id, status: current.status };
  }

  private async run(restoreId: string, config: FilesystemConfig): Promise<void> {
    let row = await this.load(restoreId);
    if (row.phase !== 'ADMITTED' || row.status !== 'PENDING') return;
    let durablePhase: Phase = 'ADMITTED';
    const attempt = row.attempts + 1;
    try {
      if (!this.executionProfileComplete(config)) throw new RestoreStateUnavailableError();
      await this.assertExecutionAllowed(row.actorId, row.serverId);
      row = await this.updatePhase(row, 'ADMITTED', 'EXTRACTING', 'RUNNING', null, attempt);
      durablePhase = 'EXTRACTING';
      await this.assertExecutionAllowed(row.actorId, row.serverId);
      const workerReceipt = await this.runWorker(row, config);
      if (workerReceipt.status !== 'STAGED') throw new RestoreStateUnavailableError();
      row = await this.updatePhase(row, 'EXTRACTING', 'STAGED', 'RUNNING', null);
      durablePhase = 'STAGED';
      await this.assertExecutionAllowed(row.actorId, row.serverId);
      const prepared = await this.runAgent(row, config, 'prepare');
      this.assertAgentReceipt(prepared, 'prepare', ['PREPARED'], row);
      row = await this.updatePhase(row, 'STAGED', 'EXCHANGE_INTENT', 'RUNNING', null);
      durablePhase = 'EXCHANGE_INTENT';
      await this.assertExecutionAllowed(row.actorId, row.serverId);
      const exchanged = await this.runAgent(row, config, 'exchange');
      this.assertAgentReceipt(exchanged, 'exchange', ['SWAPPED', 'EXCHANGED'], row);
      row = await this.updatePhase(row, 'EXCHANGE_INTENT', 'SWAPPED', 'RUNNING', null);
      durablePhase = 'SWAPPED';
      await this.assertExecutionAllowed(row.actorId, row.serverId);
      row = await this.updatePhase(row, 'SWAPPED', 'START_INTENT', 'RUNNING', null);
      durablePhase = 'START_INTENT';
      await this.startAndFinish(row, config);
    } catch (error) {
      if (error instanceof RestoreAuthorizationLostError) {
        Logger.warn(
          `restore ${restoreId} authorization/flags changed at ${durablePhase}`,
          'RestoreExecution',
        );
        return;
      }
      Logger.warn(
        `restore ${restoreId} failed at ${durablePhase}: ${
          error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        }`,
        'RestoreExecution',
      );
      await this.classifyFailure(restoreId, durablePhase, config, error);
      throw error;
    }
  }

  private async startAndFinish(
    row: RestoreRow,
    config: FilesystemConfig,
    approveActorId?: string,
  ): Promise<void> {
    await this.serversService.startRestoreOwned(
      row.serverId,
      row.id,
      Math.max(1, row.attempts),
      approveActorId,
    );
    const authority = await this.waitForStartAuthority(row.capturedContainerId ?? '');
    const booted = await this.waitForBootProof(row.capturedContainerId ?? '', authority.startedAt);
    if (
      !booted ||
      !(await this.waitForHostBootProof(row, config, authority.startedAt, authority.pid))
    ) {
      throw new RestoreStateUnavailableError();
    }
    const inspected = await this.runAgent(row, config, 'inspect');
    try {
      this.assertAgentReceipt(inspected, 'inspect', ['EXCHANGED'], row);
    } catch {
      throw new RestoreOrientationUnknownError();
    }
    const verifying = await this.updatePhase(row, 'START_INTENT', 'VERIFYING', 'RUNNING', null);
    const proved = await this.updatePhase(verifying, 'VERIFYING', 'BOOT_PROVED', 'RUNNING', null);
    const cleaned = await this.runAgent(proved, config, 'cleanup-sentinel');
    this.assertAgentReceipt(cleaned, 'cleanup-sentinel', ['CLEANED'], proved);
    await this.updatePhase(proved, 'BOOT_PROVED', 'SUCCEEDED', 'SUCCEEDED', null);
  }

  private async waitForHostBootProof(
    row: RestoreRow,
    config: FilesystemConfig,
    startedAt: string,
    pid: number,
  ): Promise<boolean> {
    Logger.warn(
      `restore boot proof wait starting row=${row.id} startedAt=${startedAt} pid=${String(pid)}`,
      'RestoreExecution',
    );
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (await this.hasHostBootProof(row, config, startedAt, pid)) return true;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    Logger.warn(`restore boot proof wait timed out row=${row.id}`, 'RestoreExecution');
    return false;
  }

  private async hasHostBootProof(
    row: RestoreRow,
    config: FilesystemConfig,
    startedAt: string,
    pid: number,
  ): Promise<boolean> {
    if (config.hostProofDir === null || config.deploymentId === null || config.bootId === null) {
      Logger.warn(
        `restore boot proof config missing hostProofDir=${String(config.hostProofDir)} deploymentId=${String(config.deploymentId)} bootId=${String(config.bootId)}`,
        'RestoreExecution',
      );
      return false;
    }
    const name = `boot-${row.id}-${Math.max(1, row.attempts)}.json`;
    const proofPath = path.join(config.hostProofDir, name);
    Logger.warn(
      `restore boot proof reading dir=${config.hostProofDir} name=${name} path=${proofPath} expectedStartedAt=${startedAt} expectedPid=${String(pid)} attempts=${String(row.attempts)}`,
      'RestoreExecution',
    );
    try {
      const bytes = await fs.readFile(proofPath, 'utf8');
      const accepted = verifyHostBootProof(bytes, row, config, startedAt, pid);
      if (!accepted) {
        Logger.warn(
          `restore boot proof rejected path=${proofPath} bytes=${String(bytes.length)} expectedStartedAt=${startedAt} expectedPid=${String(pid)} attempts=${String(row.attempts)} deployment=${String(config.deploymentId)} boot=${String(config.bootId)} proof=${bytes.slice(0, 1200)}`,
          'RestoreExecution',
        );
      }
      return accepted;
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : '';
      const errno = error instanceof Error && 'errno' in error ? String(error.errno) : '';
      Logger.warn(
        `restore boot proof load failed dir=${config.hostProofDir} name=${name} path=${proofPath} code=${code} errno=${errno}: ${
          error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        }`,
        'RestoreExecution',
      );
      return false;
    }
  }

  private async runWorker(row: RestoreRow, config: FilesystemConfig): Promise<WorkerReceipt> {
    if (
      config.workerImage === null ||
      config.backupPathHost === null ||
      config.restoreStagePathHost === null
    ) {
      Logger.warn(
        `restore worker profile incomplete for ${row.id}: image=${String(config.workerImage)} backup=${String(config.backupPathHost)} stage=${String(config.restoreStagePathHost)}`,
        'RestoreExecution',
      );
      throw new RestoreStateUnavailableError();
    }
    const [backup] = await this.db
      .select()
      .from(serverBackups)
      .where(eq(serverBackups.id, row.backupId))
      .limit(1);
    if (
      backup === undefined ||
      backup.sourceBytes === null ||
      backup.largestFileBytes === null ||
      backup.entryCount === null
    ) {
      Logger.warn(
        `restore worker backup metadata incomplete for ${row.id}: ${JSON.stringify({
          present: backup !== undefined,
          sourceBytes: backup?.sourceBytes ?? null,
          largestFileBytes: backup?.largestFileBytes ?? null,
          entryCount: backup?.entryCount ?? null,
        })}`,
        'RestoreExecution',
      );
      throw new RestoreStateUnavailableError();
    }
    const pair = `${config.backupPathHost}/v1/${row.serverId}/${row.backupId}`;
    const labels = {
      'minepanel.ops': `restore:${row.id}`,
      'minepanel.restore-server': row.serverId,
      'minepanel.restore-attempt': String(row.attempts),
      'minepanel.restore-verb': 'extract',
    };
    let id: string;
    try {
      id = await this.dockerService.createRestoreContainer({
        name: `minepanel-restore-worker-${row.id}-${row.attempts}`,
        image: config.workerImage,
        cmd: ['extract', row.serverId, row.backupId, row.id],
        env: {
          FS_EXTRACT_BACKUP_ROOT: '/backups',
          FS_EXTRACT_STAGE_ROOT: '/restore-stage',
          FS_EXTRACT_ARCHIVE_SHA256: row.backupArchiveSha256,
          FS_EXTRACT_MANIFEST_SHA256: row.backupManifestSha256,
          FS_EXTRACT_ARCHIVE_BYTES: String(row.backupArchiveBytes),
          FS_EXTRACT_SOURCE_BYTES: String(backup.sourceBytes),
          FS_EXTRACT_LARGEST_FILE_BYTES: String(backup.largestFileBytes),
          FS_EXTRACT_ENTRIES: String(backup.entryCount),
          FS_EXTRACT_MINECRAFT_VERSION: backup.minecraftVersionAtClaim,
        },
        labels,
        binds: [
          `${pair}:/backups/v1/${row.serverId}/${row.backupId}:ro`,
          restoreWorkerStageBind(config.restoreStagePathHost, row.serverId, row.id),
        ],
        memoryBytes: WORKER_MEMORY_BYTES,
        nanoCpus: WORKER_NANO_CPUS,
        pidsLimit: WORKER_PIDS,
      });
    } catch (error) {
      Logger.warn(
        `restore worker create failed for ${row.id}: ${
          error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        }`,
        'RestoreExecution',
      );
      throw error;
    }
    try {
      await this.dockerService.startContainer(id);
      await this.waitAndVerify(
        id,
        labels,
        [
          `${pair}:/backups/v1/${row.serverId}/${row.backupId}:ro`,
          restoreWorkerStageBind(config.restoreStagePathHost, row.serverId, row.id),
        ],
        WORKER_TIMEOUT_MS,
        config.workerImage,
      );
      return await this.readContainerJson<WorkerReceipt>(id, 64 * 1024);
    } catch (error) {
      try {
        const inspect = await this.dockerService.inspectRestoreContainer(id);
        Logger.warn(
          `restore worker verify failed for ${row.id}: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)} expectedImage=${String(config.workerImage)} running=${inspect.running} image=${inspect.image} labels=${JSON.stringify(inspect.labels)} mounts=${JSON.stringify(inspect.mounts)} exit=${inspect.exitCode} pair=${pair} stage=${config.restoreStagePathHost} attempt=${row.attempts}`,
          'RestoreExecution',
        );
      } catch {}
      throw error;
    } finally {
      await this.removeEphemeral(id);
    }
  }

  private async removeEphemeral(id: string): Promise<void> {
    try {
      await this.dockerService.removeContainer(id, true);
    } catch (error) {
      Logger.warn(
        `restore container ${id} cleanup failed: ${this.errorCode(error)}`,
        'RestoreExecution',
      );
    }
  }

  private async runAgent(
    row: RestoreRow,
    config: FilesystemConfig,
    verb: 'prepare' | 'exchange' | 'inspect' | 'rollback' | 'cleanup-sentinel',
  ): Promise<AgentReceipt> {
    if (
      config.workerImage === null ||
      config.dataPathHost === null ||
      config.backupPathHost === null ||
      config.restoreStagePathHost === null
    ) {
      throw new RestoreStateUnavailableError();
    }
    const journal = `${config.backupPathHost}/.ops/v1/${row.serverId}`;
    const labels = {
      'minepanel.ops': `restore:${row.id}`,
      'minepanel.restore-server': row.serverId,
      'minepanel.restore-attempt': String(row.attempts),
      'minepanel.restore-verb': verb,
    };
    const id = await this.dockerService.createRestoreContainer({
      name: `minepanel-restore-agent-${row.id}-${row.attempts}-${verb}`,
      image: config.workerImage,
      cmd: ['restore-agent', verb, row.serverId, row.id, String(Math.max(1, row.attempts))],
      env: {
        FS_DATA_ROOT: '/data',
        FS_RESTORE_JOURNAL_ROOT: '/journal',
        FS_RESTORE_STAGE_ROOT: '/stage',
        FS_RESTORE_AGENT_DEADLINE_SECONDS: '1800',
      },
      labels,
      binds: [
        `${config.dataPathHost}:/data:rw`,
        `${journal}:/journal:rw`,
        restoreAgentStageBind(config.restoreStagePathHost, row.serverId, row.id),
      ],
      memoryBytes: AGENT_MEMORY_BYTES,
      nanoCpus: AGENT_NANO_CPUS,
      pidsLimit: AGENT_PIDS,
    });
    try {
      await this.dockerService.startContainer(id);
      await this.waitAndVerify(
        id,
        labels,
        [
          `${config.dataPathHost}:/data:rw`,
          `${journal}:/journal:rw`,
          restoreAgentStageBind(config.restoreStagePathHost, row.serverId, row.id),
        ],
        AGENT_TIMEOUT_MS,
        config.workerImage,
      );
      return await this.readContainerJson<AgentReceipt>(id, 16 * 1024);
    } finally {
      await this.removeEphemeral(id);
    }
  }

  private async waitAndVerify(
    id: string,
    labels: Readonly<Record<string, string>>,
    binds: readonly string[],
    timeoutMs: number,
    expectedImage?: string,
  ): Promise<void> {
    const wait = await this.dockerService.waitRestoreContainer(id, timeoutMs);
    const inspect = await this.dockerService.inspectRestoreContainer(id);
    this.verifyContainer(inspect, labels, binds, expectedImage);
    if (wait.exitCode !== 0) {
      let detail = '';
      try {
        detail = await this.dockerService.readRestoreContainerLogs(
          id,
          inspect.startedAt === '' ? new Date(0).toISOString() : inspect.startedAt,
          8 * 1024,
        );
      } catch {}
      const sanitized = sanitizeRestoreContainerLog(detail);
      Logger.error(
        `restore container ${id} exit=${wait.exitCode} detail=${sanitized}`,
        'RestoreExecution',
      );
      throw new RestoreWorkerExitError(wait.exitCode, sanitized);
    }
  }

  private verifyContainer(
    inspect: RestoreContainerInspect,
    labels: Readonly<Record<string, string>>,
    binds: readonly string[],
    expectedImage?: string,
  ): void {
    if (inspect.running) throw new RestoreStateUnavailableError();
    if (expectedImage !== undefined && inspect.image !== expectedImage) {
      throw new RestoreStateUnavailableError();
    }
    for (const [key, value] of Object.entries(labels)) {
      if (inspect.labels[key] !== value) throw new RestoreStateUnavailableError();
    }
    const expected = binds.map(parseRestoreBind);
    if (expected.length !== inspect.mounts.length) throw new RestoreStateUnavailableError();
    for (const mount of expected) {
      if (
        !inspect.mounts.some(
          (actual) =>
            actual.source === mount.source &&
            actual.destination === mount.destination &&
            actual.rw === mount.rw,
        )
      ) {
        throw new RestoreStateUnavailableError();
      }
    }
  }

  private async readContainerJson<T>(id: string, maxBytes: number): Promise<T> {
    const logs = await this.dockerService.readRestoreContainerLogs(
      id,
      new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      maxBytes,
    );
    const line = logs
      .split('\n')
      .map((value) => value.replace(/^\d{4}-\d\d-\d\dT\S+\s/u, '').trim())
      .filter((value) => value.startsWith('{'))
      .at(-1);
    if (line === undefined) throw new RestoreStateUnavailableError();
    try {
      // SAFETY: the bounded container log line was produced by our own helper/agent
      // JSON receipt writer; the caller's narrow receipt type is checked by the caller.
      return JSON.parse(line) as T;
    } catch {
      throw new RestoreStateUnavailableError();
    }
  }

  private async waitForStartAuthority(
    containerId: string,
  ): Promise<{ startedAt: string; pid: number }> {
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const inspect = await this.dockerService.inspectRestoreContainer(containerId);
      const startedMs = Date.parse(inspect.startedAt ?? '');
      if (
        Number.isFinite(startedMs) &&
        startedMs > 0 &&
        inspect.pid > 0 &&
        (inspect.running || inspect.status === 'restarting')
      ) {
        return { startedAt: inspect.startedAt, pid: inspect.pid };
      }
      if (!inspect.running && inspect.status !== 'created' && inspect.status !== 'restarting') {
        throw new RestoreStateUnavailableError();
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new RestoreStateUnavailableError();
  }

  private async waitForBootProof(containerId: string, startedAt: string): Promise<boolean> {
    Logger.warn(
      `restore readiness enter id=${containerId} startedAt=${startedAt}`,
      'RestoreExecution',
    );
    if (containerId === '' || startedAt === '') return false;
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    let cumulative = 0;
    const seen = new Set<string>();
    let attempt = 0;
    while (Date.now() < deadline) {
      attempt += 1;
      const inspect = await this.dockerService.inspectContainer(containerId);
      Logger.warn(
        `restore readiness attempt=${String(attempt)} id=${containerId} running=${String(inspect.running)} status=${inspect.status} expected=${startedAt} observed=${inspect.startedAt}`,
        'RestoreExecution',
      );
      if (!sameStartTime(startedAt, inspect.startedAt)) {
        Logger.warn(
          `restore readiness start-time mismatch id=${containerId} expected=${startedAt} observed=${inspect.startedAt}`,
          'RestoreExecution',
        );
        return false;
      }
      if (!inspect.running) {
        if (inspect.status === 'exited' || inspect.status === 'dead') return false;
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        continue;
      }
      const logs = await this.dockerService.readRestoreContainerLogs(
        containerId,
        startedAt,
        64 * 1024,
      );
      for (const line of logs.split('\n')) {
        if (seen.has(line)) continue;
        seen.add(line);
        cumulative += Buffer.byteLength(line, 'utf8');
      }
      if (cumulative > 1024 * 1024) return false;
      const startedMs = Date.parse(startedAt);
      const fresh = logs.split('\n').some((line) => isFreshReadinessLine(line, startedMs));
      Logger.warn(
        `restore readiness logs bytes=${String(Buffer.byteLength(logs, 'utf8'))} fresh=${String(fresh)} lines=${String(logs.split('\n').length)}`,
        'RestoreExecution',
      );
      if (!fresh && Math.floor((deadline - Date.now()) / 1000) % 10 === 0) {
        Logger.warn(
          `restore readiness waiting id=${containerId} startedAt=${startedAt} bytes=${String(Buffer.byteLength(logs, 'utf8'))}`,
          'RestoreExecution',
        );
      }
      if (fresh) {
        const after = await this.dockerService.inspectContainer(containerId);
        return after.running && sameStartTime(startedAt, after.startedAt);
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    return false;
  }

  private isAuthorizationLost(error: Error): boolean {
    if (error instanceof RestoreAuthorizationLostError) return true;
    if (!(error instanceof HttpException)) return false;
    const response = z.object({ error: z.string() }).safeParse(error.getResponse());
    return response.success && response.data.error === 'RestoreAuthorizationLost';
  }

  private executionProfileComplete(config: FilesystemConfig): boolean {
    return (
      config.workerImage !== null &&
      config.backupPathHost !== null &&
      config.restoreStagePathHost !== null &&
      config.dataPathHost !== null &&
      config.hostProofDir !== null &&
      config.deploymentId !== null &&
      config.bootId !== null
    );
  }

  private async assertExecutionAllowed(userId: string, serverId: string): Promise<void> {
    const config = readFilesystemConfig(this.configService);
    if (!config.enabled || !config.restoreEnabled) {
      throw new RestoreAuthorizationLostError();
    }
    const [row] = await this.db
      .select({
        role: users.role,
        status: users.status,
        mustChangePassword: users.mustChangePassword,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (
      row === undefined ||
      row.role !== 'ADMIN' ||
      row.status !== 'ACTIVE' ||
      row.mustChangePassword
    ) {
      throw new RestoreAuthorizationLostError();
    }
    const [target] = await this.db
      .select({ status: servers.status })
      .from(servers)
      .where(eq(servers.id, serverId))
      .limit(1);
    if (target === undefined || target.status !== 'STOPPED') {
      throw new RestoreAuthorizationLostError();
    }
  }

  private assertAgentReceipt(
    receipt: AgentReceipt,
    verb: string,
    statuses: readonly string[],
    row: RestoreRow,
  ): void {
    if (
      receipt.version !== 1 ||
      receipt.verb !== verb ||
      receipt.server_id !== row.serverId ||
      receipt.restore_id !== row.id ||
      receipt.attempt !== Math.max(1, row.attempts) ||
      receipt.status === undefined ||
      !statuses.includes(receipt.status) ||
      receipt.live_inode === undefined ||
      receipt.candidate_inode === undefined ||
      receipt.live_inode <= 0 ||
      receipt.candidate_inode <= 0 ||
      receipt.live_sentinel === undefined ||
      receipt.candidate_sentinel === undefined ||
      !receipt.live_sentinel.startsWith('.minepanel-restore-sentinel-') ||
      !receipt.candidate_sentinel.startsWith('.minepanel-restore-sentinel-')
    ) {
      throw new RestoreStateUnavailableError();
    }
  }

  private async classifyFailure(
    restoreId: string,
    phase: Phase,
    config: FilesystemConfig,
    error: Error,
  ): Promise<void> {
    const row = await this.load(restoreId);
    if (row.status === 'FAILED' || row.status === 'SUCCEEDED' || row.status === 'ROLLED_BACK')
      return;
    const code = this.errorCode(error);
    if (error instanceof RestoreOrientationUnknownError) {
      await this.updatePhase(row, row.phase, 'AMBIGUOUS', 'AMBIGUOUS', code);
      return;
    }
    if (phase === 'SWAPPED' || phase === 'START_INTENT' || phase === 'VERIFYING') {
      await this.updatePhase(row, row.phase, 'NEEDS_ROLLBACK', 'NEEDS_ROLLBACK', code);
      return;
    }
    if (phase === 'EXCHANGE_INTENT') {
      try {
        const inspected = await this.runAgent(row, config, 'inspect');
        this.assertAgentReceipt(inspected, 'inspect', ['EXCHANGED', 'PREPARED'], row);
        if (inspected.status === 'EXCHANGED') {
          await this.updatePhase(row, row.phase, 'NEEDS_ROLLBACK', 'NEEDS_ROLLBACK', code);
        } else {
          await this.updatePhase(row, row.phase, 'FAILED', 'FAILED', code);
        }
      } catch {
        await this.updatePhase(row, row.phase, 'AMBIGUOUS', 'AMBIGUOUS', code);
      }
      return;
    }
    if (phase === 'BOOT_PROVED') {
      await this.updatePhase(row, row.phase, 'BOOT_PROVED', 'RUNNING', code);
      return;
    }
    await this.updatePhase(row, row.phase, 'FAILED', 'FAILED', code);
  }

  private async updatePhase(
    row: RestoreRow,
    from: Phase,
    to: Phase,
    status: RestoreRow['status'],
    error: string | null,
    attempt = row.attempts,
    auditAction: string = AUDIT_ACTIONS.serverBackupRestore,
    auditMetadata?: Record<string, string | number | boolean | null>,
  ): Promise<RestoreRow> {
    return this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(serverRestores)
        .set(
          (() => {
            const values: Partial<typeof serverRestores.$inferInsert> = {
              phase: to,
              status,
              attempts: attempt,
              errorCode: error,
              updatedAt: new Date(),
            };
            if (to === 'SUCCEEDED' || to === 'ROLLED_BACK' || to === 'FAILED') {
              values.finishedAt = new Date();
            }
            return values;
          })(),
        )
        .where(
          and(
            eq(serverRestores.id, row.id),
            eq(serverRestores.phase, from),
            eq(serverRestores.attempts, row.attempts),
          ),
        )
        .returning();
      if (updated === undefined) throw new RestoreStateUnavailableError();
      await this.systemEvents.emit(
        {
          type: SYSTEM_EVENT_TYPES.serverBackupRestoreStatusChanged,
          actor: userActor(row.actorId),
          targetType: AUDIT_TARGET_TYPES.server,
          targetId: row.serverId,
          payload: { restoreId: row.id, backupId: row.backupId, from, to },
        },
        tx,
      );
      if (to === 'SUCCEEDED' || to === 'ROLLED_BACK' || to === 'FAILED') {
        await this.audit.record(
          {
            actor: userActor(row.actorId),
            action: auditAction,
            targetType: AUDIT_TARGET_TYPES.server,
            targetId: row.serverId,
            outcome: to === 'FAILED' ? 'FAILURE' : 'SUCCESS',
            metadata: auditMetadata ?? { restoreId: row.id, status, attempt },
          },
          tx,
        );
      }
      return updated;
    });
  }

  private async load(restoreId: string): Promise<RestoreRow> {
    if (!isCanonicalUuidV4(restoreId)) throw new RestoreStateUnavailableError();
    const [row] = await this.db
      .select()
      .from(serverRestores)
      .where(eq(serverRestores.id, restoreId))
      .limit(1);
    if (row === undefined) throw new RestoreStateUnavailableError();
    return row;
  }

  private errorCode(error: Error): string {
    if (error instanceof Error && error.name.length > 0 && error.name !== 'Error') {
      return error.name.slice(0, 64);
    }
    return 'RESTORE_EXECUTION_FAILED';
  }
}
