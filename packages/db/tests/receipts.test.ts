/**
 * S3-09 / S3-10: verified receipts and final accounting in the database. A
 * finalized receipt spends the reservation exactly once; pending and unknown
 * outcomes keep it; network fees go to the SOL allowance once. Runs as LOGIN
 * members of the real roles against an actual PostgreSQL server. Skipped
 * without AETHERX_TEST_DATABASE_URL (CI always sets it).
 */
import { createHash } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  claimSettlementLease, listAttemptsAwaitingFee, listReceipts, recordFailedAttemptFee, recordVerifiedReceipt
} from "../src/index.js";
import type { SettlementLease, VerifiedReceiptInput } from "../src/index.js";
import { ADDRESS, FAILED_WITH_EVIDENCE, TEST_ADMIN_URL, createTestDatabase, fakeSignature, seedSettlement } from "./test-database.js";
import type { TestDatabase } from "./test-database.js";

let db: TestDatabase;
let api: pg.Pool;
let worker: pg.Pool;
let provider: pg.Pool;
let jobs = 0;
let signatures = 0;
const AMOUNT = "2500000";
const [MINT, RECIPIENT_OWNER, RECIPIENT_ACCOUNT, SOURCE] = ADDRESS;

interface Paid { jobId: string; intentId: string; lease: SettlementLease; attemptId: string; signature: string; hash: string }

/** An authorized intent with attempt 1 persisted under a lease and moved to `state`. */
async function paid(state: string): Promise<Paid> {
  jobs += 1;
  const jobId = `job-v${jobs}`;
  const payment = { network: "devnet", mint: MINT, sourceTokenAccount: SOURCE, recipientOwner: RECIPIENT_OWNER, recipientTokenAccount: RECIPIENT_ACCOUNT, amount: AMOUNT };
  const bytes = Buffer.from(JSON.stringify({ jobId, providerId: "provider-a", payment }));
  const hash = createHash("sha256").update(bytes).digest("hex");
  const intentId = await seedSettlement(db.owner, { jobId, agreementBytes: bytes, agreementHash: hash, amount: AMOUNT, mint: MINT,
    recipientOwner: RECIPIENT_OWNER, recipientTokenAccount: RECIPIENT_ACCOUNT });
  const lease = await claimSettlementLease(worker, { intentId, owner: "worker-a", durationMs: 60_000 });
  if (!lease) throw new Error("no lease");
  signatures += 1;
  const signature = fakeSignature(7000 + signatures);
  const { rows } = await db.owner.query<{ id: string }>(
    `INSERT INTO aetherx.payment_attempts (intent_id, attempt_number, signature, wire_transaction, blockhash, last_valid_block_height, state, lease_owner, lease_fence)
     VALUES ($1, 1, $2, 'AAAA', $3, 1000, 'SIGNED', $4, $5) RETURNING id::text`, [intentId, signature, ADDRESS[3], lease.owner, lease.fence.toString()]);
  const attemptId = rows[0]?.id ?? "";
  await setAttempt(attemptId, state);
  return { jobId, intentId, lease, attemptId, signature, hash };
}

async function setAttempt(attemptId: string, state: string): Promise<void> {
  const set = state === "FAILED" ? FAILED_WITH_EVIDENCE
    : state === "EXPIRED" ? `state = 'EXPIRED', reconciliation = '{"outcome": "conclusive-expiry"}'` : `state = '${state}'`;
  if (state !== "SIGNED") await db.owner.query(`UPDATE aetherx.payment_attempts SET ${set} WHERE id = $1`, [attemptId]);
}

const receipt = (p: Paid, commitment: "confirmed" | "finalized", overrides: Partial<VerifiedReceiptInput> = {}): VerifiedReceiptInput => ({
  attemptId: p.attemptId, signature: p.signature, commitment, slot: 4242n, blockTime: new Date("2026-12-05T14:30:00Z"), agreementHash: p.hash,
  amount: AMOUNT, mint: MINT, sourceTokenAccount: SOURCE, recipientTokenAccount: RECIPIENT_ACCOUNT, feeLamports: 5000n, ...overrides
});

async function money(jobId: string) {
  const { rows } = await db.owner.query<{
    job: string; intent: string; reservation: string; reserved: string; spent: string; fee_spent: string; lease: string | null;
  }>(
    `SELECT j.state AS job, i.state AS intent, r.state AS reservation, p.reserved_amount::text AS reserved, p.spent_amount::text AS spent,
            p.fee_spent_lamports::text AS fee_spent, i.lease_owner AS lease
       FROM aetherx.jobs j JOIN aetherx.payment_intents i ON i.job_id = j.id
       JOIN aetherx.budget_reservations r ON r.job_id = j.id JOIN aetherx.policies p ON p.id = r.policy_id WHERE j.id = $1`, [jobId]);
  return rows[0];
}

async function eventTypes(jobId: string): Promise<string[]> {
  const { rows } = await db.owner.query<{ type: string }>("SELECT type FROM aetherx.job_events WHERE job_id = $1 ORDER BY seq", [jobId]);
  return rows.map((r) => r.type);
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "none";
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
}

function insertReceipt(client: pg.Pool | pg.Client, p: Paid, commitment: string, overrides: Record<string, string> = {}) {
  const v = { signature: p.signature, agreement_hash: p.hash, amount: AMOUNT, mint: MINT, source: SOURCE, recipient: RECIPIENT_ACCOUNT, ...overrides };
  return client.query(
    `INSERT INTO aetherx.payment_receipts (attempt_id, commitment, signature, slot, block_time, agreement_hash, amount, mint,
       source_token_account, recipient_token_account, fee_lamports)
     VALUES ($1, $2, $3, 1, now(), $4, $5, $6, $7, $8, 5000)`,
    [p.attemptId, commitment, v.signature, v.agreement_hash, v.amount, v.mint, v.source, v.recipient]);
}

const HELD = { reservation: "RESERVED", reserved: AMOUNT, spent: "0" };

describe.skipIf(!TEST_ADMIN_URL)("S3-09/S3-10 receipts and final accounting (actual database)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    api = db.pool("api");
    worker = db.pool("worker");
    provider = db.pool("provider");
    await db.owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ('user-2', 'Other') ON CONFLICT DO NOTHING");
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("records a confirmed receipt, then a finalized one that spends the reservation exactly once", async () => {
    const p = await paid("CONFIRMED");
    const seeded = (await eventTypes(p.jobId)).length;
    expect(await recordVerifiedReceipt(worker, p.lease, receipt(p, "confirmed")))
      .toEqual({ status: "recorded", commitment: "confirmed", newReceipt: true, jobState: "PAYMENT_CONFIRMED", spent: false, fee: null });
    expect(await money(p.jobId)).toMatchObject({ job: "PAYMENT_CONFIRMED", intent: "CONFIRMED", ...HELD, fee_spent: "0" });
    // An exact retry changes nothing.
    expect(await recordVerifiedReceipt(worker, p.lease, receipt(p, "confirmed"))).toMatchObject({ status: "recorded", newReceipt: false });
    // Finalized needs reconciliation to have finalized the attempt first.
    expect(await recordVerifiedReceipt(worker, p.lease, receipt(p, "finalized"))).toEqual({ status: "not-recordable", reason: "attempt is CONFIRMED" });

    await setAttempt(p.attemptId, "FINALIZED");
    expect(await recordVerifiedReceipt(worker, p.lease, receipt(p, "finalized")))
      .toEqual({ status: "recorded", commitment: "finalized", newReceipt: true, jobState: "PAYMENT_FINALIZED", spent: true, fee: "recorded" });
    expect(await money(p.jobId)).toEqual({
      job: "PAYMENT_FINALIZED", intent: "FINALIZED", reservation: "SPENT", reserved: "0", spent: AMOUNT, fee_spent: "5000", lease: null
    });
    expect((await eventTypes(p.jobId)).slice(seeded)).toEqual([
      "STATE_CHANGED", "PAYMENT_RECEIPT_VERIFIED", "STATE_CHANGED", "PAYMENT_RECEIPT_VERIFIED", "BUDGET_SPENT", "NETWORK_FEE_RECORDED"
    ]);
    // The lease ended with the settlement: nothing can apply it again.
    expect(await recordVerifiedReceipt(worker, p.lease, receipt(p, "finalized"))).toEqual({ status: "lease-lost" });
    expect(await money(p.jobId)).toMatchObject({ reserved: "0", spent: AMOUNT, fee_spent: "5000" });
  });

  it("finalizes an unknown or pending payment through confirmed in one transaction", async () => {
    for (const start of ["PAYMENT_UNKNOWN", "PAYMENT_PENDING"]) {
      const p = await paid("FINALIZED");
      if (start === "PAYMENT_UNKNOWN") {
        await db.owner.query("UPDATE aetherx.jobs SET state = 'PAYMENT_UNKNOWN' WHERE id = $1", [p.jobId]);
        await db.owner.query("UPDATE aetherx.payment_intents SET state = 'UNKNOWN' WHERE id = $1", [p.intentId]);
      }
      expect(await recordVerifiedReceipt(worker, p.lease, receipt(p, "finalized"))).toMatchObject({ status: "recorded", jobState: "PAYMENT_FINALIZED", spent: true });
      const { rows } = await db.owner.query<{ payload: { from: string; to: string } }>(
        "SELECT payload FROM aetherx.job_events WHERE job_id = $1 AND type = 'STATE_CHANGED' ORDER BY seq DESC LIMIT 2", [p.jobId]);
      expect(rows.map((r) => `${r.payload.from}->${r.payload.to}`).reverse()).toEqual([`${start}->PAYMENT_CONFIRMED`, "PAYMENT_CONFIRMED->PAYMENT_FINALIZED"]);
      expect(await money(p.jobId)).toMatchObject({ reservation: "SPENT", reserved: "0", spent: AMOUNT });
    }
  });

  it("confirms an unknown payment from a confirmed receipt, keeping the reservation", async () => {
    const p = await paid("CONFIRMED");
    await db.owner.query("UPDATE aetherx.jobs SET state = 'PAYMENT_UNKNOWN' WHERE id = $1", [p.jobId]);
    await db.owner.query("UPDATE aetherx.payment_intents SET state = 'UNKNOWN' WHERE id = $1", [p.intentId]);
    expect(await recordVerifiedReceipt(worker, p.lease, receipt(p, "confirmed"))).toMatchObject({ status: "recorded", jobState: "PAYMENT_CONFIRMED", spent: false });
    expect(await money(p.jobId)).toMatchObject({ job: "PAYMENT_CONFIRMED", intent: "CONFIRMED", ...HELD });
  });

  it("spends exactly once under concurrent recordings", async () => {
    const p = await paid("FINALIZED");
    const results = await Promise.all(Array.from({ length: 6 }, () => recordVerifiedReceipt(worker, p.lease, receipt(p, "finalized"))));
    expect(results.filter((r) => r.status === "recorded")).toHaveLength(1);
    expect(results.filter((r) => r.status === "lease-lost")).toHaveLength(5);
    expect(await money(p.jobId)).toMatchObject({ reservation: "SPENT", reserved: "0", spent: AMOUNT, fee_spent: "5000" });
    expect((await eventTypes(p.jobId)).filter((t) => t === "BUDGET_SPENT")).toHaveLength(1);
  });

  it("refuses a receipt that does not match its attempt and agreement, for every role", async () => {
    const p = await paid("FINALIZED");
    for (const [field, value] of [
      ["signature", fakeSignature(1)], ["agreement_hash", "ab".repeat(32)], ["amount", "2500001"], ["mint", ADDRESS[2]],
      ["source", RECIPIENT_ACCOUNT], ["recipient", SOURCE]
    ] as const) {
      expect(await code(insertReceipt(worker, p, "finalized", { [field]: value })), field).toBe("AXV01");
      expect(await code(insertReceipt(db.owner, p, "finalized", { [field]: value })), field).toBe("AXV01");
    }
    // The intent's and the job's copies of the agreement hash are each checked; they agree unless changed by hand.
    const split = await paid("FINALIZED");
    await db.owner.query("UPDATE aetherx.payment_intents SET agreement_hash = $2 WHERE id = $1", [split.intentId, "cd".repeat(32)]);
    expect(await code(insertReceipt(db.owner, split, "finalized"))).toBe("AXV01");
    expect(await code(insertReceipt(db.owner, split, "finalized", { agreement_hash: "cd".repeat(32) }))).toBe("AXV01");
    expect(await recordVerifiedReceipt(worker, p.lease, receipt(p, "finalized", { signature: fakeSignature(2) })))
      .toEqual({ status: "not-recordable", reason: "not this intent's attempt with this signature" });
    await expect(recordVerifiedReceipt(worker, p.lease, receipt(p, "finalized", { amount: "1" }))).rejects.toMatchObject({ code: "AXV01" });
    expect(await money(p.jobId)).toMatchObject({ job: "PAYMENT_PENDING", intent: "AUTHORIZED", ...HELD });
    // Receipts are append-only.
    expect(await code(insertReceipt(worker, p, "finalized"))).toBe("none");
    expect(await code(db.owner.query("UPDATE aetherx.payment_receipts SET slot = 2 WHERE attempt_id = $1", [p.attemptId]))).toBe("23514");
    expect(await code(db.owner.query("DELETE FROM aetherx.payment_receipts WHERE attempt_id = $1", [p.attemptId]))).toBe("23514");
    expect(await code(worker.query("UPDATE aetherx.payment_receipts SET slot = 2 WHERE attempt_id = $1", [p.attemptId]))).toBe("42501");
  });

  it("keeps the reservation for pending and unknown outcomes: no receipt, no spend", async () => {
    for (const state of ["SIGNED", "BROADCAST", "UNKNOWN", "FAILED", "EXPIRED"]) {
      const p = await paid(state);
      for (const commitment of ["confirmed", "finalized"]) expect(await code(insertReceipt(db.owner, p, commitment)), `${state} ${commitment}`).toBe("AXV01");
      expect(await recordVerifiedReceipt(worker, p.lease, receipt(p, "confirmed"))).toEqual({ status: "not-recordable", reason: `attempt is ${state}` });
      expect(await code(db.owner.query("UPDATE aetherx.budget_reservations SET state = 'SPENT' WHERE job_id = $1", [p.jobId]))).not.toBe("none");
      expect(await money(p.jobId)).toMatchObject(HELD);
    }
    // A confirmed attempt can have a confirmed receipt, never a finalized one.
    const confirmed = await paid("CONFIRMED");
    expect(await code(insertReceipt(db.owner, confirmed, "finalized"))).toBe("AXV01");
    expect(await code(insertReceipt(db.owner, confirmed, "confirmed"))).toBe("none");
  });

  it("requires a verified receipt for every payment state, for every role", async () => {
    const p = await paid("FINALIZED");
    const set = (table: string, column: string, value: string) =>
      code(db.owner.query(`UPDATE aetherx.${table} SET state = '${value}' WHERE ${column} = $1`, [table === "payment_intents" ? p.intentId : p.jobId]));
    expect(await set("jobs", "id", "PAYMENT_CONFIRMED")).toBe("AXV01");
    expect(await set("payment_intents", "id", "CONFIRMED")).toBe("AXV01");
    expect(await set("payment_intents", "id", "FINALIZED")).toBe("AXV01");
    expect(await set("budget_reservations", "job_id", "SPENT")).toBe("AXV01");
    // A confirmed receipt allows confirmed states only.
    await insertReceipt(db.owner, p, "confirmed");
    expect(await set("jobs", "id", "PAYMENT_CONFIRMED")).toBe("none");
    expect(await set("jobs", "id", "PAYMENT_FINALIZED")).toBe("AXV01");
    expect(await set("payment_intents", "id", "FINALIZED")).toBe("AXV01");
    expect(await set("budget_reservations", "job_id", "SPENT")).toBe("AXV01");
    expect(await money(p.jobId)).toMatchObject(HELD);
    // A state change that does not touch the state is not blocked.
    expect(await code(db.owner.query("UPDATE aetherx.jobs SET updated_at = now() WHERE id = $1", [p.jobId]))).toBe("none");
  });

  it("moves the policy counters with the spend itself, whoever spends", async () => {
    const p = await paid("FINALIZED");
    await insertReceipt(db.owner, p, "finalized");
    await worker.query("UPDATE aetherx.budget_reservations SET state = 'SPENT' WHERE job_id = $1", [p.jobId]);
    expect(await money(p.jobId)).toMatchObject({ reservation: "SPENT", reserved: "0", spent: AMOUNT });
    expect(await code(worker.query("UPDATE aetherx.budget_reservations SET state = 'SPENT' WHERE job_id = $1", [p.jobId]))).toBe("none");
    expect(await money(p.jobId)).toMatchObject({ reserved: "0", spent: AMOUNT });
    expect(await code(worker.query("UPDATE aetherx.policies SET spent_amount = 0 WHERE id = $1", [`policy-${p.jobId}`]))).toBe("42501");
  });

  it("records a failed attempt's fee once, on the SOL allowance only", async () => {
    const p = await paid("FAILED");
    expect((await listAttemptsAwaitingFee(worker)).map((c) => c.attemptId)).toContain(p.attemptId);
    expect(await recordFailedAttemptFee(worker, { attemptId: p.attemptId, signature: fakeSignature(3), feeLamports: 5000n }))
      .toEqual({ status: "not-recordable", reason: "signature differs" });
    expect(await recordFailedAttemptFee(worker, { attemptId: p.attemptId, signature: p.signature, feeLamports: 5000n })).toEqual({ status: "recorded" });
    expect(await recordFailedAttemptFee(worker, { attemptId: p.attemptId, signature: p.signature, feeLamports: 6000n })).toEqual({ status: "already-recorded" });
    expect(await money(p.jobId)).toMatchObject({ ...HELD, fee_spent: "5000" });
    expect((await listAttemptsAwaitingFee(worker)).map((c) => c.attemptId)).not.toContain(p.attemptId);
    expect(await eventTypes(p.jobId)).toContain("NETWORK_FEE_RECORDED");
    for (const state of ["SIGNED", "EXPIRED"]) {
      const other = await paid(state);
      expect(await recordFailedAttemptFee(worker, { attemptId: other.attemptId, signature: other.signature, feeLamports: 5000n }))
        .toEqual({ status: "not-recordable", reason: `attempt is ${state}` });
    }
    expect(await recordFailedAttemptFee(worker, { attemptId: "999999", signature: p.signature, feeLamports: 1n }))
      .toEqual({ status: "not-recordable", reason: "attempt does not exist" });
    await expect(recordFailedAttemptFee(worker, { attemptId: p.attemptId, signature: p.signature, feeLamports: -1n })).rejects.toThrow(RangeError);
  });

  it("guards fees in the database for every role", async () => {
    const live = await paid("SIGNED");
    const failedFirst = await paid("FAILED");
    expect(await code(db.owner.query(
      `INSERT INTO aetherx.payment_attempts (intent_id, attempt_number, signature, wire_transaction, blockhash, last_valid_block_height, state,
         lease_owner, lease_fence, fee_lamports)
       VALUES ($1, 2, $2, 'AAAA', $3, 1000, 'SIGNED', $4, $5, 5000)`,
      [failedFirst.intentId, fakeSignature(9999), ADDRESS[3], failedFirst.lease.owner, failedFirst.lease.fence.toString()]))).toBe("AXV02");
    expect(await code(db.owner.query("UPDATE aetherx.payment_attempts SET fee_lamports = 5000 WHERE id = $1", [live.attemptId]))).toBe("AXV02");
    const failed = await paid("FAILED");
    await db.owner.query("UPDATE aetherx.payment_attempts SET fee_lamports = 5000 WHERE id = $1", [failed.attemptId]);
    expect(await code(db.owner.query("UPDATE aetherx.payment_attempts SET fee_lamports = 1 WHERE id = $1", [failed.attemptId]))).toBe("AXV02");
    expect(await code(db.owner.query("UPDATE aetherx.payment_attempts SET fee_lamports = NULL WHERE id = $1", [failed.attemptId]))).toBe("AXV02");
    expect(await money(failed.jobId)).toMatchObject({ fee_spent: "5000" });
    const finalized = await paid("FINALIZED");
    expect(await code(db.owner.query("UPDATE aetherx.payment_attempts SET fee_lamports = 5000 WHERE id = $1", [finalized.attemptId]))).toBe("AXV02");
    await insertReceipt(db.owner, finalized, "finalized");
    expect(await code(db.owner.query("UPDATE aetherx.payment_attempts SET fee_lamports = 4999 WHERE id = $1", [finalized.attemptId]))).toBe("AXV02");
    expect(await code(db.owner.query("UPDATE aetherx.payment_attempts SET fee_lamports = 5000 WHERE id = $1", [finalized.attemptId]))).toBe("none");
    // A recording whose fee differs from the finalized receipt already stored fails as a whole; it is never reported as an allowance problem.
    const conflicting = await paid("FINALIZED");
    await insertReceipt(db.owner, conflicting, "finalized");
    await expect(recordVerifiedReceipt(worker, conflicting.lease, receipt(conflicting, "finalized", { feeLamports: 6000n }))).rejects.toMatchObject({ code: "AXV02" });
    expect(await money(conflicting.jobId)).toMatchObject({ job: "PAYMENT_PENDING", ...HELD, fee_spent: "0" });
  });

  it("does not record a fee beyond the allowance, and never blocks spending for it", async () => {
    const failed = await paid("FAILED");
    await db.owner.query("UPDATE aetherx.policies SET fee_allowance_lamports = 4999 WHERE id = $1", [`policy-${failed.jobId}`]);
    expect(await recordFailedAttemptFee(worker, { attemptId: failed.attemptId, signature: failed.signature, feeLamports: 5000n }))
      .toEqual({ status: "allowance-exceeded" });
    expect(await money(failed.jobId)).toMatchObject({ fee_spent: "0" });
    expect((await listAttemptsAwaitingFee(worker)).map((c) => c.attemptId)).toContain(failed.attemptId);

    const p = await paid("FINALIZED");
    await db.owner.query("UPDATE aetherx.policies SET fee_allowance_lamports = 4999 WHERE id = $1", [`policy-${p.jobId}`]);
    expect(await recordVerifiedReceipt(worker, p.lease, receipt(p, "finalized"))).toMatchObject({ status: "recorded", spent: true, fee: "allowance-exceeded" });
    expect(await money(p.jobId)).toMatchObject({ job: "PAYMENT_FINALIZED", reservation: "SPENT", spent: AMOUNT, fee_spent: "0" });
    expect(await eventTypes(p.jobId)).not.toContain("NETWORK_FEE_RECORDED");
  });

  it("lists receipts only to the job's owner and keeps other roles out", async () => {
    const p = await paid("CONFIRMED");
    await recordVerifiedReceipt(worker, p.lease, receipt(p, "confirmed"));
    expect(await listReceipts(api, "user-1", p.jobId)).toEqual([{
      attemptNumber: 1, commitment: "confirmed", signature: p.signature, slot: "4242", blockTime: new Date("2026-12-05T14:30:00Z"),
      agreementHash: p.hash, amount: AMOUNT, mint: MINT, sourceTokenAccount: SOURCE, recipientTokenAccount: RECIPIENT_ACCOUNT,
      feeLamports: "5000", verifiedAt: expect.any(Date) as Date
    }]);
    expect(await listReceipts(api, "user-2", p.jobId)).toEqual([]);
    await expect(listReceipts(api, "bad owner", p.jobId)).rejects.toThrow(TypeError);
    expect(await code(insertReceipt(api, p, "confirmed"))).toBe("42501");
    expect(await code(provider.query("SELECT 1 FROM aetherx.payment_receipts"))).toBe("42501");
    expect(await code(api.query("SELECT aetherx.job_has_receipt($1, 'confirmed')", [p.jobId]))).toBe("42501");
    await expect(recordVerifiedReceipt(worker, p.lease, receipt(p, "confirmed", { attemptId: "x" }))).rejects.toThrow(TypeError);
    await expect(recordVerifiedReceipt(worker, p.lease, receipt(p, "confirmed", { slot: -1n }))).rejects.toThrow(RangeError);
    await expect(recordVerifiedReceipt(worker, p.lease, receipt(p, "confirmed", { blockTime: new Date("x") }))).rejects.toThrow(TypeError);
  });
});
