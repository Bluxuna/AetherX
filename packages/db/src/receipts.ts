/**
 * S3-09 / S3-10: verified receipts and final accounting.
 *
 * For the payment worker (`aetherx_payment_worker`):
 * - `loadReceiptCandidate` returns the intent's attempt that reconciliation
 *   saw succeed (`CONFIRMED` or `FINALIZED`), with its persisted bytes and the
 *   accepted agreement, only to the current lease holder, so the worker can
 *   verify the landed transaction against them (`checkSettlementReceipt`).
 * - `recordVerifiedReceipt` records a verified receipt and, in the same
 *   transaction, moves the intent and job to confirmed or finalized. At
 *   finalized commitment it also converts the reservation to spent (the
 *   database moves the policy counters with that update, exactly once) and
 *   records the network fee on the SOL allowance. Pending and unknown outcomes
 *   never reach it, so they keep the reservation.
 * - `listAttemptsAwaitingFee` and `recordFailedAttemptFee` record the fee of
 *   an attempt that executed and failed, which costs SOL but moves no tokens.
 *   They need no lease: the fee is a fact about an ended attempt, recorded once.
 * A fee that would exceed the policy's fee allowance is not recorded (the
 * user can raise the allowance, S2-04); spending is not blocked by it.
 *
 * For the API: `listReceipts` reads the owner's receipts for a job (S2-03).
 * Migration 0015 enforces the receipt, state, spending, and fee rules for
 * every role. Lock order: intent, attempt, reservation, job, policy.
 */
import type { ClientBase, Pool } from "pg";
import { transitionJob } from "@aetherx/domain";
import type { JobState } from "@aetherx/domain";
import type { SettlementLease } from "./settlement.js";
import { appendJobEvent } from "./work.js";

type Queryable = Pick<ClientBase, "query">;

export type ReceiptCommitment = "confirmed" | "finalized";

const NUMERIC_ID = /^[1-9][0-9]{0,18}$/;
const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const U64_MAX = 18_446_744_073_709_551_615n;
const CHECK_VIOLATION = "23514";

/** An attempt reconciliation saw succeed, ready for receipt verification. */
export interface ReceiptCandidate {
  attemptId: string;
  attemptNumber: number;
  signature: string;
  state: "CONFIRMED" | "FINALIZED";
  wireTransaction: string;
  blockhash: string;
  lastValidBlockHeight: bigint;
  /** Canonical accepted agreement bytes stored with the job. */
  agreementBytes: Buffer;
  /** Commitments already recorded for this attempt. */
  receipts: ReceiptCommitment[];
  feeLamports: string | null;
}

/** What `checkSettlementReceipt` verified; money as base units. */
export interface VerifiedReceiptInput {
  attemptId: string;
  signature: string;
  commitment: ReceiptCommitment;
  slot: bigint;
  blockTime: Date;
  agreementHash: string;
  amount: string;
  mint: string;
  sourceTokenAccount: string;
  recipientTokenAccount: string;
  feeLamports: bigint;
}

export type FeeRecording = "recorded" | "already-recorded" | "allowance-exceeded";

export type ReceiptRecording =
  /** The lease is not current; nothing was written. */
  | { status: "lease-lost" }
  /** The attempt is not this intent's succeeded attempt with this signature; nothing was written. */
  | { status: "not-recordable"; reason: string }
  | {
    status: "recorded";
    commitment: ReceiptCommitment;
    /** False when this receipt was already recorded (an exact retry). */
    newReceipt: boolean;
    jobState: string;
    /** True once the reservation is spent (finalized only). */
    spent: boolean;
    /** Finalized only: the network fee on the SOL allowance. */
    fee: FeeRecording | null;
  };

function checkReceiptInput(receipt: VerifiedReceiptInput): void {
  if (!NUMERIC_ID.test(receipt.attemptId)) throw new TypeError("attemptId must be a positive integer string");
  if (receipt.commitment !== "confirmed" && receipt.commitment !== "finalized") throw new TypeError("commitment must be confirmed or finalized");
  for (const [label, value] of [["slot", receipt.slot], ["feeLamports", receipt.feeLamports]] as const) {
    if (typeof value !== "bigint" || value < 0n || value > U64_MAX) throw new RangeError(`${label} must be a u64 bigint`);
  }
  if (!(receipt.blockTime instanceof Date) || Number.isNaN(receipt.blockTime.getTime())) throw new TypeError("blockTime must be a valid Date");
}

async function inTransaction<T>(pool: Pool, fn: (client: ClientBase) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** The intent's succeeded attempt, only for the current lease holder; `null` otherwise. */
export async function loadReceiptCandidate(db: Queryable, lease: SettlementLease): Promise<ReceiptCandidate | null> {
  const { rows } = await db.query<Omit<ReceiptCandidate, "lastValidBlockHeight"> & { lastValidBlockHeight: string }>(
    `SELECT a.id::text AS "attemptId", a.attempt_number AS "attemptNumber", a.signature, a.state,
            a.wire_transaction AS "wireTransaction", a.blockhash, a.last_valid_block_height::text AS "lastValidBlockHeight",
            j.agreement_bytes AS "agreementBytes", a.fee_lamports::text AS "feeLamports",
            coalesce((SELECT array_agg(r.commitment ORDER BY r.commitment) FROM aetherx.payment_receipts r WHERE r.attempt_id = a.id),
                     '{}') AS receipts
       FROM aetherx.payment_intents i
       JOIN aetherx.payment_attempts a ON a.intent_id = i.id
       JOIN aetherx.jobs j ON j.id = i.job_id
      WHERE i.id = $1 AND i.lease_owner = $2 AND i.lease_fence = $3 AND i.lease_expires_at > clock_timestamp()
        AND a.state IN ('CONFIRMED', 'FINALIZED') AND j.agreement_bytes IS NOT NULL`,
    [lease.intentId, lease.owner, lease.fence.toString()]);
  const row = rows[0];
  return row ? { ...row, lastValidBlockHeight: BigInt(row.lastValidBlockHeight) } : null;
}

/** Sets an executed attempt's fee once, inside the caller's transaction, without failing it on an exhausted allowance. */
async function recordFee(client: ClientBase, attemptId: string, jobId: string, attemptNumber: number, fee: bigint): Promise<FeeRecording> {
  await client.query("SAVEPOINT record_fee");
  try {
    const { rowCount } = await client.query(
      "UPDATE aetherx.payment_attempts SET fee_lamports = $2, updated_at = now() WHERE id = $1 AND fee_lamports IS NULL",
      [attemptId, fee.toString()]);
    if (rowCount !== 1) {
      await client.query("RELEASE SAVEPOINT record_fee");
      return "already-recorded";
    }
    await appendJobEvent(client, jobId, "NETWORK_FEE_RECORDED", { lamports: fee.toString(), attemptNumber });
    await client.query("RELEASE SAVEPOINT record_fee");
    return "recorded";
  } catch (error) {
    if ((error as { code?: string }).code !== CHECK_VIOLATION) throw error;
    await client.query("ROLLBACK TO SAVEPOINT record_fee");
    return "allowance-exceeded";
  }
}

/**
 * Records a verified receipt under the current lease and applies it, in one
 * transaction: confirmed moves the intent to `CONFIRMED` and the job to
 * `PAYMENT_CONFIRMED`; finalized moves them to `FINALIZED` and
 * `PAYMENT_FINALIZED` (through confirmed), spends the reservation, clears the
 * lease, and records the fee. A repeat of the same receipt changes nothing.
 */
export async function recordVerifiedReceipt(pool: Pool, lease: SettlementLease, receipt: VerifiedReceiptInput): Promise<ReceiptRecording> {
  checkReceiptInput(receipt);
  return inTransaction(pool, async (client) => {
    const intent = await client.query<{ current: boolean; state: string; job_id: string }>(
      `SELECT (lease_owner = $2 AND lease_fence = $3 AND lease_expires_at > clock_timestamp()) AS current, state, job_id
         FROM aetherx.payment_intents WHERE id = $1 FOR UPDATE`,
      [lease.intentId, lease.owner, lease.fence.toString()]);
    const locked = intent.rows[0];
    if (!locked?.current) return { status: "lease-lost" };
    const attempt = await client.query<{ state: string; signature: string; attempt_number: number }>(
      "SELECT state, signature, attempt_number FROM aetherx.payment_attempts WHERE id = $1 AND intent_id = $2 FOR UPDATE",
      [receipt.attemptId, lease.intentId]);
    const row = attempt.rows[0];
    if (!row || row.signature !== receipt.signature) return { status: "not-recordable", reason: "not this intent's attempt with this signature" };
    const allowed = receipt.commitment === "finalized" ? ["FINALIZED"] : ["CONFIRMED", "FINALIZED"];
    if (!allowed.includes(row.state)) return { status: "not-recordable", reason: `attempt is ${row.state}` };

    const inserted = await client.query(
      `INSERT INTO aetherx.payment_receipts (attempt_id, commitment, signature, slot, block_time, agreement_hash, amount, mint,
         source_token_account, recipient_token_account, fee_lamports)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT (attempt_id, commitment) DO NOTHING`,
      [receipt.attemptId, receipt.commitment, receipt.signature, receipt.slot.toString(), receipt.blockTime, receipt.agreementHash,
        receipt.amount, receipt.mint, receipt.sourceTokenAccount, receipt.recipientTokenAccount, receipt.feeLamports.toString()]);
    const newReceipt = inserted.rowCount === 1;
    const jobId = locked.job_id;

    const reservation = await client.query<{ state: string; amount: string; policy_id: string }>(
      "SELECT state, amount::text, policy_id FROM aetherx.budget_reservations WHERE job_id = $1 FOR UPDATE", [jobId]);
    const job = await client.query<{ state: JobState }>("SELECT state FROM aetherx.jobs WHERE id = $1 FOR UPDATE", [jobId]);
    let jobState = job.rows[0]?.state;
    if (!jobState) throw new Error("job of the intent does not exist");
    const advance = async (to: JobState): Promise<void> => {
      if (!jobState) return;
      transitionJob(jobState, to, { verifiedCommitment: receipt.commitment });
      await client.query("UPDATE aetherx.jobs SET state = $2, revision = revision + 1, updated_at = now() WHERE id = $1", [jobId, to]);
      jobState = to;
    };
    if (jobState === "PAYMENT_PENDING" || jobState === "PAYMENT_UNKNOWN") await advance("PAYMENT_CONFIRMED");
    if (receipt.commitment === "finalized" && jobState === "PAYMENT_CONFIRMED") await advance("PAYMENT_FINALIZED");

    if (newReceipt) {
      await appendJobEvent(client, jobId, "PAYMENT_RECEIPT_VERIFIED", {
        commitment: receipt.commitment, signature: receipt.signature, slot: receipt.slot.toString(), amount: receipt.amount,
        attemptNumber: row.attempt_number
      });
    }
    if (receipt.commitment === "confirmed") {
      await client.query(
        "UPDATE aetherx.payment_intents SET state = 'CONFIRMED', updated_at = now() WHERE id = $1 AND state IN ('AUTHORIZED', 'PENDING', 'UNKNOWN')",
        [lease.intentId]);
      return { status: "recorded", commitment: "confirmed", newReceipt, jobState, spent: reservation.rows[0]?.state === "SPENT", fee: null };
    }

    await client.query(
      "UPDATE aetherx.payment_intents SET state = 'FINALIZED', lease_owner = NULL, lease_expires_at = NULL, updated_at = now() WHERE id = $1",
      [lease.intentId]);
    const held = reservation.rows[0];
    let spent = held?.state === "SPENT";
    if (held?.state === "RESERVED") {
      await client.query("UPDATE aetherx.budget_reservations SET state = 'SPENT', updated_at = now() WHERE job_id = $1", [jobId]);
      await appendJobEvent(client, jobId, "BUDGET_SPENT", { amount: held.amount, policyId: held.policy_id });
      spent = true;
    }
    const fee = await recordFee(client, receipt.attemptId, jobId, row.attempt_number, receipt.feeLamports);
    return { status: "recorded", commitment: "finalized", newReceipt, jobState, spent, fee };
  });
}

/** An attempt that executed and failed, whose fee is not recorded yet. */
export interface FeeCandidate {
  attemptId: string;
  attemptNumber: number;
  jobId: string;
  signature: string;
  wireTransaction: string;
  blockhash: string;
  lastValidBlockHeight: bigint;
  agreementBytes: Buffer;
}

/** Failed attempts (finalized failure) without a recorded fee, oldest first. */
export async function listAttemptsAwaitingFee(db: Queryable, limit = 50): Promise<FeeCandidate[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new RangeError("limit must be 1..500");
  const { rows } = await db.query<Omit<FeeCandidate, "lastValidBlockHeight"> & { lastValidBlockHeight: string }>(
    `SELECT a.id::text AS "attemptId", a.attempt_number AS "attemptNumber", i.job_id AS "jobId", a.signature,
            a.wire_transaction AS "wireTransaction", a.blockhash, a.last_valid_block_height::text AS "lastValidBlockHeight",
            j.agreement_bytes AS "agreementBytes"
       FROM aetherx.payment_attempts a
       JOIN aetherx.payment_intents i ON i.id = a.intent_id
       JOIN aetherx.jobs j ON j.id = i.job_id
      WHERE a.state = 'FAILED' AND a.fee_lamports IS NULL AND j.agreement_bytes IS NOT NULL
      ORDER BY a.id LIMIT $1`, [limit]);
  return rows.map((row) => ({ ...row, lastValidBlockHeight: BigInt(row.lastValidBlockHeight) }));
}

/**
 * Records the fee of a failed attempt once, after the worker verified that the
 * attempt's own persisted transaction executed and failed at finalized
 * commitment. Locks the intent, then the attempt.
 */
export async function recordFailedAttemptFee(
  pool: Pool, input: { attemptId: string; signature: string; feeLamports: bigint }
): Promise<{ status: "not-recordable"; reason: string } | { status: FeeRecording }> {
  if (!NUMERIC_ID.test(input.attemptId)) throw new TypeError("attemptId must be a positive integer string");
  if (typeof input.feeLamports !== "bigint" || input.feeLamports < 0n || input.feeLamports > U64_MAX) {
    throw new RangeError("feeLamports must be a u64 bigint");
  }
  return inTransaction(pool, async (client) => {
    const intent = await client.query<{ job_id: string }>(
      `SELECT i.job_id FROM aetherx.payment_intents i
        WHERE i.id = (SELECT intent_id FROM aetherx.payment_attempts WHERE id = $1) FOR UPDATE`, [input.attemptId]);
    const jobId = intent.rows[0]?.job_id;
    if (!jobId) return { status: "not-recordable", reason: "attempt does not exist" };
    const attempt = await client.query<{ state: string; signature: string; attempt_number: number }>(
      "SELECT state, signature, attempt_number FROM aetherx.payment_attempts WHERE id = $1 FOR UPDATE", [input.attemptId]);
    const row = attempt.rows[0];
    if (!row || row.signature !== input.signature) return { status: "not-recordable", reason: "signature differs" };
    if (row.state !== "FAILED") return { status: "not-recordable", reason: `attempt is ${row.state}` };
    return { status: await recordFee(client, input.attemptId, jobId, row.attempt_number, input.feeLamports) };
  });
}

/** A receipt as the owner sees it; money as base-unit strings. */
export interface Receipt {
  attemptNumber: number;
  commitment: ReceiptCommitment;
  signature: string;
  slot: string;
  blockTime: Date;
  agreementHash: string;
  amount: string;
  mint: string;
  sourceTokenAccount: string;
  recipientTokenAccount: string;
  feeLamports: string;
  verifiedAt: Date;
}

/** The owner's verified receipts for a job, oldest first; empty for another owner's job. */
export async function listReceipts(db: Queryable, ownerId: string, jobId: string): Promise<Receipt[]> {
  if (!ENTITY_ID.test(ownerId)) throw new TypeError("ownerId must be an entity identifier");
  if (!ENTITY_ID.test(jobId)) throw new TypeError("jobId must be an entity identifier");
  const { rows } = await db.query<Receipt>(
    `SELECT a.attempt_number AS "attemptNumber", r.commitment, r.signature, r.slot::text AS slot, r.block_time AS "blockTime",
            r.agreement_hash AS "agreementHash", r.amount::text AS amount, r.mint, r.source_token_account AS "sourceTokenAccount",
            r.recipient_token_account AS "recipientTokenAccount", r.fee_lamports::text AS "feeLamports", r.verified_at AS "verifiedAt"
       FROM aetherx.payment_receipts r
       JOIN aetherx.payment_attempts a ON a.id = r.attempt_id
       JOIN aetherx.payment_intents i ON i.id = a.intent_id
       JOIN aetherx.jobs j ON j.id = i.job_id
      WHERE j.id = $2 AND j.owner_id = $1
      ORDER BY r.id`, [ownerId, jobId]);
  return rows;
}
