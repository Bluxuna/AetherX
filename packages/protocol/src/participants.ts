import { canonicalBytes, hashAgreement } from "./canonical.js";
import type { CommerceEnvelope } from "./schemas.js";

/**
 * Direction of each message kind between the two agreement parties.
 * The buyer's coordinator sends requests, acceptances, and verified payment
 * receipts; the provider sends offers and deliveries.
 */
const FROM_BUYER = new Set<CommerceEnvelope["kind"]>(["REQUEST", "ACCEPT", "RECEIPT"]);

/** Request fields that the accepted agreement repeats verbatim. */
const REQUEST_FIELDS = [
  "jobId", "buyerId", "serviceId", "productId", "inputHash", "outputSchemaVersion", "deliveryDeadline"
] as const;

/**
 * Binds a verified envelope to an accepted agreement. Some payloads (REQUEST,
 * DELIVER, RECEIPT) do not name both parties, so the schema alone cannot check
 * the counterparty; call this after `verifyEnvelope` for any message that
 * belongs to an accepted agreement. Throws when the envelope does not belong
 * to that agreement, travels in the wrong direction, or carries other terms.
 */
export function assertEnvelopeMatchesAgreement(envelope: CommerceEnvelope, agreementInput: unknown): void {
  const { agreement, hash } = hashAgreement(agreementInput);
  // A request is sent before any offer exists, so its envelope version is not
  // tied to the accepted offer version; its content is compared below instead.
  if (envelope.jobId !== agreement.jobId ||
    (envelope.kind !== "REQUEST" && envelope.offerVersion !== agreement.offerVersion)) {
    throw new Error("Envelope job or offer version differs from the accepted agreement");
  }
  const buyerSends = FROM_BUYER.has(envelope.kind);
  const expectedSender = buyerSends ? agreement.buyerId : agreement.providerId;
  const expectedRecipient = buyerSends ? agreement.providerId : agreement.buyerId;
  if (envelope.senderId !== expectedSender || envelope.recipientId !== expectedRecipient) {
    throw new Error("Envelope sender or recipient differs from the accepted agreement");
  }
  switch (envelope.kind) {
    case "REQUEST":
      if (REQUEST_FIELDS.some((field) => envelope.payload[field] !== agreement[field])) {
        throw new Error("Request terms differ from the accepted agreement");
      }
      return;
    case "OFFER": {
      const { protocolVersion: _version, agreementNonce: _nonce, ...acceptedOffer } = agreement;
      void _version;
      void _nonce;
      if (!canonicalBytes(envelope.payload).equals(canonicalBytes(acceptedOffer))) {
        throw new Error("Offer terms differ from the accepted agreement");
      }
      return;
    }
    case "ACCEPT":
      if (envelope.payload.agreementHash !== hash) throw new Error("Envelope agreement hash differs");
      return;
    case "DELIVER":
      if (envelope.payload.agreementHash !== hash) throw new Error("Envelope agreement hash differs");
      if (envelope.payload.inputHash !== agreement.inputHash ||
        envelope.payload.outputSchemaVersion !== agreement.outputSchemaVersion ||
        envelope.payload.result.productId !== agreement.productId) {
        throw new Error("Delivery differs from the accepted agreement's input, schema, or product");
      }
      return;
    case "RECEIPT":
      if (envelope.payload.agreementHash !== hash) throw new Error("Envelope agreement hash differs");
      if (!canonicalBytes(envelope.payload.payment).equals(canonicalBytes(agreement.payment))) {
        throw new Error("Receipt payment terms differ from the accepted agreement");
      }
      return;
  }
}
