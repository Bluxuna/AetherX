/**
 * S3-07: reconcile what the network shows for a persisted attempt.
 *
 * `reconcileSettlementAttempt` asks the primary RPC and an optional fallback
 * RPC for the attempt's signature status (`searchTransactionHistory`). Each
 * RPC is used only after its genesis hash proves it is Devnet. The highest
 * commitment any verified RPC reports wins; answers that disagree at that
 * commitment are treated as pending.
 *
 * A missing status ("not found", `null`) never means the payment did not
 * happen: nodes forget recent statuses and may lack history. Not found after
 * the finalized block height passed the attempt's last valid block height is
 * recorded as `not-found-after-expiry`, which keeps the attempt `UNKNOWN` and
 * the reservation held. Only `confirmAttemptExpired` (S3-08) may end such an
 * attempt, from conclusive evidence, and a new attempt still needs fresh
 * authorization.
 */
import { loadLiveAttempt, recordReconciliation } from "@aetherx/db";
import type { ReconciliationOutcome, SettlementLease } from "@aetherx/db";
import { SettlementCheckError, checkDevnetGenesis } from "@aetherx/solana";
import type { JsonRpcCall } from "@aetherx/solana";
import type { Pool } from "pg";

export interface ReconcileDependencies {
  db: Pool;
  /** The configured Devnet RPC. */
  primary: JsonRpcCall;
  /** A second, independently operated Devnet RPC; verified before use. */
  fallback?: JsonRpcCall;
}

type Commitment = "processed" | "confirmed" | "finalized";
const RANK: Record<Commitment, number> = { processed: 1, confirmed: 2, finalized: 3 };

export type StatusObservation =
  | { source: "primary" | "fallback"; kind: "found"; commitment: Commitment; slot: number; failed: boolean; error?: string }
  | { source: "primary" | "fallback"; kind: "not-found" }
  | { source: "primary" | "fallback"; kind: "unavailable"; error: string }
  | { source: "fallback"; kind: "not-devnet" };

export type ReconcileOutcome =
  | { status: Exclude<ReconciliationOutcome, "conclusive-expiry">; attemptId: string; signature: string; attemptState: string; recorded: boolean; observations: StatusObservation[] }
  /** No verified RPC answered; nothing recorded. */
  | { status: "unavailable"; attemptId: string; signature: string; observations: StatusObservation[] }
  /** The lease is not current, or the intent has no live attempt. */
  | { status: "not-current" };

const short = (value: unknown): string => (value instanceof Error ? value.message : JSON.stringify(value) ?? String(value)).slice(0, 200);

/** Parses one `getSignatureStatuses` entry. Throws on anything malformed. */
function parseStatus(result: unknown): Omit<Extract<StatusObservation, { kind: "found" }>, "source"> | null {
  const value = (result as { value?: unknown } | null)?.value;
  if (!Array.isArray(value) || value.length !== 1) throw new Error("getSignatureStatuses: malformed response");
  const entry = value[0] as { slot?: unknown; err?: unknown; confirmationStatus?: unknown } | null;
  if (entry === null) return null;
  if (typeof entry !== "object" || typeof entry.slot !== "number" || !Number.isSafeInteger(entry.slot) || !("err" in entry)) {
    throw new Error("getSignatureStatuses: malformed status");
  }
  // A missing confirmation status is treated as the weakest commitment.
  const status = entry.confirmationStatus;
  const commitment: Commitment = status === "finalized" || status === "confirmed" ? status : "processed";
  const failed = entry.err !== null;
  return failed
    ? { kind: "found", commitment, slot: entry.slot, failed, error: short(entry.err) }
    : { kind: "found", commitment, slot: entry.slot, failed };
}

async function observe(source: "primary" | "fallback", rpc: JsonRpcCall, signature: string): Promise<StatusObservation> {
  try {
    const result = await rpc("getSignatureStatuses", [[signature], { searchTransactionHistory: true }]);
    const found = parseStatus(result);
    return found ? { source, ...found } : { source, kind: "not-found" };
  } catch (error) {
    return { source, kind: "unavailable", error: short(error) };
  }
}

async function genesisOf(rpc: JsonRpcCall): Promise<string | undefined> {
  const genesis = await rpc("getGenesisHash", []);
  if (typeof genesis !== "string") throw new Error("getGenesisHash: malformed response");
  return checkDevnetGenesis(genesis);
}

async function finalizedHeight(rpcs: readonly JsonRpcCall[]): Promise<number | undefined> {
  for (const rpc of rpcs) {
    try {
      const height = await rpc("getBlockHeight", [{ commitment: "finalized" }]);
      if (typeof height === "number" && Number.isSafeInteger(height) && height >= 0) return height;
    } catch {
      // Try the next verified RPC.
    }
  }
  return undefined;
}

export async function reconcileSettlementAttempt(deps: ReconcileDependencies, lease: SettlementLease): Promise<ReconcileOutcome> {
  const attempt = await loadLiveAttempt(deps.db, lease);
  if (!attempt) return { status: "not-current" };
  const { attemptId, signature } = attempt;

  // The primary RPC must be Devnet; a misconfigured primary stops everything.
  const network = await genesisOf(deps.primary);
  if (network) throw new SettlementCheckError([network]);
  const verified: { source: "primary" | "fallback"; rpc: JsonRpcCall }[] = [{ source: "primary", rpc: deps.primary }];
  // A fallback that is not provably Devnet is reported and never asked for a status.
  let fallbackIssue: StatusObservation | undefined;
  if (deps.fallback) {
    try {
      if (await genesisOf(deps.fallback)) fallbackIssue = { source: "fallback", kind: "not-devnet" };
      else verified.push({ source: "fallback", rpc: deps.fallback });
    } catch (error) {
      fallbackIssue = { source: "fallback", kind: "unavailable", error: short(error) };
    }
  }
  const observations: StatusObservation[] = [];
  for (const { source, rpc } of verified) observations.push(await observe(source, rpc, signature));
  if (fallbackIssue) observations.push(fallbackIssue);

  const found = observations.filter((o): o is Extract<StatusObservation, { kind: "found" }> => o.kind === "found");
  let outcome: Exclude<ReconciliationOutcome, "conclusive-expiry">;
  const evidence: Record<string, unknown> = { observations };
  if (found.length > 0) {
    const top = Math.max(...found.map((o) => RANK[o.commitment]));
    const atTop = found.filter((o) => RANK[o.commitment] === top);
    const failed = atTop.some((o) => o.failed);
    if (failed && atTop.some((o) => !o.failed)) {
      outcome = "pending";
      evidence["conflict"] = true;
    } else if (top === RANK.finalized) {
      outcome = failed ? "finalized-failure" : "finalized-success";
    } else {
      outcome = top === RANK.confirmed && !failed ? "confirmed-success" : "pending";
    }
  } else {
    if (!observations.some((o) => o.kind === "not-found")) return { status: "unavailable", attemptId, signature, observations };
    const height = await finalizedHeight(verified.map((v) => v.rpc));
    evidence["finalizedBlockHeight"] = height ?? null;
    evidence["lastValidBlockHeight"] = attempt.lastValidBlockHeight.toString();
    outcome = height !== undefined && BigInt(height) > attempt.lastValidBlockHeight ? "not-found-after-expiry" : "pending";
  }

  const record = await recordReconciliation(deps.db, lease, attemptId, outcome, evidence);
  return {
    status: outcome, attemptId, signature, observations,
    attemptState: record.recorded ? record.attemptState : attempt.state,
    recorded: record.recorded
  };
}
