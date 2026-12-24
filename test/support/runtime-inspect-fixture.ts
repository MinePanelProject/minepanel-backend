/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, unicorn/no-useless-fallback-in-spread */
/**
 * Test-only raw Docker inspect fixture for the shared runtime target identity
 * matcher. Mirrors a managed container created by DockerService.createContainer
 * with the default trusted config (MC_DATA_PATH=/mc-data, DOCKER_NETWORK=
 * minepanel_network, approved pinned image reference) plus the daemon image ID
 * resolved from that reference.
 */
import { APPROVED_MINECRAFT_IMAGE } from 'src/docker/docker.service';
import { PINNED_IMAGE_LABELS_V1 } from 'src/player-management/evidence/startup-envelope';
import { PLAYER_READ_IMAGE_BASELINE_ENV_V2 } from 'src/player-management/player-read-profile';

export const RUNTIME_TEST_BASELINE_ENV = Object.freeze([
  'EULA=TRUE',
  'ENABLE_RCON=TRUE',
  'TYPE=VANILLA',
  'VERSION=1.21.1',
  'MEMORY=1024M',
  'ONLINE_MODE=TRUE',
  'MOTD=A MinePanel fixture',
  ...Object.entries(PLAYER_READ_IMAGE_BASELINE_ENV_V2).map(([key, value]) => `${key}=${value}`),
]);

export type RuntimeInspectRecord = Record<string, unknown>;

export const RUNTIME_TEST_IMAGE_ID = `sha256:${'a'.repeat(64)}`;
export const RUNTIME_TEST_IMAGE_REF = APPROVED_MINECRAFT_IMAGE;
export const RUNTIME_TEST_STARTED_AT = '2026-01-01T00:00:00.000Z';
export const RUNTIME_TEST_STARTED_AT_CANONICAL = '2026-01-01T00:00:00.000000000Z';

export const runtimeBindSource = (serverId: string): string => `/mc-data/${serverId}`;

export interface RuntimeInspectOptions {
  readonly serverId: string;
  readonly containerId: string;
  readonly imageId?: string;
  readonly imageRef?: string;
  readonly startedAt?: string;
  readonly managedLabel?: string;
  readonly serverLabel?: string;
  readonly running?: boolean;
  readonly paused?: boolean;
  readonly restarting?: boolean;
  readonly bindSource?: string;
  readonly binds?: string[];
  readonly mounts?: Array<Record<string, unknown>>;
  readonly tty?: boolean;
  readonly openStdin?: boolean;
  readonly user?: string;
  readonly workingDir?: string;
  readonly entrypoint?: string[] | null;
  readonly cmd?: string[] | null;
  readonly memory?: number;
  readonly nanoCpus?: number;
  readonly pidsLimit?: number;
  readonly privileged?: boolean;
  readonly readonlyRootfs?: boolean;
  readonly networkMode?: string;
  readonly restartPolicyName?: string;
  readonly portBindings?: Record<string, unknown> | null;
  readonly logType?: string;
  readonly env?: string[];
  readonly capAdd?: string[] | null;
  readonly capDrop?: string[] | null;
  readonly securityOpt?: string[] | null;
  readonly extraLabels?: Record<string, string>;
  readonly name?: string;
  readonly hostname?: string;
  readonly created?: string;
  readonly finishedAt?: string;
  readonly restartCount?: number;
  readonly pid?: number;
}

export const makeRuntimeContainerInspect = (
  options: RuntimeInspectOptions,
): RuntimeInspectRecord => {
  const bindSource = options.bindSource ?? runtimeBindSource(options.serverId);
  return {
    Id: options.containerId,
    Name: options.name ?? `/mc-${options.serverId}`,
    Created: options.created ?? '2025-12-31T00:00:00.000Z',
    Image: options.imageId ?? RUNTIME_TEST_IMAGE_ID,
    RestartCount: options.restartCount ?? 0,
    Config: {
      AttachStderr: false,
      AttachStdin: false,
      AttachStdout: false,
      // declared reference only: never proof of artifact identity
      Image: options.imageRef ?? RUNTIME_TEST_IMAGE_REF,
      Domainname: '',
      Hostname: options.hostname ?? 'display-hostname',
      Labels: {
        ...PINNED_IMAGE_LABELS_V1,
        'minepanel.managed': options.managedLabel ?? 'true',
        'minepanel.server-id': options.serverLabel ?? options.serverId,
        ...options.extraLabels,
      },
      Tty: options.tty ?? false,
      OpenStdin: options.openStdin ?? false,
      StdinOnce: false,
      User: options.user ?? '',
      WorkingDir: options.workingDir ?? '',
      Entrypoint: options.entrypoint === undefined ? ['/entrypoint.sh'] : options.entrypoint,
      Cmd: options.cmd === undefined ? null : options.cmd,
      ExposedPorts: { '25565/tcp': {} },
      StopSignal: 'SIGTERM',
      Volumes: { '/data': {} },
      Healthcheck: {
        Interval: 30_000_000_000,
        Retries: 2,
        StartPeriod: 120_000_000_000,
        Test: ['CMD-SHELL', 'mc-health'],
      },
      Env: options.env ?? [...RUNTIME_TEST_BASELINE_ENV],
    },
    State: {
      Status: 'running',
      Running: options.running ?? true,
      Paused: options.paused ?? false,
      Restarting: options.restarting ?? false,
      StartedAt: options.startedAt ?? RUNTIME_TEST_STARTED_AT,
      FinishedAt: options.finishedAt ?? '',
      Pid: options.pid ?? 1234,
      ExitCode: 0,
    },
    HostConfig: {
      AutoRemove: false,
      Binds: options.binds ?? [`${bindSource}:/data`],
      BlkioDeviceReadBps: null,
      BlkioDeviceReadIOps: null,
      BlkioDeviceWriteBps: null,
      BlkioDeviceWriteIOps: null,
      BlkioWeight: 0,
      BlkioWeightDevice: null,
      CapAdd: options.capAdd === undefined ? null : options.capAdd,
      CapDrop: options.capDrop === undefined ? null : options.capDrop,
      Cgroup: '',
      CgroupParent: '',
      CgroupnsMode: 'private',
      ConsoleSize: [0, 0],
      ContainerIDFile: '',
      CpuCount: 0,
      CpuPercent: 0,
      CpuPeriod: 0,
      CpuQuota: 0,
      CpuRealtimePeriod: 0,
      CpuRealtimeRuntime: 0,
      CpuShares: 0,
      CpusetCpus: '',
      CpusetMems: '',
      DeviceCgroupRules: null,
      DeviceRequests: null,
      Devices: null,
      Dns: null,
      DnsOptions: null,
      DnsSearch: null,
      ExtraHosts: null,
      GroupAdd: null,
      IOMaximumBandwidth: 0,
      IOMaximumIOps: 0,
      IpcMode: 'private',
      Isolation: '',
      Links: null,
      LogConfig: { Config: {}, Type: options.logType ?? 'json-file' },
      MaskedPaths: [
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
      ],
      Memory: options.memory ?? 1024 * 1024 * 1024,
      MemoryReservation: 0,
      MemorySwap: -1,
      MemorySwappiness: null,
      NanoCpus: options.nanoCpus ?? 2_000_000_000,
      NetworkMode: options.networkMode ?? 'minepanel_network',
      OomKillDisable: false,
      OomScoreAdj: 0,
      PidMode: '',
      PidsLimit: options.pidsLimit ?? 512,
      PortBindings: options.portBindings ?? {
        '25565/tcp': [{ HostIp: '', HostPort: '25565' }],
      },
      Privileged: options.privileged ?? false,
      PublishAllPorts: false,
      ReadonlyPaths: ['/proc/bus', '/proc/fs', '/proc/irq', '/proc/sys', '/proc/sysrq-trigger'],
      ReadonlyRootfs: options.readonlyRootfs ?? false,
      RestartPolicy: {
        Name: options.restartPolicyName ?? 'unless-stopped',
        MaximumRetryCount: 0,
      },
      Runtime: 'runc',
      SecurityOpt: options.securityOpt === undefined ? null : options.securityOpt,
      ShmSize: 67108864,
      UTSMode: '',
      Ulimits: null,
      UsernsMode: '',
      VolumeDriver: '',
      VolumesFrom: null,
    },
    Mounts: options.mounts ?? [
      {
        Type: 'bind',
        Source: bindSource,
        Destination: '/data',
        Mode: '',
        RW: true,
        Propagation: 'rprivate',
      },
    ],
  };
};

export const deleteInspectPath = (inspect: RuntimeInspectRecord, path: readonly string[]): void => {
  let current: RuntimeInspectRecord = inspect;
  for (const segment of path.slice(0, -1)) {
    const next = current[segment];
    if (typeof next !== 'object' || next === null) return;
    current = next as RuntimeInspectRecord;
  }
  const leaf = path[path.length - 1];
  if (leaf !== undefined) delete current[leaf];
};

export const setInspectPath = (
  inspect: RuntimeInspectRecord,
  path: readonly string[],
  value: unknown,
): void => {
  let current: RuntimeInspectRecord = inspect;
  for (const segment of path.slice(0, -1)) {
    const next = current[segment];
    if (typeof next !== 'object' || next === null) return;
    current = next as RuntimeInspectRecord;
  }
  const leaf = path[path.length - 1];
  if (leaf !== undefined) current[leaf] = value;
};
