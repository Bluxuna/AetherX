/**
 * S3-08: decide, from conclusive evidence only, that an attempt expired
 * without executing.
 *
 * Nothing in the worker rebuilds or re-signs an unresolved attempt. An attempt
 * that may still execute ends only through a finalized failure (S3-07) or
 * through `confirmAttemptExpired`, which records `EXPIRED` only when BOTH the
 * primary and an independently operated fallback Devnet RPC (each proven by
 * its genesis hash) show, at finalized commitment:
 * - the block height has passed the attempt's last valid block height, so the
 *   bytes can never execute from now on;
 * - no status for the signature, even with `searchTransactionHistory`;
 * - no transaction for the signature;
 * - the fee payer's address history does not contain the signature and
 *   reaches back to before the attempt was persisted (minus a margin), so the
 *   node's history covers every block the transfer could have landed in.
 *
 * Anything less is `not-conclusive`: the attempt stays as it is, the
 * reservation stays held, and a person investigates. Even `EXPIRED` allows no
 * new attempt by itself: that needs fresh authorization through the API
 * (`aetherx.authorize_new_attempt`, migration 0005).
 */
import { loadBroadcastableAttempt, recordReconciliation } from "@aetherx/db";
import type { BroadcastableAttempt, SettlementLease } from "@aetherx/db";
import { SettlementCheckError, checkDevnetGenesis } from "@aetherx/solana";
import type { JsonRpcCall } from "@aetherx/solana";
import type { Pool } from "pg";
import { feePayerOfWire, signatureOfWire } from "./wire.js";

export interface ExpiryDependencies {
  db: Pool;
  /** The configured Devnet RPC. */
  primary: JsonRpcCall;
  /** Required here: a second, independently operated Devnet RPC must agree. */
  fallback: JsonRpcCall;
}

/** Newest payer signatures read per RPC; more traffic than this since the attempt is not conclusive. */
export const PAYER_HISTORY_LIMIT = 1000;
/** The payer's history must reach this far before the attempt was persisted. */
export const HISTORY_MARGIN_SECONDS = 600;

export interface ExpiryEvidence {
  source: "primary" | "fallback";
  finalizedBlockHeight: number;
  payerHistoryEntries: number;
  oldestHistoryBlockTime: number;
}

export type ExpiryOutcome =
  /** Conclusive: recorded as `EXPIRED` (if the lease was still current). */
  | { status: "expired"; attemptId: string; signature: string; attemptState: string; recorded: boolean; evidence: ExpiryEvidence[] }
  /** Not proven; nothing recorded. Investigate manually; never sign again. */
  | { status: "not-conclusive"; attemptId: string; signature: string; reasons: string[] }
  /** The lease is not current, or there is no attempt that could expire. */
  | { status: "not-current" };

const short = (value: unknown): string => (value instanceof Error ? value.message : String(value)).slice(0, 200);

async function examine(
  source: "primary" | "fallback", rpc: JsonRpcCall, attempt: BroadcastableAttempt, payer: string
): Promise<ExpiryEvidence | string> {
  const genesis = await rpc("getGenesisHash", []);
  if (typeof genesis !== "string") return `${source}: malformed genesis hash`;
  const network = checkDevnetGenesis(genesis);
  if (network) {
    if (source === "primary") throw new SettlementCheckError([network]);
    return `${source}: not Devnet`;
  }

  const height = await rpc("getBlockHeight", [{ commitment: "finalized" }]);
  if (typeof height !== "number" || !Number.isSafeInteger(height) || height < 0) return `${source}: malformed block height`;
  if (BigInt(height) <= attempt.lastValidBlockHeight) return `${source}: lifetime has not passed at finalized commitment`;

  const statuses = (await rpc("getSignatureStatuses", [[attempt.signature], { searchTransactionHistory: true }])) as { value?: unknown } | null;
  if (!Array.isArray(statuses?.value) || statuses.value.length !== 1) return `${source}: malformed signature status`;
  if (statuses.value[0] !== null) return `${source}: signature status exists`;

  const transaction = await rpc("getTransaction", [
    attempt.signature, { commitment: "finalized", encoding: "base64", maxSupportedTransactionVersion: 0 }
  ]);
  if (transaction !== null) return `${source}: transaction exists`;

  const history = await rpc("getSignaturesForAddress", [payer, { commitment: "finalized", limit: PAYER_HISTORY_LIMIT }]);
  if (!Array.isArray(history)) return `${source}: malformed payer history`;
  const entries = history as { signature?: unknown; blockTime?: unknown }[];
  if (entries.some((entry) => entry?.signature === attempt.signature)) return `${source}: signature is in the payer history`;
  const oldest = entries.at(-1)?.blockTime;
  const before = Math.floor(attempt.createdAt.getTime() / 1000) - HISTORY_MARGIN_SECONDS;
  if (typeof oldest !== "number" || !Number.isSafeInteger(oldest) || oldest > before) {
    return `${source}: payer history does not reach before the attempt`;
  }
  return { source, finalizedBlockHeight: height, payerHistoryEntries: entries.length, oldestHistoryBlockTime: oldest };
}

export async function confirmAttemptExpired(deps: ExpiryDependencies, lease: SettlementLease): Promise<ExpiryOutcome> {
  const attempt = await loadBroadcastableAttempt(deps.db, lease);
  if (!attempt) return { status: "not-current" };
  const { attemptId, signature } = attempt;
  if (signatureOfWire(attempt.wireTransaction) !== signature) {
    throw new Error("persisted bytes do not carry the persisted signature");
  }
  const payer = feePayerOfWire(attempt.wireTransaction);

  const reasons: string[] = [];
  const evidence: ExpiryEvidence[] = [];
  if (deps.fallback === deps.primary) reasons.push("fallback: same RPC as the primary");
  for (const [source, rpc] of [["primary", deps.primary], ["fallback", deps.fallback]] as const) {
    if (source === "fallback" && reasons.length > 0) break;
    try {
      const result = await examine(source, rpc, attempt, payer);
      if (typeof result === "string") reasons.push(result);
      else evidence.push(result);
    } catch (error) {
      if (error instanceof SettlementCheckError) throw error;
      reasons.push(`${source}: unavailable (${short(error)})`);
    }
  }
  if (reasons.length > 0 || evidence.length !== 2) return { status: "not-conclusive", attemptId, signature, reasons };

  const record = await recordReconciliation(deps.db, lease, attemptId, "conclusive-expiry", { checks: evidence });
  return {
    status: "expired", attemptId, signature, evidence,
    attemptState: record.recorded ? record.attemptState : attempt.state,
    recorded: record.recorded
  };
}
