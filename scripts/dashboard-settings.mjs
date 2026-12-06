/** SC-38 local orchestration helpers. Never read a payment key here. */
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { parseEnv } from "node:util";
import { DEVNET_GENESIS_HASH } from "../packages/protocol/dist/index.js";
import { deriveBootstrapAccounts, parseBootstrapConfig, TOKEN_PROGRAM_ID } from "../packages/solana/dist/index.js";

export const ROOT = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
export const MODEL_NAMES = ["OPENAI_API_KEY", "OPENAI_MODEL", "OPENAI_CHAT_COMPLETIONS_URL", "LLM_TIMEOUT_MS", "LLM_MAX_OUTPUT_TOKENS"];

export function privateFile(path, label, requireIgnored = false) {
  try {
    if (!isAbsolute(path) || !lstatSync(path).isFile() || statSync(path).size > 32_768 ||
      (statSync(path).mode & 0o077) !== 0) throw new Error("invalid");
    const real = realpathSync(path);
    if (requireIgnored && real.startsWith(ROOT + sep)) execFileSync("git", ["check-ignore", "-q", "--", real], { cwd: ROOT, stdio: "ignore" });
    return readFileSync(real, "utf8");
  } catch { throw new Error(`${label} must be a regular owner-only private file; repository files must be git-ignored`); }
}

export function privateState(path) {
  try {
    if (!isAbsolute(path) || !lstatSync(path).isDirectory() || (statSync(path).mode & 0o077) !== 0) throw new Error("invalid");
    const real = realpathSync(path);
    if (real === ROOT || real.startsWith(ROOT + sep)) throw new Error("repository state");
    return real;
  } catch { throw new Error("State directory must be outside the repository, regular and owner-only (0700)"); }
}

export function stateJson(directory, name) {
  try { return JSON.parse(privateFile(join(privateState(directory), name), "Runtime state")); }
  catch { throw new Error("Runtime state is missing, unsafe or invalid; run dashboard:setup without deleting existing financial state"); }
}

export function modelEnvironment(path) {
  const env = parseEnv(privateFile(path, "Model environment", true));
  return Object.fromEntries(MODEL_NAMES.map((name) => [name, env[name] ?? ""]));
}

export function workerEnvironment(path) {
  const env = parseEnv(privateFile(path, "Payment-worker environment", true));
  if (Object.keys(env).some((name) => /^(OPENAI_|LLM_)|^DEMO_CREDENTIAL$|^DEVNET_.*SECRET/.test(name))) {
    throw new Error("Payment-worker environment must not contain model/login credentials or env-encoded private keys");
  }
  return env;
}

export function childEnvironment(config) {
  // Never inherit NODE_OPTIONS, shared private env files, model/payment keys,
  // database administrator credentials or fixture opt-ins into child processes.
  return { ...config };
}

export async function bootstrapPins() {
  const bootstrap = parseBootstrapConfig(JSON.parse(readFileSync(join(ROOT, "infra/devnet/bootstrap.json"), "utf8")));
  const accounts = await deriveBootstrapAccounts(bootstrap);
  return {
    bootstrap,
    payment: { network: "devnet", genesisHash: DEVNET_GENESIS_HASH, tokenProgram: TOKEN_PROGRAM_ID,
      mint: bootstrap.mint, decimals: bootstrap.decimals, payer: bootstrap.payer, sourceTokenAccount: accounts.sourceTokenAccount },
    destination: { recipientOwner: bootstrap.recipientOwner, recipientTokenAccount: accounts.recipientTokenAccount }
  };
}
