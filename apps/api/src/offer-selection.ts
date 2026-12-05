import { createPublicKey } from "node:crypto";
import {
  amountSchema, paymentTermsSchema, requestSchema, U64_MAX, verifyEnvelope
} from "@aetherx/protocol";
import type { Offer, ProviderRegistry } from "@aetherx/protocol";

/**
 * Trusted offline policy snapshot, not durable user authorization or a budget
 * reservation. Real execution must derive these values from locked S2 records.
 */
export interface FixtureSelectionPolicy {
  buyerId: string;
  allowedProviderIds: readonly string[];
  allowedServiceIds: readonly "product-content"[];
  allowedDestinations: readonly { recipientOwner: string; recipientTokenAccount: string }[];
  payment: Pick<Offer["payment"], "network" | "genesisHash" | "tokenProgram" | "mint" | "decimals" | "payer" | "sourceTokenAccount">;
  totalBudget: string;
  perJobCap: string;
  availableBudget: string;
  validUntil: string;
  revoked: boolean;
}

export interface OfferResponse {
  providerId: string;
  expectedOfferVersion: number;
  raw: string;
}

export interface SelectionInput {
  request: unknown;
  policy: FixtureSelectionPolicy;
  registry: ProviderRegistry;
  responses: readonly OfferResponse[];
  now: Date;
}

export type RejectionReason =
  | "INVALID_AUTHENTICATION"
  | "PROVIDER_TERMS_MISMATCH"
  | "REQUEST_MISMATCH"
  | "PAYMENT_MISMATCH"
  | "DEADLINE_MISMATCH"
  | "POLICY_BLOCKED"
  | "OVER_BUDGET";

export interface SelectionResult {
  selected: Offer | null;
  eligible: readonly Offer[];
  rejected: readonly { providerId: string; reason: RejectionReason }[];
}

function validatePolicy(policy: FixtureSelectionPolicy): void {
  requestSchema.shape.buyerId.parse(policy.buyerId);
  for (const id of policy.allowedProviderIds) requestSchema.shape.buyerId.parse(id);
  for (const service of policy.allowedServiceIds) requestSchema.shape.serviceId.parse(service);
  for (const destination of policy.allowedDestinations) {
    paymentTermsSchema.pick({ recipientOwner: true, recipientTokenAccount: true }).parse(destination);
  }
  paymentTermsSchema.pick({
    network: true, genesisHash: true, tokenProgram: true, mint: true,
    decimals: true, payer: true, sourceTokenAccount: true
  }).parse(policy.payment);
  amountSchema.parse(policy.totalBudget);
  amountSchema.parse(policy.perJobCap);
  if (BigInt(policy.perJobCap) > BigInt(policy.totalBudget)) {
    throw new Error("Per-job cap cannot exceed the total budget");
  }
  if (typeof policy.availableBudget !== "string" ||
    !/^(0|[1-9][0-9]{0,19})$/.test(policy.availableBudget) ||
    BigInt(policy.availableBudget) > U64_MAX ||
    BigInt(policy.availableBudget) > BigInt(policy.totalBudget)) {
    throw new Error("Invalid available fixture budget");
  }
  paymentTermsSchema.shape.paymentExpiry.parse(policy.validUntil);
  if (typeof policy.revoked !== "boolean") throw new Error("Fixture policy requires explicit revocation state");
}

/** Pure bounded selection over authenticated responses; performs no I/O. */
export function selectOffer(input: SelectionInput): SelectionResult {
  const request = requestSchema.parse(input.request);
  validatePolicy(input.policy);
  const now = input.now.getTime();
  if (!Number.isFinite(now)) throw new Error("Selection requires a valid clock");
  if (input.responses.length > 2) throw new Error("Selection supports at most two configured providers");
  const ids = new Set<string>();
  for (const response of input.responses) {
    if (ids.has(response.providerId)) throw new Error("Duplicate provider response");
    ids.add(response.providerId);
    if (!Number.isSafeInteger(response.expectedOfferVersion) || response.expectedOfferVersion < 1) {
      throw new Error("Expected offer version must be a positive integer");
    }
  }

  const eligible: Offer[] = [];
  const rejected: { providerId: string; reason: RejectionReason }[] = [];
  const { policy } = input;
  for (const response of input.responses) {
    let offer: Offer;
    try {
      const pinned = input.registry.get(response.providerId);
      const envelope = verifyEnvelope(response.raw, {
        expectedSenderId: response.providerId,
        expectedRecipientId: request.buyerId,
        expectedJobId: request.jobId,
        expectedOfferVersion: response.expectedOfferVersion,
        publicKey: createPublicKey(pinned.publicKeyPem),
        now: input.now
      });
      if (envelope.kind !== "OFFER") throw new Error("Expected an offer envelope");
      offer = envelope.payload;
    } catch {
      rejected.push({ providerId: response.providerId, reason: "INVALID_AUTHENTICATION" });
      continue;
    }
    try {
      offer = input.registry.validateOffer(response.providerId, offer);
    } catch {
      rejected.push({ providerId: response.providerId, reason: "PROVIDER_TERMS_MISMATCH" });
      continue;
    }

    let reason: RejectionReason | null = null;
    if (offer.jobId !== request.jobId || offer.buyerId !== request.buyerId ||
      offer.serviceId !== request.serviceId || offer.productId !== request.productId ||
      offer.inputHash !== request.inputHash || offer.outputSchemaVersion !== request.outputSchemaVersion) {
      reason = "REQUEST_MISMATCH";
    } else if (Object.entries(policy.payment).some(
      ([field, value]) => offer.payment[field as keyof Offer["payment"]] !== value
    )) {
      reason = "PAYMENT_MISMATCH";
    } else if (offer.deliveryDeadline !== request.deliveryDeadline ||
      Date.parse(offer.deliveryDeadline) <= now || Date.parse(offer.payment.paymentExpiry) <= now ||
      Date.parse(offer.payment.paymentExpiry) > Date.parse(policy.validUntil)) {
      reason = "DEADLINE_MISMATCH";
    } else if (policy.buyerId !== request.buyerId || policy.revoked || Date.parse(policy.validUntil) <= now ||
      !policy.allowedProviderIds.includes(offer.providerId) ||
      !policy.allowedServiceIds.includes(offer.serviceId) ||
      !policy.allowedDestinations.some((destination) =>
        destination.recipientOwner === offer.payment.recipientOwner &&
        destination.recipientTokenAccount === offer.payment.recipientTokenAccount)) {
      reason = "POLICY_BLOCKED";
    } else if (BigInt(offer.payment.amount) > BigInt(policy.perJobCap) ||
      BigInt(offer.payment.amount) > BigInt(policy.availableBudget) ||
      BigInt(offer.payment.amount) > BigInt(policy.totalBudget)) {
      reason = "OVER_BUDGET";
    }
    if (reason) rejected.push({ providerId: response.providerId, reason });
    else eligible.push(offer);
  }
  eligible.sort((a, b) => {
    const amountA = BigInt(a.payment.amount);
    const amountB = BigInt(b.payment.amount);
    if (amountA !== amountB) return amountA < amountB ? -1 : 1;
    return a.providerId < b.providerId ? -1 : a.providerId > b.providerId ? 1 : 0;
  });
  return { selected: eligible[0] ?? null, eligible, rejected };
}
