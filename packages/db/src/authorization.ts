/**
 * S2-09: the durable signing authorization and policy revocation, for the API
 * role (`aetherx_api`). Both go through the policy row lock (migration 0006),
 * so whichever commits first decides:
 * - `authorizeSigning` creates the payment intent, the revocation cutoff
 *   (TB-3), only for a `RESULT_VALIDATED` job whose policy, reservation,
 *   allowlists, destination, and exact accepted agreement all still check out;
 * - `revokePolicy` blocks every later authorization, including a new attempt
 *   (`authorize_new_attempt`, migration 0005), but recalls nothing that already
 *   crossed the cutoff.
 * S2-03: each takes the authenticated owner; another owner's job, intent, or
 * policy is treated exactly as a missing one (migration 0014).
 */
import type { ClientBase, Pool } from "pg";
import { enqueueWork } from "./work.js";

type Queryable = Pick<ClientBase, "query">;

const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export const SIGNING_REFUSALS = [
  "job-missing", "job-not-validated", "policy-revoked", "policy-not-valid", "policy-changed", "reservation-not-held",
  "agreement-invalid", "agreement-expired", "over-cap", "not-allowed", "destination-not-allowed"
] as const;
export type SigningRefusal = typeof SIGNING_REFUSALS[number];

export type SigningAuthorization =
  /** The intent was created now; the job is `PAYMENT_PENDING`. */
  | { status: "authorized"; intentId: string }
  /** An earlier call authorized this job; nothing changed. */
  | { status: "already-authorized"; intentId: string }
  /** Nothing was written. */
  | { status: "refused"; reason: SigningRefusal };

function checkId(value: string, name: string): void {
  if (!ENTITY_ID.test(value)) throw new TypeError(`${name} must be an entity identifier`);
}

export async function authorizeSigning(db: Queryable, ownerId: string, jobId: string): Promise<SigningAuthorization> {
  checkId(ownerId, "ownerId");
  checkId(jobId, "jobId");
  const { rows } = await db.query<{ intent_id: string | null; refusal: string | null }>(
    "SELECT intent_id::text, refusal FROM aetherx.authorize_signing_for($1, $2)", [ownerId, jobId]);
  const row = rows[0];
  if (!row) throw new Error("authorize_signing returned no row");
  if (row.refusal === null && row.intent_id !== null) return { status: "authorized", intentId: row.intent_id };
  if (row.refusal === "already-authorized" && row.intent_id !== null) return { status: "already-authorized", intentId: row.intent_id };
  const reason = SIGNING_REFUSALS.find((r) => r === row.refusal);
  if (!reason) throw new Error(`authorize_signing returned an unknown result: ${String(row.refusal)}`);
  return { status: "refused", reason };
}

/** Initial authorization and settlement work commit together, exactly once. */
export async function authorizeSigningAndQueue(pool: Pool, ownerId: string, jobId: string): Promise<SigningAuthorization> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const authorization = await authorizeSigning(client, ownerId, jobId);
    if (authorization.status === "authorized") await enqueueWork(client, { kind: "settle_payment", jobId });
    await client.query("COMMIT");
    return authorization;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

/**
 * Revokes `ownerId`'s policy (permanently). Returns when it was revoked,
 * `alreadyRevoked` if an earlier call did it, or `null` for an unknown policy
 * or another owner's.
 */
export async function revokePolicy(db: Queryable, ownerId: string, policyId: string): Promise<{ revokedAt: Date; alreadyRevoked: boolean } | null> {
  checkId(ownerId, "ownerId");
  checkId(policyId, "policyId");
  const updated = await db.query<{ revoked_at: Date }>(
    `UPDATE aetherx.policies SET revoked_at = clock_timestamp(), updated_at = now()
      WHERE id = $1 AND owner_id = $2 AND revoked_at IS NULL RETURNING revoked_at`, [policyId, ownerId]);
  if (updated.rows[0]) return { revokedAt: updated.rows[0].revoked_at, alreadyRevoked: false };
  const existing = await db.query<{ revoked_at: Date | null }>(
    "SELECT revoked_at FROM aetherx.policies WHERE id = $1 AND owner_id = $2", [policyId, ownerId]);
  const row = existing.rows[0];
  if (!row) return null;
  if (row.revoked_at === null) throw new Error("policy was neither revoked nor revocable");
  return { revokedAt: row.revoked_at, alreadyRevoked: true };
}

export type NewAttemptAuthorization =
  /** One more attempt is authorized; the job awaits payment again. */
  | { status: "authorized"; authorizedAttempts: number }
  /** Nothing changed: no conclusively ended attempt to replace, a payment may still execute, or the job, reservation, or policy no longer allows it. */
  | { status: "refused" };

/**
 * The fresh authorization of one more attempt after conclusive non-execution
 * (S3-08, `aetherx.authorize_new_attempt`), for `ownerId`'s intent only.
 */
export async function authorizeNewAttempt(db: Queryable, ownerId: string, intentId: string): Promise<NewAttemptAuthorization> {
  checkId(ownerId, "ownerId");
  if (!/^[1-9][0-9]{0,18}$/.test(intentId)) throw new TypeError("intentId must be a positive integer string");
  try {
    const { rows } = await db.query<{ n: number }>("SELECT aetherx.authorize_new_attempt_for($1, $2) AS n", [ownerId, intentId]);
    const n = rows[0]?.n;
    if (typeof n !== "number") throw new Error("authorize_new_attempt_for returned no count");
    return { status: "authorized", authorizedAttempts: n };
  } catch (error) {
    if ((error as { code?: string }).code === "AXA03") return { status: "refused" };
    throw error;
  }
}
