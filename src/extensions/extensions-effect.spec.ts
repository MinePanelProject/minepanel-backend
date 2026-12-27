/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import { ConfigService } from '@nestjs/config';
import type { ExtensionsBootSnapshot } from './extensions.config';
import type { ExtensionCatalogRelease, ExtensionProfilePin } from './extensions-control';
import type { ExtensionCustodyResult } from './extensions-custody';
import { ExtensionsEffectService } from './extensions-effect.service';
import type { ExtensionSlotSnapshot } from './extensions-transitions';
import type {
  ExtensionDispatchRecheck,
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
    attempts: 1,
    incarnation: 'inc-1',
    receiptSha256: null,
  },
});

const slot = (overrides: Partial<ExtensionSlotSnapshot> = {}): ExtensionSlotSnapshot => ({
  packageId: PACKAGE_ID,
  releaseId: RELEASE_ID,
  state: 'disabled',
  predecessorReleaseId: null,
  predecessorEnabled: null,
  predecessorBackupId: null,
  predecessorReceiptSha256: null,
  protectedUntilBoot: false,
  ...overrides,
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
  readonly scan?: () => Promise<{ entries: number; rootDevice: string; rootInode: string }>;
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
  };
  const extensions = { authorizeAdminCaller, resolveMutationContext };
  const custodyService = { run: custodyRun, runPublish };
  const prestart = { scanEffectTree };
  const configService = new ConfigService({ MC_DATA_BIND_SOURCE: '/srv/mc-data' });
  // SAFETY: the double exposes the single Drizzle execute method the effect uses.
  const dbDouble = db as never;
  // SAFETY: the double implements every worker method the effect calls.
  const workerDouble = worker as never;
  // SAFETY: the double implements the two ExtensionsService reads the effect uses.
  const extensionsDouble = extensions as never;
  // SAFETY: the double implements the two custody boundaries the effect uses.
  const custodyDouble = custodyService as never;
  // SAFETY: the double implements the post-effect scan boundary.
  const prestartDouble = prestart as never;
  const service = new ExtensionsEffectService(
    dbDouble,
    configService,
    workerDouble,
    extensionsDouble,
    custodyDouble,
    prestartDouble,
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
    authorizeAdminCaller,
    resolveMutationContext,
    custodyRun,
    runPublish,
    scanEffectTree,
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
    expect(harness.custodyRun).toHaveBeenNthCalledWith(1, {
      operationId: OPERATION_ID,
      verb: 'intake',
      phase: 'STAGED',
      releaseId: RELEASE_ID,
    });
    expect(harness.custodyRun).toHaveBeenNthCalledWith(2, {
      operationId: OPERATION_ID,
      verb: 'journal',
      phase: 'PUBLISH_INTENT',
      releaseId: RELEASE_ID,
    });
    expect(harness.runPublish).toHaveBeenCalledWith({
      operationId: OPERATION_ID,
      action: 'install',
      targetEnabled: false,
      releaseId: RELEASE_ID,
      sha256: sha(`release-${RELEASE_ID}`),
      bytes: 4096,
      previous: null,
      liveRoot: `/srv/mc-data/${SERVER_ID}/plugins`,
      liveDevice: '7',
      liveInode: '9',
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
    expect(matching.custodyRun).toHaveBeenNthCalledWith(1, {
      operationId: OPERATION_ID,
      verb: 'journal',
      phase: 'STAGED',
      releaseId: RELEASE_ID,
    });
    expect(matching.runPublish).toHaveBeenCalledWith({
      operationId: OPERATION_ID,
      action: 'enable',
      targetEnabled: true,
      releaseId: RELEASE_ID,
      sha256: sha(`release-${RELEASE_ID}`),
      bytes: 4096,
      previous: null,
      liveRoot: `/srv/mc-data/${SERVER_ID}/plugins`,
      liveDevice: '7',
      liveInode: '9',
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
    expect(disable.runPublish).toHaveBeenCalledWith({
      operationId: OPERATION_ID,
      action: 'disable',
      targetEnabled: false,
      releaseId: RELEASE_ID,
      sha256: sha(`release-${RELEASE_ID}`),
      bytes: 4096,
      previous: {
        leaf: `mp-${PACKAGE_ID}.jar`,
        inode: '0',
        device: '0',
        bytes: 4096,
        sha256: sha(`release-${RELEASE_ID}`),
      },
      liveRoot: `/srv/mc-data/${SERVER_ID}/plugins`,
      liveDevice: '7',
      liveInode: '9',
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
        action: 'update',
        targetEnabled: true,
        previous: {
          leaf: `mp-${PACKAGE_ID}.jar`,
          inode: '0',
          device: '0',
          bytes: 4096,
          sha256: sha(`release-${PREVIOUS_RELEASE_ID}`),
        },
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
      custody: [okCustody('intake'), okCustody('journal')],
    });
    const result = await harness.service.executeOperation(OPERATION_ID);
    expect(result).toMatchObject({ ok: true, state: 'SUCCEEDED' });
    const previousMatcher: unknown = expect.objectContaining({
      sha256: sha(`release-${RELEASE_ID}`),
    });
    expect(harness.runPublish).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'rollback',
        targetEnabled: false,
        releaseId: PREVIOUS_RELEASE_ID,
        sha256: sha(`release-${PREVIOUS_RELEASE_ID}`),
        previous: previousMatcher,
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
});
