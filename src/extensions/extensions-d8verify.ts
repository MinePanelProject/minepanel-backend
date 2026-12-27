/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
import path from 'node:path';
import type { RestoreContainerInspect } from 'src/docker/docker.service';
import { isCanonicalExtensionUuid } from './extensions-control';
import { parseExtensionStrictJson } from './extensions-strict-json';

/**
 * Narrow pair-dirfd D-8 verification policy (design §4). The one-shot helper
 * `verify-pair` mode opens only the exact pair directory `:ro`; the backend
 * never opens the long-lived helper store, takes the shared helper flock or
 * mounts game data.
 */
export const EXTENSIONS_D8_VERIFY_POLICY = 'extensions-d8-verify-v1';
/** Design §4: backup verification ≤5 min under the operation fence. */
export const EXTENSIONS_D8_VERIFY_DEADLINE_SECONDS = 120;
export const EXTENSIONS_D8_VERIFY_TIMEOUT_MS = 125_000;
export const EXTENSIONS_D8_VERIFY_MEMORY_BYTES = 128 * 1024 * 1024;
export const EXTENSIONS_D8_VERIFY_NANO_CPUS = 500_000_000;
export const EXTENSIONS_D8_VERIFY_PIDS = 32;
export const EXTENSIONS_D8_VERIFY_RECEIPT_MAX_BYTES = 4_096;
export const EXTENSIONS_D8_VERIFY_PAIR_TARGET = '/pair';

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const DIGITS_PATTERN = /^[0-9]{1,20}$/u;
const VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,64}$/u;

export const parseExtensionD8BackupRoot = (raw: string | undefined): string | null => {
  if (raw === undefined || raw.length === 0 || raw !== raw.trim()) return null;
  if (!path.isAbsolute(raw) || raw === '/' || raw.endsWith('/')) return null;
  if (raw.split(/[\\/]+/u).some((segment) => segment === '.' || segment === '..')) return null;
  return path.resolve(raw) === raw ? raw : null;
};

/** Exact D-8 pair directory `<backupRoot>/v1/<serverId>/<backupId>`. */
export const extensionD8PairDirHost = (input: {
  readonly backupRoot: string;
  readonly serverId: string;
  readonly backupId: string;
}): string | null => {
  const root = parseExtensionD8BackupRoot(input.backupRoot);
  if (root === null) return null;
  if (!isCanonicalExtensionUuid(input.serverId) || !isCanonicalExtensionUuid(input.backupId)) {
    return null;
  }
  return `${root}/v1/${input.serverId}/${input.backupId}`;
};

export interface ExtensionD8VerifyRequest {
  readonly serverId: string;
  readonly backupId: string;
  readonly enrollmentId: string;
  readonly operationId: string;
  readonly minecraftVersion: string;
  readonly archiveBytes: number;
  readonly sourceBytes: number;
  readonly largestFileBytes: number;
  readonly entries: number;
  readonly archiveSha256: string;
  readonly manifestSha256: string;
  readonly pairDirHost: string;
}

const positiveSafe = (value: number): boolean => Number.isSafeInteger(value) && value >= 1;

export const isValidExtensionD8VerifyRequest = (request: ExtensionD8VerifyRequest): boolean => {
  if (
    !isCanonicalExtensionUuid(request.serverId) ||
    !isCanonicalExtensionUuid(request.backupId) ||
    !isCanonicalExtensionUuid(request.enrollmentId) ||
    !isCanonicalExtensionUuid(request.operationId)
  ) {
    return false;
  }
  if (!VERSION_PATTERN.test(request.minecraftVersion)) return false;
  if (
    !positiveSafe(request.archiveBytes) ||
    !positiveSafe(request.sourceBytes) ||
    !positiveSafe(request.largestFileBytes) ||
    !positiveSafe(request.entries)
  ) {
    return false;
  }
  if (!positiveSafe(request.archiveBytes) || request.archiveBytes > 10_000_000_000) return false;
  if (!positiveSafe(request.sourceBytes) || request.sourceBytes > 30_000_000_000) return false;
  if (
    !positiveSafe(request.largestFileBytes) ||
    request.largestFileBytes > 2 * 1024 * 1024 * 1024
  ) {
    return false;
  }
  if (!positiveSafe(request.entries) || request.entries > 100_000) return false;
  if (!SHA256_PATTERN.test(request.archiveSha256) || !SHA256_PATTERN.test(request.manifestSha256)) {
    return false;
  }
  const suffix = `/v1/${request.serverId}/${request.backupId}`;
  if (!request.pairDirHost.endsWith(suffix)) return false;
  const root = request.pairDirHost.slice(0, request.pairDirHost.length - suffix.length);
  return parseExtensionD8BackupRoot(root) === root;
};

export const extensionD8VerifyContainerName = (operationId: string): string =>
  `minepanel-ext-d8verify-${operationId}`;

export const extensionD8VerifyLabels = (
  request: Pick<ExtensionD8VerifyRequest, 'serverId' | 'backupId' | 'enrollmentId' | 'operationId'>,
): Readonly<Record<string, string>> =>
  Object.freeze({
    'minepanel.ops': `extensions:${request.operationId}`,
    'minepanel.extension-server': request.serverId,
    'minepanel.extension-policy': EXTENSIONS_D8_VERIFY_POLICY,
    'minepanel.extension-verb': 'verify-pair',
    'minepanel.extension-backup': request.backupId,
    'minepanel.extension-enrollment': request.enrollmentId,
  });

export const extensionD8VerifyEnv = (
  request: ExtensionD8VerifyRequest,
): Readonly<Record<string, string>> =>
  Object.freeze({
    FS_VERIFY_POLICY: EXTENSIONS_D8_VERIFY_POLICY,
    FS_VERIFY_SERVER_ID: request.serverId,
    FS_VERIFY_BACKUP_ID: request.backupId,
    FS_VERIFY_ENROLLMENT_ID: request.enrollmentId,
    FS_VERIFY_OPERATION_ID: request.operationId,
    FS_VERIFY_MINECRAFT_VERSION: request.minecraftVersion,
    FS_VERIFY_ARCHIVE_BYTES: String(request.archiveBytes),
    FS_VERIFY_SOURCE_BYTES: String(request.sourceBytes),
    FS_VERIFY_LARGEST_FILE_BYTES: String(request.largestFileBytes),
    FS_VERIFY_ENTRIES: String(request.entries),
    FS_VERIFY_ARCHIVE_SHA256: request.archiveSha256,
    FS_VERIFY_MANIFEST_SHA256: request.manifestSha256,
    FS_VERIFY_PAIR_DIR: EXTENSIONS_D8_VERIFY_PAIR_TARGET,
    FS_VERIFY_DEADLINE_SECONDS: String(EXTENSIONS_D8_VERIFY_DEADLINE_SECONDS),
  });

/** Only the exact pair directory is mounted, read-only, at `/pair`. */
export const extensionD8VerifyPairBind = (pairDirHost: string): string =>
  `${pairDirHost}:${EXTENSIONS_D8_VERIFY_PAIR_TARGET}:ro`;

const exactlyOneMount = (inspect: RestoreContainerInspect, bind: string): boolean => {
  const parts = bind.split(':');
  if (parts.length !== 3) return false;
  const source = parts[0] ?? '';
  const destination = parts[1] ?? '';
  const mode = parts[2] ?? '';
  if (source.length === 0 || destination.length === 0 || mode !== 'ro') return false;
  if (inspect.mounts.length !== 1) return false;
  const mount = inspect.mounts[0];
  return (
    mount !== undefined &&
    mount.source === source &&
    mount.destination === destination &&
    mount.rw === false
  );
};

export const verifyExtensionD8VerifyInspect = (
  inspect: RestoreContainerInspect,
  input: {
    readonly image: string;
    readonly labels: Readonly<Record<string, string>>;
    readonly bind: string;
  },
): boolean => {
  if (inspect.running) return false;
  if (inspect.image !== input.image) return false;
  for (const [key, value] of Object.entries(input.labels)) {
    if (inspect.labels[key] !== value) return false;
  }
  return exactlyOneMount(inspect, input.bind);
};

export interface ExtensionD8VerifyReceipt {
  readonly version: 1;
  readonly status: 'OK';
  readonly policy: string;
  readonly serverId: string;
  readonly backupId: string;
  readonly enrollmentId: string;
  readonly operationId: string;
  readonly archiveBytes: number;
  readonly sourceBytes: number;
  readonly largestFileBytes: number;
  readonly entries: number;
  readonly archiveDevice: string;
  readonly archiveInode: string;
  readonly manifestDevice: string;
  readonly manifestInode: string;
}

export type ExtensionD8VerifyReceiptParse =
  | { readonly kind: 'ok'; readonly receipt: ExtensionD8VerifyReceipt }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'invalid' };

const RECEIPT_KEYS = [
  'version',
  'status',
  'policy',
  'serverId',
  'backupId',
  'enrollmentId',
  'operationId',
  'archiveBytes',
  'sourceBytes',
  'largestFileBytes',
  'entries',
  'archiveDevice',
  'archiveInode',
  'manifestDevice',
  'manifestInode',
] as const;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};

export const parseExtensionD8VerifyReceiptLine = (text: string): string | null => {
  if (text.length > EXTENSIONS_D8_VERIFY_RECEIPT_MAX_BYTES) return null;
  const line = text
    .split('\n')
    .map((value) => value.replace(/^\d{4}-\d\d-\d\dT\S+\s/u, '').trim())
    .filter((value) => value.startsWith('{'))
    .at(-1);
  return line ?? null;
};

export const parseExtensionD8VerifyPolicyRefusal = (text: string): string | null => {
  const line = parseExtensionD8VerifyReceiptLine(text);
  if (line === null) return null;
  let parsed: unknown;
  try {
    parsed = parseExtensionStrictJson(line);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) return null;
  if (parsed.status !== 'REFUSED') return null;
  const reason = parsed.reason;
  if (typeof reason !== 'string' || !/^[A-Z0-9_]{1,64}$/u.test(reason)) return null;
  return reason;
};

const receiptString = (record: Record<string, unknown>, key: string): string | null => {
  const value = record[key];
  return typeof value === 'string' ? value : null;
};

const receiptCount = (record: Record<string, unknown>, key: string): number | null => {
  const value = record[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;
};

/**
 * Strict receipt parser: exact key set, policy and full request binding
 * (server/backup/enrollment/operation ids and counter identity). Paths,
 * digests or extra fields are refused.
 */
export const parseExtensionD8VerifyReceipt = (
  line: string,
  request: ExtensionD8VerifyRequest,
): ExtensionD8VerifyReceiptParse => {
  let parsed: unknown;
  try {
    parsed = parseExtensionStrictJson(line);
  } catch {
    return { kind: 'invalid' };
  }
  if (!isPlainRecord(parsed)) return { kind: 'invalid' };
  const status = typeof parsed.status === 'string' ? parsed.status : null;
  if (status === 'REFUSED') {
    const reason = parsed.reason;
    if (typeof reason !== 'string' || !/^[A-Z0-9_]{1,64}$/u.test(reason)) {
      return { kind: 'invalid' };
    }
    return { kind: 'refused', reason };
  }
  if (status !== 'OK') return { kind: 'invalid' };
  if (!hasExactKeys(parsed, RECEIPT_KEYS)) return { kind: 'invalid' };
  if (parsed.version !== 1 || parsed.policy !== EXTENSIONS_D8_VERIFY_POLICY) {
    return { kind: 'invalid' };
  }
  if (
    parsed.serverId !== request.serverId ||
    parsed.backupId !== request.backupId ||
    parsed.enrollmentId !== request.enrollmentId ||
    parsed.operationId !== request.operationId
  ) {
    return { kind: 'invalid' };
  }
  const archiveBytes = receiptCount(parsed, 'archiveBytes');
  const sourceBytes = receiptCount(parsed, 'sourceBytes');
  const largestFileBytes = receiptCount(parsed, 'largestFileBytes');
  const entries = receiptCount(parsed, 'entries');
  if (
    archiveBytes !== request.archiveBytes ||
    sourceBytes !== request.sourceBytes ||
    largestFileBytes !== request.largestFileBytes ||
    entries !== request.entries
  ) {
    return { kind: 'invalid' };
  }
  const archiveDevice = receiptString(parsed, 'archiveDevice');
  const archiveInode = receiptString(parsed, 'archiveInode');
  const manifestDevice = receiptString(parsed, 'manifestDevice');
  const manifestInode = receiptString(parsed, 'manifestInode');
  if (
    archiveDevice === null ||
    archiveInode === null ||
    manifestDevice === null ||
    manifestInode === null ||
    !DIGITS_PATTERN.test(archiveDevice) ||
    !DIGITS_PATTERN.test(archiveInode) ||
    !DIGITS_PATTERN.test(manifestDevice) ||
    !DIGITS_PATTERN.test(manifestInode)
  ) {
    return { kind: 'invalid' };
  }
  return {
    kind: 'ok',
    receipt: {
      version: 1,
      status: 'OK',
      policy: EXTENSIONS_D8_VERIFY_POLICY,
      serverId: request.serverId,
      backupId: request.backupId,
      enrollmentId: request.enrollmentId,
      operationId: request.operationId,
      archiveBytes,
      sourceBytes,
      largestFileBytes,
      entries,
      archiveDevice,
      archiveInode,
      manifestDevice,
      manifestInode,
    },
  };
};

/**
 * Helper refusal classification: policy/IO/timeout reasons mean the reader
 * could not conclude (backend `ExtensionUnavailable`), while missing/changed
 * pair or artifact mismatch reasons mean the stored evidence is contradictory
 * (`ExtensionBackupRequired`).
 */
export const extensionD8VerifyHelperRefusalIsUnavailable = (reason: string): boolean =>
  reason === 'INVALID_REQUEST' ||
  reason === 'PAIR_UNAVAILABLE' ||
  reason === 'PAIR_UNSAFE' ||
  reason === 'VERIFY_TIMEOUT' ||
  reason === 'PAIR_IO';
