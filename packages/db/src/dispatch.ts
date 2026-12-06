/**
 * S2-07: the buyer's dispatch record, for the API role (`aetherx_api`).
 *
 * - `recordDispatch` binds the owner's job, once, to its accepted provider and
 *   agreement hash (the request digest the provider stores for its task). It
 *   needs the job `WORKING` with its reservation held, which the domain allows
 *   only with a reservation (`budgetReserved`). A repeat, also after a
 *   restart, returns the same dispatch, so the job is never sent to another
 *   provider or under another agreement. Record it before the provider call
 *   (in the transaction that enqueues the dispatch work item, S2-10) and make
 *   the call with no transaction open.
 * - `recordDispatchTask` stores the provider's task id once. A different id
 *   later means the provider reported a second task for the job: it is
 *   refused, never accepted as another chargeable job.
 * - Migration 0012 enforces the binding, the state and reservation checks,
 *   immutability, and no deletion for every role. Every function takes the
 *   authenticated owner and treats another owner's job as missing.
 *
 * A provider's task state is never evidence for the buyer's job, result, or
 * payment states.
 */
import type { ClientBase } from "pg";

type Queryable = Pick<ClientBase, "query">;

const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const DISPATCH_REFUSALS = ["job-missing", "job-not-working", "reservation-not-held"] as const;
export type DispatchRefusal = typeof DISPATCH_REFUSALS[number];

export interface Dispatch {
  readonly jobId: string;
  readonly providerId: string;
  /** The accepted agreement hash. */
  readonly requestDigest: string;
  /** The provider's A2A task id, once recorded. */
  readonly taskId: string | null;
}

export type DispatchRecord =
  /** Recorded now. */
  | { status: "created"; dispatch: Dispatch }
  /** An earlier call recorded it; nothing changed. */
  | { status: "existing"; dispatch: Dispatch }
  /** Nothing was written. */
  | { status: "refused"; reason: DispatchRefusal };

export type DispatchTaskRecord =
  | { status: "recorded"; dispatch: Dispatch }
  /** The same id was already recorded; nothing changed. */
  | { status: "existing"; dispatch: Dispatch }
  /** Another id is recorded for this job; nothing was written. */
  | { status: "conflict"; dispatch: Dispatch }
  /** No dispatch of this owner's job. */
  | { status: "missing" };

function checkPattern(value: unknown, pattern: RegExp, name: string): void {
  if (typeof value !== "string" || !pattern.test(value)) throw new TypeError(`${name} is malformed`);
}

export async function recordDispatch(db: Queryable, request: { ownerId: string; jobId: string }): Promise<DispatchRecord> {
  checkPattern(request.ownerId, ENTITY_ID, "ownerId");
  checkPattern(request.jobId, ENTITY_ID, "jobId");
  const { rows } = await db.query<{
    provider: string | null; digest: string | null; task: string | null; created: boolean | null; refusal: string | null;
  }>("SELECT provider, digest, task, created, refusal FROM aetherx.record_dispatch($1, $2)", [request.jobId, request.ownerId]);
  const row = rows[0];
  if (!row) throw new Error("record_dispatch returned no row");
  if (row.refusal === null && row.provider !== null && row.digest !== null && row.created !== null) {
    const dispatch: Dispatch = Object.freeze({ jobId: request.jobId, providerId: row.provider, requestDigest: row.digest, taskId: row.task });
    return { status: row.created ? "created" : "existing", dispatch };
  }
  const reason = DISPATCH_REFUSALS.find((r) => r === row.refusal);
  if (!reason) throw new Error(`record_dispatch returned an unknown result: ${String(row.refusal)}`);
  return { status: "refused", reason };
}

interface DispatchRow { job_id: string; provider_id: string; request_digest: string; task_id: string | null }
const toDispatch = (row: DispatchRow): Dispatch => Object.freeze({
  jobId: row.job_id, providerId: row.provider_id, requestDigest: row.request_digest, taskId: row.task_id
});
const OWNED = "FROM aetherx.dispatches d JOIN aetherx.jobs j ON j.id = d.job_id WHERE d.job_id = $1 AND j.owner_id = $2";
const RETURNED = "d.job_id, d.provider_id, d.request_digest, d.task_id";

/** The dispatch of the owner's job, or `null`. */
export async function getDispatch(db: Queryable, request: { ownerId: string; jobId: string }): Promise<Dispatch | null> {
  checkPattern(request.ownerId, ENTITY_ID, "ownerId");
  checkPattern(request.jobId, ENTITY_ID, "jobId");
  const { rows } = await db.query<DispatchRow>(`SELECT ${RETURNED} ${OWNED}`, [request.jobId, request.ownerId]);
  return rows[0] ? toDispatch(rows[0]) : null;
}

/** Records the provider's task id for the owner's dispatched job, once. */
export async function recordDispatchTask(db: Queryable, request: {
  ownerId: string; jobId: string; taskId: string;
}): Promise<DispatchTaskRecord> {
  checkPattern(request.ownerId, ENTITY_ID, "ownerId");
  checkPattern(request.jobId, ENTITY_ID, "jobId");
  checkPattern(request.taskId, TASK_ID, "taskId");
  const updated = await db.query<DispatchRow>(
    `UPDATE aetherx.dispatches d SET task_id = $3, task_recorded_at = now()
       FROM aetherx.jobs j
      WHERE d.job_id = $1 AND j.id = d.job_id AND j.owner_id = $2 AND d.task_id IS NULL
      RETURNING ${RETURNED}`,
    [request.jobId, request.ownerId, request.taskId]);
  if (updated.rows[0]) return { status: "recorded", dispatch: toDispatch(updated.rows[0]) };
  const current = await getDispatch(db, request);
  if (!current) return { status: "missing" };
  return { status: current.taskId === request.taskId ? "existing" : "conflict", dispatch: current };
}
