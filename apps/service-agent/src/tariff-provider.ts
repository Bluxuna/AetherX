import { createHash, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import { AgentCard, Message, Role, SendMessageRequest } from "@a2a-js/sdk";
import {
  AgentEvent, DefaultRequestHandler, InMemoryTaskStore, JsonRpcTransportHandler, ServerCallContext
} from "@a2a-js/sdk/server";
import type { AgentExecutor } from "@a2a-js/sdk/server";
import { acceptTask, updateTaskState, hasAgentRequest, queueAgentResponse } from "@aetherx/db";
import type { ProviderTaskState } from "@aetherx/db";
import {
  canonicalBytes, COMMERCE_EXTENSION, deliverySchema, hashAgreement, MAX_MESSAGE_BYTES, offerSchema,
  paymentTermsSchema, parseStrictJson, PROTOCOL_VERSION, requestSchema, signEnvelope, verifyEnvelope
} from "@aetherx/protocol";
import type { CommerceEnvelope, Offer } from "@aetherx/protocol";
import type { Pool } from "pg";
import type { ContentGenerator } from "./model-content.js";

const A2A_VERSION = "1.0";
type ServiceRequest = ReturnType<typeof requestSchema.parse>;
type Delivery = ReturnType<typeof deliverySchema.parse>;

/**
 * S4-04: a provider's configured tariff. The quote for a request is a pure
 * function of the tariff and the request's non-brief fields, so the same
 * request always gets the same offer bytes (also after a restart), and
 * quoting needs no model call.
 */
export interface ProviderTariff {
  providerId: string;
  buyerId: string;
  /** Price in base units of the pinned mint. */
  price: string;
  /** Payment terms except the amount and expiry: network, asset, buyer source, provider destination. */
  payment: Omit<Offer["payment"], "amount" | "paymentExpiry">;
  /** The payment expires this long after the delivery deadline. */
  paymentWindowMs: number;
}

export function quoteFor(tariff: ProviderTariff, request: Omit<ServiceRequest, "brief">): Offer {
  const offerId = `offer-${createHash("sha256").update(`${tariff.providerId}\n${request.jobId}`).digest("hex").slice(0, 32)}`;
  const expiry = new Date(Date.parse(request.deliveryDeadline) + tariff.paymentWindowMs).toISOString().replace(/\.\d{3}Z$/, "Z");
  return offerSchema.parse({
    jobId: request.jobId, buyerId: request.buyerId, providerId: tariff.providerId, offerId, offerVersion: 1,
    serviceId: request.serviceId, productId: request.productId, inputHash: request.inputHash,
    outputSchemaVersion: request.outputSchemaVersion, acceptanceRules: "bounded-bilingual-content:v1",
    deliveryDeadline: request.deliveryDeadline,
    payment: { ...tariff.payment, amount: tariff.price, paymentExpiry: expiry }
  });
}

export interface TaskSnapshot {
  taskId: string;
  state: ProviderTaskState;
  /** The delivery payload of a COMPLETED task. */
  delivery: Delivery | null;
}

/**
 * S4-08: where the provider keeps one task per accepted job. `begin` creates
 * the job's task for this agreement or returns the existing one; a different
 * agreement for the same job is a conflict.
 */
export interface ProviderTaskStore {
  begin(jobId: string, agreementHash: string): Promise<TaskSnapshot | "conflict">;
  move(task: TaskSnapshot, to: "WORKING" | "COMPLETED" | "FAILED", delivery?: Delivery): Promise<TaskSnapshot | "stale">;
}

/** The durable store: `aetherx.provider_tasks` through the provider role (S2-07). */
export function createPostgresTaskStore(pool: Pool, providerId: string): ProviderTaskStore {
  return {
    async begin(jobId, agreementHash) {
      const accepted = await acceptTask(pool, {
        providerId, jobId, requestDigest: agreementHash,
        taskId: `task-${createHash("sha256").update(`${providerId}\n${jobId}`).digest("hex").slice(0, 32)}`
      });
      if (accepted.status === "conflict") return "conflict";
      const delivery = accepted.task.result === null ? null : deliverySchema.parse(accepted.task.result);
      return { taskId: accepted.task.taskId, state: accepted.task.state, delivery };
    },
    async move(task, to, delivery) {
      const updated = await updateTaskState(pool, {
        providerId, taskId: task.taskId, from: task.state, to, ...(delivery ? { result: { ...delivery } } : {})
      });
      if (updated.status !== "updated") return "stale";
      return { taskId: task.taskId, state: updated.task.state, delivery: delivery ?? null };
    }
  };
}

/** Memory only, for offline tests; it does not survive a restart. */
export function createMemoryTaskStore(): ProviderTaskStore {
  const tasks = new Map<string, { hash: string; snapshot: TaskSnapshot }>();
  return {
    async begin(jobId, agreementHash) {
      const existing = tasks.get(jobId);
      if (existing) return existing.hash === agreementHash ? existing.snapshot : "conflict";
      const snapshot: TaskSnapshot = { taskId: `task-${jobId}`, state: "SUBMITTED", delivery: null };
      tasks.set(jobId, { hash: agreementHash, snapshot });
      return snapshot;
    },
    async move(task, to, delivery) {
      const entry = [...tasks.values()].find((value) => value.snapshot.taskId === task.taskId);
      if (!entry || entry.snapshot.state !== task.state) return "stale";
      entry.snapshot = { taskId: task.taskId, state: to, delivery: delivery ?? null };
      return entry.snapshot;
    }
  };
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

const timestamp = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, "Z");

export interface TariffProviderOptions {
  tariff: ProviderTariff;
  buyerPublicKeyPem: string;
  token: string;
  /** Stable identity across restarts; generated when omitted (tests). */
  identityPrivateKey?: KeyObject;
  /** Runs only after an authenticated ACCEPT of this provider's own quote. */
  contentGenerator: ContentGenerator;
  tasks: ProviderTaskStore;
  /** Optional isolated record channel. Receives no key; queues only completed durable tasks. */
  agentRecords?: { request(jobId: string, agreementHash: string): Promise<boolean>; complete(jobId: string): Promise<void> };
  requestTimeoutMs?: number;
  /** Loopback port; 0 (default) picks a free one. A restart reuses the port so the pinned endpoint stays the same. */
  port?: number;
}

/** Uses a provider-role pool; no RPC or signer enters the service agent. */
export function createProviderRecordChannel(pool: Pool, providerId: string) {
  return {
    request: (jobId: string, agreementHash: string) => hasAgentRequest(pool, providerId, jobId, agreementHash),
    async complete(jobId: string) { await queueAgentResponse(pool, providerId, jobId); }
  };
}

/**
 * S4-04/S4-05/S4-08: a loopback A2A provider that quotes its configured
 * tariff for any product-content request and generates content only for an
 * accepted agreement that matches its own quote. One provider task per job:
 * a retry or a restart replays a completed delivery (re-signed, same payload)
 * instead of generating again; a failed task stays failed. No payment key,
 * no spending authority, and no production startup.
 */
export async function startTariffProvider(options: TariffProviderOptions) {
  const { tariff, tasks, contentGenerator } = options;
  paymentTermsSchema.omit({ amount: true, paymentExpiry: true }).parse(tariff.payment);
  if (!Number.isInteger(tariff.paymentWindowMs) || tariff.paymentWindowMs < 60_000 || tariff.paymentWindowMs > 86_400_000) {
    throw new Error("Invalid payment window");
  }
  const requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1 || requestTimeoutMs > 120_000) throw new Error("Invalid provider timeout");
  const buyerKey = createPublicKey(options.buyerPublicKeyPem);
  if (buyerKey.asymmetricKeyType !== "ed25519" || !/^[0-9a-f]{64}$/.test(options.token)) throw new Error("Invalid provider bootstrap");
  const identity = options.identityPrivateKey ?? generateKeyPairSync("ed25519").privateKey;
  const publicKeyPem = createPublicKey(identity).export({ type: "spki", format: "pem" }).toString();
  const tokenBytes = Buffer.from(`Bearer ${options.token}`);
  /** Briefs of quoted requests, needed to generate after acceptance. A cache: a buyer re-quotes after a restart. */
  const briefs = new Map<string, ServiceRequest>();
  const inFlight = new Map<string, Promise<Delivery>>();
  let generations = 0;
  let endpoint = "";

  function sign(kind: "OFFER" | "DELIVER", jobId: string, offerVersion: number, payload: unknown) {
    const now = new Date();
    return signEnvelope({
      protocolVersion: PROTOCOL_VERSION, extension: COMMERCE_EXTENSION, messageId: randomUUID(),
      senderId: tariff.providerId, recipientId: tariff.buyerId, jobId, offerVersion,
      issuedAt: timestamp(now), expiresAt: timestamp(new Date(now.getTime() + 120_000)),
      nonce: randomBytes(32).toString("hex"), kind, payload
    }, identity);
  }

  async function deliver(envelope: CommerceEnvelope & { kind: "ACCEPT" }): Promise<Delivery> {
    const { agreement, agreementHash } = envelope.payload;
    if (agreement.providerId !== tariff.providerId || agreement.buyerId !== tariff.buyerId ||
      hashAgreement(agreement).hash !== agreementHash) throw new Error("Acceptance is not for this provider");
    const { protocolVersion: _v, agreementNonce: _n, ...accepted } = agreement;
    void _v;
    void _n;
    // Only this provider's own quote for these request fields can be accepted (changed terms need a new offer).
    if (!canonicalBytes(quoteFor(tariff, accepted)).equals(canonicalBytes(accepted))) throw new Error("Changed terms require new acceptance");
    if (Date.parse(agreement.deliveryDeadline) <= Date.now()) throw new Error("Delivery deadline passed");
    if (options.agentRecords && !await options.agentRecords.request(agreement.jobId, agreementHash)) {
      throw new Error("Finalized request record not received");
    }
    let task = await tasks.begin(agreement.jobId, agreementHash);
    if (task === "conflict") throw new Error("The job already has a task for another agreement");
    if (task.state === "COMPLETED" && task.delivery) {
      await options.agentRecords?.complete(agreement.jobId);
      return task.delivery;
    }
    if (task.state !== "SUBMITTED" && task.state !== "WORKING") throw new Error("The job's task ended without a delivery");
    const request = briefs.get(agreement.jobId);
    if (!request || request.inputHash !== agreement.inputHash) throw new Error("Unknown request: quote again");
    if (task.state === "SUBMITTED") {
      const working = await tasks.move(task, "WORKING");
      if (working === "stale") throw new Error("Task changed concurrently");
      task = working;
    }
    generations += 1;
    let delivery: Delivery;
    try {
      const result = await contentGenerator(request, envelope.payload);
      delivery = deliverySchema.parse({
        jobId: agreement.jobId, providerId: tariff.providerId, offerVersion: agreement.offerVersion,
        agreementHash, inputHash: agreement.inputHash, outputSchemaVersion: agreement.outputSchemaVersion, result
      });
    } catch (error) {
      await tasks.move(task, "FAILED");
      throw error;
    }
    const completed = await tasks.move(task, "COMPLETED", delivery);
    if (completed === "stale") throw new Error("Task changed concurrently");
    await options.agentRecords?.complete(agreement.jobId);
    return delivery;
  }

  async function respond(envelope: CommerceEnvelope) {
    if (envelope.kind === "REQUEST") {
      const request = requestSchema.parse(envelope.payload);
      if (Date.parse(request.deliveryDeadline) <= Date.now()) throw new Error("Delivery deadline passed");
      const offer = quoteFor(tariff, request);
      if (briefs.size >= 256 && !briefs.has(request.jobId)) briefs.delete(briefs.keys().next().value as string);
      briefs.set(request.jobId, request);
      return sign("OFFER", request.jobId, offer.offerVersion, offer);
    }
    if (envelope.kind === "ACCEPT") {
      const jobId = envelope.payload.agreement.jobId;
      let pending = inFlight.get(jobId);
      if (!pending) {
        pending = deliver(envelope).finally(() => inFlight.delete(jobId));
        inFlight.set(jobId, pending);
      }
      const delivery = await pending;
      return sign("DELIVER", jobId, delivery.offerVersion, delivery);
    }
    throw new Error("Unsupported message kind");
  }

  const executor: AgentExecutor = {
    async execute(context, bus) {
      const message = context.userMessage;
      const part = message.parts[0];
      if (message.role !== Role.ROLE_USER || message.referenceTaskIds.length || message.parts.length !== 1 ||
        part?.content?.$case !== "text" || part.mediaType !== "application/json" ||
        message.extensions.length !== 1 || message.extensions[0] !== COMMERCE_EXTENSION) {
        throw new Error("Invalid A2A message");
      }
      const raw = part.content.value;
      const parsed = parseStrictJson(raw) as { envelope?: { jobId?: unknown; offerVersion?: unknown } };
      const envelope = verifyEnvelope(raw, {
        expectedSenderId: tariff.buyerId, expectedRecipientId: tariff.providerId,
        expectedJobId: String(parsed.envelope?.jobId ?? ""), expectedOfferVersion: Number(parsed.envelope?.offerVersion ?? 0),
        publicKey: buyerKey, now: new Date()
      });
      if (message.messageId !== envelope.messageId) throw new Error("A2A message ID differs from signed message");
      const signed = await respond(envelope);
      context.context.addActivatedExtension(COMMERCE_EXTENSION);
      bus.publish(AgentEvent.message(Message.fromJSON({
        messageId: signed.envelope.messageId, contextId: context.contextId, role: "ROLE_AGENT",
        extensions: [COMMERCE_EXTENSION], parts: [{ text: JSON.stringify(signed), mediaType: "application/json" }]
      })));
    },
    async cancelTask() {
      throw new Error("Tasks cannot be canceled");
    }
  };

  function card() {
    return AgentCard.fromJSON({
      name: tariff.providerId, description: "AetherX product-content provider (local Devnet demo).", version: "0.0.0",
      supportedInterfaces: [{ url: endpoint, protocolBinding: "JSONRPC", protocolVersion: A2A_VERSION }],
      defaultInputModes: ["application/json"], defaultOutputModes: ["application/json"],
      capabilities: {
        streaming: false, pushNotifications: false,
        extensions: [{
          uri: COMMERCE_EXTENSION, required: true, description: "Signed AetherX commerce",
          params: {
            providerId: tariff.providerId, endpoint, publicKeyPem, protocolVersion: PROTOCOL_VERSION, extension: COMMERCE_EXTENSION,
            serviceId: "product-content", outputSchemaVersion: "product-content:v1", acceptanceRules: "bounded-bilingual-content:v1",
            payment: {
              network: tariff.payment.network, genesisHash: tariff.payment.genesisHash, tokenProgram: tariff.payment.tokenProgram,
              mint: tariff.payment.mint, decimals: tariff.payment.decimals,
              recipientOwner: tariff.payment.recipientOwner, recipientTokenAccount: tariff.payment.recipientTokenAccount
            }
          }
        }]
      },
      securitySchemes: { provider: { httpAuthSecurityScheme: { scheme: "bearer" } } },
      securityRequirements: [{ schemes: { provider: { list: [] } } }],
      skills: [{ id: "product-content", name: "Product content", description: "Georgian and English product descriptions.", tags: ["content"] }]
    });
  }

  const server = createServer((request, response) => {
    void (async () => {
      response.setHeader("content-type", "application/json");
      response.setHeader("cache-control", "no-store");
      const auth = Buffer.from(request.headers.authorization ?? "");
      if (auth.length !== tokenBytes.length || !timingSafeEqual(auth, tokenBytes)) {
        response.writeHead(401).end('{"error":"Authentication required"}');
        return;
      }
      if (request.headers["a2a-version"] !== A2A_VERSION || request.headers["a2a-extensions"] !== COMMERCE_EXTENSION) {
        response.writeHead(400).end('{"error":"Unsupported protocol or extension"}');
        return;
      }
      if (request.method === "GET" && request.url === "/.well-known/agent-card.json") {
        response.end(JSON.stringify(AgentCard.toJSON(card())));
        return;
      }
      if (request.method !== "POST" || request.url !== "/a2a" || request.headers["content-type"]?.split(";")[0] !== "application/json") {
        response.writeHead(404).end('{"error":"Unsupported route"}');
        return;
      }
      const raw = await readBody(request);
      const body = parseStrictJson(raw);
      if (!body || typeof body !== "object" || Array.isArray(body) || !("method" in body) || body.method !== "SendMessage") {
        response.writeHead(400).end('{"error":"Only SendMessage is enabled"}');
        return;
      }
      const params = SendMessageRequest.fromJSON("params" in body ? body.params : {});
      if (params.tenant || params.message?.taskId || params.message?.contextId ||
        params.configuration?.taskPushNotificationConfig || params.message?.referenceTaskIds.length) {
        response.writeHead(400).end('{"error":"References and push notifications are disabled"}');
        return;
      }
      const handler = new DefaultRequestHandler(card(), new InMemoryTaskStore(), executor);
      const result = await new JsonRpcTransportHandler(handler).handle(raw, new ServerCallContext({
        requestedVersion: A2A_VERSION, requestedExtensions: [COMMERCE_EXTENSION],
        user: { isAuthenticated: true, userName: tariff.buyerId }
      }));
      response.setHeader("a2a-extensions", COMMERCE_EXTENSION);
      response.end(JSON.stringify(result));
    })().catch(() => {
      if (!response.headersSent) response.writeHead(400);
      response.end('{"error":"Request rejected"}');
    });
  });
  server.requestTimeout = requestTimeoutMs;
  server.headersTimeout = requestTimeoutMs;
  server.timeout = requestTimeoutMs;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No provider address");
  endpoint = `http://127.0.0.1:${address.port}/a2a`;
  return {
    endpoint,
    publicKeyPem,
    /** How many content generations this process started (S4-05/S4-08 evidence). */
    generations: () => generations,
    close: () => {
      server.closeAllConnections();
      server.close();
    }
  };
}
