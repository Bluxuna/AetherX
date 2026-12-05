import { createPublicKey } from "node:crypto";
import { z } from "zod";
import { COMMERCE_EXTENSION, PROTOCOL_VERSION, offerSchema, paymentTermsSchema } from "./schemas.js";
import type { Offer } from "./schemas.js";

const pinnedPaymentSchema = paymentTermsSchema.pick({
  network: true,
  genesisHash: true,
  tokenProgram: true,
  mint: true,
  decimals: true,
  recipientOwner: true,
  recipientTokenAccount: true
});

const providerSchema = z.strictObject({
  providerId: offerSchema.shape.providerId,
  endpoint: z.string().min(1).max(2048),
  publicKeyPem: z.string().min(1).max(4096),
  protocolVersion: z.literal(PROTOCOL_VERSION),
  extension: z.literal(COMMERCE_EXTENSION),
  serviceId: offerSchema.shape.serviceId,
  outputSchemaVersion: offerSchema.shape.outputSchemaVersion,
  acceptanceRules: offerSchema.shape.acceptanceRules,
  payment: pinnedPaymentSchema
});

export type ProviderConfiguration = z.infer<typeof providerSchema>;
export type PinnedProvider = Readonly<Omit<ProviderConfiguration, "payment">> & {
  readonly payment: Readonly<ProviderConfiguration["payment"]>;
};

export interface ProviderRegistry {
  get(providerId: string): PinnedProvider;
  validateMetadata(providerId: string, metadata: unknown): PinnedProvider;
  validateOffer(providerId: string, offer: unknown): Offer;
}

function validateEndpoint(endpoint: string, allowLoopbackHttp: boolean): void {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("Provider endpoint must be an absolute URL");
  }
  if (url.username || url.password || endpoint.includes("?") || endpoint.includes("#") || url.href !== endpoint) {
    throw new Error("Provider endpoint must be canonical and contain no credentials, query, or fragment");
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(allowLoopbackHttp && loopback && url.protocol === "http:")) {
    throw new Error("Provider endpoint requires HTTPS or explicitly enabled literal loopback HTTP");
  }
}

function canonicalPublicKey(pem: string): string {
  // Reject private-key input before createPublicKey can derive its public half.
  if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?$/.test(pem)) {
    throw new Error("Provider identity requires a public SPKI PEM key");
  }
  try {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== "ed25519") throw new Error("Wrong identity key type");
    return key.export({ type: "spki", format: "pem" }).toString();
  } catch {
    throw new Error("Provider identity requires a valid Ed25519 public key");
  }
}

function parseProvider(input: unknown, allowLoopbackHttp: boolean): PinnedProvider {
  const provider = providerSchema.parse(input);
  validateEndpoint(provider.endpoint, allowLoopbackHttp);
  return Object.freeze({
    ...provider,
    publicKeyPem: canonicalPublicKey(provider.publicKeyPem),
    payment: Object.freeze(provider.payment)
  });
}

function paymentMatches(
  expected: PinnedProvider["payment"],
  actual: PinnedProvider["payment"]
): boolean {
  return expected.network === actual.network &&
    expected.genesisHash === actual.genesisHash &&
    expected.tokenProgram === actual.tokenProgram &&
    expected.mint === actual.mint &&
    expected.decimals === actual.decimals &&
    expected.recipientOwner === actual.recipientOwner &&
    expected.recipientTokenAccount === actual.recipientTokenAccount;
}

/**
 * Offline trust configuration, not discovery or user spending authorization.
 * Only a trusted application configuration path may construct this registry.
 * Never populate it from provider cards, messages, user requests, or model output.
 * Metadata is an application-normalized subset, not an A2A SDK/card wire schema.
 * Future transport must separately disable redirects and enforce DNS/network
 * restrictions; URL validation alone does not prevent network-level SSRF.
 */
export function createProviderRegistry(
  trustedConfiguration: unknown,
  options: { allowLoopbackHttp?: boolean } = {}
): ProviderRegistry {
  const { allowLoopbackHttp = false } = z.strictObject({
    allowLoopbackHttp: z.boolean().optional()
  }).parse(options);
  const inputs = z.array(z.unknown()).min(1).max(2).parse(trustedConfiguration);
  const providers = new Map<string, PinnedProvider>();
  const endpoints = new Set<string>();
  const identityKeys = new Set<string>();
  for (const input of inputs) {
    const provider = parseProvider(input, allowLoopbackHttp);
    if (providers.has(provider.providerId)) throw new Error("Duplicate provider ID");
    if (endpoints.has(provider.endpoint)) throw new Error("Duplicate provider endpoint");
    if (identityKeys.has(provider.publicKeyPem)) throw new Error("Duplicate provider identity key");
    providers.set(provider.providerId, provider);
    endpoints.add(provider.endpoint);
    identityKeys.add(provider.publicKeyPem);
  }

  function get(providerId: string): PinnedProvider {
    const provider = providers.get(providerId);
    if (!provider) throw new Error("Unknown provider");
    return provider;
  }

  return Object.freeze({
    get,
    validateMetadata(providerId: string, metadata: unknown): PinnedProvider {
      const expected = get(providerId);
      const actual = parseProvider(metadata, allowLoopbackHttp);
      if (actual.providerId !== expected.providerId ||
        actual.endpoint !== expected.endpoint ||
        actual.publicKeyPem !== expected.publicKeyPem ||
        actual.protocolVersion !== expected.protocolVersion ||
        actual.extension !== expected.extension ||
        actual.serviceId !== expected.serviceId ||
        actual.outputSchemaVersion !== expected.outputSchemaVersion ||
        actual.acceptanceRules !== expected.acceptanceRules ||
        !paymentMatches(expected.payment, actual.payment)) {
        throw new Error("Provider metadata differs from pinned configuration");
      }
      return expected;
    },
    validateOffer(providerId: string, input: unknown): Offer {
      const expected = get(providerId);
      const offer = offerSchema.parse(input);
      if (offer.providerId !== expected.providerId ||
        offer.serviceId !== expected.serviceId ||
        offer.outputSchemaVersion !== expected.outputSchemaVersion ||
        offer.acceptanceRules !== expected.acceptanceRules ||
        !paymentMatches(expected.payment, offer.payment)) {
        throw new Error("Offer differs from pinned provider capabilities or payment terms");
      }
      // Signature/context, request, policy, deadlines, and replay checks remain
      // separate responsibilities. A matching offer does not authorize spending.
      return offer;
    }
  });
}
