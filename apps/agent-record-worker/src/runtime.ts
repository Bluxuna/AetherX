/** SC-36: drain only this isolated identity's records. No API/provider/model import. */
import type { Pool } from "pg";
import { startPollingLoop } from "@aetherx/db";
import type { createAgentRecordWorker } from "./index.js";

export function createAutomaticRecordRuntime(options: {
  pool: Pool; agentId: string; worker: Pick<ReturnType<typeof createAgentRecordWorker>, "run">;
  intervalMs?: number; onError?: () => void;
}) {
  let active: Promise<void> | null = null;
  let cursor: { time: string; job: string; kind: string } | null = null;
  async function sweep(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    const { rows } = await options.pool.query<{ job_id: string; kind: "request" | "response"; cursor_time: string }>(
      `SELECT job_id, kind, created_at::text AS cursor_time FROM aetherx.agent_records WHERE agent_id = $1
        AND state IN ('QUEUED','SIGNED','UNKNOWN','CONFIRMED')
        AND ($2::timestamptz IS NULL OR (created_at, job_id::text, kind) > ($2::timestamptz, $3::text, $4::text))
        ORDER BY created_at, job_id, kind LIMIT 20`,
      [options.agentId, cursor?.time ?? null, cursor?.job ?? null, cursor?.kind ?? null]);
    if (rows.length === 0) { cursor = null; return; }
    for (const row of rows) {
      if (signal?.aborted) break;
      try { await options.worker.run(row.job_id, row.kind); } catch { options.onError?.(); }
      cursor = { time: row.cursor_time, job: row.job_id, kind: row.kind };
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
