import { createPublicKey, randomBytes, randomUUID } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { AgentCard, Message, Role } from "@a2a-js/sdk";
import type { Message as A2AMessage, SendMessageResult } from "@a2a-js/sdk";
import { ClientFactory, JsonRpcTransportFactory } from "@a2a-js/sdk/client";
import type { Client } from "@a2a-js/sdk/client";
import {
  assertEnvelopeMatchesAgreement, COMMERCE_EXTENSION, MAX_MESSAGE_BYTES, parseStrictJson,
  PROTOCOL_VERSION, requestSchema, signEnvelope, verifyEnvelope
} from "@aetherx/protocol";
import type { CommerceEnvelope, ProviderRegistry } from "@aetherx/protocol";
import { acceptSelectedOffer } from "./acceptance.js";
import type { ImmutableAcceptance } from "./acceptance.js";
import { selectOffer } from "./offer-selection.js";
import type { FixtureSelectionPolicy, OfferResponse } from "./offer-selection.js";

/** Only literal IPv4 loopback fixture endpoints are supported by this adapter. */
export function localEndpoint(endpoint: string): URL {
  const url = new URL(endpoint);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port ||
    url.pathname !== "/a2a" || endpoint.includes("?") || endpoint.includes("#") || url.username || url.password ||
    url.href !== endpoint) throw new Error("Only canonical loopback fixture endpoints are allowed");
  return url;
}

/**
 * Pins every SDK fetch, including card-controlled URLs. Rejects redirects before
 * following them and bounds response bytes, request bytes, and request lifetime.
 */
export function fixtureFetch(endpoint: string, token: string, timeoutMs = 2000): typeof fetch {
  const url = localEndpoint(endpoint);
  if (!/^[0-9a-f]{64}$/.test(token) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) {
    throw new Error("Invalid local transport configuration");
  }
  const allowed = new Set([endpoint, `${url.origin}/.well-known/agent-card.json`]);
  return async (input, init) => {
    const target = input instanceof Request ? input.url : String(input);
    if (!allowed.has(target) || input instanceof Request) throw new Error("Unpinned fixture fetch");
    if (init?.body !== undefined &&
      (typeof init.body !== "string" || Buffer.byteLength(init.body) > MAX_MESSAGE_BYTES)) {
      throw new Error("Fixture request exceeds limit");
    }
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("a2a-version", "1.0");
    headers.set("a2a-extensions", COMMERCE_EXTENSION);
    const signal = init?.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    const response = await fetch(target, { ...init, headers, signal, redirect: "error" });
    if (!response.ok || response.headers.get("content-type")?.split(";")[0] !== "application/json") {
      await response.body?.cancel();
      throw new Error("Fixture transport rejected response");
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Fixture response body missing");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > MAX_MESSAGE_BYTES) throw new Error("Fixture response exceeds limit");
        chunks.push(chunk.value);
      }
    } catch (error) {
      await reader.cancel();
      throw error;
    } finally {
      reader.releaseLock();
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    parseStrictJson(raw);
    return new Response(raw, { status: response.status, headers: response.headers });
  };
}

export async function connectLocalProvider(registry: ProviderRegistry, providerId: string, token: string) {
  const pinned = registry.get(providerId);
  const endpoint = localEndpoint(pinned.endpoint);
  const fetchImpl = fixtureFetch(pinned.endpoint, token);
  const response = await fetchImpl(`${endpoint.origin}/.well-known/agent-card.json`);
  const card = AgentCard.fromJSON(parseStrictJson(await response.text()));
  const extension = card.capabilities?.extensions;
  if (card.name !== providerId || card.supportedInterfaces.length !== 1 ||
    card.supportedInterfaces[0]?.url !== pinned.endpoint ||
    card.supportedInterfaces[0]?.protocolBinding !== "JSONRPC" ||
    card.supportedInterfaces[0]?.protocolVersion !== "1.0" ||
    card.supportedInterfaces[0]?.tenant ||
    extension?.length !== 1 || extension[0]?.uri !== COMMERCE_EXTENSION || !extension[0]?.required ||
    !card.defaultInputModes.includes("application/json") ||
    !card.defaultOutputModes.includes("application/json") ||
    !card.skills.some((skill) => skill.id === pinned.serviceId)) {
    throw new Error("A2A card differs from pinned fixture capabilities");
  }
  registry.validateMetadata(providerId, extension[0].params);
  return new ClientFactory({
    transports: [new JsonRpcTransportFactory({ fetchImpl })],
    preferredTransports: ["JSONRPC"]
  }).createFromAgentCard(card);
}

function envelope(payload: unknown, kind: "REQUEST" | "ACCEPT", input: {
  buyerId: string; providerId: string; jobId: string; offerVersion: number; now: Date;
}, privateKey: KeyObject) {
  const timestamp = (delta: number) => new Date(input.now.getTime() + delta)
    .toISOString().replace(/\.\d{3}Z$/, "Z");
  return signEnvelope({
    protocolVersion: PROTOCOL_VERSION, extension: COMMERCE_EXTENSION,
    messageId: randomUUID(), senderId: input.buyerId, recipientId: input.providerId,
    jobId: input.jobId, offerVersion: input.offerVersion,
    issuedAt: timestamp(0), expiresAt: timestamp(120_000), nonce: randomBytes(32).toString("hex"),
    kind, payload
  }, privateKey);
}

export function fixtureMessage(raw: string, messageId: string): A2AMessage {
  return Message.fromJSON({
    messageId, role: "ROLE_USER", extensions: [COMMERCE_EXTENSION],
    parts: [{ text: raw, mediaType: "application/json" }]
  });
}

function responseEnvelope(result: SendMessageResult): { raw: string; message: A2AMessage } {
  if (!("role" in result) || result.role !== Role.ROLE_AGENT || !result.contextId ||
    result.taskId || result.parts.length !== 1 || result.parts[0]?.content?.$case !== "text" ||
    result.parts[0].mediaType !== "application/json" ||
    result.extensions.length !== 1 || result.extensions[0] !== COMMERCE_EXTENSION) {
    throw new Error("Provider did not return one signed fixture message");
  }
  return { raw: result.parts[0].content.value, message: result };
}

export interface LocalSelectionInput {
  request: unknown;
  policy: FixtureSelectionPolicy;
  registry: ProviderRegistry;
  providers: readonly { providerId: string; token: string }[];
  buyerPrivateKey: KeyObject;
}

/** Fixture quote collection only: no budget reservation or paid dispatch. */
export async function collectLocalOffers(input: LocalSelectionInput) {
  const request = requestSchema.parse(input.request);
  if (input.providers.length !== 2 ||
    new Set(input.providers.map((provider) => provider.providerId)).size !== 2) {
    throw new Error("Local demo requires two distinct configured providers");
  }
  const clients = new Map<string, Client>();
  const unavailable: string[] = [];
  const results = await Promise.all(input.providers.map(async (provider): Promise<OfferResponse | null> => {
    try {
      const client = await connectLocalProvider(input.registry, provider.providerId, provider.token);
      const signed = envelope(request, "REQUEST", {
        buyerId: request.buyerId, providerId: provider.providerId, jobId: request.jobId,
        offerVersion: 1, now: new Date()
      }, input.buyerPrivateKey);
      const { raw, message } = responseEnvelope(await client.sendMessage({
        tenant: "", metadata: undefined, configuration: undefined,
        message: fixtureMessage(JSON.stringify(signed), signed.envelope.messageId)
      }, { signal: AbortSignal.timeout(2000) }));
      const verified = verifyEnvelope(raw, {
        expectedSenderId: provider.providerId, expectedRecipientId: request.buyerId,
        expectedJobId: request.jobId, expectedOfferVersion: 1,
        publicKey: createPublicKey(input.registry.get(provider.providerId).publicKeyPem), now: new Date()
      });
      if (verified.kind !== "OFFER" || verified.messageId !== message.messageId) {
        throw new Error("Offer message binding failed");
      }
      clients.set(provider.providerId, client);
      return { providerId: provider.providerId, expectedOfferVersion: 1, raw };
    } catch {
      unavailable.push(provider.providerId);
      return null;
    }
  }));
  const selectionInput = {
    request, policy: input.policy, registry: input.registry,
    responses: results.filter((result) => result !== null), now: new Date()
  };
  const selection = selectOffer(selectionInput);
  return {
    selection, selectionInput, clients, unavailable: unavailable.sort(),
    acceptance: selection.selected ? acceptSelectedOffer(selectionInput) : null
  };
}

/** Sends synthetic acceptance only; the response is not quality or payment verification. */
export async function deliverLocalFixture(
  client: Client, acceptance: ImmutableAcceptance, registry: ProviderRegistry,
  buyerPrivateKey: KeyObject
): Promise<CommerceEnvelope & { kind: "DELIVER" }> {
  const agreement = acceptance.agreement;
  const signed = envelope({ agreement, agreementHash: acceptance.agreementHash }, "ACCEPT", {
    buyerId: agreement.buyerId, providerId: agreement.providerId, jobId: agreement.jobId,
    offerVersion: agreement.offerVersion, now: new Date()
  }, buyerPrivateKey);
  const { raw, message } = responseEnvelope(await client.sendMessage({
    tenant: "", metadata: undefined, configuration: undefined,
    message: fixtureMessage(JSON.stringify(signed), signed.envelope.messageId)
  }, { signal: AbortSignal.timeout(2000) }));
  const verified = verifyEnvelope(raw, {
    expectedSenderId: agreement.providerId, expectedRecipientId: agreement.buyerId,
    expectedJobId: agreement.jobId, expectedOfferVersion: agreement.offerVersion,
    publicKey: createPublicKey(registry.get(agreement.providerId).publicKeyPem), now: new Date()
  });
  if (verified.kind !== "DELIVER" || verified.messageId !== message.messageId) {
    throw new Error("Delivery message binding failed");
  }
  assertEnvelopeMatchesAgreement(verified, agreement);
  return verified;
}
