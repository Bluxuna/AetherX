/**
 * S0-06 spike buyer: starts two provider processes, discovers each through its
 * A2A agent card, sends a buyer-signed REQUEST over JSON-RPC, and verifies each
 * provider-signed OFFER against the public key pinned out of band.
 * Local loopback only; fixture terms; no model, payment, or persistence.
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { A2A_PROTOCOL_VERSION } from "@a2a-js/sdk";
import type { Message, Task } from "@a2a-js/sdk";
import { ClientFactory } from "@a2a-js/sdk/client";
import type { Client } from "@a2a-js/sdk/client";
import { COMMERCE_EXTENSION, signEnvelope, verifyEnvelope } from "@aetherx/protocol";
import type { Offer } from "@aetherx/protocol";
import { selectionScenarioFixture } from "@aetherx/test-support";
import { Role, envelopeFields, envelopeMessage, extractEnvelope, sha256 } from "./common.js";

interface Ready { providerId: string; pid: number; baseUrl: string; publicKeyPem: string }
interface Check { name: string; passed: boolean; detail: string }

const BUYER_ID = "buyer-1";
const PROVIDERS = ["provider-a", "provider-b"] as const;
const providerScript = fileURLToPath(new URL("./provider.js", import.meta.url));
const buyerKeys = generateKeyPairSync("ed25519");
const children: ChildProcess[] = [];
const checks: Check[] = [];

function check(name: string, passed: boolean, detail: string): void {
  checks.push({ name, passed, detail });
}

function startProvider(providerId: string): Promise<Ready> {
  const child = spawn(process.execPath, [providerScript], {
    env: {
      PATH: process.env["PATH"] ?? "",
      PROVIDER_ID: providerId,
      BUYER_ID,
      BUYER_PUBLIC_KEY_PEM: buyerKeys.publicKey.export({ type: "spki", format: "pem" }).toString()
    },
    stdio: ["ignore", "pipe", "inherit"]
  });
  children.push(child);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${providerId} did not start`)), 10_000);
    child.once("exit", (code) => reject(new Error(`${providerId} exited early with ${code}`)));
    createInterface({ input: child.stdout! }).once("line", (line) => {
      clearTimeout(timer);
      resolve(JSON.parse(line) as Ready);
    });
  });
}

function isMessage(result: Message | Task): result is Message {
  return "role" in result && "parts" in result;
}

function signedRequest(providerId: string, tamper: boolean): string {
  const now = Date.now();
  const { request } = selectionScenarioFixture(new Date(now));
  const signed = signEnvelope({
    ...envelopeFields({
      senderId: BUYER_ID, recipientId: providerId, jobId: request.jobId,
      offerVersion: 1, now, lifetimeMs: 120_000
    }),
    kind: "REQUEST",
    payload: request
  }, buyerKeys.privateKey);
  const raw = JSON.stringify(signed);
  // Change one signed field after signing; the signature must no longer verify.
  return tamper ? raw.replace(request.brief, `${request.brief} (altered)`) : raw;
}

async function send(client: Client, raw: string): Promise<{ text: string; metadata: Record<string, unknown> }> {
  const result = await client.sendMessage({
    tenant: "",
    message: envelopeMessage(raw, Role.ROLE_USER, randomUUID()),
    configuration: undefined,
    metadata: undefined
  });
  if (!isMessage(result)) throw new Error("Expected a direct message reply, got a task");
  const [part] = result.parts;
  const metadata = (result.metadata ?? {}) as Record<string, unknown>;
  if (part?.content?.$case === "text" && part.mediaType === "text/plain") return { text: part.content.value, metadata };
  return { text: extractEnvelope(result), metadata };
}

function verifyOffer(raw: string, providerId: string, key: KeyObject): Offer {
  const envelope = verifyEnvelope(raw, {
    expectedSenderId: providerId, expectedRecipientId: BUYER_ID,
    expectedJobId: "job-1", expectedOfferVersion: 1, publicKey: key, now: new Date()
  });
  if (envelope.kind !== "OFFER") throw new Error("Expected OFFER");
  return envelope.payload;
}

async function main(): Promise<void> {
  const ready = await Promise.all(PROVIDERS.map(startProvider));
  const pinned = new Map(ready.map((r) => [r.providerId, createPublicKey(r.publicKeyPem)]));
  const factory = new ClientFactory();
  const offers = new Map<string, { offer: Offer; raw: string }>();
  const endpoints: Record<string, unknown>[] = [];

  for (const provider of ready) {
    const client = await factory.createFromUrl(provider.baseUrl);
    const card = await client.getAgentCard();
    const iface = card.supportedInterfaces[0];
    const advertisesCommerce = card.capabilities?.extensions.some((e) => e.uri === COMMERCE_EXTENSION) ?? false;
    check(`${provider.providerId}: agent card`, iface?.protocolVersion === A2A_PROTOCOL_VERSION && advertisesCommerce,
      `binding ${iface?.protocolBinding}, version ${iface?.protocolVersion}, commerce extension ${advertisesCommerce}`);
    endpoints.push({ providerId: provider.providerId, pid: provider.pid, url: iface?.url, clientProtocolVersion: client.protocolVersion });

    const request = signedRequest(provider.providerId, false);
    const { text: raw, metadata } = await send(client, request);
    check(`${provider.providerId}: envelope bytes unchanged in transit`,
      metadata["receivedRequestSha256"] === sha256(request) && metadata["sentOfferSha256"] === sha256(raw),
      "SHA-256 of request and offer match on both sides");
    try {
      const offer = verifyOffer(raw, provider.providerId, pinned.get(provider.providerId)!);
      offers.set(provider.providerId, { offer, raw });
      check(`${provider.providerId}: signed offer verified`, true, `amount ${offer.payment.amount}, product ${offer.productId}`);
    } catch (error) {
      check(`${provider.providerId}: signed offer verified`, false, String(error));
    }

    const { text: tampered } = await send(client, signedRequest(provider.providerId, true));
    check(`${provider.providerId}: tampered request rejected`, tampered === "REJECTED", `reply ${tampered.slice(0, 40)}`);
  }

  const b = offers.get("provider-b");
  if (b) {
    let accepted = true;
    try { verifyOffer(b.raw, "provider-b", pinned.get("provider-a")!); } catch { accepted = false; }
    check("offer verified with the wrong pinned key is rejected", !accepted, "provider-b offer vs provider-a key");
  }

  const cheapest = [...offers.values()].map((o) => o.offer)
    .sort((x, y) => (BigInt(x.payment.amount) < BigInt(y.payment.amount) ? -1 : 1))[0];
  check("cheapest verified offer", cheapest?.providerId === "provider-a", `selected ${cheapest?.providerId}`);

  const pids = new Set([process.pid, ...ready.map((r) => r.pid)]);
  check("three separate OS processes", pids.size === 3, [...pids].join(", "));

  process.stdout.write(`${JSON.stringify({ sdk: "@a2a-js/sdk", a2aProtocol: A2A_PROTOCOL_VERSION, node: process.version, buyerPid: process.pid, endpoints, checks }, null, 2)}\n`);
  if (checks.some((c) => !c.passed)) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  process.stderr.write(`Spike failed: ${String(error)}\n`);
  process.exitCode = 1;
} finally {
  for (const child of children) child.kill("SIGTERM");
}
