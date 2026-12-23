/* eslint-disable anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import crypto from 'node:crypto';
import { parseDockerStartedAtUtcNanos } from 'src/docker/runtime-target-identity';
import { projectPortableEnvV2 } from 'src/player-management/player-read-profile';

/**
 * Immutable startup-envelope commitment (B2 design §2.2).
 *
 * The projection commits to the exact run context and fixed-order Docker
 * envelope. Secret-bearing env values are never stored, returned or logged:
 * each is represented only by an HMAC-SHA-256 commitment under a dedicated
 * per-run 256-bit key supplied once to the sealed canary build. The final
 * value is the SHA-256 of the canonical projection.
 */
export const PLAYER_READ_STARTUP_ENVELOPE_SCHEMA_V1 = 'minepanel.player-read-startup.v1' as const;

export interface StartupEnvelopeRunContextV1 {
  readonly enrollmentId: string;
  readonly enrollmentRevision: string;
  readonly serverId: string;
  readonly containerId: string;
  readonly startedAt: string;
  readonly imageId: string;
}

export interface StartupEnvelopeMountV1 {
  readonly type: 'bind';
  readonly source: string;
  readonly destination: string;
  readonly mode: string;
  readonly rw: boolean;
}

export interface StartupEnvelopeDockerV1 {
  readonly entrypoint: readonly string[] | null;
  readonly cmd: readonly string[] | null;
  readonly workingDir: string;
  readonly user: string;
  readonly tty: boolean;
  readonly openStdin: boolean;
  readonly labels: Readonly<Record<string, string>>;
  readonly binds: readonly string[];
  readonly mounts: readonly StartupEnvelopeMountV1[];
  readonly networkMode: string;
  readonly portBindings: readonly (readonly [string, readonly (readonly [string, string])[]])[];
  readonly memory: number;
  readonly nanoCpus: number;
  readonly pidsLimit: number;
  readonly privileged: boolean;
  readonly capAdd: readonly string[];
  readonly capDrop: readonly string[];
  readonly securityOpt: readonly string[];
  readonly restartPolicyName: string;
  readonly logType: string;
  readonly env: readonly string[];
}

export interface StartupEnvelopeInputV1 {
  readonly runContext: StartupEnvelopeRunContextV1;
  readonly envelope: StartupEnvelopeDockerV1;
  readonly hmacKey: Uint8Array;
}

const RUN_CONTEXT_KEYS = [
  'enrollmentId',
  'enrollmentRevision',
  'serverId',
  'containerId',
  'startedAt',
  'imageId',
] as const;

const ENVELOPE_KEYS = [
  'entrypoint',
  'cmd',
  'workingDir',
  'user',
  'tty',
  'openStdin',
  'labels',
  'binds',
  'mounts',
  'networkMode',
  'portBindings',
  'memory',
  'nanoCpus',
  'pidsLimit',
  'privileged',
  'capAdd',
  'capDrop',
  'securityOpt',
  'restartPolicyName',
  'logType',
  'env',
] as const;

const MOUNT_KEYS = ['type', 'source', 'destination', 'mode', 'rw'] as const;
const LABEL_KEYS = ['minepanel.managed', 'minepanel.server-id'] as const;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const CONTAINER_ID_PATTERN = /^[0-9a-f]{64}$/u;
const IMAGE_ID_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const ENV_HMAC_DOMAIN = 'env-value';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const actual = Object.keys(value);
  if (actual.length !== keys.length) return false;
  return keys.every((key) => Object.hasOwn(value, key));
};

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string');

const isStringArrayOrNull = (value: unknown): value is string[] | null =>
  value === null || isStringArray(value);

const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const validRunContext = (value: unknown): value is StartupEnvelopeRunContextV1 => {
  if (!isRecord(value) || !hasExactKeys(value, RUN_CONTEXT_KEYS)) return false;
  return (
    typeof value.enrollmentId === 'string' &&
    value.enrollmentId.length > 0 &&
    typeof value.enrollmentRevision === 'string' &&
    value.enrollmentRevision.length > 0 &&
    typeof value.serverId === 'string' &&
    UUID_PATTERN.test(value.serverId) &&
    typeof value.containerId === 'string' &&
    CONTAINER_ID_PATTERN.test(value.containerId) &&
    typeof value.startedAt === 'string' &&
    parseDockerStartedAtUtcNanos(value.startedAt) === value.startedAt &&
    typeof value.imageId === 'string' &&
    IMAGE_ID_PATTERN.test(value.imageId)
  );
};

const validMount = (value: unknown): value is StartupEnvelopeMountV1 => {
  if (!isRecord(value) || !hasExactKeys(value, MOUNT_KEYS)) return false;
  return (
    value.type === 'bind' &&
    typeof value.source === 'string' &&
    value.source.length > 0 &&
    typeof value.destination === 'string' &&
    value.destination.length > 0 &&
    typeof value.mode === 'string' &&
    value.mode.length > 0 &&
    typeof value.rw === 'boolean'
  );
};

const validPortBindings = (
  value: unknown,
): value is readonly (readonly [string, readonly (readonly [string, string])[]])[] => {
  if (!Array.isArray(value)) return false;
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2) return false;
    const [port, bindings] = entry;
    if (typeof port !== 'string' || port.length === 0 || !Array.isArray(bindings)) return false;
    for (const binding of bindings) {
      if (
        !Array.isArray(binding) ||
        binding.length !== 2 ||
        typeof binding[0] !== 'string' ||
        typeof binding[1] !== 'string'
      ) {
        return false;
      }
    }
  }
  return true;
};

const validEnvelope = (
  value: unknown,
  runContext: StartupEnvelopeRunContextV1,
): value is StartupEnvelopeDockerV1 => {
  if (!isRecord(value) || !hasExactKeys(value, ENVELOPE_KEYS)) return false;
  if (!isStringArrayOrNull(value.entrypoint) || !isStringArrayOrNull(value.cmd)) return false;
  if (typeof value.workingDir !== 'string' || typeof value.user !== 'string') return false;
  if (typeof value.tty !== 'boolean' || typeof value.openStdin !== 'boolean') return false;
  if (value.tty !== false || value.openStdin !== false) return false;
  const labels = value.labels;
  if (!isRecord(labels) || !hasExactKeys(labels, LABEL_KEYS)) return false;
  if (labels['minepanel.managed'] !== 'true') return false;
  if (labels['minepanel.server-id'] !== runContext.serverId) return false;
  if (!isStringArray(value.binds)) return false;
  if (!Array.isArray(value.mounts) || value.mounts.length !== 1) return false;
  if (!value.mounts.every(validMount)) return false;
  const [mount] = value.mounts;
  if (mount === undefined) return false;
  if (mount.type !== 'bind' || mount.destination !== '/data') return false;
  if (mount.mode !== 'rw' || mount.rw !== true) return false;
  if (value.binds.length !== 1 || value.binds[0] !== `${mount.source}:${mount.destination}`) {
    return false;
  }
  if (typeof value.networkMode !== 'string' || value.networkMode.length === 0) return false;
  if (!validPortBindings(value.portBindings)) return false;
  if (
    !isNonNegativeInteger(value.memory) ||
    !isNonNegativeInteger(value.nanoCpus) ||
    !isNonNegativeInteger(value.pidsLimit)
  ) {
    return false;
  }
  if (value.privileged !== false) return false;
  if (
    !isStringArray(value.capAdd) ||
    !isStringArray(value.capDrop) ||
    !isStringArray(value.securityOpt)
  ) {
    return false;
  }
  if (typeof value.restartPolicyName !== 'string' || value.restartPolicyName.length === 0) {
    return false;
  }
  if (typeof value.logType !== 'string' || value.logType.length === 0) return false;
  if (!Array.isArray(value.env)) return false;
  return projectPortableEnvV2(value.env) !== null;
};

const envValueCommitment = (
  hmacKey: Uint8Array,
  runContext: StartupEnvelopeRunContextV1,
  key: string,
  value: string,
): string =>
  crypto
    .createHmac('sha256', hmacKey)
    .update(
      JSON.stringify([
        PLAYER_READ_STARTUP_ENVELOPE_SCHEMA_V1,
        ENV_HMAC_DOMAIN,
        [
          runContext.enrollmentId,
          runContext.enrollmentRevision,
          runContext.serverId,
          runContext.containerId,
          runContext.startedAt,
          runContext.imageId,
        ],
        key,
        value,
      ]),
      'utf8',
    )
    .digest('hex');

const projectStringArrayOrNull = (value: unknown): string[] | undefined => {
  if (value === null) return [];
  return isStringArray(value) ? [...value] : undefined;
};

const projectPortBindings = (
  value: unknown,
): readonly (readonly [string, readonly (readonly [string, string])[]])[] | null => {
  if (value === null) return [];
  if (!isRecord(value)) return null;
  const entries: Array<readonly [string, readonly (readonly [string, string])[]]> = [];
  for (const port of Object.keys(value).sort()) {
    const bindings = value[port];
    if (!Array.isArray(bindings)) return null;
    const canonical: Array<readonly [string, string]> = [];
    for (const binding of bindings) {
      if (!isRecord(binding)) return null;
      const hostIp = binding.HostIp;
      const hostPort = binding.HostPort;
      if (typeof hostIp !== 'string' || typeof hostPort !== 'string') return null;
      canonical.push([hostIp, hostPort]);
    }
    canonical.sort((left, right) => {
      if (left[0] !== right[0]) return left[0] < right[0] ? -1 : 1;
      if (left[1] !== right[1]) return left[1] < right[1] ? -1 : 1;
      return 0;
    });
    entries.push([port, canonical]);
  }
  return entries;
};

/**
 * Strictly projects a raw Docker inspect into the player-read startup
 * envelope. Only the fixed envelope fields are read and unexpected label
 * sets, mount shapes, port bindings or cap/security fields reject; raw env
 * values stay in the returned projection only long enough for the in-memory
 * HMAC computation and are never logged or returned by the commitment.
 */
export const projectStartupEnvelopeV1 = (rawInspect: unknown): StartupEnvelopeDockerV1 | null => {
  if (!isRecord(rawInspect)) return null;
  const config = rawInspect.Config;
  const host = rawInspect.HostConfig;
  const mountsRaw = rawInspect.Mounts;
  if (!isRecord(config) || !isRecord(host)) return null;
  if (!isStringArrayOrNull(config.Entrypoint) || !isStringArrayOrNull(config.Cmd)) return null;
  if (typeof config.WorkingDir !== 'string' || typeof config.User !== 'string') return null;
  if (typeof config.Tty !== 'boolean' || typeof config.OpenStdin !== 'boolean') return null;
  const labels = config.Labels;
  if (!isRecord(labels) || !hasExactKeys(labels, LABEL_KEYS)) return null;
  const managed = labels['minepanel.managed'];
  const serverId = labels['minepanel.server-id'];
  if (typeof managed !== 'string' || typeof serverId !== 'string') return null;
  if (!isStringArray(host.Binds)) return null;
  if (!Array.isArray(mountsRaw)) return null;
  const mounts: StartupEnvelopeMountV1[] = [];
  for (const rawMount of mountsRaw) {
    if (!isRecord(rawMount)) return null;
    if (rawMount.Type !== 'bind') return null;
    const source = rawMount.Source;
    const destination = rawMount.Destination;
    const mode = rawMount.Mode;
    const rw = rawMount.RW;
    if (
      typeof source !== 'string' ||
      typeof destination !== 'string' ||
      typeof mode !== 'string' ||
      typeof rw !== 'boolean'
    ) {
      return null;
    }
    mounts.push({ type: 'bind', source, destination, mode, rw });
  }
  const networkMode = host.NetworkMode;
  if (typeof networkMode !== 'string' || networkMode.length === 0) return null;
  const portBindings = projectPortBindings(host.PortBindings);
  if (portBindings === null) return null;
  const memory = host.Memory;
  const nanoCpus = host.NanoCpus;
  const pidsLimit = host.PidsLimit;
  if (
    !isNonNegativeInteger(memory) ||
    !isNonNegativeInteger(nanoCpus) ||
    !isNonNegativeInteger(pidsLimit)
  ) {
    return null;
  }
  const privileged = host.Privileged;
  if (typeof privileged !== 'boolean') return null;
  const capAdd = projectStringArrayOrNull(host.CapAdd);
  const capDrop = projectStringArrayOrNull(host.CapDrop);
  const securityOpt = projectStringArrayOrNull(host.SecurityOpt);
  if (capAdd === undefined || capDrop === undefined || securityOpt === undefined) return null;
  const restartPolicy = host.RestartPolicy;
  if (
    !isRecord(restartPolicy) ||
    typeof restartPolicy.Name !== 'string' ||
    restartPolicy.Name.length === 0
  ) {
    return null;
  }
  const logConfig = host.LogConfig;
  if (!isRecord(logConfig) || typeof logConfig.Type !== 'string' || logConfig.Type.length === 0) {
    return null;
  }
  const env = config.Env;
  if (!isStringArray(env)) return null;
  if (projectPortableEnvV2(env) === null) return null;
  return {
    entrypoint: config.Entrypoint === null ? null : [...config.Entrypoint],
    cmd: config.Cmd === null ? null : [...config.Cmd],
    workingDir: config.WorkingDir,
    user: config.User,
    tty: config.Tty,
    openStdin: config.OpenStdin,
    labels: {
      'minepanel.managed': managed,
      'minepanel.server-id': serverId,
    },
    binds: [...host.Binds],
    mounts,
    networkMode,
    portBindings,
    memory,
    nanoCpus,
    pidsLimit,
    privileged,
    capAdd,
    capDrop,
    securityOpt,
    restartPolicyName: restartPolicy.Name,
    logType: logConfig.Type,
    env: [...env],
  };
};

/**
 * Computes the immutable `minepanel.player-read-startup.v1` digest. Returns
 * null on any invalid field, env allowlist violation or wrong key length; raw
 * env values are consumed only for HMAC computation and never returned.
 */
export const computeStartupEnvelopeDigestV1 = (input: unknown): string | null => {
  if (!isRecord(input) || !hasExactKeys(input, ['runContext', 'envelope', 'hmacKey'])) return null;
  const runContext = input.runContext;
  if (!validRunContext(runContext)) return null;
  const envelope = input.envelope;
  if (!validEnvelope(envelope, runContext)) return null;
  const hmacKey = input.hmacKey;
  if (!(hmacKey instanceof Uint8Array) || hmacKey.length !== 32) return null;
  const envProjection = projectPortableEnvV2(envelope.env);
  if (envProjection === null) return null;
  const envValues = new Map<string, string>();
  for (const entry of envelope.env) {
    const separator = entry.indexOf('=');
    envValues.set(entry.slice(0, separator), entry.slice(separator + 1));
  }
  const envCommitments = [...envProjection.keys].map((key) => [
    key,
    envValueCommitment(hmacKey, runContext, key, envValues.get(key) ?? ''),
  ]);
  const projection = {
    schema: PLAYER_READ_STARTUP_ENVELOPE_SCHEMA_V1,
    runContext: [
      runContext.enrollmentId,
      runContext.enrollmentRevision,
      runContext.serverId,
      runContext.containerId,
      runContext.startedAt,
      runContext.imageId,
    ],
    envelope: {
      entrypoint: envelope.entrypoint === null ? null : [...envelope.entrypoint],
      cmd: envelope.cmd === null ? null : [...envelope.cmd],
      workingDir: envelope.workingDir,
      user: envelope.user,
      tty: envelope.tty,
      openStdin: envelope.openStdin,
      labels: [envelope.labels['minepanel.managed'], envelope.labels['minepanel.server-id']],
      binds: [...envelope.binds],
      mounts: envelope.mounts.map((mount) => [
        mount.type,
        mount.source,
        mount.destination,
        mount.mode,
        mount.rw,
      ]),
      networkMode: envelope.networkMode,
      portBindings: envelope.portBindings.map(([port, bindings]) => [
        port,
        bindings.map(([hostIp, hostPort]) => [hostIp, hostPort]),
      ]),
      memory: envelope.memory,
      nanoCpus: envelope.nanoCpus,
      pidsLimit: envelope.pidsLimit,
      privileged: envelope.privileged,
      capAdd: [...envelope.capAdd],
      capDrop: [...envelope.capDrop],
      securityOpt: [...envelope.securityOpt],
      restartPolicyName: envelope.restartPolicyName,
      logType: envelope.logType,
      env: envCommitments,
    },
  };
  const canonical = JSON.stringify(projection);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
};
