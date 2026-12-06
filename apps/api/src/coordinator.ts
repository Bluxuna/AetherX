/**
 * S7-01: the coordinator loop of the API process. It consumes the durable
 * `coordinate_job` work the dashboard enqueues with each goal and runs the S4
 * workflow on the REQUESTED job, one at a time, under the job's own policy.
 *
 * - Only plain goals (exactly `brief` and `productId`) are consumed; approved
 *   changed-term replacements keep their separate exact-approval path.
 * - A goal that needs clarification, is unsupported, or fails before any
 *   offer is accepted ends as REJECTED with a public reason, so it is never
 *   retried in a loop (and never costs a second model call).
 * - A WORKING job (dispatch interrupted after the reservation) is resumed a
 *   bounded number of times; its reservation stays held meanwhile.
 * - A payable job gets one durable `settle_payment` work item; the payment
 *   worker, the only key holder, settles it.
 */
import { appendJobEvent, claimWork, completeWork, enqueueWork, getJob, startPollingLoop, transitionJobState } from "@aetherx/db";
import type { Pool } from "pg";
import { resumeContentJob, runQueuedContentJob } from "./workflow.js";
import type { WorkflowConfig, WorkflowOutcome } from "./workflow.js";

export type CoordinatorConfig = Omit<WorkflowConfig, "policyId" | "signal">;

export interface CoordinatorOptions {
  /** Delivery deadline given to each job, from when it is picked up. */
  deliveryWindowMs?: number;
  intervalMs?: number;
  maxResumes?: number;
  /** Lease owner name for claimed work items. */
  workerId?: string;
  /**
   * Goals started per rolling hour (each costs up to two model calls). Further
   * goals stay queued as REQUESTED until the window frees up. Default 20.
   */
  maxJobsPerHour?: number;
  now?: () => number;
  log?: (entry: Record<string, unknown>) => void;
}

const DONE_STATES = new Set(["clarification", "stopped", "no-offer"]);

export function createCoordinator(config: CoordinatorConfig, options: CoordinatorOptions = {}) {
  const deliveryWindowMs = options.deliveryWindowMs ?? 600_000;
  const maxResumes = options.maxResumes ?? 3;
  const log = options.log ?? (() => undefined);
  const workerId = options.workerId ?? "coordinator";
  const maxJobsPerHour = options.maxJobsPerHour ?? 20;
  if (!Number.isInteger(maxJobsPerHour) || maxJobsPerHour < 1 || maxJobsPerHour > 1000) throw new RangeError("maxJobsPerHour must be 1..1000");
  const now = options.now ?? Date.now;
  const started: number[] = [];
  const pool: Pool = config.pool;
  let active: Promise<void> | null = null;

  async function reject(jobId: string, reason: string): Promise<void> {
    const moved = await transitionJobState(pool, { jobId, ownerId: config.ownerId, from: "REQUESTED", to: "REJECTED" });
    if (moved !== null) await appendJobEvent(pool, jobId, "COORDINATOR_STOPPED", { reason: reason.slice(0, 200) });
  }

  async function afterOutcome(jobId: string, outcome: WorkflowOutcome): Promise<void> {
    log({ event: "job-outcome", jobId, status: outcome.status, ...("reason" in outcome ? { reason: outcome.reason } : {}) });
    if (outcome.status === "payable") {
      await enqueueWork(pool, { kind: "settle_payment", jobId });
      log({ event: "settlement-queued", jobId, amount: outcome.amount, providerId: outcome.providerId });
    } else if (DONE_STATES.has(outcome.status)) {
      // clarification/stopped return before the job leaves REQUESTED; no-offer already moved it.
      if (outcome.status !== "no-offer") {
        await reject(jobId, outcome.status === "clarification" ? `clarification needed: ${outcome.question}`
          : outcome.status === "stopped" ? outcome.reason : "no-offer");
      }
    } else if (outcome.status === "refused" && outcome.step === "job") {
      await reject(jobId, outcome.reason);
    }
  }

  async function sweep(signal?: AbortSignal): Promise<void> {
    for (let claimed = 0; claimed < 5 && !signal?.aborted; claimed += 1) {
      while (started.length > 0 && started[0]! <= now() - 3_600_000) started.shift();
      if (started.length >= maxJobsPerHour) {
        log({ event: "rate-limited", maxJobsPerHour });
        break;
      }
      const lease = await claimWork(pool, { owner: workerId, kinds: ["coordinate_job"], durationMs: 300_000 });
      if (!lease) break;
      const jobId = lease.jobId;
      const job = jobId ? await getJob(pool, config.ownerId, jobId) : null;
      const plain = job?.state === "REQUESTED" && Object.keys(job.request).length === 2 &&
        typeof job.request["brief"] === "string" && typeof job.request["productId"] === "string";
      if (!job || !jobId || !plain) {
        // Another owner's job, an already-handled job, or an approved replacement
        // (which keeps its exact-approval path): nothing to run here.
        if (job && jobId && job.state === "REQUESTED") await reject(jobId, "approved replacements are not executed by this coordinator");
        log({ event: "work-skipped", jobId, state: job?.state ?? null });
        await completeWork(pool, lease);
        continue;
      }
      started.push(now());
      log({ event: "job-picked", jobId });
      const deadline = new Date(Date.now() + deliveryWindowMs).toISOString().replace(/\.\d{3}Z$/, "Z");
      try {
        const outcome = await runQueuedContentJob({ ...config, policyId: job.policyId, ...(signal ? { signal } : {}) },
          { jobId, deliveryDeadline: deadline });
        await afterOutcome(jobId, outcome);
      } catch (error) {
        log({ event: "job-error", jobId, error: error instanceof Error ? error.name : "unknown" });
        // Still REQUESTED means nothing was accepted or reserved: end it instead of retrying.
        await reject(jobId, "coordinator error before any offer was accepted").catch(() => undefined);
      }
      await completeWork(pool, lease);
    }
    const working = await pool.query<{ id: string; policy_id: string; resumes: number }>(
      `SELECT j.id, j.policy_id, (SELECT count(*)::int FROM aetherx.job_events e
          WHERE e.job_id = j.id AND e.type = 'COORDINATOR_RESUME') AS resumes
         FROM aetherx.jobs j WHERE j.owner_id = $1 AND j.state = 'WORKING'
          AND j.updated_at < now() - interval '30 seconds'
        ORDER BY j.updated_at, j.id LIMIT 5`, [config.ownerId]);
    for (const job of working.rows) {
      if (signal?.aborted || job.resumes >= maxResumes) continue;
      await appendJobEvent(pool, job.id, "COORDINATOR_RESUME", { attemptNumber: job.resumes + 1 });
      try {
        const outcome = await resumeContentJob({ ...config, policyId: job.policy_id, ...(signal ? { signal } : {}) }, job.id);
        await afterOutcome(job.id, outcome);
      } catch (error) {
        log({ event: "resume-error", jobId: job.id, error: error instanceof Error ? error.name : "unknown" });
      }
    }
  }

  function runOnce(signal?: AbortSignal): Promise<void> {
    if (!active) active = sweep(signal).finally(() => { active = null; });
    return active;
  }

  return {
    runOnce,
    start: () => startPollingLoop(runOnce, {
      intervalMs: options.intervalMs ?? 2000,
      onError: () => log({ event: "loop-error" })
    })
  };
}
