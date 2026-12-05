import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  COMMERCE_EXTENSION, MAX_ENVELOPE_LIFETIME_MS, MAX_JSON_DEPTH, assertEnvelopeMatchesAgreement,
  MAX_MESSAGE_BYTES, U64_MAX, UnsupportedVersionError, addressSchema, agreementSchema,
  amountSchema, canonicalBytes, commerceJsonSchemas, createAgreementNonce, deliverySchema,
  hashAgreement, parseAgreement, parseEnvelope, parseStrictJson, receiptSchema,
  requestSchema, resultSchema, signEnvelope, transactionSignatureSchema, verifyEnvelope
} from "../src/index.js";
import type { VerificationContext } from "../src/index.js";
import { agreementFixture, offerEnvelopeFixture } from "@aetherx/test-support";

const now = new Date("2026-12-05T13:05:00Z");

function signatureFixture() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const envelope = offerEnvelopeFixture();
  const signed = signEnvelope(envelope, privateKey);
  const context: VerificationContext = {
    expectedSenderId: "provider-a",
    expectedRecipientId: "buyer-1",
    expectedJobId: "job-1",
    expectedOfferVersion: 1,
    publicKey,
    now
  };
  return { signed, context, privateKey };
}

describe("bounded commerce schemas", () => {
  it("accepts exact u64 amount strings including the maximum", () => {
    expect(amountSchema.parse("1")).toBe("1");
    expect(amountSchema.parse(U64_MAX.toString())).toBe(U64_MAX.toString());
  });

  it.each(["0", "-1", "01", "+1", "1.0", "1e6", " 1", "", "18446744073709551616", "9".repeat(100)])(
    "rejects ambiguous or out-of-range amount %s",
    (amount) => expect(amountSchema.safeParse(amount).success).toBe(false)
  );

  it("rejects numeric money, unknown fields, network/program changes and invalid addresses", () => {
    const agreement = agreementFixture();
    expect(agreementSchema.safeParse({ ...agreement, extra: true }).success).toBe(false);
    for (const change of [
      { amount: 2500000 }, { network: "mainnet-beta" }, { tokenProgram: agreement.payment.mint },
      { genesisHash: "unverified" }, { mint: "z".repeat(44) }, { decimals: 1.5 }, { decimals: 10 }
    ]) {
      expect(agreementSchema.safeParse({
        ...agreement, payment: { ...agreement.payment, ...change }
      }).success).toBe(false);
    }
    expect(addressSchema.safeParse("1".repeat(33)).success).toBe(false);
  });

  it("returns explicit unsupported-version errors", () => {
    expect(() => parseEnvelope({ ...offerEnvelopeFixture(), protocolVersion: "2" }))
      .toThrow(UnsupportedVersionError);
    expect(() => parseEnvelope({ ...offerEnvelopeFixture(), extension: "urn:unsupported" }))
      .toThrow(UnsupportedVersionError);
    expect(() => parseAgreement({ ...agreementFixture(), protocolVersion: "2" }))
      .toThrow(UnsupportedVersionError);
    expect(() => parseEnvelope({
      ...offerEnvelopeFixture(), kind: "ACCEPT", senderId: "buyer-1", recipientId: "provider-a",
      payload: { agreement: { ...agreementFixture(), protocolVersion: "2" }, agreementHash: "ab".repeat(32) }
    })).toThrow(UnsupportedVersionError);
  });

  it("enforces identity, job and version binding", () => {
    const envelope = offerEnvelopeFixture();
    expect(() => parseEnvelope({ ...envelope, jobId: "different" })).toThrow();
    expect(() => parseEnvelope({ ...envelope, offerVersion: 2 })).toThrow();
    expect(() => parseEnvelope({ ...envelope, senderId: "impostor" })).toThrow();
    expect(() => parseEnvelope({ ...envelope, recipientId: "other-buyer" })).toThrow();
    expect(() => parseEnvelope({ ...envelope, expiresAt: envelope.issuedAt })).toThrow();
  });

  it("bounds envelope lifetime to the 10-minute maximum", () => {
    const envelope = offerEnvelopeFixture(); // issued 13:00:00, expires 13:10:00
    expect(MAX_ENVELOPE_LIFETIME_MS).toBe(600_000);
    expect(parseEnvelope(envelope).expiresAt).toBe("2026-12-05T13:10:00Z");
    expect(() => parseEnvelope({ ...envelope, expiresAt: "2026-12-05T13:10:01Z" })).toThrow("10-minute");
    expect(() => parseEnvelope({ ...envelope, expiresAt: "2099-01-01T00:00:00Z" })).toThrow("10-minute");
  });

  it("requires ordered deadlines and a strong nonce representation", () => {
    const agreement = agreementFixture();
    expect(agreementSchema.safeParse({
      ...agreement, deliveryDeadline: "2026-12-05T16:00:00Z"
    }).success).toBe(false);
    expect(agreementSchema.safeParse({ ...agreement, agreementNonce: "short" }).success).toBe(false);
    const first = createAgreementNonce();
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(createAgreementNonce()).not.toBe(first);
  });

  it("validates bounded Georgian/English outputs without claiming semantic correctness", () => {
    expect(resultSchema.parse({ productId: "product-1", ka: "პროდუქტი", en: "Product" }).ka)
      .toBe("პროდუქტი");
    for (const ka of ["", " ", "a".repeat(4001), "\ud800", "\udc00"]) {
      expect(resultSchema.safeParse({ productId: "product-1", ka, en: "Product" }).success).toBe(false);
    }
    expect(resultSchema.safeParse({ productId: "product-1", ka: "😀", en: "😀" }).success).toBe(true);
  });

  it("exposes strict JSON Schema for every wire contract", () => {
    expect(Object.keys(commerceJsonSchemas)).toHaveLength(7);
    expect(commerceJsonSchemas.request.additionalProperties).toBe(false);
    expect(commerceJsonSchemas.envelope).toHaveProperty("oneOf");
  });

  it("checks transaction-signature byte length, including leading-zero encodings", () => {
    expect(transactionSignatureSchema.safeParse("1".repeat(64)).success).toBe(true);
    expect(transactionSignatureSchema.safeParse("1".repeat(88)).success).toBe(false);
    expect(transactionSignatureSchema.safeParse("z".repeat(88)).success).toBe(false);
    expect(transactionSignatureSchema.safeParse("2".repeat(88)).success).toBe(true);
  });

  it("validates request, delivery and receipt fixtures", () => {
    const agreement = agreementFixture();
    expect(requestSchema.safeParse({
      jobId: agreement.jobId, buyerId: agreement.buyerId, serviceId: agreement.serviceId,
      productId: agreement.productId, brief: "A non-sensitive product brief.",
      inputHash: agreement.inputHash, outputSchemaVersion: agreement.outputSchemaVersion,
      deliveryDeadline: agreement.deliveryDeadline
    }).success).toBe(true);
    expect(deliverySchema.safeParse({
      jobId: agreement.jobId, providerId: agreement.providerId, offerVersion: 1,
      agreementHash: hashAgreement(agreement).hash, inputHash: agreement.inputHash,
      outputSchemaVersion: agreement.outputSchemaVersion,
      result: { productId: agreement.productId, ka: "პროდუქტი", en: "Product" }
    }).success).toBe(true);
    expect(receiptSchema.safeParse({
      jobId: agreement.jobId, agreementHash: hashAgreement(agreement).hash,
      network: "devnet", signature: "2".repeat(88), payment: agreement.payment,
      slot: "12345", commitment: "finalized", verifiedAt: "2026-12-05T14:30:00Z"
    }).success).toBe(true);
  });
});

describe("canonical agreement hashing", () => {
  it("matches an independent golden canonical JSON/SHA-256 vector", () => {
    expect(canonicalBytes({ b: 2, a: 1 }).toString()).toBe('{"a":1,"b":2}');
    const actual = hashAgreement(agreementFixture());
    expect(actual.bytes.toString()).toContain('"amount":"2500000"');
    // Independently computed with Python json.dumps(sort_keys=True) and hashlib.sha256.
    expect(actual.hash).toBe("9cfbf7eb8df6133a05fb405fc69428cc9383c2331d86a3b731ec22990ee0c6de");
  });

  it("preserves canonical bytes/hash across property order and JSON round-trips", () => {
    const agreement = agreementFixture();
    const reversed = Object.fromEntries(Object.entries(agreement).reverse());
    const actual = hashAgreement(agreement);
    expect(hashAgreement(reversed).bytes.equals(actual.bytes)).toBe(true);
    expect(hashAgreement(JSON.parse(JSON.stringify(agreement))).hash).toBe(actual.hash);
  });

  it.each(["amount", "mint", "recipientTokenAccount"] as const)("binds payment field %s", (field) => {
    const agreement = agreementFixture();
    const changed = field === "amount" ? "2500001" : agreement.payment.payer;
    expect(hashAgreement({
      ...agreement, payment: { ...agreement.payment, [field]: changed }
    }).hash).not.toBe(hashAgreement(agreement).hash);
  });

  it("binds nonce/version and preserves Unicode without normalization", () => {
    const agreement = agreementFixture();
    expect(hashAgreement({ ...agreement, agreementNonce: "12".repeat(32) }).hash)
      .not.toBe(hashAgreement(agreement).hash);
    expect(hashAgreement({ ...agreement, offerVersion: 2 }).hash).not.toBe(hashAgreement(agreement).hash);
    expect(canonicalBytes({ value: "é" }).equals(canonicalBytes({ value: "e\u0301" }))).toBe(false);
    expect(canonicalBytes({ value: "ქართული😀" }).toString()).toBe('{"value":"ქართული😀"}');
    expect(() => canonicalBytes({ value: "\ud800" })).toThrow("surrogates");
    expect(() => canonicalBytes({ value: "x".repeat(MAX_MESSAGE_BYTES) })).toThrow("byte limit");
  });
});

describe("strict raw JSON", () => {
  it.each([
    '{"key":1,"key":2}',
    '{"key":1,"\\u006bey":2}',
    '{"nested":{"x":1,"x":2}}',
    '[{"x":1,"x":2}]'
  ])("rejects duplicate decoded keys: %s", (raw) => {
    expect(() => parseStrictJson(raw)).toThrow("Duplicate JSON property");
  });

  it("accepts escapes, arrays, empty structures and keys repeated in different objects", () => {
    const value = { escaped: 'a\\"b', arrays: [1, {}, [], null, true], nested: { escaped: "ok" } };
    expect(parseStrictJson(JSON.stringify(value))).toEqual(value);
    expect(parseStrictJson(" [] ")).toEqual([]);
  });

  it("rejects malformed, oversized and overdeep data", () => {
    expect(() => parseStrictJson("{")).toThrow();
    expect(() => parseStrictJson(JSON.stringify("ქ".repeat(MAX_MESSAGE_BYTES)))).toThrow("byte limit");
    expect(() => parseStrictJson("[".repeat(34) + "0" + "]".repeat(34))).toThrow("depth limit");
  });

  it("accepts exactly the documented maximum nesting depth", () => {
    const nested = (levels: number, inner: string) => "[".repeat(levels) + inner + "]".repeat(levels);
    expect(MAX_JSON_DEPTH).toBe(32);
    expect(() => parseStrictJson(nested(32, "0"))).not.toThrow();
    expect(() => parseStrictJson(nested(31, '{"a":1}'))).not.toThrow();
    expect(() => parseStrictJson(nested(33, ""))).toThrow("depth limit");
    expect(() => parseStrictJson(nested(32, "{}"))).toThrow("depth limit");
  });
});

describe("Ed25519 commerce envelopes", () => {
  it("verifies an envelope using its pinned sender and expected context", () => {
    const { signed, context } = signatureFixture();
    expect(verifyEnvelope(JSON.stringify(signed), context)).toEqual(signed.envelope);
  });

  it.each(["senderId", "recipientId", "jobId", "offerVersion", "issuedAt", "expiresAt", "nonce"] as const)(
    "rejects tampered %s",
    (field) => {
      const { signed, context } = signatureFixture();
      const value = field === "offerVersion" ? 2
        : field === "nonce" ? "00".repeat(32)
        : field === "issuedAt" ? "2026-12-05T13:01:00Z"
        : field === "expiresAt" ? "2026-12-05T13:09:00Z" : "changed-id";
      expect(() => verifyEnvelope(JSON.stringify({
        ...signed, envelope: { ...signed.envelope, [field]: value }
      }), context)).toThrow();
    }
  );

  it("rejects changed price even with a valid runtime payload", () => {
    const { signed, context } = signatureFixture();
    if (signed.envelope.kind !== "OFFER") throw new Error("Fixture kind mismatch");
    signed.envelope.payload.payment.amount = "2500001";
    expect(() => verifyEnvelope(JSON.stringify(signed), context)).toThrow("Invalid commerce signature");
  });

  it("rejects wrong keys, expired envelopes, invalid clocks and future issue times", () => {
    const { signed, context, privateKey } = signatureFixture();
    const other = generateKeyPairSync("ed25519");
    expect(() => verifyEnvelope(JSON.stringify(signed), { ...context, publicKey: other.publicKey }))
      .toThrow("Invalid commerce signature");
    expect(() => verifyEnvelope(JSON.stringify(signed), {
      ...context, now: new Date(signed.envelope.expiresAt)
    })).toThrow("expired");
    expect(() => verifyEnvelope(JSON.stringify(signed), { ...context, now: new Date(NaN) })).toThrow("clock");
    const future = signEnvelope({
      ...signed.envelope, issuedAt: "2026-12-05T13:06:00Z"
    }, privateKey);
    expect(() => verifyEnvelope(JSON.stringify(future), context)).toThrow("future");
    expect(() => verifyEnvelope(JSON.stringify(signed), { ...context, expectedOfferVersion: 2 })).toThrow();
  });

  it("rejects duplicate keys and noncanonical or wrong-length signatures", () => {
    const { signed, context } = signatureFixture();
    const raw = JSON.stringify(signed);
    expect(() => verifyEnvelope(raw.replace('"message-1"', '"message-1","messageId":"message-1"'), context))
      .toThrow("Duplicate JSON property");
    expect(() => verifyEnvelope(JSON.stringify({ ...signed, signature: signed.signature + "=" }), context)).toThrow();
    expect(() => verifyEnvelope(JSON.stringify({ ...signed, signature: "AA" }), context)).toThrow();
    expect(() => verifyEnvelope(JSON.stringify({ ...signed, unexpected: true }), context)).toThrow();
  });

  it("requires Ed25519 identity keys", () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    expect(() => signEnvelope(offerEnvelopeFixture(), privateKey)).toThrow("Ed25519");
  });

  it("rejects acceptances whose claimed hash differs from accepted bytes", () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const offer = offerEnvelopeFixture();
    const acceptance = {
      ...offer, kind: "ACCEPT", senderId: "buyer-1", recipientId: "provider-a",
      payload: { agreement: agreementFixture(), agreementHash: "00".repeat(32) }
    };
    expect(() => signEnvelope(acceptance, privateKey)).toThrow("agreement hash");
    expect(signEnvelope({
      ...acceptance,
      payload: { ...acceptance.payload, agreementHash: hashAgreement(agreementFixture()).hash }
    }, privateKey).envelope.kind).toBe("ACCEPT");
  });
});

describe("binding envelopes to an accepted agreement", () => {
  const agreement = agreementFixture();
  const hash = hashAgreement(agreement).hash;
  const base = {
    protocolVersion: "1", extension: COMMERCE_EXTENSION, messageId: "m-1", jobId: "job-1", offerVersion: 1,
    issuedAt: "2026-12-05T13:00:00Z", expiresAt: "2026-12-05T13:05:00Z", nonce: "aa".repeat(32)
  } as const;
  const delivery = (overrides: Record<string, unknown> = {}) => parseEnvelope({
    ...base, kind: "DELIVER", senderId: "provider-a", recipientId: "buyer-1",
    payload: {
      jobId: "job-1", providerId: "provider-a", offerVersion: 1, agreementHash: hash,
      inputHash: agreement.inputHash, outputSchemaVersion: "product-content:v1",
      result: { productId: "sample-product", ka: "აღწერა", en: "Description" }
    },
    ...overrides
  });
  const receipt = (senderId: string, recipientId: string, payment = agreement.payment) => parseEnvelope({
    ...base, kind: "RECEIPT", senderId, recipientId,
    payload: {
      jobId: "job-1", agreementHash: hash, network: "devnet", signature: "1".repeat(64), payment,
      slot: "1", commitment: "finalized", verifiedAt: "2026-12-05T13:01:00Z"
    }
  });

  it("accepts messages between the agreement parties in the right direction", () => {
    expect(() => assertEnvelopeMatchesAgreement(delivery(), agreement)).not.toThrow();
    expect(() => assertEnvelopeMatchesAgreement(receipt("buyer-1", "provider-a"), agreement)).not.toThrow();
    expect(() => assertEnvelopeMatchesAgreement(offerEnvelopeFixture(), agreement)).not.toThrow();
  });

  it("rejects outsiders and reversed directions that the schema alone allows", () => {
    expect(() => assertEnvelopeMatchesAgreement(delivery({ recipientId: "someone-else" }), agreement))
      .toThrow("sender or recipient");
    expect(() => assertEnvelopeMatchesAgreement(receipt("random-party", "provider-a"), agreement))
      .toThrow("sender or recipient");
    expect(() => assertEnvelopeMatchesAgreement(receipt("provider-a", "buyer-1"), agreement))
      .toThrow("sender or recipient");
  });

  it("rejects envelopes for another job, version, agreement hash, or payment terms", () => {
    expect(() => assertEnvelopeMatchesAgreement(delivery(), { ...agreement, offerVersion: 2 }))
      .toThrow("offer version");
    expect(() => assertEnvelopeMatchesAgreement(delivery(), { ...agreement, agreementNonce: "12".repeat(32) }))
      .toThrow("agreement hash");
    expect(() => assertEnvelopeMatchesAgreement(
      receipt("buyer-1", "provider-a", { ...agreement.payment, amount: "2500001" }), agreement
    )).toThrow("payment terms");
  });

  it("rejects offers whose terms differ from the accepted agreement", () => {
    const changed = offerEnvelopeFixture();
    if (changed.kind !== "OFFER") throw new Error("Fixture kind mismatch");
    changed.payload.payment.amount = "9999999999";
    expect(() => assertEnvelopeMatchesAgreement(parseEnvelope(changed), agreement)).toThrow("Offer terms differ");
  });

  it("binds requests by content, not by the later offer version", () => {
    const request = (overrides: Record<string, unknown> = {}, offerVersion = 1) => parseEnvelope({
      ...base, offerVersion, kind: "REQUEST", senderId: "buyer-1", recipientId: "provider-a",
      payload: {
        jobId: "job-1", buyerId: "buyer-1", serviceId: "product-content", productId: agreement.productId,
        brief: "Bilingual product description", inputHash: agreement.inputHash,
        outputSchemaVersion: "product-content:v1", deliveryDeadline: agreement.deliveryDeadline, ...overrides
      }
    });
    expect(() => assertEnvelopeMatchesAgreement(request(), agreement)).not.toThrow();
    expect(() => assertEnvelopeMatchesAgreement(request({}, 7), agreement)).not.toThrow();
    expect(() => assertEnvelopeMatchesAgreement(request({ productId: "other-product" }), agreement))
      .toThrow("Request terms differ");
    expect(() => assertEnvelopeMatchesAgreement(request({ deliveryDeadline: "2026-12-05T13:59:00Z" }), agreement))
      .toThrow("Request terms differ");
  });

  it("rejects deliveries for another product", () => {
    const other = delivery();
    if (other.kind !== "DELIVER") throw new Error("Fixture kind mismatch");
    other.payload.result.productId = "other-product";
    expect(() => assertEnvelopeMatchesAgreement(other, agreement)).toThrow("product");
  });
});

describe("receipt bounds", () => {
  it("limits the slot to u64", () => {
    expect(receiptSchema.shape.slot.safeParse(U64_MAX.toString()).success).toBe(true);
    expect(receiptSchema.shape.slot.safeParse((U64_MAX + 1n).toString()).success).toBe(false);
    expect(receiptSchema.shape.slot.safeParse("99999999999999999999").success).toBe(false);
  });
});
