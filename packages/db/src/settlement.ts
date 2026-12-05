/**
 * S3-05: settlement persistence for the payment worker (role
 * `aetherx_payment_worker`). Each payment intent carries a fenced lease; a
 * worker persists a signed attempt only while it holds the current, unexpired
 * lease, in one transaction that locks the intent and then the reservation
 * (always in that order). Migration 0003 enforces the same lease rule in the
 * database, so a stale worker cannot store alternative bytes even by writing
 * SQL directly.
 *
 * Signed bytes leave the database only through `loadBroadcastableAttempt`,
 * which returns them to the current lease holder and nobody else. S3-06 adds
 * bounded broadcasting: `reserveBroadcast` commits each send before it happens
 * and `recordBroadcastResult` records what the node answered. S3-07 adds
 * `loadLiveAttempt` and `recordReconciliation`, which record what the network
 * shows for the attempt's signature. S3-08 allows attempt N+1 only after
 * every earlier attempt ended conclusively (`FAILED` or `EXPIRED`) and a fresh
 * authorization raised the intent's `authorized_attempts` to N+1 (migration
 * 0005, `aetherx.authorize_new_attempt`, API role only). Verifying receipt
 * contents (S3-09), final accounting (S3-10), and creating intents at the
 * signing authorization (S2-09) are not here.
 */
import type { ClientBase, Pool } from "pg";

/** States in which an attempt may still execute (matches `payment_attempts_one_live`). */
export const LIVE_ATTEMPT_STATES = ["SIGNED", "BROADCAST", "CONFIRMED", "UNKNOWN"] as const;
/** Intent states a worker may lease: unsettled, or settled but not yet finalized. */
const LEASABLE_INTENT_STATES = ["AUTHORIZED", "PENDING", "CONFIRMED", "UNKNOWN"];
const WORKER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const INTENT_ID = /^[1-9][0-9]{0,18}$/;
const MAX_LEASE_MS = 10 * 60_000;
const LEASE_LOST = "AXL01";
const NOT_AUTHORIZED = "AXA01";
/** Attempt states that ended without executing the transfer. */
const ENDED_ATTEMPT_STATES = ["FAILED", "EXPIRED"];

type Queryable = Pick<ClientBase, "query">;

export interface SettlementLease {
  readonly intentId: string;
  readonly owner: string;
  readonly fence: bigint;
  readonly expiresAt: Date;
}

export interface SettlementContext {
  intentId: string;
  jobId: string;
  intentState: string;
  /** Attempts the intent may have in total: 1, plus one per fresh authorization (S3-08). */
  authorizedAttempts: number;
  agreementHash: string;
  amount: string;
  mint: string;
  recipientTokenAccount: string;
  jobState: string;
  jobProviderId: string | null;
  jobAgreementHash: string | null;
  jobAmount: string | null;
  /** Canonical accepted agreement bytes stored with the job. */
  agreementBytes: Buffer | null;
  reservationState: string | null;
  reservationAmount: string | null;
}

/** Attempt summary without signed bytes. */
export interface AttemptSummary {
  id: string;
  attemptNumber: number;
  signature: string;
  state: string;
}

export interface SignedAttemptInput {
  agreementHash: string;
  signature: string;
  wireTransaction: string;
  blockhash: string;
  lastValidBlockHeight: bigint;
}

export interface BroadcastableAttempt {
  attemptId: string;
  signature: string;
  wireTransaction: string;
  blockhash: string;
  lastValidBlockHeight: bigint;
  state: string;
  /** Sends reserved so far (S3-06). */
  broadcastCount: number;
  /** When the attempt was persisted; the transfer cannot have landed much earlier (S3-08). */
  createdAt: Date;
}

export type SettlementPersistenceReason =
  | "lease-lost" | "intent-not-signable" | "reservation-not-held" | "agreement-mismatch" | "attempt-exists"
  /** Every authorized attempt has been used; another needs fresh authorization (S3-08). */
  | "needs-authorization";

export class SettlementPersistenceError extends Error {
  constructor(readonly reason: SettlementPersistenceReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SettlementPersistenceError";
  }
}

function checkLeaseRequest(intentId: string, owner: string, durationMs: number): void {
  if (!INTENT_ID.test(intentId)) throw new TypeError("intentId must be a positive integer string");
  if (!WORKER_ID.test(owner)) throw new TypeError("lease owner must be a short identifier");
  if (!Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > MAX_LEASE_MS) {
    throw new RangeError(`lease duration must be 1..${MAX_LEASE_MS} ms`);
  }
}

interface LeaseRow { id: string; lease_owner: string; lease_fence: string; lease_expires_at: Date }
const toLease = (row: LeaseRow): SettlementLease =>
  Object.freeze({ intentId: row.id, owner: row.lease_owner, fence: BigInt(row.lease_fence), expiresAt: row.lease_expires_at });

/**
 * Takes the intent's lease if it is free or expired, incrementing the fence.
 * Returns `null` while another worker holds an unexpired lease or the intent
 * is not leasable.
 */
export async function claimSettlementLease(
  db: Queryable, request: { intentId: string; owner: string; durationMs: number }
): Promise<SettlementLease | null> {
  checkLeaseRequest(request.intentId, request.owner, request.durationMs);
  const { rows } = await db.query<LeaseRow>(
    `UPDATE aetherx.payment_intents
        SET lease_owner = $2, lease_fence = lease_fence + 1,
            lease_expires_at = clock_timestamp() + make_interval(secs => $3::double precision / 1000), updated_at = now()
      WHERE id = $1 AND state = ANY($4)
        AND (lease_owner IS NULL OR lease_expires_at <= clock_timestamp())
      RETURNING id::text, lease_owner, lease_fence::text, lease_expires_at`,
    [request.intentId, request.owner, request.durationMs, LEASABLE_INTENT_STATES]);
  return rows[0] ? toLease(rows[0]) : null;
}

/** Extends a lease that is still current; `null` if it was lost or expired. Keeps the fence. */
export async function renewSettlementLease(db: Queryable, lease: SettlementLease, durationMs: number): Promise<SettlementLease | null> {
  checkLeaseRequest(lease.intentId, lease.owner, durationMs);
  const { rows } = await db.query<LeaseRow>(
    `UPDATE aetherx.payment_intents
        SET lease_expires_at = clock_timestamp() + make_interval(secs => $4::double precision / 1000), updated_at = now()
      WHERE id = $1 AND lease_owner = $2 AND lease_fence = $3 AND lease_expires_at > clock_timestamp()
      RETURNING id::text, lease_owner, lease_fence::text, lease_expires_at`,
    [lease.intentId, lease.owner, lease.fence.toString(), durationMs]);
  return rows[0] ? toLease(rows[0]) : null;
}

/** Gives up a lease this worker still holds. The fence stays, so the old lease never becomes current again. */
export async function releaseSettlementLease(db: Queryable, lease: SettlementLease): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE aetherx.payment_intents SET lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
      WHERE id = $1 AND lease_owner = $2 AND lease_fence = $3`,
    [lease.intentId, lease.owner, lease.fence.toString()]);
  return rowCount === 1;
}

/** The intent with the job binding and reservation the worker must recheck before signing. */
export async function readSettlementContext(db: Queryable, intentId: string): Promise<SettlementContext | null> {
  if (!INTENT_ID.test(intentId)) throw new TypeError("intentId must be a positive integer string");
  const { rows } = await db.query<SettlementContext>(
    `SELECT i.id::text AS "intentId", i.job_id AS "jobId", i.state AS "intentState",
            i.authorized_attempts AS "authorizedAttempts", i.agreement_hash AS "agreementHash",
            i.amount::text AS amount, i.mint, i.recipient_token_account AS "recipientTokenAccount",
            j.state AS "jobState", j.provider_id AS "jobProviderId", j.agreement_hash AS "jobAgreementHash", j.amount::text AS "jobAmount",
            j.agreement_bytes AS "agreementBytes",
            r.state AS "reservationState", r.amount::text AS "reservationAmount"
       FROM aetherx.payment_intents i
       JOIN aetherx.jobs j ON j.id = i.job_id
       LEFT JOIN aetherx.budget_reservations r ON r.job_id = i.job_id
      WHERE i.id = $1`, [intentId]);
  return rows[0] ?? null;
}

/** Every attempt of an intent, oldest first, without signed bytes. */
export async function listAttempts(db: Queryable, intentId: string): Promise<AttemptSummary[]> {
  if (!INTENT_ID.test(intentId)) throw new TypeError("intentId must be a positive integer string");
  const { rows } = await db.query<AttemptSummary>(
    `SELECT id::text, attempt_number AS "attemptNumber", signature, state
       FROM aetherx.payment_attempts WHERE intent_id = $1 ORDER BY attempt_number`, [intentId]);
  return rows;
}

const BASE64 = /^[A-Za-z0-9+/]+=*$/;

/**
 * Persists a signed attempt of an intent, before any broadcast. In one
 * transaction: locks the intent and checks the lease is this worker's current
 * one and the intent is still `AUTHORIZED` with the same agreement hash; locks
 * the reservation and checks it is still `RESERVED` for the intent amount;
 * checks every earlier attempt ended (`FAILED`/`EXPIRED`) and an authorization
 * is unused; inserts the next attempt as `SIGNED` under the lease. Migration
 * 0005 enforces the same attempt rule in the database.
 */
export async function persistSignedAttempt(pool: Pool, lease: SettlementLease, attempt: SignedAttemptInput): Promise<AttemptSummary> {
  if (!BASE64.test(attempt.wireTransaction) || attempt.wireTransaction.length > 1700) {
    throw new TypeError("wireTransaction must be base64 of at most 1700 characters");
  }
  if (attempt.lastValidBlockHeight < 0n) throw new RangeError("lastValidBlockHeight must not be negative");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const intent = await client.query<{
      state: string; agreement_hash: string; amount: string; job_id: string; authorized_attempts: number; current: boolean;
    }>(
      `SELECT state, agreement_hash, amount::text, job_id, authorized_attempts,
              (lease_owner = $2 AND lease_fence = $3 AND lease_expires_at > clock_timestamp()) AS current
         FROM aetherx.payment_intents WHERE id = $1 FOR UPDATE`,
      [lease.intentId, lease.owner, lease.fence.toString()]);
    const row = intent.rows[0];
    if (!row?.current) throw new SettlementPersistenceError("lease-lost", "settlement lease is not current");
    if (row.state !== "AUTHORIZED") throw new SettlementPersistenceError("intent-not-signable", `intent is ${row.state}`);
    if (row.agreement_hash !== attempt.agreementHash) {
      throw new SettlementPersistenceError("agreement-mismatch", "signed agreement hash differs from the intent");
    }
    const reservation = await client.query<{ state: string; amount: string }>(
      "SELECT state, amount::text FROM aetherx.budget_reservations WHERE job_id = $1 FOR UPDATE", [row.job_id]);
    const held = reservation.rows[0];
    if (held?.state !== "RESERVED" || held.amount !== row.amount) {
      throw new SettlementPersistenceError("reservation-not-held", "reservation is not held for the intent amount");
    }
    const earlier = await client.query<{ total: number; open: number }>(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE state <> ALL($2))::int AS open
         FROM aetherx.payment_attempts WHERE intent_id = $1`, [lease.intentId, ENDED_ATTEMPT_STATES]);
    const { total = 0, open = 0 } = earlier.rows[0] ?? {};
    if (open > 0) throw new SettlementPersistenceError("attempt-exists", "an earlier attempt may still execute or already settled");
    if (total >= row.authorized_attempts) {
      throw new SettlementPersistenceError("needs-authorization", "every authorized attempt was used; a new one needs fresh authorization");
    }
    const inserted = await client.query<AttemptSummary>(
      `INSERT INTO aetherx.payment_attempts
         (intent_id, attempt_number, signature, wire_transaction, blockhash, last_valid_block_height, state, lease_owner, lease_fence)
       VALUES ($1, $2, $3, $4, $5, $6, 'SIGNED', $7, $8)
       RETURNING id::text, attempt_number AS "attemptNumber", signature, state`,
      [lease.intentId, total + 1, attempt.signature, attempt.wireTransaction, attempt.blockhash,
        attempt.lastValidBlockHeight.toString(), lease.owner, lease.fence.toString()]);
    await client.query("COMMIT");
    const summary = inserted.rows[0];
    if (!summary) throw new Error("attempt insert returned no row");
    return summary;
  } catch (error) {
    await client.query("ROLLBACK");
    if (error instanceof SettlementPersistenceError) throw error;
    const code = (error as { code?: string }).code;
    if (code === LEASE_LOST) throw new SettlementPersistenceError("lease-lost", "settlement lease is not current", { cause: error });
    if (code === NOT_AUTHORIZED) throw new SettlementPersistenceError("needs-authorization", "the database refused an unauthorized attempt", { cause: error });
    if (code === "23505") throw new SettlementPersistenceError("attempt-exists", "a live attempt or this signature already exists", { cause: error });
    throw error;
  } finally {
    client.release();
  }
}

/**
 * The only way to obtain signed bytes for broadcast: the intent's live attempt
 * that may still need submitting, returned only while `lease` is the current,
 * unexpired lease. A worker that lost its lease gets `null`.
 */
export async function loadBroadcastableAttempt(db: Queryable, lease: SettlementLease): Promise<BroadcastableAttempt | null> {
  const { rows } = await db.query<Omit<BroadcastableAttempt, "lastValidBlockHeight"> & { lastValidBlockHeight: string }>(
    `SELECT a.id::text AS "attemptId", a.signature, a.wire_transaction AS "wireTransaction", a.blockhash,
            a.last_valid_block_height::text AS "lastValidBlockHeight", a.state, a.broadcast_count AS "broadcastCount",
            a.created_at AS "createdAt"
       FROM aetherx.payment_intents i
       JOIN aetherx.payment_attempts a ON a.intent_id = i.id
      WHERE i.id = $1 AND i.lease_owner = $2 AND i.lease_fence = $3 AND i.lease_expires_at > clock_timestamp()
        AND a.state IN ('SIGNED', 'BROADCAST', 'UNKNOWN')`,
    [lease.intentId, lease.owner, lease.fence.toString()]);
  const row = rows[0];
  return row ? { ...row, lastValidBlockHeight: BigInt(row.lastValidBlockHeight) } : null;
}

async function inTransaction<T>(pool: Pool, fn: (client: ClientBase) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** Locks the intent and reports whether `lease` is its current, unexpired lease. */
async function lockLease(client: ClientBase, lease: SettlementLease): Promise<{ current: boolean; state: string; jobId: string } | null> {
  const { rows } = await client.query<{ current: boolean; state: string; job_id: string }>(
    `SELECT (lease_owner = $2 AND lease_fence = $3 AND lease_expires_at > clock_timestamp()) AS current, state, job_id
       FROM aetherx.payment_intents WHERE id = $1 FOR UPDATE`,
    [lease.intentId, lease.owner, lease.fence.toString()]);
  const row = rows[0];
  return row ? { current: row.current, state: row.state, jobId: row.job_id } : null;
}

export interface BroadcastLimits {
  /** Sends allowed per attempt, the first included (1–20). */
  maxBroadcasts: number;
  /** Minimum time between sends of the same attempt (0–600000 ms). */
  minIntervalMs: number;
}

export type BroadcastReservation =
  | { status: "reserved"; broadcastNumber: number }
  | { status: "lease-lost" | "not-broadcastable" | "retry-limit" | "too-soon" };

const BROADCASTABLE = ["SIGNED", "BROADCAST", "UNKNOWN"];

/**
 * Commits one more send of the attempt before it happens, so the limit holds
 * even if the process dies right after sending. Requires the current lease, a
 * broadcastable attempt of this intent, fewer than `maxBroadcasts` sends so
 * far, and at least `minIntervalMs` since the previous send.
 */
export async function reserveBroadcast(
  pool: Pool, lease: SettlementLease, attemptId: string, limits: BroadcastLimits
): Promise<BroadcastReservation> {
  if (!INTENT_ID.test(attemptId)) throw new TypeError("attemptId must be a positive integer string");
  if (!Number.isSafeInteger(limits.maxBroadcasts) || limits.maxBroadcasts < 1 || limits.maxBroadcasts > 20) {
    throw new RangeError("maxBroadcasts must be 1..20");
  }
  if (!Number.isSafeInteger(limits.minIntervalMs) || limits.minIntervalMs < 0 || limits.minIntervalMs > MAX_LEASE_MS) {
    throw new RangeError(`minIntervalMs must be 0..${MAX_LEASE_MS}`);
  }
  return inTransaction(pool, async (client) => {
    if (!(await lockLease(client, lease))?.current) return { status: "lease-lost" };
    const { rows } = await client.query<{ state: string; broadcast_count: number; due: boolean }>(
      `SELECT state, broadcast_count,
              (last_broadcast_at IS NULL OR last_broadcast_at <= clock_timestamp() - make_interval(secs => $3::double precision / 1000)) AS due
         FROM aetherx.payment_attempts WHERE id = $1 AND intent_id = $2 FOR UPDATE`,
      [attemptId, lease.intentId, limits.minIntervalMs]);
    const attempt = rows[0];
    if (!attempt || !BROADCASTABLE.includes(attempt.state)) return { status: "not-broadcastable" };
    if (attempt.broadcast_count >= limits.maxBroadcasts) return { status: "retry-limit" };
    if (!attempt.due) return { status: "too-soon" };
    const updated = await client.query<{ broadcast_count: number }>(
      `UPDATE aetherx.payment_attempts
          SET broadcast_count = broadcast_count + 1, last_broadcast_at = clock_timestamp(), updated_at = now()
        WHERE id = $1 RETURNING broadcast_count`, [attemptId]);
    return { status: "reserved", broadcastNumber: updated.rows[0]?.broadcast_count ?? 0 };
  });
}

/** What the node answered to one send. */
export type BroadcastResult =
  /** The node returned the attempt's own signature. */
  | { kind: "accepted" }
  /** The node answered with an error; this does not prove non-execution. */
  | { kind: "rejected"; error: string }
  /** No usable answer (timeout, transport error, unexpected reply). */
  | { kind: "uncertain"; error: string };

/** One line of at most 300 characters; control characters become spaces. */
const errorText = (error: string): string =>
  Array.from(error.slice(0, 300), (c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? " " : c)).join("");

/**
 * Records a send's outcome while the lease is still current (otherwise the new
 * holder reconciles, and nothing is written). Accepted: `SIGNED`/`UNKNOWN`
 * becomes `BROADCAST` and an `AUTHORIZED` intent becomes `PENDING`. Rejected or
 * uncertain: a `SIGNED` attempt becomes `UNKNOWN`, with its intent and a
 * `PAYMENT_PENDING` job (`PAYMENT_UNKNOWN`), because the bytes may have
 * reached the network; the reservation stays held. A `BROADCAST` attempt
 * keeps its state. Nothing here frees money or allows new bytes.
 */
export async function recordBroadcastResult(
  pool: Pool, lease: SettlementLease, attemptId: string, result: BroadcastResult
): Promise<{ recorded: false } | { recorded: true; attemptState: string }> {
  if (!INTENT_ID.test(attemptId)) throw new TypeError("attemptId must be a positive integer string");
  return inTransaction(pool, async (client) => {
    const intent = await lockLease(client, lease);
    if (!intent?.current) return { recorded: false };
    const { rows } = await client.query<{ state: string }>(
      "SELECT state FROM aetherx.payment_attempts WHERE id = $1 AND intent_id = $2 FOR UPDATE", [attemptId, lease.intentId]);
    const before = rows[0]?.state;
    if (before === undefined || !BROADCASTABLE.includes(before)) return { recorded: false };
    const after = result.kind === "accepted"
      ? (before === "SIGNED" || before === "UNKNOWN" ? "BROADCAST" : before)
      : (before === "SIGNED" ? "UNKNOWN" : before);
    await client.query(
      "UPDATE aetherx.payment_attempts SET state = $2, last_broadcast_error = $3, updated_at = now() WHERE id = $1",
      [attemptId, after, result.kind === "accepted" ? null : errorText(result.error)]);
    if (after === "BROADCAST" && intent.state === "AUTHORIZED") {
      await client.query("UPDATE aetherx.payment_intents SET state = 'PENDING', updated_at = now() WHERE id = $1", [lease.intentId]);
    }
    if (after === "UNKNOWN") {
      await client.query(
        "UPDATE aetherx.payment_intents SET state = 'UNKNOWN', updated_at = now() WHERE id = $1 AND state IN ('AUTHORIZED', 'PENDING')",
        [lease.intentId]);
      await client.query(
        "UPDATE aetherx.jobs SET state = 'PAYMENT_UNKNOWN', revision = revision + 1, updated_at = now() WHERE id = $1 AND state = 'PAYMENT_PENDING'",
        [intent.jobId]);
    }
    return { recorded: true, attemptState: after };
  });
}

/** A live attempt to reconcile; no signed bytes. */
export interface LiveAttempt {
  attemptId: string;
  signature: string;
  state: string;
  lastValidBlockHeight: bigint;
  broadcastCount: number;
}

/** The intent's live attempt (`SIGNED`, `BROADCAST`, `CONFIRMED`, `UNKNOWN`), only for the current lease holder. */
export async function loadLiveAttempt(db: Queryable, lease: SettlementLease): Promise<LiveAttempt | null> {
  const { rows } = await db.query<Omit<LiveAttempt, "lastValidBlockHeight"> & { lastValidBlockHeight: string }>(
    `SELECT a.id::text AS "attemptId", a.signature, a.state, a.last_valid_block_height::text AS "lastValidBlockHeight",
            a.broadcast_count AS "broadcastCount"
       FROM aetherx.payment_intents i
       JOIN aetherx.payment_attempts a ON a.intent_id = i.id
      WHERE i.id = $1 AND i.lease_owner = $2 AND i.lease_fence = $3 AND i.lease_expires_at > clock_timestamp()
        AND a.state = ANY($4)`,
    [lease.intentId, lease.owner, lease.fence.toString(), [...LIVE_ATTEMPT_STATES]]);
  const row = rows[0];
  return row ? { ...row, lastValidBlockHeight: BigInt(row.lastValidBlockHeight) } : null;
}

/**
 * What the network shows for an attempt's signature (S3-07).
 * - `finalized-success` / `confirmed-success`: executed without error at that commitment.
 * - `finalized-failure`: executed and failed at finalized commitment; the transfer did not happen.
 * - `not-found-after-expiry`: no verified RPC knows the signature and the finalized block
 *   height has passed its last valid block height. This is NOT proof of non-execution.
 * - `pending`: anything else (not found yet, processed only, failed but not finalized, conflicting answers).
 * - `conclusive-expiry` (S3-08): two verified RPCs prove the lifetime passed at finalized commitment and that
 *   neither the signature nor the payer's complete history since before the attempt contains it.
 */
export type ReconciliationOutcome =
  | "finalized-success" | "confirmed-success" | "finalized-failure" | "not-found-after-expiry" | "pending"
  | "conclusive-expiry";

/** Attempt states each outcome may move from, and the state it moves to. Only forward. */
const RECONCILE: Record<ReconciliationOutcome, { from: readonly string[]; to: string } | null> = {
  "finalized-success": { from: ["SIGNED", "BROADCAST", "UNKNOWN", "CONFIRMED"], to: "FINALIZED" },
  "confirmed-success": { from: ["SIGNED", "BROADCAST", "UNKNOWN"], to: "CONFIRMED" },
  "finalized-failure": { from: ["SIGNED", "BROADCAST", "UNKNOWN"], to: "FAILED" },
  "not-found-after-expiry": { from: ["SIGNED", "BROADCAST"], to: "UNKNOWN" },
  "conclusive-expiry": { from: ["SIGNED", "BROADCAST", "UNKNOWN"], to: "EXPIRED" },
  pending: null
};

/**
 * Records a reconciliation under the current lease, with its evidence (no
 * bytes). Moves the attempt only forward: a confirmed attempt never goes back
 * to unknown because a node later returns nothing. Only
 * `not-found-after-expiry` touches the intent and job, marking them unknown.
 * `FAILED` and `EXPIRED` end the attempt but keep the intent, job, and
 * reservation: a new attempt needs fresh authorization (S3-08), and failing
 * the job or releasing, confirming, or spending money belongs to S2-11,
 * S3-09, and S3-10.
 */
export async function recordReconciliation(
  pool: Pool, lease: SettlementLease, attemptId: string, outcome: ReconciliationOutcome, evidence: Record<string, unknown>
): Promise<{ recorded: false } | { recorded: true; attemptState: string }> {
  if (!INTENT_ID.test(attemptId)) throw new TypeError("attemptId must be a positive integer string");
  const serialized = JSON.stringify(evidence);
  if (serialized.length > 4000) throw new RangeError("reconciliation evidence is too large");
  return inTransaction(pool, async (client) => {
    const intent = await lockLease(client, lease);
    if (!intent?.current) return { recorded: false };
    const { rows } = await client.query<{ state: string }>(
      "SELECT state FROM aetherx.payment_attempts WHERE id = $1 AND intent_id = $2 FOR UPDATE", [attemptId, lease.intentId]);
    const before = rows[0]?.state;
    if (before === undefined || !(LIVE_ATTEMPT_STATES as readonly string[]).includes(before)) return { recorded: false };
    const move = RECONCILE[outcome];
    const after = move && move.from.includes(before) ? move.to : before;
    await client.query(
      `UPDATE aetherx.payment_attempts
          SET state = $2, reconciliation = jsonb_build_object('outcome', $3::text, 'checkedAt', clock_timestamp()) || $4::jsonb,
              updated_at = now()
        WHERE id = $1`,
      [attemptId, after, outcome, serialized]);
    if (outcome === "not-found-after-expiry" && after === "UNKNOWN") {
      await client.query(
        "UPDATE aetherx.payment_intents SET state = 'UNKNOWN', updated_at = now() WHERE id = $1 AND state IN ('AUTHORIZED', 'PENDING')",
        [lease.intentId]);
      await client.query(
        "UPDATE aetherx.jobs SET state = 'PAYMENT_UNKNOWN', revision = revision + 1, updated_at = now() WHERE id = $1 AND state = 'PAYMENT_PENDING'",
        [intent.jobId]);
    }
    return { recorded: true, attemptState: after };
  });
}
