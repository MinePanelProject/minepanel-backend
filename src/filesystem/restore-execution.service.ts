import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import {
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
  SYSTEM_EVENT_TYPES,
  userActor,
} from 'src/audit/audit-actions';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { serverBackups, serverRestores } from 'src/db/schema';
import { DockerService, type RestoreContainerInspect } from 'src/docker/docker.service';
import { ServersService } from 'src/servers/servers.service';
import { SystemEventsService } from 'src/system-events/system-events.service';
import { z } from 'zod';
import {
  RestoreNotRollbackReadyError,
  RestoreRecoveryUnavailableError,
  RestoreStateUnavailableError,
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
const WORKER_TIMEOUT_MS = 31 * 60 * 1000;
const BOOT_TIMEOUT_MS = 10 * 60 * 1000;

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

@Injectable()
export class RestoreExecutionService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly configService: ConfigService,
    private readonly dockerService: DockerService,
    private readonly serversService: ServersService,
    private readonly audit: AuditService,
    private readonly systemEvents: SystemEventsService,
  ) {}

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
    await this.updatePhase(row, row.phase, 'EXCHANGE_INTENT', 'RUNNING', null);
    await this.runAgent(row, config, 'rollback');
    await this.updatePhase(row, 'EXCHANGE_INTENT', 'ROLLED_BACK', 'ROLLED_BACK', null);
    await this.audit.record({
      actor: userActor(actorId),
      action: AUDIT_ACTIONS.serverBackupRestoreRollback,
      targetType: AUDIT_TARGET_TYPES.server,
      targetId: row.serverId,
      outcome: 'SUCCESS',
      metadata: { restoreId: row.id, attempt: row.attempts },
    });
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
    if (!config.enabled || !config.restoreEnabled) throw new RestoreStateUnavailableError();
    const started = await this.updatePhase(row, 'SWAPPED', 'START_INTENT', 'RUNNING', null);
    await this.audit.record({
      actor: userActor(actorId),
      action: AUDIT_ACTIONS.serverBackupRestoreApproveStart,
      targetType: AUDIT_TARGET_TYPES.server,
      targetId: row.serverId,
      outcome: 'SUCCESS',
      metadata: { restoreId: row.id, attempt: row.attempts },
    });
    await this.startAndFinish(started, config);
    return { restoreId: row.id, status: 'RUNNING' };
  }

  private async run(restoreId: string, config: FilesystemConfig): Promise<void> {
    let row = await this.load(restoreId);
    if (row.phase !== 'ADMITTED' || row.status !== 'PENDING') return;
    const attempt = row.attempts + 1;
    row = await this.updatePhase(row, 'ADMITTED', 'EXTRACTING', 'RUNNING', null, attempt);
    const workerId = await this.runWorker(row, config);
    const workerReceipt = await this.readContainerJson<WorkerReceipt>(workerId, 64 * 1024);
    await this.dockerService.removeContainer(workerId);
    if (workerReceipt.status !== 'STAGED') throw new RestoreStateUnavailableError();
    row = await this.updatePhase(row, 'EXTRACTING', 'STAGED', 'RUNNING', null);
    try {
      await this.runAgent(row, config, 'prepare');
      row = await this.updatePhase(row, 'STAGED', 'EXCHANGE_INTENT', 'RUNNING', null);
      await this.runAgent(row, config, 'exchange');
      row = await this.updatePhase(row, 'EXCHANGE_INTENT', 'SWAPPED', 'RUNNING', null);
      row = await this.updatePhase(row, 'SWAPPED', 'START_INTENT', 'RUNNING', null);
      await this.startAndFinish(row, config);
    } catch (error) {
      await this.markFailure(
        restoreId,
        error instanceof Error ? error : new Error('RESTORE_EXECUTION_FAILED'),
      );
      throw error;
    }
  }

  private async startAndFinish(row: RestoreRow, config: FilesystemConfig): Promise<void> {
    await this.serversService.startRestoreOwned(row.serverId, row.id, Math.max(1, row.attempts));
    const started = await this.dockerService.inspectContainer(row.capturedContainerId ?? '');
    const booted = await this.waitForBootProof(row.capturedContainerId ?? '', started.startedAt);
    if (!booted || !(await this.waitForHostBootProof(row, config, started.startedAt))) {
      throw new RestoreStateUnavailableError();
    }
    const verifying = await this.updatePhase(row, 'START_INTENT', 'VERIFYING', 'RUNNING', null);
    const proved = await this.updatePhase(verifying, 'VERIFYING', 'BOOT_PROVED', 'RUNNING', null);
    await this.runAgent(proved, config, 'cleanup-sentinel');
    await this.updatePhase(proved, 'BOOT_PROVED', 'SUCCEEDED', 'SUCCEEDED', null);
  }

  private async waitForHostBootProof(
    row: RestoreRow,
    config: FilesystemConfig,
    startedAt: string,
  ): Promise<boolean> {
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (await this.hasHostBootProof(row, config, startedAt)) return true;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    return false;
  }

  private async hasHostBootProof(
    row: RestoreRow,
    config: FilesystemConfig,
    startedAt: string,
  ): Promise<boolean> {
    if (config.hostProofDir === null) return false;
    const name = `boot-${row.id}-${Math.max(1, row.attempts)}.json`;
    try {
      const bytes = await fs.readFile(path.join(config.hostProofDir, name), 'utf8');
      if (bytes.length > 16 * 1024) return false;
      const parsed = z
        .object({
          version: z.literal(1),
          restore_id: z.string().uuid(),
          attempt: z.number().int().positive(),
          sentinel: z.string().startsWith('.minepanel-restore-sentinel-'),
          started_at: z.string().min(1),
        })
        .passthrough()
        .safeParse(JSON.parse(bytes));
      return (
        parsed.success &&
        parsed.data.restore_id === row.id &&
        parsed.data.attempt === Math.max(1, row.attempts) &&
        parsed.data.started_at === startedAt
      );
    } catch {
      return false;
    }
  }

  private async runWorker(row: RestoreRow, config: FilesystemConfig): Promise<string> {
    if (
      config.workerImage === null ||
      config.backupPathHost === null ||
      config.restoreStagePathHost === null
    ) {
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
      throw new RestoreStateUnavailableError();
    }
    const pair = `${config.backupPathHost}/v1/${row.serverId}/${row.backupId}`;
    const stage = `${config.restoreStagePathHost}/${row.serverId}/${row.id}`;
    const labels = {
      'minepanel.ops': `restore:${row.id}`,
      'minepanel.restore-server': row.serverId,
      'minepanel.restore-attempt': String(row.attempts),
      'minepanel.restore-verb': 'extract',
    };
    const id = await this.dockerService.createRestoreContainer({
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
        `${stage}:/restore-stage/${row.serverId}/${row.id}:rw`,
      ],
      memoryBytes: WORKER_MEMORY_BYTES,
      nanoCpus: WORKER_NANO_CPUS,
      pidsLimit: WORKER_PIDS,
    });
    await this.dockerService.startContainer(id);
    await this.waitAndVerify(
      id,
      labels,
      [
        `${pair}:/backups/v1/${row.serverId}/${row.backupId}:ro`,
        `${stage}:/restore-stage/${row.serverId}/${row.id}:rw`,
      ],
      WORKER_TIMEOUT_MS,
    );
    return id;
  }

  private async runAgent(
    row: RestoreRow,
    config: FilesystemConfig,
    verb: 'prepare' | 'exchange' | 'rollback' | 'cleanup-sentinel',
  ): Promise<AgentReceipt> {
    if (
      config.workerImage === null ||
      config.dataPathHost === null ||
      config.backupPathHost === null ||
      config.restoreStagePathHost === null
    ) {
      throw new RestoreStateUnavailableError();
    }
    const journal = `${config.backupPathHost}/.ops/v1/${row.serverId}/restore/${row.id}`;
    const stage = `${config.restoreStagePathHost}/${row.serverId}/${row.id}`;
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
      binds: [`${config.dataPathHost}:/data:rw`, `${journal}:/journal:rw`, `${stage}:/stage:ro`],
      memoryBytes: AGENT_MEMORY_BYTES,
      nanoCpus: AGENT_NANO_CPUS,
      pidsLimit: AGENT_PIDS,
    });
    await this.dockerService.startContainer(id);
    await this.waitAndVerify(
      id,
      labels,
      [`${config.dataPathHost}:/data:rw`, `${journal}:/journal:rw`, `${stage}:/stage:ro`],
      AGENT_TIMEOUT_MS,
    );
    return this.readContainerJson<AgentReceipt>(id, 16 * 1024);
  }

  private async waitAndVerify(
    id: string,
    labels: Readonly<Record<string, string>>,
    binds: readonly string[],
    timeoutMs: number,
  ): Promise<void> {
    const wait = await this.dockerService.waitRestoreContainer(id, timeoutMs);
    const inspect = await this.dockerService.inspectRestoreContainer(id);
    this.verifyContainer(inspect, labels, binds);
    if (wait.exitCode !== 0) throw new RestoreStateUnavailableError();
  }

  private verifyContainer(
    inspect: RestoreContainerInspect,
    labels: Readonly<Record<string, string>>,
    binds: readonly string[],
  ): void {
    if (inspect.running) throw new RestoreStateUnavailableError();
    for (const [key, value] of Object.entries(labels)) {
      if (inspect.labels[key] !== value) throw new RestoreStateUnavailableError();
    }
    const expected = binds.map((bind) => {
      const separator = bind.lastIndexOf(':');
      const source = bind.slice(0, separator);
      const suffix = bind.slice(separator + 1);
      const [destination, mode] = suffix.split(':');
      return { source, destination, rw: mode === 'rw' };
    });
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

  private async waitForBootProof(containerId: string, startedAt: string): Promise<boolean> {
    if (containerId === '' || startedAt === '') return false;
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    let cumulative = 0;
    while (Date.now() < deadline) {
      const inspect = await this.dockerService.inspectContainer(containerId);
      if (!inspect.running || inspect.startedAt !== startedAt) return false;
      const logs = await this.dockerService.readRestoreContainerLogs(
        containerId,
        startedAt,
        64 * 1024,
      );
      cumulative += logs.length;
      if (cumulative > 1024 * 1024) return false;
      const startedMs = Date.parse(startedAt);
      const fresh = logs.split('\n').some((line) => {
        const match = /^(\S+)\s+(.*)$/u.exec(line.trim());
        if (match === null) return false;
        const timestamp = Date.parse(match[1]);
        return (
          Number.isFinite(timestamp) &&
          timestamp >= startedMs &&
          /Done \(.+\)! For help, type "help"/u.test(match[2])
        );
      });
      if (fresh) {
        const after = await this.dockerService.inspectContainer(containerId);
        return after.running && after.startedAt === startedAt;
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    return false;
  }

  private async markFailure(restoreId: string, error: Error): Promise<void> {
    const row = await this.load(restoreId);
    const phase =
      row.phase === 'SWAPPED' || row.phase === 'START_INTENT' || row.phase === 'VERIFYING'
        ? 'NEEDS_ROLLBACK'
        : 'AMBIGUOUS';
    await this.updatePhase(
      row,
      row.phase,
      phase,
      phase === 'NEEDS_ROLLBACK' ? 'RUNNING' : 'AMBIGUOUS',
      this.errorCode(error),
    );
  }

  private async updatePhase(
    row: RestoreRow,
    from: Phase,
    to: Phase,
    status: RestoreRow['status'],
    error: string | null,
    attempt = row.attempts,
  ): Promise<RestoreRow> {
    const [updated] = await this.db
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
          if (to === 'SUCCEEDED' || to === 'ROLLED_BACK') values.finishedAt = new Date();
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
    await this.systemEvents.emit({
      type: SYSTEM_EVENT_TYPES.serverBackupRestoreStatusChanged,
      actor: userActor(row.actorId),
      targetType: AUDIT_TARGET_TYPES.server,
      targetId: row.serverId,
      payload: { restoreId: row.id, backupId: row.backupId, from, to },
    });
    if (to === 'SUCCEEDED' || to === 'ROLLED_BACK') {
      await this.audit.record({
        actor: userActor(row.actorId),
        action: AUDIT_ACTIONS.serverBackupRestore,
        targetType: AUDIT_TARGET_TYPES.server,
        targetId: row.serverId,
        outcome: 'SUCCESS',
        metadata: { restoreId: row.id, status, attempt },
      });
    }
    return updated;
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
    if (error instanceof Error && error.name.length > 0) return error.name.slice(0, 64);
    return 'RESTORE_EXECUTION_FAILED';
  }
}
