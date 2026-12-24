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

export interface StartupEnvelopeExecutionDefaultsV1 {
  readonly runtime: 'runc';
  readonly pidMode: '';
  readonly ipcMode: 'private';
  readonly utsMode: '';
  readonly usernsMode: '';
  readonly cgroupnsMode: 'private';
  readonly cgroupParent: '';
  readonly cgroup: '';
  readonly isolation: '';
  readonly init: false;
  readonly readonlyRootfs: false;
  readonly autoRemove: false;
  readonly publishAllPorts: false;
  readonly containerIdFile: '';
  readonly consoleSize: readonly [0, 0];
  readonly maskedPaths: readonly string[];
  readonly readonlyPaths: readonly string[];
  readonly devices: readonly string[];
  readonly deviceRequests: readonly string[];
  readonly deviceCgroupRules: readonly string[];
  readonly groupAdd: readonly string[];
  readonly extraHosts: readonly string[];
  readonly dns: readonly string[];
  readonly dnsOptions: readonly string[];
  readonly dnsSearch: readonly string[];
  readonly ulimits: readonly string[];
  readonly sysctls: readonly (readonly [string, string])[];
  readonly links: readonly string[];
  readonly volumesFrom: readonly string[];
  readonly oomKillDisable: false;
  readonly oomScoreAdj: 0;
  readonly shmSize: 67108864;
  readonly memoryReservation: 0;
  readonly memorySwap: -1;
  readonly memorySwappiness: null;
  readonly blkioWeight: 0;
  readonly blkioWeightDevice: readonly string[];
  readonly blkioDeviceReadBps: readonly string[];
  readonly blkioDeviceWriteBps: readonly string[];
  readonly blkioDeviceReadIOps: readonly string[];
  readonly blkioDeviceWriteIOps: readonly string[];
  readonly cpuShares: 0;
  readonly cpuPeriod: 0;
  readonly cpuQuota: 0;
  readonly cpuRealtimePeriod: 0;
  readonly cpuRealtimeRuntime: 0;
  readonly cpuCount: 0;
  readonly cpuPercent: 0;
  readonly cpusetCpus: '';
  readonly cpusetMems: '';
  readonly ioMaximumBandwidth: 0;
  readonly ioMaximumIOps: 0;
  readonly logConfigConfig: readonly (readonly [string, string])[];
  readonly restartMaximumRetryCount: 0;
  readonly tmpfs: readonly (readonly [string, string])[];
  readonly storageOpt: readonly (readonly [string, string])[];
  readonly annotations: readonly (readonly [string, string])[];
  readonly kernelMemory: 0;
  readonly kernelMemoryTcp: 0;
  readonly mounts: readonly string[];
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
  readonly execution: StartupEnvelopeExecutionDefaultsV1;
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
  'execution',
  'env',
] as const;

const EXECUTION_KEYS = [
  'runtime',
  'pidMode',
  'ipcMode',
  'utsMode',
  'usernsMode',
  'cgroupnsMode',
  'cgroupParent',
  'cgroup',
  'isolation',
  'init',
  'readonlyRootfs',
  'autoRemove',
  'publishAllPorts',
  'containerIdFile',
  'consoleSize',
  'maskedPaths',
  'readonlyPaths',
  'devices',
  'deviceRequests',
  'deviceCgroupRules',
  'groupAdd',
  'extraHosts',
  'dns',
  'dnsOptions',
  'dnsSearch',
  'ulimits',
  'sysctls',
  'links',
  'volumesFrom',
  'oomKillDisable',
  'oomScoreAdj',
  'shmSize',
  'memoryReservation',
  'memorySwap',
  'memorySwappiness',
  'blkioWeight',
  'blkioWeightDevice',
  'blkioDeviceReadBps',
  'blkioDeviceWriteBps',
  'blkioDeviceReadIOps',
  'blkioDeviceWriteIOps',
  'cpuShares',
  'cpuPeriod',
  'cpuQuota',
  'cpuRealtimePeriod',
  'cpuRealtimeRuntime',
  'cpuCount',
  'cpuPercent',
  'cpusetCpus',
  'cpusetMems',
  'ioMaximumBandwidth',
  'ioMaximumIOps',
  'logConfigConfig',
  'restartMaximumRetryCount',
  'tmpfs',
  'storageOpt',
  'annotations',
  'kernelMemory',
  'kernelMemoryTcp',
  'mounts',
] as const;

const REQUIRED_HOST_KEYS = [
  'AutoRemove',
  'Binds',
  'BlkioDeviceReadBps',
  'BlkioDeviceReadIOps',
  'BlkioDeviceWriteBps',
  'BlkioDeviceWriteIOps',
  'BlkioWeight',
  'BlkioWeightDevice',
  'CapAdd',
  'CapDrop',
  'Cgroup',
  'CgroupParent',
  'CgroupnsMode',
  'ConsoleSize',
  'ContainerIDFile',
  'CpuCount',
  'CpuPercent',
  'CpuPeriod',
  'CpuQuota',
  'CpuRealtimePeriod',
  'CpuRealtimeRuntime',
  'CpuShares',
  'CpusetCpus',
  'CpusetMems',
  'DeviceCgroupRules',
  'DeviceRequests',
  'Devices',
  'Dns',
  'DnsOptions',
  'DnsSearch',
  'ExtraHosts',
  'GroupAdd',
  'IOMaximumBandwidth',
  'IOMaximumIOps',
  'IpcMode',
  'Isolation',
  'Links',
  'LogConfig',
  'MaskedPaths',
  'Memory',
  'MemoryReservation',
  'MemorySwap',
  'MemorySwappiness',
  'NanoCpus',
  'NetworkMode',
  'OomKillDisable',
  'OomScoreAdj',
  'PidMode',
  'PidsLimit',
  'PortBindings',
  'Privileged',
  'PublishAllPorts',
  'ReadonlyPaths',
  'ReadonlyRootfs',
  'RestartPolicy',
  'Runtime',
  'SecurityOpt',
  'ShmSize',
  'UTSMode',
  'Ulimits',
  'UsernsMode',
  'VolumeDriver',
  'VolumesFrom',
] as const;

const OPTIONAL_HOST_KEYS = [
  'Annotations',
  'Init',
  'KernelMemory',
  'KernelMemoryTCP',
  'Mounts',
  'StorageOpt',
  'Sysctls',
  'Tmpfs',
] as const;

const ALLOWED_HOST_KEYS = new Set<string>([...REQUIRED_HOST_KEYS, ...OPTIONAL_HOST_KEYS]);

const CONFIG_ALLOWED_KEYS = new Set<string>([
  'ArgsEscaped',
  'AttachStderr',
  'AttachStdin',
  'AttachStdout',
  'Cmd',
  'Domainname',
  'Entrypoint',
  'Env',
  'ExposedPorts',
  'Healthcheck',
  'Hostname',
  'Image',
  'Labels',
  'OnBuild',
  'OpenStdin',
  'StdinOnce',
  'StopSignal',
  'Tty',
  'User',
  'Volumes',
  'WorkingDir',
]);

const DEFAULT_MASKED_PATHS = Object.freeze([
  '/proc/acpi',
  '/proc/asound',
  '/proc/interrupts',
  '/proc/kcore',
  '/proc/keys',
  '/proc/latency_stats',
  '/proc/sched_debug',
  '/proc/scsi',
  '/proc/timer_list',
  '/proc/timer_stats',
  '/sys/devices/virtual/powercap',
  '/sys/firmware',
] as const);

const DEFAULT_READONLY_PATHS = Object.freeze([
  '/proc/bus',
  '/proc/fs',
  '/proc/irq',
  '/proc/sys',
  '/proc/sysrq-trigger',
] as const);

const MOUNT_KEYS = ['type', 'source', 'destination', 'mode', 'rw'] as const;
const LABEL_KEYS = ['minepanel.managed', 'minepanel.server-id'] as const;

/**
 * Exact immutable labels baked into the pinned image config
 * (`itzg/minecraft-server:2026.8.2@sha256:efa878...b31d2ce4`, linux/arm64).
 * Docker merges them into every container `Config.Labels`; the envelope
 * accepts only this exact baseline plus the two managed labels and never
 * copies unrelated label values into portable evidence.
 */
export const PINNED_IMAGE_LABELS_V1 = Object.freeze({
  'org.opencontainers.image.authors': 'Geoff Bourne <itzgeoff@gmail.com>',
  'org.opencontainers.image.created': '2026-08-23T14:04:22.056Z',
  'org.opencontainers.image.description':
    'Docker image that provides a Minecraft Server for Java Edition that automatically installs/upgrades versions, modloaders, modpacks and more at startup',
  'org.opencontainers.image.licenses': 'Apache-2.0',
  'org.opencontainers.image.revision': 'f61f72196b54523271a7763a92f4298152b67528',
  'org.opencontainers.image.source': 'https://github.com/itzg/docker-minecraft-server',
  'org.opencontainers.image.title': 'docker-minecraft-server',
  'org.opencontainers.image.url': 'https://github.com/itzg/docker-minecraft-server',
  'org.opencontainers.image.version': '2026.8.2',
});
const RAW_LABEL_KEYS = [...Object.keys(PINNED_IMAGE_LABELS_V1), ...LABEL_KEYS] as const;
const MOUNT_MODES = new Set(['', 'rw']);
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

const isNullOrEmptyArray = (value: unknown): boolean =>
  value === null || (Array.isArray(value) && value.length === 0);

const isAbsentNullOrEmptyRecord = (value: unknown): boolean =>
  value === undefined || value === null || (isRecord(value) && Object.keys(value).length === 0);

const isOptionalInteger = (value: unknown, expected: number): boolean =>
  value === undefined || value === null || value === expected;

const sameStringArray = (value: unknown, expected: readonly string[]): boolean =>
  Array.isArray(value) &&
  value.length === expected.length &&
  expected.every((entry, index) => value[index] === entry);

const validExecution = (value: unknown): value is StartupEnvelopeExecutionDefaultsV1 => {
  if (!isRecord(value) || !hasExactKeys(value, EXECUTION_KEYS)) return false;
  if (
    value.runtime !== 'runc' ||
    value.pidMode !== '' ||
    value.ipcMode !== 'private' ||
    value.utsMode !== '' ||
    value.usernsMode !== '' ||
    value.cgroupnsMode !== 'private' ||
    value.cgroupParent !== '' ||
    value.cgroup !== '' ||
    value.isolation !== '' ||
    value.init !== false ||
    value.readonlyRootfs !== false ||
    value.autoRemove !== false ||
    value.publishAllPorts !== false ||
    value.containerIdFile !== '' ||
    value.oomKillDisable !== false ||
    value.oomScoreAdj !== 0 ||
    value.shmSize !== 67108864 ||
    value.memoryReservation !== 0 ||
    value.memorySwap !== -1 ||
    value.memorySwappiness !== null ||
    value.blkioWeight !== 0 ||
    value.cpuShares !== 0 ||
    value.cpuPeriod !== 0 ||
    value.cpuQuota !== 0 ||
    value.cpuRealtimePeriod !== 0 ||
    value.cpuRealtimeRuntime !== 0 ||
    value.cpuCount !== 0 ||
    value.cpuPercent !== 0 ||
    value.cpusetCpus !== '' ||
    value.cpusetMems !== '' ||
    value.ioMaximumBandwidth !== 0 ||
    value.ioMaximumIOps !== 0 ||
    value.restartMaximumRetryCount !== 0 ||
    value.kernelMemory !== 0 ||
    value.kernelMemoryTcp !== 0
  ) {
    return false;
  }
  if (
    !Array.isArray(value.consoleSize) ||
    value.consoleSize.length !== 2 ||
    value.consoleSize[0] !== 0 ||
    value.consoleSize[1] !== 0
  ) {
    return false;
  }
  if (
    !sameStringArray(value.maskedPaths, DEFAULT_MASKED_PATHS) ||
    !sameStringArray(value.readonlyPaths, DEFAULT_READONLY_PATHS)
  ) {
    return false;
  }
  for (const key of [
    'devices',
    'deviceRequests',
    'deviceCgroupRules',
    'groupAdd',
    'extraHosts',
    'dns',
    'dnsOptions',
    'dnsSearch',
    'ulimits',
    'sysctls',
    'links',
    'volumesFrom',
    'blkioWeightDevice',
    'blkioDeviceReadBps',
    'blkioDeviceWriteBps',
    'blkioDeviceReadIOps',
    'blkioDeviceWriteIOps',
    'logConfigConfig',
    'tmpfs',
    'storageOpt',
    'annotations',
    'mounts',
  ] as const) {
    if (!isStringArray(value[key]) || value[key].length !== 0) return false;
  }
  return true;
};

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
  if (!validExecution(value.execution)) return false;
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

const projectExecutionDefaults = (
  host: Record<string, unknown>,
): StartupEnvelopeExecutionDefaultsV1 | null => {
  if (!REQUIRED_HOST_KEYS.every((key) => Object.hasOwn(host, key))) return null;
  if (!Object.keys(host).every((key) => ALLOWED_HOST_KEYS.has(key))) return null;
  if (
    host.AutoRemove !== false ||
    !isNullOrEmptyArray(host.BlkioDeviceReadBps) ||
    !isNullOrEmptyArray(host.BlkioDeviceReadIOps) ||
    !isNullOrEmptyArray(host.BlkioDeviceWriteBps) ||
    !isNullOrEmptyArray(host.BlkioDeviceWriteIOps) ||
    host.BlkioWeight !== 0 ||
    !isNullOrEmptyArray(host.BlkioWeightDevice) ||
    host.Cgroup !== '' ||
    host.CgroupParent !== '' ||
    host.CgroupnsMode !== 'private' ||
    !Array.isArray(host.ConsoleSize) ||
    host.ConsoleSize.length !== 2 ||
    host.ConsoleSize[0] !== 0 ||
    host.ConsoleSize[1] !== 0 ||
    host.ContainerIDFile !== '' ||
    host.CpuCount !== 0 ||
    host.CpuPercent !== 0 ||
    host.CpuPeriod !== 0 ||
    host.CpuQuota !== 0 ||
    host.CpuRealtimePeriod !== 0 ||
    host.CpuRealtimeRuntime !== 0 ||
    host.CpuShares !== 0 ||
    host.CpusetCpus !== '' ||
    host.CpusetMems !== '' ||
    !isNullOrEmptyArray(host.DeviceCgroupRules) ||
    !isNullOrEmptyArray(host.DeviceRequests) ||
    !isNullOrEmptyArray(host.Devices) ||
    !isNullOrEmptyArray(host.Dns) ||
    !isNullOrEmptyArray(host.DnsOptions) ||
    !isNullOrEmptyArray(host.DnsSearch) ||
    !isNullOrEmptyArray(host.ExtraHosts) ||
    !isNullOrEmptyArray(host.GroupAdd) ||
    host.IOMaximumBandwidth !== 0 ||
    host.IOMaximumIOps !== 0 ||
    host.IpcMode !== 'private' ||
    host.Isolation !== '' ||
    !isNullOrEmptyArray(host.Links) ||
    !sameStringArray(host.MaskedPaths, DEFAULT_MASKED_PATHS) ||
    host.MemoryReservation !== 0 ||
    host.MemorySwap !== -1 ||
    host.MemorySwappiness !== null ||
    (host.OomKillDisable !== false && host.OomKillDisable !== null) ||
    host.OomScoreAdj !== 0 ||
    host.PidMode !== '' ||
    host.PublishAllPorts !== false ||
    !sameStringArray(host.ReadonlyPaths, DEFAULT_READONLY_PATHS) ||
    host.ReadonlyRootfs !== false ||
    host.Runtime !== 'runc' ||
    host.ShmSize !== 67108864 ||
    host.UTSMode !== '' ||
    !isNullOrEmptyArray(host.Ulimits) ||
    host.UsernsMode !== '' ||
    host.VolumeDriver !== '' ||
    !isNullOrEmptyArray(host.VolumesFrom) ||
    !isAbsentNullOrEmptyRecord(host.Annotations) ||
    !(host.Init === undefined || host.Init === null || host.Init === false) ||
    !isOptionalInteger(host.KernelMemory, 0) ||
    !isOptionalInteger(host.KernelMemoryTCP, 0) ||
    !(host.Mounts === undefined || isNullOrEmptyArray(host.Mounts)) ||
    !isAbsentNullOrEmptyRecord(host.StorageOpt) ||
    !isAbsentNullOrEmptyRecord(host.Sysctls) ||
    !isAbsentNullOrEmptyRecord(host.Tmpfs)
  ) {
    return null;
  }
  const logConfig = host.LogConfig;
  if (
    !isRecord(logConfig) ||
    !hasExactKeys(logConfig, ['Type', 'Config']) ||
    typeof logConfig.Type !== 'string' ||
    logConfig.Type.length === 0 ||
    !isRecord(logConfig.Config) ||
    Object.keys(logConfig.Config).length !== 0
  ) {
    return null;
  }
  const restartPolicy = host.RestartPolicy;
  if (
    !isRecord(restartPolicy) ||
    !hasExactKeys(restartPolicy, ['Name', 'MaximumRetryCount']) ||
    typeof restartPolicy.Name !== 'string' ||
    restartPolicy.Name.length === 0 ||
    restartPolicy.MaximumRetryCount !== 0
  ) {
    return null;
  }
  return {
    runtime: 'runc',
    pidMode: '',
    ipcMode: 'private',
    utsMode: '',
    usernsMode: '',
    cgroupnsMode: 'private',
    cgroupParent: '',
    cgroup: '',
    isolation: '',
    init: false,
    readonlyRootfs: false,
    autoRemove: false,
    publishAllPorts: false,
    containerIdFile: '',
    consoleSize: [0, 0],
    maskedPaths: [...DEFAULT_MASKED_PATHS],
    readonlyPaths: [...DEFAULT_READONLY_PATHS],
    devices: [],
    deviceRequests: [],
    deviceCgroupRules: [],
    groupAdd: [],
    extraHosts: [],
    dns: [],
    dnsOptions: [],
    dnsSearch: [],
    ulimits: [],
    sysctls: [],
    links: [],
    volumesFrom: [],
    oomKillDisable: false,
    oomScoreAdj: 0,
    shmSize: 67108864,
    memoryReservation: 0,
    memorySwap: -1,
    memorySwappiness: null,
    blkioWeight: 0,
    blkioWeightDevice: [],
    blkioDeviceReadBps: [],
    blkioDeviceWriteBps: [],
    blkioDeviceReadIOps: [],
    blkioDeviceWriteIOps: [],
    cpuShares: 0,
    cpuPeriod: 0,
    cpuQuota: 0,
    cpuRealtimePeriod: 0,
    cpuRealtimeRuntime: 0,
    cpuCount: 0,
    cpuPercent: 0,
    cpusetCpus: '',
    cpusetMems: '',
    ioMaximumBandwidth: 0,
    ioMaximumIOps: 0,
    logConfigConfig: [],
    restartMaximumRetryCount: 0,
    tmpfs: [],
    storageOpt: [],
    annotations: [],
    kernelMemory: 0,
    kernelMemoryTcp: 0,
    mounts: [],
  };
};

const validConfigExtensions = (config: Record<string, unknown>): boolean => {
  if (!Object.keys(config).every((key) => CONFIG_ALLOWED_KEYS.has(key))) return false;
  if (Object.hasOwn(config, 'ArgsEscaped') && config.ArgsEscaped !== false) return false;
  for (const key of ['AttachStderr', 'AttachStdin', 'AttachStdout', 'StdinOnce'] as const) {
    if (Object.hasOwn(config, key) && config[key] !== false) return false;
  }
  if (Object.hasOwn(config, 'Domainname') && config.Domainname !== '') return false;
  if (
    Object.hasOwn(config, 'OnBuild') &&
    !(config.OnBuild === null || (Array.isArray(config.OnBuild) && config.OnBuild.length === 0))
  ) {
    return false;
  }
  if (Object.hasOwn(config, 'Volumes') && config.Volumes !== null) {
    if (!isRecord(config.Volumes)) return false;
    for (const destination of Object.keys(config.Volumes)) {
      const spec = config.Volumes[destination];
      if (destination !== '/data' || !isRecord(spec) || Object.keys(spec).length !== 0) {
        return false;
      }
    }
  }
  if (Object.hasOwn(config, 'ExposedPorts') && config.ExposedPorts !== null) {
    if (!isRecord(config.ExposedPorts)) return false;
    for (const port of Object.keys(config.ExposedPorts)) {
      const spec = config.ExposedPorts[port];
      if (port !== '25565/tcp' || !isRecord(spec) || Object.keys(spec).length !== 0) {
        return false;
      }
    }
  }
  return true;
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
  if (!validConfigExtensions(config)) return null;
  const execution = projectExecutionDefaults(host);
  if (execution === null) return null;
  if (!isStringArrayOrNull(config.Entrypoint) || !isStringArrayOrNull(config.Cmd)) return null;
  if (typeof config.WorkingDir !== 'string' || typeof config.User !== 'string') return null;
  if (typeof config.Tty !== 'boolean' || typeof config.OpenStdin !== 'boolean') return null;
  const labels = config.Labels;
  if (!isRecord(labels) || !hasExactKeys(labels, RAW_LABEL_KEYS)) return null;
  for (const [key, value] of Object.entries(PINNED_IMAGE_LABELS_V1)) {
    if (labels[key] !== value) return null;
  }
  const managed = labels['minepanel.managed'];
  const serverId = labels['minepanel.server-id'];
  if (managed !== 'true' || typeof serverId !== 'string') return null;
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
    if (!MOUNT_MODES.has(mode) || rw !== true) return null;
    mounts.push({ type: 'bind', source, destination, mode: 'rw', rw: true });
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
    execution,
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
      execution: {
        runtime: envelope.execution.runtime,
        pidMode: envelope.execution.pidMode,
        ipcMode: envelope.execution.ipcMode,
        utsMode: envelope.execution.utsMode,
        usernsMode: envelope.execution.usernsMode,
        cgroupnsMode: envelope.execution.cgroupnsMode,
        cgroupParent: envelope.execution.cgroupParent,
        cgroup: envelope.execution.cgroup,
        isolation: envelope.execution.isolation,
        init: envelope.execution.init,
        readonlyRootfs: envelope.execution.readonlyRootfs,
        autoRemove: envelope.execution.autoRemove,
        publishAllPorts: envelope.execution.publishAllPorts,
        containerIdFile: envelope.execution.containerIdFile,
        consoleSize: [envelope.execution.consoleSize[0], envelope.execution.consoleSize[1]],
        maskedPaths: [...envelope.execution.maskedPaths],
        readonlyPaths: [...envelope.execution.readonlyPaths],
        devices: [...envelope.execution.devices],
        deviceRequests: [...envelope.execution.deviceRequests],
        deviceCgroupRules: [...envelope.execution.deviceCgroupRules],
        groupAdd: [...envelope.execution.groupAdd],
        extraHosts: [...envelope.execution.extraHosts],
        dns: [...envelope.execution.dns],
        dnsOptions: [...envelope.execution.dnsOptions],
        dnsSearch: [...envelope.execution.dnsSearch],
        ulimits: [...envelope.execution.ulimits],
        sysctls: envelope.execution.sysctls.map(([key, value]) => [key, value]),
        links: [...envelope.execution.links],
        volumesFrom: [...envelope.execution.volumesFrom],
        oomKillDisable: envelope.execution.oomKillDisable,
        oomScoreAdj: envelope.execution.oomScoreAdj,
        shmSize: envelope.execution.shmSize,
        memoryReservation: envelope.execution.memoryReservation,
        memorySwap: envelope.execution.memorySwap,
        memorySwappiness: envelope.execution.memorySwappiness,
        blkioWeight: envelope.execution.blkioWeight,
        blkioWeightDevice: [...envelope.execution.blkioWeightDevice],
        blkioDeviceReadBps: [...envelope.execution.blkioDeviceReadBps],
        blkioDeviceWriteBps: [...envelope.execution.blkioDeviceWriteBps],
        blkioDeviceReadIOps: [...envelope.execution.blkioDeviceReadIOps],
        blkioDeviceWriteIOps: [...envelope.execution.blkioDeviceWriteIOps],
        cpuShares: envelope.execution.cpuShares,
        cpuPeriod: envelope.execution.cpuPeriod,
        cpuQuota: envelope.execution.cpuQuota,
        cpuRealtimePeriod: envelope.execution.cpuRealtimePeriod,
        cpuRealtimeRuntime: envelope.execution.cpuRealtimeRuntime,
        cpuCount: envelope.execution.cpuCount,
        cpuPercent: envelope.execution.cpuPercent,
        cpusetCpus: envelope.execution.cpusetCpus,
        cpusetMems: envelope.execution.cpusetMems,
        ioMaximumBandwidth: envelope.execution.ioMaximumBandwidth,
        ioMaximumIOps: envelope.execution.ioMaximumIOps,
        logConfigConfig: envelope.execution.logConfigConfig.map(([key, value]) => [key, value]),
        restartMaximumRetryCount: envelope.execution.restartMaximumRetryCount,
        tmpfs: envelope.execution.tmpfs.map(([key, value]) => [key, value]),
        storageOpt: envelope.execution.storageOpt.map(([key, value]) => [key, value]),
        annotations: envelope.execution.annotations.map(([key, value]) => [key, value]),
        kernelMemory: envelope.execution.kernelMemory,
        kernelMemoryTcp: envelope.execution.kernelMemoryTcp,
        mounts: [...envelope.execution.mounts],
      },
      env: envCommitments,
    },
  };
  const canonical = JSON.stringify(projection);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
};
