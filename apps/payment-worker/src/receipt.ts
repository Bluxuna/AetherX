/**
 * S3-09 / S3-10: verify the receipt of a succeeded attempt and settle it.
 *
 * `verifySettlementReceipt` runs after reconciliation (S3-07) saw the
 * intent's attempt succeed. With no database transaction open, it reads the
 * landed transaction from a Devnet-verified RPC and checks it against the
 * persisted bytes and the accepted agreement (`checkSettlementReceipt`). Only
 * a verified receipt is recorded; the commitment recorded is the weaker of
 * what the transaction was read at and what reconciliation recorded for the
 * attempt. A finalized receipt spends the reservation exactly once and
 * records the network fee (`recordVerifiedReceipt`).
 *
 * Anything that is not provably the agreed transfer is a `mismatch`: nothing
 * is recorded, the reservation stays held, and a person investigates. A
 * transaction the node does not have yet is `not-found`: try again later.
 *
 * `recordNetworkFees` records the fee of attempts that executed and failed,
 * after checking that the failed transaction is the attempt's own bytes.
 */
import {
  listAttemptsAwaitingFee, loadReceiptCandidate, recordFailedAttemptFee, recordVerifiedReceipt
} from "@aetherx/db";
import type { FeeRecording, ReceiptCommitment, ReceiptRecording, SettlementLease } from "@aetherx/db";
import { checkSettlementReceipt, fetchLandedTransaction } from "@aetherx/solana";
import type { JsonRpcCall, ReceiptCheck } from "@aetherx/solana";
import type { Pool } from "pg";

export interface ReceiptDependencies {
  db: Pool;
  /** The configured Devnet RPC; its genesis hash is checked before use. */
  rpc: JsonRpcCall;
}

export type ReceiptOutcome =
  | { status: "recorded"; attemptId: string; signature: string; recording: Extract<ReceiptRecording, { status: "recorded" }> }
  /** The node has no transaction for the signature at confirmed or finalized commitment yet. */
  | { status: "not-found"; attemptId: string; signature: string }
  /** Not provably the agreed transfer; nothing recorded. Investigate; never settle or sign again. */
  | { status: "mismatch"; attemptId: string; signature: string; failures: string[] }
  /** The lease is not current, or the intent has no succeeded attempt. */
  | { status: "not-current" };

const parseAgreement = (bytes: Buffer): unknown => {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
};

export async function verifySettlementReceipt(deps: ReceiptDependencies, lease: SettlementLease): Promise<ReceiptOutcome> {
  const candidate = await loadReceiptCandidate(deps.db, lease);
  if (!candidate) return { status: "not-current" };
  const { attemptId, signature } = candidate;

  const landed = await fetchLandedTransaction(deps.rpc, signature);
  if (!landed) return { status: "not-found", attemptId, signature };
  const check: ReceiptCheck = await checkSettlementReceipt(landed, {
    agreement: parseAgreement(candidate.agreementBytes),
    signature,
    wireTransaction: candidate.wireTransaction,
    lifetime: { blockhash: candidate.blockhash, lastValidBlockHeight: candidate.lastValidBlockHeight }
  });
  if (check.status === "failed-on-chain") {
    return { status: "mismatch", attemptId, signature, failures: [`reconciliation saw success, but the transaction failed: ${check.error}`] };
  }
  if (check.status === "mismatch") return { status: "mismatch", attemptId, signature, failures: check.failures };

  const { receipt } = check;
  const commitment: ReceiptCommitment = receipt.commitment === "finalized" && candidate.state === "FINALIZED" ? "finalized" : "confirmed";
  const recording = await recordVerifiedReceipt(deps.db, lease, { ...receipt, attemptId, commitment });
  if (recording.status === "lease-lost") return { status: "not-current" };
  if (recording.status === "not-recordable") {
    return { status: "mismatch", attemptId, signature, failures: [`receipt cannot be recorded: ${recording.reason}`] };
  }
  return { status: "recorded", attemptId, signature, recording };
}

export type FeeOutcome =
  | { attemptId: string; status: FeeRecording }
  | { attemptId: string; status: "not-found" }
  | { attemptId: string; status: "mismatch"; failures: string[] };

/** Records the fees of failed attempts whose own transaction executed and failed at finalized commitment. */
export async function recordNetworkFees(deps: ReceiptDependencies, limit = 50): Promise<FeeOutcome[]> {
  const outcomes: FeeOutcome[] = [];
  for (const candidate of await listAttemptsAwaitingFee(deps.db, limit)) {
    const { attemptId, signature } = candidate;
    const landed = await fetchLandedTransaction(deps.rpc, signature);
    if (!landed || landed.commitment !== "finalized") {
      outcomes.push({ attemptId, status: "not-found" });
      continue;
    }
    const check = await checkSettlementReceipt(landed, {
      agreement: parseAgreement(candidate.agreementBytes),
      signature,
      wireTransaction: candidate.wireTransaction,
      lifetime: { blockhash: candidate.blockhash, lastValidBlockHeight: candidate.lastValidBlockHeight }
    });
    if (check.status === "verified") {
      outcomes.push({ attemptId, status: "mismatch", failures: ["the attempt was recorded as failed, but its transfer succeeded"] });
      continue;
    }
    if (check.status === "mismatch") {
      outcomes.push({ attemptId, status: "mismatch", failures: check.failures });
      continue;
    }
    const recorded = await recordFailedAttemptFee(deps.db, { attemptId, signature, feeLamports: check.feeLamports });
    outcomes.push(recorded.status === "not-recordable"
      ? { attemptId, status: "mismatch", failures: [`fee cannot be recorded: ${recorded.reason}`] }
      : { attemptId, status: recorded.status });
  }
  return outcomes;
}
