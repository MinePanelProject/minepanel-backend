/* eslint-disable anti-slop/no-unknown-parameters */
import { type ExecutionReceiptView, readExecutionReceipt } from './execution-receipt-registry';

export type {
  ExecutionReceipt,
  ExecutionReceiptPhase,
  ExecutionReceiptView,
  ExecutionTicket,
} from './execution-receipt-registry';

/** Read-only receipt verification; minting stays inside the trusted transport boundary. */
export const verifyExecutionReceipt = (receipt: unknown): ExecutionReceiptView | null =>
  readExecutionReceipt(receipt);
