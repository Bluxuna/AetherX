/**
 * SC-38 explicit-start local live stack. Separate API, two providers and
 * payment worker; shared persistent database, never the fixture database.
 * Starting this command requires separate approval for live operations.
 */
import { fork } from "node:child_process";
import console from "node:console";
import { join } from "node:path";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { loadConfig } from "../packages/config/dist/index.js";
import { bootstrapPins, childEnvironment, modelEnvironment, privateState, ROOT, stateJson, workerEnvironment } from "./dashboard-settings.mjs";

const children = [];
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  for (const child of [...children].reverse()) if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  await Promise.all(children.map((child) => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    const timeout = setTimeout(() => { child.kill("SIGKILL"); }, 150_000);
    child.once("exit", () => { clearTimeout(timeout); resolve(); });
  })));
  console.info("Live dashboard stopped. Database, budgets and payment attempts retained.");
}
process.once("SIGINT", () => { void stop(); });
process.once("SIGTERM", () => { void stop(); });

function launch(script, args, env, accept) {
  return new Promise((resolve, reject) => {
    if (stopping) { reject(new Error("Startup canceled")); return; }
    const child = fork(join(ROOT, script), args, { cwd: ROOT, env: childEnvironment(env), execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"] });
    children.push(child);
    let ready = false;
    const timeout = setTimeout(() => reject(new Error("Process startup timed out")), 30_000);
    const finish = (message) => {
      if (ready) return;
      if (!accept(message)) { clearTimeout(timeout); reject(new Error("Process readiness or provider pin mismatch")); return; }
      ready = true; clearTimeout(timeout); resolve(message);
    };
    child.on("message", finish);
    let stdout = "";
    child.stdout.on("data", (bytes) => {
      stdout += bytes.toString();
      if (stdout.length > 32_768) { stdout = ""; reject(new Error("Process output exceeds startup limit")); return; }
      let newline;
      while ((newline = stdout.indexOf("\n")) !== -1) {
        const line = stdout.slice(0, newline); stdout = stdout.slice(newline + 1);
        // Worker readiness comes from its existing public structured log.
        if (script.endsWith("/main.js")) {
          try { const message = JSON.parse(line); if (message.event === "started") finish(message); } catch { /* No raw child output is logged. */ }
        }
      }
    });
    child.stderr.on("data", () => console.error("A live process reported an error; private values withheld."));
    child.once("error", () => { clearTimeout(timeout); reject(new Error("Process startup failed")); });
    child.once("exit", () => {
      clearTimeout(timeout);
      if (!ready) reject(new Error("Process exited before readiness"));
      if (!stopping) { process.exitCode = 1; void stop(); }
    });
  });
}

async function main() {
  const config = loadConfig("dashboard-launcher", process.env);
  const directory = privateState(config.AETHERX_DASHBOARD_STATE_DIR);
  const manifest = stateJson(directory, "manifest.json");
  if (manifest.version !== 1 || !manifest.setupComplete) throw new Error("Run offline dashboard:setup first");
  const state = stateJson(directory, "api.json");
  const pins = await bootstrapPins();
  if (stopping) return;
  if (JSON.stringify(state.payment) !== JSON.stringify(pins.payment)) throw new Error("Bootstrap payment pins changed; never reset state to hide an unresolved payment");
  const model = modelEnvironment(config.AETHERX_MODEL_ENV_FILE);
  const worker = loadConfig("payment-worker", workerEnvironment(config.AETHERX_PAYMENT_WORKER_ENV_FILE));
  const expectedWorker = workerEnvironment(join(directory, "payment-worker.env"));
  if (worker.DATABASE_URL !== expectedWorker.DATABASE_URL || worker.SOLANA_TEST_MINT !== pins.payment.mint) throw new Error("Payment worker must use the dedicated live database and bootstrap mint");
  const api = loadConfig("api", { ...model, DATABASE_URL: state.DATABASE_URL, DEMO_CREDENTIAL: state.credential,
    SOLANA_NETWORK: "devnet", SOLANA_RPC_URL: worker.SOLANA_RPC_URL, SOLANA_GENESIS_HASH: pins.payment.genesisHash,
    SOLANA_TEST_MINT: pins.payment.mint });
  // Validate every profile before starting a process. No fallback to fixtures.
  const providerConfigs = state.providers.map((provider) => ({
    provider, config: loadConfig("service-agent", { ...model, DATABASE_URL: stateJson(directory, `${provider.providerId}.json`).DATABASE_URL })
  }));
  console.info("LIVE dashboard: model calls and real Devnet test-token payments enabled. No mainnet or real funds.");
  for (const { provider, config } of providerConfigs) {
    await launch("scripts/dashboard-provider.mjs", [directory, provider.providerId], config,
      (message) => message?.ready === true && message.endpoint === provider.endpoint && message.publicKeyPem === provider.publicKeyPem);
    if (stopping) return;
  }
  await launch("apps/payment-worker/dist/main.js", [], worker,
    (message) => message?.event === "started" && message.payer === pins.bootstrap.payer && message.mint === pins.bootstrap.mint);
  if (stopping) return;
  const dashboard = await launch("scripts/dashboard-api.mjs", [directory, config.AETHERX_DASHBOARD_PORT], api,
    (message) => message?.ready === true);
  console.info(`Open ${dashboard.origin}. Access credential: private state login.txt. Set a policy and explicitly authorize each task.`);
  console.info("Request/completion chain records are disabled. Payments show real verified Devnet Explorer links.");
}
main().catch(async () => {
  console.error("Live startup failed. Check config:check profiles, private state, worker key and available ports. No synthetic fallback.");
  process.exitCode = 1; await stop();
});
