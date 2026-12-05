export const JOB_STATES = [
  "REQUESTED", "QUOTING", "OFFER_ACCEPTED", "WORKING", "DELIVERED",
  "RESULT_VALIDATED", "PAYMENT_PENDING", "PAYMENT_CONFIRMED", "PAYMENT_FINALIZED",
  "NEEDS_APPROVAL", "REJECTED", "EXPIRED", "CANCELED", "RESULT_REJECTED",
  "PAYMENT_UNKNOWN", "PAYMENT_FAILED"
] as const;

export type JobState = typeof JOB_STATES[number];

const transitions: Record<JobState, readonly JobState[]> = {
  REQUESTED: ["QUOTING", "CANCELED", "EXPIRED", "REJECTED"],
  QUOTING: ["OFFER_ACCEPTED", "NEEDS_APPROVAL", "REJECTED", "EXPIRED", "CANCELED"],
  NEEDS_APPROVAL: ["QUOTING", "REJECTED", "EXPIRED", "CANCELED"],
  OFFER_ACCEPTED: ["WORKING", "CANCELED", "EXPIRED"],
  WORKING: ["DELIVERED", "RESULT_REJECTED", "CANCELED", "EXPIRED"],
  DELIVERED: ["RESULT_VALIDATED", "RESULT_REJECTED", "CANCELED", "EXPIRED"],
  RESULT_VALIDATED: ["PAYMENT_PENDING", "CANCELED", "EXPIRED"],
  PAYMENT_PENDING: ["PAYMENT_CONFIRMED", "PAYMENT_UNKNOWN", "PAYMENT_FAILED"],
  // A new attempt after conclusive non-execution and fresh authorization (S3-08).
  PAYMENT_UNKNOWN: ["PAYMENT_CONFIRMED", "PAYMENT_FAILED", "PAYMENT_PENDING"],
  PAYMENT_CONFIRMED: ["PAYMENT_FINALIZED", "PAYMENT_UNKNOWN", "PAYMENT_FAILED"],
  PAYMENT_FAILED: [],
  PAYMENT_FINALIZED: [],
  RESULT_REJECTED: [],
  REJECTED: [],
  EXPIRED: [],
  CANCELED: []
};

export interface TransitionEvidence {
  acceptedAgreement?: boolean;
  budgetReserved?: boolean;
  deliveryBoundToAgreement?: boolean;
  resultAccepted?: boolean;
  signingAuthorized?: boolean;
  verifiedCommitment?: "confirmed" | "finalized";
  conclusiveNonExecution?: boolean;
  noLivePaymentAttempt?: boolean;
}

function requireEvidence(condition: boolean | undefined, message: string): void {
  if (condition !== true) throw new Error(message);
}

/**
 * Pure fixture contract, not persistence or authorization. The future
 * repositories must derive evidence from locked durable records, not users,
 * providers, or models. A2A `completed` never supplies settlement evidence.
 */
export function transitionJob(
  from: JobState,
  to: JobState,
  evidence: TransitionEvidence = {}
): JobState {
  if (!Object.hasOwn(transitions, from) || !transitions[from].includes(to)) {
    throw new Error(`Invalid job transition: ${from} -> ${to}`);
  }
  if (to === "OFFER_ACCEPTED") requireEvidence(evidence.acceptedAgreement, "Immutable acceptance required");
  if (to === "WORKING") requireEvidence(evidence.budgetReserved, "Reserve budget before paid work");
  if (to === "DELIVERED") requireEvidence(evidence.deliveryBoundToAgreement, "Bound delivery required");
  if (to === "RESULT_VALIDATED") requireEvidence(evidence.resultAccepted, "Independent result acceptance required");
  if (to === "PAYMENT_PENDING") requireEvidence(evidence.signingAuthorized, "Durable signing authorization required");
  if (from === "PAYMENT_UNKNOWN" && to === "PAYMENT_PENDING") {
    requireEvidence(evidence.conclusiveNonExecution, "Conclusive non-execution required before a new attempt");
    requireEvidence(evidence.noLivePaymentAttempt, "Unresolved payment attempt cannot be replaced");
  }
  if (to === "PAYMENT_CONFIRMED" || to === "PAYMENT_FINALIZED") {
    const sufficient = to === "PAYMENT_FINALIZED"
      ? evidence.verifiedCommitment === "finalized"
      : evidence.verifiedCommitment === "confirmed" || evidence.verifiedCommitment === "finalized";
    requireEvidence(sufficient, "Verified transaction contents and sufficient commitment required");
  }
  if (to === "PAYMENT_FAILED") {
    requireEvidence(evidence.conclusiveNonExecution, "Conclusive non-execution required");
    requireEvidence(evidence.noLivePaymentAttempt, "Unresolved payment attempt cannot fail safely");
  }
  if (to === "CANCELED" || to === "EXPIRED" || to === "RESULT_REJECTED") {
    requireEvidence(evidence.noLivePaymentAttempt, "Cancellation/rejection requires no live or authorized payment attempt");
  }
  return to;
}
