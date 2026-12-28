/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ServiceUnavailableException } from '@nestjs/common';
import type { ExtensionsBootSnapshot } from './extensions.config';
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
};
type DbDouble = { execute: jest.Mock; transaction: jest.Mock };
type FenceDouble = { custody: jest.Mock };
type AuditDouble = { record: jest.Mock };

const makeConfig = (overrides: Readonly<Record<string, string | undefined>> = {}): ConfigDouble => {
  const defaults = {
    EXTENSIONS_INSPECTOR_IMAGE: HELPER_IMAGE,
    SERVER_EXTENSIONS_STATE_DIR: STATE_ROOT,
    SERVER_EXTENSIONS_INBOX_DIR: INBOX_ROOT,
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

const publishRow = (overrides: Record<string, unknown> = {}) => ({
  ...operationRow(),
  state: 'RUNNING',
  actorId: 'actor-1',
  refreshRowId: REFRESH_ROW_ID,
  attempts: 2,
  incarnation: 'a'.repeat(64),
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
  catalogSha256: 'c'.repeat(64),
  inventoryRevision: 'e'.repeat(64),
  refreshRowId: REFRESH_ROW_ID,
  checkedAtMs: Date.now(),
  ...overrides,
});

const publishInput = (
  overrides: {
    readonly authorization?: ExtensionEffectAuthorization;
    readonly inspection?: {
      readonly operationId: string;
      readonly serverId: string;
      readonly slotSha256: string;
      readonly slotBytes: number;
    };
  } = {},
) => ({
  operationId: OPERATION_ID,
  action: 'enable' as const,
  targetEnabled: true,
  releaseId: RELEASE_ID,
  sha256: SHA,
  bytes: BYTES,
  previous: null,
  liveRoot: '/srv/minepanel/extensions-v1/loader',
  liveDevice: '1',
  liveInode: '3',
  authorization: publishProof(),
  inspection: { operationId: OPERATION_ID, serverId: SERVER_ID, slotSha256: SHA, slotBytes: BYTES },
  ...overrides,
});

const makeDocker = (request?: ExtensionCustodyRequest): DockerDouble => {
  const docker: DockerDouble = {
    createRestoreContainer: jest.fn().mockResolvedValue('container-id'),
    startContainer: jest.fn().mockResolvedValue(undefined),
    waitRestoreContainer: jest.fn().mockResolvedValue({ exitCode: 0 }),
    inspectRestoreContainer: jest.fn().mockResolvedValue({
      id: 'container-id',
      image: HELPER_IMAGE,
      labels: {},
      mounts: [],
      running: false,
      status: 'exited',
      startedAt: '2026-01-01T00:00:00.000000000Z',
      pid: 0,
      exitCode: 0,
    }),
    readRestoreContainerLogs: jest.fn().mockResolvedValue(''),
    removeContainer: jest.fn().mockResolvedValue(undefined),
  };
  if (request !== undefined) {
    docker.inspectRestoreContainer.mockResolvedValue({
      id: 'container-id',
      image: HELPER_IMAGE,
      labels: { ...extensionCustodyLabels(request) },
      mounts: extensionCustodyBinds(request).map((bind) => {
        const first = bind.indexOf(':');
        const last = bind.lastIndexOf(':');
        return {
          source: bind.slice(0, first),
          destination: bind.slice(first + 1, last),
          rw: bind.slice(last + 1) === 'rw',
        };
      }),
      running: false,
      status: 'exited',
      startedAt: '2026-01-01T00:00:00.000000000Z',
      pid: 0,
      exitCode: 0,
    });
  }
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

  it('proves helper container identity from image, labels and exact mounts', () => {
    const request = makeRequest();
    const labels = extensionCustodyLabels(request);
    const binds = extensionCustodyBinds(request);
    const base = {
      id: 'container-id',
      image: HELPER_IMAGE,
      labels: { ...labels },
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
    expect(verifyExtensionCustodyInspect(base, { image: HELPER_IMAGE, labels, binds })).toBe(true);
    expect(
      verifyExtensionCustodyInspect(
        { ...base, running: true },
        { image: HELPER_IMAGE, labels, binds },
      ),
    ).toBe(false);
    expect(
      verifyExtensionCustodyInspect(
        { ...base, image: INSTRUMENTED_IMAGE },
        { image: HELPER_IMAGE, labels, binds },
      ),
    ).toBe(false);
    expect(
      verifyExtensionCustodyInspect(
        { ...base, labels: { ...labels, 'minepanel.ops': 'extensions:other' } },
        { image: HELPER_IMAGE, labels, binds },
      ),
    ).toBe(false);
    expect(
      verifyExtensionCustodyInspect(
        {
          ...base,
          mounts: [...base.mounts, { source: '/etc', destination: '/extra', rw: false }],
        },
        { image: HELPER_IMAGE, labels, binds },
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
        { image: HELPER_IMAGE, labels, binds },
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
        { image: HELPER_IMAGE, labels, binds },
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
    const docker = makeDocker(expectedRequest);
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
    const docker = makeDocker(expectedRequest);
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
    const docker = makeDocker(expectedRequest);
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
      refusal: 'CONTAINER_IDENTITY_MISMATCH',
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
    const docker = makeDocker(expectedRequest);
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
    db.execute.mockResolvedValue([publishRow()]);
    const publish = await service.runPublish(publishInput());
    expect(publish).toEqual({ ok: false, refusal: 'CATALOG_STALE' });
    expect(docker.createRestoreContainer).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledTimes(1);
  });

  it('refuses the publish boundary without a fresh authorization, live session, attempt or inspection proof', async () => {
    const db: DbDouble = { execute: jest.fn(), transaction: jest.fn() };
    const fence: FenceDouble = { custody: jest.fn().mockResolvedValue(enrolledView()) };
    const docker = makeDocker();
    const audit: AuditDouble = { record: jest.fn().mockResolvedValue(undefined) };
    const service = serviceFor({ boot: bootOn, config: makeConfig(), docker, db, fence, audit });

    // Delayed dispatch: authorization older than 250 ms refuses CATALOG_STALE.
    db.execute.mockResolvedValueOnce([publishRow()]).mockResolvedValueOnce([{ live: 1 }]);
    expect(
      await service.runPublish(
        publishInput({ authorization: publishProof({ checkedAtMs: Date.now() - 1000 }) }),
      ),
    ).toEqual({ ok: false, refusal: 'CATALOG_STALE' });
    expect(docker.createRestoreContainer).not.toHaveBeenCalled();

    // Revoked session between dispatch and effect refuses AUTHORITY_LOST.
    db.execute.mockResolvedValueOnce([publishRow()]).mockResolvedValueOnce([]);
    expect(await service.runPublish(publishInput())).toEqual({
      ok: false,
      refusal: 'AUTHORITY_LOST',
    });
    expect(docker.createRestoreContainer).not.toHaveBeenCalled();

    // Attempt/incarnation mismatch refuses OPERATION_STALE before any read.
    db.execute.mockResolvedValueOnce([publishRow()]);
    expect(
      await service.runPublish(
        publishInput({ authorization: publishProof({ incarnation: 'b'.repeat(64) }) }),
      ),
    ).toEqual({ ok: false, refusal: 'OPERATION_STALE' });

    // An inspection proof for other bytes cannot publish.
    db.execute.mockResolvedValueOnce([publishRow()]);
    expect(
      await service.runPublish(
        publishInput({
          inspection: {
            operationId: OPERATION_ID,
            serverId: SERVER_ID,
            slotSha256: 'd'.repeat(64),
            slotBytes: BYTES,
          },
        }),
      ),
    ).toEqual({ ok: false, refusal: 'APPROVAL_REQUIRED' });
    expect(docker.createRestoreContainer).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('accepts a verified repeat-intake receipt from the helper (no rewrite)', async () => {
    const db: DbDouble = {
      execute: jest.fn().mockResolvedValue([operationRow()]),
      transaction: jest.fn(),
    };
    const fence: FenceDouble = { custody: jest.fn().mockResolvedValue(enrolledView()) };
    const expectedRequest = makeRequest();
    const docker = makeDocker(expectedRequest);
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
});
