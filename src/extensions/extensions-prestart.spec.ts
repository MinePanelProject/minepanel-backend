/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import crypto from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import type { ExtensionsBootSnapshot } from './extensions.config';
import { type ExtensionHostRecord, ExtensionsControlStore } from './extensions-control';
import { type ExtensionCustodyView, ExtensionsFenceService } from './extensions-fence.service';
import {
  EXTENSIONS_PRESTART_POLICY,
  type ExtensionPrestartAdmission,
  type ExtensionPrestartProof,
  extensionInventoryDigest,
  extensionPrestartEnv,
  extensionPrestartLabels,
  isIssuedExtensionPrestartProof,
  issueExtensionPrestartPreflight,
  issueExtensionPrestartProof,
  isValidExtensionPrestartRequest,
  parseExtensionPrestartReceipt,
} from './extensions-prestart';
import { ExtensionsPrestartService } from './extensions-prestart.service';

const SERVER_ID = '11111111-1111-4111-8111-111111111111';
const ENROLLMENT_ID = '44444444-4444-4444-8444-444444444444';
const PACKAGE_ID = '33333333-3333-4333-8333-333333333333';
const RELEASE_ID = '55555555-5555-4555-8555-555555555555';
const CONTAINER_ID = 'a'.repeat(64);
const HELPER_IMAGE = `ghcr.io/minepanelproject/minepanel-fs-helper@sha256:${'a'.repeat(64)}`;
const INSTALLATION_ID = 'gate-b-installation';
const BIND_SOURCE = '/srv/minepanel/mc-data';
const JAR_BYTES = 4096;
const JAR_SHA = crypto.createHash('sha256').update('prestart-fixture-jar').digest('hex');
const CATALOG_SHA = 'c'.repeat(64);
const CATALOG_IDENTITY = { device: '1', inode: '2', size: '10', mtimeMs: 1, ctimeMs: 1 };
const PROFILE = {
  provider: 'paper' as const,
  minecraftVersion: '1.21.1',
  loaderVersion: 'paper-133',
  jvmVersion: 'jdk-25.0.4+7',
  image:
    'itzg/minecraft-server:2026.8.2@sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4',
  platform: 'linux/arm64',
};
const HELPER_LOADER_DIR = `${BIND_SOURCE}/${SERVER_ID}/plugins`;

const bootSnapshot: ExtensionsBootSnapshot = {
  enabled: false,
  writesRequested: false,
  writesEnabled: false,
  controlDir: '/control',
  warnings: [],
};

type ConfigDouble = { get: (key: string) => string | undefined };
type DockerDouble = {
  createRestoreContainer: jest.Mock;
  startContainer: jest.Mock;
  waitRestoreContainer: jest.Mock;
  inspectRestoreContainer: jest.Mock;
  readRestoreContainerLogs: jest.Mock;
  removeContainer: jest.Mock;
  inspectContainer: jest.Mock;
};
type DbDouble = { execute: jest.Mock; transaction: jest.Mock };
type FenceDouble = { custody: jest.Mock; assertStartInTx: jest.Mock };

const makeConfig = (overrides: Readonly<Record<string, string | undefined>> = {}): ConfigDouble => {
  const defaults = {
    EXTENSIONS_INSPECTOR_IMAGE: HELPER_IMAGE,
    MC_DATA_BIND_SOURCE: BIND_SOURCE,
    FS_DEPLOYMENT_ID: INSTALLATION_ID,
  } as const;
  return {
    get: (key: string): string | undefined =>
      Object.hasOwn(overrides, key)
        ? overrides[key]
        : Object.hasOwn(defaults, key)
          ? defaults[key as keyof typeof defaults]
          : undefined,
  };
};

const hostRecord = (overrides: Partial<ExtensionHostRecord> = {}): ExtensionHostRecord => ({
  version: 1,
  installationId: INSTALLATION_ID,
  serverId: SERVER_ID,
  enrollmentId: ENROLLMENT_ID,
  state: 'active',
  recoveryHold: false,
  bindingGeneration: 'gen-1',
  attestedAt: '2026-12-27T12:00:00.000Z',
  profile: PROFILE,
  containerId: CONTAINER_ID,
  dataBind: { device: '1', inode: '2' },
  loaderBind: { device: '1', inode: '3' },
  ...overrides,
});

const enrolledCustody = (record: ExtensionHostRecord = hostRecord()): ExtensionCustodyView => ({
  kind: 'enrolled',
  state: record.state,
  hold: record.recoveryHold,
  record,
});

const release = () => ({
  releaseId: RELEASE_ID,
  packageId: PACKAGE_ID,
  serverIds: [SERVER_ID],
  loaderIds: ['fixture-plugin'],
  profile: PROFILE,
  version: '1.0.0',
  bytes: JAR_BYTES,
  sha256: JAR_SHA,
  requires: [],
  conflicts: [],
  provenance: 'operator-vetted',
  license: 'MIT',
});

const catalogSnapshot = (releases = [release()]) => ({
  catalog: { version: 1 as const, releases },
  sha256: CATALOG_SHA,
  fileIdentity: CATALOG_IDENTITY,
  bytes: 10,
});

const inventoryRow = () => ({
  package_id: PACKAGE_ID,
  release_id: RELEASE_ID,
  digest: JAR_SHA,
  size_bytes: String(JAR_BYTES),
  state: 'enabled',
  live_leaf: `mp-${PACKAGE_ID}.jar`,
});

const preflightQueue = () => [
  [
    {
      enrollment_id: ENROLLMENT_ID,
      profile: 'paper',
      binding_generation: 'gen-1',
      recovery_hold: false,
    },
  ],
  [{ revision: 'b'.repeat(64) }],
  [inventoryRow()],
  [{ count: 0 }],
];

const receiptLine = (overrides: Readonly<Record<string, unknown>> = {}): string =>
  `${JSON.stringify({
    version: 1,
    status: 'OK',
    policy: EXTENSIONS_PRESTART_POLICY,
    serverId: SERVER_ID,
    enrollmentId: ENROLLMENT_ID,
    entries: 1,
    rootDevice: '1',
    rootInode: '3',
    ...overrides,
  })}\n`;

interface Harness {
  readonly service: ExtensionsPrestartService;
  readonly db: DbDouble;
  readonly docker: DockerDouble;
  readonly fence: FenceDouble;
  readonly queue: unknown[];
  readonly calls: string[];
  inTransaction: () => boolean;
}

const buildHarness = (
  options: {
    readonly config?: ConfigDouble;
    readonly boot?: ExtensionsBootSnapshot;
    readonly docker?: Partial<DockerDouble>;
    readonly fence?: Partial<FenceDouble>;
  } = {},
): Harness => {
  const queue: unknown[] = [];
  const calls: string[] = [];
  let txActive = false;
  const execute = jest.fn(async () => {
    calls.push(txActive ? 'tx:execute' : 'db:execute');
    return queue.shift() ?? [];
  });
  const db: DbDouble = {
    execute,
    transaction: jest.fn(async (callback: (tx: { execute: jest.Mock }) => Promise<void>) => {
      calls.push('tx:begin');
      txActive = true;
      try {
        return await callback({ execute });
      } finally {
        txActive = false;
        calls.push('tx:end');
      }
    }),
  };
  let capturedHelperEnv: Record<string, string> = {};
  const docker: DockerDouble = {
    createRestoreContainer: jest.fn(async () => {
      calls.push('docker:create');
      return 'prestart-helper';
    }),
    startContainer: jest.fn(async () => {
      calls.push('docker:start');
      return undefined;
    }),
    waitRestoreContainer: jest.fn(async () => {
      calls.push('docker:wait');
      return { exitCode: 0 };
    }),
    inspectRestoreContainer: jest.fn(async () => {
      calls.push('docker:inspect');
      return {
        id: 'prestart-helper',
        image: HELPER_IMAGE,
        labels: { ...extensionPrestartLabels(SERVER_ID) },
        env: { ...capturedHelperEnv },
        mounts: [{ source: HELPER_LOADER_DIR, destination: '/loader', rw: false }],
        running: false,
        status: 'exited',
        startedAt: '2026-01-01T00:00:00.000000000Z',
        pid: 0,
        exitCode: 0,
      };
    }),
    readRestoreContainerLogs: jest.fn(async () => {
      calls.push('docker:logs');
      return receiptLine();
    }),
    removeContainer: jest.fn(async () => {
      calls.push('docker:remove');
      return undefined;
    }),
    inspectContainer: jest.fn(async () => {
      calls.push('docker:inspect-container');
      if (txActive) throw new Error('docker I/O inside transaction');
      return {
        id: CONTAINER_ID,
        name: '/target',
        image: PROFILE.image,
        status: 'exited',
        running: false,
        restartCount: 0,
        startedAt: '',
        finishedAt: '',
        exitCode: 0,
        oomKilled: false,
      };
    }),
    ...options.docker,
  };
  const baseCreate = docker.createRestoreContainer;
  docker.createRestoreContainer = jest.fn(async (spec: { env?: Record<string, string> }) => {
    const env = spec.env;
    if (env !== undefined) capturedHelperEnv = env;
    return baseCreate(spec);
  });
  const fence: FenceDouble = {
    custody: jest.fn(async () => {
      calls.push('fence:custody');
      if (txActive) throw new Error('custody I/O inside transaction');
      return enrolledCustody();
    }),
    assertStartInTx: jest.fn(async () => {
      calls.push('fence:assertStartInTx');
      return undefined;
    }),
    ...options.fence,
  };
  const config = options.config ?? makeConfig();
  // SAFETY: the doubles expose only the narrow methods the service calls.
  const dbArg = db as never;
  // SAFETY: same narrow ConfigService.get surface used by the service.
  const configArg = config as never;
  // SAFETY: same narrow ExtensionsFenceService surface used by the service.
  const fenceArg = fence as never;
  // SAFETY: same narrow DockerService surface used by the service.
  const dockerArg = docker as never;
  const service = new ExtensionsPrestartService(
    dbArg,
    configArg,
    fenceArg,
    options.boot ?? bootSnapshot,
    dockerArg,
  );
  return { service, db, docker, fence, queue, calls, inTransaction: () => txActive };
};

const expectRefusal = async (
  promise: Promise<unknown>,
  status: number,
  error: string,
  reason: string,
): Promise<void> => {
  await expect(promise).rejects.toMatchObject({
    status,
    response: expect.objectContaining({ error, reason }),
  });
};

const finalQueue = (
  overrides: { readonly actor?: unknown; readonly restoreRows?: unknown[] } = {},
): unknown[][] => [
  [],
  [],
  [],
  [],
  [{ status: 'STARTING', container_id: CONTAINER_ID }],
  [overrides.actor ?? { role: 'ADMIN', status: 'ACTIVE', must_change_password: false }],
  [],
  [],
  [],
  overrides.restoreRows ?? [],
];

describe('Item 14 prestart verifier service (unit)', () => {
  let loadCatalogSpy: jest.SpyInstance;
  let driftSpy: jest.SpyInstance;

  beforeEach(() => {
    loadCatalogSpy = jest
      .spyOn(ExtensionsControlStore.prototype, 'loadCatalog')
      .mockResolvedValue(catalogSnapshot());
    driftSpy = jest
      .spyOn(ExtensionsControlStore.prototype, 'verifyCatalogDrift')
      .mockResolvedValue('stable');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('verifies an enrolled stopped tree through the helper and finalizes start checks', async () => {
    const harness = buildHarness();
    harness.queue.push(...preflightQueue());
    const admission = await harness.service.prepareStart({
      serverId: SERVER_ID,
      containerId: CONTAINER_ID,
      custody: enrolledCustody(),
    });
    expect(admission?.kind).toBe('verified-start');
    if (admission?.kind !== 'verified-start') throw new Error('missing proof');
    expect(isIssuedExtensionPrestartProof(admission.proof)).toBe(true);
    expect(admission.proof).toMatchObject({
      serverId: SERVER_ID,
      enrollmentId: ENROLLMENT_ID,
      containerId: CONTAINER_ID,
      bindingGeneration: 'gen-1',
      catalogSha256: CATALOG_SHA,
      rootDevice: '1',
      rootInode: '3',
      expectedEntries: 1,
    });
    expect(admission.proof.inventoryDigest).toMatch(/^[0-9a-f]{64}$/u);
    const createSpec = harness.docker.createRestoreContainer.mock.calls[0]?.[0] as {
      readonly name: string;
      readonly image: string;
      readonly cmd: string[];
      readonly env: Record<string, string>;
      readonly labels: Record<string, string>;
      readonly binds: string[];
      readonly memoryBytes: number;
      readonly nanoCpus: number;
      readonly pidsLimit: number;
    };
    expect(createSpec.name).toBe(`minepanel-ext-prestart-${SERVER_ID}`);
    expect(createSpec.image).toBe(HELPER_IMAGE);
    expect(createSpec.cmd).toEqual(['prestart']);
    expect(createSpec.binds).toEqual([`${HELPER_LOADER_DIR}:/loader:ro`]);
    expect(createSpec.labels).toEqual({ ...extensionPrestartLabels(SERVER_ID) });
    expect(createSpec.env).toEqual({
      ...extensionPrestartEnv({
        serverId: SERVER_ID,
        enrollmentId: ENROLLMENT_ID,
        expected: [{ leaf: `mp-${PACKAGE_ID}.jar`, sha256: JAR_SHA, bytes: JAR_BYTES }],
      }),
    });
    expect(createSpec.memoryBytes).toBe(128 * 1024 * 1024);
    expect(createSpec.nanoCpus).toBe(500_000_000);
    expect(createSpec.pidsLimit).toBe(32);
    expect(harness.docker.removeContainer).toHaveBeenCalledWith('prestart-helper', true);
    expect(harness.docker.inspectContainer).not.toHaveBeenCalled();

    harness.queue.push(...finalQueue());
    await harness.service.finalRecheck({
      serverId: SERVER_ID,
      containerId: CONTAINER_ID,
      proof: admission.proof,
      actorId: 'admin-1',
      actorRole: 'ADMIN',
      expectedStatus: 'STARTING',
    });
    expect(harness.fence.assertStartInTx).toHaveBeenCalledTimes(1);
    expect(driftSpy).toHaveBeenCalled();
    expect(loadCatalogSpy).toHaveBeenCalled();
    // The in-tx execute mock never ran Docker/control I/O: only fence's mocked
    // assertStartInTx and SQL executes were invoked inside the transaction.
    expect(harness.inTransaction()).toBe(false);
  });

  it('maps helper tree refusals to quarantine with the typed reason', async () => {
    const cases = [
      ['DIGEST_MISMATCH', 'DIGEST_MISMATCH'],
      ['MISSING_ARTIFACT', 'MISSING_ARTIFACT'],
      ['UNEXPECTED_ENTRY', 'UNEXPECTED_ENTRY'],
      ['EXECUTABLE_ENTRY', 'EXECUTABLE_ENTRY'],
      ['SCRATCH_PRESENT', 'SCRATCH_PRESENT'],
      ['BAD_ENTRY', 'BAD_ENTRY'],
      ['LOADER_ENTRY_CAP', 'LOADER_ENTRY_CAP'],
    ] as const;
    for (const [helperReason, mapped] of cases) {
      const harness = buildHarness({
        docker: {
          waitRestoreContainer: jest.fn(async () => ({ exitCode: 1 })),
          readRestoreContainerLogs: jest.fn(
            async () =>
              `${JSON.stringify({ version: 1, status: 'REFUSED', reason: helperReason })}\n`,
          ),
        },
      });
      harness.queue.push(...preflightQueue());
      await expectRefusal(
        harness.service.prepareStart({
          serverId: SERVER_ID,
          containerId: CONTAINER_ID,
          custody: enrolledCustody(),
        }),
        409,
        'ExtensionQuarantined',
        mapped,
      );
      expect(harness.docker.removeContainer).toHaveBeenCalledWith('prestart-helper', true);
    }
  });

  it('refuses blank helper receipts and non-matching helper refusals', async () => {
    const blank = buildHarness({
      docker: {
        waitRestoreContainer: jest.fn(async () => ({ exitCode: 0 })),
        readRestoreContainerLogs: jest.fn(async () => 'not-a-receipt\n'),
      },
    });
    blank.queue.push(...preflightQueue());
    await expectRefusal(
      blank.service.prepareStart({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        custody: enrolledCustody(),
      }),
      503,
      'ExtensionUnavailable',
      'HELPER_UNAVAILABLE',
    );
    const forged = buildHarness({
      docker: {
        waitRestoreContainer: jest.fn(async () => ({ exitCode: 0 })),
        readRestoreContainerLogs: jest.fn(async () => receiptLine({ entries: 2 })),
      },
    });
    forged.queue.push(...preflightQueue());
    await expectRefusal(
      forged.service.prepareStart({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        custody: enrolledCustody(),
      }),
      503,
      'ExtensionUnavailable',
      'HELPER_UNAVAILABLE',
    );
  });

  it('refuses revoked approvals, holds, catalog drift and outage', async () => {
    const revoked = buildHarness();
    loadCatalogSpy.mockResolvedValue(catalogSnapshot([]));
    revoked.queue.push(...preflightQueue());
    await expectRefusal(
      revoked.service.prepareStart({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        custody: enrolledCustody(),
      }),
      409,
      'ExtensionApprovalRequired',
      'APPROVAL_REQUIRED',
    );
    expect(revoked.docker.createRestoreContainer).not.toHaveBeenCalled();

    const hold = buildHarness();
    const held = hostRecord({ recoveryHold: true });
    hold.queue.push(...preflightQueue());
    await expectRefusal(
      hold.service.prepareStart({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        custody: enrolledCustody(held),
      }),
      409,
      'ExtensionQuarantined',
      'HOLD_ACTIVE',
    );

    const drifted = buildHarness();
    driftSpy.mockResolvedValue('drifted');
    drifted.queue.push(...preflightQueue());
    await expectRefusal(
      drifted.service.prepareStart({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        custody: enrolledCustody(),
      }),
      412,
      'ExtensionRevisionStale',
      'CATALOG_DRIFT',
    );

    const unavailable = buildHarness();
    driftSpy.mockResolvedValue('unavailable');
    unavailable.queue.push(...preflightQueue());
    await expectRefusal(
      unavailable.service.prepareStart({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        custody: enrolledCustody(),
      }),
      503,
      'ExtensionUnavailable',
      'CATALOG_UNAVAILABLE',
    );
  });

  it('refuses host record binding mismatches and inventory edits', async () => {
    const wrongBinding = buildHarness();
    wrongBinding.queue.push(...preflightQueue());
    await expectRefusal(
      wrongBinding.service.prepareStart({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        custody: enrolledCustody(
          hostRecord({ enrollmentId: '66666666-6666-4666-8666-666666666666' }),
        ),
      }),
      409,
      'ExtensionQuarantined',
      'ENROLLMENT_MISMATCH',
    );

    const bindingMismatch = buildHarness({
      docker: {
        readRestoreContainerLogs: jest.fn(async () => receiptLine({ rootInode: '99' })),
      },
    });
    const mismatchQueue = preflightQueue();
    bindingMismatch.queue.push(...mismatchQueue);
    await expectRefusal(
      bindingMismatch.service.prepareStart({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        custody: enrolledCustody(),
      }),
      409,
      'ExtensionQuarantined',
      'HOST_BINDING_MISMATCH',
    );

    const inventoryMismatch = buildHarness();
    const badInventory = preflightQueue();
    badInventory[2] = [{ ...inventoryRow(), live_leaf: 'mp-not-a-leaf.jar' }];
    inventoryMismatch.queue.push(...badInventory);
    await expectRefusal(
      inventoryMismatch.service.prepareStart({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        custody: enrolledCustody(),
      }),
      409,
      'ExtensionQuarantined',
      'INVENTORY_MISMATCH',
    );
  });

  it('refuses when the scan helper times out or the worker lane is busy', async () => {
    const timedOut = buildHarness({
      docker: {
        waitRestoreContainer: jest.fn(async () => {
          throw new ServiceUnavailableException('deadline');
        }),
      },
    });
    timedOut.queue.push(...preflightQueue());
    await expectRefusal(
      timedOut.service.prepareStart({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        custody: enrolledCustody(),
      }),
      503,
      'ExtensionUnavailable',
      'SCAN_TIMEOUT',
    );

    const hostLaneBusy = buildHarness();
    const laneQueue = preflightQueue();
    laneQueue[3] = [{ count: 1 }];
    hostLaneBusy.queue.push(...laneQueue);
    await expectRefusal(
      hostLaneBusy.service.prepareStart({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        custody: enrolledCustody(),
      }),
      409,
      'ExtensionBusy',
      'WORKER_LANE',
    );
    expect(hostLaneBusy.docker.createRestoreContainer).not.toHaveBeenCalled();

    let releaseCreate: ((id: string) => void) | null = null;
    type ResolveGate = { resolve?: (id: string) => void };
    const createGate: ResolveGate = {};
    const inProcessBusy = buildHarness({
      docker: {
        createRestoreContainer: jest.fn(
          () =>
            new Promise<string>((resolve) => {
              releaseCreate = resolve;
              createGate.resolve = resolve;
            }),
        ),
      },
    });
    inProcessBusy.queue.push(...preflightQueue());
    const first = inProcessBusy.service.prepareStart({
      serverId: SERVER_ID,
      containerId: CONTAINER_ID,
      custody: enrolledCustody(),
    });
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    inProcessBusy.queue.push(...preflightQueue());
    await expectRefusal(
      inProcessBusy.service.prepareStart({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        custody: enrolledCustody(),
      }),
      409,
      'ExtensionBusy',
      'WORKER_LANE',
    );
    expect(releaseCreate).not.toBeNull();
    expect(createGate.resolve).toBeDefined();
    createGate.resolve?.('helper-2');
    await first;
    expect(inProcessBusy.docker.removeContainer).toHaveBeenCalledWith('helper-2', true);
  });

  it('is a no-op passthrough for positively unenrolled targets', async () => {
    const harness = buildHarness();
    await expect(
      harness.service.prepareStart({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        custody: { kind: 'unenrolled' },
      }),
    ).resolves.toBeUndefined();
    await expect(
      harness.service.preflightStart({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        custody: { kind: 'unconfigured' },
      }),
    ).resolves.toBeUndefined();
    expect(harness.db.execute).not.toHaveBeenCalled();
    expect(harness.fence.custody).not.toHaveBeenCalled();
    expect(harness.docker.createRestoreContainer).not.toHaveBeenCalled();
  });

  it('enforces final recheck ordering without I/O inside PG locks', async () => {
    const harness = buildHarness();
    harness.queue.push(...preflightQueue());
    const admission = (await harness.service.prepareStart({
      serverId: SERVER_ID,
      containerId: CONTAINER_ID,
      custody: enrolledCustody(),
    })) as ExtensionPrestartAdmission;
    if (admission?.kind !== 'verified-start') throw new Error('missing proof');
    harness.calls.length = 0;
    harness.queue.push(...finalQueue());
    await harness.service.finalRecheck({
      serverId: SERVER_ID,
      containerId: CONTAINER_ID,
      proof: admission.proof,
      actorId: 'admin-1',
      actorRole: 'ADMIN',
      expectedStatus: 'STARTING',
    });
    const order = harness.calls;
    const custodyIndex = order.indexOf('fence:custody');
    const inspectIndex = order.indexOf('docker:inspect-container');
    const txBegin = order.indexOf('tx:begin');
    const txEnd = order.indexOf('tx:end');
    expect(custodyIndex).toBeGreaterThanOrEqual(0);
    expect(inspectIndex).toBeGreaterThan(custodyIndex);
    expect(txBegin).toBeGreaterThan(inspectIndex);
    expect(txEnd).toBeGreaterThan(txBegin);
    expect(
      order.filter((entry) => entry.startsWith('docker:') && entry !== 'docker:inspect-container'),
    ).toEqual([]);
    expect(harness.inTransaction()).toBe(false);
    expect(driftSpy.mock.invocationCallOrder.at(-1)).toBeLessThan(
      harness.docker.inspectContainer.mock.invocationCallOrder.at(-1) as number,
    );
    // The proof is single-use: a second final check refuses without a new scan.
    await expectRefusal(
      harness.service.finalRecheck({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        proof: admission.proof,
        actorId: 'admin-1',
        actorRole: 'ADMIN',
        expectedStatus: 'STARTING',
      }),
      503,
      'ExtensionUnavailable',
      'PROOF_INVALID',
    );
  });

  it('refuses stale proofs, changed custody, lost authority, changed target and active leases', async () => {
    const setup = async (): Promise<{
      harness: Harness;
      proof: ExtensionPrestartProof;
    }> => {
      driftSpy.mockResolvedValue('stable');
      const harness = buildHarness();
      harness.queue.push(...preflightQueue());
      const admission = (await harness.service.prepareStart({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        custody: enrolledCustody(),
      })) as ExtensionPrestartAdmission;
      if (admission?.kind !== 'verified-start') throw new Error('missing proof');
      harness.queue.length = 0;
      return { harness, proof: admission.proof };
    };

    const custodyChanged = await setup();
    custodyChanged.harness.fence.custody.mockResolvedValue(
      enrolledCustody(hostRecord({ bindingGeneration: 'gen-2' })),
    );
    await expectRefusal(
      custodyChanged.harness.service.finalRecheck({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        proof: custodyChanged.proof,
        actorId: 'admin-1',
        actorRole: 'ADMIN',
        expectedStatus: 'STARTING',
      }),
      409,
      'ExtensionQuarantined',
      'CUSTODY_MISMATCH',
    );

    const drifted = await setup();
    driftSpy.mockResolvedValue('drifted');
    await expectRefusal(
      drifted.harness.service.finalRecheck({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        proof: drifted.proof,
        actorId: 'admin-1',
        actorRole: 'ADMIN',
        expectedStatus: 'STARTING',
      }),
      412,
      'ExtensionRevisionStale',
      'CATALOG_DRIFT',
    );

    const targetRunning = await setup();
    targetRunning.harness.docker.inspectContainer.mockResolvedValue({
      id: CONTAINER_ID,
      name: '/target',
      image: PROFILE.image,
      status: 'running',
      running: true,
      restartCount: 0,
      startedAt: '',
      finishedAt: '',
      exitCode: 0,
      oomKilled: false,
    });
    await expectRefusal(
      targetRunning.harness.service.finalRecheck({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        proof: targetRunning.proof,
        actorId: 'admin-1',
        actorRole: 'ADMIN',
        expectedStatus: 'STARTING',
      }),
      409,
      'ExtensionQuarantined',
      'TARGET_CHANGED',
    );

    const authorityLost = await setup();
    authorityLost.harness.queue.push(
      ...finalQueue({ actor: { role: 'USER', status: 'ACTIVE', must_change_password: false } }),
    );
    await expectRefusal(
      authorityLost.harness.service.finalRecheck({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        proof: authorityLost.proof,
        actorId: 'admin-1',
        actorRole: 'ADMIN',
        expectedStatus: 'STARTING',
      }),
      403,
      'FORBIDDEN',
      'AUTHORITY_LOST',
    );

    const activeRestore = await setup();
    activeRestore.harness.queue.push(
      ...finalQueue({ restoreRows: [{ id: '99999999-9999-4999-8999-999999999999' }] }),
    );
    await expectRefusal(
      activeRestore.harness.service.finalRecheck({
        serverId: SERVER_ID,
        containerId: CONTAINER_ID,
        proof: activeRestore.proof,
        actorId: 'admin-1',
        actorRole: 'ADMIN',
        expectedStatus: 'STARTING',
      }),
      409,
      'ExtensionBusy',
      'ACTIVE_OPERATION',
    );
  });

  it('rejects an enrolled create path and validates prestart request/receipt helpers', async () => {
    const harness = buildHarness({
      fence: {
        custody: jest.fn(async () => enrolledCustody()),
      },
    });
    const createGate = new ExtensionsPrestartService(
      // SAFETY: narrow doubles already used for the harness service.
      harness.db as never,
      // SAFETY: reuse the narrow ConfigService double.
      makeConfig() as never,
      {
        assertStartCustody: jest.fn(async () => enrolledCustody()),
      } as never,
      bootSnapshot,
      // SAFETY: narrow DockerService double.
      harness.docker as never,
    );
    await expectRefusal(
      createGate.assertCreateStartAllowed(SERVER_ID),
      409,
      'ExtensionQuarantined',
      'ENROLLMENT_MISMATCH',
    );
    expect(
      isValidExtensionPrestartRequest({
        serverId: SERVER_ID,
        enrollmentId: ENROLLMENT_ID,
        expected: [{ leaf: `mp-${PACKAGE_ID}.jar`, sha256: JAR_SHA, bytes: JAR_BYTES }],
      }),
    ).toBe(true);
    const request = {
      serverId: SERVER_ID,
      enrollmentId: ENROLLMENT_ID,
      expected: [{ leaf: `mp-${PACKAGE_ID}.jar`, sha256: JAR_SHA, bytes: JAR_BYTES }],
    };
    expect(parseExtensionPrestartReceipt(receiptLine().trim(), request)).toMatchObject({
      kind: 'ok',
      receipt: { rootDevice: '1', rootInode: '3', entries: 1 },
    });
    expect(
      parseExtensionPrestartReceipt(
        JSON.stringify({ version: 1, status: 'REFUSED', reason: 'DIGEST_MISMATCH' }),
        request,
      ),
    ).toEqual({ kind: 'refused', reason: 'DIGEST_MISMATCH' });
    expect(parseExtensionPrestartReceipt('{"version":1}', request)).toEqual({ kind: 'invalid' });
    expect(
      extensionInventoryDigest({
        enrollmentId: ENROLLMENT_ID,
        bindingGeneration: 'gen-1',
        profile: 'paper',
        setRevision: 'b'.repeat(64),
        items: [
          {
            packageId: PACKAGE_ID,
            releaseId: RELEASE_ID,
            digest: JAR_SHA,
            sizeBytes: JAR_BYTES,
            state: 'enabled',
            liveLeaf: `mp-${PACKAGE_ID}.jar`,
          },
        ],
      }),
    ).toMatch(/^[0-9a-f]{64}$/u);
  });
});

describe('ExtensionsFenceService prestart admission validation (unit)', () => {
  const makeFence = (): ExtensionsFenceService => {
    const config = makeConfig({ SERVER_EXTENSIONS_CONTROL_DIR: '/control' });
    // SAFETY: narrow ConfigService double for the fence constructor.
    return new ExtensionsFenceService(config as never, bootSnapshot);
  };
  const txWith = (results: unknown[]) => {
    const queue = [...results];
    return { execute: jest.fn(async () => queue.shift() ?? []) };
  };
  const bindingResults = () => [
    [
      {
        enrollment_id: ENROLLMENT_ID,
        profile: 'paper',
        binding_generation: 'gen-1',
        recovery_hold: false,
      },
    ],
    [{ container_id: CONTAINER_ID }],
    [{ revision: 'b'.repeat(64) }],
    [inventoryRow()],
  ];
  const inventoryDigest = extensionInventoryDigest({
    enrollmentId: ENROLLMENT_ID,
    bindingGeneration: 'gen-1',
    profile: 'paper',
    setRevision: 'b'.repeat(64),
    items: [
      {
        packageId: PACKAGE_ID,
        releaseId: RELEASE_ID,
        digest: JAR_SHA,
        sizeBytes: JAR_BYTES,
        state: 'enabled',
        liveLeaf: `mp-${PACKAGE_ID}.jar`,
      },
    ],
  });
  const proofAt = (verifiedAtMs: number): ExtensionPrestartProof =>
    issueExtensionPrestartProof({
      serverId: SERVER_ID,
      enrollmentId: ENROLLMENT_ID,
      containerId: CONTAINER_ID,
      bindingGeneration: 'gen-1',
      catalogSha256: CATALOG_SHA,
      catalogFileIdentity: CATALOG_IDENTITY,
      inventoryDigest,
      rootDevice: '1',
      rootInode: '3',
      expectedEntries: 1,
      verifiedAtMs,
    });

  it('keeps an unproofed enrolled start fail-closed and rejects unissued proofs', async () => {
    const fence = makeFence();
    await expect(
      // SAFETY: the fence reads only tx.execute inside the transaction adapter.
      fence.assertStartInTx(txWith([[{ present: 1 }]]) as never, SERVER_ID, enrolledCustody()),
    ).rejects.toMatchObject({
      status: 503,
      response: expect.objectContaining({ error: 'ExtensionUnavailable' }),
    });

    const fabricated: ExtensionPrestartAdmission = {
      kind: 'verified-start',
      proof: {
        id: '00000000-0000-4000-8000-000000000001',
        serverId: SERVER_ID,
        enrollmentId: ENROLLMENT_ID,
        containerId: CONTAINER_ID,
        bindingGeneration: 'gen-1',
        catalogSha256: CATALOG_SHA,
        catalogFileIdentity: CATALOG_IDENTITY,
        inventoryDigest: 'd'.repeat(64),
        rootDevice: '1',
        rootInode: '3',
        expectedEntries: 1,
        verifiedAtMs: Date.now(),
      },
    };
    await expect(
      // SAFETY: same narrow transaction adapter.
      fence.assertStartInTx(
        txWith([[{ present: 1 }]]) as never,
        SERVER_ID,
        enrolledCustody(),
        fabricated,
      ),
    ).rejects.toMatchObject({
      status: 503,
      response: expect.objectContaining({ error: 'ExtensionUnavailable' }),
    });

    const expiredAt = Date.now() - 60_000;
    await expect(
      // SAFETY: same narrow transaction adapter.
      fence.assertStartInTx(txWith([[{ present: 1 }]]) as never, SERVER_ID, enrolledCustody(), {
        kind: 'verified-start',
        proof: proofAt(expiredAt),
      }),
    ).rejects.toMatchObject({
      status: 503,
      response: expect.objectContaining({ error: 'ExtensionUnavailable' }),
    });
  });

  it('accepts a fresh issued proof against matching DB state and refuses active ops', async () => {
    const fence = makeFence();
    await expect(
      // SAFETY: same narrow transaction adapter; sequence matches the fence queries.
      fence.assertStartInTx(
        txWith([[{ present: 1 }], [], ...bindingResults()]) as never,
        SERVER_ID,
        enrolledCustody(),
        { kind: 'verified-start', proof: proofAt(Date.now()) },
      ),
    ).resolves.toBeUndefined();
    await expect(
      // SAFETY: same narrow transaction adapter; active-operation row.
      fence.assertStartInTx(
        txWith([[{ present: 1 }], [{ present: 1 }]]) as never,
        SERVER_ID,
        enrolledCustody(),
        { kind: 'verified-start', proof: proofAt(Date.now()) },
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ error: 'ExtensionBusy' }),
    });
  });

  it('accepts only restart preflights before the stop side effect', async () => {
    const fence = makeFence();
    const preflight = issueExtensionPrestartPreflight({
      serverId: SERVER_ID,
      enrollmentId: ENROLLMENT_ID,
      containerId: CONTAINER_ID,
      bindingGeneration: 'gen-1',
      catalogSha256: CATALOG_SHA,
      catalogFileIdentity: CATALOG_IDENTITY,
      inventoryDigest,
      rootDevice: '1',
      rootInode: '3',
      verifiedAtMs: Date.now(),
    });
    await expect(
      // SAFETY: same narrow transaction adapter; preflight checks skip enrollment presence.
      fence.assertRestartPreflightInTx(
        txWith([[], ...bindingResults()]) as never,
        SERVER_ID,
        enrolledCustody(),
        { kind: 'restart-preflight', preflight },
      ),
    ).resolves.toBeUndefined();
    await expect(
      // SAFETY: same narrow transaction adapter; a verified-start proof is not a preflight.
      fence.assertRestartPreflightInTx(txWith([]) as never, SERVER_ID, enrolledCustody(), {
        kind: 'verified-start',
        proof: proofAt(Date.now()),
      }),
    ).rejects.toMatchObject({
      status: 503,
      response: expect.objectContaining({ error: 'ExtensionUnavailable' }),
    });
  });
});
