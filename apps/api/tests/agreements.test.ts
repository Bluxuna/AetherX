import { generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  COMMERCE_EXTENSION, createProviderRegistry, PROTOCOL_VERSION, requestSchema, signEnvelope
} from "@aetherx/protocol";
import type { Offer } from "@aetherx/protocol";
import { providerRegistryFixture, selectionScenarioFixture } from "@aetherx/test-support";
import { selectOffer } from "../src/offer-selection.js";
import type { SelectionInput } from "../src/offer-selection.js";
import { acceptSelectedOffer } from "../src/acceptance.js";

const now = new Date("2026-12-05T14:00:00Z");
const keys = [generateKeyPairSync("ed25519"), generateKeyPairSync("ed25519")] as const;
const registry = createProviderRegistry(providerRegistryFixture(
  keys[0].publicKey.export({ type: "spki", format: "pem" }).toString(),
  keys[1].publicKey.export({ type: "spki", format: "pem" }).toString()
));

function response(offer: Offer, keyIndex: 0 | 1) {
  const fixture = selectionScenarioFixture(now);
  return {
    providerId: offer.providerId,
    expectedOfferVersion: offer.offerVersion,
    raw: JSON.stringify(signEnvelope({
      protocolVersion: PROTOCOL_VERSION, extension: COMMERCE_EXTENSION,
      messageId: `message-${offer.providerId}`, senderId: offer.providerId,
      recipientId: offer.buyerId, jobId: offer.jobId, offerVersion: offer.offerVersion,
      issuedAt: fixture.issuedAt, expiresAt: fixture.envelopeExpiry,
      nonce: String(keyIndex + 1).repeat(64), kind: "OFFER", payload: offer
    }, keys[keyIndex].privateKey))
  };
}

function setup(): SelectionInput {
  const fixture = selectionScenarioFixture(now);
  const a = fixture.offers[0];
  const b = fixture.offers[1];
  if (!a || !b) throw new Error("Two fixture offers required");
  return { request: fixture.request, policy: fixture.policy, registry, now, responses: [response(a, 0), response(b, 1)] };
}

function changedOffer(change: (offer: Offer) => void): SelectionInput {
  const input = setup();
  const offer = selectionScenarioFixture(now).offers[0];
  if (!offer) throw new Error("Fixture offer required");
  change(offer);
  return { ...input, responses: [response(offer, 0)] };
}

describe("offline authenticated offer selection", () => {
  it("builds valid whole-second fixture timestamps even when the clock has milliseconds", () => {
    const fixture = selectionScenarioFixture(new Date("2026-12-05T14:00:00.123Z"));
    expect(fixture.issuedAt).toBe("2026-12-05T14:00:00Z");
    expect(fixture.request.deliveryDeadline).toBe("2026-12-05T14:05:00Z");
    expect(requestSchema.safeParse(fixture.request).success).toBe(true);
  });

  it("selects the cheapest eligible offer without mutating response order", () => {
    const input = setup();
    input.responses = [...input.responses].reverse();
    expect(selectOffer(input).selected?.providerId).toBe("provider-a");
    expect(input.responses[0]?.providerId).toBe("provider-b");
  });

  it("uses ordinal provider-ID tie-break regardless of response order", () => {
    const input = setup();
    const fixture = selectionScenarioFixture(now);
    const a = fixture.offers[0];
    const b = fixture.offers[1];
    if (!a || !b) throw new Error("Two fixture offers required");
    b.payment.amount = a.payment.amount;
    input.responses = [response(b, 1), response(a, 0)];
    expect(selectOffer(input).selected?.providerId).toBe("provider-a");
  });

  it("compares amounts beyond Number.MAX_SAFE_INTEGER exactly", () => {
    const input = setup();
    const fixture = selectionScenarioFixture(now);
    const a = fixture.offers[0];
    const b = fixture.offers[1];
    if (!a || !b) throw new Error("Two fixture offers required");
    a.payment.amount = "9007199254740993";
    b.payment.amount = "9007199254740992";
    input.policy = { ...input.policy, totalBudget: "18446744073709551615", perJobCap: "18446744073709551615", availableBudget: "18446744073709551615" };
    input.responses = [response(a, 0), response(b, 1)];
    expect(selectOffer(input).selected?.providerId).toBe("provider-b");
  });

  it.each([
    ["product", (offer: Offer) => { offer.productId = "wrong-product"; }, "REQUEST_MISMATCH"],
    ["input hash", (offer: Offer) => { offer.inputHash = "aa".repeat(32); }, "REQUEST_MISMATCH"],
    ["payer", (offer: Offer) => { offer.payment.payer = "11111111111111111111111111111116"; }, "PAYMENT_MISMATCH"],
    ["source", (offer: Offer) => { offer.payment.sourceTokenAccount = "11111111111111111111111111111116"; }, "PAYMENT_MISMATCH"],
    ["destination", (offer: Offer) => { offer.payment.recipientTokenAccount = "11111111111111111111111111111116"; }, "PROVIDER_TERMS_MISMATCH"],
    ["mint", (offer: Offer) => { offer.payment.mint = "11111111111111111111111111111116"; }, "PROVIDER_TERMS_MISMATCH"],
    ["decimals", (offer: Offer) => { offer.payment.decimals = 9; }, "PROVIDER_TERMS_MISMATCH"],
    ["deadline", (offer: Offer) => { offer.deliveryDeadline = "2026-12-05T14:04:00Z"; }, "DEADLINE_MISMATCH"],
    ["payment expiry", (offer: Offer) => { offer.payment.paymentExpiry = "2026-12-05T14:11:00Z"; }, "DEADLINE_MISMATCH"],
    ["budget", (offer: Offer) => { offer.payment.amount = "5000001"; }, "OVER_BUDGET"]
  ] as const)("rejects changed %s", (_name, change, reason) => {
    const result = selectOffer(changedOffer(change));
    expect(result.selected).toBeNull();
    expect(result.rejected[0]?.reason).toBe(reason);
  });

  it.each([
    ["revoked", { revoked: true }],
    ["wrong owner", { buyerId: "other-buyer" }],
    ["disallowed provider", { allowedProviderIds: [] }],
    ["disallowed service", { allowedServiceIds: [] }],
    ["disallowed destination", { allowedDestinations: [] }],
    ["expired policy", { validUntil: "2026-12-05T14:00:00Z" }]
  ] as const)("blocks %s policy", (_name, policy) => {
    const input = setup();
    input.policy = { ...input.policy, ...policy };
    expect(selectOffer(input).selected).toBeNull();
  });

  it("handles zero remaining budget without dispatch or acceptance", () => {
    const input = setup();
    input.policy = { ...input.policy, availableBudget: "0" };
    expect(selectOffer(input).rejected.map((entry) => entry.reason)).toEqual(["OVER_BUDGET", "OVER_BUDGET"]);
    expect(() => acceptSelectedOffer(input)).toThrow("No eligible offer");
  });

  it("enforces per-job cap independently of available budget", () => {
    const input = setup();
    input.policy = { ...input.policy, perJobCap: "2000000" };
    expect(selectOffer(input).selected).toBeNull();
  });

  it("rejects a signature from the other provider, preserving valid fallback", () => {
    const input = setup();
    const offer = selectionScenarioFixture(now).offers[0];
    if (!offer) throw new Error("Fixture offer required");
    input.responses = [response(offer, 1), ...input.responses.slice(1)];
    const result = selectOffer(input);
    expect(result.selected?.providerId).toBe("provider-b");
    expect(result.rejected[0]?.reason).toBe("INVALID_AUTHENTICATION");
  });

  it("rejects tampered signed payloads", () => {
    const input = setup();
    input.responses = input.responses.map((entry) => ({ ...entry, raw: entry.raw.replace('"2500000"', '"2000000"').replace('"3000000"', '"2000000"') }));
    expect(selectOffer(input).selected).toBeNull();
  });

  it("rejects malformed JSON without preventing a valid fallback", () => {
    const input = setup();
    input.responses = [{ providerId: "provider-a", expectedOfferVersion: 1, raw: "{" }, ...input.responses.slice(1)];
    expect(selectOffer(input).selected?.providerId).toBe("provider-b");
  });

  it("rejects unknown provider identities", () => {
    const input = setup();
    input.responses = [{ ...input.responses[0]!, providerId: "unknown-provider" }];
    expect(selectOffer(input).rejected[0]?.reason).toBe("INVALID_AUTHENTICATION");
  });

  it("rejects a conflicting expected offer version", () => {
    const input = setup();
    input.responses = input.responses.map((entry) => ({ ...entry, expectedOfferVersion: 2 }));
    expect(selectOffer(input).selected).toBeNull();
  });

  it.each(["0", "-1", "1.5"])("rejects invalid expected offer version %s", (version) => {
    const input = setup();
    input.responses = input.responses.map((entry) => ({ ...entry, expectedOfferVersion: Number(version) }));
    expect(() => selectOffer(input)).toThrow("positive integer");
  });

  it.each([
    ["extension", (raw: string) => raw.replace(COMMERCE_EXTENSION, "urn:aetherx:commerce:v2")],
    ["protocol", (raw: string) => raw.replace('"protocolVersion":"1"', '"protocolVersion":"2"')],
    ["wrong recipient", (raw: string) => raw.replace('"recipientId":"buyer-1"', '"recipientId":"other-buyer"')],
    ["wrong job", (raw: string) => raw.replaceAll('"jobId":"job-1"', '"jobId":"other-job"')],
    ["duplicate JSON key", (raw: string) => raw.replace('"signature":', '"signature":"bad","signature":')],
    ["oversized message", () => " ".repeat(65_537)]
  ] as const)("rejects %s at the selection boundary", (_name, change) => {
    const input = setup();
    input.responses = input.responses.map((entry) => ({ ...entry, raw: change(entry.raw) }));
    const result = selectOffer(input);
    expect(result.selected).toBeNull();
    expect(result.rejected.every((entry) => entry.reason === "INVALID_AUTHENTICATION")).toBe(true);
  });

  it("rejects expired envelopes at the exact expiry boundary", () => {
    const input = setup();
    input.now = new Date(selectionScenarioFixture(now).envelopeExpiry);
    expect(selectOffer(input).selected).toBeNull();
  });

  it("handles no provider responses", () => {
    expect(selectOffer({ ...setup(), responses: [] })).toEqual({ selected: null, eligible: [], rejected: [] });
  });

  it("bounds responses and rejects duplicate provider IDs", () => {
    const input = setup();
    expect(() => selectOffer({ ...input, responses: [...input.responses, input.responses[0]!] })).toThrow("at most two");
    expect(() => selectOffer({ ...input, responses: [input.responses[0]!, input.responses[0]!] })).toThrow("Duplicate provider");
  });

  it.each(["-1", "01", "1.0", "1e3", "18446744073709551616", "5000001"])("rejects invalid available budget %s", (availableBudget) => {
    const input = setup();
    input.policy = { ...input.policy, availableBudget };
    expect(() => selectOffer(input)).toThrow("Invalid available fixture budget");
  });

  it("rejects a per-job cap above the total budget", () => {
    const input = setup();
    input.policy = { ...input.policy, perJobCap: "5000001" };
    expect(() => selectOffer(input)).toThrow("Per-job cap cannot exceed the total budget");
    input.policy = { ...input.policy, perJobCap: input.policy.totalBudget };
    expect(selectOffer(input).selected).not.toBeNull();
  });

  it("rejects an invalid clock", () => {
    expect(() => selectOffer({ ...setup(), now: new Date("invalid") })).toThrow("valid clock");
  });

  it("rejects numeric available budget instead of coercing monetary input", () => {
    const input = setup();
    Object.assign(input.policy, { availableBudget: 0 });
    expect(() => selectOffer(input)).toThrow("Invalid available fixture budget");
  });
});

describe("offline immutable acceptance", () => {
  it("preserves immutable canonical bytes, amount, and hash", () => {
    const input = setup();
    const acceptance = acceptSelectedOffer(input, "ab".repeat(32));
    expect(acceptance.agreement.payment.amount).toBe("2500000");
    expect(acceptance.agreementHash).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.isFrozen(acceptance)).toBe(true);
    expect(Object.isFrozen(acceptance.agreement)).toBe(true);
    expect(Object.isFrozen(acceptance.agreement.payment)).toBe(true);
    expect(() => Object.assign(acceptance.agreement.payment, { amount: "4000000" })).toThrow();
    expect(JSON.parse(acceptance.canonicalJson).payment.amount).toBe("2500000");
  });

  it("accepts exact terms independent of property order", () => {
    const input = setup();
    const offer = selectOffer(input).selected;
    if (!offer) throw new Error("Eligible offer required");
    const reordered = Object.fromEntries(Object.entries(offer).reverse());
    expect(() => acceptSelectedOffer(input).assertOfferMatches(reordered)).not.toThrow();
  });

  it.each([
    ["price", (offer: Offer) => { offer.payment.amount = "4000000"; }],
    ["recipient", (offer: Offer) => { offer.payment.recipientOwner = "11111111111111111111111111111116"; }],
    ["mint", (offer: Offer) => { offer.payment.mint = "11111111111111111111111111111116"; }],
    ["scope", (offer: Offer) => { offer.productId = "other-product"; }],
    ["version", (offer: Offer) => { offer.offerVersion = 2; }],
    ["provider", (offer: Offer) => { offer.providerId = "provider-b"; }],
    ["deadline", (offer: Offer) => { offer.deliveryDeadline = "2026-12-05T14:04:00Z"; }],
    ["input", (offer: Offer) => { offer.inputHash = "aa".repeat(32); }]
  ] as const)("requires new acceptance for changed %s", (_name, change) => {
    const input = setup();
    const acceptance = acceptSelectedOffer(input);
    const candidate = selectOffer(input).selected;
    if (!candidate) throw new Error("Eligible offer required");
    change(candidate);
    expect(() => acceptance.assertOfferMatches(candidate)).toThrow("new offer, acceptance, and authorization");
    expect(acceptance.agreement.payment.amount).toBe("2500000");
  });

  it("binds nonce to the agreement hash and validates its shape", () => {
    const input = setup();
    expect(acceptSelectedOffer(input, "ab".repeat(32)).agreementHash)
      .not.toBe(acceptSelectedOffer(input, "cd".repeat(32)).agreementHash);
    expect(() => acceptSelectedOffer(input, "bad")).toThrow();
  });

  it("rechecks the policy at acceptance rather than trusting a previous selection", () => {
    const input = setup();
    expect(selectOffer(input).selected).not.toBeNull();
    input.policy = { ...input.policy, revoked: true };
    expect(() => acceptSelectedOffer(input)).toThrow("No eligible offer");
  });
});

describe("runnable terminal agreement demo", () => {
  const demo = fileURLToPath(new URL("../demo-agreements.mjs", import.meta.url));
  it.each([
    ["success", "OFFER_ACCEPTED: 2500000"],
    ["no-offers", "STOPPED: no eligible offers"],
    ["changed-terms", "BLOCKED: injected price change to 4000000"],
    ["wrong-signature", "SELECTED: provider-b"]
  ])("runs the %s scenario without live services", (scenario, expected) => {
    const output = execFileSync(process.execPath, [demo, scenario], { encoding: "utf8" });
    expect(output).toContain(expected);
    expect(output).toContain("Work dispatch and payment remain disabled.");
    expect(output).not.toContain("PAYMENT_FINALIZED");
  });
});
