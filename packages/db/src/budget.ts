/**
 * S2-08: atomic budget reservation, for the API role (`aetherx_api`).
 * `aetherx.reserve_budget` (migration 0013) rechecks the accepted job and its
 * policy under the job and policy row locks, reserves the job amount, and moves
 * the job to WORKING in one transaction, so concurrent reservations cannot
 * spend the same remaining budget. Paid work is dispatched only after this.
 */
import type { ClientBase } from "pg";

type Queryable = Pick<ClientBase, "query">;

const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export const RESERVATION_REFUSALS = [
  "job-missing", "job-not-accepted", "policy-revoked", "policy-not-valid", "policy-changed", "over-cap", "not-allowed",
  "insufficient-budget"
] as const;
export type ReservationRefusal = typeof RESERVATION_REFUSALS[number];

export type BudgetReservation =
  /** Reserved now; the job is WORKING. Amount in base units. */
  | { status: "reserved"; amount: string }
  /** An earlier call reserved it; nothing changed. */
  | { status: "already-reserved"; amount: string }
  /** Nothing was written. `job-missing` also covers another owner's job. */
  | { status: "refused"; reason: ReservationRefusal };

/** Reserves the accepted amount of `ownerId`'s job `jobId` and starts the paid work. */
export async function reserveBudget(db: Queryable, ownerId: string, jobId: string): Promise<BudgetReservation> {
  if (!ENTITY_ID.test(ownerId)) throw new TypeError("ownerId must be an entity identifier");
  if (!ENTITY_ID.test(jobId)) throw new TypeError("jobId must be an entity identifier");
  const { rows } = await db.query<{ reserved: string | null; refusal: string | null }>(
    "SELECT reserved::text, refusal FROM aetherx.reserve_budget($1, $2)", [ownerId, jobId]);
  const row = rows[0];
  if (!row) throw new Error("reserve_budget returned no row");
  if (row.refusal === null && row.reserved !== null) return { status: "reserved", amount: row.reserved };
  if (row.refusal === "already-reserved" && row.reserved !== null) return { status: "already-reserved", amount: row.reserved };
  const reason = RESERVATION_REFUSALS.find((r) => r === row.refusal);
  if (!reason) throw new Error(`reserve_budget returned an unknown result: ${String(row.refusal)}`);
  return { status: "refused", reason };
}
