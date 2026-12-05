import { createPublicKey, generateKeyPairSync, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import { AgentCard, Message, Role, SendMessageRequest } from "@a2a-js/sdk";
import {
  AgentEvent, DefaultRequestHandler, InMemoryTaskStore, JsonRpcTransportHandler, ServerCallContext
} from "@a2a-js/sdk/server";
import type { AgentExecutor } from "@a2a-js/sdk/server";
import {
  assertEnvelopeMatchesAgreement, canonicalBytes, COMMERCE_EXTENSION, MAX_MESSAGE_BYTES,
  offerSchema, parseStrictJson, PROTOCOL_VERSION, resultSchema, signEnvelope, verifyEnvelope
} from "@aetherx/protocol";
import type { CommerceEnvelope, Offer, SignedEnvelope } from "@aetherx/protocol";
import { bilingualMugResultFixture } from "@aetherx/test-support";
import type { ContentGenerator } from "./model-content.js";

const A2A_VERSION = "1.0";

interface Bootstrap {
  buyerPublicKeyPem: string;
  token: string;
  offer: Offer;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += bytes.length;
    if (size > MAX_MESSAGE_BYTES) throw new Error("Transport body exceeds limit");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function timestamp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Local fixture provider only. Private agent identity stays in this process.
 * No payment key, model, database, paid work, or production startup is available.
 */
// The default above remains synthetic. SC-16 permits an explicit injected content
// generator for local non-paid integration; no environment or model is loaded here.
export async function startLocalFixture(
  bootstrap: Bootstrap,
  options: { contentGenerator?: ContentGenerator; requestTimeoutMs?: number } = {}
) {
  const contentGenerator = options.contentGenerator;
  const requestTimeoutMs = options.requestTimeoutMs ?? 5000;
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1 || requestTimeoutMs > 120000) {
    throw new Error("Invalid local provider timeout");
  }
  const offer = offerSchema.parse(bootstrap.offer);
  if (offer.productId !== bilingualMugResultFixture().productId ||
    !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?$/.test(
      bootstrap.buyerPublicKeyPem
    )) throw new Error("Fixture bootstrap requires the mug product and a public identity key");
  const buyerKey = createPublicKey(bootstrap.buyerPublicKeyPem);
  if (buyerKey.asymmetricKeyType !== "ed25519" ||
    !/^[0-9a-f]{64}$/.test(bootstrap.token)) throw new Error("Invalid fixture bootstrap");
  const identity = generateKeyPairSync("ed25519");
  const tokenBytes = Buffer.from(`Bearer ${bootstrap.token}`);
  const replies = new Map<string, { raw: string; nonce: string; signed: SignedEnvelope }>();
  const nonces = new Set<string>();
  const pendingReplies = new Map<string, { raw: string; promise: Promise<SignedEnvelope> }>();
  let quotedRequest: CommerceEnvelope | undefined;
  let acceptedHash: string | undefined;
  let endpoint = "";

  async function respond(envelope: CommerceEnvelope, raw: string): Promise<SignedEnvelope> {
    const previous = replies.get(envelope.messageId);
    if (previous) {
      if (previous.raw !== raw) throw new Error("Conflicting fixture retry");
      return previous.signed;
    }
    if (nonces.has(envelope.nonce) || replies.size >= 32) throw new Error("Fixture replay or capacity limit");
    let payload: unknown;
    let kind: "OFFER" | "DELIVER";
    if (envelope.kind === "REQUEST") {
      if (quotedRequest) throw new Error("Fixture provider supports one job per process");
      const request = envelope.payload;
      for (const field of [
        "jobId", "buyerId", "serviceId", "productId", "inputHash", "outputSchemaVersion", "deliveryDeadline"
      ] as const) {
        if (request[field] !== offer[field]) throw new Error("Request differs from configured fixture");
      }
      if (Date.parse(request.deliveryDeadline) <= Date.now()) throw new Error("Fixture deadline expired");
      quotedRequest = envelope;
      kind = "OFFER";
      payload = offer;
    } else if (envelope.kind === "ACCEPT") {
      if (quotedRequest?.kind !== "REQUEST" || acceptedHash) throw new Error("Fixture acceptance requires one prior quote");
      const agreement = envelope.payload.agreement;
      assertEnvelopeMatchesAgreement(envelope, agreement);
      assertEnvelopeMatchesAgreement(quotedRequest, agreement);
      const { protocolVersion: _version, agreementNonce: _nonce, ...acceptedOffer } = agreement;
      void _version;
      void _nonce;
      if (!canonicalBytes(offer).equals(canonicalBytes(acceptedOffer))) {
        throw new Error("Changed fixture terms require new acceptance");
      }
      if (Date.parse(agreement.deliveryDeadline) <= Date.now() ||
        Date.parse(agreement.payment.paymentExpiry) <= Date.now()) throw new Error("Fixture deadline expired");
      acceptedHash = envelope.payload.agreementHash;
      kind = "DELIVER";
      const generated = contentGenerator
        ? await contentGenerator(quotedRequest.payload, envelope.payload)
        : bilingualMugResultFixture();
      const parsed = resultSchema.safeParse(generated);
      if (!parsed.success || parsed.data.productId !== offer.productId ||
        Date.parse(agreement.deliveryDeadline) <= Date.now()) {
        throw new Error("Local content validation failed");
      }
      payload = {
        jobId: offer.jobId, providerId: offer.providerId, offerVersion: offer.offerVersion,
        agreementHash: acceptedHash, inputHash: offer.inputHash,
        outputSchemaVersion: offer.outputSchemaVersion,
        result: parsed.data
      };
    } else {
      throw new Error("Unsupported fixture message kind");
    }
    const now = new Date();
    const signed = signEnvelope({
      protocolVersion: PROTOCOL_VERSION, extension: COMMERCE_EXTENSION,
      messageId: randomUUID(), senderId: offer.providerId, recipientId: offer.buyerId,
      jobId: offer.jobId, offerVersion: offer.offerVersion,
      issuedAt: timestamp(now), expiresAt: timestamp(new Date(now.getTime() + 120_000)),
      nonce: randomBytes(32).toString("hex"), kind, payload
    }, identity.privateKey);
    nonces.add(envelope.nonce);
    replies.set(envelope.messageId, { raw, nonce: envelope.nonce, signed });
    return signed;
  }

  const executor: AgentExecutor = {
    async execute(context, bus) {
      const message = context.userMessage;
      const part = message.parts[0];
      if (message.role !== Role.ROLE_USER ||
        message.referenceTaskIds.length || message.parts.length !== 1 ||
        part?.content?.$case !== "text" || part.mediaType !== "application/json" ||
        message.extensions.length !== 1 || message.extensions[0] !== COMMERCE_EXTENSION) {
        throw new Error("Invalid fixture A2A message");
      }
      const raw = part.content.value;
      const envelope = verifyEnvelope(raw, {
        expectedSenderId: offer.buyerId, expectedRecipientId: offer.providerId,
        expectedJobId: offer.jobId, expectedOfferVersion: offer.offerVersion,
        publicKey: buyerKey, now: new Date()
      });
      if (message.messageId !== envelope.messageId) throw new Error("A2A message ID differs from signed message");
      let pending = pendingReplies.get(envelope.messageId);
      if (pending && pending.raw !== raw) throw new Error("Conflicting in-flight fixture retry");
      if (!pending) {
        if (!replies.has(envelope.messageId) && pendingReplies.size + replies.size >= 32) {
          throw new Error("Fixture replay or capacity limit");
        }
        const promise = respond(envelope, raw);
        pending = { raw, promise };
        pendingReplies.set(envelope.messageId, pending);
      }
      // Concurrent exact retries join the same generation. Failed outcomes remain
      // cached in memory so a retry cannot incur another model call.
      const signed = await pending.promise;
      pendingReplies.delete(envelope.messageId);
      context.context.addActivatedExtension(COMMERCE_EXTENSION);
      bus.publish(AgentEvent.message(Message.fromJSON({
        messageId: signed.envelope.messageId, contextId: context.contextId,
        role: "ROLE_AGENT", extensions: [COMMERCE_EXTENSION],
        parts: [{ text: JSON.stringify(signed), mediaType: "application/json" }]
      })));
    },
    async cancelTask() {
      throw new Error("Fixture tasks cannot be canceled");
    }
  };
  const server = createServer((request, response) => {
    void (async () => {
      response.setHeader("content-type", "application/json");
      response.setHeader("cache-control", "no-store");
      const auth = Buffer.from(request.headers.authorization ?? "");
      if (auth.length !== tokenBytes.length || !timingSafeEqual(auth, tokenBytes)) {
        response.writeHead(401).end('{"error":"Authentication required"}');
        return;
      }
      if (request.headers["a2a-version"] !== A2A_VERSION ||
        request.headers["a2a-extensions"] !== COMMERCE_EXTENSION) {
        response.writeHead(400).end('{"error":"Unsupported protocol or extension"}');
        return;
      }
      if (request.method === "GET" && request.url === "/.well-known/agent-card.json") {
        response.end(JSON.stringify(AgentCard.toJSON(card())));
        return;
      }
      if (request.method !== "POST" || request.url !== "/a2a") {
        response.writeHead(404).end('{"error":"Unsupported fixture route"}');
        return;
      }
      if (request.headers["content-type"]?.split(";")[0] !== "application/json") {
        response.writeHead(415).end('{"error":"JSON required"}');
        return;
      }
      const raw = await readBody(request);
      const body = parseStrictJson(raw);
      if (!body || typeof body !== "object" || Array.isArray(body) ||
        !("method" in body) || body.method !== "SendMessage") {
        response.writeHead(400).end('{"error":"Only SendMessage is enabled"}');
        return;
      }
      const params = SendMessageRequest.fromJSON("params" in body ? body.params : {});
      // The SDK assigns task/context IDs internally; reject caller references before that mutation.
      if (params.tenant || params.message?.taskId || params.message?.contextId ||
        params.configuration?.taskPushNotificationConfig || params.message?.referenceTaskIds.length) {
        response.writeHead(400).end('{"error":"Fixture references and push notifications are disabled"}');
        return;
      }
      const handler = new DefaultRequestHandler(card(), new InMemoryTaskStore(), executor);
      const result = await new JsonRpcTransportHandler(handler).handle(raw, new ServerCallContext({
        requestedVersion: A2A_VERSION, requestedExtensions: [COMMERCE_EXTENSION],
        user: { isAuthenticated: true, userName: offer.buyerId }
      }));
      response.setHeader("a2a-extensions", COMMERCE_EXTENSION);
      response.end(JSON.stringify(result));
    })().catch(() => {
      if (!response.headersSent) response.writeHead(400);
      response.end('{"error":"Fixture request rejected"}');
    });
  });
  server.requestTimeout = requestTimeoutMs;
  server.headersTimeout = requestTimeoutMs;
  server.timeout = requestTimeoutMs;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No fixture address");
  endpoint = `http://127.0.0.1:${address.port}/a2a`;

  function card() {
    return AgentCard.fromJSON({
      name: offer.providerId, description: contentGenerator
        ? "AetherX local model content integration. No paid work."
        : "AetherX local synthetic content provider. No paid work.",
      version: "0.0.0",
      supportedInterfaces: [{ url: endpoint, protocolBinding: "JSONRPC", protocolVersion: A2A_VERSION }],
      defaultInputModes: ["application/json"], defaultOutputModes: ["application/json"],
      capabilities: {
        streaming: false, pushNotifications: false,
        extensions: [{
          uri: COMMERCE_EXTENSION, required: true, description: "Signed AetherX fixture commerce",
          params: {
            providerId: offer.providerId, endpoint,
            publicKeyPem: identity.publicKey.export({ type: "spki", format: "pem" }).toString(),
            protocolVersion: PROTOCOL_VERSION, extension: COMMERCE_EXTENSION,
            serviceId: offer.serviceId, outputSchemaVersion: offer.outputSchemaVersion,
            acceptanceRules: offer.acceptanceRules,
            payment: Object.fromEntries([
              "network", "genesisHash", "tokenProgram", "mint", "decimals", "recipientOwner", "recipientTokenAccount"
            ].map((field) => [field, offer.payment[field as keyof Offer["payment"]]]))
          }
        }]
      },
      securitySchemes: { fixture: { httpAuthSecurityScheme: { scheme: "bearer" } } },
      securityRequirements: [{ schemes: { fixture: { list: [] } } }],
      skills: [{
        id: offer.serviceId, name: "Fixture product content",
         description: contentGenerator
           ? "Signed quotes and injected model results. Local non-paid integration only."
           : "Signed quotes and synthetic bilingual results only.", tags: ["fixture"]
      }]
    });
  }
  return {
    endpoint,
    publicKeyPem: identity.publicKey.export({ type: "spki", format: "pem" }).toString(),
    close: () => {
      server.closeAllConnections();
      server.close();
    }
  };
}
