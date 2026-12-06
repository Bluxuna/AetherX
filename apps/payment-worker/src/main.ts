/**
 * S7-01: payment worker process entry (`node apps/payment-worker/dist/main.js [bootstrap.json]`).
 *
 * Validates the payment-worker configuration profile, loads the Devnet test
 * key from PAYMENT_KEY_FILE, checks that it is the bootstrap payer for the
 * configured test mint, and approves only the enabled registry recipients for
 * that mint. It then runs the settlement loop until SIGTERM or SIGINT. It
 * opens no port: its only connections are PostgreSQL and the Devnet RPC.
 * Logs are one JSON object per line, without keys, URLs, or signed bytes.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { loadConfig } from "@aetherx/config";
import { startPollingLoop } from "@aetherx/db";
import { createJsonRpcCall, fetchSettlementSnapshot, parseBootstrapConfig } from "@aetherx/solana";
import type { SettlementLifetime } from "@aetherx/solana";
import pg from "pg";
import { loadPaymentKey } from "./key.js";
import { drainSettlements } from "./run.js";
import type { WorkLoopDependencies } from "./run.js";
import { createSettlementSigner } from "./signer.js";

const DEFAULT_BOOTSTRAP = "infra/devnet/bootstrap.json";

function log(entry: Record<string, unknown>): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), process: "payment-worker", ...entry }));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const config = loadConfig("payment-worker", process.env);
  const bootstrap = parseBootstrapConfig(JSON.parse(readFileSync(process.argv[2] ?? DEFAULT_BOOTSTRAP, "utf8")));
  if (bootstrap.mint !== config.SOLANA_TEST_MINT) throw new Error("bootstrap mint differs from SOLANA_TEST_MINT");
  const key = await loadPaymentKey(config.PAYMENT_KEY_FILE);
  if (key.address !== bootstrap.payer) throw new Error("the payment key is not the bootstrap payer");

  const db = new pg.Pool({ connectionString: config.DATABASE_URL, max: 4 });
  db.on("error", () => log({ event: "database-connection-error" }));
  const { rows } = await db.query<{ owner: string; account: string }>(
    `SELECT recipient_owner AS owner, recipient_token_account AS account
       FROM aetherx.agents WHERE enabled AND mint = $1 ORDER BY provider_id`, [config.SOLANA_TEST_MINT]);
  if (rows.length === 0) throw new Error("no enabled provider is registered for the configured mint");
  const signer = createSettlementSigner(key, {
    allowedMint: config.SOLANA_TEST_MINT,
    approvedDestinations: rows.map((r) => ({ recipientOwner: r.owner, recipientTokenAccount: r.account })),
    minPayerLamports: bootstrap.minPayerLamports
  });
  const rpc = createJsonRpcCall(config.SOLANA_RPC_URL, { timeoutMs: 20_000 });
  const readLifetime = async (): Promise<SettlementLifetime> => {
    const latest = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]) as { value: { blockhash: string; lastValidBlockHeight: number } };
    return { blockhash: latest.value.blockhash, lastValidBlockHeight: BigInt(latest.value.lastValidBlockHeight) };
  };

  const workerId = `worker-${hostname()}`.replace(/[^A-Za-z0-9._:-]/g, "-").slice(0, 64);
  const deps: WorkLoopDependencies = {
    db, signer, rpc, workerId, readLifetime,
    readSnapshot: (terms) => fetchSettlementSnapshot(rpc, terms),
    leaseMs: 120_000, workLeaseMs: 180_000, roundMs: 90_000, pollMs: 4_000, retryAfterMs: 15_000,
    limits: { maxBroadcasts: 5, minIntervalMs: 5_000 },
    sleep, now: () => Date.now(), log
  };
  // Optional liveness file for the Compose health check: rewritten after every
  // completed round (the worker opens no port). Holds only a timestamp.
  const heartbeat = process.env["AETHERX_HEARTBEAT_FILE"];
  const beat = () => { if (heartbeat) writeFileSync(heartbeat, new Date().toISOString()); };
  beat();
  const loop = startPollingLoop(async (signal) => { await drainSettlements(deps, signal); beat(); }, {
    intervalMs: 2_000, onError: () => log({ event: "loop-error" })
  });
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      log({ event: "stopping", signal });
      void loop.stop();
    });
  }
  log({ event: "started", workerId, payer: key.address, mint: config.SOLANA_TEST_MINT, approvedRecipients: rows.length });
  try {
    await loop.done;
  } finally {
    await db.end();
    log({ event: "stopped" });
  }
}

main().catch((error: unknown) => {
  // Configuration errors are value-free (S1-03); other messages carry no secrets.
  log({ event: "fatal", error: error instanceof Error ? `${error.name}: ${error.message}` : "unknown error" });
  process.exitCode = 1;
});
