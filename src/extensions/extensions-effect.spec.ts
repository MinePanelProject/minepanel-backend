/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import { ConfigService } from '@nestjs/config';
import type { ExtensionsBootSnapshot } from './extensions.config';
import type { ExtensionCatalogRelease, ExtensionProfilePin } from './extensions-control';
import type { ExtensionCustodyResult } from './extensions-custody';
import type { ExtensionEffectAuthorization } from './extensions-dispatch';
import { ExtensionsEffectService } from './extensions-effect.service';
import {
  EXTENSIONS_INSPECTOR_POLICY,
  type ExtensionInspectorApprovalExpectation,
  type ExtensionInspectorReceipt,
  type ExtensionInspectorResult,
  type ExtensionInspectorTarget,
  extensionInspectorReceiptSha256,
} from './extensions-inspector';
import type { ExtensionSlotSnapshot } from './extensions-transitions';
import type {
  ExtensionDispatchRecheck,
  ExtensionEffectBoundaryResult,
  ExtensionEffectProjection,
  ExtensionWorkerLease,
} from './extensions-worker.service';

const SERVER_ID = '11111111-1111-4111-8111-111111111111';
const ENROLLMENT_ID = '44444444-4444-4444-8444-444444444444';
const OPERATION_ID = '22222222-2222-4222-8222-222222222222';
const PACKAGE_ID = '33333333-3333-4333-8333-333333333333';
const RELEASE_ID = '55555555-5555-4555-8555-555555555555';
const PREVIOUS_RELEASE_ID = '66666666-6666-4666-8666-666666666666';
const CONTAINER_ID = 'a'.repeat(64);
const INSTALLATION_ID = 'inst-1';

const sha = (value: string): string => {
  // Deterministic 64-hex digest for fixtures.
  let hex = '';
  for (let index = 0; index < 64; index += 1) {
    hex += (((value.charCodeAt(index % value.length) + index) % 16) >>> 0).toString(16);
  }
  return hex;
};

const PROFILE: ExtensionProfilePin = {
  provider: 'paper',
  minecraftVersion: '1.21.1',
  loaderVersion: '1.21.1',
  jvmVersion: '21',
  image: `itzg/minecraft-server@sha256:${'b'.repeat(64)}`,
  platform: 'linux/amd64',
};

const release = (
  packageId: string,
  releaseId: string,
  version: string,
): ExtensionCatalogRelease => ({
  releaseId,
  packageId,
  serverIds: [SERVER_ID],
  loaderIds: [`loader-${version}`],
  profile: PROFILE,
  version,
  bytes: 4096,
  sha256: sha(`release-${releaseId}`),
  requires: [],
  conflicts: [],
  provenance: 'operator-vetted',
  license: 'MIT',
});

const boot = (writesEnabled: boolean): ExtensionsBootSnapshot => ({
  enabled: true,
  writesRequested: writesEnabled,
  writesEnabled,
  controlDir: '/run/minepanel/extensions-v1',
  warnings: [],
});

const lease = (overrides: Partial<ExtensionWorkerLease> = {}): ExtensionWorkerLease => ({
  operationId: OPERATION_ID,
  serverId: SERVER_ID,
  actorId: 'actor-1',
  state: 'ADMITTED',
  incarnation: 'inc-1',
  attempts: 1,
  expiresAt: null,
  ...overrides,
});

const evidence = (state: ExtensionWorkerLease['state']) => ({
  ok: true as const,
  evidence: {
    operationId: OPERATION_ID,
    serverId: SERVER_ID,
    state,
    catalogSha256: sha('catalog'),
    inventoryRevision: sha('revision'),
    checkedAtMs: 1_000,
    checkedAtMonotonicMs: 1_000,
    attempts: 1,
    incarnation: 'inc-1',
    receiptSha256: null,
  },
});

const slot = (overrides: Partial<ExtensionSlotSnapshot> = {}): ExtensionSlotSnapshot => ({
  packageId: PACKAGE_ID,
  releaseId: RELEASE_ID,
  state: 'disabled',
  digest: sha(`release-${RELEASE_ID}`),
  sizeBytes: 4096,
  predecessorReleaseId: null,
  predecessorEnabled: null,
  predecessorBackupId: null,
  predecessorReceiptSha256: null,
  protectedUntilBoot: false,
  ...overrides,
});

const STATE_ROOT = '/srv/minepanel/extensions-v1/state';
const REFRESH_ROW_ID = '99999999-9999-4999-8999-999999999999';

const effectAuthorization = (
  overrides: Partial<ExtensionEffectAuthorization> = {},
): ExtensionEffectAuthorization => ({
  operationId: OPERATION_ID,
  serverId: SERVER_ID,
  actorId: 'actor-1',
  attempts: 1,
  incarnation: 'inc-1',
  catalogSha256: sha('catalog'),
  inventoryRevision: sha('revision'),
  refreshRowId: REFRESH_ROW_ID,
  checkedAtMs: 1_000,
  checkedAtMonotonicMs: 1_000,
  ...overrides,
});

const boundaryOk = (): ExtensionEffectBoundaryResult => ({
  ok: true,
  authorization: effectAuthorization(),
});

/** Bounded inspector receipt derived from the exact gate request. */
const inspectorOk = (input: {
  readonly target: ExtensionInspectorTarget;
  readonly expectation: ExtensionInspectorApprovalExpectation;
}): ExtensionInspectorResult => ({
  ok: true,
  receipt: {
    version: 1,
    status: 'OK',
    policy: EXTENSIONS_INSPECTOR_POLICY,
    serverId: input.target.serverId,
    operationId: input.target.operationId,
    slotSha256: input.target.slotSha256,
    slotBytes: input.target.slotBytes,
    profile: input.target.profile.provider,
    descriptor: {
      kind: input.target.profile.provider === 'paper' ? 'paper_plugin_yml' : 'fabric_mod_json',
      profile: input.target.profile.provider,
      loaderIds: [...input.expectation.loaderIds],
      version: input.expectation.version,
      requires: [...input.expectation.requires],
      conflicts: [...input.expectation.conflicts],
      entryClass: 'com.example.Main',
    },
    zipEntries: 3,
    expandedBytes: 4096,
    descriptorBytes: 128,
  },
});

interface BuildOptions {
  readonly writesEnabled?: boolean;
  readonly items?: readonly ExtensionSlotSnapshot[];
  readonly releases?: readonly ExtensionCatalogRelease[];
  readonly operation?: {
    readonly action: string;
    readonly packageId: string | null;
    readonly releaseId: string | null;
    readonly backupId: string | null;
    readonly d8ReceiptSha256: string | null;
    readonly d8ReceiptJson: string | null;
  };
  readonly counters?: { enrolledServers: number; activeWorkers: number };
  readonly rechecks?: readonly ExtensionDispatchRecheck[];
  readonly advances?: readonly { readonly ok: boolean; readonly refusal?: string }[];
  readonly custody?: readonly ExtensionCustodyResult[];
  readonly publish?: readonly ExtensionCustodyResult[];
  readonly inspect?: readonly ExtensionInspectorResult[];
  readonly inspectError?: Error;
  readonly boundary?: ExtensionEffectBoundaryResult;
  readonly scan?: () => Promise<{ entries: number; rootDevice: string; rootInode: string }>;
  readonly storageProbe?: {
    readonly ok: boolean;
    readonly reason?: string;
    readonly counters?: {
      readonly hostFreeBytes: number;
      readonly hostFreeInodes: number;
      readonly projectUsedBytes: number;
      readonly projectUsedInodes: number;
    };
    readonly loaderEntries?: number;
  };
}

const chunkText = (chunk: unknown): string => {
  if (typeof chunk === 'string') return chunk;
  if (Array.isArray(chunk)) return chunk.map(chunkText).join('');
  if (typeof chunk === 'object' && chunk !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(chunk, 'value');
    if (descriptor !== undefined) return chunkText(descriptor.value);
  }
  return '';
};

const sqlText = (query: unknown): string => {
  if (typeof query !== 'object' || query === null) return '';
  const descriptor = Object.getOwnPropertyDescriptor(query, 'queryChunks');
  if (descriptor === undefined) return '';
  return chunkText(descriptor.value);
};

const buildEffect = (options: BuildOptions = {}) => {
  const rechecks = [...(options.rechecks ?? [evidence('ADMITTED'), evidence('PUBLISH_INTENT')])];
  const advances = [...(options.advances ?? [])];
  const custody = [...(options.custody ?? [])];
  const publishes = [...(options.publish ?? [])];
  const operation = options.operation ?? {
    action: 'install',
    packageId: PACKAGE_ID,
    releaseId: RELEASE_ID,
    backupId: null,
    d8ReceiptSha256: null,
    d8ReceiptJson: null,
  };
  const items = options.items ?? [];
  const releases = options.releases ?? [release(PACKAGE_ID, RELEASE_ID, '1.0.0')];

  const execute = jest.fn(async (query: unknown) => {
    const text = sqlText(query);
    if (text.includes('d8_receipt_sha256')) return [operation];
    if (text.includes('activeWorkers'))
      return [options.counters ?? { enrolledServers: 1, activeWorkers: 0 }];
    if (text.includes('SELECT state FROM server_extension_operations')) {
      return [{ state: 'FAILED' }];
    }
    return [];
  });
  const db = { execute };

  const claim = jest.fn().mockResolvedValue({ ok: true, lease: lease() });
  const recheckDispatch = jest.fn();
  for (const recheck of rechecks) recheckDispatch.mockResolvedValueOnce(recheck);
  const advance = jest.fn();
  const advanceTargets: string[] = [];
  // advance() receives a target; build per-target next leases by default.
  for (const target of ['STAGED', 'PUBLISH_INTENT', 'RUNNING']) {
    const queued = advances.shift();
    if (queued !== undefined) {
      advance.mockImplementationOnce(
        async (_lease: ExtensionWorkerLease, to: ExtensionWorkerLease['state']) => {
          advanceTargets.push(to);
          if (!queued.ok) return { ok: false, refusal: queued.refusal ?? 'OPERATION_STALE' };
          return {
            ok: true,
            operationId: OPERATION_ID,
            from: 'ADMITTED',
            to,
            attempts: 1,
            nextLease: lease({ state: to }),
          };
        },
      );
    } else if (target === 'STAGED' || target === 'PUBLISH_INTENT' || target === 'RUNNING') {
      advance.mockImplementationOnce(
        async (_lease: ExtensionWorkerLease, to: ExtensionWorkerLease['state']) => {
          advanceTargets.push(to);
          return {
            ok: true,
            operationId: OPERATION_ID,
            from: 'ADMITTED',
            to,
            attempts: 1,
            nextLease: lease({ state: to }),
          };
        },
      );
    }
  }
  const failPreEffect = jest.fn().mockResolvedValue({
    ok: true,
    operationId: OPERATION_ID,
    from: 'ADMITTED',
    to: 'FAILED',
    attempts: 1,
    nextLease: lease({ state: 'FAILED' }),
  });
  const refuseEffect = jest.fn().mockResolvedValue({
    ok: true,
    operationId: OPERATION_ID,
    from: 'RUNNING',
    to: 'FAILED',
    attempts: 1,
    nextLease: lease({ state: 'FAILED' }),
  });
  const fenceAmbiguous = jest.fn().mockResolvedValue({
    ok: true,
    operationId: OPERATION_ID,
    from: 'RUNNING',
    to: 'AMBIGUOUS',
    attempts: 1,
    nextLease: lease({ state: 'AMBIGUOUS' }),
  });
  const completeEffect = jest.fn().mockResolvedValue({
    ok: true,
    state: 'SUCCEEDED',
    revision: sha('next-revision'),
  });

  const authorizeAdminCaller = jest.fn().mockResolvedValue({
    provider: 'PAPER',
    version: '1.21.1',
    status: 'STOPPED',
    containerId: CONTAINER_ID,
  });
  const resolveMutationContext = jest.fn().mockResolvedValue({
    provider: 'paper',
    profile: PROFILE,
    enrollmentId: ENROLLMENT_ID,
    bindingGeneration: 'gen-1',
    setRevision: sha('set-revision'),
    inventoryRevision: sha('revision'),
    catalogSha256: sha('catalog'),
    catalogReleases: releases,
    items,
    hostRecord: {
      version: 1,
      installationId: INSTALLATION_ID,
      serverId: SERVER_ID,
      enrollmentId: ENROLLMENT_ID,
      state: 'active',
      recoveryHold: false,
      bindingGeneration: 'gen-1',
      attestedAt: '2026-12-27T00:00:00.000Z',
      profile: PROFILE,
      containerId: CONTAINER_ID,
      dataBind: { device: '1', inode: '2' },
      loaderBind: { device: '7', inode: '9' },
    },
    targetContainerId: CONTAINER_ID,
    installationId: INSTALLATION_ID,
  });

  const custodyRun = jest.fn();
  for (const result of custody) custodyRun.mockResolvedValueOnce(result);
  const runPublish = jest.fn();
  for (const result of publishes) runPublish.mockResolvedValueOnce(result);
  const inspectQueue = [...(options.inspect ?? [])];
  const inspectSealedSlot = jest.fn(
    async (input: {
      readonly target: ExtensionInspectorTarget;
      readonly expectation: ExtensionInspectorApprovalExpectation;
    }) => {
      if (options.inspectError !== undefined) throw options.inspectError;
      const queued = inspectQueue.shift();
      if (queued !== undefined) return queued;
      return inspectorOk(input);
    },
  );
  const verifyEffectBoundary = jest.fn().mockResolvedValue(options.boundary ?? boundaryOk());
  const verifyLiveBoundary = jest.fn().mockResolvedValue(options.boundary ?? boundaryOk());
  const scanEffectTree = jest.fn(
    options.scan ?? (async () => ({ entries: 0, rootDevice: '7', rootInode: '9' })),
  );

  const worker = {
    claim,
    recheckDispatch,
    advance,
    failPreEffect,
    refuseEffect,
    fenceAmbiguous,
    completeEffect,
    verifyEffectBoundary,
    verifyLiveBoundary,
  };
  const extensions = { authorizeAdminCaller, resolveMutationContext };
  const custodyService = { run: custodyRun, runPublish };
  const inspectorService = { inspectSealedSlot };
  const prestart = { scanEffectTree };
  const storageProbeCheck = jest.fn().mockResolvedValue(
    options.storageProbe ?? {
      ok: true,
      counters: {
        hostFreeBytes: 2 * 1024 * 1024 * 1024,
        hostFreeInodes: 4_096,
        projectUsedBytes: 1_024,
        projectUsedInodes: 4,
      },
      loaderEntries: 1,
    },
  );
  const storageProbe = { check: storageProbeCheck };
  const configService = new ConfigService({
    MC_DATA_BIND_SOURCE: '/srv/mc-data',
    SERVER_EXTENSIONS_STATE_DIR: STATE_ROOT,
  });
  // SAFETY: the double exposes the single Drizzle execute method the effect uses.
  const dbDouble = db as never;
  // SAFETY: the double implements every worker method the effect calls.
  const workerDouble = worker as never;
  // SAFETY: the double implements the two ExtensionsService reads the effect uses.
  const extensionsDouble = extensions as never;
  // SAFETY: the double implements the two custody boundaries the effect uses.
  const custodyDouble = custodyService as never;
  // SAFETY: the double implements the single inspector gate the effect calls.
  const inspectorDouble = inspectorService as never;
  // SAFETY: the double implements the post-effect scan boundary.
  const prestartDouble = prestart as never;
  // SAFETY: the double implements the single storage-probe check the effect calls.
  const storageProbeDouble = storageProbe as never;
  const service = new ExtensionsEffectService(
    dbDouble,
    configService,
    workerDouble,
    extensionsDouble,
    custodyDouble,
    inspectorDouble,
    prestartDouble,
    storageProbeDouble,
    boot(options.writesEnabled ?? true),
  );
  return {
    service,
    execute,
    claim,
    recheckDispatch,
    advance,
    advanceTargets,
    failPreEffect,
    refuseEffect,
    fenceAmbiguous,
    completeEffect,
    verifyEffectBoundary,
    verifyLiveBoundary,
    authorizeAdminCaller,
    resolveMutationContext,
    custodyRun,
    runPublish,
    inspectSealedSlot,
    scanEffectTree,
    storageProbeCheck,
  };
};

const okIntakeCustody = (): ExtensionCustodyResult => ({
  ok: true,
  receipt: {
    kind: 'intake',
    version: 1,
    status: 'OK',
    policy: 'extensions-custody-v1',
    serverId: SERVER_ID,
    enrollmentId: ENROLLMENT_ID,
    operationId: OPERATION_ID,
    packageId: PACKAGE_ID,
    sha256: sha(`release-${RELEASE_ID}`),
    bytes: 4096,
    inode: '11',
    device: '12',
    store: 'created',
    journal: 'written',
    phase: 'STAGED',
  },
});

const okJournalCustody = (): ExtensionCustodyResult => ({
  ok: true,
  receipt: {
    kind: 'journal',
    version: 1,
    status: 'OK',
    policy: 'extensions-custody-v1',
    serverId: SERVER_ID,
    enrollmentId: ENROLLMENT_ID,
    operationId: OPERATION_ID,
    packageId: PACKAGE_ID,
    journal: 'written',
    phase: 'STAGED',
  },
});

const okCustody = (verb: 'intake' | 'journal'): ExtensionCustodyResult =>
  verb === 'intake' ? okIntakeCustody() : okJournalCustody();

const okVerifyCustody = (): ExtensionCustodyResult => ({
  ok: true,
  receipt: {
    kind: 'verify',
    version: 1,
    status: 'OK',
    policy: 'extensions-custody-v1',
    serverId: SERVER_ID,
    enrollmentId: ENROLLMENT_ID,
    operationId: OPERATION_ID,
    packageId: PACKAGE_ID,
    sha256: sha(`release-${RELEASE_ID}`),
    bytes: 4096,
    inode: '11',
    device: '12',
    store: 'verified',
  },
});

const inspectionProof = (releaseId: string) => ({
  operationId: OPERATION_ID,
  serverId: SERVER_ID,
  attempts: 1,
  incarnation: 'inc-1',
  packageId: PACKAGE_ID,
  releaseId,
  policy: EXTENSIONS_INSPECTOR_POLICY,
  catalogSha256: sha('catalog'),
  slotSha256: sha(`release-${releaseId}`),
  slotBytes: 4096,
  profile: 'paper' as const,
  receiptSha256: extensionInspectorReceiptSha256(inspectorReceipt(releaseId)),
});

const inspectorReceipt = (releaseId: string): ExtensionInspectorReceipt => ({
  version: 1,
  status: 'OK',
  policy: EXTENSIONS_INSPECTOR_POLICY,
  serverId: SERVER_ID,
  operationId: OPERATION_ID,
  slotSha256: sha(`release-${releaseId}`),
  slotBytes: 4096,
  profile: 'paper',
  descriptor: {
    kind: 'paper_plugin_yml',
    profile: 'paper',
    loaderIds: ['loader-1.0.0'],
    version: '1.0.0',
    requires: [],
    conflicts: [],
    entryClass: 'com.example.Main',
  },
  zipEntries: 3,
  expandedBytes: 4096,
  descriptorBytes: 128,
});

const publishOk = (targetEnabled: boolean): ExtensionCustodyResult => ({
  ok: true,
  receipt: {
    kind: 'publish',
    version: 1,
    status: 'OK',
    policy: 'extensions-custody-v1',
    serverId: SERVER_ID,
    enrollmentId: ENROLLMENT_ID,
    operationId: OPERATION_ID,
    packageId: PACKAGE_ID,
    sha256: sha(`release-${RELEASE_ID}`),
    bytes: 4096,
    inode: targetEnabled ? '21' : '',
    device: targetEnabled ? '22' : '',
    entries: targetEnabled ? 1 : 0,
    journal: 'written',
    phase: 'SUCCEEDED',
  },
});

describe('Gate B effect dispatch (unit)', () => {
  it('does nothing while the write path is off', async () => {
    const harness = buildEffect({ writesEnabled: false });
    expect(await harness.service.executeOperation(OPERATION_ID)).toEqual({
      ok: false,
      operationId: OPERATION_ID,
      stage: 'claim',
      refusal: 'WRITES_DISABLED',
      state: null,
    });
    expect(harness.claim).not.toHaveBeenCalled();
    expect(harness.execute).not.toHaveBeenCalled();
    expect(harness.runPublish).not.toHaveBeenCalled();
  });

  it('stops at a claim or dispatch refusal without any custody, helper or scan work', async () => {
    const claimed = buildEffect();
    claimed.claim.mockResolvedValueOnce({ ok: false, refusal: 'LEASE_ACTIVE' });
    expect(await claimed.service.executeOperation(OPERATION_ID)).toMatchObject({
      ok: false,
      stage: 'claim',
      refusal: 'LEASE_ACTIVE',
    });
    expect(claimed.runPublish).not.toHaveBeenCalled();

    const refused = buildEffect({
      rechecks: [{ ok: false, refusal: 'CATALOG_STALE' }],
    });
    expect(await refused.service.executeOperation(OPERATION_ID)).toMatchObject({
      ok: false,
      stage: 'recheck',
      refusal: 'CATALOG_STALE',
      state: 'FAILED',
    });
    expect(refused.failPreEffect).toHaveBeenCalledWith(lease(), 'CATALOG_STALE');
    expect(refused.custodyRun).not.toHaveBeenCalled();
    expect(refused.runPublish).not.toHaveBeenCalled();
    expect(refused.scanEffectTree).not.toHaveBeenCalled();
  });

  it('runs the full install effect in order and settles SUCCEEDED with the projection', async () => {
    const harness = buildEffect({
      custody: [okCustody('intake'), okCustody('journal')],
      publish: [publishOk(false)],
      scan: async () => ({ entries: 0, rootDevice: '7', rootInode: '9' }),
    });
    const result = await harness.service.executeOperation(OPERATION_ID);
    expect(result).toMatchObject({ ok: true, state: 'SUCCEEDED', entries: 0 });

    // Order: claim -> recheck -> STAGED -> custody -> PUBLISH_INTENT -> custody
    // -> fresh recheck -> RUNNING with that evidence -> publish -> scan -> settle.
    expect(harness.claim).toHaveBeenCalledTimes(1);
    expect(harness.recheckDispatch).toHaveBeenCalledTimes(2);
    expect(harness.advanceTargets).toEqual(['STAGED', 'PUBLISH_INTENT', 'RUNNING']);
    const runningCall = harness.advance.mock.calls.at(-1);
    expect(runningCall?.[0]).toMatchObject({ state: 'PUBLISH_INTENT' });
    expect(runningCall?.[1]).toBe('RUNNING');
    expect(runningCall?.[2]).toEqual(evidence('PUBLISH_INTENT').evidence);
    expect(harness.custodyRun).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        operationId: OPERATION_ID,
        verb: 'intake',
        phase: 'STAGED',
        releaseId: RELEASE_ID,
        gate: expect.any(Function),
      }),
    );
    expect(harness.custodyRun).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        operationId: OPERATION_ID,
        verb: 'journal',
        phase: 'PUBLISH_INTENT',
        releaseId: RELEASE_ID,
        gate: expect.any(Function),
      }),
    );
    expect(harness.inspectSealedSlot).toHaveBeenCalledTimes(1);
    expect(harness.inspectSealedSlot).toHaveBeenCalledWith({
      target: {
        serverId: SERVER_ID,
        operationId: OPERATION_ID,
        packageId: PACKAGE_ID,
        profile: PROFILE,
        slotPath: `${STATE_ROOT}/${SERVER_ID}/packages/${PACKAGE_ID}/${sha(`release-${RELEASE_ID}`)}.jar`,
        slotBytes: 4096,
        slotSha256: sha(`release-${RELEASE_ID}`),
      },
      expectation: {
        version: '1.0.0',
        loaderIds: ['loader-1.0.0'],
        requires: [],
        conflicts: [],
      },
    });
    expect(harness.runPublish).toHaveBeenCalledWith({
      operationId: OPERATION_ID,
      authorization: effectAuthorization(),
      inspection: inspectionProof(RELEASE_ID),
      inspectionReceipt: inspectorReceipt(RELEASE_ID),
      reauthorize: expect.any(Function),
    });
    expect(harness.scanEffectTree).toHaveBeenCalledWith({
      serverId: SERVER_ID,
      enrollmentId: ENROLLMENT_ID,
      containerId: CONTAINER_ID,
      expected: [],
    });
    expect(harness.completeEffect).toHaveBeenCalledTimes(1);
    expect(harness.completeEffect.mock.calls[0]?.[0]).toMatchObject({ state: 'RUNNING' });
    expect(harness.completeEffect.mock.calls[0]?.[1]).toMatchObject({
      slot: {
        packageId: PACKAGE_ID,
        releaseId: RELEASE_ID,
        state: 'disabled',
        protectedUntilBoot: false,
      },
      digest: sha(`release-${RELEASE_ID}`),
      sizeBytes: 4096,
      predecessorReceiptJson: null,
    });
  });

  it('publishes the expected previous orientation for enable and disable', async () => {
    const matching = buildEffect({
      items: [slot({ releaseId: RELEASE_ID, state: 'disabled' })],
      releases: [release(PACKAGE_ID, RELEASE_ID, '1.0.0')],
      operation: {
        action: 'enable',
        packageId: PACKAGE_ID,
        releaseId: null,
        backupId: null,
        d8ReceiptSha256: null,
        d8ReceiptJson: null,
      },
      custody: [okCustody('journal'), okCustody('journal')],
      publish: [publishOk(true)],
      scan: async () => ({ entries: 1, rootDevice: '7', rootInode: '9' }),
    });
    const result = await matching.service.executeOperation(OPERATION_ID);
    expect(result).toMatchObject({ ok: true, state: 'SUCCEEDED', entries: 1 });
    expect(matching.custodyRun).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        operationId: OPERATION_ID,
        verb: 'journal',
        phase: 'STAGED',
        releaseId: RELEASE_ID,
        gate: expect.any(Function),
      }),
    );
    expect(matching.runPublish).toHaveBeenCalledWith({
      operationId: OPERATION_ID,
      authorization: effectAuthorization(),
      inspection: inspectionProof(RELEASE_ID),
      inspectionReceipt: inspectorReceipt(RELEASE_ID),
      reauthorize: expect.any(Function),
    });
    expect(matching.completeEffect.mock.calls[0]?.[1]).toMatchObject({
      slot: { state: 'enabled' },
    });

    const disable = buildEffect({
      items: [slot({ releaseId: RELEASE_ID, state: 'enabled' })],
      releases: [release(PACKAGE_ID, RELEASE_ID, '1.0.0')],
      operation: {
        action: 'disable',
        packageId: PACKAGE_ID,
        releaseId: null,
        backupId: null,
        d8ReceiptSha256: null,
        d8ReceiptJson: null,
      },
      custody: [okCustody('journal'), okCustody('journal')],
      publish: [publishOk(false)],
    });
    const disableResult = await disable.service.executeOperation(OPERATION_ID);
    expect(disableResult).toMatchObject({ ok: true, state: 'SUCCEEDED', entries: 0 });
    expect(disable.inspectSealedSlot).not.toHaveBeenCalled();
    expect(disable.runPublish).toHaveBeenCalledWith({
      operationId: OPERATION_ID,
      authorization: effectAuthorization(),
      inspection: null,
      inspectionReceipt: null,
      reauthorize: expect.any(Function),
    });
  });

  it('reduces a delisted enabled release with no inspector, no approval and no bytes loaded', async () => {
    const delistedReleaseId = '88888888-8888-4888-8888-888888888888';
    for (const action of ['disable', 'remove'] as const) {
      const harness = buildEffect({
        items: [
          slot({
            releaseId: delistedReleaseId,
            state: 'enabled',
            digest: sha('delisted-bytes'),
            sizeBytes: 2048,
          }),
        ],
        releases: [],
        operation: {
          action,
          packageId: PACKAGE_ID,
          releaseId: null,
          backupId: action === 'remove' ? '77777777-7777-4777-8777-777777777777' : null,
          d8ReceiptSha256: action === 'remove' ? sha('d8-receipt') : null,
          d8ReceiptJson: action === 'remove' ? '{"version":1}' : null,
        },
        custody: [okCustody('journal'), okCustody('journal')],
        publish: [publishOk(false)],
      });
      const result = await harness.service.executeOperation(OPERATION_ID);
      expect(result).toMatchObject({ ok: true, state: 'SUCCEEDED', entries: 0 });
      expect(harness.inspectSealedSlot).not.toHaveBeenCalled();
      expect(harness.runPublish).toHaveBeenCalledWith({
        operationId: OPERATION_ID,
        authorization: effectAuthorization(),
        inspection: null,
        inspectionReceipt: null,
        reauthorize: expect.any(Function),
      });
      expect(harness.completeEffect.mock.calls[0]?.[1]).toMatchObject({
        digest: sha('delisted-bytes'),
        sizeBytes: 2048,
      });
    }
    // Introducing a non-approved release still refuses before any helper.
    const refusal = buildEffect({
      releases: [],
      custody: [],
    });
    expect(await refusal.service.executeOperation(OPERATION_ID)).toMatchObject({
      ok: false,
      stage: 'recheck',
      refusal: 'APPROVAL_REQUIRED',
    });
  });

  it('refuses pre-effect when the quota budget is exceeded and never calls the helper', async () => {
    const harness = buildEffect({
      items: Array.from({ length: 24 }, (_, index) =>
        slot({
          packageId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
          releaseId: RELEASE_ID,
          state: 'disabled',
        }),
      ),
      counters: { enrolledServers: 1, activeWorkers: 0 },
    });
    const result = await harness.service.executeOperation(OPERATION_ID);
    // 24 existing slots plus the install would exceed the 24-slot ceiling at
    // the effect-time budget: proved pre-effect refusal, FAILED, zero helper.
    expect(result).toMatchObject({ ok: false, refusal: 'INSUFFICIENT_RESOURCES' });
    expect(harness.failPreEffect).toHaveBeenCalledWith(lease(), 'INSUFFICIENT_RESOURCES');
    expect(harness.custodyRun).not.toHaveBeenCalled();
    expect(harness.runPublish).not.toHaveBeenCalled();
    expect(harness.scanEffectTree).not.toHaveBeenCalled();
  });

  it('refuses pre-effect when the measured storage probe fails the host floor or project quota', async () => {
    const floor = buildEffect({
      storageProbe: { ok: false, reason: 'INSUFFICIENT_RESOURCES' },
    });
    const floorResult = await floor.service.executeOperation(OPERATION_ID);
    expect(floorResult).toMatchObject({
      ok: false,
      stage: 'quota',
      refusal: 'INSUFFICIENT_RESOURCES',
    });
    expect(floor.failPreEffect).toHaveBeenCalledWith(lease(), 'INSUFFICIENT_RESOURCES');
    expect(floor.custodyRun).not.toHaveBeenCalled();
    expect(floor.inspectSealedSlot).not.toHaveBeenCalled();
    expect(floor.runPublish).not.toHaveBeenCalled();

    const measured = buildEffect({
      storageProbe: {
        ok: true,
        counters: {
          hostFreeBytes: 2 * 1024 * 1024 * 1024,
          hostFreeInodes: 4_096,
          projectUsedBytes: 512 * 1024 * 1024 - 1_024,
          projectUsedInodes: 8,
        },
        loaderEntries: 1,
      },
    });
    const measuredResult = await measured.service.executeOperation(OPERATION_ID);
    // The probe is healthy but its measured project bytes plus the 16 MiB
    // evidence reserve exceed the 512 MiB per-server quota: the counters reach
    // the shared budget instead of being passed at the floor.
    expect(measuredResult).toMatchObject({
      ok: false,
      stage: 'quota',
      refusal: 'INSUFFICIENT_RESOURCES',
    });
    expect(measured.custodyRun).not.toHaveBeenCalled();
    expect(measured.storageProbeCheck).toHaveBeenCalledWith({
      serverId: SERVER_ID,
      operationId: OPERATION_ID,
      provider: 'paper',
    });
  });

  it('refuses pre-effect with PROBE_UNAVAILABLE when the storage probe cannot measure', async () => {
    const harness = buildEffect({
      storageProbe: { ok: false, reason: 'PROBE_UNAVAILABLE' },
    });
    const result = await harness.service.executeOperation(OPERATION_ID);
    expect(result).toMatchObject({
      ok: false,
      stage: 'quota',
      refusal: 'PROBE_UNAVAILABLE',
      state: 'FAILED',
    });
    expect(harness.failPreEffect).toHaveBeenCalledWith(lease(), 'PROBE_UNAVAILABLE');
    expect(harness.custodyRun).not.toHaveBeenCalled();
    expect(harness.inspectSealedSlot).not.toHaveBeenCalled();
    expect(harness.runPublish).not.toHaveBeenCalled();
    expect(harness.scanEffectTree).not.toHaveBeenCalled();
  });

  it('refuses pre-effect when a second active worker holds the host lane', async () => {
    const harness = buildEffect({
      counters: { enrolledServers: 1, activeWorkers: 1 },
    });
    const result = await harness.service.executeOperation(OPERATION_ID);
    expect(result).toMatchObject({ ok: false, refusal: 'WORKER_LANE' });
    expect(harness.runPublish).not.toHaveBeenCalled();
  });

  it('records a proved no-change helper refusal as FAILED and fences uncertain ones AMBIGUOUS', async () => {
    const live = buildEffect({
      custody: [okCustody('intake'), okCustody('journal')],
      publish: [{ ok: false, refusal: 'LIVE_TREE_REFUSED' }],
    });
    const liveResult = await live.service.executeOperation(OPERATION_ID);
    expect(liveResult).toMatchObject({ ok: false, stage: 'effect', state: 'FAILED' });
    expect(live.refuseEffect).toHaveBeenCalledWith(lease({ state: 'RUNNING' }), 'HOST_CUSTODY');
    expect(live.fenceAmbiguous).not.toHaveBeenCalled();
    expect(live.completeEffect).not.toHaveBeenCalled();
    expect(live.scanEffectTree).not.toHaveBeenCalled();

    const uncertain = buildEffect({
      custody: [okCustody('intake'), okCustody('journal')],
      publish: [{ ok: false, refusal: 'CONTAINER_TIMEOUT' }],
    });
    const uncertainResult = await uncertain.service.executeOperation(OPERATION_ID);
    expect(uncertainResult).toMatchObject({ ok: false, stage: 'effect', state: 'AMBIGUOUS' });
    expect(uncertain.fenceAmbiguous).toHaveBeenCalledWith(
      lease({ state: 'RUNNING' }),
      'EFFECT_UNCERTAIN',
    );
    expect(uncertain.refuseEffect).not.toHaveBeenCalled();
    expect(uncertain.completeEffect).not.toHaveBeenCalled();
  });

  it('fences AMBIGUOUS when the post-effect live tree verification fails', async () => {
    const harness = buildEffect({
      custody: [okCustody('intake'), okCustody('journal')],
      publish: [publishOk(false)],
      scan: async () => {
        throw new Error('digest mismatch');
      },
    });
    const result = await harness.service.executeOperation(OPERATION_ID);
    expect(result).toMatchObject({
      ok: false,
      stage: 'verify',
      refusal: 'POST_VERIFY_REFUSED',
      state: 'AMBIGUOUS',
    });
    expect(harness.fenceAmbiguous).toHaveBeenCalledWith(
      lease({ state: 'RUNNING' }),
      'EFFECT_UNCERTAIN',
    );
    expect(harness.completeEffect).not.toHaveBeenCalled();
  });

  it('enforces the freshness boundary at the RUNNING transition without any publish', async () => {
    const stale = buildEffect({
      rechecks: [evidence('ADMITTED'), evidence('PUBLISH_INTENT')],
      advances: [{ ok: true }, { ok: true }, { ok: false, refusal: 'CATALOG_STALE' }],
      custody: [okCustody('intake'), okCustody('journal')],
    });
    const result = await stale.service.executeOperation(OPERATION_ID);
    expect(result).toMatchObject({
      ok: false,
      stage: 'effect_start',
      refusal: 'CATALOG_STALE',
      state: 'FAILED',
    });
    expect(stale.refuseEffect).toHaveBeenCalledWith(
      lease({ state: 'PUBLISH_INTENT' }),
      'CATALOG_STALE',
    );
    expect(stale.runPublish).not.toHaveBeenCalled();
    expect(stale.completeEffect).not.toHaveBeenCalled();
  });

  it('fails pre-effect when the live refresh row disappears before the effect start', async () => {
    const harness = buildEffect({
      rechecks: [evidence('ADMITTED'), { ok: false, refusal: 'AUTHORITY_LOST' }],
      custody: [okCustody('intake'), okCustody('journal')],
    });
    const result = await harness.service.executeOperation(OPERATION_ID);
    expect(result).toMatchObject({
      ok: false,
      stage: 'effect_start',
      refusal: 'AUTHORITY_LOST',
      state: 'FAILED',
    });
    expect(harness.refuseEffect).toHaveBeenCalledWith(
      lease({ state: 'PUBLISH_INTENT' }),
      'AUTHORITY_LOST',
    );
    expect(harness.runPublish).not.toHaveBeenCalled();
  });

  it('is idempotent: a terminal operation refuses a second pass with no second effect', async () => {
    const harness = buildEffect({
      custody: [okCustody('intake'), okCustody('journal')],
      publish: [publishOk(false)],
    });
    const first = await harness.service.executeOperation(OPERATION_ID);
    expect(first).toMatchObject({ ok: true, state: 'SUCCEEDED' });
    harness.claim.mockResolvedValueOnce({ ok: false, refusal: 'OPERATION_STALE' });
    const second = await harness.service.executeOperation(OPERATION_ID);
    expect(second).toMatchObject({ ok: false, stage: 'claim', refusal: 'OPERATION_STALE' });
    expect(harness.runPublish).toHaveBeenCalledTimes(1);
    expect(harness.completeEffect).toHaveBeenCalledTimes(1);
  });

  it('passes the predecessor receipt only when it matches the checkpoint binding', async () => {
    const receiptSha = sha('d8-receipt');
    const harness = buildEffect({
      items: [slot({ releaseId: PREVIOUS_RELEASE_ID, state: 'enabled' })],
      releases: [
        release(PACKAGE_ID, PREVIOUS_RELEASE_ID, '0.9.0'),
        release(PACKAGE_ID, RELEASE_ID, '1.0.0'),
      ],
      operation: {
        action: 'update',
        packageId: PACKAGE_ID,
        releaseId: RELEASE_ID,
        backupId: '77777777-7777-4777-8777-777777777777',
        d8ReceiptSha256: receiptSha,
        d8ReceiptJson: '{"version":1}',
      },
      custody: [okCustody('intake'), okCustody('journal')],
      publish: [publishOk(true)],
      scan: async () => ({ entries: 1, rootDevice: '7', rootInode: '9' }),
    });
    const result = await harness.service.executeOperation(OPERATION_ID);
    expect(result).toMatchObject({ ok: true, state: 'SUCCEEDED' });
    expect(harness.runPublish).toHaveBeenCalledWith(
      expect.objectContaining({
        inspection: inspectionProof(RELEASE_ID),
        inspectionReceipt: inspectorReceipt(RELEASE_ID),
      }),
    );
    expect(harness.completeEffect.mock.calls[0]?.[1]).toMatchObject({
      slot: {
        releaseId: RELEASE_ID,
        state: 'enabled',
        predecessorReleaseId: PREVIOUS_RELEASE_ID,
        predecessorEnabled: true,
        predecessorBackupId: '77777777-7777-4777-8777-777777777777',
        predecessorReceiptSha256: receiptSha,
        protectedUntilBoot: true,
      },
      predecessorReceiptJson: '{"version":1}',
    });
  });

  it('projects a rollback restoring the predecessor release and enabled state', async () => {
    const receiptSha = sha('d8-receipt');
    const harness = buildEffect({
      items: [
        slot({
          releaseId: RELEASE_ID,
          state: 'enabled',
          predecessorReleaseId: PREVIOUS_RELEASE_ID,
          predecessorEnabled: false,
          predecessorBackupId: '77777777-7777-4777-8777-777777777777',
          predecessorReceiptSha256: receiptSha,
          protectedUntilBoot: true,
        }),
      ],
      releases: [
        release(PACKAGE_ID, PREVIOUS_RELEASE_ID, '0.9.0'),
        release(PACKAGE_ID, RELEASE_ID, '1.0.0'),
      ],
      operation: {
        action: 'rollback',
        packageId: PACKAGE_ID,
        releaseId: PREVIOUS_RELEASE_ID,
        backupId: '77777777-7777-4777-8777-777777777777',
        d8ReceiptSha256: receiptSha,
        d8ReceiptJson: '{"version":1}',
      },
      publish: [publishOk(false)],
      custody: [okVerifyCustody(), okCustody('journal'), okCustody('journal')],
    });
    const result = await harness.service.executeOperation(OPERATION_ID);
    expect(result).toMatchObject({ ok: true, state: 'SUCCEEDED' });
    // Rollback stages the stored checkpoint leaf by verification alone (no
    // inbox intake), journals the staged phase, then journals the intent.
    expect(harness.custodyRun).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        operationId: OPERATION_ID,
        verb: 'verify',
        phase: 'STAGED',
        releaseId: PREVIOUS_RELEASE_ID,
        gate: expect.any(Function),
      }),
    );
    expect(harness.custodyRun).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        operationId: OPERATION_ID,
        verb: 'journal',
        phase: 'STAGED',
        releaseId: PREVIOUS_RELEASE_ID,
        gate: expect.any(Function),
      }),
    );
    expect(harness.custodyRun).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        operationId: OPERATION_ID,
        verb: 'journal',
        phase: 'PUBLISH_INTENT',
        releaseId: PREVIOUS_RELEASE_ID,
        gate: expect.any(Function),
      }),
    );
    expect(harness.inspectSealedSlot).toHaveBeenCalledTimes(1);
    expect(harness.runPublish).toHaveBeenCalledWith(
      expect.objectContaining({
        inspection: expect.objectContaining({
          releaseId: PREVIOUS_RELEASE_ID,
          slotSha256: sha(`release-${PREVIOUS_RELEASE_ID}`),
        }),
        inspectionReceipt: expect.objectContaining({
          slotSha256: sha(`release-${PREVIOUS_RELEASE_ID}`),
          descriptor: expect.objectContaining({ version: '0.9.0' }),
        }),
      }),
    );
    const projectionCall = harness.completeEffect.mock.calls[0]?.[1];
    // SAFETY: completeEffect is the effect settlement boundary and the pass under
    // test calls it once with the terminal projection built from the rollback slot.
    const projection = projectionCall as ExtensionEffectProjection;
    expect(projection.slot).toMatchObject({
      releaseId: PREVIOUS_RELEASE_ID,
      state: 'disabled',
      predecessorReleaseId: null,
    });
    expect(projection.digest).toBe(sha(`release-${PREVIOUS_RELEASE_ID}`));
    expect(projection.predecessorReceiptJson).toBeNull();
  });

  it('allows rollback to an approved predecessor while the outgoing release is delisted', async () => {
    const receiptSha = sha('d8-receipt');
    const harness = buildEffect({
      items: [
        slot({
          releaseId: RELEASE_ID,
          state: 'enabled',
          predecessorReleaseId: PREVIOUS_RELEASE_ID,
          predecessorEnabled: false,
          predecessorBackupId: '77777777-7777-4777-8777-777777777777',
          predecessorReceiptSha256: receiptSha,
          protectedUntilBoot: true,
        }),
      ],
      releases: [release(PACKAGE_ID, PREVIOUS_RELEASE_ID, '0.9.0')],
      operation: {
        action: 'rollback',
        packageId: PACKAGE_ID,
        releaseId: PREVIOUS_RELEASE_ID,
        backupId: '77777777-7777-4777-8777-777777777777',
        d8ReceiptSha256: receiptSha,
        d8ReceiptJson: '{"version":1}',
      },
      publish: [publishOk(false)],
      custody: [okVerifyCustody(), okCustody('journal'), okCustody('journal')],
    });
    const result = await harness.service.executeOperation(OPERATION_ID);
    expect(result).toMatchObject({ ok: true, state: 'SUCCEEDED' });
    expect(harness.inspectSealedSlot).toHaveBeenCalledWith(
      expect.objectContaining({
        expectation: expect.objectContaining({ version: '0.9.0' }),
        target: expect.objectContaining({
          slotSha256: sha(`release-${PREVIOUS_RELEASE_ID}`),
        }),
      }),
    );
    // SAFETY: the harness records every completeEffect projection from the
    // effect service; this test asserts the restored predecessor projection.
    const projection = harness.completeEffect.mock.calls[0]?.[1] as {
      readonly slot: { readonly releaseId: string; readonly state: string };
      readonly digest: string;
    };
    expect(projection.slot).toMatchObject({
      releaseId: PREVIOUS_RELEASE_ID,
      state: 'disabled',
    });
    expect(projection.digest).toBe(sha(`release-${PREVIOUS_RELEASE_ID}`));
  });

  it('refuses a rejected artifact pre-publish with zero publish, live-tree or projection effect', async () => {
    for (const variant of [
      { refusal: 'ARTIFACT_REJECTED' as const, artifactReason: 'ZIP_ENTRY_CAP' as const },
      { refusal: 'ARTIFACT_REJECTED' as const, artifactReason: 'DESCRIPTOR_MISSING' as const },
      { refusal: 'ARTIFACT_REJECTED' as const, artifactReason: 'ZIP_INFLATE_BUDGET' as const },
    ]) {
      const harness = buildEffect({
        custody: [okCustody('intake')],
        inspect: [{ ok: false, ...variant }],
        publish: [publishOk(false)],
      });
      const result = await harness.service.executeOperation(OPERATION_ID);
      expect(result).toEqual({
        ok: false,
        operationId: OPERATION_ID,
        stage: 'inspect',
        refusal: 'ARTIFACT_REJECTED',
        state: 'FAILED',
      });
      // No durable intent, no publish helper call, no live-tree scan and no
      // inventory projection; the pre-effect refusal settles FAILED.
      expect(harness.failPreEffect).toHaveBeenCalledWith(
        lease({ state: 'STAGED' }),
        'ARTIFACT_REJECTED',
      );
      expect(harness.advanceTargets).toEqual(['STAGED']);
      expect(harness.custodyRun).toHaveBeenCalledTimes(1);
      expect(harness.runPublish).not.toHaveBeenCalled();
      expect(harness.verifyEffectBoundary).not.toHaveBeenCalled();
      expect(harness.scanEffectTree).not.toHaveBeenCalled();
      expect(harness.completeEffect).not.toHaveBeenCalled();
      expect(harness.refuseEffect).not.toHaveBeenCalled();
    }
  });

  it('fails closed when the inspector is unavailable or raises unexpectedly', async () => {
    const unavailable = buildEffect({
      custody: [okCustody('intake')],
      inspect: [{ ok: false, refusal: 'CONTAINER_IDENTITY_MISMATCH' }],
    });
    const unavailableResult = await unavailable.service.executeOperation(OPERATION_ID);
    expect(unavailableResult).toMatchObject({
      ok: false,
      stage: 'inspect',
      refusal: 'CONTAINER_IDENTITY_MISMATCH',
      state: 'FAILED',
    });
    expect(unavailable.failPreEffect).toHaveBeenCalledWith(
      lease({ state: 'STAGED' }),
      'INSPECTOR_UNAVAILABLE',
    );
    expect(unavailable.runPublish).not.toHaveBeenCalled();
    expect(unavailable.completeEffect).not.toHaveBeenCalled();

    const crashed = buildEffect({
      custody: [okCustody('intake')],
      inspectError: new Error('inspector exploded'),
    });
    const crashedResult = await crashed.service.executeOperation(OPERATION_ID);
    expect(crashedResult).toMatchObject({
      ok: false,
      stage: 'inspect',
      refusal: 'INSPECTOR_UNAVAILABLE',
      state: 'FAILED',
    });
    expect(crashed.runPublish).not.toHaveBeenCalled();
    expect(crashed.scanEffectTree).not.toHaveBeenCalled();
    expect(crashed.completeEffect).not.toHaveBeenCalled();
  });

  it('mutation guard: every publishing action passes the inspector before the publish boundary', async () => {
    const install = buildEffect({
      custody: [okCustody('intake'), okCustody('journal')],
      publish: [publishOk(false)],
    });
    expect(await install.service.executeOperation(OPERATION_ID)).toMatchObject({ ok: true });
    expect(install.inspectSealedSlot).toHaveBeenCalledTimes(1);
    expect(install.runPublish).toHaveBeenCalledTimes(1);
    expect(install.inspectSealedSlot.mock.invocationCallOrder[0]).toBeLessThan(
      install.runPublish.mock.invocationCallOrder[0],
    );
    expect(install.advanceTargets).toEqual(['STAGED', 'PUBLISH_INTENT', 'RUNNING']);

    const enable = buildEffect({
      items: [slot({ releaseId: RELEASE_ID, state: 'disabled' })],
      releases: [release(PACKAGE_ID, RELEASE_ID, '1.0.0')],
      operation: {
        action: 'enable',
        packageId: PACKAGE_ID,
        releaseId: null,
        backupId: null,
        d8ReceiptSha256: null,
        d8ReceiptJson: null,
      },
      custody: [okCustody('journal'), okCustody('journal')],
      publish: [publishOk(true)],
      scan: async () => ({ entries: 1, rootDevice: '7', rootInode: '9' }),
    });
    expect(await enable.service.executeOperation(OPERATION_ID)).toMatchObject({ ok: true });
    expect(enable.inspectSealedSlot).toHaveBeenCalledTimes(1);
    expect(enable.inspectSealedSlot.mock.invocationCallOrder[0]).toBeLessThan(
      enable.runPublish.mock.invocationCallOrder[0],
    );

    const rollback = buildEffect({
      items: [
        slot({
          releaseId: RELEASE_ID,
          state: 'enabled',
          predecessorReleaseId: PREVIOUS_RELEASE_ID,
          predecessorEnabled: false,
          predecessorBackupId: '77777777-7777-4777-8777-777777777777',
          predecessorReceiptSha256: sha('d8-receipt'),
          protectedUntilBoot: true,
        }),
      ],
      releases: [
        release(PACKAGE_ID, PREVIOUS_RELEASE_ID, '0.9.0'),
        release(PACKAGE_ID, RELEASE_ID, '1.0.0'),
      ],
      operation: {
        action: 'rollback',
        packageId: PACKAGE_ID,
        releaseId: PREVIOUS_RELEASE_ID,
        backupId: '77777777-7777-4777-8777-777777777777',
        d8ReceiptSha256: sha('d8-receipt'),
        d8ReceiptJson: '{"version":1}',
      },
      custody: [okVerifyCustody(), okCustody('journal'), okCustody('journal')],
      publish: [publishOk(false)],
    });
    expect(await rollback.service.executeOperation(OPERATION_ID)).toMatchObject({ ok: true });
    expect(rollback.inspectSealedSlot).toHaveBeenCalledTimes(1);
    expect(rollback.inspectSealedSlot).toHaveBeenCalledWith(
      expect.objectContaining({
        target: expect.objectContaining({
          slotSha256: sha(`release-${PREVIOUS_RELEASE_ID}`),
          slotPath: `${STATE_ROOT}/${SERVER_ID}/packages/${PACKAGE_ID}/${sha(`release-${PREVIOUS_RELEASE_ID}`)}.jar`,
        }),
      }),
    );
    expect(rollback.inspectSealedSlot.mock.invocationCallOrder[0]).toBeLessThan(
      rollback.runPublish.mock.invocationCallOrder[0],
    );
  });

  it('refuses at the effect boundary when the dispatch authorization is stale or the session revoked', async () => {
    for (const refusal of ['CATALOG_STALE', 'AUTHORITY_LOST'] as const) {
      const harness = buildEffect({
        custody: [okCustody('intake'), okCustody('journal')],
        publish: [publishOk(false)],
        boundary: { ok: false, refusal },
      });
      const result = await harness.service.executeOperation(OPERATION_ID);
      expect(result).toEqual({
        ok: false,
        operationId: OPERATION_ID,
        stage: 'boundary',
        refusal,
        state: 'FAILED',
      });
      expect(harness.verifyEffectBoundary).toHaveBeenCalledWith(
        lease({ state: 'RUNNING' }),
        evidence('PUBLISH_INTENT').evidence,
        {
          catalogSha256: sha('catalog'),
          inventoryRevision: sha('revision'),
        },
      );
      expect(harness.refuseEffect).toHaveBeenCalledWith(lease({ state: 'RUNNING' }), refusal);
      expect(harness.runPublish).not.toHaveBeenCalled();
      expect(harness.completeEffect).not.toHaveBeenCalled();
      expect(harness.scanEffectTree).not.toHaveBeenCalled();
    }
  });
});
