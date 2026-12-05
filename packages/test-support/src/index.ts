import { COMMERCE_EXTENSION, DEVNET_GENESIS_HASH, PROTOCOL_VERSION, TOKEN_PROGRAM } from "@aetherx/protocol";
import type { Agreement, CommerceEnvelope } from "@aetherx/protocol";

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
