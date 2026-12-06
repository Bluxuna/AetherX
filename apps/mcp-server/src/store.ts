/**
 * Read-only views of AetherX state for the MCP server (SC-31).
 *
 * Every query runs inside `BEGIN TRANSACTION READ ONLY` on a connection whose
 * default is also read-only, so PostgreSQL itself refuses any write. Amounts
 * stay canonical base-unit strings; arithmetic uses bigint.
 */
import pg from "pg";
import type { Pool, PoolClient } from "pg";
import { cartContents, intentMandate, parseAgreement } from "@aetherx/protocol";
import type { CartMandate, IntentMandate } from "@aetherx/protocol";

export interface JobView {
  jobId: string;
  state: string;
  policyId: string;
  providerId: string | null;
  agreementHash: string | null;
  amount: string | null;
  updatedAt: string;
  reservation: { state: string; amount: string } | null;
  result: { verifierOutcome: string; validatedAt: string } | null;
  paymentIntent: { state: string; authorizedAt: string } | null;
}

export interface ReceiptView {
  signature: string;
  commitment: string;
  slot: string;
  blockTime: string;
  agreementHash: string;
  amount: string;
  mint: string;
  sourceTokenAccount: string;
  recipientTokenAccount: string;
  feeLamports: string;
  explorer: string;
  matchesAcceptedAgreement: boolean;
}

export interface BudgetView {
  policyId: string;
  revision: number;
  mint: string;
  allowedProviderIds: string[];
  allowedServiceIds: string[];
  perJobCap: string;
  totalBudget: string;
  reserved: string;
  spent: string;
  available: string;
  feeAllowanceLamports: string;
  feeSpentLamports: string;
  validFrom: string;
  validUntil: string;
  revoked: boolean;
}

export interface Ap2View {
  intentMandate: IntentMandate;
  cartMandate: CartMandate | null;
}

export interface ReadOnlyStore {
  listJobs(limit: number): Promise<Array<{ jobId: string; state: string; updatedAt: string }>>;
  getJob(jobId: string): Promise<JobView | null>;
  getReceipts(jobId: string): Promise<ReceiptView[] | null>;
  getBudget(policyId: string): Promise<BudgetView | null>;
  getAp2Mandates(jobId: string): Promise<Ap2View | null>;
  close(): Promise<void>;
}

const iso = (value: Date | string | null): string => value instanceof Date ? value.toISOString() : String(value);

/** Runs `run` in a read-only transaction that is always rolled back. */
export async function readOnly<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    try {
      return await run(client);
    } finally {
      await client.query("ROLLBACK");
    }
  } finally {
    client.release();
  }
}

export function createReadOnlyStore(connectionString: string): ReadOnlyStore {
  const pool = new pg.Pool({
    connectionString, max: 2, statement_timeout: 5000,
    options: "-c default_transaction_read_only=on"
  });
  return createStoreFromPool(pool);
}

export function createStoreFromPool(pool: Pool): ReadOnlyStore {
  return {
    listJobs: (limit) => readOnly(pool, async (client) => {
      const rows = await client.query<{ id: string; state: string; updated_at: Date }>(
        "SELECT id, state, updated_at FROM aetherx.jobs ORDER BY updated_at DESC, id LIMIT $1", [limit]);
      return rows.rows.map((row) => ({ jobId: row.id, state: row.state, updatedAt: iso(row.updated_at) }));
    }),

    getJob: (jobId) => readOnly(pool, async (client) => {
      const { rows } = await client.query(`
        SELECT j.id, j.state, j.policy_id, j.provider_id, j.agreement_hash, j.amount::text AS amount, j.updated_at,
               r.state AS reservation_state, r.amount::text AS reservation_amount,
               res.verifier_outcome, res.validated_at, pi.state AS intent_state, pi.authorized_at
          FROM aetherx.jobs j
          LEFT JOIN aetherx.budget_reservations r ON r.job_id = j.id
          LEFT JOIN aetherx.results res ON res.job_id = j.id
          LEFT JOIN aetherx.payment_intents pi ON pi.job_id = j.id
         WHERE j.id = $1`, [jobId]);
      const row = rows[0];
      if (!row) return null;
      return {
        jobId: row.id, state: row.state, policyId: row.policy_id, providerId: row.provider_id,
        agreementHash: row.agreement_hash, amount: row.amount, updatedAt: iso(row.updated_at),
        reservation: row.reservation_state ? { state: row.reservation_state, amount: row.reservation_amount } : null,
        result: row.verifier_outcome ? { verifierOutcome: row.verifier_outcome, validatedAt: iso(row.validated_at) } : null,
        paymentIntent: row.intent_state ? { state: row.intent_state, authorizedAt: iso(row.authorized_at) } : null
      };
    }),

    getReceipts: (jobId) => readOnly(pool, async (client) => {
      const job = await client.query<{ agreement_hash: string | null; amount: string | null }>(
        "SELECT agreement_hash, amount::text AS amount FROM aetherx.jobs WHERE id = $1", [jobId]);
      const accepted = job.rows[0];
      if (!accepted) return null;
      const { rows } = await client.query(`
        SELECT pr.signature, pr.commitment, pr.slot::text AS slot, pr.block_time, pr.agreement_hash,
               pr.amount::text AS amount, pr.mint, pr.source_token_account, pr.recipient_token_account,
               pr.fee_lamports::text AS fee_lamports, pi.mint AS intent_mint, pi.recipient_token_account AS intent_recipient
          FROM aetherx.payment_receipts pr
          JOIN aetherx.payment_attempts pa ON pa.id = pr.attempt_id
          JOIN aetherx.payment_intents pi ON pi.id = pa.intent_id
         WHERE pi.job_id = $1
         ORDER BY pr.id`, [jobId]);
      return rows.map((row) => ({
        signature: row.signature, commitment: row.commitment, slot: row.slot, blockTime: iso(row.block_time),
        agreementHash: row.agreement_hash, amount: row.amount, mint: row.mint,
        sourceTokenAccount: row.source_token_account, recipientTokenAccount: row.recipient_token_account,
        feeLamports: row.fee_lamports,
        explorer: `https://explorer.solana.com/tx/${row.signature}?cluster=devnet`,
        matchesAcceptedAgreement: row.agreement_hash === accepted.agreement_hash && row.amount === accepted.amount &&
          row.mint === row.intent_mint && row.recipient_token_account === row.intent_recipient
      }));
    }),

    getBudget: (policyId) => readOnly(pool, async (client) => {
      const { rows } = await client.query(`
        SELECT id, revision, mint, allowed_provider_ids, allowed_service_ids, per_job_cap::text AS per_job_cap,
               total_budget::text AS total_budget, reserved_amount::text AS reserved, spent_amount::text AS spent,
               fee_allowance_lamports::text AS fee_allowance, fee_spent_lamports::text AS fee_spent,
               valid_from, valid_until, revoked_at
          FROM aetherx.policies WHERE id = $1`, [policyId]);
      const row = rows[0];
      if (!row) return null;
      const available = BigInt(row.total_budget) - BigInt(row.reserved) - BigInt(row.spent);
      return {
        policyId: row.id, revision: row.revision, mint: row.mint,
        allowedProviderIds: row.allowed_provider_ids, allowedServiceIds: row.allowed_service_ids,
        perJobCap: row.per_job_cap, totalBudget: row.total_budget, reserved: row.reserved, spent: row.spent,
        available: (available > 0n ? available : 0n).toString(),
        feeAllowanceLamports: row.fee_allowance, feeSpentLamports: row.fee_spent,
        validFrom: iso(row.valid_from), validUntil: iso(row.valid_until), revoked: row.revoked_at !== null
      };
    }),

    getAp2Mandates: (jobId) => readOnly(pool, async (client) => {
      const { rows } = await client.query(`
        SELECT j.request, j.agreement_bytes, p.allowed_provider_ids, p.allowed_service_ids, p.valid_until
          FROM aetherx.jobs j JOIN aetherx.policies p ON p.id = j.policy_id
         WHERE j.id = $1`, [jobId]);
      const row = rows[0];
      if (!row) return null;
      const brief = typeof row.request?.brief === "string" ? row.request.brief : "";
      const intent = intentMandate({
        allowedProviderIds: row.allowed_provider_ids, allowedServiceIds: row.allowed_service_ids, validUntil: iso(row.valid_until)
      }, brief);
      const agreement = row.agreement_bytes ? parseAgreement(JSON.parse((row.agreement_bytes as Buffer).toString("utf8"))) : null;
      return {
        intentMandate: intent,
        cartMandate: agreement ? { contents: cartContents(agreement), merchant_authorization: null } : null
      };
    }),

    close: () => pool.end()
  };
}
