/**
 * Public, compile-time-only receipt types. Runtime authentication lives in the
 * module-private receipt registry inside the trusted Docker transport boundary
 * (`docker.service.ts`); callers only import the read-only verifier.
 */
export type ExecutionReceiptPhase = 'NEVER_INVOKED' | 'EXIT_CONFIRMED' | 'OUTCOME_UNKNOWN';

export interface ExecutionTicket {
  readonly serverId: string;
  readonly lane: string;
  readonly generation: number;
  readonly ownerEpoch: number | null;
  readonly deadline: number;
  readonly signal: AbortSignal;
}

declare const executionReceiptBrand: unique symbol;

export interface ExecutionReceipt {
  readonly [executionReceiptBrand]: true;
}

export interface ExecutionReceiptView {
  readonly ticket: ExecutionTicket;
  readonly serverId: string;
  readonly generation: number;
  readonly ownerEpoch: number | null;
  readonly runIdentity: string | null;
  readonly execId: string | null;
  readonly inspectionSequence: number;
  readonly phase: ExecutionReceiptPhase;
  readonly startInvoked: boolean;
  readonly exitCode: number | null;
}
