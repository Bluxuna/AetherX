import { describe, expect, it, vi } from "vitest";
import { resultSchema } from "../../protocol/src/index.js";
import { runAzureSmoke } from "../src/smoke.js";

const env = {
  OPENAI_API_KEY: "fake-smoke-key-not-for-output",
  OPENAI_MODEL: "DeepSeek-V4-Pro",
  OPENAI_CHAT_COMPLETIONS_URL: "https://supernovadevs.services.ai.azure.com/openai/v1/chat/completions",
  LLM_MAX_OUTPUT_TOKENS: "4096"
};
function transport(content: unknown = { productId: "ceramic-mug", ka: "ლურჯი კერამიკული ჭიქა.", en: "Blue ceramic mug." }) {
  return vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
    choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(content) } }],
    usage: { prompt_tokens: 50, completion_tokens: 40, total_tokens: 90 }
  })));
}

describe("opt-in Azure smoke runner (offline tests)", () => {
  it("makes one capped request and returns only a secret-free structural report", async () => {
    const fetch = transport();
    const report = await runAzureSmoke(env, resultSchema, { fetch });
    expect(fetch).toHaveBeenCalledTimes(1);
    const options = fetch.mock.calls[0]![1]!;
    expect(JSON.parse(options.body as string)).toMatchObject({ model: env.OPENAI_MODEL, max_tokens: 300 });
    expect(report).toMatchObject({ passed: true, outputTokenLimit: 300, usage: { totalTokens: 90 } });
    const output = JSON.stringify(report);
    expect(output).not.toContain(env.OPENAI_API_KEY);
    expect(output).not.toContain("ლურჯი");
    expect(output).not.toContain(env.OPENAI_CHAT_COMPLETIONS_URL);
  });

  it.each([
    { OPENAI_MODEL: "other-model" },
    { OPENAI_CHAT_COMPLETIONS_URL: "https://other.services.ai.azure.com/openai/v1/chat/completions" },
    { OPENAI_API_KEY: "" }
  ])("rejects unsafe configuration before any call: %j", async (override) => {
    const fetch = transport();
    await expect(runAzureSmoke({ ...env, ...override }, resultSchema, { fetch }))
      .rejects.toMatchObject({ code: "configuration" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { productId: "other", ka: "ჭიქა", en: "Mug" },
    { productId: "ceramic-mug", ka: "Mug", en: "Mug" },
    { productId: "ceramic-mug", ka: "ჭიქა", en: "ჭიქა" },
    { productId: "ceramic-mug", ka: "ჭიქა", en: "Mug", budget: "999" }
  ])("rejects wrong identifiers, scripts or extra fields: %j", async (content) => {
    const fetch = transport(content);
    await expect(runAzureSmoke(env, resultSchema, { fetch })).rejects.toMatchObject({ code: "invalid_output" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("never retries authentication failure", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(env.OPENAI_API_KEY, { status: 401 }));
    await expect(runAzureSmoke(env, resultSchema, { fetch })).rejects.toMatchObject({ code: "http", status: 401 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
