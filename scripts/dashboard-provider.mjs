/** Independent live provider process: no payment key, RPC or owner policy. */
import console from "node:console";
import { createPrivateKey } from "node:crypto";
import { createRequire } from "node:module";
import process from "node:process";
import { URL } from "node:url";
import { loadConfig } from "../packages/config/dist/index.js";
import { createAzureModelClient } from "../packages/llm/dist/index.js";
import { createPostgresTaskStore, startTariffProvider } from "../apps/service-agent/dist/tariff-provider.js";
import { createProviderContentGenerator } from "../apps/service-agent/dist/model-content.js";
import { stateJson } from "./dashboard-settings.mjs";

const require = createRequire(new URL("../packages/db/package.json", import.meta.url));
const { default: pg } = await import(require.resolve("pg"));

async function main() {
  const providerId = process.argv[3];
  if (!["provider-a", "provider-b"].includes(providerId)) throw new Error("Invalid provider ID");
  const state = stateJson(process.argv[2], `${providerId}.json`);
  const config = loadConfig("service-agent", process.env);
  if (state.version !== 1 || state.tariff.providerId !== providerId || config.DATABASE_URL !== state.DATABASE_URL) throw new Error("Invalid provider state");
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 4 });
  pool.on("error", () => console.error("Provider database unavailable"));
  const tasks = createPostgresTaskStore(pool, providerId);
  const server = await startTariffProvider({
    tariff: state.tariff, token: state.token, port: state.port, requestTimeoutMs: 120_000,
    buyerPublicKeyPem: state.buyerPublicKeyPem, identityPrivateKey: createPrivateKey(state.identityPrivateKeyPem),
    contentGenerator: createProviderContentGenerator(providerId, createAzureModelClient(config)),
    tasks: {
      ...tasks,
      // A crashed generation has an uncertain outcome. Never silently bill the
      // model for that task again; completed tasks replay their stored delivery.
      async begin(jobId, agreementHash) {
        const task = await tasks.begin(jobId, agreementHash);
        return task !== "conflict" && task.state === "WORKING" ? "conflict" : task;
      }
    }
  });
  process.send?.({ ready: true, providerId, endpoint: server.endpoint, publicKeyPem: server.publicKeyPem });
  let stopping = false;
  const stop = async () => {
    if (stopping) return; stopping = true;
    server.close(); await pool.end(); process.disconnect?.();
  };
  process.once("SIGTERM", () => { void stop(); });
  process.once("SIGINT", () => { void stop(); });
}
main().catch(() => { console.error("Live provider startup failed; configuration values withheld."); process.exitCode = 1; process.disconnect?.(); });
