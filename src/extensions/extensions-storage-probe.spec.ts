/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type */
import { ServiceUnavailableException } from '@nestjs/common';
import type { RestoreContainerInspect } from 'src/docker/docker.service';
import type { ExtensionsBootSnapshot } from './extensions.config';
import {
  EXTENSIONS_HOST_MIN_FREE_BYTES,
  EXTENSIONS_PROJECT_MAX_BYTES,
  EXTENSIONS_PROJECT_MAX_INODES,
  EXTENSIONS_PROJECT_RESERVE_BYTES,
  EXTENSIONS_PROJECT_RESERVE_INODES,
  evaluateExtensionStorageFloors,
} from './extensions.resources';
import {
  buildExtensionStorageProbeRequest,
  EXTENSIONS_STORAGE_PROBE_LOADER_TARGET,
  EXTENSIONS_STORAGE_PROBE_MEMORY_BYTES,
  EXTENSIONS_STORAGE_PROBE_NANO_CPUS,
  EXTENSIONS_STORAGE_PROBE_PIDS,
  EXTENSIONS_STORAGE_PROBE_POLICY,
  EXTENSIONS_STORAGE_PROBE_STATE_TARGET,
  EXTENSIONS_STORAGE_PROBE_TIMEOUT_MS,
  type ExtensionStorageProbeRequest,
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
import { ExtensionsStorageProbeService } from './extensions-storage-probe.service';

const SERVER_ID = '11111111-1111-4111-8111-111111111111';
const OPERATION_ID = '22222222-2222-4222-8222-222222222222';
const STATE_ROOT = '/srv/minepanel/extensions-v1/state';
const BIND_SOURCE = '/srv/mc-data';
const PROBE_IMAGE = `ghcr.io/minepanelproject/minepanel-fs-helper@sha256:${'a'.repeat(64)}`;

const bootOn: ExtensionsBootSnapshot = {
  enabled: true,
  writesRequested: true,
  writesEnabled: true,
  controlDir: '/run/minepanel/extensions-v1',
  warnings: [],
};
const bootOff: ExtensionsBootSnapshot = {
  enabled: false,
  writesRequested: false,
  writesEnabled: false,
  controlDir: '',
  warnings: [],
};

const request = (): ExtensionStorageProbeRequest => ({
  serverId: SERVER_ID,
  operationId: OPERATION_ID,
  stateRoot: STATE_ROOT,
  loaderRoot: `${BIND_SOURCE}/${SERVER_ID}/plugins`,
});

const receiptLine = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    version: 1,
    status: 'OK',
    policy: EXTENSIONS_STORAGE_PROBE_POLICY,
    serverId: SERVER_ID,
    hostFreeBytes: 2 * 1024 * 1024 * 1024,
    hostFreeInodes: 4_096,
    projectUsedBytes: 1_024,
    projectUsedInodes: 4,
    loaderEntries: 1,
    ...overrides,
  });

type DockerDouble = {
  createRestoreContainer: jest.Mock;
  startContainer: jest.Mock;
  waitRestoreContainer: jest.Mock;
  inspectRestoreContainer: jest.Mock;
  readRestoreContainerLogs: jest.Mock;
  removeContainer: jest.Mock;
};

const probeIdentity = (
  target: ExtensionStorageProbeRequest,
  overrides: Partial<RestoreContainerInspect> = {},
): RestoreContainerInspect => ({
  id: 'probe-container',
  image: PROBE_IMAGE,
  labels: { ...extensionStorageProbeLabels(target) },
  env: {},
  mounts: [
    {
      source: target.stateRoot,
      destination: EXTENSIONS_STORAGE_PROBE_STATE_TARGET,
      rw: false,
    },
    {
      source: target.loaderRoot,
      destination: EXTENSIONS_STORAGE_PROBE_LOADER_TARGET,
      rw: false,
    },
  ],
  running: false,
  status: 'exited',
  startedAt: '2026-01-01T00:00:00.000000000Z',
  pid: 0,
  exitCode: 0,
  ...overrides,
});

const makeDocker = (
  overrides: {
    readonly logs?: string;
    readonly exitCode?: number;
    readonly inspect?: RestoreContainerInspect;
    readonly waitError?: Error;
  } = {},
): DockerDouble => ({
  createRestoreContainer: jest.fn().mockResolvedValue('probe-container'),
  startContainer: jest.fn().mockResolvedValue(undefined),
  waitRestoreContainer: jest.fn().mockImplementation(async () => {
    if (overrides.waitError !== undefined) throw overrides.waitError;
    return { exitCode: overrides.exitCode ?? 0 };
  }),
  inspectRestoreContainer: jest
    .fn()
    .mockResolvedValue(overrides.inspect ?? probeIdentity(request())),
  readRestoreContainerLogs: jest.fn().mockResolvedValue(overrides.logs ?? `${receiptLine()}\n`),
  removeContainer: jest.fn().mockResolvedValue(undefined),
});

const configFor = (overrides: Record<string, string | undefined> = {}) => {
  const values = new Map<string, string | undefined>([
    ['SERVER_EXTENSIONS_STATE_DIR', STATE_ROOT],
    ['MC_DATA_BIND_SOURCE', BIND_SOURCE],
    ['EXTENSIONS_INSPECTOR_IMAGE', PROBE_IMAGE],
    ['MIN_FREE_DISK_MB', '1'],
  ]);
  for (const [key, value] of Object.entries(overrides)) values.set(key, value);
  return { get: (name: string) => values.get(name) };
};

const serviceFor = (
  boot: ExtensionsBootSnapshot,
  config: { get: (name: string) => string | undefined },
  docker: DockerDouble | null,
): ExtensionsStorageProbeService => {
  // SAFETY: the double exposes only ConfigService.get, the single method the
  // probe runner reads.
  const configService = config as never;
  // SAFETY: the Docker double implements the six DockerService methods the
  // probe runner calls; null exercises the unavailable-provider refusal.
  const dockerService = docker as never;
  return new ExtensionsStorageProbeService(boot, configService, dockerService);
};

const okCounters = {
  hostFreeBytes: 2 * 1024 * 1024 * 1024,
  hostFreeInodes: 4_096,
  projectUsedBytes: 1_024,
  projectUsedInodes: 4,
};

describe('extensions storage probe contract', () => {
  it('builds and validates the exact per-server request, binds and container env', () => {
    const built = buildExtensionStorageProbeRequest({
      serverId: SERVER_ID,
      operationId: OPERATION_ID,
      provider: 'paper',
      stateRootRaw: STATE_ROOT,
      bindSourceRaw: BIND_SOURCE,
    });
    expect(built).toEqual(request());
    if (built === null) throw new Error('probe request fixture');
    expect(isValidExtensionStorageProbeRequest(built)).toBe(true);
    expect(extensionStorageProbeBinds(built)).toEqual([
      `${STATE_ROOT}:${EXTENSIONS_STORAGE_PROBE_STATE_TARGET}:ro`,
      `${BIND_SOURCE}/${SERVER_ID}/plugins:${EXTENSIONS_STORAGE_PROBE_LOADER_TARGET}:ro`,
    ]);
    expect(extensionStorageProbeContainerName(OPERATION_ID)).toBe(
      `minepanel-ext-probe-${OPERATION_ID}`,
    );
    expect(extensionStorageProbeLabels(built)).toEqual({
      'minepanel.ops': `extensions:${OPERATION_ID}`,
      'minepanel.extension-server': SERVER_ID,
      'minepanel.extension-policy': EXTENSIONS_STORAGE_PROBE_POLICY,
      'minepanel.extension-verb': 'storage-probe',
    });
    expect(extensionStorageProbeEnv(built)).toEqual({
      FS_STORAGE_PROBE_POLICY: EXTENSIONS_STORAGE_PROBE_POLICY,
      FS_STORAGE_PROBE_SERVER_ID: SERVER_ID,
      FS_STORAGE_PROBE_STATE_ROOT: EXTENSIONS_STORAGE_PROBE_STATE_TARGET,
      FS_STORAGE_PROBE_LOADER_ROOT: EXTENSIONS_STORAGE_PROBE_LOADER_TARGET,
      FS_STORAGE_PROBE_DEADLINE_SECONDS: '25',
    });

    const fabric = buildExtensionStorageProbeRequest({
      serverId: SERVER_ID,
      operationId: OPERATION_ID,
      provider: 'fabric',
      stateRootRaw: STATE_ROOT,
      bindSourceRaw: `${BIND_SOURCE}/`,
    });
    expect(fabric?.loaderRoot).toBe(`${BIND_SOURCE}/${SERVER_ID}/mods`);

    const badInputs = [
      { stateRootRaw: 'relative/state', bindSourceRaw: BIND_SOURCE },
      { stateRootRaw: '/state/../etc', bindSourceRaw: BIND_SOURCE },
      { stateRootRaw: STATE_ROOT, bindSourceRaw: 'relative' },
      { stateRootRaw: undefined, bindSourceRaw: BIND_SOURCE },
    ];
    for (const bad of badInputs) {
      expect(
        buildExtensionStorageProbeRequest({
          serverId: SERVER_ID,
          operationId: OPERATION_ID,
          provider: 'paper',
          stateRootRaw: bad.stateRootRaw,
          bindSourceRaw: bad.bindSourceRaw,
        }),
      ).toBeNull();
    }
    expect(
      isValidExtensionStorageProbeRequest({
        ...request(),
        loaderRoot: `${BIND_SOURCE}/${SERVER_ID}/world`,
      }),
    ).toBe(false);
    expect(isValidExtensionStorageProbeRequest({ ...request(), operationId: 'nope' })).toBe(false);
  });

  it('parses the bounded receipt and maps helper refusals to typed probe refusals', () => {
    expect(parseExtensionStorageProbeReceipt(receiptLine(), request())).toEqual({
      kind: 'ok',
      receipt: {
        version: 1,
        status: 'OK',
        policy: EXTENSIONS_STORAGE_PROBE_POLICY,
        serverId: SERVER_ID,
        hostFreeBytes: 2 * 1024 * 1024 * 1024,
        hostFreeInodes: 4_096,
        projectUsedBytes: 1_024,
        projectUsedInodes: 4,
        loaderEntries: 1,
      },
    });
    expect(
      parseExtensionStorageProbeReceipt(
        JSON.stringify({ version: 1, status: 'REFUSED', reason: 'COUNTERS_UNSUPPORTED' }),
        request(),
      ),
    ).toEqual({ kind: 'refused', reason: 'COUNTERS_UNSUPPORTED' });
    const invalidLines = [
      receiptLine({ policy: 'other' }),
      receiptLine({ serverId: '33333333-3333-4333-8333-333333333333' }),
      receiptLine({ hostFreeBytes: -1 }),
      receiptLine({ hostFreeInodes: 1.5 }),
      receiptLine({ extra: 'x' }),
    ];
    for (const line of invalidLines) {
      expect(parseExtensionStorageProbeReceipt(line, request()).kind).toBe('invalid');
    }
    expect(parseExtensionStorageProbeReceiptLine(`2026-01-01T00:00:00Z ${receiptLine()}`)).toBe(
      receiptLine(),
    );
    expect(parseExtensionStorageProbeReceiptLine('no receipt')).toBeNull();
    expect(parseExtensionStorageProbeReceiptLine('x'.repeat(5_000))).toBeNull();

    expect(mapStorageProbeHelperRefusal('COUNTERS_UNSUPPORTED')).toBe('COUNTERS_UNSUPPORTED');
    expect(mapStorageProbeHelperRefusal('STATFS_FAILED')).toBe('COUNTERS_UNSUPPORTED');
    expect(mapStorageProbeHelperRefusal('INVALID_REQUEST')).toBe('INVALID_REQUEST');
    expect(mapStorageProbeHelperRefusal('LOADER_UNAVAILABLE')).toBe('PROBE_UNAVAILABLE');
    expect(mapStorageProbeHelperRefusal('ENTRY_LIMIT')).toBe('PROBE_UNAVAILABLE');
    expect(mapStorageProbeHelperRefusal('UNKNOWN_HELPER_CODE')).toBe('PROBE_UNAVAILABLE');
  });

  it('proves the helper container identity: pinned image, labels and exactly two read-only mounts', () => {
    const target = request();
    const input = {
      image: PROBE_IMAGE,
      labels: extensionStorageProbeLabels(target),
      binds: extensionStorageProbeBinds(target),
    };
    const identity = probeIdentity(target);
    expect(verifyExtensionStorageProbeInspect(identity, input)).toBe(true);
    expect(
      verifyExtensionStorageProbeInspect(probeIdentity(target, { running: true }), input),
    ).toBe(false);
    expect(
      verifyExtensionStorageProbeInspect(probeIdentity(target, { image: 'other:latest' }), input),
    ).toBe(false);
    expect(
      verifyExtensionStorageProbeInspect(
        probeIdentity(target, {
          labels: { ...extensionStorageProbeLabels(target), 'minepanel.ops': 'extensions:other' },
        }),
        input,
      ),
    ).toBe(false);
    expect(
      verifyExtensionStorageProbeInspect(
        probeIdentity(target, { mounts: identity.mounts.slice(1) }),
        input,
      ),
    ).toBe(false);
    expect(
      verifyExtensionStorageProbeInspect(
        probeIdentity(target, {
          mounts: [
            {
              source: target.stateRoot,
              destination: EXTENSIONS_STORAGE_PROBE_STATE_TARGET,
              rw: true,
            },
            {
              source: target.loaderRoot,
              destination: EXTENSIONS_STORAGE_PROBE_LOADER_TARGET,
              rw: false,
            },
          ],
        }),
        input,
      ),
    ).toBe(false);
    expect(
      verifyExtensionStorageProbeInspect(
        probeIdentity(target, {
          mounts: [...identity.mounts, { source: '/srv/other', destination: '/other', rw: false }],
        }),
        input,
      ),
    ).toBe(false);
  });

  it('applies the design §4 host floor and project quota to measured counters', () => {
    expect(evaluateExtensionStorageFloors(okCounters)).toEqual({ ok: true });
    expect(
      evaluateExtensionStorageFloors({
        ...okCounters,
        projectUsedBytes: EXTENSIONS_PROJECT_MAX_BYTES - EXTENSIONS_PROJECT_RESERVE_BYTES,
      }),
    ).toEqual({ ok: true });
    expect(
      evaluateExtensionStorageFloors({
        ...okCounters,
        projectUsedBytes: EXTENSIONS_PROJECT_MAX_BYTES - EXTENSIONS_PROJECT_RESERVE_BYTES + 1,
      }),
    ).toEqual({ ok: false, reasons: ['PROJECT_QUOTA'] });
    expect(
      evaluateExtensionStorageFloors({
        ...okCounters,
        projectUsedInodes: EXTENSIONS_PROJECT_MAX_INODES - EXTENSIONS_PROJECT_RESERVE_INODES + 1,
      }),
    ).toEqual({ ok: false, reasons: ['PROJECT_INODE_QUOTA'] });
    expect(evaluateExtensionStorageFloors({ ...okCounters, hostFreeBytes: 1_024 })).toEqual({
      ok: false,
      reasons: ['HOST_DISK_FLOOR'],
    });
    expect(evaluateExtensionStorageFloors({ ...okCounters, hostFreeInodes: 1_023 })).toEqual({
      ok: false,
      reasons: ['HOST_INODE_FLOOR'],
    });
    // The deployment disk floor raises the 1 GiB design minimum.
    expect(
      evaluateExtensionStorageFloors(
        { ...okCounters, hostFreeBytes: EXTENSIONS_HOST_MIN_FREE_BYTES },
        2 * 1024 * 1024 * 1024,
      ),
    ).toEqual({ ok: false, reasons: ['HOST_DISK_FLOOR'] });
    expect(evaluateExtensionStorageFloors({ ...okCounters, hostFreeBytes: Number.NaN })).toEqual({
      ok: false,
      reasons: ['PROJECT_QUOTA'],
    });
  });
});

describe('extensions storage probe runner', () => {
  it('does no Docker or filesystem work while the flags are off', async () => {
    const docker = makeDocker();
    const service = serviceFor(bootOff, configFor(), docker);
    const probeInput = {
      serverId: SERVER_ID,
      operationId: OPERATION_ID,
      provider: 'paper' as const,
    };
    expect(await service.measure(probeInput)).toEqual({ ok: false, refusal: 'WRITES_DISABLED' });
    expect(await service.check(probeInput)).toEqual({ ok: false, reason: 'WRITES_DISABLED' });
    expect(docker.createRestoreContainer).not.toHaveBeenCalled();
    expect(docker.startContainer).not.toHaveBeenCalled();
    expect(docker.removeContainer).not.toHaveBeenCalled();
  });

  it('refuses an invalid request, missing image or missing Docker without side effects', async () => {
    const docker = makeDocker();
    const probeInput = {
      serverId: SERVER_ID,
      operationId: OPERATION_ID,
      provider: 'paper' as const,
    };
    const invalid = await serviceFor(
      bootOn,
      configFor({ SERVER_EXTENSIONS_STATE_DIR: 'relative' }),
      docker,
    ).measure(probeInput);
    expect(invalid).toEqual({ ok: false, refusal: 'INVALID_REQUEST' });
    const noImage = await serviceFor(
      bootOn,
      configFor({ EXTENSIONS_INSPECTOR_IMAGE: undefined }),
      docker,
    ).measure(probeInput);
    expect(noImage).toEqual({ ok: false, refusal: 'PROBE_UNAVAILABLE' });
    expect(await serviceFor(bootOn, configFor(), null).measure(probeInput)).toEqual({
      ok: false,
      refusal: 'PROBE_UNAVAILABLE',
    });
    expect(docker.createRestoreContainer).not.toHaveBeenCalled();
  });

  it('runs one bounded networkless read-only probe container and returns the measured counters', async () => {
    const docker = makeDocker();
    const service = serviceFor(bootOn, configFor(), docker);
    const check = await service.check({
      serverId: SERVER_ID,
      operationId: OPERATION_ID,
      provider: 'paper',
    });
    expect(check).toEqual({ ok: true, counters: okCounters, loaderEntries: 1 });
    expect(docker.createRestoreContainer).toHaveBeenCalledWith({
      name: `minepanel-ext-probe-${OPERATION_ID}`,
      image: PROBE_IMAGE,
      cmd: ['storage-probe'],
      env: extensionStorageProbeEnv(request()),
      labels: extensionStorageProbeLabels(request()),
      binds: extensionStorageProbeBinds(request()),
      memoryBytes: EXTENSIONS_STORAGE_PROBE_MEMORY_BYTES,
      nanoCpus: EXTENSIONS_STORAGE_PROBE_NANO_CPUS,
      pidsLimit: EXTENSIONS_STORAGE_PROBE_PIDS,
    });
    expect(docker.waitRestoreContainer).toHaveBeenCalledWith(
      'probe-container',
      EXTENSIONS_STORAGE_PROBE_TIMEOUT_MS,
    );
    expect(docker.removeContainer).toHaveBeenCalledWith('probe-container', true);
  });

  it('refuses the measured floor/quota as INSUFFICIENT_RESOURCES and unmeasurable as PROBE_UNAVAILABLE', async () => {
    const probeInput = {
      serverId: SERVER_ID,
      operationId: OPERATION_ID,
      provider: 'paper' as const,
    };
    const quota = makeDocker({
      logs: `${receiptLine({ projectUsedBytes: EXTENSIONS_PROJECT_MAX_BYTES })}\n`,
    });
    expect(await serviceFor(bootOn, configFor(), quota).check(probeInput)).toEqual({
      ok: false,
      reason: 'INSUFFICIENT_RESOURCES',
    });
    expect(quota.removeContainer).toHaveBeenCalled();

    const hostFloor = makeDocker({ logs: `${receiptLine({ hostFreeInodes: 16 })}\n` });
    expect(await serviceFor(bootOn, configFor(), hostFloor).check(probeInput)).toEqual({
      ok: false,
      reason: 'INSUFFICIENT_RESOURCES',
    });

    const refusalCases = [
      { reason: 'COUNTERS_UNSUPPORTED', expected: 'COUNTERS_UNSUPPORTED' },
      { reason: 'STATFS_FAILED', expected: 'COUNTERS_UNSUPPORTED' },
      { reason: 'LOADER_UNAVAILABLE', expected: 'PROBE_UNAVAILABLE' },
      { reason: 'ENTRY_LIMIT', expected: 'PROBE_UNAVAILABLE' },
    ];
    for (const refusal of refusalCases) {
      const refused = makeDocker({
        exitCode: 1,
        logs: `${JSON.stringify({ version: 1, status: 'REFUSED', reason: refusal.reason })}\n`,
      });
      const service = serviceFor(bootOn, configFor(), refused);
      expect(await service.measure(probeInput)).toEqual({
        ok: false,
        refusal: refusal.expected,
      });
      expect(await service.check(probeInput)).toEqual({ ok: false, reason: 'PROBE_UNAVAILABLE' });
      expect(refused.removeContainer).toHaveBeenCalled();
    }
  });

  it('fails closed on container identity, timeout and unreadable receipts', async () => {
    const probeInput = {
      serverId: SERVER_ID,
      operationId: OPERATION_ID,
      provider: 'paper' as const,
    };
    const identity = makeDocker({ inspect: probeIdentity(request(), { image: 'other' }) });
    expect(await serviceFor(bootOn, configFor(), identity).measure(probeInput)).toEqual({
      ok: false,
      refusal: 'CONTAINER_IDENTITY_MISMATCH',
    });
    expect(identity.readRestoreContainerLogs).not.toHaveBeenCalled();
    expect(identity.removeContainer).toHaveBeenCalled();

    const timeout = makeDocker({
      waitError: new ServiceUnavailableException('Container operation exceeded its deadline'),
    });
    expect(await serviceFor(bootOn, configFor(), timeout).measure(probeInput)).toEqual({
      ok: false,
      refusal: 'CONTAINER_TIMEOUT',
    });
    expect(timeout.removeContainer).toHaveBeenCalled();

    const garbage = makeDocker({ logs: 'no json here\n' });
    expect(await serviceFor(bootOn, configFor(), garbage).measure(probeInput)).toEqual({
      ok: false,
      refusal: 'RECEIPT_INVALID',
    });

    const failedExit = makeDocker({ exitCode: 1, logs: 'no receipt\n' });
    expect(await serviceFor(bootOn, configFor(), failedExit).measure(probeInput)).toEqual({
      ok: false,
      refusal: 'CONTAINER_FAILED',
    });
  });

  it('raises the host disk floor to the deployment disk floor when it exceeds 1 GiB', () => {
    expect(
      serviceFor(bootOn, configFor({ MIN_FREE_DISK_MB: '2048' }), makeDocker()).hostFloorBytes(),
    ).toBe(2 * 1024 * 1024 * 1024);
    expect(
      serviceFor(bootOn, configFor({ MIN_FREE_DISK_MB: '1' }), makeDocker()).hostFloorBytes(),
    ).toBe(EXTENSIONS_HOST_MIN_FREE_BYTES);
  });
});
