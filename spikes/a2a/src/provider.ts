/**
 * S0-06 spike provider: one independent OS process per provider. It holds its
 * own ephemeral Ed25519 identity key (never written to disk) and answers a
 * buyer-signed REQUEST with a provider-signed OFFER over A2A JSON-RPC.
 * Fixture terms only; no model call, payment, or persistence.
 */
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import { AGENT_CARD_PATH } from "@a2a-js/sdk";
import type { AgentCard, Message } from "@a2a-js/sdk";
import { AgentEvent, DefaultRequestHandler, InMemoryTaskStore } from "@a2a-js/sdk/server";
import type { AgentExecutor } from "@a2a-js/sdk/server";
import { UserBuilder, agentCardHandler, jsonRpcHandler } from "@a2a-js/sdk/server/express";
import { COMMERCE_EXTENSION, parseStrictJson, signEnvelope, verifyEnvelope } from "@aetherx/protocol";
import { selectionScenarioFixture } from "@aetherx/test-support";
import { ENVELOPE_MEDIA_TYPE, Role, envelopeFields, envelopeMessage, extractEnvelope, sha256 } from "./common.js";

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

const providerId = requiredEnv("PROVIDER_ID");
const buyerId = requiredEnv("BUYER_ID");
const buyerPublicKey = createPublicKey(requiredEnv("BUYER_PUBLIC_KEY_PEM"));
const { privateKey, publicKey } = generateKeyPairSync("ed25519");

function rejection(contextId: string): Message {
  return {
    messageId: `reject-${Date.now()}`,
    contextId,
    taskId: "",
    role: Role.ROLE_AGENT,
    parts: [{ content: { $case: "text", value: "REJECTED" }, metadata: undefined, filename: "", mediaType: "text/plain" }],
    metadata: undefined,
    extensions: [COMMERCE_EXTENSION],
    referenceTaskIds: []
  };
}

/** Returns the signed OFFER JSON, or throws when the request is not authentic. */
function answer(raw: string): string {
  // The provider learns the job ID from the request itself; the signature,
  // sender, recipient, lifetime, and strict JSON checks still apply.
  const claimed = parseStrictJson(raw) as { envelope?: { jobId?: unknown } };
  const jobId = typeof claimed.envelope?.jobId === "string" ? claimed.envelope.jobId : "";
  const now = new Date();
  const request = verifyEnvelope(raw, {
    expectedSenderId: buyerId,
    expectedRecipientId: providerId,
    expectedJobId: jobId,
    expectedOfferVersion: 1,
    publicKey: buyerPublicKey,
    now
  });
  if (request.kind !== "REQUEST") throw new Error("Expected REQUEST");
  const fixture = selectionScenarioFixture(now).offers.find((offer) => offer.providerId === providerId);
  if (!fixture) throw new Error("No fixture terms for this provider");
  const { brief: _brief, ...requestTerms } = request.payload;
  void _brief;
  const offer = { ...fixture, ...requestTerms, offerVersion: 1 };
  const signed = signEnvelope({
    ...envelopeFields({
      senderId: providerId, recipientId: buyerId, jobId: request.jobId,
      offerVersion: 1, now: now.getTime(), lifetimeMs: 120_000
    }),
    kind: "OFFER",
    payload: offer
  }, privateKey);
  return JSON.stringify(signed);
}

const executor: AgentExecutor = {
  async execute(requestContext, eventBus) {
    const { contextId } = requestContext;
    let reply: Message;
    try {
      const received = extractEnvelope(requestContext.request.message);
      const offer = answer(received);
      reply = envelopeMessage(offer, Role.ROLE_AGENT, contextId, {
        receivedRequestSha256: sha256(received), sentOfferSha256: sha256(offer)
      });
    } catch {
      reply = rejection(contextId);
    }
    eventBus.publish(AgentEvent.message(reply));
    eventBus.finished();
  },
  async cancelTask() {
    // Offers are answered synchronously; nothing to cancel.
  }
};

const app = express();
const server = app.listen(0, "127.0.0.1", () => {
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const card: AgentCard = {
    name: `AetherX spike ${providerId}`,
    description: "S0-06 spike provider: signed product-content offers (fixture terms only).",
    supportedInterfaces: [{
      url: `${baseUrl}/a2a/jsonrpc`, protocolBinding: "JSONRPC", tenant: "", protocolVersion: "1.0"
    }],
    provider: undefined,
    version: "0.0.0",
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extensions: [{
        uri: COMMERCE_EXTENSION,
        description: "AetherX signed commerce envelopes",
        required: false,
        params: undefined
      }],
      extendedAgentCard: false
    },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: [ENVELOPE_MEDIA_TYPE],
    defaultOutputModes: [ENVELOPE_MEDIA_TYPE, "text/plain"],
    skills: [{
      id: "product-content",
      name: "Bilingual product content",
      description: "Georgian and English product descriptions (offer stage only in this spike).",
      tags: [],
      examples: [],
      inputModes: [ENVELOPE_MEDIA_TYPE],
      outputModes: [ENVELOPE_MEDIA_TYPE, "text/plain"],
      securityRequirements: []
    }],
    signatures: []
  };
  const requestHandler = new DefaultRequestHandler(card, new InMemoryTaskStore(), executor);
  app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: requestHandler }));
  app.use("/a2a/jsonrpc", jsonRpcHandler({ requestHandler, userBuilder: UserBuilder.noAuthentication }));
  // Out-of-band pinning channel for the spike: only public data is printed.
  process.stdout.write(`${JSON.stringify({
    ready: true, providerId, pid: process.pid, baseUrl,
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString()
  })}\n`);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
