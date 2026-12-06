/**
 * S3-01: `pnpm devnet:check [config]` (after `pnpm build`). Reads the
 * address-only bootstrap configuration (default `infra/devnet/bootstrap.json`)
 * and prints a secret-free readiness report from a Devnet-verified RPC
 * (`SOLANA_RPC_URL`, default the public Devnet RPC). Read-only: it holds no
 * key and sends no transaction. Exit code 0 when ready, 1 when not, 2 on error.
 */
import { readFileSync } from "node:fs";
import { checkDevnetBootstrap, parseBootstrapConfig } from "./bootstrap.js";
import { createJsonRpcCall } from "./network.js";

const DEFAULT_RPC = "https://api.devnet.solana.com";

async function main(): Promise<number> {
  const path = process.argv[2] ?? "infra/devnet/bootstrap.json";
  const rpcUrl = process.env["SOLANA_RPC_URL"] ?? DEFAULT_RPC;
  if (new URL(rpcUrl).protocol !== "https:") throw new Error("SOLANA_RPC_URL must use https");
  const config = parseBootstrapConfig(JSON.parse(readFileSync(path, "utf8")));
  const report = await checkDevnetBootstrap(createJsonRpcCall(rpcUrl, { timeoutMs: 20_000 }), config);
  console.log(JSON.stringify({ checkedAt: new Date().toISOString(), config: path, rpc: new URL(rpcUrl).host, ...report }, null, 2));
  return report.ready ? 0 : 1;
}

main().then((code) => {
  process.exitCode = code;
}, (error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
