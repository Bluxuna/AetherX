/**
 * S6-09 demo preflight: `pnpm preflight [options]` (after `pnpm build`).
 * Read-only checks before a demo; it holds no key and sends no transaction.
 * Exit code 0 only when no check fails (`warn` and `skip` do not block), 2 on
 * a usage error. Recovery for each failure: knowledgebase/demo-preflight.md.
 *
 *   config     each process's private env file validates (S1-03 profiles);
 *              --api-env, --service-agent-env, --payment-worker-env, or
 *              AETHERX_API_ENV_FILE / AETHERX_SERVICE_AGENT_ENV_FILE /
 *              AETHERX_PAYMENT_WORKER_ENV_FILE; default .env.api,
 *              .env.service-agent, .env.payment-worker; a missing file is skipped
 *   database   AETHERX_PREFLIGHT_DATABASE_URL (schema owner): migrations and
 *              checksums, group roles, unresolved payments counted (never changed)
 *   network    Devnet RPC getGenesisHash (SOLANA_RPC_URL, else the payment
 *              worker's or API's env file, else the public Devnet RPC)
 *   account    infra/devnet/bootstrap.json (--bootstrap): payer SOL reserve,
 *              accounts, source balance >= --min-tokens base units
 *   model      settings only (--model-env, AETHERX_MODEL_ENV_FILE, or the API
 *              env file); --model-call makes ONE minimal call (needs approval)
 *   providers  --provider <url> (repeatable): /.well-known/agent-card.json;
 *              --provider-token-env <VAR> names a bearer token variable
 *
 * --offline skips the Devnet network and account checks; --json prints JSON.
 */
import { execFileSync } from "node:child_process";
import console from "node:console";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import process from "node:process";
import { URL, fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, parseEnv } from "node:util";
import {
  checkConfig, checkFunding, checkModelCall, checkModelConfig, checkNetwork, checkProvider,
  describeError, formatPreflight, preflightExitCode, preflightResult
} from "../packages/config/dist/preflight.js";
import { checkDatabase } from "../packages/db/dist/preflight.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DEFAULT_RPC = "https://api.devnet.solana.com";

let args;
try {
  args = parseArgs({
    strict: true,
    options: {
      "api-env": { type: "string" }, "service-agent-env": { type: "string" }, "payment-worker-env": { type: "string" },
      "model-env": { type: "string" }, "model-call": { type: "boolean" }, "model-host": { type: "string", multiple: true },
      provider: { type: "string", multiple: true }, "provider-token-env": { type: "string" },
      bootstrap: { type: "string" }, "min-tokens": { type: "string" },
      offline: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean" }
    }
  }).values;
} catch (error) {
  console.error(`preflight: ${error instanceof Error ? error.message : "invalid arguments"} (see the header of scripts/preflight.mjs)`);
  process.exit(2);
}
if (args.help) {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0]);
  process.exit(0);
}
if (args["min-tokens"] !== undefined && !/^(0|[1-9][0-9]{0,19})$/.test(args["min-tokens"])) {
  console.error("preflight: --min-tokens must be a base-unit integer string");
  process.exit(2);
}

/** Reads a private env file without printing it; `undefined` when absent. */
function readEnvFile(path) {
  if (!path) return undefined;
  const full = resolve(ROOT, path);
  if (!existsSync(full)) return undefined;
  const ownerOnly = (statSync(full).mode & 0o077) === 0;
  let gitIgnored;
  try {
    execFileSync("git", ["-C", ROOT, "check-ignore", "-q", full], { stdio: "ignore" });
    gitIgnored = true;
  } catch (error) {
    // 1: not ignored; anything else (outside the repository, no git): not applicable.
    gitIgnored = error?.status === 1 ? false : undefined;
  }
  return { env: parseEnv(readFileSync(full, "utf8")), ownerOnly, gitIgnored };
}

const files = {
  api: readEnvFile(args["api-env"] ?? process.env.AETHERX_API_ENV_FILE ?? ".env.api"),
  "service-agent": readEnvFile(args["service-agent-env"] ?? process.env.AETHERX_SERVICE_AGENT_ENV_FILE ?? ".env.service-agent"),
  "payment-worker": readEnvFile(args["payment-worker-env"] ?? process.env.AETHERX_PAYMENT_WORKER_ENV_FILE ?? ".env.payment-worker")
};
const results = [];

// config
for (const [processName, file] of Object.entries(files)) {
  results.push(checkConfig({ processName, env: file?.env, ownerOnly: file?.ownerOnly, gitIgnored: file?.gitIgnored }));
}

// database (read-only transactions only)
const databaseUrl = process.env.AETHERX_PREFLIGHT_DATABASE_URL;
if (!databaseUrl) {
  results.push(preflightResult("database", "skip", "AETHERX_PREFLIGHT_DATABASE_URL (schema owner URL) is not set"));
} else {
  const fromDb = createRequire(new URL("../packages/db/package.json", import.meta.url));
  const { default: pg } = await import(pathToFileURL(fromDb.resolve("pg")).href);
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5000, application_name: "aetherx-preflight" });
  client.on("error", () => undefined);
  try {
    await client.connect();
    results.push(preflightResult("database", "ok", "connected"));
    results.push(...(await checkDatabase(client)).map((r) => preflightResult(r.name, r.status, r.detail)));
  } catch (error) {
    results.push(preflightResult("database", "fail", `connection failed: ${describeError(error)}`));
  } finally {
    await client.end().catch(() => undefined);
  }
}

// network and account/funding (read-only RPC)
if (args.offline) {
  results.push(preflightResult("network.devnet", "skip", "--offline"));
  results.push(preflightResult("account.bootstrap", "skip", "--offline"));
} else {
  const solana = await import(new URL("../packages/solana/dist/index.js", import.meta.url).href);
  const rpcUrl = process.env.SOLANA_RPC_URL?.trim() || files["payment-worker"]?.env.SOLANA_RPC_URL?.trim() ||
    files.api?.env.SOLANA_RPC_URL?.trim() || DEFAULT_RPC;
  let parsed;
  try {
    parsed = new URL(rpcUrl);
  } catch {
    parsed = undefined;
  }
  if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password) {
    results.push(preflightResult("network.devnet", "fail", "SOLANA_RPC_URL must be an https URL without user:password"));
  } else {
    const rpc = solana.createJsonRpcCall(rpcUrl, { timeoutMs: 20_000 });
    const network = await checkNetwork(rpc, solana.DEVNET_GENESIS_HASH_FULL, parsed.host);
    results.push(network);
    if (network.status === "ok") {
      try {
        const bootstrapPath = resolve(ROOT, args.bootstrap ?? "infra/devnet/bootstrap.json");
        const config = solana.parseBootstrapConfig(JSON.parse(readFileSync(bootstrapPath, "utf8")));
        const mints = ["payment-worker", "api"].map((p) => files[p]?.env.SOLANA_TEST_MINT?.trim()).filter(Boolean);
        if (mints.some((mint) => mint !== config.mint)) {
          results.push(preflightResult("account.mint", "fail", "SOLANA_TEST_MINT differs from the bootstrap mint"));
        }
        const minTokens = args["min-tokens"] !== undefined ? BigInt(args["min-tokens"]) : config.minSourceBalance;
        results.push(...await checkFunding(() => solana.checkDevnetBootstrap(rpc, config), minTokens));
      } catch (error) {
        results.push(preflightResult("account.bootstrap", "fail", `bootstrap configuration not usable: ${describeError(error)}`));
      }
    } else {
      results.push(preflightResult("account.bootstrap", "skip", "network check did not pass"));
    }
  }
}

// model: configuration by default; one capped call only with --model-call
const modelFile = readEnvFile(args["model-env"] ?? process.env.AETHERX_MODEL_ENV_FILE) ?? files.api;
const modelConfig = checkModelConfig(modelFile?.env, { allowedHosts: args["model-host"] ?? [] });
results.push(modelConfig);
if (args["model-call"] && modelConfig.status === "ok") {
  const { createAzureModelClient } = await import(new URL("../packages/llm/dist/index.js", import.meta.url).href);
  const env = modelFile.env;
  let calls = 0;
  const cappedFetch = async (url, init) => {
    if (calls >= 1) throw new Error("preflight model call cap reached");
    calls += 1;
    return globalThis.fetch(url, init);
  };
  results.push(await checkModelCall(async () => {
    const client = createAzureModelClient({
      OPENAI_API_KEY: env.OPENAI_API_KEY ?? "", OPENAI_MODEL: env.OPENAI_MODEL ?? "", OPENAI_CHAT_COMPLETIONS_URL: env.OPENAI_CHAT_COMPLETIONS_URL ?? "",
      LLM_TIMEOUT_MS: "30000", LLM_MAX_OUTPUT_TOKENS: "300"
    }, { fetch: cappedFetch });
    const answer = await client.generate({
      instructions: 'Return exactly {"ok": true} and nothing else.',
      input: "preflight",
      promptVersion: "preflight:v1",
      schemaVersion: "preflight:v1",
      validator: { safeParse: (value) => value?.ok === true ? { success: true, data: value } : { success: false } }
    });
    return { durationMs: answer.durationMs };
  }));
} else if (args["model-call"]) {
  results.push(preflightResult("model.call", "fail", "not attempted: the model configuration did not pass"));
} else {
  results.push(await checkModelCall(undefined));
}

// providers
const providers = args.provider ?? [];
const tokenEnv = args["provider-token-env"];
const token = tokenEnv ? process.env[tokenEnv]?.trim() : undefined;
if (providers.length === 0) {
  results.push(preflightResult("provider", "skip", "no --provider given"));
} else {
  for (const [index, endpoint] of providers.entries()) {
    results.push(await checkProvider(endpoint, index, { fetch: globalThis.fetch, timeoutMs: 5000, token }));
  }
}

const exitCode = preflightExitCode(results);
if (args.json) {
  console.log(JSON.stringify({ checkedAt: new Date().toISOString(), exitCode, results }, null, 2));
} else {
  console.log("AetherX demo preflight (read-only: no key, no transaction, no model call unless --model-call)\n");
  console.log(formatPreflight(results));
}
process.exitCode = exitCode;
