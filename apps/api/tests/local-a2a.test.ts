import { execFile } from "node:child_process";
import { createPublicKey, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { RequestListener } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { TaskState } from "@a2a-js/sdk";
import {
  COMMERCE_EXTENSION, createProviderRegistry, hashAgreement, MAX_MESSAGE_BYTES,
  PROTOCOL_VERSION, signEnvelope, verifyEnvelope
} from "@aetherx/protocol";
import type { Agreement } from "@aetherx/protocol";
import { providerRegistryFixture, selectionScenarioFixture } from "@aetherx/test-support";
import { startLocalFixture } from "../../service-agent/src/local-fixture.js";
import {
  connectLocalProvider, deliverLocalFixture, fixtureFetch, fixtureMessage, localEndpoint
} from "../src/local-a2a.js";

const execute = promisify(execFile);
const demo = fileURLToPath(new URL("../local-a2a-demo.mjs", import.meta.url));
const token = "ab".repeat(32);

async function withHttp(handler: RequestListener, action: (endpoint: string) => Promise<void>) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test address");
  try {
    await action(`http://127.0.0.1:${address.port}/a2a`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function withProvider(action: (context: Awaited<ReturnType<typeof providerContext>>) => Promise<void>) {
  const context = await providerContext();
  try {
    await action(context);
  } finally {
    context.provider.close();
  }
}

async function providerContext() {
  const fixture = selectionScenarioFixture(new Date());
  const buyer = generateKeyPairSync("ed25519");
  const provider = await startLocalFixture({
    offer: fixture.offers[0]!, token,
    buyerPublicKeyPem: buyer.publicKey.export({ type: "spki", format: "pem" }).toString()
  });
  const otherKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
  const configuration = providerRegistryFixture(provider.publicKeyPem, otherKey);
  const registry = createProviderRegistry([{ ...configuration[0], endpoint: provider.endpoint }], {
    allowLoopbackHttp: true
  });
  const client = await connectLocalProvider(registry, "provider-a", token);
  const signed = signEnvelope({
    protocolVersion: PROTOCOL_VERSION, extension: COMMERCE_EXTENSION,
    messageId: randomUUID(), senderId: fixture.request.buyerId, recipientId: "provider-a",
    jobId: fixture.request.jobId, offerVersion: 1,
    issuedAt: fixture.issuedAt, expiresAt: fixture.envelopeExpiry, nonce: randomBytes(32).toString("hex"),
    kind: "REQUEST", payload: fixture.request
  }, buyer.privateKey);
  const send = (input = signed) => client.sendMessage({
    tenant: "", metadata: undefined, configuration: undefined,
    message: fixtureMessage(JSON.stringify(input), input.envelope.messageId)
  });
  return { fixture, buyer, provider, registry, client, signed, send };
}

describe("independent A2A fixture processes", () => {
  it.each([
    ["success", "provider-a", false],
    ["changed-terms", "provider-a", true],
    ["no-offers", null, false],
    ["provider-unavailable", "provider-b", false],
    ["wrong-signature", "provider-a", true],
    ["wrong-offer-signature", "provider-b", true]
  ] as const)("runs %s through the official SDK", async (scenario, selected, blocked) => {
    const { stdout, stderr } = await execute(process.execPath, [demo, scenario], {
      timeout: 10_000, maxBuffer: 65_536, env: {}
    });
    const result = JSON.parse(stdout) as {
      selectedProvider: string | null; blocked: boolean; fixtureOnly: boolean;
      paymentExecuted: boolean; sdkVersion: string; a2aVersion: string;
      providers: { pid: number; endpoint: string }[];
      delivery: { agreementHash: string; result: { ka: string; en: string } } | null;
      agreementHash: string | null;
    };
    expect(stderr).toBe("");
    expect(result.selectedProvider).toBe(selected);
    expect(result.blocked).toBe(blocked);
    expect(result.fixtureOnly).toBe(true);
    expect(result.paymentExecuted).toBe(false);
    expect(result.sdkVersion).toBe("1.3.0");
    expect(result.a2aVersion).toBe("1.0");
    expect(result.providers).toHaveLength(2);
    expect(new Set(result.providers.map(({ pid }) => pid)).size).toBe(2);
    expect(new Set(result.providers.map(({ endpoint }) => endpoint)).size).toBe(2);
    if (scenario === "success" || scenario === "provider-unavailable") {
      expect(result.delivery?.agreementHash).toBe(result.agreementHash);
      expect(result.delivery?.result.ka).toBeTruthy();
      expect(result.delivery?.result.en).toContain("ceramic mug");
    } else {
      expect(result.delivery).toBeNull();
    }
  }, 15_000);
});

describe("bounded pinned loopback transport", () => {
  it.each([
    "https://127.0.0.1:3000/a2a", "http://localhost:3000/a2a", "http://192.168.1.1:3000/a2a",
    "http://[::1]:3000/a2a", "http://127.0.0.1/a2a", "http://user@127.0.0.1:3000/a2a",
    "http://127.0.0.1:3000/other", "http://127.0.0.1:3000/a2a?", "http://127.0.0.1:3000/a2a#"
  ])("rejects %s", (url) => {
    expect(() => localEndpoint(url)).toThrow();
  });

  it("refuses card-controlled outbound URLs before fetch", async () => {
    await expect(fixtureFetch("http://127.0.0.1:3000/a2a", token)(
      "http://127.0.0.1:3001/a2a"
    )).rejects.toThrow("Unpinned");
  });

  it("does not follow redirects", async () => {
    let reached = false;
    await withHttp((_request, response) => {
      reached = true;
      response.writeHead(302, { location: "http://127.0.0.1:1/a2a" }).end();
    }, async (endpoint) => {
      await expect(fixtureFetch(endpoint, token)(endpoint)).rejects.toThrow();
      expect(reached).toBe(true);
    });
  });

  it("bounds response bytes", async () => {
    await withHttp((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify("x".repeat(MAX_MESSAGE_BYTES)));
    }, async (endpoint) => {
      await expect(fixtureFetch(endpoint, token)(endpoint)).rejects.toThrow("exceeds limit");
    });
  });

  it("bounds request bytes", async () => {
    await expect(fixtureFetch("http://127.0.0.1:3000/a2a", token)(
      "http://127.0.0.1:3000/a2a", { method: "POST", body: "x".repeat(MAX_MESSAGE_BYTES + 1) }
    )).rejects.toThrow("exceeds limit");
  });

  it("rejects duplicate decoded JSON keys before SDK parsing", async () => {
    await withHttp((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end('{"result":1,"result":2}');
    }, async (endpoint) => {
      await expect(fixtureFetch(endpoint, token)(endpoint)).rejects.toThrow();
    });
  });

  it("bounds silent providers with a timeout", async () => {
    await withHttp(() => {}, async (endpoint) => {
      await expect(fixtureFetch(endpoint, token, 50)(endpoint)).rejects.toThrow();
    });
  });

  it("requires JSON responses", async () => {
    await withHttp((_request, response) => response.end("not JSON"), async (endpoint) => {
      await expect(fixtureFetch(endpoint, token)(endpoint)).rejects.toThrow("rejected response");
    });
  });
});

describe("authenticated signed provider boundary", () => {
  it("requires scoped transport credentials, even for discovery", async () => {
    await withProvider(async ({ provider }) => {
      const response = await fetch(`${new URL(provider.endpoint).origin}/.well-known/agent-card.json`);
      expect(response.status).toBe(401);
    });
  });

  it("requires the exact protocol and commerce extension", async () => {
    await withProvider(async ({ provider }) => {
      const response = await fetch(provider.endpoint, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: "{}"
      });
      expect(response.status).toBe(400);
    });
  });

  it("disallows SDK task lookup and arbitrary methods", async () => {
    await withProvider(async ({ provider }) => {
      await expect(fixtureFetch(provider.endpoint, token)(provider.endpoint, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "other" } })
      })).rejects.toThrow("rejected response");
    });
  });

  it("rejects oversized incoming transport bodies", async () => {
    await withProvider(async ({ provider }) => {
      const response = await fetch(provider.endpoint, {
        method: "POST", headers: {
          authorization: `Bearer ${token}`, "content-type": "application/json",
          "a2a-version": "1.0", "a2a-extensions": COMMERCE_EXTENSION
        },
        body: JSON.stringify({ padding: "x".repeat(MAX_MESSAGE_BYTES) })
      });
      expect(response.status).toBe(400);
    });
  });

  it("returns the identical signed outcome for an exact retry", async () => {
    await withProvider(async ({ send }) => {
      const first = await send();
      const second = await send();
      if (!("parts" in first) || !("parts" in second)) throw new Error("Expected signed retry messages");
      expect(first.parts).toEqual(second.parts);
    });
  });

  it("rejects validly signed conflicting message IDs", async () => {
    await withProvider(async ({ send, signed, buyer }) => {
      await send();
      const changed = signEnvelope({ ...signed.envelope, nonce: randomBytes(32).toString("hex") }, buyer.privateKey);
      const result = await send(changed);
      expect("status" in result && result.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    });
  });

  it("rejects nonce reuse with a new message ID", async () => {
    await withProvider(async ({ send, signed, buyer }) => {
      await send();
      const changed = signEnvelope({ ...signed.envelope, messageId: randomUUID() }, buyer.privateKey);
      const result = await send(changed);
      expect("status" in result && result.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    });
  });

  it("rejects a valid signature from the wrong buyer key", async () => {
    await withProvider(async ({ send, signed }) => {
      const other = generateKeyPairSync("ed25519");
      const result = await send(signEnvelope(signed.envelope, other.privateKey));
      expect("status" in result && result.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    });
  });

  it("rejects expired signed requests", async () => {
    await withProvider(async ({ send, signed, buyer }) => {
      const now = Date.now();
      const time = (delta: number) => new Date(now + delta).toISOString().replace(/\.\d{3}Z$/, "Z");
      const result = await send(signEnvelope({
        ...signed.envelope, issuedAt: time(-120_000), expiresAt: time(-60_000)
      }, buyer.privateKey));
      expect("status" in result && result.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    });
  });

  it("binds A2A message ID to the signed message ID", async () => {
    await withProvider(async ({ client, signed }) => {
      const result = await client.sendMessage({
        tenant: "", metadata: undefined, configuration: undefined,
        message: fixtureMessage(JSON.stringify(signed), randomUUID())
      });
      expect("status" in result && result.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    });
  });

  it.each(["amount", "recipient", "mint", "scope"])(
    "rejects changed %s but still accepts the original terms", async (field) => {
    await withProvider(async ({ send, fixture, buyer, provider, registry, client }) => {
      const quote = await send();
      if (!("parts" in quote) || quote.parts[0]?.content?.$case !== "text") throw new Error("Missing quote");
      const verified = verifyEnvelope(quote.parts[0].content.value, {
        expectedSenderId: "provider-a", expectedRecipientId: fixture.request.buyerId,
        expectedJobId: fixture.request.jobId, expectedOfferVersion: 1,
        publicKey: createPublicKey(provider.publicKeyPem), now: new Date()
      });
      if (verified.kind !== "OFFER") throw new Error("Expected offer");
      const accepted = hashAgreement({
        ...verified.payload, protocolVersion: PROTOCOL_VERSION, agreementNonce: randomBytes(32).toString("hex")
      });
      const acceptance = (agreement: Agreement) => ({
        agreement, agreementHash: hashAgreement(agreement).hash,
        canonicalJson: "", assertOfferMatches: () => {}
      });
      const changed = structuredClone(accepted.agreement);
      if (field === "amount") changed.payment.amount = "4000000";
      if (field === "recipient") changed.payment.recipientTokenAccount = changed.payment.sourceTokenAccount;
      if (field === "mint") changed.payment.mint = changed.payment.payer;
      if (field === "scope") changed.productId = "other-product";
      await expect(deliverLocalFixture(client, acceptance(changed), registry, buyer.privateKey)).rejects.toThrow();
      const delivered = await deliverLocalFixture(client, acceptance(accepted.agreement), registry, buyer.privateKey);
      expect(delivered.payload.agreementHash).toBe(accepted.hash);
      expect(delivered.payload.result.productId).toBe("ceramic-mug");
    });
  });

  it("rejects provider-card identity mismatch", async () => {
    await withProvider(async ({ registry, provider }) => {
      const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
      const mismatched = createProviderRegistry([{
        ...registry.get("provider-a"), publicKeyPem: other
      }], { allowLoopbackHttp: true });
      await expect(connectLocalProvider(mismatched, "provider-a", token)).rejects.toThrow("differs from pinned");
      expect(provider.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:/);
    });
  });

  it("rejects caller task/context references before SDK assignment", async () => {
    await withProvider(async ({ client, signed }) => {
      const message = fixtureMessage(JSON.stringify(signed), signed.envelope.messageId);
      message.contextId = "untrusted-context";
      await expect(client.sendMessage({
        tenant: "", metadata: undefined, configuration: undefined, message
      })).rejects.toThrow();
    });
  });
});
