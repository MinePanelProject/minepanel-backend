/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */

import type { ExtensionDispatchResourceDecision } from './extensions.resources';
import {
  type ExtensionOperationReason,
  type ExtensionOperationState,
  evaluateExtensionOperationTransition,
  isExtensionPreEffectState,
} from './extensions-operation-state';
import type { ExtensionTransitionRejection } from './extensions-transitions';

/**
 * The earlier of the final policy and approval reads must be at most 250 ms
 * old when an effect-capable dispatch starts (design §3 dispatch). No effect
 * exists in this increment; the pure check is exported so the future worker
 * applies the same rule.
 */
export const EXTENSIONS_DISPATCH_FRESHNESS_MS = 250;

/**
 * Effect-boundary authorization proof (design §3 dispatch). `checkedAtMs` is
 * the start of the earliest fresh session/policy/approval read that produced
 * this record; the Docker effect boundary refuses when it is older than the
 * 250 ms window at the moment the helper container would be created, and the
 * proof is bound to the exact operation attempt.
 */
export interface ExtensionEffectAuthorization {
  readonly operationId: string;
  readonly serverId: string;
  readonly actorId: string;
  readonly attempts: number;
  readonly incarnation: string;
  readonly catalogSha256: string;
  readonly inventoryRevision: string;
  readonly refreshRowId: string;
  readonly checkedAtMs: number;
}

export interface ExtensionEffectAuthorizationExpectation {
  readonly operationId: string;
  readonly serverId: string;
  readonly actorId: string;
  readonly attempts: number;
  readonly incarnation: string;
  readonly refreshRowId: string;
}

/** Binds an effect authorization proof to the exact operation attempt. */
export const isEffectAuthorizationBound = (
  authorization: ExtensionEffectAuthorization,
  expected: ExtensionEffectAuthorizationExpectation,
): boolean =>
  authorization.operationId === expected.operationId &&
  authorization.serverId === expected.serverId &&
  authorization.actorId === expected.actorId &&
  authorization.attempts === expected.attempts &&
  authorization.incarnation === expected.incarnation &&
  authorization.refreshRowId === expected.refreshRowId;

/**
 * Verifies the networkless inspector receipt handed to the publish boundary: it
 * must be bound to the same operation, server, sealed slot digest and byte
 * length the publish request will mount, so no path can publish bytes that
 * never passed the inspector.
 */
export const isEffectInspectionBound = (
  inspection: {
    readonly operationId: string;
    readonly serverId: string;
    readonly slotSha256: string;
    readonly slotBytes: number;
  },
  expected: {
    readonly operationId: string;
    readonly serverId: string;
    readonly sha256: string;
    readonly bytes: number;
  },
): boolean =>
  inspection.operationId === expected.operationId &&
  inspection.serverId === expected.serverId &&
  inspection.slotSha256 === expected.sha256 &&
  inspection.slotBytes === expected.bytes;

/**
 * Typed pre-effect refusals for the dispatch boundary (design §5). The names
 * double as the bounded operation `reason` codes recorded after `202`, except
 * `WRITES_DISABLED`, `LEASE_EXPIRED` and `OPERATION_STALE` which cannot settle
 * an operation because the write path is off or the caller no longer holds a
 * live lease (watchdog or operator disposition handles those).
 */
export const EXTENSION_DISPATCH_REFUSALS = [
  'WRITES_DISABLED',
  'HOST_DRAIN',
  'OPERATION_STALE',
  'LEASE_EXPIRED',
  'AUTHORITY_LOST',
  'CATALOG_STALE',
  'CATALOG_UNAVAILABLE',
  'APPROVAL_REQUIRED',
  'HOST_CUSTODY',
  'BACKUP_REQUIRED',
  'TARGET_CHANGED',
  'TARGET_BUSY',
  'WORKER_LANE',
  'INSUFFICIENT_RESOURCES',
  'PROBE_UNAVAILABLE',
] as const;
export type ExtensionDispatchRefusal = (typeof EXTENSION_DISPATCH_REFUSALS)[number];

export const isExtensionDispatchRefusal = (value: string): value is ExtensionDispatchRefusal =>
  EXTENSION_DISPATCH_REFUSALS.some((refusal) => refusal === value);

const SETTLEABLE_REFUSAL_REASONS = {
  HOST_DRAIN: 'HOST_DRAIN',
  AUTHORITY_LOST: 'AUTHORITY_LOST',
  CATALOG_STALE: 'CATALOG_STALE',
  CATALOG_UNAVAILABLE: 'CATALOG_UNAVAILABLE',
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  HOST_CUSTODY: 'HOST_CUSTODY',
  BACKUP_REQUIRED: 'BACKUP_REQUIRED',
  TARGET_CHANGED: 'TARGET_CHANGED',
  TARGET_BUSY: 'TARGET_BUSY',
  WORKER_LANE: 'WORKER_LANE',
  INSUFFICIENT_RESOURCES: 'INSUFFICIENT_RESOURCES',
  PROBE_UNAVAILABLE: 'PROBE_UNAVAILABLE',
} as const satisfies Partial<Record<ExtensionDispatchRefusal, ExtensionOperationReason>>;

/**
 * Maps a dispatch refusal to the operation reason code recorded on FAILED.
 * Returns null when the refusal cannot settle a terminal row: writes off (no
 * worker DB writes), lost/expired lease (watchdog or operator disposition),
 * or a stale expected state (CAS loses to the current attempt).
 */
export const dispatchRefusalReason = (
  refusal: ExtensionDispatchRefusal,
): ExtensionOperationReason | null => {
  if (isSettleableDispatchRefusal(refusal)) return SETTLEABLE_REFUSAL_REASONS[refusal];
  return null;
};

export const isSettleableDispatchRefusal = (
  refusal: ExtensionDispatchRefusal,
): refusal is keyof typeof SETTLEABLE_REFUSAL_REASONS =>
  Object.hasOwn(SETTLEABLE_REFUSAL_REASONS, refusal);

export const dispatchRefusalForTransition = (
  reasons: readonly ExtensionTransitionRejection[],
): ExtensionDispatchRefusal => {
  if (reasons.includes('RELEASE_NOT_APPROVED') || reasons.includes('APPROVAL_REQUIRED')) {
    return 'APPROVAL_REQUIRED';
  }
  if (
    reasons.includes('BACKUP_REQUIRED') ||
    reasons.includes('BACKUP_MISMATCH') ||
    reasons.includes('CHECKPOINT_MISSING') ||
    reasons.includes('PREDECESSOR_PROTECTED')
  ) {
    return 'BACKUP_REQUIRED';
  }
  if (reasons.includes('SLOT_CAP') || reasons.includes('ACTIVE_CAP')) {
    return 'INSUFFICIENT_RESOURCES';
  }
  return 'TARGET_CHANGED';
};

export const dispatchRefusalForResources = (
  decision: ExtensionDispatchResourceDecision,
): ExtensionDispatchRefusal | null => {
  if (decision.ok) return null;
  if (decision.reasons.includes('WORKER_LANE')) return 'WORKER_LANE';
  return 'INSUFFICIENT_RESOURCES';
};

export type ExtensionCustodyDispatchInput =
  | { readonly kind: 'unconfigured' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'unenrolled' }
  | { readonly kind: 'quarantined' }
  | {
      readonly kind: 'enrolled';
      readonly state: 'active' | 'retiring' | 'retired';
      readonly hold: boolean;
    };

/**
 * Fail-closed dispatch custody classification: an operation exists for an
 * enrolled server, so unenrolled/unconfigured/unavailable/quarantined/hold or
 * non-active host records all refuse as HOST_CUSTODY (design §3).
 */
export const dispatchRefusalForCustody = (
  custody: ExtensionCustodyDispatchInput,
): ExtensionDispatchRefusal | null => {
  if (custody.kind !== 'enrolled') return 'HOST_CUSTODY';
  if (custody.state !== 'active' || custody.hold) return 'HOST_CUSTODY';
  return null;
};

export interface ExtensionLeaseExpectation {
  readonly state: ExtensionOperationState;
  readonly attempts: number;
  readonly incarnation: string;
}

export interface ExtensionLeaseObservation {
  readonly state: ExtensionOperationState;
  readonly attempts: number;
  readonly incarnation: string | null;
  readonly live: boolean;
}

export type ExtensionLeaseCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly refusal: 'OPERATION_STALE' | 'LEASE_EXPIRED' };

/**
 * Strict ownership check shared by every worker CAS: the row must still be in
 * the expected state at the expected attempt and incarnation, and the lease
 * deadline must not have passed (DB clock, evaluated in SQL as `live`).
 */
export const evaluateExtensionOperationLease = (
  expected: ExtensionLeaseExpectation,
  observed: ExtensionLeaseObservation,
): ExtensionLeaseCheck => {
  if (
    observed.state !== expected.state ||
    observed.attempts !== expected.attempts ||
    observed.incarnation !== expected.incarnation
  ) {
    return { ok: false, refusal: 'OPERATION_STALE' };
  }
  if (!observed.live) return { ok: false, refusal: 'LEASE_EXPIRED' };
  return { ok: true };
};

/** Pure state-transition gate for a worker advance before any side effect. */
export const evaluateWorkerTransition = (
  from: ExtensionOperationState,
  to: ExtensionOperationState,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly refusal: 'INVALID_TRANSITION' | 'OPERATION_STALE' } => {
  const transition = evaluateExtensionOperationTransition(from, to);
  if (transition.ok) return { ok: true };
  if (transition.reason === 'TERMINAL_STATE') return { ok: false, refusal: 'OPERATION_STALE' };
  return { ok: false, refusal: 'INVALID_TRANSITION' };
};

export const canFailPreEffect = (state: ExtensionOperationState): boolean =>
  isExtensionPreEffectState(state) && evaluateExtensionOperationTransition(state, 'FAILED').ok;

export const isDispatchEvidenceFresh = (checkedAtMs: number, startAtMs: number): boolean =>
  Number.isFinite(checkedAtMs) &&
  Number.isFinite(startAtMs) &&
  startAtMs >= checkedAtMs &&
  startAtMs - checkedAtMs <= EXTENSIONS_DISPATCH_FRESHNESS_MS;
