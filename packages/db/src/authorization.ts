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
 */
import type { ClientBase } from "pg";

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

export async function authorizeSigning(db: Queryable, jobId: string): Promise<SigningAuthorization> {
  checkId(jobId, "jobId");
  const { rows } = await db.query<{ intent_id: string | null; refusal: string | null }>(
    "SELECT intent_id::text, refusal FROM aetherx.authorize_signing($1)", [jobId]);
  const row = rows[0];
  if (!row) throw new Error("authorize_signing returned no row");
  if (row.refusal === null && row.intent_id !== null) return { status: "authorized", intentId: row.intent_id };
  if (row.refusal === "already-authorized" && row.intent_id !== null) return { status: "already-authorized", intentId: row.intent_id };
  const reason = SIGNING_REFUSALS.find((r) => r === row.refusal);
  if (!reason) throw new Error(`authorize_signing returned an unknown result: ${String(row.refusal)}`);
  return { status: "refused", reason };
}

/**
 * Revokes a policy (permanently). Returns when it was revoked, `alreadyRevoked`
 * if an earlier call did it, or `null` for an unknown policy.
 */
export async function revokePolicy(db: Queryable, policyId: string): Promise<{ revokedAt: Date; alreadyRevoked: boolean } | null> {
  checkId(policyId, "policyId");
  const updated = await db.query<{ revoked_at: Date }>(
    `UPDATE aetherx.policies SET revoked_at = clock_timestamp(), updated_at = now()
      WHERE id = $1 AND revoked_at IS NULL RETURNING revoked_at`, [policyId]);
  if (updated.rows[0]) return { revokedAt: updated.rows[0].revoked_at, alreadyRevoked: false };
  const existing = await db.query<{ revoked_at: Date | null }>("SELECT revoked_at FROM aetherx.policies WHERE id = $1", [policyId]);
  const row = existing.rows[0];
  if (!row) return null;
  if (row.revoked_at === null) throw new Error("policy was neither revoked nor revocable");
  return { revokedAt: row.revoked_at, alreadyRevoked: true };
}
