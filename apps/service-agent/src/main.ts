/**
 * S7-01: provider process entry (`node apps/service-agent/dist/main.js <providerId>`).
 *
 * Starts one tariff provider (S4-04/S4-05) on its configured loopback port
 * from `infra/stack.json`. In Compose it shares the API container's network
 * namespace, so only the coordinator can reach it; nothing is published.
 * It validates the `service-agent` configuration profile (no payment key or
 * demo credential may be present), reads its own identity key, its A2A
 * bearer token, and the buyer's public key from mounted secrets, and keeps
 * its tasks in PostgreSQL through the provider role. It has no spending
 * authority and signs no transaction.
 */
import { createPrivateKey } from "node:crypto";
import { createServer } from "node:http";
import { loadConfig, loadStackConfig, readSecretFile } from "@aetherx/config";
import { createAzureModelClient } from "@aetherx/llm";
import pg from "pg";
import { createProviderContentGenerator } from "./model-content.js";
import { createPostgresTaskStore, startTariffProvider } from "./tariff-provider.js";

const providerId = process.argv[2] ?? "";

function log(entry: Record<string, unknown>): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), process: "service-agent", providerId, ...entry }));
}

async function main(): Promise<void> {
  const config = loadConfig("service-agent", process.env);
  const stack = loadStackConfig(process.env["AETHERX_STACK_FILE"] ?? "infra/stack.json");
  const provider = stack.providers.find((entry) => entry.providerId === providerId);
  if (!provider) throw new Error("Unknown provider; pass a providerId from the stack file");
  const secret = providerId.replace(/-/g, "_");

  const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 4 });
  pool.on("error", () => log({ event: "database-connection-error" }));
  await pool.query("SELECT 1");
  const { payer, sourceTokenAccount, ...network } = stack.payment;
  const server = await startTariffProvider({
    tariff: {
      providerId, buyerId: stack.ownerId, price: provider.price, paymentWindowMs: 3_600_000,
      payment: { ...network, payer, sourceTokenAccount, recipientOwner: provider.recipientOwner, recipientTokenAccount: provider.recipientTokenAccount }
    },
    buyerPublicKeyPem: readSecretFile("buyer_identity_public"),
    token: readSecretFile(`${secret}_token`),
    identityPrivateKey: createPrivateKey(readSecretFile(`${secret}_identity`)),
    contentGenerator: createProviderContentGenerator(providerId, createAzureModelClient(config)),
    tasks: createPostgresTaskStore(pool, providerId),
    port: provider.port
  });
  log({ event: "started", endpoint: server.endpoint, price: provider.price });

  // Health endpoint on the next port, loopback only: reports readiness, nothing else.
  const health = createServer((request, response) => {
    if (request.url !== "/healthz") return void response.writeHead(404).end();
    pool.query("SELECT 1").then(() => response.writeHead(200).end("ok"), () => response.writeHead(503).end("database unavailable"));
  });
  await new Promise<void>((resolve) => health.listen(provider.port + 100, "127.0.0.1", resolve));

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      log({ event: "stopping", signal });
      health.close();
      void Promise.resolve(server.close()).finally(() => pool.end().finally(() => log({ event: "stopped" })));
    });
  }
}

main().catch((error: unknown) => {
  log({ event: "fatal", error: error instanceof Error ? `${error.name}: ${error.message}` : "unknown error" });
  process.exitCode = 1;
});
