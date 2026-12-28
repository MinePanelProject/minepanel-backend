/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import { Inject, Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DockerService, type RestoreContainerInspect } from 'src/docker/docker.service';
import { EXTENSIONS_BOOT_SNAPSHOT, type ExtensionsBootSnapshot } from './extensions.config';
import {
  EXTENSIONS_HOST_MIN_FREE_BYTES,
  type ExtensionStorageCounters,
  evaluateExtensionStorageFloors,
} from './extensions.resources';
import {
  EXTENSIONS_INSPECTOR_IMAGE_ENV,
  parseExtensionInspectorImage,
  SERVER_EXTENSIONS_STATE_DIR_ENV,
} from './extensions-inspector';
import {
  buildExtensionStorageProbeRequest,
  EXTENSIONS_STORAGE_PROBE_MEMORY_BYTES,
  EXTENSIONS_STORAGE_PROBE_NANO_CPUS,
  EXTENSIONS_STORAGE_PROBE_PIDS,
  EXTENSIONS_STORAGE_PROBE_RECEIPT_MAX_BYTES,
  EXTENSIONS_STORAGE_PROBE_TIMEOUT_MS,
  type ExtensionStorageProbeRequest,
  type ExtensionStorageProbeResult,
  extensionStorageProbeBinds,
  extensionStorageProbeContainerName,
  extensionStorageProbeEnv,
  extensionStorageProbeLabels,
  isValidExtensionStorageProbeRequest,
  mapStorageProbeHelperRefusal,
  parseExtensionStorageProbeReceipt,
  parseExtensionStorageProbeReceiptLine,
  verifyExtensionStorageProbeInspect,
} from './extensions-storage-probe';

const errorName = (error: unknown): string =>
  error instanceof Error ? error.name : 'unknown_error';

/**
 * Outcome of the design §4 storage gate: measured counters plus the shared
 * decision. `INSUFFICIENT_RESOURCES` is a measured floor/quota failure,
 * `PROBE_UNAVAILABLE` means the measurement could not be taken (unsupported
 * filesystem, missing helper/mount or invalid receipt): fail closed.
 */
export type ExtensionStorageProbeCheck =
  | {
      readonly ok: true;
      readonly counters: ExtensionStorageCounters;
      readonly loaderEntries: number;
    }
  | {
      readonly ok: false;
      readonly reason: 'WRITES_DISABLED' | 'PROBE_UNAVAILABLE' | 'INSUFFICIENT_RESOURCES';
    };

/**
 * Host disk/inode and project-quota probe runner (design §4). It starts one
 * bounded, networkless, read-only one-shot helper container that measures the
 * host counters of the extension state filesystem and the used bytes/inodes of
 * the per-server private store plus the profile loader tree, proves the
 * container identity and binds the receipt to the exact server.
 *
 * With the extensions flags off it returns `WRITES_DISABLED` before any
 * filesystem, Docker or database work. No database access, no route and no
 * "assume ok" fallback exist here: every unmeasurable case is a typed refusal.
 */
@Injectable()
export class ExtensionsStorageProbeService {
  private readonly logger = new Logger('ExtensionsStorageProbe');

  constructor(
    @Inject(EXTENSIONS_BOOT_SNAPSHOT) private readonly boot: ExtensionsBootSnapshot,
    private readonly configService: ConfigService,
    @Optional() @Inject(DockerService) private readonly dockerService: DockerService | null,
  ) {}

  /**
   * Design §4 host floor: `max(existing disk floor, 1 GiB)`. The existing disk
   * floor is the deployment's `MIN_FREE_DISK_MB`; an unreadable value keeps the
   * 1 GiB design floor.
   */
  hostFloorBytes(): number {
    const raw = this.configService.get<string>('MIN_FREE_DISK_MB');
    const parsed =
      typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
    const minFreeDiskMb = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
    return Math.max(EXTENSIONS_HOST_MIN_FREE_BYTES, minFreeDiskMb * 1024 * 1024);
  }

  async measure(input: {
    readonly serverId: string;
    readonly operationId: string;
    readonly provider: 'paper' | 'fabric';
  }): Promise<ExtensionStorageProbeResult> {
    if (!this.boot.enabled || !this.boot.writesEnabled) {
      return { ok: false, refusal: 'WRITES_DISABLED' };
    }
    const request = buildExtensionStorageProbeRequest({
      serverId: input.serverId,
      operationId: input.operationId,
      provider: input.provider,
      stateRootRaw: this.configService.get<string>(SERVER_EXTENSIONS_STATE_DIR_ENV),
      bindSourceRaw:
        this.configService.get<string>('MC_DATA_BIND_SOURCE') ??
        this.configService.get<string>('MC_DATA_PATH'),
    });
    if (request === null || !isValidExtensionStorageProbeRequest(request)) {
      return { ok: false, refusal: 'INVALID_REQUEST' };
    }
    const image = parseExtensionInspectorImage(
      this.configService.get<string>(EXTENSIONS_INSPECTOR_IMAGE_ENV),
    );
    if (image === null || this.dockerService === null) {
      return { ok: false, refusal: 'PROBE_UNAVAILABLE' };
    }
    const docker = this.dockerService;
    const labels = extensionStorageProbeLabels(request);
    const binds = extensionStorageProbeBinds(request);
    let containerId: string | null = null;
    try {
      try {
        containerId = await docker.createRestoreContainer({
          name: extensionStorageProbeContainerName(request.operationId),
          image,
          cmd: ['storage-probe'],
          env: extensionStorageProbeEnv(request),
          labels,
          binds,
          memoryBytes: EXTENSIONS_STORAGE_PROBE_MEMORY_BYTES,
          nanoCpus: EXTENSIONS_STORAGE_PROBE_NANO_CPUS,
          pidsLimit: EXTENSIONS_STORAGE_PROBE_PIDS,
        });
      } catch (error) {
        this.logger.warn(`storage probe create failed: ${errorName(error)}`);
        return { ok: false, refusal: 'CONTAINER_CREATE_FAILED' };
      }
      try {
        await docker.startContainer(containerId);
      } catch (error) {
        this.logger.warn(`storage probe start failed: ${errorName(error)}`);
        return { ok: false, refusal: 'CONTAINER_FAILED' };
      }
      let exitCode: number;
      try {
        const wait = await docker.waitRestoreContainer(
          containerId,
          EXTENSIONS_STORAGE_PROBE_TIMEOUT_MS,
        );
        exitCode = wait.exitCode;
      } catch (error) {
        if (error instanceof ServiceUnavailableException) {
          return { ok: false, refusal: 'CONTAINER_TIMEOUT' };
        }
        this.logger.warn(`storage probe wait failed: ${errorName(error)}`);
        return { ok: false, refusal: 'CONTAINER_FAILED' };
      }
      let inspect: RestoreContainerInspect;
      try {
        inspect = await docker.inspectRestoreContainer(containerId);
      } catch (error) {
        this.logger.warn(`storage probe inspect failed: ${errorName(error)}`);
        return { ok: false, refusal: 'CONTAINER_IDENTITY_MISMATCH' };
      }
      if (!verifyExtensionStorageProbeInspect(inspect, { image, labels, binds })) {
        this.logger.warn('storage probe container identity proof failed');
        return { ok: false, refusal: 'CONTAINER_IDENTITY_MISMATCH' };
      }
      let logs = '';
      try {
        logs = await docker.readRestoreContainerLogs(
          containerId,
          inspect.startedAt === '' ? new Date(0).toISOString() : inspect.startedAt,
          EXTENSIONS_STORAGE_PROBE_RECEIPT_MAX_BYTES,
        );
      } catch (error) {
        this.logger.warn(`storage probe receipt read failed: ${errorName(error)}`);
        return exitCode === 0
          ? { ok: false, refusal: 'RECEIPT_INVALID' }
          : { ok: false, refusal: 'CONTAINER_FAILED' };
      }
      if (exitCode !== 0) {
        const line = parseExtensionStorageProbeReceiptLine(logs);
        if (line === null) return { ok: false, refusal: 'CONTAINER_FAILED' };
        const parsed = parseExtensionStorageProbeReceipt(line, request);
        if (parsed.kind !== 'refused') return { ok: false, refusal: 'CONTAINER_FAILED' };
        return { ok: false, refusal: mapStorageProbeHelperRefusal(parsed.reason) };
      }
      return parseProbeOutcome(logs, request);
    } finally {
      if (containerId !== null) await this.removeContainer(containerId);
    }
  }

  /**
   * Measures and applies the design §4 thresholds: the host floor is the
   * deployment's disk floor (never below 1 GiB) and the project quota is the
   * 512 MiB / 4,096 inode per-server ceiling including the evidence reserve.
   */
  async check(input: {
    readonly serverId: string;
    readonly operationId: string;
    readonly provider: 'paper' | 'fabric';
  }): Promise<ExtensionStorageProbeCheck> {
    const measured = await this.measure(input);
    if (!measured.ok) {
      if (measured.refusal === 'WRITES_DISABLED') {
        return { ok: false, reason: 'WRITES_DISABLED' };
      }
      return { ok: false, reason: 'PROBE_UNAVAILABLE' };
    }
    const receipt = measured.receipt;
    const floors = evaluateExtensionStorageFloors(
      {
        hostFreeBytes: receipt.hostFreeBytes,
        hostFreeInodes: receipt.hostFreeInodes,
        projectUsedBytes: receipt.projectUsedBytes,
        projectUsedInodes: receipt.projectUsedInodes,
      },
      this.hostFloorBytes(),
    );
    if (!floors.ok) return { ok: false, reason: 'INSUFFICIENT_RESOURCES' };
    return {
      ok: true,
      counters: {
        hostFreeBytes: receipt.hostFreeBytes,
        hostFreeInodes: receipt.hostFreeInodes,
        projectUsedBytes: receipt.projectUsedBytes,
        projectUsedInodes: receipt.projectUsedInodes,
      },
      loaderEntries: receipt.loaderEntries,
    };
  }

  private async removeContainer(containerId: string): Promise<void> {
    if (this.dockerService === null) return;
    try {
      await this.dockerService.removeContainer(containerId, true);
    } catch (error) {
      this.logger.warn(`storage probe container cleanup failed: ${errorName(error)}`);
    }
  }
}

const parseProbeOutcome = (
  logs: string,
  request: ExtensionStorageProbeRequest,
): ExtensionStorageProbeResult => {
  const line = parseExtensionStorageProbeReceiptLine(logs);
  if (line === null) return { ok: false, refusal: 'RECEIPT_INVALID' };
  const parsed = parseExtensionStorageProbeReceipt(line, request);
  if (parsed.kind === 'ok') return { ok: true, receipt: parsed.receipt };
  if (parsed.kind === 'refused') {
    return { ok: false, refusal: mapStorageProbeHelperRefusal(parsed.reason) };
  }
  return { ok: false, refusal: 'RECEIPT_INVALID' };
};
