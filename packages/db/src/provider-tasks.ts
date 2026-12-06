/**
 * S2-07: a provider's A2A task store, for the provider role
 * (`aetherx_provider`), which can read and write nothing else: no users,
 * policies, jobs, reservations, or payment records.
 *
 * - `acceptTask` maps an accepted job to one stable task. The request digest
 *   is the accepted agreement hash, which stays the same across retries (each
 *   retried ACCEPT envelope has a fresh message id and nonce, the agreement
 *   does not). A repeat with the same digest returns the same task, whatever
 *   its state; a different digest for the same job is refused. A repeated
 *   dispatch or a restart therefore never creates a second task for a job.
 * - `updateTaskState` moves a task forward only from the state the caller
 *   read. A COMPLETED task keeps its result (the signed delivery), so a retry
 *   replays it instead of repeating the work.
 * - Migration 0012 enforces the same rules for every role: forward-only
 *   states, final COMPLETED/FAILED/CANCELED, immutable identity, a result only
 *   with COMPLETED, bounded size, and no deletion.
 *
 * Task completion is not result acceptance or payment (architecture §3 A).
 */
import { randomUUID } from "node:crypto";
import type { ClientBase } from "pg";

type Queryable = Pick<ClientBase, "query">;

const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
/** A result is at most one protocol message (`MAX_MESSAGE_BYTES` in `@aetherx/protocol`). */
export const MAX_TASK_RESULT_BYTES = 65_536;

export const PROVIDER_TASK_STATES = ["SUBMITTED", "WORKING", "COMPLETED", "FAILED", "CANCELED"] as const;
export type ProviderTaskState = typeof PROVIDER_TASK_STATES[number];

const NEXT: Record<ProviderTaskState, readonly ProviderTaskState[]> = {
  SUBMITTED: ["WORKING", "COMPLETED", "FAILED", "CANCELED"],
  WORKING: ["COMPLETED", "FAILED", "CANCELED"],
  COMPLETED: [],
  FAILED: [],
  CANCELED: []
};

export interface ProviderTask {
  readonly providerId: string;
  readonly taskId: string;
  readonly jobId: string;
  readonly requestDigest: string;
  readonly state: ProviderTaskState;
  /** Only for COMPLETED. */
  readonly result: Record<string, unknown> | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export type TaskAcceptance =
  /** A new task was created now, `SUBMITTED`. */
  | { status: "created"; task: ProviderTask }
  /** The job already has this task for the same request; nothing changed. */
  | { status: "existing"; task: ProviderTask }
  /**
   * Nothing was written: the job already has a task for a different request,
   * or the proposed task id belongs to another job.
   */
  | { status: "conflict"; reason: "different-request" | "task-id-taken" };

export type TaskUpdate =
  | { status: "updated"; task: ProviderTask }
  /** The task is no longer in `from`; nothing was written. */
  | { status: "stale"; state: ProviderTaskState }
  | { status: "missing" };

interface TaskRow {
  provider_id: string; task_id: string; job_id: string; request_digest: string; state: ProviderTaskState;
  result: Record<string, unknown> | null; created_at: Date; updated_at: Date;
}
const COLUMNS = "provider_id, task_id, job_id, request_digest, state, result, created_at, updated_at";
const toTask = (row: TaskRow): ProviderTask => Object.freeze({
  providerId: row.provider_id, taskId: row.task_id, jobId: row.job_id, requestDigest: row.request_digest,
  state: row.state, result: row.result, createdAt: row.created_at, updatedAt: row.updated_at
});

function checkPattern(value: unknown, pattern: RegExp, name: string): void {
  if (typeof value !== "string" || !pattern.test(value)) throw new TypeError(`${name} is malformed`);
}

/** Returns the JSON text of a result: a plain object within the size bound. */
function serializeResult(result: unknown): string {
  if (result === null || typeof result !== "object" || Array.isArray(result)) throw new TypeError("task result must be an object");
  const serialized = JSON.stringify(result);
  if (Buffer.byteLength(serialized, "utf8") > MAX_TASK_RESULT_BYTES) throw new RangeError("task result is too large");
  return serialized;
}

/**
 * Creates the job's task, or returns the one it already has. `taskId` is the
 * id to use for a new task (default: a random UUID); a repeat returns the
 * stored id whatever is proposed.
 */
export async function acceptTask(db: Queryable, request: {
  providerId: string; jobId: string; requestDigest: string; taskId?: string;
}): Promise<TaskAcceptance> {
  checkPattern(request.providerId, ENTITY_ID, "providerId");
  checkPattern(request.jobId, ENTITY_ID, "jobId");
  checkPattern(request.requestDigest, SHA256_HEX, "requestDigest");
  const proposed = request.taskId ?? randomUUID();
  checkPattern(proposed, TASK_ID, "taskId");
  // DO NOTHING covers both keys, so concurrent accepts of one job create one task.
  const inserted = await db.query<TaskRow>(
    `INSERT INTO aetherx.provider_tasks (provider_id, task_id, job_id, request_digest, state)
     VALUES ($1, $2, $3, $4, 'SUBMITTED') ON CONFLICT DO NOTHING RETURNING ${COLUMNS}`,
    [request.providerId, proposed, request.jobId, request.requestDigest]);
  if (inserted.rows[0]) return { status: "created", task: toTask(inserted.rows[0]) };
  const existing = await db.query<TaskRow>(
    `SELECT ${COLUMNS} FROM aetherx.provider_tasks WHERE provider_id = $1 AND job_id = $2`, [request.providerId, request.jobId]);
  const row = existing.rows[0];
  if (!row) return { status: "conflict", reason: "task-id-taken" };
  if (row.request_digest !== request.requestDigest) return { status: "conflict", reason: "different-request" };
  return { status: "existing", task: toTask(row) };
}

/**
 * Moves the provider's task from `from` to `to` (a forward step) if it is
 * still in `from`. A `result` object is required for `COMPLETED` and refused
 * otherwise.
 */
export async function updateTaskState(db: Queryable, change: {
  providerId: string; taskId: string; from: ProviderTaskState; to: ProviderTaskState; result?: Record<string, unknown>;
}): Promise<TaskUpdate> {
  checkPattern(change.providerId, ENTITY_ID, "providerId");
  checkPattern(change.taskId, TASK_ID, "taskId");
  if (!Object.hasOwn(NEXT, change.from) || !NEXT[change.from].includes(change.to)) {
    throw new TypeError(`provider task cannot move from ${String(change.from)} to ${String(change.to)}`);
  }
  if ((change.to === "COMPLETED") !== (change.result !== undefined)) {
    throw new TypeError("a result is given exactly when the task completes");
  }
  const result = change.result === undefined ? null : serializeResult(change.result);
  const updated = await db.query<TaskRow>(
    `UPDATE aetherx.provider_tasks SET state = $4, result = $5::jsonb, updated_at = now()
      WHERE provider_id = $1 AND task_id = $2 AND state = $3 RETURNING ${COLUMNS}`,
    [change.providerId, change.taskId, change.from, change.to, result]);
  if (updated.rows[0]) return { status: "updated", task: toTask(updated.rows[0]) };
  const current = await getTask(db, change.providerId, change.taskId);
  return current ? { status: "stale", state: current.state } : { status: "missing" };
}

/** The provider's own task, or `null`. */
export async function getTask(db: Queryable, providerId: string, taskId: string): Promise<ProviderTask | null> {
  checkPattern(providerId, ENTITY_ID, "providerId");
  checkPattern(taskId, TASK_ID, "taskId");
  const { rows } = await db.query<TaskRow>(
    `SELECT ${COLUMNS} FROM aetherx.provider_tasks WHERE provider_id = $1 AND task_id = $2`, [providerId, taskId]);
  return rows[0] ? toTask(rows[0]) : null;
}
