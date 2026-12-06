/**
 * Shared by the opt-in live tests (S4-10/S4-11 evaluation, S4-12 workflow):
 * reads only the five model variables from the git-ignored, owner-only env
 * file and counts every request. Never prints a value from the file.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { parseEnv } from "node:util";
import type { ModelEnvironment } from "@aetherx/llm";

export const APPROVED_MODEL = "DeepSeek-V4-Pro";
export const APPROVED_ENDPOINT = "https://supernovadevs.services.ai.azure.com/openai/v1/chat/completions";
/** SC-29: at most 1500 output tokens per call. */
export const MAX_OUTPUT_TOKENS = 1500;

export function modelEnvironment(path: string): ModelEnvironment {
  execFileSync("git", ["check-ignore", "-q", path], { stdio: "ignore" });
  if ((statSync(path).mode & 0o077) !== 0) throw new Error("the model env file must be readable by its owner only");
  const env = parseEnv(readFileSync(path, "utf8"));
  if (env["OPENAI_MODEL"]?.trim() !== APPROVED_MODEL || env["OPENAI_CHAT_COMPLETIONS_URL"]?.trim() !== APPROVED_ENDPOINT) {
    throw new Error(`the model env file must name ${APPROVED_MODEL} at the approved endpoint`);
  }
  const limit = Number(env["LLM_MAX_OUTPUT_TOKENS"] ?? MAX_OUTPUT_TOKENS);
  return {
    OPENAI_API_KEY: env["OPENAI_API_KEY"] ?? "",
    OPENAI_MODEL: APPROVED_MODEL,
    OPENAI_CHAT_COMPLETIONS_URL: APPROVED_ENDPOINT,
    // A timed-out call is still spent and never retried, so allow slow answers.
    LLM_TIMEOUT_MS: "90000",
    LLM_MAX_OUTPUT_TOKENS: String(Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, MAX_OUTPUT_TOKENS) : MAX_OUTPUT_TOKENS)
  };
}

/** A transport that sends at most `cap` requests, then refuses before any network use. */
export function countingFetch(cap: number, inner: typeof globalThis.fetch = globalThis.fetch) {
  let sent = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    if (sent >= cap) throw new Error("model call cap reached");
    sent += 1;
    return inner(input, init);
  };
  return { fetch, sent: () => sent };
}
