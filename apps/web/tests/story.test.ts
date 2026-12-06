import { describe, expect, it } from "vitest";
import type { JobView } from "@aetherx/protocol/dashboard";
import { agreementFixture } from "@aetherx/test-support";
import { currentStatus, hasFinalReceipt, hasValidatedResult, latestRecordedStep, needsHumanReview, recordedSteps, selectionReason, stepSentence, tokenAmount } from "../src/story.js";

function requested(): JobView {
  return {
    agentRecords: [],
    id: "job-1", policyId: "policy-1", policyRevision: 1, revision: 1, state: "REQUESTED",
    providerId: null, agreementHash: null, amount: null, createdAt: "2026-12-06T08:00:00Z",
    updatedAt: "2026-12-06T08:00:00Z", brief: "Blue mug", productId: "sample-product",
    agreement: null, offers: [], result: null, receipts: [], reservation: null,
    signingAuthorized: false, retryAllowed: false, approvalAllowed: false, proposal: null, blockReason: null
  };
}
function finalized(): JobView {
  const agreement = agreementFixture();
  const { protocolVersion: _version, agreementNonce: _nonce, ...offer } = agreement;
  void _version; void _nonce;
  return {
    ...requested(), state: "PAYMENT_FINALIZED", agreement, agreementHash: "ab".repeat(32),
    providerId: agreement.providerId, amount: agreement.payment.amount, signingAuthorized: true,
    offers: [{ offer, hash: "cd".repeat(32), eligible: true, reason: "Recorded eligible offer" }],
    result: { content: { productId: agreement.productId, ka: "ლურჯი ჭიქა", en: "Blue mug" }, accepted: true, checks: [] },
    receipts: [{ network: "devnet", commitment: "finalized", signature: "1".repeat(64), agreementHash: "ab".repeat(32),
      amount: agreement.payment.amount, mint: agreement.payment.mint, sourceTokenAccount: agreement.payment.sourceTokenAccount,
      recipientTokenAccount: agreement.payment.recipientTokenAccount, slot: "4000", feeLamports: "5000",
      verifiedAt: "2026-12-06T08:00:00Z" }]
  };
}

describe("S5 guided story derives only recorded facts", () => {
  it("never advances a queued request into quotes, work or payment", () => {
    const steps = recordedSteps(requested(), []);
    expect(steps).toEqual([true, false, false, false, false, false]);
    expect(latestRecordedStep(steps)).toBe(0);
  });
  it("ignores a fake payment event when the durable job has no payment authorization", () => {
    expect(recordedSteps(requested(), [{ seq: 1, type: "STATE_CHANGED", payload: { to: "PAYMENT_FINALIZED" },
      createdAt: "2026-12-06T08:00:00Z" }])[5]).toBe(false);
  });
  it("unlocks only quoting from a committed quoting event", () => {
    expect(recordedSteps(requested(), [{ seq: 1, type: "STATE_CHANGED", payload: { to: "QUOTING" },
      createdAt: "2026-12-06T08:00:00Z" }])).toEqual([true, true, false, false, false, false]);
  });
  it("does not invent missing offers or results around an accepted agreement", () => {
    const job = { ...requested(), state: "OFFER_ACCEPTED" as const, agreement: agreementFixture() };
    expect(recordedSteps(job, [])).toEqual([true, false, false, true, false, false]);
    expect(stepSentence(job, 2, "Specialist A")).toContain("0 offers");
  });
  it("unlocks the complete recorded flow only from its stored facts", () => {
    expect(recordedSteps(finalized(), [])).toEqual([true, true, true, true, true, true]);
    expect(latestRecordedStep(recordedSteps(finalized(), []))).toBe(5);
  });
  it("requires a matching finalized receipt before showing completion", () => {
    expect(hasFinalReceipt(finalized())).toBe(true);
    expect(currentStatus(finalized(), true).label).toBe("Demo complete");
    expect(currentStatus({ ...finalized(), receipts: [] }, true).label).toBe("Waiting for payment proof");
  });
  it.each(["amount", "mint", "sourceTokenAccount", "recipientTokenAccount", "agreementHash"] as const)(
    "refuses receipt mismatch in %s", (field) => {
      const job = finalized();
      job.receipts = [{ ...job.receipts[0]!, [field]: "unrelated" }];
      expect(hasFinalReceipt(job)).toBe(false);
    }
  );
  it("never treats confirmed as finalized", () => {
    const job = { ...finalized(), state: "PAYMENT_CONFIRMED" as const };
    expect(hasFinalReceipt(job)).toBe(false);
    expect(currentStatus(job, false).label).toBe("Payment confirmed · not final");
  });
  it("keeps an uncertain payment visibly blocked, not successful", () => {
    const job = { ...finalized(), state: "PAYMENT_UNKNOWN" as const, receipts: [] };
    expect(currentStatus(job, true)).toMatchObject({ label: "Payment uncertain", tone: "warning" });
    expect(currentStatus(job, true).explanation).toContain("Do not pay again");
  });
  it("shows failed payments and rejected content separately", () => {
    expect(currentStatus({ ...requested(), state: "PAYMENT_FAILED" }, true).label).toBe("Payment failed");
    expect(currentStatus({ ...requested(), state: "RESULT_REJECTED" }, true).label).toBe("Content did not pass checks");
  });
  it("does not describe absent or mismatched content as accepted", () => {
    const job = finalized();
    expect(hasValidatedResult(job)).toBe(true);
    expect(hasValidatedResult({ ...job, result: { accepted: true, content: null, checks: [] } })).toBe(false);
    expect(hasValidatedResult({ ...job, result: { accepted: true, content: { ...job.result!.content!, productId: "different" }, checks: [] } })).toBe(false);
    expect(stepSentence({ ...job, result: { accepted: true, content: null, checks: [] } }, 4, "Specialist A")).not.toContain("passed");
  });
  it("does not reopen an approval after cancellation", () => {
    const job = finalized();
    const proposal = { offer: job.offers[0]!.offer, hash: "ab".repeat(32), reason: "Price changed" };
    expect(needsHumanReview({ ...job, state: "OFFER_ACCEPTED", proposal })).toBe(true);
    expect(needsHumanReview({ ...job, state: "CANCELED", proposal })).toBe(false);
    expect(currentStatus({ ...job, state: "CANCELED", proposal }, true).label).toBe("Task canceled");
  });
  it("uses recorded selection reasons, never guesses the cheapest provider", () => {
    expect(selectionReason([])).toBeNull();
    expect(selectionReason([{ seq: 1, type: "OFFER_SELECTED", payload: { reason: "Lowest eligible quote" },
      createdAt: "2026-12-06T08:00:00Z" }])).toBe("Lowest eligible quote");
  });
  it("does not guess mint decimals and never renders money through floating point", () => {
    expect(tokenAmount("2500000")).toBe("2500000 base units");
    expect(tokenAmount("2500000", 6)).toBe("2.5 test tokens");
    expect(tokenAmount("18446744073709551615", 9)).toBe("18446744073.709551615 test tokens");
  });
});
