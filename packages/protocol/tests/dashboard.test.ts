import { describe, expect, it } from "vitest";
import { approvalSchema, explorerLink, formatBaseUnits, goalSchema, policyTermsSchema, receiptViewSchema } from "../src/dashboard.js";
import { validatePolicyTerms } from "../../db/src/policies.js";

const terms = {
  mint: "11111111111111111111111111111111", allowedProviderIds: ["provider-a"], allowedServiceIds: ["product-content"],
  totalBudget: "10000000", perJobCap: "5000000", feeAllowanceLamports: "50000000",
  validFrom: "2026-12-06T00:00:00.000Z", validUntil: "2026-12-07T00:00:00.000Z"
};

describe("S5 browser-safe contracts", () => {
  it.each([
    ["0", 6, "0"], ["2500000", 6, "2.5"], ["1", 9, "0.000000001"],
    ["18446744073709551615", 9, "18446744073.709551615"], ["42", 0, "42"]
  ] as const)("renders %s with %i decimals exactly", (value, decimals, expected) => {
    expect(formatBaseUnits(value, decimals)).toBe(expected);
  });
  it.each(["01", "1.2", "-1", "18446744073709551616", "1e6", "NaN"])("rejects invalid money %s", (value) => {
    expect(() => formatBaseUnits(value, 6)).toThrow();
    expect(policyTermsSchema.safeParse({ ...terms, perJobCap: value }).success).toBe(false);
  });
  it("validates the same policy constraints as the backend", () => {
    const cases: unknown[] = [
      terms, { ...terms, perJobCap: "0" }, { ...terms, perJobCap: "10000001" }, { ...terms, totalBudget: 10000000 },
      { ...terms, allowedProviderIds: [] }, { ...terms, allowedProviderIds: ["provider-a", "provider-a"] },
      { ...terms, validUntil: "invalid" }, { ...terms, validFrom: "2026-02-30T00:00:00Z" },
      { ...terms, validUntil: "2026-12-07T00:00:00.1234Z" },
      { ...terms, validUntil: terms.validFrom }, { ...terms, authorized: true }, { ...terms, mint: "not-an-address" }
    ];
    for (const value of cases) expect(policyTermsSchema.safeParse(value).success).toBe(validatePolicyTerms(value).ok);
  });
  it("rejects monetary or permission fields hidden in a goal", () => {
    const goal = { jobId: "job-1", policyId: "policy-1", productId: "mug", brief: "Blue ceramic mug" };
    expect(goalSchema.safeParse(goal).success).toBe(true);
    expect(goalSchema.safeParse({ ...goal, amount: "1000000" }).success).toBe(false);
    expect(goalSchema.safeParse({ ...goal, brief: " " }).success).toBe(false);
  });
  it("requires exact approval revision and offer hash", () => {
    const approval = { expectedRevision: 1, policyId: "p", newJobId: "j", offerHash: "ab".repeat(32) };
    expect(approvalSchema.safeParse(approval).success).toBe(true);
    expect(approvalSchema.safeParse({ ...approval, expectedRevision: 0 }).success).toBe(false);
    expect(approvalSchema.safeParse({ ...approval, recipient: "anything" }).success).toBe(false);
  });
  it("never accepts an arbitrary Explorer URL or a receipt claiming mainnet", () => {
    expect(explorerLink("1".repeat(64))).toBe(`https://explorer.solana.com/tx/${"1".repeat(64)}?cluster=devnet`);
    expect(() => explorerLink("https://attacker.example")).toThrow();
    expect(receiptViewSchema.safeParse({ network: "mainnet", signature: "arbitrary" }).success).toBe(false);
  });
});
