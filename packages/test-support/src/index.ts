import { COMMERCE_EXTENSION, DEVNET_GENESIS_HASH, PROTOCOL_VERSION, TOKEN_PROGRAM } from "@aetherx/protocol";
import type { Agreement, CommerceEnvelope, ProviderConfiguration } from "@aetherx/protocol";

/** Synthetic bilingual output for the local A2A demo; not model or quality evidence. */
export function bilingualMugResultFixture() {
  return {
    productId: "ceramic-mug",
    ka: "ხელნაკეთი კერამიკული ჭიქა: 300 მლ, ლურჯი მინანქარი, ჭურჭლის სარეცხ მანქანაში გასარეცხი.",
    en: "Handmade ceramic mug: 300 ml, blue glaze, dishwasher-safe."
  };
}

/** Public, deterministic data only. These addresses are not provisioned accounts. */
export function agreementFixture(): Agreement {
  return {
    protocolVersion: PROTOCOL_VERSION,
    agreementNonce: "ab".repeat(32),
    jobId: "job-1",
    buyerId: "buyer-1",
    providerId: "provider-a",
    offerId: "offer-1",
    offerVersion: 1,
    serviceId: "product-content",
    productId: "sample-product",
    inputHash: "cd".repeat(32),
    outputSchemaVersion: "product-content:v1",
    acceptanceRules: "bounded-bilingual-content:v1",
    deliveryDeadline: "2026-12-05T14:00:00Z",
    payment: {
      network: "devnet",
      genesisHash: DEVNET_GENESIS_HASH,
      tokenProgram: TOKEN_PROGRAM,
      mint: "11111111111111111111111111111111",
      decimals: 6,
      payer: "11111111111111111111111111111112",
      sourceTokenAccount: "11111111111111111111111111111113",
      recipientOwner: "11111111111111111111111111111114",
      recipientTokenAccount: "11111111111111111111111111111115",
      amount: "2500000",
      paymentExpiry: "2026-12-05T15:00:00Z"
    }
  };
}

export function offerEnvelopeFixture(): CommerceEnvelope {
  const { protocolVersion: _protocolVersion, agreementNonce: _agreementNonce, ...offer } = agreementFixture();
  // Destructure agreement-only fields so strict offer validation remains meaningful.
  void _protocolVersion;
  void _agreementNonce;
  return {
    protocolVersion: PROTOCOL_VERSION,
    extension: COMMERCE_EXTENSION,
    messageId: "message-1",
    senderId: "provider-a",
    recipientId: "buyer-1",
    jobId: "job-1",
    offerVersion: 1,
    issuedAt: "2026-12-05T13:00:00Z",
    expiresAt: "2026-12-05T13:10:00Z",
    nonce: "ef".repeat(32),
    kind: "OFFER",
    payload: offer
  };
}

/** Public offline registry data; callers supply ephemeral identity public keys only. */
export function providerRegistryFixture(
  publicKeyPemA: string,
  publicKeyPemB: string
): ProviderConfiguration[] {
  const { payment } = agreementFixture();
  const terms = {
    network: payment.network,
    genesisHash: payment.genesisHash,
    tokenProgram: payment.tokenProgram,
    mint: payment.mint,
    decimals: payment.decimals,
    recipientOwner: payment.recipientOwner,
    recipientTokenAccount: payment.recipientTokenAccount
  };
  return [
    { providerId: "provider-a", endpoint: "https://provider-a.example/a2a", publicKeyPem: publicKeyPemA },
    { providerId: "provider-b", endpoint: "https://provider-b.example/a2a", publicKeyPem: publicKeyPemB }
  ].map((provider) => ({
    ...provider,
    protocolVersion: PROTOCOL_VERSION,
    extension: COMMERCE_EXTENSION,
    serviceId: "product-content",
    outputSchemaVersion: "product-content:v1",
    acceptanceRules: "bounded-bilingual-content:v1",
    payment: { ...terms }
  }));
}

/** Fresh public fixture terms for the offline agreement demo; no accounts exist. */
export function selectionScenarioFixture(now: Date) {
  // Protocol timestamps have whole-second precision; drop any milliseconds in `now`.
  const timestamp = (delta: number) =>
    new Date(Math.floor((now.getTime() + delta) / 1000) * 1000).toISOString().replace(".000Z", "Z");
  const { protocolVersion: _protocolVersion, agreementNonce: _nonce, ...base } = agreementFixture();
  void _protocolVersion;
  void _nonce;
  const request = {
    jobId: base.jobId,
    buyerId: base.buyerId,
    serviceId: base.serviceId,
    productId: "ceramic-mug",
    brief: "Handmade ceramic mug: 300 ml, blue glaze, dishwasher-safe. Georgian and English descriptions.",
    inputHash: base.inputHash,
    outputSchemaVersion: base.outputSchemaVersion,
    deliveryDeadline: timestamp(300_000)
  };
  const payment = { ...base.payment, paymentExpiry: timestamp(600_000) };
  const offers = [
    { ...base, ...request, providerId: "provider-a", offerId: "offer-a", payment },
    {
      ...base, ...request, providerId: "provider-b", offerId: "offer-b",
      payment: { ...payment, amount: "3000000" }
    }
  ].map(({ brief: _brief, ...offer }) => {
    void _brief;
    return offer;
  });
  const { recipientOwner, recipientTokenAccount, amount: _amount, paymentExpiry: _expiry, ...asset } = payment;
  void _amount;
  void _expiry;
  return {
    request,
    offers,
    policy: {
      buyerId: base.buyerId,
      allowedProviderIds: ["provider-a", "provider-b"],
      allowedServiceIds: [base.serviceId],
      allowedDestinations: [{ recipientOwner, recipientTokenAccount }],
      payment: asset,
      totalBudget: "5000000",
      perJobCap: "5000000",
      availableBudget: "5000000",
      validUntil: payment.paymentExpiry,
      revoked: false
    },
    issuedAt: timestamp(0),
    envelopeExpiry: timestamp(120_000)
  };
}
