/**
 * S7-01: creates the private files the Compose stack mounts, in a directory
 * OUTSIDE the repository (default ~/.aetherx-stack). Run from the repository root:
 *
 *   node infra/init-stack.mjs --model-env <file> [--devnet-env <file>] [--dir <path>] [--port <n>] [--origin <url>]
 *
 *   --model-env   private env file with OPENAI_API_KEY, OPENAI_MODEL,
 *                 OPENAI_CHAT_COMPLETIONS_URL, LLM_TIMEOUT_MS, LLM_MAX_OUTPUT_TOKENS
 *                 (only these five are read)
 *   --devnet-env  private env file with DEVNET_PAYER_SECRET_KEY (base58, Devnet
 *                 test payer); written as the payment worker's key file. Omit it
 *                 to run without settlement (no payment-worker profile).
 *   --port        host port for the dashboard on 127.0.0.1 (default 8080)
 *   --origin      public origin of the dashboard (default http://127.0.0.1:<port>);
 *                 an https origin when a TLS proxy serves it (S7-10)
 *
 * It generates random database passwords, the demo login credential, the
 * buyer and provider Ed25519 identity keys, and the A2A bearer tokens. Existing
 * files are kept (re-running is safe); delete one to regenerate it. Every file
 * is mode 0600 in a 0700 directory. Nothing is printed except file names.
 * Devnet and test tokens only.
 */
import console from "node:console";
import { createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { URL } from "node:url";
import { parseEnv } from "node:util";

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const dir = resolve(option("--dir") ?? join(homedir(), ".aetherx-stack"));
const modelEnv = option("--model-env");
const devnetEnv = option("--devnet-env");
const port = option("--port") ?? "8080";
if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) throw new Error("--port must be a TCP port");
const origin = option("--origin") ?? `http://127.0.0.1:${port}`;
if (!modelEnv) throw new Error("Pass --model-env <private env file with the model settings>");
const repo = realpathSync(resolve("."));
if (dir === repo || dir.startsWith(`${repo}/`)) throw new Error("Choose a directory outside the repository");
if (new URL(origin).origin !== origin) throw new Error("--origin must be a bare origin such as https://demo.example.org");

const stack = JSON.parse(readFileSync("infra/stack.json", "utf8"));
const bootstrap = JSON.parse(readFileSync("infra/devnet/bootstrap.json", "utf8"));
mkdirSync(dir, { recursive: true, mode: 0o700 });
chmodSync(dir, 0o700);

const written = [];
function put(name, make) {
  const path = join(dir, name);
  if (existsSync(path)) {
    chmodSync(path, 0o600);
    return readFileSync(path, "utf8").trim();
  }
  const value = make();
  writeFileSync(path, `${value}\n`, { mode: 0o600 });
  written.push(name);
  return value;
}
function readPrivateEnv(path, label) {
  if ((statSync(path).mode & 0o077) !== 0) throw new Error(`${label} must be private (mode 0600)`);
  return parseEnv(readFileSync(path, "utf8"));
}
const secret = () => randomBytes(24).toString("hex");
const token = () => randomBytes(32).toString("hex");
function identity(name) {
  const pem = put(name, () => generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString().trim());
  put(`${name}_public`, () => createPublicKey(pem).export({ type: "spki", format: "pem" }).toString().trim());
}

const passwords = {
  admin: put("postgres_admin_password", secret),
  api: put("db_api_password", secret),
  worker: put("db_worker_password", secret),
  provider: put("db_provider_password", secret)
};
const demoCredential = put("demo_credential", () => randomBytes(18).toString("base64url"));
identity("buyer_identity");
for (const provider of stack.providers) {
  const name = provider.providerId.replace(/-/g, "_");
  identity(`${name}_identity`);
  put(`${name}_token`, token);
}

const model = readPrivateEnv(modelEnv, "--model-env");
const modelVars = ["OPENAI_API_KEY", "OPENAI_MODEL", "OPENAI_CHAT_COMPLETIONS_URL", "LLM_TIMEOUT_MS", "LLM_MAX_OUTPUT_TOKENS"];
for (const name of modelVars) if (!model[name]) throw new Error(`${name} is missing from --model-env`);
const modelLines = modelVars.map((name) => `${name}=${model[name]}`);
const solana = [
  "SOLANA_NETWORK=devnet", "SOLANA_RPC_URL=https://api.devnet.solana.com",
  `SOLANA_GENESIS_HASH=${stack.payment.genesisHash}`, `SOLANA_TEST_MINT=${stack.payment.mint}`
];
const db = (login, password) => `DATABASE_URL=postgresql://${login}:${password}@postgres:5432/aetherx`;
const envFile = (name, lines) => {
  writeFileSync(join(dir, name), `${lines.join("\n")}\n`, { mode: 0o600 });
  chmodSync(join(dir, name), 0o600);
};
envFile("api.env", [db("aetherx_api_login", passwords.api), ...modelLines, `DEMO_CREDENTIAL=${demoCredential}`, ...solana]);
envFile("service-agent.env", [db("aetherx_provider_login", passwords.provider), ...modelLines]);
// The path inside the worker container where Compose mounts the key (the same value Compose sets).
envFile("payment-worker.env", [db("aetherx_worker_login", passwords.worker), ...solana, "PAYMENT_KEY_FILE=/run/secrets/payment_key"]);

let paymentKey = join(dir, "payment_key");
if (devnetEnv) {
  const secretKey = readPrivateEnv(devnetEnv, "--devnet-env").DEVNET_PAYER_SECRET_KEY;
  if (!secretKey) throw new Error("DEVNET_PAYER_SECRET_KEY is missing from --devnet-env");
  put("payment_key", () => JSON.stringify([...base58Decode(secretKey)]));
  if (JSON.parse(readFileSync(paymentKey, "utf8")).length !== 64) throw new Error("The payer secret is not 64 bytes");
} else if (!existsSync(paymentKey)) {
  // Placeholder so Compose can resolve the secret; the worker refuses it, so do not start that profile.
  put("payment_key", () => "not a key: run init-stack with --devnet-env to enable settlement");
}

envFile("compose.env", [
  `AETHERX_STACK_DIR=${dir}`,
  `AETHERX_POSTGRES_ADMIN_PASSWORD_FILE=${join(dir, "postgres_admin_password")}`,
  `AETHERX_PAYMENT_KEY_FILE=${paymentKey}`,
  `AETHERX_PAYMENT_WORKER_ENV_FILE=${join(dir, "payment-worker.env")}`,
  `AETHERX_PUBLIC_ORIGIN=${origin}`,
  `AETHERX_HTTP_PORT=${port}`
]);
if (bootstrap.mint !== stack.payment.mint || bootstrap.payer !== stack.payment.payer) {
  throw new Error("infra/stack.json and infra/devnet/bootstrap.json name different mints or payers");
}
console.log(`Stack files in ${dir}`);
console.log(`New: ${written.length ? written.join(", ") : "none (all kept)"}; env files rewritten: api.env, service-agent.env, payment-worker.env, compose.env`);
console.log(`Demo login credential: in ${join(dir, "demo_credential")} (not printed)`);

function base58Decode(text) {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let value = 0n;
  for (const char of text) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) throw new Error("DEVNET_PAYER_SECRET_KEY is not base58");
    value = value * 58n + BigInt(digit);
  }
  const bytes = [];
  while (value > 0n) { bytes.unshift(Number(value % 256n)); value /= 256n; }
  for (const char of text) { if (char !== "1") break; bytes.unshift(0); }
  return Uint8Array.from(bytes);
}
