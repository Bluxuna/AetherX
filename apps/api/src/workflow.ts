import { createHash, createPublicKey, randomBytes, randomUUID } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  acceptAgreement, appendJobEvent, authorizeSigningAndQueue, createJob, getJob, getPolicy, recordDispatch, recordOffer, recordResult,
  releaseReservation, reserveBudget, transitionJobState
} from "@aetherx/db";
import type { ModelClient, ModelResult } from "@aetherx/llm";
import {
  agreementSchema, canonicalBytes, COMMERCE_EXTENSION, hashContentInput, offerSchema, parseStrictJson, PROTOCOL_VERSION, requestSchema, signEnvelope, verifyEnvelope
} from "@aetherx/protocol";
import type { Agreement, CommerceEnvelope, Offer, ProviderRegistry } from "@aetherx/protocol";
import type { Pool } from "pg";
import type { JobRecord } from "@aetherx/db";
import { connectLocalProvider, collectLocalOffers, deliverLocalFixture, fixtureMessage } from "./local-a2a.js";
import { extractServiceRequest } from "./model-requests.js";
import type { FixtureSelectionPolicy } from "./offer-selection.js";
import { envelopeDigest, validateDelivery } from "./result-validation.js";

/**
 * S4-02–S4-08, S4-12: the coordinator's content job, from a user's goal to a
 * durable signing authorization. Every financial step goes through the S2
 * database records; the model only classifies the goal (S4-02/S4-03) and the
 * selected provider's model only writes the content (S4-05).
 *
 * Budget, recipients, and payment terms come from the user's stored policy
 * and the trusted registry, never from model output or provider text. A
 * clarification or unsupported goal stops before any job or money exists.
 * After the reservation, a transport failure or timeout leaves the job
 * WORKING with its reservation held; `resumeContentJob` retries the same
 * dispatch, and the provider replays its task instead of working twice
 * (S4-08). A rejected result ends the job and releases the reservation
 * (S4-07). Settlement itself stays with the payment worker (S3).
 */
export interface WorkflowConfig {
  pool: Pool;
  ownerId: string;
  policyId: string;
  buyerId: string;
  buyerPrivateKey: KeyObject;
  registry: ProviderRegistry;
  providers: readonly { providerId: string; token: string }[];
  /** The extraction model (coordinator side). */
  model: ModelClient;
  /** Buyer-side payment pins: network, asset, and the buyer's own source accounts. */
  payment: FixtureSelectionPolicy["payment"];
  /** Clarification questions allowed per goal before the job stops (S4-03). */
  maxClarifications: number;
  /** Time allowed for the selected provider's content work. */
  serviceTimeoutMs: number;
  /** Optional SC-35 channel. Wait for request/completion records without holding database transactions. */
  records?: { request(jobId: string): Promise<boolean>; response(jobId: string): Promise<boolean> };
  /** Optional runtime shutdown/lock-loss signal; cannot recall an existing authorization. */
  signal?: AbortSignal;
}

export interface ContentJobInput {
  jobId: string;
  productId: string;
  goal: string;
  deliveryDeadline: string;
  /** Clarification questions already asked for this goal. */
  clarificationsUsed: number;
}

export interface WorkflowMetrics {
  /** Milliseconds per step, measured separately (S4-11). */
  timings: Record<string, number>;
  extraction: Omit<ModelResult<unknown>, "data"> | null;
}

export type WorkflowOutcome = WorkflowMetrics & (
  | { status: "clarification"; question: string; clarificationsUsed: number }
  | { status: "stopped"; reason: "unsupported" | "clarification-limit"; detail: string }
  | { status: "no-offer"; rejected: readonly { providerId: string; reason: string }[] }
  | { status: "refused"; step: "job" | "acceptance" | "reservation" | "dispatch" | "result" | "authorization"; reason: string }
  | { status: "delivery-pending"; reason: string }
  | { status: "record-pending"; kind: "request" | "response" }
  | { status: "result-rejected"; reason: string }
  | { status: "payable"; intentId: string; providerId: string; agreementHash: string; amount: string; resultHash: string }
);

const timer = (timings: Record<string, number>) => async <T>(step: string, run: () => Promise<T>): Promise<T> => {
  const started = performance.now();
  try {
    return await run();
  } finally {
    timings[step] = Math.round((performance.now() - started) * 10) / 10;
  }
};

/** The user's stored policy as the selection snapshot; destinations are the registry's pinned ones. */
async function policySnapshot(config: WorkflowConfig): Promise<FixtureSelectionPolicy> {
  const policy = await getPolicy(config.pool, config.ownerId, config.policyId);
  if (!policy) throw new Error("Policy not found");
  if (policy.terms.mint !== config.payment.mint) throw new Error("The policy's mint differs from the payment pins");
  const available = BigInt(policy.terms.totalBudget) - BigInt(policy.reservedAmount) - BigInt(policy.spentAmount);
  return {
    buyerId: config.buyerId,
    allowedProviderIds: policy.terms.allowedProviderIds,
    allowedServiceIds: policy.terms.allowedServiceIds.filter((id): id is "product-content" => id === "product-content"),
    allowedDestinations: policy.terms.allowedProviderIds.flatMap((id) => {
      try {
        const pinned = config.registry.get(id).payment;
        return [{ recipientOwner: pinned.recipientOwner, recipientTokenAccount: pinned.recipientTokenAccount }];
      } catch {
        return [];
      }
    }),
    payment: config.payment,
    totalBudget: policy.terms.totalBudget,
    perJobCap: policy.terms.perJobCap,
    availableBudget: (available > 0n ? available : 0n).toString(),
    validUntil: new Date(policy.terms.validUntil).toISOString().replace(/\.\d{3}Z$/, "Z"),
    revoked: policy.revokedAt !== null
  };
}

export async function runContentJob(config: WorkflowConfig, input: ContentJobInput): Promise<WorkflowOutcome> {
  return coordinateContentJob(config, input);
}

/**
 * Consume an already-persisted dashboard goal without rewriting its immutable
 * request. The caller supplies the trusted deadline, never the browser/model.
 * Changed-term replacements require their separate exact-approval path.
 */
export async function runQueuedContentJob(config: WorkflowConfig, input: { jobId: string; deliveryDeadline: string }): Promise<WorkflowOutcome> {
  const job = await getJob(config.pool, config.ownerId, input.jobId);
  const refused = (): WorkflowOutcome => ({
    timings: {}, extraction: null, status: "refused", step: "job", reason: "queued-goal-not-allowed"
  });
  if (!job || job.policyId !== config.policyId || job.state !== "REQUESTED" ||
    Object.keys(job.request).length !== 2 || typeof job.request["brief"] !== "string" || typeof job.request["productId"] !== "string") return refused();
  return coordinateContentJob(config, {
    jobId: job.id, productId: job.request["productId"], goal: job.request["brief"],
    deliveryDeadline: input.deliveryDeadline, clarificationsUsed: 0
  }, job);
}

/** A dashboard replacement is executable only under its exact durable human approval. */
export async function runApprovedContentJob(config: WorkflowConfig, jobId: string): Promise<WorkflowOutcome> {
  const refused = (): WorkflowOutcome => ({
    timings: {}, extraction: null, status: "refused", step: "job", reason: "approval-not-allowed"
  });
  const job = await getJob(config.pool, config.ownerId, jobId);
  if (!job || job.policyId !== config.policyId || job.state !== "REQUESTED" ||
    typeof job.request["brief"] !== "string" || typeof job.request["productId"] !== "string") return refused();
  const approval = job.request["approval"];
  if (!approval || typeof approval !== "object" || Array.isArray(approval)) return refused();
  const fields = approval as Record<string, unknown>;
  const parsed = offerSchema.safeParse(fields["proposedOffer"]);
  if (!parsed.success || typeof fields["sourceJobId"] !== "string" || typeof fields["offerHash"] !== "string") return refused();
  const offer = parsed.data;
  const { rows } = await config.pool.query(
    `SELECT 1 FROM aetherx.human_approvals WHERE new_job_id = $1 AND source_job_id = $2
      AND owner_id = $3 AND offer_hash = $4 AND policy_revision = $5`,
    [jobId, fields["sourceJobId"], config.ownerId, fields["offerHash"], job.policyRevision]);
  if (rows.length !== 1 || createHash("sha256").update(canonicalBytes(offer)).digest("hex") !== fields["offerHash"] || offer.jobId !== fields["sourceJobId"] ||
    offer.buyerId !== config.buyerId || offer.productId !== job.request["productId"] ||
    hashContentInput({ serviceId: offer.serviceId, productId: offer.productId, brief: job.request["brief"],
      outputSchemaVersion: offer.outputSchemaVersion }) !== offer.inputHash) return refused();
  return coordinateContentJob(config, {
    jobId, productId: offer.productId, goal: job.request["brief"], deliveryDeadline: offer.deliveryDeadline, clarificationsUsed: 0
  }, job, offer);
}

async function coordinateContentJob(config: WorkflowConfig, input: ContentJobInput, queuedJob?: JobRecord, approvedOffer?: Offer): Promise<WorkflowOutcome> {
  if (!Number.isInteger(config.maxClarifications) || config.maxClarifications < 0 || config.maxClarifications > 3) {
    throw new RangeError("maxClarifications must be 0..3");
  }
  const timings: Record<string, number> = {};
  const time = timer(timings);
  const base = (): WorkflowMetrics => ({ timings, extraction });
  let extraction: WorkflowMetrics["extraction"] = null;
  if (config.signal?.aborted) return { ...base(), status: "delivery-pending", reason: "coordinator-stopped" };

  // 1. One extraction call. IDs, deadline, and money come from trusted context, not the model.
  const extracted = await time("extraction", () => extractServiceRequest(config.model, {
    goal: input.goal,
    context: { jobId: input.jobId, buyerId: config.buyerId, productId: input.productId, deliveryDeadline: input.deliveryDeadline }
  }));
  extraction = extracted.measurement;
  if (extracted.outcome.status === "unsupported") {
    return { ...base(), status: "stopped", reason: "unsupported", detail: extracted.outcome.reason };
  }
  if (extracted.outcome.status === "clarification") {
    if (input.clarificationsUsed >= config.maxClarifications) {
      return { ...base(), status: "stopped", reason: "clarification-limit", detail: extracted.outcome.question };
    }
    return { ...base(), status: "clarification", question: extracted.outcome.question, clarificationsUsed: input.clarificationsUsed + 1 };
  }
  const request = extracted.request;
  if (!request) throw new Error("A ready extraction carries a request");

  // 2. The durable job, under the user's own policy.
  const created = queuedJob ? { status: "already-created" as const, policyRevision: queuedJob.policyRevision } : await time("db.createJob", () => createJob(config.pool, {
    ownerId: config.ownerId, jobId: input.jobId, policyId: config.policyId, request: { ...request }
  }));
  if (created.status === "refused") return { ...base(), status: "refused", step: "job", reason: created.reason };
  const quoting = await time("db.quoting", () => transitionJobState(config.pool, {
    jobId: input.jobId, ownerId: config.ownerId, from: "REQUESTED", to: "QUOTING",
    ...(queuedJob ? { expectedRevision: queuedJob.revision } : {})
  }));
  if (quoting === null) return { ...base(), status: "refused", step: "job", reason: "job-changed" };

  // 3. Independent quotes; deterministic eligibility and selection, no model call (S4-04).
  const policy = await time("db.policy", () => policySnapshot(config));
  if (approvedOffer) policy.allowedProviderIds = policy.allowedProviderIds.filter((id) => id === approvedOffer.providerId);
  const offers = await time("quotes", () => collectLocalOffers({
    request, policy, registry: config.registry, providers: config.providers, buyerPrivateKey: config.buyerPrivateKey,
    // The selected provider's ACCEPT reuses this client, so its transport must outlast the content work.
    transportTimeoutMs: config.serviceTimeoutMs
  }));
  for (const response of offers.selectionInput.responses) {
    const envelope = verifiedOffer(config, request, response.providerId, response.raw);
    if (envelope) {
      await time(`db.offer.${response.providerId}`, () => recordOffer(config.pool, {
        ownerId: config.ownerId, envelope, envelopeHash: envelopeDigest(envelope)
      }));
    }
  }
  const acceptance = offers.acceptance;
  if (!offers.selection.selected || !acceptance) {
    await transitionJobState(config.pool, { jobId: input.jobId, ownerId: config.ownerId, from: "QUOTING", to: "REJECTED" });
    return {
      ...base(), status: "no-offer",
      rejected: [...offers.selection.rejected, ...offers.unavailable.map((providerId) => ({ providerId, reason: "UNAVAILABLE" }))]
    };
  }
  if (approvedOffer) {
    const { jobId: _oldJob, offerId: _oldId, ...expected } = approvedOffer;
    const { jobId: _newJob, offerId: _newId, protocolVersion: _version, agreementNonce: _nonce, ...actual } = acceptance.agreement;
    void _oldJob; void _oldId; void _newJob; void _newId; void _version; void _nonce;
    if (!canonicalBytes(expected).equals(canonicalBytes(actual))) {
      const { protocolVersion: _v, agreementNonce: _n, ...proposedOffer } = acceptance.agreement;
      void _v; void _n;
      const client = await config.pool.connect();
      try {
        await client.query("BEGIN");
        const changed = await transitionJobState(client, { jobId: input.jobId, ownerId: config.ownerId,
          from: "QUOTING", to: "NEEDS_APPROVAL", expectedRevision: quoting });
        if (changed !== null) await appendJobEvent(client, input.jobId, "APPROVAL_REQUIRED", {
          reason: "Provider terms differ from the exact human approval", proposedOffer
        });
        await client.query("COMMIT");
      } catch (error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
      return { ...base(), status: "refused", step: "acceptance", reason: "approved-terms-changed" };
    }
  }

  // 4. Immutable acceptance and the atomic reservation before paid work.
  const accepted = await time("db.accept", () => acceptAgreement(config.pool, {
    ownerId: config.ownerId, jobId: input.jobId, expectedRevision: quoting,
    agreementBytes: Buffer.from(acceptance.canonicalJson, "utf8"), agreementHash: acceptance.agreementHash,
    providerId: acceptance.agreement.providerId, amount: acceptance.agreement.payment.amount
  }));
  if (accepted.status === "refused") return { ...base(), status: "refused", step: "acceptance", reason: accepted.reason };
  await appendJobEvent(config.pool, input.jobId, "OFFER_SELECTED", {
    providerId: acceptance.agreement.providerId, reason: "Cheapest eligible signed offer from configured providers"
  });
  const reserved = await time("db.reserve", () => reserveBudget(config.pool, config.ownerId, input.jobId));
  if (reserved.status === "refused") {
    await releaseOrCancel(config, input.jobId);
    return { ...base(), status: "refused", step: "reservation", reason: reserved.reason };
  }
  const client = offers.clients.get(acceptance.agreement.providerId);
  if (!client) throw new Error("No client for the selected provider");
  return dispatchAndSettle(config, input.jobId, acceptance.agreement, acceptance.agreementHash,
    (timeoutMs) => deliverLocalFixture(client, acceptance, config.registry, config.buyerPrivateKey, timeoutMs), base, time);
}

/**
 * Resumes a WORKING job after a coordinator restart: re-quotes the accepted
 * provider (the same request gives the same offer bytes), checks the quote is
 * the accepted one, and repeats the same ACCEPT. The provider replays a
 * completed task without new work (S4-08).
 */
export async function resumeContentJob(config: WorkflowConfig, jobId: string): Promise<WorkflowOutcome> {
  const timings: Record<string, number> = {};
  const time = timer(timings);
  const base = (): WorkflowMetrics => ({ timings, extraction: null });
  const job = await getJob(config.pool, config.ownerId, jobId);
  if (!job || !job.agreementBytes || !job.agreementHash) return { ...base(), status: "refused", step: "dispatch", reason: "job-missing" };
  if (job.state === "RESULT_VALIDATED") {
    const agreement = agreementSchema.parse(parseStrictJson(job.agreementBytes.toString("utf8")));
    return authorizeAfterRecords(config, jobId, agreement, job.agreementHash, "", base, time);
  }
  if (job.state !== "WORKING") return { ...base(), status: "refused", step: "dispatch", reason: `job-${job.state.toLowerCase()}` };
  const agreement = agreementSchema.parse(parseStrictJson(job.agreementBytes.toString("utf8")));
  const agreementHash = job.agreementHash;
  if (job.request["productId"] !== agreement.productId || typeof job.request["brief"] !== "string" ||
    hashContentInput({ serviceId: agreement.serviceId, productId: agreement.productId,
      brief: job.request["brief"], outputSchemaVersion: agreement.outputSchemaVersion }) !== agreement.inputHash) {
    return { ...base(), status: "refused", step: "dispatch", reason: "request-binding-mismatch" };
  }
  // Dashboard goals keep only their immutable brief/product. Reconstruct the
  // agreed transport context from the accepted agreement, not a new extraction.
  const request = requestSchema.parse({
    jobId: agreement.jobId, buyerId: agreement.buyerId, serviceId: agreement.serviceId,
    productId: agreement.productId, brief: job.request["brief"], inputHash: agreement.inputHash,
    outputSchemaVersion: agreement.outputSchemaVersion, deliveryDeadline: agreement.deliveryDeadline
  });
  const provider = config.providers.find((p) => p.providerId === agreement.providerId);
  if (!provider) return { ...base(), status: "refused", step: "dispatch", reason: "provider-not-configured" };
  return dispatchAndSettle(config, jobId, agreement, agreementHash, async (timeoutMs) => {
    const client = await connectLocalProvider(config.registry, provider.providerId, provider.token, timeoutMs);
    await requote(config, client, request, agreement);
    return deliverLocalFixture(client, { agreement, agreementHash, canonicalJson: "", assertOfferMatches: () => {} },
      config.registry, config.buyerPrivateKey, timeoutMs);
  }, base, time);
}

async function dispatchAndSettle(
  config: WorkflowConfig, jobId: string, agreement: Agreement, agreementHash: string,
  send: (timeoutMs: number) => Promise<CommerceEnvelope & { kind: "DELIVER" }>,
  base: () => WorkflowMetrics, time: ReturnType<typeof timer>
): Promise<WorkflowOutcome> {
  if (config.signal?.aborted) return { ...base(), status: "delivery-pending", reason: "coordinator-stopped" };
  if (config.records && !await config.records.request(jobId)) return { ...base(), status: "record-pending", kind: "request" };
  if (config.signal?.aborted) return { ...base(), status: "delivery-pending", reason: "coordinator-stopped" };
  // 5. The dispatch record binds the job to its accepted provider and agreement; the call runs with no transaction open.
  const dispatch = await time("db.dispatch", () => recordDispatch(config.pool, { ownerId: config.ownerId, jobId }));
  if (dispatch.status === "refused") return { ...base(), status: "refused", step: "dispatch", reason: dispatch.reason };
  let delivered: CommerceEnvelope & { kind: "DELIVER" };
  try {
    delivered = await time("service", () => send(config.serviceTimeoutMs));
  } catch (error) {
    // Unknown whether the provider worked: keep the reservation; a retry is the same dispatch.
    if (Date.parse(agreement.deliveryDeadline) <= Date.now()) {
      await releaseReservation(config.pool, config.ownerId, jobId, "EXPIRED");
      return { ...base(), status: "result-rejected", reason: "delivery-deadline-passed" };
    }
    if (error instanceof QuoteChangedError) return { ...base(), status: "delivery-pending", reason: "provider-quote-changed" };
    return { ...base(), status: "delivery-pending", reason: "provider-failed-or-timed-out" };
  }

  if (config.signal?.aborted) return { ...base(), status: "delivery-pending", reason: "coordinator-stopped" };
  // 6. Independent validation before the job can become payable (S4-06/S4-07).
  const validation = await time("validation", async () => validateDelivery(delivered, agreement));
  const recorded = await time("db.result", () => recordResult(config.pool, {
    ownerId: config.ownerId, jobId, deliveryDigest: validation.digest,
    delivery: {
      providerId: agreement.providerId, agreementHash, inputHash: agreement.inputHash,
      outputSchemaVersion: agreement.outputSchemaVersion, offerVersion: agreement.offerVersion
    },
    outcome: validation.accepted ? { accepted: true, result: validation.result }
      : { accepted: false, reason: validation.reason, ...(validation.result ? { result: validation.result } : {}) }
  }));
  if (recorded.status === "rejected") return { ...base(), status: "result-rejected", reason: recorded.reason };
  if (recorded.status === "refused") return { ...base(), status: "refused", step: "result", reason: recorded.reason };
  if (recorded.status === "existing" && recorded.outcome === "REJECTED") return { ...base(), status: "result-rejected", reason: "already-rejected" };

  return authorizeAfterRecords(config, jobId, agreement, agreementHash,
    recorded.status === "validated" ? recorded.resultHash : "", base, time);
}

async function authorizeAfterRecords(
  config: WorkflowConfig, jobId: string, agreement: Agreement, agreementHash: string, resultHash: string,
  base: () => WorkflowMetrics, time: ReturnType<typeof timer>
): Promise<WorkflowOutcome> {
  if (config.signal?.aborted) return { ...base(), status: "delivery-pending", reason: "coordinator-stopped" };
  if (config.records && !await config.records.response(jobId)) return { ...base(), status: "record-pending", kind: "response" };
  if (config.signal?.aborted) return { ...base(), status: "delivery-pending", reason: "coordinator-stopped" };
  // 7. The durable signing authorization (S2-09); the payment worker settles from here.
  const authorized = await time("db.authorize", () => authorizeSigningAndQueue(config.pool, config.ownerId, jobId));
  if (authorized.status === "refused") return { ...base(), status: "refused", step: "authorization", reason: authorized.reason };
  return {
    ...base(), status: "payable", intentId: authorized.intentId, providerId: agreement.providerId, agreementHash,
    amount: agreement.payment.amount, resultHash
  };
}

function verifiedOffer(config: WorkflowConfig, request: { buyerId: string; jobId: string }, providerId: string, raw: string): CommerceEnvelope | null {
  try {
    const envelope = verifyEnvelope(raw, {
      expectedSenderId: providerId, expectedRecipientId: request.buyerId, expectedJobId: request.jobId, expectedOfferVersion: 1,
      publicKey: createPublicKey(config.registry.get(providerId).publicKeyPem), now: new Date()
    });
    return envelope.kind === "OFFER" ? envelope : null;
  } catch {
    return null;
  }
}

async function requote(config: WorkflowConfig, client: Awaited<ReturnType<typeof connectLocalProvider>>,
  request: ReturnType<typeof requestSchema.parse>, agreement: Agreement): Promise<void> {
  const now = new Date();
  const stamp = (delta: number) => new Date(now.getTime() + delta).toISOString().replace(/\.\d{3}Z$/, "Z");
  const signed = signEnvelope({
    protocolVersion: PROTOCOL_VERSION, extension: COMMERCE_EXTENSION, messageId: randomUUID(),
    senderId: request.buyerId, recipientId: agreement.providerId, jobId: request.jobId, offerVersion: 1,
    issuedAt: stamp(0), expiresAt: stamp(120_000), nonce: randomBytes(32).toString("hex"),
    kind: "REQUEST", payload: request
  }, config.buyerPrivateKey);
  const reply = await client.sendMessage({
    tenant: "", metadata: undefined, configuration: undefined,
    message: fixtureMessage(JSON.stringify(signed), signed.envelope.messageId)
  }, { signal: AbortSignal.timeout(5000) });
  if (!("parts" in reply) || reply.parts[0]?.content?.$case !== "text") throw new Error("No quote");
  const offer = verifiedOffer(config, request, agreement.providerId, reply.parts[0].content.value);
  if (offer?.kind !== "OFFER") throw new Error("Invalid quote");
  const { protocolVersion: _v, agreementNonce: _n, ...accepted } = agreement;
  void _v;
  void _n;
  if (!canonicalBytes(offer.payload).equals(canonicalBytes(accepted))) throw new QuoteChangedError();
}

/** The accepted provider now quotes different terms; the same ACCEPT is not sent again. */
class QuoteChangedError extends Error {
  constructor() {
    super("The provider's quote differs from the accepted agreement");
  }
}

async function releaseOrCancel(config: WorkflowConfig, jobId: string): Promise<void> {
  // No reservation exists yet: the job simply ends.
  await transitionJobState(config.pool, {
    jobId, ownerId: config.ownerId, from: "OFFER_ACCEPTED", to: "CANCELED", evidence: { noLivePaymentAttempt: true }
  });
}
