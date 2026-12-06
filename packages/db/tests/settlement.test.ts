/**
 * S3-05 settlement persistence against an actual PostgreSQL server, run as a
 * LOGIN member of `aetherx_payment_worker` so the role's grants are part of
 * the test. Skipped without AETHERX_TEST_DATABASE_URL (CI always sets it).
 */
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  SettlementPersistenceError, claimSettlementLease, listAttempts, loadBroadcastableAttempt, persistSignedAttempt,
  recordBroadcastResult, releaseSettlementLease, renewSettlementLease, reserveBroadcast
} from "../src/index.js";
import type { SettlementLease, SignedAttemptInput } from "../src/index.js";
import {
  ADDRESS, FAILED_WITH_EVIDENCE, TEST_ADMIN_URL, createTestDatabase, fakeSignature, seedSettlement, withoutReleaseGuards, withTriggersDisabled } from "./test-database.js";
import type { TestDatabase } from "./test-database.js";

const HASH = "ab".repeat(32);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let db: TestDatabase;
let worker: pg.Pool;
let api: pg.Pool;
let jobs = 0;

async function seed(): Promise<string> {
  jobs += 1;
  return seedSettlement(db.owner, {
    jobId: `job-s${jobs}`, agreementBytes: Buffer.from("{}"), agreementHash: HASH, amount: "2500000",
    mint: ADDRESS[0], recipientOwner: ADDRESS[1], recipientTokenAccount: ADDRESS[2]
  });
}

/** Signatures are unique across the database, so every call gets a fresh one. */
let signatures = 0;
const signed = (overrides: Partial<SignedAttemptInput> = {}): SignedAttemptInput => {
  signatures += 1;
  return {
    agreementHash: HASH, signature: fakeSignature(signatures), wireTransaction: "AAAA",
    blockhash: ADDRESS[3], lastValidBlockHeight: 1000n, ...overrides
  };
};

async function claim(intentId: string, owner: string, durationMs = 60_000): Promise<SettlementLease> {
  const lease = await claimSettlementLease(worker, { intentId, owner, durationMs });
  if (!lease) throw new Error(`claim by ${owner} failed`);
  return lease;
}

async function reason(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SettlementPersistenceError) return error.reason;
    return (error as { code?: string }).code ?? String(error);
  }
  return "none";
}

describe.skipIf(!TEST_ADMIN_URL)("S3-05 settlement persistence (actual database, worker role)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    worker = db.pool("worker");
    api = db.pool("api");
  });
  afterAll(async () => {
    await db?.drop();
  });

  describe("fenced lease", () => {
    it("lets one worker hold the lease and increments the fence on every new claim", async () => {
      const intent = await seed();
      const a = await claim(intent, "worker-a");
      expect(a.fence).toBe(1n);
      expect(await claimSettlementLease(worker, { intentId: intent, owner: "worker-b", durationMs: 60_000 })).toBeNull();
      expect(await claimSettlementLease(worker, { intentId: intent, owner: "worker-a", durationMs: 60_000 })).toBeNull();

      const renewed = await renewSettlementLease(worker, a, 60_000);
      expect(renewed?.fence).toBe(1n);
      expect(await releaseSettlementLease(worker, a)).toBe(true);
      const b = await claim(intent, "worker-b");
      expect(b.fence).toBe(2n);
      expect(await renewSettlementLease(worker, a, 60_000)).toBeNull();
      expect(await releaseSettlementLease(worker, a)).toBe(false);
    });

    it("hands an expired lease to another worker with a higher fence", async () => {
      const intent = await seed();
      const a = await claim(intent, "worker-a", 40);
      await sleep(80);
      expect(await renewSettlementLease(worker, a, 60_000)).toBeNull();
      const b = await claim(intent, "worker-b");
      expect(b.fence).toBe(a.fence + 1n);
    });

    it("grants exactly one of many simultaneous claims", async () => {
      const intent = await seed();
      const results = await Promise.all(["w1", "w2", "w3", "w4"].map((owner) =>
        claimSettlementLease(worker, { intentId: intent, owner, durationMs: 60_000 })));
      expect(results.filter((lease) => lease !== null)).toHaveLength(1);
    });

    it("does not lease settled or failed intents and validates requests", async () => {
      const intent = await seed();
      for (const state of ["FINALIZED", "FAILED"]) {
        await withTriggersDisabled(db.owner, [["payment_intents", "payment_intents_receipt"]], "UPDATE aetherx.payment_intents SET state = $2 WHERE id = $1", [intent, state]);
        expect(await claimSettlementLease(worker, { intentId: intent, owner: "worker-a", durationMs: 60_000 })).toBeNull();
      }
      await expect(claimSettlementLease(worker, { intentId: "1; DROP", owner: "w", durationMs: 1 })).rejects.toThrow(TypeError);
      await expect(claimSettlementLease(worker, { intentId: intent, owner: "bad owner", durationMs: 1 })).rejects.toThrow(TypeError);
      await expect(claimSettlementLease(worker, { intentId: intent, owner: "w", durationMs: 0 })).rejects.toThrow(RangeError);
      await expect(claimSettlementLease(worker, { intentId: intent, owner: "w", durationMs: 600_001 })).rejects.toThrow(RangeError);
    });

    it("keeps the lease columns out of the API's reach and the fence from decreasing", async () => {
      const intent = await seed();
      expect(await reason(claimSettlementLease(api, { intentId: intent, owner: "api", durationMs: 60_000 }))).toBe("42501");
      await claim(intent, "worker-a");
      expect(await reason(worker.query("UPDATE aetherx.payment_intents SET lease_fence = 0 WHERE id = $1", [intent]))).toBe("23514");
    });
  });

  describe("signed attempts", () => {
    it("persists the first attempt under the current lease and returns bytes only to that lease", async () => {
      const intent = await seed();
      const lease = await claim(intent, "worker-a");
      const input = signed();
      const attempt = await persistSignedAttempt(worker, lease, input);
      expect(attempt).toMatchObject({ attemptNumber: 1, signature: input.signature, state: "SIGNED" });
      const stored = await db.owner.query("SELECT lease_owner, lease_fence::text FROM aetherx.payment_attempts WHERE id = $1", [attempt.id]);
      expect(stored.rows[0]).toEqual({ lease_owner: "worker-a", lease_fence: "1" });
      expect(await listAttempts(worker, intent)).toEqual([attempt]);

      expect(await loadBroadcastableAttempt(worker, lease)).toEqual({
        attemptId: attempt.id, signature: input.signature, wireTransaction: "AAAA", blockhash: ADDRESS[3],
        lastValidBlockHeight: 1000n, state: "SIGNED", broadcastCount: 0, createdAt: expect.any(Date)
      });
      expect(await loadBroadcastableAttempt(worker, { ...lease, fence: lease.fence - 1n })).toBeNull();
      expect(await loadBroadcastableAttempt(worker, { ...lease, owner: "worker-b" })).toBeNull();
    });

    it("refuses a stale worker after takeover: its bytes are never stored or loadable", async () => {
      const intent = await seed();
      const stale = await claim(intent, "worker-a", 40);
      await sleep(80);
      const current = await claim(intent, "worker-b");
      expect(await reason(persistSignedAttempt(worker, stale, signed()))).toBe("lease-lost");
      const winner = signed();
      await persistSignedAttempt(worker, current, winner);
      expect((await listAttempts(worker, intent)).map((a) => a.signature)).toEqual([winner.signature]);
      expect(await loadBroadcastableAttempt(worker, stale)).toBeNull();
      expect((await loadBroadcastableAttempt(worker, current))?.signature).toBe(winner.signature);
    });

    it("refuses an expired lease even when nobody else took over", async () => {
      const intent = await seed();
      const lease = await claim(intent, "worker-a", 40);
      await sleep(80);
      expect(await reason(persistSignedAttempt(worker, lease, signed()))).toBe("lease-lost");
      expect(await listAttempts(worker, intent)).toEqual([]);
    });

    it("enforces the lease in the database itself, not only in this code", async () => {
      const intent = await seed();
      const old = await claim(intent, "worker-a");
      await releaseSettlementLease(worker, old);
      await claim(intent, "worker-b");
      const insert = (owner: string | null, fence: bigint) => worker.query(
        `INSERT INTO aetherx.payment_attempts (intent_id, attempt_number, signature, wire_transaction, blockhash,
           last_valid_block_height, state, lease_owner, lease_fence) VALUES ($1, 1, $2, 'AAAA', $3, 1000, 'SIGNED', $4, $5)`,
        [intent, signed().signature, ADDRESS[3], owner, fence.toString()]);
      expect(await reason(insert("worker-a", old.fence))).toBe("AXL01");
      expect(await reason(insert(null, 2n))).toBe("AXL01");
      expect(await reason(insert("worker-a", 2n))).toBe("AXL01");
      await insert("worker-b", 2n);
    });

    it("refuses, in the database, the same owner with an old fence or an expired lease", async () => {
      const intent = await seed();
      const insert = (lease: SettlementLease) => worker.query(
        `INSERT INTO aetherx.payment_attempts (intent_id, attempt_number, signature, wire_transaction, blockhash,
           last_valid_block_height, state, lease_owner, lease_fence) VALUES ($1, 1, $2, 'AAAA', $3, 1000, 'SIGNED', $4, $5)`,
        [intent, signed().signature, ADDRESS[3], lease.owner, lease.fence.toString()]);
      const first = await claim(intent, "worker-a");
      await releaseSettlementLease(worker, first);
      const second = await claim(intent, "worker-a", 40);
      expect(await reason(insert(first))).toBe("AXL01");
      await sleep(80);
      expect(await reason(insert(second))).toBe("AXL01");
      expect(await listAttempts(worker, intent)).toEqual([]);
    });

    it("rechecks the intent, agreement hash, and reservation inside the persisting transaction", async () => {
      const notAuthorized = await seed();
      const l1 = await claim(notAuthorized, "worker-a");
      await db.owner.query("UPDATE aetherx.payment_intents SET state = 'UNKNOWN' WHERE id = $1", [notAuthorized]);
      expect(await reason(persistSignedAttempt(worker, l1, signed()))).toBe("intent-not-signable");

      const otherHash = await seed();
      const l2 = await claim(otherHash, "worker-a");
      expect(await reason(persistSignedAttempt(worker, l2, signed({ agreementHash: "cd".repeat(32) })))).toBe("agreement-mismatch");

      const released = await seed();
      const l3 = await claim(released, "worker-a");
      await withoutReleaseGuards(db.owner, "UPDATE aetherx.budget_reservations SET state = 'RELEASED' FROM aetherx.payment_intents i WHERE i.id = $1 AND budget_reservations.job_id = i.job_id", [released]);
      expect(await reason(persistSignedAttempt(worker, l3, signed()))).toBe("reservation-not-held");

      for (const intent of [notAuthorized, otherHash, released]) expect(await listAttempts(worker, intent)).toEqual([]);
    });

    it("rejects malformed bytes before touching the database", async () => {
      const intent = await seed();
      const lease = await claim(intent, "worker-a");
      await expect(persistSignedAttempt(worker, lease, signed({ wireTransaction: "not base64!" }))).rejects.toThrow(TypeError);
      await expect(persistSignedAttempt(worker, lease, signed({ wireTransaction: "A".repeat(1701) }))).rejects.toThrow(TypeError);
      await expect(persistSignedAttempt(worker, lease, signed({ lastValidBlockHeight: -1n }))).rejects.toThrow(RangeError);
    });
  });

  describe("safe retry (S3-08)", () => {
    const authorize = (intent: string, pool: pg.Pool = api) =>
      pool.query<{ n: number }>("SELECT aetherx.authorize_new_attempt_for('user-1', $1) AS n", [intent]).then((r) => r.rows[0]?.n);
    /** A direct insert as the owner, under the given lease, bypassing persistSignedAttempt. */
    const rawInsert = (intent: string, lease: SettlementLease, n: number, state = "SIGNED") => db.owner.query(
      `INSERT INTO aetherx.payment_attempts (intent_id, attempt_number, signature, wire_transaction, blockhash, last_valid_block_height, state, lease_owner, lease_fence)
       VALUES ($1, $2, $3, 'AAAA', $4, 1000, $5, $6, $7)`, [intent, n, signed().signature, ADDRESS[3], state, lease.owner, lease.fence.toString()]);
    const fail = (intent: string) => db.owner.query(`UPDATE aetherx.payment_attempts SET ${FAILED_WITH_EVIDENCE} WHERE intent_id = $1 AND state <> 'FAILED'`, [intent]);
    const intentRow = async (intent: string) => (await db.owner.query<{ state: string; authorized_attempts: number; lease_owner: string | null; job: string; revision: number }>(
      `SELECT i.state, i.authorized_attempts, i.lease_owner, j.state AS job, j.revision
         FROM aetherx.payment_intents i JOIN aetherx.jobs j ON j.id = i.job_id WHERE i.id = $1`, [intent])).rows[0];

    it("persists the next attempt only after the earlier one ended conclusively and a fresh authorization", async () => {
      const intent = await seed();
      const lease = await claim(intent, "worker-a");
      const first = signed();
      await persistSignedAttempt(worker, lease, first);
      expect(await reason(persistSignedAttempt(worker, lease, signed()))).toBe("attempt-exists");
      expect(await reason(persistSignedAttempt(worker, lease, first))).toBe("attempt-exists");
      await fail(intent);
      // Ended, but nothing rebuilds it: every authorized attempt was used.
      expect(await reason(persistSignedAttempt(worker, lease, signed()))).toBe("needs-authorization");
      expect(await loadBroadcastableAttempt(worker, lease)).toBeNull();

      expect(await authorize(intent)).toBe(2);
      // The authorization ends every lease taken before it.
      expect(await intentRow(intent)).toMatchObject({ state: "AUTHORIZED", authorized_attempts: 2, lease_owner: null });
      expect(await reason(persistSignedAttempt(worker, lease, signed()))).toBe("lease-lost");
      const fresh = await claim(intent, "worker-b");
      const second = signed({ blockhash: ADDRESS[2], lastValidBlockHeight: 2000n });
      expect(await persistSignedAttempt(worker, fresh, second)).toMatchObject({ attemptNumber: 2, signature: second.signature, state: "SIGNED" });
      expect(await reason(persistSignedAttempt(worker, fresh, signed()))).toBe("attempt-exists");
      expect((await listAttempts(worker, intent)).map((a) => `${a.attemptNumber}:${a.state}`)).toEqual(["1:FAILED", "2:SIGNED"]);
      expect(await loadBroadcastableAttempt(worker, fresh)).toMatchObject({ signature: second.signature, lastValidBlockHeight: 2000n });
    });

    it("refuses fresh authorization while an attempt may still execute, without an attempt, twice, or to the worker", async () => {
      const intent = await seed();
      expect(await reason(authorize(intent))).toBe("AXA03");
      const lease = await claim(intent, "worker-a");
      const attempt = await persistSignedAttempt(worker, lease, signed());
      expect(await reason(authorize(intent))).toBe("AXA03");
      await recordBroadcastResult(worker, lease, attempt.id, { kind: "uncertain", error: "timeout" });
      expect(await intentRow(intent)).toMatchObject({ state: "UNKNOWN", job: "PAYMENT_UNKNOWN" });
      expect(await reason(authorize(intent))).toBe("AXA03");
      expect(await reason(authorize(intent, worker))).toBe("42501");
      expect(await reason(authorize(intent, db.pool("provider")))).toBe("42501");

      await fail(intent);
      const before = await intentRow(intent);
      expect(await authorize(intent)).toBe(2);
      // The job leaves PAYMENT_UNKNOWN for PAYMENT_PENDING with a new revision; the reservation stays held.
      expect(await intentRow(intent)).toMatchObject({ state: "AUTHORIZED", authorized_attempts: 2, job: "PAYMENT_PENDING", revision: (before?.revision ?? 0) + 1 });
      expect(await reason(authorize(intent))).toBe("AXA03");
      expect(await reason(authorize("999999"))).toBe("AXA03");
    });

    it("refuses fresh authorization without a held reservation, a payable job, or a valid policy", async () => {
      const setups = [
        "UPDATE aetherx.budget_reservations r SET state = 'RELEASED' FROM aetherx.payment_intents i WHERE i.id = $1 AND r.job_id = i.job_id",
        "UPDATE aetherx.payment_intents SET state = 'FAILED' WHERE id = $1",
        "UPDATE aetherx.jobs j SET state = 'PAYMENT_FAILED' FROM aetherx.payment_intents i WHERE i.id = $1 AND j.id = i.job_id",
        `UPDATE aetherx.policies p SET revoked_at = now() FROM aetherx.jobs j, aetherx.payment_intents i
          WHERE i.id = $1 AND j.id = i.job_id AND p.id = j.policy_id`,
        `UPDATE aetherx.policies p SET valid_from = now() - interval '2 days', valid_until = now() - interval '1 day'
          FROM aetherx.jobs j, aetherx.payment_intents i WHERE i.id = $1 AND j.id = i.job_id AND p.id = j.policy_id`,
        `UPDATE aetherx.policies p SET valid_from = now() + interval '1 day', valid_until = now() + interval '2 days'
          FROM aetherx.jobs j, aetherx.payment_intents i WHERE i.id = $1 AND j.id = i.job_id AND p.id = j.policy_id`
      ];
      for (const setup of setups) {
        const intent = await seed();
        await persistSignedAttempt(worker, await claim(intent, "worker-a"), signed());
        await fail(intent);
        await withoutReleaseGuards(db.owner, setup, [intent]);
        expect(await reason(authorize(intent)), setup).toBe("AXA03");
        expect(await intentRow(intent)).toMatchObject({ authorized_attempts: 1 });
      }
    });

    it("refuses direct inserts that skip authorization, even by the owner", async () => {
      const intent = await seed();
      const lease = await claim(intent, "worker-a");
      expect(await reason(rawInsert(intent, lease, 2))).toBe("AXA01");
      expect(await reason(rawInsert(intent, lease, 1, "FAILED"))).toBe("AXA01");
      await rawInsert(intent, lease, 1);
      expect(await reason(rawInsert(intent, lease, 2))).toBe("AXA01");
      await fail(intent);
      expect(await reason(rawInsert(intent, lease, 2))).toBe("AXA01");
      await authorize(intent);
      const fresh = await claim(intent, "worker-b");
      expect(await reason(rawInsert(intent, fresh, 3))).toBe("AXA01");
      expect(await reason(rawInsert(intent, fresh, 1))).toBe("AXA01");
      expect(await reason(rawInsert(intent, fresh, 2, "BROADCAST"))).toBe("AXA01");
      await rawInsert(intent, fresh, 2);
    });

    it("moves attempts only forward and ends them only with newly written evidence", async () => {
      const intent = await seed();
      const lease = await claim(intent, "worker-a");
      const { id } = await persistSignedAttempt(worker, lease, signed());
      const set = (client: pg.Pool | pg.Client, assignments: string) =>
        client.query(`UPDATE aetherx.payment_attempts SET ${assignments} WHERE id = $1`, [id]);
      expect(await reason(set(worker, "state = 'FAILED'"))).toBe("AXA02");
      expect(await reason(set(db.owner, "state = 'EXPIRED'"))).toBe("AXA02");
      expect(await reason(set(db.owner, `state = 'FAILED', reconciliation = '{"outcome": "not-found-after-expiry"}'`))).toBe("AXA02");
      expect(await reason(set(db.owner, `state = 'EXPIRED', reconciliation = '{"outcome": "finalized-failure"}'`))).toBe("AXA02");
      await set(worker, "state = 'BROADCAST'");
      expect(await reason(set(worker, "state = 'SIGNED'"))).toBe("AXA02");
      // Evidence written earlier does not count: it must arrive with the state change.
      await set(worker, `reconciliation = '{"outcome": "finalized-failure"}'`);
      expect(await reason(set(worker, "state = 'FAILED'"))).toBe("AXA02");
      await set(worker, "state = 'CONFIRMED'");
      for (const back of ["UNKNOWN", "BROADCAST", "SIGNED"]) expect(await reason(set(worker, `state = '${back}'`)), back).toBe("AXA02");
      expect(await reason(set(db.owner, `state = 'FAILED', reconciliation = '{"outcome": "finalized-failure", "n": 2}'`))).toBe("AXA02");
      await set(worker, "state = 'FINALIZED'");
      expect(await reason(set(db.owner, "state = 'CONFIRMED'"))).toBe("AXA02");

      const other = await seed();
      const otherLease = await claim(other, "worker-a");
      const ended = await persistSignedAttempt(worker, otherLease, signed());
      await fail(other);
      for (const next of ["SIGNED", "BROADCAST", "UNKNOWN", "CONFIRMED", "FINALIZED"]) {
        expect(await reason(db.owner.query("UPDATE aetherx.payment_attempts SET state = $2 WHERE id = $1", [ended.id, next])), next).toBe("AXA02");
      }
      expect(await reason(db.owner.query(`UPDATE aetherx.payment_attempts SET state = 'EXPIRED', reconciliation = '{"outcome": "conclusive-expiry"}' WHERE id = $1`, [ended.id]))).toBe("AXA02");
    });

    it("never lets the worker or a manual update re-authorize an intent", async () => {
      const intent = await seed();
      const lease = await claim(intent, "worker-a");
      const attempt = await persistSignedAttempt(worker, lease, signed());
      expect(await reason(worker.query("UPDATE aetherx.payment_intents SET authorized_attempts = 2 WHERE id = $1", [intent]))).toBe("42501");
      await recordBroadcastResult(worker, lease, attempt.id, { kind: "accepted" });
      expect((await intentRow(intent))?.state).toBe("PENDING");
      expect(await reason(worker.query("UPDATE aetherx.payment_intents SET state = 'AUTHORIZED' WHERE id = $1", [intent]))).toBe("AXA03");
      expect(await reason(db.owner.query("UPDATE aetherx.payment_intents SET state = 'AUTHORIZED' WHERE id = $1", [intent]))).toBe("AXA03");
      // A manual reset cannot bypass the live attempt.
      expect(await reason(db.owner.query("UPDATE aetherx.payment_intents SET state = 'AUTHORIZED', authorized_attempts = 2 WHERE id = $1", [intent]))).toBe("AXA03");
      await fail(intent);
      for (const assignments of ["authorized_attempts = 3, state = 'AUTHORIZED'", "authorized_attempts = 2, state = 'PENDING'"]) {
        expect(await reason(db.owner.query(`UPDATE aetherx.payment_intents SET ${assignments} WHERE id = $1`, [intent])), assignments).toBe("AXA03");
      }
      expect(await authorize(intent)).toBe(2);
      expect(await reason(db.owner.query("UPDATE aetherx.payment_intents SET authorized_attempts = 1 WHERE id = $1", [intent]))).toBe("AXA03");
      // Authorized but not yet used: another authorization by hand is refused.
      expect(await reason(db.owner.query("UPDATE aetherx.payment_intents SET authorized_attempts = 3 WHERE id = $1", [intent]))).toBe("AXA03");
    });

    it("keeps each copy of a rule effective on its own (defense in depth)", async () => {
      // With the intent guard disabled, the reauthorization function and the insert guard must still refuse.
      await db.owner.query("ALTER TABLE aetherx.payment_intents DISABLE TRIGGER payment_intents_authorization_guard");
      try {
        const none = await seed();
        expect(await reason(authorize(none))).toBe("AXA03");
        const live = await seed();
        const lease = await claim(live, "worker-a");
        await persistSignedAttempt(worker, lease, signed());
        expect(await reason(authorize(live))).toBe("AXA03");
        // An extra authorization written while the attempt is live does not open a second attempt.
        await db.owner.query("UPDATE aetherx.payment_intents SET authorized_attempts = 2 WHERE id = $1", [live]);
        expect(await reason(rawInsert(live, lease, 2))).toBe("AXA01");
        const twice = await seed();
        await persistSignedAttempt(worker, await claim(twice, "worker-a"), signed());
        await fail(twice);
        expect(await authorize(twice)).toBe(2);
        expect(await reason(authorize(twice))).toBe("AXA03");
      } finally {
        await db.owner.query("ALTER TABLE aetherx.payment_intents ENABLE TRIGGER payment_intents_authorization_guard");
      }
    });
  });

  describe("broadcast bookkeeping (S3-06)", () => {
    const limits = { maxBroadcasts: 2, minIntervalMs: 0 };

    it("counts sends before they happen, never lets the count decrease, and stops at the limit", async () => {
      const intent = await seed();
      const lease = await claim(intent, "worker-a");
      const attempt = await persistSignedAttempt(worker, lease, signed());
      expect(await reserveBroadcast(worker, lease, attempt.id, limits)).toEqual({ status: "reserved", broadcastNumber: 1 });
      expect(await reserveBroadcast(worker, lease, attempt.id, limits)).toEqual({ status: "reserved", broadcastNumber: 2 });
      expect(await reserveBroadcast(worker, lease, attempt.id, limits)).toEqual({ status: "retry-limit" });
      expect(await reason(worker.query("UPDATE aetherx.payment_attempts SET broadcast_count = 1 WHERE id = $1", [attempt.id]))).toBe("23514");
      expect(await reason(worker.query("UPDATE aetherx.payment_attempts SET broadcast_count = 0 WHERE id = $1", [attempt.id]))).toBe("23514");
      expect(await reason(worker.query("UPDATE aetherx.payment_attempts SET last_broadcast_at = NULL WHERE id = $1", [attempt.id]))).toBe("23514");
    });

    it("refuses without the current lease, for ended attempts, and for bad limits", async () => {
      const intent = await seed();
      const lease = await claim(intent, "worker-a");
      const attempt = await persistSignedAttempt(worker, lease, signed());
      expect(await reserveBroadcast(worker, { ...lease, fence: lease.fence + 1n }, attempt.id, limits)).toEqual({ status: "lease-lost" });
      expect(await recordBroadcastResult(worker, { ...lease, owner: "worker-b" }, attempt.id, { kind: "accepted" })).toEqual({ recorded: false });
      await db.owner.query(`UPDATE aetherx.payment_attempts SET ${FAILED_WITH_EVIDENCE} WHERE id = $1`, [attempt.id]);
      expect(await reserveBroadcast(worker, lease, attempt.id, limits)).toEqual({ status: "not-broadcastable" });
      expect(await recordBroadcastResult(worker, lease, attempt.id, { kind: "accepted" })).toEqual({ recorded: false });
      for (const bad of [{ maxBroadcasts: 0, minIntervalMs: 0 }, { maxBroadcasts: 21, minIntervalMs: 0 }, { maxBroadcasts: 1, minIntervalMs: -1 }]) {
        await expect(reserveBroadcast(worker, lease, attempt.id, bad)).rejects.toThrow(RangeError);
      }
      expect((await listAttempts(worker, intent))[0]?.state).toBe("FAILED");
    });

    it("keeps the recorded error to one short line", async () => {
      const intent = await seed();
      const lease = await claim(intent, "worker-a");
      const attempt = await persistSignedAttempt(worker, lease, signed());
      await recordBroadcastResult(worker, lease, attempt.id, { kind: "uncertain", error: `line1\nline2\u0000${"x".repeat(400)}` });
      const { rows } = await db.owner.query<{ last_broadcast_error: string }>("SELECT last_broadcast_error FROM aetherx.payment_attempts WHERE id = $1", [attempt.id]);
      expect(rows[0]?.last_broadcast_error).toMatch(/^line1 line2 x+$/);
      expect(rows[0]?.last_broadcast_error.length).toBe(300);
    });
  });
});
