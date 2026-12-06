/**
 * SC-36: finalized A requests automatically resume their already-accepted jobs.
 * The existing A2A provider queues B's completed response; its isolated record
 * runtime sends it. This coordinator owns no record/payment signing capability.
 */
import type { WorkflowConfig } from "./workflow.js";
import { resumeContentJob } from "./workflow.js";
import { createPostgresRecordChannel } from "./record-channel.js";
import { appendJobEvent, startPollingLoop } from "@aetherx/db";
import type { Pool } from "pg";

export function createAutomaticReplyRuntime(config: WorkflowConfig, options: {
  lockPool: Pool; intervalMs?: number; maxAttempts?: number; onError?: () => void;
  /** Optional trusted restriction; cannot relax the owner/policy/binding checks. */
  shouldHandleJob?: (jobId: string) => boolean;
}) {
  if (!config.records) throw new Error("Automatic replies require the persisted record channel");
  if (options.lockPool === config.pool) throw new Error("Use a separate API-role lock pool to avoid starving workflow queries");
  const maxAttempts = options.maxAttempts ?? 3;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) throw new RangeError("Reply attempts must be 1..10");
  // Use persisted, owner-checked facts even if a caller supplied permissive callbacks.
  const channel = createPostgresRecordChannel(config.pool, config.ownerId);
  const safeConfig: WorkflowConfig = { ...config, records: channel };
  let active: Promise<void> | null = null;
  async function sweep(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    const { rows } = await config.pool.query<{ id: string }>(
      `SELECT j.id FROM aetherx.jobs j JOIN aetherx.agent_records request ON request.job_id = j.id AND request.kind = 'request'
        WHERE j.owner_id = $1 AND j.policy_id = $2 AND request.state = 'FINALIZED'
          AND request.agent_id = $3 AND request.provider_id = j.provider_id AND request.agreement_hash = j.agreement_hash
          AND (j.state = 'WORKING' OR (j.state = 'RESULT_VALIDATED' AND EXISTS (
            SELECT 1 FROM aetherx.agent_records response WHERE response.job_id = j.id AND response.kind = 'response'
              AND response.state = 'FINALIZED' AND response.request_signature = request.signature)))
          AND (SELECT count(*) FROM aetherx.job_events e WHERE e.job_id = j.id AND e.type = 'AUTOMATIC_REPLY_ATTEMPT'
                AND e.payload ->> 'state' = j.state) < $4
        ORDER BY j.created_at, j.id LIMIT 20`, [config.ownerId, config.policyId, config.buyerId, maxAttempts]);
    for (const row of rows) {
      if (signal?.aborted) break;
      if (options.shouldHandleJob && !options.shouldHandleJob(row.id)) continue;
      // Session lock, not a transaction: concurrent local runners cannot dispatch
      // the same job while this bounded external A2A operation is in flight.
      const client = await options.lockPool.connect();
      const abort = new AbortController();
      const stopped = () => abort.abort();
      const disconnected = () => { abort.abort(); options.onError?.(); };
      client.on("error", disconnected);
      signal?.addEventListener("abort", stopped, { once: true });
      if (signal?.aborted) abort.abort();
      let locked = false;
      try {
        const result = await client.query<{ locked: boolean }>(
          "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked", [`aetherx:auto-reply:${row.id}`]);
        locked = result.rows[0]?.locked === true;
        if (!locked) continue;
        const current = await client.query<{ state: string }>(
          "SELECT state FROM aetherx.jobs WHERE id = $1 AND owner_id = $2 AND policy_id = $3",
          [row.id, config.ownerId, config.policyId]);
        const state = current.rows[0]?.state;
        if (state !== "WORKING" && state !== "RESULT_VALIDATED") continue;
        const counts = await client.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM aetherx.job_events WHERE job_id = $1
            AND type = 'AUTOMATIC_REPLY_ATTEMPT' AND payload ->> 'state' = $2`, [row.id, state]);
        if ((counts.rows[0]?.count ?? 0) >= maxAttempts) continue;
        if (signal?.aborted) break;
        await appendJobEvent(client, row.id, "AUTOMATIC_REPLY_ATTEMPT", { state });
        // This step verifies the request again, validates delivery independently,
        // and stops before authorization until B's response is finalized.
        await resumeContentJob({ ...safeConfig, signal: abort.signal }, row.id);
      } catch { options.onError?.(); }
      finally {
        signal?.removeEventListener("abort", stopped);
        try {
          if (locked) await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [`aetherx:auto-reply:${row.id}`]);
          client.off("error", disconnected);
          client.release();
        } catch { client.off("error", disconnected); client.release(true); }
      }
    }
  }
  function runOnce(signal?: AbortSignal): Promise<void> {
    if (!active) active = sweep(signal).finally(() => { active = null; });
    return active;
  }
  function start(signal?: AbortSignal) {
    return startPollingLoop(runOnce, {
      intervalMs: options.intervalMs ?? 1000,
      ...(options.onError ? { onError: options.onError } : {}),
      ...(signal ? { signal } : {})
    });
  }
  return { runOnce, start };
}
