/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-known-value-widening, anti-slop/require-safety-comment-for-type-assertion */
import crypto from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
  ContainerRunEvidence,
  RestoreContainerInspect,
  RestoreContainerSpec,
} from 'src/docker/docker.service';
import {
  buildExtensionD8Receipt,
  canonicalExtensionD8Receipt,
  type D8BackupEvidence,
  type D8ContainerEvidence,
  evaluateD8BackupEvidence,
  extensionD8ReceiptSha256,
  parseExtensionD8Receipt,
} from './extensions.d8';
import type { ExtensionContainerReadinessInspect } from './extensions.readiness';
import type { ExtensionHostRecord } from './extensions-control';
import { ExtensionsD8Service } from './extensions-d8.service';
import {
  EXTENSIONS_D8_VERIFY_POLICY,
  type ExtensionD8VerifyRequest,
  extensionD8PairDirHost,
  extensionD8VerifyEnv,
  extensionD8VerifyLabels,
  extensionD8VerifyPairBind,
  isValidExtensionD8VerifyRequest,
  parseExtensionD8VerifyReceipt,
} from './extensions-d8verify';

const SERVER_ID = '11111111-1111-4111-8111-111111111111';
const SECOND_SERVER_ID = '11111111-1111-4111-8111-111111111112';
const ENROLLMENT_ID = '44444444-4444-4444-8444-444444444444';
const OPERATION_ID = '55555555-5555-4555-8555-555555555555';
const PACKAGE_ID = '33333333-3333-4333-8333-333333333333';
const RELEASE_ID = '66666666-6666-4666-8666-666666666666';
const NEW_RELEASE_ID = '77777777-7777-4777-8777-777777777777';
const BACKUP_ID = '88888888-8888-4888-8888-888888888888';
const CONTAINER_ID = 'a'.repeat(64);
const INSTALLATION_ID = 'gate-b-installation';
const HELPER_IMAGE = `ghcr.io/minepanelproject/minepanel-fs-helper@sha256:${'b'.repeat(64)}`;
const BACKUP_ROOT = '/srv/minepanel/backups';
const STATE_ROOT = '/srv/minepanel/extensions-v1/state';
const JAR_SHA = crypto.createHash('sha256').update('d8-fixture-jar').digest('hex');
const ARCHIVE_SHA = 'c'.repeat(64);
const MANIFEST_SHA = 'd'.repeat(64);
const SET_REVISION = 'e'.repeat(64);
const PROFILE = {
  provider: 'paper' as const,
  minecraftVersion: '1.21.1',
  loaderVersion: 'paper-133',
  jvmVersion: 'jdk-25.0.4+7',
  image:
    'itzg/minecraft-server:2026.8.2@sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4',
  platform: 'linux/arm64',
};

const iso = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString();

const hostRecord = (overrides: Partial<ExtensionHostRecord> = {}): ExtensionHostRecord => ({
  version: 1,
  installationId: INSTALLATION_ID,
  serverId: SERVER_ID,
  enrollmentId: ENROLLMENT_ID,
  state: 'active',
  recoveryHold: false,
  bindingGeneration: 'gen-1',
  attestedAt: iso(-3_600_000),
  profile: PROFILE,
  containerId: CONTAINER_ID,
  dataBind: { device: '1', inode: '2' },
  loaderBind: { device: '1', inode: '3' },
  ...overrides,
});

const slotRow = (overrides: Record<string, unknown> = {}) => ({
  releaseId: RELEASE_ID,
  digest: JAR_SHA,
  sizeBytes: '1024',
  state: 'disabled',
  predecessorReleaseId: null,
  predecessorEnabled: null,
  predecessorBackupId: null,
  predecessorReceiptSha256: null,
  predecessorReceipt: null,
  protectedUntilBoot: false,
  ...overrides,
});

const setRow = (overrides: Record<string, unknown> = {}) => ({
  revision: SET_REVISION,
  verifiedBootGeneration: null,
  ...overrides,
});

const backupRow = (overrides: Record<string, unknown> = {}) => ({
  id: BACKUP_ID,
  serverId: SERVER_ID,
  status: 'SUCCEEDED',
  containerIdAtClaim: CONTAINER_ID,
  minecraftVersionAtClaim: '1.21.1',
  createdAt: iso(-50_000),
  startedAt: iso(-45_000),
  finishedAt: iso(-35_000),
  archiveBytes: '2048',
  sourceBytes: '4096',
  largestFileBytes: '1024',
  entryCount: 3,
  archiveSha256: ARCHIVE_SHA,
  manifestSha256: MANIFEST_SHA,
  ...overrides,
});

const runEvidence = (overrides: Partial<ContainerRunEvidence> = {}): ContainerRunEvidence => ({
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
  startedAt: iso(-120_000),
  finishedAt: iso(-90_000),
  ...overrides,
});

const configFor = () => {
  const runtime: Record<string, string> = {
    FS_BACKUP_PATH_HOST: BACKUP_ROOT,
    SERVER_EXTENSIONS_STATE_DIR: STATE_ROOT,
    EXTENSIONS_INSPECTOR_IMAGE: HELPER_IMAGE,
  };
  return new ConfigService(runtime);
};

interface DockerOptions {
  readonly run?: ContainerRunEvidence;
  readonly pairRefusal?: string;
  readonly pairExit?: number;
  readonly custodyRefusal?: string;
  readonly custodyExit?: number;
  readonly waitTimeout?: boolean;
  readonly badInspectorImage?: boolean;
}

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

const buildDocker = (options: DockerOptions = {}) => {
  const specs = new Map<string, RestoreContainerSpec>();
  let counter = 0;
  const createRestoreContainer = jest.fn(async (spec: RestoreContainerSpec) => {
    counter += 1;
    const id = `helper-${counter}`;
    specs.set(id, spec);
    return id;
  });
  const startContainer = jest.fn(async () => undefined);
  const waitRestoreContainer = jest.fn(async (id: string) => {
    if (options.waitTimeout === true) throw new ServiceUnavailableException('timeout');
    const spec = specs.get(id);
    const refusal = spec?.cmd[0] === 'verify-pair' ? options.pairRefusal : options.custodyRefusal;
    const exit =
      spec?.cmd[0] === 'verify-pair'
        ? (options.pairExit ?? (options.pairRefusal !== undefined ? 1 : 0))
        : (options.custodyExit ?? (options.custodyRefusal !== undefined ? 1 : 0));
    if (refusal !== undefined && exit === 0) return { exitCode: 1 };
    return { exitCode: exit };
  });
  const inspectRestoreContainer = jest.fn(async (id: string): Promise<RestoreContainerInspect> => {
    const spec = specs.get(id);
    if (spec === undefined) throw new Error('unknown helper');
    return {
      id,
      image: options.badInspectorImage === true ? `${HELPER_IMAGE}-other` : spec.image,
      labels: { ...spec.labels },
      env: { ...spec.env },
      mounts: mountsFor(spec.binds),
      running: false,
      status: 'exited',
      startedAt: '2026-01-01T00:00:00.000000000Z',
      pid: 0,
      exitCode: 0,
    };
  });
  const readRestoreContainerLogs = jest.fn(async (id: string) => {
    const spec = specs.get(id);
    if (spec === undefined) throw new Error('unknown helper');
    const env = spec.env;
    if (spec.cmd[0] === 'verify-pair') {
      if (options.pairRefusal !== undefined) {
        return JSON.stringify({ version: 1, status: 'REFUSED', reason: options.pairRefusal });
      }
      return JSON.stringify({
        version: 1,
        status: 'OK',
        policy: env.FS_VERIFY_POLICY,
        serverId: env.FS_VERIFY_SERVER_ID,
        backupId: env.FS_VERIFY_BACKUP_ID,
        enrollmentId: env.FS_VERIFY_ENROLLMENT_ID,
        operationId: env.FS_VERIFY_OPERATION_ID,
        archiveBytes: Number(env.FS_VERIFY_ARCHIVE_BYTES),
        sourceBytes: Number(env.FS_VERIFY_SOURCE_BYTES),
        largestFileBytes: Number(env.FS_VERIFY_LARGEST_FILE_BYTES),
        entries: Number(env.FS_VERIFY_ENTRIES),
        archiveDevice: '10',
        archiveInode: '11',
        manifestDevice: '10',
        manifestInode: '12',
      });
    }
    if (options.custodyRefusal !== undefined) {
      return JSON.stringify({ version: 1, status: 'REFUSED', reason: options.custodyRefusal });
    }
    return JSON.stringify({
      version: 1,
      status: 'OK',
      verb: 'verify',
      policy: env.FS_CUSTODY_POLICY,
      serverId: env.FS_CUSTODY_SERVER_ID,
      enrollmentId: env.FS_CUSTODY_ENROLLMENT_ID,
      operationId: env.FS_CUSTODY_OPERATION_ID,
      packageId: env.FS_CUSTODY_PACKAGE_ID,
      sha256: env.FS_CUSTODY_SHA256,
      bytes: Number(env.FS_CUSTODY_BYTES),
      inode: '21',
      device: '20',
      store: 'verified',
    });
  });
  const removeContainer = jest.fn(async () => undefined);
  const inspectContainerRunEvidence = jest.fn(async () => options.run ?? runEvidence());
  return {
    docker: {
      createRestoreContainer,
      startContainer,
      waitRestoreContainer,
      inspectRestoreContainer,
      readRestoreContainerLogs,
      removeContainer,
      inspectContainerRunEvidence,
    },
    spies: {
      createRestoreContainer,
      inspectContainerRunEvidence,
      removeContainer,
      waitRestoreContainer,
      readRestoreContainerLogs,
    },
  };
};

const buildService = (queue: unknown[], options: DockerOptions = {}) => {
  const execute = jest.fn(async () => (queue.length > 0 ? queue.shift() : []));
  const transaction = jest.fn(async (callback: (tx: { execute: jest.Mock }) => Promise<object>) =>
    callback({ execute }),
  );
  const auditRecord = jest.fn().mockResolvedValue(undefined);
  const eventEmit = jest.fn().mockResolvedValue(undefined);
  const docker = buildDocker(options);
  const service = new ExtensionsD8Service(
    { execute, transaction } as never,
    configFor(),
    {
      enabled: true,
      writesRequested: true,
      writesEnabled: true,
      controlDir: '/run/minepanel/extensions-v1',
      warnings: [],
    },
    docker.docker as never,
    { record: auditRecord } as never,
    { emit: eventEmit } as never,
  );
  return { service, execute, transaction, auditRecord, eventEmit, ...docker };
};

const verifyInput = (overrides: Record<string, unknown> = {}) => ({
  operationId: OPERATION_ID,
  serverId: SERVER_ID,
  enrollmentId: ENROLLMENT_ID,
  packageId: PACKAGE_ID,
  backupId: BACKUP_ID,
  action: 'update' as const,
  record: hostRecord(),
  approvedReleases: [
    {
      releaseId: RELEASE_ID,
      packageId: PACKAGE_ID,
      serverIds: [SERVER_ID],
      loaderIds: ['fixture-plugin'],
      profile: PROFILE,
      version: '1.0.0',
      bytes: 1024,
      sha256: JAR_SHA,
      requires: [],
      conflicts: [],
      provenance: 'operator-vetted',
      license: 'MIT',
    },
    {
      releaseId: NEW_RELEASE_ID,
      packageId: PACKAGE_ID,
      serverIds: [SERVER_ID],
      loaderIds: ['fixture-plugin'],
      profile: PROFILE,
      version: '1.1.0',
      bytes: 1024,
      sha256: 'f'.repeat(64),
      requires: [],
      conflicts: [],
      provenance: 'operator-vetted',
      license: 'MIT',
    },
  ],
  ...overrides,
});

const baseQueue = (
  slot: unknown = slotRow(),
  backup: unknown = backupRow(),
  set: unknown = setRow(),
) => [
  slot === null ? [] : [slot],
  set === null ? [] : [set],
  backup === null ? [] : [backup],
  [{ now: new Date() }],
];

describe('Gate B D-8 evidence and receipt pure contracts', () => {
  it('evaluates the stopped-proof receipt and refuses later run, wrong binding, never-run, clock and age', () => {
    const container: D8ContainerEvidence = {
      containerId: CONTAINER_ID,
      expectedContainerId: CONTAINER_ID,
      managedLabel: 'true',
      serverIdLabel: SERVER_ID,
      expectedServerId: SERVER_ID,
      running: false,
      paused: false,
      restarting: false,
      dead: false,
      status: 'exited',
      pid: 0,
      restartPolicyName: 'no',
      startedAt: '2026-12-27T10:00:00.000Z',
      finishedAt: '2026-12-27T10:05:00.000Z',
    };
    const backup: D8BackupEvidence = {
      backupId: BACKUP_ID,
      serverId: SERVER_ID,
      expectedServerId: SERVER_ID,
      status: 'SUCCEEDED',
      containerIdAtClaim: CONTAINER_ID,
      startedAt: '2026-12-27T10:06:00.000Z',
      finishedAt: '2026-12-27T10:07:00.000Z',
      dispatchAt: '2026-12-27T09:30:00.000Z',
      bindingAttestedAt: '2026-12-27T09:00:00.000Z',
      dbNow: '2026-12-27T12:00:00.000Z',
      clockContinuityKnown: true,
    };
    expect(evaluateD8BackupEvidence(container, backup)).toEqual({
      ok: true,
      receipt: {
        backupId: BACKUP_ID,
        containerId: CONTAINER_ID,
        startedAt: container.startedAt,
        finishedAt: container.finishedAt,
      },
    });
    // Later run with the same backup ID invalidates the old stopped proof.
    expect(
      evaluateD8BackupEvidence(
        {
          ...container,
          startedAt: '2026-12-27T10:06:00.000Z',
          finishedAt: '2026-12-27T10:06:02.000Z',
        },
        backup,
      ),
    ).toEqual({ ok: false, reason: 'BACKUP_REQUIRED' });
    // Wrong container / claim binding.
    expect(evaluateD8BackupEvidence({ ...container, containerId: 'b'.repeat(64) }, backup)).toEqual(
      {
        ok: false,
        reason: 'TARGET_MISMATCH',
      },
    );
    expect(
      evaluateD8BackupEvidence(container, { ...backup, containerIdAtClaim: 'b'.repeat(64) }),
    ).toEqual({ ok: false, reason: 'BACKUP_REQUIRED' });
    // Never-run container sentinel and invalid order.
    expect(
      evaluateD8BackupEvidence(
        { ...container, startedAt: '0001-01-01T00:00:00Z', finishedAt: '0001-01-01T00:00:00Z' },
        backup,
      ),
    ).toEqual({ ok: false, reason: 'RUN_INVALID' });
    expect(
      evaluateD8BackupEvidence(
        {
          ...container,
          startedAt: '2026-12-27T10:06:00.000Z',
          finishedAt: '2026-12-27T10:06:00.000Z',
        },
        backup,
      ),
    ).toEqual({ ok: false, reason: 'RUN_INVALID' });
    // Clock continuity unknown refuses.
    expect(evaluateD8BackupEvidence(container, { ...backup, clockContinuityKnown: false })).toEqual(
      {
        ok: false,
        reason: 'CLOCK_UNTRUSTED',
      },
    );
    // Backup started less than 5 s after the run finished, or older than 24 h.
    expect(
      evaluateD8BackupEvidence(container, { ...backup, startedAt: '2026-12-27T10:05:04.000Z' }),
    ).toEqual({ ok: false, reason: 'BACKUP_REQUIRED' });
    expect(
      evaluateD8BackupEvidence(container, {
        ...backup,
        dispatchAt: '2026-12-29T00:00:00.000Z',
        dbNow: '2026-12-29T00:00:00.000Z',
      }),
    ).toEqual({ ok: false, reason: 'BACKUP_REQUIRED' });
    // Backup finished after DB now or after backup started.
    expect(
      evaluateD8BackupEvidence(container, { ...backup, dbNow: '2026-12-27T10:06:30.000Z' }),
    ).toEqual({ ok: false, reason: 'BACKUP_REQUIRED' });
  });

  it('builds a strict bounded receipt and rejects unknown, missing, oversize or mistyped fields', () => {
    const fields = {
      serverId: SERVER_ID,
      enrollmentId: ENROLLMENT_ID,
      operationId: OPERATION_ID,
      backupId: BACKUP_ID,
      packageId: PACKAGE_ID,
      releaseId: RELEASE_ID,
      jarSha256: JAR_SHA,
      jarBytes: 1024,
      minecraftVersion: '1.21.1',
      bindingGeneration: 'gen-1',
      containerId: CONTAINER_ID,
      startedAt: '2026-12-27T10:00:00.000Z',
      finishedAt: '2026-12-27T10:05:00.000Z',
      archiveSha256: ARCHIVE_SHA,
      manifestSha256: MANIFEST_SHA,
      archiveBytes: 2048,
      sourceBytes: 4096,
      largestFileBytes: 1024,
      entries: 3,
      archiveDevice: '10',
      archiveInode: '11',
      manifestDevice: '10',
      manifestInode: '12',
      predecessorReceiptSha256: null,
      verifiedAt: '2026-12-27T12:00:00.000Z',
    };
    const receipt = buildExtensionD8Receipt(fields);
    expect(receipt).not.toBeNull();
    if (receipt === null) throw new Error('receipt');
    expect(parseExtensionD8Receipt(receipt)).toEqual(receipt);
    const sha = extensionD8ReceiptSha256(receipt);
    expect(sha).toMatch(/^[0-9a-f]{64}$/u);
    expect(canonicalExtensionD8Receipt(receipt).length).toBeGreaterThan(0);
    expect(parseExtensionD8Receipt({ ...receipt, extra: true })).toBeNull();
    expect(parseExtensionD8Receipt({ ...receipt, jarBytes: 0 })).toBeNull();
    expect(parseExtensionD8Receipt({ ...receipt, operationId: 'NOT-UUID' })).toBeNull();
    expect(parseExtensionD8Receipt({ ...receipt, startedAt: receipt.finishedAt })).toBeNull();
    expect(parseExtensionD8Receipt({ ...receipt, archiveInode: 'x' })).toBeNull();
    expect(parseExtensionD8Receipt({ ...receipt, predecessorReceiptSha256: 'short' })).toBeNull();
    const { entries: _entries, ...missing } = receipt;
    expect(parseExtensionD8Receipt(missing)).toBeNull();
    expect(buildExtensionD8Receipt({ ...fields, verifiedAt: '' })).toBeNull();
  });

  it('validates the narrow verify-pair helper contract and strict receipt binding', () => {
    const pairDirHost = extensionD8PairDirHost({
      backupRoot: BACKUP_ROOT,
      serverId: SERVER_ID,
      backupId: BACKUP_ID,
    });
    expect(pairDirHost).toBe(`${BACKUP_ROOT}/v1/${SERVER_ID}/${BACKUP_ID}`);
    const request: ExtensionD8VerifyRequest = {
      serverId: SERVER_ID,
      backupId: BACKUP_ID,
      enrollmentId: ENROLLMENT_ID,
      operationId: OPERATION_ID,
      minecraftVersion: '1.21.1',
      archiveBytes: 2048,
      sourceBytes: 4096,
      largestFileBytes: 1024,
      entries: 3,
      archiveSha256: ARCHIVE_SHA,
      manifestSha256: MANIFEST_SHA,
      pairDirHost: pairDirHost ?? '',
    };
    expect(isValidExtensionD8VerifyRequest(request)).toBe(true);
    expect(
      isValidExtensionD8VerifyRequest({
        ...request,
        pairDirHost: `${BACKUP_ROOT}/v1/${SECOND_SERVER_ID}/${BACKUP_ID}`,
      }),
    ).toBe(false);
    expect(isValidExtensionD8VerifyRequest({ ...request, entries: 0 })).toBe(false);
    expect(extensionD8VerifyPairBind(request.pairDirHost)).toBe(`${pairDirHost}:/pair:ro`);
    const env = extensionD8VerifyEnv(request);
    expect(env.FS_VERIFY_POLICY).toBe(EXTENSIONS_D8_VERIFY_POLICY);
    expect(env.FS_VERIFY_PAIR_DIR).toBe('/pair');
    expect(env.FS_VERIFY_DEADLINE_SECONDS).toBe('120');
    expect(Object.keys(env)).not.toContain('FS_HELPER_SECRET_FILE');
    const labels = extensionD8VerifyLabels(request);
    expect(labels['minepanel.extension-verb']).toBe('verify-pair');
    const line = JSON.stringify({
      version: 1,
      status: 'OK',
      policy: EXTENSIONS_D8_VERIFY_POLICY,
      serverId: SERVER_ID,
      backupId: BACKUP_ID,
      enrollmentId: ENROLLMENT_ID,
      operationId: OPERATION_ID,
      archiveBytes: 2048,
      sourceBytes: 4096,
      largestFileBytes: 1024,
      entries: 3,
      archiveDevice: '10',
      archiveInode: '11',
      manifestDevice: '10',
      manifestInode: '12',
    });
    expect(parseExtensionD8VerifyReceipt(line, request)).toMatchObject({ kind: 'ok' });
    expect(
      parseExtensionD8VerifyReceipt(line, { ...request, operationId: crypto.randomUUID() }),
    ).toEqual({ kind: 'invalid' });
    const parsed = parseExtensionD8VerifyReceipt(
      JSON.stringify({ version: 1, status: 'REFUSED', reason: 'PAIR_CHANGED' }),
      request,
    );
    expect(parsed).toEqual({ kind: 'refused', reason: 'PAIR_CHANGED' });
    expect(parseExtensionD8VerifyReceipt('{"version":1,"status":"OK"}', request)).toEqual({
      kind: 'invalid',
    });
  });
});

describe('Gate B D-8 verification service (unit)', () => {
  it('verifies update evidence through pair and checkpoint helpers and binds the receipt', async () => {
    const harness = buildService(baseQueue());
    const result = await harness.service.verifyTransitionBackup(verifyInput());
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`refused: ${result.refusal}`);
    expect(result.receipt).toMatchObject({
      version: 1,
      serverId: SERVER_ID,
      enrollmentId: ENROLLMENT_ID,
      operationId: OPERATION_ID,
      backupId: BACKUP_ID,
      packageId: PACKAGE_ID,
      releaseId: RELEASE_ID,
      jarSha256: JAR_SHA,
      jarBytes: 1024,
      bindingGeneration: 'gen-1',
      containerId: CONTAINER_ID,
      archiveSha256: ARCHIVE_SHA,
      manifestSha256: MANIFEST_SHA,
      archiveDevice: '10',
      archiveInode: '11',
      manifestDevice: '10',
      manifestInode: '12',
      predecessorReceiptSha256: null,
    });
    expect(result.receiptSha256).toBe(extensionD8ReceiptSha256(result.receipt));
    expect(result.binding).toMatchObject({
      operationId: OPERATION_ID,
      backupId: BACKUP_ID,
      checkpointReleaseId: RELEASE_ID,
      checkpointDigest: JAR_SHA,
      checkpointBytes: 1024,
    });
    expect(harness.spies.createRestoreContainer).toHaveBeenCalledTimes(2);
    // SAFETY: the first createRestoreContainer call is the narrow verify-pair
    // helper spec captured by the Docker double.
    const pairSpec = harness.spies.createRestoreContainer.mock
      .calls[0]?.[0] as RestoreContainerSpec;
    expect(pairSpec.cmd).toEqual(['verify-pair']);
    expect(pairSpec.binds).toEqual([`${BACKUP_ROOT}/v1/${SERVER_ID}/${BACKUP_ID}:/pair:ro`]);
    expect(pairSpec.env.FS_VERIFY_SERVER_ID).toBe(SERVER_ID);
    expect(pairSpec.env.FS_VERIFY_OPERATION_ID).toBe(OPERATION_ID);
    expect(pairSpec.env.FS_VERIFY_ARCHIVE_SHA256).toBe(ARCHIVE_SHA);
    expect(pairSpec.env.FS_VERIFY_PAIR_DIR).toBe('/pair');
    expect(pairSpec.labels['minepanel.extension-policy']).toBe(EXTENSIONS_D8_VERIFY_POLICY);
    // SAFETY: the second createRestoreContainer call is the custody verify
    // helper spec for the exact predecessor checkpoint leaf.
    const checkpointSpec = harness.spies.createRestoreContainer.mock
      .calls[1]?.[0] as RestoreContainerSpec;
    expect(checkpointSpec.cmd).toEqual(['custody', 'verify']);
    expect(checkpointSpec.binds).toEqual([`${STATE_ROOT}:/state:rw`]);
    expect(checkpointSpec.env.FS_CUSTODY_SHA256).toBe(JAR_SHA);
    expect(checkpointSpec.env.FS_CUSTODY_BYTES).toBe('1024');
    expect(checkpointSpec.env.FS_CUSTODY_RELEASE_ID).toBe(RELEASE_ID);
    expect(harness.spies.removeContainer).toHaveBeenCalledTimes(2);
    expect(harness.spies.inspectContainerRunEvidence).toHaveBeenCalledWith(CONTAINER_ID);
  });

  it('refuses update/remove for missing/stale/contradictory evidence, changed pair and missing checkpoint', async () => {
    // Missing backup row.
    const missingBackup = buildService(baseQueue(slotRow(), null));
    expect(await missingBackup.service.verifyTransitionBackup(verifyInput())).toEqual({
      ok: false,
      refusal: 'BACKUP_REQUIRED',
    });
    expect(missingBackup.spies.createRestoreContainer).not.toHaveBeenCalled();

    // Never-run container (sentinel timestamps).
    const neverRun = buildService(baseQueue(), {
      run: runEvidence({ startedAt: '0001-01-01T00:00:00Z', finishedAt: '0001-01-01T00:00:00Z' }),
    });
    expect(await neverRun.service.verifyTransitionBackup(verifyInput())).toEqual({
      ok: false,
      refusal: 'BACKUP_REQUIRED',
    });

    // Later run with the same backup ID.
    const laterRun = buildService(baseQueue(), {
      run: runEvidence({ startedAt: iso(-40_000), finishedAt: iso(-30_000) }),
    });
    expect(await laterRun.service.verifyTransitionBackup(verifyInput())).toEqual({
      ok: false,
      refusal: 'BACKUP_REQUIRED',
    });

    // Clock order/age: backup older than 24h of dispatch.
    const oldBackup = buildService(
      baseQueue(
        slotRow(),
        backupRow({
          startedAt: iso(-30 * 60 * 60 * 1000),
          finishedAt: iso(-30 * 60 * 60 * 1000 + 10_000),
        }),
      ),
    );
    expect(await oldBackup.service.verifyTransitionBackup(verifyInput())).toEqual({
      ok: false,
      refusal: 'BACKUP_REQUIRED',
    });

    // Wrong binding: backup claimed for another container.
    const wrongBinding = buildService(
      baseQueue(slotRow(), backupRow({ containerIdAtClaim: 'b'.repeat(64) })),
    );
    expect(await wrongBinding.service.verifyTransitionBackup(verifyInput())).toEqual({
      ok: false,
      refusal: 'BACKUP_REQUIRED',
    });

    // Changed or missing pair: helper refuses with a bounded evidence reason.
    for (const reason of ['PAIR_MISSING', 'PAIR_CHANGED', 'ARCHIVE_DIGEST']) {
      const changed = buildService(baseQueue(), { pairRefusal: reason });
      expect(await changed.service.verifyTransitionBackup(verifyInput())).toEqual({
        ok: false,
        refusal: 'BACKUP_REQUIRED',
      });
      expect(changed.spies.removeContainer).toHaveBeenCalled();
    }

    // Helper timeout / policy-unavailable refuses UNAVAILABLE.
    const timeout = buildService(baseQueue(), { waitTimeout: true });
    expect(await timeout.service.verifyTransitionBackup(verifyInput())).toEqual({
      ok: false,
      refusal: 'UNAVAILABLE',
    });
    const helperRefused = buildService(baseQueue(), { pairRefusal: 'VERIFY_TIMEOUT' });
    expect(await helperRefused.service.verifyTransitionBackup(verifyInput())).toEqual({
      ok: false,
      refusal: 'UNAVAILABLE',
    });
    const badIdentity = buildService(baseQueue(), { badInspectorImage: true });
    expect(await badIdentity.service.verifyTransitionBackup(verifyInput())).toEqual({
      ok: false,
      refusal: 'UNAVAILABLE',
    });

    // Missing or mismatched off-tree checkpoint bytes.
    for (const reason of ['STORE_MISSING', 'STORE_HASH_MISMATCH', 'STATE_ROOT_UNSAFE']) {
      const missingCheckpoint = buildService(baseQueue(), { custodyRefusal: reason });
      expect(await missingCheckpoint.service.verifyTransitionBackup(verifyInput())).toEqual({
        ok: false,
        refusal: 'CHECKPOINT_REQUIRED',
      });
    }

    // Checkpoint substitution: approved predecessor digest differs from the slot.
    const substituted = buildService(
      baseQueue(slotRow({ digest: '9'.repeat(64), sizeBytes: '2048' })),
    );
    expect(await substituted.service.verifyTransitionBackup(verifyInput())).toEqual({
      ok: false,
      refusal: 'CHECKPOINT_REQUIRED',
    });

    // Protected predecessor refuses until the verified boot CAS retires it.
    const protectedInput = buildService(baseQueue(slotRow({ protectedUntilBoot: true })));
    expect(await protectedInput.service.verifyTransitionBackup(verifyInput())).toEqual({
      ok: false,
      refusal: 'PREDECESSOR_PROTECTED',
    });
    // Once the verified boot generation matches the current revision, update is
    // allowed again with valid evidence.
    const booted = buildService(
      baseQueue(
        slotRow({ protectedUntilBoot: true }),
        backupRow(),
        setRow({ verifiedBootGeneration: SET_REVISION }),
      ),
    );
    expect(await booted.service.verifyTransitionBackup(verifyInput())).toMatchObject({ ok: true });

    // Writes disabled performs zero DB/Docker work.
    const offQueue: unknown[] = [];
    const off = buildService(offQueue);
    const offService = new ExtensionsD8Service(
      { execute: off.execute, transaction: off.transaction } as never,
      configFor(),
      {
        enabled: true,
        writesRequested: false,
        writesEnabled: false,
        controlDir: '/run/minepanel/extensions-v1',
        warnings: [],
      },
      off.docker as never,
    );
    expect(await offService.verifyTransitionBackup(verifyInput())).toEqual({
      ok: false,
      refusal: 'WRITES_DISABLED',
    });
    expect(off.execute).not.toHaveBeenCalled();
    expect(off.spies.createRestoreContainer).not.toHaveBeenCalled();
  });

  it('verifies historical receipt rollback without current-run comparison and refuses substitution', async () => {
    const historical = buildExtensionD8Receipt({
      serverId: SERVER_ID,
      enrollmentId: ENROLLMENT_ID,
      operationId: '99999999-9999-4999-8999-999999999999',
      backupId: BACKUP_ID,
      packageId: PACKAGE_ID,
      releaseId: RELEASE_ID,
      jarSha256: JAR_SHA,
      jarBytes: 1024,
      minecraftVersion: '1.21.1',
      bindingGeneration: 'gen-1',
      containerId: CONTAINER_ID,
      startedAt: iso(-30 * 60 * 60 * 1000),
      finishedAt: iso(-30 * 60 * 60 * 1000 + 300_000),
      archiveSha256: ARCHIVE_SHA,
      manifestSha256: MANIFEST_SHA,
      archiveBytes: 2048,
      sourceBytes: 4096,
      largestFileBytes: 1024,
      entries: 3,
      archiveDevice: '10',
      archiveInode: '11',
      manifestDevice: '10',
      manifestInode: '12',
      predecessorReceiptSha256: null,
      verifiedAt: iso(-29 * 60 * 60 * 1000),
    });
    if (historical === null) throw new Error('historical receipt');
    const historicalSha = extensionD8ReceiptSha256(historical);
    // Backup row evidence is older than 24h and the current container run is
    // unrelated: the historical receipt still rolls back.
    const oldBackupRow = backupRow({
      startedAt: iso(-30 * 60 * 60 * 1000 + 360_000),
      finishedAt: iso(-30 * 60 * 60 * 1000 + 420_000),
    });
    const rollbackSlot = slotRow({
      releaseId: NEW_RELEASE_ID,
      state: 'disabled',
      predecessorReleaseId: RELEASE_ID,
      predecessorEnabled: false,
      predecessorBackupId: BACKUP_ID,
      predecessorReceiptSha256: historicalSha,
      predecessorReceipt: historical,
      protectedUntilBoot: false,
    });
    const queue = baseQueue(rollbackSlot, oldBackupRow, setRow());
    const harness = buildService(queue);
    const rollbackInput = verifyInput({
      action: 'rollback',
      releaseId: RELEASE_ID,
    });
    const result = await harness.service.verifyTransitionBackup(rollbackInput);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`refused: ${result.refusal}`);
    expect(result.receipt).toMatchObject({
      operationId: OPERATION_ID,
      backupId: BACKUP_ID,
      releaseId: RELEASE_ID,
      jarSha256: JAR_SHA,
      jarBytes: 1024,
      startedAt: historical.startedAt,
      finishedAt: historical.finishedAt,
      predecessorReceiptSha256: historicalSha,
    });
    expect(harness.spies.inspectContainerRunEvidence).not.toHaveBeenCalled();
    expect(harness.spies.createRestoreContainer).toHaveBeenCalledTimes(2);
    // Pair + checkpoint bytes are still reverified on every rollback (no
    // fallback to inbox, archives or another release).
    // SAFETY: first helper spec is the narrow verify-pair mode.
    const pairSpec = harness.spies.createRestoreContainer.mock
      .calls[0]?.[0] as RestoreContainerSpec;
    expect(pairSpec.cmd).toEqual(['verify-pair']);
    // SAFETY: second helper spec is the custody verify of the predecessor leaf.
    const checkpointSpec = harness.spies.createRestoreContainer.mock
      .calls[1]?.[0] as RestoreContainerSpec;
    expect(checkpointSpec.env.FS_CUSTODY_SHA256).toBe(JAR_SHA);

    // Substitution: approval digest differs from the stored receipt jar digest.
    const substituted = buildService(baseQueue(rollbackSlot, oldBackupRow, setRow()));
    const wrongApproval = verifyInput({
      action: 'rollback',
      releaseId: RELEASE_ID,
      approvedReleases: [
        {
          ...verifyInput().approvedReleases[0],
          sha256: '8'.repeat(64),
        },
      ],
    });
    expect(await substituted.service.verifyTransitionBackup(wrongApproval)).toEqual({
      ok: false,
      refusal: 'CHECKPOINT_REQUIRED',
    });

    // Receipt digest mismatch (tampered stored receipt).
    const tampered = buildService(
      baseQueue(
        { ...rollbackSlot, predecessorReceiptSha256: '7'.repeat(64) },
        oldBackupRow,
        setRow(),
      ),
    );
    expect(await tampered.service.verifyTransitionBackup(rollbackInput)).toEqual({
      ok: false,
      refusal: 'CHECKPOINT_REQUIRED',
    });

    // Missing predecessor checkpoint.
    const noCheckpoint = buildService(baseQueue(slotRow(), oldBackupRow, setRow()));
    expect(await noCheckpoint.service.verifyTransitionBackup(rollbackInput)).toEqual({
      ok: false,
      refusal: 'CHECKPOINT_REQUIRED',
    });

    // Backup evidence changed after the receipt (hash mismatch).
    const changedEvidence = buildService(
      baseQueue(
        rollbackSlot,
        backupRow({
          startedAt: oldBackupRow.startedAt,
          finishedAt: oldBackupRow.finishedAt,
          archiveSha256: '6'.repeat(64),
        }),
        setRow(),
      ),
    );
    expect(await changedEvidence.service.verifyTransitionBackup(rollbackInput)).toEqual({
      ok: false,
      refusal: 'BACKUP_REQUIRED',
    });

    // Approval removed for the predecessor release refuses rollback.
    const unapproved = buildService(baseQueue(rollbackSlot, oldBackupRow, setRow()));
    expect(
      await unapproved.service.verifyTransitionBackup(
        verifyInput({ action: 'rollback', releaseId: RELEASE_ID, approvedReleases: [] }),
      ),
    ).toEqual({ ok: false, refusal: 'APPROVAL_REQUIRED' });
  });
});

describe('Gate B verified boot CAS (unit)', () => {
  const inspect = (
    overrides: Partial<ExtensionContainerReadinessInspect> = {},
  ): ExtensionContainerReadinessInspect => ({
    containerId: CONTAINER_ID,
    image: PROFILE.image,
    running: true,
    status: 'running',
    restarting: false,
    paused: false,
    startedAt: '2026-12-27T10:00:00.000Z',
    pid: 4242,
    healthcheckTest: ['CMD-SHELL', 'mc-health'],
    ...overrides,
  });

  const bootInput = (overrides: Record<string, unknown> = {}) => ({
    serverId: SERVER_ID,
    profile: PROFILE,
    expectedContainerId: CONTAINER_ID,
    inspect: inspect(),
    probe: {
      containerId: CONTAINER_ID,
      image: PROFILE.image,
      startedAtRun: '2026-12-27T10:00:00.000Z',
      pid: 4242,
      command: ['CMD-SHELL', 'mc-health'],
      exitCode: 0,
      startedAt: new Date(Date.now() - 1_000).toISOString(),
    },
    reinspect: inspect(),
    prestartSetRevision: SET_REVISION,
    ...overrides,
  });

  it('CAS-retires protected predecessors only for a fresh readiness proof on the exact revision', async () => {
    const executed: unknown[] = [];
    let txCalls = 0;
    const txExecute = jest.fn(async () => {
      txCalls += 1;
      if (txCalls === 5) return [{ serverId: SERVER_ID }];
      if (txCalls === 6) {
        return [{ packageId: PACKAGE_ID }, { packageId: '31313131-3131-4131-8131-313131313131' }];
      }
      return [];
    });
    const execute = jest.fn(async (statement: unknown) => {
      executed.push(statement);
      return [{ revision: SET_REVISION }];
    });
    const transaction = jest.fn(async (callback: (tx: { execute: jest.Mock }) => Promise<object>) =>
      callback({ execute: txExecute }),
    );
    const auditRecord = jest.fn().mockResolvedValue(undefined);
    const eventEmit = jest.fn().mockResolvedValue(undefined);
    const docker = buildDocker();
    const service = new ExtensionsD8Service(
      { execute, transaction } as never,
      configFor(),
      {
        enabled: true,
        writesRequested: true,
        writesEnabled: true,
        controlDir: '/run/minepanel/extensions-v1',
        warnings: [],
      },
      docker.docker as never,
      { record: auditRecord } as never,
      { emit: eventEmit } as never,
    );
    const result = await service.applyVerifiedBootCas(bootInput());
    expect(result).toEqual({
      ok: true,
      verifiedBootGeneration: SET_REVISION,
      retired: 2,
    });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(txExecute).toHaveBeenCalledTimes(6);
    expect(auditRecord).toHaveBeenCalledTimes(1);
    expect(eventEmit).toHaveBeenCalledTimes(1);
    expect(executed.length).toBe(1);

    // Readiness refusal (failed probe) never opens a transaction.
    const failedProbe = await service.applyVerifiedBootCas(
      bootInput({
        probe: {
          containerId: CONTAINER_ID,
          image: PROFILE.image,
          startedAtRun: '2026-12-27T10:00:00.000Z',
          pid: 4242,
          command: ['CMD-SHELL', 'mc-health'],
          exitCode: 1,
          startedAt: new Date(Date.now() - 1_000).toISOString(),
        },
      }),
    );
    expect(failedProbe).toEqual({ ok: false, reason: 'probe_failed' });
    expect(transaction).toHaveBeenCalledTimes(1);

    // Stale probe or wrong revision never retires a checkpoint.
    const staleProbe = await service.applyVerifiedBootCas(
      bootInput({
        probe: {
          containerId: CONTAINER_ID,
          image: PROFILE.image,
          startedAtRun: '2026-12-27T10:00:00.000Z',
          pid: 4242,
          command: ['CMD-SHELL', 'mc-health'],
          exitCode: 0,
          startedAt: new Date(Date.now() - 60_000).toISOString(),
        },
      }),
    );
    expect(staleProbe).toEqual({ ok: false, reason: 'stale_probe' });
    const wrongRevision = await service.applyVerifiedBootCas(
      bootInput({ prestartSetRevision: 'f'.repeat(64) }),
    );
    expect(wrongRevision).toEqual({ ok: false, reason: 'revision_changed' });
    expect(transaction).toHaveBeenCalledTimes(1);

    // Losing the CAS on the exact revision refuses without audit rows.
    const casLost = new ExtensionsD8Service(
      {
        execute: jest.fn(async () => [{ revision: SET_REVISION }]),
        transaction: jest.fn(async (callback: (tx: { execute: jest.Mock }) => Promise<object>) =>
          callback({ execute: jest.fn(async () => []) }),
        ),
      } as never,
      configFor(),
      {
        enabled: true,
        writesRequested: true,
        writesEnabled: true,
        controlDir: '/run/minepanel/extensions-v1',
        warnings: [],
      },
      docker.docker as never,
      { record: auditRecord } as never,
      { emit: eventEmit } as never,
    );
    const auditBefore = auditRecord.mock.calls.length;
    expect(await casLost.applyVerifiedBootCas(bootInput())).toEqual({
      ok: false,
      reason: 'REVISION_CHANGED',
    });
    expect(auditRecord).toHaveBeenCalledTimes(auditBefore);
  });
});
