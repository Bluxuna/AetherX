/**
 * S2-05: jobs and immutable agreements, for the API role (`aetherx_api`).
 *
 * - `createJob` creates a REQUESTED job through `aetherx.create_job`
 *   (migration 0010), recording the revision of the caller's own, unrevoked,
 *   currently valid policy. The API has no direct INSERT on jobs.
 * - `recordOffer` appends a provider offer (offers are append-only).
 * - `acceptAgreement` stores the canonical agreement bytes and hash once, in
 *   the update that moves the job from QUOTING to OFFER_ACCEPTED, and only for
 *   a canonical, schema-valid agreement whose offer terms were recorded. An
 *   exact retry is idempotent; any other agreement is refused for good.
 * - `getJob` and `listJobs` read the caller's own jobs: exact bytes as a
 *   Buffer, money as base-unit strings.
 *
 * The database enforces the rules for every role (hash = SHA-256 of the bytes,
 * set once, only with the acceptance transition, binding immutable); this file
 * adds what SQL cannot check (JCS canonical form, the full agreement schema,
 * the recorded offer) and makes the writes conditional on what the caller read.
 * Every function takes the authenticated `ownerId` and treats another owner's
 * job as missing. Lock order: job, then policy.
 */
import { createHash } from "node:crypto";
import { transitionJob } from "@aetherx/domain";
import type { JobState } from "@aetherx/domain";
import { MAX_MESSAGE_BYTES, U64_MAX, canonicalBytes, hashAgreement, offerSchema, parseEnvelope } from "@aetherx/protocol";
import type { Agreement, CommerceEnvelope } from "@aetherx/protocol";
import type { ClientBase, Pool } from "pg";
import { appendJobEvent } from "./work.js";

type Queryable = Pick<ClientBase, "query">;

const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const AMOUNT = /^[1-9][0-9]{0,19}$/;

function checkId(value: string, name: string): void {
  if (typeof value !== "string" || !ENTITY_ID.test(value)) throw new TypeError(`${name} must be an entity identifier`);
}

function checkHash(value: string, name: string): void {
  if (typeof value !== "string" || !SHA256_HEX.test(value)) throw new TypeError(`${name} must be a lowercase SHA-256 hex digest`);
}

function checkAmount(value: string): void {
  if (typeof value !== "string" || !AMOUNT.test(value) || BigInt(value) > U64_MAX) {
    throw new TypeError("amount must be a positive canonical base-unit string within u64");
  }
}

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

async function inTransaction<T>(pool: Pool, fn: (client: ClientBase) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export const JOB_CREATION_REFUSALS = ["policy-not-found", "policy-revoked", "policy-not-valid", "job-exists"] as const;
export type JobCreationRefusal = typeof JOB_CREATION_REFUSALS[number];

export type JobCreation =
  /** Created now in REQUESTED, under this policy revision. */
  | { status: "created"; policyRevision: number }
  /** An earlier call created the same job (same owner, policy, and request); nothing changed. */
  | { status: "already-created"; policyRevision: number }
  /** Nothing was written. `policy-not-found` also covers another owner's policy. */
  | { status: "refused"; reason: JobCreationRefusal };

/**
 * Creates a REQUESTED job for `ownerId`. The request must be a plain JSON
 * object of at most 64 KiB; it never changes afterwards.
 */
export async function createJob(db: Queryable, input: {
  ownerId: string; jobId: string; policyId: string; request: Record<string, unknown>;
}): Promise<JobCreation> {
  checkId(input.ownerId, "ownerId");
  checkId(input.jobId, "jobId");
  checkId(input.policyId, "policyId");
  if (input.request === null || typeof input.request !== "object" || Array.isArray(input.request)) {
    throw new TypeError("request must be a JSON object");
  }
  const serialized = JSON.stringify(input.request);
  if (Buffer.byteLength(serialized, "utf8") > MAX_MESSAGE_BYTES) throw new RangeError("request is too large");
  const { rows } = await db.query<{ policy_revision: number | null; refusal: string | null }>(
    "SELECT policy_revision, refusal FROM aetherx.create_job($1, $2, $3, $4::jsonb)",
    [input.ownerId, input.jobId, input.policyId, serialized]);
  const row = rows[0];
  if (!row) throw new Error("create_job returned no row");
  if (row.refusal === null && row.policy_revision !== null) return { status: "created", policyRevision: row.policy_revision };
  if (row.refusal === "already-created" && row.policy_revision !== null) {
    return { status: "already-created", policyRevision: row.policy_revision };
  }
  const reason = JOB_CREATION_REFUSALS.find((r) => r === row.refusal);
  if (!reason) throw new Error(`create_job returned an unknown result: ${String(row.refusal)}`);
  return { status: "refused", reason };
}

export const OFFER_REFUSALS = ["invalid-offer", "not-found", "invalid-state", "unknown-provider", "offer-conflict"] as const;
export type OfferRefusal = typeof OFFER_REFUSALS[number];

export type OfferRecord =
  | { status: "recorded" }
  /** The same envelope (by hash) was recorded before; nothing changed. */
  | { status: "already-recorded" }
  /** Nothing was written. `offer-conflict`: this provider already sent a different envelope for this offer version. */
  | { status: "refused"; reason: OfferRefusal };

/**
 * Appends a provider's OFFER envelope to the caller's job while it is quoting.
 * The caller has already verified the envelope's signature and replay status
 * (S2-06); `envelopeHash` is that verified digest. Offers are never changed or
 * removed: a new version is a new row.
 */
export async function recordOffer(db: Queryable, input: { ownerId: string; envelope: unknown; envelopeHash: string }): Promise<OfferRecord> {
  checkId(input.ownerId, "ownerId");
  checkHash(input.envelopeHash, "envelopeHash");
  let envelope: CommerceEnvelope;
  try {
    envelope = parseEnvelope(input.envelope);
  } catch {
    return { status: "refused", reason: "invalid-offer" };
  }
  if (envelope.kind !== "OFFER") return { status: "refused", reason: "invalid-offer" };
  const offer = envelope.payload;

  const inserted = await db.query(
    `INSERT INTO aetherx.offers (job_id, provider_id, offer_id, offer_version, envelope, envelope_hash, amount)
     SELECT j.id, a.provider_id, $3, $4, $5::jsonb, $6, $7
       FROM aetherx.jobs j JOIN aetherx.agents a ON a.provider_id = $2 AND a.enabled
      WHERE j.id = $1 AND j.owner_id = $8 AND j.state IN ('QUOTING', 'NEEDS_APPROVAL')
     ON CONFLICT DO NOTHING`,
    [offer.jobId, offer.providerId, offer.offerId, offer.offerVersion, JSON.stringify(envelope), input.envelopeHash,
      offer.payment.amount, input.ownerId]);
  if (inserted.rowCount === 1) return { status: "recorded" };

  // Nothing inserted: explain why, most specific first.
  const job = await db.query<{ state: string }>("SELECT state FROM aetherx.jobs WHERE id = $1 AND owner_id = $2", [offer.jobId, input.ownerId]);
  if (!job.rows[0]) return { status: "refused", reason: "not-found" };
  const existing = await db.query<{ envelope_hash: string }>(
    "SELECT envelope_hash FROM aetherx.offers WHERE job_id = $1 AND provider_id = $2 AND offer_version = $3",
    [offer.jobId, offer.providerId, offer.offerVersion]);
  if (existing.rows[0]) {
    return existing.rows[0].envelope_hash === input.envelopeHash ? { status: "already-recorded" } : { status: "refused", reason: "offer-conflict" };
  }
  if (job.rows[0].state !== "QUOTING" && job.rows[0].state !== "NEEDS_APPROVAL") return { status: "refused", reason: "invalid-state" };
  return { status: "refused", reason: "unknown-provider" };
}

export const ACCEPTANCE_REFUSALS = [
  "not-found", "revision-conflict", "hash-mismatch", "agreement-mismatch", "invalid-state", "different-agreement",
  "offer-not-found", "policy-revoked", "policy-not-valid"
] as const;
export type AcceptanceRefusal = typeof ACCEPTANCE_REFUSALS[number];

export type AgreementAcceptance =
  /** Accepted now; the job is OFFER_ACCEPTED at this revision. */
  | { status: "accepted"; revision: number }
  /** These exact bytes were accepted before; nothing changed. */
  | { status: "already-accepted" }
  /**
   * Nothing was written.
   * - `hash-mismatch`: `agreementHash` is not the SHA-256 of the bytes.
   * - `agreement-mismatch`: the bytes are not the canonical (JCS) form of a valid
   *   agreement for this job, provider, and amount.
   * - `different-agreement`: the job already carries another agreement; it never changes.
   * - `offer-not-found`: no recorded offer of that provider has exactly these terms.
   */
  | { status: "refused"; reason: AcceptanceRefusal };

/** The agreement if `bytes` are exactly its canonical bytes, else `null`. */
function canonicalAgreement(bytes: Buffer): Agreement | null {
  try {
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    const snapshot = hashAgreement(parsed);
    // Re-encoding also rejects invalid UTF-8, which decodes to U+FFFD.
    return snapshot.bytes.equals(bytes) ? snapshot.agreement : null;
  } catch {
    return null;
  }
}

/** The offer terms an agreement was made from (without the acceptance fields). */
function offerTerms(agreement: Agreement): Buffer {
  const { protocolVersion, agreementNonce, ...offer } = agreement;
  void protocolVersion;
  void agreementNonce;
  return canonicalBytes(offer);
}

/**
 * Accepts the agreement for the caller's job: moves it from QUOTING (at
 * `expectedRevision`) to OFFER_ACCEPTED and stores the exact bytes, hash,
 * provider, amount, and the policy revision it was accepted under, with a
 * `STATE_CHANGED` and an `AGREEMENT_ACCEPTED` event, in one transaction.
 */
export async function acceptAgreement(pool: Pool, input: {
  ownerId: string; jobId: string; expectedRevision: number; agreementBytes: Buffer; agreementHash: string; providerId: string; amount: string;
}): Promise<AgreementAcceptance> {
  checkId(input.ownerId, "ownerId");
  checkId(input.jobId, "jobId");
  checkId(input.providerId, "providerId");
  checkHash(input.agreementHash, "agreementHash");
  checkAmount(input.amount);
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) throw new RangeError("expectedRevision must be a positive integer");
  if (!Buffer.isBuffer(input.agreementBytes) || input.agreementBytes.length === 0 || input.agreementBytes.length > MAX_MESSAGE_BYTES) {
    throw new TypeError(`agreementBytes must be a Buffer of 1..${MAX_MESSAGE_BYTES} bytes`);
  }
  const bytes = Buffer.from(input.agreementBytes);
  if (sha256(bytes) !== input.agreementHash) return { status: "refused", reason: "hash-mismatch" };
  const agreement = canonicalAgreement(bytes);
  if (!agreement || agreement.jobId !== input.jobId || agreement.providerId !== input.providerId || agreement.payment.amount !== input.amount) {
    return { status: "refused", reason: "agreement-mismatch" };
  }

  return inTransaction(pool, async (client): Promise<AgreementAcceptance> => {
    const job = await client.query<{ state: JobState; revision: number; policy_id: string; agreement_bytes: Buffer | null }>(
      "SELECT state, revision, policy_id, agreement_bytes FROM aetherx.jobs WHERE id = $1 AND owner_id = $2 FOR UPDATE",
      [input.jobId, input.ownerId]);
    const row = job.rows[0];
    if (!row) return { status: "refused", reason: "not-found" };
    if (row.agreement_bytes !== null) {
      return row.agreement_bytes.equals(bytes) ? { status: "already-accepted" } : { status: "refused", reason: "different-agreement" };
    }
    if (row.revision !== input.expectedRevision) return { status: "refused", reason: "revision-conflict" };
    if (row.state !== "QUOTING") return { status: "refused", reason: "invalid-state" };

    // Shares the policy row lock with revocation (S2-09): whichever commits first decides.
    const policy = await client.query<{ revision: number; revoked: boolean; valid: boolean }>(
      `SELECT revision, revoked_at IS NOT NULL AS revoked, clock_timestamp() >= valid_from AND clock_timestamp() < valid_until AS valid
         FROM aetherx.policies WHERE id = $1 FOR SHARE`, [row.policy_id]);
    const pol = policy.rows[0];
    if (!pol) throw new Error("job references a missing policy");
    if (pol.revoked) return { status: "refused", reason: "policy-revoked" };
    if (!pol.valid) return { status: "refused", reason: "policy-not-valid" };

    const offer = await client.query<{ payload: unknown }>(
      `SELECT envelope -> 'payload' AS payload FROM aetherx.offers
        WHERE job_id = $1 AND provider_id = $2 AND offer_version = $3 AND offer_id = $4`,
      [input.jobId, agreement.providerId, agreement.offerVersion, agreement.offerId]);
    const recorded = offerSchema.safeParse(offer.rows[0]?.payload);
    if (!recorded.success || !canonicalBytes(recorded.data).equals(offerTerms(agreement))) {
      return { status: "refused", reason: "offer-not-found" };
    }

    transitionJob("QUOTING", "OFFER_ACCEPTED", { acceptedAgreement: true });
    const updated = await client.query<{ revision: number }>(
      `UPDATE aetherx.jobs
          SET state = 'OFFER_ACCEPTED', revision = revision + 1, provider_id = $3, agreement_bytes = $4, agreement_hash = $5,
              amount = $6, policy_revision = $7, updated_at = now()
        WHERE id = $1 AND state = 'QUOTING' AND revision = $2 AND agreement_hash IS NULL
        RETURNING revision`,
      [input.jobId, input.expectedRevision, input.providerId, bytes, input.agreementHash, input.amount, pol.revision]);
    const revision = updated.rows[0]?.revision;
    if (revision === undefined) throw new Error("locked job changed during acceptance");
    await appendJobEvent(client, input.jobId, "AGREEMENT_ACCEPTED", {
      agreementHash: input.agreementHash, providerId: input.providerId, offerId: agreement.offerId,
      offerVersion: agreement.offerVersion, amount: input.amount, policyRevision: pol.revision
    });
    return { status: "accepted", revision };
  });
}

export interface JobRecord {
  readonly id: string;
  readonly ownerId: string;
  readonly policyId: string;
  /** The policy revision at creation, replaced at acceptance by the revision the agreement was accepted under. */
  readonly policyRevision: number;
  readonly state: JobState;
  readonly revision: number;
  readonly request: Record<string, unknown>;
  readonly providerId: string | null;
  /** The exact accepted canonical bytes. */
  readonly agreementBytes: Buffer | null;
  readonly agreementHash: string | null;
  /** Base units. */
  readonly amount: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export type JobSummary = Omit<JobRecord, "request" | "agreementBytes">;

const SUMMARY_COLUMNS = `id, owner_id AS "ownerId", policy_id AS "policyId", policy_revision AS "policyRevision", state, revision,
  provider_id AS "providerId", agreement_hash AS "agreementHash", amount::text AS amount, created_at AS "createdAt", updated_at AS "updatedAt"`;

/** The caller's job, or `null` if it does not exist or belongs to another owner. */
export async function getJob(db: Queryable, ownerId: string, jobId: string): Promise<JobRecord | null> {
  checkId(ownerId, "ownerId");
  checkId(jobId, "jobId");
  const { rows } = await db.query<JobRecord>(
    `SELECT ${SUMMARY_COLUMNS}, request, agreement_bytes AS "agreementBytes" FROM aetherx.jobs WHERE id = $1 AND owner_id = $2`,
    [jobId, ownerId]);
  return rows[0] ?? null;
}

/** The caller's jobs, newest first, optionally only in `states`. */
export async function listJobs(db: Queryable, ownerId: string, options: { states?: readonly JobState[]; limit?: number } = {}): Promise<JobSummary[]> {
  checkId(ownerId, "ownerId");
  const limit = options.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new RangeError("limit must be 1..200");
  const { rows } = await db.query<JobSummary>(
    `SELECT ${SUMMARY_COLUMNS} FROM aetherx.jobs
      WHERE owner_id = $1 AND ($2::text[] IS NULL OR state = ANY($2))
      ORDER BY created_at DESC, id DESC LIMIT $3`,
    [ownerId, options.states ? [...options.states] : null, limit]);
  return rows;
}
