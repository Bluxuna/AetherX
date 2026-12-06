/**
 * S2-09: signing authorization and revocation share the policy row lock.
 * Runs as LOGIN members of the real roles against an actual PostgreSQL
 * server. Skipped without AETHERX_TEST_DATABASE_URL (CI always sets it).
 */
import { createHash } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authorizeSigning, claimSettlementLease, persistSignedAttempt, revokePolicy } from "../src/index.js";
import {
  ADDRESS, FAILED_WITH_EVIDENCE, TEST_ADMIN_URL, createTestDatabase, fakeSignature, seedValidatedJob, withTriggersDisabled
} from "./test-database.js";
import type { TestDatabase } from "./test-database.js";

let db: TestDatabase;
let api: pg.Pool;
let worker: pg.Pool;
let jobs = 0;
let signatures = 0;

const future = () => new Date(Date.now() + 86_400_000).toISOString();

interface Seeded { jobId: string; policyId: string; providerId: string }

/** A validated job whose agreement passes every check unless `change` alters it. */
async function seed(change: (agreement: Record<string, unknown>, payment: Record<string, unknown>) => void = () => undefined,
  bytesOverride?: Buffer, hashOverride?: string): Promise<Seeded> {
  jobs += 1;
  const jobId = `job-a${jobs}`;
  const providerId = `provider-a${jobs}`;
  const payment: Record<string, unknown> = {
    network: "devnet", mint: ADDRESS[0], recipientOwner: ADDRESS[1], recipientTokenAccount: ADDRESS[2],
    amount: "2500000", paymentExpiry: future()
  };
  const agreement: Record<string, unknown> = { jobId, buyerId: "buyer-1", providerId, serviceId: "product-content", payment };
  change(agreement, payment);
  const bytes = bytesOverride ?? Buffer.from(JSON.stringify(agreement));
  await seedValidatedJob(db.owner, {
    jobId, providerId, agreementBytes: bytes, agreementHash: hashOverride ?? createHash("sha256").update(bytes).digest("hex"),
    amount: "2500000", mint: ADDRESS[0], recipientOwner: ADDRESS[1], recipientTokenAccount: ADDRESS[2]
  });
  return { jobId, policyId: `policy-${jobId}`, providerId };
}

async function jobState(jobId: string) {
  const { rows } = await db.owner.query<{ state: string; revision: number; intents: number; reservation: string }>(
    `SELECT j.state, j.revision, (SELECT count(*)::int FROM aetherx.payment_intents i WHERE i.job_id = j.id) AS intents,
            (SELECT r.state FROM aetherx.budget_reservations r WHERE r.job_id = j.id) AS reservation
       FROM aetherx.jobs j WHERE j.id = $1`, [jobId]);
  return rows[0];
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  return "none";
}

/** Waits until some session in this test database waits for a lock. */
async function someoneWaitsForALock(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const { rows } = await db.owner.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
    if ((rows[0]?.n ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("no session waited for a lock");
}

describe.skipIf(!TEST_ADMIN_URL)("S2-09 signing authorization and revocation ordering (actual database)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    api = db.pool("api");
    worker = db.pool("worker");
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("creates the intent once for a validated job and moves the job to PAYMENT_PENDING", async () => {
    const { jobId } = await seed();
    const result = await authorizeSigning(api, "user-1", jobId);
    expect(result.status).toBe("authorized");
    if (result.status !== "authorized") throw new Error(result.status);
    const { rows } = await db.owner.query(
      `SELECT job_id, agreement_hash, amount::text, mint, recipient_token_account, state, authorized_attempts, lease_owner
         FROM aetherx.payment_intents WHERE id = $1`, [result.intentId]);
    expect(rows[0]).toMatchObject({ job_id: jobId, amount: "2500000", mint: ADDRESS[0], recipient_token_account: ADDRESS[2],
      state: "AUTHORIZED", authorized_attempts: 1, lease_owner: null });
    expect(await jobState(jobId)).toEqual({ state: "PAYMENT_PENDING", revision: 2, intents: 1, reservation: "RESERVED" });
    expect(await authorizeSigning(api, "user-1", jobId)).toEqual({ status: "already-authorized", intentId: result.intentId });
    expect((await jobState(jobId))?.revision).toBe(2);
  });

  it("authorizes exactly once under concurrent calls", async () => {
    const { jobId } = await seed();
    const results = await Promise.all(Array.from({ length: 6 }, () => authorizeSigning(api, "user-1", jobId)));
    expect(results.filter((r) => r.status === "authorized")).toHaveLength(1);
    expect(results.filter((r) => r.status === "already-authorized")).toHaveLength(5);
    expect(new Set(results.map((r) => (r.status === "refused" ? "" : r.intentId))).size).toBe(1);
  });

  const onPolicy = (sql: string) => async (s: Seeded) => { await db.owner.query(sql, [s.policyId]); };
  const onJob = (sql: string) => async (s: Seeded) => { await db.owner.query(sql, [s.jobId]); };
  /**
   * Changes terms and re-binds the job to the new revision (S2-04 raises it on
   * any change of terms), so the later checks are reached: a job accepted
   * under the current terms is still checked against them.
   */
  const onTerms = (sql: string) => async (s: Seeded) => {
    await db.owner.query(sql, [s.policyId]);
    // The accepted-under revision changes only with an acceptance (S2-05), so re-bind with that guard off.
    await withTriggersDisabled(db.owner, [["jobs", "jobs_acceptance_guard"]], `UPDATE aetherx.jobs j SET policy_revision = p.revision
      FROM aetherx.policies p WHERE p.id = j.policy_id AND j.id = $1`, [s.jobId]);
  };
  const cases: [string, Parameters<typeof seed>, ((s: Seeded) => Promise<void>) | null, string][] = [
    ["not validated", [], onJob("UPDATE aetherx.jobs SET state = 'WORKING' WHERE id = $1"), "job-not-validated"],
    ["revoked", [], async (s) => { await revokePolicy(api, "user-1", s.policyId); }, "policy-revoked"],
    ["policy expired", [], onPolicy("UPDATE aetherx.policies SET valid_from = now() - interval '2 days', valid_until = now() - interval '1 day' WHERE id = $1"), "policy-not-valid"],
    ["policy not yet valid", [], onPolicy("UPDATE aetherx.policies SET valid_from = now() + interval '1 day', valid_until = now() + interval '2 days' WHERE id = $1"), "policy-not-valid"],
    ["policy changed since acceptance", [], onPolicy("UPDATE aetherx.policies SET total_budget = total_budget + 1 WHERE id = $1"), "policy-changed"],
    ["the policy belongs to another user", [], async (s) => {
      await db.owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ('user-2', 'Other') ON CONFLICT DO NOTHING");
      // Owners are immutable (S2-04); bypass that guard to reach the defense in depth.
      await db.owner.query("BEGIN");
      try {
        await db.owner.query("ALTER TABLE aetherx.policies DISABLE TRIGGER policies_terms_guard");
        await db.owner.query("UPDATE aetherx.policies SET owner_id = 'user-2' WHERE id = $1", [s.policyId]);
        await db.owner.query("ALTER TABLE aetherx.policies ENABLE TRIGGER policies_terms_guard");
        await db.owner.query("COMMIT");
      } catch (error) {
        await db.owner.query("ROLLBACK");
        throw error;
      }
    }, "policy-changed"],
    ["the reservation is under another policy", [], async (s) => {
      const other = await seed();
      // Reservation terms are immutable (S2-11), so replace the reservation.
      await db.owner.query("DELETE FROM aetherx.budget_reservations WHERE job_id = $1", [s.jobId]);
      await db.owner.query("INSERT INTO aetherx.budget_reservations (job_id, policy_id, amount, state) VALUES ($1, $2, 2500000, $3)",
        [s.jobId, other.policyId, "RESERVED"]);
    }, "reservation-not-held"],
    ["reservation released", [], onJob("UPDATE aetherx.budget_reservations SET state = 'RELEASED' WHERE job_id = $1"), "reservation-not-held"],
    ["reservation for another amount", [], async (s) => {
      await db.owner.query("DELETE FROM aetherx.budget_reservations WHERE job_id = $1", [s.jobId]);
      await db.owner.query("INSERT INTO aetherx.budget_reservations (job_id, policy_id, amount, state) VALUES ($1, $2, 1, $3)",
        [s.jobId, s.policyId, "RESERVED"]);
    }, "reservation-not-held"],
    ["no reservation", [], onJob("DELETE FROM aetherx.budget_reservations WHERE job_id = $1"), "reservation-not-held"],
    ["bytes differ from the hash", [undefined, undefined, "cd".repeat(32)], null, "agreement-invalid"],
    ["bytes are not JSON", [undefined, Buffer.from([0xff, 0x00, 0x01])], null, "agreement-invalid"],
    ["agreement for another job", [(a) => { a["jobId"] = "job-other"; }], null, "agreement-invalid"],
    ["agreement for another provider", [(a) => { a["providerId"] = "provider-other"; }], null, "agreement-invalid"],
    ["agreement for another amount", [(_a, p) => { p["amount"] = "2500001"; }], null, "agreement-invalid"],
    ["agreement for another network", [(_a, p) => { p["network"] = "mainnet-beta"; }], null, "agreement-invalid"],
    ["agreement without a payment expiry", [(_a, p) => { delete p["paymentExpiry"]; }], null, "agreement-invalid"],
    ["agreement with a malformed payment expiry", [(_a, p) => { p["paymentExpiry"] = "soon"; }], null, "agreement-invalid"],
    ["agreement past its payment expiry", [(_a, p) => { p["paymentExpiry"] = new Date(Date.now() - 1000).toISOString(); }], null, "agreement-expired"],
    ["over the per-job cap", [], onTerms("UPDATE aetherx.policies SET per_job_cap = 2499999 WHERE id = $1"), "over-cap"],
    ["provider not allowed", [], onTerms("UPDATE aetherx.policies SET allowed_provider_ids = '{provider-z}' WHERE id = $1"), "not-allowed"],
    ["service not allowed", [], onTerms("UPDATE aetherx.policies SET allowed_service_ids = '{other-service}' WHERE id = $1"), "not-allowed"],
    ["provider disabled", [], async (s) => { await db.owner.query("UPDATE aetherx.agents SET enabled = false WHERE provider_id = $1", [s.providerId]); }, "destination-not-allowed"],
    ["registered recipient differs", [(_a, p) => { p["recipientTokenAccount"] = ADDRESS[3]; }], null, "destination-not-allowed"],
    ["registered recipient owner differs", [(_a, p) => { p["recipientOwner"] = ADDRESS[3]; }], null, "destination-not-allowed"],
    ["agreement mint differs from the policy", [(_a, p) => { p["mint"] = ADDRESS[3]; }], null, "destination-not-allowed"],
    ["provider registered for another mint", [], async (s) => { await db.owner.query("UPDATE aetherx.agents SET mint = $2 WHERE provider_id = $1", [s.providerId, ADDRESS[3]]); }, "destination-not-allowed"]
  ];

  it.each(cases)("refuses when %s, writing nothing", async (_name, seedArgs, after, reason) => {
    const seeded = await seed(...seedArgs);
    await after?.(seeded);
    const before = await jobState(seeded.jobId);
    expect(await authorizeSigning(api, "user-1", seeded.jobId)).toEqual({ status: "refused", reason });
    expect(await jobState(seeded.jobId)).toEqual(before);
    expect(before?.intents).toBe(0);
  });

  it("refuses an unknown job and malformed identifiers", async () => {
    expect(await authorizeSigning(api, "user-1", "job-none")).toEqual({ status: "refused", reason: "job-missing" });
    await expect(authorizeSigning(api, "user-1", "job'; DROP")).rejects.toThrow(TypeError);
    await expect(revokePolicy(api, "user-1", "")).rejects.toThrow(TypeError);
  });

  it("lets only the API authorize, and nobody undo a revocation", async () => {
    const s = await seed();
    expect(await code(worker.query("SELECT * FROM aetherx.authorize_signing($1)", [s.jobId]))).toBe("42501");
    expect(await code(db.pool("provider").query("SELECT * FROM aetherx.authorize_signing($1)", [s.jobId]))).toBe("42501");
    const first = await revokePolicy(api, "user-1", s.policyId);
    expect(first?.alreadyRevoked).toBe(false);
    expect(await revokePolicy(api, "user-1", s.policyId)).toEqual({ revokedAt: first?.revokedAt, alreadyRevoked: true });
    expect(await revokePolicy(api, "user-1", "policy-none")).toBeNull();
    expect(await code(api.query("UPDATE aetherx.policies SET revoked_at = NULL WHERE id = $1", [s.policyId]))).toBe("23514");
    expect(await code(db.owner.query("UPDATE aetherx.policies SET revoked_at = now() + interval '1 day' WHERE id = $1", [s.policyId]))).toBe("23514");
    expect(await code(worker.query("UPDATE aetherx.policies SET revoked_at = NULL WHERE id = $1", [s.policyId]))).toBe("42501");
  });

  it("serializes with revocation: an authorization that commits first stands and is not recalled", async () => {
    const s = await seed();
    const authorizing = await api.connect();
    const revoking = await api.connect();
    try {
      await authorizing.query("BEGIN");
      const result = await authorizeSigning(authorizing, "user-1", s.jobId);
      expect(result.status).toBe("authorized");
      const revocation = revokePolicy(revoking, "user-1", s.policyId);
      await someoneWaitsForALock();
      await authorizing.query("COMMIT");
      expect((await revocation)?.alreadyRevoked).toBe(false);
      // Crossed the cutoff before the revocation: the intent and job stay as authorized.
      expect(await jobState(s.jobId)).toMatchObject({ state: "PAYMENT_PENDING", intents: 1, reservation: "RESERVED" });
      const { rows } = await db.owner.query<{ state: string; before: boolean }>(
        `SELECT i.state, i.authorized_at < p.revoked_at AS before FROM aetherx.payment_intents i
           JOIN aetherx.jobs j ON j.id = i.job_id JOIN aetherx.policies p ON p.id = j.policy_id WHERE i.job_id = $1`, [s.jobId]);
      expect(rows[0]).toEqual({ state: "AUTHORIZED", before: true });
    } finally {
      authorizing.release();
      revoking.release();
    }
  });

  it("serializes with revocation: a revocation that commits first blocks the waiting authorization", async () => {
    const s = await seed();
    const authorizing = await api.connect();
    const revoking = await api.connect();
    try {
      await revoking.query("BEGIN");
      await revokePolicy(revoking, "user-1", s.policyId);
      const authorization = authorizeSigning(authorizing, "user-1", s.jobId);
      await someoneWaitsForALock();
      await revoking.query("COMMIT");
      expect(await authorization).toEqual({ status: "refused", reason: "policy-revoked" });
      expect(await jobState(s.jobId)).toMatchObject({ state: "RESULT_VALIDATED", intents: 0, reservation: "RESERVED" });
    } finally {
      authorizing.release();
      revoking.release();
    }
  });

  it("blocks a fresh authorization of a new attempt after revocation, but not before it", async () => {
    /** Authorizes, persists attempt 1 under a lease, and ends it as a finalized failure. */
    async function endedAttempt(): Promise<{ s: Seeded; intentId: string }> {
      const s = await seed();
      const result = await authorizeSigning(api, "user-1", s.jobId);
      if (result.status !== "authorized") throw new Error(result.status);
      const lease = await claimSettlementLease(worker, { intentId: result.intentId, owner: "worker-a", durationMs: 60_000 });
      if (!lease) throw new Error("no lease");
      const { rows } = await db.owner.query<{ agreement_hash: string }>("SELECT agreement_hash FROM aetherx.payment_intents WHERE id = $1", [result.intentId]);
      signatures += 1;
      await persistSignedAttempt(worker, lease, {
        agreementHash: rows[0]?.agreement_hash ?? "", signature: fakeSignature(1_000 + signatures), wireTransaction: "AAAA",
        blockhash: ADDRESS[3], lastValidBlockHeight: 1000n
      });
      await db.owner.query(`UPDATE aetherx.payment_attempts SET ${FAILED_WITH_EVIDENCE} WHERE intent_id = $1`, [result.intentId]);
      return { s, intentId: result.intentId };
    }
    const revoked = await endedAttempt();
    await revokePolicy(api, "user-1", revoked.s.policyId);
    expect(await code(api.query("SELECT aetherx.authorize_new_attempt_for('user-1', $1)", [revoked.intentId]))).toBe("AXA03");
    // The authorized intent and its ended attempt stay as they were; nothing is recalled or released.
    expect(await jobState(revoked.s.jobId)).toMatchObject({ state: "PAYMENT_PENDING", intents: 1, reservation: "RESERVED" });

    const control = await endedAttempt();
    const { rows } = await api.query<{ n: number }>("SELECT aetherx.authorize_new_attempt_for('user-1', $1) AS n", [control.intentId]);
    expect(rows[0]?.n).toBe(2);
  });
});
