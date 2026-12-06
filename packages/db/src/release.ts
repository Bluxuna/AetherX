/**
 * S2-11: reservation release, for the API role (`aetherx_api`). The rules are
 * in the database (migration 0008) and hold for every role:
 * - before the signing authorization, a canceled, expired, or rejected job
 *   releases its reservation;
 * - after it, only conclusive non-execution of every authorized attempt, with
 *   no further authorization, releases it, and the job becomes `PAYMENT_FAILED`;
 * - an authorized intent without an attempt, and any pending, unknown,
 *   confirmed, or finalized payment, keeps the reservation;
 * - a job cannot end while its reservation is held;
 * - releasing moves only the token amount; network fees stay on the separate
 *   SOL allowance.
 * S2-03: only the job's owner may release (`release_reservation_for`, 0014).
 */
import type { ClientBase } from "pg";

type Queryable = Pick<ClientBase, "query">;

const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** End states that release the reservation. */
export const RELEASE_STATES = ["CANCELED", "EXPIRED", "REJECTED", "RESULT_REJECTED", "PAYMENT_FAILED"] as const;
export type ReleaseState = typeof RELEASE_STATES[number];

export const RELEASE_REFUSALS = [
  "job-missing", "no-reservation", "reservation-spent", "payment-may-execute", "not-authorized", "invalid-transition"
] as const;
export type ReleaseRefusal = typeof RELEASE_REFUSALS[number];

export type ReservationRelease =
  /** Released now; the job is in the requested end state. Amount in base units. */
  | { status: "released"; amount: string }
  /** An earlier call released it; nothing changed. */
  | { status: "already-released"; amount: string }
  /** Nothing was written. */
  | { status: "refused"; reason: ReleaseRefusal };

/** Ends `ownerId`'s job in `endState` and releases its reservation; another owner's job is `job-missing`. */
export async function releaseReservation(db: Queryable, ownerId: string, jobId: string, endState: ReleaseState): Promise<ReservationRelease> {
  if (!ENTITY_ID.test(ownerId)) throw new TypeError("ownerId must be an entity identifier");
  if (!ENTITY_ID.test(jobId)) throw new TypeError("jobId must be an entity identifier");
  if (!(RELEASE_STATES as readonly string[]).includes(endState)) throw new TypeError("endState does not release a reservation");
  const { rows } = await db.query<{ released: string | null; refusal: string | null }>(
    "SELECT released::text, refusal FROM aetherx.release_reservation_for($1, $2, $3)", [ownerId, jobId, endState]);
  const row = rows[0];
  if (!row) throw new Error("release_reservation returned no row");
  if (row.refusal === null && row.released !== null) return { status: "released", amount: row.released };
  if (row.refusal === "already-released" && row.released !== null) return { status: "already-released", amount: row.released };
  const reason = RELEASE_REFUSALS.find((r) => r === row.refusal);
  if (!reason) throw new Error(`release_reservation returned an unknown result: ${String(row.refusal)}`);
  return { status: "refused", reason };
}
