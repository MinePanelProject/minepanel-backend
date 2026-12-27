/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-known-value-widening, anti-slop/require-safety-comment-for-type-assertion */
import crypto from 'node:crypto';
import { promises as fs, constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { ExtensionDomainError } from './extensions.errors';
import { parseExtensionStrictJson } from './extensions-strict-json';

export const EXTENSIONS_CONTROL_FILE_MAX_BYTES = 4096;
export const EXTENSIONS_CATALOG_MAX_BYTES = 128 * 1024;
export const EXTENSIONS_CATALOG_MAX_RELEASES = 128;
export const EXTENSIONS_CATALOG_MAX_ASSIGNED_PER_SERVER = 24;
export const EXTENSIONS_MAX_DEPENDENCY_PINS = 4;
export const EXTENSIONS_MAX_ARTIFACT_BYTES = 32 * 1024 * 1024;
export const EXTENSIONS_GET_BUDGET_BYTES = 18_688;
export const EXTENSIONS_GET_HARD_CAP_BYTES = 32 * 1024;
export const EXTENSIONS_RELEASE_PROJECTION_MAX_BYTES = 512;
export const EXTENSIONS_ITEM_PROJECTION_MAX_BYTES = 256;

const CANONICAL_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,64}$/u;
const BINDING_GENERATION_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/u;
const LOADER_ID_PATTERN = /^[A-Za-z0-9._+-]{1,64}$/u;
const IMAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_./:@-]{1,255}$/u;
const PLATFORM_PATTERN = /^linux\/(?:amd64|arm64)$/u;
const CONTAINER_ID = /^[0-9a-f]{64}$/u;
const DEVICE_INODE = /^[0-9]{1,20}$/u;
const isSafeText = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return false;
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
};
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;

export const isCanonicalExtensionUuid = (value: unknown): value is string =>
  typeof value === 'string' && CANONICAL_UUID_V4.test(value);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};

const isStringMatching = (value: unknown, pattern: RegExp): value is string =>
  typeof value === 'string' && pattern.test(value);

const isBoundedString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 128;

const isNonNegativeSafeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export type ExtensionProfileProvider = 'paper' | 'fabric';

export interface ExtensionProfilePin {
  readonly provider: ExtensionProfileProvider;
  readonly minecraftVersion: string;
  readonly loaderVersion: string;
  readonly jvmVersion: string;
  readonly image: string;
  readonly platform: string;
}

export interface ExtensionCatalogRelease {
  readonly releaseId: string;
  readonly packageId: string;
  readonly serverIds: readonly string[];
  readonly loaderIds: readonly string[];
  readonly profile: ExtensionProfilePin;
  readonly version: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly requires: readonly string[];
  readonly conflicts: readonly string[];
  readonly provenance: string;
  readonly license: string;
}

export interface ExtensionCatalog {
  readonly version: 1;
  readonly releases: readonly ExtensionCatalogRelease[];
}

export interface ExtensionsCatalogSnapshot {
  readonly catalog: ExtensionCatalog;
  readonly sha256: string;
  readonly fileIdentity: ExtensionFileIdentity;
  readonly bytes: number;
}

export interface ExtensionFileIdentity {
  readonly device: string;
  readonly inode: string;
  readonly size: string;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

export interface ExtensionDeploymentMarker {
  readonly version: 1;
  readonly installationId: string;
}

export type ExtensionHostState = 'active' | 'retiring' | 'retired';

export interface ExtensionHostRecord {
  readonly version: 1;
  readonly installationId: string;
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly state: ExtensionHostState;
  readonly recoveryHold: boolean;
  readonly bindingGeneration: string;
  readonly attestedAt: string;
  readonly profile: ExtensionProfilePin;
  readonly containerId: string;
  readonly dataBind: { readonly device: string; readonly inode: string };
  readonly loaderBind: { readonly device: string; readonly inode: string };
}

export type ExtensionCustodyResult =
  | { readonly kind: 'unconfigured' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'unenrolled' }
  | { readonly kind: 'record'; readonly record: ExtensionHostRecord };

export class ExtensionControlError extends ExtensionDomainError {}

const controlError = (): ExtensionControlError =>
  new ExtensionControlError(503, 'ExtensionUnavailable', 'Extension control unavailable');

const parseProfilePin = (raw: unknown): ExtensionProfilePin | null => {
  if (!isRecord(raw)) return null;
  if (
    !hasExactKeys(raw, [
      'provider',
      'minecraftVersion',
      'loaderVersion',
      'jvmVersion',
      'image',
      'platform',
    ])
  ) {
    return null;
  }
  const { provider, minecraftVersion, loaderVersion, jvmVersion, image, platform } = raw;
  if (provider !== 'paper' && provider !== 'fabric') return null;
  if (typeof minecraftVersion !== 'string' || !VERSION_PATTERN.test(minecraftVersion)) return null;
  if (typeof loaderVersion !== 'string' || !VERSION_PATTERN.test(loaderVersion)) return null;
  if (typeof jvmVersion !== 'string' || !VERSION_PATTERN.test(jvmVersion)) return null;
  if (typeof image !== 'string' || !IMAGE_PATTERN.test(image)) return null;
  if (typeof platform !== 'string' || !PLATFORM_PATTERN.test(platform)) return null;
  return Object.freeze({
    provider,
    minecraftVersion,
    loaderVersion,
    jvmVersion,
    image,
    platform,
  });
};

const parseRelease = (raw: unknown): ExtensionCatalogRelease | null => {
  if (!isRecord(raw)) return null;
  if (
    !hasExactKeys(raw, [
      'releaseId',
      'packageId',
      'serverIds',
      'loaderIds',
      'profile',
      'version',
      'bytes',
      'sha256',
      'requires',
      'conflicts',
      'provenance',
      'license',
    ])
  ) {
    return null;
  }
  if (!isCanonicalExtensionUuid(raw.releaseId) || !isCanonicalExtensionUuid(raw.packageId)) {
    return null;
  }
  if (
    !Array.isArray(raw.serverIds) ||
    raw.serverIds.length === 0 ||
    raw.serverIds.length > 64 ||
    !raw.serverIds.every(isCanonicalExtensionUuid) ||
    new Set(raw.serverIds).size !== raw.serverIds.length
  ) {
    return null;
  }
  if (
    !Array.isArray(raw.loaderIds) ||
    raw.loaderIds.length === 0 ||
    raw.loaderIds.length > 4 ||
    !raw.loaderIds.every((value) => isStringMatching(value, LOADER_ID_PATTERN)) ||
    new Set(raw.loaderIds.map((value) => String(value).toLowerCase())).size !== raw.loaderIds.length
  ) {
    return null;
  }
  const profile = parseProfilePin(raw.profile);
  if (profile === null) return null;
  if (!isStringMatching(raw.version, VERSION_PATTERN)) return null;
  if (
    !isNonNegativeSafeInt(raw.bytes) ||
    raw.bytes <= 0 ||
    raw.bytes > EXTENSIONS_MAX_ARTIFACT_BYTES
  ) {
    return null;
  }
  if (!isStringMatching(raw.sha256, SHA256)) return null;
  if (!isSafeText(raw.provenance) || !isSafeText(raw.license)) {
    return null;
  }
  const pins = (value: unknown): readonly string[] | null => {
    if (!Array.isArray(value) || value.length > EXTENSIONS_MAX_DEPENDENCY_PINS) return null;
    if (!value.every(isCanonicalExtensionUuid)) return null;
    const list = value as string[];
    if (new Set(list).size !== list.length) return null;
    if (list.includes(raw.releaseId as string)) return null;
    return Object.freeze([...list]);
  };
  const requires = pins(raw.requires);
  const conflicts = pins(raw.conflicts);
  if (requires === null || conflicts === null) return null;
  if (requires.some((id) => conflicts.includes(id))) return null;
  const release: ExtensionCatalogRelease = Object.freeze({
    releaseId: raw.releaseId,
    packageId: raw.packageId,
    serverIds: Object.freeze([...raw.serverIds]),
    loaderIds: Object.freeze([...raw.loaderIds]),
    profile,
    version: raw.version,
    bytes: raw.bytes,
    sha256: raw.sha256,
    requires,
    conflicts,
    provenance: raw.provenance,
    license: raw.license,
  });
  const projection = JSON.stringify({
    packageId: release.packageId,
    releaseId: release.releaseId,
    version: release.version,
    bytes: release.bytes,
    requires: release.requires,
    conflicts: release.conflicts,
  });
  if (Buffer.byteLength(projection, 'utf8') > EXTENSIONS_RELEASE_PROJECTION_MAX_BYTES) return null;
  return release;
};

export const parseExtensionCatalog = (raw: unknown): ExtensionCatalog | null => {
  if (!isRecord(raw) || !hasExactKeys(raw, ['version', 'releases'])) return null;
  if (raw.version !== 1) return null;
  if (!Array.isArray(raw.releases) || raw.releases.length > EXTENSIONS_CATALOG_MAX_RELEASES) {
    return null;
  }
  const releases: ExtensionCatalogRelease[] = [];
  const releaseIds = new Set<string>();
  const assigned = new Map<string, number>();
  const loaderOwners = new Map<string, string>();
  for (const entry of raw.releases) {
    const release = parseRelease(entry);
    if (release === null) return null;
    if (releaseIds.has(release.releaseId)) return null;
    releaseIds.add(release.releaseId);
    for (const serverId of release.serverIds) {
      const count = (assigned.get(serverId) ?? 0) + 1;
      if (count > EXTENSIONS_CATALOG_MAX_ASSIGNED_PER_SERVER) return null;
      assigned.set(serverId, count);
    }
    for (const loaderId of release.loaderIds) {
      const key = `${release.profile.provider}:${loaderId.toLowerCase()}`;
      const owner = loaderOwners.get(key);
      if (owner !== undefined && owner !== release.packageId) return null;
      loaderOwners.set(key, release.packageId);
    }
    releases.push(release);
  }
  return Object.freeze({ version: 1, releases: Object.freeze(releases) });
};

export const parseExtensionDeploymentMarker = (raw: unknown): ExtensionDeploymentMarker | null => {
  if (!isRecord(raw) || !hasExactKeys(raw, ['version', 'installationId'])) return null;
  if (raw.version !== 1 || !isBoundedString(raw.installationId)) return null;
  return Object.freeze({ version: 1, installationId: raw.installationId });
};

const parseBindIdentity = (
  raw: unknown,
): { readonly device: string; readonly inode: string } | null => {
  if (!isRecord(raw) || !hasExactKeys(raw, ['device', 'inode'])) return null;
  if (!isStringMatching(raw.device, DEVICE_INODE) || !isStringMatching(raw.inode, DEVICE_INODE)) {
    return null;
  }
  return Object.freeze({ device: raw.device, inode: raw.inode });
};

export const parseExtensionHostRecord = (raw: unknown): ExtensionHostRecord | null => {
  if (!isRecord(raw)) return null;
  if (
    !hasExactKeys(raw, [
      'version',
      'installationId',
      'serverId',
      'enrollmentId',
      'state',
      'recoveryHold',
      'bindingGeneration',
      'attestedAt',
      'profile',
      'containerId',
      'dataBind',
      'loaderBind',
    ])
  ) {
    return null;
  }
  if (raw.version !== 1) return null;
  if (!isBoundedString(raw.installationId)) return null;
  if (!isCanonicalExtensionUuid(raw.serverId) || !isCanonicalExtensionUuid(raw.enrollmentId)) {
    return null;
  }
  if (raw.state !== 'active' && raw.state !== 'retiring' && raw.state !== 'retired') return null;
  if (typeof raw.recoveryHold !== 'boolean') return null;
  if (!isStringMatching(raw.bindingGeneration, BINDING_GENERATION_PATTERN)) return null;
  if (!isStringMatching(raw.attestedAt, ISO_DATETIME)) return null;
  const profile = parseProfilePin(raw.profile);
  if (profile === null) return null;
  if (!isStringMatching(raw.containerId, CONTAINER_ID)) return null;
  const dataBind = parseBindIdentity(raw.dataBind);
  const loaderBind = parseBindIdentity(raw.loaderBind);
  if (dataBind === null || loaderBind === null) return null;
  return Object.freeze({
    version: 1,
    installationId: raw.installationId,
    serverId: raw.serverId,
    enrollmentId: raw.enrollmentId,
    state: raw.state,
    recoveryHold: raw.recoveryHold,
    bindingGeneration: raw.bindingGeneration,
    attestedAt: raw.attestedAt,
    profile,
    containerId: raw.containerId,
    dataBind,
    loaderBind,
  });
};

const toFileIdentity = (stats: {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}): ExtensionFileIdentity =>
  Object.freeze({
    device: String(stats.dev),
    inode: String(stats.ino),
    size: String(stats.size),
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs,
  });

const sameFileIdentity = (a: ExtensionFileIdentity, b: ExtensionFileIdentity): boolean =>
  a.device === b.device &&
  a.inode === b.inode &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs &&
  a.ctimeMs === b.ctimeMs;

export interface ExtensionsControlOptions {
  /** Expected owner UID for the control root and its records (production: root). */
  readonly expectedUid?: number;
  /** Trusted installation ID source, normally FS_DEPLOYMENT_ID. */
  readonly installationId: string | null;
}

export class ExtensionsControlStore {
  private readonly expectedUid: number;
  private readonly installationId: string | null;

  constructor(
    private readonly controlDir: string | null,
    options: ExtensionsControlOptions = { installationId: null },
  ) {
    this.expectedUid = options.expectedUid ?? 0;
    this.installationId = options.installationId;
  }

  get configured(): boolean {
    return (
      this.controlDir !== null && this.installationId !== null && this.installationId.length > 0
    );
  }

  private async readAnchoredFile(
    relativeSegments: readonly string[],
    maxBytes: number,
  ): Promise<{ text: string; identity: ExtensionFileIdentity; sha256: string } | 'missing'> {
    if (!this.configured || this.controlDir === null) throw controlError();
    const root = this.controlDir;
    let rootStats: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      rootStats = await fs.lstat(root);
    } catch {
      throw controlError();
    }
    if (
      !rootStats.isDirectory() ||
      (rootStats.mode & 0o777) !== 0o750 ||
      rootStats.uid !== this.expectedUid
    ) {
      throw controlError();
    }
    const expectedGid = rootStats.gid;
    let currentPath = root;
    for (let index = 0; index < relativeSegments.length - 1; index += 1) {
      currentPath = path.join(currentPath, relativeSegments[index] ?? '');
      let dirStats: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        dirStats = await fs.lstat(currentPath);
      } catch {
        throw controlError();
      }
      if (
        !dirStats.isDirectory() ||
        (dirStats.mode & 0o777) !== 0o750 ||
        dirStats.uid !== this.expectedUid ||
        dirStats.gid !== expectedGid
      ) {
        throw controlError();
      }
    }
    const leafPath = path.join(root, ...relativeSegments);
    let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
    try {
      handle = await fs.open(leafPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      const before = await handle.stat();
      if (
        !before.isFile() ||
        before.nlink !== 1 ||
        (before.mode & 0o777) !== 0o440 ||
        before.uid !== this.expectedUid ||
        before.gid !== expectedGid ||
        before.size > maxBytes
      ) {
        throw controlError();
      }
      const buffer = Buffer.alloc(maxBytes + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const read = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (read.bytesRead === 0) break;
        offset += read.bytesRead;
      }
      const after = await handle.stat();
      if (
        offset > maxBytes ||
        !after.isFile() ||
        after.nlink !== 1 ||
        (after.mode & 0o777) !== 0o440 ||
        after.uid !== this.expectedUid ||
        after.gid !== expectedGid ||
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs
      ) {
        throw controlError();
      }
      const bytes = buffer.subarray(0, offset);
      const text = bytes.toString('utf8');
      if (!Buffer.from(text, 'utf8').equals(bytes)) throw controlError();
      return {
        text,
        identity: toFileIdentity(after),
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      };
    } catch (error) {
      if (error instanceof ExtensionDomainError) throw error;
      const code = (error as { code?: string }).code;
      if (code === 'ENOENT') return 'missing';
      throw controlError();
    } finally {
      if (handle !== null) await handle.close().catch(() => undefined);
    }
  }

  async loadDeploymentMarker(): Promise<ExtensionDeploymentMarker> {
    if (!this.configured || this.installationId === null) throw controlError();
    const result = await this.readAnchoredFile(
      ['deployment.json'],
      EXTENSIONS_CONTROL_FILE_MAX_BYTES,
    );
    if (result === 'missing') throw controlError();
    let parsed: unknown;
    try {
      parsed = parseExtensionStrictJson(result.text);
    } catch {
      throw controlError();
    }
    const marker = parseExtensionDeploymentMarker(parsed);
    if (marker === null || marker.installationId !== this.installationId) throw controlError();
    return marker;
  }

  async loadCatalog(): Promise<ExtensionsCatalogSnapshot> {
    await this.loadDeploymentMarker();
    const result = await this.readAnchoredFile(['catalog.json'], EXTENSIONS_CATALOG_MAX_BYTES);
    if (result === 'missing') throw controlError();
    let parsed: unknown;
    try {
      parsed = parseExtensionStrictJson(result.text);
    } catch {
      throw controlError();
    }
    const catalog = parseExtensionCatalog(parsed);
    if (catalog === null) throw controlError();
    return Object.freeze({
      catalog,
      sha256: result.sha256,
      fileIdentity: result.identity,
      bytes: Buffer.byteLength(result.text, 'utf8'),
    });
  }

  async verifyCatalogDrift(
    snapshot: ExtensionsCatalogSnapshot,
  ): Promise<'stable' | 'drifted' | 'unavailable'> {
    let current: ExtensionsCatalogSnapshot;
    try {
      current = await this.loadCatalog();
    } catch {
      return 'unavailable';
    }
    if (
      current.sha256 === snapshot.sha256 &&
      sameFileIdentity(current.fileIdentity, snapshot.fileIdentity)
    ) {
      return 'stable';
    }
    return 'drifted';
  }

  async loadEnrollment(serverId: string): Promise<ExtensionCustodyResult> {
    if (!this.configured || this.installationId === null) return { kind: 'unconfigured' };
    if (!isCanonicalExtensionUuid(serverId)) throw controlError();
    const marker = await this.loadDeploymentMarker();
    if (marker.installationId !== this.installationId) throw controlError();
    // Verify the enrollments directory exists as a controlled 0750 directory
    // before treating a missing leaf as positively unenrolled.
    const dirCheck = await this.readAnchoredFile(
      ['enrollments', 'probe.json'],
      EXTENSIONS_CONTROL_FILE_MAX_BYTES,
    ).catch((error: unknown) => {
      if (error instanceof ExtensionDomainError) return 'dir_unavailable' as const;
      return 'dir_unavailable' as const;
    });
    if (dirCheck === 'dir_unavailable') {
      // A missing probe is fine only when the enrollments directory itself is
      // valid; re-check by opening the directory path directly.
      const dir = path.join(this.controlDir ?? '', 'enrollments');
      try {
        const stats = await fs.lstat(dir);
        const rootStats = await fs.lstat(this.controlDir ?? '');
        if (
          !stats.isDirectory() ||
          (stats.mode & 0o777) !== 0o750 ||
          stats.uid !== this.expectedUid ||
          stats.gid !== rootStats.gid
        ) {
          throw controlError();
        }
      } catch (error) {
        if (error instanceof ExtensionDomainError) throw error;
        throw controlError();
      }
    }
    const result = await this.readAnchoredFile(
      ['enrollments', `${serverId}.json`],
      EXTENSIONS_CONTROL_FILE_MAX_BYTES,
    );
    if (result === 'missing') return { kind: 'unenrolled' };
    let parsed: unknown;
    try {
      parsed = parseExtensionStrictJson(result.text);
    } catch {
      throw new ExtensionDomainError(
        409,
        'ExtensionQuarantined',
        'Extension target is quarantined',
      );
    }
    const record = parseExtensionHostRecord(parsed);
    if (
      record === null ||
      record.serverId !== serverId ||
      record.installationId !== this.installationId
    ) {
      throw new ExtensionDomainError(
        409,
        'ExtensionQuarantined',
        'Extension target is quarantined',
      );
    }
    return { kind: 'record', record };
  }
}

/**
 * Retirement evidence embedded in a `server.extension.resolve` audit row
 * (`kind: 'retire'`). Shared by the delete fence and the operator tombstone
 * command so both compare the same tombstone-bound identity fields.
 */
export interface ExtensionRetireEvidence {
  readonly serverId: string;
  readonly installationId: string;
  readonly enrollmentId: string;
  readonly bindingGeneration: string;
  readonly containerId: string;
  readonly profile: ExtensionProfileProvider;
}

export const parseExtensionRetireEvidence = (raw: unknown): ExtensionRetireEvidence | null => {
  if (!isRecord(raw)) return null;
  const { serverId, installationId, enrollmentId, bindingGeneration, containerId, profile } = raw;
  if (!isCanonicalExtensionUuid(serverId) || !isCanonicalExtensionUuid(enrollmentId)) return null;
  if (!isBoundedString(installationId)) return null;
  if (!isStringMatching(bindingGeneration, BINDING_GENERATION_PATTERN)) return null;
  if (!isStringMatching(containerId, CONTAINER_ID)) return null;
  if (profile !== 'paper' && profile !== 'fabric') return null;
  return Object.freeze({
    serverId,
    installationId,
    enrollmentId,
    bindingGeneration,
    containerId,
    profile,
  });
};
