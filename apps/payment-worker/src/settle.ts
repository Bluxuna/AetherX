/**
 * S3-05: sign once and persist before anything is broadcast.
 *
 * `prepareSettlementAttempt` claims the intent's fenced lease, then:
 * - if an attempt may still execute, returns it and signs nothing new;
 * - if an attempt settled (finalized), stops;
 * - if every authorized attempt was used, stops: nothing is rebuilt or re-signed
 *   automatically, and a new attempt needs fresh authorization (S3-08), which
 *   only the API can record and only after earlier attempts ended conclusively;
 * - otherwise rechecks the stored agreement against the intent, the job, and the
 *   reservation, reads the chain with no database transaction open, signs the
 *   narrow settlement, and persists it under the lease.
 *
 * The outcome never contains the signed bytes. Broadcasting (S3-06) must load
 * them with `loadBroadcastableAttempt`, which returns them only to the current
 * lease holder, so a worker that lost its lease cannot publish its own bytes.
 */
import {
  SettlementPersistenceError, claimSettlementLease, listAttempts, persistSignedAttempt,
  readSettlementContext, releaseSettlementLease, LIVE_ATTEMPT_STATES
} from "@aetherx/db";
import type { SettlementContext, SettlementLease } from "@aetherx/db";
import { hashAgreement } from "@aetherx/protocol";
import type { Agreement } from "@aetherx/protocol";
import type { SettlementLifetime, SettlementSnapshot } from "@aetherx/solana";
import type { Pool } from "pg";
import type { SettlementSigner } from "./signer.js";

export interface SettlementDependencies {
  db: Pool;
  signer: SettlementSigner;
  /** This worker's lease owner name. */
  workerId: string;
  leaseMs: number;
  /** Recent blockhash and last valid block height (RPC). */
  readLifetime(): Promise<SettlementLifetime>;
  /** Accounts the settlement touches (RPC, `fetchSettlementSnapshot`). */
  readSnapshot(terms: Agreement["payment"]): Promise<SettlementSnapshot>;
}

export type SettlementOutcome =
  /** Signed and persisted as the intent's next authorized attempt; ready for S3-06. */
  | { status: "persisted"; lease: SettlementLease; attemptId: string; attemptNumber: number; signature: string }
  /** An attempt that may still execute exists; nothing new was signed. Reconcile it. */
  | { status: "existing"; lease: SettlementLease; attemptId: string; signature: string; state: string }
  /** Another worker holds the lease, or the intent is not leasable. */
  | { status: "busy" }
  /** The lease was lost before persisting; the signed bytes were discarded. */
  | { status: "lease-lost" }
  /** An attempt finalized; there is nothing to sign. */
  | { status: "settled"; attemptId: string }
  /** Every authorized attempt was used and ended; a new one needs fresh authorization (S3-08). */
  | { status: "needs-authorization" };

export type SettlementRefusal =
  | "intent-missing" | "intent-not-signable" | "job-not-payable" | "reservation-not-held" | "agreement-mismatch";

/** The stored intent, job, reservation, or agreement do not allow signing. Nothing was signed. */
export class SettlementRefusedError extends Error {
  constructor(readonly reason: SettlementRefusal, message: string) {
    super(message);
    this.name = "SettlementRefusedError";
  }
}

const LIVE: readonly string[] = LIVE_ATTEMPT_STATES;

function refuse(reason: SettlementRefusal, message: string): never {
  throw new SettlementRefusedError(reason, message);
}

/** The agreement exactly as stored with the job, checked against every copy of its terms. */
function verifiedAgreement(context: SettlementContext): Agreement {
  if (context.intentState !== "AUTHORIZED") refuse("intent-not-signable", `intent is ${context.intentState}`);
  if (context.jobState !== "PAYMENT_PENDING") refuse("job-not-payable", `job is ${context.jobState}`);
  if (context.reservationState !== "RESERVED" || context.reservationAmount !== context.amount) {
    refuse("reservation-not-held", "reservation is not held for the intent amount");
  }
  if (context.agreementBytes === null) refuse("agreement-mismatch", "job has no accepted agreement");
  let parsed: unknown;
  try {
    parsed = JSON.parse(context.agreementBytes.toString("utf8"));
  } catch {
    refuse("agreement-mismatch", "stored agreement is not JSON");
  }
  let hashed: ReturnType<typeof hashAgreement>;
  try {
    hashed = hashAgreement(parsed);
  } catch {
    refuse("agreement-mismatch", "stored agreement is not a valid agreement");
  }
  const { agreement, bytes, hash } = hashed;
  const payment = agreement.payment;
  const same =
    bytes.equals(context.agreementBytes) &&
    agreement.jobId === context.jobId && agreement.providerId === context.jobProviderId &&
    hash === context.jobAgreementHash && hash === context.agreementHash &&
    payment.amount === context.amount && context.jobAmount === context.amount &&
    payment.mint === context.mint && payment.recipientTokenAccount === context.recipientTokenAccount;
  if (!same) refuse("agreement-mismatch", "stored agreement, job, and intent terms differ");
  return agreement;
}

export async function prepareSettlementAttempt(deps: SettlementDependencies, intentId: string): Promise<SettlementOutcome> {
  const lease = await claimSettlementLease(deps.db, { intentId, owner: deps.workerId, durationMs: deps.leaseMs });
  if (!lease) {
    if (!(await readSettlementContext(deps.db, intentId))) refuse("intent-missing", "payment intent does not exist");
    return { status: "busy" };
  }
  let keepLease = false;
  try {
    const attempts = await listAttempts(deps.db, intentId);
    const live = attempts.find((a) => LIVE.includes(a.state));
    if (live) {
      keepLease = true;
      return { status: "existing", lease, attemptId: live.id, signature: live.signature, state: live.state };
    }
    const settled = attempts.find((a) => a.state === "FINALIZED");
    if (settled) return { status: "settled", attemptId: settled.id };

    const context = await readSettlementContext(deps.db, intentId);
    if (!context) refuse("intent-missing", "payment intent does not exist");
    if (attempts.length >= context.authorizedAttempts) return { status: "needs-authorization" };
    const agreement = verifiedAgreement(context);

    // External reads happen with no database transaction open.
    const lifetime = await deps.readLifetime();
    const snapshot = await deps.readSnapshot(agreement.payment);
    const signed = await deps.signer.signSettlement({ agreement, lifetime, snapshot });

    try {
      const attempt = await persistSignedAttempt(deps.db, lease, {
        agreementHash: signed.agreementHash,
        signature: signed.signature,
        wireTransaction: signed.wireTransaction,
        blockhash: lifetime.blockhash,
        lastValidBlockHeight: signed.lastValidBlockHeight
      });
      keepLease = true;
      return { status: "persisted", lease, attemptId: attempt.id, attemptNumber: attempt.attemptNumber, signature: attempt.signature };
    } catch (error) {
      if (error instanceof SettlementPersistenceError) {
        if (error.reason === "lease-lost" || error.reason === "attempt-exists") return { status: "lease-lost" };
        if (error.reason === "needs-authorization") return { status: "needs-authorization" };
        refuse(error.reason, error.message);
      }
      throw error;
    }
  } finally {
    // The holder keeps the lease to broadcast or reconcile; every other path gives it up.
    if (!keepLease) await releaseSettlementLease(deps.db, lease);
  }
}
