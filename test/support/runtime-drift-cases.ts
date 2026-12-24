/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type */
/**
 * Shared true-boundary drift cases for the shared runtime target tuple. Every
 * included identity/config/mount/state/run field must be rejected on drift;
 * excluded display/timestamp fields must not produce a false conflict.
 */
import {
  deleteInspectPath,
  type RuntimeInspectRecord,
  setInspectPath,
} from './runtime-inspect-fixture';

export type InspectMutator = (inspect: RuntimeInspectRecord) => void;

export interface RuntimeDriftContext {
  readonly serverId: string;
  readonly containerId: string;
  readonly otherContainerId: string;
  readonly bindSource: string;
}

export const runtimeDriftCases = (
  context: RuntimeDriftContext,
): ReadonlyArray<readonly [string, InspectMutator]> => {
  const set = (path: readonly string[], value: unknown): InspectMutator => {
    return (inspect) => setInspectPath(inspect, path, value);
  };
  return [
    ['containerId', set(['Id'], context.otherContainerId)],
    ['managedLabel', set(['Config', 'Labels', 'minepanel.managed'], 'false')],
    [
      'serverLabel',
      set(['Config', 'Labels', 'minepanel.server-id'], '22222222-2222-4222-8222-222222222222'),
    ],
    ['running', set(['State', 'Running'], false)],
    ['paused', set(['State', 'Paused'], true)],
    ['restarting', set(['State', 'Restarting'], true)],
    ['imageId', set(['Image'], `sha256:${'c'.repeat(64)}`)],
    ['effectiveConfigDigest memory', set(['HostConfig', 'Memory'], 512 * 1024 * 1024)],
    ['effectiveConfigDigest nanoCpus', set(['HostConfig', 'NanoCpus'], 1_000_000_000)],
    ['effectiveConfigDigest pids', set(['HostConfig', 'PidsLimit'], 1024)],
    ['effectiveConfigDigest network', set(['HostConfig', 'NetworkMode'], 'bridge')],
    ['privileged true', set(['HostConfig', 'Privileged'], true)],
    ['effectiveConfigDigest readonlyRootfs', set(['HostConfig', 'ReadonlyRootfs'], true)],
    [
      'effectiveConfigDigest restartPolicy',
      set(['HostConfig', 'RestartPolicy'], { Name: 'always' }),
    ],
    ['effectiveConfigDigest portBindings', set(['HostConfig', 'PortBindings'], null)],
    ['effectiveConfigDigest logType', set(['HostConfig', 'LogConfig', 'Type'], 'journald')],
    ['effectiveConfigDigest tty', set(['Config', 'Tty'], true)],
    ['wrong user', set(['Config', 'User'], 'root')],
    ['wrong openStdin', set(['Config', 'OpenStdin'], true)],
    ['effectiveConfigDigest workingDir', set(['Config', 'WorkingDir'], '/root')],
    ['effectiveConfigDigest entrypoint', set(['Config', 'Entrypoint'], ['/bin/sh'])],
    ['effectiveConfigDigest cmd', set(['Config', 'Cmd'], ['true'])],
    ['binds', set(['HostConfig', 'Binds'], ['/other/:/data'])],
    [
      'unrelated extra bind mount',
      set(
        ['Mounts'],
        [
          {
            Type: 'bind',
            Source: context.bindSource,
            Destination: '/data',
            Mode: 'rw',
            RW: true,
          },
          { Type: 'bind', Source: '/etc', Destination: '/host-etc', Mode: 'ro', RW: false },
        ],
      ),
    ],
    [
      'unrelated extra volume mount',
      set(
        ['Mounts'],
        [
          {
            Type: 'bind',
            Source: context.bindSource,
            Destination: '/data',
            Mode: 'rw',
            RW: true,
          },
          {
            Type: 'volume',
            Name: 'unrelated',
            Source: '/var/lib/docker/volumes/unrelated/_data',
            Destination: '/extra',
            Mode: 'rw',
            RW: true,
          },
        ],
      ),
    ],
    [
      'dataMountKind',
      set(
        ['Mounts'],
        [
          {
            Type: 'volume',
            Source: context.bindSource,
            Destination: '/data',
            Mode: 'rw',
            RW: true,
          },
        ],
      ),
    ],
    [
      'dataMountDestination',
      set(
        ['Mounts'],
        [
          {
            Type: 'bind',
            Source: context.bindSource,
            Destination: '/other',
            Mode: 'rw',
            RW: true,
          },
        ],
      ),
    ],
    [
      'dataMountSource',
      set(
        ['Mounts'],
        [{ Type: 'bind', Source: '/other', Destination: '/data', Mode: 'rw', RW: true }],
      ),
    ],
    [
      'dataMountMode',
      set(
        ['Mounts'],
        [
          {
            Type: 'bind',
            Source: context.bindSource,
            Destination: '/data',
            Mode: 'ro',
            RW: false,
          },
        ],
      ),
    ],
    [
      'dataMountMode empty readonly',
      set(
        ['Mounts'],
        [
          {
            Type: 'bind',
            Source: context.bindSource,
            Destination: '/data',
            Mode: '',
            RW: false,
          },
        ],
      ),
    ],
    [
      'dataMountMode other writable',
      set(
        ['Mounts'],
        [
          {
            Type: 'bind',
            Source: context.bindSource,
            Destination: '/data',
            Mode: 'rwm',
            RW: true,
          },
        ],
      ),
    ],
    ['startedAt', set(['State', 'StartedAt'], '2026-01-02T00:00:00.000Z')],
  ];
};

export const runtimeExcludedFieldCases = (): ReadonlyArray<readonly [string, InspectMutator]> => {
  const set = (path: readonly string[], value: unknown): InspectMutator => {
    return (inspect) => setInspectPath(inspect, path, value);
  };
  return [
    ['container Name', set(['Name'], '/renamed-display')],
    ['Config.Hostname', set(['Config', 'Hostname'], 'other-hostname')],
    ['Created timestamp', set(['Created'], '2024-01-01T00:00:00.000Z')],
    ['FinishedAt timestamp', set(['State', 'FinishedAt'], '2026-01-01T00:00:05.000Z')],
    ['State.Pid', set(['State', 'Pid'], 9999)],
    ['State.Status', set(['State', 'Status'], 'running')],
    ['RestartCount', set(['RestartCount'], 7)],
    ['Config.Env', set(['Config', 'Env'], ['OTHER=1'])],
    ['extra label', set(['Config', 'Labels', 'display'], 'ignored')],
    ['declared Config.Image name', set(['Config', 'Image'], 'unapproved/name:1')],
  ];
};

export const runtimeMalformedCases = (
  bindSource: string,
): ReadonlyArray<readonly [string, InspectMutator]> => {
  const set = (path: readonly string[], value: unknown): InspectMutator => {
    return (inspect) => setInspectPath(inspect, path, value);
  };
  return [
    ['missing Tty', (inspect) => deleteInspectPath(inspect, ['Config', 'Tty'])],
    ['missing Image', (inspect) => deleteInspectPath(inspect, ['Image'])],
    ['missing Mounts', (inspect) => deleteInspectPath(inspect, ['Mounts'])],
    ['missing Binds', (inspect) => deleteInspectPath(inspect, ['HostConfig', 'Binds'])],
    ['missing StartedAt', (inspect) => deleteInspectPath(inspect, ['State', 'StartedAt'])],
    ['missing Memory', (inspect) => deleteInspectPath(inspect, ['HostConfig', 'Memory'])],
    ['Tty true', set(['Config', 'Tty'], true)],
    ['zero StartedAt', set(['State', 'StartedAt'], '0001-01-01T00:00:00Z')],
    ['offset StartedAt', set(['State', 'StartedAt'], '2026-01-01T00:00:00+01:00')],
    ['malformed Image', set(['Image'], 'sha256:abc')],
    [
      'duplicate data mounts',
      set(
        ['Mounts'],
        [
          { Type: 'bind', Source: bindSource, Destination: '/data', Mode: 'rw', RW: true },
          { Type: 'bind', Source: bindSource, Destination: '/data', Mode: 'rw', RW: true },
        ],
      ),
    ],
    [
      'extra bind under managed data dir',
      set(
        ['Mounts'],
        [
          { Type: 'bind', Source: bindSource, Destination: '/data', Mode: 'rw', RW: true },
          {
            Type: 'bind',
            Source: `${bindSource}/world`,
            Destination: '/elsewhere',
            Mode: 'rw',
            RW: true,
          },
        ],
      ),
    ],
  ];
};
