/** SC-35: memo-only transaction construction and independent landed-byte verification. */
import { agentRecordMemo, agentRecordSchema } from "@aetherx/protocol";
import type { AgentRecord } from "@aetherx/protocol";
import { getAddMemoInstruction } from "@solana-program/memo";
import {
  address, appendTransactionMessageInstructions, blockhash, compileTransactionMessage, createTransactionMessage,
  getBase58Decoder, getBase64Encoder, getCompiledTransactionMessageEncoder, getPublicKeyFromAddress,
  getTransactionDecoder, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, verifySignature
} from "@solana/kit";
import type { SignatureBytes } from "@solana/kit";
import { SPL_MEMO_PROGRAM_ID } from "./constants.js";
import type { LandedTransaction } from "./receipt.js";
import type { SettlementLifetime } from "./transfer.js";

export function buildAgentRecordMessage(record: AgentRecord, lifetime: SettlementLifetime) {
  agentRecordSchema.parse(record);
  if (lifetime.lastValidBlockHeight < 0n) throw new Error("Invalid record lifetime");
  return pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(record.signer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({
      blockhash: blockhash(lifetime.blockhash), lastValidBlockHeight: lifetime.lastValidBlockHeight
    }, m),
    (m) => appendTransactionMessageInstructions([getAddMemoInstruction({
      memo: agentRecordMemo(record)
    }, { programAddress: SPL_MEMO_PROGRAM_ID })], m)
  );
}
export function compileAgentRecord(record: AgentRecord, lifetime: SettlementLifetime): Uint8Array {
  return Uint8Array.from(getCompiledTransactionMessageEncoder().encode(compileTransactionMessage(buildAgentRecordMessage(record, lifetime))));
}

export interface AgentRecordAttempt {
  record: AgentRecord;
  lifetime: SettlementLifetime;
  signature: string;
  wireTransaction: string;
}
export type AgentRecordCheck =
  | { status: "verified" | "failed"; commitment: "confirmed" | "finalized"; slot: bigint; feeLamports: bigint }
  | { status: "mismatch" };

/** Verify signer, signature, exact memo-only bytes, execution and commitment. */
export async function checkAgentRecord(landed: LandedTransaction, expected: AgentRecordAttempt): Promise<AgentRecordCheck> {
  try {
    const persisted = getBase64Encoder().encode(expected.wireTransaction);
    if (persisted.length !== landed.transactionBytes.length ||
      !landed.transactionBytes.every((value, index) => value === persisted[index])) return { status: "mismatch" };
    const tx = getTransactionDecoder().decode(landed.transactionBytes);
    const entries = Object.entries(tx.signatures);
    const [signer, signature] = entries[0] ?? [];
    if (entries.length !== 1 || signer !== expected.record.signer || !signature ||
      getBase58Decoder().decode(signature) !== expected.signature) return { status: "mismatch" };
    const reference = compileAgentRecord(expected.record, expected.lifetime);
    if (reference.length !== tx.messageBytes.length || !reference.every((value, index) => value === tx.messageBytes[index])) return { status: "mismatch" };
    const publicKey = await getPublicKeyFromAddress(address(signer));
    if (!await verifySignature(publicKey, signature as SignatureBytes, tx.messageBytes)) return { status: "mismatch" };
    if (!["confirmed", "finalized"].includes(landed.commitment) || landed.blockTime === null ||
      landed.innerInstructionCount !== 0 || landed.loadedAddressCount !== 0 ||
      landed.preTokenBalances.length !== 0 || landed.postTokenBalances.length !== 0 ||
      landed.feeLamports < 0n || landed.slot < 0n) return { status: "mismatch" };
    // A confirmed error can still disappear on a fork. Do not mark it terminal.
    if (landed.error !== null && landed.commitment !== "finalized") return { status: "mismatch" };
    return { status: landed.error === null ? "verified" : "failed",
      commitment: landed.commitment, slot: landed.slot, feeLamports: landed.feeLamports };
  } catch { return { status: "mismatch" }; }
}
