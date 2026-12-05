import { createAzureModelClient, ModelClientError } from "./client.js";
import type { OutputValidator } from "./client.js";

export interface SmokeContent {
  productId: string;
  ka: string;
  en: string;
}

/** Explicitly invoked only; routine tests inject fetch and cannot contact Azure. */
export async function runAzureSmoke(
  env: Readonly<Record<string, string | undefined>>,
  validator: OutputValidator<SmokeContent>,
  dependencies: { fetch?: typeof globalThis.fetch } = {}
) {
  const model = "DeepSeek-V4-Pro";
  const endpoint = "https://supernovadevs.services.ai.azure.com/openai/v1/chat/completions";
  if (env.OPENAI_MODEL?.trim() !== model || env.OPENAI_CHAT_COMPLETIONS_URL?.trim() !== endpoint) {
    throw new ModelClientError("configuration");
  }
  // Ignore wider environment settings: the smoke permission caps output at 300.
  const client = createAzureModelClient({
    OPENAI_API_KEY: env.OPENAI_API_KEY ?? "",
    OPENAI_MODEL: model,
    OPENAI_CHAT_COMPLETIONS_URL: endpoint,
    LLM_TIMEOUT_MS: "30000",
    LLM_MAX_OUTPUT_TOKENS: "300"
  }, dependencies);
  const result = await client.generate({
    instructions: 'Return exactly productId, ka and en as JSON. productId must be "ceramic-mug". ' +
      "Write one short factual Georgian sentence in ka and one English sentence in en. Do not add claims.",
    input: "Product: ceramic-mug. Handmade ceramic mug, 300 ml, blue glaze, dishwasher-safe.",
    promptVersion: "model-smoke:v1",
    schemaVersion: "product-content:v1",
    validator
  });
  if (result.data.productId !== "ceramic-mug" ||
    !/\p{Script=Georgian}/u.test(result.data.ka) || !/[A-Za-z]/.test(result.data.en)) {
    throw new ModelClientError("invalid_output");
  }
  // Never include raw content, input, endpoint, credentials or provider error text.
  return {
    passed: true,
    model,
    promptVersion: result.promptVersion,
    schemaVersion: result.schemaVersion,
    outputTokenLimit: 300,
    durationMs: Math.round(result.durationMs),
    usage: result.usage,
    checks: { validSchema: true, matchingProduct: true, georgianScript: true, englishLetters: true },
    quality: "Structural/script checks only; human bilingual review remains pending."
  };
}
