/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type */
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ServiceUnavailableException } from '@nestjs/common';
import type { ExtensionsBootSnapshot } from './extensions.config';
import { SUPPORTED_EXTENSION_PROFILES } from './extensions.profiles';
import {
  EXTENSIONS_INSPECTOR_MEMORY_BYTES,
  EXTENSIONS_INSPECTOR_NANO_CPUS,
  EXTENSIONS_INSPECTOR_PIDS,
  EXTENSIONS_INSPECTOR_POLICY,
  EXTENSIONS_INSPECTOR_SLOT_TARGET,
  EXTENSIONS_INSPECTOR_TIMEOUT_MS,
  type ExtensionInspectorApprovalExpectation,
  type ExtensionInspectorTarget,
  extensionInspectorContainerName,
  extensionInspectorEnv,
  extensionInspectorLabels,
  extensionInspectorSlotBind,
  extensionInspectorSlotPath,
  isKnownExtensionArtifactRejection,
  isValidExtensionInspectorTarget,
  parseExtensionInspectorImage,
  parseExtensionInspectorReceipt,
  parseExtensionInspectorReceiptLine,
  parseExtensionsStateRoot,
  verifyExtensionInspectorInspect,
} from './extensions-inspector';
import { ExtensionsInspectorService } from './extensions-inspector.service';

const PAPER = SUPPORTED_EXTENSION_PROFILES.paper;
const SERVER_ID = '11111111-1111-4111-8111-111111111111';
const OPERATION_ID = '22222222-2222-4222-8222-222222222222';
const PACKAGE_ID = '33333333-3333-4333-8333-333333333333';
const INSPECTOR_IMAGE = `ghcr.io/minepanelproject/minepanel-fs-helper@sha256:${'a'.repeat(64)}`;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

const crc32 = (bytes: Buffer): number => {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

const makeStoredZip = (entries: readonly { name: string; data: string }[]): Buffer => {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.data, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);
    locals.push(local, data);
    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(((0o100644 & 0xffff) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const centralBuffer = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuffer, eocd]);
};

const PLUGIN_YML = [
  'name: ExamplePlugin',
  'version: 1.0.0',
  'main: com.example.ExamplePlugin',
  'api-version: "1.21"',
  'depend: [BasePlugin]',
  '',
].join('\n');

const zipBytes = makeStoredZip([
  { name: 'plugin.yml', data: PLUGIN_YML },
  { name: 'com/example/ExamplePlugin.class', data: 'class' },
]);
const zipSha256 = crypto.createHash('sha256').update(zipBytes).digest('hex');

const expectation: ExtensionInspectorApprovalExpectation = {
  version: '1.0.0',
  loaderIds: ['ExamplePlugin'],
  requires: ['BasePlugin'],
  conflicts: [],
};

const makeTarget = (slotPath: string): ExtensionInspectorTarget => ({
  serverId: SERVER_ID,
  operationId: OPERATION_ID,
  packageId: PACKAGE_ID,
  profile: PAPER,
  slotPath,
  slotBytes: zipBytes.length,
  slotSha256: zipSha256,
});

const receiptFor = (target: ExtensionInspectorTarget): string =>
  JSON.stringify({
    version: 1,
    status: 'OK',
    policy: EXTENSIONS_INSPECTOR_POLICY,
    serverId: target.serverId,
    operationId: target.operationId,
    slotSha256: target.slotSha256,
    slotBytes: target.slotBytes,
    profile: 'paper',
    kind: 'paper_plugin_yml',
    loaderIds: ['ExamplePlugin'],
    artifactVersion: '1.0.0',
    requires: ['BasePlugin'],
    conflicts: [],
    entryClass: 'com.example.ExamplePlugin',
    zipEntries: 2,
    expandedBytes: zipBytes.length,
    descriptorBytes: Buffer.byteLength(PLUGIN_YML),
  });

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
  controlDir: null,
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

const makeConfig = (image: string | undefined): ConfigDouble => ({
  get: (key: string) => (key === 'EXTENSIONS_INSPECTOR_IMAGE' ? image : undefined),
});

const makeDocker = (): DockerDouble => ({
  createRestoreContainer: jest.fn().mockResolvedValue('container-id'),
  startContainer: jest.fn().mockResolvedValue(undefined),
  waitRestoreContainer: jest.fn().mockResolvedValue({ exitCode: 0 }),
  inspectRestoreContainer: jest.fn().mockResolvedValue({
    id: 'container-id',
    image: INSPECTOR_IMAGE,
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
});

const inspectIdentity = (target: ExtensionInspectorTarget) => ({
  id: 'container-id',
  image: INSPECTOR_IMAGE,
  labels: { ...extensionInspectorLabels(target) },
  env: {},
  mounts: [
    {
      source: target.slotPath,
      destination: EXTENSIONS_INSPECTOR_SLOT_TARGET,
      rw: false,
    },
  ],
  running: false,
  status: 'exited',
  startedAt: '2026-01-01T00:00:00.000000000Z',
  pid: 0,
  exitCode: 0,
});

const serviceFor = (
  boot: ExtensionsBootSnapshot,
  config: ConfigDouble,
  docker: DockerDouble | null,
): ExtensionsInspectorService => {
  // SAFETY: the doubles implement only the ConfigService.get and DockerService
  // methods the inspector runner calls.
  const configService = config as never;
  // SAFETY: same narrow surface; the optional Docker double is null when the
  // test exercises the unavailable-provider refusal.
  const dockerService = docker as never;
  return new ExtensionsInspectorService(boot, configService, dockerService);
};

type TempSlot = {
  readonly dir: string;
  readonly slotPath: string;
  readonly cleanup: () => Promise<void>;
};

const writeTempSlot = async (bytes: Buffer): Promise<TempSlot> => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'extensions-inspector-spec-'));
  const stateRoot = path.join(dir, 'state');
  const slotPath = extensionInspectorSlotPath({
    stateRoot,
    serverId: SERVER_ID,
    packageId: PACKAGE_ID,
    sha256: zipSha256,
  });
  if (slotPath === null) throw new Error('slot path');
  await fs.mkdir(path.dirname(slotPath), { recursive: true });
  await fs.writeFile(slotPath, bytes, { mode: 0o400 });
  return {
    dir,
    slotPath,
    cleanup: async () => {
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
};

describe('extensions inspector policy', () => {
  it('parses digest-pinned images and canonical state roots only', () => {
    expect(parseExtensionInspectorImage(INSPECTOR_IMAGE)).toBe(INSPECTOR_IMAGE);
    expect(parseExtensionInspectorImage('ghcr.io/x/helper:latest')).toBeNull();
    expect(parseExtensionInspectorImage(` ${INSPECTOR_IMAGE}`)).toBeNull();
    expect(parseExtensionInspectorImage(`ghcr.io/x/helper@sha256:${'A'.repeat(64)}`)).toBeNull();
    expect(parseExtensionInspectorImage(undefined)).toBeNull();
    expect(parseExtensionsStateRoot('/var/lib/minepanel/extensions-v1/state')).toBe(
      '/var/lib/minepanel/extensions-v1/state',
    );
    expect(parseExtensionsStateRoot('/var/lib/../state')).toBeNull();
    expect(parseExtensionsStateRoot('relative/state')).toBeNull();
  });

  it('derives the sealed slot path, bind and labels', () => {
    expect(
      extensionInspectorSlotPath({
        stateRoot: '/var/lib/minepanel/extensions-v1/state',
        serverId: SERVER_ID,
        packageId: PACKAGE_ID,
        sha256: zipSha256,
      }),
    ).toBe(
      `/var/lib/minepanel/extensions-v1/state/${SERVER_ID}/packages/${PACKAGE_ID}/${zipSha256}.jar`,
    );
    expect(
      extensionInspectorSlotPath({
        stateRoot: '/x',
        serverId: 'nope',
        packageId: PACKAGE_ID,
        sha256: zipSha256,
      }),
    ).toBeNull();
    expect(extensionInspectorSlotBind('/srv/slot.jar')).toBe(
      '/srv/slot.jar:/inspect/artifact.jar:ro',
    );
    expect(extensionInspectorContainerName(OPERATION_ID)).toBe(
      `minepanel-ext-inspector-${OPERATION_ID}`,
    );
  });

  it('validates target identity, bind, env and container proof', async () => {
    const temp = await writeTempSlot(zipBytes);
    const target = makeTarget(temp.slotPath);
    expect(isValidExtensionInspectorTarget(target, expectation)).toBe(true);
    expect(
      isValidExtensionInspectorTarget({ ...target, slotPath: '/var/x/other.jar' }, expectation),
    ).toBe(false);
    expect(
      isValidExtensionInspectorTarget(
        { ...target, profile: { ...PAPER, platform: 'linux/amd64' } },
        expectation,
      ),
    ).toBe(false);
    const env = extensionInspectorEnv(target, expectation);
    expect(env.FS_INSPECT_SLOT).toBe('/inspect/artifact.jar');
    expect(env.FS_INSPECT_POLICY).toBe(EXTENSIONS_INSPECTOR_POLICY);
    expect(env.FS_INSPECT_PROFILE).toBe('paper');
    expect(env.FS_INSPECT_LOADER_IDS).toBe('ExamplePlugin');
    expect(env.FS_INSPECT_DEADLINE_SECONDS).toBe('25');
    const labels = extensionInspectorLabels(target);
    const bind = extensionInspectorSlotBind(temp.slotPath);
    expect(
      verifyExtensionInspectorInspect(inspectIdentity(target), {
        image: INSPECTOR_IMAGE,
        labels,
        bind,
      }),
    ).toBe(true);
    expect(
      verifyExtensionInspectorInspect(
        { ...inspectIdentity(target), running: true },
        { image: INSPECTOR_IMAGE, labels, bind },
      ),
    ).toBe(false);
    expect(
      verifyExtensionInspectorInspect(inspectIdentity(target), {
        image: `ghcr.io/other@sha256:${'b'.repeat(64)}`,
        labels,
        bind,
      }),
    ).toBe(false);
    expect(
      verifyExtensionInspectorInspect(
        {
          ...inspectIdentity(target),
          mounts: [
            ...inspectIdentity(target).mounts,
            { source: '/var/run/docker.sock', destination: '/var/run/docker.sock', rw: true },
          ],
        },
        { image: INSPECTOR_IMAGE, labels, bind },
      ),
    ).toBe(false);
    expect(
      verifyExtensionInspectorInspect(
        {
          ...inspectIdentity(target),
          mounts: [{ source: temp.slotPath, destination: '/inspect/artifact.jar', rw: true }],
        },
        { image: INSPECTOR_IMAGE, labels, bind },
      ),
    ).toBe(false);
    expect(
      verifyExtensionInspectorInspect(
        { ...inspectIdentity(target), labels: { 'minepanel.ops': 'extensions:other' } },
        { image: INSPECTOR_IMAGE, labels, bind },
      ),
    ).toBe(false);
    await temp.cleanup();
  });

  it('parses bounded receipts and enforces the bound fields', async () => {
    const temp = await writeTempSlot(zipBytes);
    const target = makeTarget(temp.slotPath);
    const line = receiptFor(target);
    const parsed = parseExtensionInspectorReceipt(line, { target, expectation });
    expect(parsed.kind).toBe('ok');
    if (parsed.kind === 'ok') {
      expect(parsed.receipt.descriptor).toMatchObject({
        kind: 'paper_plugin_yml',
        loaderIds: ['ExamplePlugin'],
        requires: ['BasePlugin'],
      });
    }
    // SAFETY: `line` is the receipt JSON built by receiptFor() in this spec;
    // each mutation only rewrites one known string field.
    const wrongServer = JSON.parse(line) as { serverId: string };
    wrongServer.serverId = '44444444-4444-4444-8444-444444444444';
    expect(
      parseExtensionInspectorReceipt(JSON.stringify(wrongServer), { target, expectation }).kind,
    ).toBe('invalid');
    // SAFETY: same fixture object; the added key is the only extra member.
    const unknownKey = JSON.parse(line) as Record<string, string>;
    unknownKey.extra = 'x';
    expect(
      parseExtensionInspectorReceipt(JSON.stringify(unknownKey), { target, expectation }).kind,
    ).toBe('invalid');
    // SAFETY: same fixture object; the mutation rewrites artifactVersion only.
    const wrongVersion = JSON.parse(line) as { artifactVersion: string };
    wrongVersion.artifactVersion = '9.9.9';
    expect(
      parseExtensionInspectorReceipt(JSON.stringify(wrongVersion), { target, expectation }),
    ).toEqual({ kind: 'artifact', reason: 'ARTIFACT_VERSION_MISMATCH' });
    const refused = JSON.stringify({ version: 1, status: 'REFUSED', reason: 'ZIP_ENCRYPTED' });
    expect(parseExtensionInspectorReceipt(refused, { target, expectation })).toEqual({
      kind: 'refused',
      reason: 'ZIP_ENCRYPTED',
    });
    expect(parseExtensionInspectorReceiptLine(`2026-01-01T00:00:00Z ${line}`)).toBe(line);
    expect(parseExtensionInspectorReceiptLine('no receipt')).toBeNull();
    expect(isKnownExtensionArtifactRejection('ZIP_ENCRYPTED')).toBe(true);
    expect(isKnownExtensionArtifactRejection('NOT_A_CODE')).toBe(false);
    await temp.cleanup();
  });
});

describe('extensions inspector runner', () => {
  it('does no filesystem or Docker work while the flags are off', async () => {
    const docker = makeDocker();
    const service = serviceFor(bootOff, makeConfig(INSPECTOR_IMAGE), docker);
    const result = await service.inspectSealedSlot({
      target: makeTarget('/nonexistent/slot.jar'),
      expectation,
    });
    expect(result).toEqual({ ok: false, refusal: 'WRITES_DISABLED' });
    expect(docker.createRestoreContainer).not.toHaveBeenCalled();
    expect(docker.startContainer).not.toHaveBeenCalled();
    expect(docker.removeContainer).not.toHaveBeenCalled();
  });

  it('refuses invalid requests, missing image and missing Docker without side effects', async () => {
    const temp = await writeTempSlot(zipBytes);
    const target = makeTarget(temp.slotPath);
    const docker = makeDocker();
    const invalid = await serviceFor(bootOn, makeConfig(INSPECTOR_IMAGE), docker).inspectSealedSlot(
      {
        target: { ...target, slotPath: '/elsewhere/slot.jar' },
        expectation,
      },
    );
    expect(invalid).toEqual({ ok: false, refusal: 'INVALID_REQUEST' });
    const noImage = await serviceFor(bootOn, makeConfig(undefined), docker).inspectSealedSlot({
      target,
      expectation,
    });
    expect(noImage).toEqual({ ok: false, refusal: 'INSPECTOR_UNAVAILABLE' });
    const noDocker = await serviceFor(bootOn, makeConfig(INSPECTOR_IMAGE), null).inspectSealedSlot({
      target,
      expectation,
    });
    expect(noDocker).toEqual({ ok: false, refusal: 'INSPECTOR_UNAVAILABLE' });
    expect(docker.createRestoreContainer).not.toHaveBeenCalled();
    await temp.cleanup();
  });

  it('inspects through the helper in a containerized topology without opening the host slot path', async () => {
    const target = makeTarget(
      `/var/lib/minepanel/extensions-v1/state/${SERVER_ID}/packages/${PACKAGE_ID}/${zipSha256}.jar`,
    );
    const openSpy = jest.spyOn(fs, 'open');
    const docker = makeDocker();
    docker.inspectRestoreContainer.mockResolvedValue(inspectIdentity(target));
    docker.readRestoreContainerLogs.mockResolvedValue(
      `2026-01-01T00:00:00Z ${receiptFor(target)}\n`,
    );
    const result = await serviceFor(bootOn, makeConfig(INSPECTOR_IMAGE), docker).inspectSealedSlot({
      target,
      expectation,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.receipt.slotSha256).toBe(zipSha256);
      expect(result.receipt.slotBytes).toBe(zipBytes.length);
    }
    expect(openSpy).not.toHaveBeenCalled();
    openSpy.mockRestore();
    expect(docker.createRestoreContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        binds: [`${target.slotPath}:/inspect/artifact.jar:ro`],
      }),
    );
    expect(docker.removeContainer).toHaveBeenCalledWith('container-id', true);
  });

  it('maps the helper slot refusals to typed refusals without a host fallback', async () => {
    const temp = await writeTempSlot(zipBytes);
    const target = makeTarget(temp.slotPath);
    for (const reason of [
      'SLOT_UNAVAILABLE',
      'SLOT_UNSAFE',
      'SLOT_SIZE_MISMATCH',
      'SLOT_HASH_MISMATCH',
      'SLOT_CHANGED',
    ] as const) {
      const docker = makeDocker();
      docker.waitRestoreContainer.mockResolvedValue({ exitCode: 1 });
      docker.inspectRestoreContainer.mockResolvedValue(inspectIdentity(target));
      docker.readRestoreContainerLogs.mockResolvedValue(
        `${JSON.stringify({ version: 1, status: 'REFUSED', reason })}\n`,
      );
      const result = await serviceFor(
        bootOn,
        makeConfig(INSPECTOR_IMAGE),
        docker,
      ).inspectSealedSlot({ target, expectation });
      expect(result).toEqual({ ok: false, refusal: reason });
      expect(docker.removeContainer).toHaveBeenCalledWith('container-id', true);
    }
    const unknownDocker = makeDocker();
    unknownDocker.waitRestoreContainer.mockResolvedValue({ exitCode: 1 });
    unknownDocker.inspectRestoreContainer.mockResolvedValue(inspectIdentity(target));
    unknownDocker.readRestoreContainerLogs.mockResolvedValue(
      `${JSON.stringify({ version: 1, status: 'REFUSED', reason: 'SOMETHING_ELSE' })}\n`,
    );
    expect(
      await serviceFor(bootOn, makeConfig(INSPECTOR_IMAGE), unknownDocker).inspectSealedSlot({
        target,
        expectation,
      }),
    ).toEqual({ ok: false, refusal: 'CONTAINER_FAILED' });
    await temp.cleanup();
  });

  it('runs the networkless one-shot inspector and binds the receipt', async () => {
    const temp = await writeTempSlot(zipBytes);
    const target = makeTarget(temp.slotPath);
    const docker = makeDocker();
    docker.inspectRestoreContainer.mockResolvedValue(inspectIdentity(target));
    docker.readRestoreContainerLogs.mockResolvedValue(
      `2026-01-01T00:00:00Z ${receiptFor(target)}\n`,
    );
    const result = await serviceFor(bootOn, makeConfig(INSPECTOR_IMAGE), docker).inspectSealedSlot({
      target,
      expectation,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.receipt.policy).toBe(EXTENSIONS_INSPECTOR_POLICY);
      expect(result.receipt.serverId).toBe(SERVER_ID);
      expect(result.receipt.operationId).toBe(OPERATION_ID);
      expect(result.receipt.slotSha256).toBe(zipSha256);
      expect(result.receipt.descriptor.loaderIds).toEqual(['ExamplePlugin']);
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
    expect(spec.name).toBe(`minepanel-ext-inspector-${OPERATION_ID}`);
    expect(spec.image).toBe(INSPECTOR_IMAGE);
    expect(spec.cmd).toEqual(['inspect']);
    expect(spec.binds).toEqual([`${temp.slotPath}:/inspect/artifact.jar:ro`]);
    expect(spec.labels).toEqual({ ...extensionInspectorLabels(target) });
    expect(spec.env.FS_INSPECT_SHA256).toBe(zipSha256);
    expect(spec.env.FS_INSPECT_POLICY).toBe(EXTENSIONS_INSPECTOR_POLICY);
    expect(spec.memoryBytes).toBe(EXTENSIONS_INSPECTOR_MEMORY_BYTES);
    expect(spec.nanoCpus).toBe(EXTENSIONS_INSPECTOR_NANO_CPUS);
    expect(spec.pidsLimit).toBe(EXTENSIONS_INSPECTOR_PIDS);
    expect(docker.waitRestoreContainer).toHaveBeenCalledWith(
      'container-id',
      EXTENSIONS_INSPECTOR_TIMEOUT_MS,
    );
    expect(docker.startContainer).toHaveBeenCalledWith('container-id');
    expect(docker.removeContainer).toHaveBeenCalledWith('container-id', true);
    await temp.cleanup();
  });

  it('treats a helper refusal receipt, timeout and identity mismatch as refusals', async () => {
    const temp = await writeTempSlot(zipBytes);
    const target = makeTarget(temp.slotPath);
    const refusedDocker = makeDocker();
    refusedDocker.waitRestoreContainer.mockResolvedValue({ exitCode: 1 });
    refusedDocker.inspectRestoreContainer.mockResolvedValue(inspectIdentity(target));
    refusedDocker.readRestoreContainerLogs.mockResolvedValue(
      `${JSON.stringify({ version: 1, status: 'REFUSED', reason: 'ZIP_ENCRYPTED' })}\n`,
    );
    const refused = await serviceFor(
      bootOn,
      makeConfig(INSPECTOR_IMAGE),
      refusedDocker,
    ).inspectSealedSlot({ target, expectation });
    expect(refused).toEqual({
      ok: false,
      refusal: 'ARTIFACT_REJECTED',
      artifactReason: 'ZIP_ENCRYPTED',
    });
    expect(refusedDocker.removeContainer).toHaveBeenCalledWith('container-id', true);

    const timeoutDocker = makeDocker();
    timeoutDocker.waitRestoreContainer.mockRejectedValue(
      new ServiceUnavailableException('Container operation exceeded its deadline'),
    );
    const timedOut = await serviceFor(
      bootOn,
      makeConfig(INSPECTOR_IMAGE),
      timeoutDocker,
    ).inspectSealedSlot({ target, expectation });
    expect(timedOut).toEqual({ ok: false, refusal: 'CONTAINER_TIMEOUT' });
    expect(timeoutDocker.removeContainer).toHaveBeenCalledWith('container-id', true);

    const mismatchDocker = makeDocker();
    mismatchDocker.inspectRestoreContainer.mockResolvedValue({
      ...inspectIdentity(target),
      mounts: [
        ...inspectIdentity(target).mounts,
        { source: '/srv/mc-data', destination: '/data', rw: true },
      ],
    });
    const mismatch = await serviceFor(
      bootOn,
      makeConfig(INSPECTOR_IMAGE),
      mismatchDocker,
    ).inspectSealedSlot({ target, expectation });
    expect(mismatch).toEqual({ ok: false, refusal: 'CONTAINER_IDENTITY_MISMATCH' });
    expect(mismatchDocker.readRestoreContainerLogs).not.toHaveBeenCalled();
    expect(mismatchDocker.removeContainer).toHaveBeenCalledWith('container-id', true);
    await temp.cleanup();
  });
});
