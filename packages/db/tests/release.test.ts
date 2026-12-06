/**
 * S2-11: a reservation is released only when no payment for it can still
 * execute, and releasing moves only the token amount. Runs as LOGIN members of
 * the real roles against an actual PostgreSQL server. Skipped without
 * AETHERX_TEST_DATABASE_URL (CI always sets it).
 */
import { createHash } from "node:crypto";
import { JOB_STATES, transitionJob } from "@aetherx/domain";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  RELEASE_STATES, authorizeSigning, claimSettlementLease, releaseReservation, transitionJobState
} from "../src/index.js";
import type { ReleaseState } from "../src/index.js";
import { ADDRESS, FAILED_WITH_EVIDENCE, TEST_ADMIN_URL, createTestDatabase, fakeSignature, seedValidatedJob, withTriggersDisabled } from "./test-database.js";
import type { TestDatabase } from "./test-database.js";

let db: TestDatabase;
let api: pg.Pool;
let worker: pg.Pool;
let provider: pg.Pool;
let jobs = 0;
let signatures = 0;
const AMOUNT = "2500000";

/** A validated job with a held reservation and an agreement that passes S2-09, moved to `state` if given. */
async function seed(state?: string): Promise<string> {
  jobs += 1;
  const jobId = `job-r${jobs}`;
  const payment = { network: "devnet", mint: ADDRESS[0], recipientOwner: ADDRESS[1], recipientTokenAccount: ADDRESS[2],
    amount: AMOUNT, paymentExpiry: new Date(Date.now() + 86_400_000).toISOString() };
  const bytes = Buffer.from(JSON.stringify({ jobId, buyerId: "buyer-1", providerId: "provider-a", serviceId: "product-content", payment }));
  await seedValidatedJob(db.owner, { jobId, agreementBytes: bytes, agreementHash: createHash("sha256").update(bytes).digest("hex"),
    amount: AMOUNT, mint: ADDRESS[0], recipientOwner: ADDRESS[1], recipientTokenAccount: ADDRESS[2] });
  // Payment states need a verified receipt (0015); these tests only need the job to be in the state.
  if (state) await withTriggersDisabled(db.owner, [["jobs", "jobs_payment_receipt"], ["jobs", "jobs_require_validated_result"]], "UPDATE aetherx.jobs SET state = $2 WHERE id = $1", [jobId, state]);
  return jobId;
}

/** A job past the signing authorization (`PAYMENT_PENDING`, no attempt yet). */
async function authorized(): Promise<{ jobId: string; intentId: string }> {
  const jobId = await seed();
  const result = await authorizeSigning(api, "user-1", jobId);
  if (result.status !== "authorized") throw new Error(JSON.stringify(result));
  return { jobId, intentId: result.intentId };
}

const ENDINGS: Record<string, string> = {
  BROADCAST: "state = 'BROADCAST'", UNKNOWN: "state = 'UNKNOWN'", CONFIRMED: "state = 'CONFIRMED'", FINALIZED: "state = 'FINALIZED'",
  FAILED: FAILED_WITH_EVIDENCE, EXPIRED: `state = 'EXPIRED', reconciliation = '{"outcome": "conclusive-expiry"}'`
};

/** Persists attempt `n` under a fresh settlement lease and moves it to `state`. */
async function attempt(intentId: string, n: number, state: string): Promise<void> {
  const lease = await claimSettlementLease(worker, { intentId, owner: "worker-a", durationMs: 60_000 });
  if (!lease) throw new Error("no settlement lease");
  signatures += 1;
  await db.owner.query(
    `INSERT INTO aetherx.payment_attempts (intent_id, attempt_number, signature, wire_transaction, blockhash, last_valid_block_height, state, lease_owner, lease_fence)
     VALUES ($1, $2, $3, 'AAAA', $4, 1000, 'SIGNED', $5, $6)`,
    [intentId, n, fakeSignature(5000 + signatures), ADDRESS[3], lease.owner, lease.fence.toString()]);
  const ending = ENDINGS[state];
  if (ending) await db.owner.query(`UPDATE aetherx.payment_attempts SET ${ending} WHERE intent_id = $1 AND attempt_number = $2`, [intentId, n]);
}

async function money(jobId: string) {
  const { rows } = await db.owner.query<{
    job: string; revision: number; reservation: string; reserved: string; spent: string; fee_spent: string; fee_allowance: string; intent: string | null;
  }>(
    `SELECT j.state AS job, j.revision, r.state AS reservation, p.reserved_amount::text AS reserved, p.spent_amount::text AS spent,
            p.fee_spent_lamports::text AS fee_spent, p.fee_allowance_lamports::text AS fee_allowance,
            (SELECT i.state FROM aetherx.payment_intents i WHERE i.job_id = j.id) AS intent
       FROM aetherx.jobs j JOIN aetherx.budget_reservations r ON r.job_id = j.id JOIN aetherx.policies p ON p.id = r.policy_id
      WHERE j.id = $1`, [jobId]);
  return rows[0];
}

async function events(jobId: string) {
  const { rows } = await db.owner.query<{ type: string; payload: Record<string, unknown> }>(
    "SELECT type, payload FROM aetherx.job_events WHERE job_id = $1 ORDER BY seq", [jobId]);
  return rows;
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  return "none";
}

async function someoneWaitsForALock(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const { rows } = await db.owner.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
    if ((rows[0]?.n ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("no session waited for a lock");
}

const HELD = { reservation: "RESERVED", reserved: AMOUNT, spent: "0" };

describe.skipIf(!TEST_ADMIN_URL)("S2-11 reservation release (actual database)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    api = db.pool("api");
    worker = db.pool("worker");
    provider = db.pool("provider");
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("releases the reservation of a job canceled before the signing authorization, once", async () => {
    const jobId = await seed("WORKING");
    expect(await releaseReservation(api, "user-1", jobId, "CANCELED")).toEqual({ status: "released", amount: AMOUNT });
    expect(await money(jobId)).toMatchObject({ job: "CANCELED", revision: 2, reservation: "RELEASED", reserved: "0", spent: "0", intent: null });
    expect((await events(jobId)).slice(-2)).toEqual([
      { type: "STATE_CHANGED", payload: { from: "WORKING", to: "CANCELED", revision: 2 } },
      { type: "RESERVATION_RELEASED", payload: { amount: AMOUNT, policyId: `policy-${jobId}` } }
    ]);
    expect(await releaseReservation(api, "user-1", jobId, "CANCELED")).toEqual({ status: "already-released", amount: AMOUNT });
    expect(await releaseReservation(api, "user-1", jobId, "EXPIRED")).toEqual({ status: "already-released", amount: AMOUNT });
    expect(await money(jobId)).toMatchObject({ job: "CANCELED", revision: 2, reserved: "0" });
    expect(await events(jobId)).toHaveLength(4);
  });

  it("releases exactly once under concurrent calls", async () => {
    const jobId = await seed("DELIVERED");
    const results = await Promise.all(Array.from({ length: 6 }, (_, n) => releaseReservation(api, "user-1", jobId, n % 2 ? "CANCELED" : "RESULT_REJECTED")));
    expect(results.filter((r) => r.status === "released")).toHaveLength(1);
    expect(results.filter((r) => r.status === "already-released")).toHaveLength(5);
    expect(await money(jobId)).toMatchObject({ reservation: "RELEASED", reserved: "0", revision: 2 });
  });

  it("allows exactly the domain's pre-authorization end transitions", async () => {
    const ends: readonly ReleaseState[] = ["CANCELED", "EXPIRED", "REJECTED", "RESULT_REJECTED"];
    const starts = JOB_STATES.filter((s) => !(RELEASE_STATES as readonly string[]).includes(s));
    const checked: string[] = [];
    for (const from of starts) {
      for (const to of ends) {
        let domainAllows = true;
        try {
          transitionJob(from, to, { noLivePaymentAttempt: true });
        } catch {
          domainAllows = false;
        }
        const jobId = await seed(from);
        const result = await releaseReservation(api, "user-1", jobId, to);
        expect(result, `${from} -> ${to}`).toEqual(domainAllows ? { status: "released", amount: AMOUNT } : { status: "refused", reason: "invalid-transition" });
        if (domainAllows) checked.push(`${from}->${to}`);
      }
    }
    expect(checked).toHaveLength(19);
  });

  it("keeps the reservation once the signing authorization exists, even before any attempt", async () => {
    const { jobId } = await authorized();
    for (const end of RELEASE_STATES) {
      expect(await releaseReservation(api, "user-1", jobId, end), end).toEqual({ status: "refused", reason: "payment-may-execute" });
    }
    expect(await money(jobId)).toMatchObject({ job: "PAYMENT_PENDING", revision: 2, ...HELD, intent: "AUTHORIZED" });
    expect(await code(db.owner.query("UPDATE aetherx.budget_reservations SET state = 'RELEASED' WHERE job_id = $1", [jobId]))).toBe("AXR01");
  });

  for (const state of ["SIGNED", "BROADCAST", "UNKNOWN", "CONFIRMED", "FINALIZED"]) {
    it(`keeps the reservation while an attempt is ${state}`, async () => {
      const { jobId, intentId } = await authorized();
      await attempt(intentId, 1, state);
      expect(await releaseReservation(api, "user-1", jobId, "PAYMENT_FAILED")).toEqual({ status: "refused", reason: "payment-may-execute" });
      expect(await money(jobId)).toMatchObject(HELD);
      // No role, the owner included, can release it by hand.
      expect(await code(db.owner.query("UPDATE aetherx.budget_reservations SET state = 'RELEASED' WHERE job_id = $1", [jobId]))).toBe("AXR01");
      expect(await code(worker.query("UPDATE aetherx.budget_reservations SET state = 'RELEASED' WHERE job_id = $1", [jobId]))).toBe("AXR01");
    });
  }

  it("releases after conclusive non-execution, failing the job and intent and leaving fees on the SOL allowance", async () => {
    const { jobId, intentId } = await authorized();
    await attempt(intentId, 1, "FAILED");
    // A failed transaction can still cost a network fee; it stays on the separate allowance.
    await db.owner.query("UPDATE aetherx.policies SET fee_spent_lamports = 5000 WHERE id = $1", [`policy-${jobId}`]);
    expect(await releaseReservation(api, "user-1", jobId, "PAYMENT_FAILED")).toEqual({ status: "released", amount: AMOUNT });
    expect(await money(jobId)).toMatchObject({
      job: "PAYMENT_FAILED", revision: 3, reservation: "RELEASED", reserved: "0", spent: "0", fee_spent: "5000", fee_allowance: "50000000", intent: "FAILED"
    });
    const { rows } = await db.owner.query("SELECT lease_owner FROM aetherx.payment_intents WHERE id = $1", [intentId]);
    expect(rows[0]).toEqual({ lease_owner: null });
    // Nothing can authorize or lease it again.
    expect(await code(api.query("SELECT aetherx.authorize_new_attempt_for('user-1', $1)", [intentId]))).toBe("AXA03");
    expect(await claimSettlementLease(worker, { intentId, owner: "worker-b", durationMs: 60_000 })).toBeNull();
    expect(await releaseReservation(api, "user-1", jobId, "PAYMENT_FAILED")).toEqual({ status: "already-released", amount: AMOUNT });
  });

  it("releases an unknown payment only after every attempt ended conclusively", async () => {
    const { jobId, intentId } = await authorized();
    await db.owner.query("UPDATE aetherx.jobs SET state = 'PAYMENT_UNKNOWN' WHERE id = $1", [jobId]);
    await attempt(intentId, 1, "EXPIRED");
    await api.query("SELECT aetherx.authorize_new_attempt_for('user-1', $1)", [intentId]);
    // A fresh authorization was recorded but not yet used: a payment may still be signed.
    expect(await releaseReservation(api, "user-1", jobId, "PAYMENT_FAILED")).toEqual({ status: "refused", reason: "payment-may-execute" });
    expect(await code(db.owner.query("UPDATE aetherx.budget_reservations SET state = 'RELEASED' WHERE job_id = $1", [jobId]))).toBe("AXR01");
    await attempt(intentId, 2, "UNKNOWN");
    expect(await releaseReservation(api, "user-1", jobId, "PAYMENT_FAILED")).toEqual({ status: "refused", reason: "payment-may-execute" });
    await db.owner.query(`UPDATE aetherx.payment_attempts SET ${FAILED_WITH_EVIDENCE} WHERE intent_id = $1 AND attempt_number = 2`, [intentId]);
    await db.owner.query("UPDATE aetherx.jobs SET state = 'PAYMENT_UNKNOWN' WHERE id = $1", [jobId]);
    expect(await releaseReservation(api, "user-1", jobId, "PAYMENT_FAILED")).toEqual({ status: "released", amount: AMOUNT });
    expect(await money(jobId)).toMatchObject({ job: "PAYMENT_FAILED", reservation: "RELEASED", reserved: "0", intent: "FAILED" });
  });

  it("refuses the other cases without writing", async () => {
    expect(await releaseReservation(api, "user-1", "job-none", "CANCELED")).toEqual({ status: "refused", reason: "job-missing" });

    const unreserved = await seed("QUOTING");
    await db.owner.query("DELETE FROM aetherx.budget_reservations WHERE job_id = $1", [unreserved]);
    expect(await releaseReservation(api, "user-1", unreserved, "CANCELED")).toEqual({ status: "refused", reason: "no-reservation" });

    const preAuth = await seed();
    expect(await releaseReservation(api, "user-1", preAuth, "PAYMENT_FAILED")).toEqual({ status: "refused", reason: "not-authorized" });
    expect(await money(preAuth)).toMatchObject({ job: "RESULT_VALIDATED", revision: 1, ...HELD });

    const confirmed = await authorized();
    await attempt(confirmed.intentId, 1, "FAILED");
    await withTriggersDisabled(db.owner, [["jobs", "jobs_payment_receipt"]], "UPDATE aetherx.jobs SET state = 'PAYMENT_CONFIRMED' WHERE id = $1", [confirmed.jobId]);
    expect(await releaseReservation(api, "user-1", confirmed.jobId, "PAYMENT_FAILED")).toEqual({ status: "refused", reason: "invalid-transition" });
    expect(await money(confirmed.jobId)).toMatchObject(HELD);

    const paid = await authorized();
    await attempt(paid.intentId, 1, "FINALIZED");
    await withTriggersDisabled(db.owner, [["budget_reservations", "budget_reservations_spend_receipt"]],
      "UPDATE aetherx.budget_reservations SET state = 'SPENT' WHERE job_id = $1", [paid.jobId]);
    expect(await releaseReservation(api, "user-1", paid.jobId, "PAYMENT_FAILED")).toEqual({ status: "refused", reason: "reservation-spent" });
    expect(await releaseReservation(api, "user-1", paid.jobId, "CANCELED")).toEqual({ status: "refused", reason: "reservation-spent" });

    await expect(releaseReservation(api, "user-1", "bad id", "CANCELED")).rejects.toThrow(TypeError);
    await expect(releaseReservation(api, "user-1", preAuth, "PAYMENT_FINALIZED" as ReleaseState)).rejects.toThrow(TypeError);
    expect(await code(api.query("SELECT * FROM aetherx.release_reservation_for('user-1', $1, 'PAYMENT_FINALIZED')", [preAuth]))).toBe("22023");
    expect(await code(api.query("SELECT * FROM aetherx.release_reservation_for('user-1', $1, NULL)", [preAuth]))).toBe("22023");
  });

  it("enforces the rules in the database for every role", async () => {
    const jobId = await seed("WORKING");
    const policyId = `policy-${jobId}`;
    const reservation = (set: string) => db.owner.query(`UPDATE aetherx.budget_reservations SET ${set} WHERE job_id = $1`, [jobId]);
    expect(await code(reservation("amount = 1"))).toBe("23514");
    expect(await code(reservation(`policy_id = 'policy-job-r1'`))).toBe("23514");
    expect(await code(reservation("state = 'SPENT'"))).toBe("AXR01");
    // A job cannot end while its reservation is held, whoever moves it.
    expect(await code(db.owner.query("UPDATE aetherx.jobs SET state = 'CANCELED' WHERE id = $1", [jobId]))).toBe("AXR01");
    expect(await code(transitionJobState(api, { jobId, from: "WORKING", to: "CANCELED", evidence: { noLivePaymentAttempt: true } }))).toBe("AXR01");
    expect(await code(reservation("updated_at = now()"))).toBe("none");
    expect(await releaseReservation(api, "user-1", jobId, "CANCELED")).toMatchObject({ status: "released" });
    expect(await code(reservation("state = 'RESERVED'"))).toBe("23514");
    expect(await code(reservation("state = 'SPENT'"))).toBe("23514");
    const other = await seed();
    expect(await code(db.owner.query("UPDATE aetherx.budget_reservations SET state = 'RESERVED', amount = amount WHERE job_id = $1", [other])))
      .toBe("none");
    expect(await code(db.owner.query(
      "INSERT INTO aetherx.budget_reservations (job_id, policy_id, amount, state) VALUES ($1, $2, 1, 'RELEASED')", [jobId, policyId]))).toBe("23514");
    // Only the API may call the release function.
    expect(await code(worker.query("SELECT * FROM aetherx.release_reservation($1, 'CANCELED')", [other]))).toBe("42501");
    expect(await code(provider.query("SELECT * FROM aetherx.release_reservation($1, 'CANCELED')", [other]))).toBe("42501");
    expect(await code(api.query("SELECT aetherx.payment_cannot_execute($1)", [other]))).toBe("42501");
  });

  it("lets the reservation become spent only through a finalized payment", async () => {
    const { jobId, intentId } = await authorized();
    await attempt(intentId, 1, "CONFIRMED");
    expect(await code(db.owner.query("UPDATE aetherx.budget_reservations SET state = 'SPENT' WHERE job_id = $1", [jobId]))).toBe("AXR01");
    await db.owner.query("UPDATE aetherx.payment_attempts SET state = 'FINALIZED' WHERE intent_id = $1", [intentId]);
    // A finalized attempt alone is no longer enough: S3-10 also needs its verified finalized receipt (receipts.test.ts).
    expect(await code(worker.query("UPDATE aetherx.budget_reservations SET state = 'SPENT' WHERE job_id = $1", [jobId]))).toBe("AXV01");
    expect(await money(jobId)).toMatchObject(HELD);
  });

  it("serializes with the signing authorization: an authorization that commits first keeps the reservation", async () => {
    const jobId = await seed();
    const client = await api.connect();
    try {
      await client.query("BEGIN");
      expect(await authorizeSigning(client, "user-1", jobId)).toMatchObject({ status: "authorized" });
      const release = releaseReservation(api, "user-1", jobId, "CANCELED");
      await someoneWaitsForALock();
      await client.query("COMMIT");
      expect(await release).toEqual({ status: "refused", reason: "payment-may-execute" });
    } finally {
      client.release();
    }
    expect(await money(jobId)).toMatchObject({ job: "PAYMENT_PENDING", ...HELD, intent: "AUTHORIZED" });
  });

  it("serializes with the signing authorization: a release that commits first blocks it", async () => {
    const jobId = await seed();
    const client = await api.connect();
    try {
      await client.query("BEGIN");
      expect(await releaseReservation(client, "user-1", jobId, "CANCELED")).toMatchObject({ status: "released" });
      const authorization = authorizeSigning(api, "user-1", jobId);
      await someoneWaitsForALock();
      await client.query("COMMIT");
      expect(await authorization).toEqual({ status: "refused", reason: "job-not-validated" });
    } finally {
      client.release();
    }
    expect(await money(jobId)).toMatchObject({ job: "CANCELED", reservation: "RELEASED", reserved: "0", intent: null });
  });

  it("serializes with a fresh authorization of a new attempt on the intent lock", async () => {
    const { jobId, intentId } = await authorized();
    await attempt(intentId, 1, "FAILED");
    const client = await api.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT aetherx.authorize_new_attempt_for('user-1', $1)", [intentId]);
      const release = releaseReservation(api, "user-1", jobId, "PAYMENT_FAILED");
      await someoneWaitsForALock();
      await client.query("COMMIT");
      expect(await release).toEqual({ status: "refused", reason: "payment-may-execute" });
    } finally {
      client.release();
    }
    expect(await money(jobId)).toMatchObject({ job: "PAYMENT_PENDING", ...HELD, intent: "AUTHORIZED" });
  });

  it("never both releases and authorizes under concurrent calls", async () => {
    for (let n = 0; n < 8; n += 1) {
      const jobId = await seed();
      const [release, authorization] = await Promise.all([releaseReservation(api, "user-1", jobId, "EXPIRED"), authorizeSigning(api, "user-1", jobId)]);
      expect([release.status, authorization.status].sort()).toEqual(release.status === "released" ? ["refused", "released"] : ["authorized", "refused"]);
      const state = await money(jobId);
      expect(state?.reservation === "RELEASED").toBe(state?.intent === null);
    }
  });
});
