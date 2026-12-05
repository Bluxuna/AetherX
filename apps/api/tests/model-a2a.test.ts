import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createAzureModelClient } from "@aetherx/llm";
import {
  COMMERCE_EXTENSION, createProviderRegistry, hashAgreement, hashContentInput, PROTOCOL_VERSION, signEnvelope
} from "@aetherx/protocol";
import { providerRegistryFixture, selectionScenarioFixture } from "@aetherx/test-support";
import { startLocalFixture } from "../../service-agent/src/local-fixture.js";
import { createProviderContentGenerator } from "../../service-agent/src/model-content.js";
import { collectLocalModelOffers } from "../src/model-requests.js";
import { deliverLocalFixture, fixtureMessage } from "../src/local-a2a.js";

const result = { productId: "ceramic-mug", ka: "ლურჯი ჭიქა, 300 მლ.", en: "A blue 300 ml ceramic mug." };
function fakeModel(data: unknown, finishReason = "stop") {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({
    choices: [{ finish_reason: finishReason, message: { role: "assistant", content: JSON.stringify(data) } }],
    usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
  })));
  const model = createAzureModelClient({
    OPENAI_API_KEY: "fake-loopback-model-key", OPENAI_MODEL: "DeepSeek-V4-Pro",
    OPENAI_CHAT_COMPLETIONS_URL: "https://supernovadevs.services.ai.azure.com/openai/v1/chat/completions",
    LLM_TIMEOUT_MS: "1000", LLM_MAX_OUTPUT_TOKENS: "300"
  }, { fetch });
  return { model, fetch };
}

async function withProviders(
  action: (context: Awaited<ReturnType<typeof setup>>) => Promise<void>,
  data: unknown = result,
  finishReason = "stop"
) {
  const context = await setup(data, finishReason);
  try {
    await action(context);
  } finally {
    for (const provider of context.providers) provider.close();
  }
}

async function setup(data: unknown, finishReason: string) {
  const fixture = selectionScenarioFixture(new Date());
  const request = fixture.request;
  request.inputHash = hashContentInput({
    serviceId: request.serviceId, productId: request.productId,
    brief: request.brief, outputSchemaVersion: request.outputSchemaVersion
  });
  const buyer = generateKeyPairSync("ed25519");
  const buyerPublicKeyPem = buyer.publicKey.export({ type: "spki", format: "pem" }).toString();
  const tokens = ["ab".repeat(32), "cd".repeat(32)];
  const models = [fakeModel(data, finishReason), fakeModel(result)];
  const extractionModel = fakeModel({ status: "ready", serviceId: "product-content" });
  const providers: Awaited<ReturnType<typeof startLocalFixture>>[] = [];
  try {
    for (const [index, offer] of fixture.offers.entries()) {
      providers.push(await startLocalFixture({
        offer: { ...offer, inputHash: request.inputHash }, token: tokens[index]!, buyerPublicKeyPem
      }, {
        contentGenerator: createProviderContentGenerator(offer.providerId, models[index]!.model),
        requestTimeoutMs: 35000
      }));
    }
  } catch (error) {
    for (const provider of providers) provider.close();
    throw error;
  }
  const config = providerRegistryFixture(providers[0]!.publicKeyPem, providers[1]!.publicKeyPem)
    .map((entry, index) => ({ ...entry, endpoint: providers[index]!.endpoint }));
  const registry = createProviderRegistry(config, { allowLoopbackHttp: true });
  const input = {
    goal: request.brief,
    context: {
      jobId: request.jobId, buyerId: request.buyerId,
      productId: request.productId, deliveryDeadline: request.deliveryDeadline
    },
    policy: fixture.policy, registry,
    providers: fixture.offers.map((offer, index) => ({ providerId: offer.providerId, token: tokens[index]! })),
    buyerPrivateKey: buyer.privateKey
  };
  return { fixture, buyer, models, extractionModel, providers, registry, input };
}

describe("offline model extraction and loopback provider integration", () => {
  it("quotes without generation and executes only the selected provider: two model calls total", async () => {
    await withProviders(async ({ models, extractionModel, input, registry, buyer }) => {
      const { extraction, offers } = await collectLocalModelOffers(extractionModel.model, input);
      expect(extraction.request?.brief).toBe(input.goal);
      expect(offers?.acceptance?.agreement.providerId).toBe("provider-a");
      expect(offers?.selection.eligible).toHaveLength(2);
      expect(extractionModel.fetch).toHaveBeenCalledTimes(1);
      expect(models[0]!.fetch).not.toHaveBeenCalled();
      expect(models[1]!.fetch).not.toHaveBeenCalled();
      const acceptance = offers!.acceptance!;
      const delivery = await deliverLocalFixture(
        offers!.clients.get("provider-a")!, acceptance, registry, buyer.privateKey, 35000
      );
      expect(delivery.payload.result).toEqual(result);
      expect(delivery.payload.agreementHash).toBe(acceptance.agreementHash);
      expect(delivery.payload.inputHash).toBe(extraction.request!.inputHash);
      expect(models[0]!.fetch).toHaveBeenCalledTimes(1);
      expect(models[1]!.fetch).not.toHaveBeenCalled();
      expect(acceptance.agreement.payment.amount).toBe("2500000");
      expect(input.policy.totalBudget).toBe("5000000");
    });
  });

  it("does not execute any provider if policy blocks every quote", async () => {
    await withProviders(async ({ models, extractionModel, input }) => {
      const { offers } = await collectLocalModelOffers(extractionModel.model, {
        ...input, policy: { ...input.policy, availableBudget: "0" }
      });
      expect(offers?.acceptance).toBeNull();
      expect(offers?.selection.eligible).toHaveLength(0);
      expect(extractionModel.fetch).toHaveBeenCalledTimes(1);
      for (const provider of models) expect(provider.fetch).not.toHaveBeenCalled();
    });
  });

  it("rejects changed accepted payment terms before invoking the provider model", async () => {
    await withProviders(async ({ models, extractionModel, input, registry, buyer }) => {
      const { offers } = await collectLocalModelOffers(extractionModel.model, input);
      const accepted = offers!.acceptance!;
      const changed = hashAgreement({
        ...accepted.agreement, payment: { ...accepted.agreement.payment, amount: "4000000" }
      });
      const client = offers!.clients.get("provider-a")!;
      await expect(deliverLocalFixture(client, {
        ...accepted, agreement: changed.agreement, agreementHash: changed.hash
      }, registry, buyer.privateKey, 35000)).rejects.toThrow();
      expect(models[0]!.fetch).not.toHaveBeenCalled();
      await deliverLocalFixture(client, accepted, registry, buyer.privateKey, 35000);
      expect(models[0]!.fetch).toHaveBeenCalledTimes(1);
      expect(models[1]!.fetch).not.toHaveBeenCalled();
    });
  });

  it.each([
    [{ ...result, amount: "999" }, "stop"],
    [{ ...result, productId: "other-product" }, "stop"],
    [result, "content_filter"],
    [result, "length"]
  ])("does not deliver malformed, refused or incomplete model output", async (data, reason) => {
    await withProviders(async ({ models, extractionModel, input, registry, buyer }) => {
      const { offers } = await collectLocalModelOffers(extractionModel.model, input);
      const accepted = offers!.acceptance!;
      const client = offers!.clients.get("provider-a")!;
      await expect(deliverLocalFixture(client, accepted, registry, buyer.privateKey, 35000)).rejects.toThrow();
      // A new acceptance envelope cannot silently restart failed generation.
      await expect(deliverLocalFixture(client, accepted, registry, buyer.privateKey, 35000)).rejects.toThrow();
      expect(models[0]!.fetch).toHaveBeenCalledTimes(1);
      expect(models[1]!.fetch).not.toHaveBeenCalled();
    }, data, reason);
  });

  it("joins concurrent identical A2A acceptance messages and reuses the signed delivery", async () => {
    await withProviders(async ({ models, extractionModel, input, buyer }) => {
      const { offers } = await collectLocalModelOffers(extractionModel.model, input);
      const accepted = offers!.acceptance!;
      const now = new Date();
      const time = (delta: number) => new Date(now.getTime() + delta).toISOString().replace(/\.\d{3}Z$/, "Z");
      const signed = signEnvelope({
        protocolVersion: PROTOCOL_VERSION, extension: COMMERCE_EXTENSION,
        messageId: randomUUID(), senderId: accepted.agreement.buyerId,
        recipientId: accepted.agreement.providerId, jobId: accepted.agreement.jobId,
        offerVersion: accepted.agreement.offerVersion,
        issuedAt: time(0), expiresAt: time(120000), nonce: randomBytes(32).toString("hex"),
        kind: "ACCEPT", payload: { agreement: accepted.agreement, agreementHash: accepted.agreementHash }
      }, buyer.privateKey);
      const client = offers!.clients.get("provider-a")!;
      const send = () => client.sendMessage({
        tenant: "", metadata: undefined, configuration: undefined,
        message: fixtureMessage(JSON.stringify(signed), signed.envelope.messageId)
      });
      const [first, second] = await Promise.all([send(), send()]);
      if (!("parts" in first) || !("parts" in second)) throw new Error("Expected signed deliveries");
      expect(first.parts).toEqual(second.parts);
      expect(models[0]!.fetch).toHaveBeenCalledTimes(1);
      expect(models[1]!.fetch).not.toHaveBeenCalled();
    });
  });
});
