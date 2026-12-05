import { describe, expect, it } from "vitest";
import { JOB_STATES, transitionJob } from "../src/index.js";
import type { JobState } from "../src/index.js";

describe("fixture-only guarded job lifecycle", () => {
  it("follows separately accepted delivery and verified payment through finalization", () => {
    let state: JobState = "REQUESTED";
    state = transitionJob(state, "QUOTING");
    state = transitionJob(state, "OFFER_ACCEPTED", { acceptedAgreement: true });
    state = transitionJob(state, "WORKING", { budgetReserved: true });
    state = transitionJob(state, "DELIVERED", { deliveryBoundToAgreement: true });
    state = transitionJob(state, "RESULT_VALIDATED", { resultAccepted: true });
    state = transitionJob(state, "PAYMENT_PENDING", { signingAuthorized: true });
    state = transitionJob(state, "PAYMENT_CONFIRMED", { verifiedCommitment: "confirmed" });
    state = transitionJob(state, "PAYMENT_FINALIZED", { verifiedCommitment: "finalized" });
    expect(state).toBe("PAYMENT_FINALIZED");
  });

  it.each([
    ["QUOTING", "OFFER_ACCEPTED"],
    ["OFFER_ACCEPTED", "WORKING"],
    ["WORKING", "DELIVERED"],
    ["DELIVERED", "RESULT_VALIDATED"],
    ["RESULT_VALIDATED", "PAYMENT_PENDING"],
    ["PAYMENT_PENDING", "PAYMENT_CONFIRMED"],
    ["PAYMENT_CONFIRMED", "PAYMENT_FINALIZED"]
  ] as const)("requires evidence for %s -> %s", (from, to) => {
    expect(() => transitionJob(from, to)).toThrow();
  });

  it("never lets provider completion skip result acceptance or settle a job", () => {
    expect(() => transitionJob("WORKING", "PAYMENT_PENDING", { signingAuthorized: true })).toThrow();
    expect(() => transitionJob("DELIVERED", "PAYMENT_FINALIZED", { verifiedCommitment: "finalized" })).toThrow();
  });

  it("does not confuse confirmed and finalized commitment", () => {
    expect(() => transitionJob("PAYMENT_CONFIRMED", "PAYMENT_FINALIZED", {
      verifiedCommitment: "confirmed"
    })).toThrow();
  });

  it("keeps unknown attempts unresolved and blocks replacement, cancellation and expiry", () => {
    expect(transitionJob("PAYMENT_PENDING", "PAYMENT_UNKNOWN")).toBe("PAYMENT_UNKNOWN");
    for (const to of ["PAYMENT_PENDING", "CANCELED", "EXPIRED", "PAYMENT_FINALIZED"] as const) {
      expect(() => transitionJob("PAYMENT_UNKNOWN", to)).toThrow();
    }
    expect(() => transitionJob("PAYMENT_UNKNOWN", "PAYMENT_FAILED", {
      conclusiveNonExecution: true
    })).toThrow();
    expect(transitionJob("PAYMENT_UNKNOWN", "PAYMENT_FAILED", {
      conclusiveNonExecution: true, noLivePaymentAttempt: true
    })).toBe("PAYMENT_FAILED");
    expect(transitionJob("PAYMENT_UNKNOWN", "PAYMENT_CONFIRMED", {
      verifiedCommitment: "finalized"
    })).toBe("PAYMENT_CONFIRMED");
  });

  it("allows a new attempt after an unknown one only with conclusive non-execution and fresh authorization (S3-08)", () => {
    const all = { conclusiveNonExecution: true, noLivePaymentAttempt: true, signingAuthorized: true } as const;
    expect(transitionJob("PAYMENT_UNKNOWN", "PAYMENT_PENDING", all)).toBe("PAYMENT_PENDING");
    for (const missing of ["conclusiveNonExecution", "noLivePaymentAttempt", "signingAuthorized"] as const) {
      expect(() => transitionJob("PAYMENT_UNKNOWN", "PAYMENT_PENDING", { ...all, [missing]: false }), missing).toThrow();
    }
    // A first attempt still needs only the signing authorization.
    expect(transitionJob("RESULT_VALIDATED", "PAYMENT_PENDING", { signingAuthorized: true })).toBe("PAYMENT_PENDING");
  });

  it("requires safe pre-authorization cancellation/rejection", () => {
    expect(() => transitionJob("WORKING", "CANCELED")).toThrow();
    expect(transitionJob("WORKING", "CANCELED", { noLivePaymentAttempt: true })).toBe("CANCELED");
    expect(() => transitionJob("DELIVERED", "RESULT_REJECTED")).toThrow();
    expect(transitionJob("DELIVERED", "RESULT_REJECTED", { noLivePaymentAttempt: true })).toBe("RESULT_REJECTED");
  });

  it("re-quotes after human approval rather than mutating acceptance", () => {
    expect(transitionJob("QUOTING", "NEEDS_APPROVAL")).toBe("NEEDS_APPROVAL");
    expect(transitionJob("NEEDS_APPROVAL", "QUOTING")).toBe("QUOTING");
    expect(() => transitionJob("NEEDS_APPROVAL", "WORKING")).toThrow();
  });

  it.each(["PAYMENT_FINALIZED", "PAYMENT_FAILED", "RESULT_REJECTED", "CANCELED", "REJECTED", "EXPIRED"] as const)(
    "keeps terminal state %s closed",
    (from) => {
      for (const to of JOB_STATES) expect(() => transitionJob(from, to)).toThrow();
    }
  );

  it("rejects unknown runtime states", () => {
    expect(() => transitionJob("completed" as JobState, "PAYMENT_FINALIZED")).toThrow("Invalid job transition");
  });
});
