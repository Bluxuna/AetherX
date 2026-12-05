/**
 * S2-01: PostgreSQL schema, per-process roles, and the migration runner.
 * S3-05: fenced settlement persistence for the payment worker.
 * S2-09: the signing authorization and revocation, serialized on the policy row.
 * Other repositories arrive with S2-03–S2-11. No in-memory store may
 * authorize payments.
 */
export { SIGNING_REFUSALS, authorizeSigning, revokePolicy } from "./authorization.js";
export type { SigningAuthorization, SigningRefusal } from "./authorization.js";
export { MIGRATIONS_DIR, loadMigrations, migrate } from "./migrate.js";
export type { Migration, MigrationResult } from "./migrate.js";
export {
  LIVE_ATTEMPT_STATES, SettlementPersistenceError, claimSettlementLease, listAttempts, loadBroadcastableAttempt,
  loadLiveAttempt, persistSignedAttempt, readSettlementContext, recordBroadcastResult, recordReconciliation,
  releaseSettlementLease, renewSettlementLease, reserveBroadcast
} from "./settlement.js";
export type {
  AttemptSummary, BroadcastLimits, BroadcastReservation, BroadcastResult, BroadcastableAttempt, LiveAttempt,
  ReconciliationOutcome, SettlementContext, SettlementLease, SettlementPersistenceReason, SignedAttemptInput
} from "./settlement.js";

/** Process roles created by migration 0002; deployments add LOGIN members. */
export const DATABASE_ROLES = ["aetherx_api", "aetherx_payment_worker", "aetherx_provider"] as const;

export const persistenceEnabled = false;
