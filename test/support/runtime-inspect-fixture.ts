/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, unicorn/no-useless-fallback-in-spread */
/**
 * Test-only raw Docker inspect fixture for the shared runtime target identity
 * matcher. Mirrors a managed container created by DockerService.createContainer
 * with the default trusted config (MC_DATA_PATH=/mc-data, DOCKER_NETWORK=
 * minepanel_network, approved pinned image reference) plus the daemon image ID
 * resolved from that reference.
 */
import { APPROVED_MINECRAFT_IMAGE } from 'src/docker/docker.service';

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
      // declared reference only: never proof of artifact identity
      Image: options.imageRef ?? RUNTIME_TEST_IMAGE_REF,
      Hostname: options.hostname ?? 'display-hostname',
      Labels: {
        'minepanel.managed': options.managedLabel ?? 'true',
        'minepanel.server-id': options.serverLabel ?? options.serverId,
        ...options.extraLabels,
      },
      Tty: options.tty ?? false,
      OpenStdin: options.openStdin ?? false,
      User: options.user ?? '',
      WorkingDir: options.workingDir ?? '',
      Entrypoint: options.entrypoint === undefined ? ['/entrypoint.sh'] : options.entrypoint,
      Cmd: options.cmd === undefined ? null : options.cmd,
      Env: options.env ?? ['EULA=TRUE', 'SECRET_SHOULD_NOT_LEAK=1'],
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
      Binds: options.binds ?? [`${bindSource}:/data`],
      Memory: options.memory ?? 1024 * 1024 * 1024,
      NanoCpus: options.nanoCpus ?? 2_000_000_000,
      PidsLimit: options.pidsLimit ?? 512,
      Privileged: options.privileged ?? false,
      ReadonlyRootfs: options.readonlyRootfs ?? false,
      NetworkMode: options.networkMode ?? 'minepanel_network',
      RestartPolicy: { Name: options.restartPolicyName ?? 'unless-stopped' },
      PortBindings: options.portBindings ?? {
        '25565/tcp': [{ HostIp: '', HostPort: '25565' }],
      },
      LogConfig: { Type: options.logType ?? 'json-file' },
      CapAdd: options.capAdd === undefined ? null : options.capAdd,
      CapDrop: options.capDrop === undefined ? null : options.capDrop,
      SecurityOpt: options.securityOpt === undefined ? null : options.securityOpt,
    },
    Mounts: options.mounts ?? [
      {
        Type: 'bind',
        Source: bindSource,
        Destination: '/data',
        Mode: 'rw',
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
