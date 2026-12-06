/**
 * S2-06: an exact authenticated retry replays its recorded outcome, a reused
 * nonce or message ID is refused, and the message record commits or rolls back
 * together with the state change it causes. Runs as LOGIN members of the real
 * roles against an actual PostgreSQL server. Skipped without
 * AETHERX_TEST_DATABASE_URL (CI always sets it).
 */
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appendJobEvent, createJob, processMessage, processMessageOnce, transitionJobState } from "../src/index.js";
import type { InboundMessage, MessageDecision } from "../src/index.js";
import { ADDRESS, TEST_ADMIN_URL, createTestDatabase } from "./test-database.js";
import type { TestDatabase } from "./test-database.js";

let db: TestDatabase;
let api: pg.Pool;
let worker: pg.Pool;
let provider: pg.Pool;
let counter = 0;
const next = (prefix: string): string => `${prefix}${(counter += 1)}`;
const hex = (): string => randomBytes(32).toString("hex");

/** A fresh authenticated message; the digest stands in for the hash of its signed bytes. */
function message(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    digest: hex(), senderId: "provider-a", nonce: hex(), messageId: next("msg-"), kind: "OFFER",
    expiresAt: new Date(Date.now() + 5 * 60_000), ...overrides
  };
}

async function newJob(state = "REQUESTED"): Promise<string> {
  const jobId = next("job-m");
  await db.owner.query(`INSERT INTO aetherx.jobs (id, owner_id, policy_id, policy_revision, state, request)
    VALUES ($1, 'user-1', 'policy-msg', 1, $2, '{}')`, [jobId, state]);
  return jobId;
}

async function record(digest: string) {
  const { rows } = await db.owner.query<{ outcome: string; response: unknown; job_id: string | null }>(
    "SELECT outcome, response, job_id FROM aetherx.messages WHERE digest = $1", [digest]);
  return rows[0];
}

async function jobState(jobId: string) {
  const { rows } = await db.owner.query<{ state: string; revision: number }>("SELECT state, revision FROM aetherx.jobs WHERE id = $1", [jobId]);
  return rows[0];
}

async function eventTypes(jobId: string): Promise<string[]> {
  const { rows } = await db.owner.query<{ type: string }>("SELECT type FROM aetherx.job_events WHERE job_id = $1 ORDER BY seq", [jobId]);
  return rows.map((row) => row.type);
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  return "none";
}

/** Inserts a record as the schema owner and finishes it in the same transaction. */
async function ownerRecord(m: InboundMessage, outcome = "ACCEPTED"): Promise<void> {
  await db.owner.query("BEGIN");
  try {
    await db.owner.query(`INSERT INTO aetherx.messages (digest, sender_id, nonce, message_id, kind, job_id, expires_at, outcome)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'PROCESSING')`, [m.digest, m.senderId, m.nonce, m.messageId, m.kind, m.jobId ?? null, m.expiresAt]);
    await db.owner.query("UPDATE aetherx.messages SET outcome = $2, response = '{}' WHERE digest = $1", [m.digest, outcome]);
    await db.owner.query("COMMIT");
  } catch (error) {
    await db.owner.query("ROLLBACK");
    throw error;
  }
}

const accept = (response: Record<string, unknown> = { ok: true }) => async (): Promise<MessageDecision> => ({ outcome: "ACCEPTED", response });

/** Applies an offer: REQUESTED -> QUOTING with an event, in the caller's transaction. */
function quoting(jobId: string, calls: { n: number }, delayMs = 0) {
  return async (client: pg.ClientBase): Promise<MessageDecision> => {
    calls.n += 1;
    if (delayMs) await sleep(delayMs);
    const revision = await transitionJobState(client, { jobId, from: "REQUESTED", to: "QUOTING" });
    if (revision === null) return { outcome: "REJECTED", response: { reason: "job-changed" } };
    await appendJobEvent(client, jobId, "OFFER_RECEIVED", { offers: 1 });
    return { outcome: "ACCEPTED", response: { revision, state: "QUOTING" } };
  };
}

describe.skipIf(!TEST_ADMIN_URL)("S2-06 message replay checks (actual database)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    api = db.pool("api");
    worker = db.pool("worker");
    provider = db.pool("provider");
    await db.owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ('user-1', 'Demo')");
    await db.owner.query(`INSERT INTO aetherx.policies (id, owner_id, mint, allowed_provider_ids, allowed_service_ids, per_job_cap,
        total_budget, fee_allowance_lamports, valid_from, valid_until)
      VALUES ('policy-msg', 'user-1', $1, '{provider-a}', '{product-content}', 10, 10, 0, now(), now() + interval '1 day')`, [ADDRESS[0]]);
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("applies a new message once with its state change, then replays the recorded reply to an exact retry", async () => {
    const jobId = await newJob();
    const m = message({ jobId });
    const calls = { n: 0 };
    const first = await processMessage(api, m, quoting(jobId, calls));
    expect(first).toEqual({ status: "applied", outcome: "ACCEPTED", response: { revision: 2, state: "QUOTING" } });
    expect(await record(m.digest)).toEqual({ outcome: "ACCEPTED", response: { revision: 2, state: "QUOTING" }, job_id: jobId });
    // The retry's own handler is never run; it gets exactly the first reply.
    const again = await processMessage(api, { ...m, expiresAt: new Date(m.expiresAt.getTime()) }, quoting(jobId, calls));
    expect(again).toEqual({ status: "replayed", outcome: "ACCEPTED", response: first.status === "applied" ? first.response : null });
    expect(calls.n).toBe(1);
    expect(await jobState(jobId)).toEqual({ state: "QUOTING", revision: 2 });
    expect(await eventTypes(jobId)).toEqual(["JOB_CREATED", "STATE_CHANGED", "OFFER_RECEIVED"]);
  });

  it("records and replays a rejection, which also uses up the nonce", async () => {
    const m = message();
    const reject = async (): Promise<MessageDecision> => ({ outcome: "REJECTED", response: { reason: "offer-expired" } });
    expect(await processMessage(api, m, reject)).toEqual({ status: "applied", outcome: "REJECTED", response: { reason: "offer-expired" } });
    expect(await processMessage(api, m, accept())).toEqual({ status: "replayed", outcome: "REJECTED", response: { reason: "offer-expired" } });
    expect(await processMessage(api, message({ nonce: m.nonce }), accept())).toEqual({ status: "conflict", reason: "nonce-reused" });
  });

  it("refuses a reused nonce or message ID, and a digest claimed for a different message, without applying", async () => {
    const jobId = await newJob();
    const m = message({ jobId });
    await processMessage(api, m, accept());
    const calls = { n: 0 };
    const counted = async (): Promise<MessageDecision> => {
      calls.n += 1;
      return { outcome: "ACCEPTED", response: {} };
    };
    expect(await processMessage(api, message({ jobId, nonce: m.nonce }), counted)).toEqual({ status: "conflict", reason: "nonce-reused" });
    expect(await processMessage(api, message({ jobId, messageId: m.messageId }), counted))
      .toEqual({ status: "conflict", reason: "message-id-reused" });
    // Same digest, but the identity differs from what was recorded under it.
    const { jobId: _recorded, ...withoutJob } = m;
    void _recorded;
    for (const changed of [{ ...m, senderId: "provider-b" }, { ...m, nonce: hex() }, { ...m, messageId: "other" },
      { ...m, kind: "DELIVER" as const }, withoutJob, { ...m, expiresAt: new Date(m.expiresAt.getTime() + 1000) }]) {
      expect(await processMessage(api, changed, counted), JSON.stringify(changed))
        .toEqual({ status: "conflict", reason: "digest-reused" });
    }
    expect(calls.n).toBe(0);
    const { rows } = await db.owner.query("SELECT count(*)::int AS n FROM aetherx.messages WHERE job_id = $1 OR nonce = $2", [jobId, m.nonce]);
    expect(rows[0]).toEqual({ n: 1 });
    // Nonces and message IDs are scoped to their sender.
    expect(await processMessage(api, message({ senderId: "provider-b", nonce: m.nonce, messageId: m.messageId }), counted))
      .toMatchObject({ status: "applied" });
    expect(calls.n).toBe(1);
  });

  it("rejects the conflict atomically with the state change in the caller's transaction", async () => {
    const jobId = await newJob();
    const m = message({ jobId });
    await processMessage(api, m, accept());
    const client = await api.connect();
    try {
      await client.query("BEGIN");
      const calls = { n: 0 };
      expect(await processMessageOnce(client, message({ jobId, nonce: m.nonce }), quoting(jobId, calls)))
        .toEqual({ status: "conflict", reason: "nonce-reused" });
      expect(calls.n).toBe(0);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect(await jobState(jobId)).toEqual({ state: "REQUESTED", revision: 1 });
  });

  it("leaves nothing when applying fails, and a retry then applies", async () => {
    const jobId = await newJob();
    const m = message({ jobId });
    const failing = async (client: pg.ClientBase): Promise<MessageDecision> => {
      await transitionJobState(client, { jobId, from: "REQUESTED", to: "QUOTING" });
      throw new Error("provider reply malformed");
    };
    await expect(processMessage(api, m, failing)).rejects.toThrow("provider reply malformed");
    expect(await record(m.digest)).toBeUndefined();
    expect(await jobState(jobId)).toEqual({ state: "REQUESTED", revision: 1 });

    // In the caller's transaction, only the message's work is undone and the transaction stays usable.
    const client = await api.connect();
    try {
      await client.query("BEGIN");
      await appendJobEvent(client, jobId, "CALLER_WORK", {});
      await expect(processMessageOnce(client, m, failing)).rejects.toThrow("provider reply malformed");
      // A failing SQL statement inside `apply` aborts only the savepoint.
      await expect(processMessageOnce(client, m, async (c) => {
        await c.query("SELECT 1/0");
        return { outcome: "ACCEPTED", response: {} };
      })).rejects.toThrow(/division by zero/);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect(await record(m.digest)).toBeUndefined();
    expect(await eventTypes(jobId)).toEqual(["JOB_CREATED", "CALLER_WORK"]);

    const calls = { n: 0 };
    expect(await processMessage(api, m, quoting(jobId, calls))).toMatchObject({ status: "applied", outcome: "ACCEPTED" });
    expect(await jobState(jobId)).toEqual({ state: "QUOTING", revision: 2 });
  });

  it("rolls the record back with the caller's transaction", async () => {
    const jobId = await newJob();
    const m = message({ jobId });
    const client = await api.connect();
    try {
      await client.query("BEGIN");
      expect(await processMessageOnce(client, m, quoting(jobId, { n: 0 }))).toMatchObject({ status: "applied" });
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(await record(m.digest)).toBeUndefined();
    expect(await jobState(jobId)).toEqual({ state: "REQUESTED", revision: 1 });
    expect(await processMessage(api, m, quoting(jobId, { n: 0 }))).toMatchObject({ status: "applied" });
  });

  it("applies concurrent duplicates exactly once; the others wait and replay", async () => {
    const jobId = await newJob();
    const m = message({ jobId });
    const calls = { n: 0 };
    const results = await Promise.all(Array.from({ length: 6 }, () => processMessage(api, m, quoting(jobId, calls, 100))));
    expect(calls.n).toBe(1);
    expect(results.filter((r) => r.status === "applied")).toHaveLength(1);
    expect(results.filter((r) => r.status === "replayed")).toHaveLength(5);
    for (const r of results) expect(r).toMatchObject({ outcome: "ACCEPTED", response: { revision: 2, state: "QUOTING" } });
    expect(await eventTypes(jobId)).toEqual(["JOB_CREATED", "STATE_CHANGED", "OFFER_RECEIVED"]);
  });

  it("lets only one of several concurrent messages with the same nonce apply", async () => {
    const jobId = await newJob();
    const nonce = hex();
    const calls = { n: 0 };
    const results = await Promise.all(Array.from({ length: 6 }, () => processMessage(api, message({ jobId, nonce }), quoting(jobId, calls, 50))));
    expect(calls.n).toBe(1);
    expect(results.filter((r) => r.status === "applied")).toHaveLength(1);
    expect(results.filter((r) => r.status === "conflict")).toEqual(Array(5).fill({ status: "conflict", reason: "nonce-reused" }));
    expect(await jobState(jobId)).toEqual({ state: "QUOTING", revision: 2 });
  });

  it("makes a duplicate wait for the in-flight message, and apply itself if that one rolls back", async () => {
    const jobId = await newJob();
    const m = message({ jobId });
    const first = await api.connect();
    try {
      await first.query("BEGIN");
      expect(await processMessageOnce(first, m, quoting(jobId, { n: 0 }))).toMatchObject({ status: "applied" });
      let settled = false;
      const calls = { n: 0 };
      const duplicate = processMessage(api, m, quoting(jobId, calls)).finally(() => {
        settled = true;
      });
      await sleep(200);
      expect(settled).toBe(false);
      await first.query("ROLLBACK");
      expect(await duplicate).toMatchObject({ status: "applied", outcome: "ACCEPTED" });
      expect(calls.n).toBe(1);
    } finally {
      first.release();
    }
    expect(await jobState(jobId)).toEqual({ state: "QUOTING", revision: 2 });
    expect(await eventTypes(jobId)).toEqual(["JOB_CREATED", "STATE_CHANGED", "OFFER_RECEIVED"]);
  });

  it("records a REQUEST that creates its job in the same transaction", async () => {
    const jobId = next("job-m");
    const m = message({ senderId: "buyer-1", kind: "REQUEST", jobId });
    const created = await processMessage(api, m, async (client) => {
      // Since S2-05 the API creates jobs only through `create_job`.
      expect(await createJob(client, { ownerId: "user-1", jobId, policyId: "policy-msg", request: {} }))
        .toMatchObject({ status: "created" });
      return { outcome: "ACCEPTED", response: { jobId } };
    });
    expect(created).toEqual({ status: "applied", outcome: "ACCEPTED", response: { jobId } });
    // A message naming a job that does not exist at commit is not recorded.
    const orphan = message({ jobId: "job-missing" });
    expect(await code(processMessage(api, orphan, accept()))).toBe("23503");
    expect(await record(orphan.digest)).toBeUndefined();
  });

  it("refuses an expired message without applying or recording it", async () => {
    const calls = { n: 0 };
    const m = message({ expiresAt: new Date(Date.now() - 1000) });
    expect(await processMessage(api, m, async () => {
      calls.n += 1;
      return { outcome: "ACCEPTED", response: {} };
    })).toEqual({ status: "expired" });
    expect(calls.n).toBe(0);
    expect(await record(m.digest)).toBeUndefined();
  });

  it("refuses a decision it cannot record, and records nothing", async () => {
    // Checked here, before the database's own shape and size checks.
    const bad: [unknown, RegExp][] = [
      [{ outcome: "PROCESSING", response: {} }, /outcome must be/], [{ outcome: "ACCEPTED", response: [] }, /must be an object/],
      [{ outcome: "ACCEPTED", response: null }, /must be an object/], [{ outcome: "ACCEPTED", response: "x" }, /must be an object/],
      [{ outcome: "ACCEPTED", response: { privateKey: "x" } }, /must not contain/],
      [{ outcome: "REJECTED", response: { detail: { api_key: "x" } } }, /must not contain/],
      [{ outcome: "ACCEPTED", response: { list: [{ Authorization: "Bearer x" }] } }, /must not contain/],
      [{ outcome: "ACCEPTED", response: { "wire-transaction": "AQ" } }, /must not contain/],
      [{ outcome: "ACCEPTED", response: { text: "x".repeat(4000) } }, /too large/]
    ];
    for (const [decision, error] of bad) {
      const m = message();
      await expect(processMessage(api, m, async () => decision as MessageDecision), JSON.stringify(decision).slice(0, 80))
        .rejects.toThrow(error);
      expect(await record(m.digest)).toBeUndefined();
    }
  });

  it("validates the message identity before touching the database", async () => {
    const bad: Partial<InboundMessage>[] = [
      { digest: "A".repeat(64) }, { digest: "ab" }, { nonce: "z".repeat(64) }, { senderId: "bad id" }, { messageId: "-x" },
      { jobId: "bad id" }, { kind: "RECEIPT" as never }, { expiresAt: new Date("nope") }, { expiresAt: "2030-01-01" as never }
    ];
    for (const overrides of bad) {
      await expect(processMessage(api, message(overrides), accept()), JSON.stringify(overrides)).rejects.toThrow(TypeError);
    }
  });

  it("must run inside a transaction and cannot re-enter its own message", async () => {
    await expect(processMessageOnce(api, message(), accept())).rejects.toThrow(/inside a transaction/);
    const m = message();
    await expect(processMessage(api, m, (client) => processMessageOnce(client, m, accept()).then(() => ({ outcome: "ACCEPTED", response: {} }))))
      .rejects.toThrow(/already being processed/);
    expect(await record(m.digest)).toBeUndefined();
  });

  it("undoes exactly its own work when messages nest in one transaction", async () => {
    const jobId = await newJob();
    const outer = message({ jobId });
    const inner = message({ jobId });
    const failed = message({ jobId });
    const earlier = message({ jobId });
    await processMessage(api, earlier, accept());
    const client = await api.connect();
    try {
      await client.query("BEGIN");
      await appendJobEvent(client, jobId, "CALLER_WORK", {});
      await expect(processMessageOnce(client, outer, async (c) => {
        await appendJobEvent(c, jobId, "OUTER_WORK", {});
        // A nested message that applies, a replayed one, and one that fails and is caught.
        expect(await processMessageOnce(c, inner, accept())).toMatchObject({ status: "applied" });
        expect(await processMessageOnce(c, earlier, accept())).toMatchObject({ status: "replayed" });
        await expect(processMessageOnce(c, failed, async () => {
          throw new Error("inner failure");
        })).rejects.toThrow("inner failure");
        throw new Error("outer failure");
      })).rejects.toThrow("outer failure");
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    // Everything inside the outer message is gone; the caller's own work stays.
    for (const m of [outer, inner, failed]) expect(await record(m.digest)).toBeUndefined();
    expect(await eventTypes(jobId)).toEqual(["JOB_CREATED", "CALLER_WORK"]);
  });

  it("returns the stored form of the reply, the same on the first answer and on every replay", async () => {
    const m = message();
    const first = await processMessage(api, m, async () => ({ outcome: "ACCEPTED", response: { at: new Date(0), skipped: undefined } }));
    const replay = await processMessage(api, m, accept());
    expect(first).toStrictEqual({ status: "applied", outcome: "ACCEPTED", response: { at: "1970-01-01T00:00:00.000Z" } });
    expect(replay).toStrictEqual({ ...first, status: "replayed" });
  });

  it("refuses to record an outcome when the record was changed while applying", async () => {
    const m = message();
    await expect(processMessage(api, m, async (client) => {
      await client.query("UPDATE aetherx.messages SET outcome = 'REJECTED', response = '{}' WHERE digest = $1", [m.digest]);
      return { outcome: "ACCEPTED", response: {} };
    })).rejects.toThrow(/changed while it was applied/);
    expect(await record(m.digest)).toBeUndefined();
  });

  it("keeps a finished outcome final and the identity immutable, for every role", async () => {
    const jobId = await newJob();
    const m = message({ jobId });
    await processMessage(api, m, accept({ offerId: "o-1" }));
    for (const set of ["outcome = 'REJECTED'", "response = '{\"offerId\": \"o-2\"}'", "processed_at = now() + interval '1 hour'"]) {
      expect(await code(db.owner.query(`UPDATE aetherx.messages SET ${set} WHERE digest = $1`, [m.digest])), set).toBe("23514");
      expect(await code(api.query(`UPDATE aetherx.messages SET ${set} WHERE digest = $1`, [m.digest])), set).toBe("23514");
    }
    expect(await code(db.owner.query("UPDATE aetherx.messages SET outcome = 'PROCESSING', response = NULL WHERE digest = $1", [m.digest]))).toBe("23514");
    expect(await record(m.digest)).toEqual({ outcome: "ACCEPTED", response: { offerId: "o-1" }, job_id: jobId });

    // While processing, the outcome may be set, but the identity still cannot change.
    const other = await newJob();
    for (const set of [`digest = '${hex()}'`, "sender_id = 'provider-b'", `nonce = '${hex()}'`, "message_id = 'm-x'",
      "kind = 'DELIVER'", `job_id = '${other}'`, "expires_at = expires_at + interval '1 minute'"]) {
      const fresh = message({ jobId });
      const client = await api.connect();
      try {
        await client.query("BEGIN");
        const result = await code(processMessageOnce(client, fresh, async (c) => {
          await c.query(`UPDATE aetherx.messages SET ${set} WHERE digest = $1`, [fresh.digest]);
          return { outcome: "ACCEPTED", response: {} };
        }));
        expect(result, set).toBe("23514");
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    }
  });

  it("commits a record only finished, and keeps it until the message expires", async () => {
    const m = message();
    const insert = (row: InboundMessage, outcome: string, response: string | null) => db.owner.query(
      `INSERT INTO aetherx.messages (digest, sender_id, nonce, message_id, kind, expires_at, outcome, response)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [row.digest, row.senderId, row.nonce, row.messageId, row.kind, row.expiresAt, outcome, response]);
    // An unfinished record cannot commit, even for the schema owner.
    expect(await code(insert(m, "PROCESSING", null))).toBe("23514");
    expect(await record(m.digest)).toBeUndefined();
    // A record starts processing; it is not inserted already finished, and not once the message expired.
    expect(await code(insert(m, "ACCEPTED", "{}"))).toBe("23514");
    await db.owner.query("BEGIN");
    const expired = await code(insert(message({ expiresAt: new Date(Date.now() - 1000) }), "PROCESSING", null));
    await db.owner.query("ROLLBACK");
    expect(expired).toBe("23514");
    // The response exists exactly when finished, and is a small object.
    await db.owner.query("BEGIN");
    await insert(m, "PROCESSING", null);
    expect(await code(db.owner.query("UPDATE aetherx.messages SET outcome = 'ACCEPTED' WHERE digest = $1", [m.digest]))).toBe("23514");
    await db.owner.query("ROLLBACK");
    for (const response of ["[]", JSON.stringify({ text: "x".repeat(4000) })]) {
      await db.owner.query("BEGIN");
      await insert(m, "PROCESSING", null);
      expect(await code(db.owner.query("UPDATE aetherx.messages SET outcome = 'ACCEPTED', response = $2 WHERE digest = $1", [m.digest, response])))
        .toBe("23514");
      await db.owner.query("ROLLBACK");
    }
    expect(await code(insert(m, "PROCESSING", '{"early": true}'))).toBe("23514");

    // Deleting: the API cannot; the owner only after expiry, when the message can no longer be accepted.
    const live = message();
    await ownerRecord(live);
    expect(await code(api.query("DELETE FROM aetherx.messages WHERE digest = $1", [live.digest]))).toBe("42501");
    expect(await code(db.owner.query("DELETE FROM aetherx.messages WHERE digest = $1", [live.digest]))).toBe("23514");
    const brief = message({ expiresAt: new Date(Date.now() + 1500) });
    await ownerRecord(brief, "REJECTED");
    expect(await processMessage(api, brief, accept())).toMatchObject({ status: "replayed", outcome: "REJECTED" });
    await sleep(1600);
    await db.owner.query("DELETE FROM aetherx.messages WHERE digest = $1", [brief.digest]);
    // Once removed, the expired message is still refused rather than applied again.
    expect(await processMessage(api, brief, accept())).toEqual({ status: "expired" });
  });

  it("is not available to the payment worker or providers", async () => {
    const m = message();
    expect(await code(processMessage(worker, m, accept()))).toBe("42501");
    expect(await code(processMessage(provider, m, accept()))).toBe("42501");
    expect(await code(worker.query("SELECT 1 FROM aetherx.messages"))).toBe("42501");
    expect(await code(provider.query("SELECT 1 FROM aetherx.messages"))).toBe("42501");
    expect(await record(m.digest)).toBeUndefined();
  });
});

