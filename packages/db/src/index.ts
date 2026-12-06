/**
 * S2-01: PostgreSQL schema, per-process roles, and the migration runner.
 * S3-05: fenced settlement persistence for the payment worker.
 * S2-09: the signing authorization and revocation, serialized on the policy row.
 * S2-10: job transitions with atomic events, and fenced durable work items.
 * S2-11: reservation release only when no payment can still execute.
 * S2-02: the durable, hash-only demo session store.
 * S2-04: durable user-controlled policies with database-owned revisions.
 * S2-05: jobs, append-only offers, and agreements accepted once and never changed.
 * S2-06: message idempotency and replay checks, atomic with the state change.
 * S2-07: provider task store (provider role) and the buyer's dispatch record (API role).
 * S2-08: atomic budget reservation before paid work.
 * S2-03: every API operation on a user's records takes the authenticated owner.
 * S2-12: durability (restart, rollback, replay and concurrency) is tested on an actual server.
 * S3-09/S3-10: verified receipts, spending a reservation exactly once at finalization, and network fees.
 * S4-06/S4-07: a job becomes payable only through a recorded, validated result.
 * No in-memory store may authorize payments.
 */
export { SIGNING_REFUSALS, authorizeNewAttempt, authorizeSigning, authorizeSigningAndQueue, revokePolicy } from "./authorization.js";
export type { NewAttemptAuthorization, SigningAuthorization, SigningRefusal } from "./authorization.js";
export { createPostgresSessionStore } from "./sessions.js";
export type { PostgresSessionStore, StoredSession } from "./sessions.js";
export {
  MAX_ALLOWLIST_ENTRIES, POLICY_UPDATE_REFUSALS, createPolicy, getPolicy, listPolicies, updatePolicyTerms, validatePolicyTerms
} from "./policies.js";
export type {
  PolicyCreation, PolicyRecord, PolicyTerms, PolicyTermsValidation, PolicyUpdate, PolicyUpdateRefusal
} from "./policies.js";
export { RELEASE_REFUSALS, RELEASE_STATES, releaseReservation } from "./release.js";
export type { ReleaseRefusal, ReleaseState, ReservationRelease } from "./release.js";
export { RESERVATION_REFUSALS, reserveBudget } from "./budget.js";
export { listAttemptsAwaitingFee, listReceipts, loadReceiptCandidate, recordFailedAttemptFee, recordVerifiedReceipt } from "./receipts.js";
export type {
  FeeCandidate, FeeRecording, Receipt, ReceiptCandidate, ReceiptCommitment, ReceiptRecording, VerifiedReceiptInput
} from "./receipts.js";
export type { BudgetReservation, ReservationRefusal } from "./budget.js";
export { DISPATCH_REFUSALS, getDispatch, recordDispatch, recordDispatchTask } from "./dispatch.js";
export { RESULT_REFUSALS, recordResult } from "./results.js";
export type { DeliveryBinding, ResultOutcome, ResultRecording, ResultRefusal } from "./results.js";
export type { Dispatch, DispatchRecord, DispatchRefusal, DispatchTaskRecord } from "./dispatch.js";
export { MAX_TASK_RESULT_BYTES, PROVIDER_TASK_STATES, acceptTask, getTask, updateTaskState } from "./provider-tasks.js";
export type { ProviderTask, ProviderTaskState, TaskAcceptance, TaskUpdate } from "./provider-tasks.js";
export { MESSAGE_CONFLICTS, MESSAGE_KINDS, processMessage, processMessageOnce } from "./messages.js";
export type { InboundMessage, MessageConflict, MessageDecision, MessageKind, MessageProcessing } from "./messages.js";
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

export {
  appendJobEvent, claimWork, completeWork, enqueueWork, failWork, listJobEvents, processWork, renewWork, transitionJobState
} from "./work.js";
export type { JobEvent, WorkHandler, WorkLease, WorkOutcome } from "./work.js";
export {
  ACCEPTANCE_REFUSALS, JOB_CREATION_REFUSALS, OFFER_REFUSALS, acceptAgreement, createJob, getJob, listJobs, recordOffer
} from "./jobs.js";
export type {
  AcceptanceRefusal, AgreementAcceptance, JobCreation, JobCreationRefusal, JobRecord, JobSummary, OfferRecord, OfferRefusal
} from "./jobs.js";

/** Process roles created by migration 0002; deployments add LOGIN members. */
export const DATABASE_ROLES = ["aetherx_api", "aetherx_payment_worker", "aetherx_provider", "aetherx_record_worker"] as const;

export const persistenceEnabled = false;
export { hasAgentRequest, listAgentRecords, queueAgentRequest, queueAgentResponse, recordPayload } from "./agent-records.js";
export type { AgentRecordView, RecordRow } from "./agent-records.js";
export { startPollingLoop } from "./polling.js";
// S6-09: read-only demo preflight (migrations, roles, unresolved payments).
export { checkDatabase, countUnresolvedPayments } from "./preflight.js";
export type { DatabaseCheckOptions, DatabaseCheckResult, UnresolvedPaymentCounts } from "./preflight.js";
export { DEPLOYMENT_LOGINS, setupDeployment } from "./setup.js";
export type { DeploymentRole, DeploymentSetup, DeploymentSetupResult, ProviderPin } from "./setup.js";
