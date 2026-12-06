import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { offerEnvelopeFixture, providerRegistryFixture } from "@aetherx/test-support";
import { createProviderRegistry, signEnvelope, verifyEnvelope } from "../src/index.js";
import type { ProviderConfiguration } from "../src/index.js";

function registryFixture() {
  const a = generateKeyPairSync("ed25519");
  const b = generateKeyPairSync("ed25519");
  const configuration = providerRegistryFixture(
    a.publicKey.export({ type: "spki", format: "pem" }).toString(),
    b.publicKey.export({ type: "spki", format: "pem" }).toString()
  );
  const first = configuration[0];
  const second = configuration[1];
  if (!first || !second) throw new Error("Two provider fixtures required");
  const registry = createProviderRegistry(configuration);
  const envelope = offerEnvelopeFixture();
  if (envelope.kind !== "OFFER") throw new Error("Offer fixture required");
  return { a, b, configuration, first, second, registry, envelope };
}

describe("offline pinned provider registry", () => {
  it("looks up two trusted providers and validates matching normalized metadata and offers", () => {
    const { registry, first, second, envelope } = registryFixture();
    expect(registry.get("provider-a")).toEqual(first);
    expect(registry.get("provider-b")).toEqual(second);
    expect(registry.validateMetadata("provider-a", first)).toBe(registry.get("provider-a"));
    expect(registry.validateOffer("provider-a", envelope.payload)).toEqual(envelope.payload);
  });

  it("rejects unknown providers including prototype-property names", () => {
    const { registry, first, envelope } = registryFixture();
    for (const id of ["unknown", "__proto__", "constructor", "toString"]) {
      expect(() => registry.get(id)).toThrow("Unknown provider");
      expect(() => registry.validateMetadata(id, first)).toThrow("Unknown provider");
      expect(() => registry.validateOffer(id, envelope.payload)).toThrow("Unknown provider");
    }
  });

  it("rejects empty, oversized, malformed, and duplicate registry configuration", () => {
    const { configuration, first, second } = registryFixture();
    expect(() => createProviderRegistry([])).toThrow();
    expect(() => createProviderRegistry([...configuration, first])).toThrow();
    expect(() => createProviderRegistry({ providers: configuration })).toThrow();
    expect(() => createProviderRegistry([{ ...first, extra: true }])).toThrow();
    expect(() => createProviderRegistry([{ ...first, providerId: " " }])).toThrow();
    expect(() => createProviderRegistry([first, { ...second, providerId: first.providerId }]))
      .toThrow("Duplicate provider ID");
    expect(() => createProviderRegistry([first, { ...second, endpoint: first.endpoint }]))
      .toThrow("Duplicate provider endpoint");
    expect(() => createProviderRegistry([first, { ...second, publicKeyPem: first.publicKeyPem }]))
      .toThrow("Duplicate provider identity key");
  });

  it.each([
    "not-a-url", "/a2a", "ftp://provider.example/a2a", "http://provider.example/a2a",
    "http://127.0.0.1:8080/a2a", "https://user:password@provider.example/a2a", "https://user@provider.example/a2a",
    "https://provider.example/a2a?token=placeholder", "https://provider.example/a2a#fragment",
    "https://provider.example/a2a?", "https://provider.example/a2a#",
    " https://provider.example/a2a", "https://provider.example:443/a2a",
    "https://provider.example/other/../a2a", "HTTPS://provider.example/a2a"
  ])("rejects unsafe or noncanonical endpoint %s by default", (endpoint) => {
    const { first } = registryFixture();
    expect(() => createProviderRegistry([{ ...first, endpoint }])).toThrow();
  });

  it("allows literal loopback HTTP only with an explicit local-development option", () => {
    const { first } = registryFixture();
    for (const endpoint of ["http://127.0.0.1:8080/a2a", "http://[::1]:8080/a2a"]) {
      expect(createProviderRegistry([{ ...first, endpoint }], { allowLoopbackHttp: true })
        .get(first.providerId).endpoint).toBe(endpoint);
    }
    for (const endpoint of [
      "http://localhost:8080/a2a", "http://127.0.0.1.example/a2a",
      "http://169.254.169.254/a2a", "http://127.1/a2a", "http://2130706433/a2a"
    ]) {
      expect(() => createProviderRegistry([{ ...first, endpoint }], { allowLoopbackHttp: true })).toThrow();
    }
    expect(() => createProviderRegistry([first], {
      allowLoopbackHttp: "false"
    } as unknown as { allowLoopbackHttp: boolean })).toThrow();
  });

  it("rejects invalid, private, non-Ed25519, and oversized identity keys", () => {
    const { a, first } = registryFixture();
    const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    for (const publicKeyPem of [
      "not-a-key", "x".repeat(4097),
      a.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      ec.publicKey.export({ type: "spki", format: "pem" }).toString(),
      first.publicKeyPem + first.publicKeyPem,
      "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n"
    ]) {
      expect(() => createProviderRegistry([{ ...first, publicKeyPem }])).toThrow();
    }
  });

  it("snapshots trusted input and freezes both exposed configuration and nested payment terms", () => {
    const { registry, configuration, first } = registryFixture();
    const pinned = registry.get(first.providerId);
    first.endpoint = "https://attacker.example/a2a";
    first.payment.recipientTokenAccount = first.payment.mint;
    configuration.splice(0);
    expect(pinned.endpoint).toBe("https://provider-a.example/a2a");
    expect(pinned.payment.recipientTokenAccount).not.toBe(first.payment.recipientTokenAccount);
    expect(Object.isFrozen(registry)).toBe(true);
    expect(Object.isFrozen(pinned)).toBe(true);
    expect(Object.isFrozen(pinned.payment)).toBe(true);
    expect(Reflect.set(pinned, "endpoint", first.endpoint)).toBe(false);
    expect(Reflect.set(pinned.payment, "decimals", 9)).toBe(false);
    expect(registry.get("provider-b").providerId).toBe("provider-b");
  });

  it.each([
    { providerId: "provider-b" },
    { endpoint: "https://attacker.example/a2a" },
    { protocolVersion: "2" },
    { extension: "urn:unsupported" },
    { serviceId: "shell-execution" },
    { outputSchemaVersion: "other:v1" },
    { acceptanceRules: "accept-anything" },
    { extra: true }
  ])("rejects mismatched or unsupported metadata %j", (change) => {
    const { registry, first } = registryFixture();
    expect(() => registry.validateMetadata(first.providerId, { ...first, ...change })).toThrow();
  });

  it("rejects provider key substitution while canonicalizing equivalent public PEM encodings", () => {
    const { registry, first, second } = registryFixture();
    expect(() => registry.validateMetadata(first.providerId, {
      ...first, publicKeyPem: second.publicKeyPem
    })).toThrow("metadata differs");
    expect(registry.validateMetadata(first.providerId, {
      ...first, publicKeyPem: first.publicKeyPem.replace(/\n/g, "\r\n")
    })).toBe(registry.get(first.providerId));
  });

  it.each([
    ["network", "mainnet-beta"], ["genesisHash", "unverified"],
    ["tokenProgram", "11111111111111111111111111111111"],
    ["mint", "11111111111111111111111111111112"], ["decimals", 9],
    ["recipientOwner", "11111111111111111111111111111112"],
    ["recipientTokenAccount", "11111111111111111111111111111112"]
  ])("rejects metadata and offers with altered payment field %s", (field, value) => {
    const { registry, first, envelope } = registryFixture();
    expect(() => registry.validateMetadata(first.providerId, {
      ...first, payment: { ...first.payment, [field]: value }
    })).toThrow();
    expect(() => registry.validateOffer(first.providerId, {
      ...envelope.payload, payment: { ...envelope.payload.payment, [field]: value }
    })).toThrow();
  });

  it("rejects malformed offer amounts, capabilities, and provider impersonation", () => {
    const { registry, envelope } = registryFixture();
    for (const change of [
      { providerId: "provider-b" }, { serviceId: "other" },
      { outputSchemaVersion: "other:v1" }, { acceptanceRules: "other" }
    ]) {
      expect(() => registry.validateOffer("provider-a", { ...envelope.payload, ...change })).toThrow();
    }
    expect(() => registry.validateOffer("provider-a", {
      ...envelope.payload, payment: { ...envelope.payload.payment, amount: 2500000 }
    })).toThrow();
    // Eligibility against an immutable request and spending policy is not a
    // registry decision: a structurally valid changed price is still untrusted.
    expect(registry.validateOffer("provider-a", {
      ...envelope.payload, payment: { ...envelope.payload.payment, amount: "4000000" }
    }).payment.amount).toBe("4000000");
  });

  it("verifies provider messages using the registry key, not an advertised replacement", () => {
    const { a, b, registry, envelope } = registryFixture();
    const pinned = registry.get("provider-a");
    const context = {
      expectedSenderId: pinned.providerId, expectedRecipientId: envelope.recipientId,
      expectedJobId: envelope.jobId, expectedOfferVersion: envelope.offerVersion,
      publicKey: createPublicKey(pinned.publicKeyPem), now: new Date("2026-12-05T13:05:00Z")
    };
    const valid = signEnvelope(envelope, a.privateKey);
    expect(verifyEnvelope(JSON.stringify(valid), context)).toEqual(envelope);
    const forged = signEnvelope(envelope, b.privateKey);
    expect(() => verifyEnvelope(JSON.stringify(forged), context)).toThrow("Invalid commerce signature");
  });

  it("rejects malformed pinned financial terms before registry construction", () => {
    const { first } = registryFixture();
    const change: Partial<ProviderConfiguration["payment"]> = { decimals: 10 };
    expect(() => createProviderRegistry([{ ...first, payment: { ...first.payment, ...change } }])).toThrow();
  });
});
