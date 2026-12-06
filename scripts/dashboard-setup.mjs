/**
 * SC-38 offline local setup. Creates a NEW dedicated database, per-process
 * LOGIN roles and off-chain commerce identities. No model/RPC/payment keys.
 * Retains all state on failure and on subsequent runs; never drops a database.
 */
import console from "node:console";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import process from "node:process";
import { URL } from "node:url";
import { loadConfig } from "../packages/config/dist/index.js";
import { migrate } from "../packages/db/dist/index.js";
import { bootstrapPins, privateState, stateJson } from "./dashboard-settings.mjs";

const require = createRequire(new URL("../packages/db/package.json", import.meta.url));
const { default: pg } = await import(require.resolve("pg"));

async function main() {
  const config = loadConfig("dashboard-setup", process.env);
  mkdirSync(config.AETHERX_DASHBOARD_STATE_DIR, { recursive: true, mode: 0o700 });
  const directory = privateState(config.AETHERX_DASHBOARD_STATE_DIR);
  if (existsSync(join(directory, "manifest.json"))) {
    const manifest = stateJson(directory, "manifest.json");
    if (manifest.version !== 1 || manifest.setupComplete !== true) throw new Error("Previous setup is incomplete; retain state and inspect it before recovery");
    console.info("Existing live dashboard state retained. No database, identity, policy or budget was reset.");
    return;
  }
  const run = randomBytes(6).toString("hex");
  const databaseName = `aetherx_live_${run}`;
  const manifest = { version: 1, databaseName, setupComplete: false };
  const write = (name, value) => writeFileSync(join(directory, name), value, { mode: 0o600, flag: "wx" });
  write("manifest.json", JSON.stringify(manifest));
  const urlFor = (user, password) => {
    const url = new URL(config.AETHERX_DASHBOARD_ADMIN_URL);
    url.pathname = `/${databaseName}`;
    if (user) { url.username = user; url.password = password; }
    return url.toString();
  };
  const admin = new pg.Client({ connectionString: config.AETHERX_DASHBOARD_ADMIN_URL, connectionTimeoutMillis: 5000 });
  let owner;
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${databaseName}`);
    owner = new pg.Client({ connectionString: urlFor() });
    await owner.connect();
    await admin.query("SELECT pg_advisory_lock(4206093102)");
    const urls = {};
    try {
      await migrate(owner);
      for (const [name, group] of Object.entries({ api: "aetherx_api", provider: "aetherx_provider", worker: "aetherx_payment_worker" })) {
        const login = `aetherx_l${run}_${name}`;
        const password = randomBytes(32).toString("hex");
        await admin.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE ${group}`);
        urls[name] = urlFor(login, password);
      }
    } finally { await admin.query("SELECT pg_advisory_unlock(4206093102)"); }
    const pins = await bootstrapPins();
    const ownerId = "local-owner";
    const buyer = generateKeyPairSync("ed25519");
    const pem = (key, type) => key.export({ type, format: "pem" }).toString();
    const providers = [];
    await owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ($1, 'Local Devnet dashboard owner')", [ownerId]);
    for (const [index, providerId] of ["provider-a", "provider-b"].entries()) {
      const identity = generateKeyPairSync("ed25519");
      const token = randomBytes(32).toString("hex");
      const port = 4111 + index;
      const endpoint = `http://127.0.0.1:${port}/a2a`;
      const publicKeyPem = pem(identity.publicKey, "spki");
      providers.push({ providerId, token, endpoint, publicKeyPem });
      write(`${providerId}.json`, JSON.stringify({
        version: 1, DATABASE_URL: urls.provider, port, token, identityPrivateKeyPem: pem(identity.privateKey, "pkcs8"),
        buyerPublicKeyPem: pem(buyer.publicKey, "spki"),
        tariff: { providerId, buyerId: ownerId, price: index === 0 ? "500000" : "600000", paymentWindowMs: 3_600_000,
          payment: { ...pins.payment, ...pins.destination } }
      }));
      await owner.query(`INSERT INTO aetherx.agents (provider_id, endpoint, public_key_pem, mint, recipient_owner, recipient_token_account)
        VALUES ($1,$2,$3,$4,$5,$6)`, [providerId, endpoint, publicKeyPem, pins.payment.mint, pins.destination.recipientOwner, pins.destination.recipientTokenAccount]);
    }
    const credential = randomBytes(24).toString("hex");
    write("api.json", JSON.stringify({ version: 1, DATABASE_URL: urls.api, ownerId, providers,
      buyerPrivateKeyPem: pem(buyer.privateKey, "pkcs8"), credential, payment: pins.payment }));
    write("login.txt", `${credential}\n`);
    write("payment-worker.env", [
      `DATABASE_URL=${urls.worker}`, "SOLANA_NETWORK=devnet", "SOLANA_RPC_URL=https://api.devnet.solana.com",
      `SOLANA_GENESIS_HASH=${pins.payment.genesisHash}`, `SOLANA_TEST_MINT=${pins.payment.mint}`,
      "PAYMENT_KEY_FILE=/REPLACE_WITH_OWNER_ONLY_JSON_KEYPAIR_OUTSIDE_REPOSITORY", ""
    ].join("\n"));
    writeFileSync(join(directory, "manifest.json"), JSON.stringify({ ...manifest, setupComplete: true }), { mode: 0o600 });
    console.info("Offline setup complete. Dedicated database and private state retained; no payment key or spending policy created.");
    console.info("Set PAYMENT_KEY_FILE in private state payment-worker.env. The access credential is in private state login.txt.");
  } finally {
    await owner?.end();
    await admin.end();
  }
}
main().catch(() => {
  console.error("Dashboard setup failed. Check configuration, disposable PostgreSQL access and private state. No state was deleted.");
  process.exitCode = 1;
});
