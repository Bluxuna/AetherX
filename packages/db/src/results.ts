/**
 * S4-06/S4-07: the buyer's validated-result record, for the API role
 * (`aetherx_api`). The caller has verified the provider's signed DELIVER
 * envelope and validated its content (`apps/api/src/result-validation.ts`);
 * this records the outcome once and moves the job, in one transaction:
 * - accepted: WORKING -> DELIVERED -> RESULT_VALIDATED, so S2-09 may later
 *   authorize signing;
 * - rejected: the job ends RESULT_REJECTED and its reservation is released
 *   (no signing authorization can exist before RESULT_VALIDATED).
 * Migration 0016 copies the binding from the stored agreement and refuses a
 * DELIVERED or RESULT_VALIDATED job without an accepted result, for every
 * role. A timeout or provider error is not recorded here: the job stays
 * WORKING with its reservation held, and the idempotent dispatch can retry.
 *
 * Lock order note: a rejection takes the job (result insert) before the
 * reservation (release). A concurrent release of the same job can therefore
 * deadlock; PostgreSQL then aborts one transaction, which leaves nothing
 * behind and can be retried.
 */
import type { ClientBase, Pool } from "pg";
import { appendJobEvent, transitionJobState } from "./work.js";

const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const REASON = /^[a-z][a-z0-9-]{0,63}$/;
const SCHEMA_VERSION = /^[a-z0-9-]{1,32}:v[1-9][0-9]{0,3}$/;
const MAX_RESULT_BYTES = 65_536;

export const RESULT_REFUSALS = ["job-missing", "job-not-working", "different-delivery"] as const;
export type ResultRefusal = typeof RESULT_REFUSALS[number];

export interface DeliveryBinding {
  providerId: string;
  agreementHash: string;
  inputHash: string;
  outputSchemaVersion: string;
  offerVersion: number;
}

export type ResultOutcome =
  | { accepted: true; result: Record<string, unknown> }
  /** `result` is what the provider sent when it was a JSON object; otherwise omit it. */
  | { accepted: false; reason: string; result?: Record<string, unknown> };

export type ResultRecording =
  | { status: "validated"; resultHash: string }
  | { status: "rejected"; reason: string; released: string | null }
  /** This delivery was already recorded; nothing changed. */
  | { status: "existing"; outcome: "ACCEPTED" | "REJECTED" }
  /** Nothing was written. `job-missing` also covers another owner's job. */
  | { status: "refused"; reason: ResultRefusal };

function check(value: unknown, pattern: RegExp, name: string): void {
  if (typeof value !== "string" || !pattern.test(value)) throw new TypeError(`${name} is malformed`);
}

function plainObject(value: unknown, name: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${name} must be a JSON object`);
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_RESULT_BYTES) throw new RangeError(`${name} is too large`);
  return value as Record<string, unknown>;
}

/** Records the validation outcome of `ownerId`'s working job and moves it. */
export async function recordResult(pool: Pool, input: {
  ownerId: string; jobId: string; delivery: DeliveryBinding; deliveryDigest: string; outcome: ResultOutcome;
}): Promise<ResultRecording> {
  check(input.ownerId, ENTITY_ID, "ownerId");
  check(input.jobId, ENTITY_ID, "jobId");
  check(input.delivery.providerId, ENTITY_ID, "providerId");
  check(input.delivery.agreementHash, SHA256_HEX, "agreementHash");
  check(input.delivery.inputHash, SHA256_HEX, "inputHash");
  check(input.delivery.outputSchemaVersion, SCHEMA_VERSION, "outputSchemaVersion");
  check(input.deliveryDigest, SHA256_HEX, "deliveryDigest");
  if (!Number.isSafeInteger(input.delivery.offerVersion) || input.delivery.offerVersion < 1) throw new RangeError("offerVersion must be positive");
  const accepted = input.outcome.accepted;
  const result = accepted ? plainObject(input.outcome.result, "result")
    : input.outcome.result === undefined ? {} : plainObject(input.outcome.result, "result");
  if (!accepted) check(input.outcome.reason, REASON, "reason");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const recording = await record(client, input, accepted, result);
    await client.query(recording.status === "refused" ? "ROLLBACK" : "COMMIT");
    return recording;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function record(client: ClientBase, input: Parameters<typeof recordResult>[1], accepted: boolean,
  result: Record<string, unknown>): Promise<ResultRecording> {
  const job = await client.query<{ state: string }>(
    "SELECT state FROM aetherx.jobs WHERE id = $1 AND owner_id = $2 FOR UPDATE", [input.jobId, input.ownerId]);
  if (!job.rows[0]) return { status: "refused", reason: "job-missing" };
  const existing = await client.query<{ delivery_digest: string; verifier_outcome: "ACCEPTED" | "REJECTED" }>(
    "SELECT delivery_digest, verifier_outcome FROM aetherx.results WHERE job_id = $1", [input.jobId]);
  const previous = existing.rows[0];
  if (previous) {
    return previous.delivery_digest === input.deliveryDigest
      ? { status: "existing", outcome: previous.verifier_outcome } : { status: "refused", reason: "different-delivery" };
  }
  if (job.rows[0].state !== "WORKING") return { status: "refused", reason: "job-not-working" };

  const reason = input.outcome.accepted ? null : input.outcome.reason;
  const inserted = await client.query<{ result_hash: string }>(
    `INSERT INTO aetherx.results (job_id, result, result_hash, verifier_outcome, provider_id, agreement_hash, input_hash,
        output_schema_version, offer_version, delivery_digest, rejection)
     VALUES ($1, $2::jsonb, repeat('0', 64), $3, $4, $5, $6, $7, $8, $9, $10) RETURNING result_hash`,
    [input.jobId, JSON.stringify(result), accepted ? "ACCEPTED" : "REJECTED", input.delivery.providerId,
      input.delivery.agreementHash, input.delivery.inputHash, input.delivery.outputSchemaVersion,
      input.delivery.offerVersion, input.deliveryDigest, reason]);
  const resultHash = inserted.rows[0]?.result_hash ?? "";

  if (accepted) {
    const delivered = await transitionJobState(client, {
      jobId: input.jobId, ownerId: input.ownerId, from: "WORKING", to: "DELIVERED", evidence: { deliveryBoundToAgreement: true }
    });
    const validated = delivered !== null && await transitionJobState(client, {
      jobId: input.jobId, ownerId: input.ownerId, from: "DELIVERED", to: "RESULT_VALIDATED", evidence: { resultAccepted: true }
    });
    if (validated === null || validated === false) throw new Error("job changed while its result was recorded");
    await appendJobEvent(client, input.jobId, "RESULT_ACCEPTED", { resultHash, providerId: input.delivery.providerId });
    return { status: "validated", resultHash };
  }
  await appendJobEvent(client, input.jobId, "RESULT_REJECTED", { reason, providerId: input.delivery.providerId });
  const { rows } = await client.query<{ released: string | null; refusal: string | null }>(
    "SELECT released::text, refusal FROM aetherx.release_reservation_for($1, $2, 'RESULT_REJECTED')", [input.ownerId, input.jobId]);
  if (rows[0]?.refusal !== null && rows[0]?.refusal !== "already-released") {
    throw new Error(`the rejected job's reservation was not released: ${String(rows[0]?.refusal)}`);
  }
  return { status: "rejected", reason: reason ?? "", released: rows[0]?.released ?? null };
}
