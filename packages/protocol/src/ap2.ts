/**
 * AP2 (Agent Payments Protocol) mandate simulation, SC-31.
 *
 * Field names follow Google's AP2 Python models (Apache-2.0,
 * `code/sdk/python/ap2/models/mandate.py` and `payment_request.py` on `main`,
 * read 2026-12-06). AetherX does not speak AP2 on the wire: these are AP2-shaped
 * views of its own records (policy → IntentMandate, accepted agreement →
 * CartMandate, verified Devnet payment → PaymentMandate), signed with the
 * agents' existing Ed25519 identity keys as compact JWTs (EdDSA), so another
 * AP2-aware component could read and check them.
 *
 * Money: AP2's `PaymentCurrencyAmount.value` is a float. AetherX keeps exact
 * base-unit strings; the float is derived only for display, and conversion is
 * refused unless it round-trips exactly. The currency is ISO 4217 `XTS`
 * ("reserved for testing"): these are Devnet test tokens, not money. The
 * authoritative binding remains the agreement hash and base units.
 */
import { createHash, sign, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { canonicalBytes, hashAgreement } from "./canonical.js";
import type { Agreement } from "./schemas.js";

export const INTENT_MANDATE_DATA_KEY = "ap2.mandates.IntentMandate";
export const CART_MANDATE_DATA_KEY = "ap2.mandates.CartMandate";
export const PAYMENT_MANDATE_DATA_KEY = "ap2.mandates.PaymentMandate";
export const AP2_TEST_CURRENCY = "XTS";
export const AP2_PAYMENT_METHOD = "urn:aetherx:solana-devnet-spl-transfer:v1";

export interface PaymentCurrencyAmount { currency: string; value: number }
export interface PaymentItem { label: string; amount: PaymentCurrencyAmount; pending?: boolean | null; refund_period: number }
export interface PaymentMethodData { supported_methods: string; data: Record<string, unknown> }
export interface PaymentDetailsInit { id: string; display_items: PaymentItem[]; total: PaymentItem }
export interface PaymentRequest { method_data: PaymentMethodData[]; details: PaymentDetailsInit }
export interface PaymentResponse { request_id: string; method_name: string; details: Record<string, unknown> | null }

export interface IntentMandate {
  user_cart_confirmation_required: boolean;
  natural_language_description: string;
  merchants: string[] | null;
  skus: string[] | null;
  requires_refundability: boolean | null;
  intent_expiry: string;
}
export interface CartContents {
  id: string;
  user_cart_confirmation_required: boolean;
  payment_request: PaymentRequest;
  cart_expiry: string;
  merchant_name: string;
}
export interface CartMandate { contents: CartContents; merchant_authorization: string | null }
export interface PaymentMandateContents {
  payment_mandate_id: string;
  payment_details_id: string;
  payment_details_total: PaymentItem;
  payment_response: PaymentResponse;
  merchant_agent: string;
  timestamp: string;
}
export interface PaymentMandate { payment_mandate_contents: PaymentMandateContents; user_authorization: string | null }

/** The user's stored spending policy, as far as AP2's IntentMandate can express it. */
export interface PolicyView {
  allowedProviderIds: readonly string[];
  allowedServiceIds: readonly string[];
  validUntil: string;
}

/** Exact base units → AP2 float, refused unless the float converts back to the same base units. */
export function ap2Amount(baseUnits: string, decimals: number): PaymentCurrencyAmount {
  if (!/^(0|[1-9][0-9]*)$/.test(baseUnits) || !Number.isInteger(decimals) || decimals < 0 || decimals > 9) {
    throw new RangeError("amount must be a canonical base-unit string with 0..9 decimals");
  }
  const units = BigInt(baseUnits);
  const scale = 10n ** BigInt(decimals);
  const fraction = (units % scale).toString().padStart(decimals, "0");
  const text = decimals === 0 ? units.toString() : `${units / scale}.${fraction}`;
  const value = Number(text);
  if (baseUnitsOf(value, decimals) !== baseUnits) throw new RangeError("amount cannot be represented exactly as an AP2 value");
  return { currency: AP2_TEST_CURRENCY, value };
}

/** AP2 float → exact base units (via its shortest decimal form, never multiplication). */
export function baseUnitsOf(value: number, decimals: number): string {
  if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) throw new RangeError("invalid AP2 amount");
  let text = value.toString();
  if (text.includes("e")) {
    text = value.toFixed(decimals);
    if (Number(text) !== value) throw new RangeError("AP2 amount has more decimals than the asset");
  }
  const [whole = "0", fraction = ""] = text.split(".");
  if (fraction.length > decimals) throw new RangeError("AP2 amount has more decimals than the asset");
  return BigInt(whole + fraction.padEnd(decimals, "0")).toString();
}

const base64url = (data: Buffer | string): string => Buffer.from(data).toString("base64url");
const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** A compact EdDSA JWT over `claims`, signed with an agent identity key. */
export function signMandateJwt(claims: Record<string, unknown>, privateKey: KeyObject): string {
  const signingInput = `${base64url(JSON.stringify({ alg: "EdDSA", typ: "JWT" }))}.${base64url(JSON.stringify(claims))}`;
  return `${signingInput}.${base64url(sign(null, Buffer.from(signingInput), privateKey))}`;
}

/** Verifies an EdDSA JWT; returns its claims or null. */
export function verifyMandateJwt(token: string, publicKey: KeyObject): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts as [string, string, string];
  try {
    if (JSON.parse(Buffer.from(header, "base64url").toString("utf8")).alg !== "EdDSA") return null;
    if (!verify(null, Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, "base64url"))) return null;
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return claims !== null && typeof claims === "object" && !Array.isArray(claims) ? claims as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** The SHA-256 of the canonical (RFC 8785) cart contents: what the merchant signs. */
export function cartContentsHash(contents: CartContents): string {
  return sha256(canonicalBytes(contents as unknown as Record<string, unknown>));
}

/**
 * Policy → IntentMandate. The policy pre-authorizes purchases within its
 * limits, so no per-cart confirmation is required; AetherX offers no refunds.
 */
export function intentMandate(policy: PolicyView, goal: string): IntentMandate {
  return {
    user_cart_confirmation_required: false,
    natural_language_description: goal,
    merchants: [...policy.allowedProviderIds],
    skus: [...policy.allowedServiceIds],
    requires_refundability: false,
    intent_expiry: policy.validUntil
  };
}

/** Accepted agreement → CartMandate, signed by the provider (the merchant) over the cart and the agreement hash. */
export function cartMandate(agreementInput: Agreement, providerPrivateKey: KeyObject): CartMandate {
  const { agreement, hash } = hashAgreement(agreementInput);
  const contents = cartContents(agreement);
  const merchant_authorization = signMandateJwt({
    iss: agreement.providerId, sub: agreement.jobId, cart_hash: cartContentsHash(contents), agreement_hash: hash
  }, providerPrivateKey);
  return { contents, merchant_authorization };
}

/** The AP2 cart contents for an accepted agreement (unsigned; only the provider can add `merchant_authorization`). */
export function cartContents(agreementInput: Agreement): CartContents {
  const { agreement, hash } = hashAgreement(agreementInput);
  const total: PaymentItem = {
    label: `${agreement.serviceId}: ${agreement.productId}`,
    amount: ap2Amount(agreement.payment.amount, agreement.payment.decimals),
    refund_period: 0
  };
  return {
    id: agreement.offerId,
    user_cart_confirmation_required: false,
    payment_request: {
      method_data: [{
        supported_methods: AP2_PAYMENT_METHOD,
        data: {
          network: agreement.payment.network, genesisHash: agreement.payment.genesisHash, tokenProgram: agreement.payment.tokenProgram,
          mint: agreement.payment.mint, decimals: agreement.payment.decimals, baseUnits: agreement.payment.amount,
          recipientOwner: agreement.payment.recipientOwner, recipientTokenAccount: agreement.payment.recipientTokenAccount,
          memo: `aetherx:v1:${hash}`
        }
      }],
      details: { id: agreement.jobId, display_items: [total], total }
    },
    cart_expiry: agreement.payment.paymentExpiry,
    merchant_name: agreement.providerId
  };
}

export type CartCheck = { valid: true } | { valid: false; reason: string };

/**
 * Checks a CartMandate against the accepted agreement and the provider's pinned
 * key: signature, cart hash, agreement hash, merchant, expiry, and the exact
 * amount, asset, and recipient. Any change to the cart fails.
 */
export function checkCartMandate(mandate: CartMandate, agreementInput: Agreement, providerPublicKey: KeyObject): CartCheck {
  const { agreement, hash } = hashAgreement(agreementInput);
  if (!mandate.merchant_authorization) return { valid: false, reason: "unsigned" };
  const claims = verifyMandateJwt(mandate.merchant_authorization, providerPublicKey);
  if (!claims) return { valid: false, reason: "bad-signature" };
  if (claims["cart_hash"] !== cartContentsHash(mandate.contents)) return { valid: false, reason: "cart-changed" };
  if (claims["agreement_hash"] !== hash || claims["iss"] !== agreement.providerId) return { valid: false, reason: "other-agreement" };
  const { contents } = mandate;
  const method = contents.payment_request.method_data[0];
  const data = method?.data ?? {};
  if (contents.merchant_name !== agreement.providerId || contents.payment_request.details.id !== agreement.jobId ||
    contents.cart_expiry !== agreement.payment.paymentExpiry || contents.payment_request.method_data.length !== 1 ||
    method?.supported_methods !== AP2_PAYMENT_METHOD) return { valid: false, reason: "other-cart" };
  if (data["baseUnits"] !== agreement.payment.amount || contents.payment_request.details.total.amount.currency !== AP2_TEST_CURRENCY ||
    baseUnitsOf(contents.payment_request.details.total.amount.value, agreement.payment.decimals) !== agreement.payment.amount) {
    return { valid: false, reason: "amount" };
  }
  if (data["mint"] !== agreement.payment.mint || data["recipientTokenAccount"] !== agreement.payment.recipientTokenAccount ||
    data["recipientOwner"] !== agreement.payment.recipientOwner || data["memo"] !== `aetherx:v1:${hash}`) {
    return { valid: false, reason: "asset-or-recipient" };
  }
  return { valid: true };
}

/** A verified Devnet payment → PaymentMandate, authorized by the buyer's key over the cart and the transaction. */
export function paymentMandate(
  cart: CartMandate,
  payment: { intentId: string; signature: string; slot: number | string; finalizedAt: string },
  buyerPrivateKey: KeyObject
): PaymentMandate {
  const contents: PaymentMandateContents = {
    payment_mandate_id: `intent-${payment.intentId}`,
    payment_details_id: cart.contents.payment_request.details.id,
    payment_details_total: cart.contents.payment_request.details.total,
    payment_response: {
      request_id: cart.contents.payment_request.details.id,
      method_name: AP2_PAYMENT_METHOD,
      details: { signature: payment.signature, slot: String(payment.slot), commitment: "finalized", explorer: `https://explorer.solana.com/tx/${payment.signature}?cluster=devnet` }
    },
    merchant_agent: cart.contents.merchant_name,
    timestamp: payment.finalizedAt
  };
  const user_authorization = signMandateJwt({
    cart_hash: cartContentsHash(cart.contents),
    payment_hash: sha256(canonicalBytes(contents as unknown as Record<string, unknown>))
  }, buyerPrivateKey);
  return { payment_mandate_contents: contents, user_authorization };
}
