/**
 * S3-05: sign once, persist before broadcast, and keep stale workers from
 * publishing alternative bytes. Runs the real signer (ephemeral key in a
 * temporary directory) against an actual PostgreSQL database as the
 * `aetherx_payment_worker` role. Skipped without AETHERX_TEST_DATABASE_URL.
 */
import { claimSettlementLease, loadBroadcastableAttempt, releaseSettlementLease } from "@aetherx/db";
import { createAgreementNonce, hashAgreement } from "@aetherx/protocol";
import type { Agreement } from "@aetherx/protocol";
import { SettlementCheckError, compileSettlementMessage } from "@aetherx/solana";
import { getBase64Encoder, getPublicKeyFromAddress, getTransactionDecoder, verifySignature } from "@solana/kit";
import type { KeyPairSigner, SignatureBytes } from "@solana/kit";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  FAILED_WITH_EVIDENCE, TEST_ADMIN_URL, createTestDatabase, seedSettlement, withoutReleaseGuards
} from "../../../packages/db/tests/test-database.js";
import type { TestDatabase } from "../../../packages/db/tests/test-database.js";
import { SettlementRefusedError, createSettlementSigner, loadPaymentKey, prepareSettlementAttempt } from "../src/index.js";
import type { SettlementDependencies, SettlementOutcome, SettlementSigner } from "../src/index.js";
import { BLOCKHASH, MINT, NOW, OTHER, RECIPIENT_ACCOUNT, RECIPIENT_OWNER, agreementFor, lifetime, signerPolicy, snapshotFor, tempKeyFile } from "./helpers.js";
import type { TempKey } from "./helpers.js";

let temp: TempKey;
let key: KeyPairSigner;
let db: TestDatabase;
let pool: pg.Pool;
let jobs = 0;

interface Seeded { intentId: string; agreement: Agreement }

/** A job with its own agreement (fresh nonce, so its signature is unique) up to an `AUTHORIZED` intent. */
async function seed(options: { intent?: { recipientTokenAccount?: string }; bytes?: (agreement: Agreement) => Buffer } = {}): Promise<Seeded> {
  jobs += 1;
  const agreement: Agreement = { ...agreementFor(key.address), jobId: `job-w${jobs}`, agreementNonce: createAgreementNonce() };
  const { bytes, hash } = hashAgreement(agreement);
  const intentId = await seedSettlement(db.owner, {
    jobId: agreement.jobId, providerId: agreement.providerId,
    agreementBytes: options.bytes?.(agreement) ?? bytes, agreementHash: hash, amount: agreement.payment.amount,
    mint: MINT, recipientOwner: RECIPIENT_OWNER, recipientTokenAccount: options.intent?.recipientTokenAccount ?? RECIPIENT_ACCOUNT
  });
  return { intentId, agreement };
}

function spySigner(): SettlementSigner & { signSettlement: ReturnType<typeof vi.fn> } {
  const real = createSettlementSigner(key, signerPolicy, () => NOW);
  return { address: real.address, signSettlement: vi.fn(real.signSettlement) };
}

function deps(overrides: Partial<SettlementDependencies> = {}): SettlementDependencies {
  return {
    db: pool, signer: spySigner(), workerId: "worker-a", leaseMs: 60_000,
    readLifetime: async () => lifetime,
    readSnapshot: async () => snapshotFor(key.address),
    ...overrides
  };
}

async function attempts(intentId: string): Promise<{ signature: string; state: string }[]> {
  const { rows } = await db.owner.query<{ signature: string; state: string }>(
    "SELECT signature, state FROM aetherx.payment_attempts WHERE intent_id = $1 ORDER BY attempt_number", [intentId]);
  return rows;
}

async function leaseOwner(intentId: string): Promise<string | null> {
  const { rows } = await db.owner.query<{ lease_owner: string | null }>("SELECT lease_owner FROM aetherx.payment_intents WHERE id = $1", [intentId]);
  return rows[0]?.lease_owner ?? null;
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SettlementRefusedError) return error.reason;
    throw error;
  }
  return "none";
}

describe.skipIf(!TEST_ADMIN_URL)("S3-05 sign once and persist before broadcast (actual database, worker role)", () => {
  beforeAll(async () => {
    temp = tempKeyFile();
    key = await loadPaymentKey(temp.path);
    db = await createTestDatabase();
    pool = db.pool("worker");
  });
  afterAll(async () => {
    await db?.drop();
    temp?.cleanup();
  });

  it("persists the signed narrow transfer, keeps the lease, and returns no bytes", async () => {
    const { intentId, agreement } = await seed();
    const outcome = await prepareSettlementAttempt(deps(), intentId);
    expect(outcome.status).toBe("persisted");
    if (outcome.status !== "persisted") return;
    expect(Object.keys(outcome).sort()).toEqual(["attemptId", "attemptNumber", "lease", "signature", "status"]);
    expect(await attempts(intentId)).toEqual([{ signature: outcome.signature, state: "SIGNED" }]);
    expect(await leaseOwner(intentId)).toBe("worker-a");

    // The persisted bytes are exactly the inspected narrow transfer, signed by the payment key.
    const stored = await loadBroadcastableAttempt(pool, outcome.lease);
    expect(stored).toMatchObject({ signature: outcome.signature, blockhash: BLOCKHASH, lastValidBlockHeight: 1_000n, state: "SIGNED" });
    const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(stored?.wireTransaction ?? ""));
    expect(Uint8Array.from(transaction.messageBytes)).toEqual(compileSettlementMessage({ agreement, lifetime, now: NOW }));
    const signature = transaction.signatures[key.address] as SignatureBytes;
    await expect(verifySignature(await getPublicKeyFromAddress(key.address), signature, transaction.messageBytes)).resolves.toBe(true);
  });

  it("never signs again while an attempt may still execute", async () => {
    const { intentId } = await seed();
    const first = await prepareSettlementAttempt(deps(), intentId);
    if (first.status !== "persisted") throw new Error(first.status);

    const held = deps({ workerId: "worker-b" });
    expect(await prepareSettlementAttempt(held, intentId)).toEqual({ status: "busy" });
    await releaseSettlementLease(pool, first.lease);

    for (const state of ["SIGNED", "BROADCAST", "UNKNOWN", "CONFIRMED"]) {
      await db.owner.query("UPDATE aetherx.payment_attempts SET state = $2 WHERE intent_id = $1", [intentId, state]);
      const again = deps({ workerId: "worker-b" });
      const outcome = await prepareSettlementAttempt(again, intentId);
      expect(outcome).toMatchObject({ status: "existing", attemptId: first.attemptId, signature: first.signature, state });
      expect(again.signer.signSettlement).not.toHaveBeenCalled();
      if (outcome.status === "existing") await releaseSettlementLease(pool, outcome.lease);
    }
    expect(await attempts(intentId)).toHaveLength(1);
  });

  it("stops after an ended attempt: a new one needs fresh authorization (S3-08)", async () => {
    const { intentId } = await seed();
    const first = await prepareSettlementAttempt(deps(), intentId);
    if (first.status !== "persisted") throw new Error(first.status);
    await db.owner.query(`UPDATE aetherx.payment_attempts SET ${FAILED_WITH_EVIDENCE} WHERE intent_id = $1`, [intentId]);
    await releaseSettlementLease(pool, first.lease);
    const next = deps();
    expect(await prepareSettlementAttempt(next, intentId)).toEqual({ status: "needs-authorization" });
    expect(next.signer.signSettlement).not.toHaveBeenCalled();
    expect(await leaseOwner(intentId)).toBeNull();
  });

  it("signs a new attempt with a new lifetime only after a finalized failure and fresh authorization (S3-08)", async () => {
    const { intentId } = await seed();
    const first = await prepareSettlementAttempt(deps(), intentId);
    if (first.status !== "persisted") throw new Error(first.status);
    await db.owner.query(`UPDATE aetherx.payment_attempts SET ${FAILED_WITH_EVIDENCE} WHERE intent_id = $1`, [intentId]);
    await releaseSettlementLease(pool, first.lease);
    await db.pool("api").query("SELECT aetherx.authorize_new_attempt_for('user-1', $1)", [intentId]);
    const retry = deps({ readLifetime: async () => ({ blockhash: OTHER, lastValidBlockHeight: 2_000n }) });
    const second = await prepareSettlementAttempt(retry, intentId);
    expect(second).toMatchObject({ status: "persisted", attemptNumber: 2 });
    if (second.status !== "persisted") throw new Error(second.status);
    expect(second.signature).not.toBe(first.signature);
    expect(retry.signer.signSettlement).toHaveBeenCalledTimes(1);
    expect((await attempts(intentId)).map((a) => a.state)).toEqual(["FAILED", "SIGNED"]);
  });

  it("stops at a finalized attempt: there is nothing to sign", async () => {
    const { intentId } = await seed();
    const first = await prepareSettlementAttempt(deps(), intentId);
    if (first.status !== "persisted") throw new Error(first.status);
    await db.owner.query("UPDATE aetherx.payment_attempts SET state = 'FINALIZED' WHERE intent_id = $1", [intentId]);
    await releaseSettlementLease(pool, first.lease);
    const next = deps();
    expect(await prepareSettlementAttempt(next, intentId)).toEqual({ status: "settled", attemptId: first.attemptId });
    expect(next.signer.signSettlement).not.toHaveBeenCalled();
    expect(await leaseOwner(intentId)).toBeNull();
  });

  it("discards the signed bytes of a worker that lost its lease while reading the chain", async () => {
    const { intentId } = await seed();
    let takeover: Awaited<ReturnType<typeof claimSettlementLease>> = null;
    const stale = deps({
      readSnapshot: async () => {
        // Simulates a pause longer than the lease: it expires and another worker takes over.
        await db.owner.query("UPDATE aetherx.payment_intents SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [intentId]);
        takeover = await claimSettlementLease(pool, { intentId, owner: "worker-b", durationMs: 60_000 });
        return snapshotFor(key.address);
      }
    });
    expect(await prepareSettlementAttempt(stale, intentId)).toEqual({ status: "lease-lost" });
    expect(stale.signer.signSettlement).toHaveBeenCalledOnce();
    expect(await attempts(intentId)).toEqual([]);
    expect(takeover).not.toBeNull();
    expect(await leaseOwner(intentId)).toBe("worker-b");

    // The new holder signs with its own lifetime; only its bytes are stored and loadable.
    if (!takeover) return;
    await releaseSettlementLease(pool, takeover);
    const fresh = deps({ workerId: "worker-b", readLifetime: async () => ({ blockhash: OTHER, lastValidBlockHeight: 2_000n }) });
    const outcome = await prepareSettlementAttempt(fresh, intentId);
    expect(outcome.status).toBe("persisted");
    expect(await attempts(intentId)).toHaveLength(1);
  });

  it("lets exactly one of two simultaneous workers sign and persist", async () => {
    const { intentId } = await seed();
    const outcomes: SettlementOutcome[] = await Promise.all([
      prepareSettlementAttempt(deps({ workerId: "worker-a" }), intentId),
      prepareSettlementAttempt(deps({ workerId: "worker-b" }), intentId)
    ]);
    expect(outcomes.map((o) => o.status).sort()).toEqual(["busy", "persisted"]);
    expect(await attempts(intentId)).toHaveLength(1);
  });

  it("leaves nothing behind when the process fails before persisting, so a retry may sign", async () => {
    const { intentId } = await seed();
    await expect(prepareSettlementAttempt(deps({ readLifetime: async () => { throw new Error("rpc timeout"); } }), intentId))
      .rejects.toThrow("rpc timeout");
    await expect(prepareSettlementAttempt(deps({ readSnapshot: async () => snapshotFor(key.address, { genesisHash: "x".repeat(44) }) }), intentId))
      .rejects.toThrow(SettlementCheckError);
    expect(await attempts(intentId)).toEqual([]);
    expect(await leaseOwner(intentId)).toBeNull();
    expect((await prepareSettlementAttempt(deps(), intentId)).status).toBe("persisted");
  });

  describe("refuses before signing and gives up the lease", () => {
    async function expectRefused(intentId: string, reason: string): Promise<void> {
      const d = deps();
      expect(await refusal(prepareSettlementAttempt(d, intentId))).toBe(reason);
      expect(d.signer.signSettlement).not.toHaveBeenCalled();
      expect(await attempts(intentId)).toEqual([]);
      expect(await leaseOwner(intentId)).toBeNull();
    }

    it("when the intent's terms differ from the stored agreement", async () => {
      await expectRefused((await seed({ intent: { recipientTokenAccount: OTHER } })).intentId, "agreement-mismatch");
    });

    it("when the stored agreement bytes are not the canonical accepted bytes", async () => {
      await expectRefused((await seed({ bytes: (a) => Buffer.from(JSON.stringify(a, null, 2)) })).intentId, "agreement-mismatch");
      await expectRefused((await seed({ bytes: () => Buffer.from("not json") })).intentId, "agreement-mismatch");
    });

    it("when the agreement names another job or provider", async () => {
      const { intentId } = await seed();
      await db.owner.query("ALTER TABLE aetherx.jobs DISABLE TRIGGER jobs_binding_immutable");
      await db.owner.query("INSERT INTO aetherx.agents (provider_id, endpoint, public_key_pem, mint, recipient_owner, recipient_token_account) VALUES ('provider-z', 'https://z.example/a2a', 'pem', $1, $2, $3) ON CONFLICT DO NOTHING", [MINT, RECIPIENT_OWNER, RECIPIENT_ACCOUNT]);
      await db.owner.query("UPDATE aetherx.jobs SET provider_id = 'provider-z' FROM aetherx.payment_intents i WHERE i.id = $1 AND jobs.id = i.job_id", [intentId]);
      await db.owner.query("ALTER TABLE aetherx.jobs ENABLE TRIGGER jobs_binding_immutable");
      await expectRefused(intentId, "agreement-mismatch");
    });

    it("when the job is not payable, the reservation is not held, or the intent is not signable", async () => {
      const job = await seed();
      await db.owner.query("UPDATE aetherx.jobs SET state = 'PAYMENT_UNKNOWN' FROM aetherx.payment_intents i WHERE i.id = $1 AND jobs.id = i.job_id", [job.intentId]);
      await expectRefused(job.intentId, "job-not-payable");

      const reservation = await seed();
      await withoutReleaseGuards(db.owner, "UPDATE aetherx.budget_reservations SET state = 'RELEASED' FROM aetherx.payment_intents i WHERE i.id = $1 AND budget_reservations.job_id = i.job_id", [reservation.intentId]);
      await expectRefused(reservation.intentId, "reservation-not-held");

      const intent = await seed();
      await db.owner.query("UPDATE aetherx.payment_intents SET state = 'UNKNOWN' WHERE id = $1", [intent.intentId]);
      await expectRefused(intent.intentId, "intent-not-signable");
    });

    it("when the intent does not exist", async () => {
      expect(await refusal(prepareSettlementAttempt(deps(), "999999"))).toBe("intent-missing");
    });
  });
});
