/**
 * S2-03: two test identities cannot read or change each other's records
 * through any API operation. Another owner's record looks exactly like a
 * missing one, and nothing is written. Runs as LOGIN members of the real roles
 * against an actual PostgreSQL server. Skipped without AETHERX_TEST_DATABASE_URL.
 */
import { createHash } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptAgreement, authorizeNewAttempt, authorizeSigning, claimSettlementLease, createJob, createPolicy, getDispatch, getJob,
  getPolicy, listJobEvents, listJobs, listPolicies, recordDispatch, recordOffer, releaseReservation, reserveBudget, revokePolicy,
  transitionJobState, updatePolicyTerms
} from "../src/index.js";
import type { PolicyTerms } from "../src/index.js";
import { ADDRESS, FAILED_WITH_EVIDENCE, TEST_ADMIN_URL, createTestDatabase, fakeSignature, seedValidatedJob } from "./test-database.js";
import type { TestDatabase } from "./test-database.js";

let db: TestDatabase;
let api: pg.Pool;
let worker: pg.Pool;
let jobs = 0;

const TERMS: PolicyTerms = {
  mint: ADDRESS[0], allowedProviderIds: ["provider-a"], allowedServiceIds: ["product-content"], perJobCap: "2500000",
  totalBudget: "10000000", feeAllowanceLamports: "50000000", validFrom: "2026-01-01T00:00:00.000Z", validUntil: "2099-01-01T00:00:00.000Z"
};

/** A validated job of user-1 with a held reservation and an agreement that passes S2-09. */
async function validated(): Promise<string> {
  jobs += 1;
  const jobId = `job-o${jobs}`;
  const payment = { network: "devnet", mint: ADDRESS[0], recipientOwner: ADDRESS[1], recipientTokenAccount: ADDRESS[2],
    amount: "2500000", paymentExpiry: new Date(Date.now() + 86_400_000).toISOString() };
  const bytes = Buffer.from(JSON.stringify({ jobId, buyerId: "buyer-1", providerId: "provider-a", serviceId: "product-content", payment }));
  await seedValidatedJob(db.owner, { jobId, agreementBytes: bytes, agreementHash: createHash("sha256").update(bytes).digest("hex"),
    amount: "2500000", mint: ADDRESS[0], recipientOwner: ADDRESS[1], recipientTokenAccount: ADDRESS[2] });
  return jobId;
}

async function snapshot(jobId: string) {
  const { rows } = await db.owner.query(
    `SELECT j.state, j.revision, (SELECT r.state FROM aetherx.budget_reservations r WHERE r.job_id = j.id) AS reservation,
            (SELECT count(*)::int FROM aetherx.payment_intents i WHERE i.job_id = j.id) AS intents,
            (SELECT count(*)::int FROM aetherx.job_events e WHERE e.job_id = j.id) AS events,
            p.revision AS policy_revision, p.revoked_at IS NOT NULL AS revoked, p.reserved_amount::text AS reserved
       FROM aetherx.jobs j JOIN aetherx.policies p ON p.id = j.policy_id WHERE j.id = $1`, [jobId]);
  return rows[0];
}

describe.skipIf(!TEST_ADMIN_URL)("S2-03 record ownership (actual database)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    api = db.pool("api");
    worker = db.pool("worker");
    await db.owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ('user-1', 'Demo'), ('user-2', 'Other')");
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("keeps policies to their owner", async () => {
    expect(await createPolicy(api, { ownerId: "user-1", policyId: "policy-own", terms: TERMS })).toMatchObject({ status: "created" });
    expect(await getPolicy(api, "user-2", "policy-own")).toBeNull();
    expect(await listPolicies(api, "user-2")).toEqual([]);
    expect(await updatePolicyTerms(api, { ownerId: "user-2", policyId: "policy-own", expectedRevision: 1, terms: { ...TERMS, totalBudget: "20000000" } }))
      .toEqual({ status: "refused", reason: "not-found" });
    expect(await revokePolicy(api, "user-2", "policy-own")).toBeNull();
    expect(await createJob(api, { ownerId: "user-2", jobId: "job-intruder", policyId: "policy-own", request: {} }))
      .toEqual({ status: "refused", reason: "policy-not-found" });
    expect(await getPolicy(api, "user-1", "policy-own")).toMatchObject({ revision: 1, revokedAt: null, terms: { totalBudget: "10000000" } });
    expect(await revokePolicy(api, "user-1", "policy-own")).toMatchObject({ alreadyRevoked: false });
  });

  it("keeps jobs, offers, events, and dispatches to their owner", async () => {
    const jobId = await validated();
    const before = await snapshot(jobId);
    expect(await getJob(api, "user-2", jobId)).toBeNull();
    expect(await listJobs(api, "user-2")).toEqual([]);
    expect(await listJobEvents(api, "user-2", jobId)).toEqual([]);
    expect(await transitionJobState(api, { jobId, ownerId: "user-2", from: "RESULT_VALIDATED", to: "EXPIRED", evidence: { noLivePaymentAttempt: true } }))
      .toBeNull();
    expect(await acceptAgreement(api, { ownerId: "user-2", jobId, expectedRevision: 1, agreementBytes: Buffer.from("{}"),
      agreementHash: createHash("sha256").update("{}").digest("hex"), providerId: "provider-a", amount: "1" }))
      .toMatchObject({ status: "refused" }); // owner scoping of a valid agreement: jobs.test.ts
    expect(await recordDispatch(api, { ownerId: "user-2", jobId })).toEqual({ status: "refused", reason: "job-missing" });
    expect(await getDispatch(api, { ownerId: "user-2", jobId })).toBeNull();
    expect(await recordOffer(api, { ownerId: "user-2", envelope: { jobId }, envelopeHash: "ab".repeat(32) }))
      .toMatchObject({ status: "refused" });
    expect(await snapshot(jobId)).toEqual(before);
    // The owner sees it.
    expect(await getJob(api, "user-1", jobId)).toMatchObject({ state: "RESULT_VALIDATED" });
    expect((await listJobEvents(api, "user-1", jobId)).length).toBeGreaterThan(0);
  });

  it("keeps every money-moving operation to the job's owner", async () => {
    const jobId = await validated();
    const before = await snapshot(jobId);
    expect(await reserveBudget(api, "user-2", jobId)).toEqual({ status: "refused", reason: "job-missing" });
    expect(await releaseReservation(api, "user-2", jobId, "CANCELED")).toEqual({ status: "refused", reason: "job-missing" });
    expect(await authorizeSigning(api, "user-2", jobId)).toEqual({ status: "refused", reason: "job-missing" });
    expect(await snapshot(jobId)).toEqual(before);
    // A bad end state is refused the same way for any job.
    await expect(api.query("SELECT * FROM aetherx.release_reservation_for('user-2', $1, 'DONE')", [jobId])).rejects.toMatchObject({ code: "22023" });

    const authorized = await authorizeSigning(api, "user-1", jobId);
    if (authorized.status !== "authorized") throw new Error(JSON.stringify(authorized));
    // A conclusively failed attempt, so only ownership stands between user-2 and a fresh authorization.
    const lease = await claimSettlementLease(worker, { intentId: authorized.intentId, owner: "worker-a", durationMs: 60_000 });
    if (!lease) throw new Error("no lease");
    await db.owner.query(
      `INSERT INTO aetherx.payment_attempts (intent_id, attempt_number, signature, wire_transaction, blockhash, last_valid_block_height, state, lease_owner, lease_fence)
       VALUES ($1, 1, $2, 'AAAA', $3, 1000, 'SIGNED', $4, $5)`, [authorized.intentId, fakeSignature(9001), ADDRESS[3], lease.owner, lease.fence.toString()]);
    await db.owner.query(`UPDATE aetherx.payment_attempts SET ${FAILED_WITH_EVIDENCE} WHERE intent_id = $1`, [authorized.intentId]);
    expect(await authorizeNewAttempt(api, "user-2", authorized.intentId)).toEqual({ status: "refused" });
    expect(await releaseReservation(api, "user-2", jobId, "PAYMENT_FAILED")).toEqual({ status: "refused", reason: "job-missing" });
    expect(await authorizeNewAttempt(api, "user-1", authorized.intentId)).toEqual({ status: "authorized", authorizedAttempts: 2 });
    expect(await authorizeNewAttempt(api, "user-1", "999999")).toEqual({ status: "refused" });
    await expect(authorizeNewAttempt(api, "user-1", "0")).rejects.toThrow(TypeError);
  });

  it("gives the API no unchecked entry point", async () => {
    const jobId = await validated();
    for (const sql of [
      "SELECT * FROM aetherx.authorize_signing($1)",
      "SELECT * FROM aetherx.release_reservation($1, 'CANCELED')",
      "SELECT aetherx.authorize_new_attempt(1) WHERE $1::text IS NOT NULL"
    ]) {
      await expect(api.query(sql, [jobId]), sql).rejects.toMatchObject({ code: "42501" });
    }
    for (const sql of ["SELECT * FROM aetherx.authorize_signing_for('user-1', $1)", "SELECT * FROM aetherx.release_reservation_for('user-1', $1, 'CANCELED')"]) {
      await expect(worker.query(sql, [jobId]), sql).rejects.toMatchObject({ code: "42501" });
    }
    await expect(worker.query("SELECT aetherx.authorize_new_attempt_for('user-1', 1) WHERE $1::text IS NOT NULL", [jobId]))
      .rejects.toMatchObject({ code: "42501" });
  });
});
