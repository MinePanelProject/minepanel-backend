/* eslint-disable anti-slop/no-runtime-typeof */
import crypto from 'node:crypto';
import { promises as fs, constants as fsConstants, type Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { EventMetadata } from 'src/db/schema';
import {
  type ExtensionsBootSnapshot,
  parseExtensionsControlDir,
  resolveExtensionsBootSnapshot,
} from './extensions.config';
import { ExtensionDomainError } from './extensions.errors';
import {
  isSupportedExtensionProfile,
  profileProviderForServerProvider,
  SUPPORTED_EXTENSION_PROFILES,
} from './extensions.profiles';
import { EXTENSIONS_MAX_ENROLLED, EXTENSIONS_MAX_LOADER_ENTRIES } from './extensions.resources';
import {
  type ExtensionHostRecord,
  type ExtensionProfilePin,
  type ExtensionProfileProvider,
  ExtensionsControlStore,
  isCanonicalExtensionUuid,
  parseExtensionHostRecord,
} from './extensions-control';
import {
  extensionPrestartLoaderDir,
  parseExtensionPrestartBindSource,
} from './extensions-prestart';

export const EXTENSIONS_MAINTENANCE_VERBS = [
  'enroll',
  'rebaseline',
  'retire',
  'tombstone',
  'drain',
] as const;
export type ExtensionsMaintenanceVerb = (typeof EXTENSIONS_MAINTENANCE_VERBS)[number];

export const EXTENSIONS_MAINTENANCE_DATABASE_URL_ENV = 'EXTENSIONS_MAINTENANCE_DATABASE_URL';
export const EXTENSIONS_MAINTENANCE_DEFAULT_DRAIN_BATCH = 4;
export const EXTENSIONS_MAINTENANCE_MAX_DRAIN_BATCH = 16;
export const EXTENSIONS_MAINTENANCE_TICKET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u;
export const EXTENSIONS_MAINTENANCE_ACTOR_ID = 'extensions-maintenance';
export const EXTENSIONS_MAINTENANCE_MAX_LOADER_SCAN = EXTENSIONS_MAX_LOADER_ENTRIES;
export const EXTENSIONS_MAINTENANCE_MAX_ENROLLED = EXTENSIONS_MAX_ENROLLED;
export const EXTENSIONS_MAINTENANCE_EVIDENCE_MAX_BYTES = 4_096;
export const EXTENSIONS_MAINTENANCE_MAX_STATE_ENTRIES = 4_096;

/**
 * Typed operator-command refusals. Every verb maps a failure to exactly one
 * of these codes; there is no fallback to a weaker path. Exit codes:
 * `0` ok, `2` usage, `3` policy/precondition refusal, `4` flag/write-path
 * gate, `5` environment/database/custody unavailable.
 */
export const EXTENSIONS_MAINTENANCE_REFUSALS = [
  'USAGE',
  'CONFIG_REQUIRED',
  'CONFIG_INVALID',
  'WRITES_DISABLED',
  'CUSTODY_NOT_ROOT',
  'CUSTODY_UNAVAILABLE',
  'CUSTODY_MISMATCH',
  'DATABASE_ROLE_INSUFFICIENT',
  'DATABASE_UNAVAILABLE',
  'SERVER_NOT_FOUND',
  'SERVER_NOT_STOPPED',
  'PROFILE_UNSUPPORTED',
  'TARGET_CHANGED',
  'TARGET_UNAVAILABLE',
  'ALREADY_ENROLLED',
  'NOT_ENROLLED',
  'ENROLLMENT_MISMATCH',
  'LOADER_DIR_INVALID',
  'EXECUTABLE_INVENTORY_PRESENT',
  'LOADER_INVENTORY_MISMATCH',
  'OPERATION_ACTIVE',
  'BACKUP_REQUIRED',
  'INSUFFICIENT_RESOURCES',
  'STATE_DIR_UNSAFE',
  'ESCROW_INVALID',
  'ESCROW_FAILED',
  'TOMBSTONE_PRESENT',
  'RETIREMENT_REQUIRED',
  'READBACK_MISMATCH',
  'IO_FAILED',
  'UNKNOWN',
] as const;
export type ExtensionsMaintenanceRefusal = (typeof EXTENSIONS_MAINTENANCE_REFUSALS)[number];

export const extensionsMaintenanceExitCode = (refusal: ExtensionsMaintenanceRefusal): number => {
  if (refusal === 'USAGE') return 2;
  if (refusal === 'WRITES_DISABLED') return 4;
  if (
    refusal === 'CUSTODY_NOT_ROOT' ||
    refusal === 'CUSTODY_UNAVAILABLE' ||
    refusal === 'DATABASE_UNAVAILABLE' ||
    refusal === 'TARGET_UNAVAILABLE' ||
    refusal === 'ESCROW_FAILED' ||
    refusal === 'READBACK_MISMATCH' ||
    refusal === 'IO_FAILED' ||
    refusal === 'UNKNOWN'
  ) {
    return 5;
  }
  return 3;
};

export class ExtensionsMaintenanceError extends Error {
  readonly refusal: ExtensionsMaintenanceRefusal;
  readonly exitCode: number;

  constructor(refusal: ExtensionsMaintenanceRefusal) {
    super(refusal);
    this.name = 'ExtensionsMaintenanceError';
    this.refusal = refusal;
    this.exitCode = extensionsMaintenanceExitCode(refusal);
  }
}

export const refuseExtensionsMaintenance = (refusal: ExtensionsMaintenanceRefusal): never => {
  throw new ExtensionsMaintenanceError(refusal);
};

export interface ExtensionsMaintenanceEnrollCommand {
  readonly verb: 'enroll';
  readonly serverId: string;
  readonly ticket: string;
}

export interface ExtensionsMaintenanceRebaselineCommand {
  readonly verb: 'rebaseline';
  readonly serverId: string;
  readonly ticket: string;
}

export interface ExtensionsMaintenanceRetireCommand {
  readonly verb: 'retire';
  readonly serverId: string;
  readonly ticket: string;
  readonly backupId: string;
  readonly custodyDir: string;
}

export interface ExtensionsMaintenanceTombstoneCommand {
  readonly verb: 'tombstone';
  readonly serverId: string;
  readonly ticket: string;
}

export interface ExtensionsMaintenanceDrainCommand {
  readonly verb: 'drain';
  readonly limit: number;
}

export type ExtensionsMaintenanceCommand =
  | ExtensionsMaintenanceEnrollCommand
  | ExtensionsMaintenanceRebaselineCommand
  | ExtensionsMaintenanceRetireCommand
  | ExtensionsMaintenanceTombstoneCommand
  | ExtensionsMaintenanceDrainCommand;

export type ExtensionsMaintenanceParse =
  | { readonly kind: 'command'; readonly command: ExtensionsMaintenanceCommand }
  | { readonly kind: 'help' }
  | { readonly kind: 'usage'; readonly reason: string };

const FLAG_NAMES = ['server', 'ticket', 'backup-id', 'custody-dir', 'limit'] as const;

const isVerb = (value: string): value is ExtensionsMaintenanceVerb =>
  EXTENSIONS_MAINTENANCE_VERBS.some((verb) => verb === value);

const parseFlagValues = (
  argv: readonly string[],
):
  | { readonly ok: true; readonly values: Readonly<Record<string, string>> }
  | { readonly ok: false } => {
  const values: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? '';
    if (!token.startsWith('--') || token.length <= 2) return { ok: false };
    const name = token.slice(2);
    if (!FLAG_NAMES.some((flag) => flag === name)) return { ok: false };
    if (Object.hasOwn(values, name)) return { ok: false };
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) return { ok: false };
    values[name] = value;
    index += 1;
  }
  return { ok: true, values: Object.freeze(values) };
};

const parseDrainLimit = (raw: string): number | null => {
  if (!/^[1-9][0-9]?$/u.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > EXTENSIONS_MAINTENANCE_MAX_DRAIN_BATCH) {
    return null;
  }
  return value;
};

/**
 * Parses the operator CLI argv. Argument shape and value errors are usage
 * refusals (exit 2) and never touch the database, custody or Docker.
 */
export const parseExtensionsMaintenanceArgs = (
  argv: readonly string[],
): ExtensionsMaintenanceParse => {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    return { kind: 'help' };
  }
  const verb = argv[0];
  if (verb === undefined || !isVerb(verb)) return { kind: 'usage', reason: 'unknown_verb' };
  const parsed = parseFlagValues(argv.slice(1));
  if (!parsed.ok) return { kind: 'usage', reason: 'invalid_flags' };
  const values = parsed.values;
  if (verb === 'drain') {
    if (
      Object.hasOwn(values, 'server') ||
      Object.hasOwn(values, 'ticket') ||
      Object.hasOwn(values, 'backup-id') ||
      Object.hasOwn(values, 'custody-dir')
    ) {
      return { kind: 'usage', reason: 'invalid_flags' };
    }
    const rawLimit = values.limit;
    if (rawLimit === undefined) {
      return {
        kind: 'command',
        command: { verb: 'drain', limit: EXTENSIONS_MAINTENANCE_DEFAULT_DRAIN_BATCH },
      };
    }
    const limit = parseDrainLimit(rawLimit);
    if (limit === null) return { kind: 'usage', reason: 'invalid_limit' };
    return { kind: 'command', command: { verb: 'drain', limit } };
  }
  if (Object.hasOwn(values, 'limit')) return { kind: 'usage', reason: 'invalid_flags' };
  const serverId = values.server;
  if (serverId === undefined || !isCanonicalExtensionUuid(serverId)) {
    return { kind: 'usage', reason: 'invalid_server' };
  }
  const ticket = values.ticket;
  if (ticket === undefined || !EXTENSIONS_MAINTENANCE_TICKET_PATTERN.test(ticket)) {
    return { kind: 'usage', reason: 'invalid_ticket' };
  }
  if (verb === 'retire') {
    const backupId = values['backup-id'];
    if (backupId === undefined || !isCanonicalExtensionUuid(backupId)) {
      return { kind: 'usage', reason: 'invalid_backup_id' };
    }
    const custodyDir = values['custody-dir'];
    const canonicalCustodyDir =
      custodyDir === undefined ? null : parseExtensionsControlDir(custodyDir);
    if (canonicalCustodyDir === null) {
      return { kind: 'usage', reason: 'invalid_custody_dir' };
    }
    return {
      kind: 'command',
      command: { verb: 'retire', serverId, ticket, backupId, custodyDir: canonicalCustodyDir },
    };
  }
  if (Object.hasOwn(values, 'backup-id') || Object.hasOwn(values, 'custody-dir')) {
    return { kind: 'usage', reason: 'invalid_flags' };
  }
  if (verb === 'enroll') return { kind: 'command', command: { verb: 'enroll', serverId, ticket } };
  if (verb === 'rebaseline') {
    return { kind: 'command', command: { verb: 'rebaseline', serverId, ticket } };
  }
  return { kind: 'command', command: { verb: 'tombstone', serverId, ticket } };
};

export const extensionsMaintenanceUsage = (): string =>
  [
    'usage: bun run extensions:maintenance <verb> [flags]',
    '  enroll     --server <uuid> --ticket <ticket>',
    '  rebaseline --server <uuid> --ticket <ticket>',
    '  retire     --server <uuid> --ticket <ticket> --backup-id <uuid> --custody-dir <dir>',
    '  tombstone  --server <uuid> --ticket <ticket>',
    '  drain      [--limit <1..16>]',
    'Environment: EXTENSIONS_MAINTENANCE_DATABASE_URL, FS_DEPLOYMENT_ID,',
    '  SERVER_EXTENSIONS_CONTROL_DIR, SERVER_EXTENSIONS_STATE_DIR, MC_DATA_BIND_SOURCE',
    '  (or MC_DATA_PATH); drain requires the effective extension write path enabled.',
  ].join('\n');

export interface ExtensionsMaintenanceEnvSource {
  get(key: string): string | undefined;
}

export interface ExtensionsMaintenanceEnv {
  readonly databaseUrl: string;
  readonly installationId: string;
  readonly controlDir: string;
  readonly stateDir: string;
  readonly bindSource: string;
  readonly boot: ExtensionsBootSnapshot;
}

export const resolveExtensionsMaintenanceBoot = (
  env: ExtensionsMaintenanceEnvSource,
): ExtensionsBootSnapshot => resolveExtensionsBootSnapshot(env);

const parsePostgresUrl = (raw: string): string | null => {
  if (raw.trim().length === 0 || raw.trim() !== raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') return null;
  if (parsed.hostname.length === 0) return null;
  return raw;
};

const parseInstallationId = (raw: string): string | null => {
  if (raw.length === 0 || raw.length > 128 || raw !== raw.trim()) return null;
  for (const character of raw) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || /\s/u.test(character)) return null;
  }
  return raw;
};

/**
 * Resolves and validates the operator environment. Missing values are
 * `CONFIG_REQUIRED`; invalid values are `CONFIG_INVALID`. No value (never the
 * database URL) is interpolated into a refusal.
 */
export const resolveExtensionsMaintenanceEnv = (
  env: ExtensionsMaintenanceEnvSource,
): ExtensionsMaintenanceEnv => {
  const requireValue = (key: string): string => {
    const value = env.get(key);
    if (value === undefined || value.trim().length === 0) {
      throw new ExtensionsMaintenanceError('CONFIG_REQUIRED');
    }
    return value;
  };
  const databaseUrl = parsePostgresUrl(requireValue(EXTENSIONS_MAINTENANCE_DATABASE_URL_ENV));
  if (databaseUrl === null) throw new ExtensionsMaintenanceError('CONFIG_INVALID');
  const rawInstallation = env.get('FS_DEPLOYMENT_ID');
  if (rawInstallation === undefined || rawInstallation.length === 0) {
    throw new ExtensionsMaintenanceError('CONFIG_REQUIRED');
  }
  const installationId = parseInstallationId(rawInstallation);
  if (installationId === null) throw new ExtensionsMaintenanceError('CONFIG_INVALID');
  const controlDir = parseExtensionsControlDir(requireValue('SERVER_EXTENSIONS_CONTROL_DIR'));
  if (controlDir === null) throw new ExtensionsMaintenanceError('CONFIG_INVALID');
  const stateDir = parseExtensionsControlDir(requireValue('SERVER_EXTENSIONS_STATE_DIR'));
  if (stateDir === null) throw new ExtensionsMaintenanceError('CONFIG_INVALID');
  const rawBind = env.get('MC_DATA_BIND_SOURCE') ?? env.get('MC_DATA_PATH');
  if (rawBind === undefined || rawBind.trim().length === 0) {
    throw new ExtensionsMaintenanceError('CONFIG_REQUIRED');
  }
  const bindSource = parseExtensionPrestartBindSource(rawBind);
  if (bindSource === null) throw new ExtensionsMaintenanceError('CONFIG_INVALID');
  return Object.freeze({
    databaseUrl,
    installationId,
    controlDir,
    stateDir,
    bindSource,
    boot: resolveExtensionsBootSnapshot(env),
  });
};

export interface ExtensionsMaintenanceContainerRun {
  readonly id: string;
  readonly managedLabel: string | null;
  readonly serverIdLabel: string | null;
  readonly status: string;
  readonly running: boolean;
  readonly paused: boolean;
  readonly restarting: boolean;
  readonly dead: boolean;
  readonly pid: number;
  readonly restartPolicyName: string;
  readonly startedAt: string;
  readonly finishedAt: string;
}

export type ExtensionsMaintenanceContainerInspect =
  | { readonly kind: 'ok'; readonly run: ExtensionsMaintenanceContainerRun }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'unavailable' };

export interface ExtensionsMaintenanceContainerProbe {
  inspectRun(containerId: string): Promise<ExtensionsMaintenanceContainerInspect>;
}

export type ExtensionsMaintenanceHostRecordRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'record'; readonly record: ExtensionHostRecord }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'mismatch' };

export const readExtensionsMaintenanceHostRecord = async (input: {
  readonly controlDir: string;
  readonly installationId: string;
  readonly expectedUid: number;
  readonly serverId: string;
}): Promise<ExtensionsMaintenanceHostRecordRead> => {
  const store = new ExtensionsControlStore(input.controlDir, {
    installationId: input.installationId,
    expectedUid: input.expectedUid,
  });
  try {
    await store.loadDeploymentMarker();
    const result = await store.loadEnrollment(input.serverId);
    if (result.kind === 'record') return { kind: 'record', record: result.record };
    if (result.kind === 'unenrolled') return { kind: 'absent' };
    return { kind: 'unavailable' };
  } catch (error) {
    if (error instanceof ExtensionDomainError && error.code === 'ExtensionQuarantined') {
      return { kind: 'mismatch' };
    }
    return { kind: 'unavailable' };
  }
};

/**
 * Atomic control-record publication (design §2.1): write the temp file inside
 * the validated `enrollments/` directory, fsync it, seal mode 0440 with the
 * control root GID, rename over the leaf and fsync the directory. Refuses any
 * root/directory that is not the expected `0750` uid-owned layout.
 */
export const writeExtensionsMaintenanceHostRecord = async (input: {
  readonly controlDir: string;
  readonly expectedUid: number;
  readonly record: ExtensionHostRecord;
}): Promise<void> => {
  const record = input.record;
  if (parseExtensionHostRecord(record) === null) refuseExtensionsMaintenance('CUSTODY_MISMATCH');
  let rootStats: Stats | undefined;
  try {
    rootStats = await fs.lstat(input.controlDir);
  } catch {
    refuseExtensionsMaintenance('CUSTODY_UNAVAILABLE');
  }
  if (
    rootStats === undefined ||
    !rootStats.isDirectory() ||
    (rootStats.mode & 0o777) !== 0o750 ||
    rootStats.uid !== input.expectedUid
  ) {
    refuseExtensionsMaintenance('CUSTODY_UNAVAILABLE');
  }
  if (rootStats === undefined) return refuseExtensionsMaintenance('CUSTODY_UNAVAILABLE');
  const rootGid = rootStats.gid;
  const enrollmentsDir = path.join(input.controlDir, 'enrollments');
  try {
    const dirStats = await fs.lstat(enrollmentsDir);
    if (
      !dirStats.isDirectory() ||
      (dirStats.mode & 0o777) !== 0o750 ||
      dirStats.uid !== input.expectedUid ||
      dirStats.gid !== rootGid
    ) {
      refuseExtensionsMaintenance('CUSTODY_UNAVAILABLE');
    }
  } catch (error) {
    if (error instanceof ExtensionsMaintenanceError) throw error;
    refuseExtensionsMaintenance('CUSTODY_UNAVAILABLE');
  }
  const bytes = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
  if (bytes.length > 4_096) refuseExtensionsMaintenance('CUSTODY_MISMATCH');
  const leaf = path.join(enrollmentsDir, `${record.serverId}.json`);
  const temp = path.join(
    enrollmentsDir,
    `.${record.serverId}.json.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`,
  );
  let handle: FileHandle | null = null;
  try {
    handle = await fs.open(temp, 'wx', 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.chmod(temp, 0o440);
    const sealed = await fs.stat(temp);
    if (sealed.uid !== input.expectedUid || sealed.gid !== rootGid) {
      await fs.chown(temp, input.expectedUid, rootGid);
    }
    const sealedHandle = await fs.open(temp, 'r');
    try {
      await sealedHandle.sync();
    } finally {
      await sealedHandle.close();
    }
    await fs.rename(temp, leaf);
    const dirHandle = await fs.open(enrollmentsDir, 'r');
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch (error) {
    if (handle !== null) await handle.close().catch(() => undefined);
    await fs.unlink(temp).catch(() => undefined);
    if (error instanceof ExtensionsMaintenanceError) throw error;
    refuseExtensionsMaintenance('IO_FAILED');
  }
};

export interface ExtensionsMaintenanceLoaderEntry {
  readonly name: string;
  readonly regular: boolean;
  readonly oneLink: boolean;
  readonly executable: boolean;
  readonly sizeBytes: number;
  readonly packageId: string | null;
}

export type ExtensionsMaintenanceLoaderScan =
  | { readonly kind: 'missing' }
  | { readonly kind: 'unsafe' }
  | { readonly kind: 'overflow' }
  | { readonly kind: 'ok'; readonly entries: readonly ExtensionsMaintenanceLoaderEntry[] };

const MANAGED_LEAF_PATTERN =
  /^mp-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.jar$/u;

/**
 * Bounded loader-directory scan (≤256 entries, no link following): returns
 * the raw entry shape only, so each verb applies its own inventory rule
 * (enroll/retire require an empty tree, rebaseline verifies exact leaves).
 */
export const scanExtensionsMaintenanceLoaderDir = async (
  loaderDir: string,
): Promise<ExtensionsMaintenanceLoaderScan> => {
  let dirStats: Stats;
  try {
    dirStats = await fs.lstat(loaderDir);
  } catch (error) {
    // SAFETY: Node filesystem errors carry an optional string code.
    const code = (error as { code?: string }).code;
    return code === 'ENOENT' ? { kind: 'missing' } : { kind: 'unsafe' };
  }
  if (!dirStats.isDirectory() || dirStats.isSymbolicLink()) return { kind: 'unsafe' };
  let names: string[];
  try {
    names = await fs.readdir(loaderDir);
  } catch {
    return { kind: 'unsafe' };
  }
  if (names.length > EXTENSIONS_MAINTENANCE_MAX_LOADER_SCAN) return { kind: 'overflow' };
  const entries: ExtensionsMaintenanceLoaderEntry[] = [];
  for (const name of names.sort((a, b) => a.localeCompare(b))) {
    let stats: Stats;
    try {
      stats = await fs.lstat(path.join(loaderDir, name));
    } catch {
      return { kind: 'unsafe' };
    }
    const match = MANAGED_LEAF_PATTERN.exec(name);
    entries.push({
      name,
      regular: stats.isFile() && !stats.isSymbolicLink(),
      oneLink: stats.isFile() && stats.nlink === 1,
      executable: stats.isFile() && (stats.mode & 0o111) !== 0,
      sizeBytes: stats.isFile() ? stats.size : 0,
      packageId: match?.[1] ?? null,
    });
  }
  return { kind: 'ok', entries };
};

export interface ExtensionsMaintenanceBindIdentity {
  readonly device: string;
  readonly inode: string;
}

export type ExtensionsMaintenanceDirIdentity =
  | { readonly kind: 'ok'; readonly bind: ExtensionsMaintenanceBindIdentity }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unsafe' };

export const statExtensionsMaintenanceDir = async (
  dir: string,
): Promise<ExtensionsMaintenanceDirIdentity> => {
  let stats: Stats;
  try {
    stats = await fs.lstat(dir);
  } catch (error) {
    // SAFETY: Node filesystem errors carry an optional string code.
    const code = (error as { code?: string }).code;
    return code === 'ENOENT' ? { kind: 'missing' } : { kind: 'unsafe' };
  }
  if (!stats.isDirectory() || stats.isSymbolicLink()) return { kind: 'unsafe' };
  return { kind: 'ok', bind: { device: String(stats.dev), inode: String(stats.ino) } };
};

export const verifyExtensionsMaintenanceLiveJar = async (input: {
  readonly loaderDir: string;
  readonly entryName: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}): Promise<boolean> => {
  const target = path.join(input.loaderDir, input.entryName);
  const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;
  let handle: FileHandle | null = null;
  try {
    handle = await fs.open(target, flags);
    const before = await handle.stat();
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      (before.mode & 0o111) !== 0 ||
      before.size !== input.sizeBytes
    ) {
      return false;
    }
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.alloc(65_536);
    let offset = 0;
    for (;;) {
      const read = await handle.read(buffer, 0, buffer.length, offset);
      if (read.bytesRead === 0) break;
      hash.update(buffer.subarray(0, read.bytesRead));
      offset += read.bytesRead;
      if (offset > input.sizeBytes) return false;
    }
    const after = await handle.stat();
    if (
      offset !== input.sizeBytes ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    ) {
      return false;
    }
    return hash.digest('hex') === input.sha256;
  } catch {
    return false;
  } finally {
    if (handle !== null) await handle.close().catch(() => undefined);
  }
};

export interface ExtensionsMaintenanceInventoryItem {
  readonly packageId: string;
  readonly releaseId: string;
  readonly digest: string;
  readonly sizeBytes: number;
  readonly state: string;
  readonly liveLeaf: string;
}

export const extensionsMaintenanceSetRevision = (input: {
  readonly enrollmentId: string;
  readonly bindingGeneration: string;
  readonly profile: string;
  readonly items: readonly ExtensionsMaintenanceInventoryItem[];
}): string => {
  const lines = [...input.items]
    .sort((a, b) =>
      a.packageId === b.packageId
        ? a.liveLeaf.localeCompare(b.liveLeaf)
        : a.packageId.localeCompare(b.packageId),
    )
    .map(
      (item) =>
        `${item.packageId}\t${item.releaseId}\t${item.digest}\t${item.sizeBytes}\t${item.state}\t${item.liveLeaf}`,
    );
  return crypto
    .createHash('sha256')
    .update(
      [
        'minepanel.extension-set.v1',
        input.enrollmentId,
        input.bindingGeneration,
        input.profile,
        ...lines,
      ].join('\n'),
      'utf8',
    )
    .digest('hex');
};

export interface ExtensionsMaintenanceProfileDecision {
  readonly provider: ExtensionProfileProvider;
  readonly profile: ExtensionProfilePin;
}

export const extensionMaintenanceProfile = (
  provider: string,
  minecraftVersion: string,
): ExtensionsMaintenanceProfileDecision | null => {
  const mapped = profileProviderForServerProvider(provider);
  if (mapped === null) return null;
  const profile = SUPPORTED_EXTENSION_PROFILES[mapped];
  if (!isSupportedExtensionProfile(profile)) return null;
  if (minecraftVersion !== profile.minecraftVersion) return null;
  return { provider: mapped, profile };
};

export const extensionMaintenanceLoaderDir = (input: {
  readonly bindSource: string;
  readonly serverId: string;
  readonly provider: ExtensionProfileProvider;
}): string => extensionPrestartLoaderDir(input);

export interface ExtensionsMaintenanceResolveAuditMeta {
  readonly kind: 'enroll' | 'rebaseline' | 'retire';
  readonly phase?: 'hold' | 'release';
  readonly ticket: string;
  readonly record: ExtensionHostRecord;
  readonly backupId?: string;
}

export const extensionsMaintenanceResolveMetadata = (
  input: ExtensionsMaintenanceResolveAuditMeta,
): EventMetadata => {
  const base: EventMetadata = {
    kind: input.kind,
    ticket: input.ticket,
    serverId: input.record.serverId,
    installationId: input.record.installationId,
    enrollmentId: input.record.enrollmentId,
    bindingGeneration: input.record.bindingGeneration,
    containerId: input.record.containerId,
    profile: input.record.profile.provider,
  };
  const withPhase: EventMetadata =
    input.phase === undefined ? base : { ...base, phase: input.phase };
  return input.backupId === undefined ? withPhase : { ...withPhase, backupId: input.backupId };
};
