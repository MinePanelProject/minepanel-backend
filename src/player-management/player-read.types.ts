/* eslint-disable anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import type { RuntimeTargetTuple } from 'src/docker/runtime-target-identity';
import type { ExecutionReceipt, ExecutionTicket } from 'src/servers/execution-receipt';
import type { ServerTargetTuple } from 'src/servers/target-identity';
import type { SealedEnrollmentHandle } from './evidence/sealed-enrollment';
import {
  PLAYER_REPLY_MAX_RAW_BYTES,
  PLAYER_REPLY_MAX_STDOUT_BYTES,
  type PlayerProvider,
  PlayerReplyError,
  type ProviderProfile,
  parsePlayerReply,
  type RosterSnapshot,
  type WhitelistSnapshot,
} from './player-management';

/** Closed typed read lane: only the two A1 read operations exist here. */
export type PlayerReadKind = 'roster.list' | 'whitelist.list';

export type PlayerReadOperation =
  | Readonly<{ kind: 'roster.list' }>
  | Readonly<{ kind: 'whitelist.list' }>;

/** 4 KiB core + the exact 5-byte A1 wrapper (`\x1b[0m\n`). */
export const PLAYER_READ_WRAPPER_BYTES = 5;
export const PLAYER_READ_STDOUT_LIMIT_BYTES =
  PLAYER_REPLY_MAX_STDOUT_BYTES + PLAYER_READ_WRAPPER_BYTES;
/** 64 KiB raw budget including Docker frames. */
export const PLAYER_READ_RAW_LIMIT_BYTES = PLAYER_REPLY_MAX_RAW_BYTES;
export const PLAYER_READ_MAX_ENVELOPE_BYTES = 4_096;

/**
 * Runtime-closed operation check: exact single `kind` key and one of the two
 * read kinds. Any other A1 kind (including writes) is rejected before any
 * Docker or admission work.
 */
export const resolvePlayerReadOperation = (input: unknown): PlayerReadOperation | null => {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const keys = Object.keys(input);
  if (keys.length !== 1 || keys[0] !== 'kind') return null;
  const descriptor = Object.getOwnPropertyDescriptor(input, 'kind');
  if (descriptor === undefined || !('value' in descriptor)) return null;
  if (descriptor.value === 'roster.list') return Object.freeze({ kind: 'roster.list' });
  if (descriptor.value === 'whitelist.list') return Object.freeze({ kind: 'whitelist.list' });
  return null;
};

/** Fixed native command line for the closed read union; never caller-supplied. */
export const playerReadCommandLine = (operation: PlayerReadOperation): string =>
  operation.kind === 'roster.list' ? 'list' : 'whitelist list';

export interface PlayerReadTarget {
  readonly serverId: string;
  readonly localContainerId: string;
}

/** Proof bound to one exact run, container, artifact, config digest and revision. */
export interface BoundReadProof {
  readonly serverId: string;
  readonly containerId: string;
  readonly kind: PlayerReadKind;
  readonly runIdentity: string;
  readonly runtime: RuntimeTargetTuple;
  readonly provider: PlayerProvider;
  readonly version: string;
  readonly profile: ProviderProfile;
  readonly evidenceRevision: string;
  readonly profileRevision: string;
  readonly startupEnvelopeDigest: string;
  readonly enrollmentHandle: SealedEnrollmentHandle;
  readonly enrollmentId: string;
  readonly enrollmentRevision: string;
  readonly enrollmentExpiresAtEpochMs: number;
}

export type PlayerReadProofFailureReason =
  | 'target_changed'
  | 'unsupported'
  | 'unavailable'
  | 'enrollment_expired'
  | 'enrollment_mismatch'
  | 'enrollment_clock_untrusted';

export type PlayerReadProofResult =
  | Readonly<{ ok: true; proof: BoundReadProof }>
  | Readonly<{ ok: false; reason: PlayerReadProofFailureReason }>;

/** Narrow proof seam at the executable boundary (fixture-only in B1 tests). */
export interface PlayerReadProofSource {
  inspect(
    expectedTarget: ServerTargetTuple,
    kind: PlayerReadKind,
    signal: AbortSignal,
  ): Promise<PlayerReadProofResult>;
}

export const PLAYER_READ_PROOF_SOURCE = Symbol('PLAYER_READ_PROOF_SOURCE');
export const PLAYER_READ_APPROVED_EVIDENCE = Symbol('PLAYER_READ_APPROVED_EVIDENCE');

export type PlayerReadSnapshot =
  | Readonly<RosterSnapshot & { observedAt: Date }>
  | Readonly<WhitelistSnapshot & { observedAt: Date }>;

export type PlayerReadResult = PlayerReadSnapshot;

export type PlayerReadFailureReason =
  | 'target_changed'
  | 'daemon_unavailable'
  | 'rcon_failed'
  | 'timeout'
  | 'invalid_stream'
  | 'malformed'
  | 'unsupported'
  | 'authorization_stale'
  | 'authorization_unavailable'
  | 'session_expired'
  | 'enrollment_expired'
  | 'enrollment_mismatch'
  | 'enrollment_clock_untrusted';

export type PlayerReadFailurePhase = 'not_started' | 'unknown' | 'finished';

export interface PlayerReadTransportFailure {
  readonly reason: PlayerReadFailureReason;
  readonly phase: PlayerReadFailurePhase;
}

export type PlayerReadTransportResult =
  | Readonly<{
      ok: true;
      snapshot: PlayerReadSnapshot;
      receipt: ExecutionReceipt;
    }>
  | Readonly<{
      ok: false;
      failure: PlayerReadTransportFailure;
      receipt: ExecutionReceipt;
    }>;

export interface PlayerReadTransportOptions {
  readonly signal: AbortSignal;
  /** Mandatory ordered confirmation/handoff before the start edge. */
  readonly beforeStart: () => Promise<void>;
  /** Mandatory synchronous start-edge gate immediately before exec.start. */
  readonly assertStartAllowed: () => void;
  readonly ticket: ExecutionTicket;
  /** Exact run identity captured by the proof; the transport must match it. */
  readonly expectedRunIdentity: string;
}

export type PlayerReadErrorReason =
  | 'flag_off'
  | 'not_found'
  | 'forbidden'
  | 'session_expired'
  | 'target_unavailable'
  | 'target_changed'
  | 'busy'
  | 'capacity'
  | 'unsupported'
  | 'unavailable'
  | 'timeout'
  | 'malformed'
  | 'enrollment_expired'
  | 'enrollment_mismatch'
  | 'enrollment_clock_untrusted';

/** Typed read rejection; the message carries only the reason code, never data. */
export class PlayerReadError extends Error {
  constructor(readonly reason: PlayerReadErrorReason) {
    super(`Player read rejected: ${reason}`);
    this.name = 'PlayerReadError';
  }
}

/**
 * Strict A1 parse of bounded raw stdout inside the private transport/parser
 * adapter: rejects truncation, foreign bytes, wrong reply type and an envelope
 * over 4 KiB before any snapshot exists. Raw stdout never leaves this call.
 */
export const parsePlayerReadSnapshot = (
  operation: PlayerReadOperation,
  stdout: Buffer,
  truncated: boolean,
): PlayerReadSnapshot | null => {
  if (truncated) return null;
  let reply: ReturnType<typeof parsePlayerReply>;
  try {
    reply = parsePlayerReply(operation, stdout);
  } catch (error) {
    if (error instanceof PlayerReplyError) return null;
    return null;
  }
  const observedAt = new Date();
  if (operation.kind === 'roster.list') {
    if (reply.type !== 'roster') return null;
    const snapshot: RosterSnapshot = {
      type: 'roster',
      count: reply.count,
      maxPlayers: reply.maxPlayers,
      players: reply.players.map((player) => ({ name: player.name })),
    };
    if (Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > PLAYER_READ_MAX_ENVELOPE_BYTES) {
      return null;
    }
    return Object.freeze({
      type: 'roster',
      count: snapshot.count,
      maxPlayers: snapshot.maxPlayers,
      players: snapshot.players.map((player) => Object.freeze({ name: player.name })),
      observedAt,
    });
  }
  if (reply.type !== 'whitelist') return null;
  const whitelist: WhitelistSnapshot = {
    type: 'whitelist',
    players: reply.players.map((player) => ({ name: player.name })),
  };
  if (Buffer.byteLength(JSON.stringify(whitelist), 'utf8') > PLAYER_READ_MAX_ENVELOPE_BYTES) {
    return null;
  }
  return Object.freeze({
    type: 'whitelist',
    players: whitelist.players.map((player) => Object.freeze({ name: player.name })),
    observedAt,
  });
};
