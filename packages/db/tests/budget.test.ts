/**
 * S2-08: concurrent reservations cannot spend the same remaining budget, and
 * paid work starts only with a held reservation. Runs as LOGIN members of the
 * real roles against an actual PostgreSQL server. Skipped without
 * AETHERX_TEST_DATABASE_URL (CI always sets it).
 */
import { createHash } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recordDispatch, releaseReservation, reserveBudget, revokePolicy } from "../src/index.js";
import { ADDRESS, TEST_ADMIN_URL, createTestDatabase } from "./test-database.js";
import type { TestDatabase } from "./test-database.js";

let db: TestDatabase;
let api: pg.Pool;
let worker: pg.Pool;
let provider: pg.Pool;
let counter = 0;
const next = (prefix: string): string => `${prefix}${(counter += 1)}`;

interface PolicyOptions { total?: string; cap?: string; providers?: string; window?: string }

/** A policy of user-1 (inserted by the schema owner). */
async function policy(options: PolicyOptions = {}): Promise<string> {
  const id = next("policy-b");
  await db.owner.query(`INSERT INTO aetherx.policies (id, owner_id, mint, allowed_provider_ids, allowed_service_ids, per_job_cap,
      total_budget, fee_allowance_lamports, valid_from, valid_until)
    VALUES ($1, 'user-1', $2, $3, '{product-content}', $4, $5, 50000000, ${options.window ?? "now() - interval '1 hour', now() + interval '1 day'"})`,
  [id, ADDRESS[0], options.providers ?? "{provider-a}", options.cap ?? "4000000", options.total ?? "10000000"]);
  return id;
}

interface JobOptions { amount?: string; state?: string; serviceId?: string; mint?: string; providerId?: string }

/** A job of user-1 whose agreement was accepted under `policyId` (inserted by the schema owner). */
async function accepted(policyId: string, options: JobOptions = {}): Promise<string> {
  const jobId = next("job-b");
  const amount = options.amount ?? "3000000";
  const providerId = options.providerId ?? "provider-a";
  const bytes = Buffer.from(JSON.stringify({
    jobId, providerId, serviceId: options.serviceId ?? "product-content",
    payment: { network: "devnet", mint: options.mint ?? ADDRESS[0], amount }
  }));
  await db.owner.query(`INSERT INTO aetherx.jobs (id, owner_id, policy_id, policy_revision, state, request, provider_id, agreement_bytes, agreement_hash, amount)
    SELECT $1, 'user-1', p.id, p.revision, $2, '{}', $3, $4, $5, $6 FROM aetherx.policies p WHERE p.id = $7`,
  [jobId, options.state ?? "OFFER_ACCEPTED", providerId, bytes, createHash("sha256").update(bytes).digest("hex"), amount, policyId]);
  return jobId;
}

async function budget(policyId: string) {
  const { rows } = await db.owner.query<{ reserved: string; spent: string; total: string }>(
    "SELECT reserved_amount::text AS reserved, spent_amount::text AS spent, total_budget::text AS total FROM aetherx.policies WHERE id = $1", [policyId]);
  return rows[0];
}

async function job(jobId: string) {
  const { rows } = await db.owner.query<{ state: string; revision: number; reservation: string | null }>(
    `SELECT j.state, j.revision, (SELECT r.state FROM aetherx.budget_reservations r WHERE r.job_id = j.id) AS reservation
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

async function someoneWaitsForALock(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const { rows } = await db.owner.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
    if ((rows[0]?.n ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("no session waited for a lock");
}

describe.skipIf(!TEST_ADMIN_URL)("S2-08 atomic budget reservation (actual database)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    api = db.pool("api");
    worker = db.pool("worker");
    provider = db.pool("provider");
    await db.owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ('user-1', 'Demo'), ('user-2', 'Other')");
    for (const id of ["provider-a", "provider-b"]) {
      await db.owner.query(`INSERT INTO aetherx.agents (provider_id, endpoint, public_key_pem, mint, recipient_owner, recipient_token_account)
        VALUES ($1, 'https://provider.example/a2a', 'pem', $2, $3, $4)`, [id, ADDRESS[0], ADDRESS[1], ADDRESS[2]]);
    }
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("reserves the accepted amount once and starts the paid work", async () => {
    const policyId = await policy();
    const jobId = await accepted(policyId);
    expect(await reserveBudget(api, "user-1", jobId)).toEqual({ status: "reserved", amount: "3000000" });
    expect(await job(jobId)).toEqual({ state: "WORKING", revision: 2, reservation: "RESERVED" });
    expect(await budget(policyId)).toEqual({ reserved: "3000000", spent: "0", total: "10000000" });
    const { rows } = await db.owner.query("SELECT type, payload FROM aetherx.job_events WHERE job_id = $1 ORDER BY seq", [jobId]);
    expect(rows.slice(-2)).toEqual([
      { type: "STATE_CHANGED", payload: { from: "OFFER_ACCEPTED", to: "WORKING", revision: 2 } },
      { type: "BUDGET_RESERVED", payload: { amount: "3000000", policyId } }
    ]);
    expect(await reserveBudget(api, "user-1", jobId)).toEqual({ status: "already-reserved", amount: "3000000" });
    expect(await budget(policyId)).toMatchObject({ reserved: "3000000" });
    // The paid work may now be dispatched (S2-07).
    expect(await recordDispatch(api, { ownerId: "user-1", jobId })).toMatchObject({ status: "created" });
  });

  it("reserves a job exactly once under concurrent calls", async () => {
    const policyId = await policy();
    const jobId = await accepted(policyId);
    const results = await Promise.all(Array.from({ length: 6 }, () => reserveBudget(api, "user-1", jobId)));
    expect(results.filter((r) => r.status === "reserved")).toHaveLength(1);
    expect(results.filter((r) => r.status === "already-reserved")).toHaveLength(5);
    expect(await budget(policyId)).toMatchObject({ reserved: "3000000" });

    // The second call waits on the job lock and then sees the committed reservation.
    const other = await accepted(policyId);
    const client = await api.connect();
    try {
      await client.query("BEGIN");
      expect(await reserveBudget(client, "user-1", other)).toMatchObject({ status: "reserved" });
      const waiting = reserveBudget(api, "user-1", other);
      await someoneWaitsForALock();
      await client.query("COMMIT");
      expect(await waiting).toEqual({ status: "already-reserved", amount: "3000000" });
    } finally {
      client.release();
    }
  });

  it("never lets concurrent reservations exceed the budget", async () => {
    const policyId = await policy({ total: "10000000", cap: "4000000" });
    const jobs = await Promise.all(Array.from({ length: 6 }, () => accepted(policyId, { amount: "3000000" })));
    const results = await Promise.all(jobs.map((jobId) => reserveBudget(api, "user-1", jobId)));
    expect(results.filter((r) => r.status === "reserved")).toHaveLength(3);
    expect(results.filter((r) => r.status === "refused" && r.reason === "insufficient-budget")).toHaveLength(3);
    expect(await budget(policyId)).toMatchObject({ reserved: "9000000" });
    // Releasing one frees exactly its amount for the next.
    const won = jobs[results.findIndex((r) => r.status === "reserved")] ?? "";
    const lost = jobs[results.findIndex((r) => r.status === "refused")] ?? "";
    expect(await releaseReservation(api, "user-1", won, "CANCELED")).toMatchObject({ status: "released" });
    expect(await reserveBudget(api, "user-1", lost)).toEqual({ status: "reserved", amount: "3000000" });
    expect(await budget(policyId)).toMatchObject({ reserved: "9000000" });
  });

  it("counts what was already spent", async () => {
    const policyId = await policy({ total: "10000000" });
    await db.owner.query("UPDATE aetherx.policies SET spent_amount = 7000001 WHERE id = $1", [policyId]);
    expect(await reserveBudget(api, "user-1", await accepted(policyId))).toEqual({ status: "refused", reason: "insufficient-budget" });
    await db.owner.query("UPDATE aetherx.policies SET spent_amount = 7000000 WHERE id = $1", [policyId]);
    expect(await reserveBudget(api, "user-1", await accepted(policyId))).toMatchObject({ status: "reserved" });
    expect(await budget(policyId)).toEqual({ reserved: "3000000", spent: "7000000", total: "10000000" });
  });

  it("refuses everything else without writing", async () => {
    const refused = async (jobId: string, reason: string, ownerId = "user-1") => {
      expect(await reserveBudget(api, ownerId, jobId), reason).toEqual({ status: "refused", reason });
      expect((await job(jobId))?.reservation ?? null, reason).toBeNull();
    };
    const policyId = await policy({ providers: "{provider-a,provider-b}" });
    expect(await reserveBudget(api, "user-1", "job-none")).toEqual({ status: "refused", reason: "job-missing" });
    await refused(await accepted(policyId), "job-missing", "user-2");
    await refused(await accepted(policyId, { state: "QUOTING" }), "job-not-accepted");
    await refused(await accepted(policyId, { amount: "4000001" }), "over-cap");
    await refused(await accepted(policyId, { serviceId: "other-service" }), "not-allowed");
    await refused(await accepted(policyId, { mint: ADDRESS[3] }), "not-allowed");
    const narrow = await policy();
    await refused(await accepted(narrow, { providerId: "provider-b" }), "not-allowed");

    const changed = await policy();
    const changedJob = await accepted(changed);
    await db.owner.query("UPDATE aetherx.policies SET total_budget = total_budget + 1 WHERE id = $1", [changed]);
    await refused(changedJob, "policy-changed");

    const revoked = await policy();
    const revokedJob = await accepted(revoked);
    await revokePolicy(api, "user-1", revoked);
    await refused(revokedJob, "policy-revoked");

    const expired = await policy({ window: "now() - interval '2 days', now() - interval '1 day'" });
    await refused(await accepted(expired), "policy-not-valid");
    expect(await budget(policyId)).toMatchObject({ reserved: "0" });

    await expect(reserveBudget(api, "bad owner", "job-1")).rejects.toThrow(TypeError);
    await expect(reserveBudget(api, "user-1", "bad id")).rejects.toThrow(TypeError);
  });

  it("serializes with revocation on the policy row", async () => {
    const first = await policy();
    const firstJob = await accepted(first);
    const client = await api.connect();
    try {
      // A revocation that commits first blocks the waiting reservation.
      await client.query("BEGIN");
      await revokePolicy(client, "user-1", first);
      const reservation = reserveBudget(api, "user-1", firstJob);
      await someoneWaitsForALock();
      await client.query("COMMIT");
      expect(await reservation).toEqual({ status: "refused", reason: "policy-revoked" });

      // A reservation that commits first stands; the revocation stops later ones.
      const second = await policy();
      const [held, later] = [await accepted(second), await accepted(second)];
      await client.query("BEGIN");
      expect(await reserveBudget(client, "user-1", held)).toMatchObject({ status: "reserved" });
      const revocation = revokePolicy(api, "user-1", second);
      await someoneWaitsForALock();
      await client.query("COMMIT");
      expect(await revocation).toMatchObject({ alreadyRevoked: false });
      expect(await job(held)).toMatchObject({ state: "WORKING", reservation: "RESERVED" });
      expect(await reserveBudget(api, "user-1", later)).toEqual({ status: "refused", reason: "policy-revoked" });
    } finally {
      client.release();
    }
  });

  it("starts paid work only with a held reservation, for every role", async () => {
    const policyId = await policy();
    const jobId = await accepted(policyId);
    expect(await code(db.owner.query("UPDATE aetherx.jobs SET state = 'WORKING' WHERE id = $1", [jobId]))).toBe("AXB01");
    expect(await code(api.query("UPDATE aetherx.jobs SET state = 'WORKING' WHERE id = $1", [jobId]))).toBe("AXB01");
    const bare = next("job-b");
    await db.owner.query(`INSERT INTO aetherx.jobs (id, owner_id, policy_id, policy_revision, state, request)
      VALUES ($1, 'user-1', $2, 1, 'QUOTING', '{}')`, [bare, policyId]);
    expect(await code(db.owner.query("UPDATE aetherx.jobs SET state = 'OFFER_ACCEPTED' WHERE id = $1", [bare]))).toBe("AXB01");
    // A reservation of another amount does not count.
    await db.owner.query("INSERT INTO aetherx.budget_reservations (job_id, policy_id, amount, state) VALUES ($1, $2, 1, 'RESERVED')", [jobId, policyId]);
    expect(await code(db.owner.query("UPDATE aetherx.jobs SET state = 'WORKING' WHERE id = $1", [jobId]))).toBe("AXB01");
  });

  it("moves budgets only through the reservation and release functions", async () => {
    const policyId = await policy();
    const jobId = await accepted(policyId);
    expect(await code(api.query("INSERT INTO aetherx.budget_reservations (job_id, policy_id, amount, state) VALUES ($1, $2, 3000000, 'RESERVED')",
      [jobId, policyId]))).toBe("42501");
    expect(await code(api.query("UPDATE aetherx.budget_reservations SET updated_at = now() WHERE job_id = $1", [jobId]))).toBe("42501");
    for (const column of ["reserved_amount", "spent_amount", "fee_spent_lamports"]) {
      expect(await code(api.query(`UPDATE aetherx.policies SET ${column} = 0 WHERE id = $1`, [policyId])), column).toBe("42501");
    }
    expect(await code(worker.query("SELECT * FROM aetherx.reserve_budget('user-1', $1)", [jobId]))).toBe("42501");
    expect(await code(provider.query("SELECT * FROM aetherx.reserve_budget('user-1', $1)", [jobId]))).toBe("42501");
    // The policy terms stay editable by the API (S2-04).
    expect(await code(api.query("UPDATE aetherx.policies SET per_job_cap = per_job_cap WHERE id = $1", [policyId]))).toBe("none");
  });
});
