/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  EXTENSIONS_CATALOG_MAX_ASSIGNED_PER_SERVER,
  EXTENSIONS_CATALOG_MAX_RELEASES,
  EXTENSIONS_RELEASE_PROJECTION_MAX_BYTES,
  ExtensionsControlStore,
  parseExtensionCatalog,
  parseExtensionDeploymentMarker,
  parseExtensionHostRecord,
} from './extensions-control';
import { parseExtensionStrictJson } from './extensions-strict-json';

const uuid = (): string => crypto.randomUUID();
const sha = (): string => crypto.createHash('sha256').update(uuid()).digest('hex');

const profile = {
  provider: 'paper',
  minecraftVersion: '1.21.1',
  loaderVersion: 'paper-133',
  jvmVersion: 'jdk-25.0.4+7',
  image: 'itzg/minecraft-server:2026.8.2@sha256:' + 'a'.repeat(64),
  platform: 'linux/arm64',
};

const release = (overrides: Record<string, unknown> = {}) => ({
  releaseId: uuid(),
  packageId: uuid(),
  serverIds: [uuid()],
  loaderIds: ['example-plugin'],
  profile,
  version: '1.0.0',
  bytes: 1024,
  sha256: sha(),
  requires: [],
  conflicts: [],
  provenance: 'operator-vetted',
  license: 'MIT',
  ...overrides,
});

const hostRecord = (serverId: string, enrollmentId: string, installationId: string) => ({
  version: 1,
  installationId,
  serverId,
  enrollmentId,
  state: 'active',
  recoveryHold: false,
  bindingGeneration: 'gen-1',
  attestedAt: '2026-12-26T12:00:00.000Z',
  profile,
  containerId: 'a'.repeat(64),
  dataBind: { device: '1', inode: '2' },
  loaderBind: { device: '1', inode: '3' },
});

describe('strict JSON and catalog parser', () => {
  it('rejects duplicate keys, control characters and trailing content', () => {
    expect(() => parseExtensionStrictJson('{"a":1,"a":2}')).toThrow();
    expect(() => parseExtensionStrictJson('{"a":"\\u0000"}')).toThrow();
    expect(() => parseExtensionStrictJson('{"a":1} trailing')).toThrow();
    expect(parseExtensionStrictJson('{"a":[1,true,null,"x"]}')).toEqual({
      a: [1, true, null, 'x'],
    });
  });

  it('accepts a bounded valid catalog and rejects unknown fields/duplicates/limits', () => {
    const valid = { version: 1, releases: [release()] };
    expect(parseExtensionCatalog(valid)).not.toBeNull();
    expect(parseExtensionCatalog({ ...valid, extra: true })).toBeNull();
    expect(parseExtensionCatalog({ version: 2, releases: [] })).toBeNull();
    expect(parseExtensionCatalog({ version: 1, releases: [release({ extra: 1 })] })).toBeNull();
    const duplicate = release();
    expect(parseExtensionCatalog({ version: 1, releases: [duplicate, duplicate] })).toBeNull();
    expect(
      parseExtensionCatalog({
        version: 1,
        releases: [release({ requires: [uuid(), uuid(), uuid(), uuid(), uuid()] })],
      }),
    ).toBeNull();
    expect(
      parseExtensionCatalog({
        version: 1,
        releases: [release({ requires: [uuid(), uuid()], conflicts: [uuid(), uuid()] })],
      }),
    ).not.toBeNull();
    expect(
      parseExtensionCatalog({
        version: 1,
        releases: Array.from({ length: EXTENSIONS_CATALOG_MAX_RELEASES + 1 }, () => release()),
      }),
    ).toBeNull();
    const serverId = uuid();
    expect(
      parseExtensionCatalog({
        version: 1,
        releases: Array.from({ length: EXTENSIONS_CATALOG_MAX_ASSIGNED_PER_SERVER + 1 }, () =>
          release({ serverIds: [serverId] }),
        ),
      }),
    ).toBeNull();
    expect(
      parseExtensionCatalog({
        version: 1,
        releases: [
          release({
            version: 'v'.repeat(64),
            requires: Array.from({ length: 4 }, uuid),
            conflicts: Array.from({ length: 4 }, uuid),
          }),
        ],
      }),
    ).toBeNull();
    expect(EXTENSIONS_RELEASE_PROJECTION_MAX_BYTES).toBe(512);
  });

  it('validates deployment marker and host record strictly', () => {
    expect(parseExtensionDeploymentMarker({ version: 1, installationId: 'inst' })).not.toBeNull();
    expect(
      parseExtensionDeploymentMarker({ version: 1, installationId: 'inst', extra: 1 }),
    ).toBeNull();
    const serverId = uuid();
    const enrollmentId = uuid();
    expect(parseExtensionHostRecord(hostRecord(serverId, enrollmentId, 'inst'))).not.toBeNull();
    expect(
      parseExtensionHostRecord({ ...hostRecord(serverId, enrollmentId, 'inst'), state: 'bogus' }),
    ).toBeNull();
    expect(
      parseExtensionHostRecord({
        ...hostRecord(serverId, enrollmentId, 'inst'),
        containerId: 'short',
      }),
    ).toBeNull();
  });
});

describe('ExtensionsControlStore anchored custody', () => {
  let root: string;
  let store: ExtensionsControlStore;
  const installationId = 'inst-gate-a';

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'extensions-control-'));
    await fs.chmod(root, 0o750);
    await fs.mkdir(path.join(root, 'enrollments'), { mode: 0o750 });
    await fs.chmod(path.join(root, 'enrollments'), 0o750);
    const write = async (relative: string, value: unknown) => {
      const file = path.join(root, relative);
      await fs.writeFile(file, JSON.stringify(value), { mode: 0o440 });
      await fs.chmod(file, 0o440);
    };
    await write('deployment.json', { version: 1, installationId });
    await write('catalog.json', { version: 1, releases: [release()] });
    store = new ExtensionsControlStore(root, {
      expectedUid: process.getuid?.() ?? 0,
      installationId,
    });
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('loads marker/catalog and detects drift and replacement', async () => {
    const snapshot = await store.loadCatalog();
    expect(snapshot.catalog.releases).toHaveLength(1);
    expect(await store.verifyCatalogDrift(snapshot)).toBe('stable');
    const catalogPath = path.join(root, 'catalog.json');
    await fs.rm(catalogPath);
    await fs.writeFile(catalogPath, JSON.stringify({ version: 1, releases: [] }), { mode: 0o440 });
    await fs.chmod(catalogPath, 0o440);
    expect(await store.verifyCatalogDrift(snapshot)).toBe('drifted');
    await fs.rm(catalogPath);
    expect(await store.verifyCatalogDrift(snapshot)).toBe('unavailable');
  });

  it('distinguishes positively absent enrollment from malformed/mismatched record', async () => {
    const serverId = uuid();
    expect(await store.loadEnrollment(serverId)).toEqual({ kind: 'unenrolled' });
    const enrollmentId = uuid();
    const recordPath = path.join(root, 'enrollments', `${serverId}.json`);
    await fs.writeFile(
      recordPath,
      JSON.stringify(hostRecord(serverId, enrollmentId, installationId)),
      {
        mode: 0o440,
      },
    );
    await fs.chmod(recordPath, 0o440);
    const loaded = await store.loadEnrollment(serverId);
    expect(loaded.kind).toBe('record');
    await fs.rm(recordPath);
    await fs.writeFile(recordPath, JSON.stringify(hostRecord(serverId, enrollmentId, 'other')), {
      mode: 0o440,
    });
    await fs.chmod(recordPath, 0o440);
    await expect(store.loadEnrollment(serverId)).rejects.toMatchObject({
      code: 'ExtensionQuarantined',
    });
  });

  it('rejects wrong mode, hardlink and symlink records', async () => {
    const serverId = uuid();
    const recordPath = path.join(root, 'enrollments', `${serverId}.json`);
    await fs.writeFile(recordPath, JSON.stringify(hostRecord(serverId, uuid(), installationId)), {
      mode: 0o600,
    });
    await fs.chmod(recordPath, 0o600);
    await expect(store.loadEnrollment(serverId)).rejects.toMatchObject({
      code: 'ExtensionUnavailable',
    });
    await fs.chmod(recordPath, 0o440);
    const link = path.join(root, 'enrollments', 'link.json');
    await fs.link(recordPath, link);
    await expect(store.loadEnrollment(serverId)).rejects.toMatchObject({
      code: 'ExtensionUnavailable',
    });
    await fs.rm(link);
    await fs.rm(recordPath);
    await fs.symlink(path.join(root, 'deployment.json'), recordPath);
    await expect(store.loadEnrollment(serverId)).rejects.toMatchObject({
      code: 'ExtensionUnavailable',
    });
  });
});
