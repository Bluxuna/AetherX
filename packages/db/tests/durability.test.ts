/**
 * S2-12: durability and access controls across the S2 modules together.
 * The per-module files test each rule; these tests run them together:
 * - restart: closing and reopening every connection between steps changes nothing;
 * - rollback: one transaction across reservation, work, and events leaves nothing;
 * - replay races: concurrent duplicates of a message that reserves money reserve once;
 * - concurrent budgets with revocation and release: the policy counter always
 *   equals the sum of held reservations and never exceeds the budget;
 * - lease takeover: only the current holder's dispatch commits;
 * - ownership: another user reaches none of it.
 * Runs as LOGIN members of the real roles against an actual PostgreSQL server
 * (CI runs a PostgreSQL service). Skipped without AETHERX_TEST_DATABASE_URL.
 */
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptTask, appendJobEvent, authorizeSigning, claimWork, enqueueWork, getDispatch, getJob, listJobEvents, processMessage,
  processWork, recordDispatch, recordDispatchTask, releaseReservation, reserveBudget, revokePolicy, transitionJobState
} from "../src/index.js";
import type { InboundMessage } from "../src/index.js";
import { ADDRESS, TEST_ADMIN_URL, createTestDatabase, seedAcceptedResult } from "./test-database.js";
import type { TestDatabase } from "./test-database.js";

let db: TestDatabase;
let counter = 0;
const next = (prefix: string): string => `${prefix}${(counter += 1)}`;
const hex = (): string => randomBytes(32).toString("hex");

/** Fresh pools, as after a process restart. Nothing in memory survives. */
function restart(): { api: pg.Pool; worker: pg.Pool; provider: pg.Pool } {
  return { api: db.pool("api"), worker: db.pool("worker"), provider: db.pool("provider") };
}

async function policy(total = "10000000", cap = "4000000"): Promise<string> {
  const id = next("policy-d");
  await db.owner.query(`INSERT INTO aetherx.policies (id, owner_id, mint, allowed_provider_ids, allowed_service_ids, per_job_cap,
      total_budget, fee_allowance_lamports, valid_from, valid_until)
    VALUES ($1, 'user-1', $2, '{provider-a}', '{product-content}', $3, $4, 50000000, now() - interval '1 hour', now() + interval '1 day')`,
  [id, ADDRESS[0], cap, total]);
  return id;
}

/** A job of user-1 whose agreement was accepted under `policyId`, with an agreement S2-09 accepts. */
async function accepted(policyId: string, amount = "3000000"): Promise<string> {
  const jobId = next("job-d");
  const payment = { network: "devnet", mint: ADDRESS[0], recipientOwner: ADDRESS[1], recipientTokenAccount: ADDRESS[2],
    amount, paymentExpiry: new Date(Date.now() + 86_400_000).toISOString() };
  const bytes = Buffer.from(JSON.stringify({ jobId, buyerId: "buyer-1", providerId: "provider-a", serviceId: "product-content", payment }));
  await db.owner.query(`INSERT INTO aetherx.jobs (id, owner_id, policy_id, policy_revision, state, request, provider_id, agreement_bytes, agreement_hash, amount)
    SELECT $1, 'user-1', p.id, p.revision, 'OFFER_ACCEPTED', '{}', 'provider-a', $2, $3, $4 FROM aetherx.policies p WHERE p.id = $5`,
  [jobId, bytes, createHash("sha256").update(bytes).digest("hex"), amount, policyId]);
  return jobId;
}

/** The policy counter, the sum of held reservations, and the budget. */
async function ledger(policyId: string) {
  const { rows } = await db.owner.query<{ counter: string; held: string; spent: string; total: string }>(
    `SELECT p.reserved_amount::text AS counter, p.spent_amount::text AS spent, p.total_budget::text AS total,
            coalesce((SELECT sum(r.amount) FROM aetherx.budget_reservations r WHERE r.policy_id = p.id AND r.state = 'RESERVED'), 0)::text AS held
       FROM aetherx.policies p WHERE p.id = $1`, [policyId]);
  const row = rows[0];
  if (!row) throw new Error("no policy");
  return row;
}

function expectBalanced(row: { counter: string; held: string; spent: string; total: string }): void {
  expect(row.counter).toBe(row.held);
  expect(BigInt(row.counter) + BigInt(row.spent) <= BigInt(row.total)).toBe(true);
}

describe.skipIf(!TEST_ADMIN_URL)("S2-12 durability and access controls (actual database)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    await db.owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ('user-1', 'Demo'), ('user-2', 'Other')");
    await db.owner.query(`INSERT INTO aetherx.agents (provider_id, endpoint, public_key_pem, mint, recipient_owner, recipient_token_account)
      VALUES ('provider-a', 'https://provider.example/a2a', 'pem', $1, $2, $3)`, [ADDRESS[0], ADDRESS[1], ADDRESS[2]]);
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("keeps a job's progress, money, and events across a restart after every step", async () => {
    const policyId = await policy();
    const jobId = await accepted(policyId);
    let pools = restart();
    expect(await reserveBudget(pools.api, "user-1", jobId)).toMatchObject({ status: "reserved" });

    pools = restart();
    expect(await reserveBudget(pools.api, "user-1", jobId)).toEqual({ status: "already-reserved", amount: "3000000" });
    expect(await recordDispatch(pools.api, { ownerId: "user-1", jobId })).toMatchObject({ status: "created" });
    const digest = (await getDispatch(pools.api, { ownerId: "user-1", jobId }))?.requestDigest ?? "";

    pools = restart();
    // The provider restarted too: the same job maps to the same task, never a second chargeable one.
    const created = await acceptTask(pools.provider, { providerId: "provider-a", jobId, requestDigest: digest });
    if (created.status !== "created") throw new Error(created.status);
    const taskId = created.task.taskId;
    pools = restart();
    expect(await acceptTask(pools.provider, { providerId: "provider-a", jobId, requestDigest: digest }))
      .toMatchObject({ status: "existing", task: { taskId } });
    expect(await recordDispatch(pools.api, { ownerId: "user-1", jobId })).toMatchObject({ status: "existing" });
    expect(await recordDispatchTask(pools.api, { ownerId: "user-1", jobId, taskId })).toMatchObject({ status: "recorded" });

    pools = restart();
    await seedAcceptedResult(db.owner, jobId);
    expect(await transitionJobState(pools.api, { jobId, ownerId: "user-1", from: "WORKING", to: "DELIVERED", evidence: { deliveryBoundToAgreement: true } }))
      .toBe(3);
    pools = restart();
    expect(await transitionJobState(pools.api, { jobId, ownerId: "user-1", from: "DELIVERED", to: "RESULT_VALIDATED", evidence: { resultAccepted: true } }))
      .toBe(4);
    pools = restart();
    expect(await authorizeSigning(pools.api, "user-1", jobId)).toMatchObject({ status: "authorized" });

    pools = restart();
    expect(await getJob(pools.api, "user-1", jobId)).toMatchObject({ state: "PAYMENT_PENDING", revision: 5 });
    const events = await listJobEvents(pools.api, "user-1", jobId);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, n) => n + 1));
    expect(events.map((e) => e.type)).toEqual(["JOB_CREATED", "STATE_CHANGED", "BUDGET_RESERVED", "STATE_CHANGED", "STATE_CHANGED", "STATE_CHANGED"]);
    expectBalanced(await ledger(policyId));
    // The other user sees none of it, before or after a restart.
    expect(await getJob(pools.api, "user-2", jobId)).toBeNull();
    expect(await listJobEvents(pools.api, "user-2", jobId)).toEqual([]);
    expect(await getDispatch(pools.api, { ownerId: "user-2", jobId })).toBeNull();
  });

  it("rolls back a reservation, its work item, and its events together", async () => {
    const policyId = await policy();
    const jobId = await accepted(policyId);
    const { api } = restart();
    const client = await api.connect();
    try {
      await client.query("BEGIN");
      expect(await reserveBudget(client, "user-1", jobId)).toMatchObject({ status: "reserved" });
      await enqueueWork(client, { kind: "dispatch_job", jobId });
      await appendJobEvent(client, jobId, "DISPATCH_QUEUED", { kind: "dispatch_job" });
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(await getJob(api, "user-1", jobId)).toMatchObject({ state: "OFFER_ACCEPTED", revision: 1 });
    expect(await ledger(policyId)).toMatchObject({ counter: "0", held: "0" });
    const { rows } = await db.owner.query(
      `SELECT (SELECT count(*)::int FROM aetherx.work_items WHERE job_id = $1) AS work,
              (SELECT count(*)::int FROM aetherx.job_events WHERE job_id = $1) AS events`, [jobId]);
    expect(rows[0]).toEqual({ work: 0, events: 1 });
    // The same request then succeeds normally.
    expect(await reserveBudget(api, "user-1", jobId)).toMatchObject({ status: "reserved" });
  });

  it("reserves once when duplicates of the message that triggers it race", async () => {
    const policyId = await policy();
    const jobId = await accepted(policyId);
    const { api } = restart();
    const message: InboundMessage = {
      digest: hex(), senderId: "buyer-1", nonce: hex(), messageId: next("message-"), kind: "ACCEPT", jobId,
      expiresAt: new Date(Date.now() + 600_000)
    };
    let applied = 0;
    const results = await Promise.all(Array.from({ length: 6 }, () => processMessage(api, message, async (client) => {
      applied += 1;
      const reservation = await reserveBudget(client, "user-1", jobId);
      return { outcome: reservation.status === "reserved" ? "ACCEPTED" : "REJECTED", response: { reservation: reservation.status } };
    })));
    expect(applied).toBe(1);
    expect(results.filter((r) => r.status === "applied")).toHaveLength(1);
    expect(results.filter((r) => r.status === "replayed")).toHaveLength(5);
    for (const result of results) expect(result).toMatchObject({ outcome: "ACCEPTED", response: { reservation: "reserved" } });
    // A reused nonce under another digest is refused without touching the money.
    expect(await processMessage(api, { ...message, digest: hex(), messageId: next("message-") }, async () => {
      throw new Error("must not apply");
    })).toMatchObject({ status: "conflict" });
    expect(await ledger(policyId)).toMatchObject({ counter: "3000000", held: "3000000" });
  });

  it("keeps the budget balanced under concurrent reservations, releases, and a revocation", async () => {
    const policyId = await policy("20000000", "3000000");
    const jobs = await Promise.all(Array.from({ length: 12 }, () => accepted(policyId, "2000000")));
    const { api } = restart();
    // Hold some first, so releases can run alongside new reservations.
    for (const jobId of jobs.slice(0, 4)) await reserveBudget(api, "user-1", jobId);
    const results = await Promise.all([
      ...jobs.slice(4).map((jobId) => reserveBudget(api, "user-1", jobId)),
      ...jobs.slice(0, 4).map((jobId) => releaseReservation(api, "user-1", jobId, "CANCELED")),
      sleep(5).then(() => revokePolicy(api, "user-1", policyId))
    ]);
    expect(results.slice(8, 12).every((r) => r !== null && "status" in r && r.status === "released")).toBe(true);
    const row = await ledger(policyId);
    expectBalanced(row);
    // Nothing reserved after the revocation committed.
    const { rows } = await db.owner.query<{ late: number }>(
      `SELECT count(*)::int AS late FROM aetherx.job_events e JOIN aetherx.policies p ON p.id = $1
        WHERE e.type = 'BUDGET_RESERVED' AND e.payload ->> 'policyId' = $1 AND e.created_at > p.revoked_at`, [policyId]);
    expect(rows[0]?.late).toBe(0);
    for (const jobId of jobs.slice(4)) {
      expect(await reserveBudget(api, "user-1", jobId)).not.toEqual({ status: "reserved", amount: "2000000" });
    }
    expectBalanced(await ledger(policyId));
  });

  it("commits only the current lease holder's dispatch after a takeover", async () => {
    const policyId = await policy();
    const jobId = await accepted(policyId);
    const { api } = restart();
    expect(await reserveBudget(api, "user-1", jobId)).toMatchObject({ status: "reserved" });
    await enqueueWork(api, { kind: "dispatch_s212", jobId });
    const options = { owner: "worker-old", kinds: ["dispatch_s212"], durationMs: 30, maxAttempts: 3, retryAfterMs: 0 };
    const outcome = await processWork(api, options, {
      async perform() {
        await sleep(80);
        // Meanwhile another worker takes the expired lease and finishes the dispatch.
        const lease = await claimWork(api, { owner: "worker-new", kinds: ["dispatch_s212"], durationMs: 60_000 });
        expect(lease).toMatchObject({ fence: 2n });
        expect(await recordDispatch(api, { ownerId: "user-1", jobId })).toMatchObject({ status: "created" });
        return "late";
      },
      async commit(client) {
        await recordDispatchTask(client, { ownerId: "user-1", jobId, taskId: "task-from-stale-worker" });
      }
    });
    expect(outcome).toMatchObject({ status: "lease-lost" });
    expect(await getDispatch(api, { ownerId: "user-1", jobId })).toMatchObject({ taskId: null });
  });
});
