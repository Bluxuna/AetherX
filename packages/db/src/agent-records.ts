/** SC-35: public record projection and role-scoped queueing. No signing capability. */
import type { Pool } from "pg";
import { agentRecordSchema } from "@aetherx/protocol";
import type { AgentRecord } from "@aetherx/protocol";
import { agentRecordViewSchema } from "@aetherx/protocol/dashboard";
import type { JobView } from "@aetherx/protocol/dashboard";

export interface RecordRow {
  job_id: string; kind: "request" | "response"; agent_id: string; signer: string; provider_id: string;
  agreement_hash: string; input_hash: string; result_hash: string | null; request_signature: string | null;
  state: "QUEUED" | "SIGNED" | "UNKNOWN" | "CONFIRMED" | "FINALIZED" | "FAILED";
  signature: string | null; slot: string | null; fee_lamports: string | null; verified_at: Date | null;
}
export function recordPayload(row: RecordRow): AgentRecord {
  return agentRecordSchema.parse({
    version: "aetherx:record:v1", kind: row.kind, jobId: row.job_id, agentId: row.agent_id,
    signer: row.signer, providerId: row.provider_id, agreementHash: row.agreement_hash, inputHash: row.input_hash,
    ...(row.kind === "response" ? { resultHash: row.result_hash, requestSignature: row.request_signature } : {})
  });
}
export type AgentRecordView = JobView["agentRecords"][number];

/** API role only; caller is the authenticated owner, never browser-supplied. */
export async function queueAgentRequest(pool: Pick<Pool, "query">, ownerId: string, jobId: string): Promise<void> {
  await pool.query("SELECT aetherx.queue_agent_request($1, $2)", [ownerId, jobId]);
}
/** Provider role only; the database derives the hash from its completed durable task. */
export async function queueAgentResponse(pool: Pick<Pool, "query">, providerId: string, jobId: string): Promise<string> {
  const { rows } = await pool.query<{ hash: string }>("SELECT aetherx.queue_agent_response($1, $2) AS hash", [providerId, jobId]);
  const hash = rows[0]?.hash;
  if (!hash) throw new Error("Completion record was not queued");
  return hash;
}
export async function hasAgentRequest(pool: Pick<Pool, "query">, providerId: string, jobId: string, agreementHash: string): Promise<boolean> {
  const { rows } = await pool.query<{ received: boolean }>(
    "SELECT aetherx.has_agent_request($1, $2, $3) AS received", [providerId, jobId, agreementHash]);
  return rows[0]?.received === true;
}
export async function listAgentRecords(pool: Pick<Pool, "query">, ownerId: string, jobId: string): Promise<AgentRecordView[]> {
  const { rows } = await pool.query<RecordRow>(`SELECT r.* FROM aetherx.agent_records r JOIN aetherx.jobs j ON j.id = r.job_id
    WHERE j.owner_id = $1 AND j.id = $2 ORDER BY r.kind DESC`, [ownerId, jobId]);
  return rows.map((row) => agentRecordViewSchema.parse({
    record: recordPayload(row), state: row.state, signature: row.signature,
    slot: row.slot, feeLamports: row.fee_lamports, verifiedAt: row.verified_at?.toISOString() ?? null
  }));
}
