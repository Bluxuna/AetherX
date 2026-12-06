/**
 * SC-35: isolated memo-only signer/worker. One instance per dedicated identity.
 * No environment loading, key creation, payment-key import or enabled startup.
 * A deployment must provision a non-extractable dedicated signer separately.
 */
import type { Pool, PoolClient } from "pg";
import { recordPayload } from "@aetherx/db";
import type { RecordRow } from "@aetherx/db";
import type { AgentRecord } from "@aetherx/protocol";
import { buildAgentRecordMessage, checkAgentRecord, checkDevnetGenesis, compileAgentRecord, fetchLandedTransaction } from "@aetherx/solana";
import type { JsonRpcCall, SettlementLifetime } from "@aetherx/solana";
import {
  address, compileTransaction, getBase64Decoder, getBase64EncodedWireTransaction, getPublicKeyFromAddress,
  getSignatureFromTransaction, getTransactionDecoder, signTransaction, verifySignature
} from "@solana/kit";
import type { KeyPairSigner, SignatureBytes } from "@solana/kit";

export const agentRecordWorkerEnabled = false;
export { createAutomaticRecordRuntime } from "./runtime.js";
export interface RecordSigner {
  agentId: string;
  address: string;
  sign(record: AgentRecord, lifetime: SettlementLifetime): Promise<{ signature: string; wireTransaction: string }>;
}
/** The sole signing API compiles its own memo. It never accepts arbitrary bytes. */
export function createAgentRecordSigner(key: KeyPairSigner, options: {
  agentId: string; expectedAddress: string; paymentAddress: string;
}): RecordSigner {
  if (key.address !== address(options.expectedAddress) || key.address === address(options.paymentAddress)) {
    throw new Error("A dedicated pinned record identity is required");
  }
  return {
    agentId: options.agentId, address: key.address,
    async sign(record, lifetime) {
      if (record.agentId !== options.agentId || record.signer !== key.address) throw new Error("Record identity mismatch");
      const tx = compileTransaction(buildAgentRecordMessage(record, lifetime));
      const signed = await signTransaction([key.keyPair], tx);
      return { signature: getSignatureFromTransaction(signed),
        wireTransaction: getBase64EncodedWireTransaction(signed) };
    }
  };
}

interface AttemptRow {
  wire_transaction: string; signature: string; blockhash: string;
  last_valid_block_height: string; broadcasts: number; fee_reserved: string;
}
async function assertSignedRecord(record: AgentRecord, life: SettlementLifetime, signed: { signature: string; wireTransaction: string }): Promise<void> {
  const wire = Buffer.from(signed.wireTransaction, "base64");
  if (wire.toString("base64") !== signed.wireTransaction || wire.length > 1232) throw new Error("Invalid record wire encoding");
  const tx = getTransactionDecoder().decode(wire);
  const bytes = compileAgentRecord(record, life);
  const signatures = Object.entries(tx.signatures);
  const sig = signatures[0]?.[1];
  if (signatures.length !== 1 || signatures[0]?.[0] !== record.signer || !sig ||
    getSignatureFromTransaction(tx) !== signed.signature ||
    bytes.length !== tx.messageBytes.length || !bytes.every((value, index) => value === tx.messageBytes[index]) ||
    !await verifySignature(await getPublicKeyFromAddress(address(record.signer)), sig as SignatureBytes, tx.messageBytes)) {
    throw new Error("Invalid persisted record bytes");
  }
}
async function transaction<T>(pool: Pool, action: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SET LOCAL statement_timeout = '5000ms'");
    const result = await action(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK"); throw error;
  } finally { db.release(); }
}
async function read(db: Pick<Pool, "query">, jobId: string, kind: string, agentId: string): Promise<RecordRow | null> {
  const { rows } = await db.query<RecordRow>(
    "SELECT * FROM aetherx.agent_records WHERE job_id = $1 AND kind = $2 AND agent_id = $3", [jobId, kind, agentId]);
  return rows[0] ?? null;
}
async function attempt(db: Pick<Pool, "query">, jobId: string, kind: string): Promise<AttemptRow | null> {
  const { rows } = await db.query<AttemptRow>(
    "SELECT * FROM aetherx.agent_record_attempts WHERE job_id = $1 AND kind = $2", [jobId, kind]);
  return rows[0] ?? null;
}

/**
 * Injectable RPC only. Explicit callers decide whether it is fake or live.
 * Persist before send; serialize preparation/sends with the record row lock.
 * Once signed, expiry/unknown/failed never creates replacement bytes.
 */
export function createAgentRecordWorker(options: { pool: Pool; signer: RecordSigner; rpc: JsonRpcCall; rpcTimeoutMs?: number }) {
  const { pool, signer } = options;
  const timeoutMs = options.rpcTimeoutMs ?? 5000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new Error("Invalid record RPC timeout");
  const rpc: JsonRpcCall = async (method, params) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([options.rpc(method, params), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Record RPC timed out")), timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  };
  async function lifetime(): Promise<SettlementLifetime> {
    // Network verification precedes signing and all other chain operations.
    const genesis = await rpc("getGenesisHash", []);
    if (typeof genesis !== "string" || checkDevnetGenesis(genesis)) throw new Error("Record worker requires Devnet");
    const raw = await rpc("getLatestBlockhash", [{ commitment: "finalized" }]) as {
      value?: { blockhash?: unknown; lastValidBlockHeight?: unknown }
    };
    if (typeof raw?.value?.blockhash !== "string" || typeof raw.value.lastValidBlockHeight !== "number" ||
      !Number.isSafeInteger(raw.value.lastValidBlockHeight) || raw.value.lastValidBlockHeight < 0) throw new Error("Invalid blockhash lifetime");
    return { blockhash: raw.value.blockhash, lastValidBlockHeight: BigInt(raw.value.lastValidBlockHeight) };
  }
  async function prepare(jobId: string, kind: "request" | "response"): Promise<void> {
    const current = await read(pool, jobId, kind, signer.agentId);
    if (!current) throw new Error("Record not queued for this identity");
    if (current.signer !== signer.address) throw new Error("Signer pin mismatch");
    if (current.state !== "QUEUED") return;
    const life = await lifetime();
    const quote = await rpc("getFeeForMessage", [getBase64Decoder().decode(compileAgentRecord(recordPayload(current), life)),
      { commitment: "finalized" }]) as { value?: unknown };
    if (typeof quote?.value !== "number" || !Number.isSafeInteger(quote.value) || quote.value < 0) throw new Error("Record fee quote unavailable");
    const quotedFee = BigInt(quote.value);
    await transaction(pool, async (db) => {
      await db.query("SELECT 1 FROM aetherx.agent_records WHERE job_id = $1 AND kind = $2 FOR UPDATE", [jobId, kind]);
      const row = await read(db, jobId, kind, signer.agentId);
      if (!row || row.state !== "QUEUED") return;
      if (row.signer !== signer.address) throw new Error("Signer pin mismatch");
      const pins = await db.query<{ address: string; max_fee_lamports: string; available: string }>(
        `SELECT address, max_fee_lamports,
          (fee_allowance_lamports - reserved_fee_lamports - spent_fee_lamports)::text AS available
         FROM aetherx.record_identities WHERE agent_id = $1 FOR UPDATE`, [signer.agentId]);
      const pin = pins.rows[0];
      if (!pin || pin.address !== signer.address || BigInt(pin.available) < BigInt(pin.max_fee_lamports)) throw new Error("Record fee allowance exhausted");
      if (quotedFee > BigInt(pin.max_fee_lamports)) throw new Error("Record fee quote exceeds cap");
      const payload = recordPayload(row);
      const signed = await signer.sign(payload, life);
      await assertSignedRecord(payload, life, signed);
      await db.query(`INSERT INTO aetherx.agent_record_attempts
        (job_id, kind, signature, wire_transaction, blockhash, last_valid_block_height, fee_reserved) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [jobId, kind, signed.signature, signed.wireTransaction, life.blockhash, life.lastValidBlockHeight.toString(), pin.max_fee_lamports]);
      await db.query("UPDATE aetherx.record_identities SET reserved_fee_lamports = reserved_fee_lamports + $2::numeric WHERE agent_id = $1",
        [signer.agentId, pin.max_fee_lamports]);
      await db.query("UPDATE aetherx.agent_records SET signature = $3, state = 'SIGNED' WHERE job_id = $1 AND kind = $2",
        [jobId, kind, signed.signature]);
    });
  }
  async function reconcile(jobId: string, kind: "request" | "response"): Promise<string> {
    const row = await read(pool, jobId, kind, signer.agentId);
    const saved = await attempt(pool, jobId, kind);
    if (!row || !saved) throw new Error("No persisted record attempt");
    if (row.signer !== signer.address) throw new Error("Signer pin mismatch");
    await assertSignedRecord(recordPayload(row), {
      blockhash: saved.blockhash, lastValidBlockHeight: BigInt(saved.last_valid_block_height)
    }, { signature: saved.signature, wireTransaction: saved.wire_transaction });
    if (row.state === "FINALIZED" || row.state === "FAILED") return row.state;
    const landed = await fetchLandedTransaction(rpc, saved.signature);
    if (!landed) return row.state;
    const checked = await checkAgentRecord(landed, {
      record: recordPayload(row), signature: saved.signature, wireTransaction: saved.wire_transaction,
      lifetime: { blockhash: saved.blockhash, lastValidBlockHeight: BigInt(saved.last_valid_block_height) }
    });
    if (checked.status === "mismatch") throw new Error("Record receipt mismatch");
    const state = checked.status === "failed" ? "FAILED" : checked.commitment === "finalized" ? "FINALIZED" : "CONFIRMED";
    if (checked.feeLamports > BigInt(saved.fee_reserved)) throw new Error("Record fee exceeds dedicated allowance; inspect manually");
    await transaction(pool, async (db) => {
      await db.query("SELECT 1 FROM aetherx.agent_records WHERE job_id = $1 AND kind = $2 FOR UPDATE", [jobId, kind]);
      const current = await read(db, jobId, kind, signer.agentId);
      if (!current || current.state === "FINALIZED" || current.state === "FAILED") return;
      if (current.state === "CONFIRMED" && state === "CONFIRMED") return;
      await db.query(`UPDATE aetherx.agent_records SET state = $3, slot = $4, fee_lamports = $5, verified_at = now()
        WHERE job_id = $1 AND kind = $2`, [jobId, kind, state, checked.slot.toString(), checked.feeLamports.toString()]);
      if (state === "FINALIZED" || state === "FAILED") {
        await db.query(`UPDATE aetherx.record_identities SET reserved_fee_lamports = reserved_fee_lamports - $2::numeric,
          spent_fee_lamports = spent_fee_lamports + $3::numeric WHERE agent_id = $1`,
        [signer.agentId, saved.fee_reserved, checked.feeLamports.toString()]);
      }
    });
    return state;
  }
  async function run(jobId: string, kind: "request" | "response"): Promise<string> {
    await prepare(jobId, kind);
    const state = await reconcile(jobId, kind);
    if (["CONFIRMED", "FINALIZED", "FAILED"].includes(state)) return state;
    // Genesis is rechecked before every send, including persisted-attempt restarts.
    const genesis = await rpc("getGenesisHash", []);
    if (typeof genesis !== "string" || checkDevnetGenesis(genesis)) throw new Error("Record worker requires Devnet");
    const height = await rpc("getBlockHeight", [{ commitment: "finalized" }]);
    if (typeof height !== "number" || !Number.isSafeInteger(height) || height < 0) throw new Error("Invalid block height");
    const send = await transaction(pool, async (db) => {
      await db.query("SELECT 1 FROM aetherx.agent_records WHERE job_id = $1 AND kind = $2 FOR UPDATE", [jobId, kind]);
      const row = await read(db, jobId, kind, signer.agentId);
      const saved = await attempt(db, jobId, kind);
      if (!row || !saved || !["SIGNED", "UNKNOWN"].includes(row.state)) return null;
      if (BigInt(height) > BigInt(saved.last_valid_block_height) || saved.broadcasts >= 3) {
        await db.query("UPDATE aetherx.agent_records SET state = 'UNKNOWN' WHERE job_id = $1 AND kind = $2", [jobId, kind]);
        return null;
      }
      // Commit send count and unknown outcome BEFORE I/O. A lost answer is not failure evidence.
      await db.query("UPDATE aetherx.agent_record_attempts SET broadcasts = broadcasts + 1 WHERE job_id = $1 AND kind = $2", [jobId, kind]);
      await db.query("UPDATE aetherx.agent_records SET state = 'UNKNOWN' WHERE job_id = $1 AND kind = $2", [jobId, kind]);
      return saved;
    });
    if (send) {
      try {
        const signature = await rpc("sendTransaction", [send.wire_transaction, {
          encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 0
        }]);
        if (signature !== send.signature) throw new Error("Unexpected record signature");
      } catch { return "UNKNOWN"; }
    }
    return reconcile(jobId, kind);
  }
  return { prepare, reconcile, run };
}
