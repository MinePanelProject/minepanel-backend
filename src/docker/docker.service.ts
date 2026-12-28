import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type Dockerode from 'dockerode';
import { deferred } from 'src/common/deferred';
import { CONSOLE_RAW_LIMIT_BYTES, CONSOLE_RCON_EXEC_USER } from 'src/console/console.constants';
import { ConsoleStartGateError } from 'src/console/console.errors';
import type {
  ConsoleCommand,
  ConsoleFailurePhase,
  ConsoleFailureReason,
  ConsoleOutput,
  ConsoleTarget,
  ConsoleTransportOptions,
  TransportFailure,
  TransportResult,
} from 'src/console/console.types';
import { buildConsoleExecArgv, serializeConsoleCommand } from 'src/console/console-command';
import {
  DockerMultiplexParser,
  formatConsoleOutput,
  hasReservedRconWarning,
} from 'src/console/console-output';
import type { Server } from 'src/db/schema';
import {
  computeStartupEnvelopeDigestV1,
  projectStartupEnvelopeV1,
  type StartupEnvelopeRunContextV1,
} from 'src/player-management/evidence/startup-envelope';
import {
  PLAYER_READ_RAW_LIMIT_BYTES,
  PLAYER_READ_STDOUT_LIMIT_BYTES,
  type PlayerReadOperation,
  type PlayerReadSnapshot,
  type PlayerReadTransportOptions,
  type PlayerReadTransportResult,
  parsePlayerReadSnapshot,
  playerReadCommandLine,
  resolvePlayerReadOperation,
} from 'src/player-management/player-read.types';
import { parsePlayerListReply } from 'src/player-telemetry/player-list-parser';
import type {
  ExecutionReceipt,
  ExecutionReceiptPhase,
  ExecutionReceiptView,
  ExecutionTicket,
} from 'src/servers/execution-receipt.types';
import {
  DOCKERODE,
  MAX_STOP_TIMEOUT_SECONDS,
  RCON_EXEC_TIMEOUT_MS,
  RCON_MAX_ARG_COUNT,
  RCON_MAX_TOTAL_BYTES,
  STOP_TIMEOUT_SECONDS,
} from './docker.constants';
import type { ManagedLogStreamHandle, ManagedLogStreamOpenResult } from './docker-log-stream.types';
import {
  evaluateRuntimeTarget,
  parseDockerStartedAtUtcNanos,
  type RuntimeTargetEvaluation,
  type RuntimeTargetExpectation,
  type RuntimeTargetTuple,
  sameRuntimeTargetTuple,
} from './runtime-target-identity';

/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion */

/**
 * Trusted terminal receipt registry (design §3.1). Minting, the private
 * receipt constructor, the WeakMap of receipts and the strictly increasing
 * per-ticket inspection sequence are module-private to this Docker transport
 * boundary. Only `verifyExecutionReceipt` is exported (read-only), and
 * admission is the only consumer.
 */
interface ReceiptRecord {
  readonly ticket: ExecutionTicket;
  readonly serverId: string;
  readonly generation: number;
  readonly ownerEpoch: number | null;
  readonly runIdentity: string | null;
  readonly execId: string | null;
  readonly inspectionSequence: number;
  readonly phase: ExecutionReceiptPhase;
  readonly startInvoked: boolean;
  readonly exitCode: number | null;
}

class OpaqueExecutionReceipt {
  private constructor() {}
  static create(): OpaqueExecutionReceipt {
    return new OpaqueExecutionReceipt();
  }
}

const executionReceiptRecords = new WeakMap<object, ReceiptRecord>();
const executionReceiptSequences = new WeakMap<object, number>();

const isReceiptNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const isReceiptPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

const isReceiptValidEpoch = (value: unknown): value is number | null =>
  value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);

const isReceiptValidTicket = (value: unknown): value is ExecutionTicket => {
  if (typeof value !== 'object' || value === null) return false;
  const ticket = value as Record<string, unknown>;
  return (
    isReceiptNonEmptyString(ticket.serverId) &&
    isReceiptNonEmptyString(ticket.lane) &&
    isReceiptPositiveInteger(ticket.generation) &&
    isReceiptValidEpoch(ticket.ownerEpoch) &&
    typeof ticket.deadline === 'number' &&
    Number.isFinite(ticket.deadline) &&
    typeof ticket.signal === 'object' &&
    ticket.signal !== null
  );
};

const validateReceiptRecord = (record: ReceiptRecord): void => {
  if (!isReceiptValidTicket(record.ticket)) throw new Error('invalid execution receipt ticket');
  if (record.runIdentity !== null && !isReceiptNonEmptyString(record.runIdentity)) {
    throw new Error('invalid execution receipt run identity');
  }
  if (record.execId !== null && !isReceiptNonEmptyString(record.execId)) {
    throw new Error('invalid execution receipt exec id');
  }
  if (!isReceiptPositiveInteger(record.inspectionSequence)) {
    throw new Error('invalid execution receipt inspection sequence');
  }
  if (record.phase === 'NEVER_INVOKED') {
    if (record.startInvoked || record.exitCode !== null) {
      throw new Error('invalid NEVER_INVOKED receipt');
    }
    return;
  }
  if (!record.startInvoked) throw new Error('started receipt requires startInvoked');
  if (record.phase === 'EXIT_CONFIRMED') {
    if (
      record.exitCode === null ||
      !Number.isSafeInteger(record.exitCode) ||
      record.runIdentity === null ||
      record.execId === null
    ) {
      throw new Error('invalid EXIT_CONFIRMED receipt');
    }
    return;
  }
  if (record.exitCode !== null || record.runIdentity === null || record.execId === null) {
    throw new Error('invalid OUTCOME_UNKNOWN receipt');
  }
};

/**
 * Module-private mint. Callers cannot supply `inspectionSequence`: the
 * registry owns the strictly increasing per-ticket counter and rejects a
 * record that violates the phase/binding invariants before consuming a
 * sequence slot. Not exported anywhere.
 */
const mintTrustedExecutionReceipt = (input: {
  readonly ticket: ExecutionTicket;
  readonly runIdentity: string | null;
  readonly execId: string | null;
  readonly phase: ExecutionReceiptPhase;
  readonly startInvoked: boolean;
  readonly exitCode?: number | null;
}): ExecutionReceipt => {
  if (!isReceiptValidTicket(input.ticket)) throw new Error('invalid execution receipt ticket');
  const inspectionSequence = (executionReceiptSequences.get(input.ticket) ?? 0) + 1;
  const record: ReceiptRecord = {
    ticket: input.ticket,
    serverId: input.ticket.serverId,
    generation: input.ticket.generation,
    ownerEpoch: input.ticket.ownerEpoch,
    runIdentity: input.runIdentity,
    execId: input.execId,
    inspectionSequence,
    phase: input.phase,
    startInvoked: input.startInvoked,
    exitCode: input.exitCode ?? null,
  };
  validateReceiptRecord(record);
  executionReceiptSequences.set(input.ticket, inspectionSequence);
  const receipt = Object.freeze(OpaqueExecutionReceipt.create());
  // SAFETY: OpaqueExecutionReceipt is the runtime-authenticated receipt object
  // stored in the module-private WeakMap; the branded type is compile-time only.
  const branded = receipt as unknown as ExecutionReceipt;
  executionReceiptRecords.set(branded, record);
  return branded;
};

/** Read-only verifier for admission. Forged/cloned/cast values return null. */
export const verifyExecutionReceipt = (receipt: unknown): ExecutionReceiptView | null => {
  if (typeof receipt !== 'object' || receipt === null) return null;
  const record = executionReceiptRecords.get(receipt);
  if (record === undefined) return null;
  return Object.freeze({
    ticket: record.ticket,
    serverId: record.serverId,
    generation: record.generation,
    ownerEpoch: record.ownerEpoch,
    runIdentity: record.runIdentity,
    execId: record.execId,
    inspectionSequence: record.inspectionSequence,
    phase: record.phase,
    startInvoked: record.startInvoked,
    exitCode: record.exitCode,
  });
};

/* eslint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion */

export const APPROVED_MINECRAFT_IMAGE =
  'itzg/minecraft-server:2026.8.2@sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4';
const DEFAULT_MINECRAFT_IMAGE = APPROVED_MINECRAFT_IMAGE;
const DEFAULT_MC_CPU_NANO_CPUS = 2_000_000_000;
const DEFAULT_MC_PIDS_LIMIT = 512;
const CONTAINER_PORT = '25565/tcp';
const MIN_MEMORY_MB = 512;
export type ContainerInspectState = {
  id: string;
  name: string;
  image: string;
  status: string;
  running: boolean;
  restartCount: number;
  startedAt: string;
  finishedAt: string;
  exitCode: number;
  oomKilled: boolean;
};

/** Narrow run-evidence projection for Item 14 D-8 backup proof (design §3). */
export type ContainerRunEvidence = {
  id: string;
  managedLabel: string | null;
  serverIdLabel: string | null;
  status: string;
  running: boolean;
  paused: boolean;
  restarting: boolean;
  dead: boolean;
  pid: number;
  restartPolicyName: string;
  startedAt: string;
  finishedAt: string;
};

export type RestoreContainerSpec = {
  name: string;
  image: string;
  cmd: readonly string[];
  env: Readonly<Record<string, string>>;
  labels: Readonly<Record<string, string>>;
  binds: readonly string[];
  memoryBytes: number;
  nanoCpus: number;
  pidsLimit: number;
};

export type RestoreContainerInspect = {
  id: string;
  image: string;
  labels: Record<string, string>;
  env: Record<string, string>;
  mounts: Array<{ source: string; destination: string; rw: boolean }>;
  running: boolean;
  status: string;
  startedAt: string;
  pid: number;
  exitCode: number;
};

export type RestoreAgentWait = { exitCode: number };

export interface SamplePlayerListOptions {
  readonly ticket: ExecutionTicket;
  /** Mandatory ordered confirmation before the start edge. */
  readonly beforeStart: () => Promise<void>;
  /** Mandatory synchronous start-edge authority check. */
  readonly assertStartAllowed: () => void;
  /** Exact run identity captured before the reservation; drift denies start. */
  readonly expectedRunIdentity?: string;
}

export type HostInfo = { totalRamMb: number | null; cpuCount: number | null };

export type DiskInfo = { totalDiskMb: number | null; freeDiskMb: number | null };

export type DockerConfig = {
  mcDataPath: string;
  mcDataBindSource: string;
  network: string;
  image: string;
  cpuNanoCpus: number;
  pidsLimit: number;
  portMin: number;
  portMax: number;
};

export type BackupQuiescenceResult =
  | { ok: true }
  | {
      ok: false;
      code: 'DOCKER_UNAVAILABLE' | 'STATE_UNCERTAIN' | 'NOT_STOPPED' | 'TARGET_MISMATCH';
    };

export type ManagedContainerLookupResult =
  | { id: string; running: boolean }
  | { unavailable: true }
  | null;
type DockerErrorCandidate = { code?: string; statusCode?: number };
type DockerInfoCandidate = { MemTotal?: number; NCPU?: number };
type DockerInfoInput = DockerInfoCandidate | string | number | boolean | null | undefined;

const isFiniteInteger = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value);

const isDockerErrorCandidate = (cause: unknown): cause is DockerErrorCandidate =>
  typeof cause === 'object' && cause !== null;

const isDockerInfo = (value: DockerInfoInput): value is DockerInfoCandidate =>
  typeof value === 'object' && value !== null;

const DAEMON_UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOENT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ETIMEDOUT',
  'ECONNABORTED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EACCES',
  'EPERM',
]);

const CONTAINER_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;

type ContainerSummaryCandidate = { Id?: string; State?: string };

const isNonEmptyString = (value: string | undefined): value is string =>
  typeof value === 'string' && value.length > 0;

/** Runtime fail-closed guard: the start-edge callbacks are mandatory on every lane. */
const isBeforeStartCallback = (
  value: (() => Promise<void>) | undefined,
): value is () => Promise<void> => typeof value === 'function';

const isStartGateCallback = (value: (() => void) | undefined): value is () => void =>
  typeof value === 'function';

export class RconUnavailableError extends Error {
  constructor(message = 'RCON unavailable') {
    super(message);
    this.name = 'RconUnavailableError';
  }
}

class ConsoleDeadlineSignal extends Error {
  constructor() {
    super('Console transport deadline reached');
    this.name = 'ConsoleDeadlineSignal';
  }
}

type ConsoleStreamConsumption = { status: 'ended' } | { status: 'invalid' } | { status: 'timeout' };

type ConsoleExecInspect = { Running?: boolean; ExitCode?: number | null };

/** Which lane requested the shared low-level exec routine. */
type RconExecMode =
  | Readonly<{ mode: 'console' }>
  | Readonly<{ mode: 'playerRead'; operation: PlayerReadOperation }>;

type RconExecSuccessValue =
  | Readonly<{ mode: 'console'; output: ConsoleOutput }>
  | Readonly<{ mode: 'playerRead'; snapshot: PlayerReadSnapshot }>;

type RconExecFailure = Readonly<{
  reason: ConsoleFailureReason | 'malformed';
  phase: ConsoleFailurePhase;
}>;

type RconExecResult =
  | Readonly<{ ok: true; value: RconExecSuccessValue; receipt: ExecutionReceipt }>
  | Readonly<{ ok: false; failure: RconExecFailure; receipt: ExecutionReceipt }>;

export type RuntimeTargetInspectResult =
  | Readonly<{ ok: true; tuple: RuntimeTargetTuple }>
  | Readonly<{ ok: false; reason: 'target_changed' | 'unsupported' | 'unavailable' }>;

export interface PlayerReadRuntimeInspectInput {
  readonly serverId: string;
  readonly containerId: string;
  readonly runContext: StartupEnvelopeRunContextV1;
  readonly startupEnvelopeDigest: string;
  readonly hmacKey: Uint8Array | null;
}

export type PlayerReadRuntimeInspectResult =
  | Readonly<{ ok: true; tuple: RuntimeTargetTuple }>
  | Readonly<{
      ok: false;
      reason: 'target_changed' | 'unsupported' | 'unavailable' | 'enrollment_mismatch';
    }>;

const CANONICAL_IMAGE_ID = /^sha256:[0-9a-f]{64}$/u;

const SUPPORTED_LOG_DRIVERS = new Set(['json-file', 'journald', 'local']);
const isSupportedLogDriver = (value: unknown): value is string =>
  typeof value === 'string' && SUPPORTED_LOG_DRIVERS.has(value);

@Injectable()
export class DockerService {
  constructor(
    @Inject(DOCKERODE) private docker: Dockerode,
    private configService: ConfigService,
  ) {}

  async ping(): Promise<boolean> {
    try {
      await this.docker.ping();

      return true;
    } catch {
      return false;
    }
  }

  async createContainer(server: Server): Promise<string> {
    const dockerConfig = this.readDockerConfig();
    this.validateServerForCreate(server, dockerConfig);
    const dataDir = this.resolveDataDir(dockerConfig.mcDataBindSource, server.id);
    const env = this.buildEnv(server);

    const config = {
      name: `mc-${server.id}`,
      Image: dockerConfig.image,
      ExposedPorts: { [CONTAINER_PORT]: {} },
      Env: env,
      Labels: { 'minepanel.server-id': server.id, 'minepanel.managed': 'true' },
      HostConfig: {
        Binds: [`${dataDir}:/data`],
        Memory: server.memoryLimitMb * 1024 * 1024,
        NanoCpus: dockerConfig.cpuNanoCpus,
        PidsLimit: dockerConfig.pidsLimit,
        PortBindings: { [CONTAINER_PORT]: [{ HostPort: String(server.port) }] },
        Privileged: false,
        CapAdd: [],
        NetworkMode: dockerConfig.network,
        RestartPolicy: { Name: 'unless-stopped' },
      },
    };

    try {
      const container = await this.docker.createContainer(config);

      return container.id;
    } catch (error) {
      // on create a 404 means a missing image or network, not a missing container
      if (this.isStatusCode(error, 404)) {
        throw new NotFoundException('Docker image or network not found');
      }
      this.handleDockerError(error, 'container');
    }
  }

  async startContainer(containerId: string): Promise<void> {
    try {
      await this.docker.getContainer(containerId).start();
    } catch (error) {
      if (this.isStatusCode(error, 304)) return;
      this.handleDockerError(error, 'container');
    }
  }

  async stopContainer(
    containerId: string,
    stopTimeoutSeconds = STOP_TIMEOUT_SECONDS,
  ): Promise<'stopped' | 'already-stopped'> {
    if (
      !isFiniteInteger(stopTimeoutSeconds) ||
      stopTimeoutSeconds < 0 ||
      stopTimeoutSeconds > MAX_STOP_TIMEOUT_SECONDS
    ) {
      throw new BadRequestException('Invalid stop timeout');
    }

    try {
      await this.docker.getContainer(containerId).stop({ t: stopTimeoutSeconds });

      return 'stopped';
    } catch (error) {
      if (this.isStatusCode(error, 304)) return 'already-stopped';
      this.handleDockerError(error, 'container');
    }
  }

  async executeRconCommand(containerId: string, command: readonly string[]): Promise<void> {
    this.validateRconCommand(command);

    const abortController = new AbortController();
    const deadline = setTimeout(() => abortController.abort(), RCON_EXEC_TIMEOUT_MS);

    try {
      const exec = await this.docker.getContainer(containerId).exec({
        AttachStdin: false,
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        Cmd: ['rcon-cli', ...command],
        abortSignal: abortController.signal,
      });

      // SAFETY: Dockerode Exec.start produces the readable stream contract consumed by
      // drainExecStream: it exposes read data and destroy() for the cleanup path.
      const stream = (await exec.start({
        Detach: false,
        Tty: false,
        abortSignal: abortController.signal,
      })) as Readable;

      try {
        await this.drainExecStream(stream, abortController);
      } finally {
        try {
          stream.destroy();
        } catch {
          // best-effort cleanup; the stream may already be closed
        }
      }

      // SAFETY: Dockerode Exec.inspect produces the terminal-state contract consumed below:
      // Running must be false and ExitCode must be zero before the operation is accepted.
      const result = (await exec.inspect({ abortSignal: abortController.signal })) as {
        Running?: unknown;
        ExitCode?: unknown;
      };

      if (result.Running !== false || result.ExitCode !== 0) {
        throw new RconUnavailableError();
      }
    } catch (error) {
      if (this.isDockerError(error)) {
        this.handleDockerError(error, 'container');
      }

      // local timeout / stream / CLI / exit / malformed-result failures
      throw new RconUnavailableError();
    } finally {
      clearTimeout(deadline);
    }
  }

  async samplePlayerList(
    serverId: string,
    containerId: string,
    signal: AbortSignal,
    options: SamplePlayerListOptions,
  ): Promise<
    | Readonly<{
        ok: true;
        count: number;
        observedAt: Date;
        receipt: ExecutionReceipt;
      }>
    | Readonly<{
        ok: false;
        reason: 'timeout' | 'target_changed' | 'unavailable' | 'malformed';
        receipt: ExecutionReceipt;
      }>
  > {
    const transportOptions: ConsoleTransportOptions = {
      signal,
      stdoutLimitBytes: 4096,
      beforeStart: options.beforeStart,
      assertStartAllowed: options.assertStartAllowed,
      ticket: options.ticket,
    };
    if (options.expectedRunIdentity !== undefined) {
      transportOptions.expectedRunIdentity = options.expectedRunIdentity;
    }
    const result = await this.executeConsoleTransport(
      { serverId, localContainerId: containerId },
      { verb: 'list' },
      transportOptions,
    );
    if (!result.ok) {
      if (result.failure.reason === 'timeout') {
        return { ok: false, reason: 'timeout', receipt: result.receipt };
      }
      if (result.failure.reason === 'target_changed') {
        return { ok: false, reason: 'target_changed', receipt: result.receipt };
      }
      return { ok: false, reason: 'unavailable', receipt: result.receipt };
    }
    if (result.value.truncated || hasReservedRconWarning(result.value.output)) {
      return { ok: false, reason: 'malformed', receipt: result.receipt };
    }
    const parsed = parsePlayerListReply(result.value.output);
    if (!parsed.ok) return { ok: false, reason: 'malformed', receipt: result.receipt };
    return {
      ok: true,
      count: parsed.count,
      observedAt: new Date(),
      receipt: result.receipt,
    };
  }

  /** Public console transport entry used by the console adapter. */
  executeConsole(
    target: ConsoleTarget,
    command: ConsoleCommand,
    options: ConsoleTransportOptions,
  ): Promise<TransportResult> {
    return this.executeConsoleTransport(target, command, options);
  }

  /**
   * Typed internal player-read transport (B1 Phase 2, design §4). Only the
   * closed `roster.list` / `whitelist.list` operations reach the exec path;
   * raw stdout is parsed inside this boundary by the strict A1 parser and
   * never returned. Shares the single low-level Docker exec routine with the
   * console transport; no public console surface is used or extended.
   */
  async executePlayerRead(
    target: ConsoleTarget,
    operationInput: PlayerReadOperation,
    options: PlayerReadTransportOptions,
  ): Promise<PlayerReadTransportResult> {
    const operation = resolvePlayerReadOperation(operationInput);
    if (operation === null) {
      // Never creates or starts an exec; typed unsupported with a trusted receipt.
      return {
        ok: false,
        failure: { reason: 'unsupported', phase: 'not_started' },
        receipt: mintTrustedExecutionReceipt({
          ticket: options.ticket,
          runIdentity: null,
          execId: null,
          phase: 'NEVER_INVOKED',
          startInvoked: false,
        }),
      };
    }
    const transportOptions: ConsoleTransportOptions = {
      signal: options.signal,
      stdoutLimitBytes: PLAYER_READ_STDOUT_LIMIT_BYTES,
      beforeStart: options.beforeStart,
      assertStartAllowed: options.assertStartAllowed,
      ticket: options.ticket,
      expectedRunIdentity: options.expectedRunIdentity,
    };
    const result = await this.executeRconExecTransport(
      target,
      buildConsoleExecArgv(playerReadCommandLine(operation)),
      { mode: 'playerRead', operation },
      transportOptions,
    );
    if (!result.ok) {
      return {
        ok: false,
        failure: { reason: result.failure.reason, phase: result.failure.phase },
        receipt: result.receipt,
      };
    }
    if (result.value.mode !== 'playerRead') {
      return {
        ok: false,
        failure: { reason: 'invalid_stream', phase: 'finished' },
        receipt: result.receipt,
      };
    }
    return { ok: true, snapshot: result.value.snapshot, receipt: result.receipt };
  }

  private async executeConsoleTransport(
    target: ConsoleTarget,
    command: ConsoleCommand,
    options: ConsoleTransportOptions,
  ): Promise<TransportResult> {
    const result = await this.executeRconExecTransport(
      target,
      buildConsoleExecArgv(serializeConsoleCommand(command)),
      { mode: 'console' },
      options,
    );
    if (result.ok) {
      if (result.value.mode !== 'console') {
        return {
          ok: false,
          failure: { reason: 'invalid_stream', phase: 'finished' },
          receipt: result.receipt,
        };
      }
      return { ok: true, value: result.value.output, receipt: result.receipt };
    }
    const reason = result.failure.reason;
    return {
      ok: false,
      failure: {
        reason: reason === 'malformed' ? 'invalid_stream' : reason,
        phase: result.failure.phase,
      },
      receipt: result.receipt,
    };
  }

  /**
   * Private low-level Docker exec transport shared by the console, telemetry
   * and player-read lanes. `beforeStart` (ordered confirmation / dispatch intent)
   * and `assertStartAllowed` (synchronous start-edge gate) are mandatory and
   * this method fails closed without creating or starting any exec when either
   * is omitted, so no lane can reach `exec.start` without a start-edge gate.
   */
  private async executeRconExecTransport(
    target: ConsoleTarget,
    argv: readonly string[],
    spec: RconExecMode,
    options: ConsoleTransportOptions,
  ): Promise<RconExecResult> {
    const signal = options.signal;
    const ticket = options.ticket;
    const container = this.docker.getContainer(target.localContainerId);
    let runIdentity: string | null = null;
    let execId: string | null = null;

    const issueReceipt = (
      phase: ExecutionReceiptPhase,
      startInvoked: boolean,
      exitCode: number | null = null,
    ): ExecutionReceipt =>
      mintTrustedExecutionReceipt({
        ticket,
        runIdentity,
        execId,
        phase,
        startInvoked,
        exitCode,
      });

    if (
      !isBeforeStartCallback(options.beforeStart) ||
      !isStartGateCallback(options.assertStartAllowed)
    ) {
      return {
        ok: false,
        failure: { reason: 'authorization_unavailable', phase: 'not_started' },
        receipt: issueReceipt('NEVER_INVOKED', false),
      };
    }

    let expectation: RuntimeTargetExpectation;
    try {
      const resolved = await this.buildRuntimeExpectation(
        target.serverId,
        target.localContainerId,
        signal,
      );
      if (!resolved.ok) {
        return {
          ok: false,
          failure: { reason: 'target_changed', phase: 'not_started' },
          receipt: issueReceipt('NEVER_INVOKED', false),
        };
      }
      expectation = resolved.expectation;
    } catch (error) {
      return {
        ok: false,
        failure: this.parseConsoleTransportFailure(error, 'not_started', 'not_started'),
        receipt: issueReceipt('NEVER_INVOKED', false),
      };
    }

    let boundTuple: RuntimeTargetTuple;
    try {
      const evaluated = await this.inspectRuntimeTuple(container, expectation, signal);
      if (!evaluated.ok) {
        return {
          ok: false,
          failure: { reason: 'target_changed', phase: 'not_started' },
          receipt: issueReceipt('NEVER_INVOKED', false),
        };
      }
      boundTuple = evaluated.tuple;
      if (options.expectedRunIdentity !== undefined) {
        const expectedNanos = parseDockerStartedAtUtcNanos(options.expectedRunIdentity);
        if (expectedNanos === null || expectedNanos !== boundTuple.startedAt) {
          return {
            ok: false,
            failure: { reason: 'target_changed', phase: 'not_started' },
            receipt: issueReceipt('NEVER_INVOKED', false),
          };
        }
      }
      runIdentity = boundTuple.startedAt;
    } catch (error) {
      return {
        ok: false,
        failure: this.parseConsoleTransportFailure(error, 'not_started', 'not_started'),
        receipt: issueReceipt('NEVER_INVOKED', false),
      };
    }

    let exec: Dockerode.Exec;
    try {
      exec = await this.awaitWithTransportSignal(
        container.exec({
          AttachStdin: false,
          AttachStdout: true,
          AttachStderr: true,
          Tty: false,
          Privileged: false,
          User: CONSOLE_RCON_EXEC_USER,
          Cmd: [...argv],
          abortSignal: signal,
        }),
        signal,
      );
      // SAFETY: Dockerode Exec exposes the daemon-local exec id consumed as receipt binding.
      const rawId = (exec as { id?: string }).id;
      execId = rawId !== undefined && rawId.length > 0 ? rawId : null;
      if (execId === null) {
        return {
          ok: false,
          failure: { reason: 'target_changed', phase: 'not_started' },
          receipt: issueReceipt('NEVER_INVOKED', false),
        };
      }
    } catch (error) {
      return {
        ok: false,
        failure: this.parseConsoleTransportFailure(error, 'not_started', 'not_started'),
        receipt: issueReceipt('NEVER_INVOKED', false),
      };
    }

    await options.beforeStart();

    if (signal.aborted) {
      return {
        ok: false,
        failure: { reason: 'timeout', phase: 'not_started' },
        receipt: issueReceipt('NEVER_INVOKED', false),
      };
    }

    try {
      const rechecked = await this.inspectRuntimeTuple(container, expectation, signal);
      if (!rechecked.ok || !sameRuntimeTargetTuple(boundTuple, rechecked.tuple)) {
        return {
          ok: false,
          failure: { reason: 'target_changed', phase: 'not_started' },
          receipt: issueReceipt('NEVER_INVOKED', false),
        };
      }
    } catch (error) {
      return {
        ok: false,
        failure: this.parseConsoleTransportFailure(error, 'not_started', 'not_started'),
        receipt: issueReceipt('NEVER_INVOKED', false),
      };
    }

    try {
      options.assertStartAllowed();
    } catch (error) {
      const reason: ConsoleFailureReason =
        error instanceof ConsoleStartGateError
          ? error.reason === 'stale_authorization'
            ? 'authorization_stale'
            : error.reason === 'session_expired'
              ? 'session_expired'
              : error.reason === 'unavailable'
                ? 'authorization_unavailable'
                : error.reason
          : 'authorization_unavailable';
      return {
        ok: false,
        failure: { reason, phase: 'not_started' },
        receipt: issueReceipt('NEVER_INVOKED', false),
      };
    }

    let stream: Readable;
    try {
      const rawStart = exec.start({
        Detach: false,
        Tty: false,
        abortSignal: signal,
      });
      // SAFETY: Dockerode Exec.start resolves the multiplexed readable stream contract
      // consumed by consumeConsoleStream; wrappers in tests may expose it synchronously.
      const startOperation = Promise.resolve(rawStart as Readable | Promise<Readable>);
      void startOperation.then(
        (lateStream) => {
          if (signal.aborted) this.destroyConsoleStream(lateStream);
        },
        () => undefined,
      );
      stream = await this.awaitWithTransportSignal(startOperation, signal);
    } catch (error) {
      return {
        ok: false,
        failure: this.parseConsoleTransportFailure(error, 'unknown', 'unknown'),
        receipt: issueReceipt('OUTCOME_UNKNOWN', true),
      };
    }

    const parser = new DockerMultiplexParser(
      options.stdoutLimitBytes,
      spec.mode === 'playerRead' ? PLAYER_READ_RAW_LIMIT_BYTES : CONSOLE_RAW_LIMIT_BYTES,
    );
    try {
      const consumption = await this.consumeConsoleStream(stream, parser, signal);
      if (consumption.status === 'timeout') {
        return {
          ok: false,
          failure: { reason: 'timeout', phase: 'unknown' },
          receipt: issueReceipt('OUTCOME_UNKNOWN', true),
        };
      }
      if (consumption.status === 'invalid') {
        return {
          ok: false,
          failure: { reason: 'invalid_stream', phase: 'unknown' },
          receipt: issueReceipt('OUTCOME_UNKNOWN', true),
        };
      }

      let parsed: ReturnType<DockerMultiplexParser['finish']>;
      try {
        parsed = parser.finish();
      } catch {
        return {
          ok: false,
          failure: { reason: 'invalid_stream', phase: 'unknown' },
          receipt: issueReceipt('OUTCOME_UNKNOWN', true),
        };
      }

      let inspect: ConsoleExecInspect;
      try {
        // SAFETY: Dockerode Exec.inspect produces the terminal-state fields consumed below:
        // Running must be false and ExitCode must be an integer before output is accepted.
        inspect = (await this.awaitWithTransportSignal(
          exec.inspect({ abortSignal: signal }),
          signal,
        )) as ConsoleExecInspect;
      } catch (error) {
        return {
          ok: false,
          failure: this.parseConsoleTransportFailure(error, 'unknown', 'unknown'),
          receipt: issueReceipt('OUTCOME_UNKNOWN', true),
        };
      }

      const exitCode = inspect.ExitCode;
      if (
        inspect.Running !== false ||
        exitCode === null ||
        exitCode === undefined ||
        !Number.isInteger(exitCode)
      ) {
        return {
          ok: false,
          failure: { reason: 'rcon_failed', phase: 'unknown' },
          receipt: issueReceipt('OUTCOME_UNKNOWN', true),
        };
      }
      const receipt = issueReceipt('EXIT_CONFIRMED', true, exitCode);
      if (exitCode === 124 || exitCode === 137) {
        return {
          ok: false,
          failure: { reason: 'timeout', phase: 'finished' },
          receipt,
        };
      }
      if (exitCode !== 0) {
        return {
          ok: false,
          failure: { reason: 'rcon_failed', phase: 'finished' },
          receipt,
        };
      }
      if (parsed.stderrBytes > 0 || parsed.stdoutBytes === 0) {
        return {
          ok: false,
          failure: { reason: 'rcon_failed', phase: 'finished' },
          receipt,
        };
      }

      let successValue: RconExecSuccessValue;
      if (spec.mode === 'playerRead') {
        // Bounded raw stdout stays inside the strict A1 parser; truncated,
        // foreign or oversized output yields malformed before any snapshot.
        const snapshot = parsePlayerReadSnapshot(spec.operation, parsed.stdout, parsed.truncated);
        if (snapshot === null) {
          return {
            ok: false,
            failure: { reason: 'malformed', phase: 'finished' },
            receipt,
          };
        }
        successValue = { mode: 'playerRead', snapshot };
      } else {
        const formatted = formatConsoleOutput(parsed);
        if (hasReservedRconWarning(formatted.output)) {
          return {
            ok: false,
            failure: { reason: 'rcon_failed', phase: 'finished' },
            receipt,
          };
        }
        successValue = { mode: 'console', output: formatted };
      }
      // Post-reply runtime identity: a fresh inspect with the exact same tuple
      // (including StartedAt run identity) is required before releasing output.
      try {
        const postReply = await this.inspectRuntimeTuple(container, expectation, signal);
        if (!postReply.ok || !sameRuntimeTargetTuple(boundTuple, postReply.tuple)) {
          return {
            ok: false,
            failure: { reason: 'target_changed', phase: 'finished' },
            receipt,
          };
        }
      } catch (error) {
        return {
          ok: false,
          failure: this.parseConsoleTransportFailure(error, 'finished', 'finished'),
          receipt,
        };
      }
      return { ok: true, value: successValue, receipt };
    } finally {
      this.destroyConsoleStream(stream);
    }
  }

  /**
   * Runtime target identity inspection used by the telemetry lane. Runs the
   * same shared matcher as the console transport against the trusted bind
   * derivation and the daemon image ID of the configured image reference.
   */
  async inspectRuntimeTarget(
    serverId: string,
    containerId: string,
    signal?: AbortSignal,
  ): Promise<RuntimeTargetInspectResult> {
    const effectiveSignal = signal ?? new AbortController().signal;
    let expectation: RuntimeTargetExpectation;
    try {
      const resolved = await this.buildRuntimeExpectation(serverId, containerId, effectiveSignal);
      if (!resolved.ok) return { ok: false, reason: 'unsupported' };
      expectation = resolved.expectation;
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
    try {
      const container = this.docker.getContainer(containerId);
      const evaluated = await this.inspectRuntimeTuple(container, expectation, effectiveSignal);
      if (!evaluated.ok) {
        return {
          ok: false,
          reason: evaluated.reason === 'image_unapproved' ? 'unsupported' : 'target_changed',
        };
      }
      return { ok: true, tuple: evaluated.tuple };
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
  }

  /**
   * Live player-read runtime proof inspection (B2 design §2.2/§2.3). Reads the
   * exact managed runtime tuple and projects the player-only startup envelope
   * from the same inspect in memory, recomputing the keyed HMAC/SHA-256
   * commitment and comparing it to the sealed enrollment digest. Only typed
   * results leave this method; raw inspect, env values and key material are
   * never returned, stored or logged.
   */
  async inspectPlayerReadRuntime(
    input: PlayerReadRuntimeInspectInput,
    signal?: AbortSignal,
  ): Promise<PlayerReadRuntimeInspectResult> {
    const effectiveSignal = signal ?? new AbortController().signal;
    const { serverId, containerId, runContext, startupEnvelopeDigest, hmacKey } = input;
    if (runContext.serverId !== serverId || runContext.containerId !== containerId) {
      return { ok: false, reason: 'enrollment_mismatch' };
    }
    if (
      hmacKey === null ||
      !(hmacKey instanceof Uint8Array) ||
      hmacKey.length !== 32 ||
      !/^[0-9a-f]{64}$/u.test(startupEnvelopeDigest)
    ) {
      return { ok: false, reason: 'unsupported' };
    }
    let expectation: RuntimeTargetExpectation;
    try {
      const resolved = await this.buildRuntimeExpectation(serverId, containerId, effectiveSignal);
      if (!resolved.ok) return { ok: false, reason: 'unsupported' };
      expectation = resolved.expectation;
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
    let raw: unknown;
    let tuple: RuntimeTargetTuple;
    try {
      const container = this.docker.getContainer(containerId);
      raw = await this.awaitWithTransportSignal(
        container.inspect({ abortSignal: effectiveSignal }),
        effectiveSignal,
      );
      const evaluated = evaluateRuntimeTarget(raw, expectation);
      if (!evaluated.ok) {
        return {
          ok: false,
          reason: evaluated.reason === 'image_unapproved' ? 'unsupported' : 'target_changed',
        };
      }
      tuple = evaluated.tuple;
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
    if (tuple.serverLabel !== runContext.serverId || tuple.containerId !== runContext.containerId) {
      return { ok: false, reason: 'target_changed' };
    }
    if (tuple.startedAt !== runContext.startedAt || tuple.imageId !== runContext.imageId) {
      return { ok: false, reason: 'target_changed' };
    }
    const envelope = projectStartupEnvelopeV1(raw);
    if (envelope === null) return { ok: false, reason: 'unsupported' };
    const digest = computeStartupEnvelopeDigestV1({
      runContext,
      envelope,
      hmacKey,
    });
    if (digest === null) return { ok: false, reason: 'unsupported' };
    if (digest !== startupEnvelopeDigest) return { ok: false, reason: 'enrollment_mismatch' };
    return { ok: true, tuple };
  }

  async openManagedLogStream(
    target: ConsoleTarget,
    signal: AbortSignal,
  ): Promise<ManagedLogStreamOpenResult> {
    const container = this.docker.getContainer(target.localContainerId);
    let runIdentity: string;

    try {
      const resolved = await this.buildRuntimeExpectation(
        target.serverId,
        target.localContainerId,
        signal,
      );
      if (!resolved.ok) return { ok: false, reason: 'source_unavailable' };
      const raw = await this.awaitWithTransportSignal(
        container.inspect({ abortSignal: signal }),
        signal,
      );
      const evaluated = evaluateRuntimeTarget(raw, resolved.expectation);
      if (!evaluated.ok) {
        return {
          ok: false,
          reason: evaluated.reason === 'image_unapproved' ? 'unsupported' : 'target_changed',
        };
      }
      // SAFETY: the shared matcher validated HostConfig.LogConfig.Type is a
      // non-empty string; the supported-driver gate reads only that field.
      const driver = (raw as { HostConfig?: { LogConfig?: { Type?: unknown } } }).HostConfig
        ?.LogConfig?.Type;
      if (!isSupportedLogDriver(driver)) {
        return { ok: false, reason: 'source_unavailable' };
      }
      runIdentity = evaluated.tuple.startedAt;
    } catch (error) {
      return { ok: false, reason: this.parseLogStreamOpenFailure(error) };
    }

    let stream: Readable;
    try {
      // SAFETY: Dockerode Container.logs with follow=true resolves a Node readable;
      // wrappers in tests may expose the stream synchronously.
      const rawLogs = container.logs({
        follow: true,
        tail: 0,
        stdout: true,
        stderr: true,
        timestamps: false,
        abortSignal: signal,
      });
      // SAFETY: Dockerode logs returns either a readable or a promise of one; the
      // wrapper narrows the two representations produced by the daemon/modem layer.
      const openOperation = Promise.resolve(rawLogs as Readable | Promise<Readable>);
      void openOperation.then(
        (lateStream) => {
          if (signal.aborted) this.destroyConsoleStream(lateStream);
        },
        () => undefined,
      );
      stream = await this.awaitWithTransportSignal(openOperation, signal);
    } catch (error) {
      return { ok: false, reason: this.parseLogStreamOpenFailure(error) };
    }

    try {
      stream.pause();
    } catch {
      this.destroyConsoleStream(stream);
      return { ok: false, reason: 'source_unavailable' };
    }

    const handle: ManagedLogStreamHandle = Object.freeze({
      stream,
      destroy: () => {
        this.destroyConsoleStream(stream);
      },
    });
    return { ok: true, handle, runIdentity };
  }

  private decodeDockerLogPayload(buffer: Buffer): string {
    const chunks: Buffer[] = [];
    let offset = 0;
    while (offset + 8 <= buffer.length) {
      const stream = buffer[offset];
      if (stream !== 1 && stream !== 2) break;
      const length = buffer.readUInt32BE(offset + 4);
      if (length <= 0 || offset + 8 + length > buffer.length) break;
      chunks.push(buffer.subarray(offset + 8, offset + 8 + length));
      offset += 8 + length;
    }
    if (chunks.length === 0) return buffer.toString('utf8');
    return Buffer.concat(chunks).toString('utf8');
  }

  private parseLogStreamOpenFailure(error: unknown): 'target_changed' | 'source_unavailable' {
    if (
      error instanceof ConsoleDeadlineSignal ||
      this.isDaemonUnreachable(error) ||
      this.isStatusCode(error, 502) ||
      this.isStatusCode(error, 503) ||
      this.isStatusCode(error, 504)
    ) {
      return 'source_unavailable';
    }
    if (this.isStatusCode(error, 404) || this.isStatusCode(error, 409)) {
      return 'target_changed';
    }
    return 'source_unavailable';
  }

  /* eslint-disable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
  private async inspectRuntimeTuple(
    container: Dockerode.Container,
    expectation: RuntimeTargetExpectation,
    signal: AbortSignal,
  ): Promise<RuntimeTargetEvaluation> {
    const raw = await this.awaitWithTransportSignal(
      container.inspect({ abortSignal: signal }),
      signal,
    );
    return evaluateRuntimeTarget(raw, expectation);
  }

  private async resolveApprovedImageId(signal: AbortSignal): Promise<string | null> {
    const dockerConfig = this.readDockerConfig();
    const raw = await this.awaitWithTransportSignal(
      Promise.resolve(this.docker.getImage(dockerConfig.image).inspect()),
      signal,
    );
    if (typeof raw !== 'object' || raw === null) return null;
    // SAFETY: Dockerode Image.inspect resolves the daemon image inspect whose
    // Id is the immutable sha256 image ID; only that field is read here.
    const id = (raw as { Id?: unknown }).Id;
    return typeof id === 'string' && CANONICAL_IMAGE_ID.test(id) ? id : null;
  }

  private async buildRuntimeExpectation(
    serverId: string,
    containerId: string,
    signal: AbortSignal,
  ): Promise<
    | Readonly<{ ok: true; expectation: RuntimeTargetExpectation }>
    | Readonly<{ ok: false; reason: 'unsupported' }>
  > {
    const dockerConfig = this.readDockerConfig();
    const dataBindSource = this.resolveDataDir(dockerConfig.mcDataBindSource, serverId);
    const approvedImageId = await this.resolveApprovedImageId(signal);
    if (approvedImageId === null) return { ok: false, reason: 'unsupported' };
    return { ok: true, expectation: { serverId, containerId, dataBindSource, approvedImageId } };
  }

  private awaitWithTransportSignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
      void operation.catch(() => undefined);
      throw new ConsoleDeadlineSignal();
    }

    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(new ConsoleDeadlineSignal());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      void operation.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }

  private consumeConsoleStream(
    stream: Readable,
    parser: DockerMultiplexParser,
    signal: AbortSignal,
  ): Promise<ConsoleStreamConsumption> {
    return new Promise<ConsoleStreamConsumption>((resolve) => {
      let settled = false;

      const cleanup = () => {
        stream.removeListener('data', onData);
        stream.removeListener('end', onEnd);
        stream.removeListener('close', onClose);
        stream.removeListener('error', onError);
        stream.removeListener('aborted', onAborted);
        signal.removeEventListener('abort', onDeadline);
      };

      const finish = (result: ConsoleStreamConsumption) => {
        if (settled) return;
        settled = true;
        cleanup();
        stream.on('error', () => undefined);
        resolve(result);
      };

      const onData = (chunk: Buffer | string) => {
        const bufferChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        try {
          parser.push(bufferChunk);
        } catch {
          this.destroyConsoleStream(stream);
          finish({ status: 'invalid' });
        }
      };
      const onEnd = () => finish({ status: 'ended' });
      const onClose = () => finish({ status: 'invalid' });
      const onError = () => finish({ status: 'invalid' });
      const onAborted = () => finish({ status: 'invalid' });
      const onDeadline = () => {
        this.destroyConsoleStream(stream);
        finish({ status: 'timeout' });
      };

      if (signal.aborted) {
        this.destroyConsoleStream(stream);
        finish({ status: 'timeout' });
        return;
      }

      stream.on('data', onData);
      stream.on('end', onEnd);
      stream.on('close', onClose);
      stream.on('error', onError);
      stream.on('aborted', onAborted);
      signal.addEventListener('abort', onDeadline, { once: true });
    });
  }

  private destroyConsoleStream(stream: Readable): void {
    try {
      stream.destroy();
    } catch {
      // best-effort cleanup; the stream may already be closed
    }
  }

  private parseConsoleTransportFailure(
    error: unknown,
    phase: ConsoleFailurePhase,
    notFoundPhase: ConsoleFailurePhase,
  ): TransportFailure {
    if (error instanceof ConsoleDeadlineSignal) {
      return { reason: 'timeout', phase };
    }
    if (
      this.isDaemonUnreachable(error) ||
      this.isStatusCode(error, 502) ||
      this.isStatusCode(error, 503) ||
      this.isStatusCode(error, 504)
    ) {
      return { reason: 'daemon_unavailable', phase };
    }
    if (this.isStatusCode(error, 404) || this.isStatusCode(error, 409)) {
      return { reason: 'target_changed', phase: notFoundPhase };
    }
    if (this.isStatusCode(error, 500)) {
      return { reason: 'target_changed', phase };
    }
    return { reason: 'rcon_failed', phase };
  }

  private validateRconCommand(command: readonly string[]): void {
    if (!Array.isArray(command) || command.length === 0) {
      throw new RconUnavailableError('RCON command rejected');
    }

    if (command.length > RCON_MAX_ARG_COUNT) {
      throw new RconUnavailableError('RCON command rejected');
    }

    let totalBytes = 0;

    for (const arg of command) {
      if (!isNonEmptyString(arg)) {
        throw new RconUnavailableError('RCON command rejected');
      }

      if (/[\0\r\n]/.test(arg)) {
        throw new RconUnavailableError('RCON command rejected');
      }

      totalBytes += Buffer.byteLength(arg, 'utf8');

      if (totalBytes > RCON_MAX_TOTAL_BYTES) {
        throw new RconUnavailableError('RCON command rejected');
      }
    }
  }

  private async drainExecStream(stream: Readable, abortController: AbortController): Promise<void> {
    const { promise, resolve, reject } = deferred<void>();

    const onAbort = () => {
      try {
        stream.destroy();
      } catch {
        // ignore secondary cleanup errors
      }
      reject(new Error('RCON exec timeout'));
    };

    if (abortController.signal.aborted) {
      onAbort();
      return promise;
    }

    abortController.signal.addEventListener('abort', onAbort, { once: true });

    stream.on('data', () => {
      // discard output; never buffer or log
    });

    stream.on('end', () => {
      abortController.signal.removeEventListener('abort', onAbort);
      resolve();
    });

    stream.on('error', (error: Error) => {
      abortController.signal.removeEventListener('abort', onAbort);
      reject(error);
    });

    return promise;
  }

  async removeContainer(containerId: string, force = false): Promise<void> {
    try {
      await this.docker.getContainer(containerId).remove({ force });
    } catch (error) {
      if (this.isStatusCode(error, 404)) return; // already removed, treat as idempotent success
      this.handleDockerError(error, 'container');
    }
  }

  async createRestoreContainer(spec: RestoreContainerSpec): Promise<string> {
    try {
      const container = await this.docker.createContainer({
        name: spec.name,
        Image: spec.image,
        Cmd: [...spec.cmd],
        Env: Object.entries(spec.env).map(([key, value]) => `${key}=${value}`),
        Labels: { ...spec.labels },
        User: '1000:1000',
        AttachStdout: false,
        AttachStderr: false,
        Tty: false,
        OpenStdin: false,
        HostConfig: {
          Binds: [...spec.binds],
          NetworkMode: 'none',
          CapAdd: [],
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges'],
          ReadonlyRootfs: true,
          Privileged: false,
          Memory: spec.memoryBytes,
          NanoCpus: spec.nanoCpus,
          PidsLimit: spec.pidsLimit,
          AutoRemove: false,
          Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=16m,mode=1777' },
        },
      });
      return container.id;
    } catch (error) {
      this.handleDockerError(error, 'container');
    }
  }

  async waitRestoreContainer(containerId: string, timeoutMs: number): Promise<RestoreAgentWait> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const result = await this.docker.getContainer(containerId).wait({
        condition: 'not-running',
        abortSignal: controller.signal,
      });
      // SAFETY: Dockerode Container.wait resolves the daemon's WaitResponse with
      // StatusCode; the optional shape is the documented Docker API field.
      const statusCode = Number((result as { StatusCode?: number }).StatusCode ?? -1);
      if (!Number.isFinite(statusCode) || statusCode < 0) {
        throw new ServiceUnavailableException('Container exit proof unavailable');
      }
      return { exitCode: statusCode };
    } catch (error) {
      if (controller.signal.aborted) {
        try {
          await this.docker.getContainer(containerId).stop({ t: 0 });
        } catch {
          // The timeout proof is authoritative; removal is attempted by the caller.
        }
        throw new ServiceUnavailableException('Container operation exceeded its deadline');
      }
      if (error instanceof ServiceUnavailableException) throw error;
      this.handleDockerError(error, 'container');
    } finally {
      clearTimeout(timer);
    }
  }

  async inspectRestoreContainer(containerId: string): Promise<RestoreContainerInspect> {
    try {
      // SAFETY: Dockerode Container.inspect returns the documented Docker inspect
      // object; this method reads only the named optional fields below.
      const info = (await this.docker.getContainer(containerId).inspect()) as {
        Id: string;
        Config?: { Image?: string; Labels?: Record<string, string>; Env?: string[] };
        HostConfig?: {
          Binds?: string[];
        };
        Mounts?: Array<{ Type?: string; Source?: string; Destination?: string; RW?: boolean }>;
        State?: {
          Running?: boolean;
          Status?: string;
          StartedAt?: string;
          Pid?: number;
          ExitCode?: number;
        };
      };
      const envEntries: Record<string, string> = {};
      for (const entry of info.Config?.Env ?? []) {
        const separator = entry.indexOf('=');
        if (separator > 0) envEntries[entry.slice(0, separator)] = entry.slice(separator + 1);
      }
      return {
        id: info.Id,
        image: info.Config?.Image ?? '',
        labels: info.Config?.Labels ?? {},
        env: envEntries,
        mounts: (info.Mounts ?? [])
          .filter(
            (mount): mount is { Source: string; Destination: string; RW?: boolean } =>
              (mount.Type === undefined || mount.Type === 'bind') &&
              typeof mount.Source === 'string' &&
              typeof mount.Destination === 'string',
          )
          .map((mount) => ({
            source: mount.Source,
            destination: mount.Destination,
            rw: mount.RW === true,
          })),
        running: info.State?.Running === true,
        status: info.State?.Status ?? '',
        startedAt: info.State?.StartedAt ?? '',
        pid: Number(info.State?.Pid ?? 0),
        exitCode: Number(info.State?.ExitCode ?? 0),
      };
    } catch (error) {
      this.handleDockerError(error, 'container');
    }
  }

  async readRestoreContainerLogs(
    containerId: string,
    since: string,
    maxBytes = 64 * 1024,
  ): Promise<string> {
    try {
      const raw = await this.docker.getContainer(containerId).logs({
        follow: false,
        stdout: true,
        stderr: true,
        timestamps: true,
        tail: 200,
        since: Math.floor(new Date(since).getTime() / 1000),
      });
      const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
      return this.decodeDockerLogPayload(buffer.subarray(0, maxBytes));
    } catch (error) {
      this.handleDockerError(error, 'container');
    }
  }

  async findManagedContainer(serverId: string): Promise<ManagedContainerLookupResult> {
    try {
      // SAFETY: Dockerode listContainers returns entries with the Id and State fields
      // consumed below.
      const containers = (await this.docker.listContainers({
        all: true,
        filters: { label: [`minepanel.server-id=${serverId}`, 'minepanel.managed=true'] },
      })) as ContainerSummaryCandidate[];

      if (containers.length === 0) {
        return null;
      }

      const container = containers[0];
      const id = isNonEmptyString(container.Id) ? container.Id : '';
      if (!id) {
        Logger.warn('Managed container lookup returned an entry without an id', 'DockerService');
        return null;
      }

      return { id, running: container.State === 'running' };
    } catch (error) {
      if (
        this.isDaemonUnreachable(error) ||
        this.isStatusCode(error, 502) ||
        this.isStatusCode(error, 503) ||
        this.isStatusCode(error, 504)
      ) {
        return { unavailable: true };
      }

      // Any other lookup failure prevents confirming absence, so treat it as
      // unavailable rather than risk deleting a tracked row or orphaning a container.
      return { unavailable: true };
    }
  }

  async checkBackupQuiescence(
    serverId: string,
    expectedContainerId: string | null,
  ): Promise<BackupQuiescenceResult> {
    let candidates: ContainerSummaryCandidate[];
    try {
      // SAFETY: Dockerode listContainers returns entries with Id and State consumed below.
      candidates = (await this.docker.listContainers({
        all: true,
        filters: { label: [`minepanel.server-id=${serverId}`, 'minepanel.managed=true'] },
      })) as ContainerSummaryCandidate[];
    } catch (error) {
      if (
        this.isDaemonUnreachable(error) ||
        this.isStatusCode(error, 502) ||
        this.isStatusCode(error, 503) ||
        this.isStatusCode(error, 504)
      ) {
        return { ok: false, code: 'DOCKER_UNAVAILABLE' };
      }
      return { ok: false, code: 'STATE_UNCERTAIN' };
    }

    if (candidates.length > 1) return { ok: false, code: 'STATE_UNCERTAIN' };
    if (candidates.length === 1) {
      const id = isNonEmptyString(candidates[0].Id) ? candidates[0].Id : '';
      if (!id) return { ok: false, code: 'STATE_UNCERTAIN' };
      if (expectedContainerId === null || id !== expectedContainerId) {
        return { ok: false, code: 'TARGET_MISMATCH' };
      }
    } else if (expectedContainerId !== null) {
      // the tracked container is gone and no managed candidate exists: the panel
      // cannot prove the data path is quiescent, so fail closed
      return { ok: false, code: 'TARGET_MISMATCH' };
    }

    if (expectedContainerId === null) return { ok: true };

    let info: {
      Id?: unknown;
      Config?: { Labels?: Record<string, string> };
      State?: {
        Running?: unknown;
        Paused?: unknown;
        Restarting?: unknown;
        Status?: unknown;
      };
      HostConfig?: { Binds?: unknown };
    };
    try {
      // SAFETY: Dockerode Container.inspect returns the container contract consumed below.
      info = (await this.docker.getContainer(expectedContainerId).inspect()) as typeof info;
    } catch (error) {
      if (
        this.isDaemonUnreachable(error) ||
        this.isStatusCode(error, 502) ||
        this.isStatusCode(error, 503) ||
        this.isStatusCode(error, 504)
      ) {
        return { ok: false, code: 'DOCKER_UNAVAILABLE' };
      }
      return { ok: false, code: 'STATE_UNCERTAIN' };
    }

    if (info.Id !== expectedContainerId) return { ok: false, code: 'TARGET_MISMATCH' };
    const labels = info.Config?.Labels;
    if (labels?.['minepanel.managed'] !== 'true' || labels['minepanel.server-id'] !== serverId) {
      return { ok: false, code: 'TARGET_MISMATCH' };
    }

    const dockerConfig = this.readDockerConfig();
    const dataDir = this.resolveDataDir(dockerConfig.mcDataBindSource, serverId);
    const binds = info.HostConfig?.Binds;
    if (
      info.State?.Running !== false ||
      info.State?.Paused === true ||
      info.State?.Restarting === true ||
      (info.State?.Status !== 'exited' && info.State?.Status !== 'created') ||
      !Array.isArray(binds) ||
      binds.length !== 1 ||
      binds[0] !== `${dataDir}:/data`
    ) {
      return { ok: false, code: 'NOT_STOPPED' };
    }

    return { ok: true };
  }

  async verifyStoppedDataMount(
    serverId: string,
    expectedContainerId: string,
    expectedDataPath: string,
  ): Promise<{ ok: true; runId: string } | { ok: false; code: string }> {
    let candidates: ContainerSummaryCandidate[];
    try {
      // SAFETY: Dockerode listContainers returns entries with Id and State consumed below.
      candidates = (await this.docker.listContainers({
        all: true,
        filters: { label: [`minepanel.server-id=${serverId}`, 'minepanel.managed=true'] },
      })) as ContainerSummaryCandidate[];
    } catch (error) {
      if (
        this.isDaemonUnreachable(error) ||
        this.isStatusCode(error, 502) ||
        this.isStatusCode(error, 503) ||
        this.isStatusCode(error, 504)
      ) {
        return { ok: false, code: 'DAEMON_UNAVAILABLE' };
      }
      return { ok: false, code: 'STATE_UNCERTAIN' };
    }
    if (candidates.length !== 1) return { ok: false, code: 'TARGET_MISMATCH' };
    const candidateId = isNonEmptyString(candidates[0].Id) ? candidates[0].Id : '';
    if (candidateId !== expectedContainerId) return { ok: false, code: 'TARGET_MISMATCH' };
    let info: {
      Id?: unknown;
      Config?: { Labels?: Record<string, string> };
      Created?: unknown;
      State?: {
        Running?: unknown;
        Paused?: unknown;
        Restarting?: unknown;
        Dead?: unknown;
        Status?: unknown;
        StartedAt?: unknown;
      };
      HostConfig?: { Binds?: unknown };
    };
    try {
      // SAFETY: Dockerode inspect returns the Id/Config/State/HostConfig fields read below.
      info = (await this.docker.getContainer(expectedContainerId).inspect()) as typeof info;
    } catch (error) {
      if (
        this.isDaemonUnreachable(error) ||
        this.isStatusCode(error, 502) ||
        this.isStatusCode(error, 503) ||
        this.isStatusCode(error, 504)
      ) {
        return { ok: false, code: 'DAEMON_UNAVAILABLE' };
      }
      return { ok: false, code: 'STATE_UNCERTAIN' };
    }
    if (info.Id !== expectedContainerId) return { ok: false, code: 'TARGET_MISMATCH' };
    const labels = info.Config?.Labels;
    if (labels?.['minepanel.managed'] !== 'true' || labels['minepanel.server-id'] !== serverId) {
      return { ok: false, code: 'TARGET_MISMATCH' };
    }
    const state = info.State;
    const stopped =
      state?.Status === 'exited' || state?.Status === 'created'
        ? state?.Running === false &&
          state?.Paused !== true &&
          state?.Restarting !== true &&
          state?.Dead !== true
        : false;
    if (!stopped) return { ok: false, code: 'TARGET_RUNNING' };
    const workspace = `${expectedDataPath}/${serverId}`;
    const binds = info.HostConfig?.Binds;
    if (!Array.isArray(binds) || binds.length === 0) return { ok: false, code: 'BIND_MISMATCH' };
    let dataBinds = 0;
    for (const bind of binds) {
      const bindStr = String(bind);
      const parts = bindStr.split(':');
      if (parts.length < 2) return { ok: false, code: 'BIND_MISMATCH' };
      const source = parts[0] ?? '';
      const target = parts[1] ?? '';
      const mode = parts[2] ?? '';
      if (source === workspace || source.startsWith(`${workspace}/`)) {
        if (target !== '/data') return { ok: false, code: 'BIND_MISMATCH' };
      }
      if (target === '/data') {
        dataBinds += 1;
        if (source !== workspace) return { ok: false, code: 'BIND_MISMATCH' };
        const flags = mode.split(',');
        if (!flags.includes('rw') || flags.includes('ro'))
          return { ok: false, code: 'BIND_MISMATCH' };
      } else if (source === workspace || source.startsWith(`${workspace}/`)) {
        return { ok: false, code: 'BIND_MISMATCH' };
      }
    }
    if (dataBinds !== 1) return { ok: false, code: 'BIND_MISMATCH' };
    const startedAt = state?.StartedAt;
    const created = info.Created;
    const runId =
      startedAt !== undefined && startedAt !== '0001-01-01T00:00:00Z' && startedAt !== ''
        ? String(startedAt)
        : created !== undefined && created !== ''
          ? String(created)
          : '';
    if (runId === '') return { ok: false, code: 'STATE_UNCERTAIN' };
    return { ok: true, runId };
  }

  async inspectContainer(containerId: string): Promise<ContainerInspectState> {
    try {
      // SAFETY: Dockerode Container.inspect produces the container-state contract consumed
      // below: Id, Name, Config, and State members are read to build the response.
      const info = (await this.docker.getContainer(containerId).inspect()) as {
        Id: string;
        Name: string;
        Config?: { Image?: string };
        State?: {
          Status?: string;
          Running?: boolean;
          StartedAt?: string;
          FinishedAt?: string;
          ExitCode?: number;
          OOMKilled?: boolean;
        };
        RestartCount?: number;
      };

      return {
        id: info.Id,
        name: info.Name,
        image: info.Config?.Image ?? '',
        status: info.State?.Status ?? '',
        running: info.State?.Running ?? false,
        restartCount: info.RestartCount ?? 0,
        startedAt: info.State?.StartedAt ?? '',
        finishedAt: info.State?.FinishedAt ?? '',
        exitCode: info.State?.ExitCode ?? 0,
        oomKilled: info.State?.OOMKilled ?? false,
      };
    } catch (error) {
      this.handleDockerError(error, 'container');
    }
  }

  /**
   * Bounded run-evidence inspect for Item 14 D-8 backup proof (design §3):
   * returns only the managed labels, run state tuple, restart policy and PID
   * needed by `evaluateD8BackupEvidence`. No env, paths or config is read.
   */
  async inspectContainerRunEvidence(containerId: string): Promise<ContainerRunEvidence> {
    try {
      // SAFETY: Dockerode Container.inspect returns the documented Docker
      // inspect object; only the named optional fields below are read.
      const info = (await this.docker.getContainer(containerId).inspect()) as {
        Id?: string;
        Config?: { Labels?: Record<string, string> };
        HostConfig?: { RestartPolicy?: { Name?: string } };
        State?: {
          Status?: string;
          Running?: boolean;
          Paused?: boolean;
          Restarting?: boolean;
          Dead?: boolean;
          Pid?: number;
          StartedAt?: string;
          FinishedAt?: string;
        };
      };
      const labels = info.Config?.Labels ?? {};
      const state = info.State ?? {};
      return {
        id: info.Id ?? '',
        managedLabel: labels['minepanel.managed'] ?? null,
        serverIdLabel: labels['minepanel.server-id'] ?? null,
        status: state.Status ?? '',
        running: state.Running ?? false,
        paused: state.Paused ?? false,
        restarting: state.Restarting ?? false,
        dead: state.Dead ?? false,
        pid: state.Pid ?? 0,
        restartPolicyName: info.HostConfig?.RestartPolicy?.Name ?? '',
        startedAt: state.StartedAt ?? '',
        finishedAt: state.FinishedAt ?? '',
      };
    } catch (error) {
      this.handleDockerError(error, 'container');
    }
  }

  async getHostInfo(): Promise<HostInfo> {
    const toMb = (value: number | null | undefined): number | null => {
      if (!isFiniteInteger(value) || value <= 0) {
        return null;
      }

      return Math.floor(value / 1024 / 1024);
    };

    try {
      // SAFETY: Dockerode info returns the object whose inspected fields are consumed
      // by isDockerInfo below.
      const info = (await this.docker.info()) as DockerInfoInput;
      if (!isDockerInfo(info)) {
        return { totalRamMb: null, cpuCount: null };
      }

      return {
        totalRamMb: toMb(info.MemTotal),
        cpuCount: isFiniteInteger(info.NCPU) && info.NCPU > 0 ? info.NCPU : null,
      };
    } catch (error) {
      this.handleDockerError(error, 'host');
    }
  }

  getHostFreeMemoryMb(): number | null {
    try {
      const bytes = os.freemem();

      if (!isFiniteInteger(bytes) || bytes < 0 || bytes > Number.MAX_SAFE_INTEGER) {
        return null;
      }

      return Math.floor(bytes / 1024 / 1024);
    } catch {
      return null;
    }
  }

  async getHostDiskInfo(): Promise<DiskInfo> {
    const config = this.readDockerConfig();

    const isValidStatfsField = (value: number | null | undefined): value is number =>
      isFiniteInteger(value) && value >= 0;

    try {
      const stats = await fs.statfs(config.mcDataPath);

      if (
        !isValidStatfsField(stats.bsize) ||
        stats.bsize <= 0 ||
        !isValidStatfsField(stats.blocks) ||
        !isValidStatfsField(stats.bavail) ||
        stats.bavail > stats.blocks
      ) {
        Logger.warn('Invalid statfs output from Docker volume', 'DockerService');

        return { totalDiskMb: null, freeDiskMb: null };
      }

      const total = stats.blocks * stats.bsize;
      const free = stats.bavail * stats.bsize;

      if (!Number.isFinite(total) || !Number.isFinite(free)) {
        Logger.warn('Invalid statfs output from Docker volume', 'DockerService');

        return { totalDiskMb: null, freeDiskMb: null };
      }

      return {
        totalDiskMb: Math.floor(total / 1024 / 1024),
        freeDiskMb: Math.floor(free / 1024 / 1024),
      };
    } catch {
      Logger.warn('Failed to read host disk info', 'DockerService');

      return { totalDiskMb: null, freeDiskMb: null };
    }
  }

  private readDockerConfig(): DockerConfig {
    const rawMcDataPath = this.configService.get<string>('MC_DATA_PATH', '/mc-data');
    // compose mounts MC_DATA_PATH_HOST at the fixed /mc-data, so a value that
    // changes under trim() would make statfs measure a different directory
    if (rawMcDataPath !== rawMcDataPath.trim()) {
      throw new BadRequestException('MC_DATA_PATH must not have surrounding whitespace');
    }
    const mcDataPath = rawMcDataPath.trim();
    if (!mcDataPath) throw new BadRequestException('MC_DATA_PATH is not configured');
    if (!path.isAbsolute(mcDataPath)) {
      throw new BadRequestException('MC_DATA_PATH must be an absolute path');
    }
    if (mcDataPath.split(/[\\/]+/).some((seg) => seg === '.' || seg === '..')) {
      throw new BadRequestException('MC_DATA_PATH must not contain . or .. segments');
    }

    // Host-side bind source for Minecraft containers. Defaults to the container
    // path (single-directory deployments); Compose overrides it with
    // MC_DATA_PATH_HOST so a Windows host path is passed verbatim to the daemon
    // (Docker Desktop translates it) instead of failing path.isAbsolute.
    const rawBindSource = this.configService.get<string>('MC_DATA_BIND_SOURCE', mcDataPath);
    if (rawBindSource !== rawBindSource.trim()) {
      throw new BadRequestException('MC_DATA_BIND_SOURCE must not have surrounding whitespace');
    }
    const mcDataBindSource = rawBindSource.trim();
    if (!mcDataBindSource) {
      throw new BadRequestException('MC_DATA_BIND_SOURCE is not configured');
    }
    if (mcDataBindSource.split(/[\\/]+/).some((seg) => seg === '.' || seg === '..')) {
      throw new BadRequestException('MC_DATA_BIND_SOURCE must not contain . or .. segments');
    }

    const network = this.configService.get<string>('DOCKER_NETWORK', 'minepanel_network').trim();
    if (!network) throw new BadRequestException('DOCKER_NETWORK is not configured');
    // host/none/container modes bypass the guarded port mapping — only named networks allowed
    if (network === 'host' || network === 'none' || network.startsWith('container:')) {
      throw new BadRequestException('DOCKER_NETWORK must be a named network');
    }
    const rawImage = this.configService.get<string>('MINECRAFT_IMAGE', DEFAULT_MINECRAFT_IMAGE);
    const image = rawImage.trim();
    if (
      image.endsWith(':latest') ||
      !/^[a-z0-9]+(?:[._/-][a-z0-9]+)*:[a-z0-9][a-z0-9._-]*(?:@sha256:[a-f0-9]{64})?$/iu.test(image)
    ) {
      throw new BadRequestException('MINECRAFT_IMAGE must be a versioned tagged image reference');
    }

    const cpuNanoCpus = Number(
      this.configService.get<number>('MC_CPU_NANO_CPUS', DEFAULT_MC_CPU_NANO_CPUS),
    );
    const pidsLimit = Number(
      this.configService.get<number>('MC_PIDS_LIMIT', DEFAULT_MC_PIDS_LIMIT),
    );
    if (
      !Number.isSafeInteger(cpuNanoCpus) ||
      cpuNanoCpus < 100_000_000 ||
      cpuNanoCpus > 64_000_000_000 ||
      !Number.isSafeInteger(pidsLimit) ||
      pidsLimit < 128 ||
      pidsLimit > 32_768
    ) {
      throw new BadRequestException(
        'MC_CPU_NANO_CPUS must be 100000000-64000000000 and MC_PIDS_LIMIT 128-32768',
      );
    }

    if (rawImage !== rawImage.trim()) {
      throw new BadRequestException('MINECRAFT_IMAGE must not have surrounding whitespace');
    }

    const portMin = Number(this.configService.get<number>('MC_PORT_MIN', 25565));
    const portMax = Number(this.configService.get<number>('MC_PORT_MAX', 25665));

    if (
      !Number.isInteger(portMin) ||
      !Number.isInteger(portMax) ||
      portMin < 1 ||
      portMax > 65535 ||
      portMin > portMax
    ) {
      throw new BadRequestException('Invalid MC_PORT_MIN/MC_PORT_MAX configuration');
    }

    return {
      mcDataPath: path.resolve(mcDataPath),
      mcDataBindSource,
      network,
      image,
      cpuNanoCpus,
      pidsLimit,
      portMin,
      portMax,
    };
  }

  private validateServerForCreate(
    server: Server,
    config: { portMin: number; portMax: number },
  ): void {
    if (
      !isFiniteInteger(server.port) ||
      server.port < config.portMin ||
      server.port > config.portMax
    ) {
      throw new BadRequestException(
        `Port ${server.port} is outside the allowed range ${config.portMin}-${config.portMax}`,
      );
    }

    if (!Number.isInteger(server.memoryLimitMb) || server.memoryLimitMb < MIN_MEMORY_MB) {
      throw new BadRequestException('Memory limit must be at least 512 MB');
    }

    if (!server.version || server.version.trim() === '') {
      throw new BadRequestException('Server version is required');
    }
  }

  private resolveDataDir(mcDataBindSource: string, serverId: string): string {
    if (!CONTAINER_NAME_PATTERN.test(serverId)) {
      throw new BadRequestException('Invalid server id');
    }

    // Daemon-resolved host path: never normalize with the Linux path module —
    // a Windows bind source must pass through verbatim for Docker Desktop to
    // translate it. Traversal is impossible by construction: the base is
    // segment-validated (no . or ..) and serverId matches [a-z0-9-]+.
    return `${mcDataBindSource.replace(/[\\/]+$/, '')}/${serverId}`;
  }

  private buildEnv(server: Server): string[] {
    const env = [
      'EULA=TRUE',
      'ENABLE_RCON=TRUE',
      `TYPE=${server.provider}`,
      `VERSION=${server.version}`,
      `MEMORY=${server.memoryLimitMb}M`,
    ];

    if (server.maxPlayers) env.push(`MAX_PLAYERS=${server.maxPlayers}`);
    if (server.difficulty) env.push(`DIFFICULTY=${server.difficulty.toLowerCase()}`);
    // itzg uses MODE, not GAMEMODE
    if (server.gamemode) env.push(`MODE=${server.gamemode.toLowerCase()}`);
    if (server.onlineMode !== undefined) {
      env.push(`ONLINE_MODE=${server.onlineMode ? 'TRUE' : 'FALSE'}`);
    }
    if (server.viewDistance) env.push(`VIEW_DISTANCE=${server.viewDistance}`);
    if (server.allowFlight !== undefined) {
      env.push(`ALLOW_FLIGHT=${server.allowFlight ? 'TRUE' : 'FALSE'}`);
    }
    // itzg supports PVP
    if (server.pvp !== undefined) env.push(`PVP=${server.pvp ? 'TRUE' : 'FALSE'}`);
    if (server.motd) env.push(`MOTD=${server.motd.replace(/[\r\n]+/g, ' ')}`);
    // itzg uses SEED, not LEVEL_SEED; worldPath/rconPassword not mapped to env
    if (server.levelSeed) env.push(`SEED=${server.levelSeed.replace(/[\r\n]+/g, ' ')}`);

    return env;
  }

  private isDaemonUnreachable(cause: unknown): boolean {
    if (!isDockerErrorCandidate(cause)) return false;
    if (cause.statusCode !== undefined) return false;

    return cause.code !== undefined && DAEMON_UNREACHABLE_CODES.has(cause.code);
  }

  private isDockerError(cause: unknown): boolean {
    if (cause instanceof HttpException) return true;
    if (!isDockerErrorCandidate(cause)) return false;
    if (cause.statusCode !== undefined) return true;

    return cause.code !== undefined && DAEMON_UNREACHABLE_CODES.has(cause.code);
  }

  private isStatusCode(cause: unknown, statusCode: number): boolean {
    return isDockerErrorCandidate(cause) && cause.statusCode === statusCode;
  }

  private handleDockerError(cause: unknown, context: string): never {
    const statusCode = isDockerErrorCandidate(cause) ? cause.statusCode : undefined;

    if (this.isDaemonUnreachable(cause)) {
      throw new ServiceUnavailableException('Docker daemon unreachable');
    }

    switch (statusCode) {
      case 404:
        throw new NotFoundException(`${context} not found`);
      case 409:
        throw new ConflictException(`${context} conflicts with existing state`);
      case 400:
      case 406:
      case 422:
        throw new BadRequestException(`${context} rejected by Docker`);
      case 502:
      case 503:
      case 504:
        throw new ServiceUnavailableException('Docker daemon unreachable');
      default:
        throw new InternalServerErrorException(`Docker operation failed: ${context}`);
    }
  }
}
