import type { JobView, ProgressEvent } from "@aetherx/protocol/dashboard";
import { formatBaseUnits } from "@aetherx/protocol/dashboard";

export const STORY_STEPS = [
  "Your request", "Ask specialists", "Compare offers", "Choose a specialist", "Check the result", "Payment"
] as const;

export function tokenAmount(amount: string, decimals?: number): string {
  return decimals === undefined ? `${amount} base units` : `${formatBaseUnits(amount, decimals)} test tokens`;
}

/** A status string alone is not proof of payment. Match the verified receipt. */
export function hasFinalReceipt(job: JobView): boolean {
  const agreement = job.agreement;
  return job.state === "PAYMENT_FINALIZED" && agreement !== null && job.receipts.some((receipt) =>
    receipt.commitment === "finalized" && receipt.network === "devnet" &&
    receipt.agreementHash === job.agreementHash && receipt.amount === agreement.payment.amount &&
    receipt.mint === agreement.payment.mint && receipt.sourceTokenAccount === agreement.payment.sourceTokenAccount &&
    receipt.recipientTokenAccount === agreement.payment.recipientTokenAccount);
}

export function hasValidatedResult(job: JobView): boolean {
  return job.result?.accepted === true && job.result.content !== null && job.agreement !== null &&
    job.result.content.productId === job.agreement.productId && job.providerId === job.agreement.providerId;
}

/** Unlock only steps with recorded evidence, never a fictional conversation. */
export function recordedSteps(job: JobView, events: ProgressEvent[]): boolean[] {
  const quoting = job.state === "QUOTING" || job.offers.length > 0 ||
    events.some((event) => event.type === "STATE_CHANGED" && event.payload["to"] === "QUOTING");
  return [
    true, quoting, job.offers.length > 0, job.agreement !== null,
    job.result !== null || job.state === "DELIVERED" || job.state === "RESULT_REJECTED",
    job.signingAuthorized || job.state.startsWith("PAYMENT_")
  ];
}

export function latestRecordedStep(steps: boolean[]): number {
  return Math.max(0, steps.lastIndexOf(true));
}

export function needsHumanReview(job: JobView): boolean {
  return job.proposal !== null && !["CANCELED", "REJECTED", "EXPIRED", "RESULT_REJECTED", "PAYMENT_FAILED", "PAYMENT_FINALIZED"].includes(job.state);
}

export function currentStatus(job: JobView, simulated: boolean): { label: string; tone: string; explanation: string } {
  if (["CANCELED", "REJECTED", "EXPIRED"].includes(job.state)) {
    return { label: job.state === "CANCELED" ? "Task canceled" : "Task stopped", tone: "muted", explanation: "This task will not continue." };
  }
  if (job.state === "PAYMENT_UNKNOWN") return {
    label: "Payment uncertain", tone: "warning",
    explanation: "Unknown: payment may have executed. Funds stay on hold. Do not pay again."
  };
  if (job.state === "PAYMENT_FAILED") return {
    label: "Payment failed", tone: "danger", explanation: "Payment conclusively failed. No successful receipt is claimed; network fees may still apply."
  };
  if (job.state === "PAYMENT_CONFIRMED") return {
    label: "Payment confirmed · not final", tone: "warning", explanation: "Finalization is still pending. Funds stay on hold."
  };
  if (job.state === "PAYMENT_FINALIZED") return hasFinalReceipt(job) ? {
    label: simulated ? "Demo complete" : "Payment finalized", tone: "success",
    explanation: simulated ? "Recorded demo finished. No real payment was made." : "A verified finalized receipt matches the accepted terms."
  } : { label: "Waiting for payment proof", tone: "warning", explanation: "A finalized status without a matching receipt is not verified payment." };
  if (needsHumanReview(job)) return {
    label: "Your approval is needed", tone: "warning", explanation: "The terms changed. Nothing new is approved until you decide."
  };
  if (job.result !== null && !hasValidatedResult(job) || job.state === "RESULT_REJECTED") return {
    label: "Content did not pass checks", tone: "danger", explanation: "Rejected content is not shown as a validated result."
  };
  if (job.signingAuthorized) return {
    label: "Payment pending", tone: "active", explanation: "Payment is authorized. Submission or verification is still pending."
  };
  return {
    label: job.state === "REQUESTED" ? "Request saved" : "Task in progress", tone: "active",
    explanation: "The displayed activity comes from recorded events."
  };
}

export function selectionReason(events: ProgressEvent[]): string | null {
  const reason = [...events].reverse().find((event) => event.type === "OFFER_SELECTED")?.payload["reason"];
  return typeof reason === "string" ? reason : null;
}

export function stepSentence(job: JobView, step: number, specialist: string): string {
  switch (step) {
    case 0: return "You asked for Georgian and English product content.";
    case 1: return "Your assistant started looking for specialist offers.";
    case 2: return job.offers.length === 1 ? "One specialist returned an offer." : `${job.offers.length} offers were recorded for your assistant to compare.`;
    case 3: return `Your assistant selected ${specialist}. Only the selected specialist can receive the task.`;
    case 4: return hasValidatedResult(job) ? "Your content passed the required checks." :
      job.result ? "The content did not pass checks." : "Content arrived. Checks are still pending.";
    default: return "A separate payment service checks your permission and the accepted terms.";
  }
}
