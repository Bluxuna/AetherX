/**
 * S4-06/S4-07: a job becomes payable only through a recorded, validated
 * result (migration 0016, `recordResult`). Runs as LOGIN members of the real
 * roles against an actual PostgreSQL server. Skipped without
 * AETHERX_TEST_DATABASE_URL (CI always sets it).
 */
import { createHash } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authorizeSigning, listJobEvents, recordResult, transitionJobState } from "../src/index.js";
import type { DeliveryBinding } from "../src/index.js";
import { ADDRESS, TEST_ADMIN_URL, createTestDatabase, seedValidatedJob } from "./test-database.js";
import type { TestDatabase } from "./test-database.js";

let db: TestDatabase;
let api: pg.Pool;
let jobs = 0;
const AMOUNT = "2500000";
const INPUT_HASH = "a".repeat(64);
const hex = (text: string): string => createHash("sha256").update(text).digest("hex");
const RESULT = { productId: "ceramic-mug", ka: "ხელნაკეთი კერამიკული ფინჯანი.", en: "A handmade ceramic mug." };

/** A WORKING job with a held reservation and a full agreement that passes S2-09. */
async function working(): Promise<{ jobId: string; binding: DeliveryBinding }> {
  jobs += 1;
  const jobId = `job-v${jobs}`;
  const payment = { network: "devnet", mint: ADDRESS[0], recipientOwner: ADDRESS[1], recipientTokenAccount: ADDRESS[2],
    amount: AMOUNT, paymentExpiry: new Date(Date.now() + 86_400_000).toISOString() };
  const bytes = Buffer.from(JSON.stringify({ jobId, buyerId: "buyer-1", providerId: "provider-a", serviceId: "product-content",
    productId: "ceramic-mug", inputHash: INPUT_HASH, outputSchemaVersion: "product-content:v1", offerVersion: 1, payment }));
  const agreementHash = createHash("sha256").update(bytes).digest("hex");
  await seedValidatedJob(db.owner, { jobId, agreementBytes: bytes, agreementHash, amount: AMOUNT,
    mint: ADDRESS[0], recipientOwner: ADDRESS[1], recipientTokenAccount: ADDRESS[2] });
  await db.owner.query("UPDATE aetherx.jobs SET state = 'WORKING' WHERE id = $1", [jobId]);
  return { jobId, binding: { providerId: "provider-a", agreementHash, inputHash: INPUT_HASH, outputSchemaVersion: "product-content:v1", offerVersion: 1 } };
}

async function state(jobId: string) {
  const { rows } = await db.owner.query<{ state: string; reservation: string; reserved: string; results: number }>(
    `SELECT j.state, r.state AS reservation, p.reserved_amount::text AS reserved,
            (SELECT count(*)::int FROM aetherx.results x WHERE x.job_id = j.id) AS results
       FROM aetherx.jobs j JOIN aetherx.budget_reservations r ON r.job_id = j.id JOIN aetherx.policies p ON p.id = j.policy_id
      WHERE j.id = $1`, [jobId]);
  return rows[0];
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  return "none";
}

describe.skipIf(!TEST_ADMIN_URL)("S4-06/S4-07 validated results (actual database)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    api = db.pool("api");
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("records an accepted result once and makes the job payable", async () => {
    const { jobId, binding } = await working();
    const recorded = await recordResult(api, { ownerId: "user-1", jobId, delivery: binding, deliveryDigest: hex("d1"), outcome: { accepted: true, result: RESULT } });
    expect(recorded).toMatchObject({ status: "validated" });
    const { rows } = await db.owner.query<{ result_hash: string; verifier_outcome: string }>("SELECT result_hash, verifier_outcome FROM aetherx.results WHERE job_id = $1", [jobId]);
    // The database computes the hash of what it stored.
    expect(rows[0]).toEqual({ result_hash: recorded.status === "validated" ? recorded.resultHash : "", verifier_outcome: "ACCEPTED" });
    expect(await state(jobId)).toMatchObject({ state: "RESULT_VALIDATED", reservation: "RESERVED", results: 1 });
    const events = (await listJobEvents(api, "user-1", jobId)).map((event) => event.type);
    expect(events.slice(-3)).toEqual(["STATE_CHANGED", "STATE_CHANGED", "RESULT_ACCEPTED"]);
    // An exact retry changes nothing; another delivery for the job is refused.
    expect(await recordResult(api, { ownerId: "user-1", jobId, delivery: binding, deliveryDigest: hex("d1"), outcome: { accepted: true, result: RESULT } }))
      .toEqual({ status: "existing", outcome: "ACCEPTED" });
    expect(await recordResult(api, { ownerId: "user-1", jobId, delivery: binding, deliveryDigest: hex("d2"), outcome: { accepted: true, result: RESULT } }))
      .toEqual({ status: "refused", reason: "different-delivery" });
    expect(await authorizeSigning(api, "user-1", jobId)).toMatchObject({ status: "authorized" });
  });

  it("ends a rejected result's job and releases its reservation, so it can never be signed", async () => {
    const { jobId, binding } = await working();
    expect(await recordResult(api, { ownerId: "user-1", jobId, delivery: binding, deliveryDigest: hex("r1"),
      outcome: { accepted: false, reason: "missing-georgian-script", result: { productId: "ceramic-mug", ka: "no", en: "x" } } }))
      .toEqual({ status: "rejected", reason: "missing-georgian-script", released: AMOUNT });
    expect(await state(jobId)).toMatchObject({ state: "RESULT_REJECTED", reservation: "RELEASED", reserved: "0", results: 1 });
    expect(await authorizeSigning(api, "user-1", jobId)).toMatchObject({ status: "refused" });
    expect(await recordResult(api, { ownerId: "user-1", jobId, delivery: binding, deliveryDigest: hex("r1"), outcome: { accepted: false, reason: "missing-georgian-script" } }))
      .toEqual({ status: "existing", outcome: "REJECTED" });
  });

  it("refuses another owner's job and a job that is not working, writing nothing", async () => {
    const { jobId, binding } = await working();
    const outcome = { accepted: true as const, result: RESULT };
    expect(await recordResult(api, { ownerId: "user-2", jobId, delivery: binding, deliveryDigest: hex("o"), outcome }))
      .toEqual({ status: "refused", reason: "job-missing" });
    await db.owner.query("UPDATE aetherx.jobs SET state = 'OFFER_ACCEPTED' WHERE id = $1", [jobId]);
    expect(await recordResult(api, { ownerId: "user-1", jobId, delivery: binding, deliveryDigest: hex("o"), outcome }))
      .toEqual({ status: "refused", reason: "job-not-working" });
    expect(await state(jobId)).toMatchObject({ state: "OFFER_ACCEPTED", results: 0 });
    // The database refuses it too, without the repository's own check.
    expect(await code(api.query(`INSERT INTO aetherx.results (job_id, result, result_hash, verifier_outcome, provider_id, agreement_hash,
        input_hash, output_schema_version, offer_version, delivery_digest) VALUES ($1, $2, $3, 'ACCEPTED', $4, $5, $6, $7, $8, $9)`,
    [jobId, RESULT, "0".repeat(64), binding.providerId, binding.agreementHash, binding.inputHash, binding.outputSchemaVersion, binding.offerVersion, hex("d")])))
      .toBe("AXR02");
  });

  it.each<[string, Partial<DeliveryBinding>, Record<string, unknown>]>([
    ["another provider", { providerId: "provider-b" }, RESULT],
    ["another agreement", { agreementHash: "b".repeat(64) }, RESULT],
    ["another input", { inputHash: "c".repeat(64) }, RESULT],
    ["another schema version", { outputSchemaVersion: "product-content:v2" }, RESULT],
    ["another offer version", { offerVersion: 2 }, RESULT],
    ["another product", {}, { ...RESULT, productId: "other-product" }]
  ])("refuses an accepted result bound to %s, writing nothing", async (_name, change, result) => {
    const { jobId, binding } = await working();
    await db.owner.query(`INSERT INTO aetherx.agents (provider_id, endpoint, public_key_pem, mint, recipient_owner, recipient_token_account)
      VALUES ('provider-b', 'https://provider-b.example/a2a', 'pem', $1, $2, $3) ON CONFLICT DO NOTHING`, [ADDRESS[0], ADDRESS[1], ADDRESS[2]]);
    expect(await code(recordResult(api, { ownerId: "user-1", jobId, delivery: { ...binding, ...change }, deliveryDigest: hex("x"), outcome: { accepted: true, result } })))
      .toBe("AXR02");
    expect(await state(jobId)).toMatchObject({ state: "WORKING", reservation: "RESERVED", results: 0 });
  });

  it("refuses DELIVERED or RESULT_VALIDATED without an accepted result, for every role", async () => {
    const { jobId, binding } = await working();
    expect(await code(transitionJobState(api, { jobId, ownerId: "user-1", from: "WORKING", to: "DELIVERED", evidence: { deliveryBoundToAgreement: true } })))
      .toBe("AXR02");
    expect(await code(db.owner.query("UPDATE aetherx.jobs SET state = 'RESULT_VALIDATED' WHERE id = $1", [jobId]))).toBe("AXR02");
    // A rejected result is not acceptance either.
    await db.owner.query(`INSERT INTO aetherx.results (job_id, result, result_hash, verifier_outcome, provider_id, agreement_hash, input_hash,
        output_schema_version, offer_version, delivery_digest, rejection)
      VALUES ($1, '{}', repeat('0', 64), 'REJECTED', $2, $3, $4, 'product-content:v1', 1, $5, 'invalid-output')`,
    [jobId, binding.providerId, binding.agreementHash, binding.inputHash, hex("rej")]);
    expect(await code(db.owner.query("UPDATE aetherx.jobs SET state = 'DELIVERED' WHERE id = $1", [jobId]))).toBe("AXR02");
    expect(await state(jobId)).toMatchObject({ state: "WORKING" });
  });

  it("keeps a recorded result immutable and out of the API's reach to change", async () => {
    const { jobId, binding } = await working();
    await recordResult(api, { ownerId: "user-1", jobId, delivery: binding, deliveryDigest: hex("i"), outcome: { accepted: true, result: RESULT } });
    expect(await code(db.owner.query(`UPDATE aetherx.results SET result = '{"productId":"ceramic-mug","ka":"x","en":"y"}' WHERE job_id = $1`, [jobId])))
      .toBe("23514");
    expect(await code(db.owner.query("DELETE FROM aetherx.results WHERE job_id = $1", [jobId]))).toBe("23514");
    expect(await code(api.query("UPDATE aetherx.results SET rejection = 'x' WHERE job_id = $1", [jobId]))).toBe("42501");
    expect(await code(api.query("DELETE FROM aetherx.results WHERE job_id = $1", [jobId]))).toBe("42501");
    const worker = db.pool("worker");
    expect(await code(worker.query("INSERT INTO aetherx.results (job_id) VALUES ($1)", [jobId]))).toBe("42501");
  });

  it("records exactly one of two concurrent, different deliveries", async () => {
    const { jobId, binding } = await working();
    const outcomes = await Promise.all(["c1", "c2"].map((d) => recordResult(api, {
      ownerId: "user-1", jobId, delivery: binding, deliveryDigest: hex(d), outcome: { accepted: true, result: RESULT }
    })));
    expect(outcomes.map((o) => o.status).sort()).toEqual(["refused", "validated"]);
    expect(await state(jobId)).toMatchObject({ state: "RESULT_VALIDATED", results: 1 });
  });

  it("validates the arguments before touching the database", async () => {
    const { jobId, binding } = await working();
    const base = { ownerId: "user-1", jobId, delivery: binding, deliveryDigest: hex("a"), outcome: { accepted: true as const, result: RESULT } };
    await expect(recordResult(api, { ...base, deliveryDigest: "nope" })).rejects.toThrow(TypeError);
    await expect(recordResult(api, { ...base, outcome: { accepted: false, reason: "Bad Reason" } })).rejects.toThrow(TypeError);
    await expect(recordResult(api, { ...base, outcome: { accepted: true, result: [] as unknown as Record<string, unknown> } })).rejects.toThrow(TypeError);
    await expect(recordResult(api, { ...base, outcome: { accepted: true, result: { productId: "ceramic-mug", ka: "x".repeat(70_000) } } })).rejects.toThrow(RangeError);
    await expect(recordResult(api, { ...base, delivery: { ...binding, offerVersion: 0 } })).rejects.toThrow(RangeError);
    expect(await state(jobId)).toMatchObject({ state: "WORKING", results: 0 });
  });
});
