import { describe, expect, it, vi } from "vitest";
import { createAzureModelClient, liveModelEnabled, ModelClientError } from "../src/index.js";
import type { ModelEnvironment, ModelRequest } from "../src/index.js";

const env: ModelEnvironment = {
  OPENAI_API_KEY: "fake-azure-key-do-not-log",
  OPENAI_MODEL: "DeepSeek-V4-Pro",
  OPENAI_CHAT_COMPLETIONS_URL: "https://supernovadevs.services.ai.azure.com/openai/v1/chat/completions",
  LLM_TIMEOUT_MS: "30000",
  LLM_MAX_OUTPUT_TOKENS: "1500"
};
const request: ModelRequest<{ ka: string; en: string }> = {
  instructions: "Return Georgian and English descriptions with ka and en fields.",
  input: "Blue ceramic mug, 300 ml.",
  promptVersion: "content:v1",
  schemaVersion: "bilingual:v1",
  validator: {
    safeParse(value: unknown) {
      if (typeof value !== "object" || value === null) return { success: false };
      const v = value as Record<string, unknown>;
      return Object.keys(v).length === 2 && typeof v.ka === "string" && v.ka.trim() !== "" &&
        typeof v.en === "string" && v.en.trim() !== ""
        ? { success: true, data: { ka: v.ka, en: v.en } } : { success: false };
    }
  }
};

function payload() {
  return {
    choices: [{
      finish_reason: "stop",
      message: { role: "assistant", content: JSON.stringify({ ka: "ჭიქა", en: "Mug" }) }
    }],
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 }
  };
}
function transport(body: unknown = payload(), status = 200) {
  return vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json" }
  }));
}

describe("offline Azure model client", () => {
  it("does not contact a model at construction or enable application startup", () => {
    const fetch = transport();
    createAzureModelClient(env, { fetch });
    expect(fetch).not.toHaveBeenCalled();
    expect(liveModelEnabled).toBe(false);
  });

  it("uses the exact endpoint once with bearer auth, JSON mode and bounded output", async () => {
    const fetch = transport();
    const result = await createAzureModelClient(env, { fetch }).generate(request);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = fetch.mock.calls[0]!;
    expect(url).toBe(env.OPENAI_CHAT_COMPLETIONS_URL);
    expect(options).toMatchObject({
      method: "POST", redirect: "error", credentials: "omit",
      headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` }
    });
    const body = JSON.parse(options!.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({
      model: "DeepSeek-V4-Pro", max_tokens: 1500,
      response_format: { type: "json_object" }, stream: false
    });
    expect(JSON.stringify(body)).not.toContain(env.OPENAI_API_KEY);
    expect(body).not.toHaveProperty("tools");
    expect(result).toMatchObject({
      data: { ka: "ჭიქა", en: "Mug" }, model: env.OPENAI_MODEL,
      promptVersion: "content:v1", schemaVersion: "bilingual:v1",
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 }
    });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it.each([
    "http://supernovadevs.services.ai.azure.com/openai/v1/chat/completions",
    "https://attacker.test/openai/v1/chat/completions",
    "https://supernovadevs.services.ai.azure.com.attacker.test/openai/v1/chat/completions",
    `${env.OPENAI_CHAT_COMPLETIONS_URL}?key=secret`,
    `${env.OPENAI_CHAT_COMPLETIONS_URL}#secret`,
    `${env.OPENAI_CHAT_COMPLETIONS_URL}?`,
    `${env.OPENAI_CHAT_COMPLETIONS_URL}#`,
    "https://user:secret@supernovadevs.services.ai.azure.com/openai/v1/chat/completions",
    "https://supernovadevs.services.ai.azure.com/openai/v1",
    "https://supernovadevs.services.ai.azure.com:8443/openai/v1/chat/completions"
  ])("rejects unsafe endpoint %s before calling fetch", (url) => {
    const fetch = transport();
    expect(() => createAzureModelClient({ ...env, OPENAI_CHAT_COMPLETIONS_URL: url }, { fetch }))
      .toThrow("configuration");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["OPENAI_API_KEY", ""], ["OPENAI_API_KEY", "REPLACE_KEY"], ["OPENAI_API_KEY", "key\r\nx"],
    ["OPENAI_MODEL", "model with spaces"], ["OPENAI_MODEL", "sk-secret"],
    ["LLM_TIMEOUT_MS", "99"], ["LLM_TIMEOUT_MS", "120001"], ["LLM_TIMEOUT_MS", "1e3"],
    ["LLM_MAX_OUTPUT_TOKENS", "0"], ["LLM_MAX_OUTPUT_TOKENS", "4097"]
  ])("rejects invalid %s", (name, value) => {
    expect(() => createAzureModelClient({ ...env, [name]: value })).toThrow("configuration");
  });

  it("copies configuration instead of observing later mutation", async () => {
    const mutable = { ...env };
    const fetch = transport();
    const client = createAzureModelClient(mutable, { fetch });
    mutable.OPENAI_CHAT_COMPLETIONS_URL = "https://attacker.test";
    mutable.OPENAI_API_KEY = "other";
    await client.generate(request);
    expect(fetch.mock.calls[0]![0]).toBe(env.OPENAI_CHAT_COMPLETIONS_URL);
  });

  it.each([
    { input: "" }, { input: "x".repeat(16385) }, { instructions: "x".repeat(8193) },
    { input: env.OPENAI_API_KEY }, { instructions: env.OPENAI_API_KEY }, { promptVersion: "" }
  ])("rejects unsafe or oversized input without a request: %j", async (override) => {
    const fetch = transport();
    await expect(createAzureModelClient(env, { fetch }).generate({ ...request, ...override }))
      .rejects.toMatchObject({ code: "input" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([401, 429, 500])("does not retry or expose provider errors (%s)", async (status) => {
    const fetch = transport({ error: env.OPENAI_API_KEY }, status);
    try {
      await createAzureModelClient(env, { fetch }).generate(request);
      throw new Error("Expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(ModelClientError);
      expect(error).toMatchObject({ code: "http", status });
      expect(String(error)).not.toContain(env.OPENAI_API_KEY);
      expect(error).not.toHaveProperty("cause");
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("redacts transport exceptions", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => { throw new Error(env.OPENAI_API_KEY); });
    await expect(createAzureModelClient(env, { fetch }).generate(request))
      .rejects.toThrow("Model request failed: transport");
  });

  it.each([
    ["content_filter", "refusal"], ["length", "incomplete"], ["tool_calls", "incomplete"]
  ])("rejects finish reason %s", async (reason, code) => {
    const body = payload();
    body.choices[0]!.finish_reason = reason;
    await expect(createAzureModelClient(env, { fetch: transport(body) }).generate(request))
      .rejects.toMatchObject({ code });
  });

  it("rejects explicit refusal", async () => {
    const body = payload();
    Object.assign(body.choices[0]!.message, { refusal: "No" });
    await expect(createAzureModelClient(env, { fetch: transport(body) }).generate(request))
      .rejects.toMatchObject({ code: "refusal" });
  });

  it.each(["not JSON", "[]", '{"ka":"","en":"text"}', '{"ka":"text","en":"text","budget":"999"}'])(
    "validates output independently: %s", async (content) => {
      const body = payload();
      body.choices[0]!.message.content = content;
      await expect(createAzureModelClient(env, { fetch: transport(body) }).generate(request))
        .rejects.toMatchObject({ code: "invalid_output" });
    }
  );

  it("redacts validator exceptions", async () => {
    await expect(createAzureModelClient(env, { fetch: transport() }).generate({
      ...request, validator: { safeParse() { throw new Error(env.OPENAI_API_KEY); } }
    })).rejects.toThrow("Model request failed: invalid_output");
  });

  it.each([{}, { choices: [] }, { choices: payload().choices, usage: { prompt_tokens: -1 } }])(
    "rejects malformed response %j", async (body) => {
      await expect(createAzureModelClient(env, { fetch: transport(body) }).generate(request))
        .rejects.toMatchObject({ code: "invalid_response" });
    }
  );

  it("reports missing usage honestly", async () => {
    const body = { choices: payload().choices };
    const result = await createAzureModelClient(env, { fetch: transport(body) }).generate(request);
    expect(result.usage).toBeNull();
  });

  it("rejects oversized and invalid JSON response bodies", async () => {
    for (const [body, code] of [["x".repeat(128 * 1024 + 1), "response_limit"], ["invalid", "invalid_response"]]) {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(body));
      await expect(createAzureModelClient(env, { fetch }).generate(request)).rejects.toMatchObject({ code });
    }
  });

  it("times out and aborts a stalled fetch even if the transport ignores abort", async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise(() => undefined));
      const promise = createAzureModelClient({ ...env, LLM_TIMEOUT_MS: "100" }, { fetch }).generate(request);
      const assertion = expect(promise).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(100);
      await assertion;
      expect(fetch.mock.calls[0]![1]!.signal!.aborted).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("includes stalled body reads in the deadline", async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(new ReadableStream()));
      const promise = createAzureModelClient({ ...env, LLM_TIMEOUT_MS: "100" }, { fetch }).generate(request);
      const assertion = expect(promise).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(100);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
});
