/* eslint-disable anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import { parseDockerStartedAtUtcNanos } from 'src/docker/runtime-target-identity';
import {
  computePortableProfileDigestV2,
  freezePortableProfileV2,
  type PortableProfileV2,
} from 'src/player-management/player-read-profile';
import {
  SEALED_ENROLLMENT_GENERATED_SCHEMA,
  SEALED_ENROLLMENT_INPUTS,
} from './sealed-enrollment.generated';

/**
 * Sealed per-run enrollment authority (B2 design §2 item 2 and §2.3).
 *
 * Records are validated and deep-frozen from the generated build input only.
 * The normal build ships an empty collection, so no production enrollment
 * exists. Runtime handles are opaque tokens bound to a validated registry in
 * module-private WeakMaps; copied metadata objects are never accepted.
 */
export const SEALED_ENROLLMENT_SCHEMA_V1 = 'minepanel.sealed-enrollment.v1' as const;

export type SealedEnrollmentOperationName = 'roster.list' | 'whitelist.list';

export interface SealedEnrollmentOperationV1 {
  readonly operation: SealedEnrollmentOperationName;
  readonly evidenceRevision: string;
}

export interface SealedEnrollmentInputV1 {
  readonly schema: typeof SEALED_ENROLLMENT_SCHEMA_V1;
  readonly enrollmentId: string;
  readonly enrollmentRevision: string;
  readonly approvedAtEpochMs: number;
  readonly expiresAtEpochMs: number;
  readonly serverId: string;
  readonly containerId: string;
  readonly startedAt: string;
  readonly imageId: string;
  readonly runtimeConfigDigest: string;
  readonly profileConfigDigest: string;
  readonly profileRevision: string;
  readonly startupEnvelopeDigest: string;
  readonly artifactRuntimeIdentity: string;
  readonly provider: 'VANILLA';
  readonly gameVersion: '1.21.1';
  readonly platform: 'linux/arm64';
  readonly onlineMode: boolean;
  readonly portableProfile: PortableProfileV2;
  readonly operations: readonly SealedEnrollmentOperationV1[];
}

export interface SealedEnrollmentHandle {
  readonly kind: 'sealed-enrollment-handle-v1';
}

export interface SealedEnrollmentRegistry {
  readonly kind: 'sealed-enrollment-registry-v1';
}

export interface SealedEnrollmentCapture {
  readonly handle: SealedEnrollmentHandle;
  readonly enrollmentId: string;
  readonly enrollmentRevision: string;
  readonly approvedAtEpochMs: number;
  readonly expiresAtEpochMs: number;
  readonly wallCapturedAtMs: number;
  readonly monoCapturedAtMs: number;
  readonly monotonicExpiresAtMs: number;
  readonly serverId: string;
  readonly containerId: string;
  readonly startedAt: string;
  readonly imageId: string;
  readonly runtimeConfigDigest: string;
  readonly profileConfigDigest: string;
  readonly profileRevision: string;
  readonly startupEnvelopeDigest: string;
  readonly artifactRuntimeIdentity: string;
  readonly provider: 'VANILLA';
  readonly gameVersion: '1.21.1';
  readonly platform: 'linux/arm64';
  readonly onlineMode: boolean;
  readonly operation: SealedEnrollmentOperationName;
  readonly evidenceRevision: string;
}

export type SealedEnrollmentClockReason =
  | 'enrollment_expired'
  | 'enrollment_mismatch'
  | 'enrollment_clock_untrusted';

export type SealedEnrollmentClockResult =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; reason: SealedEnrollmentClockReason }>;

export type SealedEnrollmentCaptureResult =
  | Readonly<{ ok: true; capture: SealedEnrollmentCapture }>
  | Readonly<{ ok: false; reason: SealedEnrollmentClockReason }>;

interface EnrollmentClockState {
  wallHighMs: number | null;
  monotonicHighMs: number | null;
  fault: 'enrollment_expired' | 'enrollment_clock_untrusted' | null;
}

interface CaptureBinding {
  readonly record: SealedEnrollmentInputV1;
  readonly operation: SealedEnrollmentOperationV1;
  readonly handle: SealedEnrollmentHandle;
  readonly wallCapturedAtMs: number;
  readonly monoCapturedAtMs: number;
  readonly monotonicExpiresAtMs: number;
}

interface RegistryState {
  readonly recordsByHandle: WeakMap<object, SealedEnrollmentInputV1>;
  readonly clockByHandle: WeakMap<object, EnrollmentClockState>;
  readonly captures: WeakMap<object, CaptureBinding>;
  readonly handles: readonly SealedEnrollmentHandle[];
  readonly empty: boolean;
}

/**
 * Registry state lookup. Production keeps one module-private WeakMap, so no
 * other module can read or register authority. Under Jest (NODE_ENV=test only)
 * isolated module copies used to mint fixture registries share this per-registry
 * WeakMap; every registry still owns its private records/clock/capture maps and
 * membership remains per registry object, never module-global handle authority.
 */
const REGISTRY_STATES_KEY = Symbol.for(
  'minepanel.player-read.sealed-enrollment.registry-states.v1',
);
type RegistryStates = WeakMap<object, RegistryState>;
const resolveRegistryStates = (): RegistryStates => {
  if (process.env.NODE_ENV !== 'test') return new WeakMap<object, RegistryState>();
  const host = globalThis as typeof globalThis & { [REGISTRY_STATES_KEY]?: RegistryStates };
  const existing = host[REGISTRY_STATES_KEY];
  if (existing !== undefined) return existing;
  const created: RegistryStates = new WeakMap<object, RegistryState>();
  Object.defineProperty(host, REGISTRY_STATES_KEY, {
    value: created,
    configurable: true,
    enumerable: false,
    writable: false,
  });
  return created;
};
const registryStates = resolveRegistryStates();

const INPUT_KEYS = [
  'schema',
  'enrollmentId',
  'enrollmentRevision',
  'approvedAtEpochMs',
  'expiresAtEpochMs',
  'serverId',
  'containerId',
  'startedAt',
  'imageId',
  'runtimeConfigDigest',
  'profileConfigDigest',
  'profileRevision',
  'startupEnvelopeDigest',
  'artifactRuntimeIdentity',
  'provider',
  'gameVersion',
  'platform',
  'onlineMode',
  'portableProfile',
  'operations',
] as const;
const OPERATION_KEYS = ['operation', 'evidenceRevision'] as const;
const CAPTURE_KEYS = [
  'handle',
  'enrollmentId',
  'enrollmentRevision',
  'approvedAtEpochMs',
  'expiresAtEpochMs',
  'wallCapturedAtMs',
  'monoCapturedAtMs',
  'monotonicExpiresAtMs',
  'serverId',
  'containerId',
  'startedAt',
  'imageId',
  'runtimeConfigDigest',
  'profileConfigDigest',
  'profileRevision',
  'startupEnvelopeDigest',
  'artifactRuntimeIdentity',
  'provider',
  'gameVersion',
  'platform',
  'onlineMode',
  'operation',
  'evidenceRevision',
] as const;
const FORBIDDEN_SECRET_KEY =
  /^(?:rconPassword|rcon_password|rconPass|env|environment|rawEnv|secret|password|pass|token|accessToken|refreshToken|credential|credentials|cookie|apiKey|privateKey|key)$/iu;
const ENROLLMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const REVISION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/u;
const RUNTIME_IDENTITY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const CONTAINER_ID_PATTERN = /^[0-9a-f]{64}$/u;
const IMAGE_ID_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/u;
const MAX_ENROLLMENT_WINDOW_MS = 24 * 60 * 60 * 1000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const actual = Object.keys(value);
  if (actual.length !== keys.length) return false;
  return keys.every((key) => Object.hasOwn(value, key));
};

const hasForbiddenKey = (value: unknown, depth = 0): boolean => {
  if (depth > 4) return true;
  if (Array.isArray(value)) return value.some((entry) => hasForbiddenKey(entry, depth + 1));
  if (!isRecord(value)) return false;
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_SECRET_KEY.test(key)) return true;
    if (hasForbiddenKey(entry, depth + 1)) return true;
  }
  return false;
};

const isOperationName = (value: unknown): value is SealedEnrollmentOperationName =>
  value === 'roster.list' || value === 'whitelist.list';

const parseOperation = (value: unknown): SealedEnrollmentOperationV1 | null => {
  if (!isRecord(value) || !hasExactKeys(value, OPERATION_KEYS)) return null;
  if (!isOperationName(value.operation)) return null;
  if (
    typeof value.evidenceRevision !== 'string' ||
    !REVISION_PATTERN.test(value.evidenceRevision)
  ) {
    return null;
  }
  return Object.freeze({
    operation: value.operation,
    evidenceRevision: value.evidenceRevision,
  });
};

/** Strict closed-shape parse of one reviewed enrollment input record. */
export const parseSealedEnrollmentInputV1 = (value: unknown): SealedEnrollmentInputV1 | null => {
  if (!isRecord(value) || !hasExactKeys(value, INPUT_KEYS)) return null;
  if (hasForbiddenKey(value)) return null;
  if (value.schema !== SEALED_ENROLLMENT_SCHEMA_V1) return null;
  if (typeof value.enrollmentId !== 'string' || !ENROLLMENT_ID_PATTERN.test(value.enrollmentId)) {
    return null;
  }
  if (
    typeof value.enrollmentRevision !== 'string' ||
    !REVISION_PATTERN.test(value.enrollmentRevision)
  ) {
    return null;
  }
  const approvedAtEpochMs = value.approvedAtEpochMs;
  const expiresAtEpochMs = value.expiresAtEpochMs;
  if (
    typeof approvedAtEpochMs !== 'number' ||
    !Number.isSafeInteger(approvedAtEpochMs) ||
    approvedAtEpochMs <= 0 ||
    typeof expiresAtEpochMs !== 'number' ||
    !Number.isSafeInteger(expiresAtEpochMs) ||
    expiresAtEpochMs <= approvedAtEpochMs ||
    expiresAtEpochMs - approvedAtEpochMs > MAX_ENROLLMENT_WINDOW_MS
  ) {
    return null;
  }
  if (typeof value.serverId !== 'string' || !UUID_PATTERN.test(value.serverId)) return null;
  if (typeof value.containerId !== 'string' || !CONTAINER_ID_PATTERN.test(value.containerId)) {
    return null;
  }
  if (
    typeof value.startedAt !== 'string' ||
    parseDockerStartedAtUtcNanos(value.startedAt) !== value.startedAt
  ) {
    return null;
  }
  if (typeof value.imageId !== 'string' || !IMAGE_ID_PATTERN.test(value.imageId)) return null;
  const runtimeConfigDigest = value.runtimeConfigDigest;
  const profileConfigDigest = value.profileConfigDigest;
  const startupEnvelopeDigest = value.startupEnvelopeDigest;
  if (typeof runtimeConfigDigest !== 'string' || !DIGEST_PATTERN.test(runtimeConfigDigest)) {
    return null;
  }
  if (typeof profileConfigDigest !== 'string' || !DIGEST_PATTERN.test(profileConfigDigest)) {
    return null;
  }
  if (typeof startupEnvelopeDigest !== 'string' || !DIGEST_PATTERN.test(startupEnvelopeDigest)) {
    return null;
  }
  if (typeof value.profileRevision !== 'string' || !REVISION_PATTERN.test(value.profileRevision)) {
    return null;
  }
  if (
    typeof value.artifactRuntimeIdentity !== 'string' ||
    !RUNTIME_IDENTITY_PATTERN.test(value.artifactRuntimeIdentity)
  ) {
    return null;
  }
  if (value.provider !== 'VANILLA' || value.gameVersion !== '1.21.1') return null;
  if (value.platform !== 'linux/arm64') return null;
  if (typeof value.onlineMode !== 'boolean') return null;
  const portableProfile = freezePortableProfileV2(value.portableProfile);
  if (portableProfile === null) return null;
  if (
    portableProfile.onlineMode !== value.onlineMode ||
    portableProfile.provider !== value.provider ||
    portableProfile.gameVersion !== value.gameVersion ||
    portableProfile.platform !== value.platform
  ) {
    return null;
  }
  const computedProfileDigest = computePortableProfileDigestV2(portableProfile);
  if (computedProfileDigest !== profileConfigDigest) return null;
  if (!Array.isArray(value.operations) || value.operations.length === 0) return null;
  if (value.operations.length > 2) return null;
  const operations: SealedEnrollmentOperationV1[] = [];
  const seenOperations = new Set<string>();
  for (const rawOperation of value.operations) {
    const operation = parseOperation(rawOperation);
    if (operation === null) return null;
    if (seenOperations.has(operation.operation)) return null;
    seenOperations.add(operation.operation);
    operations.push(operation);
  }
  return Object.freeze({
    schema: SEALED_ENROLLMENT_SCHEMA_V1,
    enrollmentId: value.enrollmentId,
    enrollmentRevision: value.enrollmentRevision,
    approvedAtEpochMs,
    expiresAtEpochMs,
    serverId: value.serverId,
    containerId: value.containerId,
    startedAt: value.startedAt,
    imageId: value.imageId,
    runtimeConfigDigest,
    profileConfigDigest,
    profileRevision: value.profileRevision,
    startupEnvelopeDigest,
    artifactRuntimeIdentity: value.artifactRuntimeIdentity,
    provider: 'VANILLA',
    gameVersion: '1.21.1',
    platform: 'linux/arm64',
    onlineMode: value.onlineMode,
    portableProfile,
    operations: Object.freeze(operations),
  });
};

type ValidatedInput = SealedEnrollmentInputV1;

const sameRun = (left: ValidatedInput, right: ValidatedInput): boolean =>
  left.serverId === right.serverId &&
  left.containerId === right.containerId &&
  left.startedAt === right.startedAt;

const sameEnrollmentIdentity = (left: ValidatedInput, right: ValidatedInput): boolean =>
  left.enrollmentId === right.enrollmentId && left.enrollmentRevision === right.enrollmentRevision;

/**
 * Builds a validated, frozen registry. Malformed records and duplicate run /
 * enrollment identities are dropped entirely so they can never shadow or
 * confer ambiguous authority. Handles and captures are bound only to this
 * registry's private WeakMaps; there is no module-global handle lookup.
 */
const buildSealedEnrollmentRegistry = (inputs: unknown): SealedEnrollmentRegistry => {
  const recordsByHandle = new WeakMap<object, SealedEnrollmentInputV1>();
  const clockByHandle = new WeakMap<object, EnrollmentClockState>();
  const captures = new WeakMap<object, CaptureBinding>();
  const handles: SealedEnrollmentHandle[] = [];
  const parsed: ValidatedInput[] = [];
  if (Array.isArray(inputs)) {
    for (const input of inputs) {
      const record = parseSealedEnrollmentInputV1(input);
      if (record !== null) parsed.push(record);
    }
  }
  for (const record of parsed) {
    const duplicateRun = parsed.filter((other) => sameRun(record, other)).length > 1;
    const duplicateIdentity =
      parsed.filter((other) => sameEnrollmentIdentity(record, other)).length > 1;
    if (duplicateRun || duplicateIdentity) continue;
    // SAFETY: handle token shape is opaque; membership is tracked only via this registry's WeakMaps.
    const handle = Object.freeze({ kind: 'sealed-enrollment-handle-v1' }) as SealedEnrollmentHandle;
    recordsByHandle.set(handle, record);
    clockByHandle.set(handle, { wallHighMs: null, monotonicHighMs: null, fault: null });
    handles.push(handle);
  }
  const state: RegistryState = {
    recordsByHandle,
    clockByHandle,
    captures,
    handles: Object.freeze(handles),
    empty: handles.length === 0,
  };
  const registry = Object.freeze({
    kind: 'sealed-enrollment-registry-v1',
  }) as SealedEnrollmentRegistry;
  registryStates.set(registry, state);
  return registry;
};

export const SEALED_ENROLLMENT_REGISTRY: SealedEnrollmentRegistry =
  buildSealedEnrollmentRegistry(SEALED_ENROLLMENT_INPUTS);

export const SEALED_ENROLLMENT_GENERATED_MODULE_SCHEMA = SEALED_ENROLLMENT_GENERATED_SCHEMA;

export const isSealedEnrollmentRegistryEmpty = (registry: SealedEnrollmentRegistry): boolean => {
  const state = registryStates.get(registry);
  return state === undefined || state.empty;
};

export const sealedEnrollmentHandleCount = (registry: SealedEnrollmentRegistry): number => {
  const state = registryStates.get(registry);
  return state?.handles.length ?? 0;
};

const resolveHandleRecord = (
  registry: SealedEnrollmentRegistry,
  handle: unknown,
): Readonly<{
  record: SealedEnrollmentInputV1;
  state: RegistryState;
  handle: SealedEnrollmentHandle;
}> | null => {
  const state = registryStates.get(registry);
  if (state === undefined) return null;
  const typedHandle = state.handles.find((entry) => entry === handle);
  if (typedHandle === undefined) return null;
  const record = state.recordsByHandle.get(typedHandle);
  if (record === undefined) return null;
  return { record, state, handle: typedHandle };
};

/**
 * Reads the immutable non-secret enrollment view for a valid registry handle.
 * Returns null for forged handles, foreign registries or missing records.
 */
export const readSealedEnrollment = (
  registry: SealedEnrollmentRegistry,
  handle: unknown,
): SealedEnrollmentInputV1 | null => {
  const state = registryStates.get(registry);
  if (state === undefined || !isRecord(handle)) return null;
  const record = state.recordsByHandle.get(handle);
  return record ?? null;
};

export const listSealedEnrollmentHandles = (
  registry: SealedEnrollmentRegistry,
): readonly SealedEnrollmentHandle[] => registryStates.get(registry)?.handles ?? Object.freeze([]);

export interface SealedEnrollmentTargetQuery {
  readonly serverId: string;
  readonly containerId: string;
  readonly kind: SealedEnrollmentOperationName;
  readonly provider: string;
  readonly gameVersion: string;
  readonly onlineMode: boolean;
}

export const findSealedEnrollmentHandlesForTarget = (
  registry: SealedEnrollmentRegistry,
  query: SealedEnrollmentTargetQuery,
): readonly SealedEnrollmentHandle[] => {
  const state = registryStates.get(registry);
  if (state === undefined) return Object.freeze([]);
  const matches: SealedEnrollmentHandle[] = [];
  for (const handle of state.handles) {
    const record = state.recordsByHandle.get(handle);
    if (record === undefined) continue;
    if (
      record.serverId !== query.serverId ||
      record.containerId !== query.containerId ||
      record.provider !== query.provider ||
      record.gameVersion !== query.gameVersion ||
      record.onlineMode !== query.onlineMode
    ) {
      continue;
    }
    if (!record.operations.some((entry) => entry.operation === query.kind)) continue;
    matches.push(handle);
  }
  return Object.freeze(matches);
};

const finiteClock = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const latchFault = (
  state: EnrollmentClockState,
  fault: 'enrollment_expired' | 'enrollment_clock_untrusted',
): void => {
  if (state.fault === null) state.fault = fault;
};

const checkClocks = (
  state: EnrollmentClockState,
  record: SealedEnrollmentInputV1,
  wallNowMs: unknown,
  monotonicNowMs: unknown,
  baseline: { wall: number; mono: number; monotonicExpiresAtMs: number },
): SealedEnrollmentClockResult => {
  if (state.fault !== null) return { ok: false, reason: state.fault };
  if (!finiteClock(wallNowMs) || !finiteClock(monotonicNowMs)) {
    latchFault(state, 'enrollment_clock_untrusted');
    return { ok: false, reason: 'enrollment_clock_untrusted' };
  }
  if (
    (state.wallHighMs !== null && wallNowMs < state.wallHighMs) ||
    (state.monotonicHighMs !== null && monotonicNowMs < state.monotonicHighMs) ||
    wallNowMs < baseline.wall ||
    monotonicNowMs < baseline.mono
  ) {
    latchFault(state, 'enrollment_clock_untrusted');
    return { ok: false, reason: 'enrollment_clock_untrusted' };
  }
  state.wallHighMs = state.wallHighMs === null ? wallNowMs : Math.max(state.wallHighMs, wallNowMs);
  state.monotonicHighMs =
    state.monotonicHighMs === null
      ? monotonicNowMs
      : Math.max(state.monotonicHighMs, monotonicNowMs);
  if (wallNowMs < record.approvedAtEpochMs) return { ok: false, reason: 'enrollment_mismatch' };
  if (wallNowMs >= record.expiresAtEpochMs || monotonicNowMs >= baseline.monotonicExpiresAtMs) {
    latchFault(state, 'enrollment_expired');
    return { ok: false, reason: 'enrollment_expired' };
  }
  return { ok: true };
};

const buildCapture = (
  handle: SealedEnrollmentHandle,
  record: SealedEnrollmentInputV1,
  operation: SealedEnrollmentOperationV1,
  wallNowMs: number,
  monotonicNowMs: number,
): SealedEnrollmentCapture => {
  const monotonicExpiresAtMs = monotonicNowMs + (record.expiresAtEpochMs - wallNowMs);
  return Object.freeze({
    handle,
    enrollmentId: record.enrollmentId,
    enrollmentRevision: record.enrollmentRevision,
    approvedAtEpochMs: record.approvedAtEpochMs,
    expiresAtEpochMs: record.expiresAtEpochMs,
    wallCapturedAtMs: wallNowMs,
    monoCapturedAtMs: monotonicNowMs,
    monotonicExpiresAtMs,
    serverId: record.serverId,
    containerId: record.containerId,
    startedAt: record.startedAt,
    imageId: record.imageId,
    runtimeConfigDigest: record.runtimeConfigDigest,
    profileConfigDigest: record.profileConfigDigest,
    profileRevision: record.profileRevision,
    startupEnvelopeDigest: record.startupEnvelopeDigest,
    artifactRuntimeIdentity: record.artifactRuntimeIdentity,
    provider: record.provider,
    gameVersion: record.gameVersion,
    platform: record.platform,
    onlineMode: record.onlineMode,
    operation: operation.operation,
    evidenceRevision: operation.evidenceRevision,
  });
};

/**
 * Captures an enrollment once for the invocation, sampling both trusted clocks
 * and freezing the derived monotonic expiry cut. Both clock samples must be
 * finite and strictly inside the half-open `[approvedAt, expiresAt)` window.
 */
export const captureSealedEnrollment = (
  registry: SealedEnrollmentRegistry,
  handle: unknown,
  operationName: SealedEnrollmentOperationName,
  wallNowMs: unknown,
  monotonicNowMs: unknown,
): SealedEnrollmentCaptureResult => {
  const resolved = resolveHandleRecord(registry, handle);
  if (resolved === null) {
    return { ok: false, reason: 'enrollment_mismatch' };
  }
  const { record, state, handle: typedHandle } = resolved;
  const clockState = state.clockByHandle.get(typedHandle);
  if (clockState === undefined) {
    return { ok: false, reason: 'enrollment_mismatch' };
  }
  const operation = record.operations.find((entry) => entry.operation === operationName);
  if (operation === undefined) return { ok: false, reason: 'enrollment_mismatch' };
  if (!finiteClock(wallNowMs) || !finiteClock(monotonicNowMs)) {
    latchFault(clockState, 'enrollment_clock_untrusted');
    return { ok: false, reason: 'enrollment_clock_untrusted' };
  }
  const monotonicExpiresAtMs = monotonicNowMs + (record.expiresAtEpochMs - wallNowMs);
  if (!Number.isFinite(monotonicExpiresAtMs)) {
    latchFault(clockState, 'enrollment_clock_untrusted');
    return { ok: false, reason: 'enrollment_clock_untrusted' };
  }
  const checked = checkClocks(clockState, record, wallNowMs, monotonicNowMs, {
    wall: wallNowMs,
    mono: monotonicNowMs,
    monotonicExpiresAtMs,
  });
  if (!checked.ok) return checked;
  const capture = buildCapture(typedHandle, record, operation, wallNowMs, monotonicNowMs);
  state.captures.set(capture, {
    record,
    operation,
    handle: typedHandle,
    wallCapturedAtMs: wallNowMs,
    monoCapturedAtMs: monotonicNowMs,
    monotonicExpiresAtMs,
  });
  return { ok: true, capture };
};

const captureMatchesBinding = (
  capture: Record<string, unknown>,
  binding: CaptureBinding,
): boolean => {
  if (capture.handle !== binding.handle) return false;
  if (!captureMatchesRecord(capture, binding.record)) return false;
  if (capture.operation !== binding.operation.operation) return false;
  if (capture.evidenceRevision !== binding.operation.evidenceRevision) return false;
  if (capture.wallCapturedAtMs !== binding.wallCapturedAtMs) return false;
  if (capture.monoCapturedAtMs !== binding.monoCapturedAtMs) return false;
  if (capture.monotonicExpiresAtMs !== binding.monotonicExpiresAtMs) return false;
  return true;
};

/**
 * Re-validates a captured enrollment synchronously against the application
 * registry that minted it (exact opaque capture identity and handle membership)
 * and both clocks. Any expiry (including exact equality), clock regression,
 * invalid sample, copied/foreign/fabricated capture or prior observed fault
 * fails closed and latches the enrollment so a rolled-back clock cannot revive it.
 */
export const validateSealedEnrollmentCapture = (
  registry: SealedEnrollmentRegistry,
  capture: unknown,
  wallNowMs: unknown,
  monotonicNowMs: unknown,
): SealedEnrollmentClockResult => {
  const state = registryStates.get(registry);
  if (state === undefined) return { ok: false, reason: 'enrollment_mismatch' };
  if (!isRecord(capture) || !hasExactKeys(capture, CAPTURE_KEYS)) {
    return { ok: false, reason: 'enrollment_mismatch' };
  }
  const binding = state.captures.get(capture);
  if (binding === undefined) return { ok: false, reason: 'enrollment_mismatch' };
  if (!captureMatchesBinding(capture, binding)) {
    return { ok: false, reason: 'enrollment_mismatch' };
  }
  const clockState = state.clockByHandle.get(binding.handle);
  if (clockState === undefined) return { ok: false, reason: 'enrollment_mismatch' };
  return checkClocks(clockState, binding.record, wallNowMs, monotonicNowMs, {
    wall: binding.wallCapturedAtMs,
    mono: binding.monoCapturedAtMs,
    monotonicExpiresAtMs: binding.monotonicExpiresAtMs,
  });
};

const captureMatchesRecord = (
  capture: Record<string, unknown>,
  record: SealedEnrollmentInputV1,
): boolean => {
  if (capture.enrollmentId !== record.enrollmentId) return false;
  if (capture.enrollmentRevision !== record.enrollmentRevision) return false;
  if (capture.approvedAtEpochMs !== record.approvedAtEpochMs) return false;
  if (capture.expiresAtEpochMs !== record.expiresAtEpochMs) return false;
  if (capture.serverId !== record.serverId) return false;
  if (capture.containerId !== record.containerId) return false;
  if (capture.startedAt !== record.startedAt) return false;
  if (capture.imageId !== record.imageId) return false;
  if (capture.runtimeConfigDigest !== record.runtimeConfigDigest) return false;
  if (capture.profileConfigDigest !== record.profileConfigDigest) return false;
  if (capture.profileRevision !== record.profileRevision) return false;
  if (capture.startupEnvelopeDigest !== record.startupEnvelopeDigest) return false;
  if (capture.artifactRuntimeIdentity !== record.artifactRuntimeIdentity) return false;
  if (capture.provider !== record.provider) return false;
  if (capture.gameVersion !== record.gameVersion) return false;
  if (capture.platform !== record.platform) return false;
  if (capture.onlineMode !== record.onlineMode) return false;
  if (!isOperationName(capture.operation)) return false;
  const operation = record.operations.find((entry) => entry.operation === capture.operation);
  if (operation === undefined || operation.evidenceRevision !== capture.evidenceRevision) {
    return false;
  }
  const wallCaptured = capture.wallCapturedAtMs;
  const monoCaptured = capture.monoCapturedAtMs;
  const monotonicCut = capture.monotonicExpiresAtMs;
  if (!finiteClock(wallCaptured) || !finiteClock(monoCaptured) || !finiteClock(monotonicCut)) {
    return false;
  }
  if (monotonicCut !== monoCaptured + (record.expiresAtEpochMs - wallCaptured)) return false;
  return wallCaptured >= record.approvedAtEpochMs && wallCaptured < record.expiresAtEpochMs;
};

/** Exact immutable capture comparison (handle identity plus all bound fields). */
export const sameSealedEnrollmentCapture = (left: unknown, right: unknown): boolean => {
  if (!isRecord(left) || !isRecord(right)) return false;
  if (left.handle !== right.handle) return false;
  for (const key of CAPTURE_KEYS) {
    if (left[key] !== right[key]) return false;
  }
  return true;
};
