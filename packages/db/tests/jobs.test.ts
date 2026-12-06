/**
 * S2-05: jobs and immutable agreements. Accepted bytes, hashes, states, and
 * revisions survive closing every connection; an accepted agreement never
 * changes, for any role; offers are append-only. Runs as LOGIN members of the
 * real roles against an actual PostgreSQL server. Skipped without
 * AETHERX_TEST_DATABASE_URL (CI always sets it).
 */
import { createHash } from "node:crypto";
import {
  COMMERCE_EXTENSION, DEVNET_GENESIS_HASH, PROTOCOL_VERSION, TOKEN_PROGRAM, canonicalBytes, hashAgreement
} from "@aetherx/protocol";
import type { Agreement } from "@aetherx/protocol";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptAgreement, createJob, getJob, listJobs, recordOffer, reserveBudget, revokePolicy, transitionJobState
} from "../src/index.js";
import { ADDRESS, TEST_ADMIN_URL, createTestDatabase } from "./test-database.js";
import type { TestDatabase } from "./test-database.js";

let db: TestDatabase;
let api: pg.Pool;
let worker: pg.Pool;
let provider: pg.Pool;
let counter = 0;
const next = (prefix: string): string => `${prefix}${(counter += 1)}`;
const AMOUNT = "2500000";
const REQUEST = { serviceId: "product-content", productId: "sample-product", brief: "Describe the mug." };

const seconds = (ms: number): string => new Date(Date.now() + ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
/** Fixed for the run, so an agreement built twice from the same options has the same bytes. */
const DELIVERY_DEADLINE = seconds(3_600_000);
const PAYMENT_EXPIRY = seconds(7_200_000);

type Snapshot = ReturnType<typeof hashAgreement>;

/** A canonical agreement for `jobId` with future deadlines. */
function agreementFor(jobId: string, options: { providerId?: string; amount?: string; nonce?: string; offerId?: string } = {}): Snapshot {
  const providerId = options.providerId ?? "provider-a";
  return hashAgreement({
    protocolVersion: PROTOCOL_VERSION, agreementNonce: options.nonce ?? "ab".repeat(32), jobId, buyerId: "buyer-1", providerId,
    offerId: options.offerId ?? `offer-${providerId}`, offerVersion: 1, serviceId: "product-content", productId: "sample-product",
    inputHash: "cd".repeat(32), outputSchemaVersion: "product-content:v1", acceptanceRules: "bounded-bilingual-content:v1",
    deliveryDeadline: DELIVERY_DEADLINE,
    payment: {
      network: "devnet", genesisHash: DEVNET_GENESIS_HASH, tokenProgram: TOKEN_PROGRAM, mint: ADDRESS[0], decimals: 6,
      payer: ADDRESS[1], sourceTokenAccount: ADDRESS[2], recipientOwner: ADDRESS[3], recipientTokenAccount: ADDRESS[2],
      amount: options.amount ?? AMOUNT, paymentExpiry: PAYMENT_EXPIRY
    }
  });
}

/** The provider's OFFER envelope for the terms of `agreement`. */
function offerEnvelope(agreement: Agreement): Record<string, unknown> {
  const { protocolVersion, agreementNonce, ...offer } = agreement;
  void protocolVersion;
  void agreementNonce;
  return {
    protocolVersion: PROTOCOL_VERSION, extension: COMMERCE_EXTENSION, messageId: next("message-"), senderId: agreement.providerId,
    recipientId: agreement.buyerId, jobId: agreement.jobId, offerVersion: agreement.offerVersion, issuedAt: seconds(0),
    expiresAt: seconds(300_000), nonce: "ef".repeat(32), kind: "OFFER", payload: offer
  };
}

async function offer(agreement: Agreement, ownerId = "user-1") {
  const envelope = offerEnvelope(agreement);
  return recordOffer(api, { ownerId, envelope, envelopeHash: sha256(canonicalBytes(envelope)) });
}

/** A job of `user-1` in QUOTING (revision 2) under `policyId`. */
async function quoting(policyId = "policy-1"): Promise<string> {
  const jobId = next("job-j");
  const created = await createJob(api, { ownerId: "user-1", jobId, policyId, request: REQUEST });
  if (created.status !== "created") throw new Error(JSON.stringify(created));
  if ((await transitionJobState(api, { jobId, from: "REQUESTED", to: "QUOTING" })) !== 2) throw new Error("not quoting");
  return jobId;
}

/** A QUOTING job with a recorded offer for `snapshot`'s terms. */
async function offered(options: Parameters<typeof agreementFor>[1] = {}, policyId = "policy-1"): Promise<{ jobId: string; snapshot: Snapshot }> {
  const jobId = await quoting(policyId);
  const snapshot = agreementFor(jobId, options);
  expect(await offer(snapshot.agreement)).toEqual({ status: "recorded" });
  return { jobId, snapshot };
}

const acceptance = (jobId: string, snapshot: Snapshot, expectedRevision = 2) => ({
  ownerId: "user-1", jobId, expectedRevision, agreementBytes: snapshot.bytes, agreementHash: snapshot.hash,
  providerId: snapshot.agreement.providerId, amount: snapshot.agreement.payment.amount
});

async function row(jobId: string) {
  const { rows } = await db.owner.query<{ state: string; revision: number; agreement_hash: string | null; policy_revision: number }>(
    "SELECT state, revision, agreement_hash, policy_revision FROM aetherx.jobs WHERE id = $1", [jobId]);
  return rows[0];
}

async function events(jobId: string) {
  const { rows } = await db.owner.query<{ seq: number; type: string; payload: Record<string, unknown> }>(
    "SELECT seq, type, payload FROM aetherx.job_events WHERE job_id = $1 ORDER BY seq", [jobId]);
  return rows;
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  return "none";
}

async function someoneWaitsForALock(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const { rows } = await db.owner.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
    if ((rows[0]?.n ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("no session waited for a lock");
}

/** A copy of `policy-1` (owner `user-1`, revision 1) under a new id. */
async function copyPolicy(id: string): Promise<void> {
  await db.owner.query(`INSERT INTO aetherx.policies SELECT $1, owner_id, 1, mint, allowed_provider_ids, allowed_service_ids, per_job_cap,
      total_budget, 0, 0, fee_allowance_lamports, 0, valid_from, valid_until FROM aetherx.policies WHERE id = 'policy-1'`, [id]);
}

/** The SQL `SET` clause of a valid acceptance of `snapshot` (QUOTING -> OFFER_ACCEPTED), with parameters $2..$5. */
const ACCEPT_SQL = `UPDATE aetherx.jobs SET state = 'OFFER_ACCEPTED', revision = revision + 1, provider_id = $2,
  agreement_bytes = $3, agreement_hash = $4, amount = $5 WHERE id = $1`;
const acceptParams = (jobId: string, s: Snapshot): unknown[] => [jobId, s.agreement.providerId, s.bytes, s.hash, s.agreement.payment.amount];

describe.skipIf(!TEST_ADMIN_URL)("S2-05 jobs and immutable agreements (actual database)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    api = db.pool("api");
    worker = db.pool("worker");
    provider = db.pool("provider");
    await db.owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ('user-1', 'One'), ('user-2', 'Two')");
    for (const [id, enabled] of [["provider-a", true], ["provider-b", true], ["provider-off", false]] as const) {
      await db.owner.query(`INSERT INTO aetherx.agents (provider_id, endpoint, public_key_pem, mint, recipient_owner, recipient_token_account, enabled)
        VALUES ($1, 'https://provider.example/a2a', 'pem', $2, $3, $4, $5)`, [id, ADDRESS[0], ADDRESS[3], ADDRESS[2], enabled]);
    }
    const policy = (id: string, ownerId: string, window = "now() - interval '1 hour', now() + interval '1 day'") =>
      db.owner.query(`INSERT INTO aetherx.policies (id, owner_id, mint, allowed_provider_ids, allowed_service_ids, per_job_cap,
          total_budget, fee_allowance_lamports, valid_from, valid_until)
        VALUES ($1, $2, $3, '{provider-a,provider-b}', '{product-content}', 5000000, 10000000, 50000000, ${window})`, [id, ownerId, ADDRESS[0]]);
    await policy("policy-1", "user-1");
    await policy("policy-2", "user-2");
    await policy("policy-old", "user-1", "now() - interval '2 days', now() - interval '1 day'");
    await policy("policy-future", "user-1", "now() + interval '1 day', now() + interval '2 days'");
    await policy("policy-gone", "user-1");
    await revokePolicy(db.owner, "user-1", "policy-gone");
  });
  afterAll(async () => {
    await db?.drop();
  });

  describe("creation", () => {
    it("creates a REQUESTED job under the current policy revision, once", async () => {
      // Each change of terms raises the revision by one (S2-04): 1 -> 4.
      for (let n = 0; n < 3; n += 1) await db.owner.query("UPDATE aetherx.policies SET total_budget = total_budget + 1 WHERE id = 'policy-2'");
      const jobId = next("job-c");
      const input = { ownerId: "user-2", jobId, policyId: "policy-2", request: REQUEST };
      expect(await createJob(api, input)).toEqual({ status: "created", policyRevision: 4 });
      expect(await row(jobId)).toEqual({ state: "REQUESTED", revision: 1, agreement_hash: null, policy_revision: 4 });
      expect(await events(jobId)).toEqual([{ seq: 1, type: "JOB_CREATED", payload: { state: "REQUESTED", revision: 1 } }]);
      // An exact retry changes nothing; anything else under the same id is refused.
      await db.owner.query("UPDATE aetherx.policies SET total_budget = total_budget + 1 WHERE id = 'policy-2'");
      expect(await createJob(api, input)).toEqual({ status: "already-created", policyRevision: 4 });
      expect(await createJob(api, { ...input, request: { ...REQUEST, brief: "Other." } })).toEqual({ status: "refused", reason: "job-exists" });
      await db.owner.query("INSERT INTO aetherx.policies SELECT 'policy-2b', owner_id, revision, mint, allowed_provider_ids, allowed_service_ids, per_job_cap, total_budget, 0, 0, fee_allowance_lamports, 0, valid_from, valid_until FROM aetherx.policies WHERE id = 'policy-2'");
      expect(await createJob(api, { ...input, policyId: "policy-2b" })).toEqual({ status: "refused", reason: "job-exists" });
      expect(await createJob(api, { ...input, ownerId: "user-1", policyId: "policy-1" })).toEqual({ status: "refused", reason: "job-exists" });
      expect(await createJob(api, { ...input, ownerId: "user-1" })).toEqual({ status: "refused", reason: "job-exists" });
      expect(await events(jobId)).toHaveLength(1);
    });

    it("reports an exact retry as created even after the policy was revoked", async () => {
      await copyPolicy("policy-c");
      const input = { ownerId: "user-1", jobId: next("job-c"), policyId: "policy-c", request: REQUEST };
      expect(await createJob(api, input)).toEqual({ status: "created", policyRevision: 1 });
      await revokePolicy(api, "user-1", "policy-c");
      expect(await createJob(api, input)).toEqual({ status: "already-created", policyRevision: 1 });
      expect(await createJob(api, { ...input, jobId: next("job-c") })).toEqual({ status: "refused", reason: "policy-revoked" });
    });

    it("waits for a concurrent creation of the same job and reports it", async () => {
      const input = { ownerId: "user-1", jobId: next("job-c"), policyId: "policy-1", request: REQUEST };
      const first = await api.connect();
      try {
        await first.query("BEGIN");
        expect(await createJob(first, input)).toEqual({ status: "created", policyRevision: 1 });
        const second = createJob(api, input);
        await someoneWaitsForALock();
        await first.query("COMMIT");
        expect(await second).toEqual({ status: "already-created", policyRevision: 1 });
      } finally {
        first.release();
      }
    });

    it("serializes with revocation on the policy row", async () => {
      await copyPolicy("policy-cs");
      const revoker = await api.connect();
      try {
        await revoker.query("BEGIN");
        await revokePolicy(revoker, "user-1", "policy-cs");
        const creation = createJob(api, { ownerId: "user-1", jobId: next("job-c"), policyId: "policy-cs", request: REQUEST });
        await someoneWaitsForALock();
        await revoker.query("COMMIT");
        expect(await creation).toEqual({ status: "refused", reason: "policy-revoked" });
      } finally {
        revoker.release();
      }
    });

    it("refuses another owner's, missing, revoked, or out-of-window policies without writing", async () => {
      const cases: [string, string][] = [
        ["policy-2", "policy-not-found"], ["policy-none", "policy-not-found"], ["policy-gone", "policy-revoked"],
        ["policy-old", "policy-not-valid"], ["policy-future", "policy-not-valid"]
      ];
      for (const [policyId, reason] of cases) {
        const jobId = next("job-c");
        expect(await createJob(api, { ownerId: "user-1", jobId, policyId, request: REQUEST }), policyId).toEqual({ status: "refused", reason });
        expect(await row(jobId)).toBeUndefined();
      }
    });

    it("creates a job exactly once under concurrent calls", async () => {
      const jobId = next("job-c");
      const results = await Promise.all(Array.from({ length: 4 }, () => createJob(api, { ownerId: "user-1", jobId, policyId: "policy-1", request: REQUEST })));
      expect(results.filter((r) => r.status === "created")).toHaveLength(1);
      expect(results.filter((r) => r.status === "already-created")).toHaveLength(3);
      expect(await events(jobId)).toHaveLength(1);
    });

    it("validates its input", async () => {
      const ok = { ownerId: "user-1", jobId: next("job-c"), policyId: "policy-1", request: REQUEST };
      await expect(createJob(api, { ...ok, jobId: "bad id" })).rejects.toThrow(TypeError);
      await expect(createJob(api, { ...ok, ownerId: "" })).rejects.toThrow(TypeError);
      await expect(createJob(api, { ...ok, policyId: "-x" })).rejects.toThrow(TypeError);
      await expect(createJob(api, { ...ok, request: [] as unknown as Record<string, unknown> })).rejects.toThrow(TypeError);
      await expect(createJob(api, { ...ok, request: { brief: "x".repeat(70_000) } })).rejects.toThrow(RangeError);
      expect(await code(api.query("SELECT * FROM aetherx.create_job('user-1', 'job-arr', 'policy-1', '[]')"))).toBe("22023");
    });
  });

  describe("acceptance", () => {
    it("stores the exact agreement once, and it survives closing every connection", async () => {
      const { jobId, snapshot } = await offered();
      expect(await acceptAgreement(api, acceptance(jobId, snapshot))).toEqual({ status: "accepted", revision: 3 });

      // Restart: close every API connection and read back through new ones.
      await api.end();
      api.end = (() => Promise.resolve()) as typeof api.end;
      api = db.pool("api");
      const job = await getJob(api, "user-1", jobId);
      expect(job).toMatchObject({
        id: jobId, ownerId: "user-1", policyId: "policy-1", policyRevision: 1, state: "OFFER_ACCEPTED", revision: 3, request: REQUEST,
        providerId: "provider-a", agreementHash: snapshot.hash, amount: AMOUNT
      });
      expect(Buffer.isBuffer(job?.agreementBytes)).toBe(true);
      expect(job?.agreementBytes?.equals(snapshot.bytes)).toBe(true);
      expect(sha256(job?.agreementBytes ?? Buffer.alloc(0))).toBe(snapshot.hash);
      expect(await events(jobId)).toEqual([
        { seq: 1, type: "JOB_CREATED", payload: { state: "REQUESTED", revision: 1 } },
        { seq: 2, type: "STATE_CHANGED", payload: { from: "REQUESTED", to: "QUOTING", revision: 2 } },
        { seq: 3, type: "STATE_CHANGED", payload: { from: "QUOTING", to: "OFFER_ACCEPTED", revision: 3 } },
        { seq: 4, type: "AGREEMENT_ACCEPTED", payload: {
          agreementHash: snapshot.hash, providerId: "provider-a", offerId: "offer-provider-a", offerVersion: 1, amount: AMOUNT, policyRevision: 1
        } }
      ]);

      // An exact retry, even with the old revision, is idempotent.
      expect(await acceptAgreement(api, acceptance(jobId, snapshot))).toEqual({ status: "already-accepted" });
      expect(await acceptAgreement(api, acceptance(jobId, snapshot, 3))).toEqual({ status: "already-accepted" });
      expect(await row(jobId)).toMatchObject({ revision: 3 });
      expect(await events(jobId)).toHaveLength(4);

      // The accepted job moves on; its agreement stays.
      expect(await reserveBudget(api, "user-1", jobId)).toEqual({ status: "reserved", amount: snapshot.agreement.payment.amount });
      expect(await getJob(api, "user-1", jobId)).toMatchObject({ state: "WORKING", revision: 4, agreementHash: snapshot.hash, policyRevision: 1 });
    });

    it("serializes with revocation on the policy row", async () => {
      await copyPolicy("policy-as");
      const { jobId, snapshot } = await offered({}, "policy-as");
      const revoker = await api.connect();
      try {
        await revoker.query("BEGIN");
        await revokePolicy(revoker, "user-1", "policy-as");
        const accepting = acceptAgreement(api, acceptance(jobId, snapshot));
        await someoneWaitsForALock();
        await revoker.query("COMMIT");
        expect(await accepting).toEqual({ status: "refused", reason: "policy-revoked" });
      } finally {
        revoker.release();
      }
      expect(await row(jobId)).toMatchObject({ state: "QUOTING", agreement_hash: null });
    });

    it("never replaces an accepted agreement, through the API or by SQL as any role", async () => {
      const { jobId, snapshot } = await offered();
      expect(await acceptAgreement(api, acceptance(jobId, snapshot))).toMatchObject({ status: "accepted" });
      const other = agreementFor(jobId, { nonce: "12".repeat(32) });
      expect(await acceptAgreement(api, acceptance(jobId, other, 3))).toEqual({ status: "refused", reason: "different-agreement" });
      const b = agreementFor(jobId, { providerId: "provider-b" });
      expect(await offer(b.agreement)).toEqual({ status: "refused", reason: "invalid-state" });
      expect(await acceptAgreement(api, acceptance(jobId, b, 3))).toEqual({ status: "refused", reason: "different-agreement" });

      for (const client of [db.owner, api]) {
        expect(await code(client.query("UPDATE aetherx.jobs SET agreement_bytes = $2, agreement_hash = $3 WHERE id = $1", [jobId, other.bytes, other.hash])))
          .toBe("23514");
        expect(await code(client.query("UPDATE aetherx.jobs SET agreement_bytes = NULL, agreement_hash = NULL, amount = NULL WHERE id = $1", [jobId])))
          .toBe("23514");
        expect(await code(client.query("UPDATE aetherx.jobs SET policy_revision = 2 WHERE id = $1", [jobId]))).toBe("23514");
      }
      expect(await code(worker.query("UPDATE aetherx.jobs SET agreement_hash = $2 WHERE id = $1", [jobId, other.hash]))).toBe("42501");
      expect((await getJob(api, "user-1", jobId))?.agreementBytes?.equals(snapshot.bytes)).toBe(true);
    });

    it("refuses a hash that is not the SHA-256 of the bytes", async () => {
      const { jobId, snapshot } = await offered();
      expect(await acceptAgreement(api, { ...acceptance(jobId, snapshot), agreementHash: "00".repeat(32) }))
        .toEqual({ status: "refused", reason: "hash-mismatch" });
      expect(await row(jobId)).toEqual({ state: "QUOTING", revision: 2, agreement_hash: null, policy_revision: 1 });
    });

    it("refuses bytes that are not the canonical agreement for this job, provider, and amount", async () => {
      const { jobId, snapshot } = await offered();
      const raw = (bytes: Buffer) => ({ ...acceptance(jobId, snapshot), agreementBytes: bytes, agreementHash: sha256(bytes) });
      const pretty = Buffer.from(JSON.stringify(snapshot.agreement, null, 2));
      const { agreementNonce, payment, ...unversioned } = snapshot.agreement;
      // Same members, payment first: valid JSON, not JCS key order.
      const reordered = Buffer.from(JSON.stringify({ payment, agreementNonce, ...unversioned }));
      void agreementNonce;
      void payment;
      // Canonical, but missing the agreement nonce.
      const invalid = canonicalBytes({ ...unversioned, payment });
      const notUtf8 = Buffer.concat([snapshot.bytes.subarray(0, 20), Buffer.from([0xff]), snapshot.bytes.subarray(20)]);
      for (const bytes of [pretty, reordered, invalid, notUtf8, Buffer.from("not json")]) {
        expect(await acceptAgreement(api, raw(bytes))).toEqual({ status: "refused", reason: "agreement-mismatch" });
      }
      const otherJob = agreementFor(next("job-x"));
      expect(await acceptAgreement(api, acceptance(jobId, otherJob))).toEqual({ status: "refused", reason: "agreement-mismatch" });
      expect(await acceptAgreement(api, { ...acceptance(jobId, snapshot), providerId: "provider-b" })).toEqual({ status: "refused", reason: "agreement-mismatch" });
      expect(await acceptAgreement(api, { ...acceptance(jobId, snapshot), amount: "2500001" })).toEqual({ status: "refused", reason: "agreement-mismatch" });
      expect(await row(jobId)).toMatchObject({ state: "QUOTING", agreement_hash: null });
      // The genuine agreement is still acceptable afterwards.
      expect(await acceptAgreement(api, acceptance(jobId, snapshot))).toMatchObject({ status: "accepted" });
    });

    it("accepts only the caller's job, at the read revision, while quoting", async () => {
      const { jobId, snapshot } = await offered();
      expect(await acceptAgreement(api, { ...acceptance(jobId, snapshot), ownerId: "user-2" })).toEqual({ status: "refused", reason: "not-found" });
      const missing = agreementFor("job-none");
      expect(await acceptAgreement(api, acceptance("job-none", missing))).toEqual({ status: "refused", reason: "not-found" });
      expect(await acceptAgreement(api, acceptance(jobId, snapshot, 1))).toEqual({ status: "refused", reason: "revision-conflict" });
      expect(await acceptAgreement(api, acceptance(jobId, snapshot, 3))).toEqual({ status: "refused", reason: "revision-conflict" });

      // NEEDS_APPROVAL must return to QUOTING first (the domain's only way in).
      expect(await transitionJobState(api, { jobId, from: "QUOTING", to: "NEEDS_APPROVAL" })).toBe(3);
      expect(await acceptAgreement(api, acceptance(jobId, snapshot, 3))).toEqual({ status: "refused", reason: "invalid-state" });
      expect(await transitionJobState(api, { jobId, from: "NEEDS_APPROVAL", to: "QUOTING" })).toBe(4);
      expect(await acceptAgreement(api, acceptance(jobId, snapshot, 4))).toEqual({ status: "accepted", revision: 5 });

      const requested = next("job-j");
      await createJob(api, { ownerId: "user-1", jobId: requested, policyId: "policy-1", request: REQUEST });
      expect(await acceptAgreement(api, acceptance(requested, agreementFor(requested), 1))).toEqual({ status: "refused", reason: "invalid-state" });
    });

    it("requires a recorded offer from that provider with exactly these terms", async () => {
      const jobId = await quoting();
      const snapshot = agreementFor(jobId);
      expect(await acceptAgreement(api, acceptance(jobId, snapshot))).toEqual({ status: "refused", reason: "offer-not-found" });
      // Same provider and version, different amount.
      expect(await offer(agreementFor(jobId, { amount: "2400000" }).agreement)).toEqual({ status: "recorded" });
      expect(await acceptAgreement(api, acceptance(jobId, snapshot))).toEqual({ status: "refused", reason: "offer-not-found" });
      // Another provider's offer does not count.
      expect(await offer(agreementFor(jobId, { providerId: "provider-b" }).agreement)).toEqual({ status: "recorded" });
      expect(await acceptAgreement(api, acceptance(jobId, snapshot))).toEqual({ status: "refused", reason: "offer-not-found" });
      const recorded = agreementFor(jobId, { amount: "2400000" });
      expect(await acceptAgreement(api, acceptance(jobId, recorded))).toEqual({ status: "accepted", revision: 3 });
      expect(await getJob(api, "user-1", jobId)).toMatchObject({ amount: "2400000", providerId: "provider-a" });
    });

    it("finds the offer of the agreement's provider when providers reuse an offer id", async () => {
      const jobId = await quoting();
      const a = agreementFor(jobId, { offerId: "offer-1" });
      const b = agreementFor(jobId, { providerId: "provider-b", offerId: "offer-1" });
      expect(await offer(a.agreement)).toEqual({ status: "recorded" });
      expect(await offer(b.agreement)).toEqual({ status: "recorded" });
      expect(await acceptAgreement(api, acceptance(jobId, b))).toEqual({ status: "accepted", revision: 3 });
    });

    it("refuses under a revoked or expired policy and records the revision it accepted under", async () => {
      await copyPolicy("policy-r");
      const revoked = await offered({}, "policy-r");
      await revokePolicy(api, "user-1", "policy-r");
      expect(await acceptAgreement(api, acceptance(revoked.jobId, revoked.snapshot))).toEqual({ status: "refused", reason: "policy-revoked" });

      await copyPolicy("policy-e");
      const expired = await offered({}, "policy-e");
      await db.owner.query("UPDATE aetherx.policies SET valid_from = now() - interval '2 days', valid_until = now() - interval '1 day' WHERE id = 'policy-e'");
      expect(await acceptAgreement(api, acceptance(expired.jobId, expired.snapshot))).toEqual({ status: "refused", reason: "policy-not-valid" });
      expect(await row(expired.jobId)).toMatchObject({ state: "QUOTING", agreement_hash: null });

      await copyPolicy("policy-v");
      const edited = await offered({}, "policy-v");
      // A change of terms raises the revision (S2-04); acceptance records the revision it was accepted under.
      await db.owner.query("UPDATE aetherx.policies SET total_budget = total_budget + 1 WHERE id = 'policy-v'");
      expect(await acceptAgreement(api, acceptance(edited.jobId, edited.snapshot))).toEqual({ status: "accepted", revision: 3 });
      expect(await row(edited.jobId)).toMatchObject({ policy_revision: 2 });
      expect((await events(edited.jobId)).at(-1)?.payload).toMatchObject({ policyRevision: 2 });
    });

    it("lets exactly one of concurrent different agreements win", async () => {
      for (let round = 0; round < 3; round += 1) {
        const jobId = await quoting();
        const a = agreementFor(jobId, { nonce: "a1".repeat(32) });
        const b = agreementFor(jobId, { providerId: "provider-b" });
        const c = agreementFor(jobId, { nonce: "c3".repeat(32) });
        await offer(a.agreement);
        await offer(b.agreement);
        const results = await Promise.all([a, b, c].map((s) => acceptAgreement(api, acceptance(jobId, s))));
        expect(results.filter((r) => r.status === "accepted")).toEqual([{ status: "accepted", revision: 3 }]);
        expect(results.filter((r) => r.status !== "accepted")).toEqual([
          { status: "refused", reason: "different-agreement" }, { status: "refused", reason: "different-agreement" }]);
        const winner = [a, b, c][results.findIndex((r) => r.status === "accepted")];
        expect((await getJob(api, "user-1", jobId))?.agreementBytes?.equals(winner?.bytes ?? Buffer.alloc(0))).toBe(true);
        expect((await events(jobId)).filter((e) => e.type === "AGREEMENT_ACCEPTED")).toHaveLength(1);
      }
    });

    it("validates its input", async () => {
      const { jobId, snapshot } = await offered();
      const ok = acceptance(jobId, snapshot);
      await expect(acceptAgreement(api, { ...ok, jobId: "bad id" })).rejects.toThrow(TypeError);
      await expect(acceptAgreement(api, { ...ok, ownerId: "" })).rejects.toThrow(TypeError);
      await expect(acceptAgreement(api, { ...ok, providerId: "x y" })).rejects.toThrow(TypeError);
      await expect(acceptAgreement(api, { ...ok, agreementHash: "AB".repeat(32) })).rejects.toThrow(TypeError);
      for (const amount of ["0", "01", "2.5", "18446744073709551616"]) {
        await expect(acceptAgreement(api, { ...ok, amount }), amount).rejects.toThrow(TypeError);
      }
      for (const expectedRevision of [0, 1.5]) {
        await expect(acceptAgreement(api, { ...ok, expectedRevision })).rejects.toThrow(RangeError);
      }
      await expect(acceptAgreement(api, { ...ok, agreementBytes: Buffer.alloc(0) })).rejects.toThrow(TypeError);
      await expect(acceptAgreement(api, { ...ok, agreementBytes: Buffer.alloc(65_537, 0x20) })).rejects.toThrow(TypeError);
      await expect(acceptAgreement(api, { ...ok, agreementBytes: snapshot.bytes.toString() as unknown as Buffer })).rejects.toThrow(TypeError);
      expect(await row(jobId)).toMatchObject({ state: "QUOTING", revision: 2 });
    });
  });

  describe("database rules for every role", () => {
    it("sets an agreement only with QUOTING -> OFFER_ACCEPTED, hashed and naming this job, provider, and amount", async () => {
      const jobId = await quoting();
      const s = agreementFor(jobId);
      const p = acceptParams(jobId, s);
      const wrongState = `UPDATE aetherx.jobs SET state = $6, provider_id = $2, agreement_bytes = $3, agreement_hash = $4, amount = $5 WHERE id = $1`;
      for (const state of ["QUOTING", "WORKING", "NEEDS_APPROVAL"]) {
        expect(await code(db.owner.query(wrongState, [...p, state])), state).toBe("23514");
      }
      expect(await code(db.owner.query(ACCEPT_SQL, [jobId, "provider-a", s.bytes, "00".repeat(32), AMOUNT]))).toBe("23514");
      const bad = (bytes: Buffer) => db.owner.query(ACCEPT_SQL, [jobId, "provider-a", bytes, sha256(bytes), AMOUNT]);
      expect(await code(bad(Buffer.from([0xff, 0xfe])))).toBe("23514");
      expect(await code(bad(Buffer.from("[1]")))).toBe("23514");
      expect(await code(bad(agreementFor(next("job-x")).bytes))).toBe("23514");
      expect(await code(db.owner.query(ACCEPT_SQL, [jobId, "provider-b", s.bytes, s.hash, AMOUNT]))).toBe("23514");
      expect(await code(db.owner.query(ACCEPT_SQL, [jobId, "provider-a", s.bytes, s.hash, "2500001"]))).toBe("23514");
      expect(await code(db.owner.query(`${ACCEPT_SQL.replace("WHERE", ", policy_revision = 2 WHERE")}`, p))).toBe("23514");

      // From REQUESTED it is refused too.
      const requested = next("job-j");
      await createJob(api, { ownerId: "user-1", jobId: requested, policyId: "policy-1", request: REQUEST });
      expect(await code(db.owner.query(ACCEPT_SQL, acceptParams(requested, agreementFor(requested))))).toBe("23514");

      // The valid acceptance passes for the owner, with no offer needed at this level.
      await db.owner.query(ACCEPT_SQL, p);
      expect(await row(jobId)).toMatchObject({ state: "OFFER_ACCEPTED", revision: 3, agreement_hash: s.hash });
      expect(await acceptAgreement(api, acceptance(jobId, s, 3))).toEqual({ status: "already-accepted" });
    });

    it("refuses an acceptance under a revoked policy by SQL", async () => {
      await copyPolicy("policy-sql");
      const jobId = await quoting("policy-sql");
      await revokePolicy(db.owner, "user-1", "policy-sql");
      expect(await code(db.owner.query(ACCEPT_SQL, acceptParams(jobId, agreementFor(jobId))))).toBe("23514");
    });

    it("keeps identity, request, policy revision, and provider fixed outside the acceptance", async () => {
      const jobId = await quoting();
      for (const set of [
        "request = '{\"brief\": \"changed\"}'", "owner_id = 'user-2'", "policy_id = 'policy-2'", "created_at = now() - interval '1 day'",
        "id = 'job-renamed'", "revision = 1", "policy_revision = 2", "provider_id = 'provider-a'"
      ]) {
        expect(await code(db.owner.query(`UPDATE aetherx.jobs SET ${set} WHERE id = $1`, [jobId])), set).toBe("23514");
      }
      expect(await code(api.query("UPDATE aetherx.jobs SET request = '{}' WHERE id = $1", [jobId]))).toBe("23514");
      // State, revision (upwards), and updated_at still change.
      await db.owner.query("UPDATE aetherx.jobs SET revision = revision + 1, updated_at = now() WHERE id = $1", [jobId]);
      expect(await row(jobId)).toMatchObject({ state: "QUOTING", revision: 3, policy_revision: 1 });
    });

    it("grants job creation only through create_job and keeps other roles out", async () => {
      const insert = "INSERT INTO aetherx.jobs (id, owner_id, policy_id, policy_revision, state, request) VALUES ('job-direct', 'user-1', 'policy-1', 1, 'REQUESTED', '{}')";
      expect(await code(api.query(insert))).toBe("42501");
      expect(await code(worker.query(insert))).toBe("42501");
      expect(await code(provider.query(insert))).toBe("42501");
      const create = "SELECT * FROM aetherx.create_job('user-1', 'job-direct', 'policy-1', '{}')";
      expect(await code(worker.query(create))).toBe("42501");
      expect(await code(provider.query(create))).toBe("42501");
      expect(await code(provider.query("SELECT 1 FROM aetherx.jobs"))).toBe("42501");
      const jobId = await quoting();
      expect(await code(worker.query("UPDATE aetherx.jobs SET agreement_bytes = '\\x7b7d' WHERE id = $1", [jobId]))).toBe("42501");
      expect(await code(worker.query("UPDATE aetherx.jobs SET request = '{}' WHERE id = $1", [jobId]))).toBe("42501");
      expect(await code(worker.query("SELECT 1 FROM aetherx.offers"))).toBe("42501");
    });
  });

  describe("offers", () => {
    it("appends offers while quoting, idempotently, and never changes them", async () => {
      const jobId = await quoting();
      const s = agreementFor(jobId);
      const envelope = offerEnvelope(s.agreement);
      const envelopeHash = sha256(canonicalBytes(envelope));
      expect(await recordOffer(api, { ownerId: "user-1", envelope, envelopeHash })).toEqual({ status: "recorded" });
      expect(await recordOffer(api, { ownerId: "user-1", envelope, envelopeHash })).toEqual({ status: "already-recorded" });
      expect(await recordOffer(api, { ownerId: "user-1", envelope, envelopeHash: "11".repeat(32) })).toEqual({ status: "refused", reason: "offer-conflict" });
      const { rows } = await db.owner.query<{ amount: string; envelope_hash: string; offer_id: string }>(
        "SELECT amount::text, envelope_hash, offer_id FROM aetherx.offers WHERE job_id = $1", [jobId]);
      expect(rows).toEqual([{ amount: AMOUNT, envelope_hash: envelopeHash, offer_id: "offer-provider-a" }]);

      for (const sql of ["UPDATE aetherx.offers SET amount = 1 WHERE job_id = $1", "DELETE FROM aetherx.offers WHERE job_id = $1"]) {
        expect(await code(db.owner.query(sql, [jobId])), sql).toBe("23514");
        expect(await code(api.query(sql, [jobId])), sql).toBe("42501");
      }
    });

    it("refuses invalid envelopes, other owners' jobs, jobs not quoting, and disabled providers", async () => {
      const jobId = await quoting();
      const s = agreementFor(jobId);
      const hash = "22".repeat(32);
      expect(await recordOffer(api, { ownerId: "user-1", envelope: { kind: "OFFER" }, envelopeHash: hash })).toEqual({ status: "refused", reason: "invalid-offer" });
      const request = { ...offerEnvelope(s.agreement), kind: "REQUEST", senderId: "buyer-1", recipientId: "provider-a",
        payload: { jobId, buyerId: "buyer-1", serviceId: "product-content", productId: "sample-product", brief: "b", inputHash: "cd".repeat(32),
          outputSchemaVersion: "product-content:v1", deliveryDeadline: seconds(3_600_000) } };
      expect(await recordOffer(api, { ownerId: "user-1", envelope: request, envelopeHash: hash })).toEqual({ status: "refused", reason: "invalid-offer" });
      expect(await recordOffer(api, { ownerId: "user-2", envelope: offerEnvelope(s.agreement), envelopeHash: hash })).toEqual({ status: "refused", reason: "not-found" });
      const off = agreementFor(jobId, { providerId: "provider-off" });
      expect(await recordOffer(api, { ownerId: "user-1", envelope: offerEnvelope(off.agreement), envelopeHash: hash })).toEqual({ status: "refused", reason: "unknown-provider" });
      const requested = next("job-j");
      await createJob(api, { ownerId: "user-1", jobId: requested, policyId: "policy-1", request: REQUEST });
      expect(await offer(agreementFor(requested).agreement)).toEqual({ status: "refused", reason: "invalid-state" });
      // While NEEDS_APPROVAL, offers are still recorded.
      expect(await transitionJobState(api, { jobId, from: "QUOTING", to: "NEEDS_APPROVAL" })).toBe(3);
      expect(await offer(s.agreement)).toEqual({ status: "recorded" });
      await expect(recordOffer(api, { ownerId: "user-1", envelope: {}, envelopeHash: "xyz" })).rejects.toThrow(TypeError);
      await expect(recordOffer(api, { ownerId: "bad id", envelope: {}, envelopeHash: hash })).rejects.toThrow(TypeError);
      const { rows } = await db.owner.query("SELECT 1 FROM aetherx.offers WHERE job_id = ANY($1)", [[jobId, requested]]);
      expect(rows).toHaveLength(1);
    });
  });

  describe("reads", () => {
    it("returns only the caller's jobs, newest first, by state, with base-unit strings", async () => {
      const first = await quoting();
      const second = await quoting();
      const { jobId: accepted, snapshot } = await offered();
      await acceptAgreement(api, acceptance(accepted, snapshot));
      const otherId = next("job-o");
      await createJob(api, { ownerId: "user-2", jobId: otherId, policyId: "policy-2", request: REQUEST });

      expect(await getJob(api, "user-2", first)).toBeNull();
      expect(await getJob(api, "user-1", otherId)).toBeNull();
      expect(await getJob(api, "user-1", "job-none")).toBeNull();
      expect(await getJob(api, "user-1", first)).toMatchObject({ state: "QUOTING", agreementBytes: null, agreementHash: null, amount: null, providerId: null });

      const mine = await listJobs(api, "user-1", { limit: 200 });
      expect(mine.every((j) => j.ownerId === "user-1")).toBe(true);
      expect(mine.map((j) => j.id)).not.toContain(otherId);
      const order = mine.map((j) => j.id);
      expect(order.indexOf(accepted)).toBeLessThan(order.indexOf(second));
      expect(order.indexOf(second)).toBeLessThan(order.indexOf(first));
      expect(mine[0]).not.toHaveProperty("agreementBytes");
      expect(mine[0]).not.toHaveProperty("request");

      const acceptedOnly = await listJobs(api, "user-1", { states: ["OFFER_ACCEPTED"] });
      expect(acceptedOnly.length).toBeGreaterThan(0);
      expect(acceptedOnly.every((j) => j.state === "OFFER_ACCEPTED")).toBe(true);
      expect(acceptedOnly.find((j) => j.id === accepted)).toMatchObject({ amount: AMOUNT, agreementHash: snapshot.hash });
      expect(await listJobs(api, "user-1", { limit: 1 })).toHaveLength(1);
      expect((await listJobs(api, "user-2")).map((j) => j.id)).toContain(otherId);
      await expect(listJobs(api, "user-1", { limit: 0 })).rejects.toThrow(RangeError);
      await expect(listJobs(api, "user-1", { limit: 201 })).rejects.toThrow(RangeError);
      await expect(getJob(api, "user-1", "bad id")).rejects.toThrow(TypeError);
      await expect(listJobs(api, "bad id")).rejects.toThrow(TypeError);
    });
  });
});
