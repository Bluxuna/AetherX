import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AP2_PAYMENT_METHOD, AP2_TEST_CURRENCY, ap2Amount, baseUnitsOf, cartContentsHash, cartMandate,
  checkCartMandate, hashAgreement, intentMandate, paymentMandate, signMandateJwt, verifyMandateJwt
} from "../src/index.js";
import type { CartMandate } from "../src/index.js";
import { agreementFixture } from "@aetherx/test-support";

const provider = generateKeyPairSync("ed25519");
const buyer = generateKeyPairSync("ed25519");

function clone(mandate: CartMandate): CartMandate {
  return structuredClone(mandate);
}

describe("AP2 amount conversion (SC-31)", () => {
  it("converts exact base units to the AP2 value and back", () => {
    expect(ap2Amount("2500000", 6)).toEqual({ currency: AP2_TEST_CURRENCY, value: 2.5 });
    expect(ap2Amount("500000", 6).value).toBe(0.5);
    expect(ap2Amount("1", 6).value).toBe(0.000001);
    expect(ap2Amount("0", 6).value).toBe(0);
    expect(ap2Amount("7", 0).value).toBe(7);
    expect(baseUnitsOf(2.5, 6)).toBe("2500000");
    expect(baseUnitsOf(0.000001, 6)).toBe("1");
    expect(baseUnitsOf(1e-7, 7)).toBe("1");
  });

  it("refuses amounts a float cannot carry exactly, and non-canonical input", () => {
    expect(() => ap2Amount("18446744073709551615", 6)).toThrow(RangeError);
    expect(() => ap2Amount("9007199254740993", 0)).toThrow(RangeError);
    expect(() => ap2Amount("2.5", 6)).toThrow(RangeError);
    expect(() => ap2Amount("0100", 6)).toThrow(RangeError);
    expect(() => ap2Amount("1", 10)).toThrow(RangeError);
    expect(() => baseUnitsOf(0.0000001, 6)).toThrow(RangeError);
    expect(() => baseUnitsOf(1.23, 1)).toThrow(RangeError);
    expect(() => baseUnitsOf(-1, 6)).toThrow(RangeError);
    expect(() => baseUnitsOf(Number.NaN, 6)).toThrow(RangeError);
    expect(() => baseUnitsOf(1e300, 6)).toThrow(RangeError);
  });
});

describe("AP2 mandate JWTs", () => {
  it("verifies only with the signer's key and unchanged bytes", () => {
    const token = signMandateJwt({ a: 1 }, provider.privateKey);
    expect(verifyMandateJwt(token, provider.publicKey)).toEqual({ a: 1 });
    expect(verifyMandateJwt(token, buyer.publicKey)).toBeNull();
    const [header, , signature] = token.split(".");
    const forged = `${header}.${Buffer.from(JSON.stringify({ a: 2 })).toString("base64url")}.${signature}`;
    expect(verifyMandateJwt(forged, provider.publicKey)).toBeNull();
    const noneHeader = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    expect(verifyMandateJwt(`${noneHeader}.${token.split(".")[1]}.${signature}`, provider.publicKey)).toBeNull();
    expect(verifyMandateJwt("a.b", provider.publicKey)).toBeNull();
    expect(verifyMandateJwt("!!.!!.!!", provider.publicKey)).toBeNull();
  });
});

describe("AP2 intent, cart, and payment mandates", () => {
  it("maps the stored policy to an IntentMandate without per-cart confirmation or refunds", () => {
    const intent = intentMandate({
      allowedProviderIds: ["provider-a", "provider-b"], allowedServiceIds: ["product-content"], validUntil: "2026-12-31T00:00:00Z"
    }, "Describe this ceramic mug in Georgian and English");
    expect(intent).toEqual({
      user_cart_confirmation_required: false,
      natural_language_description: "Describe this ceramic mug in Georgian and English",
      merchants: ["provider-a", "provider-b"],
      skus: ["product-content"],
      requires_refundability: false,
      intent_expiry: "2026-12-31T00:00:00Z"
    });
  });

  it("builds a provider-signed CartMandate bound to the agreement hash", () => {
    const agreement = agreementFixture();
    const { hash } = hashAgreement(agreement);
    const cart = cartMandate(agreement, provider.privateKey);
    expect(cart.contents.merchant_name).toBe("provider-a");
    expect(cart.contents.id).toBe("offer-1");
    expect(cart.contents.payment_request.details.id).toBe("job-1");
    expect(cart.contents.payment_request.details.total.amount).toEqual({ currency: "XTS", value: 2.5 });
    expect(cart.contents.payment_request.method_data[0]?.supported_methods).toBe(AP2_PAYMENT_METHOD);
    expect(cart.contents.payment_request.method_data[0]?.data["memo"]).toBe(`aetherx:v1:${hash}`);
    expect(cart.contents.payment_request.method_data[0]?.data["baseUnits"]).toBe("2500000");
    const claims = verifyMandateJwt(cart.merchant_authorization ?? "", provider.publicKey);
    expect(claims).toMatchObject({ iss: "provider-a", sub: "job-1", agreement_hash: hash, cart_hash: cartContentsHash(cart.contents) });
    expect(checkCartMandate(cart, agreement, provider.publicKey)).toEqual({ valid: true });
  });

  it("refuses a cart with a wrong key, a changed cart, or another agreement", () => {
    const agreement = agreementFixture();
    const cart = cartMandate(agreement, provider.privateKey);
    expect(checkCartMandate(cart, agreement, buyer.publicKey)).toEqual({ valid: false, reason: "bad-signature" });
    expect(checkCartMandate({ ...cart, merchant_authorization: null }, agreement, provider.publicKey)).toEqual({ valid: false, reason: "unsigned" });

    const pricier = clone(cart);
    pricier.contents.payment_request.details.total.amount.value = 3;
    expect(checkCartMandate(pricier, agreement, provider.publicKey)).toEqual({ valid: false, reason: "cart-changed" });
    const redirected = clone(cart);
    redirected.contents.payment_request.method_data[0]!.data["recipientTokenAccount"] = "11111111111111111111111111111116";
    expect(checkCartMandate(redirected, agreement, provider.publicKey)).toEqual({ valid: false, reason: "cart-changed" });

    const other = { ...agreementFixture(), payment: { ...agreementFixture().payment, amount: "2600000" } };
    expect(checkCartMandate(cart, other, provider.publicKey)).toEqual({ valid: false, reason: "other-agreement" });
  });

  it("refuses a validly re-signed cart whose contents disagree with the agreement", () => {
    const agreement = agreementFixture();
    const { hash } = hashAgreement(agreement);
    const resign = (mutate: (cart: CartMandate) => void): CartMandate => {
      const cart = clone(cartMandate(agreement, provider.privateKey));
      mutate(cart);
      cart.merchant_authorization = signMandateJwt({
        iss: "provider-a", sub: "job-1", cart_hash: cartContentsHash(cart.contents), agreement_hash: hash
      }, provider.privateKey);
      return cart;
    };
    const check = (cart: CartMandate) => checkCartMandate(cart, agreement, provider.publicKey);
    expect(check(resign(() => undefined))).toEqual({ valid: true });
    expect(check(resign((c) => { c.contents.payment_request.details.total.amount.value = 3; }))).toEqual({ valid: false, reason: "amount" });
    expect(check(resign((c) => { c.contents.payment_request.details.total.amount.currency = "USD"; }))).toEqual({ valid: false, reason: "amount" });
    expect(check(resign((c) => { c.contents.payment_request.method_data[0]!.data["baseUnits"] = "3000000"; }))).toEqual({ valid: false, reason: "amount" });
    expect(check(resign((c) => { c.contents.payment_request.method_data[0]!.data["mint"] = "11111111111111111111111111111116"; }))).toEqual({ valid: false, reason: "asset-or-recipient" });
    expect(check(resign((c) => { c.contents.payment_request.method_data[0]!.data["recipientOwner"] = "11111111111111111111111111111116"; }))).toEqual({ valid: false, reason: "asset-or-recipient" });
    expect(check(resign((c) => { c.contents.payment_request.method_data[0]!.data["memo"] = "aetherx:v1:" + "0".repeat(64); }))).toEqual({ valid: false, reason: "asset-or-recipient" });
    expect(check(resign((c) => { c.contents.merchant_name = "provider-b"; }))).toEqual({ valid: false, reason: "other-cart" });
    expect(check(resign((c) => { c.contents.cart_expiry = "2026-12-31T00:00:00Z"; }))).toEqual({ valid: false, reason: "other-cart" });
    expect(check(resign((c) => { c.contents.payment_request.method_data[0]!.supported_methods = "basic-card"; }))).toEqual({ valid: false, reason: "other-cart" });
    expect(check(resign((c) => { c.contents.payment_request.method_data.push({ supported_methods: AP2_PAYMENT_METHOD, data: {} }); }))).toEqual({ valid: false, reason: "other-cart" });
  });

  it("builds a buyer-authorized PaymentMandate from the finalized Devnet payment", () => {
    const cart = cartMandate(agreementFixture(), provider.privateKey);
    const signature = "54DLUMfeo7YsSNVp3HJMy6Wd19APoJobd8aBwtetmKejXHAuDYR9SP1TxSbw6mSmsbecrqzZPSnVQVhF2MRtKQnW";
    const mandate = paymentMandate(cart, { intentId: "i-1", signature, slot: 530035837, finalizedAt: "2026-12-06T07:59:12Z" }, buyer.privateKey);
    expect(mandate.payment_mandate_contents).toMatchObject({
      payment_mandate_id: "intent-i-1",
      payment_details_id: "job-1",
      merchant_agent: "provider-a",
      timestamp: "2026-12-06T07:59:12Z",
      payment_details_total: { amount: { currency: "XTS", value: 2.5 } },
      payment_response: { request_id: "job-1", method_name: AP2_PAYMENT_METHOD, details: { signature, slot: "530035837", commitment: "finalized" } }
    });
    const claims = verifyMandateJwt(mandate.user_authorization ?? "", buyer.publicKey);
    expect(claims?.["cart_hash"]).toBe(cartContentsHash(cart.contents));
    expect(verifyMandateJwt(mandate.user_authorization ?? "", provider.publicKey)).toBeNull();
  });
});
