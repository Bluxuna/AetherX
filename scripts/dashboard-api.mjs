/** Local live dashboard/coordinator process. Never receives payment keys. */
import console from "node:console";
import { createPrivateKey } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import process from "node:process";
import { URL } from "node:url";
import { loadConfig } from "../packages/config/dist/index.js";
import { createAzureModelClient } from "../packages/llm/dist/index.js";
import { createProviderRegistry } from "../packages/protocol/dist/index.js";
import { createLiveCoordinator } from "../apps/api/dist/live-coordinator.js";
import { startLiveDashboardServer } from "../apps/api/dist/live-server.js";
import { ROOT, stateJson } from "./dashboard-settings.mjs";

const require = createRequire(new URL("../apps/api/package.json", import.meta.url));
const { default: pg } = await import(require.resolve("pg"));

async function main() {
  const state = stateJson(process.argv[2], "api.json");
  const config = loadConfig("api", process.env);
  if (state.version !== 1 || state.DATABASE_URL !== config.DATABASE_URL || state.payment.mint !== config.SOLANA_TEST_MINT) throw new Error("Invalid API state");
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 6 });
  const lockPool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 2 });
  for (const connection of [pool, lockPool]) connection.on("error", () => console.error("Coordinator database unavailable"));
  const { rows } = await pool.query("SELECT provider_id, endpoint, public_key_pem, mint, recipient_owner, recipient_token_account FROM aetherx.agents WHERE enabled ORDER BY provider_id");
  const registry = createProviderRegistry(rows.map((row) => ({
    providerId: row.provider_id, endpoint: row.endpoint, publicKeyPem: row.public_key_pem,
    protocolVersion: "1", extension: "urn:aetherx:commerce:v1", serviceId: "product-content",
    outputSchemaVersion: "product-content:v1", acceptanceRules: "bounded-bilingual-content:v1",
    payment: { network: "devnet", genesisHash: state.payment.genesisHash, tokenProgram: state.payment.tokenProgram,
      mint: row.mint, decimals: state.payment.decimals, recipientOwner: row.recipient_owner, recipientTokenAccount: row.recipient_token_account }
  })), { allowLoopbackHttp: true });
  for (const provider of state.providers) {
    const pin = registry.get(provider.providerId);
    if (pin.endpoint !== provider.endpoint || pin.publicKeyPem !== provider.publicKeyPem) throw new Error("Provider pin changed");
  }
  const base = { pool, ownerId: state.ownerId, buyerId: state.ownerId, buyerPrivateKey: createPrivateKey(state.buyerPrivateKeyPem),
    registry, providers: state.providers.map(({ providerId, token }) => ({ providerId, token })),
    model: createAzureModelClient(config), payment: state.payment, maxClarifications: 1, serviceTimeoutMs: 120_000 };
  const coordinator = createLiveCoordinator({ pool, lockPool, ownerId: state.ownerId, workerId: "local-live-coordinator",
    configure: (policyId) => ({ ...base, policyId }), onError: () => console.error("Coordinator tick failed; financial state retained") });
  const dashboard = await startLiveDashboardServer({ pool, ownerId: state.ownerId, credential: config.DEMO_CREDENTIAL,
    port: Number(process.argv[3]), assetsDir: join(ROOT, "apps/web/site") });
  const loop = coordinator.start();
  process.send?.({ ready: true, origin: dashboard.origin });
  let stopping = false;
  const stop = async () => {
    if (stopping) return; stopping = true;
    await dashboard.close(); await loop.stop();
    await pool.end(); await lockPool.end(); process.disconnect?.();
  };
  process.once("SIGTERM", () => { void stop(); });
  process.once("SIGINT", () => { void stop(); });
}
main().catch(() => { console.error("Live dashboard API startup failed; configuration values withheld."); process.exitCode = 1; process.disconnect?.(); });
