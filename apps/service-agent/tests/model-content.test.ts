import { describe, expect, it, vi } from "vitest";
import { createAzureModelClient } from "@aetherx/llm";
import { hashAgreement, hashContentInput } from "@aetherx/protocol";
import { selectionScenarioFixture } from "@aetherx/test-support";
import { createProviderContentGenerator } from "../src/model-content.js";

const content = { productId: "ceramic-mug", ka: "ლურჯი კერამიკული ჭიქა.", en: "Blue ceramic mug." };
function fakeModel(data: unknown = content, status = 200) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({
    choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(data) } }]
  }), { status }));
  const model = createAzureModelClient({
    OPENAI_API_KEY: "fake-provider-key", OPENAI_MODEL: "DeepSeek-V4-Pro",
    OPENAI_CHAT_COMPLETIONS_URL: "https://supernovadevs.services.ai.azure.com/openai/v1/chat/completions",
    LLM_TIMEOUT_MS: "1000", LLM_MAX_OUTPUT_TOKENS: "300"
  }, { fetch });
  return { model, fetch };
}

function inputs() {
  const fixture = selectionScenarioFixture(new Date());
  const request = { ...fixture.request };
  request.inputHash = hashContentInput({
    serviceId: request.serviceId, productId: request.productId,
    brief: request.brief, outputSchemaVersion: request.outputSchemaVersion
  });
  const accepted = hashAgreement({
    ...fixture.offers[0]!, inputHash: request.inputHash,
    protocolVersion: "1", agreementNonce: "ab".repeat(32)
  });
  return { request, acceptance: { agreement: accepted.agreement, agreementHash: accepted.hash } };
}

describe("selected provider model execution", () => {
  it("sends only the product ID and brief, not agreement, policy or payment fields", async () => {
    const { model, fetch } = fakeModel();
    const generator = createProviderContentGenerator("provider-a", model);
    const { request, acceptance } = inputs();
    const result = await generator(request, acceptance);
    expect(result).toEqual(content);
    expect(Object.isFrozen(result)).toBe(true);
    const body = JSON.parse(fetch.mock.calls[0]![1]!.body as string);
    expect(JSON.parse(body.messages[1].content)).toEqual({ productId: request.productId, brief: request.brief });
    expect(JSON.stringify(body)).not.toContain(acceptance.agreementHash);
    expect(JSON.stringify(body)).not.toContain(acceptance.agreement.payment.recipientTokenAccount);
    expect(JSON.stringify(body)).not.toContain(acceptance.agreement.payment.amount);
  });

  it("joins concurrent generation and returns the same result on retry without another call", async () => {
    const { model, fetch } = fakeModel();
    const generator = createProviderContentGenerator("provider-a", model);
    const { request, acceptance } = inputs();
    const [first, second] = await Promise.all([generator(request, acceptance), generator(request, acceptance)]);
    expect(first).toBe(second);
    expect(await generator(request, acceptance)).toBe(first);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("caches model failures instead of issuing another chargeable request", async () => {
    const { model, fetch } = fakeModel({}, 500);
    const generator = createProviderContentGenerator("provider-a", model);
    const { request, acceptance } = inputs();
    await expect(generator(request, acceptance)).rejects.toMatchObject({ code: "http" });
    await expect(generator(request, acceptance)).rejects.toMatchObject({ code: "http" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not run an unselected provider model", async () => {
    const { model, fetch } = fakeModel();
    const { request, acceptance } = inputs();
    await expect(createProviderContentGenerator("provider-b", model)(request, acceptance))
      .rejects.toMatchObject({ code: "input" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["brief", "inputHash", "jobId", "deadline", "agreementHash"])(
    "blocks mismatched %s before model invocation", async (field) => {
      const { model, fetch } = fakeModel();
      const generator = createProviderContentGenerator("provider-a", model);
      const { request, acceptance } = inputs();
      if (field === "brief") request.brief = "Changed facts";
      if (field === "inputHash") request.inputHash = "ef".repeat(32);
      if (field === "jobId") request.jobId = "other-job";
      if (field === "deadline") request.deliveryDeadline = "2020-01-01T00:00:00Z";
      if (field === "agreementHash") acceptance.agreementHash = "ef".repeat(32);
      await expect(generator(request, acceptance)).rejects.toMatchObject({ code: "input" });
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it.each([
    { ...content, productId: "wrong-product" },
    { ...content, recipient: "attacker" },
    { ...content, ka: "" },
    { ...content, en: "x".repeat(4001) }
  ])("rejects invalid generated output %j", async (data) => {
    const { model, fetch } = fakeModel(data);
    const generator = createProviderContentGenerator("provider-a", model);
    const { request, acceptance } = inputs();
    await expect(generator(request, acceptance)).rejects.toMatchObject({ code: "invalid_output" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rechecks the delivery deadline after generation", async () => {
    const { model, fetch } = fakeModel();
    const { request, acceptance } = inputs();
    let ticks = 0;
    const now = () => new Date(ticks++ === 0 ? Date.now() : Date.parse(request.deliveryDeadline));
    const generator = createProviderContentGenerator("provider-a", model, now);
    await expect(generator(request, acceptance)).rejects.toMatchObject({ code: "invalid_output" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects a different accepted hash for an already executed job", async () => {
    const { model, fetch } = fakeModel();
    const generator = createProviderContentGenerator("provider-a", model);
    const { request, acceptance } = inputs();
    await generator(request, acceptance);
    const changed = hashAgreement({
      ...acceptance.agreement, agreementNonce: "ef".repeat(32),
      payment: { ...acceptance.agreement.payment, amount: "4000000" }
    });
    await expect(generator(request, { agreement: changed.agreement, agreementHash: changed.hash }))
      .rejects.toMatchObject({ code: "input" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
