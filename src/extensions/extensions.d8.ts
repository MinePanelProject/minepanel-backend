import crypto from 'node:crypto';

export const D8_BACKUP_MIN_GAP_MS = 5_000;
export const D8_BACKUP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface D8ContainerEvidence {
  readonly containerId: string;
  readonly expectedContainerId: string;
  readonly managedLabel: string | null;
  readonly serverIdLabel: string | null;
  readonly expectedServerId: string;
  readonly running: boolean;
  readonly paused: boolean;
  readonly restarting: boolean;
  readonly dead: boolean;
  readonly status: string;
  readonly pid: number;
  readonly restartPolicyName: string;
  readonly startedAt: string;
  readonly finishedAt: string;
}

export interface D8BackupEvidence {
  readonly backupId: string;
  readonly serverId: string;
  readonly expectedServerId: string;
  readonly status: string;
  readonly containerIdAtClaim: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly dispatchAt: string;
  readonly bindingAttestedAt: string;
  readonly dbNow: string;
  readonly clockContinuityKnown: boolean;
}

export type D8EvidenceRefusal =
  | 'TARGET_MISMATCH'
  | 'NOT_STOPPED'
  | 'RUN_INVALID'
  | 'CLOCK_UNTRUSTED'
  | 'BACKUP_REQUIRED';

export type D8EvidenceDecision =
  | {
      readonly ok: true;
      readonly receipt: {
        readonly backupId: string;
        readonly containerId: string;
        readonly startedAt: string;
        readonly finishedAt: string;
      };
    }
  | { readonly ok: false; readonly reason: D8EvidenceRefusal };

const parseTime = (value: string | null): number | null => {
  if (value === null || value.length === 0 || value === '0001-01-01T00:00:00Z') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * Gate A D-8 evidence seam (design §3): fail-closed last-run inference for
 * update/remove. No schema or archive change; missing/stale/contradictory
 * evidence refuses with ExtensionBackupRequired, unknown clock with
 * ExtensionUnavailable/clock refusal. Never falls back to a STOPPED row or
 * manifest timestamp.
 */
export type ExtensionStoppedTargetDecision =
  | {
      readonly ok: true;
      readonly startedAt: string;
      readonly finishedAt: string;
    }
  | { readonly ok: false; readonly reason: 'TARGET_MISMATCH' | 'NOT_STOPPED' | 'RUN_INVALID' };

/**
 * Fresh exact stopped-target proof shared by every publish action (P1-06):
 * the exact enrolled container id, managed/server labels, a genuinely stopped
 * state (exited, no live PID, not paused/restarting/dead), restart policy
 * `no` and a real completed run tuple (`StartedAt < FinishedAt`).
 */
export const evaluateExtensionStoppedTarget = (
  container: D8ContainerEvidence,
): ExtensionStoppedTargetDecision => {
  if (
    container.containerId !== container.expectedContainerId ||
    container.managedLabel !== 'true' ||
    container.serverIdLabel !== container.expectedServerId
  ) {
    return { ok: false, reason: 'TARGET_MISMATCH' };
  }
  if (
    container.running ||
    container.paused ||
    container.restarting ||
    container.dead ||
    container.pid !== 0 ||
    container.status !== 'exited' ||
    container.restartPolicyName !== 'no'
  ) {
    return { ok: false, reason: 'NOT_STOPPED' };
  }
  const runStarted = parseTime(container.startedAt);
  const runFinished = parseTime(container.finishedAt);
  if (runStarted === null || runFinished === null || runStarted >= runFinished) {
    return { ok: false, reason: 'RUN_INVALID' };
  }
  return { ok: true, startedAt: container.startedAt, finishedAt: container.finishedAt };
};

export const evaluateD8BackupEvidence = (
  container: D8ContainerEvidence,
  backup: D8BackupEvidence,
): D8EvidenceDecision => {
  const target = evaluateExtensionStoppedTarget(container);
  if (!target.ok) return { ok: false, reason: target.reason };
  if (backup.serverId !== backup.expectedServerId) {
    return { ok: false, reason: 'TARGET_MISMATCH' };
  }
  const runFinished = parseTime(container.finishedAt);
  if (runFinished === null) return { ok: false, reason: 'RUN_INVALID' };
  if (!backup.clockContinuityKnown) {
    return { ok: false, reason: 'CLOCK_UNTRUSTED' };
  }
  if (
    backup.status !== 'SUCCEEDED' ||
    backup.containerIdAtClaim !== container.containerId ||
    backup.startedAt === null ||
    backup.finishedAt === null
  ) {
    return { ok: false, reason: 'BACKUP_REQUIRED' };
  }
  const backupStarted = parseTime(backup.startedAt);
  const backupFinished = parseTime(backup.finishedAt);
  const dispatchAt = parseTime(backup.dispatchAt);
  const attestedAt = parseTime(backup.bindingAttestedAt);
  const dbNow = parseTime(backup.dbNow);
  if (
    backupStarted === null ||
    backupFinished === null ||
    dispatchAt === null ||
    attestedAt === null ||
    dbNow === null
  ) {
    return { ok: false, reason: 'BACKUP_REQUIRED' };
  }
  if (
    backupStarted <= runFinished + D8_BACKUP_MIN_GAP_MS ||
    backupStarted <= attestedAt + D8_BACKUP_MIN_GAP_MS ||
    backupStarted > backupFinished ||
    backupFinished > dbNow ||
    backupStarted < dispatchAt ||
    backupStarted - dispatchAt > D8_BACKUP_MAX_AGE_MS
  ) {
    return { ok: false, reason: 'BACKUP_REQUIRED' };
  }
  return {
    ok: true,
    receipt: {
      backupId: backup.backupId,
      containerId: container.containerId,
      startedAt: container.startedAt,
      finishedAt: container.finishedAt,
    },
  };
};

// ---------------------------------------------------------------------------
// Gate B increment 7: verified D-8 receipt persistence and freshness boundary
// ---------------------------------------------------------------------------

export const EXTENSION_D8_RECEIPT_VERSION = 1 as const;
export const EXTENSION_D8_RECEIPT_MAX_BYTES = 2048;
export const D8_CLOCK_MAX_SKEW_MS = 5_000;

const D8_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const D8_SHA_PATTERN = /^[0-9a-f]{64}$/u;
const D8_DIGITS_PATTERN = /^[0-9]{1,20}$/u;
const D8_BINDING_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/u;
const D8_VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,64}$/u;

/**
 * Bounded verified receipt persisted with the operation (and, on a committed
 * update/remove, with the predecessor checkpoint). It binds server/enrollment/
 * operation/backup/package/release identity, the enrolled binding generation,
 * the observed stopped run tuple, the verified pair evidence counters and the
 * optional historical checkpoint receipt digest for a rollback. No paths,
 * bytes, source metadata or archive contents are stored.
 */
export interface ExtensionD8Receipt {
  readonly version: typeof EXTENSION_D8_RECEIPT_VERSION;
  readonly serverId: string;
  readonly enrollmentId: string;
  readonly operationId: string;
  readonly backupId: string;
  readonly packageId: string;
  readonly releaseId: string;
  readonly jarSha256: string;
  readonly jarBytes: number;
  readonly minecraftVersion: string;
  readonly bindingGeneration: string;
  readonly containerId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly archiveSha256: string;
  readonly manifestSha256: string;
  readonly archiveBytes: number;
  readonly sourceBytes: number;
  readonly largestFileBytes: number;
  readonly entries: number;
  readonly archiveDevice: string;
  readonly archiveInode: string;
  readonly manifestDevice: string;
  readonly manifestInode: string;
  readonly predecessorReceiptSha256: string | null;
  readonly verifiedAt: string;
}

const D8_RECEIPT_KEYS = [
  'version',
  'serverId',
  'enrollmentId',
  'operationId',
  'backupId',
  'packageId',
  'releaseId',
  'jarSha256',
  'jarBytes',
  'minecraftVersion',
  'bindingGeneration',
  'containerId',
  'startedAt',
  'finishedAt',
  'archiveSha256',
  'manifestSha256',
  'archiveBytes',
  'sourceBytes',
  'largestFileBytes',
  'entries',
  'archiveDevice',
  'archiveInode',
  'manifestDevice',
  'manifestInode',
  'predecessorReceiptSha256',
  'verifiedAt',
] as const;

const D8_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/u;

const isD8Time = (value: string): boolean =>
  D8_TIME_PATTERN.test(value) && Number.isFinite(Date.parse(value));

type D8ReceiptValue = string | number | null;
type D8ReceiptRecord = Readonly<Partial<{ [K in keyof ExtensionD8Receipt]: D8ReceiptValue }>>;

const parseD8String = (record: D8ReceiptRecord, key: keyof ExtensionD8Receipt): string | null => {
  const value = record[key];
  return typeof value === 'string' ? value : null;
};

const parseD8Count = (record: D8ReceiptRecord, key: keyof ExtensionD8Receipt): number | null => {
  const value = record[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;
};

/**
 * Stable canonical serialization of a receipt (fixed key order) used both for
 * the persisted sha256 digest and for equality checks. Callers build receipts
 * through `buildExtensionD8Receipt`, so field shapes are already validated.
 */
export const canonicalExtensionD8Receipt = (receipt: ExtensionD8Receipt): string =>
  JSON.stringify([
    receipt.version,
    receipt.serverId,
    receipt.enrollmentId,
    receipt.operationId,
    receipt.backupId,
    receipt.packageId,
    receipt.releaseId,
    receipt.jarSha256,
    receipt.jarBytes,
    receipt.minecraftVersion,
    receipt.bindingGeneration,
    receipt.containerId,
    receipt.startedAt,
    receipt.finishedAt,
    receipt.archiveSha256,
    receipt.manifestSha256,
    receipt.archiveBytes,
    receipt.sourceBytes,
    receipt.largestFileBytes,
    receipt.entries,
    receipt.archiveDevice,
    receipt.archiveInode,
    receipt.manifestDevice,
    receipt.manifestInode,
    receipt.predecessorReceiptSha256,
    receipt.verifiedAt,
  ]);

export const extensionD8ReceiptSha256 = (receipt: ExtensionD8Receipt): string =>
  crypto.createHash('sha256').update(canonicalExtensionD8Receipt(receipt), 'utf8').digest('hex');

export const buildExtensionD8Receipt = (
  fields: Omit<ExtensionD8Receipt, 'version'>,
): ExtensionD8Receipt | null => {
  const receipt: ExtensionD8Receipt = { version: EXTENSION_D8_RECEIPT_VERSION, ...fields };
  const parsed = parseExtensionD8Receipt(receipt);
  if (parsed === null) return null;
  if (Buffer.byteLength(JSON.stringify(receipt), 'utf8') > EXTENSION_D8_RECEIPT_MAX_BYTES) {
    return null;
  }
  return parsed;
};

/**
 * Strict parser for a persisted receipt (DB jsonb value). Unknown, missing,
 * mistyped, non-canonical or oversize receipts are refused, never repaired.
 */
export const parseExtensionD8Receipt = (raw: unknown): ExtensionD8Receipt | null => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  // SAFETY: object/array/null was checked above; field reads go through the
  // typed parseD8String/parseD8Count helpers below.
  const record = raw as D8ReceiptRecord;
  const keys = Object.keys(record);
  if (keys.length !== D8_RECEIPT_KEYS.length) return null;
  if (!D8_RECEIPT_KEYS.every((key) => Object.hasOwn(record, key))) return null;
  if (record.version !== EXTENSION_D8_RECEIPT_VERSION) return null;
  const serverId = parseD8String(record, 'serverId');
  const enrollmentId = parseD8String(record, 'enrollmentId');
  const operationId = parseD8String(record, 'operationId');
  const backupId = parseD8String(record, 'backupId');
  const packageId = parseD8String(record, 'packageId');
  const releaseId = parseD8String(record, 'releaseId');
  const jarSha256 = parseD8String(record, 'jarSha256');
  const jarBytes = parseD8Count(record, 'jarBytes');
  const minecraftVersion = parseD8String(record, 'minecraftVersion');
  const bindingGeneration = parseD8String(record, 'bindingGeneration');
  const containerId = parseD8String(record, 'containerId');
  const startedAt = parseD8String(record, 'startedAt');
  const finishedAt = parseD8String(record, 'finishedAt');
  const archiveSha256 = parseD8String(record, 'archiveSha256');
  const manifestSha256 = parseD8String(record, 'manifestSha256');
  const archiveBytes = parseD8Count(record, 'archiveBytes');
  const sourceBytes = parseD8Count(record, 'sourceBytes');
  const largestFileBytes = parseD8Count(record, 'largestFileBytes');
  const entries = parseD8Count(record, 'entries');
  const archiveDevice = parseD8String(record, 'archiveDevice');
  const archiveInode = parseD8String(record, 'archiveInode');
  const manifestDevice = parseD8String(record, 'manifestDevice');
  const manifestInode = parseD8String(record, 'manifestInode');
  const predecessorRaw = record.predecessorReceiptSha256;
  const verifiedAt = parseD8String(record, 'verifiedAt');
  if (
    serverId === null ||
    enrollmentId === null ||
    operationId === null ||
    backupId === null ||
    packageId === null ||
    releaseId === null ||
    jarSha256 === null ||
    jarBytes === null ||
    minecraftVersion === null ||
    bindingGeneration === null ||
    containerId === null ||
    startedAt === null ||
    finishedAt === null ||
    archiveSha256 === null ||
    manifestSha256 === null ||
    archiveBytes === null ||
    sourceBytes === null ||
    largestFileBytes === null ||
    entries === null ||
    archiveDevice === null ||
    archiveInode === null ||
    manifestDevice === null ||
    manifestInode === null ||
    verifiedAt === null
  ) {
    return null;
  }
  if (
    !D8_UUID_PATTERN.test(serverId) ||
    !D8_UUID_PATTERN.test(enrollmentId) ||
    !D8_UUID_PATTERN.test(operationId) ||
    !D8_UUID_PATTERN.test(backupId) ||
    !D8_UUID_PATTERN.test(packageId) ||
    !D8_UUID_PATTERN.test(releaseId)
  ) {
    return null;
  }
  if (!D8_VERSION_PATTERN.test(minecraftVersion) || !D8_BINDING_PATTERN.test(bindingGeneration)) {
    return null;
  }
  if (!D8_SHA_PATTERN.test(containerId)) return null;
  if (!D8_SHA_PATTERN.test(jarSha256)) return null;
  if (jarBytes > 33_554_432) return null;
  if (!isD8Time(startedAt) || !isD8Time(finishedAt) || !isD8Time(verifiedAt)) return null;
  if (Date.parse(startedAt) >= Date.parse(finishedAt)) return null;
  if (!D8_SHA_PATTERN.test(archiveSha256) || !D8_SHA_PATTERN.test(manifestSha256)) return null;
  if (
    !D8_DIGITS_PATTERN.test(archiveDevice) ||
    !D8_DIGITS_PATTERN.test(archiveInode) ||
    !D8_DIGITS_PATTERN.test(manifestDevice) ||
    !D8_DIGITS_PATTERN.test(manifestInode)
  ) {
    return null;
  }
  let predecessorReceiptSha256: string | null;
  if (predecessorRaw === null) {
    predecessorReceiptSha256 = null;
  } else if (typeof predecessorRaw === 'string' && D8_SHA_PATTERN.test(predecessorRaw)) {
    predecessorReceiptSha256 = predecessorRaw;
  } else {
    return null;
  }
  const parsed: ExtensionD8Receipt = {
    version: EXTENSION_D8_RECEIPT_VERSION,
    serverId,
    enrollmentId,
    operationId,
    backupId,
    packageId,
    releaseId,
    jarSha256,
    jarBytes,
    minecraftVersion,
    bindingGeneration,
    containerId,
    startedAt,
    finishedAt,
    archiveSha256,
    manifestSha256,
    archiveBytes,
    sourceBytes,
    largestFileBytes,
    entries,
    archiveDevice,
    archiveInode,
    manifestDevice,
    manifestInode,
    predecessorReceiptSha256,
    verifiedAt,
  };
  if (Buffer.byteLength(JSON.stringify(parsed), 'utf8') > EXTENSION_D8_RECEIPT_MAX_BYTES) {
    return null;
  }
  return parsed;
};

export const sameExtensionD8Receipt = (a: ExtensionD8Receipt, b: ExtensionD8Receipt): boolean =>
  canonicalExtensionD8Receipt(a) === canonicalExtensionD8Receipt(b);
