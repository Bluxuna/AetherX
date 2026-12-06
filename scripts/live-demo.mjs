/**
 * AetherX demo for the video (S7-09): one user goal through the product path,
 * printed step by step. Run after `pnpm build`, from the repository root:
 *
 *   node scripts/live-demo.mjs success            fake model, local database, no payment
 *   node scripts/live-demo.mjs success --live     live model + real Devnet test-token payment
 *   node scripts/live-demo.mjs changed-terms      changed price/recipient refused (no model, no database)
 *   node scripts/live-demo.mjs over-budget        no offer fits the user's cap (fake model, local database)
 *
 * Environment:
 *   AETHERX_DEMO_DATABASE_URL  admin URL of a throwaway local PostgreSQL (success, over-budget)
 *   AETHERX_MODEL_ENV_FILE     --live: git-ignored, mode 0600; only OPENAI_* / LLM_* are read
 *   AETHERX_DEVNET_ENV_FILE    --live: git-ignored, mode 0600; DEVNET_PAYER_SECRET_KEY
 *   SOLANA_RPC_URL             optional, default public Devnet RPC
 *
 * A --live run makes exactly two model calls and sends one real Devnet transfer
 * of 0.5 test tokens; every run needs approval. Devnet and test tokens only.
 * It lives outside the product packages (apps/, packages/) because it joins the
 * coordinator, providers, and payment worker in one process for the video; the
 * product keeps them separate. The payment key is read only after the agent phase, copied to a temporary
 * file outside the repository, and deleted at once. Nothing is signed twice.
 */
import { execFileSync } from "node:child_process";
import console from "node:console";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setTimeout } from "node:timers";
import { URL, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { createPolicy, getJob, migrate } from "../packages/db/dist/index.js";
import { createAzureModelClient } from "../packages/llm/dist/index.js";
import { createProviderRegistry, hashAgreement, hashContentInput } from "../packages/protocol/dist/index.js";
import { agreementFixture } from "../packages/test-support/dist/index.js";
import { collectLocalOffers, deliverLocalFixture } from "../apps/api/dist/local-a2a.js";
import { runContentJob } from "../apps/api/dist/workflow.js";
import { createProviderContentGenerator } from "../apps/service-agent/dist/model-content.js";
import { createMemoryTaskStore, createPostgresTaskStore, startTariffProvider } from "../apps/service-agent/dist/tariff-provider.js";

const fromDb = createRequire(new URL("../packages/db/package.json", import.meta.url));
const { default: pg } = await import(pathToFileURL(fromDb.resolve("pg")).href);
const solana = await import(new URL("../packages/solana/dist/index.js", import.meta.url).href);
const worker = await import(new URL("../apps/payment-worker/dist/index.js", import.meta.url).href);

const scenario = process.argv[2] ?? "success";
const LIVE = process.argv.includes("--live");
if (!["success", "changed-terms", "over-budget"].includes(scenario)) throw new Error("Choose success, changed-terms, or over-budget");
if (LIVE && scenario !== "success") throw new Error("--live is only for the success scenario");

const MODEL = "DeepSeek-V4-Pro";
const ENDPOINT = "https://supernovadevs.services.ai.azure.com/openai/v1/chat/completions";
const RPC_URL = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
const PRICES = { "provider-a": "500000", "provider-b": "600000" };
const TOKENS = { "provider-a": randomBytes(32).toString("hex"), "provider-b": randomBytes(32).toString("hex") };
const PROVIDERS = ["provider-a", "provider-b"];
const PRODUCT = "ceramic-mug";
const GOAL = "Handmade ceramic mug, 300 ml, blue glaze, dishwasher-safe. Please write Georgian and English descriptions for our online shop.";
const FAKE_CONTENT = { productId: PRODUCT, ka: "ხელნაკეთი კერამიკული ფინჯანი, 300 მლ, ლურჯი ჭიქურით.", en: "Handmade 300 ml ceramic mug with a blue glaze, dishwasher-safe." };

const tokens = (base) => {
  const value = BigInt(base);
  const fraction = (value % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${value / 1_000_000n}${fraction ? `.${fraction}` : ""} test tokens (${base} base units)`;
};
// The A2A SDK logs every refused request with a stack trace; the demo prints its own outcome instead.
const consoleError = console.error;
console.error = (...args) => { if (!String(args[0]).startsWith("Agent execution failed")) consoleError(...args); };
const iso = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let step = 0;
const say = (title, detail = "") => console.log(`\n${String(++step).padStart(2)}. ${title}${detail ? `\n    ${detail.split("\n").join("\n    ")}` : ""}`);
const note = (text) => console.log(`    ${text}`);

/** Only the five model variables, from a git-ignored owner-only file. */
function readPrivateEnv(path, what) {
  if (!path) throw new Error(`${what} is not set`);
  execFileSync("git", ["check-ignore", "-q", path], { stdio: "ignore" });
  if ((statSync(path).mode & 0o077) !== 0) throw new Error(`${what} must be readable by its owner only`);
  return parseEnv(readFileSync(path, "utf8"));
}

function liveModel() {
  const env = readPrivateEnv(process.env.AETHERX_MODEL_ENV_FILE, "AETHERX_MODEL_ENV_FILE");
  if (env.OPENAI_MODEL?.trim() !== MODEL || env.OPENAI_CHAT_COMPLETIONS_URL?.trim() !== ENDPOINT) throw new Error("unexpected model configuration");
  let calls = 0;
  const fetch = async (url, init) => {
    if (calls >= 2) throw new Error("model call cap reached");
    calls += 1;
    return globalThis.fetch(url, init);
  };
  const client = () => createAzureModelClient({
    OPENAI_API_KEY: env.OPENAI_API_KEY ?? "", OPENAI_MODEL: MODEL, OPENAI_CHAT_COMPLETIONS_URL: ENDPOINT,
    LLM_TIMEOUT_MS: "90000", LLM_MAX_OUTPUT_TOKENS: "1500"
  }, { fetch });
  return { client, calls: () => calls };
}

/** A fake Azure transport for offline runs: same client, canned answers. */
function fakeModel(answer) {
  let calls = 0;
  const fetch = async () => {
    calls += 1;
    return new globalThis.Response(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(answer) } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
    }));
  };
  const client = createAzureModelClient({
    OPENAI_API_KEY: "offline-demo-not-a-key", OPENAI_MODEL: MODEL, OPENAI_CHAT_COMPLETIONS_URL: ENDPOINT,
    LLM_TIMEOUT_MS: "5000", LLM_MAX_OUTPUT_TOKENS: "1500"
  }, { fetch });
  return { client, calls: () => calls };
}

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58Decode(text) {
  let value = 0n;
  for (const char of text) {
    const digit = ALPHABET.indexOf(char);
    if (digit < 0) throw new Error("invalid base58");
    value = value * 58n + BigInt(digit);
  }
  const bytes = [];
  while (value > 0n) { bytes.unshift(Number(value & 0xffn)); value >>= 8n; }
  for (const char of text) { if (char !== "1") break; bytes.unshift(0); }
  return Uint8Array.from(bytes);
}

/** A fresh migrated database with one LOGIN user per process role; dropped afterwards. */
async function throwawayDatabase() {
  const adminUrl = process.env.AETHERX_DEMO_DATABASE_URL;
  if (!adminUrl) throw new Error("AETHERX_DEMO_DATABASE_URL (a throwaway local PostgreSQL admin URL) is not set");
  const run = randomBytes(4).toString("hex");
  const name = `aetherx_demo_${run}`;
  const password = randomBytes(18).toString("hex");
  const groups = { api: "aetherx_api", worker: "aetherx_payment_worker", provider: "aetherx_provider" };
  const urlFor = (user) => { const url = new URL(adminUrl); url.pathname = `/${name}`; if (user) { url.username = user; url.password = password; } return url.toString(); };
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const owner = new pg.Client({ connectionString: urlFor() });
  await owner.connect();
  await admin.query("SELECT pg_advisory_lock(4206093102)");
  try {
    await migrate(owner);
    for (const [role, group] of Object.entries(groups)) {
      await admin.query(`CREATE ROLE aetherx_d${run}_${role} LOGIN PASSWORD '${password}' IN ROLE ${group}`);
    }
  } finally {
    await admin.query("SELECT pg_advisory_unlock(4206093102)");
  }
  const pools = [];
  return {
    owner,
    pool(role) { const pool = new pg.Pool({ connectionString: urlFor(`aetherx_d${run}_${role}`), max: 4 }); pools.push(pool); return pool; },
    async drop() {
      await Promise.all(pools.map((pool) => pool.end()));
      await owner.end();
      await sleep(300);
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      for (const role of Object.keys(groups)) await admin.query(`DROP ROLE IF EXISTS aetherx_d${run}_${role}`);
      await admin.end();
    }
  };
}

/** Payment pins: real Devnet accounts for --live, fixture addresses otherwise. */
async function paymentSetup() {
  const fixture = agreementFixture().payment;
  if (!LIVE) {
    return {
      payment: { network: fixture.network, genesisHash: fixture.genesisHash, tokenProgram: fixture.tokenProgram, mint: fixture.mint,
        decimals: fixture.decimals, payer: fixture.payer, sourceTokenAccount: fixture.sourceTokenAccount },
      destination: { recipientOwner: fixture.recipientOwner, recipientTokenAccount: fixture.recipientTokenAccount }
    };
  }
  const rpc = solana.createJsonRpcCall(RPC_URL, { timeoutMs: 20_000 });
  const config = solana.parseBootstrapConfig(JSON.parse(readFileSync(new URL("../infra/devnet/bootstrap.json", import.meta.url), "utf8")));
  const accounts = await solana.deriveBootstrapAccounts(config);
  const before = await solana.checkDevnetBootstrap(rpc, config);
  if (before.failures.length > 0) throw new Error(`Devnet accounts not ready: ${before.failures.join("; ")}`);
  if (BigInt(before.observed.sourceBalance ?? "0") < BigInt(PRICES["provider-b"])) throw new Error("the Devnet source account has too few test tokens");
  return {
    rpc, config, accounts, before,
    payment: { network: fixture.network, genesisHash: fixture.genesisHash, tokenProgram: fixture.tokenProgram, mint: config.mint,
      decimals: config.decimals, payer: config.payer, sourceTokenAccount: accounts.sourceTokenAccount },
    destination: { recipientOwner: config.recipientOwner, recipientTokenAccount: accounts.recipientTokenAccount }
  };
}

async function startProviders(setup, buyer, models, taskStore) {
  const started = {};
  for (const providerId of PROVIDERS) {
    started[providerId] = await startTariffProvider({
      tariff: { providerId, buyerId: "buyer-1", price: PRICES[providerId], paymentWindowMs: 3_600_000, payment: { ...setup.payment, ...setup.destination } },
      buyerPublicKeyPem: buyer.publicKey.export({ type: "spki", format: "pem" }).toString(),
      token: TOKENS[providerId], identityPrivateKey: generateKeyPairSync("ed25519").privateKey,
      contentGenerator: createProviderContentGenerator(providerId, models[providerId]),
      tasks: taskStore(providerId)
    });
  }
  const registry = createProviderRegistry(PROVIDERS.map((id) => ({
    providerId: id, endpoint: started[id].endpoint, publicKeyPem: started[id].publicKeyPem,
    protocolVersion: "1", extension: "urn:aetherx:commerce:v1", serviceId: "product-content",
    outputSchemaVersion: "product-content:v1", acceptanceRules: "bounded-bilingual-content:v1",
    payment: { network: setup.payment.network, genesisHash: setup.payment.genesisHash, tokenProgram: setup.payment.tokenProgram,
      mint: setup.payment.mint, decimals: setup.payment.decimals, ...setup.destination }
  })), { allowLoopbackHttp: true });
  return { started, registry, close: () => PROVIDERS.forEach((id) => started[id].close()) };
}

async function seed(db, setup, perJobCap) {
  await db.owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ('user-1', 'Demo shop owner')");
  for (const id of PROVIDERS) {
    await db.owner.query(`INSERT INTO aetherx.agents (provider_id, endpoint, public_key_pem, mint, recipient_owner, recipient_token_account)
      VALUES ($1, 'https://provider.example/a2a', 'pem', $2, $3, $4)`, [id, setup.payment.mint, setup.destination.recipientOwner, setup.destination.recipientTokenAccount]);
  }
  await createPolicy(db.pool("api"), { ownerId: "user-1", policyId: "policy-demo", terms: {
    mint: setup.payment.mint, allowedProviderIds: PROVIDERS, allowedServiceIds: ["product-content"],
    perJobCap, totalBudget: "1000000", feeAllowanceLamports: "50000000",
    validFrom: new Date(Date.now() - 60_000).toISOString(), validUntil: new Date(Date.now() + 86_400_000).toISOString()
  } });
}

async function agentPhase(perJobCap) {
  const setup = await paymentSetup();
  const db = await throwawayDatabase();
  let providers;
  try {
    await seed(db, setup, perJobCap);
    say("User policy (set by the human, stored in PostgreSQL)",
      `per-job cap ${tokens(perJobCap)}, total budget ${tokens("1000000")}\nallowed providers: provider-a, provider-b; service: product-content; ${LIVE ? "REAL Devnet test-token mint" : "fixture mint (no payment in this mode)"}`);
    const live = LIVE ? liveModel() : null;
    const fakes = { coordinator: fakeModel({ status: "ready", serviceId: "product-content" }), "provider-a": fakeModel(FAKE_CONTENT), "provider-b": fakeModel(FAKE_CONTENT) };
    const models = LIVE ? { coordinator: live.client(), "provider-a": live.client(), "provider-b": live.client() }
      : { coordinator: fakes.coordinator.client, "provider-a": fakes["provider-a"].client, "provider-b": fakes["provider-b"].client };
    const buyer = generateKeyPairSync("ed25519");
    const providerPool = db.pool("provider");
    providers = await startProviders(setup, buyer, models, (id) => createPostgresTaskStore(providerPool, id));
    say("Two independent provider agents are listening (A2A 1.0, signed commerce extension)",
      PROVIDERS.map((id) => `${id}: ${providers.started[id].endpoint}  tariff ${tokens(PRICES[id])}`).join("\n"));
    say("User goal", `“${GOAL}”`);
    note(`model: ${LIVE ? `LIVE ${MODEL} (Azure)` : "FAKE offline answers (no model call)"}`);
    const jobId = `demo-${Date.now()}`;
    const outcome = await runContentJob({
      pool: db.pool("api"), ownerId: "user-1", policyId: "policy-demo", buyerId: "buyer-1", buyerPrivateKey: buyer.privateKey, registry: providers.registry,
      providers: PROVIDERS.map((providerId) => ({ providerId, token: TOKENS[providerId] })),
      model: models.coordinator, payment: setup.payment, maxClarifications: 0, serviceTimeoutMs: 120_000
    }, { jobId, productId: PRODUCT, goal: GOAL, deliveryDeadline: iso(Date.now() + 600_000), clarificationsUsed: 0 });
    const t = outcome.timings;
    say("Coordinator agent classified the goal", `model call → ${outcome.extraction ? `${Math.round(outcome.extraction.durationMs)} ms` : "-"}; the model only says ready/clarify/unsupported, it never sets money terms`);
    const { rows: offers } = await db.owner.query("SELECT provider_id, amount::text FROM aetherx.offers WHERE job_id = $1 ORDER BY provider_id", [jobId]);
    say("Signed offers collected and checked against the policy (no model call)",
      offers.map((o) => `${o.provider_id}: ${tokens(o.amount)}`).join("\n") + `\nquotes took ${t.quotes ?? "-"} ms`);
    if (outcome.status === "no-offer") {
      say("BLOCKED: no offer fits the user's limits — nothing accepted, nothing reserved, nothing paid",
        outcome.rejected.map((r) => `${r.providerId}: ${r.reason}`).join("\n"));
      const job = await getJob(db.pool("api"), "user-1", jobId);
      note(`job state: ${job?.state}`);
      return { db, setup, providers, keep: false };
    }
    if (outcome.status !== "payable") {
      say(`Stopped: ${outcome.status}`, JSON.stringify({ ...outcome, timings: undefined, extraction: undefined }));
      return { db, setup, providers, keep: false };
    }
    const { rows: [result] } = await db.owner.query("SELECT result FROM aetherx.results WHERE job_id = $1", [jobId]);
    say("Cheapest eligible offer accepted; budget reserved atomically in the database",
      `selected ${outcome.providerId} for ${tokens(outcome.amount)}\nagreement hash ${outcome.agreementHash}`);
    say(`Only ${outcome.providerId} did the work (${LIVE ? "LIVE model" : "fake model"}); the other provider generated nothing`,
      `generations: provider-a ${providers.started["provider-a"].generations()}, provider-b ${providers.started["provider-b"].generations()}; service ${t.service} ms`);
    say("Delivery validated before it can be paid (provider, agreement hash, input hash, schema, product, scripts)",
      `ka: ${result.result.ka}\nen: ${result.result.en}`);
    say("Signing authorized for exactly the accepted terms (payment intent in PostgreSQL)", `intent ${outcome.intentId}; model calls in this job: ${LIVE ? live.calls() : fakes.coordinator.calls() + fakes["provider-a"].calls() + fakes["provider-b"].calls()}`);
    return { db, setup, providers, outcome, keep: LIVE };
  } catch (error) {
    await db.drop();
    throw error;
  } finally {
    providers?.close();
  }
}

async function settle({ db, setup, outcome }) {
  const { rpc, config, before } = setup;
  const secret = readPrivateEnv(process.env.AETHERX_DEVNET_ENV_FILE, "AETHERX_DEVNET_ENV_FILE").DEVNET_PAYER_SECRET_KEY;
  if (!secret) throw new Error("DEVNET_PAYER_SECRET_KEY is missing");
  const bytes = base58Decode(secret);
  if (bytes.length !== 64) throw new Error("the payer secret is not 64 bytes");
  const dir = mkdtempSync(join(tmpdir(), "aetherx-demo-"));
  let key;
  try {
    const path = join(dir, "payment-key.json");
    writeFileSync(path, JSON.stringify([...bytes]), { mode: 0o600 });
    bytes.fill(0);
    key = await worker.loadPaymentKey(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (key.address !== config.payer) throw new Error("the key is not the configured payer");
  const pool = db.pool("worker");
  const signer = worker.createSettlementSigner(key, { allowedMint: config.mint, approvedDestinations: [setup.destination], minPayerLamports: config.minPayerLamports });
  const readLifetime = async () => {
    const latest = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
    return { blockhash: latest.value.blockhash, lastValidBlockHeight: BigInt(latest.value.lastValidBlockHeight) };
  };
  const prepared = await worker.prepareSettlementAttempt({
    db: pool, signer, workerId: "demo-worker", leaseMs: 300_000, readLifetime, readSnapshot: (terms) => solana.fetchSettlementSnapshot(rpc, terms)
  }, outcome.intentId);
  if (prepared.status !== "persisted") throw new Error(`not persisted: ${prepared.status}`);
  const { lease, signature } = prepared;
  say("Payment worker (separate key holder) signed ONE transfer and stored it before sending",
    `checks: Devnet genesis, mint, payer, approved recipient, amount = accepted terms\nsignature ${signature}`);
  const limits = { maxBroadcasts: 5, minIntervalMs: 5_000 };
  await worker.broadcastSettlementAttempt({ db: pool, rpc, limits }, lease);
  let finalized = false;
  const deadline = Date.now() + 180_000;
  while (!finalized && Date.now() < deadline) {
    await sleep(4_000);
    const reconciled = await worker.reconcileSettlementAttempt({ db: pool, primary: rpc }, lease);
    note(`status: ${reconciled.status}`);
    if (reconciled.status === "finalized-success") finalized = true;
    else if (["not-found-after-expiry", "finalized-failure", "not-current"].includes(reconciled.status)) break;
    else if (reconciled.status === "pending") await worker.broadcastSettlementAttempt({ db: pool, rpc, limits }, lease);
  }
  if (!finalized) throw new Error("not finalized; the attempt is kept for reconciliation (never re-signed)");
  const verified = await worker.verifySettlementReceipt({ db: pool, rpc }, lease);
  if (verified.status !== "recorded") throw new Error(`receipt not recorded: ${verified.status}`);
  const { rows: [state] } = await db.owner.query(`SELECT j.state AS job, r.state AS reservation, p.spent_amount::text AS spent
      FROM aetherx.jobs j JOIN aetherx.budget_reservations r ON r.job_id = j.id JOIN aetherx.policies p ON p.id = r.policy_id
     WHERE j.id = (SELECT job_id FROM aetherx.payment_intents WHERE id = $1)`, [outcome.intentId]);
  const after = await solana.checkDevnetBootstrap(rpc, config);
  say("Finalized on Solana Devnet and verified from the landed transaction",
    `job ${state.job}; reservation ${state.reservation}; spent ${tokens(state.spent)}\n` +
    `recipient balance ${tokens(before.observed.recipientBalance)} → ${tokens(after.observed.recipientBalance)}\n` +
    `memo binds the agreement: ${solana.agreementMemo(outcome.agreementHash)}\n` +
    `Explorer: https://explorer.solana.com/tx/${signature}?cluster=devnet`);
}

async function changedTerms() {
  const setup = await paymentSetup();
  const buyer = generateKeyPairSync("ed25519");
  const model = fakeModel(FAKE_CONTENT);
  const providers = await startProviders(setup, buyer, { "provider-a": model.client, "provider-b": model.client }, () => createMemoryTaskStore());
  try {
    say("Two provider agents quote the job (no model call, no database, no payment)");
    const content = { serviceId: "product-content", productId: PRODUCT, brief: GOAL, outputSchemaVersion: "product-content:v1" };
    const request = { jobId: `demo-${Date.now()}`, buyerId: "buyer-1", ...content, deliveryDeadline: iso(Date.now() + 600_000), inputHash: hashContentInput(content) };
    const offers = await collectLocalOffers({
      request, registry: providers.registry, providers: PROVIDERS.map((providerId) => ({ providerId, token: TOKENS[providerId] })),
      buyerPrivateKey: buyer.privateKey, transportTimeoutMs: 10_000,
      policy: { buyerId: "buyer-1", allowedProviderIds: PROVIDERS, allowedServiceIds: ["product-content"], allowedDestinations: [setup.destination],
        payment: setup.payment, totalBudget: "1000000", perJobCap: "1000000", availableBudget: "1000000", validUntil: iso(Date.now() + 86_400_000), revoked: false }
    });
    const accepted = offers.acceptance.agreement;
    note(`selected ${accepted.providerId} at ${tokens(accepted.payment.amount)}`);
    const client = offers.clients.get(accepted.providerId);
    const attempt = async (label, agreement) => {
      try {
        await deliverLocalFixture(client, { agreement, agreementHash: hashAgreement(agreement).hash, canonicalJson: "", assertOfferMatches: () => {} }, providers.registry, buyer.privateKey, 5_000);
        say(`${label}: ACCEPTED (unexpected)`);
      } catch {
        say(`${label}: REFUSED by the provider — the accepted terms must equal its signed quote`);
      }
    };
    await attempt(`Acceptance with a changed price (${tokens("1")})`, { ...accepted, payment: { ...accepted.payment, amount: "1" } });
    await attempt("Acceptance with a changed recipient", { ...accepted, payment: { ...accepted.payment, recipientOwner: setup.payment.payer, recipientTokenAccount: setup.payment.sourceTokenAccount } });
    note(`content generations: ${providers.started[accepted.providerId].generations()} (no work done, nothing payable)`);
  } finally {
    providers.close();
  }
}

console.log(`AetherX demo — ${scenario}${LIVE ? " (LIVE model + REAL Solana Devnet test tokens)" : " (offline: fake model, no payment)"}`);
console.log("Devnet and test tokens only; no real funds.");
if (scenario === "changed-terms") {
  await changedTerms();
} else {
  const phase = await agentPhase(scenario === "over-budget" ? "400000" : "1000000");
  try {
    if (scenario === "success" && phase.outcome) {
      if (LIVE) await settle(phase);
      else say("Offline mode stops here: the payment worker settles on Devnet only in --live mode",
        "a recorded live run: https://explorer.solana.com/tx/54DLUMfeo7YsSNVp3HJMy6Wd19APoJobd8aBwtetmKejXHAuDYR9SP1TxSbw6mSmsbecrqzZPSnVQVhF2MRtKQnW?cluster=devnet");
    }
    await phase.db.drop();
  } catch (error) {
    console.error(`\nStopped: ${error.message}\nThe throwaway database is kept so the attempt can be reconciled; nothing will be signed again.`);
    process.exitCode = 1;
  }
}
