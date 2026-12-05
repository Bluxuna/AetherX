import process from "node:process";
import console from "node:console";
import { resultSchema } from "../protocol/dist/index.js";
import { ModelClientError } from "./dist/client.js";
import { runAzureSmoke } from "./dist/smoke.js";

// Opt-in command only. No dotenv autoload, retries, provider tasks, or payments.
try {
  const report = await runAzureSmoke({
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OPENAI_MODEL: process.env.OPENAI_MODEL,
    OPENAI_CHAT_COMPLETIONS_URL: process.env.OPENAI_CHAT_COMPLETIONS_URL
  }, resultSchema);
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  const failure = error instanceof ModelClientError
    ? { code: error.code, ...(error.status === undefined ? {} : { status: error.status }) }
    : { code: "unexpected" };
  console.log(JSON.stringify({ passed: false, error: failure, outputTokenLimit: 300 }, null, 2));
  process.exitCode = 1;
}
