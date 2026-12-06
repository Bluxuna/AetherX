import { randomUUID } from "node:crypto";
import { appendJobEvent, getJob, recordResult, reserveBudget } from "@aetherx/db";
import { hashAgreement } from "@aetherx/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_ADMIN_URL, withTriggersDisabled } from "../../../packages/db/tests/test-database.js";
import { createDashboardFixture } from "./dashboard-fixture.js";
import { createPostgresDashboardStore } from "../src/dashboard-store.js";

let fx: Awaited<ReturnType<typeof createDashboardFixture>>;
const goal = () => ({ jobId: `job-${randomUUID()}`, policyId: "fixture-policy", productId: "mug", brief: "Blue ceramic mug" });
describe.skipIf(!TEST_ADMIN_URL)("S5 dashboard PostgreSQL integration (API role, synthetic execution)", () => {
  beforeAll(async () => { fx = await createDashboardFixture(); });
  afterAll(async () => { await fx?.close(); });
  it("persists a goal and work item exactly once across retries", async () => {
    const input = goal();
    await fx.store.create(fx.owner, input); await fx.store.create(fx.owner, input);
    const work = await fx.db.owner.query("SELECT id FROM aetherx.work_items WHERE job_id = $1", [input.jobId]);
    expect(work.rows).toHaveLength(1);
    expect((await fx.store.job(fx.owner, input.jobId))?.state).toBe("REQUESTED");
    expect(await fx.store.job("other-user", input.jobId)).toBeNull();
  });
  it("projects offers, immutable terms, validated result and a finalized verified receipt", async () => {
    const input = goal();
    await fx.finish(input);
    const view = await fx.store.job(fx.owner, input.jobId);
    expect(view).toMatchObject({ state: "PAYMENT_FINALIZED", signingAuthorized: true,
      reservation: { state: "SPENT", amount: "2500000" }, retryAllowed: false, approvalAllowed: false });
    expect(view?.offers).toHaveLength(2);
    expect(view?.agreementHash).toBe(hashAgreement(view?.agreement).hash);
    expect(view?.result?.accepted).toBe(true);
    expect(view?.receipts).toMatchObject([{ commitment: "finalized", amount: "2500000", network: "devnet", feeLamports: "5000" }]);
  });
  it("keeps confirmed distinct from finalized and holds its reservation", async () => {
    const input = goal(); await fx.finish(input, "confirmed");
    expect(await fx.store.job(fx.owner, input.jobId)).toMatchObject({
      state: "PAYMENT_CONFIRMED", reservation: { state: "RESERVED" }, receipts: [{ commitment: "confirmed" }]
    });
  });
  it.each(["pending", "unknown"] as const)("refuses cancellation and new attempts for %s payments", async (outcome) => {
    const input = goal(); await fx.finish(input, outcome);
    const job = (await fx.store.job(fx.owner, input.jobId))!;
    expect(job.retryAllowed).toBe(false);
    expect(job.receipts).toEqual([]);
    await expect(fx.store.cancel(fx.owner, input.jobId, job.revision)).rejects.toThrow();
    await expect(fx.store.retry(fx.owner, input.jobId, job.revision)).rejects.toThrow();
    expect((await fx.store.job(fx.owner, input.jobId))?.reservation?.state).toBe("RESERVED");
    expect((await fx.db.owner.query("SELECT a.id FROM aetherx.payment_attempts a JOIN aetherx.payment_intents i ON i.id = a.intent_id WHERE i.job_id = $1", [input.jobId])).rowCount).toBe(outcome === "pending" ? 0 : 1);
  });
  it("creates one replacement authorization and never edits the original accepted agreement", async () => {
    const input = goal(); const agreement = await fx.propose(input);
    const job = (await fx.store.job(fx.owner, input.jobId))!;
    const approval = { expectedRevision: job.revision, policyId: input.policyId, newJobId: `replacement-${randomUUID()}`, offerHash: job.proposal!.hash };
    expect(job.approvalAllowed).toBe(true);
    const results = await Promise.all([fx.store.approve(fx.owner, input.jobId, approval), fx.store.approve(fx.owner, input.jobId, approval)]);
    expect(results).toEqual([approval.newJobId, approval.newJobId]);
    const original = (await getJob(fx.pool, fx.owner, input.jobId))!;
    expect(original.state).toBe("CANCELED");
    expect(original.agreementHash).toBe(hashAgreement(agreement).hash);
    expect(original.amount).toBe("2500000");
    expect((await getJob(fx.pool, fx.owner, approval.newJobId))?.request["approval"]).toMatchObject({ sourceJobId: input.jobId, offerHash: job.proposal!.hash });
    expect((await fx.db.owner.query("SELECT * FROM aetherx.human_approvals WHERE source_job_id = $1", [input.jobId])).rows).toHaveLength(1);
    await expect(fx.store.approve(fx.owner, input.jobId, { ...approval, newJobId: `different-${randomUUID()}` })).rejects.toThrow("ALREADY_APPROVED_DIFFERENT_TERMS");
  });
  it("blocks stale approval, hash substitution and another owner's approval", async () => {
    const input = goal(); await fx.propose(input);
    const job = (await fx.store.job(fx.owner, input.jobId))!;
    const approval = { expectedRevision: job.revision, policyId: input.policyId, newJobId: `replacement-${randomUUID()}`, offerHash: job.proposal!.hash };
    await expect(fx.store.approve(fx.owner, input.jobId, { ...approval, expectedRevision: 1 })).rejects.toThrow("STALE_JOB");
    await expect(fx.store.approve(fx.owner, input.jobId, { ...approval, offerHash: "00".repeat(32) })).rejects.toThrow("APPROVAL_NOT_ALLOWED");
    await expect(fx.store.approve("other-user", input.jobId, approval)).rejects.toThrow("NOT_FOUND");
    expect((await getJob(fx.pool, fx.owner, input.jobId))?.state).toBe("OFFER_ACCEPTED");
  });
  it("never lets human approval bypass the pinned recipient", async () => {
    const input = goal(); await fx.propose(input, true);
    const job = (await fx.store.job(fx.owner, input.jobId))!;
    expect(job.approvalAllowed).toBe(false);
    await expect(fx.store.approve(fx.owner, input.jobId, {
      expectedRevision: job.revision, policyId: input.policyId, newJobId: `replacement-${randomUUID()}`, offerHash: job.proposal!.hash
    })).rejects.toThrow("PROPOSED_TERMS_NOT_ALLOWED");
  });
  it("allows an explicit new policy for changed price, but rejects revoked or insufficient policies", async () => {
    const input = goal(); await fx.propose(input);
    const original = (await fx.store.job(fx.owner, input.jobId))!;
    const policyId = `policy-${randomUUID()}`;
    await fx.store.savePolicy(fx.owner, policyId, { ...fx.terms, perJobCap: "3000000" });
    const approval = { expectedRevision: original.revision, policyId, newJobId: `replacement-${randomUUID()}`, offerHash: original.proposal!.hash };
    await expect(fx.store.approve(fx.owner, input.jobId, approval)).rejects.toThrow("PROPOSED_TERMS_NOT_ALLOWED");
    await fx.store.savePolicy(fx.owner, policyId, { ...fx.terms, perJobCap: "5000000" }, 1);
    expect(await fx.store.approve(fx.owner, input.jobId, approval)).toBe(approval.newJobId);
    const restarted = createPostgresDashboardStore(fx.pool, { executionMode: "offline" });
    expect(await restarted.approve(fx.owner, input.jobId, approval)).toBe(approval.newJobId);
    const other = goal(); await fx.propose(other);
    const blocked = (await fx.store.job(fx.owner, other.jobId))!;
    await fx.store.revoke(fx.owner, policyId);
    await expect(fx.store.approve(fx.owner, other.jobId, {
      expectedRevision: blocked.revision, policyId, newJobId: `replacement-${randomUUID()}`, offerHash: blocked.proposal!.hash
    })).rejects.toThrow("PROPOSED_TERMS_NOT_ALLOWED");
  });
  it("serializes competing approvals to one replacement, not two jobs", async () => {
    const input = goal(); await fx.propose(input);
    const job = (await fx.store.job(fx.owner, input.jobId))!;
    const base = { expectedRevision: job.revision, policyId: input.policyId, offerHash: job.proposal!.hash };
    const results = await Promise.allSettled([
      fx.store.approve(fx.owner, input.jobId, { ...base, newJobId: `replacement-${randomUUID()}` }),
      fx.store.approve(fx.owner, input.jobId, { ...base, newJobId: `replacement-${randomUUID()}` })
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect((await fx.db.owner.query("SELECT new_job_id FROM aetherx.human_approvals WHERE source_job_id = $1", [input.jobId])).rows).toHaveLength(1);
  });
  it("authorizes one fresh attempt only after conclusive non-execution, with no automatic signing", async () => {
    const input = goal(); await fx.finish(input, "unknown");
    await fx.db.owner.query(`UPDATE aetherx.payment_attempts a
      SET state = 'EXPIRED', reconciliation = '{"outcome":"conclusive-expiry","fixture":true}'
      FROM aetherx.payment_intents i WHERE i.id = a.intent_id AND i.job_id = $1`, [input.jobId]);
    const original = (await fx.store.job(fx.owner, input.jobId))!;
    expect(original.retryAllowed).toBe(true);
    await fx.store.retry(fx.owner, input.jobId, original.revision);
    const next = (await fx.store.job(fx.owner, input.jobId))!;
    expect(next.state).toBe("PAYMENT_PENDING");
    expect(next.reservation?.state).toBe("RESERVED");
    expect(next.retryAllowed).toBe(false);
    await expect(fx.store.retry(fx.owner, input.jobId, original.revision)).rejects.toThrow("STALE_JOB");
    const attempts = await fx.db.owner.query<{ n: number; authorized: number }>(
      `SELECT i.authorized_attempts AS authorized, count(a.id)::int AS n FROM aetherx.payment_intents i
       JOIN aetherx.payment_attempts a ON a.intent_id = i.id WHERE i.job_id = $1 GROUP BY i.id`, [input.jobId]);
    expect(attempts.rows).toEqual([{ authorized: 2, n: 1 }]);
  });
  it("rolls back cancellation and approval if the replacement job ID already exists", async () => {
    const existing = goal(); await fx.store.create(fx.owner, existing);
    const input = goal(); await fx.propose(input);
    const original = (await fx.store.job(fx.owner, input.jobId))!;
    await expect(fx.store.approve(fx.owner, input.jobId, {
      expectedRevision: original.revision, policyId: input.policyId, newJobId: existing.jobId, offerHash: original.proposal!.hash
    })).rejects.toThrow();
    expect((await fx.store.job(fx.owner, input.jobId))?.state).toBe("OFFER_ACCEPTED");
    expect((await fx.db.owner.query("SELECT * FROM aetherx.human_approvals WHERE source_job_id = $1", [input.jobId])).rows).toHaveLength(0);
  });
  it("keeps policy edits owner-checked and revision-checked", async () => {
    const policyId = `policy-${randomUUID()}`;
    await fx.store.savePolicy(fx.owner, policyId, fx.terms);
    await expect(fx.store.savePolicy("other-user", policyId, fx.terms, 1)).rejects.toThrow("not-found");
    await expect(fx.store.savePolicy(fx.owner, policyId, fx.terms, 2)).rejects.toThrow("revision-conflict");
    await expect(fx.store.revoke("other-user", policyId)).rejects.toThrow("NOT_FOUND");
  });
  it("cancels a queued job with no reservation and rejects a stale cancellation", async () => {
    const input = goal(); await fx.store.create(fx.owner, input);
    await expect(fx.store.cancel(fx.owner, input.jobId, 2)).rejects.toThrow("STALE_JOB");
    await fx.store.cancel(fx.owner, input.jobId, 1);
    expect((await fx.store.job(fx.owner, input.jobId))?.state).toBe("CANCELED");
  });
  it("invalidates corrupt result bindings and never displays rejected content", async () => {
    const input = goal(); await fx.finish(input);
    await expect(fx.db.owner.query("UPDATE aetherx.results SET result_hash = $2 WHERE job_id = $1",
      [input.jobId, "00".repeat(32)])).rejects.toMatchObject({ code: "23514" });
    await withTriggersDisabled(fx.db.owner, [["results", "results_guard"]],
      "UPDATE aetherx.results SET result_hash = $2 WHERE job_id = $1", [input.jobId, "00".repeat(32)]);
    expect((await fx.store.job(fx.owner, input.jobId))?.result).toMatchObject({ accepted: false, content: null });
  });
  it("hides an S4 rejected result and keeps it unpaid", async () => {
    const input = goal();
    const agreement = await fx.accept(input);
    await reserveBudget(fx.pool, fx.owner, input.jobId);
    await recordResult(fx.pool, {
      ownerId: fx.owner, jobId: input.jobId, delivery: {
        providerId: agreement.providerId, agreementHash: hashAgreement(agreement).hash,
        inputHash: agreement.inputHash, outputSchemaVersion: agreement.outputSchemaVersion,
        offerVersion: agreement.offerVersion
      }, deliveryDigest: "ab".repeat(32),
      outcome: { accepted: false, reason: "invalid-output", result: { productId: input.productId, ka: "invalid", en: "invalid" } }
    });
    expect(await fx.store.job(fx.owner, input.jobId)).toMatchObject({
      state: "RESULT_REJECTED", signingAuthorized: false, result: { accepted: false, content: null }, receipts: []
    });
  });
  it("replays ordered owner-only redacted events after a cursor", async () => {
    const input = goal(); await fx.store.create(fx.owner, input);
    await appendJobEvent(fx.pool, input.jobId, "SAFE_EVENT", { sourceFacts: "private product facts", fullOutput: "private generated content", reason: "blocked" });
    const events = await fx.store.events(fx.owner, input.jobId, 0);
    expect(events.map((event) => event.seq)).toEqual([...events.map((event) => event.seq)].sort((a, b) => a - b));
    expect(events.at(-1)?.payload).toEqual({ reason: "blocked" });
    expect(await fx.store.events("other-user", input.jobId, 0)).toEqual([]);
    expect(await fx.store.events(fx.owner, input.jobId, events.at(-1)!.seq)).toEqual([]);
  });
  it("prevents workers and providers from reading or writing human authorizations", async () => {
    await expect(fx.worker.query("SELECT * FROM aetherx.human_approvals")).rejects.toMatchObject({ code: "42501" });
    await expect(fx.db.pool("provider").query("SELECT * FROM aetherx.human_approvals")).rejects.toMatchObject({ code: "42501" });
    await expect(fx.pool.query("UPDATE aetherx.human_approvals SET offer_hash = $1", ["00".repeat(32)])).rejects.toMatchObject({ code: "42501" });
  });
});
