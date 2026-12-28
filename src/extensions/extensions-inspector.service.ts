/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import { Inject, Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DockerService, type RestoreContainerInspect } from 'src/docker/docker.service';
import { EXTENSIONS_BOOT_SNAPSHOT, type ExtensionsBootSnapshot } from './extensions.config';
import {
  EXTENSIONS_INSPECTOR_IMAGE_ENV,
  EXTENSIONS_INSPECTOR_MEMORY_BYTES,
  EXTENSIONS_INSPECTOR_NANO_CPUS,
  EXTENSIONS_INSPECTOR_PIDS,
  EXTENSIONS_INSPECTOR_RECEIPT_MAX_BYTES,
  EXTENSIONS_INSPECTOR_TIMEOUT_MS,
  type ExtensionInspectorApprovalExpectation,
  type ExtensionInspectorReceipt,
  type ExtensionInspectorRefusal,
  type ExtensionInspectorResult,
  type ExtensionInspectorTarget,
  extensionInspectorContainerName,
  extensionInspectorEnv,
  extensionInspectorLabels,
  extensionInspectorSlotBind,
  isKnownExtensionArtifactRejection,
  isValidExtensionInspectorTarget,
  mapExtensionInspectorSlotRefusal,
  parseExtensionInspectorImage,
  parseExtensionInspectorPolicyRefusal,
  parseExtensionInspectorReceipt,
  parseExtensionInspectorReceiptLine,
  verifyExtensionInspectorInspect,
} from './extensions-inspector';

const errorName = (error: unknown): string =>
  error instanceof Error ? error.name : 'unknown_error';

/**
 * Networkless inspector runner (design §2 "Intake and parser").
 *
 * The backend never mounts or opens the extension store: it only derives the
 * exact single sealed-leaf read-only bind from the boot-pinned release and the
 * configured daemon-host state root, starts one digest-pinned, networkless
 * one-shot container that sees only `<slot>:/inspect/artifact.jar:ro`, proves
 * the container identity and validates the strict bounded receipt bound to
 * server/op/target/slot digest+length/policy. Hash-before-parse proof runs
 * inside the helper (`fs-helper/src/inspect.rs`: O_NOFOLLOW open, size, SHA-256
 * before any archive parsing, before/after fstat identity). When the daemon
 * cannot observe the leaf the helper refuses `SLOT_UNAVAILABLE` and this
 * service returns the typed refusal; there is no host-local fallback.
 *
 * With the extensions flags off (or without the installed write path) it
 * returns `WRITES_DISABLED` before any Docker or database work. No database
 * access, no route and no fallback path exist here.
 */
@Injectable()
export class ExtensionsInspectorService {
  private readonly logger = new Logger('ExtensionsInspector');

  constructor(
    @Inject(EXTENSIONS_BOOT_SNAPSHOT) private readonly boot: ExtensionsBootSnapshot,
    private readonly configService: ConfigService,
    @Optional() @Inject(DockerService) private readonly dockerService: DockerService | null,
  ) {}

  async inspectSealedSlot(input: {
    readonly target: ExtensionInspectorTarget;
    readonly expectation: ExtensionInspectorApprovalExpectation;
  }): Promise<ExtensionInspectorResult> {
    const target = input.target;
    const expectation = input.expectation;
    // Boot snapshot first: flags off means zero Docker/FS/DB work.
    if (!this.boot.enabled || !this.boot.writesEnabled) {
      return { ok: false, refusal: 'WRITES_DISABLED' };
    }
    if (!isValidExtensionInspectorTarget(target, expectation)) {
      return { ok: false, refusal: 'INVALID_REQUEST' };
    }
    const image = parseExtensionInspectorImage(
      this.configService.get<string>(EXTENSIONS_INSPECTOR_IMAGE_ENV),
    );
    if (image === null || this.dockerService === null) {
      return { ok: false, refusal: 'INSPECTOR_UNAVAILABLE' };
    }
    const labels = extensionInspectorLabels(target);
    const bind = extensionInspectorSlotBind(target.slotPath);
    const docker = this.dockerService;
    let containerId: string | null = null;
    try {
      try {
        containerId = await docker.createRestoreContainer({
          name: extensionInspectorContainerName(target.operationId),
          image,
          cmd: ['inspect'],
          env: extensionInspectorEnv(target, expectation),
          labels,
          binds: [bind],
          memoryBytes: EXTENSIONS_INSPECTOR_MEMORY_BYTES,
          nanoCpus: EXTENSIONS_INSPECTOR_NANO_CPUS,
          pidsLimit: EXTENSIONS_INSPECTOR_PIDS,
        });
      } catch (error) {
        this.logger.warn(
          `inspector container create failed: ${errorName(error)}`,
          'ExtensionsInspector',
        );
        return { ok: false, refusal: 'CONTAINER_CREATE_FAILED' };
      }
      try {
        await docker.startContainer(containerId);
      } catch (error) {
        this.logger.warn(
          `inspector container start failed: ${errorName(error)}`,
          'ExtensionsInspector',
        );
        return { ok: false, refusal: 'CONTAINER_FAILED' };
      }
      let exitCode: number;
      try {
        const wait = await docker.waitRestoreContainer(
          containerId,
          EXTENSIONS_INSPECTOR_TIMEOUT_MS,
        );
        exitCode = wait.exitCode;
      } catch (error) {
        if (error instanceof ServiceUnavailableException) {
          return { ok: false, refusal: 'CONTAINER_TIMEOUT' };
        }
        this.logger.warn(
          `inspector container wait failed: ${errorName(error)}`,
          'ExtensionsInspector',
        );
        return { ok: false, refusal: 'CONTAINER_FAILED' };
      }
      let inspect: RestoreContainerInspect;
      try {
        inspect = await docker.inspectRestoreContainer(containerId);
      } catch (error) {
        this.logger.warn(
          `inspector container inspect failed: ${errorName(error)}`,
          'ExtensionsInspector',
        );
        return { ok: false, refusal: 'CONTAINER_IDENTITY_MISMATCH' };
      }
      if (!verifyExtensionInspectorInspect(inspect, { image, labels, bind })) {
        this.logger.warn('inspector container identity proof failed', 'ExtensionsInspector');
        return { ok: false, refusal: 'CONTAINER_IDENTITY_MISMATCH' };
      }
      let logs = '';
      try {
        logs = await docker.readRestoreContainerLogs(
          containerId,
          inspect.startedAt === '' ? new Date(0).toISOString() : inspect.startedAt,
          EXTENSIONS_INSPECTOR_RECEIPT_MAX_BYTES,
        );
      } catch (error) {
        this.logger.warn(
          `inspector container receipt read failed: ${errorName(error)}`,
          'ExtensionsInspector',
        );
        return exitCode === 0
          ? { ok: false, refusal: 'RECEIPT_INVALID' }
          : { ok: false, refusal: 'CONTAINER_FAILED' };
      }
      if (exitCode !== 0) {
        const refused = parseExtensionInspectorPolicyRefusal(logs);
        if (refused !== null && isKnownExtensionArtifactRejection(refused)) {
          return { ok: false, refusal: 'ARTIFACT_REJECTED', artifactReason: refused };
        }
        const slotRefusal = refused === null ? null : mapExtensionInspectorSlotRefusal(refused);
        if (slotRefusal !== null) return { ok: false, refusal: slotRefusal };
        return { ok: false, refusal: 'CONTAINER_FAILED' };
      }
      return parseInspectorOutcome(logs, { target, expectation });
    } finally {
      if (containerId !== null) await this.removeContainer(containerId);
    }
  }

  private async removeContainer(containerId: string): Promise<void> {
    if (this.dockerService === null) return;
    try {
      await this.dockerService.removeContainer(containerId, true);
    } catch (error) {
      this.logger.warn(
        `inspector container cleanup failed: ${errorName(error)}`,
        'ExtensionsInspector',
      );
    }
  }
}

const mapIntakeRefusal = (reason: string): ExtensionInspectorRefusal => {
  if (reason === 'SOURCE_HASH_MISMATCH') return 'SLOT_HASH_MISMATCH';
  if (reason === 'SOURCE_SIZE_MISMATCH') return 'SLOT_SIZE_MISMATCH';
  if (
    reason === 'SOURCE_NOT_REGULAR' ||
    reason === 'SOURCE_LINK_COUNT' ||
    reason === 'SOURCE_MODE'
  ) {
    return 'SLOT_UNSAFE';
  }
  return 'SLOT_UNAVAILABLE';
};

const parseInspectorOutcome = (
  logs: string,
  expected: {
    readonly target: ExtensionInspectorTarget;
    readonly expectation: ExtensionInspectorApprovalExpectation;
  },
): ExtensionInspectorResult => {
  const line = parseExtensionInspectorReceiptLine(logs);
  if (line === null) return { ok: false, refusal: 'RECEIPT_INVALID' };
  const parsed = parseExtensionInspectorReceipt(line, expected);
  if (parsed.kind === 'ok') {
    const receipt: ExtensionInspectorReceipt = parsed.receipt;
    return { ok: true, receipt };
  }
  if (parsed.kind === 'refused') {
    return isKnownExtensionArtifactRejection(parsed.reason)
      ? { ok: false, refusal: 'ARTIFACT_REJECTED', artifactReason: parsed.reason }
      : { ok: false, refusal: 'CONTAINER_FAILED' };
  }
  if (parsed.kind === 'artifact') {
    return { ok: false, refusal: 'RECEIPT_MISMATCH', artifactReason: parsed.reason };
  }
  return { ok: false, refusal: 'RECEIPT_INVALID' };
};
