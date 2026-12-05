/**
 * S3-06: broadcast only persisted bytes.
 *
 * `broadcastSettlementAttempt` sends the intent's persisted attempt, and only
 * while the caller holds the current lease (`loadBroadcastableAttempt`). It
 * never builds or signs anything: a retransmission is the identical bytes, so
 * it is the same transaction with the same signature. Before each send it:
 * - checks the persisted bytes carry the persisted signature;
 * - checks the RPC is Devnet (genesis hash);
 * - stops once the block height passes the attempt's last valid block height;
 * - commits the send against the retry limit and minimum interval.
 *
 * The node's answer is recorded. An error or a missing answer never frees the
 * reservation or allows new bytes: the attempt becomes `UNKNOWN` (S3-07
 * reconciles; a new attempt needs S3-08's conclusive evidence and fresh
 * authorization).
 */
import { loadBroadcastableAttempt, recordBroadcastResult, reserveBroadcast } from "@aetherx/db";
import type { BroadcastLimits, BroadcastResult, SettlementLease } from "@aetherx/db";
import { JsonRpcError, SettlementCheckError, checkDevnetGenesis } from "@aetherx/solana";
import type { JsonRpcCall } from "@aetherx/solana";
import type { Pool } from "pg";
import { signatureOfWire } from "./wire.js";

export interface BroadcastDependencies {
  db: Pool;
  /** JSON-RPC to the configured Devnet RPC (`createJsonRpcCall`). */
  rpc: JsonRpcCall;
  limits: BroadcastLimits;
}

interface Sent { attemptId: string; signature: string; broadcastNumber: number; recorded: boolean }

export type BroadcastOutcome =
  /** The node returned the attempt's signature. */
  | ({ status: "sent" } & Sent)
  /** The node answered with an error; the attempt may still have reached the network. */
  | ({ status: "rejected"; code: number | undefined } & Sent)
  /** No usable answer; the attempt may have reached the network. */
  | ({ status: "uncertain" } & Sent)
  /** Not sent: the block height passed the last valid block height. Reconcile (S3-07). */
  | { status: "lifetime-passed"; attemptId: string; signature: string }
  /** Not sent: the retry limit is used up, or the previous send was too recent. */
  | { status: "retry-limit" | "too-soon"; attemptId: string; signature: string }
  /** Not sent: the lease is not current, or there is nothing to broadcast. */
  | { status: "not-current" };

export async function broadcastSettlementAttempt(deps: BroadcastDependencies, lease: SettlementLease): Promise<BroadcastOutcome> {
  const attempt = await loadBroadcastableAttempt(deps.db, lease);
  if (!attempt) return { status: "not-current" };
  const { attemptId, signature } = attempt;
  if (signatureOfWire(attempt.wireTransaction) !== signature) {
    throw new Error("persisted bytes do not carry the persisted signature; not sending");
  }

  const genesisHash = await deps.rpc("getGenesisHash", []);
  if (typeof genesisHash !== "string") throw new Error("getGenesisHash: malformed response");
  const network = checkDevnetGenesis(genesisHash);
  if (network) throw new SettlementCheckError([network]);

  const height = await deps.rpc("getBlockHeight", [{ commitment: "confirmed" }]);
  if (typeof height !== "number" || !Number.isSafeInteger(height) || height < 0) throw new Error("getBlockHeight: malformed response");
  if (BigInt(height) > attempt.lastValidBlockHeight) return { status: "lifetime-passed", attemptId, signature };

  const reservation = await reserveBroadcast(deps.db, lease, attemptId, deps.limits);
  if (reservation.status === "lease-lost" || reservation.status === "not-broadcastable") return { status: "not-current" };
  if (reservation.status !== "reserved") return { status: reservation.status, attemptId, signature };

  let result: BroadcastResult;
  let code: number | undefined;
  try {
    const returned = await deps.rpc("sendTransaction", [
      attempt.wireTransaction, { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed" }
    ]);
    result = returned === signature
      ? { kind: "accepted" }
      : { kind: "uncertain", error: "sendTransaction returned a different or malformed signature" };
  } catch (error) {
    if (error instanceof JsonRpcError) {
      code = error.code;
      result = { kind: "rejected", error: `${error.code ?? "no code"}: ${error.rpcMessage}` };
    } else {
      result = { kind: "uncertain", error: error instanceof Error ? error.message : "send failed" };
    }
  }
  const record = await recordBroadcastResult(deps.db, lease, attemptId, result);
  const sent: Sent = { attemptId, signature, broadcastNumber: reservation.broadcastNumber, recorded: record.recorded };
  if (result.kind === "accepted") return { status: "sent", ...sent };
  if (result.kind === "rejected") return { status: "rejected", code, ...sent };
  return { status: "uncertain", ...sent };
}
