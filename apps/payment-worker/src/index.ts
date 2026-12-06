/**
 * Payment worker: the only process that holds the Devnet payment key (S3-03).
 * It has no inbound endpoint and no generic signing API. Its process entry is
 * `main.ts`, which runs the `settle_payment` loop in `run.ts` (S7-01). Signed attempts are persisted under a
 * fenced lease before any broadcast (S3-05), only those persisted bytes are
 * ever sent, within lifetime and retry limits (S3-06), and outcomes are
 * reconciled from Devnet-verified signature statuses (S3-07). Nothing is
 * rebuilt or re-signed automatically: an attempt ends only on conclusive
 * evidence, and a new one needs fresh authorization (S3-08). A settlement
 * counts only after its receipt is verified from the landed transaction
 * (S3-09); a finalized receipt spends the reservation once and records the
 * network fee on the SOL allowance (S3-10).
 */
export { PaymentKeyError, loadPaymentKey } from "./key.js";
export { createSettlementSigner } from "./signer.js";
export type { SettlementRequest, SettlementSigner, SignedSettlement, SignerPolicy } from "./signer.js";
export { broadcastSettlementAttempt } from "./broadcast.js";
export type { BroadcastDependencies, BroadcastOutcome } from "./broadcast.js";
export { reconcileSettlementAttempt } from "./reconcile.js";
export type { ReconcileDependencies, ReconcileOutcome, StatusObservation } from "./reconcile.js";
export { confirmAttemptExpired } from "./expiry.js";
export { recordNetworkFees, verifySettlementReceipt } from "./receipt.js";
export type { FeeOutcome, ReceiptDependencies, ReceiptOutcome } from "./receipt.js";
export type { ExpiryDependencies, ExpiryEvidence, ExpiryOutcome } from "./expiry.js";
export { SettlementRefusedError, prepareSettlementAttempt } from "./settle.js";
export type { SettlementDependencies, SettlementOutcome, SettlementRefusal } from "./settle.js";
export { createPaymentWorker } from "./worker.js";
export type { PaymentWorker, PaymentWorkerOptions } from "./worker.js";

export const paymentWorkerEnabled = true;
