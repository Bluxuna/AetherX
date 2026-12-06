/**
 * S3-12: one complete Devnet settlement through the real worker steps. Always
 * skipped unless every opt-in is given (CI and `pnpm test` never give them):
 *
 *   AETHERX_DEVNET_SETTLEMENT=1                 explicit opt-in (approved under SC-26)
 *   AETHERX_DEVNET_ENV_FILE=<git-ignored .env>  holds DEVNET_PAYER_SECRET_KEY (mode 0600)
 *   AETHERX_TEST_DATABASE_URL=<throwaway local PostgreSQL admin URL>
 *   AETHERX_DEVNET_REPORT=<path>                optional: public facts as JSON
 *   SOLANA_RPC_URL                              optional: default public Devnet RPC
 *
 * A fixture job with a real canonical agreement is persisted in a fresh
 * database; the worker signs and persists the attempt once, broadcasts only
 * those bytes, reconciles until finalized, verifies the receipt from the landed
 * transaction, and spends the reservation. The result is then checked again
 * independently with `jsonParsed` RPC output, not with the code under test.
 * The key is copied into a temporary file outside the repository (as the
 * worker requires), never printed, and deleted afterwards. Nothing is ever
 * signed a second time: on any failure the attempt is left for reconciliation.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { createAgreementNonce, hashAgreement } from "@aetherx/protocol";
import type { Agreement } from "@aetherx/protocol";
import { agreementMemo, checkDevnetBootstrap, createJsonRpcCall, deriveBootstrapAccounts, fetchSettlementSnapshot, parseBootstrapConfig } from "@aetherx/solana";
import type { BootstrapReport, JsonRpcCall, SettlementLifetime } from "@aetherx/solana";
import { agreementFixture } from "@aetherx/test-support";
import { createKeyPairSignerFromBytes, getBase58Encoder } from "@solana/kit";
import { afterAll, describe, expect, it } from "vitest";
import { TEST_ADMIN_URL, createTestDatabase, seedSettlement } from "../../../packages/db/tests/test-database.js";
import type { TestDatabase } from "../../../packages/db/tests/test-database.js";
import {
  broadcastSettlementAttempt, createSettlementSigner, loadPaymentKey, prepareSettlementAttempt, reconcileSettlementAttempt, verifySettlementReceipt
} from "../src/index.js";

const ENV_FILE = process.env["AETHERX_DEVNET_ENV_FILE"];
const LIVE = process.env["AETHERX_DEVNET_SETTLEMENT"] === "1" && Boolean(ENV_FILE) && Boolean(TEST_ADMIN_URL);
const RPC_URL = process.env["SOLANA_RPC_URL"] ?? "https://api.devnet.solana.com";
const REPORT = process.env["AETHERX_DEVNET_REPORT"];
const BOOTSTRAP = new URL("../../../infra/devnet/bootstrap.json", import.meta.url);
const AMOUNT = "2500000";

const report: Record<string, unknown> = {};
function record(facts: Record<string, unknown>): void {
  Object.assign(report, facts);
  if (REPORT) writeFileSync(REPORT, `${JSON.stringify(report, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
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

interface ParsedInstruction { program?: string; programId?: string; parsed?: unknown }
interface ParsedTransaction {
  slot: number;
  blockTime: number | null;
  meta: {
    err: unknown; fee: number; innerInstructions: unknown[];
    preTokenBalances: { accountIndex: number; mint: string; uiTokenAmount: { amount: string } }[];
    postTokenBalances: { accountIndex: number; mint: string; uiTokenAmount: { amount: string } }[];
  };
  transaction: { signatures: string[]; message: { accountKeys: { pubkey: string; signer: boolean }[]; instructions: ParsedInstruction[] } };
}

describe.skipIf(!LIVE)("S3-12 one complete Devnet settlement (real Devnet, opt-in)", () => {
  let db: TestDatabase | undefined;
  let keyDir: string | undefined;
  let settled = false;
  afterAll(async () => {
    if (keyDir) rmSync(keyDir, { recursive: true, force: true });
    // An unsettled run keeps its database for investigation; the attempt must be reconciled, never signed again.
    if (settled) await db?.drop();
  });

  it("finalizes a real permitted transfer for a persisted fixture job and verifies it independently", { timeout: 240_000 }, async () => {
    const rpc: JsonRpcCall = createJsonRpcCall(RPC_URL, { timeoutMs: 20_000 });
    const config = parseBootstrapConfig(JSON.parse(readFileSync(BOOTSTRAP, "utf8")));
    const accounts = await deriveBootstrapAccounts(config);
    const before: BootstrapReport = await checkDevnetBootstrap(rpc, config);
    record({ startedAt: new Date().toISOString(), rpc: new URL(RPC_URL).host, genesisHash: before.genesisHash, accounts, before: before.observed });
    expect(before.failures).toEqual([]);

    // The worker key, copied outside the repository for loadPaymentKey; it must be the configured payer.
    const secret = payerSecret(ENV_FILE ?? "");
    expect((await createKeyPairSignerFromBytes(secret)).address).toBe(config.payer);
    keyDir = mkdtempSync(join(tmpdir(), "aetherx-s3-12-"));
    const keyPath = join(keyDir, "payment-key.json");
    writeFileSync(keyPath, JSON.stringify([...secret]), { mode: 0o600 });
    secret.fill(0);
    const key = await loadPaymentKey(keyPath);
    rmSync(keyDir, { recursive: true, force: true });
    keyDir = undefined;

    // A persisted fixture job with a real canonical agreement for the bootstrap's accounts.
    const base = agreementFixture();
    const paymentExpiry = new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const agreement: Agreement = {
      ...base, jobId: `devnet-s3-12-${Date.now()}`, agreementNonce: createAgreementNonce(),
      payment: {
        ...base.payment, mint: config.mint, decimals: config.decimals, payer: config.payer, sourceTokenAccount: accounts.sourceTokenAccount,
        recipientOwner: config.recipientOwner, recipientTokenAccount: accounts.recipientTokenAccount, amount: AMOUNT, paymentExpiry
      }
    };
    const { bytes, hash } = hashAgreement(agreement);
    db = await createTestDatabase();
    const intentId = await seedSettlement(db.owner, {
      jobId: agreement.jobId, providerId: agreement.providerId, agreementBytes: bytes, agreementHash: hash, amount: AMOUNT,
      mint: config.mint, recipientOwner: config.recipientOwner, recipientTokenAccount: accounts.recipientTokenAccount
    });
    record({ jobId: agreement.jobId, agreementHash: hash, memo: agreementMemo(hash), amount: AMOUNT, decimals: config.decimals });
    const pool = db.pool("worker");

    // Sign and persist once (S3-05), with the lifetime and accounts read from Devnet.
    const signer = createSettlementSigner(key, {
      allowedMint: config.mint, approvedDestinations: [{ recipientOwner: config.recipientOwner, recipientTokenAccount: accounts.recipientTokenAccount }],
      minPayerLamports: config.minPayerLamports
    });
    const readLifetime = async (): Promise<SettlementLifetime> => {
      const latest = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]) as { value: { blockhash: string; lastValidBlockHeight: number } };
      return { blockhash: latest.value.blockhash, lastValidBlockHeight: BigInt(latest.value.lastValidBlockHeight) };
    };
    const prepared = await prepareSettlementAttempt({
      db: pool, signer, workerId: "s3-12-worker", leaseMs: 300_000, readLifetime, readSnapshot: (terms) => fetchSettlementSnapshot(rpc, terms)
    }, intentId);
    if (prepared.status !== "persisted") throw new Error(`not persisted: ${prepared.status}`);
    const { lease, signature } = prepared;
    record({ signature, explorer: `https://explorer.solana.com/tx/${signature}?cluster=devnet`, persistedAt: new Date().toISOString() });

    // Broadcast the persisted bytes (S3-06) and reconcile until finalized (S3-07); resend only the same bytes.
    const limits = { maxBroadcasts: 5, minIntervalMs: 5_000 };
    const broadcasts: string[] = [];
    const reconciliations: string[] = [];
    broadcasts.push((await broadcastSettlementAttempt({ db: pool, rpc, limits }, lease)).status);
    const deadline = Date.now() + 180_000;
    let finalized = false;
    while (!finalized && Date.now() < deadline) {
      await sleep(4_000);
      const outcome = await reconcileSettlementAttempt({ db: pool, primary: rpc }, lease);
      reconciliations.push(outcome.status);
      if (outcome.status === "finalized-success") finalized = true;
      else if (outcome.status === "not-found-after-expiry" || outcome.status === "finalized-failure" || outcome.status === "not-current") break;
      else if (outcome.status === "pending") broadcasts.push((await broadcastSettlementAttempt({ db: pool, rpc, limits }, lease)).status);
    }
    record({ broadcasts, reconciliations: [...new Set(reconciliations)], reconciliationRounds: reconciliations.length });
    expect(finalized).toBe(true);

    // Verify the receipt from the landed transaction and settle (S3-09, S3-10).
    const verified = await verifySettlementReceipt({ db: pool, rpc }, lease);
    if (verified.status !== "recorded") throw new Error(`receipt not recorded: ${JSON.stringify(verified)}`);
    expect(verified.recording).toMatchObject({ commitment: "finalized", jobState: "PAYMENT_FINALIZED", spent: true, fee: "recorded" });
    const { rows } = await db.owner.query<Record<string, string>>(
      `SELECT a.state AS attempt, i.state AS intent, j.state AS job, r.state AS reservation, a.fee_lamports::text AS fee,
              p.reserved_amount::text AS reserved, p.spent_amount::text AS spent, p.fee_spent_lamports::text AS fee_spent,
              rc.slot::text AS slot, rc.block_time::text AS block_time
         FROM aetherx.payment_attempts a JOIN aetherx.payment_intents i ON i.id = a.intent_id JOIN aetherx.jobs j ON j.id = i.job_id
         JOIN aetherx.budget_reservations r ON r.job_id = j.id JOIN aetherx.policies p ON p.id = r.policy_id
         JOIN aetherx.payment_receipts rc ON rc.attempt_id = a.id AND rc.commitment = 'finalized' WHERE i.id = $1`, [intentId]);
    const state = rows[0];
    expect(state).toMatchObject({ attempt: "FINALIZED", intent: "FINALIZED", job: "PAYMENT_FINALIZED", reservation: "SPENT", reserved: "0", spent: AMOUNT });
    expect(state?.["fee_spent"]).toBe(state?.["fee"]);
    record({ database: state });
    settled = true;

    // Independent check from jsonParsed RPC output, not from the receipt code.
    const tx = await rpc("getTransaction", [signature, { commitment: "finalized", encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }]) as ParsedTransaction;
    const [transfer, memo] = tx.transaction.message.instructions;
    const keys = tx.transaction.message.accountKeys;
    const checked = transfer?.parsed as {
      type?: string; info: { authority?: string; source?: string; destination?: string; mint?: string; tokenAmount: { amount?: string; decimals?: number } };
    } | undefined;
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
        Object.keys(checked.info).sort().join() === "authority,destination,mint,source,tokenAmount" &&
        checked.info.authority === config.payer && checked.info.source === accounts.sourceTokenAccount &&
        checked.info.destination === accounts.recipientTokenAccount && checked.info.mint === config.mint &&
        checked.info.tokenAmount.amount === AMOUNT && checked.info.tokenAmount.decimals === config.decimals,
      memo: memo?.program === "spl-memo" && memo.parsed === agreementMemo(hash),
      sourceDelta: delta(accounts.sourceTokenAccount) === -BigInt(AMOUNT),
      destinationDelta: delta(accounts.recipientTokenAccount) === BigInt(AMOUNT)
    };
    record({ slot: tx.slot, blockTime: tx.blockTime === null ? null : new Date(tx.blockTime * 1000).toISOString(), feeLamports: tx.meta.fee, independent });
    expect(Object.entries(independent).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([]);

    const after = await checkDevnetBootstrap(rpc, config);
    record({ after: after.observed, finishedAt: new Date().toISOString() });
    expect(BigInt(after.observed.recipientBalance ?? "0") - BigInt(before.observed.recipientBalance ?? "0")).toBe(BigInt(AMOUNT));
    expect(BigInt(before.observed.sourceBalance ?? "0") - BigInt(after.observed.sourceBalance ?? "0")).toBe(BigInt(AMOUNT));
  });
});
