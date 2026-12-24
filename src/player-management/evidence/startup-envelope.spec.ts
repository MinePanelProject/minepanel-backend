/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */

import { PLAYER_READ_IMAGE_BASELINE_ENV_V2 } from 'src/player-management/player-read-profile';
import {
  deleteInspectPath,
  makeRuntimeContainerInspect,
  RUNTIME_TEST_IMAGE_ID,
  RUNTIME_TEST_STARTED_AT_CANONICAL,
  type RuntimeInspectOptions,
  type RuntimeInspectRecord,
  setInspectPath,
} from '../../../test/support/runtime-inspect-fixture';
import {
  computeStartupEnvelopeDigestV1,
  PINNED_IMAGE_LABELS_V1,
  PLAYER_READ_STARTUP_ENVELOPE_SCHEMA_V1,
  projectStartupEnvelopeV1,
  type StartupEnvelopeDockerV1,
  type StartupEnvelopeExecutionDefaultsV1,
  type StartupEnvelopeRunContextV1,
} from './startup-envelope';

const SERVER_ID = '11111111-1111-4111-8111-111111111111';
const RUN_CONTEXT: StartupEnvelopeRunContextV1 = Object.freeze({
  enrollmentId: 'fixture-enrollment-1',
  enrollmentRevision: 'enrollment-rev-1',
  serverId: SERVER_ID,
  containerId: 'a'.repeat(64),
  startedAt: '2026-01-01T00:00:00.000000000Z',
  imageId: `sha256:${'a'.repeat(64)}`,
});

const baselineEnv = Object.entries(PLAYER_READ_IMAGE_BASELINE_ENV_V2).map(
  ([key, value]) => `${key}=${value}`,
);

const validEnv = [
  'EULA=TRUE',
  'ENABLE_RCON=TRUE',
  'TYPE=VANILLA',
  'VERSION=1.21.1',
  'MEMORY=1024M',
  'ONLINE_MODE=TRUE',
  'MOTD=Welcome secret-looking-value',
  'SEED=987654321',
  ...baselineEnv,
];

const EXECUTION: StartupEnvelopeExecutionDefaultsV1 = Object.freeze({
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
  consoleSize: [0, 0] as const,
  maskedPaths: [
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
  readonlyPaths: ['/proc/bus', '/proc/fs', '/proc/irq', '/proc/sys', '/proc/sysrq-trigger'],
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
});

const ENVELOPE: StartupEnvelopeDockerV1 = Object.freeze({
  entrypoint: ['/entrypoint.sh'] as readonly string[],
  cmd: null,
  workingDir: '',
  user: '',
  tty: false,
  openStdin: false,
  labels: {
    'minepanel.managed': 'true',
    'minepanel.server-id': SERVER_ID,
  },
  binds: [`/mc-data/${SERVER_ID}:/data`],
  mounts: [
    {
      type: 'bind' as const,
      source: `/mc-data/${SERVER_ID}`,
      destination: '/data',
      mode: 'rw',
      rw: true,
    },
  ],
  networkMode: 'minepanel_network',
  portBindings: [['25565/tcp', [['', '25565']]]] as const,
  memory: 1024 * 1024 * 1024,
  nanoCpus: 2_000_000_000,
  pidsLimit: 512,
  privileged: false,
  capAdd: [],
  capDrop: [],
  securityOpt: [],
  restartPolicyName: 'unless-stopped',
  logType: 'json-file',
  execution: EXECUTION,
  env: validEnv,
});

const KEY_LENGTH = 32;
const validKey = (fill = 7): Buffer => Buffer.alloc(KEY_LENGTH, fill);

const compute = (overrides?: {
  runContext?: Partial<StartupEnvelopeRunContextV1>;
  envelope?: Partial<StartupEnvelopeDockerV1>;
  hmacKey?: unknown;
}): string | null =>
  computeStartupEnvelopeDigestV1({
    runContext: { ...RUN_CONTEXT, ...overrides?.runContext },
    envelope: { ...ENVELOPE, ...overrides?.envelope },
    hmacKey: overrides?.hmacKey === undefined ? validKey() : overrides.hmacKey,
  });

describe('startup envelope commitment v1', () => {
  it('computes a deterministic digest over the fixed projection without exposing raw env', () => {
    const digest = compute();
    expect(digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(compute()).toBe(digest);
    expect(compute({ envelope: { env: [...validEnv].reverse() } })).toBe(digest);
    expect(digest).not.toContain('Welcome');
    expect(digest).not.toContain('987654321');
    expect(compute({ hmacKey: validKey(9) })).not.toBe(digest);
    expect(PLAYER_READ_STARTUP_ENVELOPE_SCHEMA_V1).toBe('minepanel.player-read-startup.v1');
  });

  it('commits to every env value only via keyed HMAC and detects secret changes', () => {
    const digest = compute();
    expect(
      compute({
        envelope: {
          env: validEnv.map((entry) => (entry.startsWith('MOTD=') ? 'MOTD=another-value' : entry)),
        },
      }),
    ).not.toBe(digest);
    expect(
      compute({
        envelope: {
          env: validEnv.map((entry) => (entry.startsWith('SEED=') ? 'SEED=111111111' : entry)),
        },
      }),
    ).not.toBe(digest);
    expect(
      compute({
        envelope: {
          env: validEnv.map((entry) => (entry.startsWith('EULA=') ? 'EULA=FALSE' : entry)),
        },
      }),
    ).toBeNull();
  });

  it('rejects missing/wrong keys and invalid secret-bearing or override fields', () => {
    for (const hmacKey of [
      undefined,
      null,
      Buffer.alloc(KEY_LENGTH - 1, 7),
      Buffer.alloc(KEY_LENGTH + 1, 7),
      '7'.repeat(KEY_LENGTH),
    ]) {
      expect(
        computeStartupEnvelopeDigestV1({
          runContext: RUN_CONTEXT,
          envelope: ENVELOPE,
          hmacKey,
        }),
      ).toBeNull();
    }
    expect(
      computeStartupEnvelopeDigestV1({
        runContext: { ...RUN_CONTEXT, enrollmentId: 'changed' },
        envelope: ENVELOPE,
        hmacKey: validKey(),
      }),
    ).not.toBe(compute());
    const invalidExecutions = [
      { ...EXECUTION, runtime: 'kata-runtime' },
      { ...EXECUTION, pidMode: 'host' },
      { ...EXECUTION, ipcMode: 'host' },
      { ...EXECUTION, utsMode: 'host' },
      { ...EXECUTION, usernsMode: 'host' },
      { ...EXECUTION, cgroupnsMode: 'host' },
      { ...EXECUTION, cgroupParent: '/other' },
      { ...EXECUTION, init: true },
      { ...EXECUTION, readonlyRootfs: true },
      { ...EXECUTION, devices: ['/dev/sda'] },
      { ...EXECUTION, sysctls: [['net.ipv4.ip_forward', '1']] },
      { ...EXECUTION, dns: ['8.8.8.8'] },
      { ...EXECUTION, ulimits: ['nofile=1'] },
      { ...EXECUTION, extra: 'override' },
    ];
    for (const badEnvelope of [
      { ...ENVELOPE, env: [...validEnv, 'RCON_PASSWORD=secret'] },
      { ...ENVELOPE, env: [...validEnv, 'OVERRIDE_WHITELIST=TRUE'] },
      { ...ENVELOPE, env: validEnv.filter((entry) => !entry.startsWith('ONLINE_MODE=')) },
      { ...ENVELOPE, labels: { ...ENVELOPE.labels, extra: 'true' } },
      { ...ENVELOPE, labels: { ...ENVELOPE.labels, 'minepanel.server-id': 'other' } },
      { ...ENVELOPE, tty: true },
      { ...ENVELOPE, openStdin: true },
      { ...ENVELOPE, privileged: true },
      { ...ENVELOPE, extra: 'override' },
      { ...ENVELOPE, mounts: [...ENVELOPE.mounts, ...ENVELOPE.mounts] },
      { ...ENVELOPE, restartPolicyName: '' },
      ...invalidExecutions.map((execution) => ({ ...ENVELOPE, execution })),
    ]) {
      expect(
        computeStartupEnvelopeDigestV1({
          runContext: RUN_CONTEXT,
          envelope: badEnvelope as unknown as StartupEnvelopeDockerV1,
          hmacKey: validKey(),
        }),
      ).toBeNull();
    }
    expect(
      computeStartupEnvelopeDigestV1({
        runContext: { ...RUN_CONTEXT, startedAt: '2026-01-01T00:00:00.000Z' },
        envelope: ENVELOPE,
        hmacKey: validKey(),
      }),
    ).toBeNull();
  });
});

const liveEnv = [
  'EULA=TRUE',
  'ENABLE_RCON=TRUE',
  'TYPE=VANILLA',
  'VERSION=1.21.1',
  'MEMORY=1024M',
  'ONLINE_MODE=TRUE',
  'MOTD=Welcome secret-looking-value',
  'SEED=987654321',
  ...baselineEnv,
];

const liveInspect = (overrides: Partial<RuntimeInspectOptions> = {}) =>
  makeRuntimeContainerInspect({
    serverId: SERVER_ID,
    containerId: 'a'.repeat(64),
    imageId: RUNTIME_TEST_IMAGE_ID,
    startedAt: '2026-01-01T00:00:00.000Z',
    env: liveEnv,
    ...overrides,
  });

describe('startup envelope projection from live Docker inspect', () => {
  const liveRunContext: StartupEnvelopeRunContextV1 = Object.freeze({
    enrollmentId: 'fixture-enrollment-1',
    enrollmentRevision: 'enrollment-rev-1',
    serverId: SERVER_ID,
    containerId: 'a'.repeat(64),
    startedAt: RUNTIME_TEST_STARTED_AT_CANONICAL,
    imageId: RUNTIME_TEST_IMAGE_ID,
  });

  it('projects the fixed envelope fields and is deterministic over env order', () => {
    const raw = liveInspect({});
    const projected = projectStartupEnvelopeV1(raw);
    expect(projected).not.toBeNull();
    if (projected === null) return;
    expect(projected).toMatchObject({
      entrypoint: ['/entrypoint.sh'],
      cmd: null,
      workingDir: '',
      user: '',
      tty: false,
      openStdin: false,
      labels: {
        'minepanel.managed': 'true',
        'minepanel.server-id': SERVER_ID,
      },
      binds: [`/mc-data/${SERVER_ID}:/data`],
      networkMode: 'minepanel_network',
      portBindings: [['25565/tcp', [['', '25565']]]],
      memory: 1024 * 1024 * 1024,
      nanoCpus: 2_000_000_000,
      pidsLimit: 512,
      privileged: false,
      capAdd: [],
      capDrop: [],
      securityOpt: [],
      restartPolicyName: 'unless-stopped',
      logType: 'json-file',
    });
    const reversed = liveInspect({ env: [...liveEnv].reverse() });
    const reversedProjected = projectStartupEnvelopeV1(reversed);
    expect(reversedProjected).not.toBeNull();
    if (reversedProjected === null) return;
    expect(
      computeStartupEnvelopeDigestV1({
        runContext: liveRunContext,
        envelope: projected,
        hmacKey: validKey(),
      }),
    ).toBe(
      computeStartupEnvelopeDigestV1({
        runContext: liveRunContext,
        envelope: reversedProjected,
        hmacKey: validKey(),
      }),
    );
  });

  it('commits to every live field/secret/run change and rejects unexpected env, labels and shapes', () => {
    const base = projectStartupEnvelopeV1(liveInspect({}));
    expect(base).not.toBeNull();
    if (base === null) return;
    const baseDigest = computeStartupEnvelopeDigestV1({
      runContext: liveRunContext,
      envelope: base,
      hmacKey: validKey(),
    });
    expect(baseDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(
      computeStartupEnvelopeDigestV1({
        runContext: liveRunContext,
        envelope: base,
        hmacKey: validKey(9),
      }),
    ).not.toBe(baseDigest);
    expect(
      computeStartupEnvelopeDigestV1({
        runContext: { ...liveRunContext, startedAt: '2026-02-02T00:00:00.000000000Z' },
        envelope: base,
        hmacKey: validKey(),
      }),
    ).not.toBe(baseDigest);

    const changedSecret = projectStartupEnvelopeV1(
      liveInspect({
        env: liveEnv.map((entry) => (entry.startsWith('MOTD=') ? 'MOTD=other' : entry)),
      }),
    );
    expect(changedSecret).not.toBeNull();
    if (changedSecret !== null) {
      expect(
        computeStartupEnvelopeDigestV1({
          runContext: liveRunContext,
          envelope: changedSecret,
          hmacKey: validKey(),
        }),
      ).not.toBe(baseDigest);
    }
    const changedField = projectStartupEnvelopeV1(
      liveInspect({ entrypoint: ['/other-entrypoint.sh'] }),
    );
    expect(changedField).not.toBeNull();
    if (changedField !== null) {
      expect(
        computeStartupEnvelopeDigestV1({
          runContext: liveRunContext,
          envelope: changedField,
          hmacKey: validKey(),
        }),
      ).not.toBe(baseDigest);
    }

    expect(
      projectStartupEnvelopeV1(liveInspect({ env: [...liveEnv, 'RCON_PASSWORD=secret'] })),
    ).toBeNull();
    expect(projectStartupEnvelopeV1(liveInspect({ env: [...liveEnv, 'EULA=FALSE'] }))).toBeNull();
    expect(
      projectStartupEnvelopeV1(
        liveInspect({ env: liveEnv.filter((e) => !e.startsWith('ONLINE_MODE=')) }),
      ),
    ).toBeNull();
    expect(
      projectStartupEnvelopeV1(liveInspect({ extraLabels: { 'unexpected.label': 'credential' } })),
    ).toBeNull();
    expect(projectStartupEnvelopeV1(liveInspect({ privileged: true }))).not.toBeNull();
    expect(projectStartupEnvelopeV1(null)).toBeNull();
    expect(projectStartupEnvelopeV1({})).toBeNull();
  });

  it('requires the exact pinned-image baseline env values with one-field drift rejection', () => {
    for (const [key, value] of Object.entries(PLAYER_READ_IMAGE_BASELINE_ENV_V2)) {
      const missing = liveEnv.filter((entry) => !entry.startsWith(`${key}=`));
      expect(projectStartupEnvelopeV1(liveInspect({ env: missing }))).toBeNull();
      const drifted = liveEnv.map((entry) =>
        entry.startsWith(`${key}=`) ? `${key}=${value}-drift` : entry,
      );
      expect(projectStartupEnvelopeV1(liveInspect({ env: drifted }))).toBeNull();
      const duplicate = [...liveEnv, `${key}=${value}`];
      expect(projectStartupEnvelopeV1(liveInspect({ env: duplicate }))).toBeNull();
    }
    const extra = [...liveEnv, 'UNREVIEWED_OVERRIDE=TRUE'];
    expect(projectStartupEnvelopeV1(liveInspect({ env: extra }))).toBeNull();
  });

  it('accepts the pinned image label baseline exactly and rejects each drift or extra label', () => {
    const base = liveInspect({});
    const projected = projectStartupEnvelopeV1(base);
    expect(projected?.labels).toEqual({
      'minepanel.managed': 'true',
      'minepanel.server-id': SERVER_ID,
    });
    for (const key of Object.keys(PINNED_IMAGE_LABELS_V1)) {
      const raw = liveInspect({});
      delete (raw.Config as Record<string, Record<string, unknown>>).Labels![key];
      expect(projectStartupEnvelopeV1(raw)).toBeNull();
      const changed = liveInspect({});
      (changed.Config as Record<string, Record<string, unknown>>).Labels![key] = 'drifted';
      expect(projectStartupEnvelopeV1(changed)).toBeNull();
    }
    expect(
      projectStartupEnvelopeV1(liveInspect({ extraLabels: { 'b21cap.row': 'fixture' } })),
    ).toBeNull();
    const missingManaged = liveInspect({});
    delete (missingManaged.Config as Record<string, Record<string, unknown>>).Labels![
      'minepanel.managed'
    ];
    expect(projectStartupEnvelopeV1(missingManaged)).toBeNull();
  });

  it('canonicalizes Docker 29 empty bind mode and explicit rw to one envelope digest', () => {
    const observed = liveInspect({});
    expect(projectStartupEnvelopeV1(observed)?.mounts[0]?.mode).toBe('rw');
    const explicit = liveInspect({});
    (explicit.Mounts as Array<Record<string, unknown>>)[0]!.Mode = 'rw';
    const left = projectStartupEnvelopeV1(observed);
    const right = projectStartupEnvelopeV1(explicit);
    expect(left).not.toBeNull();
    expect(right).not.toBeNull();
    if (left === null || right === null) return;
    expect(
      computeStartupEnvelopeDigestV1({
        runContext: liveRunContext,
        envelope: left,
        hmacKey: validKey(),
      }),
    ).toBe(
      computeStartupEnvelopeDigestV1({
        runContext: liveRunContext,
        envelope: right,
        hmacKey: validKey(),
      }),
    );
    for (const [mode, rw] of [
      ['', false],
      ['rw', false],
      ['ro', true],
      ['ro', false],
      ['rwm', true],
    ] as const) {
      const raw = liveInspect({});
      const mount = (raw.Mounts as Array<Record<string, unknown>>)[0]!;
      mount.Mode = mode;
      mount.RW = rw;
      expect(projectStartupEnvelopeV1(raw)).toBeNull();
    }
  });
});

describe('complete Docker execution baseline projection', () => {
  it('accepts the full real Docker 29 HostConfig baseline and commits every fixed field', () => {
    const raw = liveInspect({});
    const host = raw.HostConfig as Record<string, unknown>;
    expect(Object.keys(host)).toHaveLength(63);
    for (const key of [
      'Runtime',
      'PidMode',
      'IpcMode',
      'UTSMode',
      'UsernsMode',
      'CgroupnsMode',
      'CgroupParent',
      'ReadonlyRootfs',
      'AutoRemove',
      'PublishAllPorts',
      'MaskedPaths',
      'ReadonlyPaths',
      'OomKillDisable',
      'OomScoreAdj',
      'MemorySwap',
      'MemoryReservation',
      'MemorySwappiness',
      'ShmSize',
      'ConsoleSize',
      'LogConfig',
      'RestartPolicy',
    ]) {
      expect(Object.hasOwn(host, key)).toBe(true);
    }
    const projected = projectStartupEnvelopeV1(raw);
    expect(projected).not.toBeNull();
    expect(projected?.execution).toEqual(EXECUTION);
  });

  it('rejects one-field runtime, namespace, device, network and exec overrides', () => {
    const cases: ReadonlyArray<readonly [string, (raw: RuntimeInspectRecord) => void]> = [
      ['runtime', (raw) => setInspectPath(raw, ['HostConfig', 'Runtime'], 'kata-runtime')],
      ['pid mode', (raw) => setInspectPath(raw, ['HostConfig', 'PidMode'], 'host')],
      ['ipc mode', (raw) => setInspectPath(raw, ['HostConfig', 'IpcMode'], 'host')],
      ['uts mode', (raw) => setInspectPath(raw, ['HostConfig', 'UTSMode'], 'host')],
      ['user namespace', (raw) => setInspectPath(raw, ['HostConfig', 'UsernsMode'], 'host')],
      ['cgroup namespace', (raw) => setInspectPath(raw, ['HostConfig', 'CgroupnsMode'], 'host')],
      ['cgroup parent', (raw) => setInspectPath(raw, ['HostConfig', 'CgroupParent'], '/other')],
      ['init', (raw) => setInspectPath(raw, ['HostConfig', 'Init'], true)],
      ['readonly rootfs', (raw) => setInspectPath(raw, ['HostConfig', 'ReadonlyRootfs'], true)],
      [
        'device',
        (raw) => setInspectPath(raw, ['HostConfig', 'Devices'], [{ PathOnHost: '/dev/x' }]),
      ],
      [
        'device request',
        (raw) => setInspectPath(raw, ['HostConfig', 'DeviceRequests'], [{ Driver: 'nvidia' }]),
      ],
      [
        'device cgroup rules',
        (raw) => setInspectPath(raw, ['HostConfig', 'DeviceCgroupRules'], ['c 1:5 rwm']),
      ],
      ['group add', (raw) => setInspectPath(raw, ['HostConfig', 'GroupAdd'], ['root'])],
      ['extra hosts', (raw) => setInspectPath(raw, ['HostConfig', 'ExtraHosts'], ['host:1.2.3.4'])],
      ['dns', (raw) => setInspectPath(raw, ['HostConfig', 'Dns'], ['8.8.8.8'])],
      ['dns options', (raw) => setInspectPath(raw, ['HostConfig', 'DnsOptions'], ['ndots:1'])],
      ['dns search', (raw) => setInspectPath(raw, ['HostConfig', 'DnsSearch'], ['evil.local'])],
      ['ulimits', (raw) => setInspectPath(raw, ['HostConfig', 'Ulimits'], [{ Name: 'nofile' }])],
      [
        'sysctls',
        (raw) => setInspectPath(raw, ['HostConfig', 'Sysctls'], { 'net.ipv4.ip_forward': '1' }),
      ],
      ['oom kill disable', (raw) => setInspectPath(raw, ['HostConfig', 'OomKillDisable'], true)],
      ['oom score adj', (raw) => setInspectPath(raw, ['HostConfig', 'OomScoreAdj'], 500)],
      ['auto remove', (raw) => setInspectPath(raw, ['HostConfig', 'AutoRemove'], true)],
      ['publish all ports', (raw) => setInspectPath(raw, ['HostConfig', 'PublishAllPorts'], true)],
      ['volume driver', (raw) => setInspectPath(raw, ['HostConfig', 'VolumeDriver'], 'local')],
      ['volumes from', (raw) => setInspectPath(raw, ['HostConfig', 'VolumesFrom'], ['other'])],
      ['shm size', (raw) => setInspectPath(raw, ['HostConfig', 'ShmSize'], 1024)],
      ['memory swap', (raw) => setInspectPath(raw, ['HostConfig', 'MemorySwap'], 0)],
      ['memory reservation', (raw) => setInspectPath(raw, ['HostConfig', 'MemoryReservation'], 1)],
      ['memory swappiness', (raw) => setInspectPath(raw, ['HostConfig', 'MemorySwappiness'], 0)],
      ['blkio weight', (raw) => setInspectPath(raw, ['HostConfig', 'BlkioWeight'], 1)],
      [
        'blkio weight device',
        (raw) => setInspectPath(raw, ['HostConfig', 'BlkioWeightDevice'], [{ Path: '/dev/x' }]),
      ],
      [
        'blkio read bps',
        (raw) => setInspectPath(raw, ['HostConfig', 'BlkioDeviceReadBps'], [{ Path: '/dev/x' }]),
      ],
      [
        'blkio write bps',
        (raw) => setInspectPath(raw, ['HostConfig', 'BlkioDeviceWriteBps'], [{ Path: '/dev/x' }]),
      ],
      [
        'blkio read iops',
        (raw) => setInspectPath(raw, ['HostConfig', 'BlkioDeviceReadIOps'], [{ Path: '/dev/x' }]),
      ],
      [
        'blkio write iops',
        (raw) => setInspectPath(raw, ['HostConfig', 'BlkioDeviceWriteIOps'], [{ Path: '/dev/x' }]),
      ],
      ['cpu shares', (raw) => setInspectPath(raw, ['HostConfig', 'CpuShares'], 1)],
      ['cpu period', (raw) => setInspectPath(raw, ['HostConfig', 'CpuPeriod'], 1)],
      ['cpu quota', (raw) => setInspectPath(raw, ['HostConfig', 'CpuQuota'], 1)],
      ['cpu realtime period', (raw) => setInspectPath(raw, ['HostConfig', 'CpuRealtimePeriod'], 1)],
      [
        'cpu realtime runtime',
        (raw) => setInspectPath(raw, ['HostConfig', 'CpuRealtimeRuntime'], 1),
      ],
      ['cpu count', (raw) => setInspectPath(raw, ['HostConfig', 'CpuCount'], 1)],
      ['cpu percent', (raw) => setInspectPath(raw, ['HostConfig', 'CpuPercent'], 1)],
      ['cpuset cpus', (raw) => setInspectPath(raw, ['HostConfig', 'CpusetCpus'], '0')],
      ['cpuset mems', (raw) => setInspectPath(raw, ['HostConfig', 'CpusetMems'], '0')],
      [
        'io maximum bandwidth',
        (raw) => setInspectPath(raw, ['HostConfig', 'IOMaximumBandwidth'], 1),
      ],
      ['io maximum iops', (raw) => setInspectPath(raw, ['HostConfig', 'IOMaximumIOps'], 1)],
      ['console size', (raw) => setInspectPath(raw, ['HostConfig', 'ConsoleSize'], [80, 24])],
      ['container id file', (raw) => setInspectPath(raw, ['HostConfig', 'ContainerIDFile'], '/x')],
      ['cgroup', (raw) => setInspectPath(raw, ['HostConfig', 'Cgroup'], '/other')],
      ['isolation', (raw) => setInspectPath(raw, ['HostConfig', 'Isolation'], 'default')],
      ['links', (raw) => setInspectPath(raw, ['HostConfig', 'Links'], ['a:b'])],
      ['masked paths', (raw) => setInspectPath(raw, ['HostConfig', 'MaskedPaths'], [])],
      ['readonly paths', (raw) => setInspectPath(raw, ['HostConfig', 'ReadonlyPaths'], [])],
      ['kernel memory', (raw) => setInspectPath(raw, ['HostConfig', 'KernelMemory'], 1)],
      ['kernel memory tcp', (raw) => setInspectPath(raw, ['HostConfig', 'KernelMemoryTCP'], 1)],
      ['tmpfs', (raw) => setInspectPath(raw, ['HostConfig', 'Tmpfs'], { '/run': 'rw' })],
      ['storage opt', (raw) => setInspectPath(raw, ['HostConfig', 'StorageOpt'], { size: '1G' })],
      [
        'annotations',
        (raw) => setInspectPath(raw, ['HostConfig', 'Annotations'], { secret: 'value' }),
      ],
      ['host mounts', (raw) => setInspectPath(raw, ['HostConfig', 'Mounts'], [{ Type: 'bind' }])],
      [
        'log config options',
        (raw) => setInspectPath(raw, ['HostConfig', 'LogConfig', 'Config'], { 'max-size': '1m' }),
      ],
      [
        'restart retry count',
        (raw) => setInspectPath(raw, ['HostConfig', 'RestartPolicy', 'MaximumRetryCount'], 1),
      ],
      ['unexpected host field', (raw) => setInspectPath(raw, ['HostConfig', 'SecretField'], 'x')],
      ['missing runtime', (raw) => deleteInspectPath(raw, ['HostConfig', 'Runtime'])],
      ['stdin once', (raw) => setInspectPath(raw, ['Config', 'StdinOnce'], true)],
      ['attach stdin', (raw) => setInspectPath(raw, ['Config', 'AttachStdin'], true)],
      ['attach stdout', (raw) => setInspectPath(raw, ['Config', 'AttachStdout'], true)],
      ['attach stderr', (raw) => setInspectPath(raw, ['Config', 'AttachStderr'], true)],
      ['args escaped', (raw) => setInspectPath(raw, ['Config', 'ArgsEscaped'], true)],
      ['domainname', (raw) => setInspectPath(raw, ['Config', 'Domainname'], 'evil.local')],
      ['onbuild', (raw) => setInspectPath(raw, ['Config', 'OnBuild'], ['RUN evil'])],
      ['unexpected config field', (raw) => setInspectPath(raw, ['Config', 'SecretOverride'], 'x')],
      ['extra volume', (raw) => setInspectPath(raw, ['Config', 'Volumes'], { '/etc': {} })],
      [
        'extra exposed port',
        (raw) => setInspectPath(raw, ['Config', 'ExposedPorts'], { '25566/tcp': {} }),
      ],
    ];
    for (const [name, mutate] of cases) {
      const raw = liveInspect({});
      mutate(raw);
      expect(`${name}:${String(projectStartupEnvelopeV1(raw))}`).toBe(`${name}:null`);
    }
  });
});
