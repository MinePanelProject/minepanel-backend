/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { ServiceUnavailableException } from '@nestjs/common';
import type { ExtensionsBootSnapshot } from './extensions.config';
import { extensionInventoryRevision } from './extensions.service';
import { ExtensionsControlStore } from './extensions-control';
import {
  EXTENSIONS_CUSTODY_MEMORY_BYTES,
  EXTENSIONS_CUSTODY_NANO_CPUS,
  EXTENSIONS_CUSTODY_PIDS,
  EXTENSIONS_CUSTODY_POLICY,
  EXTENSIONS_CUSTODY_TIMEOUT_MS,
  type ExtensionCustodyFingerprint,
  type ExtensionCustodyRequest,
  extensionCustodyBinds,
  extensionCustodyContainerName,
  extensionCustodyEnv,
  extensionCustodyLabels,
  extensionCustodyPublishBinds,
  extensionCustodyPublishEnv,
  isKnownExtensionCustodyHelperReason,
  isValidExtensionCustodyRequest,
  mapExtensionCustodyHelperRefusal,
  parseExtensionCustodyImage,
  parseExtensionCustodyPolicyRefusal,
  parseExtensionCustodyReceipt,
  parseExtensionCustodyReceiptLine,
  parseExtensionCustodyRoot,
  verifyExtensionCustodyInspect,
} from './extensions-custody';
import { ExtensionsCustodyService } from './extensions-custody.service';
import type { ExtensionEffectAuthorization } from './extensions-dispatch';
import {
  EXTENSIONS_INSPECTOR_POLICY,
  type ExtensionInspectorReceipt,
  extensionInspectorReceiptSha256,
} from './extensions-inspector';
import { createSealedJournal, parseExtensionJournal } from './extensions-intake';

const SERVER_ID = '11111111-1111-4111-8111-111111111111';
const ENROLLMENT_ID = '44444444-4444-4444-8444-444444444444';
const OPERATION_ID = '22222222-2222-4222-8222-222222222222';
const PACKAGE_ID = '33333333-3333-4333-8333-333333333333';
const RELEASE_ID = '55555555-5555-4555-8555-555555555555';
const CONTAINER_ID = 'a'.repeat(64);
const HELPER_IMAGE = `ghcr.io/minepanelproject/minepanel-fs-helper@sha256:${'a'.repeat(64)}`;
const STATE_ROOT = '/srv/minepanel/extensions-v1/state';
const INBOX_ROOT = '/srv/minepanel/extensions-v1/inbox';
const INSTRUMENTED_IMAGE = `ghcr.io/minepanelproject/minepanel-fs-helper@sha256:${'b'.repeat(64)}`;
const PROFILE = {
  provider: 'paper' as const,
  minecraftVersion: '1.21.1',
  loaderVersion: 'paper-133',
  jvmVersion: 'jdk-25.0.4+7',
  image:
    'itzg/minecraft-server:2026.8.2@sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4',
  platform: 'linux/arm64',
};
const SHA = crypto.createHash('sha256').update('custody-fixture-bytes').digest('hex');
const BYTES = 4096;

const bootOff: ExtensionsBootSnapshot = {
  enabled: false,
  writesRequested: false,
  writesEnabled: false,
  controlDir: null,
  warnings: [],
};
const bootOn: ExtensionsBootSnapshot = {
  enabled: true,
  writesRequested: true,
  writesEnabled: true,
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
  inspectContainerRunEvidence: jest.Mock;
};
type DbDouble = { execute: jest.Mock; transaction: jest.Mock };
type FenceDouble = { custody: jest.Mock };
type AuditDouble = { record: jest.Mock };

const makeConfig = (overrides: Readonly<Record<string, string | undefined>> = {}): ConfigDouble => {
  const defaults = {
    EXTENSIONS_INSPECTOR_IMAGE: HELPER_IMAGE,
    SERVER_EXTENSIONS_STATE_DIR: STATE_ROOT,
    SERVER_EXTENSIONS_INBOX_DIR: INBOX_ROOT,
    MC_DATA_BIND_SOURCE: '/srv/mc-data',
    FS_DEPLOYMENT_ID: 'installation-1',
  } as const;
  const get = (key: string): string | undefined => {
    if (Object.hasOwn(overrides, key)) return overrides[key];
    return Object.hasOwn(defaults, key) ? defaults[key as keyof typeof defaults] : undefined;
  };
  return { get };
};

const operationRow = () => ({
  id: OPERATION_ID,
  serverId: SERVER_ID,
  enrollmentId: ENROLLMENT_ID,
  state: 'ADMITTED',
  packageId: PACKAGE_ID,
  releaseId: RELEASE_ID,
  targetContainerId: CONTAINER_ID,
});

const hostRecord = () => ({
  version: 1 as const,
  installationId: 'installation-1',
  serverId: SERVER_ID,
  enrollmentId: ENROLLMENT_ID,
  state: 'active' as const,
  recoveryHold: false,
  bindingGeneration: 'gen-1',
  attestedAt: '2026-12-27T12:00:00.000Z',
  profile: PROFILE,
  containerId: CONTAINER_ID,
  dataBind: { device: '1', inode: '2' },
  loaderBind: { device: '1', inode: '3' },
});

const catalogSnapshot = () => ({
  catalog: {
    version: 1 as const,
    releases: [
      {
        releaseId: RELEASE_ID,
        packageId: PACKAGE_ID,
        serverIds: [SERVER_ID],
        loaderIds: ['ExamplePlugin'],
        profile: PROFILE,
        version: '1.0.0',
        bytes: BYTES,
        sha256: SHA,
        requires: [],
        conflicts: [],
        provenance: 'operator-vetted',
        license: 'MIT',
      },
    ],
  },
  sha256: 'c'.repeat(64),
  fileIdentity: { device: '1', inode: '2', size: '10', mtimeMs: 1, ctimeMs: 1 },
  bytes: 10,
});

const makeRequest = (
  overrides: Partial<ExtensionCustodyRequest> = {},
): ExtensionCustodyRequest => ({
  verb: 'intake',
  serverId: SERVER_ID,
  enrollmentId: ENROLLMENT_ID,
  operationId: OPERATION_ID,
  packageId: PACKAGE_ID,
  releaseId: RELEASE_ID,
  sha256: SHA,
  bytes: BYTES,
  phase: 'STAGED',
  expected: null,
  actual: null,
  inboxRoot: INBOX_ROOT,
  stateRoot: STATE_ROOT,
  ...overrides,
});

const REFRESH_ROW_ID = '99999999-9999-4999-8999-999999999999';
const CATALOG_SHA = 'c'.repeat(64);
const SET_REVISION = 'rev-1';
const PUBLISH_INVENTORY_REVISION = extensionInventoryRevision(
  ENROLLMENT_ID,
  'gen-1',
  SET_REVISION,
  CATALOG_SHA,
);

const publishRow = (overrides: Record<string, unknown> = {}) => ({
  ...operationRow(),
  state: 'RUNNING',
  action: 'enable',
  releaseId: null,
  actorId: 'actor-1',
  refreshRowId: REFRESH_ROW_ID,
  attempts: 2,
  incarnation: 'a'.repeat(64),
  catalogRevision: CATALOG_SHA,
  deadlineAt: new Date(Date.now() + 60_000).toISOString(),
  accessLive: true,
  deadlineWithinAccess: true,
  ...overrides,
});

const slotRow = (overrides: Record<string, unknown> = {}) => ({
  slotReleaseId: RELEASE_ID,
  slotState: 'disabled',
  slotDigest: SHA,
  slotSizeBytes: String(BYTES),
  enabledSiblings: [],
  predecessorReleaseId: null,
  predecessorEnabled: null,
  enrollmentId: ENROLLMENT_ID,
  bindingGeneration: 'gen-1',
  recoveryHold: false,
  setRevision: SET_REVISION,
  ...overrides,
});

const publishProof = (
  overrides: Partial<ExtensionEffectAuthorization> = {},
): ExtensionEffectAuthorization => ({
  operationId: OPERATION_ID,
  serverId: SERVER_ID,
  actorId: 'actor-1',
  attempts: 2,
  incarnation: 'a'.repeat(64),
  catalogSha256: CATALOG_SHA,
  inventoryRevision: PUBLISH_INVENTORY_REVISION,
  refreshRowId: REFRESH_ROW_ID,
  checkedAtMs: Date.now(),
  checkedAtMonotonicMs: performance.now(),
  ...overrides,
});

const inspectorReceipt = (
  overrides: Partial<ExtensionInspectorReceipt> = {},
): ExtensionInspectorReceipt => ({
  version: 1,
  status: 'OK',
  policy: EXTENSIONS_INSPECTOR_POLICY,
  serverId: SERVER_ID,
  operationId: OPERATION_ID,
  slotSha256: SHA,
  slotBytes: BYTES,
  profile: 'paper',
  descriptor: {
    kind: 'paper_plugin_yml',
    profile: 'paper',
    loaderIds: ['ExamplePlugin'],
    version: '1.0.0',
    requires: [],
    conflicts: [],
    entryClass: 'com.example.Main',
  },
  zipEntries: 3,
  expandedBytes: 4096,
  descriptorBytes: 128,
  ...overrides,
});

const inspectionProof = (
  overrides: Partial<{
    operationId: string;
    serverId: string;
    attempts: number;
    incarnation: string;
    packageId: string;
    releaseId: string;
    policy: string;
    catalogSha256: string;
    slotSha256: string;
    slotBytes: number;
    profile: 'paper' | 'fabric';
    receiptSha256: string;
  }> = {},
) => ({
  operationId: OPERATION_ID,
  serverId: SERVER_ID,
  attempts: 2,
  incarnation: 'a'.repeat(64),
  packageId: PACKAGE_ID,
  releaseId: RELEASE_ID,
  policy: EXTENSIONS_INSPECTOR_POLICY,
  catalogSha256: CATALOG_SHA,
  slotSha256: SHA,
  slotBytes: BYTES,
  profile: 'paper' as const,
  receiptSha256: extensionInspectorReceiptSha256(inspectorReceipt()),
  ...overrides,
});

const publishInput = (
  overrides: {
    readonly authorization?: ExtensionEffectAuthorization;
    readonly inspection?: ReturnType<typeof inspectionProof> | null;
    readonly inspectionReceipt?: ExtensionInspectorReceipt | null;
    readonly reauthorize?: jest.Mock;
  } = {},
) => ({
  operationId: OPERATION_ID,
  authorization: publishProof(),
  inspection: inspectionProof(),
  inspectionReceipt: inspectorReceipt(),
  reauthorize:
    overrides.reauthorize ??
    jest.fn().mockResolvedValue({ ok: true, authorization: publishProof() }),
  ...overrides,
});

const mountsFor = (binds: readonly string[]) =>
  binds.map((bind) => {
    const first = bind.indexOf(':');
    const last = bind.lastIndexOf(':');
    return {
      source: bind.slice(0, first),
      destination: bind.slice(first + 1, last),
      rw: bind.slice(last + 1) === 'rw',
    };
  });

const makeDocker = (): DockerDouble => {
  let created: {
    labels: Record<string, string>;
    env: Record<string, string>;
    binds: readonly string[];
  } | null = null;
  let createdCount = 0;
  let baseStart = 0;
  let baseWait = 0;
  const docker: DockerDouble = {
    createRestoreContainer: jest.fn(
      async (spec: {
        labels: Record<string, string>;
        env: Record<string, string>;
        binds: readonly string[];
      }) => {
        created = {
          labels: { ...spec.labels },
          env: { ...spec.env },
          binds: [...spec.binds],
        };
        createdCount += 1;
        baseStart = docker.startContainer.mock.calls.length;
        baseWait = docker.waitRestoreContainer.mock.calls.length;
        return 'container-id';
      },
    ),
    startContainer: jest.fn(async () => undefined),
    waitRestoreContainer: jest.fn(async () => ({ exitCode: 0 })),
    inspectRestoreContainer: jest.fn(async () => {
      const starts = docker.startContainer.mock.calls.length;
      const waits = docker.waitRestoreContainer.mock.calls.length;
      const status = starts === baseStart ? 'created' : waits > baseWait ? 'exited' : 'running';
      return {
        id: 'container-id',
        image: HELPER_IMAGE,
        labels: { ...(created?.labels ?? {}) },
        env: { ...(created?.env ?? {}) },
        mounts: mountsFor(created?.binds ?? []),
        running: status === 'running',
        status,
        startedAt: '2026-01-01T00:00:00.000000000Z',
        pid: 0,
        exitCode: 0,
      };
    }),
    readRestoreContainerLogs: jest.fn().mockResolvedValue(''),
    removeContainer: jest.fn().mockResolvedValue(undefined),
    inspectContainerRunEvidence: jest.fn(async () => ({
      id: CONTAINER_ID,
      managedLabel: 'true',
      serverIdLabel: SERVER_ID,
      status: 'exited',
      running: false,
      paused: false,
      restarting: false,
      dead: false,
      pid: 0,
      restartPolicyName: 'no',
      startedAt: '2026-01-01T00:00:00.000000000Z',
      finishedAt: '2026-01-01T00:01:00.000000000Z',
    })),
  };
  return docker;
};

const receiptLine = (request: ExtensionCustodyRequest): string => {
  if (request.verb === 'intake') {
    return `2026-01-01T00:00:00Z ${JSON.stringify({
      version: 1,
      status: 'OK',
      verb: 'intake',
      policy: EXTENSIONS_CUSTODY_POLICY,
      serverId: request.serverId,
      enrollmentId: request.enrollmentId,
      operationId: request.operationId,
      packageId: request.packageId,
      sha256: request.sha256,
      bytes: request.bytes,
      inode: '12345',
      device: '2049',
      store: 'created',
      journal: 'written',
      phase: request.phase,
    })}\n`;
  }
  if (request.verb === 'verify') {
    return `${JSON.stringify({
      version: 1,
      status: 'OK',
      verb: 'verify',
      policy: EXTENSIONS_CUSTODY_POLICY,
      serverId: request.serverId,
      enrollmentId: request.enrollmentId,
      operationId: request.operationId,
      packageId: request.packageId,
      sha256: request.sha256,
      bytes: request.bytes,
      inode: '12345',
      device: '2049',
      store: 'verified',
    })}\n`;
  }
  return `${JSON.stringify({
    version: 1,
    status: 'OK',
    verb: 'journal',
    policy: EXTENSIONS_CUSTODY_POLICY,
    serverId: request.serverId,
    enrollmentId: request.enrollmentId,
    operationId: request.operationId,
    packageId: request.packageId,
    journal: 'written',
    phase: request.phase,
  })}\n`;
};

const publishReceiptLine = (targetEnabled = true, entries = 1): string =>
  `${JSON.stringify({
    version: 1,
    status: 'OK',
    verb: 'publish',
    policy: EXTENSIONS_CUSTODY_POLICY,
    serverId: SERVER_ID,
    enrollmentId: ENROLLMENT_ID,
    operationId: OPERATION_ID,
    packageId: PACKAGE_ID,
    sha256: SHA,
    bytes: BYTES,
    inode: targetEnabled ? '21' : '',
    device: targetEnabled ? '22' : '',
    entries,
    journal: 'written',
    phase: 'SUCCEEDED',
  })}\n`;

const serviceFor = (input: {
  readonly boot: ExtensionsBootSnapshot;
  readonly config: ConfigDouble;
  readonly docker: DockerDouble | null;
  readonly db: DbDouble;
  readonly fence: FenceDouble;
  readonly audit: AuditDouble;
}): ExtensionsCustodyService => {
  // SAFETY: the doubles implement only the ConfigService.get and
  // DockerService methods the custody service calls.
  const configService = input.config as never;
  // SAFETY: same narrow surface; a null double exercises the missing-provider refusal.
  const dockerService = input.docker as never;
  // SAFETY: the DB double exposes the single execute method the service reads.
  const db = input.db as never;
  // SAFETY: the fence double exposes the single custody() method the service calls.
  const fence = input.fence as never;
  // SAFETY: the audit double exposes the single record() method the service calls.
  const audit = input.audit as never;
  return new ExtensionsCustodyService(db, configService, fence, input.boot, dockerService, audit);
};

describe('extensions custody policy contract', () => {
  it('validates canonical requests and rejects every malformed shape', () => {
    expect(isValidExtensionCustodyRequest(makeRequest())).toBe(true);
    expect(isValidExtensionCustodyRequest(makeRequest({ verb: 'verify', inboxRoot: null }))).toBe(
      true,
    );
    expect(isValidExtensionCustodyRequest(makeRequest({ verb: 'journal', inboxRoot: null }))).toBe(
      true,
    );
    expect(isValidExtensionCustodyRequest(makeRequest({ inboxRoot: null }))).toBe(false);
    expect(isValidExtensionCustodyRequest(makeRequest({ inboxRoot: STATE_ROOT }))).toBe(false);
    expect(isValidExtensionCustodyRequest(makeRequest({ verb: 'bogus' as never }))).toBe(false);
    expect(isValidExtensionCustodyRequest(makeRequest({ serverId: 'UP' }))).toBe(false);
    expect(isValidExtensionCustodyRequest(makeRequest({ releaseId: 'nope' }))).toBe(false);
    expect(isValidExtensionCustodyRequest(makeRequest({ sha256: 'zz' }))).toBe(false);
    expect(isValidExtensionCustodyRequest(makeRequest({ bytes: 0 }))).toBe(false);
    expect(isValidExtensionCustodyRequest(makeRequest({ bytes: 32 * 1024 * 1024 + 1 }))).toBe(
      false,
    );
    expect(isValidExtensionCustodyRequest(makeRequest({ phase: 'SUCCEEDED' as never }))).toBe(
      false,
    );
    expect(isValidExtensionCustodyRequest(makeRequest({ stateRoot: '/state/../etc' }))).toBe(false);
    expect(isValidExtensionCustodyRequest(makeRequest({ stateRoot: 'state' }))).toBe(false);
    const badLeaf: ExtensionCustodyFingerprint = {
      leaf: 'not-a-live-leaf.jar',
      inode: '1',
      device: '2',
      bytes: 10,
      sha256: SHA,
    };
    expect(isValidExtensionCustodyRequest(makeRequest({ expected: badLeaf }))).toBe(false);
    const goodLeaf: ExtensionCustodyFingerprint = {
      leaf: `mp-${PACKAGE_ID}.jar`,
      inode: '1',
      device: '2',
      bytes: 10,
      sha256: SHA,
    };
    expect(isValidExtensionCustodyRequest(makeRequest({ expected: goodLeaf }))).toBe(true);
    expect(parseExtensionCustodyRoot('/state/')).toBeNull();
    expect(parseExtensionCustodyRoot('/')).toBeNull();
    expect(parseExtensionCustodyRoot(' /state')).toBeNull();
    expect(parseExtensionCustodyRoot('/state')).toBe('/state');
    expect(parseExtensionCustodyImage(HELPER_IMAGE)).toBe(HELPER_IMAGE);
    expect(parseExtensionCustodyImage('ghcr.io/x/helper:latest')).toBeNull();
  });

  it('builds the typed helper env, labels and exact binds per verb', () => {
    const intake = makeRequest();
    const env = extensionCustodyEnv(intake);
    expect(env.FS_CUSTODY_POLICY).toBe(EXTENSIONS_CUSTODY_POLICY);
    expect(env.FS_CUSTODY_SERVER_ID).toBe(SERVER_ID);
    expect(env.FS_CUSTODY_ENROLLMENT_ID).toBe(ENROLLMENT_ID);
    expect(env.FS_CUSTODY_OPERATION_ID).toBe(OPERATION_ID);
    expect(env.FS_CUSTODY_PACKAGE_ID).toBe(PACKAGE_ID);
    expect(env.FS_CUSTODY_RELEASE_ID).toBe(RELEASE_ID);
    expect(env.FS_CUSTODY_SHA256).toBe(SHA);
    expect(env.FS_CUSTODY_BYTES).toBe(String(BYTES));
    expect(env.FS_CUSTODY_PHASE).toBe('STAGED');
    expect(env.FS_CUSTODY_DEADLINE_SECONDS).toBe('20');
    expect(Object.keys(env).some((key) => key.includes('EXPECTED'))).toBe(false);
    const withOrientation = extensionCustodyEnv(
      makeRequest({
        expected: {
          leaf: `mp-${PACKAGE_ID}.jar`,
          inode: '9',
          device: '8',
          bytes: BYTES,
          sha256: SHA,
        },
      }),
    );
    expect(withOrientation.FS_CUSTODY_EXPECTED_LEAF).toBe(`mp-${PACKAGE_ID}.jar`);
    expect(withOrientation.FS_CUSTODY_EXPECTED_INODE).toBe('9');
    expect(withOrientation.FS_CUSTODY_EXPECTED_DEVICE).toBe('8');
    expect(withOrientation.FS_CUSTODY_EXPECTED_BYTES).toBe(String(BYTES));
    expect(withOrientation.FS_CUSTODY_EXPECTED_SHA256).toBe(SHA);
    expect(extensionCustodyLabels(intake)).toEqual({
      'minepanel.ops': `extensions:${OPERATION_ID}`,
      'minepanel.extension-server': SERVER_ID,
      'minepanel.extension-policy': EXTENSIONS_CUSTODY_POLICY,
      'minepanel.extension-verb': 'intake',
    });
    expect(extensionCustodyContainerName(OPERATION_ID)).toBe(
      `minepanel-ext-custody-${OPERATION_ID}`,
    );
    expect(extensionCustodyBinds(intake)).toEqual([
      `${INBOX_ROOT}/${RELEASE_ID}.jar:/inbox/${RELEASE_ID}.jar:ro`,
      `${STATE_ROOT}:/state:rw`,
    ]);
    expect(extensionCustodyBinds(makeRequest({ verb: 'verify', inboxRoot: null }))).toEqual([
      `${STATE_ROOT}:/state:rw`,
    ]);
    expect(extensionCustodyBinds(makeRequest({ verb: 'journal', inboxRoot: null }))).toEqual([
      `${STATE_ROOT}:/state:rw`,
    ]);
  });

  it('proves helper container identity from image, labels, env, status and exact mounts', () => {
    const request = makeRequest();
    const labels = extensionCustodyLabels(request);
    const binds = extensionCustodyBinds(request);
    const env = { FS_CUSTODY_POLICY: EXTENSIONS_CUSTODY_POLICY };
    const base = {
      id: 'container-id',
      image: HELPER_IMAGE,
      labels: { ...labels },
      env,
      mounts: [
        {
          source: `${INBOX_ROOT}/${RELEASE_ID}.jar`,
          destination: `/inbox/${RELEASE_ID}.jar`,
          rw: false,
        },
        { source: STATE_ROOT, destination: '/state', rw: true },
      ],
      running: false,
      status: 'exited',
      startedAt: '2026-01-01T00:00:00.000000000Z',
      pid: 0,
      exitCode: 0,
    };
    const expected = { image: HELPER_IMAGE, labels, binds, env, status: 'exited' as const };
    expect(verifyExtensionCustodyInspect(base, expected)).toBe(true);
    // Wrong lifecycle status (e.g. a running container at the pre-start proof).
    expect(verifyExtensionCustodyInspect({ ...base, status: 'created' }, expected)).toBe(false);
    expect(verifyExtensionCustodyInspect({ ...base, running: true }, expected)).toBe(false);
    expect(verifyExtensionCustodyInspect({ ...base, image: INSTRUMENTED_IMAGE }, expected)).toBe(
      false,
    );
    expect(
      verifyExtensionCustodyInspect(
        { ...base, labels: { ...labels, 'minepanel.ops': 'extensions:other' } },
        expected,
      ),
    ).toBe(false);
    expect(
      verifyExtensionCustodyInspect(
        { ...base, env: { ...env, FS_CUSTODY_POLICY: 'other' } },
        expected,
      ),
    ).toBe(false);
    expect(
      verifyExtensionCustodyInspect({ ...base, env: { ...env, FS_EXTRA: 'x' } }, expected),
    ).toBe(false);
    expect(
      verifyExtensionCustodyInspect(
        {
          ...base,
          mounts: [...base.mounts, { source: '/etc', destination: '/extra', rw: false }],
        },
        expected,
      ),
    ).toBe(false);
    expect(
      verifyExtensionCustodyInspect(
        {
          ...base,
          mounts: [
            {
              source: `${INBOX_ROOT}/${RELEASE_ID}.jar`,
              destination: `/inbox/${RELEASE_ID}.jar`,
              rw: true,
            },
            base.mounts[1],
          ],
        },
        expected,
      ),
    ).toBe(false);
    expect(
      verifyExtensionCustodyInspect(
        {
          ...base,
          mounts: [
            { source: '/elsewhere.jar', destination: `/inbox/${RELEASE_ID}.jar`, rw: false },
            base.mounts[1],
          ],
        },
        expected,
      ),
    ).toBe(false);
  });

  it('parses bounded receipts bound to the request and maps helper refusals', () => {
    const intake = makeRequest();
    const line = parseExtensionCustodyReceiptLine(receiptLine(intake));
    expect(line).not.toBeNull();
    const parsed = parseExtensionCustodyReceipt(line ?? '', intake);
    expect(parsed.kind).toBe('ok');
    if (parsed.kind === 'ok' && parsed.receipt.kind === 'intake') {
      expect(parsed.receipt.store).toBe('created');
      expect(parsed.receipt.journal).toBe('written');
      expect(parsed.receipt.inode).toBe('12345');
      expect(parsed.receipt.phase).toBe('STAGED');
    }
    const verify = makeRequest({ verb: 'verify', inboxRoot: null });
    expect(parseExtensionCustodyReceipt(receiptLine(verify), verify).kind).toBe('ok');
    const journal = makeRequest({ verb: 'journal', inboxRoot: null, phase: 'PUBLISH_INTENT' });
    expect(parseExtensionCustodyReceipt(receiptLine(journal), journal).kind).toBe('ok');

    // Bound fields and exact key sets refuse mismatches.
    expect(
      parseExtensionCustodyReceipt(receiptLine(makeRequest({ phase: 'ADMITTED' })), intake).kind,
    ).toBe('invalid');
    expect(
      parseExtensionCustodyReceipt(receiptLine(intake), makeRequest({ sha256: 'd'.repeat(64) }))
        .kind,
    ).toBe('invalid');
    // The bare receipt line (timestamp stripped by the line parser) is the
    // input to the strict receipt parser.
    const intakeLine = parseExtensionCustodyReceiptLine(receiptLine(intake)) ?? '';
    expect(
      parseExtensionCustodyReceipt(
        intakeLine.replace('"store":"created"', '"store":"verified"'),
        intake,
      ).kind,
    ).toBe('ok');
    const verifiedRepeat = parseExtensionCustodyReceipt(
      intakeLine
        .replace('"store":"created"', '"store":"verified"')
        .replace('"journal":"written"', '"journal":"verified"'),
      intake,
    );
    expect(verifiedRepeat.kind).toBe('ok');
    if (verifiedRepeat.kind === 'ok' && verifiedRepeat.receipt.kind === 'intake') {
      expect(verifiedRepeat.receipt.store).toBe('verified');
      expect(verifiedRepeat.receipt.journal).toBe('verified');
    }
    expect(
      parseExtensionCustodyReceipt(
        intakeLine.replace('"store":"created"', '"store":"unchanged"'),
        intake,
      ).kind,
    ).toBe('invalid');
    expect(
      parseExtensionCustodyReceipt(
        receiptLine(intake).replace('"phase":"STAGED",', '"phase":"STAGED","extra":1,'),
        intake,
      ).kind,
    ).toBe('invalid');
    expect(
      parseExtensionCustodyReceipt(
        '{"version":1,"status":"REFUSED","reason":"STORE_EXISTS"}',
        intake,
      ),
    ).toEqual({ kind: 'refused', reason: 'STORE_EXISTS' });
    expect(parseExtensionCustodyReceipt('not-json', intake).kind).toBe('invalid');
    expect(
      parseExtensionCustodyPolicyRefusal(
        'line\n{"version":1,"status":"REFUSED","reason":"STORE_EXISTS"}',
      ),
    ).toBe('STORE_EXISTS');
    expect(parseExtensionCustodyPolicyRefusal('{"status":"OK"}')).toBeNull();

    expect(isKnownExtensionCustodyHelperReason('STORE_EXISTS')).toBe(true);
    expect(isKnownExtensionCustodyHelperReason('UNKNOWN_CODE')).toBe(false);
    expect(mapExtensionCustodyHelperRefusal('INVALID_REQUEST')).toBe('INVALID_REQUEST');
    expect(mapExtensionCustodyHelperRefusal('INBOX_HASH_MISMATCH')).toBe('DIGEST_MISMATCH');
    expect(mapExtensionCustodyHelperRefusal('STORE_SIZE_MISMATCH')).toBe('DIGEST_MISMATCH');
    expect(mapExtensionCustodyHelperRefusal('INBOX_CHANGED')).toBe('DIGEST_MISMATCH');
    expect(mapExtensionCustodyHelperRefusal('STORE_UNSAFE')).toBe('CUSTODY_UNSAFE');
    expect(mapExtensionCustodyHelperRefusal('CONFINEMENT_UNAVAILABLE')).toBe('CUSTODY_UNSAFE');
    expect(mapExtensionCustodyHelperRefusal('STATE_DIR_UNSAFE')).toBe('CUSTODY_UNSAFE');
    expect(mapExtensionCustodyHelperRefusal('STORE_EXISTS')).toBe('SLOT_EXISTS');
    expect(mapExtensionCustodyHelperRefusal('STAGE_EXISTS')).toBe('SLOT_EXISTS');
    expect(mapExtensionCustodyHelperRefusal('STORE_MISSING')).toBe('SLOT_MISSING');
    expect(mapExtensionCustodyHelperRefusal('JOURNAL_SEAL')).toBe('JOURNAL_REFUSED');
    expect(mapExtensionCustodyHelperRefusal('JOURNAL_PHASE_REGRESSION')).toBe('JOURNAL_REFUSED');
    expect(mapExtensionCustodyHelperRefusal('PUBLISH_FAILED')).toBe('EFFECT_UNCERTAIN');
    expect(mapExtensionCustodyHelperRefusal('LIVE_HASH_MISMATCH')).toBe('LIVE_TREE_REFUSED');
    expect(mapExtensionCustodyHelperRefusal('TARGET_NOT_STOPPED')).toBe('HOST_CUSTODY');
    expect(mapExtensionCustodyHelperRefusal('LIVE_ENTRY_CAP')).toBe('INSUFFICIENT_RESOURCES');
  });

  it('shares the canonical v1 journal fixture with the Rust helper writer', () => {
    const text = readFileSync(
      resolve(process.cwd(), 'fs-helper/tests/fixtures/extensions-custody-journal-v1.json'),
      'utf8',
    );
    const parsed = parseExtensionJournal(text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.journal.serverId).toBe(SERVER_ID);
    expect(parsed.journal.enrollmentId).toBe(ENROLLMENT_ID);
    expect(parsed.journal.operationId).toBe(OPERATION_ID);
    expect(parsed.journal.phase).toBe('STAGED');
    expect(parsed.journal.sealed).toBe(true);
    expect(parsed.journal.orientation.actual).toBeNull();
    expect(parsed.journal.orientation.expected).toEqual({
      leaf: `mp-${PACKAGE_ID}.jar`,
      inode: '12345',
      device: '2049',
      bytes: 1024,
      sha256: 'b'.repeat(64),
    });
    const rebuilt = createSealedJournal({
      serverId: parsed.journal.serverId,
      enrollmentId: parsed.journal.enrollmentId,
      operationId: parsed.journal.operationId,
      phase: parsed.journal.phase,
      orientation: parsed.journal.orientation,
      sealed: parsed.journal.sealed,
    });
    expect(JSON.stringify(rebuilt)).toBe(text);
  });
});

describe('extensions custody service boundary', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    jest
      .spyOn(ExtensionsControlStore.prototype, 'loadCatalog')
      .mockResolvedValue(catalogSnapshot());
  });

  const enrolledView = () => ({
    kind: 'enrolled' as const,
    state: 'active' as const,
    hold: false,
    record: hostRecord(),
  });

  it('does no DB, control-dir, Docker or audit work while the flags are off', async () => {
    const db: DbDouble = { execute: jest.fn(), transaction: jest.fn() };
    const fence: FenceDouble = { custody: jest.fn() };
    const docker = makeDocker();
    const audit: AuditDouble = { record: jest.fn() };
    const service = serviceFor({ boot: bootOff, config: makeConfig(), docker, db, fence, audit });
    const result = await service.run({ operationId: OPERATION_ID, verb: 'intake' });
    expect(result).toEqual({ ok: false, refusal: 'WRITES_DISABLED' });
    expect(db.execute).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
    expect(fence.custody).not.toHaveBeenCalled();
    expect(docker.createRestoreContainer).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('refuses invalid input, missing/stale rows and DB failures without helper work', async () => {
    const db: DbDouble = { execute: jest.fn(), transaction: jest.fn() };
    const fence: FenceDouble = { custody: jest.fn() };
    const docker = makeDocker();
    const audit: AuditDouble = { record: jest.fn() };
    const service = serviceFor({ boot: bootOn, config: makeConfig(), docker, db, fence, audit });
    expect(await service.run({ operationId: 'nope', verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'INVALID_REQUEST',
    });
    expect(await service.run({ operationId: OPERATION_ID, verb: 'bogus' as never })).toEqual({
      ok: false,
      refusal: 'INVALID_REQUEST',
    });
    expect(
      await service.run({
        operationId: OPERATION_ID,
        verb: 'intake',
        phase: 'SUCCEEDED' as never,
      }),
    ).toEqual({ ok: false, refusal: 'INVALID_REQUEST' });
    expect(db.execute).not.toHaveBeenCalled();

    db.execute.mockResolvedValueOnce([]);
    expect(await service.run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'OPERATION_NOT_FOUND',
    });

    db.execute.mockResolvedValueOnce([{ ...operationRow(), state: 'SUCCEEDED' }]);
    expect(await service.run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'OPERATION_STALE',
    });

    db.execute.mockResolvedValueOnce([{ ...operationRow(), releaseId: null }]);
    expect(await service.run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'INVALID_REQUEST',
    });

    db.execute.mockRejectedValueOnce(new Error('boom'));
    expect(await service.run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'DB_UNAVAILABLE',
    });
    expect(fence.custody).not.toHaveBeenCalled();
    expect(docker.createRestoreContainer).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('refuses host custody, catalog, approval, root and helper-provider gaps fail-closed', async () => {
    const db: DbDouble = {
      execute: jest.fn().mockResolvedValue([operationRow()]),
      transaction: jest.fn(),
    };
    const fence: FenceDouble = { custody: jest.fn() };
    const docker = makeDocker();
    const audit: AuditDouble = { record: jest.fn() };
    const service = serviceFor({ boot: bootOn, config: makeConfig(), docker, db, fence, audit });

    fence.custody.mockResolvedValueOnce({ kind: 'unenrolled' });
    expect(await service.run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'HOST_CUSTODY',
    });
    fence.custody.mockResolvedValueOnce({
      kind: 'enrolled',
      state: 'active',
      hold: true,
      record: { ...hostRecord(), recoveryHold: true },
    });
    expect(await service.run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'HOST_CUSTODY',
    });
    fence.custody.mockResolvedValueOnce({
      kind: 'enrolled',
      state: 'active',
      hold: false,
      record: { ...hostRecord(), enrollmentId: '77777777-7777-4777-8777-777777777777' },
    });
    expect(await service.run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'HOST_CUSTODY',
    });
    fence.custody.mockResolvedValue(enrolledView());

    // Catalog variants: the catalog is boot-pinned (one validated snapshot per
    // process) and drift-checked, so each variant needs its own service
    // instance and the pinned snapshot is served again for the drift read.
    const snapshot = catalogSnapshot();
    const release = snapshot.catalog.releases[0];
    const catalogSpy = jest.spyOn(ExtensionsControlStore.prototype, 'loadCatalog');
    const variantFor = () =>
      serviceFor({ boot: bootOn, config: makeConfig(), docker, db, fence, audit });

    catalogSpy.mockRejectedValue(new Error('catalog'));
    expect(await variantFor().run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'CATALOG_UNAVAILABLE',
    });

    catalogSpy.mockResolvedValue({
      ...snapshot,
      catalog: { version: 1 as const, releases: [] },
    });
    expect(await variantFor().run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'APPROVAL_REQUIRED',
    });

    catalogSpy.mockResolvedValue({
      ...snapshot,
      catalog: {
        version: 1 as const,
        releases: [{ ...release, profile: { ...PROFILE, jvmVersion: 'jdk-21' } }],
      },
    });
    expect(await variantFor().run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'APPROVAL_REQUIRED',
    });

    catalogSpy.mockResolvedValue({
      ...snapshot,
      catalog: { ...snapshot.catalog, releases: [release] },
    });

    const noRoots = serviceFor({
      boot: bootOn,
      config: makeConfig({ SERVER_EXTENSIONS_STATE_DIR: undefined }),
      docker,
      db,
      fence,
      audit,
    });
    expect(await noRoots.run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'CUSTODY_DIRS_UNAVAILABLE',
    });
    const noInbox = serviceFor({
      boot: bootOn,
      config: makeConfig({ SERVER_EXTENSIONS_INBOX_DIR: undefined }),
      docker,
      db,
      fence,
      audit,
    });
    expect(await noInbox.run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'CUSTODY_DIRS_UNAVAILABLE',
    });
    const noImage = serviceFor({
      boot: bootOn,
      config: makeConfig({ EXTENSIONS_INSPECTOR_IMAGE: undefined }),
      docker,
      db,
      fence,
      audit,
    });
    expect(await noImage.run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'HELPER_UNAVAILABLE',
    });
    const noDocker = serviceFor({
      boot: bootOn,
      config: makeConfig(),
      docker: null,
      db,
      fence,
      audit,
    });
    expect(await noDocker.run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'HELPER_UNAVAILABLE',
    });
    expect(docker.createRestoreContainer).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('builds the trusted request from DB state and invokes one networkless helper', async () => {
    const db: DbDouble = {
      execute: jest.fn().mockResolvedValue([operationRow()]),
      transaction: jest.fn(),
    };
    const fence: FenceDouble = { custody: jest.fn().mockResolvedValue(enrolledView()) };
    const expectedRequest = makeRequest();
    const docker = makeDocker();
    docker.readRestoreContainerLogs.mockResolvedValue(receiptLine(expectedRequest));
    const audit: AuditDouble = { record: jest.fn().mockResolvedValue(undefined) };
    const service = serviceFor({ boot: bootOn, config: makeConfig(), docker, db, fence, audit });
    const result = await service.run({ operationId: OPERATION_ID, verb: 'intake' });
    expect(result.ok).toBe(true);
    if (result.ok && result.receipt.kind === 'intake') {
      expect(result.receipt.sha256).toBe(SHA);
      expect(result.receipt.bytes).toBe(BYTES);
      expect(result.receipt.inode).toBe('12345');
      expect(result.receipt.device).toBe('2049');
      expect(result.receipt.store).toBe('created');
      expect(result.receipt.journal).toBe('written');
      expect(result.receipt.phase).toBe('STAGED');
    }
    expect(docker.createRestoreContainer).toHaveBeenCalledTimes(1);
    // SAFETY: the runner's only createRestoreContainer call passes a
    // RestoreContainerSpec; the double records the spec as the first argument.
    const spec = docker.createRestoreContainer.mock.calls[0]?.[0] as {
      name: string;
      image: string;
      cmd: readonly string[];
      env: Readonly<Record<string, string>>;
      labels: Readonly<Record<string, string>>;
      binds: readonly string[];
      memoryBytes: number;
      nanoCpus: number;
      pidsLimit: number;
    };
    expect(spec.name).toBe(`minepanel-ext-custody-${OPERATION_ID}`);
    expect(spec.image).toBe(HELPER_IMAGE);
    expect(spec.cmd).toEqual(['custody', 'intake']);
    expect(spec.binds).toEqual([
      `${INBOX_ROOT}/${RELEASE_ID}.jar:/inbox/${RELEASE_ID}.jar:ro`,
      `${STATE_ROOT}:/state:rw`,
    ]);
    expect(spec.env.FS_CUSTODY_SHA256).toBe(SHA);
    expect(spec.env.FS_CUSTODY_BYTES).toBe(String(BYTES));
    expect(spec.env.FS_CUSTODY_RELEASE_ID).toBe(RELEASE_ID);
    expect(spec.env.FS_CUSTODY_SERVER_ID).toBe(SERVER_ID);
    expect(spec.env.FS_CUSTODY_ENROLLMENT_ID).toBe(ENROLLMENT_ID);
    expect(spec.env.FS_CUSTODY_POLICY).toBe(EXTENSIONS_CUSTODY_POLICY);
    expect(spec.labels).toEqual({ ...extensionCustodyLabels(expectedRequest) });
    expect(spec.memoryBytes).toBe(EXTENSIONS_CUSTODY_MEMORY_BYTES);
    expect(spec.nanoCpus).toBe(EXTENSIONS_CUSTODY_NANO_CPUS);
    expect(spec.pidsLimit).toBe(EXTENSIONS_CUSTODY_PIDS);
    expect(docker.waitRestoreContainer).toHaveBeenCalledWith(
      'container-id',
      EXTENSIONS_CUSTODY_TIMEOUT_MS,
    );
    expect(docker.startContainer).toHaveBeenCalledWith('container-id');
    expect(docker.removeContainer).toHaveBeenCalledWith('container-id', true);
    // No SQL transaction/lock exists and the single read finished before the helper call.
    expect(db.transaction).not.toHaveBeenCalled();
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(db.execute.mock.invocationCallOrder[0]).toBeLessThan(
      docker.createRestoreContainer.mock.invocationCallOrder[0],
    );
    // The audit entry is coarse: no digest, inode, path or byte count.
    expect(audit.record).toHaveBeenCalledTimes(1);
    // SAFETY: the audit double records the AuditService.record input object.
    const auditInput = audit.record.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(auditInput.outcome).toBe('SUCCESS');
    expect(auditInput.metadata).toEqual({
      stage: 'custody',
      verb: 'intake',
      outcome: 'SUCCESS',
      phase: 'STAGED',
    });
    const metaText = JSON.stringify(auditInput.metadata);
    expect(metaText).not.toContain(SHA);
    expect(metaText).not.toContain('12345');
    expect(metaText).not.toContain('/srv');
    expect(metaText).not.toContain(String(BYTES));
  });

  it('verifies reuse with only the off-tree state root and never binds the inbox', async () => {
    const db: DbDouble = {
      execute: jest.fn().mockResolvedValue([operationRow()]),
      transaction: jest.fn(),
    };
    const fence: FenceDouble = { custody: jest.fn().mockResolvedValue(enrolledView()) };
    const expectedRequest = makeRequest({ verb: 'verify', inboxRoot: null });
    const docker = makeDocker();
    docker.readRestoreContainerLogs.mockResolvedValue(receiptLine(expectedRequest));
    const audit: AuditDouble = { record: jest.fn().mockResolvedValue(undefined) };
    const service = serviceFor({ boot: bootOn, config: makeConfig(), docker, db, fence, audit });
    const result = await service.run({ operationId: OPERATION_ID, verb: 'verify' });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.receipt.kind).toBe('verify');
    // SAFETY: see the intake case above; the double records the spec first.
    const spec = docker.createRestoreContainer.mock.calls[0]?.[0] as {
      cmd: readonly string[];
      binds: readonly string[];
      env: Readonly<Record<string, string>>;
    };
    expect(spec.cmd).toEqual(['custody', 'verify']);
    expect(spec.binds).toEqual([`${STATE_ROOT}:/state:rw`]);
    expect(spec.env.FS_CUSTODY_PHASE).toBe('STAGED');
  });

  it('maps helper refusals, timeouts and identity mismatches to stable codes', async () => {
    const db: DbDouble = {
      execute: jest.fn().mockResolvedValue([operationRow()]),
      transaction: jest.fn(),
    };
    const fence: FenceDouble = { custody: jest.fn().mockResolvedValue(enrolledView()) };
    const expectedRequest = makeRequest();
    const docker = makeDocker();
    docker.waitRestoreContainer.mockResolvedValueOnce({ exitCode: 1 });
    docker.readRestoreContainerLogs.mockResolvedValueOnce(
      '{"version":1,"status":"REFUSED","reason":"STORE_EXISTS"}\n',
    );
    const audit: AuditDouble = { record: jest.fn().mockResolvedValue(undefined) };
    const service = serviceFor({ boot: bootOn, config: makeConfig(), docker, db, fence, audit });
    expect(await service.run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'SLOT_EXISTS',
      helperReason: 'STORE_EXISTS',
    });
    expect(docker.removeContainer).toHaveBeenCalledWith('container-id', true);
    expect(audit.record).toHaveBeenCalledTimes(1);
    // SAFETY: the audit double records the AuditService.record input object.
    const failure = audit.record.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(failure.outcome).toBe('FAILURE');
    expect(failure.metadata).toEqual({
      stage: 'custody',
      verb: 'intake',
      outcome: 'FAILURE',
      reason: 'SLOT_EXISTS',
    });
    expect(JSON.stringify(failure.metadata)).not.toContain(SHA);

    docker.waitRestoreContainer.mockRejectedValueOnce(new ServiceUnavailableException('deadline'));
    expect(await service.run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'CONTAINER_TIMEOUT',
    });

    docker.inspectRestoreContainer.mockResolvedValueOnce({
      id: 'container-id',
      image: HELPER_IMAGE,
      labels: { ...extensionCustodyLabels(expectedRequest) },
      mounts: [
        {
          source: `${INBOX_ROOT}/${RELEASE_ID}.jar`,
          destination: `/inbox/${RELEASE_ID}.jar`,
          rw: false,
        },
        { source: STATE_ROOT, destination: '/state', rw: true },
        { source: '/etc', destination: '/extra', rw: false },
      ],
      running: false,
      status: 'exited',
      startedAt: '2026-01-01T00:00:00.000000000Z',
      pid: 0,
      exitCode: 0,
    });
    expect(await service.run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'PRE_START_IDENTITY_MISMATCH',
    });

    docker.readRestoreContainerLogs.mockResolvedValueOnce('no receipt line\n');
    expect(await service.run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'RECEIPT_INVALID',
    });

    docker.readRestoreContainerLogs.mockResolvedValueOnce(
      receiptLine(makeRequest({ phase: 'ADMITTED' })),
    );
    expect(await service.run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'RECEIPT_MISMATCH',
    });
  });

  it('boot-pins the catalog and refuses a rotated catalog before any helper or store work', async () => {
    const db: DbDouble = {
      execute: jest.fn().mockResolvedValue([operationRow()]),
      transaction: jest.fn(),
    };
    const fence: FenceDouble = { custody: jest.fn().mockResolvedValue(enrolledView()) };
    const expectedRequest = makeRequest();
    const docker = makeDocker();
    docker.readRestoreContainerLogs.mockResolvedValue(receiptLine(expectedRequest));
    const audit: AuditDouble = { record: jest.fn().mockResolvedValue(undefined) };
    const service = serviceFor({ boot: bootOn, config: makeConfig(), docker, db, fence, audit });
    const first = await service.run({ operationId: OPERATION_ID, verb: 'intake' });
    expect(first.ok).toBe(true);
    if (first.ok && first.receipt.kind === 'intake') {
      expect(first.receipt.store).toBe('created');
      expect(first.receipt.journal).toBe('written');
    }
    expect(docker.createRestoreContainer).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledTimes(1);

    // The operator rotates the catalog while the process runs: the boot-pinned
    // snapshot is never replaced, so the same instance refuses CATALOG_STALE
    // before any helper container (and therefore any store bytes) is created.
    const catalogSpy = jest.spyOn(ExtensionsControlStore.prototype, 'loadCatalog');
    catalogSpy.mockResolvedValue({
      ...catalogSnapshot(),
      sha256: 'd'.repeat(64),
      fileIdentity: { device: '1', inode: '3', size: '11', mtimeMs: 2, ctimeMs: 2 },
    });
    docker.createRestoreContainer.mockClear();
    expect(await service.run({ operationId: OPERATION_ID, verb: 'intake' })).toEqual({
      ok: false,
      refusal: 'CATALOG_STALE',
    });
    expect(docker.createRestoreContainer).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledTimes(1);

    // The publish boundary is pinned the same way.
    db.execute.mockResolvedValueOnce([publishRow()]).mockResolvedValueOnce([slotRow()]);
    const publish = await service.runPublish(publishInput());
    expect(publish).toEqual({ ok: false, refusal: 'CATALOG_STALE' });
    expect(docker.createRestoreContainer).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledTimes(1);
  });

  it('rebuilds the publish plan and refuses every boundary mismatch with zero publish or start', async () => {
    const attempt = async (
      inputOverrides: Parameters<typeof publishInput>[0] = {},
      rows: unknown[][] = [[publishRow()], [slotRow()]],
      reauthorize?: jest.Mock,
    ) => {
      const db: DbDouble = { execute: jest.fn(), transaction: jest.fn() };
      for (const entry of rows) db.execute.mockResolvedValueOnce(entry);
      const fence: FenceDouble = { custody: jest.fn().mockResolvedValue(enrolledView()) };
      const docker = makeDocker();
      const audit: AuditDouble = { record: jest.fn().mockResolvedValue(undefined) };
      const service = serviceFor({ boot: bootOn, config: makeConfig(), docker, db, fence, audit });
      const overrides =
        reauthorize === undefined ? inputOverrides : { ...inputOverrides, reauthorize };
      const result = await service.runPublish(publishInput(overrides));
      return { result, docker, audit, db, service };
    };
    const expectNoPublish = (outcome: Awaited<ReturnType<typeof attempt>>, refusal: string) => {
      expect(outcome.result).toEqual({ ok: false, refusal });
      expect(outcome.docker.createRestoreContainer).not.toHaveBeenCalled();
      expect(outcome.docker.startContainer).not.toHaveBeenCalled();
      expect(outcome.audit.record).not.toHaveBeenCalled();
    };

    // Attempt and incarnation mismatch (the proof is attempt-scoped).
    expectNoPublish(
      await attempt({ authorization: publishProof({ attempts: 3 }) }),
      'OPERATION_STALE',
    );
    expectNoPublish(
      await attempt({ authorization: publishProof({ incarnation: 'b'.repeat(64) }) }),
      'OPERATION_STALE',
    );
    // Action mismatch: the locked row says disable while the slot is disabled
    // (enable-only state), so the rebuilt plan refuses.
    expectNoPublish(
      await attempt({}, [[publishRow({ action: 'disable' })], [slotRow()]]),
      'INVALID_REQUEST',
    );
    // Package/slot mismatch: the locked row package is not the approved slot.
    expectNoPublish(
      await attempt({}, [
        [publishRow({ packageId: '77777777-7777-4777-8777-777777777777' })],
        [slotRow()],
      ]),
      'APPROVAL_REQUIRED',
    );
    // Desired state mismatch: enable on an already-enabled slot refuses.
    expectNoPublish(
      await attempt({}, [[publishRow()], [slotRow({ slotState: 'enabled' })]]),
      'INVALID_REQUEST',
    );
    // Catalog / policy mismatch.
    expectNoPublish(
      await attempt({ authorization: publishProof({ catalogSha256: 'd'.repeat(64) }) }),
      'CATALOG_STALE',
    );
    expectNoPublish(
      await attempt({ inspection: inspectionProof({ policy: 'other-policy' }) }),
      'APPROVAL_REQUIRED',
    );
    // Inventory revision mismatch (rebuilt from enrollment/set/catalog).
    expectNoPublish(
      await attempt({ authorization: publishProof({ inventoryRevision: 'e'.repeat(64) }) }),
      'TARGET_CHANGED',
    );
    // Inspection digest, bytes and receipt identity mismatch.
    expectNoPublish(
      await attempt({ inspection: inspectionProof({ slotSha256: 'd'.repeat(64) }) }),
      'APPROVAL_REQUIRED',
    );
    expectNoPublish(
      await attempt({ inspection: inspectionProof({ slotBytes: BYTES + 1 }) }),
      'APPROVAL_REQUIRED',
    );
    expectNoPublish(
      await attempt({ inspection: inspectionProof({ receiptSha256: 'f'.repeat(64) }) }),
      'APPROVAL_REQUIRED',
    );
    // Delayed dispatch: authorization older than the 250 ms monotonic window.
    expectNoPublish(
      await attempt(
        {
          authorization: publishProof({
            checkedAtMs: Date.now() - 1000,
            checkedAtMonotonicMs: performance.now() - 1000,
          }),
        },
        [[publishRow()], [slotRow()], [{ live: 1 }]],
      ),
      'CATALOG_STALE',
    );
    // Revoked session between dispatch and effect refuses AUTHORITY_LOST.
    expectNoPublish(await attempt({}, [[publishRow()], [slotRow()], []]), 'AUTHORITY_LOST');
  });

  it('publishes only after the stopped pre-start identity proof and start-edge gate pass', async () => {
    // Happy path: pre-create boundary, stopped identity proof, fresh
    // re-authorization gate, start, post-exit identity proof, receipt.
    const db: DbDouble = {
      execute: jest
        .fn()
        .mockResolvedValueOnce([publishRow()])
        .mockResolvedValueOnce([slotRow()])
        .mockResolvedValueOnce([{ live: 1 }])
        .mockResolvedValueOnce([{ live: 1 }]),
      transaction: jest.fn(),
    };
    const fence: FenceDouble = { custody: jest.fn().mockResolvedValue(enrolledView()) };
    const docker = makeDocker();
    docker.readRestoreContainerLogs.mockResolvedValue(publishReceiptLine());
    const audit: AuditDouble = { record: jest.fn().mockResolvedValue(undefined) };
    const reauthorize = jest.fn().mockResolvedValue({
      ok: true,
      authorization: publishProof(),
    });
    const service = serviceFor({ boot: bootOn, config: makeConfig(), docker, db, fence, audit });
    const result = await service.runPublish(publishInput({ reauthorize }));
    expect(result.ok).toBe(true);
    if (result.ok && result.receipt.kind === 'publish') {
      expect(result.receipt.phase).toBe('SUCCEEDED');
      expect(result.receipt.entries).toBe(1);
    }
    expect(reauthorize).toHaveBeenCalledTimes(1);
    expect(docker.createRestoreContainer).toHaveBeenCalledTimes(1);
    expect(docker.startContainer).toHaveBeenCalledTimes(1);
    // Two identity inspections: stopped 'created' proof, then post-exit proof.
    expect(docker.inspectRestoreContainer).toHaveBeenCalledTimes(2);
    expect(docker.removeContainer).toHaveBeenCalledWith('container-id', true);
    expect(audit.record).toHaveBeenCalledTimes(1);

    // Start-edge gate refusal after create: the stopped container is removed
    // and never started (delayed create / revocation while create is open).
    const gatedDb: DbDouble = {
      execute: jest
        .fn()
        .mockResolvedValueOnce([publishRow()])
        .mockResolvedValueOnce([slotRow()])
        .mockResolvedValueOnce([{ live: 1 }]),
      transaction: jest.fn(),
    };
    const gatedDocker = makeDocker();
    const gatedAudit: AuditDouble = { record: jest.fn().mockResolvedValue(undefined) };
    const gatedService = serviceFor({
      boot: bootOn,
      config: makeConfig(),
      docker: gatedDocker,
      db: gatedDb,
      fence,
      audit: gatedAudit,
    });
    const refused = await gatedService.runPublish(
      publishInput({
        reauthorize: jest.fn().mockResolvedValue({ ok: false, refusal: 'AUTHORITY_LOST' }),
      }),
    );
    expect(refused).toEqual({ ok: false, refusal: 'AUTHORITY_LOST' });
    expect(gatedDocker.createRestoreContainer).toHaveBeenCalledTimes(1);
    expect(gatedDocker.startContainer).not.toHaveBeenCalled();
    expect(gatedDocker.removeContainer).toHaveBeenCalledWith('container-id', true);

    // Pre-start identity mismatch: a wrong env/label/mount/status on the
    // stopped container refuses before the gate and never starts it.
    const tamperDb: DbDouble = {
      execute: jest
        .fn()
        .mockResolvedValueOnce([publishRow()])
        .mockResolvedValueOnce([slotRow()])
        .mockResolvedValueOnce([{ live: 1 }]),
      transaction: jest.fn(),
    };
    const tamperDocker = makeDocker();
    tamperDocker.inspectRestoreContainer.mockResolvedValueOnce({
      id: 'container-id',
      image: HELPER_IMAGE,
      labels: {},
      env: {},
      mounts: [],
      running: false,
      status: 'created',
      startedAt: '',
      pid: 0,
      exitCode: 0,
    });
    const tamperService = serviceFor({
      boot: bootOn,
      config: makeConfig(),
      docker: tamperDocker,
      db: tamperDb,
      fence,
      audit: { record: jest.fn().mockResolvedValue(undefined) },
    });
    expect(await tamperService.runPublish(publishInput())).toEqual({
      ok: false,
      refusal: 'PRE_START_IDENTITY_MISMATCH',
    });
    expect(tamperDocker.startContainer).not.toHaveBeenCalled();
    expect(tamperDocker.removeContainer).toHaveBeenCalledWith('container-id', true);
  });

  it('accepts a verified repeat-intake receipt from the helper (no rewrite)', async () => {
    const db: DbDouble = {
      execute: jest.fn().mockResolvedValue([operationRow()]),
      transaction: jest.fn(),
    };
    const fence: FenceDouble = { custody: jest.fn().mockResolvedValue(enrolledView()) };
    const expectedRequest = makeRequest();
    const docker = makeDocker();
    docker.readRestoreContainerLogs.mockResolvedValue(
      receiptLine(expectedRequest)
        .replace('"store":"created"', '"store":"verified"')
        .replace('"journal":"written"', '"journal":"verified"'),
    );
    const audit: AuditDouble = { record: jest.fn().mockResolvedValue(undefined) };
    const service = serviceFor({ boot: bootOn, config: makeConfig(), docker, db, fence, audit });
    const result = await service.run({ operationId: OPERATION_ID, verb: 'intake' });
    expect(result.ok).toBe(true);
    if (result.ok && result.receipt.kind === 'intake') {
      expect(result.receipt.store).toBe('verified');
      expect(result.receipt.journal).toBe('verified');
      expect(result.receipt.sha256).toBe(SHA);
      expect(result.receipt.bytes).toBe(BYTES);
    }
    expect(audit.record).toHaveBeenCalledTimes(1);
  });

  it('refuses the publish verb on the base run boundary before any DB or helper work', async () => {
    const db: DbDouble = { execute: jest.fn(), transaction: jest.fn() };
    const fence: FenceDouble = { custody: jest.fn().mockResolvedValue(enrolledView()) };
    const docker = makeDocker();
    const audit: AuditDouble = { record: jest.fn().mockResolvedValue(undefined) };
    const service = serviceFor({ boot: bootOn, config: makeConfig(), docker, db, fence, audit });
    // SAFETY: the runtime guard test intentionally passes the publish verb
    // where the base run() boundary types only intake/verify/journal.
    const legacy = { operationId: OPERATION_ID, verb: 'publish' } as never;
    expect(await service.run(legacy)).toEqual({ ok: false, refusal: 'INVALID_REQUEST' });
    expect(db.execute).not.toHaveBeenCalled();
    expect(fence.custody).not.toHaveBeenCalled();
    expect(docker.createRestoreContainer).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('publishes a quarantine-only disable reduction without inspection and proves the stopped target', async () => {
    const db: DbDouble = {
      execute: jest
        .fn()
        .mockResolvedValueOnce([publishRow({ action: 'disable', releaseId: null })])
        .mockResolvedValueOnce([slotRow({ slotState: 'enabled' })])
        .mockResolvedValueOnce([{ live: 1 }])
        .mockResolvedValueOnce([{ live: 1 }]),
      transaction: jest.fn(),
    };
    const fence: FenceDouble = { custody: jest.fn().mockResolvedValue(enrolledView()) };
    const docker = makeDocker();
    docker.readRestoreContainerLogs.mockResolvedValue(publishReceiptLine(false, 0));
    const audit: AuditDouble = { record: jest.fn().mockResolvedValue(undefined) };
    const service = serviceFor({ boot: bootOn, config: makeConfig(), docker, db, fence, audit });
    const result = await service.runPublish(
      publishInput({ inspection: null, inspectionReceipt: null }),
    );
    expect(result.ok).toBe(true);
    expect(docker.createRestoreContainer).toHaveBeenCalledTimes(1);
    expect(docker.inspectContainerRunEvidence).toHaveBeenCalledTimes(2);
    expect(docker.inspectContainerRunEvidence).toHaveBeenCalledWith(CONTAINER_ID);
    // SAFETY: the runner's only createRestoreContainer call passes a spec
    // whose Env map records the publish request env.
    const spec = docker.createRestoreContainer.mock.calls[0]?.[0] as {
      env: Readonly<Record<string, string>>;
    };
    expect(spec.env.FS_CUSTODY_ACTION).toBe('disable');
    expect(spec.env.FS_CUSTODY_SHA256).toBe(SHA);
    expect(spec.env.FS_CUSTODY_BYTES).toBe(String(BYTES));
    expect(spec.env.FS_CUSTODY_PREVIOUS_SHA256).toBe(SHA);
    expect(spec.env.FS_CUSTODY_PREVIOUS_BYTES).toBe(String(BYTES));
    expect(spec.env.FS_CUSTODY_EXPECTED_LIVE).toBe('');
  });

  it('orients exact-set sibling leaves from recorded rows into the publish env', async () => {
    const otherPackage = '99999999-9999-4999-8999-999999999999';
    const otherSha = 'b'.repeat(64);
    const db: DbDouble = {
      execute: jest
        .fn()
        .mockResolvedValueOnce([publishRow({ action: 'disable', releaseId: null })])
        .mockResolvedValueOnce([
          slotRow({
            slotState: 'enabled',
            enabledSiblings: [`${otherPackage}:${otherSha}:2048`],
          }),
        ])
        .mockResolvedValueOnce([{ live: 1 }])
        .mockResolvedValueOnce([{ live: 1 }]),
      transaction: jest.fn(),
    };
    const fence: FenceDouble = { custody: jest.fn().mockResolvedValue(enrolledView()) };
    const docker = makeDocker();
    docker.readRestoreContainerLogs.mockResolvedValue(publishReceiptLine(false, 1));
    const audit: AuditDouble = { record: jest.fn().mockResolvedValue(undefined) };
    const service = serviceFor({ boot: bootOn, config: makeConfig(), docker, db, fence, audit });
    const result = await service.runPublish(
      publishInput({ inspection: null, inspectionReceipt: null }),
    );
    expect(result.ok).toBe(true);
    // SAFETY: the runner's only createRestoreContainer call passes a spec whose
    // Env map records the publish request env.
    const spec = docker.createRestoreContainer.mock.calls[0]?.[0] as {
      env: Readonly<Record<string, string>>;
    };
    expect(spec.env.FS_CUSTODY_EXPECTED_LIVE).toBe(`mp-${otherPackage}.jar:${otherSha}:2048`);
  });

  it('refuses publish for every action when the stopped-target Docker proof fails', async () => {
    const attempt = async (action: string, evidence: Record<string, unknown> | null) => {
      const slotOverrides: Record<string, unknown> =
        action === 'install'
          ? { slotReleaseId: null, slotState: null, slotDigest: null, slotSizeBytes: null }
          : action === 'disable' || action === 'remove'
            ? { slotState: 'enabled' }
            : action === 'rollback'
              ? {
                  slotState: 'disabled',
                  predecessorReleaseId: RELEASE_ID,
                  predecessorEnabled: true,
                }
              : {};
      const db: DbDouble = {
        execute: jest
          .fn()
          .mockResolvedValueOnce([
            publishRow({
              action,
              releaseId:
                action === 'install' || action === 'update' || action === 'rollback'
                  ? RELEASE_ID
                  : null,
            }),
          ])
          .mockResolvedValueOnce([slotRow(slotOverrides)]),
        transaction: jest.fn(),
      };
      const fence: FenceDouble = { custody: jest.fn().mockResolvedValue(enrolledView()) };
      const docker = makeDocker();
      if (evidence === null) {
        docker.inspectContainerRunEvidence.mockRejectedValue(new Error('daemon down'));
      } else {
        docker.inspectContainerRunEvidence.mockResolvedValue({
          id: CONTAINER_ID,
          managedLabel: 'true',
          serverIdLabel: SERVER_ID,
          status: 'exited',
          running: false,
          paused: false,
          restarting: false,
          dead: false,
          pid: 0,
          restartPolicyName: 'no',
          startedAt: '2026-01-01T00:00:00.000000000Z',
          finishedAt: '2026-01-01T00:01:00.000000000Z',
          ...evidence,
        });
      }
      const audit: AuditDouble = { record: jest.fn().mockResolvedValue(undefined) };
      const service = serviceFor({ boot: bootOn, config: makeConfig(), docker, db, fence, audit });
      const quarantine = action === 'disable' || action === 'remove';
      const result = await service.runPublish(
        publishInput(quarantine ? { inspection: null, inspectionReceipt: null } : {}),
      );
      return { result, docker, audit };
    };
    for (const action of ['install', 'update', 'enable', 'disable', 'remove', 'rollback']) {
      const running = await attempt(action, { running: true, status: 'running', pid: 99 });
      expect(running.result).toEqual({ ok: false, refusal: 'TARGET_BUSY' });
      expect(running.docker.createRestoreContainer).not.toHaveBeenCalled();
      expect(running.docker.startContainer).not.toHaveBeenCalled();
      expect(running.audit.record).not.toHaveBeenCalled();
    }
    const policy = await attempt('enable', { restartPolicyName: 'unless-stopped' });
    expect(policy.result).toEqual({ ok: false, refusal: 'TARGET_BUSY' });
    const labels = await attempt('enable', { serverIdLabel: 'other' });
    expect(labels.result).toEqual({ ok: false, refusal: 'HOST_CUSTODY' });
    const unavailable = await attempt('enable', null);
    expect(unavailable.result).toEqual({ ok: false, refusal: 'HELPER_UNAVAILABLE' });
  });

  it('re-validates the inspection proof against the strict receipt inside runPublish', async () => {
    const baseReceipt = inspectorReceipt();
    const tampered = {
      ...baseReceipt,
      descriptor: { ...baseReceipt.descriptor, loaderIds: ['OtherPlugin'] },
    };
    const cases: {
      readonly overrides: Parameters<typeof publishInput>[0];
      readonly refusal: string;
    }[] = [
      {
        overrides: { inspectionReceipt: tampered },
        refusal: 'APPROVAL_REQUIRED',
      },
      {
        overrides: {
          inspectionReceipt: { ...baseReceipt, slotBytes: BYTES + 1 },
        },
        refusal: 'APPROVAL_REQUIRED',
      },
      {
        overrides: { inspection: null },
        refusal: 'APPROVAL_REQUIRED',
      },
    ];
    for (const entry of cases) {
      const db: DbDouble = {
        execute: jest.fn().mockResolvedValueOnce([publishRow()]).mockResolvedValueOnce([slotRow()]),
        transaction: jest.fn(),
      };
      const fence: FenceDouble = { custody: jest.fn().mockResolvedValue(enrolledView()) };
      const docker = makeDocker();
      const audit: AuditDouble = { record: jest.fn().mockResolvedValue(undefined) };
      const service = serviceFor({ boot: bootOn, config: makeConfig(), docker, db, fence, audit });
      expect(await service.runPublish(publishInput(entry.overrides))).toEqual({
        ok: false,
        refusal: entry.refusal,
      });
      expect(docker.createRestoreContainer).not.toHaveBeenCalled();
      expect(docker.inspectContainerRunEvidence).not.toHaveBeenCalled();
    }
  });
});
