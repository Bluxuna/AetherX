/** S4-06: delivery checks before a job can become payable; offline. */
import { hashAgreement } from "@aetherx/protocol";
import type { CommerceEnvelope } from "@aetherx/protocol";
import { agreementFixture } from "@aetherx/test-support";
import { describe, expect, it } from "vitest";
import { DELIVERY_REJECTIONS, envelopeDigest, validateDelivery } from "../src/result-validation.js";

const agreement = agreementFixture();
const RESULT = { productId: "sample-product", ka: "ხელნაკეთი ფინჯანი, 300 მლ.", en: "A handmade mug, 300 ml." };

function delivery(payload: Record<string, unknown> = {}, envelope: Record<string, unknown> = {}): CommerceEnvelope {
  return {
    protocolVersion: "1", extension: "urn:aetherx:commerce:v1", messageId: "m-1", senderId: "provider-a", recipientId: "buyer-1",
    jobId: "job-1", offerVersion: 1, issuedAt: "2026-12-05T13:00:00Z", expiresAt: "2026-12-05T13:02:00Z", nonce: "ef".repeat(32),
    kind: "DELIVER",
    payload: {
      jobId: "job-1", providerId: "provider-a", offerVersion: 1, agreementHash: hashAgreement(agreement).hash,
      inputHash: agreement.inputHash, outputSchemaVersion: "product-content:v1", result: RESULT, ...payload
    },
    ...envelope
  } as CommerceEnvelope;
}

describe("S4-06 delivery validation", () => {
  it("accepts a delivery bound to the accepted agreement, with its digest", () => {
    const envelope = delivery();
    expect(validateDelivery(envelope, agreement)).toEqual({ accepted: true, result: RESULT, digest: envelopeDigest(envelope) });
  });

  it("allows Latin product names and units inside mostly Georgian text", () => {
    const result = { ...RESULT, ka: "ხელნაკეთი კერამიკული ფინჯანი AetherX, 300 ml, ლურჯი ჭიქურით." };
    expect(validateDelivery(delivery({ result }), agreement)).toMatchObject({ accepted: true });
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["not-a-delivery", {}, { kind: "OFFER" }],
    ["wrong-provider", {}, { senderId: "provider-b" }],
    ["wrong-provider", { providerId: "provider-b" }, {}],
    ["wrong-job", { jobId: "job-2" }, {}],
    ["wrong-job", {}, { jobId: "job-2" }],
    ["wrong-offer-version", { offerVersion: 2 }, {}],
    ["wrong-agreement", { agreementHash: "0".repeat(64) }, {}],
    ["wrong-input", { inputHash: "1".repeat(64) }, {}],
    ["invalid-result", { outputSchemaVersion: "product-content:v2" }, {}],
    ["invalid-result", { result: { productId: "sample-product", ka: "ფინჯანი" } }, {}],
    ["invalid-result", { result: { ...RESULT, extra: "field" } }, {}],
    ["invalid-result", { result: { ...RESULT, en: "   " } }, {}],
    ["wrong-product", { result: { ...RESULT, productId: "other-product" } }, {}],
    ["missing-georgian-script", { result: { ...RESULT, ka: "A mug in English only." } }, {}],
    ["georgian-field-not-georgian", { result: { ...RESULT, ka: "ფინჯანი: this field is mostly English text instead." } }, {}],
    ["missing-english-text", { result: { ...RESULT, en: "300 მლ" } }, {}],
    ["english-field-has-georgian", { result: { ...RESULT, en: "A mug (ფინჯანი)." } }, {}]
  ])("rejects %s", (reason, payload, envelope) => {
    const outcome = validateDelivery(delivery(payload, envelope), agreement);
    expect(outcome).toMatchObject({ accepted: false, reason });
    expect(DELIVERY_REJECTIONS).toContain(reason);
  });

  it("keeps the rejected result only when it is an object, for the record", () => {
    expect(validateDelivery(delivery({ result: "text" }), agreement)).not.toHaveProperty("result");
    expect(validateDelivery(delivery({ result: { ...RESULT, ka: "English" } }), agreement)).toMatchObject({ result: { ka: "English" } });
  });
});
