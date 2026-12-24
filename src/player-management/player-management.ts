/* eslint-disable anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import { PLAYER_READ_PROFILE_SCHEMA_V2 } from './player-read-profile';
export const PLAYER_REPLY_MAX_RAW_BYTES = 65_536;
export const PLAYER_REPLY_MAX_STDOUT_BYTES = 4_096;
export const PLAYER_LIST_MAX = 128;
const FIXED_BAN_REASON = 'MinePanel';

export type PlayerName = string;

const NAME_RE = /^[A-Za-z0-9_]{1,16}$/u;

export const validatePlayerName = (value: unknown): PlayerName => {
  if (typeof value !== 'string' || !NAME_RE.test(value) || value.length > 16) {
    throw new PlayerReplyError('INVALID_NAME');
  }
  return value;
};

export const foldPlayerName = (name: PlayerName): string => name.toLowerCase();

export type PlayerOperation =
  | { kind: 'roster.list' }
  | { kind: 'whitelist.list' }
  | { kind: 'whitelist.enable' }
  | { kind: 'whitelist.disable' }
  | { kind: 'whitelist.add'; name: PlayerName }
  | { kind: 'whitelist.remove'; name: PlayerName }
  | { kind: 'op'; name: PlayerName }
  | { kind: 'deop'; name: PlayerName }
  | { kind: 'ban'; name: PlayerName }
  | { kind: 'pardon'; name: PlayerName }
  | { kind: 'kick'; name: PlayerName };

export type OperationKind = PlayerOperation['kind'];
export type OperationClass = 'READ' | 'WRITE';
export type OperationPersistence = 'NONE' | 'PERSISTENT' | 'TRANSIENT';

export interface OperationMetadata {
  readonly kind: OperationKind;
  readonly operationClass: OperationClass;
  readonly persistence: OperationPersistence;
  readonly fixturePending: boolean;
  readonly replyProvisional: boolean;
}

export const OPERATION_METADATA: Readonly<Record<OperationKind, OperationMetadata>> = {
  'roster.list': {
    kind: 'roster.list',
    operationClass: 'READ',
    persistence: 'NONE',
    fixturePending: true,
    replyProvisional: false,
  },
  'whitelist.list': {
    kind: 'whitelist.list',
    operationClass: 'READ',
    persistence: 'NONE',
    fixturePending: true,
    replyProvisional: false,
  },
  'whitelist.enable': {
    kind: 'whitelist.enable',
    operationClass: 'WRITE',
    persistence: 'PERSISTENT',
    fixturePending: true,
    replyProvisional: true,
  },
  'whitelist.disable': {
    kind: 'whitelist.disable',
    operationClass: 'WRITE',
    persistence: 'PERSISTENT',
    fixturePending: true,
    replyProvisional: true,
  },
  'whitelist.add': {
    kind: 'whitelist.add',
    operationClass: 'WRITE',
    persistence: 'PERSISTENT',
    fixturePending: true,
    replyProvisional: false,
  },
  'whitelist.remove': {
    kind: 'whitelist.remove',
    operationClass: 'WRITE',
    persistence: 'PERSISTENT',
    fixturePending: true,
    replyProvisional: false,
  },
  op: {
    kind: 'op',
    operationClass: 'WRITE',
    persistence: 'PERSISTENT',
    fixturePending: true,
    replyProvisional: false,
  },
  deop: {
    kind: 'deop',
    operationClass: 'WRITE',
    persistence: 'PERSISTENT',
    fixturePending: true,
    replyProvisional: false,
  },
  ban: {
    kind: 'ban',
    operationClass: 'WRITE',
    persistence: 'PERSISTENT',
    fixturePending: true,
    replyProvisional: false,
  },
  pardon: {
    kind: 'pardon',
    operationClass: 'WRITE',
    persistence: 'PERSISTENT',
    fixturePending: true,
    replyProvisional: false,
  },
  kick: {
    kind: 'kick',
    operationClass: 'WRITE',
    persistence: 'TRANSIENT',
    fixturePending: true,
    replyProvisional: true,
  },
};

export const ALL_OPERATIONS_FIXTURE_PENDING: readonly OperationKind[] = Object.keys(
  OPERATION_METADATA,
) as OperationKind[];

export const FIXTURE_PENDING_OPERATIONS: readonly OperationKind[] = [
  'whitelist.enable',
  'whitelist.disable',
  'kick',
];

/** Exhaustive serializer. There is deliberately no raw command or public bypass. */
export const serializePlayerOperation = (operation: PlayerOperation): string => {
  const name = (value: PlayerName): string => validatePlayerName(value);
  switch (operation.kind) {
    case 'roster.list':
      return 'list';
    case 'whitelist.list':
      return 'whitelist list';
    case 'whitelist.enable':
      return 'whitelist on';
    case 'whitelist.disable':
      return 'whitelist off';
    case 'whitelist.add':
      return `whitelist add ${name(operation.name)}`;
    case 'whitelist.remove':
      return `whitelist remove ${name(operation.name)}`;
    case 'op':
      return `op ${name(operation.name)}`;
    case 'deop':
      return `deop ${name(operation.name)}`;
    case 'ban':
      return `ban ${name(operation.name)} ${FIXED_BAN_REASON}`;
    case 'pardon':
      return `pardon ${name(operation.name)}`;
    case 'kick':
      return `kick ${name(operation.name)}`;
    default: {
      const _exhaustive: never = operation;
      return _exhaustive;
    }
  }
};

export type PlayerReplyErrorCode =
  | 'RAW_TOO_LARGE'
  | 'STDOUT_TOO_LARGE'
  | 'INVALID_UTF8'
  | 'INVALID_NAME'
  | 'MALFORMED'
  | 'COUNT_MISMATCH'
  | 'DUPLICATE_NAME'
  | 'WRONG_NAME'
  | 'UNKNOWN_REPLY';

export class PlayerReplyError extends Error {
  constructor(readonly code: PlayerReplyErrorCode) {
    super(code);
    this.name = 'PlayerReplyError';
  }
}

export interface RosterSnapshot {
  type: 'roster';
  count: number;
  maxPlayers: number;
  players: { name: PlayerName }[];
}
export interface WhitelistSnapshot {
  type: 'whitelist';
  players: { name: PlayerName }[];
}
export type ParsedPlayerReply =
  | RosterSnapshot
  | WhitelistSnapshot
  | { type: 'changed' }
  | { type: 'noOp' }
  | { type: 'rejected'; reason: 'PLAYER_UNRESOLVED' };

export const PLAYER_REPLY_GRAMMAR_VERSION = 2;
/** Non-TTY `rcon-cli` stdout ends with one LF; no ANSI reset is emitted. */
export const PLAYER_REPLY_TERMINATOR = '\n';
const hasForbiddenReplyCharacter = (text: string): boolean => {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0xfeff) return true;
  }
  return false;
};

export const stripRconCliWrapper = (raw: Uint8Array): string => {
  if (raw.byteLength > PLAYER_REPLY_MAX_RAW_BYTES) throw new PlayerReplyError('RAW_TOO_LARGE');
  const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let text: string;
  try {
    text = decoded.decode(raw);
  } catch {
    throw new PlayerReplyError('INVALID_UTF8');
  }
  if (!text.endsWith(PLAYER_REPLY_TERMINATOR)) throw new PlayerReplyError('MALFORMED');
  const core = text.slice(0, -1);
  if (Buffer.byteLength(core, 'utf8') > PLAYER_REPLY_MAX_STDOUT_BYTES) {
    throw new PlayerReplyError('STDOUT_TOO_LARGE');
  }
  if (core.length === 0 || core.includes('\n') || core.includes('\r')) {
    throw new PlayerReplyError('MALFORMED');
  }
  if (hasForbiddenReplyCharacter(core)) throw new PlayerReplyError('MALFORMED');
  return core;
};

const parseCanonicalCount = (digits: string): number => {
  if (!/^(0|[1-9][0-9]{0,2})$/u.test(digits)) throw new PlayerReplyError('MALFORMED');
  const value = Number(digits);
  if (!Number.isSafeInteger(value) || value > PLAYER_LIST_MAX)
    throw new PlayerReplyError('COUNT_MISMATCH');
  return value;
};

const parseNameList = (text: string): { name: PlayerName }[] => {
  if (text.length === 0) return [];
  const parts = text.split(', ');
  const seen = new Set<string>();
  const players: { name: PlayerName }[] = [];
  for (const part of parts) {
    if (!NAME_RE.test(part)) throw new PlayerReplyError('INVALID_NAME');
    const folded = foldPlayerName(part);
    if (seen.has(folded)) throw new PlayerReplyError('DUPLICATE_NAME');
    seen.add(folded);
    players.push({ name: part });
  }
  if (players.length > PLAYER_LIST_MAX) throw new PlayerReplyError('COUNT_MISMATCH');
  return players;
};

const parseRoster = (core: string): RosterSnapshot => {
  const prefix = 'There are ';
  if (!core.startsWith(prefix)) throw new PlayerReplyError('MALFORMED');
  const rest = core.slice(prefix.length);
  const match = /^([0-9]+) of a max of ([0-9]+) players online:(.*)$/u.exec(rest);
  if (match === null) throw new PlayerReplyError('MALFORMED');
  const count = parseCanonicalCount(match[1] ?? '');
  const maxDigits = match[2] ?? '';
  if (!/^[1-9][0-9]{0,2}$/u.test(maxDigits)) throw new PlayerReplyError('MALFORMED');
  const maxPlayers = Number(maxDigits);
  if (!Number.isSafeInteger(maxPlayers) || maxPlayers < 1 || maxPlayers > PLAYER_LIST_MAX) {
    throw new PlayerReplyError('MALFORMED');
  }
  if (count > maxPlayers) throw new PlayerReplyError('COUNT_MISMATCH');
  const tail = match[3] ?? '';
  let listText: string;
  if (count === 0) {
    if (tail !== '' && tail !== ' ') throw new PlayerReplyError('COUNT_MISMATCH');
    listText = '';
  } else {
    if (!tail.startsWith(' ')) throw new PlayerReplyError('COUNT_MISMATCH');
    listText = tail.slice(1);
  }
  const players = parseNameList(listText);
  if (players.length !== count) throw new PlayerReplyError('COUNT_MISMATCH');
  return { type: 'roster', count, maxPlayers, players };
};

const parseWhitelist = (core: string): WhitelistSnapshot => {
  if (core === 'There are no whitelisted players') return { type: 'whitelist', players: [] };
  const match = /^There are ([0-9]+) whitelisted player\(s\): (.+)$/u.exec(core);
  if (match === null) throw new PlayerReplyError('MALFORMED');
  const count = parseCanonicalCount(match[1] ?? '');
  if (count < 1) throw new PlayerReplyError('COUNT_MISMATCH');
  const players = parseNameList(match[2] ?? '');
  if (players.length !== count) throw new PlayerReplyError('COUNT_MISMATCH');
  return { type: 'whitelist', players };
};

const requireNamedReply = (returned: string, expected: PlayerName): void => {
  if (!NAME_RE.test(returned)) throw new PlayerReplyError('WRONG_NAME');
  if (foldPlayerName(returned) !== foldPlayerName(expected))
    throw new PlayerReplyError('WRONG_NAME');
};

const parseNamed = (
  core: string,
  expected: PlayerName,
  changed: string,
  noOp: string,
): ParsedPlayerReply => {
  if (core === noOp) return { type: 'noOp' };
  const c = changed.replace('{name}', expected);
  // Accept canonical spelling from the game only when it case-insensitively matches.
  const prefix = c.slice(0, c.indexOf(expected));
  const suffix = c.slice(c.indexOf(expected) + expected.length);
  if (
    core.startsWith(prefix) &&
    core.endsWith(suffix) &&
    core.length >= prefix.length + suffix.length
  ) {
    const returned = core.slice(prefix.length, core.length - suffix.length);
    requireNamedReply(returned, expected);
    return { type: 'changed' };
  }
  throw new PlayerReplyError('UNKNOWN_REPLY');
};

export const parsePlayerReply = (
  operation: PlayerOperation,
  raw: Uint8Array,
): ParsedPlayerReply => {
  const core = stripRconCliWrapper(raw);
  const unresolved = 'That player does not exist';
  switch (operation.kind) {
    case 'roster.list':
      return parseRoster(core);
    case 'whitelist.list':
      return parseWhitelist(core);
    case 'whitelist.enable':
      if (core === 'Whitelist is now turned on') return { type: 'changed' };
      throw new PlayerReplyError('UNKNOWN_REPLY');
    case 'whitelist.disable':
      if (core === 'Whitelist is now turned off') return { type: 'changed' };
      throw new PlayerReplyError('UNKNOWN_REPLY');
    case 'whitelist.add':
      if (core === unresolved) return { type: 'rejected', reason: 'PLAYER_UNRESOLVED' };
      return parseNamed(
        core,
        operation.name,
        'Added {name} to the whitelist',
        'Player is already whitelisted',
      );
    case 'whitelist.remove':
      if (core === unresolved) return { type: 'rejected', reason: 'PLAYER_UNRESOLVED' };
      return parseNamed(
        core,
        operation.name,
        'Removed {name} from the whitelist',
        'Player is not whitelisted',
      );
    case 'op':
      if (core === unresolved) return { type: 'rejected', reason: 'PLAYER_UNRESOLVED' };
      return parseNamed(
        core,
        operation.name,
        'Made {name} a server operator',
        'Nothing changed. The player already is an operator',
      );
    case 'deop':
      if (core === unresolved) return { type: 'rejected', reason: 'PLAYER_UNRESOLVED' };
      return parseNamed(
        core,
        operation.name,
        'Made {name} no longer a server operator',
        'Nothing changed. The player is not an operator',
      );
    case 'ban':
      if (core === unresolved) return { type: 'rejected', reason: 'PLAYER_UNRESOLVED' };
      return parseNamed(
        core,
        operation.name,
        'Banned {name}: MinePanel',
        'Nothing changed. The player is already banned',
      );
    case 'pardon':
      if (core === unresolved) return { type: 'rejected', reason: 'PLAYER_UNRESOLVED' };
      return parseNamed(
        core,
        operation.name,
        'Unbanned {name}',
        "Nothing changed. The player isn't banned",
      );
    case 'kick':
      if (core === unresolved) return { type: 'rejected', reason: 'PLAYER_UNRESOLVED' };
      if (core.startsWith('Kicked ')) {
        requireNamedReply(core.slice('Kicked '.length), operation.name);
        return { type: 'changed' };
      }
      throw new PlayerReplyError('UNKNOWN_REPLY');
    default: {
      const _exhaustive: never = operation;
      throw new PlayerReplyError('UNKNOWN_REPLY');
    }
  }
};

export enum PlayerProvider {
  VANILLA = 'VANILLA',
  PAPER = 'PAPER',
  PURPUR = 'PURPUR',
  FABRIC = 'FABRIC',
  FORGE = 'FORGE',
  UNKNOWN = 'UNKNOWN',
}

export enum CapabilityLevel {
  PILOT_VERIFIED = 'PILOT_VERIFIED',
  PROVIDER_VERIFIED = 'PROVIDER_VERIFIED',
  PROVISIONAL_UNVERIFIED = 'PROVISIONAL_UNVERIFIED',
  UNSUPPORTED = 'UNSUPPORTED',
}

export interface ProviderRuntimeProof {
  artifactIdentity: string;
  runtimeIdentity: string;
  configDigest: string;
  mode: 'ONLINE' | 'OFFLINE';
  provenance: 'MANAGED_CONTAINER' | 'UNBOUND';
  modifiedOrOverridden: boolean;
  evidenceVersion: 2;
  profileSchema: typeof PLAYER_READ_PROFILE_SCHEMA_V2;
}

export interface ProviderProfile {
  provider: PlayerProvider | string;
  version: string;
  proof: ProviderRuntimeProof;
}

export interface CapabilityEvidence {
  source: 'SYNTHETIC_FIXTURE' | 'REAL_PRODUCER_FIXTURE';
  realProducerProof: boolean;
  reference: string;
  fixtureVersion: number;
}

export interface CapabilityRecord {
  provider: PlayerProvider;
  version: string;
  level: CapabilityLevel;
  operations: readonly OperationKind[];
  evidence: CapabilityEvidence;
}

export const CAPABILITY_REGISTRY: readonly CapabilityRecord[] = [
  /* Public registry stays provisional/synthetic in B2.1; promotion is private-seam only. */
  {
    provider: PlayerProvider.VANILLA,
    version: '1.21.1',
    level: CapabilityLevel.PROVISIONAL_UNVERIFIED,
    operations: ['roster.list', 'whitelist.list'],
    evidence: {
      source: 'SYNTHETIC_FIXTURE',
      realProducerProof: false,
      reference: 'player-management-v1-fixtures-pending-real-vanilla',
      fixtureVersion: 1,
    },
  },
];

const profileProofValid = (profile: ProviderProfile): boolean => {
  const proof = profile.proof;
  if (proof === undefined || proof === null) return false;
  return (
    proof.evidenceVersion === 2 &&
    proof.profileSchema === PLAYER_READ_PROFILE_SCHEMA_V2 &&
    typeof proof.artifactIdentity === 'string' &&
    proof.artifactIdentity.length > 0 &&
    typeof proof.runtimeIdentity === 'string' &&
    proof.runtimeIdentity.length > 0 &&
    typeof proof.configDigest === 'string' &&
    /^[0-9a-f]{64}$/u.test(proof.configDigest) &&
    (proof.mode === 'ONLINE' || proof.mode === 'OFFLINE') &&
    proof.provenance === 'MANAGED_CONTAINER' &&
    proof.modifiedOrOverridden === false
  );
};

export const evaluateCapability = (
  profile: ProviderProfile,
  operation: OperationKind,
  records: readonly CapabilityRecord[] = CAPABILITY_REGISTRY,
): CapabilityLevel => {
  if (!profileProofValid(profile)) return CapabilityLevel.UNSUPPORTED;
  const provider = Object.values(PlayerProvider).find((value) => value === profile.provider);
  if (provider === undefined || provider === PlayerProvider.UNKNOWN)
    return CapabilityLevel.UNSUPPORTED;
  const record = records.find(
    (entry) => entry.provider === provider && entry.version === profile.version,
  );
  if (record === undefined || !record.operations.includes(operation))
    return CapabilityLevel.UNSUPPORTED;
  if (
    ((record.level === CapabilityLevel.PILOT_VERIFIED ||
      record.level === CapabilityLevel.PROVIDER_VERIFIED) &&
      record.evidence.source !== 'REAL_PRODUCER_FIXTURE') ||
    !record.evidence.realProducerProof
  ) {
    return CapabilityLevel.PROVISIONAL_UNVERIFIED;
  }
  return record.level;
};

export const resolveCapability = (
  profile: ProviderProfile,
  operation: OperationKind,
): CapabilityLevel => evaluateCapability(profile, operation);

export const isOperationSupported = (
  profile: ProviderProfile,
  operation: PlayerOperation,
): boolean => {
  const level = resolveCapability(profile, operation.kind);
  return level === CapabilityLevel.PILOT_VERIFIED || level === CapabilityLevel.PROVIDER_VERIFIED;
};

export const mayExecuteOperation = (
  profile: ProviderProfile,
  operation: PlayerOperation,
): boolean => {
  if (OPERATION_METADATA[operation.kind].operationClass !== 'READ') return false;
  return resolveCapability(profile, operation.kind) === CapabilityLevel.PILOT_VERIFIED;
};

export interface ApprovedCapabilityRecord extends CapabilityRecord {
  /** Exact approved proof fingerprint; compared field-by-field with no normalization. */
  readonly proof: ProviderRuntimeProof;
}

/**
 * Approved real-producer evidence fingerprints for the private B2.1 evidence
 * seam. These four reviewed records were captured from the real Vanilla
 * 1.21.1 producer fixture on rpi-torino (online/offline x whitelist disabled).
 * They remain internal: CAPABILITY_REGISTRY keeps its public provisional
 * synthetic entry, no capability becomes advertised/executable, and the
 * feature flags stay off. The Pi capture observed HostConfig.Memory=0 because
 * the host kernel disables the memory cgroup; that is truthful in the bound
 * proof digests and is not an enforced 1024 MB limit. Any future enablement
 * or host requiring memory-limit enforcement needs its own verified capture.
 */
const APPROVED_CAPABILITY_EVIDENCE_REVIEWED: readonly ApprovedCapabilityRecord[] = [
  {
    provider: PlayerProvider.VANILLA,
    version: '1.21.1',
    level: CapabilityLevel.PILOT_VERIFIED,
    operations: ['roster.list', 'whitelist.list'],
    evidence: {
      source: 'REAL_PRODUCER_FIXTURE',
      realProducerProof: true,
      reference: 'b21-real-capture-online-wloff-candidate',
      fixtureVersion: 2,
    },
    proof: {
      artifactIdentity: 'sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4',
      runtimeIdentity: 'vanilla-1.21.1-bundler-e3bc55693e93cda0-server-c301de10f575027d',
      configDigest: '81d59e40864ac3e8252e32ba536638e5bb26d9f8283bc5da3d5ac129a9cd19c2',
      mode: 'ONLINE',
      provenance: 'MANAGED_CONTAINER',
      modifiedOrOverridden: false,
      evidenceVersion: 2,
      profileSchema: PLAYER_READ_PROFILE_SCHEMA_V2,
    },
  },
  {
    provider: PlayerProvider.VANILLA,
    version: '1.21.1',
    level: CapabilityLevel.PILOT_VERIFIED,
    operations: ['roster.list', 'whitelist.list'],
    evidence: {
      source: 'REAL_PRODUCER_FIXTURE',
      realProducerProof: true,
      reference: 'b21-real-capture-online-wlon-candidate',
      fixtureVersion: 2,
    },
    proof: {
      artifactIdentity: 'sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4',
      runtimeIdentity: 'vanilla-1.21.1-bundler-e3bc55693e93cda0-server-c301de10f575027d',
      configDigest: 'd3dc89f2631e8d023d7d8d1911c1d4044c601a06818516e87160f7d3c07e6761',
      mode: 'ONLINE',
      provenance: 'MANAGED_CONTAINER',
      modifiedOrOverridden: false,
      evidenceVersion: 2,
      profileSchema: PLAYER_READ_PROFILE_SCHEMA_V2,
    },
  },
  {
    provider: PlayerProvider.VANILLA,
    version: '1.21.1',
    level: CapabilityLevel.PILOT_VERIFIED,
    operations: ['roster.list', 'whitelist.list'],
    evidence: {
      source: 'REAL_PRODUCER_FIXTURE',
      realProducerProof: true,
      reference: 'b21-real-capture-offline-wloff-candidate',
      fixtureVersion: 2,
    },
    proof: {
      artifactIdentity: 'sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4',
      runtimeIdentity: 'vanilla-1.21.1-bundler-e3bc55693e93cda0-server-c301de10f575027d',
      configDigest: 'b9434781627333565581803c62cd1874bd78dc5775b5167a1cb376c00dfb4522',
      mode: 'OFFLINE',
      provenance: 'MANAGED_CONTAINER',
      modifiedOrOverridden: false,
      evidenceVersion: 2,
      profileSchema: PLAYER_READ_PROFILE_SCHEMA_V2,
    },
  },
  {
    provider: PlayerProvider.VANILLA,
    version: '1.21.1',
    level: CapabilityLevel.PILOT_VERIFIED,
    operations: ['roster.list', 'whitelist.list'],
    evidence: {
      source: 'REAL_PRODUCER_FIXTURE',
      realProducerProof: true,
      reference: 'b21-real-capture-offline-wlon-candidate',
      fixtureVersion: 2,
    },
    proof: {
      artifactIdentity: 'sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4',
      runtimeIdentity: 'vanilla-1.21.1-bundler-e3bc55693e93cda0-server-c301de10f575027d',
      configDigest: '32cdf8fef1bb003ce2d1db1cb656d76f1d00462d5ae0a49495c11253e866aabf',
      mode: 'OFFLINE',
      provenance: 'MANAGED_CONTAINER',
      modifiedOrOverridden: false,
      evidenceVersion: 2,
      profileSchema: PLAYER_READ_PROFILE_SCHEMA_V2,
    },
  },
];

const PROVIDER_RUNTIME_PROOF_KEYS = [
  'artifactIdentity',
  'runtimeIdentity',
  'configDigest',
  'mode',
  'provenance',
  'modifiedOrOverridden',
  'evidenceVersion',
  'profileSchema',
] as const;
const APPROVED_CAPABILITY_RECORD_KEYS = [
  'provider',
  'version',
  'level',
  'operations',
  'evidence',
  'proof',
] as const;
const CAPABILITY_EVIDENCE_KEYS = [
  'source',
  'realProducerProof',
  'reference',
  'fixtureVersion',
] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasExactOwnKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const actual = Object.keys(value);
  if (actual.length !== keys.length) return false;
  return keys.every((key) => Object.hasOwn(value, key));
};

/** Strict closed-shape validation for an approved capability evidence record. */
export const isApprovedCapabilityRecord = (value: unknown): value is ApprovedCapabilityRecord => {
  if (!isRecord(value) || !hasExactOwnKeys(value, APPROVED_CAPABILITY_RECORD_KEYS)) return false;
  const provider = Object.values(PlayerProvider).find((entry) => entry === value.provider);
  if (provider === undefined || provider === PlayerProvider.UNKNOWN) return false;
  if (typeof value.version !== 'string' || value.version.length === 0) return false;
  if (!Object.values(CapabilityLevel).some((level) => level === value.level)) return false;
  if (!Array.isArray(value.operations) || value.operations.length === 0) return false;
  for (const operation of value.operations) {
    if (typeof operation !== 'string' || !Object.hasOwn(OPERATION_METADATA, operation)) {
      return false;
    }
  }
  const evidence = value.evidence;
  if (!isRecord(evidence) || !hasExactOwnKeys(evidence, CAPABILITY_EVIDENCE_KEYS)) return false;
  if (evidence.source !== 'SYNTHETIC_FIXTURE' && evidence.source !== 'REAL_PRODUCER_FIXTURE') {
    return false;
  }
  if (typeof evidence.realProducerProof !== 'boolean') return false;
  if (typeof evidence.reference !== 'string' || evidence.reference.length === 0) return false;
  if (
    typeof evidence.fixtureVersion !== 'number' ||
    !Number.isSafeInteger(evidence.fixtureVersion) ||
    evidence.fixtureVersion < 1
  ) {
    return false;
  }
  const proof = value.proof;
  if (!isRecord(proof) || !hasExactOwnKeys(proof, PROVIDER_RUNTIME_PROOF_KEYS)) return false;
  return (
    proof.evidenceVersion === 2 &&
    proof.profileSchema === PLAYER_READ_PROFILE_SCHEMA_V2 &&
    typeof proof.artifactIdentity === 'string' &&
    proof.artifactIdentity.length > 0 &&
    typeof proof.runtimeIdentity === 'string' &&
    proof.runtimeIdentity.length > 0 &&
    typeof proof.configDigest === 'string' &&
    /^[0-9a-f]{64}$/u.test(proof.configDigest) &&
    (proof.mode === 'ONLINE' || proof.mode === 'OFFLINE') &&
    proof.provenance === 'MANAGED_CONTAINER' &&
    proof.modifiedOrOverridden === false
  );
};

export const freezeApprovedCapabilityRecord = (
  record: ApprovedCapabilityRecord,
): ApprovedCapabilityRecord =>
  Object.freeze({
    provider: record.provider,
    version: record.version,
    level: record.level,
    operations: Object.freeze([...record.operations]),
    evidence: Object.freeze({ ...record.evidence }),
    proof: Object.freeze({ ...record.proof }),
  });

/**
 * Validates, deep-freezes and drops any malformed approved-evidence input so
 * an invalid record can never be admitted or mutated after construction.
 */
export const freezeApprovedCapabilityEvidence = (
  records: readonly unknown[],
): readonly ApprovedCapabilityRecord[] => {
  if (!Array.isArray(records)) return Object.freeze([] as ApprovedCapabilityRecord[]);
  const frozen: ApprovedCapabilityRecord[] = [];
  for (const record of records) {
    if (!isApprovedCapabilityRecord(record)) continue;
    frozen.push(freezeApprovedCapabilityRecord(record));
  }
  return Object.freeze(frozen);
};

export const APPROVED_CAPABILITY_EVIDENCE: readonly ApprovedCapabilityRecord[] =
  freezeApprovedCapabilityEvidence(APPROVED_CAPABILITY_EVIDENCE_REVIEWED);

/** Exact field-by-field proof fingerprint comparison; no trimming or folding. */
export const sameProviderRuntimeProof = (
  left: ProviderRuntimeProof,
  right: ProviderRuntimeProof,
): boolean =>
  left.evidenceVersion === right.evidenceVersion &&
  left.profileSchema === right.profileSchema &&
  left.artifactIdentity === right.artifactIdentity &&
  left.runtimeIdentity === right.runtimeIdentity &&
  left.configDigest === right.configDigest &&
  left.mode === right.mode &&
  left.provenance === right.provenance &&
  left.modifiedOrOverridden === right.modifiedOrOverridden;

const approvedRecordProofValid = (record: ApprovedCapabilityRecord): boolean =>
  record.proof !== undefined &&
  record.proof !== null &&
  profileProofValid({ provider: record.provider, version: record.version, proof: record.proof });

const isVerifiedLevel = (level: CapabilityLevel): boolean =>
  level === CapabilityLevel.PILOT_VERIFIED || level === CapabilityLevel.PROVIDER_VERIFIED;

export const isVerifiedCapabilityLevel = (level: CapabilityLevel): boolean =>
  isVerifiedLevel(level);

/**
 * Exact evidence-matching capability check for the read lane: `PILOT_VERIFIED`
 * and `PROVIDER_VERIFIED` admit only when the observed proof fingerprint equals
 * an approved real-producer record for that exact provider, version and
 * operation. Missing, unapproved, synthetic or overridden evidence never admits.
 * With the default records this recognizes exactly the four reviewed B2.1
 * Vanilla 1.21.1 profiles for the private seam; it does not advertise a public
 * capability, alter `CAPABILITY_REGISTRY` or bypass the flag-off wiring.
 */
export const matchApprovedEvidence = (
  profile: ProviderProfile,
  operation: OperationKind,
  records: readonly ApprovedCapabilityRecord[] = APPROVED_CAPABILITY_EVIDENCE,
): CapabilityLevel => {
  if (!profileProofValid(profile)) return CapabilityLevel.UNSUPPORTED;
  const provider = Object.values(PlayerProvider).find((value) => value === profile.provider);
  if (provider === undefined || provider === PlayerProvider.UNKNOWN) {
    return CapabilityLevel.UNSUPPORTED;
  }
  const eligible = records.filter(
    (entry) =>
      isApprovedCapabilityRecord(entry) &&
      entry.provider === provider &&
      entry.version === profile.version &&
      entry.operations.includes(operation),
  );
  if (eligible.length === 0) return CapabilityLevel.UNSUPPORTED;
  const exact = eligible.filter((entry) => sameProviderRuntimeProof(profile.proof, entry.proof));
  if (exact.length === 0) return CapabilityLevel.PROVISIONAL_UNVERIFIED;
  // Ambiguous duplicate approvals never admit; there is no first-match shadowing.
  if (exact.length !== 1) return CapabilityLevel.UNSUPPORTED;
  const record = exact[0];
  if (record === undefined) return CapabilityLevel.UNSUPPORTED;
  if (!approvedRecordProofValid(record)) return CapabilityLevel.PROVISIONAL_UNVERIFIED;
  if (
    !isVerifiedLevel(record.level) ||
    record.evidence.source !== 'REAL_PRODUCER_FIXTURE' ||
    !record.evidence.realProducerProof
  ) {
    return CapabilityLevel.PROVISIONAL_UNVERIFIED;
  }
  return record.level;
};

export const advertisedCapabilities = (
  provider: PlayerProvider,
  records: readonly CapabilityRecord[] = CAPABILITY_REGISTRY,
): readonly OperationKind[] =>
  records
    .filter(
      (entry) =>
        entry.provider === provider &&
        (entry.level === CapabilityLevel.PILOT_VERIFIED ||
          entry.level === CapabilityLevel.PROVIDER_VERIFIED) &&
        entry.evidence.source === 'REAL_PRODUCER_FIXTURE' &&
        entry.evidence.realProducerProof,
    )
    .flatMap((entry) => entry.operations);
