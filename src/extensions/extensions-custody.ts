/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
import type { RestoreContainerInspect } from 'src/docker/docker.service';
import { EXTENSIONS_MAX_JAR_BYTES } from './extensions.resources';
import { isCanonicalExtensionUuid } from './extensions-control';
import { parseExtensionsStateRoot } from './extensions-inspector';
import { parseExtensionStrictJson } from './extensions-strict-json';

/** Typed helper custody contract (design §2.1): `custody <verb>`. */
export const EXTENSIONS_CUSTODY_POLICY = 'extensions-custody-v1';

export const EXTENSIONS_CUSTODY_VERBS = ['intake', 'verify', 'journal', 'publish'] as const;
export type ExtensionCustodyVerb = (typeof EXTENSIONS_CUSTODY_VERBS)[number];

/** Base custody verbs accepted by `ExtensionsCustodyService.run()` only. */
export const EXTENSIONS_CUSTODY_BASE_VERBS = ['intake', 'verify', 'journal'] as const;
export type ExtensionCustodyBaseVerb = (typeof EXTENSIONS_CUSTODY_BASE_VERBS)[number];

/** Pre-effect durable phases this boundary may journal (publish ends SUCCEEDED). */
export const EXTENSIONS_CUSTODY_PHASES = [
  'ADMITTED',
  'STAGED',
  'PUBLISH_INTENT',
  'RUNNING',
] as const;
export type ExtensionCustodyPhase = (typeof EXTENSIONS_CUSTODY_PHASES)[number];

/** Terminal phase the publish verb records in the journal and receipt. */
export const EXTENSIONS_CUSTODY_PUBLISH_PHASE = 'SUCCEEDED' as const;

/** Typed publish action set shared with the helper boundary (design §3). */
export const EXTENSIONS_CUSTODY_ACTIONS = [
  'install',
  'update',
  'enable',
  'disable',
  'remove',
  'rollback',
] as const;
export type ExtensionCustodyAction = (typeof EXTENSIONS_CUSTODY_ACTIONS)[number];

/** Design §4: stage/publish ≤90 s, bounded helper ≤128 MiB / 0.5 vCPU / 32 PIDs. */
export const EXTENSIONS_CUSTODY_TIMEOUT_MS = 20_000;
export const EXTENSIONS_CUSTODY_TIMEOUT_SECONDS = 20;
export const EXTENSIONS_CUSTODY_MEMORY_BYTES = 128 * 1024 * 1024;
export const EXTENSIONS_CUSTODY_NANO_CPUS = 500_000_000;
export const EXTENSIONS_CUSTODY_PIDS = 32;
export const EXTENSIONS_CUSTODY_RECEIPT_MAX_BYTES = 4_096;

export const EXTENSIONS_CUSTODY_INBOX_TARGET = '/inbox';
export const EXTENSIONS_CUSTODY_STATE_TARGET = '/state';
export const EXTENSIONS_CUSTODY_LIVE_TARGET = '/loader';
export const EXTENSIONS_CUSTODY_MAX_LIVE_ENTRIES = 256;
export const EXTENSIONS_CUSTODY_MAX_EXPECTED_LIVE = 24;

export const SERVER_EXTENSIONS_INBOX_DIR_ENV = 'SERVER_EXTENSIONS_INBOX_DIR';
export const EXTENSIONS_CUSTODY_EXPECTED_LIVE_ENV = 'FS_CUSTODY_EXPECTED_LIVE';

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const DIGITS_PATTERN = /^[0-9]{1,20}$/u;
const LIVE_LEAF_PATTERN =
  /^mp-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.jar$/u;
const IMAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*@sha256:[0-9a-f]{64}$/u;

export type ExtensionCustodyRefusal =
  | 'WRITES_DISABLED'
  | 'INVALID_REQUEST'
  | 'OPERATION_NOT_FOUND'
  | 'OPERATION_STALE'
  | 'HOST_CUSTODY'
  | 'AUTHORITY_LOST'
  | 'APPROVAL_REQUIRED'
  | 'CATALOG_STALE'
  | 'CATALOG_UNAVAILABLE'
  | 'CUSTODY_DIRS_UNAVAILABLE'
  | 'DB_UNAVAILABLE'
  | 'HELPER_UNAVAILABLE'
  | 'CONTAINER_CREATE_FAILED'
  | 'CONTAINER_FAILED'
  | 'CONTAINER_TIMEOUT'
  | 'CONTAINER_IDENTITY_MISMATCH'
  | 'RECEIPT_INVALID'
  | 'RECEIPT_MISMATCH'
  | 'DIGEST_MISMATCH'
  | 'CUSTODY_UNSAFE'
  | 'SLOT_EXISTS'
  | 'SLOT_MISSING'
  | 'JOURNAL_REFUSED'
  | 'LIVE_TREE_REFUSED'
  | 'INSUFFICIENT_RESOURCES'
  | 'EFFECT_UNCERTAIN'
  | 'CUSTODY_IO_FAILED'
  | 'HOST_DRAIN'
  | 'LEASE_EXPIRED'
  | 'TARGET_CHANGED'
  | 'TARGET_BUSY'
  | 'WORKER_LANE'
  | 'PROBE_UNAVAILABLE'
  | 'BACKUP_REQUIRED'
  | 'PRE_START_IDENTITY_MISMATCH';

export interface ExtensionCustodyFingerprint {
  readonly leaf: string;
  readonly inode: string;
  readonly device: string;
  readonly bytes: number;
  readonly sha256: string;
}

/** One expected sibling leaf of the complete anchored live pre-state. */
export interface ExtensionCustodyExpectedLiveLeaf {
  readonly leaf: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ExtensionCustodyRequest {
  readonly verb: ExtensionCustodyVerb;
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly operationId: string;
  readonly packageId: string;
  readonly releaseId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly phase: ExtensionCustodyPhase;
  readonly expected: ExtensionCustodyFingerprint | null;
  readonly actual: ExtensionCustodyFingerprint | null;
  readonly inboxRoot: string | null;
  readonly stateRoot: string;
}

/**
 * Trusted publish request (design §3 action table): the typed action, the
 * target enabled state, the expected previous live orientation (null when the
 * slot is disabled/absent) and the attested loader bind identity. Roots are
 * daemon-host paths used only to build the read-write mounts; the helper
 * always sees the fixed container targets.
 */
export interface ExtensionCustodyPublishFields {
  readonly action: ExtensionCustodyAction;
  readonly targetEnabled: boolean;
  readonly previous: ExtensionCustodyFingerprint | null;
  /** Complete expected live pre-state excluding the target leaf (design §3). */
  readonly expectedLive: readonly ExtensionCustodyExpectedLiveLeaf[];
  readonly liveRoot: string;
  readonly liveDevice: string;
  readonly liveInode: string;
  readonly targetState: 'stopped';
}

export interface ExtensionCustodyPublishRequest
  extends Omit<ExtensionCustodyRequest, 'verb' | 'phase'>,
    ExtensionCustodyPublishFields {
  readonly verb: 'publish';
  readonly phase: typeof EXTENSIONS_CUSTODY_PUBLISH_PHASE;
}

export interface ExtensionCustodyInboxReceipt {
  readonly kind: 'intake';
  readonly version: 1;
  readonly status: 'OK';
  readonly policy: string;
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly operationId: string;
  readonly packageId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly inode: string;
  readonly device: string;
  /**
   * `created` = this call sealed a new store leaf; `verified` = the exact
   * content-addressed leaf already existed (rollback, re-apply, retry after a
   * failed publish) and was verified without rewriting it. Nothing else.
   */
  readonly store: 'created' | 'verified';
  readonly journal: 'written' | 'verified';
  readonly phase: ExtensionCustodyPhase;
}

export interface ExtensionCustodyVerifyReceipt {
  readonly kind: 'verify';
  readonly version: 1;
  readonly status: 'OK';
  readonly policy: string;
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly operationId: string;
  readonly packageId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly inode: string;
  readonly device: string;
  readonly store: 'verified';
}

export interface ExtensionCustodyJournalReceipt {
  readonly kind: 'journal';
  readonly version: 1;
  readonly status: 'OK';
  readonly policy: string;
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly operationId: string;
  readonly packageId: string;
  readonly journal: 'written' | 'verified';
  readonly phase: ExtensionCustodyPhase;
}

export interface ExtensionCustodyPublishReceipt {
  readonly kind: 'publish';
  readonly version: 1;
  readonly status: 'OK';
  readonly policy: string;
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly operationId: string;
  readonly packageId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly inode: string;
  readonly device: string;
  readonly entries: number;
  readonly journal: 'written';
  readonly phase: 'SUCCEEDED';
}

export type ExtensionCustodyReceipt =
  | ExtensionCustodyInboxReceipt
  | ExtensionCustodyVerifyReceipt
  | ExtensionCustodyJournalReceipt
  | ExtensionCustodyPublishReceipt;

export type ExtensionCustodyResult =
  | { readonly ok: true; readonly receipt: ExtensionCustodyReceipt }
  | {
      readonly ok: false;
      readonly refusal: ExtensionCustodyRefusal;
      readonly helperReason?: string;
    };

export const parseExtensionCustodyImage = (raw: string | undefined): string | null => {
  if (raw === undefined) return null;
  if (raw !== raw.trim()) return null;
  if (!IMAGE_PATTERN.test(raw)) return null;
  return raw;
};

export const parseExtensionCustodyRoot = (raw: string | undefined): string | null => {
  const parsed = parseExtensionsStateRoot(raw);
  if (parsed === null || parsed === '/') return null;
  return parsed;
};

export const isExtensionCustodyVerb = (value: unknown): value is ExtensionCustodyVerb =>
  typeof value === 'string' && EXTENSIONS_CUSTODY_VERBS.some((verb) => verb === value);

export const isExtensionCustodyBaseVerb = (value: unknown): value is ExtensionCustodyBaseVerb =>
  typeof value === 'string' && EXTENSIONS_CUSTODY_BASE_VERBS.some((verb) => verb === value);

export const isExtensionCustodyPhase = (value: unknown): value is ExtensionCustodyPhase =>
  typeof value === 'string' && EXTENSIONS_CUSTODY_PHASES.some((phase) => phase === value);

const isValidFingerprint = (fingerprint: ExtensionCustodyFingerprint | null): boolean => {
  if (fingerprint === null) return true;
  return (
    LIVE_LEAF_PATTERN.test(fingerprint.leaf) &&
    DIGITS_PATTERN.test(fingerprint.inode) &&
    DIGITS_PATTERN.test(fingerprint.device) &&
    Number.isSafeInteger(fingerprint.bytes) &&
    fingerprint.bytes > 0 &&
    fingerprint.bytes <= EXTENSIONS_MAX_JAR_BYTES &&
    SHA256_PATTERN.test(fingerprint.sha256)
  );
};

export const isValidExtensionCustodyRequest = (request: ExtensionCustodyRequest): boolean => {
  if (!isExtensionCustodyVerb(request.verb)) return false;
  if (
    !isCanonicalExtensionUuid(request.serverId) ||
    !isCanonicalExtensionUuid(request.enrollmentId) ||
    !isCanonicalExtensionUuid(request.operationId) ||
    !isCanonicalExtensionUuid(request.packageId) ||
    !isCanonicalExtensionUuid(request.releaseId)
  ) {
    return false;
  }
  if (!SHA256_PATTERN.test(request.sha256)) return false;
  if (
    !Number.isSafeInteger(request.bytes) ||
    request.bytes <= 0 ||
    request.bytes > EXTENSIONS_MAX_JAR_BYTES
  ) {
    return false;
  }
  if (!isExtensionCustodyPhase(request.phase)) return false;
  if (!isValidFingerprint(request.expected) || !isValidFingerprint(request.actual)) return false;
  const stateRoot = parseExtensionCustodyRoot(request.stateRoot);
  if (stateRoot === null || stateRoot !== request.stateRoot) return false;
  if (request.inboxRoot === null) return request.verb !== 'intake';
  const inboxRoot = parseExtensionCustodyRoot(request.inboxRoot);
  if (inboxRoot === null || inboxRoot !== request.inboxRoot) return false;
  return inboxRoot !== stateRoot;
};

export const isExtensionCustodyAction = (value: unknown): value is ExtensionCustodyAction =>
  typeof value === 'string' && EXTENSIONS_CUSTODY_ACTIONS.some((action) => action === value);

const isValidExpectedLive = (
  expectedLive: readonly ExtensionCustodyExpectedLiveLeaf[],
  targetLeaf: string,
): boolean => {
  if (!Array.isArray(expectedLive) || expectedLive.length > EXTENSIONS_CUSTODY_MAX_EXPECTED_LIVE) {
    return false;
  }
  const seen = new Set<string>();
  for (const entry of expectedLive) {
    if (
      !LIVE_LEAF_PATTERN.test(entry.leaf) ||
      entry.leaf === targetLeaf ||
      seen.has(entry.leaf) ||
      !SHA256_PATTERN.test(entry.sha256) ||
      !Number.isSafeInteger(entry.bytes) ||
      entry.bytes <= 0 ||
      entry.bytes > EXTENSIONS_MAX_JAR_BYTES
    ) {
      return false;
    }
    seen.add(entry.leaf);
  }
  return true;
};

export const isValidExtensionCustodyPublishRequest = (
  request: ExtensionCustodyPublishRequest,
): boolean => {
  const base: ExtensionCustodyRequest = {
    ...request,
    phase: 'RUNNING',
  };
  if (!isValidExtensionCustodyRequest(base)) return false;
  if (request.verb !== 'publish' || request.phase !== EXTENSIONS_CUSTODY_PUBLISH_PHASE) {
    return false;
  }
  if (!isExtensionCustodyAction(request.action)) return false;
  if (request.targetState !== 'stopped') return false;
  if (request.inboxRoot !== null) return false;
  if (request.expected !== null || request.actual !== null) return false;
  if (!isValidFingerprint(request.previous)) return false;
  const liveRoot = parseExtensionCustodyRoot(request.liveRoot);
  if (liveRoot === null || liveRoot !== request.liveRoot) return false;
  if (liveRoot === request.stateRoot) return false;
  if (!DIGITS_PATTERN.test(request.liveDevice) || !DIGITS_PATTERN.test(request.liveInode)) {
    return false;
  }
  const leaf = `mp-${request.packageId}.jar`;
  if (request.previous !== null && request.previous.leaf !== leaf) return false;
  if (!isValidExpectedLive(request.expectedLive, leaf)) return false;
  if (request.action === 'install' && (request.targetEnabled || request.previous !== null)) {
    return false;
  }
  if (request.action === 'enable' && (!request.targetEnabled || request.previous !== null)) {
    return false;
  }
  if (request.action === 'disable' && (request.targetEnabled || request.previous === null)) {
    return false;
  }
  if (request.action === 'update' && request.targetEnabled !== (request.previous !== null)) {
    return false;
  }
  return true;
};

/** Read-write loader bind plus the private off-tree state root (no inbox). */
export const extensionCustodyPublishBinds = (
  request: ExtensionCustodyPublishRequest,
): readonly string[] =>
  Object.freeze([
    `${request.liveRoot}:${EXTENSIONS_CUSTODY_LIVE_TARGET}:rw`,
    `${request.stateRoot}:${EXTENSIONS_CUSTODY_STATE_TARGET}:rw`,
  ]);

export const extensionCustodyPublishEnv = (
  request: ExtensionCustodyPublishRequest,
): Readonly<Record<string, string>> =>
  Object.freeze({
    ...extensionCustodyEnv({
      serverId: request.serverId,
      enrollmentId: request.enrollmentId,
      operationId: request.operationId,
      packageId: request.packageId,
      releaseId: request.releaseId,
      sha256: request.sha256,
      bytes: request.bytes,
      phase: request.phase,
      expected: request.expected,
      actual: request.actual,
    }),
    FS_CUSTODY_LIVE_ROOT: EXTENSIONS_CUSTODY_LIVE_TARGET,
    FS_CUSTODY_LIVE_DEVICE: request.liveDevice,
    FS_CUSTODY_LIVE_INODE: request.liveInode,
    FS_CUSTODY_ACTION: request.action,
    FS_CUSTODY_TARGET_ENABLED: request.targetEnabled ? 'true' : 'false',
    FS_CUSTODY_TARGET_STATE: request.targetState,
    ...fingerprintEnv('FS_CUSTODY_PREVIOUS', request.previous),
    [EXTENSIONS_CUSTODY_EXPECTED_LIVE_ENV]: request.expectedLive
      .map((entry) => `${entry.leaf}:${entry.sha256}:${entry.bytes}`)
      .join(','),
  });

export const extensionCustodyContainerName = (operationId: string): string =>
  `minepanel-ext-custody-${operationId}`;

export const extensionCustodyLabels = (
  request: Pick<ExtensionCustodyRequest, 'serverId' | 'operationId' | 'verb'>,
): Readonly<Record<string, string>> =>
  Object.freeze({
    'minepanel.ops': `extensions:${request.operationId}`,
    'minepanel.extension-server': request.serverId,
    'minepanel.extension-policy': EXTENSIONS_CUSTODY_POLICY,
    'minepanel.extension-verb': request.verb,
  });

/** Exact read-only inbox leaf plus the private off-tree state root. */
export const extensionCustodyBinds = (request: ExtensionCustodyRequest): readonly string[] => {
  const stateBind = `${request.stateRoot}:${EXTENSIONS_CUSTODY_STATE_TARGET}:rw`;
  if (request.verb !== 'intake') return Object.freeze([stateBind]);
  if (request.inboxRoot === null) return Object.freeze([]);
  const inboxBind = `${request.inboxRoot}/${request.releaseId}.jar:${EXTENSIONS_CUSTODY_INBOX_TARGET}/${request.releaseId}.jar:ro`;
  return Object.freeze([inboxBind, stateBind]);
};

const fingerprintEnv = (prefix: string, fingerprint: ExtensionCustodyFingerprint | null) => {
  if (fingerprint === null) return {};
  return {
    [`${prefix}_LEAF`]: fingerprint.leaf,
    [`${prefix}_INODE`]: fingerprint.inode,
    [`${prefix}_DEVICE`]: fingerprint.device,
    [`${prefix}_BYTES`]: String(fingerprint.bytes),
    [`${prefix}_SHA256`]: fingerprint.sha256,
  };
};

export type ExtensionCustodyEnvFields = Pick<
  ExtensionCustodyRequest,
  | 'serverId'
  | 'enrollmentId'
  | 'operationId'
  | 'packageId'
  | 'releaseId'
  | 'sha256'
  | 'bytes'
  | 'expected'
  | 'actual'
> & { readonly phase: string };

export const extensionCustodyEnv = (
  request: ExtensionCustodyEnvFields,
): Readonly<Record<string, string>> =>
  Object.freeze({
    FS_CUSTODY_POLICY: EXTENSIONS_CUSTODY_POLICY,
    FS_CUSTODY_SERVER_ID: request.serverId,
    FS_CUSTODY_ENROLLMENT_ID: request.enrollmentId,
    FS_CUSTODY_OPERATION_ID: request.operationId,
    FS_CUSTODY_PACKAGE_ID: request.packageId,
    FS_CUSTODY_RELEASE_ID: request.releaseId,
    FS_CUSTODY_SHA256: request.sha256,
    FS_CUSTODY_BYTES: String(request.bytes),
    FS_CUSTODY_PHASE: request.phase,
    ...fingerprintEnv('FS_CUSTODY_EXPECTED', request.expected),
    ...fingerprintEnv('FS_CUSTODY_ACTUAL', request.actual),
    FS_CUSTODY_DEADLINE_SECONDS: String(EXTENSIONS_CUSTODY_TIMEOUT_SECONDS),
  });

const mountParts = (
  bind: string,
): { readonly source: string; readonly destination: string; readonly mode: string } | null => {
  const firstColon = bind.indexOf(':');
  const lastColon = bind.lastIndexOf(':');
  if (firstColon <= 0 || lastColon <= firstColon) return null;
  const source = bind.slice(0, firstColon);
  const destination = bind.slice(firstColon + 1, lastColon);
  const mode = bind.slice(lastColon + 1);
  if (source.length === 0 || destination.length === 0) return null;
  if (mode !== 'ro' && mode !== 'rw') return null;
  return { source, destination, mode };
};

/**
 * Pre-start / post-exit helper container identity proof: pinned image digest,
 * exact labels, exact read-write/read-only mounts and the exact helper env
 * contract (no unexpected `FS_` variable), in the required lifecycle status.
 */
export const verifyExtensionCustodyInspect = (
  inspect: RestoreContainerInspect,
  input: {
    readonly image: string;
    readonly labels: Readonly<Record<string, string>>;
    readonly binds: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly status: 'created' | 'exited';
  },
): boolean => {
  if (inspect.running) return false;
  if (inspect.status !== input.status) return false;
  if (inspect.image !== input.image) return false;
  for (const [key, value] of Object.entries(input.labels)) {
    if (inspect.labels[key] !== value) return false;
  }
  for (const [key, value] of Object.entries(input.env)) {
    if (inspect.env[key] !== value) return false;
  }
  for (const key of Object.keys(inspect.env)) {
    if (key.startsWith('FS_') && !Object.hasOwn(input.env, key)) return false;
  }
  if (inspect.mounts.length !== input.binds.length) return false;
  for (const bind of input.binds) {
    const parts = mountParts(bind);
    if (parts === null) return false;
    const mount = inspect.mounts.find((entry) => entry.destination === parts.destination);
    if (mount === undefined) return false;
    if (mount.source !== parts.source) return false;
    if (mount.rw !== (parts.mode === 'rw')) return false;
  }
  return true;
};

const parseReceiptString = (record: Record<string, unknown>, key: string): string | null => {
  const value = record[key];
  return typeof value === 'string' ? value : null;
};

const parseReceiptCount = (record: Record<string, unknown>, key: string): number | null => {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return null;
  return value;
};

export const parseExtensionCustodyReceiptLine = (text: string): string | null => {
  if (text.length > EXTENSIONS_CUSTODY_RECEIPT_MAX_BYTES) return null;
  const line = text
    .split('\n')
    .map((value) => value.replace(/^\d{4}-\d\d-\d\dT\S+\s/u, '').trim())
    .filter((value) => value.startsWith('{'))
    .at(-1);
  return line ?? null;
};

export const parseExtensionCustodyPolicyRefusal = (text: string): string | null => {
  const line = parseExtensionCustodyReceiptLine(text);
  if (line === null) return null;
  let parsed: unknown;
  try {
    parsed = parseExtensionStrictJson(line);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  // SAFETY: parseExtensionStrictJson returned a non-array object (checked
  // above); only the two receipt string fields are read.
  const record = parsed as Record<string, unknown>;
  if (parseReceiptString(record, 'status') !== 'REFUSED') return null;
  const reason = parseReceiptString(record, 'reason');
  if (reason === null || !/^[A-Z0-9_]{1,64}$/u.test(reason)) return null;
  return reason;
};

const INTAKE_RECEIPT_KEYS = [
  'version',
  'status',
  'verb',
  'policy',
  'serverId',
  'enrollmentId',
  'operationId',
  'packageId',
  'sha256',
  'bytes',
  'inode',
  'device',
  'store',
  'journal',
  'phase',
];
const VERIFY_RECEIPT_KEYS = [
  'version',
  'status',
  'verb',
  'policy',
  'serverId',
  'enrollmentId',
  'operationId',
  'packageId',
  'sha256',
  'bytes',
  'inode',
  'device',
  'store',
];
const JOURNAL_RECEIPT_KEYS = [
  'version',
  'status',
  'verb',
  'policy',
  'serverId',
  'enrollmentId',
  'operationId',
  'packageId',
  'journal',
  'phase',
];
const PUBLISH_RECEIPT_KEYS = [
  'version',
  'status',
  'verb',
  'policy',
  'serverId',
  'enrollmentId',
  'operationId',
  'packageId',
  'sha256',
  'bytes',
  'inode',
  'device',
  'entries',
  'journal',
  'phase',
];

const hasExactKeySet = (record: Record<string, unknown>, keys: readonly string[]): boolean => {
  const actual = Object.keys(record);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(record, key));
};

export type ExtensionCustodyReceiptParse =
  | { readonly kind: 'ok'; readonly receipt: ExtensionCustodyReceipt }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'invalid' };

/**
 * Strict receipt parser: exact per-verb key set, canonical binding to the
 * request (server/enrollment/op/package/digest/bytes/phase) and canonical
 * `written|verified` journal states. No filesystem path is ever accepted.
 */
export const parseExtensionCustodyReceipt = (
  line: string,
  request: ExtensionCustodyRequest | ExtensionCustodyPublishRequest,
): ExtensionCustodyReceiptParse => {
  let parsed: unknown;
  try {
    parsed = parseExtensionStrictJson(line);
  } catch {
    return { kind: 'invalid' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { kind: 'invalid' };
  }
  // SAFETY: parseExtensionStrictJson returned a non-array object (checked
  // above); every field is read through the parseReceipt* guards and the
  // exact key set below.
  const record = parsed as Record<string, unknown>;
  const status = parseReceiptString(record, 'status');
  if (status === 'REFUSED') {
    const reason = parseReceiptString(record, 'reason');
    if (reason === null || !/^[A-Z0-9_]{1,64}$/u.test(reason)) return { kind: 'invalid' };
    return { kind: 'refused', reason };
  }
  if (status !== 'OK') return { kind: 'invalid' };
  if (record.version !== 1) return { kind: 'invalid' };
  const policy = parseReceiptString(record, 'policy');
  const serverId = parseReceiptString(record, 'serverId');
  const enrollmentId = parseReceiptString(record, 'enrollmentId');
  const operationId = parseReceiptString(record, 'operationId');
  const packageId = parseReceiptString(record, 'packageId');
  const verb = parseReceiptString(record, 'verb');
  if (policy !== EXTENSIONS_CUSTODY_POLICY || verb !== request.verb) return { kind: 'invalid' };
  if (
    serverId !== request.serverId ||
    enrollmentId !== request.enrollmentId ||
    operationId !== request.operationId ||
    packageId !== request.packageId
  ) {
    return { kind: 'invalid' };
  }
  if (verb === 'intake') {
    if (!hasExactKeySet(record, INTAKE_RECEIPT_KEYS)) return { kind: 'invalid' };
    const sha256 = parseReceiptString(record, 'sha256');
    const bytes = parseReceiptCount(record, 'bytes');
    const inode = parseReceiptString(record, 'inode');
    const device = parseReceiptString(record, 'device');
    const store = parseReceiptString(record, 'store');
    const journal = parseReceiptString(record, 'journal');
    const phase = parseReceiptString(record, 'phase');
    if (
      sha256 !== request.sha256 ||
      bytes !== request.bytes ||
      inode === null ||
      !DIGITS_PATTERN.test(inode) ||
      device === null ||
      !DIGITS_PATTERN.test(device) ||
      (store !== 'created' && store !== 'verified') ||
      (journal !== 'written' && journal !== 'verified') ||
      !isExtensionCustodyPhase(phase) ||
      phase !== request.phase
    ) {
      return { kind: 'invalid' };
    }
    return {
      kind: 'ok',
      receipt: {
        kind: 'intake',
        version: 1,
        status: 'OK',
        policy,
        serverId,
        enrollmentId,
        operationId,
        packageId,
        sha256,
        bytes,
        inode,
        device,
        store,
        journal,
        phase,
      },
    };
  }
  if (verb === 'verify') {
    if (!hasExactKeySet(record, VERIFY_RECEIPT_KEYS)) return { kind: 'invalid' };
    const sha256 = parseReceiptString(record, 'sha256');
    const bytes = parseReceiptCount(record, 'bytes');
    const inode = parseReceiptString(record, 'inode');
    const device = parseReceiptString(record, 'device');
    const store = parseReceiptString(record, 'store');
    if (
      sha256 !== request.sha256 ||
      bytes !== request.bytes ||
      inode === null ||
      !DIGITS_PATTERN.test(inode) ||
      device === null ||
      !DIGITS_PATTERN.test(device) ||
      store !== 'verified'
    ) {
      return { kind: 'invalid' };
    }
    return {
      kind: 'ok',
      receipt: {
        kind: 'verify',
        version: 1,
        status: 'OK',
        policy,
        serverId,
        enrollmentId,
        operationId,
        packageId,
        sha256,
        bytes,
        inode,
        device,
        store: 'verified',
      },
    };
  }
  if (verb === 'publish') {
    if (!hasExactKeySet(record, PUBLISH_RECEIPT_KEYS)) return { kind: 'invalid' };
    const sha256 = parseReceiptString(record, 'sha256');
    const bytes = parseReceiptCount(record, 'bytes');
    const inode = parseReceiptString(record, 'inode');
    const device = parseReceiptString(record, 'device');
    const entriesRaw = record.entries;
    const journal = parseReceiptString(record, 'journal');
    const phase = parseReceiptString(record, 'phase');
    if (
      sha256 !== request.sha256 ||
      bytes !== request.bytes ||
      inode === null ||
      device === null ||
      typeof entriesRaw !== 'number' ||
      !Number.isSafeInteger(entriesRaw) ||
      entriesRaw < 0 ||
      entriesRaw > EXTENSIONS_CUSTODY_MAX_LIVE_ENTRIES ||
      journal !== 'written' ||
      phase !== 'SUCCEEDED' ||
      phase !== request.phase
    ) {
      return { kind: 'invalid' };
    }
    const livePresent = inode.length > 0 || device.length > 0;
    if (livePresent && (!DIGITS_PATTERN.test(inode) || !DIGITS_PATTERN.test(device))) {
      return { kind: 'invalid' };
    }
    if (!livePresent && (inode.length > 0 || device.length > 0)) return { kind: 'invalid' };
    if ('targetEnabled' in request) {
      // SAFETY: the guard above only selects publish requests, whose
      // targetEnabled is a boolean field of the trusted request.
      const targetEnabled = (request as ExtensionCustodyPublishRequest).targetEnabled;
      if (livePresent !== targetEnabled) return { kind: 'invalid' };
    }
    return {
      kind: 'ok',
      receipt: {
        kind: 'publish',
        version: 1,
        status: 'OK',
        policy,
        serverId,
        enrollmentId,
        operationId,
        packageId,
        sha256,
        bytes,
        inode,
        device,
        entries: entriesRaw,
        journal: 'written',
        phase: 'SUCCEEDED',
      },
    };
  }
  if (!hasExactKeySet(record, JOURNAL_RECEIPT_KEYS)) return { kind: 'invalid' };
  const journal = parseReceiptString(record, 'journal');
  const phase = parseReceiptString(record, 'phase');
  if (
    (journal !== 'written' && journal !== 'verified') ||
    !isExtensionCustodyPhase(phase) ||
    phase !== request.phase
  ) {
    return { kind: 'invalid' };
  }
  return {
    kind: 'ok',
    receipt: {
      kind: 'journal',
      version: 1,
      status: 'OK',
      policy,
      serverId,
      enrollmentId,
      operationId,
      packageId,
      journal,
      phase,
    },
  };
};

export const EXTENSION_CUSTODY_HELPER_REASONS = [
  'INVALID_REQUEST',
  'CONFINEMENT_UNAVAILABLE',
  'DEADLINE_EXCEEDED',
  'INBOX_UNAVAILABLE',
  'INBOX_UNSAFE',
  'INBOX_SIZE_MISMATCH',
  'INBOX_HASH_MISMATCH',
  'INBOX_CHANGED',
  'STATE_ROOT_UNAVAILABLE',
  'STATE_ROOT_UNSAFE',
  'STATE_DIR_UNSAFE',
  'STATE_DIR_CREATE',
  'STAGE_EXISTS',
  'STAGE_WRITE',
  'STORE_EXISTS',
  'STORE_UNAVAILABLE',
  'STORE_UNSAFE',
  'STORE_MISSING',
  'STORE_SIZE_MISMATCH',
  'STORE_HASH_MISMATCH',
  'STORE_CHANGED',
  'PUBLISH_FAILED',
  'JOURNAL_TOO_LARGE',
  'JOURNAL_MALFORMED',
  'JOURNAL_SCHEMA',
  'JOURNAL_SEAL',
  'JOURNAL_IDENTITY_MISMATCH',
  'JOURNAL_PHASE_REGRESSION',
  'JOURNAL_INTENT_REQUIRED',
  'JOURNAL_WRITE',
  'LIVE_ROOT_UNAVAILABLE',
  'LIVE_ROOT_UNSAFE',
  'LIVE_ROOT_MISMATCH',
  'TARGET_NOT_STOPPED',
  'LIVE_ENTRY_CAP',
  'SCRATCH_PRESENT',
  'LIVE_LEAF_UNEXPECTED',
  'LIVE_LEAF_MISSING',
  'LIVE_LEAF_UNSAFE',
  'LIVE_HASH_MISMATCH',
  'LIVE_CHANGED',
] as const;

const HELPER_REASON_SET: ReadonlySet<string> = new Set(EXTENSION_CUSTODY_HELPER_REASONS);

export const isKnownExtensionCustodyHelperReason = (reason: string): boolean =>
  HELPER_REASON_SET.has(reason);

/** Maps a bounded helper refusal code to the stable backend refusal code. */
export const mapExtensionCustodyHelperRefusal = (reason: string): ExtensionCustodyRefusal => {
  if (reason === 'INVALID_REQUEST') return 'INVALID_REQUEST';
  if (
    reason === 'INBOX_HASH_MISMATCH' ||
    reason === 'INBOX_SIZE_MISMATCH' ||
    reason === 'INBOX_CHANGED' ||
    reason === 'STORE_HASH_MISMATCH' ||
    reason === 'STORE_SIZE_MISMATCH' ||
    reason === 'STORE_CHANGED'
  ) {
    return 'DIGEST_MISMATCH';
  }
  if (
    reason === 'INBOX_UNSAFE' ||
    reason === 'STORE_UNSAFE' ||
    reason === 'STATE_ROOT_UNSAFE' ||
    reason === 'STATE_DIR_UNSAFE' ||
    reason === 'CONFINEMENT_UNAVAILABLE' ||
    reason === 'LIVE_ROOT_UNAVAILABLE' ||
    reason === 'LIVE_ROOT_UNSAFE' ||
    reason === 'LIVE_ROOT_MISMATCH' ||
    reason === 'LIVE_LEAF_UNSAFE'
  ) {
    return 'CUSTODY_UNSAFE';
  }
  if (reason === 'TARGET_NOT_STOPPED') return 'HOST_CUSTODY';
  if (reason === 'LIVE_ENTRY_CAP') return 'INSUFFICIENT_RESOURCES';
  if (
    reason === 'SCRATCH_PRESENT' ||
    reason === 'LIVE_LEAF_UNEXPECTED' ||
    reason === 'LIVE_LEAF_MISSING' ||
    reason === 'LIVE_HASH_MISMATCH' ||
    reason === 'LIVE_CHANGED'
  ) {
    return 'LIVE_TREE_REFUSED';
  }
  if (reason === 'PUBLISH_FAILED') return 'EFFECT_UNCERTAIN';
  if (reason === 'STORE_EXISTS' || reason === 'STAGE_EXISTS') return 'SLOT_EXISTS';
  if (reason === 'STORE_MISSING') return 'SLOT_MISSING';
  if (
    reason === 'JOURNAL_TOO_LARGE' ||
    reason === 'JOURNAL_MALFORMED' ||
    reason === 'JOURNAL_SCHEMA' ||
    reason === 'JOURNAL_SEAL' ||
    reason === 'JOURNAL_IDENTITY_MISMATCH' ||
    reason === 'JOURNAL_PHASE_REGRESSION' ||
    reason === 'JOURNAL_INTENT_REQUIRED' ||
    reason === 'JOURNAL_WRITE'
  ) {
    return 'JOURNAL_REFUSED';
  }
  return 'CUSTODY_IO_FAILED';
};
