/**
 * S2-09 from the worker's side: an intent authorized before a revocation is
 * still signed and persisted (revocation recalls nothing that crossed the
 * cutoff); a revocation that came first leaves nothing to sign. Real agreement
 * bytes and an actual PostgreSQL database; no network. Skipped without
 * AETHERX_TEST_DATABASE_URL.
 */
import { authorizeSigning, revokePolicy } from "@aetherx/db";
import { createAgreementNonce, hashAgreement } from "@aetherx/protocol";
import type { Agreement } from "@aetherx/protocol";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_ADMIN_URL, createTestDatabase, seedValidatedJob } from "../../../packages/db/tests/test-database.js";
import type { TestDatabase } from "../../../packages/db/tests/test-database.js";
import { createSettlementSigner, loadPaymentKey, prepareSettlementAttempt } from "../src/index.js";
import { MINT, NOW, RECIPIENT_ACCOUNT, RECIPIENT_OWNER, agreementFor, lifetime, signerPolicy, snapshotFor, tempKeyFile } from "./helpers.js";
import type { TempKey } from "./helpers.js";

let db: TestDatabase;
let api: pg.Pool;
let worker: pg.Pool;
let temp: TempKey;
let key: Awaited<ReturnType<typeof loadPaymentKey>>;
let jobs = 0;

/** A validated job with a real canonical agreement that passes every S2-09 check. */
async function validated(): Promise<{ jobId: string; policyId: string }> {
  jobs += 1;
  const paymentExpiry = new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const agreement: Agreement = {
    ...agreementFor(key.address, { paymentExpiry }), jobId: `job-w${jobs}`, agreementNonce: createAgreementNonce()
  };
  const { bytes, hash } = hashAgreement(agreement);
  await seedValidatedJob(db.owner, {
    jobId: agreement.jobId, providerId: agreement.providerId, agreementBytes: bytes, agreementHash: hash,
    amount: agreement.payment.amount, mint: MINT, recipientOwner: RECIPIENT_OWNER, recipientTokenAccount: RECIPIENT_ACCOUNT
  });
  return { jobId: agreement.jobId, policyId: `policy-${agreement.jobId}` };
}

const prepare = (intentId: string) => prepareSettlementAttempt({
  db: worker, signer: createSettlementSigner(key, signerPolicy, () => NOW), workerId: "worker-a", leaseMs: 60_000,
  readLifetime: async () => lifetime, readSnapshot: async () => snapshotFor(key.address)
}, intentId);

describe.skipIf(!TEST_ADMIN_URL)("S2-09 revocation cutoff seen by the payment worker (actual database)", () => {
  beforeAll(async () => {
    temp = tempKeyFile();
    key = await loadPaymentKey(temp.path);
    db = await createTestDatabase();
    api = db.pool("api");
    worker = db.pool("worker");
  });
  afterAll(async () => {
    await db?.drop();
    temp?.cleanup();
  });

  it("still signs and persists an intent authorized before the revocation", async () => {
    const { jobId, policyId } = await validated();
    const authorization = await authorizeSigning(api, "user-1", jobId);
    if (authorization.status !== "authorized") throw new Error(JSON.stringify(authorization));
    await revokePolicy(api, "user-1", policyId);
    const outcome = await prepare(authorization.intentId);
    expect(outcome).toMatchObject({ status: "persisted", attemptNumber: 1 });
  });

  it("has nothing to sign when the revocation came first", async () => {
    const { jobId, policyId } = await validated();
    await revokePolicy(api, "user-1", policyId);
    expect(await authorizeSigning(api, "user-1", jobId)).toEqual({ status: "refused", reason: "policy-revoked" });
    const { rows } = await db.owner.query("SELECT 1 FROM aetherx.payment_intents WHERE job_id = $1", [jobId]);
    expect(rows).toHaveLength(0);
  });
});
