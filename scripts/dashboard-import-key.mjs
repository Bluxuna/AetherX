/** Separate operator approval required. Copies an existing key; never creates or funds a wallet. */
import console from "node:console";
import process from "node:process";
import { importExistingDevnetKey } from "../apps/payment-worker/dist/import-key.js";
import { bootstrapPins, ROOT } from "./dashboard-settings.mjs";

async function main() {
  const [sourceEnvFile, outputFile, approval] = process.argv.slice(2);
  if (!sourceEnvFile || !outputFile || approval !== "--approve-key-copy") {
    throw new Error("Use: pnpm dashboard:key:import <absolute-private-env> <absolute-new-json-key-file> --approve-key-copy");
  }
  const { bootstrap } = await bootstrapPins();
  const payer = await importExistingDevnetKey({ sourceEnvFile, outputFile, repositoryRoot: ROOT, expectedPayer: bootstrap.payer });
  console.info(`Existing Devnet payer key copied to an owner-only JSON file. Public payer: ${payer}. No network call or wallet creation.`);
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; });
