/* eslint-disable anti-slop/no-runtime-typeof */
export const EXTENSIONS_MAX_ENROLLED = 4;
export const EXTENSIONS_MAX_SLOTS = 24;
export const EXTENSIONS_MAX_ACTIVE_JARS = 16;
export const EXTENSIONS_MAX_LOADER_ENTRIES = 256;
export const EXTENSIONS_MAX_JAR_BYTES = 32 * 1024 * 1024;
export const EXTENSIONS_MAX_EXPANDED_BYTES = 256 * 1024 * 1024;
export const EXTENSIONS_MAX_ENTRY_BYTES = 64 * 1024 * 1024;
export const EXTENSIONS_MAX_ZIP_ENTRIES = 8_192;
export const EXTENSIONS_MAX_DESCRIPTOR_BYTES = 64 * 1024;
export const EXTENSIONS_PROJECT_MAX_BYTES = 512 * 1024 * 1024;
export const EXTENSIONS_PROJECT_MAX_INODES = 4_096;
export const EXTENSIONS_PROJECT_RESERVE_BYTES = 16 * 1024 * 1024;
export const EXTENSIONS_PROJECT_RESERVE_INODES = 64;
export const EXTENSIONS_HOST_MIN_FREE_BYTES = 1024 * 1024 * 1024;
export const EXTENSIONS_HOST_MIN_FREE_INODES = 1_024;
export const EXTENSIONS_WORKER_LANES = 1;
export const EXTENSIONS_DAILY_OPERATIONS = 24;

export interface ExtensionResourceInput {
  readonly enrolledServers: number;
  readonly slots: number;
  readonly activeJars: number;
  readonly loaderEntries: number;
  readonly jarBytes: number;
  readonly expandedBytes: number;
  readonly largestEntryBytes: number;
  readonly zipEntries: number;
  readonly descriptorBytes: number;
  readonly projectUsedBytes: number;
  readonly projectUsedInodes: number;
  readonly hostFreeBytes: number;
  readonly hostFreeInodes: number;
  readonly activeWorkers: number;
  readonly admittedOperationsToday: number;
}

export interface ExtensionAdmissionResourceInput {
  readonly enrolledServers: number;
  readonly slots: number;
  readonly activeJars: number;
  readonly jarBytes: number;
  readonly admittedOperationsToday: number;
}

export type ExtensionAdmissionResourceRefusal =
  | 'ENROLLED_CAP'
  | 'SLOT_CAP'
  | 'ACTIVE_JAR_CAP'
  | 'JAR_SIZE'
  | 'DAILY_OPERATION_CAP';

export type ExtensionAdmissionResourceDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly reasons: readonly ExtensionAdmissionResourceRefusal[] };

export type ExtensionWorkerSlotRefusal = 'WORKER_LANE';

export type ExtensionWorkerSlotDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly reasons: readonly ExtensionWorkerSlotRefusal[] };

/**
 * Host-global worker lane ceiling (design §4: one lane per trusted
 * installation). `activeWorkers` counts other live worker attempts holding the
 * same host worker slot key; the lane refuses once the ceiling is reached.
 */
export const evaluateExtensionWorkerSlot = (activeWorkers: number): ExtensionWorkerSlotDecision => {
  if (!isNonNegative(activeWorkers)) {
    return { ok: false, reasons: ['WORKER_LANE'] };
  }
  if (activeWorkers >= EXTENSIONS_WORKER_LANES) return { ok: false, reasons: ['WORKER_LANE'] };
  return { ok: true };
};

export interface ExtensionDispatchResourceInput {
  readonly enrolledServers: number;
  readonly slots: number;
  readonly activeJars: number;
  readonly jarBytes: number;
  readonly activeWorkers: number;
}

export type ExtensionDispatchResourceRefusal =
  | 'ENROLLED_CAP'
  | 'SLOT_CAP'
  | 'ACTIVE_JAR_CAP'
  | 'JAR_SIZE'
  | 'WORKER_LANE';

export type ExtensionDispatchResourceDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly reasons: readonly ExtensionDispatchResourceRefusal[] };

/**
 * Dispatch-time subset of the same Gate A ceilings: the DB-known inventory
 * counters plus the host worker lane. Host/filesystem inspection ceilings stay
 * with the future effect worker that can measure them; no second source of
 * truth for the numeric ceilings.
 */
export const evaluateExtensionDispatchResources = (
  input: ExtensionDispatchResourceInput,
): ExtensionDispatchResourceDecision => {
  const fields = [
    input.enrolledServers,
    input.slots,
    input.activeJars,
    input.jarBytes,
    input.activeWorkers,
  ];
  if (!fields.every(isNonNegative)) {
    return { ok: false, reasons: ['JAR_SIZE'] };
  }
  const reasons: ExtensionDispatchResourceRefusal[] = [];
  if (input.enrolledServers > EXTENSIONS_MAX_ENROLLED) reasons.push('ENROLLED_CAP');
  if (input.slots > EXTENSIONS_MAX_SLOTS) reasons.push('SLOT_CAP');
  if (input.activeJars > EXTENSIONS_MAX_ACTIVE_JARS) reasons.push('ACTIVE_JAR_CAP');
  if (input.jarBytes > EXTENSIONS_MAX_JAR_BYTES) reasons.push('JAR_SIZE');
  if (!evaluateExtensionWorkerSlot(input.activeWorkers).ok) reasons.push('WORKER_LANE');
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
};

/**
 * Admission-time subset of the design §4 ceilings. Artifact-expanded, loader
 * entry, project/host disk/inode and worker lane ceilings stay enforced by the
 * dispatch/worker stages because they require host inspection; admission
 * enforces only the database-known counts and approved artifact byte cap.
 */
export const evaluateExtensionAdmissionResources = (
  input: ExtensionAdmissionResourceInput,
): ExtensionAdmissionResourceDecision => {
  const fields = [
    input.enrolledServers,
    input.slots,
    input.activeJars,
    input.jarBytes,
    input.admittedOperationsToday,
  ];
  if (!fields.every(isNonNegative)) {
    return { ok: false, reasons: ['JAR_SIZE'] };
  }
  const reasons: ExtensionAdmissionResourceRefusal[] = [];
  if (input.enrolledServers > EXTENSIONS_MAX_ENROLLED) reasons.push('ENROLLED_CAP');
  if (input.slots > EXTENSIONS_MAX_SLOTS) reasons.push('SLOT_CAP');
  if (input.activeJars > EXTENSIONS_MAX_ACTIVE_JARS) reasons.push('ACTIVE_JAR_CAP');
  if (input.jarBytes > EXTENSIONS_MAX_JAR_BYTES) reasons.push('JAR_SIZE');
  if (input.admittedOperationsToday >= EXTENSIONS_DAILY_OPERATIONS) {
    reasons.push('DAILY_OPERATION_CAP');
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
};

export type ExtensionResourceRefusal =
  | 'ENROLLED_CAP'
  | 'SLOT_CAP'
  | 'ACTIVE_JAR_CAP'
  | 'LOADER_ENTRY_CAP'
  | 'JAR_SIZE'
  | 'EXPANDED_SIZE'
  | 'ENTRY_SIZE'
  | 'ZIP_ENTRY_CAP'
  | 'DESCRIPTOR_SIZE'
  | 'PROJECT_QUOTA'
  | 'PROJECT_INODE_QUOTA'
  | 'HOST_DISK_FLOOR'
  | 'HOST_INODE_FLOOR'
  | 'WORKER_LANE'
  | 'DAILY_OPERATION_CAP';

export type ExtensionResourceDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly reasons: readonly ExtensionResourceRefusal[] };

const isNonNegative = (value: number): boolean =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * Measured storage counters (design §4): host free bytes/free inodes of the
 * filesystem holding the extension state, and the used bytes/inodes of the
 * enrolled project (per-server private store plus the profile loader tree).
 */
export interface ExtensionStorageCounters {
  readonly hostFreeBytes: number;
  readonly hostFreeInodes: number;
  readonly projectUsedBytes: number;
  readonly projectUsedInodes: number;
}

export type ExtensionStorageFloorRefusal =
  | 'PROJECT_QUOTA'
  | 'PROJECT_INODE_QUOTA'
  | 'HOST_DISK_FLOOR'
  | 'HOST_INODE_FLOOR';

export type ExtensionStorageFloorDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly reasons: readonly ExtensionStorageFloorRefusal[] };

/**
 * Design §4 storage floors and project quota, from measured counters. The
 * reserve inside the project (≥16 MiB / 64 inodes) is excluded from the usable
 * budget; pending, retained, displaced and orphan bytes all count. The host
 * floor is `max(existing disk floor, 1 GiB)` and ≥1,024 free inodes. A counter
 * that is not a non-negative safe integer refuses closed.
 */
export const evaluateExtensionStorageFloors = (
  counters: ExtensionStorageCounters,
  hostFloorBytes: number = EXTENSIONS_HOST_MIN_FREE_BYTES,
): ExtensionStorageFloorDecision => {
  const fields = [
    counters.hostFreeBytes,
    counters.hostFreeInodes,
    counters.projectUsedBytes,
    counters.projectUsedInodes,
    hostFloorBytes,
  ];
  if (!fields.every(isNonNegative)) return { ok: false, reasons: ['PROJECT_QUOTA'] };
  const reasons: ExtensionStorageFloorRefusal[] = [];
  if (counters.projectUsedBytes + EXTENSIONS_PROJECT_RESERVE_BYTES > EXTENSIONS_PROJECT_MAX_BYTES) {
    reasons.push('PROJECT_QUOTA');
  }
  if (
    counters.projectUsedInodes + EXTENSIONS_PROJECT_RESERVE_INODES >
    EXTENSIONS_PROJECT_MAX_INODES
  ) {
    reasons.push('PROJECT_INODE_QUOTA');
  }
  if (counters.hostFreeBytes < hostFloorBytes) reasons.push('HOST_DISK_FLOOR');
  if (counters.hostFreeInodes < EXTENSIONS_HOST_MIN_FREE_INODES) reasons.push('HOST_INODE_FLOOR');
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
};

/**
 * Gate A resource/quota seam (design §4 pilot ceilings). Pending, retained,
 * displaced and orphan bytes count; there is no credit for old bytes before
 * safe removal and no free-space-only fallback. The four storage counters are
 * evaluated by the shared {@link evaluateExtensionStorageFloors} rule.
 */
export const evaluateExtensionResourceBudget = (
  input: ExtensionResourceInput,
): ExtensionResourceDecision => {
  const reasons: ExtensionResourceRefusal[] = [];
  const fields = [
    input.enrolledServers,
    input.slots,
    input.activeJars,
    input.loaderEntries,
    input.jarBytes,
    input.expandedBytes,
    input.largestEntryBytes,
    input.zipEntries,
    input.descriptorBytes,
    input.projectUsedBytes,
    input.projectUsedInodes,
    input.hostFreeBytes,
    input.hostFreeInodes,
    input.activeWorkers,
    input.admittedOperationsToday,
  ];
  if (!fields.every(isNonNegative)) {
    return { ok: false, reasons: ['PROJECT_QUOTA'] };
  }
  if (input.enrolledServers > EXTENSIONS_MAX_ENROLLED) reasons.push('ENROLLED_CAP');
  if (input.slots > EXTENSIONS_MAX_SLOTS) reasons.push('SLOT_CAP');
  if (input.activeJars > EXTENSIONS_MAX_ACTIVE_JARS) reasons.push('ACTIVE_JAR_CAP');
  if (input.loaderEntries > EXTENSIONS_MAX_LOADER_ENTRIES) reasons.push('LOADER_ENTRY_CAP');
  if (input.jarBytes > EXTENSIONS_MAX_JAR_BYTES) reasons.push('JAR_SIZE');
  if (input.expandedBytes > EXTENSIONS_MAX_EXPANDED_BYTES) reasons.push('EXPANDED_SIZE');
  if (input.largestEntryBytes > EXTENSIONS_MAX_ENTRY_BYTES) reasons.push('ENTRY_SIZE');
  if (input.zipEntries > EXTENSIONS_MAX_ZIP_ENTRIES) reasons.push('ZIP_ENTRY_CAP');
  if (input.descriptorBytes > EXTENSIONS_MAX_DESCRIPTOR_BYTES) reasons.push('DESCRIPTOR_SIZE');
  const storage = evaluateExtensionStorageFloors({
    hostFreeBytes: input.hostFreeBytes,
    hostFreeInodes: input.hostFreeInodes,
    projectUsedBytes: input.projectUsedBytes,
    projectUsedInodes: input.projectUsedInodes,
  });
  if (!storage.ok) reasons.push(...storage.reasons);
  if (input.activeWorkers >= EXTENSIONS_WORKER_LANES) reasons.push('WORKER_LANE');
  if (input.admittedOperationsToday >= EXTENSIONS_DAILY_OPERATIONS) {
    reasons.push('DAILY_OPERATION_CAP');
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
};
