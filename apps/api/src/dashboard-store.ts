import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  appendJobEvent, authorizeNewAttempt, createJob, createPolicy, enqueueWork, getJob, getPolicy,
  listJobEvents, listJobs, listPolicies, listReceipts, releaseReservation, revokePolicy,
   transitionJobState, updatePolicyTerms, listAgentRecords
} from "@aetherx/db";
import { canonicalBytes, hashAgreement, hashContentInput, parseEnvelope } from "@aetherx/protocol";
import {
  eventSchema, jobViewSchema, metadataSchema, offerSchema, policyTermsSchema, resultSchema
} from "@aetherx/protocol/dashboard";
import type {
  ApprovalInput, DashboardMetadata, GoalInput, JobSummaryView, JobView, PolicyTerms, PolicyView, ProgressEvent
} from "@aetherx/protocol/dashboard";

export class DashboardError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 503, readonly code: string) { super(code); }
}

export interface DashboardStore {
  metadata(): Promise<DashboardMetadata>;
  policies(ownerId: string): Promise<PolicyView[]>;
  savePolicy(ownerId: string, policyId: string, terms: PolicyTerms, expectedRevision?: number): Promise<void>;
  revoke(ownerId: string, policyId: string): Promise<void>;
  jobs(ownerId: string): Promise<JobSummaryView[]>;
  job(ownerId: string, jobId: string): Promise<JobView | null>;
  create(ownerId: string, goal: GoalInput): Promise<void>;
  approve(ownerId: string, jobId: string, input: ApprovalInput): Promise<string>;
  cancel(ownerId: string, jobId: string, expectedRevision: number): Promise<void>;
  retry(ownerId: string, jobId: string, expectedRevision: number): Promise<void>;
  events(ownerId: string, jobId: string, afterSeq: number): Promise<ProgressEvent[]>;
}

const digest = (value: Record<string, unknown>): string => createHash("sha256").update(canonicalBytes(value)).digest("hex");
const cancelable = new Set(["REQUESTED", "QUOTING", "NEEDS_APPROVAL", "OFFER_ACCEPTED", "WORKING", "DELIVERED", "RESULT_VALIDATED"]);
const publicEventKeys = new Set([
  "from", "to", "state", "revision", "reason", "providerId", "offerId", "offerVersion", "agreementHash",
  "amount", "policyRevision", "commitment", "attemptNumber", "sourceJobId", "newJobId", "offerHash",
  "feeLamports", "spent", "outcome", "recordKind", "agentId", "signature"
]);

/** Events are audit summaries, not a channel for prompts, keys or signed bytes. */
export function publicEvent(event: { seq: number; type: string; payload: Record<string, unknown>; createdAt: Date }): ProgressEvent {
  const payload = Object.fromEntries(Object.entries(event.payload).filter(([key, value]) =>
    publicEventKeys.has(key) && (typeof value === "boolean" || typeof value === "number" ||
      (typeof value === "string" && value.length <= 256))));
  return eventSchema.parse({ ...event, payload, createdAt: event.createdAt.toISOString() });
}

async function transaction<T>(pool: Pool, action: (client: PoolClient) => Promise<T>, readOnly = false): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (readOnly) await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout = '5000ms'");
    const result = await action(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

/** Throws only a public refusal. Database exceptions never enter HTTP responses. */
function requireSuccess(result: { status: string; reason?: string }): void {
  if (result.status === "refused" || result.status === "invalid") {
    throw new DashboardError(409, result.reason ?? "INVALID_POLICY");
  }
}

/**
 * Uses an API-role pool only. No worker, RPC, model or signing capability.
 * `coordinatorAvailable` describes an independently configured S4 consumer of
 * durable `coordinate_job` work; this module does not start one.
 */
export function createPostgresDashboardStore(pool: Pool, options: {
  executionMode: "offline" | "live"; coordinatorAvailable?: boolean;
}): DashboardStore {
  async function metadata(db: Pick<Pool, "query"> = pool): Promise<DashboardMetadata> {
    const { rows } = await db.query<DashboardMetadata["providers"][number] & { publicKeyPem: string }>(
      `SELECT provider_id AS "providerId", public_key_pem AS "publicKeyPem", mint,
         recipient_owner AS "recipientOwner", recipient_token_account AS "recipientTokenAccount"
       FROM aetherx.agents WHERE enabled ORDER BY provider_id LIMIT 50`);
    return metadataSchema.parse({
      network: "devnet", executionMode: options.executionMode, coordinatorAvailable: options.coordinatorAvailable ?? false,
      providers: rows.map(({ publicKeyPem, ...provider }) => ({
        ...provider, identityFingerprint: createHash("sha256").update(publicKeyPem).digest("hex")
      }))
    });
  }

  async function view(db: Pick<Pool, "query">, ownerId: string, jobId: string): Promise<JobView | null> {
    const job = await getJob(db, ownerId, jobId);
    if (!job) return null;
    const policy = await getPolicy(db, ownerId, job.policyId);
    if (!policy) throw new Error("Missing job policy");
    const agreement = job.agreementBytes ? hashAgreement(JSON.parse(job.agreementBytes.toString("utf8"))).agreement : null;
    if (agreement && (digest(agreement) !== job.agreementHash || agreement.jobId !== job.id ||
      agreement.providerId !== job.providerId || agreement.payment.amount !== job.amount)) throw new Error("Corrupt agreement binding");
    const registry = await metadata(db);
    const offerRows = await db.query<{ envelope: unknown }>(
      `SELECT o.envelope FROM aetherx.offers o JOIN aetherx.jobs j ON j.id = o.job_id
       WHERE j.id = $1 AND j.owner_id = $2 ORDER BY o.received_at, o.provider_id, o.offer_version LIMIT 100`, [jobId, ownerId]);
    const eventRows = await db.query<{ payload: Record<string, unknown> }>(
      `SELECT e.payload FROM aetherx.job_events e JOIN aetherx.jobs j ON j.id = e.job_id
       WHERE j.id = $1 AND j.owner_id = $2 AND e.type = 'APPROVAL_REQUIRED' ORDER BY e.seq DESC LIMIT 1`, [jobId, ownerId]);
    const proposed = offerSchema.safeParse(eventRows.rows[0]?.payload["proposedOffer"]);
    const intentRows = await db.query<{ id: string; retryAllowed: boolean }>(
      `SELECT i.id::text, i.state = 'UNKNOWN'
          AND NOT EXISTS (SELECT 1 FROM aetherx.payment_attempts a WHERE a.intent_id = i.id
                         AND a.state NOT IN ('EXPIRED', 'FAILED'))
          AND EXISTS (SELECT 1 FROM aetherx.payment_attempts a WHERE a.intent_id = i.id)
          AND i.authorized_attempts = (SELECT count(*) FROM aetherx.payment_attempts a WHERE a.intent_id = i.id)
          AS "retryAllowed"
       FROM aetherx.payment_intents i JOIN aetherx.jobs j ON j.id = i.job_id
       WHERE j.id = $1 AND j.owner_id = $2`, [jobId, ownerId]);
    const reservationRows = await db.query<{ amount: string; state: "RESERVED" | "RELEASED" | "SPENT" }>(
      `SELECT r.amount::text, r.state FROM aetherx.budget_reservations r JOIN aetherx.jobs j ON j.id = r.job_id
       WHERE j.id = $1 AND j.owner_id = $2`, [jobId, ownerId]);
    const intrinsicBlock = (offer: NonNullable<typeof proposed.data>): string | null => {
      const pinned = registry.providers.find((provider) => provider.providerId === offer.providerId);
      if (!pinned || pinned.mint !== offer.payment.mint || pinned.recipientOwner !== offer.payment.recipientOwner ||
        pinned.recipientTokenAccount !== offer.payment.recipientTokenAccount) return "Provider or recipient differs from the trusted registry";
      const expectedInputHash = agreement?.inputHash ?? hashContentInput({
        serviceId: offer.serviceId, productId: String(job.request["productId"]),
        brief: String(job.request["brief"]), outputSchemaVersion: offer.outputSchemaVersion
      });
      if (offer.jobId !== jobId || offer.productId !== (job.request["productId"] ?? agreement?.productId) ||
        offer.inputHash !== expectedInputHash || offer.buyerId !== (agreement?.buyerId ?? job.request["buyerId"] ?? ownerId) ||
        (agreement && (offer.buyerId !== agreement.buyerId || offer.inputHash !== agreement.inputHash ||
          offer.payment.payer !== agreement.payment.payer || offer.payment.sourceTokenAccount !== agreement.payment.sourceTokenAccount ||
          offer.payment.decimals !== agreement.payment.decimals))) return "Offer differs from the original request or payment source";
      if (Date.now() >= Date.parse(offer.deliveryDeadline) || Date.now() >= Date.parse(offer.payment.paymentExpiry)) return "Offer deadline has expired";
      return null;
    };
    const eligible = (offer: NonNullable<typeof proposed.data>): string | null => {
      const blocked = intrinsicBlock(offer);
      if (blocked) return blocked;
      if (policy.revokedAt || Date.now() < Date.parse(policy.terms.validFrom) || Date.now() >= Date.parse(policy.terms.validUntil)) return "Policy is revoked or expired";
      if (!policy.terms.allowedProviderIds.includes(offer.providerId) || !policy.terms.allowedServiceIds.includes(offer.serviceId) ||
        policy.terms.mint !== offer.payment.mint) return "Provider, service or mint is not allowed";
      const existing = reservationRows.rows[0];
      const available = BigInt(policy.terms.totalBudget) - BigInt(policy.spentAmount) - BigInt(policy.reservedAmount) +
        (existing?.state === "RESERVED" ? BigInt(existing.amount) : 0n);
      if (BigInt(offer.payment.amount) > BigInt(policy.terms.perJobCap) || BigInt(offer.payment.amount) > available) return "Price exceeds current cap or available budget";
      return null;
    };
    const offers = offerRows.rows.map(({ envelope }) => {
      const parsed = parseEnvelope(envelope);
      if (parsed.kind !== "OFFER") throw new Error("Stored offer is not an OFFER");
      const reason = eligible(parsed.payload);
      return { offer: parsed.payload, hash: digest(parsed.payload), eligible: reason === null, reason: reason ?? "Within current policy; acceptance is recorded separately" };
    });
    const proposal = proposed.success ? {
      offer: proposed.data, hash: digest(proposed.data),
      reason: typeof eventRows.rows[0]?.payload["reason"] === "string" ? eventRows.rows[0].payload["reason"].slice(0, 256) : "Changed terms require explicit approval"
    } : null;
    const resultRows = await db.query<{
      result: unknown; verifier_outcome: string; provider_id: string; agreement_hash: string;
      input_hash: string; output_schema_version: string; offer_version: number; hash_valid: boolean;
    }>(
      `SELECT r.result, r.verifier_outcome, r.provider_id, r.agreement_hash, r.input_hash,
         r.output_schema_version, r.offer_version,
         encode(sha256(convert_to(r.result::text, 'UTF8')), 'hex') = r.result_hash AS hash_valid
       FROM aetherx.results r JOIN aetherx.jobs j ON j.id = r.job_id
       WHERE j.id = $1 AND j.owner_id = $2`, [jobId, ownerId]);
    let result: JobView["result"] = null;
    const saved = resultRows.rows[0];
    if (saved) {
      const delivered = resultSchema.safeParse(saved.result);
      const bound = delivered.success && agreement !== null && saved.provider_id === agreement.providerId &&
        saved.agreement_hash === job.agreementHash && saved.offer_version === agreement.offerVersion &&
        saved.input_hash === agreement.inputHash && saved.output_schema_version === agreement.outputSchemaVersion &&
        delivered.data.productId === agreement.productId && saved.hash_valid;
      const accepted = bound && saved.verifier_outcome === "ACCEPTED";
      result = { content: accepted && delivered.success ? delivered.data : null, accepted,
        checks: accepted ? ["Schema, product, provider, input and agreement binding verified", "Semantic quality is not guaranteed"] : ["Result was rejected or its stored binding is invalid"] };
    }
    const receipts = (await listReceipts(db, ownerId, jobId)).map((receipt) => {
      if (!agreement || receipt.agreementHash !== job.agreementHash || receipt.amount !== agreement.payment.amount ||
        receipt.mint !== agreement.payment.mint || receipt.sourceTokenAccount !== agreement.payment.sourceTokenAccount ||
        receipt.recipientTokenAccount !== agreement.payment.recipientTokenAccount) throw new Error("Receipt differs from accepted agreement");
      const { attemptNumber: _attemptNumber, blockTime: _blockTime, ...fields } = receipt;
      void _attemptNumber; void _blockTime;
      return { ...fields, network: "devnet" as const, verifiedAt: receipt.verifiedAt.toISOString() };
    });
    const signingAuthorized = intentRows.rows.length > 0;
    return jobViewSchema.parse({
      id: job.id, policyId: job.policyId, policyRevision: job.policyRevision, revision: job.revision,
      state: job.state, providerId: job.providerId, agreementHash: job.agreementHash, amount: job.amount,
      createdAt: job.createdAt.toISOString(), updatedAt: job.updatedAt.toISOString(),
      brief: job.request["brief"] ?? "", productId: job.request["productId"] ?? agreement?.productId ?? "unknown",
      agreement, offers, result, receipts, agentRecords: await listAgentRecords(db, ownerId, jobId), reservation: reservationRows.rows[0] ?? null,
      signingAuthorized, retryAllowed: intentRows.rows[0]?.retryAllowed === true && policy.revokedAt === null,
      proposal, approvalAllowed: proposal !== null && !signingAuthorized && cancelable.has(job.state) &&
        intrinsicBlock(proposal.offer) === null,
      blockReason: proposal ? (signingAuthorized ? "Signing authorization already crossed the revocation cutoff" : eligible(proposal.offer)) : null
    });
  }

  async function lockJobForAction(client: PoolClient, ownerId: string, jobId: string): Promise<void> {
    // Intent, reservation, job, policy: never wait for a worker-held intent
    // while holding a reservation or job that the worker itself needs.
    const locked = await client.query<{ locked: boolean }>("SELECT aetherx.lock_dashboard_job($1, $2) AS locked", [ownerId, jobId]);
    if (!locked.rows[0]?.locked) throw new DashboardError(404, "NOT_FOUND");
  }
  async function cancelLocked(client: PoolClient, ownerId: string, jobId: string, revision: number): Promise<void> {
    await lockJobForAction(client, ownerId, jobId);
    const locked = await client.query<{ revision: number; state: string }>(
      "SELECT revision, state FROM aetherx.jobs WHERE id = $1 AND owner_id = $2 FOR UPDATE", [jobId, ownerId]);
    const row = locked.rows[0];
    if (!row) throw new DashboardError(404, "NOT_FOUND");
    if (row.revision !== revision) throw new DashboardError(409, "STALE_JOB");
    if (!cancelable.has(row.state)) throw new DashboardError(409, "PAYMENT_OR_JOB_CANNOT_BE_CANCELED");
    const released = await releaseReservation(client, ownerId, jobId, "CANCELED");
    if (released.status === "refused" && released.reason === "no-reservation") {
      // No reservation does not prove no authorization. Check the intent too.
      const intent = await client.query("SELECT 1 FROM aetherx.payment_intents WHERE job_id = $1", [jobId]);
      if (intent.rows.length) throw new DashboardError(409, "PAYMENT_MAY_EXECUTE");
      const changed = await transitionJobState(client, {
        ownerId, jobId, from: row.state as JobView["state"], to: "CANCELED", expectedRevision: revision,
        evidence: { noLivePaymentAttempt: true }
      });
      if (changed === null) throw new DashboardError(409, "STALE_JOB");
    } else requireSuccess(released);
  }

  return {
    metadata,
    policies: (ownerId) => listPolicies(pool, ownerId),
    async savePolicy(ownerId, policyId, terms, expectedRevision) {
      policyTermsSchema.parse(terms);
      const result = expectedRevision === undefined ? await createPolicy(pool, { ownerId, policyId, terms }) :
        await updatePolicyTerms(pool, { ownerId, policyId, terms, expectedRevision });
      requireSuccess(result);
    },
    async revoke(ownerId, policyId) {
      if (!await revokePolicy(pool, ownerId, policyId)) throw new DashboardError(404, "NOT_FOUND");
    },
    async jobs(ownerId) {
      return (await listJobs(pool, ownerId)).map(({ ownerId: _owner, ...job }) => {
        void _owner;
        return { ...job, createdAt: job.createdAt.toISOString(), updatedAt: job.updatedAt.toISOString() };
      });
    },
    job: (ownerId, jobId) => transaction(pool, (client) => view(client, ownerId, jobId), true),
    async create(ownerId, goal) {
      await transaction(pool, async (client) => {
        const result = await createJob(client, { ownerId, jobId: goal.jobId, policyId: goal.policyId, request: { brief: goal.brief, productId: goal.productId } });
        requireSuccess(result);
        if (result.status === "created") {
          await appendJobEvent(client, goal.jobId, "REQUEST_QUEUED");
          await enqueueWork(client, { kind: "coordinate_job", jobId: goal.jobId });
        }
      });
    },
    async approve(ownerId, jobId, input) {
      return transaction(pool, async (client) => {
        await lockJobForAction(client, ownerId, jobId);
        const previous = await client.query<{ new_job_id: string; offer_hash: string; policy_id: string }>(
          `SELECT h.new_job_id, h.offer_hash, j.policy_id FROM aetherx.human_approvals h JOIN aetherx.jobs j ON j.id = h.new_job_id
           WHERE h.source_job_id = $1 AND h.owner_id = $2`, [jobId, ownerId]);
        if (previous.rows[0]) {
          if (previous.rows[0].new_job_id !== input.newJobId || previous.rows[0].offer_hash !== input.offerHash ||
            previous.rows[0].policy_id !== input.policyId) throw new DashboardError(409, "ALREADY_APPROVED_DIFFERENT_TERMS");
          return previous.rows[0].new_job_id;
        }
        const original = await view(client, ownerId, jobId);
        if (!original) throw new DashboardError(404, "NOT_FOUND");
        if (original.revision !== input.expectedRevision) throw new DashboardError(409, "STALE_JOB");
        if (!original.proposal || original.proposal.hash !== input.offerHash || original.signingAuthorized ||
          !cancelable.has(original.state) || input.newJobId === jobId) throw new DashboardError(409, "APPROVAL_NOT_ALLOWED");
        // The explicitly chosen policy may be new. Lock it before rechecking all
        // terms, so revocation/edits cannot race this new authorization record.
        await client.query("SELECT id FROM aetherx.policies WHERE id = $1 AND owner_id = $2 FOR UPDATE", [input.policyId, ownerId]);
        const selectedPolicy = await getPolicy(client, ownerId, input.policyId);
        const proposedOffer = original.proposal.offer;
        const pinned = (await metadata(client)).providers.find((p) => p.providerId === proposedOffer.providerId);
        if (!selectedPolicy || selectedPolicy.revokedAt || Date.now() < Date.parse(selectedPolicy.terms.validFrom) ||
          Date.now() >= Date.parse(selectedPolicy.terms.validUntil) ||
          !selectedPolicy.terms.allowedProviderIds.includes(proposedOffer.providerId) ||
          !selectedPolicy.terms.allowedServiceIds.includes(proposedOffer.serviceId) ||
          selectedPolicy.terms.mint !== proposedOffer.payment.mint ||
          BigInt(proposedOffer.payment.amount) > BigInt(selectedPolicy.terms.perJobCap) ||
          !pinned || pinned.mint !== proposedOffer.payment.mint || pinned.recipientOwner !== proposedOffer.payment.recipientOwner ||
          pinned.recipientTokenAccount !== proposedOffer.payment.recipientTokenAccount ||
          proposedOffer.jobId !== original.id || proposedOffer.productId !== original.productId ||
          proposedOffer.buyerId !== (original.agreement?.buyerId ?? ownerId) ||
          proposedOffer.inputHash !== (original.agreement?.inputHash ?? hashContentInput({
            serviceId: proposedOffer.serviceId, productId: original.productId, brief: original.brief,
            outputSchemaVersion: proposedOffer.outputSchemaVersion
          })) ||
          (original.agreement && (proposedOffer.inputHash !== original.agreement.inputHash ||
            proposedOffer.buyerId !== original.agreement.buyerId || proposedOffer.payment.payer !== original.agreement.payment.payer ||
            proposedOffer.payment.sourceTokenAccount !== original.agreement.payment.sourceTokenAccount ||
            proposedOffer.payment.decimals !== original.agreement.payment.decimals)) ||
          Date.now() >= Date.parse(proposedOffer.deliveryDeadline) || Date.now() >= Date.parse(proposedOffer.payment.paymentExpiry)) {
          throw new DashboardError(409, "PROPOSED_TERMS_NOT_ALLOWED");
        }
        const credited = original.policyId === input.policyId && original.reservation?.state === "RESERVED" ? BigInt(original.reservation.amount) : 0n;
        if (BigInt(proposedOffer.payment.amount) > BigInt(selectedPolicy.terms.totalBudget) - BigInt(selectedPolicy.spentAmount) -
          BigInt(selectedPolicy.reservedAmount) + credited) throw new DashboardError(409, "OVER_BUDGET");
        await cancelLocked(client, ownerId, jobId, input.expectedRevision);
        const created = await createJob(client, {
          ownerId, jobId: input.newJobId, policyId: input.policyId,
          request: { brief: original.brief, productId: original.productId,
            approval: { sourceJobId: jobId, offerHash: input.offerHash, proposedOffer } }
        });
        requireSuccess(created);
        if (created.status !== "created") throw new DashboardError(409, "REPLACEMENT_JOB_EXISTS");
        await client.query(
          `INSERT INTO aetherx.human_approvals (source_job_id, new_job_id, owner_id, offer_hash, policy_revision)
           VALUES ($1, $2, $3, $4, $5)`, [jobId, input.newJobId, ownerId, input.offerHash, created.policyRevision]);
        await appendJobEvent(client, jobId, "APPROVAL_GRANTED", { newJobId: input.newJobId, offerHash: input.offerHash });
        await appendJobEvent(client, input.newJobId, "HUMAN_AUTHORIZATION_RECORDED", { sourceJobId: jobId, offerHash: input.offerHash, policyRevision: created.policyRevision });
        await enqueueWork(client, { kind: "coordinate_job", jobId: input.newJobId });
        return input.newJobId;
      });
    },
    cancel: (ownerId, jobId, revision) => transaction(pool, (client) => cancelLocked(client, ownerId, jobId, revision)),
    async retry(ownerId, jobId, revision) {
      await transaction(pool, async (client) => {
        // Intent lock first. It serializes fresh authorization with the worker.
        await lockJobForAction(client, ownerId, jobId);
        const intent = await client.query<{ id: string }>(
          `SELECT i.id::text FROM aetherx.payment_intents i JOIN aetherx.jobs j ON j.id = i.job_id
           WHERE j.id = $1 AND j.owner_id = $2`, [jobId, ownerId]);
        if (!intent.rows[0]) throw new DashboardError(404, "NOT_FOUND");
        const job = await getJob(client, ownerId, jobId);
        if (!job || job.revision !== revision) throw new DashboardError(409, "STALE_JOB");
        requireSuccess(await authorizeNewAttempt(client, ownerId, intent.rows[0].id));
        await appendJobEvent(client, jobId, "NEW_ATTEMPT_AUTHORIZED");
        await enqueueWork(client, { kind: "settle_payment", jobId });
      });
    },
    async events(ownerId, jobId, afterSeq) {
      return (await listJobEvents(pool, ownerId, jobId, afterSeq, 100)).map(publicEvent);
    }
  };
}
