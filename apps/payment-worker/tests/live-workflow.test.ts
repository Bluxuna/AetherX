/**
 * S4-12: one user request through the whole product path, live. Always
 * skipped unless every opt-in is given (CI and `pnpm test` never give them):
 *
 *   AETHERX_LIVE_WORKFLOW=1                      explicit opt-in (approved under SC-29)
 *   AETHERX_MODEL_ENV_FILE=<git-ignored .env>   OPENAI_* and LLM_* (mode 0600)
 *   AETHERX_DEVNET_ENV_FILE=<git-ignored .env>  DEVNET_PAYER_SECRET_KEY (mode 0600)
 *   AETHERX_TEST_DATABASE_URL=<throwaway local PostgreSQL admin URL>
 *   AETHERX_LIVE_WORKFLOW_REPORT=<new path>     public facts as JSON; refuses to overwrite
 *   SOLANA_RPC_URL                              optional: default public Devnet RPC
 *
 * Phase 1 (no payment key in the process): the coordinator classifies the goal
 * with the live model, two separate loopback tariff providers quote, the
 * cheaper one is accepted and budget reserved, and only that provider calls the
 * live model for the content. The delivery is validated and recorded, and the
 * job is authorized for signing. Messages travel over A2A; nothing is copied.
 * Phase 2 (after the providers have stopped): the payment worker signs and
 * persists one transfer, broadcasts only those bytes, reconciles to finalized,
 * verifies the receipt, and the result is checked again independently from
 * `jsonParsed` RPC output. Exactly two model calls and one Devnet transfer.
 * The key goes to a temporary file outside the repository and is deleted at
 * once. Nothing is signed a second time: on failure the attempt is left for
 * reconciliation and the database is kept.
 */
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { createPolicy } from "@aetherx/db";
import { createProviderRegistry } from "@aetherx/protocol";
import { agreementMemo, checkDevnetBootstrap, createJsonRpcCall, deriveBootstrapAccounts, fetchSettlementSnapshot, parseBootstrapConfig } from "@aetherx/solana";
import type { JsonRpcCall, SettlementLifetime } from "@aetherx/solana";
import { agreementFixture } from "@aetherx/test-support";
import { createKeyPairSignerFromBytes, getBase58Encoder } from "@solana/kit";
import { afterAll, describe, expect, it } from "vitest";
import { createAzureModelClient } from "../../../packages/llm/src/index.js";
import { TEST_ADMIN_URL, createTestDatabase } from "../../../packages/db/tests/test-database.js";
import type { TestDatabase } from "../../../packages/db/tests/test-database.js";
import { runContentJob } from "../../api/src/workflow.js";
import { countingFetch, modelEnvironment } from "../../api/tests/live-model.js";
import { createProviderContentGenerator } from "../../service-agent/src/model-content.js";
import { createPostgresTaskStore, startTariffProvider } from "../../service-agent/src/tariff-provider.js";
import {
  broadcastSettlementAttempt, createSettlementSigner, loadPaymentKey, prepareSettlementAttempt, reconcileSettlementAttempt, verifySettlementReceipt
} from "../src/index.js";

const MODEL_ENV = process.env["AETHERX_MODEL_ENV_FILE"];
const DEVNET_ENV = process.env["AETHERX_DEVNET_ENV_FILE"];
const REPORT = process.env["AETHERX_LIVE_WORKFLOW_REPORT"];
const LIVE = process.env["AETHERX_LIVE_WORKFLOW"] === "1" && Boolean(MODEL_ENV) && Boolean(DEVNET_ENV) && Boolean(REPORT) && Boolean(TEST_ADMIN_URL);
const RPC_URL = process.env["SOLANA_RPC_URL"] ?? "https://api.devnet.solana.com";
const BOOTSTRAP = new URL("../../../infra/devnet/bootstrap.json", import.meta.url);
const PRICES = { "provider-a": "2500000", "provider-b": "3000000" } as const;
const TOKENS = { "provider-a": "ab".repeat(32), "provider-b": "cd".repeat(32) } as const;
const GOAL = "Handmade ceramic mug, 300 ml, blue glaze, dishwasher-safe. Please write Georgian and English descriptions for our online shop.";

const report: Record<string, unknown> = {};
function record(facts: Record<string, unknown>): void {
  Object.assign(report, facts);
  writeFileSync(REPORT!, `${JSON.stringify(report, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
}

/** Reads the payer secret from the git-ignored, owner-only env file; returns its 64 bytes. */
function payerSecret(path: string): Uint8Array {
  execFileSync("git", ["check-ignore", "-q", path], { stdio: "ignore" });
  if ((statSync(path).mode & 0o077) !== 0) throw new Error("the Devnet env file must be readable by its owner only");
  const secret = parseEnv(readFileSync(path, "utf8"))["DEVNET_PAYER_SECRET_KEY"];
  if (!secret) throw new Error("DEVNET_PAYER_SECRET_KEY is missing");
  const bytes = Uint8Array.from(getBase58Encoder().encode(secret));
  if (bytes.length !== 64) throw new Error("DEVNET_PAYER_SECRET_KEY is not a 64-byte secret key");
  return bytes;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const elapsed = (started: number) => Math.round((performance.now() - started) * 10) / 10;
const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");

interface ParsedInstruction { program?: string; parsed?: unknown }
interface ParsedTransaction {
  slot: number;
  blockTime: number | null;
  meta: {
    err: unknown; fee: number; innerInstructions: unknown[];
    preTokenBalances: { accountIndex: number; uiTokenAmount: { amount: string } }[];
    postTokenBalances: { accountIndex: number; uiTokenAmount: { amount: string } }[];
  };
  transaction: { signatures: string[]; message: { accountKeys: { pubkey: string; signer: boolean }[]; instructions: ParsedInstruction[] } };
}

describe.skipIf(!LIVE)("S4-12 live end-to-end agent workflow (real model, real Devnet, opt-in)", () => {
  let db: TestDatabase | undefined;
  let keyDir: string | undefined;
  let settled = false;
  const stops: (() => void)[] = [];
  afterAll(async () => {
    stops.forEach((stop) => stop());
    if (keyDir) rmSync(keyDir, { recursive: true, force: true });
    if (settled) await db?.drop();
  });

  it("takes one goal to an accepted live result and a finalized, independently verified Devnet payment", { timeout: 600_000 }, async () => {
    if (existsSync(REPORT!)) throw new Error("the report already exists; a rerun needs fresh approval");
    const rpc: JsonRpcCall = createJsonRpcCall(RPC_URL, { timeoutMs: 20_000 });
    const config = parseBootstrapConfig(JSON.parse(readFileSync(BOOTSTRAP, "utf8")));
    const accounts = await deriveBootstrapAccounts(config);
    const before = await checkDevnetBootstrap(rpc, config);
    record({ startedAt: new Date().toISOString(), rpc: new URL(RPC_URL).host, accounts, before: before.observed });
    expect(before.failures).toEqual([]);

    // Phase 1: the agent workflow. The payment key is not loaded yet.
    db = await createTestDatabase();
    const api = db.pool("api");
    await db.owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ('user-1', 'Demo')");
    const destination = { recipientOwner: config.recipientOwner, recipientTokenAccount: accounts.recipientTokenAccount };
    const { network, genesisHash, tokenProgram } = agreementFixture().payment;
    const payment = { network, genesisHash, tokenProgram, mint: config.mint, decimals: config.decimals, payer: config.payer, sourceTokenAccount: accounts.sourceTokenAccount };
    for (const id of ["provider-a", "provider-b"]) {
      await db.owner.query(`INSERT INTO aetherx.agents (provider_id, endpoint, public_key_pem, mint, recipient_owner, recipient_token_account)
        VALUES ($1, 'https://provider.example/a2a', 'pem', $2, $3, $4)`, [id, config.mint, destination.recipientOwner, destination.recipientTokenAccount]);
    }
    expect(await createPolicy(api, { ownerId: "user-1", policyId: "policy-live", terms: {
      mint: config.mint, allowedProviderIds: ["provider-a", "provider-b"], allowedServiceIds: ["product-content"],
      perJobCap: "5000000", totalBudget: "5000000", feeAllowanceLamports: "50000000",
      validFrom: new Date(Date.now() - 60_000).toISOString(), validUntil: new Date(Date.now() + 86_400_000).toISOString()
    } })).toMatchObject({ status: "created" });

    // One counter for all three model clients: exactly two calls are allowed.
    const calls = countingFetch(2);
    const modelEnv = modelEnvironment(MODEL_ENV!);
    const model = () => createAzureModelClient(modelEnv, { fetch: calls.fetch });
    const buyer = generateKeyPairSync("ed25519");
    const providerPool = db.pool("provider");
    const providers = Object.fromEntries(await Promise.all((["provider-a", "provider-b"] as const).map(async (providerId) => {
      const started = await startTariffProvider({
        tariff: { providerId, buyerId: "buyer-1", price: PRICES[providerId], paymentWindowMs: 3_600_000, payment: { ...payment, ...destination } },
        buyerPublicKeyPem: buyer.publicKey.export({ type: "spki", format: "pem" }).toString(),
        token: TOKENS[providerId], identityPrivateKey: generateKeyPairSync("ed25519").privateKey,
        contentGenerator: createProviderContentGenerator(providerId, model()),
        tasks: createPostgresTaskStore(providerPool, providerId)
      });
      stops.push(started.close);
      return [providerId, started] as const;
    })));
    const registry = createProviderRegistry((["provider-a", "provider-b"] as const).map((id) => ({
      providerId: id, endpoint: providers[id]!.endpoint, publicKeyPem: providers[id]!.publicKeyPem,
      protocolVersion: "1", extension: "urn:aetherx:commerce:v1", serviceId: "product-content",
      outputSchemaVersion: "product-content:v1", acceptanceRules: "bounded-bilingual-content:v1",
      payment: { network: payment.network, genesisHash: payment.genesisHash, tokenProgram: payment.tokenProgram, mint: payment.mint, decimals: payment.decimals, ...destination }
    })), { allowLoopbackHttp: true });
    const jobId = `live-s4-12-${Date.now()}`;
    const workflowStarted = performance.now();
    const outcome = await runContentJob({
      pool: api, ownerId: "user-1", policyId: "policy-live", buyerId: "buyer-1", buyerPrivateKey: buyer.privateKey, registry,
      providers: (["provider-a", "provider-b"] as const).map((providerId) => ({ providerId, token: TOKENS[providerId] })),
      model: model(), payment, maxClarifications: 0, serviceTimeoutMs: 120_000
    }, { jobId, productId: "ceramic-mug", goal: GOAL, deliveryDeadline: iso(Date.now() + 600_000), clarificationsUsed: 0 });
    const workflowMs = elapsed(workflowStarted);
    stops.splice(0).forEach((stop) => stop());
    const { rows: [result] } = await db.owner.query<{ result: { ka: string; en: string }; result_hash: string; verifier_outcome: string }>(
      "SELECT result, result_hash, verifier_outcome FROM aetherx.results WHERE job_id = $1", [jobId]);
    record({
      jobId, goal: GOAL, outcome: { ...outcome, timings: undefined, extraction: undefined }, workflowMs, workflowTimings: outcome.timings,
      extraction: outcome.extraction, modelCalls: calls.sent(), generations: { "provider-a": providers["provider-a"]!.generations(), "provider-b": providers["provider-b"]!.generations() },
      result: result ?? null
    });
    if (outcome.status !== "payable") throw new Error(`workflow ended ${outcome.status}`);
    expect(outcome).toMatchObject({ providerId: "provider-a", amount: PRICES["provider-a"] });
    expect(calls.sent()).toBe(2);
    expect(providers["provider-b"]!.generations()).toBe(0);
    expect(result?.verifier_outcome).toBe("ACCEPTED");

    // Phase 2: the payment worker, with its key copied outside the repository and deleted at once.
    const secret = payerSecret(DEVNET_ENV!);
    expect((await createKeyPairSignerFromBytes(secret)).address).toBe(config.payer);
    keyDir = mkdtempSync(join(tmpdir(), "aetherx-s4-12-"));
    const keyPath = join(keyDir, "payment-key.json");
    writeFileSync(keyPath, JSON.stringify([...secret]), { mode: 0o600 });
    secret.fill(0);
    const key = await loadPaymentKey(keyPath);
    rmSync(keyDir, { recursive: true, force: true });
    keyDir = undefined;
    const pool = db.pool("worker");
    const signer = createSettlementSigner(key, { allowedMint: config.mint, approvedDestinations: [destination], minPayerLamports: config.minPayerLamports });
    const readLifetime = async (): Promise<SettlementLifetime> => {
      const latest = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]) as { value: { blockhash: string; lastValidBlockHeight: number } };
      return { blockhash: latest.value.blockhash, lastValidBlockHeight: BigInt(latest.value.lastValidBlockHeight) };
    };
    const settlementTimings: Record<string, number> = {};
    let started = performance.now();
    const prepared = await prepareSettlementAttempt({
      db: pool, signer, workerId: "s4-12-worker", leaseMs: 300_000, readLifetime, readSnapshot: (terms) => fetchSettlementSnapshot(rpc, terms)
    }, outcome.intentId);
    settlementTimings["prepare"] = elapsed(started);
    if (prepared.status !== "persisted") throw new Error(`not persisted: ${prepared.status}`);
    const { lease, signature } = prepared;
    record({ signature, explorer: `https://explorer.solana.com/tx/${signature}?cluster=devnet`, memo: agreementMemo(outcome.agreementHash) });

    const limits = { maxBroadcasts: 5, minIntervalMs: 5_000 };
    const broadcasts: string[] = [];
    const reconciliations: string[] = [];
    started = performance.now();
    broadcasts.push((await broadcastSettlementAttempt({ db: pool, rpc, limits }, lease)).status);
    settlementTimings["broadcast"] = elapsed(started);
    started = performance.now();
    const deadline = Date.now() + 180_000;
    let finalized = false;
    while (!finalized && Date.now() < deadline) {
      await sleep(4_000);
      const reconciled = await reconcileSettlementAttempt({ db: pool, primary: rpc }, lease);
      reconciliations.push(reconciled.status);
      if (reconciled.status === "finalized-success") finalized = true;
      else if (reconciled.status === "not-found-after-expiry" || reconciled.status === "finalized-failure" || reconciled.status === "not-current") break;
      else if (reconciled.status === "pending") broadcasts.push((await broadcastSettlementAttempt({ db: pool, rpc, limits }, lease)).status);
    }
    settlementTimings["finalization"] = elapsed(started);
    record({ broadcasts, reconciliations: [...new Set(reconciliations)], reconciliationRounds: reconciliations.length });
    expect(finalized).toBe(true);

    started = performance.now();
    const verified = await verifySettlementReceipt({ db: pool, rpc }, lease);
    settlementTimings["receipt"] = elapsed(started);
    if (verified.status !== "recorded") throw new Error(`receipt not recorded: ${JSON.stringify(verified)}`);
    const { rows: [state] } = await db.owner.query<Record<string, string>>(
      `SELECT j.state AS job, x.verifier_outcome AS result, i.state AS intent, a.state AS attempt, r.state AS reservation,
              p.spent_amount::text AS spent, p.reserved_amount::text AS reserved
         FROM aetherx.jobs j JOIN aetherx.results x ON x.job_id = j.id JOIN aetherx.payment_intents i ON i.job_id = j.id
         JOIN aetherx.payment_attempts a ON a.intent_id = i.id JOIN aetherx.budget_reservations r ON r.job_id = j.id
         JOIN aetherx.policies p ON p.id = r.policy_id WHERE j.id = $1`, [jobId]);
    expect(state).toMatchObject({ job: "PAYMENT_FINALIZED", result: "ACCEPTED", intent: "FINALIZED", attempt: "FINALIZED", reservation: "SPENT", spent: PRICES["provider-a"], reserved: "0" });
    settled = true;
    record({ database: state, settlementTimings });

    // Independent check from jsonParsed RPC output, not from the receipt code.
    const tx = await rpc("getTransaction", [signature, { commitment: "finalized", encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }]) as ParsedTransaction;
    const [transfer, memo] = tx.transaction.message.instructions;
    const keys = tx.transaction.message.accountKeys;
    const checked = transfer?.parsed as { type?: string; info: { authority?: string; source?: string; destination?: string; mint?: string; tokenAmount: { amount?: string; decimals?: number } } } | undefined;
    const delta = (account: string): bigint => {
      const index = keys.findIndex((k) => k.pubkey === account);
      const amount = (list: ParsedTransaction["meta"]["postTokenBalances"]) => BigInt(list.find((b) => b.accountIndex === index)?.uiTokenAmount.amount ?? "0");
      return amount(tx.meta.postTokenBalances) - amount(tx.meta.preTokenBalances);
    };
    const independent = {
      success: tx.meta.err === null,
      onlySignature: tx.transaction.signatures.length === 1 && tx.transaction.signatures[0] === signature,
      feePayer: keys[0]?.pubkey === config.payer && keys[0]?.signer === true,
      exactlyTwoInstructions: tx.transaction.message.instructions.length === 2,
      noInnerInstructions: tx.meta.innerInstructions.length === 0,
      transferChecked: transfer?.program === "spl-token" && checked?.type === "transferChecked" &&
        checked.info.authority === config.payer && checked.info.source === accounts.sourceTokenAccount &&
        checked.info.destination === accounts.recipientTokenAccount && checked.info.mint === config.mint &&
        checked.info.tokenAmount.amount === PRICES["provider-a"] && checked.info.tokenAmount.decimals === config.decimals,
      memo: memo?.program === "spl-memo" && memo.parsed === agreementMemo(outcome.agreementHash),
      sourceDelta: delta(accounts.sourceTokenAccount) === -BigInt(PRICES["provider-a"]),
      destinationDelta: delta(accounts.recipientTokenAccount) === BigInt(PRICES["provider-a"])
    };
    record({ slot: tx.slot, blockTime: tx.blockTime === null ? null : new Date(tx.blockTime * 1000).toISOString(), feeLamports: tx.meta.fee, independent });
    expect(Object.entries(independent).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([]);
    const after = await checkDevnetBootstrap(rpc, config);
    record({ after: after.observed, finishedAt: new Date().toISOString() });
  });
});
