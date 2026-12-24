/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import crypto from 'node:crypto';

/**
 * Exact immutable runtime target identity (B1 design §2.1 runtime tuple).
 * Console and telemetry share this single checked matcher against a raw Docker
 * inspect. `Config.Image` (the declared reference) is deliberately NOT read:
 * artifact identity is the daemon's immutable `Image` ID resolved from the
 * trusted configured reference, plus the effective config digest.
 */
export const RUNTIME_TARGET_TUPLE_FIELDS = [
  'containerId',
  'managedLabel',
  'serverLabel',
  'running',
  'paused',
  'restarting',
  'imageId',
  'effectiveConfigDigest',
  'dataMountKind',
  'dataMountDestination',
  'dataMountSource',
  'dataMountMode',
  'startedAt',
] as const;

export type RuntimeTargetTuple = Readonly<{
  containerId: string;
  managedLabel: 'true';
  serverLabel: string;
  running: true;
  paused: false;
  restarting: false;
  imageId: string;
  effectiveConfigDigest: string;
  dataMountKind: 'bind';
  dataMountDestination: '/data';
  dataMountSource: string;
  dataMountMode: 'rw';
  startedAt: string;
}>;

export interface RuntimeTargetExpectation {
  readonly containerId: string;
  readonly serverId: string;
  /** Trusted derived managed bind source: resolveDataDir(mcDataBindSource, serverId). */
  readonly dataBindSource: string;
  /** Daemon-attested immutable image ID of the trusted configured image reference. */
  readonly approvedImageId: string;
}

export type RuntimeTargetEvaluation =
  | Readonly<{ ok: true; tuple: RuntimeTargetTuple }>
  | Readonly<{ ok: false; reason: 'target_changed' | 'image_unapproved' }>;

const CANONICAL_CONTAINER_ID_PATTERN = /^[0-9a-f]{64}$/u;
const CANONICAL_IMAGE_ID_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const CANONICAL_DIGEST_PATTERN = /^[0-9a-f]{64}$/u;
const DOCKER_STARTED_AT_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isSafeNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const isStringOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

const isStringArrayOrNull = (value: unknown): value is string[] | null =>
  value === null || (Array.isArray(value) && value.every((entry) => typeof entry === 'string'));

const daysInMonth = (year: number, month: number): number => {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
};

/**
 * Parses a Docker `State.StartedAt` RFC3339 UTC timestamp into the canonical
 * nanosecond form `YYYY-MM-DDTHH:MM:SS.nnnnnnnnnZ` without any JS Date round
 * trip. Rejects offsets, malformed calendar values, the zero Docker time and
 * empty strings.
 */
export const parseDockerStartedAtUtcNanos = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const match = DOCKER_STARTED_AT_PATTERN.exec(raw);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? '';
  if (year < 1) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const nanos = fraction.padEnd(9, '0');
  // Docker reports the zero time for a container that never started.
  if (
    year === 1 &&
    month === 1 &&
    day === 1 &&
    hour === 0 &&
    minute === 0 &&
    second === 0 &&
    nanos === '000000000'
  ) {
    return null;
  }
  return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.${nanos}Z`;
};

const canonicalPortBindings = (raw: unknown): Array<[string, Array<[string, string]>]> | null => {
  if (raw === null) return [];
  if (!isRecord(raw)) return null;
  const entries: Array<[string, Array<[string, string]>]> = [];
  for (const port of Object.keys(raw).sort()) {
    const bindings = raw[port];
    if (!Array.isArray(bindings)) return null;
    const canonicalBindings: Array<[string, string]> = [];
    for (const binding of bindings) {
      if (!isRecord(binding)) return null;
      const hostIp = binding.HostIp;
      const hostPort = binding.HostPort;
      if (typeof hostIp !== 'string' || typeof hostPort !== 'string') return null;
      canonicalBindings.push([hostIp, hostPort]);
    }
    canonicalBindings.sort((left, right) => {
      if (left[0] !== right[0]) return left[0] < right[0] ? -1 : 1;
      if (left[1] !== right[1]) return left[1] < right[1] ? -1 : 1;
      return 0;
    });
    entries.push([port, canonicalBindings]);
  }
  return entries;
};

const canonicalJson = (value: unknown): string => JSON.stringify(value);

const configDigest = (input: {
  readonly imageId: string;
  readonly serverLabel: string;
  readonly managedLabel: 'true';
  readonly config: {
    readonly tty: false;
    readonly openStdin: false;
    readonly user: '';
    readonly workingDir: string;
    readonly entrypoint: string[] | null;
    readonly cmd: string[] | null;
  };
  readonly host: {
    readonly binds: string[];
    readonly mounts: readonly ManagedMountProjection[];
    readonly memory: number;
    readonly nanoCpus: number;
    readonly pidsLimit: number;
    readonly privileged: false;
    readonly readonlyRootfs: boolean;
    readonly networkMode: string;
    readonly restartPolicy: string;
    readonly portBindings: Array<[string, Array<[string, string]>]>;
    readonly logType: string;
  };
}): string => {
  const projection = {
    version: 2,
    imageId: input.imageId,
    managedLabel: input.managedLabel,
    serverLabel: input.serverLabel,
    config: {
      tty: input.config.tty,
      openStdin: input.config.openStdin,
      user: input.config.user,
      workingDir: input.config.workingDir,
      entrypoint: input.config.entrypoint,
      cmd: input.config.cmd,
    },
    host: {
      binds: input.host.binds,
      mounts: input.host.mounts,
      memory: input.host.memory,
      nanoCpus: input.host.nanoCpus,
      pidsLimit: input.host.pidsLimit,
      privileged: input.host.privileged,
      readonlyRootfs: input.host.readonlyRootfs,
      networkMode: input.host.networkMode,
      restartPolicy: input.host.restartPolicy,
      portBindings: input.host.portBindings,
      logType: input.host.logType,
    },
  };
  return crypto.createHash('sha256').update(canonicalJson(projection), 'utf8').digest('hex');
};

/**
 * Managed containers are provisioned without a `User` override, without stdin
 * and without TTY (`DockerService.createContainer`), and Docker reports those
 * defaults as `''`, `false` and `false`. Any other value means the running
 * container is no longer the exact managed profile.
 */
const MANAGED_CONTAINER_USER = '';
const MANAGED_CONTAINER_OPEN_STDIN = false;

interface ManagedMountProjection {
  readonly type: 'bind';
  readonly source: string;
  readonly destination: '/data';
  readonly mode: 'rw';
  readonly rw: true;
}

/**
 * Exact single-mount allow-list: the only accepted container mount is the
 * managed data bind (`expectedSource:/data`, writable). Docker 29.9.3 / API
 * 1.56 reports a writable bind from `HostConfig.Binds` with `Mode: ""` and
 * `RW: true`; fixtures may also use the explicit `Mode: "rw"`. Both are
 * canonicalized to `rw`; any other mode, read-only flag or mount fails closed.
 */
const managedMount = (
  bindsRaw: unknown,
  mountsRaw: unknown,
  expectedSource: string,
): ManagedMountProjection | null => {
  if (!Array.isArray(bindsRaw) || bindsRaw.length !== 1) return null;
  const [bind] = bindsRaw;
  if (typeof bind !== 'string' || bind !== `${expectedSource}:/data`) return null;
  if (!Array.isArray(mountsRaw) || mountsRaw.length !== 1) return null;
  const [mount] = mountsRaw;
  if (!isRecord(mount)) return null;
  const { Type, Source, Destination, Mode, RW } = mount;
  if (
    Type !== 'bind' ||
    typeof Source !== 'string' ||
    Source !== expectedSource ||
    Destination !== '/data' ||
    (Mode !== '' && Mode !== 'rw') ||
    RW !== true
  ) {
    return null;
  }
  return { type: 'bind', source: Source, destination: '/data', mode: 'rw', rw: true };
};

/**
 * Evaluates a raw Docker inspect against the exact runtime target identity.
 * Any missing, malformed, unknown or mismatched included field fails closed;
 * display fields (container Name, labels beyond the two managed labels,
 * Config.Image) and timestamps outside StartedAt are not part of the tuple.
 */
export const evaluateRuntimeTarget = (
  raw: unknown,
  expected: RuntimeTargetExpectation,
): RuntimeTargetEvaluation => {
  if (!CANONICAL_CONTAINER_ID_PATTERN.test(expected.containerId)) {
    return { ok: false, reason: 'target_changed' };
  }
  if (!isNonEmptyString(expected.serverId) || !isNonEmptyString(expected.dataBindSource)) {
    return { ok: false, reason: 'target_changed' };
  }
  if (!CANONICAL_IMAGE_ID_PATTERN.test(expected.approvedImageId)) {
    return { ok: false, reason: 'image_unapproved' };
  }
  if (!isRecord(raw)) return { ok: false, reason: 'target_changed' };
  if (raw.Id !== expected.containerId) return { ok: false, reason: 'target_changed' };

  const config = raw.Config;
  if (!isRecord(config)) return { ok: false, reason: 'target_changed' };
  const labels = config.Labels;
  if (!isRecord(labels)) return { ok: false, reason: 'target_changed' };
  if (labels['minepanel.managed'] !== 'true') return { ok: false, reason: 'target_changed' };
  if (labels['minepanel.server-id'] !== expected.serverId) {
    return { ok: false, reason: 'target_changed' };
  }

  const state = raw.State;
  if (!isRecord(state)) return { ok: false, reason: 'target_changed' };
  if (state.Running !== true) return { ok: false, reason: 'target_changed' };
  if (state.Paused !== false) return { ok: false, reason: 'target_changed' };
  if (state.Restarting !== false) return { ok: false, reason: 'target_changed' };

  const startedAt = parseDockerStartedAtUtcNanos(state.StartedAt);
  if (startedAt === null) return { ok: false, reason: 'target_changed' };

  const imageId = raw.Image;
  if (typeof imageId !== 'string' || !CANONICAL_IMAGE_ID_PATTERN.test(imageId)) {
    return { ok: false, reason: 'image_unapproved' };
  }
  if (imageId !== expected.approvedImageId) {
    return { ok: false, reason: 'image_unapproved' };
  }

  const hostConfig = raw.HostConfig;
  if (!isRecord(hostConfig)) return { ok: false, reason: 'target_changed' };
  const bindsRaw = hostConfig.Binds;
  const mount = managedMount(bindsRaw, raw.Mounts, expected.dataBindSource);
  if (mount === null) {
    return { ok: false, reason: 'target_changed' };
  }

  const tty = config.Tty;
  if (tty !== false) return { ok: false, reason: 'target_changed' };
  const openStdin = config.OpenStdin;
  if (openStdin !== MANAGED_CONTAINER_OPEN_STDIN) {
    return { ok: false, reason: 'target_changed' };
  }
  const user = config.User;
  if (user !== MANAGED_CONTAINER_USER) return { ok: false, reason: 'target_changed' };
  const workingDir = config.WorkingDir;
  if (typeof workingDir !== 'string') return { ok: false, reason: 'target_changed' };
  const entrypoint = config.Entrypoint;
  if (!isStringArrayOrNull(entrypoint)) return { ok: false, reason: 'target_changed' };
  const cmd = config.Cmd;
  if (!isStringArrayOrNull(cmd)) return { ok: false, reason: 'target_changed' };

  const memory = hostConfig.Memory;
  const nanoCpus = hostConfig.NanoCpus;
  const pidsLimit = hostConfig.PidsLimit;
  if (
    !isSafeNonNegativeInteger(memory) ||
    !isSafeNonNegativeInteger(nanoCpus) ||
    !isSafeNonNegativeInteger(pidsLimit)
  ) {
    return { ok: false, reason: 'target_changed' };
  }
  const privileged = hostConfig.Privileged;
  const readonlyRootfs = hostConfig.ReadonlyRootfs;
  if (privileged !== false || typeof readonlyRootfs !== 'boolean') {
    return { ok: false, reason: 'target_changed' };
  }
  const networkMode = hostConfig.NetworkMode;
  if (!isNonEmptyString(networkMode)) return { ok: false, reason: 'target_changed' };
  const restartPolicy = hostConfig.RestartPolicy;
  if (!isRecord(restartPolicy) || !isStringOrNull(restartPolicy.Name)) {
    return { ok: false, reason: 'target_changed' };
  }
  const restartPolicyName = restartPolicy.Name;
  if (restartPolicyName === null) return { ok: false, reason: 'target_changed' };
  const portBindings = canonicalPortBindings(hostConfig.PortBindings);
  if (portBindings === null) return { ok: false, reason: 'target_changed' };
  const logConfig = hostConfig.LogConfig;
  if (!isRecord(logConfig) || !isNonEmptyString(logConfig.Type)) {
    return { ok: false, reason: 'target_changed' };
  }
  const logType = logConfig.Type;

  const effectiveConfigDigest = configDigest({
    imageId,
    serverLabel: expected.serverId,
    managedLabel: 'true',
    config: { tty: false, openStdin, user, workingDir, entrypoint, cmd },
    host: {
      binds: [`${mount.source}:${mount.destination}`],
      mounts: [mount],
      memory,
      nanoCpus,
      pidsLimit,
      privileged,
      readonlyRootfs,
      networkMode,
      restartPolicy: restartPolicyName,
      portBindings,
      logType,
    },
  });
  if (!CANONICAL_DIGEST_PATTERN.test(effectiveConfigDigest)) {
    return { ok: false, reason: 'target_changed' };
  }

  return {
    ok: true,
    tuple: Object.freeze({
      containerId: expected.containerId,
      managedLabel: 'true',
      serverLabel: expected.serverId,
      running: true,
      paused: false,
      restarting: false,
      imageId,
      effectiveConfigDigest,
      dataMountKind: 'bind',
      dataMountDestination: '/data',
      dataMountSource: expected.dataBindSource,
      dataMountMode: 'rw',
      startedAt,
    }),
  };
};

/** Exact field-by-field runtime tuple comparison in fixed order. */
export const sameRuntimeTargetTuple = (
  left: RuntimeTargetTuple,
  right: RuntimeTargetTuple,
): boolean => {
  for (const field of RUNTIME_TARGET_TUPLE_FIELDS) {
    if (left[field] !== right[field]) return false;
  }
  return true;
};

export const isRuntimeTargetTuple = (value: unknown): value is RuntimeTargetTuple => {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== RUNTIME_TARGET_TUPLE_FIELDS.length) return false;
  for (const field of RUNTIME_TARGET_TUPLE_FIELDS) {
    if (!Object.hasOwn(value, field)) return false;
  }
  if (!CANONICAL_CONTAINER_ID_PATTERN.test(String(value.containerId))) return false;
  if (value.managedLabel !== 'true') return false;
  if (!isNonEmptyString(value.serverLabel)) return false;
  if (value.running !== true || value.paused !== false || value.restarting !== false) {
    return false;
  }
  if (!CANONICAL_IMAGE_ID_PATTERN.test(String(value.imageId))) return false;
  if (!CANONICAL_DIGEST_PATTERN.test(String(value.effectiveConfigDigest))) return false;
  if (value.dataMountKind !== 'bind') return false;
  if (value.dataMountDestination !== '/data') return false;
  if (!isNonEmptyString(value.dataMountSource)) return false;
  if (value.dataMountMode !== 'rw') return false;
  return parseDockerStartedAtUtcNanos(value.startedAt) === value.startedAt;
};
