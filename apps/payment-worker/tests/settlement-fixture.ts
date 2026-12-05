/**
 * Shared S3 database fixture: a fresh PostgreSQL database, an ephemeral
 * payment key in a temporary directory, and authorized intents whose attempts
 * are signed and persisted by the real worker flow (S3-05). No network.
 */
import type { SettlementLease } from "@aetherx/db";
import { createAgreementNonce, hashAgreement } from "@aetherx/protocol";
import type { Agreement } from "@aetherx/protocol";
import type { SettlementLifetime } from "@aetherx/solana";
import type { KeyPairSigner } from "@solana/kit";
import type pg from "pg";
import { createTestDatabase, seedSettlement } from "../../../packages/db/tests/test-database.js";
import type { TestDatabase } from "../../../packages/db/tests/test-database.js";
import { createSettlementSigner, loadPaymentKey, prepareSettlementAttempt } from "../src/index.js";
import type { SettlementOutcome } from "../src/index.js";
import { MINT, NOW, RECIPIENT_ACCOUNT, RECIPIENT_OWNER, agreementFor, lifetime, signerPolicy, snapshotFor, tempKeyFile } from "./helpers.js";

export interface PersistedAttempt { intentId: string; lease: SettlementLease; attemptId: string; signature: string; wire: string }

export interface SettlementFixture {
  db: TestDatabase;
  pool: pg.Pool;
  key: KeyPairSigner;
  /** Seeds an authorized intent and signs + persists its attempt under a lease held by `owner`. */
  persisted(owner?: string): Promise<PersistedAttempt>;
  /** Runs the real worker flow on an existing intent, with a chosen transaction lifetime. */
  prepare(intentId: string, options?: { owner?: string; lifetime?: SettlementLifetime }): Promise<SettlementOutcome>;
  /** Attempt, intent, job, and reservation states for one attempt. */
  states(attemptId: string): Promise<{ attempt: string; intent: string; job: string; reservation: string; reconciliation: Record<string, unknown> | null }>;
  close(): Promise<void>;
}

export async function createSettlementFixture(prefix: string): Promise<SettlementFixture> {
  const temp = tempKeyFile();
  const key = await loadPaymentKey(temp.path);
  const db = await createTestDatabase();
  const pool = db.pool("worker");
  let jobs = 0;

  function prepare(intentId: string, options: { owner?: string; lifetime?: SettlementLifetime } = {}): Promise<SettlementOutcome> {
    return prepareSettlementAttempt({
      db: pool, signer: createSettlementSigner(key, signerPolicy, () => NOW), workerId: options.owner ?? "worker-a", leaseMs: 60_000,
      readLifetime: async () => options.lifetime ?? lifetime, readSnapshot: async () => snapshotFor(key.address)
    }, intentId);
  }

  async function persisted(owner = "worker-a"): Promise<PersistedAttempt> {
    jobs += 1;
    const agreement: Agreement = { ...agreementFor(key.address), jobId: `job-${prefix}${jobs}`, agreementNonce: createAgreementNonce() };
    const { bytes, hash } = hashAgreement(agreement);
    const intentId = await seedSettlement(db.owner, {
      jobId: agreement.jobId, providerId: agreement.providerId, agreementBytes: bytes, agreementHash: hash,
      amount: agreement.payment.amount, mint: MINT, recipientOwner: RECIPIENT_OWNER, recipientTokenAccount: RECIPIENT_ACCOUNT
    });
    const outcome = await prepare(intentId, { owner });
    if (outcome.status !== "persisted") throw new Error(outcome.status);
    const { rows } = await db.owner.query<{ wire_transaction: string }>(
      "SELECT wire_transaction FROM aetherx.payment_attempts WHERE id = $1", [outcome.attemptId]);
    return { intentId, lease: outcome.lease, attemptId: outcome.attemptId, signature: outcome.signature, wire: rows[0]?.wire_transaction ?? "" };
  }

  async function states(attemptId: string) {
    const { rows } = await db.owner.query<{ attempt: string; intent: string; job: string; reservation: string; reconciliation: Record<string, unknown> | null }>(
      `SELECT a.state AS attempt, i.state AS intent, j.state AS job, r.state AS reservation, a.reconciliation
         FROM aetherx.payment_attempts a JOIN aetherx.payment_intents i ON i.id = a.intent_id
         JOIN aetherx.jobs j ON j.id = i.job_id JOIN aetherx.budget_reservations r ON r.job_id = i.job_id WHERE a.id = $1`, [attemptId]);
    const row = rows[0];
    if (!row) throw new Error(`no attempt ${attemptId}`);
    return row;
  }

  return {
    db, pool, key, persisted, prepare, states,
    async close() {
      await db.drop();
      temp.cleanup();
    }
  };
}
