/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
import crypto from 'node:crypto';
import path from 'node:path';
import type { RestoreContainerInspect } from 'src/docker/docker.service';
import { isSupportedExtensionProfile } from './extensions.profiles';
import { EXTENSIONS_MAX_JAR_BYTES } from './extensions.resources';
import {
  type ExtensionArtifactApproval,
  type ExtensionArtifactApprovalResult,
  type ExtensionArtifactDescriptor,
  type ExtensionArtifactRejection,
  verifyExtensionArtifactApproval,
} from './extensions-artifact';
import { type ExtensionProfilePin, isCanonicalExtensionUuid } from './extensions-control';
import { parseExtensionStrictJson } from './extensions-strict-json';

/** Inspection policy identifier bound into labels, env and the receipt. */
export const EXTENSIONS_INSPECTOR_POLICY = 'extensions-inspect-v1';

/** Design §4: one inspection ≤25 s, worker ≤128 MiB / 0.5 vCPU / 32 PIDs. */
export const EXTENSIONS_INSPECTOR_TIMEOUT_MS = 25_000;
export const EXTENSIONS_INSPECTOR_TIMEOUT_SECONDS = 25;
export const EXTENSIONS_INSPECTOR_MEMORY_BYTES = 128 * 1024 * 1024;
export const EXTENSIONS_INSPECTOR_NANO_CPUS = 500_000_000;
export const EXTENSIONS_INSPECTOR_PIDS = 32;
/** The ephemeral container helper gives every one-shot container a 16 MiB /tmp. */
export const EXTENSIONS_INSPECTOR_TMPFS_MAX_BYTES = 32 * 1024 * 1024;
export const EXTENSIONS_INSPECTOR_RECEIPT_MAX_BYTES = 8 * 1024;
export const EXTENSIONS_INSPECTOR_SLOT_TARGET = '/inspect/artifact.jar';

export const EXTENSIONS_INSPECTOR_IMAGE_ENV = 'EXTENSIONS_INSPECTOR_IMAGE';
export const SERVER_EXTENSIONS_STATE_DIR_ENV = 'SERVER_EXTENSIONS_STATE_DIR';

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const IMAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*@sha256:[0-9a-f]{64}$/u;
const LOADER_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/u;
const VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,64}$/u;
const JAVA_CLASS_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/u;

export type ExtensionInspectorRefusal =
  | 'WRITES_DISABLED'
  | 'INVALID_REQUEST'
  | 'INSPECTOR_UNAVAILABLE'
  | 'SLOT_UNAVAILABLE'
  | 'SLOT_UNSAFE'
  | 'SLOT_SIZE_MISMATCH'
  | 'SLOT_HASH_MISMATCH'
  | 'SLOT_CHANGED'
  | 'CONTAINER_CREATE_FAILED'
  | 'CONTAINER_FAILED'
  | 'CONTAINER_TIMEOUT'
  | 'CONTAINER_IDENTITY_MISMATCH'
  | 'RECEIPT_INVALID'
  | 'RECEIPT_MISMATCH'
  | 'ARTIFACT_REJECTED';

export interface ExtensionInspectorTarget {
  readonly serverId: string;
  readonly operationId: string;
  readonly packageId: string;
  readonly profile: ExtensionProfilePin;
  readonly slotPath: string;
  readonly slotBytes: number;
  readonly slotSha256: string;
}

export interface ExtensionInspectorApprovalExpectation {
  readonly version: string;
  readonly loaderIds: readonly string[];
  readonly requires: readonly string[];
  readonly conflicts: readonly string[];
}

export interface ExtensionInspectorReceipt {
  readonly version: 1;
  readonly status: 'OK';
  readonly policy: string;
  readonly serverId: string;
  readonly operationId: string;
  readonly slotSha256: string;
  readonly slotBytes: number;
  readonly profile: 'paper' | 'fabric';
  readonly descriptor: ExtensionArtifactDescriptor;
  readonly zipEntries: number;
  readonly expandedBytes: number;
  readonly descriptorBytes: number;
}

export type ExtensionInspectorResult =
  | { readonly ok: true; readonly receipt: ExtensionInspectorReceipt }
  | {
      readonly ok: false;
      readonly refusal: ExtensionInspectorRefusal;
      readonly artifactReason?: ExtensionArtifactRejection;
    };

export const extensionInspectorReceiptSha256 = (receipt: ExtensionInspectorReceipt): string => {
  const canonical = JSON.stringify([
    receipt.version,
    receipt.status,
    receipt.policy,
    receipt.serverId,
    receipt.operationId,
    receipt.slotSha256,
    receipt.slotBytes,
    receipt.profile,
    receipt.descriptor.kind,
    receipt.descriptor.profile,
    receipt.descriptor.loaderIds,
    receipt.descriptor.version,
    receipt.descriptor.requires,
    receipt.descriptor.conflicts,
    receipt.descriptor.entryClass,
    receipt.zipEntries,
    receipt.expandedBytes,
    receipt.descriptorBytes,
  ]);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
};

export const parseExtensionInspectorImage = (raw: string | undefined): string | null => {
  if (raw === undefined) return null;
  if (raw !== raw.trim()) return null;
  if (!IMAGE_PATTERN.test(raw)) return null;
  return raw;
};

export const parseExtensionsStateRoot = (raw: string | undefined): string | null => {
  if (raw === undefined || raw.length === 0 || raw !== raw.trim()) return null;
  if (!path.isAbsolute(raw)) return null;
  if (raw.split(/[\\/]+/u).some((segment) => segment === '.' || segment === '..')) return null;
  return path.resolve(raw) === raw ? raw : null;
};

/**
 * Off-tree sealed store leaf (design §2.1):
 * `<stateRoot>/<serverId>/packages/<packageId>/<sha256>.jar`.
 */
export const extensionInspectorSlotPath = (input: {
  readonly stateRoot: string;
  readonly serverId: string;
  readonly packageId: string;
  readonly sha256: string;
}): string | null => {
  const root = parseExtensionsStateRoot(input.stateRoot);
  if (root === null) return null;
  if (!isCanonicalExtensionUuid(input.serverId)) return null;
  if (!isCanonicalExtensionUuid(input.packageId)) return null;
  if (!SHA256_PATTERN.test(input.sha256)) return null;
  return `${root}/${input.serverId}/packages/${input.packageId}/${input.sha256}.jar`;
};

/** The approved sealed slot is the only bind, read-only, at a fixed target. */
export const extensionInspectorSlotBind = (slotPath: string): string =>
  `${slotPath}:${EXTENSIONS_INSPECTOR_SLOT_TARGET}:ro`;

export const extensionInspectorContainerName = (operationId: string): string =>
  `minepanel-ext-inspector-${operationId}`;

export const extensionInspectorLabels = (
  target: Pick<ExtensionInspectorTarget, 'serverId' | 'operationId' | 'slotSha256'>,
): Readonly<Record<string, string>> =>
  Object.freeze({
    'minepanel.ops': `extensions:${target.operationId}`,
    'minepanel.extension-server': target.serverId,
    'minepanel.extension-policy': EXTENSIONS_INSPECTOR_POLICY,
    'minepanel.extension-slot': target.slotSha256,
  });

export const extensionInspectorEnv = (
  target: ExtensionInspectorTarget,
  expectation: ExtensionInspectorApprovalExpectation,
): Readonly<Record<string, string>> =>
  Object.freeze({
    FS_INSPECT_SLOT: EXTENSIONS_INSPECTOR_SLOT_TARGET,
    FS_INSPECT_SHA256: target.slotSha256,
    FS_INSPECT_BYTES: String(target.slotBytes),
    FS_INSPECT_SERVER_ID: target.serverId,
    FS_INSPECT_OPERATION_ID: target.operationId,
    FS_INSPECT_POLICY: EXTENSIONS_INSPECTOR_POLICY,
    FS_INSPECT_PROFILE: target.profile.provider,
    FS_INSPECT_MC_VERSION: target.profile.minecraftVersion,
    FS_INSPECT_VERSION: expectation.version,
    FS_INSPECT_LOADER_IDS: expectation.loaderIds.join(','),
    FS_INSPECT_REQUIRES: expectation.requires.join(','),
    FS_INSPECT_CONFLICTS: expectation.conflicts.join(','),
    FS_INSPECT_DEADLINE_SECONDS: String(EXTENSIONS_INSPECTOR_TIMEOUT_SECONDS),
  });

export const isValidExtensionInspectorTarget = (
  target: ExtensionInspectorTarget,
  expectation: ExtensionInspectorApprovalExpectation,
): boolean => {
  if (
    !isCanonicalExtensionUuid(target.serverId) ||
    !isCanonicalExtensionUuid(target.operationId) ||
    !isCanonicalExtensionUuid(target.packageId)
  ) {
    return false;
  }
  if (!isSupportedExtensionProfile(target.profile)) return false;
  if (!SHA256_PATTERN.test(target.slotSha256)) return false;
  if (
    !Number.isSafeInteger(target.slotBytes) ||
    target.slotBytes <= 0 ||
    target.slotBytes > EXTENSIONS_MAX_JAR_BYTES
  ) {
    return false;
  }
  const suffix = `/${target.serverId}/packages/${target.packageId}/${target.slotSha256}.jar`;
  if (!target.slotPath.endsWith(suffix)) return false;
  const stateRoot = target.slotPath.slice(0, target.slotPath.length - suffix.length);
  if (parseExtensionsStateRoot(stateRoot) !== stateRoot) return false;
  if (!VERSION_PATTERN.test(expectation.version)) return false;
  const idLists = [expectation.loaderIds, expectation.requires, expectation.conflicts];
  for (const list of idLists) {
    if (!Array.isArray(list)) return false;
    for (const id of list) {
      if (!LOADER_ID_PATTERN.test(id)) return false;
    }
  }
  return true;
};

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

/**
 * Post-exit identity proof for the one-shot inspector container: pinned image,
 * exact labels, exactly the approved read-only slot mount, no other mount
 * (network/socket/DB/game paths) and a stopped container.
 */
export const verifyExtensionInspectorInspect = (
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

const parseReceiptString = (record: Record<string, unknown>, key: string): string | null => {
  const value = record[key];
  return typeof value === 'string' ? value : null;
};

const parseReceiptStringList = (record: Record<string, unknown>, key: string): string[] | null => {
  const value = record[key];
  if (!Array.isArray(value)) return null;
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return null;
    result.push(item);
  }
  return result;
};

const parseReceiptCount = (record: Record<string, unknown>, key: string): number | null => {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
};

const RECEIPT_KEYS = [
  'version',
  'status',
  'policy',
  'serverId',
  'operationId',
  'slotSha256',
  'slotBytes',
  'profile',
  'kind',
  'loaderIds',
  'artifactVersion',
  'requires',
  'conflicts',
  'entryClass',
  'zipEntries',
  'expandedBytes',
  'descriptorBytes',
];

/**
 * Bounded helper inspection receipt parser. Unknown, missing or mistyped
 * fields are a refusal; the last `{`-prefixed log line is the only accepted
 * receipt shape (the helper prints exactly one JSON line).
 */
export const parseExtensionInspectorReceiptLine = (text: string): string | null => {
  if (text.length > EXTENSIONS_INSPECTOR_RECEIPT_MAX_BYTES) return null;
  const line = text
    .split('\n')
    .map((value) => value.replace(/^\d{4}-\d\d-\d\dT\S+\s/u, '').trim())
    .filter((value) => value.startsWith('{'))
    .at(-1);
  return line ?? null;
};

export type ExtensionInspectorReceiptParse =
  | { readonly kind: 'ok'; readonly receipt: ExtensionInspectorReceipt }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'artifact'; readonly reason: ExtensionArtifactRejection }
  | { readonly kind: 'invalid' };

export const parseExtensionInspectorReceipt = (
  line: string,
  expected: {
    readonly target: ExtensionInspectorTarget;
    readonly expectation: ExtensionInspectorApprovalExpectation;
  },
): ExtensionInspectorReceiptParse => {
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
  // above); every field read below goes through the parseReceipt* guards.
  const record = parsed as Record<string, unknown>;
  const status = parseReceiptString(record, 'status');
  if (status === 'REFUSED') {
    const reason = parseReceiptString(record, 'reason');
    if (reason === null || !/^[A-Z0-9_]{1,64}$/u.test(reason)) return { kind: 'invalid' };
    return { kind: 'refused', reason };
  }
  if (status !== 'OK') return { kind: 'invalid' };
  for (const key of RECEIPT_KEYS) {
    if (!(key in record)) return { kind: 'invalid' };
  }
  for (const key of Object.keys(record)) {
    if (!RECEIPT_KEYS.includes(key)) return { kind: 'invalid' };
  }
  const version = record.version;
  if (version !== 1) return { kind: 'invalid' };
  const policy = parseReceiptString(record, 'policy');
  const serverId = parseReceiptString(record, 'serverId');
  const operationId = parseReceiptString(record, 'operationId');
  const slotSha256 = parseReceiptString(record, 'slotSha256');
  const profile = parseReceiptString(record, 'profile');
  const kind = parseReceiptString(record, 'kind');
  const artifactVersion = parseReceiptString(record, 'artifactVersion');
  const entryClass = parseReceiptString(record, 'entryClass');
  const loaderIds = parseReceiptStringList(record, 'loaderIds');
  const requires = parseReceiptStringList(record, 'requires');
  const conflicts = parseReceiptStringList(record, 'conflicts');
  const slotBytes = parseReceiptCount(record, 'slotBytes');
  const zipEntries = parseReceiptCount(record, 'zipEntries');
  const expandedBytes = parseReceiptCount(record, 'expandedBytes');
  const descriptorBytes = parseReceiptCount(record, 'descriptorBytes');
  if (
    policy === null ||
    serverId === null ||
    operationId === null ||
    slotSha256 === null ||
    profile === null ||
    kind === null ||
    artifactVersion === null ||
    entryClass === null ||
    loaderIds === null ||
    requires === null ||
    conflicts === null ||
    slotBytes === null ||
    zipEntries === null ||
    expandedBytes === null ||
    descriptorBytes === null
  ) {
    return { kind: 'invalid' };
  }
  if (policy !== EXTENSIONS_INSPECTOR_POLICY) return { kind: 'invalid' };
  if (kind !== 'paper_plugin_yml' && kind !== 'fabric_mod_json') return { kind: 'invalid' };
  if (profile !== 'paper' && profile !== 'fabric') return { kind: 'invalid' };
  if (!JAVA_CLASS_PATTERN.test(entryClass)) return { kind: 'invalid' };
  const descriptor: ExtensionArtifactDescriptor = {
    kind,
    profile,
    loaderIds,
    version: artifactVersion,
    requires,
    conflicts,
    entryClass,
  };
  const approval: ExtensionArtifactApproval = {
    profile: expected.target.profile,
    version: expected.expectation.version,
    loaderIds: expected.expectation.loaderIds,
    requires: expected.expectation.requires,
    conflicts: expected.expectation.conflicts,
  };
  const bound =
    policy === EXTENSIONS_INSPECTOR_POLICY &&
    serverId === expected.target.serverId &&
    operationId === expected.target.operationId &&
    slotSha256 === expected.target.slotSha256 &&
    slotBytes === expected.target.slotBytes &&
    profile === expected.target.profile.provider;
  if (!bound) return { kind: 'invalid' };
  const approvalResult: ExtensionArtifactApprovalResult = verifyExtensionArtifactApproval(
    descriptor,
    approval,
  );
  if (!approvalResult.ok) return { kind: 'artifact', reason: approvalResult.reason };
  return {
    kind: 'ok',
    receipt: {
      version: 1,
      status: 'OK',
      policy,
      serverId,
      operationId,
      slotSha256,
      slotBytes,
      profile,
      descriptor,
      zipEntries,
      expandedBytes,
      descriptorBytes,
    },
  };
};

export const parseExtensionInspectorPolicyRefusal = (text: string): string | null => {
  const line = parseExtensionInspectorReceiptLine(text);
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

/**
 * Maps the helper's bounded slot refusal codes to the typed inspector
 * refusal. Returns null for every other code (artifact rejections are handled
 * separately). The backend never reads the slot itself: the hash-before-parse
 * proof runs inside the networkless helper container.
 */
export const mapExtensionInspectorSlotRefusal = (
  reason: string,
): ExtensionInspectorRefusal | null => {
  if (reason === 'SLOT_UNAVAILABLE') return 'SLOT_UNAVAILABLE';
  if (reason === 'SLOT_UNSAFE') return 'SLOT_UNSAFE';
  if (reason === 'SLOT_SIZE_MISMATCH') return 'SLOT_SIZE_MISMATCH';
  if (reason === 'SLOT_HASH_MISMATCH') return 'SLOT_HASH_MISMATCH';
  if (reason === 'SLOT_CHANGED') return 'SLOT_CHANGED';
  return null;
};

/**
 * Re-validates a parsed inspector receipt as an object through the existing
 * strict line parser, against the exact target and approval expectation.
 * Returns the canonical parsed receipt or null. Used by the publish boundary
 * so the inspection proof is checked against a strict re-parse of the receipt
 * it claims to bind (P2.5).
 */
export const validateExtensionInspectorReceipt = (
  receipt: ExtensionInspectorReceipt,
  expected: {
    readonly target: ExtensionInspectorTarget;
    readonly expectation: ExtensionInspectorApprovalExpectation;
  },
): ExtensionInspectorReceipt | null => {
  const line = JSON.stringify({
    version: receipt.version,
    status: receipt.status,
    policy: receipt.policy,
    serverId: receipt.serverId,
    operationId: receipt.operationId,
    slotSha256: receipt.slotSha256,
    slotBytes: receipt.slotBytes,
    profile: receipt.profile,
    kind: receipt.descriptor.kind,
    loaderIds: receipt.descriptor.loaderIds,
    artifactVersion: receipt.descriptor.version,
    requires: receipt.descriptor.requires,
    conflicts: receipt.descriptor.conflicts,
    entryClass: receipt.descriptor.entryClass,
    zipEntries: receipt.zipEntries,
    expandedBytes: receipt.expandedBytes,
    descriptorBytes: receipt.descriptorBytes,
  });
  const parsed = parseExtensionInspectorReceipt(line, expected);
  return parsed.kind === 'ok' ? parsed.receipt : null;
};

const ARTIFACT_REJECTIONS: ReadonlySet<string> = new Set<ExtensionArtifactRejection>([
  'ARTIFACT_TOO_LARGE',
  'ARTIFACT_EMPTY',
  'ZIP_EOCD_INVALID',
  'ZIP64_UNSUPPORTED',
  'ZIP_MULTIDISK',
  'ZIP_ENTRY_CAP',
  'ZIP_TRUNCATED',
  'ZIP_SIGNATURE_INVALID',
  'ZIP_ENCRYPTED',
  'ZIP_COMPRESSION_UNSUPPORTED',
  'ZIP_NAME_INVALID',
  'ZIP_DUPLICATE_NAME',
  'ZIP_CASE_COLLISION',
  'ZIP_PATH_CONFLICT',
  'ZIP_UNSAFE_MODE',
  'ZIP_SPECIAL_FILE',
  'ZIP_CRC_MISMATCH',
  'ZIP_SIZE_MISMATCH',
  'ZIP_INFLATE_BUDGET',
  'ZIP_ENTRY_TOO_LARGE',
  'ZIP_NESTED_ARCHIVE',
  'DESCRIPTOR_MISSING',
  'DESCRIPTOR_DUPLICATE',
  'DESCRIPTOR_TOO_LARGE',
  'DESCRIPTOR_INVALID_UTF8',
  'DESCRIPTOR_INVALID',
  'DESCRIPTOR_UNSUPPORTED',
  'DESCRIPTOR_MISMATCH',
  'ARTIFACT_PROFILE_MISMATCH',
  'ARTIFACT_ID_MISMATCH',
  'ARTIFACT_VERSION_MISMATCH',
  'ARTIFACT_DEPENDENCY_MISMATCH',
  'ARTIFACT_CONFLICT_MISMATCH',
]);

export const isKnownExtensionArtifactRejection = (
  reason: string,
): reason is ExtensionArtifactRejection => ARTIFACT_REJECTIONS.has(reason);
