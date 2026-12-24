import type { ExecutionReceipt, ExecutionTicket } from 'src/servers/execution-receipt';

export type AuthenticatedConsoleUser = Readonly<{
  kind: 'USER';
  userId: string;
  /** Trusted AccessTokenPrincipal.exp epoch-ms carried from JwtAuthGuard. */
  accessExpiresAtEpochMs?: number;
}>;

export type ConsoleCommand = Readonly<{ verb: 'list' }> | Readonly<{ verb: 'say'; text: string }>;

export type ConsoleCommandRequest = Readonly<{ command: string }>;

export type ConsoleTarget = Readonly<{ serverId: string; localContainerId: string }>;

export type ConsoleOutput = Readonly<{ output: string; truncated: boolean }>;

export type ConsoleResult = ConsoleOutput & Readonly<{ commandId: string }>;

export type ConsoleFailureReason =
  | 'target_changed'
  | 'daemon_unavailable'
  | 'rcon_failed'
  | 'timeout'
  | 'invalid_stream'
  | 'authorization_stale'
  | 'authorization_unavailable'
  | 'session_expired'
  | 'enrollment_expired'
  | 'enrollment_mismatch'
  | 'enrollment_clock_untrusted';

export type ConsoleFailurePhase = 'not_started' | 'unknown' | 'finished';

export type TransportFailure = Readonly<{
  reason: ConsoleFailureReason;
  phase: ConsoleFailurePhase;
}>;

export type TransportResult =
  | { ok: true; value: ConsoleOutput; receipt: ExecutionReceipt }
  | { ok: false; failure: TransportFailure; receipt: ExecutionReceipt };

export interface ConsoleTransportOptions {
  signal: AbortSignal;
  stdoutLimitBytes: number;
  /** Mandatory: ordered confirmation / dispatch intent before the start edge. */
  beforeStart: () => Promise<void>;
  /** Mandatory synchronous start-edge authority check immediately before exec.start. */
  assertStartAllowed: () => void;
  /** Optional exact run binding captured before reservation. */
  expectedRunIdentity?: string;
  ticket: ExecutionTicket;
}

export interface ConsoleTransport {
  execute(
    target: ConsoleTarget,
    command: ConsoleCommand,
    options: ConsoleTransportOptions,
  ): Promise<TransportResult>;
}

export interface ConsoleBroker {
  execute(
    principal: AuthenticatedConsoleUser,
    serverId: string,
    input: ConsoleCommandRequest,
  ): Promise<ConsoleResult>;
}

export const CONSOLE_TRANSPORT = Symbol('CONSOLE_TRANSPORT');
