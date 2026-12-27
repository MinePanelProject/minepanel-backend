/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
import crypto from 'node:crypto';
import { promises as fs, constants as fsConstants } from 'node:fs';
import path from 'node:path';
import {
  EXTENSIONS_MAX_ACTIVE_JARS,
  EXTENSIONS_MAX_JAR_BYTES,
  EXTENSIONS_MAX_LOADER_ENTRIES,
} from './extensions.resources';
import {
  type ExtensionFileIdentity,
  type ExtensionHostRecord,
  isCanonicalExtensionUuid,
} from './extensions-control';
import { parseExtensionStrictJson } from './extensions-strict-json';

export const extensionLiveLeaf = (packageId: string): string => `mp-${packageId}.jar`;

export const isManagedExtensionLeaf = (leaf: string): boolean =>
  /^mp-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.jar$/u.test(leaf);

export type ExtensionPrestartReason =
  | 'CUSTODY_MISMATCH'
  | 'CUSTODY_UNAVAILABLE'
  | 'HOLD_ACTIVE'
  | 'TARGET_MISMATCH'
  | 'CATALOG_DRIFT'
  | 'CATALOG_UNAVAILABLE'
  | 'SCRATCH_PRESENT'
  | 'LOADER_UNAVAILABLE'
  | 'LOADER_ENTRY_CAP'
  | 'UNEXPECTED_ENTRY'
  | 'BAD_ENTRY'
  | 'EXECUTABLE_ENTRY'
  | 'MISSING_ARTIFACT'
  | 'DIGEST_MISMATCH'
  | 'APPROVAL_REQUIRED'
  | 'HOST_BINDING_MISMATCH'
  | 'ENROLLMENT_MISMATCH'
  | 'INVENTORY_MISMATCH'
  | 'INVENTORY_UNAVAILABLE'
  | 'WORKER_LANE'
  | 'HELPER_UNAVAILABLE'
  | 'SCAN_TIMEOUT'
  | 'AUTHORITY_LOST'
  | 'PROOF_EXPIRED'
  | 'PROOF_INVALID'
  | 'ACTIVE_OPERATION'
  | 'TARGET_CHANGED'
  | 'CONTAINER_UNAVAILABLE'
  | 'CONTAINER_FAILED';

export interface ExtensionExpectedEnabled {
  readonly packageId: string;
  readonly releaseId: string;
  readonly digest: string;
  readonly approved: boolean;
}

export interface ExtensionStoppedTreeEntry {
  readonly name: string;
  readonly type: 'file' | 'symlink' | 'directory' | 'other';
  readonly size: number;
  readonly mode: number;
  readonly nlink: number;
  readonly digest: string | null;
}

export interface ExtensionStoppedTreeScan {
  readonly directoryAvailable: boolean;
  readonly entries: readonly ExtensionStoppedTreeEntry[];
  readonly overflow: boolean;
}

export interface ExtensionPrestartContext {
  readonly custody: 'ok' | 'mismatch' | 'unavailable';
  readonly hold: boolean;
  readonly targetMatches: boolean;
  readonly catalog: 'stable' | 'drifted' | 'unavailable';
  readonly scratchPresent: boolean;
}

export type ExtensionPrestartDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly reasons: readonly ExtensionPrestartReason[] };

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const CHUNK_BYTES = 64 * 1024;

const hashFileBounded = async (
  filePath: string,
  maxBytes: number,
): Promise<{ digest: string; size: number } | null> => {
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.alloc(CHUNK_BYTES);
    let offset = 0;
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return null;
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    return { digest: hash.digest('hex'), size: total };
  } catch {
    return null;
  } finally {
    if (handle !== null) await handle.close().catch(() => undefined);
  }
};

/**
 * Bounded read-only scan of a stopped profile loader directory. Never follows
 * links, never extracts files and refuses silently truncated views (overflow).
 */
export const scanStoppedExtensionLoaderTree = async (
  loaderDir: string,
): Promise<ExtensionStoppedTreeScan> => {
  let names: string[];
  try {
    const dir = await fs.opendir(loaderDir);
    names = [];
    try {
      for await (const entry of dir) {
        names.push(entry.name);
        if (names.length > EXTENSIONS_MAX_LOADER_ENTRIES) break;
      }
    } finally {
      await dir.close().catch(() => undefined);
    }
  } catch {
    return { directoryAvailable: false, entries: [], overflow: false };
  }
  const overflow = names.length > EXTENSIONS_MAX_LOADER_ENTRIES;
  const boundedNames = names.slice(0, EXTENSIONS_MAX_LOADER_ENTRIES).sort();
  const entries: ExtensionStoppedTreeEntry[] = [];
  for (const name of boundedNames) {
    const target = path.join(loaderDir, name);
    let stats: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stats = await fs.lstat(target);
    } catch {
      return { directoryAvailable: false, entries: [], overflow: false };
    }
    const mode = stats.mode;
    if (stats.isSymbolicLink()) {
      entries.push({
        name,
        type: 'symlink',
        size: stats.size,
        mode,
        nlink: stats.nlink,
        digest: null,
      });
      continue;
    }
    if (stats.isDirectory()) {
      entries.push({
        name,
        type: 'directory',
        size: stats.size,
        mode,
        nlink: stats.nlink,
        digest: null,
      });
      continue;
    }
    if (!stats.isFile()) {
      entries.push({
        name,
        type: 'other',
        size: stats.size,
        mode,
        nlink: stats.nlink,
        digest: null,
      });
      continue;
    }
    if (stats.size > EXTENSIONS_MAX_JAR_BYTES || stats.nlink !== 1) {
      entries.push({
        name,
        type: 'file',
        size: stats.size,
        mode,
        nlink: stats.nlink,
        digest: null,
      });
      continue;
    }
    const hashed = await hashFileBounded(target, EXTENSIONS_MAX_JAR_BYTES);
    entries.push({
      name,
      type: 'file',
      size: stats.size,
      mode,
      nlink: stats.nlink,
      digest: hashed?.digest ?? null,
    });
  }
  return { directoryAvailable: true, entries, overflow };
};

/**
 * Pure stopped-tree prestart verifier seam (design §3). Evaluates the exact
 * enabled set against the scanned live loader tree, approvals, custody, hold,
 * catalog freshness and scratch inventory without performing I/O itself.
 */
export const evaluateExtensionPrestart = (input: {
  readonly context: ExtensionPrestartContext;
  readonly expected: readonly ExtensionExpectedEnabled[];
  readonly scan: ExtensionStoppedTreeScan;
}): ExtensionPrestartDecision => {
  const reasons: ExtensionPrestartReason[] = [];
  const { context, scan } = input;
  if (context.custody === 'mismatch') reasons.push('CUSTODY_MISMATCH');
  if (context.custody === 'unavailable') reasons.push('CUSTODY_UNAVAILABLE');
  if (context.hold) reasons.push('HOLD_ACTIVE');
  if (!context.targetMatches) reasons.push('TARGET_MISMATCH');
  if (context.catalog === 'drifted') reasons.push('CATALOG_DRIFT');
  if (context.catalog === 'unavailable') reasons.push('CATALOG_UNAVAILABLE');
  if (context.scratchPresent) reasons.push('SCRATCH_PRESENT');
  if (!scan.directoryAvailable) reasons.push('LOADER_UNAVAILABLE');
  if (scan.overflow) reasons.push('LOADER_ENTRY_CAP');
  const expectedByName = new Map<string, ExtensionExpectedEnabled>();
  for (const item of input.expected) {
    if (!isManagedExtensionLeaf(extensionLiveLeaf(item.packageId))) {
      reasons.push('TARGET_MISMATCH');
      continue;
    }
    if (!SHA256_PATTERN.test(item.digest)) reasons.push('TARGET_MISMATCH');
    if (!item.approved) reasons.push('APPROVAL_REQUIRED');
    const leaf = extensionLiveLeaf(item.packageId);
    if (expectedByName.has(leaf)) reasons.push('TARGET_MISMATCH');
    expectedByName.set(leaf, item);
  }
  if (scan.entries.length > EXTENSIONS_MAX_LOADER_ENTRIES) reasons.push('LOADER_ENTRY_CAP');
  const seen = new Set<string>();
  for (const entry of scan.entries) {
    if (seen.has(entry.name)) reasons.push('BAD_ENTRY');
    seen.add(entry.name);
    const expected = expectedByName.get(entry.name);
    if (expected === undefined) {
      reasons.push('UNEXPECTED_ENTRY');
      continue;
    }
    if (entry.type !== 'file' || entry.nlink !== 1) {
      reasons.push('BAD_ENTRY');
      continue;
    }
    if ((entry.mode & 0o111) !== 0) reasons.push('EXECUTABLE_ENTRY');
    if ((entry.mode & 0o170000) !== 0o100000) reasons.push('BAD_ENTRY');
    if (entry.digest === null || entry.digest !== expected.digest) {
      reasons.push('DIGEST_MISMATCH');
    }
    if (entry.size <= 0 || entry.size > EXTENSIONS_MAX_JAR_BYTES) reasons.push('BAD_ENTRY');
  }
  for (const leaf of expectedByName.keys()) {
    if (!seen.has(leaf)) reasons.push('MISSING_ARTIFACT');
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons: [...new Set(reasons)].sort() };
};

// ---------------------------------------------------------------------------
// Gate B increment 6: prestart verifier contract (helper `prestart` mode)
// ---------------------------------------------------------------------------

export const EXTENSIONS_PRESTART_POLICY = 'extensions-prestart-v1';
/** Design §4: start scan ≤30 s; the deadline is a hard refusal bound. */
export const EXTENSIONS_PRESTART_TIMEOUT_MS = 30_000;
export const EXTENSIONS_PRESTART_TIMEOUT_SECONDS = 25;
export const EXTENSIONS_PRESTART_MEMORY_BYTES = 128 * 1024 * 1024;
export const EXTENSIONS_PRESTART_NANO_CPUS = 500_000_000;
export const EXTENSIONS_PRESTART_PIDS = 32;
export const EXTENSIONS_PRESTART_RECEIPT_MAX_BYTES = 4_096;
export const EXTENSIONS_PRESTART_LOADER_TARGET = '/loader';
export const EXTENSIONS_PRESTART_PROOF_TTL_MS = 30_000;
export const EXTENSIONS_PRESTART_MAX_EXPECTED = EXTENSIONS_MAX_ACTIVE_JARS;

export const EXTENSIONS_LOADER_SUBDIR: Readonly<Record<'paper' | 'fabric', string>> = Object.freeze(
  {
    paper: 'plugins',
    fabric: 'mods',
  },
);

export const parseExtensionPrestartBindSource = (raw: string | undefined): string | null => {
  if (raw === undefined) return null;
  const value = raw.trim();
  if (value.length === 0 || value !== raw) return null;
  if (!path.isAbsolute(value)) return null;
  if (value.split(/[\\/]+/u).some((segment) => segment === '.' || segment === '..')) return null;
  return value;
};

export interface ExtensionPrestartExpectedItem {
  readonly leaf: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ExtensionPrestartRequest {
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly expected: readonly ExtensionPrestartExpectedItem[];
}

export const isValidExtensionPrestartRequest = (request: ExtensionPrestartRequest): boolean => {
  if (
    !isCanonicalExtensionUuid(request.serverId) ||
    !isCanonicalExtensionUuid(request.enrollmentId)
  ) {
    return false;
  }
  if (
    !Array.isArray(request.expected) ||
    request.expected.length > EXTENSIONS_PRESTART_MAX_EXPECTED
  ) {
    return false;
  }
  const seen = new Set<string>();
  for (const item of request.expected) {
    if (!isManagedExtensionLeaf(item.leaf)) return false;
    if (!SHA256_PATTERN.test(item.sha256)) return false;
    if (
      !Number.isSafeInteger(item.bytes) ||
      item.bytes <= 0 ||
      item.bytes > EXTENSIONS_MAX_JAR_BYTES
    ) {
      return false;
    }
    if (seen.has(item.leaf)) return false;
    seen.add(item.leaf);
  }
  return true;
};

export const extensionPrestartContainerName = (serverId: string): string =>
  `minepanel-ext-prestart-${serverId}`;

export const extensionPrestartLabels = (serverId: string): Readonly<Record<string, string>> =>
  Object.freeze({
    'minepanel.ops': 'extensions:prestart',
    'minepanel.extension-server': serverId,
    'minepanel.extension-policy': EXTENSIONS_PRESTART_POLICY,
    'minepanel.extension-verb': 'prestart',
  });

export const extensionPrestartEnv = (
  request: ExtensionPrestartRequest,
): Readonly<Record<string, string>> => {
  const entries: [string, string][] = [
    ['FS_PRESTART_POLICY', EXTENSIONS_PRESTART_POLICY],
    ['FS_PRESTART_SERVER_ID', request.serverId],
    ['FS_PRESTART_ENROLLMENT_ID', request.enrollmentId],
    ['FS_PRESTART_ROOT', EXTENSIONS_PRESTART_LOADER_TARGET],
    ['FS_PRESTART_EXPECTED_COUNT', String(request.expected.length)],
    ['FS_PRESTART_DEADLINE_SECONDS', String(EXTENSIONS_PRESTART_TIMEOUT_SECONDS)],
  ];
  request.expected.forEach((item, index) => {
    entries.push([`FS_PRESTART_EXPECTED_${index}_LEAF`, item.leaf]);
    entries.push([`FS_PRESTART_EXPECTED_${index}_SHA256`, item.sha256]);
    entries.push([`FS_PRESTART_EXPECTED_${index}_BYTES`, String(item.bytes)]);
  });
  return Object.freeze(Object.fromEntries(entries));
};

export const extensionPrestartLoaderBind = (loaderDirHost: string): string =>
  `${loaderDirHost}:${EXTENSIONS_PRESTART_LOADER_TARGET}:ro`;

export const extensionPrestartLoaderDir = (input: {
  readonly bindSource: string;
  readonly serverId: string;
  readonly provider: 'paper' | 'fabric';
}): string =>
  `${input.bindSource.replace(/[\\/]+$/u, '')}/${input.serverId}/${EXTENSIONS_LOADER_SUBDIR[input.provider]}`;

export interface ExtensionPrestartReceipt {
  readonly version: 1;
  readonly status: 'OK';
  readonly policy: string;
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly entries: number;
  readonly rootDevice: string;
  readonly rootInode: string;
}

export type ExtensionPrestartReceiptParse =
  | { readonly kind: 'ok'; readonly receipt: ExtensionPrestartReceipt }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'invalid' };

const PRESTART_RECEIPT_KEYS = [
  'version',
  'status',
  'policy',
  'serverId',
  'enrollmentId',
  'entries',
  'rootDevice',
  'rootInode',
];
const DIGITS_PATTERN = /^[0-9]{1,20}$/u;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};

export const parseExtensionPrestartReceiptLine = (text: string): string | null => {
  if (text.length > EXTENSIONS_PRESTART_RECEIPT_MAX_BYTES) return null;
  const line = text
    .split('\n')
    .map((value) => value.replace(/^\d{4}-\d\d-\d\dT\S+\s/u, '').trim())
    .filter((value) => value.startsWith('{'))
    .at(-1);
  return line ?? null;
};

export const parseExtensionPrestartPolicyRefusal = (text: string): string | null => {
  const line = parseExtensionPrestartReceiptLine(text);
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

export const parseExtensionPrestartReceipt = (
  line: string,
  request: ExtensionPrestartRequest,
): ExtensionPrestartReceiptParse => {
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
  if (!hasExactKeys(parsed, PRESTART_RECEIPT_KEYS)) return { kind: 'invalid' };
  if (parsed.version !== 1 || parsed.policy !== EXTENSIONS_PRESTART_POLICY) {
    return { kind: 'invalid' };
  }
  if (parsed.serverId !== request.serverId || parsed.enrollmentId !== request.enrollmentId) {
    return { kind: 'invalid' };
  }
  const entries = parsed.entries;
  if (typeof entries !== 'number' || !Number.isSafeInteger(entries) || entries < 0) {
    return { kind: 'invalid' };
  }
  if (entries !== request.expected.length) return { kind: 'invalid' };
  const rootDevice = parsed.rootDevice;
  const rootInode = parsed.rootInode;
  if (
    typeof rootDevice !== 'string' ||
    typeof rootInode !== 'string' ||
    !DIGITS_PATTERN.test(rootDevice) ||
    !DIGITS_PATTERN.test(rootInode)
  ) {
    return { kind: 'invalid' };
  }
  return {
    kind: 'ok',
    receipt: {
      version: 1,
      status: 'OK',
      policy: EXTENSIONS_PRESTART_POLICY,
      serverId: request.serverId,
      enrollmentId: request.enrollmentId,
      entries,
      rootDevice,
      rootInode,
    },
  };
};

export const EXTENSIONS_PRESTART_HELPER_REFUSALS = [
  'INVALID_REQUEST',
  'CONFINEMENT_UNAVAILABLE',
  'LOADER_UNAVAILABLE',
  'LOADER_UNSAFE',
  'LOADER_ENTRY_CAP',
  'SCRATCH_PRESENT',
  'UNEXPECTED_ENTRY',
  'BAD_ENTRY',
  'EXECUTABLE_ENTRY',
  'MISSING_ARTIFACT',
  'DIGEST_MISMATCH',
  'READ_FAILED',
  'SCAN_TIMEOUT',
] as const;

export const isKnownPrestartHelperRefusal = (reason: string): boolean =>
  EXTENSIONS_PRESTART_HELPER_REFUSALS.some((candidate) => candidate === reason);

export const mapPrestartHelperRefusal = (
  reason: string,
): Extract<
  ExtensionPrestartReason,
  | 'BAD_ENTRY'
  | 'DIGEST_MISMATCH'
  | 'EXECUTABLE_ENTRY'
  | 'LOADER_ENTRY_CAP'
  | 'LOADER_UNAVAILABLE'
  | 'MISSING_ARTIFACT'
  | 'SCAN_TIMEOUT'
  | 'SCRATCH_PRESENT'
  | 'UNEXPECTED_ENTRY'
  | 'TARGET_MISMATCH'
> => {
  switch (reason) {
    case 'SCRATCH_PRESENT':
      return 'SCRATCH_PRESENT';
    case 'UNEXPECTED_ENTRY':
      return 'UNEXPECTED_ENTRY';
    case 'BAD_ENTRY':
    case 'READ_FAILED':
      return 'BAD_ENTRY';
    case 'EXECUTABLE_ENTRY':
      return 'EXECUTABLE_ENTRY';
    case 'MISSING_ARTIFACT':
      return 'MISSING_ARTIFACT';
    case 'DIGEST_MISMATCH':
      return 'DIGEST_MISMATCH';
    case 'LOADER_ENTRY_CAP':
      return 'LOADER_ENTRY_CAP';
    case 'SCAN_TIMEOUT':
      return 'SCAN_TIMEOUT';
    case 'INVALID_REQUEST':
      return 'TARGET_MISMATCH';
    default:
      return 'LOADER_UNAVAILABLE';
  }
};

export interface ExtensionInventoryRow {
  readonly packageId: string;
  readonly releaseId: string;
  readonly digest: string;
  readonly sizeBytes: number;
  readonly state: string;
  readonly liveLeaf: string;
}

export const extensionInventoryDigest = (input: {
  readonly enrollmentId: string;
  readonly bindingGeneration: string;
  readonly profile: string;
  readonly setRevision: string | null;
  readonly items: readonly ExtensionInventoryRow[];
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
        'minepanel.extension-inventory.v1',
        input.enrollmentId,
        input.bindingGeneration,
        input.profile,
        input.setRevision ?? '',
        ...lines,
      ].join('\n'),
      'utf8',
    )
    .digest('hex');
};

export interface ExtensionPrestartProof {
  readonly id: string;
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly containerId: string;
  readonly bindingGeneration: string;
  readonly catalogSha256: string;
  readonly catalogFileIdentity: ExtensionFileIdentity;
  readonly inventoryDigest: string;
  readonly rootDevice: string;
  readonly rootInode: string;
  readonly expectedEntries: number;
  readonly verifiedAtMs: number;
}

export interface ExtensionPrestartPreflight {
  readonly id: string;
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly containerId: string;
  readonly bindingGeneration: string;
  readonly catalogSha256: string;
  readonly catalogFileIdentity: ExtensionFileIdentity;
  readonly inventoryDigest: string;
  readonly rootDevice: string;
  readonly rootInode: string;
  readonly verifiedAtMs: number;
}

export type ExtensionPrestartAdmission =
  | { readonly kind: 'verified-start'; readonly proof: ExtensionPrestartProof }
  | { readonly kind: 'restart-preflight'; readonly preflight: ExtensionPrestartPreflight };

const issuedProofs = new WeakSet<object>();
const issuedPreflights = new WeakSet<object>();

export const issueExtensionPrestartProof = (
  fields: Omit<ExtensionPrestartProof, 'id'> & { readonly id?: string },
): ExtensionPrestartProof => {
  const proof: ExtensionPrestartProof = Object.freeze({
    id: fields.id ?? crypto.randomUUID(),
    serverId: fields.serverId,
    enrollmentId: fields.enrollmentId,
    containerId: fields.containerId,
    bindingGeneration: fields.bindingGeneration,
    catalogSha256: fields.catalogSha256,
    catalogFileIdentity: fields.catalogFileIdentity,
    inventoryDigest: fields.inventoryDigest,
    rootDevice: fields.rootDevice,
    rootInode: fields.rootInode,
    expectedEntries: fields.expectedEntries,
    verifiedAtMs: fields.verifiedAtMs,
  });
  issuedProofs.add(proof);
  return proof;
};

export const issueExtensionPrestartPreflight = (
  fields: Omit<ExtensionPrestartPreflight, 'id'> & { readonly id?: string },
): ExtensionPrestartPreflight => {
  const preflight: ExtensionPrestartPreflight = Object.freeze({
    id: fields.id ?? crypto.randomUUID(),
    serverId: fields.serverId,
    enrollmentId: fields.enrollmentId,
    containerId: fields.containerId,
    bindingGeneration: fields.bindingGeneration,
    catalogSha256: fields.catalogSha256,
    catalogFileIdentity: fields.catalogFileIdentity,
    inventoryDigest: fields.inventoryDigest,
    rootDevice: fields.rootDevice,
    rootInode: fields.rootInode,
    verifiedAtMs: fields.verifiedAtMs,
  });
  issuedPreflights.add(preflight);
  return preflight;
};

export const isIssuedExtensionPrestartProof = (value: unknown): value is ExtensionPrestartProof =>
  typeof value === 'object' && value !== null && issuedProofs.has(value);

export const isIssuedExtensionPrestartPreflight = (
  value: unknown,
): value is ExtensionPrestartPreflight =>
  typeof value === 'object' && value !== null && issuedPreflights.has(value);

export const isPrestartBindingFresh = (verifiedAtMs: number, nowMs: number): boolean =>
  Number.isFinite(verifiedAtMs) &&
  Number.isFinite(nowMs) &&
  verifiedAtMs <= nowMs &&
  nowMs - verifiedAtMs <= EXTENSIONS_PRESTART_PROOF_TTL_MS;

export const prestartIdentityMatches = (input: {
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly containerId: string;
  readonly bindingGeneration: string;
  readonly rootDevice: string;
  readonly rootInode: string;
  readonly record: ExtensionHostRecord;
  readonly expectedServerId: string;
  readonly expectedContainerId: string;
}): boolean =>
  input.serverId === input.expectedServerId &&
  input.expectedContainerId === input.record.containerId &&
  input.containerId === input.record.containerId &&
  input.enrollmentId === input.record.enrollmentId &&
  input.bindingGeneration === input.record.bindingGeneration &&
  input.rootDevice === input.record.loaderBind.device &&
  input.rootInode === input.record.loaderBind.inode;

/**
 * Host-global one-lane guard for scoped start scans (design §4: one lane per
 * trusted installation, no parallel heavy scan). Single-instance semantics
 * match the earlier worker-lane increments.
 */
export class ExtensionsPrestartLane {
  private active = false;

  tryAcquire(): boolean {
    if (this.active) return false;
    this.active = true;
    return true;
  }

  release(): void {
    this.active = false;
  }

  get busy(): boolean {
    return this.active;
  }
}
