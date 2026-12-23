/**
 * Read-only receipt facade for admission and result consumers. Minting stays
 * module-private inside the trusted Docker transport boundary; there is no
 * exported mint function, constructor or receipt map anywhere in production.
 */

export { verifyExecutionReceipt } from 'src/docker/docker.service';
export type {
  ExecutionReceipt,
  ExecutionReceiptPhase,
  ExecutionReceiptView,
  ExecutionTicket,
} from './execution-receipt.types';
