/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */

import {
  EXTENSIONS_MAX_ACTIVE_JARS,
  EXTENSIONS_MAX_JAR_BYTES,
  EXTENSIONS_MAX_SLOTS,
} from './extensions.resources';
import {
  type ExtensionCatalogRelease,
  type ExtensionProfilePin,
  isCanonicalExtensionUuid,
} from './extensions-control';

export const EXTENSION_ACTIONS = [
  'install',
  'update',
  'enable',
  'disable',
  'remove',
  'rollback',
] as const;
export type ExtensionAction = (typeof EXTENSION_ACTIONS)[number];

export type ExtensionSlotState = 'enabled' | 'disabled' | 'removed';

export interface ExtensionSlotSnapshot {
  readonly packageId: string;
  readonly releaseId: string;
  readonly state: ExtensionSlotState;
  /** Recorded sealed digest/length of the slot's current release (design §2.1). */
  readonly digest: string;
  readonly sizeBytes: number;
  readonly predecessorReleaseId: string | null;
  readonly predecessorEnabled: boolean | null;
  readonly predecessorBackupId: string | null;
  readonly predecessorReceiptSha256: string | null;
  /** Protected predecessor checkpoint awaiting verified boot (design §3). */
  readonly protectedUntilBoot?: boolean;
}

export interface ExtensionVerifiedBackup {
  readonly backupId: string;
  readonly receiptSha256: string;
}

export type ExtensionTransitionRejection =
  | 'INVALID_INPUT'
  | 'PACKAGE_EXISTS'
  | 'PACKAGE_MISSING'
  | 'RELEASE_MISSING'
  | 'RELEASE_NOT_APPROVED'
  | 'RELEASE_UNCHANGED'
  | 'PROFILE_MISMATCH'
  | 'ACTION_NOT_APPLICABLE'
  | 'CHECKPOINT_MISSING'
  | 'BACKUP_REQUIRED'
  | 'BACKUP_MISMATCH'
  | 'PREDECESSOR_PROTECTED'
  | 'SLOT_CAP'
  | 'ACTIVE_CAP'
  | 'DUPLICATE_PACKAGE'
  | 'DUPLICATE_LOADER_ID'
  | 'APPROVAL_REQUIRED'
  | 'DEPENDENCY_UNSATISFIED'
  | 'CONFLICT_DETECTED'
  | 'DEPENDENCY_CYCLE';

export interface ExtensionTransitionInput {
  readonly action: ExtensionAction;
  readonly serverId: string;
  readonly profile: ExtensionProfilePin;
  readonly packageId: string;
  readonly releaseId?: string;
  readonly backupId?: string;
  readonly backupReceiptSha256?: string;
  readonly items: readonly ExtensionSlotSnapshot[];
  readonly approvedReleases: readonly ExtensionCatalogRelease[];
}

export interface ExtensionTransitionSuccess {
  readonly ok: true;
  readonly nextSlot: ExtensionSlotSnapshot;
  readonly proposedEnabled: readonly {
    readonly packageId: string;
    readonly releaseId: string;
  }[];
}

export type ExtensionTransitionResult =
  | ExtensionTransitionSuccess
  | { readonly ok: false; readonly reasons: readonly ExtensionTransitionRejection[] };

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

const sameProfile = (a: ExtensionProfilePin, b: ExtensionProfilePin): boolean =>
  a.provider === b.provider &&
  a.minecraftVersion === b.minecraftVersion &&
  a.loaderVersion === b.loaderVersion &&
  a.jvmVersion === b.jvmVersion &&
  a.image === b.image &&
  a.platform === b.platform;

const failWith = (
  ...reasons: readonly ExtensionTransitionRejection[]
): ExtensionTransitionResult => ({ ok: false, reasons });

const validateBackup = (
  input: ExtensionTransitionInput,
  required: boolean,
): readonly ExtensionTransitionRejection[] => {
  const reasons: ExtensionTransitionRejection[] = [];
  const hasBackup = input.backupId !== undefined;
  const hasReceipt = input.backupReceiptSha256 !== undefined;
  if (!required) {
    if (hasBackup || hasReceipt) reasons.push('INVALID_INPUT');
    return reasons;
  }
  if (!hasBackup || !hasReceipt) reasons.push('BACKUP_REQUIRED');
  if (hasBackup && !isCanonicalExtensionUuid(input.backupId)) reasons.push('INVALID_INPUT');
  if (hasReceipt && !SHA256_PATTERN.test(input.backupReceiptSha256 ?? '')) {
    reasons.push('BACKUP_MISMATCH');
  }
  return reasons;
};

const buildNextSlot = (
  input: ExtensionTransitionInput,
  current: ExtensionSlotSnapshot | undefined,
  catalogByRelease: ReadonlyMap<string, ExtensionCatalogRelease>,
): { nextSlot: ExtensionSlotSnapshot } | { reasons: readonly ExtensionTransitionRejection[] } => {
  const packageId = input.packageId;
  const clearPredecessor = {
    predecessorReleaseId: null,
    predecessorEnabled: null,
    predecessorBackupId: null,
    predecessorReceiptSha256: null,
  };
  const backupFields =
    input.backupId !== undefined && input.backupReceiptSha256 !== undefined
      ? {
          backupId: input.backupId,
          receiptSha256: input.backupReceiptSha256,
        }
      : null;
  switch (input.action) {
    case 'install': {
      if (current !== undefined) return { reasons: ['PACKAGE_EXISTS'] };
      const releaseId = input.releaseId;
      if (releaseId === undefined || !isCanonicalExtensionUuid(releaseId)) {
        return { reasons: ['INVALID_INPUT'] };
      }
      const release = catalogByRelease.get(releaseId);
      if (release === undefined) return { reasons: ['RELEASE_NOT_APPROVED'] };
      if (release.packageId !== packageId) return { reasons: ['INVALID_INPUT'] };
      if (!sameProfile(release.profile, input.profile)) return { reasons: ['PROFILE_MISMATCH'] };
      return {
        nextSlot: {
          packageId,
          releaseId,
          state: 'disabled',
          digest: release.sha256,
          sizeBytes: release.bytes,
          ...clearPredecessor,
          protectedUntilBoot: false,
        },
      };
    }
    case 'update': {
      if (current === undefined) return { reasons: ['PACKAGE_MISSING'] };
      if (current.state === 'removed') return { reasons: ['ACTION_NOT_APPLICABLE'] };
      if (current.protectedUntilBoot === true) return { reasons: ['PREDECESSOR_PROTECTED'] };
      const releaseId = input.releaseId;
      if (
        releaseId === undefined ||
        !isCanonicalExtensionUuid(releaseId) ||
        releaseId === current.releaseId
      ) {
        return {
          reasons: [releaseId === current.releaseId ? 'RELEASE_UNCHANGED' : 'INVALID_INPUT'],
        };
      }
      const release = catalogByRelease.get(releaseId);
      if (release === undefined) return { reasons: ['RELEASE_NOT_APPROVED'] };
      if (release.packageId !== packageId) return { reasons: ['INVALID_INPUT'] };
      if (!sameProfile(release.profile, input.profile)) return { reasons: ['PROFILE_MISMATCH'] };
      if (backupFields === null) return { reasons: ['BACKUP_REQUIRED'] };
      return {
        nextSlot: {
          packageId,
          releaseId,
          state: current.state === 'enabled' ? 'enabled' : 'disabled',
          digest: release.sha256,
          sizeBytes: release.bytes,
          predecessorReleaseId: current.releaseId,
          predecessorEnabled: current.state === 'enabled',
          predecessorBackupId: backupFields.backupId,
          predecessorReceiptSha256: backupFields.receiptSha256,
          protectedUntilBoot: true,
        },
      };
    }
    case 'enable': {
      if (current === undefined) return { reasons: ['PACKAGE_MISSING'] };
      if (current.state !== 'disabled') return { reasons: ['ACTION_NOT_APPLICABLE'] };
      if (input.releaseId !== undefined) return { reasons: ['INVALID_INPUT'] };
      return { nextSlot: { ...current, state: 'enabled' } };
    }
    case 'disable': {
      if (current === undefined) return { reasons: ['PACKAGE_MISSING'] };
      if (current.state !== 'enabled') return { reasons: ['ACTION_NOT_APPLICABLE'] };
      if (input.releaseId !== undefined) return { reasons: ['INVALID_INPUT'] };
      return { nextSlot: { ...current, state: 'disabled' } };
    }
    case 'remove': {
      if (current === undefined) return { reasons: ['PACKAGE_MISSING'] };
      if (current.state === 'removed') return { reasons: ['ACTION_NOT_APPLICABLE'] };
      if (current.protectedUntilBoot === true) return { reasons: ['PREDECESSOR_PROTECTED'] };
      if (input.releaseId !== undefined) return { reasons: ['INVALID_INPUT'] };
      if (backupFields === null) return { reasons: ['BACKUP_REQUIRED'] };
      return {
        nextSlot: {
          packageId,
          releaseId: current.releaseId,
          state: 'removed',
          digest: current.digest,
          sizeBytes: current.sizeBytes,
          predecessorReleaseId: current.releaseId,
          predecessorEnabled: current.state === 'enabled',
          predecessorBackupId: backupFields.backupId,
          predecessorReceiptSha256: backupFields.receiptSha256,
          protectedUntilBoot: true,
        },
      };
    }
    case 'rollback': {
      if (current === undefined) return { reasons: ['PACKAGE_MISSING'] };
      if (current.predecessorReleaseId === null) return { reasons: ['CHECKPOINT_MISSING'] };
      if (
        current.predecessorReceiptSha256 === null ||
        current.predecessorBackupId === null ||
        current.predecessorEnabled === null
      ) {
        return { reasons: ['BACKUP_REQUIRED'] };
      }
      if (input.releaseId !== undefined && input.releaseId !== current.predecessorReleaseId) {
        return { reasons: ['INVALID_INPUT'] };
      }
      if (input.backupId !== current.predecessorBackupId) return { reasons: ['BACKUP_MISMATCH'] };
      if (input.backupReceiptSha256 !== undefined) return { reasons: ['INVALID_INPUT'] };
      const restoredRelease = catalogByRelease.get(current.predecessorReleaseId);
      if (restoredRelease === undefined) return { reasons: ['RELEASE_NOT_APPROVED'] };
      if (!sameProfile(restoredRelease.profile, input.profile)) {
        return { reasons: ['PROFILE_MISMATCH'] };
      }
      if (restoredRelease.packageId !== packageId) return { reasons: ['INVALID_INPUT'] };
      return {
        nextSlot: {
          packageId,
          releaseId: current.predecessorReleaseId,
          state: current.predecessorEnabled ? 'enabled' : 'disabled',
          digest: restoredRelease.sha256,
          sizeBytes: restoredRelease.bytes,
          ...clearPredecessor,
          protectedUntilBoot: false,
        },
      };
    }
    default:
      return { reasons: ['INVALID_INPUT'] };
  }
};

const validateEnabledSet = (
  items: readonly ExtensionSlotSnapshot[],
  catalogByRelease: ReadonlyMap<string, ExtensionCatalogRelease>,
  requireApproved: boolean,
): readonly ExtensionTransitionRejection[] => {
  const reasons: ExtensionTransitionRejection[] = [];
  const enabled = items.filter((item) => item.state === 'enabled');
  if (enabled.length > EXTENSIONS_MAX_ACTIVE_JARS) reasons.push('ACTIVE_CAP');
  const loaderOwners = new Map<string, string>();
  const enabledReleaseByPackage = new Map<string, ExtensionCatalogRelease>();
  const releaseOwners = new Map<string, string>();
  const packageByRelease = new Map<string, string>();
  for (const item of enabled) {
    if (releaseOwners.has(item.releaseId)) reasons.push('DUPLICATE_PACKAGE');
    releaseOwners.set(item.releaseId, item.packageId);
    packageByRelease.set(item.releaseId, item.packageId);
    const release = catalogByRelease.get(item.releaseId);
    if (release === undefined) {
      // Reduction (disable/remove) may reduce a revoked set without
      // re-approving unchanged surviving bytes (design §2.1); activating or
      // introducing bytes still requires every enabled release approved.
      if (requireApproved) reasons.push('APPROVAL_REQUIRED');
      continue;
    }
    if (release.packageId !== item.packageId) {
      reasons.push('INVALID_INPUT');
      continue;
    }
    if (release.sha256 !== item.digest || release.bytes !== item.sizeBytes) {
      reasons.push('APPROVAL_REQUIRED');
      continue;
    }
    enabledReleaseByPackage.set(item.packageId, release);
    for (const loaderId of release.loaderIds) {
      const key = `${release.profile.provider}:${loaderId.toLowerCase()}`;
      const owner = loaderOwners.get(key);
      if (owner !== undefined && owner !== item.packageId) reasons.push('DUPLICATE_LOADER_ID');
      loaderOwners.set(key, item.packageId);
    }
  }
  if (reasons.length > 0) return reasons;
  const graph = new Map<string, Set<string>>();
  for (const [packageId, release] of enabledReleaseByPackage) {
    const deps = new Set<string>();
    for (const pin of release.requires) {
      const owner = packageByRelease.get(pin);
      if (owner === undefined) {
        reasons.push('DEPENDENCY_UNSATISFIED');
        continue;
      }
      deps.add(owner);
    }
    for (const conflict of release.conflicts) {
      if (packageByRelease.has(conflict)) {
        reasons.push('CONFLICT_DETECTED');
      }
      if (conflict === release.releaseId) reasons.push('CONFLICT_DETECTED');
    }
    graph.set(packageId, deps);
  }
  if (reasons.length > 0) return reasons;
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (node: string): boolean => {
    if (visited.has(node)) return false;
    if (visiting.has(node)) return true;
    visiting.add(node);
    for (const next of graph.get(node) ?? []) {
      if (visit(next)) return true;
    }
    visiting.delete(node);
    visited.add(node);
    return false;
  };
  for (const node of graph.keys()) {
    if (visit(node)) {
      reasons.push('DEPENDENCY_CYCLE');
      break;
    }
  }
  return reasons;
};

/**
 * Pure flag-off Gate B transition/dependency validator (design §§2, 3, 5).
 * No automatic cascade, no inference from unmanaged files and no approval
 * bypass: every proposed enabled set is validated in full.
 */
export const evaluateExtensionTransition = (
  input: ExtensionTransitionInput,
): ExtensionTransitionResult => {
  if (
    !isCanonicalExtensionUuid(input.serverId) ||
    !isCanonicalExtensionUuid(input.packageId) ||
    !EXTENSION_ACTIONS.includes(input.action)
  ) {
    return failWith('INVALID_INPUT');
  }
  const packageIds = new Set<string>();
  for (const item of input.items) {
    if (!isCanonicalExtensionUuid(item.packageId) || !isCanonicalExtensionUuid(item.releaseId)) {
      return failWith('INVALID_INPUT');
    }
    if (
      !SHA256_PATTERN.test(item.digest) ||
      !Number.isSafeInteger(item.sizeBytes) ||
      item.sizeBytes < 1 ||
      item.sizeBytes > EXTENSIONS_MAX_JAR_BYTES
    ) {
      return failWith('INVALID_INPUT');
    }
    if (packageIds.has(item.packageId)) return failWith('DUPLICATE_PACKAGE');
    packageIds.add(item.packageId);
    if (
      item.predecessorReleaseId !== null &&
      !isCanonicalExtensionUuid(item.predecessorReleaseId)
    ) {
      return failWith('INVALID_INPUT');
    }
    if (
      item.predecessorReceiptSha256 !== null &&
      !SHA256_PATTERN.test(item.predecessorReceiptSha256)
    ) {
      return failWith('INVALID_INPUT');
    }
    if (
      item.predecessorReleaseId !== null &&
      (item.predecessorEnabled === null) !== (item.predecessorBackupId === null)
    ) {
      return failWith('INVALID_INPUT');
    }
    if (
      (item.predecessorBackupId === null) !== (item.predecessorReceiptSha256 === null) &&
      item.predecessorReleaseId !== null
    ) {
      return failWith('INVALID_INPUT');
    }
  }
  if (input.items.length > EXTENSIONS_MAX_SLOTS) return failWith('SLOT_CAP');
  const catalogByRelease = new Map<string, ExtensionCatalogRelease>();
  for (const release of input.approvedReleases) {
    if (catalogByRelease.has(release.releaseId)) return failWith('INVALID_INPUT');
    catalogByRelease.set(release.releaseId, release);
  }
  const backupRequirement: readonly ExtensionTransitionRejection[] =
    input.action === 'update' || input.action === 'remove'
      ? validateBackup(input, true)
      : input.action === 'rollback'
        ? [
            ...(input.backupId === undefined
              ? (['BACKUP_REQUIRED'] as const)
              : !isCanonicalExtensionUuid(input.backupId)
                ? (['INVALID_INPUT'] as const)
                : []),
            ...(input.backupReceiptSha256 !== undefined ? (['INVALID_INPUT'] as const) : []),
          ]
        : validateBackup(input, false);
  if (backupRequirement.length > 0) return { ok: false, reasons: backupRequirement };
  const current = input.items.find((item) => item.packageId === input.packageId);
  const built = buildNextSlot(input, current, catalogByRelease);
  if ('reasons' in built) return failWith(...built.reasons);
  const nextItems: ExtensionSlotSnapshot[] = [];
  let replaced = false;
  for (const item of input.items) {
    if (item.packageId === input.packageId) {
      nextItems.push(built.nextSlot);
      replaced = true;
    } else {
      nextItems.push(item);
    }
  }
  if (!replaced) nextItems.push(built.nextSlot);
  if (nextItems.length > EXTENSIONS_MAX_SLOTS) return failWith('SLOT_CAP');
  const requireApproved = input.action !== 'disable' && input.action !== 'remove';
  const reasons = validateEnabledSet(nextItems, catalogByRelease, requireApproved);
  if (reasons.length > 0) return { ok: false, reasons };
  const proposedEnabled = nextItems
    .filter((item) => item.state === 'enabled')
    .map((item) => ({ packageId: item.packageId, releaseId: item.releaseId }))
    .sort((a, b) => a.packageId.localeCompare(b.packageId));
  return { ok: true, nextSlot: built.nextSlot, proposedEnabled };
};
