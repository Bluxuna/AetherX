/**
 * S7-01: the payment worker's run loop. It claims durable `settle_payment`
 * work (enqueued by the API with the signing authorization) and drives the
 * job's intent through the existing steps: sign once and persist (S3-05),
 * broadcast only the persisted bytes (S3-06), reconcile (S3-07), and record
 * the verified receipt (S3-09/S3-10).
 *
 * Nothing here signs again or releases money on its own. An attempt that is
 * still unresolved is retried later from its persisted bytes; an attempt that
 * failed, expired, or needs fresh authorization stops the work item and stays
 * held for the API's explicit retry path (S3-08). The settlement lease is
 * always given back at the end of a round, so a restarted worker resumes the
 * same attempt instead of waiting for the lease to expire.
 */
import { claimSettlementLease, claimWork, completeWork, failWork, releaseSettlementLease, renewSettlementLease } from "@aetherx/db";
import type { BroadcastLimits, SettlementLease, WorkLease } from "@aetherx/db";
import type { Agreement } from "@aetherx/protocol";
import type { JsonRpcCall, SettlementLifetime, SettlementSnapshot } from "@aetherx/solana";
import type { Pool } from "pg";
import { broadcastSettlementAttempt } from "./broadcast.js";
import { verifySettlementReceipt } from "./receipt.js";
import { reconcileSettlementAttempt } from "./reconcile.js";
import { SettlementRefusedError, prepareSettlementAttempt } from "./settle.js";
import type { SettlementSigner } from "./signer.js";

/** The work kind the API enqueues once a job is authorized for signing. */
export const SETTLE_WORK_KIND = "settle_payment";

export interface SettleDependencies {
  db: Pool;
  signer: SettlementSigner;
  rpc: JsonRpcCall;
  workerId: string;
  /** Settlement lease length; renewed while a round runs. */
  leaseMs: number;
  limits: BroadcastLimits;
  /** Time between reconciliation checks inside one round. */
  pollMs: number;
  /** Longest a round waits for finalization before giving the work back. */
  roundMs: number;
  readLifetime(): Promise<SettlementLifetime>;
  readSnapshot(terms: Agreement["payment"]): Promise<SettlementSnapshot>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export type SettleOutcome =
  /** The finalized receipt is recorded: the job is paid and the reservation spent. */
  | { status: "paid"; signature: string }
  /** Nothing is left to do for this intent (already paid). */
  | { status: "done" }
  /** Still unresolved (pending, busy, RPC unavailable); try again later with the same bytes. */
  | { status: "retry"; reason: string }
  /** Needs a person or fresh authorization; the money stays held and nothing is signed again. */
  | { status: "halted"; reason: string };

/** The finalized receipt for an attempt reconciliation saw succeed. */
async function recordReceipt(deps: SettleDependencies, lease: SettlementLease): Promise<SettleOutcome> {
  const verified = await verifySettlementReceipt({ db: deps.db, rpc: deps.rpc }, lease);
  if (verified.status === "recorded") return { status: "paid", signature: verified.signature };
  if (verified.status === "mismatch") return { status: "halted", reason: `receipt-mismatch: ${verified.failures.join("; ")}` };
  return { status: "retry", reason: `receipt-${verified.status}` };
}

/** Broadcasts and reconciles one live attempt until it finalizes or the round ends. */
async function drive(deps: SettleDependencies, start: SettlementLease): Promise<SettleOutcome> {
  let lease = start;
  await broadcastSettlementAttempt({ db: deps.db, rpc: deps.rpc, limits: deps.limits }, lease);
  const deadline = deps.now() + deps.roundMs;
  while (deps.now() < deadline) {
    await deps.sleep(deps.pollMs);
    const renewed = await renewSettlementLease(deps.db, lease, deps.leaseMs);
    if (!renewed) return { status: "retry", reason: "lease-lost" };
    lease = renewed;
    const reconciled = await reconcileSettlementAttempt({ db: deps.db, primary: deps.rpc }, lease);
    switch (reconciled.status) {
      case "finalized-success":
        return recordReceipt(deps, lease);
      case "finalized-failure":
        return { status: "halted", reason: "finalized-failure" };
      case "not-found-after-expiry":
        // Conclusive non-execution needs a second, independent RPC (S3-08); keep the money held.
        return { status: "halted", reason: "not-found-after-expiry" };
      case "not-current":
        return { status: "retry", reason: "lease-lost" };
      case "pending":
        await broadcastSettlementAttempt({ db: deps.db, rpc: deps.rpc, limits: deps.limits }, lease);
        break;
      default:
        // confirmed-success or unavailable: wait for finalized.
        break;
    }
  }
  return { status: "retry", reason: "not-finalized-yet" };
}

/** One settlement round for an authorized intent. Always gives the settlement lease back. */
export async function settleIntent(deps: SettleDependencies, intentId: string): Promise<SettleOutcome> {
  let prepared;
  try {
    prepared = await prepareSettlementAttempt({
      db: deps.db, signer: deps.signer, workerId: deps.workerId, leaseMs: deps.leaseMs,
      readLifetime: deps.readLifetime, readSnapshot: deps.readSnapshot
    }, intentId);
  } catch (error) {
    if (error instanceof SettlementRefusedError) return { status: "halted", reason: error.reason };
    throw error;
  }
  switch (prepared.status) {
    case "busy":
    case "lease-lost":
      return { status: "retry", reason: prepared.status };
    case "needs-authorization":
      return { status: "halted", reason: "needs-authorization" };
    case "settled": {
      // The attempt finalized; record its receipt if an earlier round stopped before doing so.
      const lease = await claimSettlementLease(deps.db, { intentId, owner: deps.workerId, durationMs: deps.leaseMs });
      if (!lease) return { status: "done" };
      try {
        return await recordReceipt(deps, lease);
      } finally {
        await releaseSettlementLease(deps.db, lease);
      }
    }
    default:
      try {
        return await drive(deps, prepared.lease);
      } finally {
        await releaseSettlementLease(deps.db, prepared.lease);
      }
  }
}

export interface WorkLoopDependencies extends SettleDependencies {
  /** Work item lease; must outlast one round. */
  workLeaseMs: number;
  /** Wait before an unresolved item is claimed again. */
  retryAfterMs: number;
  log(entry: Record<string, unknown>): void;
}

/** The job's payment intent, or `null` when the job was never authorized for signing. */
async function intentForJob(db: Pool, jobId: string): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>("SELECT id::text FROM aetherx.payment_intents WHERE job_id = $1", [jobId]);
  return rows[0]?.id ?? null;
}

/** Claims and settles one due work item. Returns `false` when none was due. */
export async function processNextSettlement(deps: WorkLoopDependencies): Promise<boolean> {
  const work: WorkLease | null = await claimWork(deps.db, { owner: deps.workerId, kinds: [SETTLE_WORK_KIND], durationMs: deps.workLeaseMs });
  if (!work) return false;
  const jobId = work.jobId;
  let outcome: SettleOutcome;
  try {
    const intentId = jobId === null ? null : await intentForJob(deps.db, jobId);
    outcome = intentId === null ? { status: "halted", reason: "no-payment-intent" } : await settleIntent(deps, intentId);
  } catch (error) {
    // Unexpected (database or RPC failure): nothing new was signed outside the persisted attempt.
    deps.log({ event: "settlement-error", jobId, error: error instanceof Error ? error.name : "Error" });
    await failWork(deps.db, work, deps.retryAfterMs);
    return true;
  }
  deps.log({ event: "settlement", jobId, ...outcome });
  if (outcome.status === "retry") await failWork(deps.db, work, deps.retryAfterMs);
  else if (outcome.status === "halted") await failWork(deps.db, work);
  else await completeWork(deps.db, work);
  return true;
}

/** One polling tick: settles due work items until none is left or `signal` aborts. */
export async function drainSettlements(deps: WorkLoopDependencies, signal: AbortSignal): Promise<void> {
  while (!signal.aborted && await processNextSettlement(deps)) {
    // Keep going while work is due; the polling loop waits between empty ticks.
  }
}
