/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import crypto from 'node:crypto';
import { isCanonicalExtensionUuid } from './extensions-control';

export const EXTENSION_OPERATION_STATE_ORDER = [
  'ADMITTED',
  'STAGED',
  'PUBLISH_INTENT',
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'AMBIGUOUS',
  'RESOLVED',
] as const;
export type ExtensionOperationState = (typeof EXTENSION_OPERATION_STATE_ORDER)[number];

export const EXTENSION_OPERATION_TERMINAL_STATES = ['SUCCEEDED', 'FAILED', 'RESOLVED'] as const;

export const EXTENSION_OPERATION_ACTIVE_STATES = [
  'ADMITTED',
  'STAGED',
  'PUBLISH_INTENT',
  'RUNNING',
  'AMBIGUOUS',
] as const;

/** States before any effect-capable dispatch; a proved refusal may FAIL them. */
export const EXTENSION_OPERATION_PRE_EFFECT_STATES = [
  'ADMITTED',
  'STAGED',
  'PUBLISH_INTENT',
] as const;

/**
 * States a fresh worker attempt may resume. Only `ADMITTED` (no durable stage
 * or intent yet) is resumable: `STAGED` already owns a lease-bound staging
 * attempt whose custody intake/journal ran, so a second claim would have to
 * re-enter the stage step with no ADMITTED->STAGED transition. A `STAGED` row
 * is refused `OPERATION_STALE` and its expired lease is failed by the
 * watchdog (`LEASE_EXPIRED`) exactly like any other pre-intent expiry.
 */
export const EXTENSION_OPERATION_RESUMABLE_STATES = ['ADMITTED'] as const;

/** Bounded attempts per operation; each attempt is one worker incarnation. */
export const EXTENSIONS_MAX_OPERATION_ATTEMPTS = 4;

/** Worker lease/deadline window for one attempt (design §4: stage ≤90 s). */
export const EXTENSIONS_WORKER_LEASE_MS = 90_000;

/**
 * Bounded post-202 reason codes recorded on terminal rows (column CHECK
 * `^[A-Z][A-Z0-9_]{0,63}$`). Design §5 requires CATALOG_STALE,
 * CATALOG_UNAVAILABLE, APPROVAL_REQUIRED, HOST_CUSTODY and BACKUP_REQUIRED;
 * the rest cover the remaining proved pre-effect refusals (including the
 * networkless inspector gate `ARTIFACT_REJECTED` / `INSPECTOR_UNAVAILABLE`)
 * and watchdog expiry.
 */
export const EXTENSION_OPERATION_REASONS = [
  'CATALOG_STALE',
  'CATALOG_UNAVAILABLE',
  'APPROVAL_REQUIRED',
  'HOST_CUSTODY',
  'BACKUP_REQUIRED',
  'TARGET_CHANGED',
  'TARGET_BUSY',
  'WORKER_LANE',
  'INSUFFICIENT_RESOURCES',
  'HOST_DRAIN',
  'AUTHORITY_LOST',
  'LEASE_EXPIRED',
  'ARTIFACT_REJECTED',
  'INSPECTOR_UNAVAILABLE',
  'PROBE_UNAVAILABLE',
  'EFFECT_REFUSED',
  'EFFECT_UNCERTAIN',
  'UNKNOWN',
] as const;
export type ExtensionOperationReason = (typeof EXTENSION_OPERATION_REASONS)[number];

export const isExtensionOperationReason = (value: string): value is ExtensionOperationReason =>
  EXTENSION_OPERATION_REASONS.some((reason) => reason === value);

/** Durable host-global worker slot key derived from the trusted installation ID. */
export const extensionWorkerSlotKey = (installationId: string): string =>
  crypto
    .createHash('sha256')
    .update(`minepanel.extension-worker-slot.v1\n${installationId}`, 'utf8')
    .digest('hex');

export const isExtensionPreEffectState = (state: ExtensionOperationState): boolean =>
  EXTENSION_OPERATION_PRE_EFFECT_STATES.some((candidate) => candidate === state);

export const isExtensionResumableState = (state: ExtensionOperationState): boolean =>
  EXTENSION_OPERATION_RESUMABLE_STATES.some((candidate) => candidate === state);

/**
 * Watchdog classification for an expired lease/deadline. Before a durable
 * publish intent the only possible outcome is a proved no-change FAILED;
 * `PUBLISH_INTENT`/`RUNNING` may already have dispatched an effect in later
 * increments and therefore fence to AMBIGUOUS (design §3 recovery).
 */
export const classifyExpiredOperationState = (
  state: ExtensionOperationState,
): 'FAILED' | 'AMBIGUOUS' | null => {
  if (state === 'ADMITTED' || state === 'STAGED') return 'FAILED';
  if (state === 'PUBLISH_INTENT' || state === 'RUNNING') return 'AMBIGUOUS';
  return null;
};

const TRANSITIONS = {
  ADMITTED: ['STAGED', 'FAILED', 'AMBIGUOUS'],
  STAGED: ['PUBLISH_INTENT', 'FAILED', 'AMBIGUOUS'],
  PUBLISH_INTENT: ['RUNNING', 'SUCCEEDED', 'FAILED', 'AMBIGUOUS'],
  RUNNING: ['SUCCEEDED', 'FAILED', 'AMBIGUOUS'],
  AMBIGUOUS: ['RESOLVED'],
  SUCCEEDED: [],
  FAILED: [],
  RESOLVED: [],
} satisfies Record<ExtensionOperationState, readonly ExtensionOperationState[]>;

export const isExtensionOperationState = (value: unknown): value is ExtensionOperationState =>
  typeof value === 'string' && EXTENSION_OPERATION_STATE_ORDER.some((state) => state === value);

export const isExtensionOperationTerminal = (state: ExtensionOperationState): boolean =>
  EXTENSION_OPERATION_TERMINAL_STATES.some((terminal) => terminal === state);

export const canAdvanceExtensionOperation = (
  from: ExtensionOperationState,
  to: ExtensionOperationState,
): boolean => TRANSITIONS[from].some((candidate) => candidate === to);

export interface ExtensionOperationIntentInput {
  readonly serverId: string;
  readonly actorId: string;
  readonly idempotencyKey: string;
  readonly action: string;
  readonly packageId: string;
  readonly releaseId?: string;
  readonly backupId?: string;
  readonly confirm: true;
  readonly inventoryRevision: string;
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

const canonicalIntent = (fields: readonly (readonly [string, string | undefined])[]): string =>
  `{${fields
    .filter((entry) => entry[1] !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`)
    .join(',')}}`;

/**
 * Canonical request hash for authoritative replay semantics (design §5).
 * Explicit fields only: absent optional fields hash as omitted, so a retry
 * with the same canonical body/revision matches while any changed action,
 * target, release, backup, actor/server scope or inventory revision conflicts.
 */
export const hashExtensionOperationIntent = (
  input: ExtensionOperationIntentInput,
): string | null => {
  if (
    !isCanonicalExtensionUuid(input.serverId) ||
    !isCanonicalExtensionUuid(input.idempotencyKey) ||
    !SHA256_PATTERN.test(input.inventoryRevision) ||
    input.actorId.length === 0 ||
    input.actorId.length > 128 ||
    input.confirm !== true ||
    !['install', 'update', 'enable', 'disable', 'remove', 'rollback'].includes(input.action)
  ) {
    return null;
  }
  if (!isCanonicalExtensionUuid(input.packageId)) return null;
  if (input.releaseId !== undefined && !isCanonicalExtensionUuid(input.releaseId)) return null;
  if (input.backupId !== undefined && !isCanonicalExtensionUuid(input.backupId)) return null;
  const releaseRequired =
    input.action === 'install' || input.action === 'update' || input.action === 'rollback';
  const backupRequired =
    input.action === 'update' || input.action === 'remove' || input.action === 'rollback';
  if (releaseRequired !== (input.releaseId !== undefined)) return null;
  if (backupRequired !== (input.backupId !== undefined)) return null;
  const canonical = canonicalIntent([
    ['version', '1'],
    ['serverId', input.serverId],
    ['actorId', input.actorId],
    ['action', input.action],
    ['packageId', input.packageId],
    ['releaseId', input.releaseId],
    ['backupId', input.backupId],
    ['confirm', 'true'],
    ['inventoryRevision', input.inventoryRevision],
  ]);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
};

export interface ExtensionOperationTransitionResult {
  readonly ok: boolean;
  readonly reason?: 'TERMINAL_STATE' | 'INVALID_TRANSITION' | 'INVALID_STATE';
}

export const evaluateExtensionOperationTransition = (
  from: unknown,
  to: unknown,
): ExtensionOperationTransitionResult => {
  if (!isExtensionOperationState(from) || !isExtensionOperationState(to)) {
    return { ok: false, reason: 'INVALID_STATE' };
  }
  if (isExtensionOperationTerminal(from)) return { ok: false, reason: 'TERMINAL_STATE' };
  if (!canAdvanceExtensionOperation(from, to)) return { ok: false, reason: 'INVALID_TRANSITION' };
  return { ok: true };
};
