/**
 * S2-10: job transitions commit together with their events, events are
 * gapless and append-only, and work items have fenced leases that let only the
 * current holder finish them. Runs as LOGIN members of the real roles against
 * an actual PostgreSQL server. Skipped without AETHERX_TEST_DATABASE_URL (CI
 * always sets it).
 */
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  appendJobEvent, authorizeSigning, claimWork, completeWork, enqueueWork, failWork, listJobEvents, processWork, renewWork,
  transitionJobState
} from "../src/index.js";
import type { WorkLease } from "../src/index.js";
import { ADDRESS, TEST_ADMIN_URL, createTestDatabase, seedValidatedJob } from "./test-database.js";
import type { TestDatabase } from "./test-database.js";

let db: TestDatabase;
let api: pg.Pool;
let worker: pg.Pool;
let provider: pg.Pool;
let counter = 0;
const next = (prefix: string): string => `${prefix}${(counter += 1)}`;

/** A job in `state`, inserted by the schema owner. */
async function newJob(state = "REQUESTED"): Promise<string> {
  const jobId = next("job-w");
  await db.owner.query(`INSERT INTO aetherx.jobs (id, owner_id, policy_id, policy_revision, state, request)
    VALUES ($1, 'user-1', 'policy-work', 1, $2, '{}')`, [jobId, state]);
  return jobId;
}

async function events(jobId: string) {
  const { rows } = await db.owner.query<{ seq: number; type: string; payload: Record<string, unknown> }>(
    "SELECT seq, type, payload FROM aetherx.job_events WHERE job_id = $1 ORDER BY seq", [jobId]);
  return rows;
}

async function item(id: string) {
  const { rows } = await db.owner.query<{ state: string; fence: string; attempts: number; lease_owner: string | null; due: boolean }>(
    "SELECT state, fence::text, attempts, lease_owner, not_before <= clock_timestamp() AS due FROM aetherx.work_items WHERE id = $1", [id]);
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

const claim = (kind: string, owner = "worker-a", durationMs = 60_000) => claimWork(worker, { owner, kinds: [kind], durationMs });
async function claimed(kind: string, owner = "worker-a", durationMs = 60_000): Promise<WorkLease> {
  const lease = await claim(kind, owner, durationMs);
  if (!lease) throw new Error("nothing claimed");
  return lease;
}

describe.skipIf(!TEST_ADMIN_URL)("S2-10 job events (actual database)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    api = db.pool("api");
    worker = db.pool("worker");
    provider = db.pool("provider");
    await db.owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ('user-1', 'Demo')");
    await db.owner.query(`INSERT INTO aetherx.policies (id, owner_id, mint, allowed_provider_ids, allowed_service_ids, per_job_cap,
        total_budget, fee_allowance_lamports, valid_from, valid_until)
      VALUES ('policy-work', 'user-1', $1, '{provider-a}', '{product-content}', 10, 10, 0, now(), now() + interval '1 day')`, [ADDRESS[0]]);
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("records the creation and every state change with the new revision", async () => {
    const jobId = await newJob();
    expect(await transitionJobState(api, { jobId, from: "REQUESTED", to: "QUOTING" })).toBe(2);
    expect(await transitionJobState(api, { jobId, from: "QUOTING", to: "NEEDS_APPROVAL", expectedRevision: 2 })).toBe(3);
    expect(await events(jobId)).toEqual([
      { seq: 1, type: "JOB_CREATED", payload: { state: "REQUESTED", revision: 1 } },
      { seq: 2, type: "STATE_CHANGED", payload: { from: "REQUESTED", to: "QUOTING", revision: 2 } },
      { seq: 3, type: "STATE_CHANGED", payload: { from: "QUOTING", to: "NEEDS_APPROVAL", revision: 3 } }
    ]);
    // A change that leaves the state alone adds no event.
    await db.owner.query("UPDATE aetherx.jobs SET updated_at = now() WHERE id = $1", [jobId]);
    await db.owner.query("UPDATE aetherx.jobs SET state = state WHERE id = $1", [jobId]);
    expect(await events(jobId)).toHaveLength(3);
  });

  it("refuses transitions the domain forbids, and stale ones, without writing", async () => {
    const jobId = await newJob();
    await expect(transitionJobState(api, { jobId, from: "REQUESTED", to: "WORKING" })).rejects.toThrow(/Invalid job transition/);
    await expect(transitionJobState(api, { jobId, from: "REQUESTED", to: "QUOTING", evidence: {} })).resolves.toBe(2);
    await expect(transitionJobState(api, { jobId, from: "QUOTING", to: "OFFER_ACCEPTED" })).rejects.toThrow(/acceptance/);
    // Another writer moved it first: the caller's `from` or revision is stale.
    expect(await transitionJobState(api, { jobId, from: "REQUESTED", to: "QUOTING" })).toBeNull();
    expect(await transitionJobState(api, { jobId, from: "QUOTING", to: "NEEDS_APPROVAL", expectedRevision: 1 })).toBeNull();
    const { rows } = await db.owner.query("SELECT state, revision FROM aetherx.jobs WHERE id = $1", [jobId]);
    expect(rows[0]).toEqual({ state: "QUOTING", revision: 2 });
    expect(await events(jobId)).toHaveLength(2);
    await expect(transitionJobState(api, { jobId: "bad id", from: "QUOTING", to: "NEEDS_APPROVAL" })).rejects.toThrow(TypeError);
  });

  it("rolls the event back with the state change", async () => {
    const jobId = await newJob();
    const client = await api.connect();
    try {
      await client.query("BEGIN");
      expect(await transitionJobState(client, { jobId, from: "REQUESTED", to: "QUOTING" })).toBe(2);
      await appendJobEvent(client, jobId, "QUOTE_REQUESTED", { providers: 2 });
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(await events(jobId)).toEqual([{ seq: 1, type: "JOB_CREATED", payload: { state: "REQUESTED", revision: 1 } }]);
  });

  it("records changes made inside the S2-09 function and by the payment worker", async () => {
    const jobId = next("job-w");
    const payment = { network: "devnet", mint: ADDRESS[0], recipientOwner: ADDRESS[1], recipientTokenAccount: ADDRESS[2],
      amount: "2500000", paymentExpiry: new Date(Date.now() + 86_400_000).toISOString() };
    const bytes = Buffer.from(JSON.stringify({ jobId, buyerId: "buyer-1", providerId: "provider-a", serviceId: "product-content", payment }));
    await seedValidatedJob(db.owner, { jobId, agreementBytes: bytes, agreementHash: createHash("sha256").update(bytes).digest("hex"),
      amount: "2500000", mint: ADDRESS[0], recipientOwner: ADDRESS[1], recipientTokenAccount: ADDRESS[2] });
    expect(await authorizeSigning(api, "user-1", jobId)).toMatchObject({ status: "authorized" });
    // The worker may change state and append, but cannot read events back.
    expect(await transitionJobState(worker, { jobId, from: "PAYMENT_PENDING", to: "PAYMENT_UNKNOWN" })).toBe(3);
    await appendJobEvent(worker, jobId, "PAYMENT_STATUS", { status: "unknown" });
    expect(await code(listJobEvents(worker, "user-1", jobId))).toBe("42501");
    expect((await events(jobId)).map((e) => [e.seq, e.type, e.payload["to"]])).toEqual([
      [1, "JOB_CREATED", undefined], [2, "STATE_CHANGED", "PAYMENT_PENDING"], [3, "STATE_CHANGED", "PAYMENT_UNKNOWN"],
      [4, "PAYMENT_STATUS", undefined]
    ]);
  });

  it("numbers concurrent events without gaps and replaces a caller's number", async () => {
    const jobId = await newJob();
    await Promise.all(Array.from({ length: 24 }, (_, n) => appendJobEvent(n % 2 ? api : worker, jobId, "PROGRESS", { n })));
    await db.owner.query("INSERT INTO aetherx.job_events (job_id, seq, type) VALUES ($1, 99, 'PROGRESS')", [jobId]);
    expect((await events(jobId)).map((e) => e.seq)).toEqual(Array.from({ length: 26 }, (_, n) => n + 1));
  });

  it("keeps events append-only, even for the schema owner", async () => {
    const jobId = await newJob();
    expect(await code(db.owner.query("UPDATE aetherx.job_events SET type = 'X' WHERE job_id = $1", [jobId]))).toBe("23514");
    expect(await code(db.owner.query("DELETE FROM aetherx.job_events WHERE job_id = $1", [jobId]))).toBe("23514");
    expect(await code(api.query("UPDATE aetherx.job_events SET type = 'X' WHERE job_id = $1", [jobId]))).toBe("42501");
    expect(await code(provider.query("INSERT INTO aetherx.job_events (job_id, seq, type) VALUES ($1, 1, 'X')", [jobId]))).toBe("42501");
    expect(await events(jobId)).toHaveLength(1);
  });

  it("accepts only small, redacted object payloads", async () => {
    const jobId = await newJob();
    for (const payload of [{ privateKey: "x" }, { data: { api_key: "x" } }, { list: [{ Authorization: "Bearer x" }] },
      { "wire-transaction": "AQ" }, { prompt: "x" }, { brief: "x" }, { credentials: [] }]) {
      await expect(appendJobEvent(api, jobId, "PROGRESS", payload), JSON.stringify(payload)).rejects.toThrow(/must not contain/);
    }
    await expect(appendJobEvent(api, jobId, "PROGRESS", { text: "x".repeat(4000) })).rejects.toThrow(/too large/);
    await expect(appendJobEvent(api, jobId, "PROGRESS", [] as unknown as Record<string, unknown>)).rejects.toThrow(/object/);
    await expect(appendJobEvent(api, jobId, "lowercase")).rejects.toThrow(/event type/);
    // The database enforces the shape and size even without this module.
    expect(await code(db.owner.query("INSERT INTO aetherx.job_events (job_id, seq, type, payload) VALUES ($1, 1, 'X', '[]')", [jobId]))).toBe("23514");
    expect(await code(db.owner.query("INSERT INTO aetherx.job_events (job_id, seq, type, payload) VALUES ($1, 1, 'X', $2)",
      [jobId, JSON.stringify({ text: "x".repeat(4000) })]))).toBe("23514");
    await appendJobEvent(api, jobId, "PROGRESS", { secretary: "ok", keys: 3, nested: { tokens: 12 } });
    expect(await events(jobId)).toHaveLength(2);
  });

  it("replays events after a cursor", async () => {
    const jobId = await newJob();
    for (let n = 0; n < 4; n += 1) await appendJobEvent(api, jobId, "PROGRESS", { n });
    expect((await listJobEvents(api, "user-1", jobId)).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    const page = await listJobEvents(api, "user-1", jobId, 2, 2);
    expect(page.map((e) => [e.seq, e.payload])).toEqual([[3, { n: 1 }], [4, { n: 2 }]]);
    expect(page[0]?.createdAt).toBeInstanceOf(Date);
    expect(await listJobEvents(api, "user-1", jobId, 5)).toEqual([]);
    await expect(listJobEvents(api, "user-1", jobId, -1)).rejects.toThrow(RangeError);
    await expect(listJobEvents(api, "user-1", jobId, 0, 0)).rejects.toThrow(RangeError);
    await expect(listJobEvents(api, "user-1", jobId, 0, 1001)).rejects.toThrow(RangeError);
  });
});

describe.skipIf(!TEST_ADMIN_URL)("S2-10 fenced work items (actual database)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    api = db.pool("api");
    worker = db.pool("worker");
    provider = db.pool("provider");
    await db.owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ('user-1', 'Demo')");
    await db.owner.query(`INSERT INTO aetherx.policies (id, owner_id, mint, allowed_provider_ids, allowed_service_ids, per_job_cap,
        total_budget, fee_allowance_lamports, valid_from, valid_until)
      VALUES ('policy-work', 'user-1', $1, '{provider-a}', '{product-content}', 10, 10, 0, now(), now() + interval '1 day')`, [ADDRESS[0]]);
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("leases a due item with the next fence, once", async () => {
    const jobId = await newJob();
    const id = await enqueueWork(api, { kind: "w_basic", jobId });
    await enqueueWork(api, { kind: "w_basic", notBefore: new Date(Date.now() + 3_600_000) });
    await enqueueWork(api, { kind: "w_other" });
    const lease = await claimed("w_basic");
    expect(lease).toMatchObject({ id, kind: "w_basic", jobId, owner: "worker-a", fence: 1n, attempts: 1 });
    expect(lease.expiresAt.getTime()).toBeGreaterThan(Date.now() + 50_000);
    expect(Object.isFrozen(lease)).toBe(true);
    expect(await claim("w_basic", "worker-b")).toBeNull();
    expect(await completeWork(worker, lease)).toBe(true);
    expect(await item(id)).toMatchObject({ state: "DONE", fence: "1", attempts: 1, lease_owner: null });
    expect(await completeWork(worker, lease)).toBe(false);
    expect(await claim("w_basic")).toBeNull();
  });

  it("gives each concurrent claimer a different item", async () => {
    for (let n = 0; n < 5; n += 1) await enqueueWork(api, { kind: "w_race" });
    const leases = await Promise.all(Array.from({ length: 10 }, (_, n) => claim("w_race", `worker-${n}`)));
    const won = leases.filter((lease): lease is WorkLease => lease !== null);
    expect(won).toHaveLength(5);
    expect(new Set(won.map((lease) => lease.id)).size).toBe(5);
  });

  it("skips an item another transaction holds instead of waiting for it", async () => {
    const held = await enqueueWork(api, { kind: "w_skip" });
    const free = await enqueueWork(api, { kind: "w_skip" });
    await db.owner.query("BEGIN");
    try {
      await db.owner.query("SELECT 1 FROM aetherx.work_items WHERE id = $1 FOR UPDATE", [held]);
      const lease = await Promise.race([claim("w_skip"), sleep(2_000).then(() => "blocked" as const)]);
      expect(lease).toMatchObject({ id: free });
    } finally {
      await db.owner.query("COMMIT");
    }
  });

  it("lets another worker take over an expired lease and fences out the old holder", async () => {
    const id = await enqueueWork(api, { kind: "w_expire" });
    const stale = await claimed("w_expire", "worker-a", 30);
    expect(await claim("w_expire", "worker-b")).toBeNull();
    await sleep(80);
    expect(await renewWork(worker, stale, 60_000)).toBeNull();
    const current = await claimed("w_expire", "worker-b");
    expect(current).toMatchObject({ id, fence: 2n, attempts: 2, owner: "worker-b" });
    expect(await completeWork(worker, stale)).toBe(false);
    expect(await failWork(worker, stale, 0)).toBe(false);
    // Even the same owner is fenced out by the newer lease's fence.
    expect(await completeWork(worker, { ...current, fence: 1n })).toBe(false);
    expect(await completeWork(worker, { ...current, owner: "worker-a" })).toBe(false);
    expect(await item(id)).toMatchObject({ state: "LEASED", lease_owner: "worker-b", fence: "2" });
    expect(await completeWork(worker, current)).toBe(true);
  });

  it("renews a current lease without a new fence", async () => {
    await enqueueWork(api, { kind: "w_renew" });
    const lease = await claimed("w_renew", "worker-a", 1_000);
    const renewed = await renewWork(worker, lease, 120_000);
    expect(renewed).toMatchObject({ id: lease.id, fence: 1n, attempts: 1 });
    expect(renewed?.expiresAt.getTime()).toBeGreaterThan(lease.expiresAt.getTime() + 100_000);
    expect(await completeWork(worker, lease)).toBe(true);
  });

  it("puts a failed item back after a delay, or fails it for good", async () => {
    const id = await enqueueWork(api, { kind: "w_fail" });
    expect(await failWork(worker, await claimed("w_fail"), 3_600_000)).toBe(true);
    expect(await item(id)).toMatchObject({ state: "PENDING", lease_owner: null, due: false });
    expect(await claim("w_fail")).toBeNull();
    await db.owner.query("UPDATE aetherx.work_items SET not_before = now() WHERE id = $1", [id]);
    const again = await claimed("w_fail");
    expect(again).toMatchObject({ fence: 2n, attempts: 2 });
    expect(await failWork(worker, again, 0)).toBe(true);
    const last = await claimed("w_fail");
    expect(await failWork(worker, last)).toBe(true);
    expect(await item(id)).toMatchObject({ state: "FAILED", fence: "3", attempts: 3, lease_owner: null });
    expect(await claim("w_fail")).toBeNull();
    expect(await completeWork(worker, last)).toBe(false);
    await expect(failWork(worker, last, -1)).rejects.toThrow(RangeError);
    await expect(failWork(worker, last, 86_400_001)).rejects.toThrow(RangeError);
  });

  it("refuses unfenced lease changes in the database itself", async () => {
    const id = await enqueueWork(api, { kind: "w_guard" });
    const set = (sql: string) => code(db.owner.query(`UPDATE aetherx.work_items SET ${sql} WHERE id = $1`, [id]));
    expect(await code(db.owner.query("INSERT INTO aetherx.work_items (kind, state, lease_owner, lease_expires_at) VALUES ('w_guard', 'LEASED', 'x', now())")))
      .toBe("23514");
    expect(await code(db.owner.query("INSERT INTO aetherx.work_items (kind, state, fence) VALUES ('w_guard', 'PENDING', 5)"))).toBe("23514");
    expect(await set("state = 'LEASED', lease_owner = 'x', lease_expires_at = now() + interval '1 minute'")).toBe("23514");
    expect(await set("state = 'LEASED', lease_owner = 'x', lease_expires_at = now() + interval '1 minute', fence = 2")).toBe("23514");
    expect(await set("fence = 1")).toBe("23514");
    expect(await set("kind = 'w_other'")).toBe("23514");
    const lease = await claimed("w_guard");
    expect(await set("lease_owner = 'intruder'")).toBe("23514");
    expect(await set("fence = 0")).toBe("23514");
    expect(await set("fence = 3")).toBe("23514");
    expect(await set("attempts = 0")).toBe("23514");
    expect(await completeWork(worker, lease)).toBe(true);
    expect(await set("state = 'PENDING'")).toBe("23514");
    expect(await set("state = 'LEASED', lease_owner = 'x', lease_expires_at = now() + interval '1 minute', fence = 2")).toBe("23514");
    expect(await set("updated_at = now()")).toBe("none");
  });

  it("keeps work items to their roles and checks inputs", async () => {
    await enqueueWork(api, { kind: "w_roles" });
    expect(await code(claimWork(provider, { owner: "p", kinds: ["w_roles"], durationMs: 1_000 }))).toBe("42501");
    expect(await code(enqueueWork(worker, { kind: "w_roles" }))).toBe("42501");
    expect(await code(enqueueWork(provider, { kind: "w_roles" }))).toBe("42501");
    await expect(enqueueWork(api, { kind: "Bad-Kind" })).rejects.toThrow(TypeError);
    await expect(enqueueWork(api, { kind: "w_roles", jobId: "bad id" })).rejects.toThrow(TypeError);
    await expect(claimWork(worker, { owner: "bad owner", kinds: ["w_roles"], durationMs: 1_000 })).rejects.toThrow(TypeError);
    await expect(claimWork(worker, { owner: "w", kinds: [], durationMs: 1_000 })).rejects.toThrow(TypeError);
    await expect(claimWork(worker, { owner: "w", kinds: ["W"], durationMs: 1_000 })).rejects.toThrow(TypeError);
    await expect(claimWork(worker, { owner: "w", kinds: ["w_roles"], durationMs: 0 })).rejects.toThrow(RangeError);
    await expect(claimWork(worker, { owner: "w", kinds: ["w_roles"], durationMs: 600_001 })).rejects.toThrow(RangeError);
    await expect(claimWork(worker, { owner: "w", kinds: ["w_roles"], durationMs: 1.5 })).rejects.toThrow(RangeError);
    const lease = await claimed("w_roles");
    await expect(renewWork(worker, lease, 0)).rejects.toThrow(RangeError);
  });
});

describe.skipIf(!TEST_ADMIN_URL)("S2-10 processWork (actual database)", () => {
  let workerLogin = "";
  const options = (kind: string, extra: Partial<{ durationMs: number; maxAttempts: number; retryAfterMs: number }> = {}) => ({
    owner: "worker-a", kinds: [kind], durationMs: 60_000, maxAttempts: 3, retryAfterMs: 0, ...extra
  });

  /** Sessions of the worker login inside a transaction right now. */
  async function workerTransactions(): Promise<number> {
    const { rows } = await db.owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = $1 AND datname = current_database()
          AND (state LIKE 'idle in transaction%' OR backend_xid IS NOT NULL)`, [workerLogin]);
    return rows[0]?.n ?? -1;
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    api = db.pool("api");
    worker = db.pool("worker");
    await db.owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ('user-1', 'Demo')");
    await db.owner.query(`INSERT INTO aetherx.policies (id, owner_id, mint, allowed_provider_ids, allowed_service_ids, per_job_cap,
        total_budget, fee_allowance_lamports, valid_from, valid_until)
      VALUES ('policy-work', 'user-1', $1, '{provider-a}', '{product-content}', 10, 10, 0, now(), now() + interval '1 day')`, [ADDRESS[0]]);
    const { rows } = await worker.query<{ user: string }>("SELECT current_user AS user");
    workerLogin = rows[0]?.user ?? "";
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("is idle when nothing is due", async () => {
    expect(await processWork(worker, options("p_none"), { perform: async () => 1, commit: async () => undefined })).toEqual({ status: "idle" });
  });

  it("performs with no connection or transaction held, then commits the result with the completion", async () => {
    const jobId = await newJob();
    const id = await enqueueWork(api, { kind: "p_done", jobId });
    const seen: { idle: number; total: number; transactions: number }[] = [];
    const outcome = await processWork(worker, options("p_done"), {
      async perform(lease) {
        seen.push({ idle: worker.idleCount, total: worker.totalCount, transactions: await workerTransactions() });
        return { status: "ok", fence: lease.fence.toString() };
      },
      async commit(client, lease, result) {
        expect(await workerTransactions()).toBe(1);
        await appendJobEvent(client, lease.jobId ?? "", "WORK_DONE", result);
      }
    });
    expect(outcome).toMatchObject({ status: "done", lease: { id, fence: 1n } });
    expect(seen).toEqual([{ idle: seen[0]?.total, total: seen[0]?.total, transactions: 0 }]);
    expect(await item(id)).toMatchObject({ state: "DONE" });
    expect((await events(jobId)).at(-1)).toMatchObject({ type: "WORK_DONE", payload: { status: "ok", fence: "1" } });
  });

  it("discards the result of a worker whose lease was taken over", async () => {
    const id = await enqueueWork(api, { kind: "p_lost" });
    let committed = false;
    const outcome = await processWork(worker, options("p_lost", { durationMs: 30 }), {
      async perform() {
        await sleep(80);
        await claimed("p_lost", "worker-b");
        return "late";
      },
      async commit() {
        committed = true;
      }
    });
    expect(outcome).toMatchObject({ status: "lease-lost", lease: { id, fence: 1n } });
    expect(committed).toBe(false);
    expect(await item(id)).toMatchObject({ state: "LEASED", lease_owner: "worker-b", fence: "2" });
  });

  it("retries a failed external call until the attempts run out", async () => {
    const id = await enqueueWork(api, { kind: "p_retry" });
    let calls = 0;
    const handler = {
      async perform(): Promise<never> {
        calls += 1;
        throw new Error(`provider timeout ${"x".repeat(300)}`);
      },
      commit: async () => undefined
    };
    const first = await processWork(worker, options("p_retry", { maxAttempts: 2 }), handler);
    expect(first).toMatchObject({ status: "failed", retrying: true });
    expect(first.status === "failed" && first.error.length).toBe(200);
    expect(await item(id)).toMatchObject({ state: "PENDING", attempts: 1 });
    expect(await processWork(worker, options("p_retry", { maxAttempts: 2 }), handler)).toMatchObject({ status: "failed", retrying: false });
    expect(await item(id)).toMatchObject({ state: "FAILED", attempts: 2 });
    expect(calls).toBe(2);
  });

  it("does not perform an item that already used its attempts", async () => {
    const id = await enqueueWork(api, { kind: "p_exhausted" });
    await claimed("p_exhausted", "crashed", 1);
    await sleep(20);
    await claimed("p_exhausted", "crashed", 1);
    await sleep(20);
    let calls = 0;
    const outcome = await processWork(worker, options("p_exhausted", { maxAttempts: 2 }), {
      perform: async () => (calls += 1), commit: async () => undefined
    });
    expect(outcome).toMatchObject({ status: "failed", retrying: false, error: "attempts exhausted", lease: { attempts: 3 } });
    expect(calls).toBe(0);
    expect(await item(id)).toMatchObject({ state: "FAILED" });
  });

  it("rolls back a commit that fails and retries the item", async () => {
    const jobId = await newJob();
    const id = await enqueueWork(api, { kind: "p_commit", jobId });
    const outcome = await processWork(worker, options("p_commit", { retryAfterMs: 3_600_000 }), {
      perform: async () => "ok",
      async commit(client, lease) {
        await appendJobEvent(client, lease.jobId ?? "", "WORK_DONE", {});
        throw new Error("write failed");
      }
    });
    expect(outcome).toMatchObject({ status: "failed", retrying: true, error: "write failed" });
    expect(await item(id)).toMatchObject({ state: "PENDING", due: false });
    expect(await events(jobId)).toHaveLength(1);
    expect(worker.idleCount).toBe(worker.totalCount);
    await expect(processWork(worker, options("p_commit", { maxAttempts: 0 }), { perform: async () => 1, commit: async () => undefined }))
      .rejects.toThrow(RangeError);
  });
});
