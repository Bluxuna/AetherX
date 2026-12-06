/** SC-35 browser-safe, hash-only Solana Memo records. No financial authority. */
import { z } from "zod";
import { addressSchema, transactionSignatureSchema } from "./schemas.js";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const common = {
  version: z.literal("aetherx:record:v1"),
  jobId: id, agentId: id, signer: addressSchema, providerId: id,
  agreementHash: hash, inputHash: hash
};
export const agentRecordSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...common, kind: z.literal("request") }),
  z.strictObject({ ...common, kind: z.literal("response"), resultHash: hash, requestSignature: transactionSignatureSchema })
]);
export type AgentRecord = z.infer<typeof agentRecordSchema>;

/**
 * Compact positional representation, well below Solana's wire-size limit.
 * Hashes reference off-chain data; never include briefs or generated text.
 */
export function agentRecordMemo(input: AgentRecord): string {
  const record = agentRecordSchema.parse(input);
  return JSON.stringify([
    record.version, record.kind, record.jobId, record.agentId, record.signer, record.providerId,
    record.agreementHash, record.inputHash,
    ...(record.kind === "response" ? [record.resultHash, record.requestSignature] : [])
  ]);
}
