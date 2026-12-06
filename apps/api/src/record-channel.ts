/**
 * Optional SC-35 coordinator channel, using public persisted facts only.
 * Another process drains the isolated record queue; this module never signs.
 */
import type { Pool } from "pg";
import { listAgentRecords, queueAgentRequest } from "@aetherx/db";

export function createPostgresRecordChannel(pool: Pool, ownerId: string) {
  return {
    async request(jobId: string): Promise<boolean> {
      await queueAgentRequest(pool, ownerId, jobId);
      return (await listAgentRecords(pool, ownerId, jobId)).some((row) => row.record.kind === "request" && row.state === "FINALIZED");
    },
    async response(jobId: string): Promise<boolean> {
      const records = await listAgentRecords(pool, ownerId, jobId);
      const request = records.find((row) => row.record.kind === "request");
      const response = records.find((row) => row.record.kind === "response");
      if (!request || !response || response.record.kind !== "response" || request.state !== "FINALIZED" ||
        response.state !== "FINALIZED" || response.record.requestSignature !== request.signature) return false;
      // Completion is separate from validation. Only an independently accepted,
      // matching result can advance toward signing authorization.
      const { rows } = await pool.query<{ matches: boolean }>(
        `SELECT verifier_outcome = 'ACCEPTED' AND result_hash = $2 AND agreement_hash = $3
          AND provider_id = $4 AND input_hash = $5 AS matches FROM aetherx.results WHERE job_id = $1`,
        [jobId, response.record.resultHash, response.record.agreementHash, response.record.providerId, response.record.inputHash]);
      return rows[0]?.matches === true;
    }
  };
}
