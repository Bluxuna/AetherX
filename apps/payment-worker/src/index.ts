/**
 * Payment worker: the only process that holds the Devnet payment key (S3-03).
 * It has no inbound endpoint and no generic signing API. Its entry point stays
 * disabled until persisted attempts (S3-05), broadcasting (S3-06), and
 * reconciliation (S3-07) exist; nothing here broadcasts a transaction.
 */
export { PaymentKeyError, loadPaymentKey } from "./key.js";
export { createSettlementSigner } from "./signer.js";
export type { SettlementRequest, SettlementSigner, SignedSettlement, SignerPolicy } from "./signer.js";
export { createPaymentWorker } from "./worker.js";
export type { PaymentWorker, PaymentWorkerOptions } from "./worker.js";

export const paymentWorkerEnabled = false;
