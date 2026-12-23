/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion */
/**
 * Internal trusted-boundary registry for opaque terminal execution receipts.
 * Only the trusted Docker transport imports the mint function; admission and
 * result consumers use the read-only verifier from `execution-receipt.ts`.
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

export interface MintExecutionReceiptInput {
  readonly ticket: ExecutionTicket;
  readonly runIdentity: string | null;
  readonly execId: string | null;
  readonly inspectionSequence: number;
  readonly phase: ExecutionReceiptPhase;
  readonly startInvoked: boolean;
  readonly exitCode?: number | null;
}

interface ReceiptRecord {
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

class OpaqueExecutionReceipt {
  private constructor() {}
  static create(): OpaqueExecutionReceipt {
    return new OpaqueExecutionReceipt();
  }
}

const receiptRecords = new WeakMap<object, ReceiptRecord>();

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

const isValidEpoch = (value: unknown): value is number | null =>
  value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);

const isValidTicket = (value: unknown): value is ExecutionTicket => {
  if (typeof value !== 'object' || value === null) return false;
  const ticket = value as Record<string, unknown>;
  return (
    isNonEmptyString(ticket.serverId) &&
    isNonEmptyString(ticket.lane) &&
    isPositiveInteger(ticket.generation) &&
    isValidEpoch(ticket.ownerEpoch) &&
    typeof ticket.deadline === 'number' &&
    Number.isFinite(ticket.deadline) &&
    typeof ticket.signal === 'object' &&
    ticket.signal !== null
  );
};

const validateRecord = (record: ReceiptRecord): void => {
  if (!isValidTicket(record.ticket)) throw new Error('invalid execution receipt ticket');
  if (record.runIdentity !== null && !isNonEmptyString(record.runIdentity)) {
    throw new Error('invalid execution receipt run identity');
  }
  if (record.execId !== null && !isNonEmptyString(record.execId)) {
    throw new Error('invalid execution receipt exec id');
  }
  if (!isPositiveInteger(record.inspectionSequence)) {
    throw new Error('invalid execution receipt inspection sequence');
  }
  if (record.phase === 'NEVER_INVOKED') {
    if (record.startInvoked || record.exitCode !== null) {
      throw new Error('invalid NEVER_INVOKED receipt');
    }
    return;
  }
  if (!record.startInvoked) throw new Error('started receipt requires startInvoked');
  if (record.phase === 'EXIT_CONFIRMED') {
    if (
      record.exitCode === null ||
      !Number.isSafeInteger(record.exitCode) ||
      record.runIdentity === null ||
      record.execId === null
    ) {
      throw new Error('invalid EXIT_CONFIRMED receipt');
    }
    return;
  }
  if (record.exitCode !== null || record.runIdentity === null || record.execId === null) {
    throw new Error('invalid OUTCOME_UNKNOWN receipt');
  }
};

export const mintExecutionReceipt = (input: MintExecutionReceiptInput): ExecutionReceipt => {
  const record: ReceiptRecord = {
    ticket: input.ticket,
    serverId: input.ticket.serverId,
    generation: input.ticket.generation,
    ownerEpoch: input.ticket.ownerEpoch,
    runIdentity: input.runIdentity,
    execId: input.execId,
    inspectionSequence: input.inspectionSequence,
    phase: input.phase,
    startInvoked: input.startInvoked,
    exitCode: input.exitCode ?? null,
  };
  validateRecord(record);
  const receipt = Object.freeze(OpaqueExecutionReceipt.create());
  // SAFETY: OpaqueExecutionReceipt is the runtime-authenticated receipt object
  // stored in the module-private WeakMap; the branded type is compile-time only.
  const branded = receipt as unknown as ExecutionReceipt;
  receiptRecords.set(branded, record);
  return branded;
};

export const readExecutionReceipt = (receipt: unknown): ExecutionReceiptView | null => {
  if (typeof receipt !== 'object' || receipt === null) return null;
  const record = receiptRecords.get(receipt);
  if (record === undefined) return null;
  return Object.freeze({
    ticket: record.ticket,
    serverId: record.serverId,
    generation: record.generation,
    ownerEpoch: record.ownerEpoch,
    runIdentity: record.runIdentity,
    execId: record.execId,
    inspectionSequence: record.inspectionSequence,
    phase: record.phase,
    startInvoked: record.startInvoked,
    exitCode: record.exitCode,
  });
};
