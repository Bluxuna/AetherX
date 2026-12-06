/**
 * S2-10: durable work and events.
 *
 * - `transitionJobState` changes a job's state only along the domain
 *   transitions, and only from the state (and revision) the caller read. The
 *   `jobs_state_events` trigger (migration 0007) writes the event in the same
 *   transaction, so a state change and its event commit or roll back together.
 * - `appendJobEvent` adds a redacted event; `listJobEvents` replays them by cursor.
 * - Work items have fenced leases: `claimWork` takes the next due item (or one
 *   whose lease expired) with the next fence; `renewWork`, `completeWork`, and
 *   `failWork` write only while the caller's lease is current.
 * - `processWork` runs the external call with no connection checked out, so no
 *   transaction is open during it, then checks the lease and commits the result
 *   together with finishing the item. A worker that lost its lease discards
 *   its result.
 */
import { transitionJob } from "@aetherx/domain";
import type { JobState, TransitionEvidence } from "@aetherx/domain";
import type { ClientBase, Pool } from "pg";
import { isSecretBearingKey } from "./redaction.js";

type Queryable = Pick<ClientBase, "query">;

const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const WORKER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const WORK_KIND = /^[a-z][a-z0-9_]{0,63}$/;
const EVENT_TYPE = /^[A-Z][A-Z0-9_]{0,63}$/;
const MAX_LEASE_MS = 10 * 60_000;
const MAX_PAYLOAD = 4000;

function checkPattern(value: string, pattern: RegExp, name: string): void {
  if (!pattern.test(value)) throw new TypeError(`${name} is malformed`);
}

function checkDuration(ms: number, name: string, max = MAX_LEASE_MS): void {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > max) throw new RangeError(`${name} must be 1..${max} ms`);
}

/**
 * Moves a job from `from` to `to` (a domain transition with its evidence) if
 * it is still in `from`, and at `expectedRevision` when given. Returns the new
 * revision, or `null` if the job changed meanwhile; nothing is written then.
 */
export async function transitionJobState(db: Queryable, change: {
  jobId: string; from: JobState; to: JobState; evidence?: TransitionEvidence; expectedRevision?: number;
  /** The authenticated owner, for API callers (S2-03); another owner's job then counts as changed. Workers omit it. */
  ownerId?: string;
}): Promise<number | null> {
  checkPattern(change.jobId, ENTITY_ID, "jobId");
  if (change.ownerId !== undefined) checkPattern(change.ownerId, ENTITY_ID, "ownerId");
  transitionJob(change.from, change.to, change.evidence ?? {});
  const { rows } = await db.query<{ revision: number }>(
    `UPDATE aetherx.jobs SET state = $3, revision = revision + 1, updated_at = now()
      WHERE id = $1 AND state = $2 AND ($4::int IS NULL OR revision = $4) AND ($5::text IS NULL OR owner_id = $5) RETURNING revision`,
    [change.jobId, change.from, change.to, change.expectedRevision ?? null, change.ownerId ?? null]);
  return rows[0]?.revision ?? null;
}

function checkRedacted(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => checkRedacted(item, `${path}[${index}]`));
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (isSecretBearingKey(key)) throw new TypeError(`event payload must not contain ${path}.${key}`);
      checkRedacted(item, `${path}.${key}`);
    }
  }
}

/**
 * Appends an event; the database numbers it after the job's last event. Call
 * it inside the transaction that makes the change it describes. The payload
 * must already be redacted: an object of at most 4000 characters without
 * secret-bearing keys.
 */
export async function appendJobEvent(db: Queryable, jobId: string, type: string, payload: Record<string, unknown> = {}): Promise<void> {
  checkPattern(jobId, ENTITY_ID, "jobId");
  checkPattern(type, EVENT_TYPE, "event type");
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) throw new TypeError("event payload must be an object");
  checkRedacted(payload, "payload");
  const serialized = JSON.stringify(payload);
  if (serialized.length > MAX_PAYLOAD) throw new RangeError("event payload is too large");
  // No RETURNING: the payment worker may append but not read events.
  await db.query("INSERT INTO aetherx.job_events (job_id, seq, type, payload) VALUES ($1, 1, $2, $3::jsonb)", [jobId, type, serialized]);
}

export interface JobEvent { seq: number; type: string; payload: Record<string, unknown>; createdAt: Date }

/** Events of `ownerId`'s job after `afterSeq`, in order (for SSE replay from a cursor); none for another owner's job. */
export async function listJobEvents(db: Queryable, ownerId: string, jobId: string, afterSeq = 0, limit = 100): Promise<JobEvent[]> {
  checkPattern(ownerId, ENTITY_ID, "ownerId");
  checkPattern(jobId, ENTITY_ID, "jobId");
  if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new RangeError("afterSeq must be a non-negative integer");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new RangeError("limit must be 1..1000");
  const { rows } = await db.query<JobEvent>(
    `SELECT e.seq, e.type, e.payload, e.created_at AS "createdAt" FROM aetherx.job_events e
       JOIN aetherx.jobs j ON j.id = e.job_id AND j.owner_id = $4
      WHERE e.job_id = $1 AND e.seq > $2 ORDER BY e.seq LIMIT $3`, [jobId, afterSeq, limit, ownerId]);
  return rows;
}

export interface WorkLease {
  readonly id: string;
  readonly kind: string;
  readonly jobId: string | null;
  readonly owner: string;
  readonly fence: bigint;
  readonly expiresAt: Date;
  /** Claims so far, this one included. */
  readonly attempts: number;
}

interface WorkRow { id: string; kind: string; job_id: string | null; lease_owner: string; fence: string; lease_expires_at: Date; attempts: number }
const toWorkLease = (row: WorkRow): WorkLease => Object.freeze({
  id: row.id, kind: row.kind, jobId: row.job_id, owner: row.lease_owner, fence: BigInt(row.fence),
  expiresAt: row.lease_expires_at, attempts: row.attempts
});
const RETURNING = "RETURNING id::text, kind, job_id, lease_owner, fence::text, lease_expires_at, attempts";
/** The caller's lease is the item's current, unexpired lease. */
const CURRENT = "id = $1 AND state = 'LEASED' AND lease_owner = $2 AND fence = $3 AND lease_expires_at > clock_timestamp()";

/** Adds a pending item; call it inside the transaction that makes the state change needing the work. */
export async function enqueueWork(db: Queryable, item: { kind: string; jobId?: string; notBefore?: Date }): Promise<string> {
  checkPattern(item.kind, WORK_KIND, "work kind");
  if (item.jobId !== undefined) checkPattern(item.jobId, ENTITY_ID, "jobId");
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO aetherx.work_items (kind, job_id, state, not_before)
     VALUES ($1, $2, 'PENDING', coalesce($3::timestamptz, now())) RETURNING id::text`,
    [item.kind, item.jobId ?? null, item.notBefore ?? null]);
  const id = rows[0]?.id;
  if (!id) throw new Error("work item insert returned no row");
  return id;
}

/**
 * Claims the next due item of one of `kinds`: pending and due, or leased with
 * an expired lease. The fence and attempt count increase. `null` if none.
 */
export async function claimWork(db: Queryable, request: { owner: string; kinds: readonly string[]; durationMs: number }): Promise<WorkLease | null> {
  checkPattern(request.owner, WORKER_ID, "lease owner");
  if (request.kinds.length === 0) throw new TypeError("kinds must not be empty");
  for (const kind of request.kinds) checkPattern(kind, WORK_KIND, "work kind");
  checkDuration(request.durationMs, "lease duration");
  const { rows } = await db.query<WorkRow>(
    `UPDATE aetherx.work_items
        SET state = 'LEASED', lease_owner = $1, fence = fence + 1, attempts = attempts + 1,
            lease_expires_at = clock_timestamp() + make_interval(secs => $3::double precision / 1000), updated_at = now()
      WHERE id = (
        SELECT id FROM aetherx.work_items
         WHERE kind = ANY($2)
           AND ((state = 'PENDING' AND not_before <= clock_timestamp())
             OR (state = 'LEASED' AND lease_expires_at <= clock_timestamp()))
         ORDER BY not_before, id LIMIT 1 FOR UPDATE SKIP LOCKED)
      ${RETURNING}`,
    [request.owner, [...request.kinds], request.durationMs]);
  return rows[0] ? toWorkLease(rows[0]) : null;
}

/** Extends a current lease (same fence); `null` if it was lost or expired. */
export async function renewWork(db: Queryable, lease: WorkLease, durationMs: number): Promise<WorkLease | null> {
  checkDuration(durationMs, "lease duration");
  const { rows } = await db.query<WorkRow>(
    `UPDATE aetherx.work_items SET lease_expires_at = clock_timestamp() + make_interval(secs => $4::double precision / 1000), updated_at = now()
      WHERE ${CURRENT} ${RETURNING}`,
    [lease.id, lease.owner, lease.fence.toString(), durationMs]);
  return rows[0] ? toWorkLease(rows[0]) : null;
}

/** Marks the item done if `lease` is still current. Use inside the transaction that records the result. */
export async function completeWork(db: Queryable, lease: WorkLease): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE aetherx.work_items SET state = 'DONE', lease_owner = NULL, lease_expires_at = NULL, updated_at = now() WHERE ${CURRENT}`,
    [lease.id, lease.owner, lease.fence.toString()]);
  return rowCount === 1;
}

/**
 * Gives the item back if `lease` is still current: pending again after
 * `retryAfterMs`, or `FAILED` for good when `retryAfterMs` is omitted.
 */
export async function failWork(db: Queryable, lease: WorkLease, retryAfterMs?: number): Promise<boolean> {
  if (retryAfterMs !== undefined && (!Number.isSafeInteger(retryAfterMs) || retryAfterMs < 0 || retryAfterMs > 24 * 3_600_000)) {
    throw new RangeError("retryAfterMs must be 0..86400000");
  }
  const { rowCount } = await db.query(
    `UPDATE aetherx.work_items
        SET state = CASE WHEN $4::int IS NULL THEN 'FAILED' ELSE 'PENDING' END,
            not_before = CASE WHEN $4::int IS NULL THEN not_before ELSE clock_timestamp() + make_interval(secs => $4::double precision / 1000) END,
            lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
      WHERE ${CURRENT}`,
    [lease.id, lease.owner, lease.fence.toString(), retryAfterMs ?? null]);
  return rowCount === 1;
}

export interface WorkHandler<R> {
  /** The external operation (RPC, provider, model). Runs with no database connection or transaction held. */
  perform(lease: WorkLease): Promise<R>;
  /** Records the result; runs in the transaction that also completes the item, only while the lease is current. */
  commit(client: ClientBase, lease: WorkLease, result: R): Promise<void>;
}

export type WorkOutcome =
  | { status: "idle" }
  | { status: "done"; lease: WorkLease }
  /** The lease was lost during `perform`; its result was discarded and nothing was written. */
  | { status: "lease-lost"; lease: WorkLease }
  | { status: "failed"; lease: WorkLease; retrying: boolean; error: string };

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 200);

/** Claims one item and processes it: external call outside any transaction, then a fenced commit. */
export async function processWork<R>(pool: Pool, options: {
  owner: string; kinds: readonly string[]; durationMs: number; maxAttempts: number; retryAfterMs: number;
}, handler: WorkHandler<R>): Promise<WorkOutcome> {
  if (!Number.isSafeInteger(options.maxAttempts) || options.maxAttempts < 1 || options.maxAttempts > 100) {
    throw new RangeError("maxAttempts must be 1..100");
  }
  const lease = await claimWork(pool, options);
  if (!lease) return { status: "idle" };
  if (lease.attempts > options.maxAttempts) {
    await failWork(pool, lease);
    return { status: "failed", lease, retrying: false, error: "attempts exhausted" };
  }

  let result: R;
  try {
    result = await handler.perform(lease);
  } catch (error) {
    const retrying = lease.attempts < options.maxAttempts;
    await failWork(pool, lease, retrying ? options.retryAfterMs : undefined);
    return { status: "failed", lease, retrying, error: message(error) };
  }

  const client = await pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    // Completing first locks the item and proves the lease is still current.
    if (!(await completeWork(client, lease))) {
      await client.query("ROLLBACK");
      return { status: "lease-lost", lease };
    }
    await handler.commit(client, lease, result);
    await client.query("COMMIT");
    committed = true;
    return { status: "done", lease };
  } catch (error) {
    if (!committed) await client.query("ROLLBACK");
    const retrying = lease.attempts < options.maxAttempts;
    await failWork(pool, lease, retrying ? options.retryAfterMs : undefined);
    return { status: "failed", lease, retrying, error: message(error) };
  } finally {
    client.release();
  }
}
