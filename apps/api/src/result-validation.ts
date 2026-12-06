import { createHash } from "node:crypto";
import { canonicalBytes, deliverySchema, hashAgreement, resultSchema } from "@aetherx/protocol";
import type { Agreement, CommerceEnvelope } from "@aetherx/protocol";

/**
 * S4-06: checks a provider's verified DELIVER envelope against the accepted
 * agreement before the job may become payable. The caller has already
 * verified the signature with the pinned provider key (`verifyEnvelope`).
 * Structural checks only: a field named `ka` containing Georgian script is
 * not proof of a correct translation (architecture §8, output validation).
 */
export type DeliveryValidation =
  | { accepted: true; result: { productId: string; ka: string; en: string }; digest: string }
  | { accepted: false; reason: DeliveryRejection; result?: Record<string, unknown>; digest: string };

export const DELIVERY_REJECTIONS = [
  "not-a-delivery", "wrong-provider", "wrong-job", "wrong-offer-version", "wrong-agreement", "wrong-input",
  "wrong-schema-version", "invalid-result", "wrong-product", "missing-georgian-script", "missing-english-text",
  "georgian-field-not-georgian", "english-field-has-georgian"
] as const;
export type DeliveryRejection = typeof DELIVERY_REJECTIONS[number];

const GEORGIAN = /\p{Script=Georgian}/gu;
const LATIN = /[A-Za-z]/g;

function count(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

/** The SHA-256 of the canonical envelope bytes the signature covers (as in `aetherx.messages`). */
export function envelopeDigest(envelope: CommerceEnvelope): string {
  return createHash("sha256").update(canonicalBytes(envelope)).digest("hex");
}

/** The language checks of `validateDelivery`, also used by the S4-10 evaluation. */
export function checkBilingualText(result: { ka: string; en: string }): DeliveryRejection | null {
  const kaGeorgian = count(result.ka, GEORGIAN);
  if (kaGeorgian === 0) return "missing-georgian-script";
  // Mostly Georgian letters in `ka`; product names and units may stay Latin.
  if (kaGeorgian < count(result.ka, LATIN)) return "georgian-field-not-georgian";
  if (count(result.en, LATIN) === 0) return "missing-english-text";
  if (count(result.en, GEORGIAN) > 0) return "english-field-has-georgian";
  return null;
}

export function validateDelivery(envelope: CommerceEnvelope, agreement: Agreement): DeliveryValidation {
  const digest = envelopeDigest(envelope);
  const reject = (reason: DeliveryRejection, result?: unknown): DeliveryValidation => (
    result !== null && typeof result === "object" && !Array.isArray(result)
      ? { accepted: false, reason, result: result as Record<string, unknown>, digest }
      : { accepted: false, reason, digest });
  if (envelope.kind !== "DELIVER") return reject("not-a-delivery");
  const raw = envelope.payload as Record<string, unknown>;
  const delivery = deliverySchema.safeParse(raw);
  if (!delivery.success) return reject("invalid-result", raw["result"]);
  const payload = delivery.data;
  if (envelope.senderId !== agreement.providerId || payload.providerId !== agreement.providerId) return reject("wrong-provider", payload.result);
  if (payload.jobId !== agreement.jobId || envelope.jobId !== agreement.jobId) return reject("wrong-job", payload.result);
  if (payload.offerVersion !== agreement.offerVersion) return reject("wrong-offer-version", payload.result);
  if (payload.agreementHash !== hashAgreement(agreement).hash) return reject("wrong-agreement", payload.result);
  if (payload.inputHash !== agreement.inputHash) return reject("wrong-input", payload.result);
  if (payload.outputSchemaVersion !== agreement.outputSchemaVersion) return reject("wrong-schema-version", payload.result);
  const result = resultSchema.safeParse(payload.result);
  if (!result.success) return reject("invalid-result", payload.result);
  if (result.data.productId !== agreement.productId) return reject("wrong-product", result.data);
  const language = checkBilingualText(result.data);
  if (language) return reject(language, result.data);
  return { accepted: true, result: result.data, digest };
}
