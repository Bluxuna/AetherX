/**
 * S2-07: an accepted job maps to one stable provider task and one buyer
 * dispatch; repeats, restarts, and concurrent calls never create a second
 * one; provider task states only move forward; and providers cannot read
 * buyer policies, jobs, or payment records. Runs as LOGIN members of the real
 * roles against an actual PostgreSQL server. Skipped without
 * AETHERX_TEST_DATABASE_URL (CI always sets it).
 */
import { createHash } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MAX_TASK_RESULT_BYTES, acceptTask, getDispatch, getTask, recordDispatch, recordDispatchTask, releaseReservation,
  transitionJobState, updateTaskState
} from "../src/index.js";
import type { ProviderTaskState } from "../src/index.js";
import { ADDRESS, TEST_ADMIN_URL, createTestDatabase, seedAcceptedResult, seedValidatedJob, withTriggersDisabled } from "./test-database.js";
import type { TestDatabase } from "./test-database.js";

let db: TestDatabase;
let api: pg.Pool;
let worker: pg.Pool;
let provider: pg.Pool;
let counter = 0;
const next = (prefix: string): string => `${prefix}${(counter += 1)}`;
const digest = (text: string): string => createHash("sha256").update(text).digest("hex");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DELIVERY = { kind: "DELIVER", envelope: { jobId: "job-x", result: { title: "Mug" } }, signature: "c2ln" };

/** A fresh pool for the same login: a restarted process with no in-memory state. */
const reopen = (pool: pg.Pool): pg.Pool => new pg.Pool({ connectionString: pool.options.connectionString, max: 4 });

/** A job of `user-1` with its accepted agreement and a held reservation, moved to `state`. */
async function seedJob(state = "WORKING"): Promise<{ jobId: string; agreementHash: string }> {
  const jobId = next("job-d");
  const bytes = Buffer.from(JSON.stringify({ jobId, providerId: "provider-a", amount: "2500000" }));
  const agreementHash = createHash("sha256").update(bytes).digest("hex");
  await seedValidatedJob(db.owner, { jobId, agreementBytes: bytes, agreementHash, amount: "2500000",
    mint: ADDRESS[0], recipientOwner: ADDRESS[1], recipientTokenAccount: ADDRESS[2] });
  // Seeds only the state; S4-06 results are not what these tests check.
  await withTriggersDisabled(db.owner, [["jobs", "jobs_require_validated_result"]], "UPDATE aetherx.jobs SET state = $2 WHERE id = $1", [jobId, state]);
  await seedAcceptedResult(db.owner, jobId);
  return { jobId, agreementHash };
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  return "none";
}

async function taskRows(jobId: string): Promise<number> {
  const { rows } = await db.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM aetherx.provider_tasks WHERE job_id = $1", [jobId]);
  return rows[0]?.n ?? -1;
}

/** A task of `provider-a` for a new job, moved to `state` by the owner. */
async function taskIn(state: ProviderTaskState): Promise<{ taskId: string; jobId: string }> {
  const jobId = next("job-p");
  const accepted = await acceptTask(provider, { providerId: "provider-a", jobId, requestDigest: digest(jobId) });
  if (accepted.status !== "created") throw new Error(JSON.stringify(accepted));
  const taskId = accepted.task.taskId;
  if (state !== "SUBMITTED") {
    await db.owner.query("UPDATE aetherx.provider_tasks SET state = $2, result = $3 WHERE task_id = $1",
      [taskId, state, state === "COMPLETED" ? JSON.stringify(DELIVERY) : null]);
  }
  return { taskId, jobId };
}

/** Runs one statement as the owner with one trigger disabled, to build a state the guards now refuse. */
async function withoutTrigger(table: string, trigger: string, sql: string, params: unknown[]): Promise<void> {
  await db.owner.query("BEGIN");
  try {
    await db.owner.query(`ALTER TABLE aetherx.${table} DISABLE TRIGGER ${trigger}`);
    await db.owner.query(sql, params);
    await db.owner.query(`ALTER TABLE aetherx.${table} ENABLE TRIGGER ${trigger}`);
    await db.owner.query("COMMIT");
  } catch (error) {
    await db.owner.query("ROLLBACK");
    throw error;
  }
}

/** Working jobs whose reservation is missing, released, for another amount, or on another policy. */
async function unheldReservations(): Promise<{ label: string; jobId: string; agreementHash: string }[]> {
  const other = await seedJob("REQUESTED");
  const cases: [string, string][] = [
    ["missing", "DELETE FROM aetherx.budget_reservations WHERE job_id = $1"],
    ["released", "UPDATE aetherx.budget_reservations SET state = 'RELEASED' WHERE job_id = $1"],
    ["other amount", "UPDATE aetherx.budget_reservations SET amount = 1 WHERE job_id = $1"],
    ["other policy", `UPDATE aetherx.budget_reservations SET policy_id = 'policy-${other.jobId}' WHERE job_id = $1`]
  ];
  const jobs = [];
  for (const [label, sql] of cases) {
    const job = await seedJob();
    await withoutTrigger("budget_reservations", "budget_reservations_guard", sql, [job.jobId]);
    jobs.push({ label, ...job });
  }
  return jobs;
}

async function someoneWaitsForALock(waiting = 1): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const { rows } = await db.owner.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
    if ((rows[0]?.n ?? 0) >= waiting) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("no session waited for a lock");
}

describe.skipIf(!TEST_ADMIN_URL)("S2-07 provider tasks and dispatches (actual database)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    api = db.pool("api");
    worker = db.pool("worker");
    provider = db.pool("provider");
    await db.owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ('user-1', 'Demo'), ('user-2', 'Other')");
  });
  afterAll(async () => {
    await db?.drop();
  });

  describe("provider tasks", () => {
    it("maps a job to one stable task across repeats and a restart", async () => {
      const jobId = next("job-p");
      const request = { providerId: "provider-a", jobId, requestDigest: digest(jobId) };
      const first = await acceptTask(provider, request);
      expect(first).toMatchObject({ status: "created", task: { ...request, state: "SUBMITTED", result: null } });
      if (first.status !== "created") throw new Error("not created");
      const taskId = first.task.taskId;
      expect(taskId).toMatch(UUID);
      // A repeat proposing another id still gets the stored one.
      expect(await acceptTask(provider, request)).toMatchObject({ status: "existing", task: { taskId, state: "SUBMITTED" } });
      expect(await acceptTask(provider, { ...request, taskId: "sdk-task-2" })).toMatchObject({ status: "existing", task: { taskId } });
      await updateTaskState(provider, { providerId: "provider-a", taskId, from: "SUBMITTED", to: "WORKING" });
      await updateTaskState(provider, { providerId: "provider-a", taskId, from: "WORKING", to: "COMPLETED", result: DELIVERY });

      const restarted = reopen(provider);
      try {
        // After a restart the retry replays the stored delivery instead of redoing the work.
        expect(await acceptTask(restarted, { ...request, taskId: "sdk-task-3" }))
          .toMatchObject({ status: "existing", task: { taskId, state: "COMPLETED", result: DELIVERY } });
        expect(await getTask(restarted, "provider-a", taskId)).toMatchObject({ jobId, state: "COMPLETED", result: DELIVERY });
      } finally {
        await restarted.end();
      }
      expect(await taskRows(jobId)).toBe(1);
    });

    it("uses a proposed task id for a new task only", async () => {
      const jobId = next("job-p");
      const created = await acceptTask(provider, { providerId: "provider-a", jobId, requestDigest: digest(jobId), taskId: "sdk:task.1" });
      expect(created).toMatchObject({ status: "created", task: { taskId: "sdk:task.1" } });
      const other = next("job-p");
      expect(await acceptTask(provider, { providerId: "provider-a", jobId: other, requestDigest: digest(other), taskId: "sdk:task.1" }))
        .toEqual({ status: "conflict", reason: "task-id-taken" });
      expect(await taskRows(other)).toBe(0);
    });

    it("refuses the same job with a different request without writing", async () => {
      const { taskId, jobId } = await taskIn("WORKING");
      expect(await acceptTask(provider, { providerId: "provider-a", jobId, requestDigest: digest("changed terms") }))
        .toEqual({ status: "conflict", reason: "different-request" });
      expect(await getTask(provider, "provider-a", taskId)).toMatchObject({ requestDigest: digest(jobId), state: "WORKING" });
      expect(await taskRows(jobId)).toBe(1);
      // The owner cannot add a second task for the job either.
      expect(await code(db.owner.query(`INSERT INTO aetherx.provider_tasks (provider_id, task_id, job_id, request_digest, state)
        VALUES ('provider-a', 'second', $1, $2, 'SUBMITTED')`, [jobId, digest("changed terms")]))).toBe("23505");
    });

    it("creates exactly one task under concurrent accepts", async () => {
      const jobId = next("job-p");
      const results = await Promise.all(Array.from({ length: 6 }, (_, n) => acceptTask(provider, {
        providerId: "provider-a", jobId, requestDigest: digest(jobId), taskId: `race-${jobId}-${n}`
      })));
      expect(results.filter((r) => r.status === "created")).toHaveLength(1);
      expect(results.filter((r) => r.status === "existing")).toHaveLength(5);
      const ids = new Set(results.map((r) => (r.status === "conflict" ? null : r.task.taskId)));
      expect(ids.size).toBe(1);
      expect(await taskRows(jobId)).toBe(1);
    });

    it("keeps each provider's task store separate", async () => {
      const jobId = next("job-p");
      const a = await acceptTask(provider, { providerId: "provider-a", jobId, requestDigest: digest(jobId) });
      const b = await acceptTask(provider, { providerId: "provider-b", jobId, requestDigest: digest("b") });
      expect([a.status, b.status]).toEqual(["created", "created"]);
      if (a.status === "conflict" || b.status === "conflict") throw new Error("conflict");
      expect(await getTask(provider, "provider-b", a.task.taskId)).toBeNull();
      expect(await updateTaskState(provider, { providerId: "provider-b", taskId: a.task.taskId, from: "SUBMITTED", to: "WORKING" }))
        .toEqual({ status: "missing" });
      expect(await getTask(provider, "provider-a", a.task.taskId)).toMatchObject({ state: "SUBMITTED" });
    });

    it("moves a task forward only from the state the caller read", async () => {
      const { taskId } = await taskIn("SUBMITTED");
      const move = (from: ProviderTaskState, to: ProviderTaskState, result?: Record<string, unknown>) =>
        updateTaskState(provider, { providerId: "provider-a", taskId, from, to, ...(result ? { result } : {}) });
      expect(await move("SUBMITTED", "WORKING")).toMatchObject({ status: "updated", task: { state: "WORKING", result: null } });
      expect(await move("SUBMITTED", "CANCELED")).toEqual({ status: "stale", state: "WORKING" });
      expect(await move("WORKING", "COMPLETED", DELIVERY)).toMatchObject({ status: "updated", task: { state: "COMPLETED", result: DELIVERY } });
      expect(await move("WORKING", "FAILED")).toEqual({ status: "stale", state: "COMPLETED" });
      expect(await updateTaskState(provider, { providerId: "provider-a", taskId: "no-such-task", from: "SUBMITTED", to: "WORKING" }))
        .toEqual({ status: "missing" });
      // Direct completion and failure from SUBMITTED are forward steps.
      const direct = await taskIn("SUBMITTED");
      expect(await updateTaskState(provider, { providerId: "provider-a", taskId: direct.taskId, from: "SUBMITTED", to: "COMPLETED", result: DELIVERY }))
        .toMatchObject({ status: "updated" });
      const failed = await taskIn("SUBMITTED");
      expect(await updateTaskState(provider, { providerId: "provider-a", taskId: failed.taskId, from: "SUBMITTED", to: "FAILED" }))
        .toMatchObject({ status: "updated", task: { state: "FAILED", result: null } });
    });

    it("refuses backward, final, and malformed changes before writing", async () => {
      const { taskId } = await taskIn("WORKING");
      const bad = (from: string, to: string, result?: unknown) => updateTaskState(provider, {
        providerId: "provider-a", taskId, from: from as ProviderTaskState, to: to as ProviderTaskState,
        ...(result === undefined ? {} : { result: result as Record<string, unknown> })
      });
      for (const [from, to] of [["WORKING", "SUBMITTED"], ["WORKING", "WORKING"], ["COMPLETED", "FAILED"], ["FAILED", "WORKING"],
        ["CANCELED", "COMPLETED"], ["DONE", "WORKING"], ["WORKING", "DONE"]] as const) {
        await expect(bad(from, to), `${from} -> ${to}`).rejects.toThrow(new TypeError(`provider task cannot move from ${from} to ${to}`));
      }
      await expect(bad("WORKING", "COMPLETED")).rejects.toThrow(TypeError);
      await expect(bad("WORKING", "FAILED", { reason: "x" })).rejects.toThrow(TypeError);
      await expect(bad("WORKING", "COMPLETED", [DELIVERY])).rejects.toThrow(TypeError);
      await expect(bad("WORKING", "COMPLETED", null)).rejects.toThrow(TypeError);
      await expect(bad("WORKING", "COMPLETED", { text: "x".repeat(MAX_TASK_RESULT_BYTES) })).rejects.toThrow(RangeError);
      // Exactly at the bound is accepted.
      const fits = { text: "x".repeat(MAX_TASK_RESULT_BYTES - '{"text":""}'.length) };
      expect(await bad("WORKING", "COMPLETED", fits)).toMatchObject({ status: "updated" });

      const job = next("job-p");
      for (const request of [
        { providerId: "bad id", jobId: job, requestDigest: digest(job) },
        { providerId: "provider-a", jobId: "", requestDigest: digest(job) },
        { providerId: "provider-a", jobId: job, requestDigest: digest(job).toUpperCase() },
        { providerId: "provider-a", jobId: job, requestDigest: "ab" },
        { providerId: "provider-a", jobId: job, requestDigest: digest(job), taskId: "-leading" },
        { providerId: "provider-a", jobId: job, requestDigest: digest(job), taskId: "t".repeat(129) }
      ]) {
        await expect(acceptTask(provider, request), JSON.stringify(request)).rejects.toThrow(TypeError);
      }
      expect(await acceptTask(provider, { providerId: "provider-a", jobId: job, requestDigest: digest(job), taskId: "t".repeat(128) }))
        .toMatchObject({ status: "created" });
      await expect(getTask(provider, "provider-a", "bad id")).rejects.toThrow(TypeError);
      await expect(getTask(provider, "bad id", "t")).rejects.toThrow(TypeError);
      await expect(updateTaskState(provider, { providerId: "provider-a", taskId: "bad id", from: "SUBMITTED", to: "WORKING" }))
        .rejects.toThrow(TypeError);
      await expect(updateTaskState(provider, { providerId: "bad id", taskId, from: "SUBMITTED", to: "WORKING" }))
        .rejects.toThrow(TypeError);
      expect(await taskRows(job)).toBe(1);
    });

    it("validates every input before touching the database", async () => {
      const untouched = { query: () => Promise.reject(new Error("queried")) } as unknown as pg.Pool;
      const task = { providerId: "provider-a", taskId: "task-1", from: "SUBMITTED", to: "WORKING" } as const;
      await expect(updateTaskState(untouched, { ...task, providerId: "bad id" })).rejects.toThrow(TypeError);
      await expect(updateTaskState(untouched, { ...task, taskId: "bad id" })).rejects.toThrow(TypeError);
      await expect(acceptTask(untouched, { providerId: "provider-a", jobId: "job-1", requestDigest: digest("x"), taskId: "bad id" }))
        .rejects.toThrow(TypeError);
      const dispatch = { ownerId: "user-1", jobId: "job-1", taskId: "task-1" };
      for (const bad of [{ ownerId: "bad id" }, { jobId: "bad id" }, { taskId: "bad id" }]) {
        await expect(recordDispatchTask(untouched, { ...dispatch, ...bad }), JSON.stringify(bad)).rejects.toThrow(TypeError);
      }
      await expect(updateTaskState(untouched, task)).rejects.toThrow("queried");
      await expect(recordDispatchTask(untouched, dispatch)).rejects.toThrow("queried");
    });

    it("enforces forward-only states and finality in the database for every role", async () => {
      const set = (taskId: string, clause: string, params: unknown[] = []) =>
        code(db.owner.query(`UPDATE aetherx.provider_tasks SET ${clause} WHERE task_id = $1`, [taskId, ...params]));
      const working = await taskIn("WORKING");
      expect(await set(working.taskId, "state = 'SUBMITTED'")).toBe("AXT01");
      expect(await code(provider.query("UPDATE aetherx.provider_tasks SET state = 'SUBMITTED' WHERE task_id = $1", [working.taskId]))).toBe("AXT01");
      expect(await set(working.taskId, "updated_at = now()")).toBe("none");
      for (const state of ["COMPLETED", "FAILED", "CANCELED"] as const) {
        const done = await taskIn(state);
        for (const to of ["SUBMITTED", "WORKING", "COMPLETED", "FAILED", "CANCELED"].filter((s) => s !== state)) {
          const result = to === "COMPLETED" ? `'${JSON.stringify(DELIVERY)}'` : "NULL";
          expect(await set(done.taskId, `state = '${to}', result = ${result}`), `${state} -> ${to}`).toBe("AXT01");
        }
        expect(await set(done.taskId, "updated_at = now()"), state).toBe("none");
      }
      const completed = await taskIn("COMPLETED");
      expect(await set(completed.taskId, `result = '{"other": true}'`)).toBe("AXT01");
      // Allowed forward steps, for the owner too.
      expect(await set((await taskIn("SUBMITTED")).taskId, "state = 'WORKING'")).toBe("none");
      expect(await set((await taskIn("SUBMITTED")).taskId, "state = 'CANCELED'")).toBe("none");
      expect(await set((await taskIn("WORKING")).taskId, "state = 'FAILED'")).toBe("none");
      expect(await set((await taskIn("WORKING")).taskId, `state = 'COMPLETED', result = '{"a": 1}'`)).toBe("none");
    });

    it("keeps identity immutable, results only with completion, and tasks undeletable", async () => {
      const { taskId, jobId } = await taskIn("WORKING");
      const set = (clause: string, params: unknown[] = []) =>
        code(db.owner.query(`UPDATE aetherx.provider_tasks SET ${clause} WHERE task_id = $1`, [taskId, ...params]));
      expect(await set("job_id = 'job-other'")).toBe("23514");
      expect(await set("request_digest = $2", [digest("other")])).toBe("23514");
      expect(await set("provider_id = 'provider-b'")).toBe("23514");
      expect(await set("task_id = 'renamed'")).toBe("23514");
      expect(await set("created_at = now() - interval '1 day'")).toBe("23514");
      expect(await set(`result = '{"early": true}'`)).toBe("23514");
      expect(await set("state = 'COMPLETED'")).toBe("23514");
      expect(await set("state = 'COMPLETED', result = '[1]'")).toBe("23514");
      expect(await set("state = 'COMPLETED', result = '\"text\"'")).toBe("23514");
      expect(await set("state = 'COMPLETED', result = jsonb_build_object('t', repeat('x', 131072))")).toBe("23514");
      expect(await set("state = 'COMPLETED', result = jsonb_build_object('t', repeat('x', 131000))")).toBe("none");
      expect(await code(db.owner.query("DELETE FROM aetherx.provider_tasks WHERE task_id = $1", [taskId]))).toBe("23514");
      expect(await code(provider.query("DELETE FROM aetherx.provider_tasks WHERE task_id = $1", [taskId]))).toBe("42501");
      expect(await taskRows(jobId)).toBe(1);

      const insert = (state: string, task = next("task-i"), result: string | null = null) => code(db.owner.query(
        `INSERT INTO aetherx.provider_tasks (provider_id, task_id, job_id, request_digest, state, result)
         VALUES ('provider-a', $1, $2, $3, $4, $5)`, [task, next("job-i"), digest(task), state, result]));
      for (const state of ["WORKING", "FAILED", "CANCELED"]) expect(await insert(state), state).toBe("23514");
      expect(await insert("COMPLETED", next("task-i"), JSON.stringify(DELIVERY))).toBe("23514");
      expect(await insert("SUBMITTED", next("task-i"), JSON.stringify(DELIVERY))).toBe("23514");
      expect(await insert("SUBMITTED", "-bad")).toBe("23514");
      expect(await insert("SUBMITTED")).toBe("none");
    });
  });

  describe("buyer dispatches", () => {
    it("binds a working job once to its accepted provider and agreement, across repeats and a restart", async () => {
      const { jobId, agreementHash } = await seedJob();
      const expected = { jobId, providerId: "provider-a", requestDigest: agreementHash, taskId: null };
      expect(await recordDispatch(api, { ownerId: "user-1", jobId })).toEqual({ status: "created", dispatch: expected });
      expect(await recordDispatch(api, { ownerId: "user-1", jobId })).toEqual({ status: "existing", dispatch: expected });
      // The job moves on; a repeat after a restart still returns the same dispatch.
      expect(await transitionJobState(api, { jobId, from: "WORKING", to: "DELIVERED", evidence: { deliveryBoundToAgreement: true } })).toBe(2);
      const restarted = reopen(api);
      try {
        expect(await recordDispatch(restarted, { ownerId: "user-1", jobId })).toEqual({ status: "existing", dispatch: expected });
        expect(await getDispatch(restarted, { ownerId: "user-1", jobId })).toEqual(expected);
      } finally {
        await restarted.end();
      }
      const { rows } = await db.owner.query("SELECT count(*)::int AS n FROM aetherx.dispatches WHERE job_id = $1", [jobId]);
      expect(rows[0]).toEqual({ n: 1 });
    });

    it("records exactly one dispatch under concurrent calls", async () => {
      const { jobId } = await seedJob();
      const results = await Promise.all(Array.from({ length: 6 }, () => recordDispatch(api, { ownerId: "user-1", jobId })));
      expect(results.filter((r) => r.status === "created")).toHaveLength(1);
      expect(results.filter((r) => r.status === "existing")).toHaveLength(5);
    });

    it("refuses jobs that are missing, of another owner, not working, or without a held reservation", async () => {
      expect(await recordDispatch(api, { ownerId: "user-1", jobId: "job-none" })).toEqual({ status: "refused", reason: "job-missing" });
      const owned = await seedJob();
      expect(await recordDispatch(api, { ownerId: "user-2", jobId: owned.jobId })).toEqual({ status: "refused", reason: "job-missing" });
      expect(await recordDispatch(api, { ownerId: "user-1", jobId: owned.jobId })).toMatchObject({ status: "created" });
      // Another owner learns nothing about an existing dispatch either.
      expect(await recordDispatch(api, { ownerId: "user-2", jobId: owned.jobId })).toEqual({ status: "refused", reason: "job-missing" });
      expect(await getDispatch(api, { ownerId: "user-2", jobId: owned.jobId })).toBeNull();

      const refused: string[] = [];
      for (const state of ["OFFER_ACCEPTED", "DELIVERED", "RESULT_VALIDATED"]) {
        const { jobId } = await seedJob(state);
        refused.push(jobId);
        expect(await recordDispatch(api, { ownerId: "user-1", jobId }), state).toEqual({ status: "refused", reason: "job-not-working" });
      }
      const canceled = await seedJob();
      refused.push(canceled.jobId);
      expect(await releaseReservation(api, "user-1", canceled.jobId, "CANCELED")).toMatchObject({ status: "released" });
      expect(await recordDispatch(api, { ownerId: "user-1", jobId: canceled.jobId })).toEqual({ status: "refused", reason: "job-not-working" });

      for (const broken of await unheldReservations()) {
        refused.push(broken.jobId);
        expect(await recordDispatch(api, { ownerId: "user-1", jobId: broken.jobId }), broken.label)
          .toEqual({ status: "refused", reason: "reservation-not-held" });
      }
      const { rows } = await db.owner.query("SELECT job_id FROM aetherx.dispatches WHERE job_id = ANY($1)", [refused]);
      expect(rows).toEqual([]);

      await expect(recordDispatch(api, { ownerId: "bad id", jobId: owned.jobId })).rejects.toThrow(TypeError);
      await expect(recordDispatch(api, { ownerId: "user-1", jobId: "bad id" })).rejects.toThrow(TypeError);
      await expect(getDispatch(api, { ownerId: "user-1", jobId: "bad id" })).rejects.toThrow(TypeError);
      await expect(getDispatch(api, { ownerId: "bad id", jobId: owned.jobId })).rejects.toThrow(TypeError);
    });

    it("records the provider's task id once and refuses a different one", async () => {
      const { jobId } = await seedJob();
      expect(await recordDispatchTask(api, { ownerId: "user-1", jobId, taskId: "task-1" })).toEqual({ status: "missing" });
      await recordDispatch(api, { ownerId: "user-1", jobId });
      expect(await recordDispatchTask(api, { ownerId: "user-2", jobId, taskId: "task-1" })).toEqual({ status: "missing" });
      expect(await recordDispatchTask(api, { ownerId: "user-1", jobId, taskId: "task-1" })).toMatchObject({ status: "recorded", dispatch: { taskId: "task-1" } });
      expect(await recordDispatchTask(api, { ownerId: "user-1", jobId, taskId: "task-1" })).toMatchObject({ status: "existing", dispatch: { taskId: "task-1" } });
      expect(await recordDispatchTask(api, { ownerId: "user-1", jobId, taskId: "task-2" })).toMatchObject({ status: "conflict", dispatch: { taskId: "task-1" } });
      expect(await recordDispatch(api, { ownerId: "user-1", jobId })).toMatchObject({ status: "existing", dispatch: { taskId: "task-1" } });
      await expect(recordDispatchTask(api, { ownerId: "user-1", jobId, taskId: "bad id" })).rejects.toThrow(TypeError);
      await expect(recordDispatchTask(api, { ownerId: "bad id", jobId, taskId: "t" })).rejects.toThrow(TypeError);
      await expect(recordDispatchTask(api, { ownerId: "user-1", jobId: "bad id", taskId: "t" })).rejects.toThrow(TypeError);

      const raced = await seedJob();
      await recordDispatch(api, { ownerId: "user-1", jobId: raced.jobId });
      const results = await Promise.all(Array.from({ length: 6 }, (_, n) =>
        recordDispatchTask(api, { ownerId: "user-1", jobId: raced.jobId, taskId: `race-${n}` })));
      expect(results.filter((r) => r.status === "recorded")).toHaveLength(1);
      expect(results.filter((r) => r.status === "conflict")).toHaveLength(5);
    });

    it("enforces the binding, immutability, and no deletion in the database for every role", async () => {
      const ins = (jobId: string, providerId: string, requestDigest: string, extra = "") => code(db.owner.query(
        `INSERT INTO aetherx.dispatches (job_id, provider_id, request_digest${extra ? ", task_id, task_recorded_at" : ""})
         VALUES ($1, $2, $3${extra})`, [jobId, providerId, requestDigest]));
      const working = await seedJob();
      await db.owner.query(`INSERT INTO aetherx.agents (provider_id, endpoint, public_key_pem, mint, recipient_owner, recipient_token_account)
        VALUES ('provider-b', 'https://provider-b.example/a2a', 'pem', $1, $2, $3) ON CONFLICT DO NOTHING`, [ADDRESS[0], ADDRESS[1], ADDRESS[2]]);
      expect(await ins(working.jobId, "provider-b", working.agreementHash)).toBe("AXD01");
      expect(await ins(working.jobId, "provider-a", digest("other agreement"))).toBe("AXD01");
      expect(await ins(working.jobId, "provider-a", working.agreementHash, ", 'task-1', now()")).toBe("23514");
      const accepted = await seedJob("OFFER_ACCEPTED");
      expect(await ins(accepted.jobId, "provider-a", accepted.agreementHash)).toBe("AXD01");
      for (const broken of await unheldReservations()) {
        expect(await ins(broken.jobId, "provider-a", broken.agreementHash), broken.label).toBe("AXD01");
      }
      expect(await ins(working.jobId, "provider-a", working.agreementHash)).toBe("none");

      const set = (clause: string, params: unknown[] = []) =>
        code(db.owner.query(`UPDATE aetherx.dispatches SET ${clause} WHERE job_id = $1`, [working.jobId, ...params]));
      expect(await set("provider_id = 'provider-b'")).toBe("23514");
      expect(await set("request_digest = $2", [digest("other")])).toBe("23514");
      expect(await set("created_at = now() - interval '1 day'")).toBe("23514");
      expect(await set("task_id = 'task-1'")).toBe("23514");
      expect(await set("task_id = '-task', task_recorded_at = now()")).toBe("23514");
      expect(await set("task_id = 'task-1', task_recorded_at = now()")).toBe("none");
      expect(await set("task_id = 'task-2'")).toBe("23514");
      expect(await set("task_id = NULL, task_recorded_at = NULL")).toBe("23514");
      expect(await set("task_recorded_at = now() - interval '1 hour'")).toBe("23514");
      expect(await code(db.owner.query("DELETE FROM aetherx.dispatches WHERE job_id = $1", [working.jobId]))).toBe("23514");
      expect(await getDispatch(api, { ownerId: "user-1", jobId: working.jobId }))
        .toEqual({ jobId: working.jobId, providerId: "provider-a", requestDigest: working.agreementHash, taskId: "task-1" });
    });

    it("serializes with a reservation release: a release that commits first blocks the dispatch", async () => {
      const { jobId } = await seedJob();
      const client = await api.connect();
      try {
        await client.query("BEGIN");
        expect(await releaseReservation(client, "user-1", jobId, "CANCELED")).toMatchObject({ status: "released" });
        const dispatch = recordDispatch(api, { ownerId: "user-1", jobId });
        await someoneWaitsForALock();
        await client.query("COMMIT");
        expect(await dispatch).toEqual({ status: "refused", reason: "job-not-working" });
      } finally {
        client.release();
      }
      expect(await getDispatch(api, { ownerId: "user-1", jobId })).toBeNull();
    });

    it("takes the reservation before the job, like a release, so the two never deadlock", async () => {
      const { jobId } = await seedJob();
      const holder = await api.connect();
      try {
        // A reader holds the job so the release stops between its reservation and job locks.
        await holder.query("BEGIN");
        await holder.query("SELECT 1 FROM aetherx.jobs WHERE id = $1 FOR SHARE", [jobId]);
        const release = releaseReservation(api, "user-1", jobId, "CANCELED");
        await someoneWaitsForALock();
        const dispatch = recordDispatch(api, { ownerId: "user-1", jobId });
        await someoneWaitsForALock(2);
        await holder.query("COMMIT");
        expect(await release).toMatchObject({ status: "released" });
        expect(await dispatch).toEqual({ status: "refused", reason: "job-not-working" });
      } finally {
        holder.release();
      }
    });

    it("returns the dispatch a concurrent call committed first", async () => {
      const { jobId } = await seedJob();
      const client = await api.connect();
      try {
        await client.query("BEGIN");
        expect(await recordDispatch(client, { ownerId: "user-1", jobId })).toMatchObject({ status: "created" });
        const second = recordDispatch(api, { ownerId: "user-1", jobId });
        await someoneWaitsForALock();
        await client.query("COMMIT");
        expect(await second).toMatchObject({ status: "existing", dispatch: { jobId, providerId: "provider-a" } });
      } finally {
        client.release();
      }
    });

    it("serializes with a job transition: a transition that commits first refuses the dispatch", async () => {
      const { jobId } = await seedJob();
      const client = await api.connect();
      try {
        await client.query("BEGIN");
        expect(await transitionJobState(client, { jobId, from: "WORKING", to: "DELIVERED", evidence: { deliveryBoundToAgreement: true } })).toBe(2);
        const dispatch = recordDispatch(api, { ownerId: "user-1", jobId });
        await someoneWaitsForALock();
        await client.query("COMMIT");
        expect(await dispatch).toEqual({ status: "refused", reason: "job-not-working" });
      } finally {
        client.release();
      }
      expect(await getDispatch(api, { ownerId: "user-1", jobId })).toBeNull();
    });

    it("serializes with a job transition: a dispatch that commits first stands", async () => {
      const { jobId } = await seedJob();
      const client = await api.connect();
      try {
        await client.query("BEGIN");
        expect(await recordDispatch(client, { ownerId: "user-1", jobId })).toMatchObject({ status: "created" });
        const transition = transitionJobState(api, { jobId, from: "WORKING", to: "DELIVERED", evidence: { deliveryBoundToAgreement: true } });
        await someoneWaitsForALock();
        await client.query("COMMIT");
        expect(await transition).toBe(2);
      } finally {
        client.release();
      }
      expect(await getDispatch(api, { ownerId: "user-1", jobId })).toMatchObject({ providerId: "provider-a" });
    });
  });

  it("joins both sides: one dispatch and one provider task per job, also after a restart", async () => {
    const { jobId } = await seedJob();
    const dispatchOnce = async (apiPool: pg.Pool, providerPool: pg.Pool, sdkTaskId: string) => {
      const recorded = await recordDispatch(apiPool, { ownerId: "user-1", jobId });
      if (recorded.status === "refused") throw new Error(recorded.reason);
      const { providerId, requestDigest } = recorded.dispatch;
      const accepted = await acceptTask(providerPool, { providerId, jobId, requestDigest, taskId: sdkTaskId });
      if (accepted.status === "conflict") throw new Error(accepted.reason);
      return { recorded, accepted, task: await recordDispatchTask(apiPool, { ownerId: "user-1", jobId, taskId: accepted.task.taskId }) };
    };
    const first = await dispatchOnce(api, provider, "sdk-1");
    expect(first).toMatchObject({ recorded: { status: "created" }, accepted: { status: "created" }, task: { status: "recorded" } });
    const apiAgain = reopen(api);
    const providerAgain = reopen(provider);
    try {
      const second = await dispatchOnce(apiAgain, providerAgain, "sdk-2");
      expect(second).toMatchObject({
        recorded: { status: "existing" }, accepted: { status: "existing", task: { taskId: "sdk-1" } },
        task: { status: "existing", dispatch: { taskId: "sdk-1" } }
      });
    } finally {
      await apiAgain.end();
      await providerAgain.end();
    }
    expect(await taskRows(jobId)).toBe(1);
  });

  describe("role boundaries", () => {
    it("denies providers every buyer, policy, and payment table and the dispatch function", async () => {
      for (const table of ["policies", "jobs", "payment_intents", "payment_attempts", "budget_reservations", "users", "job_events",
        "sessions", "agents", "offers", "messages", "results", "work_items", "dispatches"]) {
        expect(await code(provider.query(`SELECT 1 FROM aetherx.${table} LIMIT 1`)), table).toBe("42501");
      }
      expect(await code(provider.query("SELECT * FROM aetherx.record_dispatch('job-x', 'user-1')"))).toBe("42501");
      await expect(recordDispatch(provider, { ownerId: "user-1", jobId: "job-x" })).rejects.toMatchObject({ code: "42501" });
    });

    it("keeps the API and the payment worker out of provider task stores", async () => {
      const { taskId } = await taskIn("SUBMITTED");
      for (const pool of [api, worker]) {
        expect(await code(pool.query("SELECT 1 FROM aetherx.provider_tasks LIMIT 1"))).toBe("42501");
        expect(await code(pool.query("UPDATE aetherx.provider_tasks SET state = 'CANCELED' WHERE task_id = $1", [taskId]))).toBe("42501");
        await expect(acceptTask(pool, { providerId: "provider-a", jobId: "job-x", requestDigest: digest("x") })).rejects.toMatchObject({ code: "42501" });
      }
    });

    it("lets the API change dispatches only through record_dispatch and the task id; the worker not at all", async () => {
      const { jobId, agreementHash } = await seedJob();
      expect(await code(api.query("INSERT INTO aetherx.dispatches (job_id, provider_id, request_digest) VALUES ($1, 'provider-a', $2)",
        [jobId, agreementHash]))).toBe("42501");
      await recordDispatch(api, { ownerId: "user-1", jobId });
      expect(await code(api.query("UPDATE aetherx.dispatches SET provider_id = 'provider-b' WHERE job_id = $1", [jobId]))).toBe("42501");
      expect(await code(api.query("UPDATE aetherx.dispatches SET request_digest = $2 WHERE job_id = $1", [jobId, digest("x")]))).toBe("42501");
      expect(await code(api.query("DELETE FROM aetherx.dispatches WHERE job_id = $1", [jobId]))).toBe("42501");
      expect(await code(worker.query("SELECT 1 FROM aetherx.dispatches LIMIT 1"))).toBe("42501");
      expect(await code(worker.query("SELECT * FROM aetherx.record_dispatch($1, 'user-1')", [jobId]))).toBe("42501");
    });
  });
});
