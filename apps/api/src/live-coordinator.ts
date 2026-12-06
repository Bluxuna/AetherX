/**
 * SC-38: durable local dashboard consumer. No payment key or RPC capability.
 * Interrupted pre-acceptance work is not blindly restarted; accepted work
 * resumes from its immutable agreement. Durable attempts remain bounded.
 */
import {
  appendJobEvent, claimWork, completeWork, failWork, getJob, reserveBudget, startPollingLoop, transitionJobState
} from "@aetherx/db";
import type { Pool } from "pg";
import { resumeContentJob, runApprovedContentJob, runQueuedContentJob } from "./workflow.js";
import type { WorkflowConfig, WorkflowOutcome } from "./workflow.js";

export function createLiveCoordinator(options: {
  pool: Pool; lockPool: Pool; ownerId: string; workerId: string;
  configure(policyId: string): WorkflowConfig;
  intervalMs?: number; retryAfterMs?: number; maxAttempts?: number; onError?: () => void;
}) {
  if (options.pool === options.lockPool) throw new Error("Use a separate coordinator lock pool");
  const maxAttempts = options.maxAttempts ?? 3;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) throw new Error("Invalid coordinator attempt cap");
  let active: Promise<void> | null = null;
  async function tick(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    const work = await claimWork(options.pool, {
      owner: options.workerId, kinds: ["coordinate_job"], durationMs: 600_000
    });
    if (!work) return;
    if (!work.jobId || work.attempts > maxAttempts) {
      await failWork(options.pool, work);
      return;
    }
    const jobId = work.jobId;
    const lock = await options.lockPool.connect();
    const abort = new AbortController();
    const stop = () => abort.abort();
    const disconnected = () => { abort.abort(); options.onError?.(); };
    lock.on("error", disconnected);
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) abort.abort();
    let locked = false;
    try {
      const { rows } = await lock.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked", [`aetherx:live-job:${jobId}`]);
      locked = rows[0]?.locked === true;
      if (!locked || abort.signal.aborted) {
        await failWork(options.pool, work, options.retryAfterMs ?? 5000);
        return;
      }
      const job = await getJob(options.pool, options.ownerId, jobId);
      if (!job) { await failWork(options.pool, work); return; }
      const config = { ...options.configure(job.policyId), signal: abort.signal };
      if (config.pool !== options.pool || config.ownerId !== options.ownerId || config.policyId !== job.policyId || config.records) {
        throw new Error("Invalid live coordinator ownership or record mode");
      }
      let outcome: WorkflowOutcome | undefined;
      if (job.state === "REQUESTED" && work.attempts === 1) {
        outcome = job.request["approval"] ? await runApprovedContentJob(config, jobId) :
          await runQueuedContentJob(config, { jobId, deliveryDeadline: new Date(Math.floor((Date.now() + 300_000) / 1000) * 1000).toISOString().replace(".000Z", "Z") });
      } else if (job.state === "OFFER_ACCEPTED") {
        const reservation = await reserveBudget(options.pool, options.ownerId, jobId);
        if (reservation.status !== "refused") outcome = await resumeContentJob(config, jobId);
        else await appendJobEvent(options.pool, jobId, "COORDINATION_STOPPED", { reason: reservation.reason });
      } else if (job.state === "WORKING" || job.state === "RESULT_VALIDATED") {
        outcome = await resumeContentJob(config, jobId);
      } else if (job.state === "REQUESTED" || job.state === "QUOTING") {
        // A crash may have consumed the extraction call. Require a new user goal.
        const client = await options.pool.connect();
        try {
          await client.query("BEGIN");
          const changed = await transitionJobState(client, { ownerId: options.ownerId, jobId, from: job.state,
            to: "REJECTED", expectedRevision: job.revision });
          if (changed !== null) await appendJobEvent(client, jobId, "COORDINATION_STOPPED", { reason: "interrupted-before-acceptance" });
          await client.query("COMMIT");
        } catch (error) { await client.query("ROLLBACK"); throw error; }
        finally { client.release(); }
      }
      if (outcome?.status === "clarification" || outcome?.status === "stopped") {
        const client = await options.pool.connect();
        try {
          await client.query("BEGIN");
          const changed = await transitionJobState(client, { ownerId: options.ownerId, jobId, from: "REQUESTED", to: "REJECTED" });
          if (changed !== null) await appendJobEvent(client, jobId, "COORDINATION_STOPPED", {
            reason: outcome.status === "clarification" ? "clarification-required-submit-a-new-goal" : outcome.reason
          });
          await client.query("COMMIT");
        } catch (error) { await client.query("ROLLBACK"); throw error; }
        finally { client.release(); }
      }
      if (abort.signal.aborted || outcome?.status === "delivery-pending") {
        if (!abort.signal.aborted && work.attempts >= maxAttempts) await appendJobEvent(options.pool, jobId, "COORDINATION_STOPPED", {
          reason: "provider-unavailable-or-interrupted-generation", attempts: work.attempts
        });
        await failWork(options.pool, work, work.attempts < maxAttempts ? options.retryAfterMs ?? 5000 : undefined);
      } else {
        if (outcome?.status === "refused") await appendJobEvent(options.pool, jobId, "COORDINATION_STOPPED", { reason: outcome.reason });
        await completeWork(options.pool, work);
      }
    } catch {
      options.onError?.();
      await failWork(options.pool, work, work.attempts < maxAttempts ? options.retryAfterMs ?? 5000 : undefined);
    } finally {
      signal?.removeEventListener("abort", stop);
      try {
        if (locked) await lock.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [`aetherx:live-job:${jobId}`]);
        lock.off("error", disconnected); lock.release();
      } catch { lock.off("error", disconnected); lock.release(true); }
    }
  }
  function runOnce(signal?: AbortSignal): Promise<void> {
    if (!active) active = tick(signal).finally(() => { active = null; });
    return active;
  }
  return { runOnce, start: (signal?: AbortSignal) => startPollingLoop(runOnce, {
    intervalMs: options.intervalMs ?? 1000, ...(options.onError ? { onError: options.onError } : {}),
    ...(signal ? { signal } : {})
  }) };
}
