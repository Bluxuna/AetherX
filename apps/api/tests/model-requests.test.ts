import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createAzureModelClient } from "@aetherx/llm";
import { createProviderRegistry, hashContentInput } from "@aetherx/protocol";
import { providerRegistryFixture, selectionScenarioFixture } from "@aetherx/test-support";
import { collectLocalModelOffers, extractServiceRequest } from "../src/model-requests.js";

function fakeModel(data: unknown, status = 200) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({
    choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(data) } }],
    usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
  }), { status }));
  const model = createAzureModelClient({
    OPENAI_API_KEY: "fake-extraction-key", OPENAI_MODEL: "DeepSeek-V4-Pro",
    OPENAI_CHAT_COMPLETIONS_URL: "https://supernovadevs.services.ai.azure.com/openai/v1/chat/completions",
    LLM_TIMEOUT_MS: "1000", LLM_MAX_OUTPUT_TOKENS: "300"
  }, { fetch });
  return { model, fetch };
}

function context() {
  const fixture = selectionScenarioFixture(new Date());
  return {
    jobId: fixture.request.jobId, buyerId: fixture.request.buyerId,
    productId: fixture.request.productId, deliveryDeadline: fixture.request.deliveryDeadline
  };
}

describe("model request extraction", () => {
  it("preserves source facts and caller IDs instead of letting the model rewrite terms", async () => {
    const { model, fetch } = fakeModel({ status: "ready", serviceId: "product-content" });
    const goal = "Georgian and English text for this blue mug, 300 ml. Budget must come from my settings.";
    const trusted = context();
    const result = await extractServiceRequest(model, { goal, context: trusted });
    expect(result.request).toEqual({
      ...trusted, brief: goal, serviceId: "product-content", outputSchemaVersion: "product-content:v1",
      inputHash: hashContentInput({
        productId: trusted.productId, brief: goal, serviceId: "product-content", outputSchemaVersion: "product-content:v1"
      })
    });
    expect(Object.isFrozen(result.request)).toBe(true);
    expect(result.request).not.toHaveProperty("payment");
    expect(fetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetch.mock.calls[0]![1]!.body as string);
    expect(body.messages[1].content).toBe(goal);
    expect(JSON.stringify(body)).not.toContain(trusted.jobId);
    expect(JSON.stringify(body)).not.toContain(trusted.buyerId);
  });

  it.each([
    { status: "clarification", question: "Which product facts should I use?" },
    { status: "unsupported", reason: "Only bilingual product content is supported." }
  ])("stops without providers for %j", async (intent) => {
    const { model, fetch } = fakeModel(intent);
    const fixture = selectionScenarioFixture(new Date());
    const buyer = generateKeyPairSync("ed25519");
    const publicKey = buyer.publicKey.export({ type: "spki", format: "pem" }).toString();
    const otherKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
    const registry = createProviderRegistry(providerRegistryFixture(publicKey, otherKey));
    const globalFetch = vi.spyOn(globalThis, "fetch");
    try {
      const result = await collectLocalModelOffers(model, {
        goal: "Help me", context: context(), policy: fixture.policy,
        registry, providers: [], buyerPrivateKey: buyer.privateKey
      });
      expect(result.extraction.outcome).toEqual(intent);
      expect(result.extraction.request).toBeNull();
      expect(result.offers).toBeNull();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(globalFetch).not.toHaveBeenCalled();
    } finally {
      globalFetch.mockRestore();
    }
  });

  it.each(["", " ", "x".repeat(8001), "\ud800"])("rejects invalid goal before model invocation", async (goal) => {
    const { model, fetch } = fakeModel({ status: "ready", serviceId: "product-content" });
    await expect(extractServiceRequest(model, { goal, context: context() })).rejects.toMatchObject({ code: "input" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects an expired trusted deadline before a model call", async () => {
    const { model, fetch } = fakeModel({ status: "ready", serviceId: "product-content" });
    await expect(extractServiceRequest(model, {
      goal: "Write bilingual mug text",
      context: { ...context(), deliveryDeadline: "2020-01-01T00:00:00Z" }
    })).rejects.toMatchObject({ code: "input" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { status: "ready", serviceId: "product-content", budget: "99999" },
    { status: "ready", serviceId: "product-content", recipient: "attacker" },
    // S1-07: a model-supplied provider URL or card location is not a field the model may return.
    { status: "ready", serviceId: "product-content", endpoint: "https://attacker.example/a2a" },
    { status: "ready", serviceId: "product-content", agentCardUrl: "https://attacker.example/.well-known/agent-card.json" },
    { status: "ready", serviceId: "product-content", brief: "invented facts" },
    { status: "ready", serviceId: "shell" },
    { status: "clarification", question: "" }
  ])("rejects model authority or unsupported fields: %j", async (data) => {
    const { model, fetch } = fakeModel(data);
    await expect(extractServiceRequest(model, { goal: "Write bilingual mug text", context: context() }))
      .rejects.toMatchObject({ code: "invalid_output" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("propagates bounded model failure without a retry", async () => {
    const { model, fetch } = fakeModel({}, 429);
    await expect(extractServiceRequest(model, { goal: "Write bilingual mug text", context: context() }))
      .rejects.toMatchObject({ code: "http", status: 429 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not return a dispatchable request if its deadline passes during extraction", async () => {
    const { model, fetch } = fakeModel({ status: "ready", serviceId: "product-content" });
    const trusted = context();
    let ticks = 0;
    await expect(extractServiceRequest(model, {
      goal: "Write bilingual mug text", context: trusted
    }, () => new Date(ticks++ === 0 ? Date.now() : Date.parse(trusted.deliveryDeadline))))
      .rejects.toMatchObject({ code: "invalid_output" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
