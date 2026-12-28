/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
import type { RestoreContainerInspect } from 'src/docker/docker.service';
import { isCanonicalExtensionUuid } from './extensions-control';
import { parseExtensionsStateRoot } from './extensions-inspector';
import {
  extensionPrestartLoaderDir,
  parseExtensionPrestartBindSource,
} from './extensions-prestart';
import { parseExtensionStrictJson } from './extensions-strict-json';

/**
 * Host disk/inode and project usage probe (design §4). The helper reports the
 * measured counters; the numeric ceilings stay in `extensions.resources.ts`.
 */
export const EXTENSIONS_STORAGE_PROBE_POLICY = 'extensions-storage-probe-v1';
/** Design §4: every one-shot helper container is bounded to ≤25 s. */
export const EXTENSIONS_STORAGE_PROBE_TIMEOUT_MS = 25_000;
export const EXTENSIONS_STORAGE_PROBE_TIMEOUT_SECONDS = 25;
export const EXTENSIONS_STORAGE_PROBE_MEMORY_BYTES = 128 * 1024 * 1024;
export const EXTENSIONS_STORAGE_PROBE_NANO_CPUS = 500_000_000;
export const EXTENSIONS_STORAGE_PROBE_PIDS = 32;
export const EXTENSIONS_STORAGE_PROBE_RECEIPT_MAX_BYTES = 4_096;
export const EXTENSIONS_STORAGE_PROBE_STATE_TARGET = '/state';
export const EXTENSIONS_STORAGE_PROBE_LOADER_TARGET = '/loader';

export type ExtensionStorageProbeRefusal =
  | 'WRITES_DISABLED'
  | 'INVALID_REQUEST'
  | 'PROBE_UNAVAILABLE'
  | 'COUNTERS_UNSUPPORTED'
  | 'CONTAINER_CREATE_FAILED'
  | 'CONTAINER_FAILED'
  | 'CONTAINER_TIMEOUT'
  | 'CONTAINER_IDENTITY_MISMATCH'
  | 'RECEIPT_INVALID'
  | 'RECEIPT_MISMATCH';

export interface ExtensionStorageProbeRequest {
  readonly serverId: string;
  readonly operationId: string;
  readonly stateRoot: string;
  readonly loaderRoot: string;
}

export interface ExtensionStorageProbeReceipt {
  readonly version: 1;
  readonly status: 'OK';
  readonly policy: string;
  readonly serverId: string;
  readonly hostFreeBytes: number;
  readonly hostFreeInodes: number;
  readonly projectUsedBytes: number;
  readonly projectUsedInodes: number;
  readonly loaderEntries: number;
}

export type ExtensionStorageProbeResult =
  | { readonly ok: true; readonly receipt: ExtensionStorageProbeReceipt }
  | { readonly ok: false; readonly refusal: ExtensionStorageProbeRefusal };

export const extensionStorageProbeContainerName = (operationId: string): string =>
  `minepanel-ext-probe-${operationId}`;

export const extensionStorageProbeLabels = (
  request: Pick<ExtensionStorageProbeRequest, 'serverId' | 'operationId'>,
): Readonly<Record<string, string>> =>
  Object.freeze({
    'minepanel.ops': `extensions:${request.operationId}`,
    'minepanel.extension-server': request.serverId,
    'minepanel.extension-policy': EXTENSIONS_STORAGE_PROBE_POLICY,
    'minepanel.extension-verb': 'storage-probe',
  });

export const extensionStorageProbeEnv = (
  request: ExtensionStorageProbeRequest,
): Readonly<Record<string, string>> =>
  Object.freeze({
    FS_STORAGE_PROBE_POLICY: EXTENSIONS_STORAGE_PROBE_POLICY,
    FS_STORAGE_PROBE_SERVER_ID: request.serverId,
    FS_STORAGE_PROBE_STATE_ROOT: EXTENSIONS_STORAGE_PROBE_STATE_TARGET,
    FS_STORAGE_PROBE_LOADER_ROOT: EXTENSIONS_STORAGE_PROBE_LOADER_TARGET,
    FS_STORAGE_PROBE_DEADLINE_SECONDS: String(EXTENSIONS_STORAGE_PROBE_TIMEOUT_SECONDS),
  });

/** Both project roots are read-only: the probe never writes to either tree. */
export const extensionStorageProbeBinds = (request: ExtensionStorageProbeRequest): string[] => [
  `${request.stateRoot}:${EXTENSIONS_STORAGE_PROBE_STATE_TARGET}:ro`,
  `${request.loaderRoot}:${EXTENSIONS_STORAGE_PROBE_LOADER_TARGET}:ro`,
];

/**
 * Builds the typed probe request from committed context. The loader root is
 * derived exactly like the prestart scan; the state root is the canonical
 * host mount (never a request-supplied path).
 */
export const buildExtensionStorageProbeRequest = (input: {
  readonly serverId: string;
  readonly operationId: string;
  readonly provider: 'paper' | 'fabric';
  readonly stateRootRaw: string | undefined;
  readonly bindSourceRaw: string | undefined;
}): ExtensionStorageProbeRequest | null => {
  if (!isCanonicalExtensionUuid(input.serverId)) return null;
  if (!isCanonicalExtensionUuid(input.operationId)) return null;
  const stateRoot = parseExtensionsStateRoot(input.stateRootRaw);
  if (stateRoot === null) return null;
  const bindSource = parseExtensionPrestartBindSource(input.bindSourceRaw);
  if (bindSource === null) return null;
  return {
    serverId: input.serverId,
    operationId: input.operationId,
    stateRoot,
    loaderRoot: extensionPrestartLoaderDir({
      bindSource,
      serverId: input.serverId,
      provider: input.provider,
    }),
  };
};

const LOADER_SUBDIR_SUFFIXES = ['plugins', 'mods'] as const;

/** Ensures the loader root is exactly `<bindSource>/<serverId>/<plugins|mods>`. */
export const isExtensionStorageProbeLoaderRoot = (
  loaderRoot: string,
  serverId: string,
): boolean => {
  if (!isCanonicalExtensionUuid(serverId)) return false;
  if (parseExtensionPrestartBindSource(loaderRoot) === null) return false;
  return LOADER_SUBDIR_SUFFIXES.some((suffix) => loaderRoot.endsWith(`/${serverId}/${suffix}`));
};

export const isValidExtensionStorageProbeRequest = (
  request: ExtensionStorageProbeRequest,
): boolean =>
  isCanonicalExtensionUuid(request.serverId) &&
  isCanonicalExtensionUuid(request.operationId) &&
  parseExtensionsStateRoot(request.stateRoot) === request.stateRoot &&
  isExtensionStorageProbeLoaderRoot(request.loaderRoot, request.serverId);

/** Bounded helper receipt parser: exact keys, non-negative safe integers only. */
const RECEIPT_KEYS = [
  'version',
  'status',
  'policy',
  'serverId',
  'hostFreeBytes',
  'hostFreeInodes',
  'projectUsedBytes',
  'projectUsedInodes',
  'loaderEntries',
];

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};

const parseReceiptCount = (record: Record<string, unknown>, key: string): number | null => {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
};

export const parseExtensionStorageProbeReceiptLine = (text: string): string | null => {
  if (text.length > EXTENSIONS_STORAGE_PROBE_RECEIPT_MAX_BYTES) return null;
  const line = text
    .split('\n')
    .map((value) => value.replace(/^\d{4}-\d\d-\d\dT\S+\s/u, '').trim())
    .filter((value) => value.startsWith('{'))
    .at(-1);
  return line ?? null;
};

export type ExtensionStorageProbeReceiptParse =
  | { readonly kind: 'ok'; readonly receipt: ExtensionStorageProbeReceipt }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'invalid' };

export const parseExtensionStorageProbeReceipt = (
  line: string,
  request: ExtensionStorageProbeRequest,
): ExtensionStorageProbeReceiptParse => {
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
  if (parsed.version !== 1 || parsed.policy !== EXTENSIONS_STORAGE_PROBE_POLICY) {
    return { kind: 'invalid' };
  }
  if (parsed.serverId !== request.serverId) return { kind: 'invalid' };
  const hostFreeBytes = parseReceiptCount(parsed, 'hostFreeBytes');
  const hostFreeInodes = parseReceiptCount(parsed, 'hostFreeInodes');
  const projectUsedBytes = parseReceiptCount(parsed, 'projectUsedBytes');
  const projectUsedInodes = parseReceiptCount(parsed, 'projectUsedInodes');
  const loaderEntries = parseReceiptCount(parsed, 'loaderEntries');
  if (
    hostFreeBytes === null ||
    hostFreeInodes === null ||
    projectUsedBytes === null ||
    projectUsedInodes === null ||
    loaderEntries === null
  ) {
    return { kind: 'invalid' };
  }
  return {
    kind: 'ok',
    receipt: {
      version: 1,
      status: 'OK',
      policy: EXTENSIONS_STORAGE_PROBE_POLICY,
      serverId: request.serverId,
      hostFreeBytes,
      hostFreeInodes,
      projectUsedBytes,
      projectUsedInodes,
      loaderEntries,
    },
  };
};

export const EXTENSIONS_STORAGE_PROBE_HELPER_REFUSALS = [
  'INVALID_REQUEST',
  'STATE_UNAVAILABLE',
  'LOADER_UNAVAILABLE',
  'COUNTERS_UNSUPPORTED',
  'STATFS_FAILED',
  'UNSAFE_ENTRY',
  'ENTRY_LIMIT',
  'READ_FAILED',
  'SCAN_TIMEOUT',
] as const;

export const isKnownStorageProbeHelperRefusal = (reason: string): boolean =>
  EXTENSIONS_STORAGE_PROBE_HELPER_REFUSALS.some((candidate) => candidate === reason);

/**
 * Maps a helper measurement refusal to the typed probe refusal. A filesystem
 * that cannot report its counters is its own fail-closed reason; every other
 * unmeasurable case is `PROBE_UNAVAILABLE`. Never an "assume ok".
 */
export const mapStorageProbeHelperRefusal = (reason: string): ExtensionStorageProbeRefusal => {
  if (reason === 'COUNTERS_UNSUPPORTED' || reason === 'STATFS_FAILED') {
    return 'COUNTERS_UNSUPPORTED';
  }
  if (reason === 'INVALID_REQUEST') return 'INVALID_REQUEST';
  return 'PROBE_UNAVAILABLE';
};

const exactlyMounts = (inspect: RestoreContainerInspect, binds: readonly string[]): boolean => {
  if (inspect.mounts.length !== binds.length) return false;
  for (const bind of binds) {
    const parts = bind.split(':');
    if (parts.length !== 3) return false;
    const source = parts[0] ?? '';
    const destination = parts[1] ?? '';
    const mode = parts[2] ?? '';
    if (source.length === 0 || destination.length === 0 || mode !== 'ro') return false;
    const mount = inspect.mounts.find((candidate) => candidate.destination === destination);
    if (mount === undefined) return false;
    if (mount.source !== source || mount.rw) return false;
  }
  return true;
};

/**
 * Post-exit identity proof for the one-shot probe container: pinned image,
 * exact labels, exactly the two read-only project mounts and a stopped
 * container (no network, socket, DB or game path).
 */
export const verifyExtensionStorageProbeInspect = (
  inspect: RestoreContainerInspect,
  input: {
    readonly image: string;
    readonly labels: Readonly<Record<string, string>>;
    readonly binds: readonly string[];
  },
): boolean => {
  if (inspect.running) return false;
  if (inspect.image !== input.image) return false;
  for (const [key, value] of Object.entries(input.labels)) {
    if (inspect.labels[key] !== value) return false;
  }
  return exactlyMounts(inspect, input.binds);
};
