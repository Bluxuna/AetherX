/**
 * S2-04: durable user-controlled policies. Validation tests run offline; the
 * rest run as LOGIN members of the real roles against an actual PostgreSQL
 * server and are skipped without AETHERX_TEST_DATABASE_URL (CI always sets it).
 */
import { createHash } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MAX_ALLOWLIST_ENTRIES, authorizeSigning, createPolicy, getPolicy, listPolicies, revokePolicy, updatePolicyTerms,
  validatePolicyTerms
} from "../src/index.js";
import type { PolicyTerms } from "../src/index.js";
import { ADDRESS, TEST_ADMIN_URL, createTestDatabase, seedValidatedJob } from "./test-database.js";
import type { TestDatabase } from "./test-database.js";

const TERMS: PolicyTerms = {
  mint: ADDRESS[0],
  allowedProviderIds: ["provider-a", "provider-b"],
  allowedServiceIds: ["product-content"],
  perJobCap: "2500000",
  totalBudget: "10000000",
  feeAllowanceLamports: "50000000",
  validFrom: "2026-01-01T00:00:00.000Z",
  validUntil: "2099-01-01T00:00:00.000Z"
};
const ids = (n: number) => Array.from({ length: n }, (_, i) => `provider-${i}`);

describe("S2-04 policy terms validation", () => {
  it("accepts exactly the term fields and returns canonical values", () => {
    expect(validatePolicyTerms(TERMS)).toEqual({ ok: true, terms: TERMS });
    const providers = ids(MAX_ALLOWLIST_ENTRIES);
    const result = validatePolicyTerms({ ...TERMS, validFrom: "2026-01-01T00:00:00Z", feeAllowanceLamports: "0",
      allowedProviderIds: providers, totalBudget: "18446744073709551615" });
    expect(result).toMatchObject({ ok: true, terms: { validFrom: "2026-01-01T00:00:00.000Z", feeAllowanceLamports: "0" } });
    // The result does not share the caller's arrays.
    if (!result.ok) throw new Error("invalid");
    expect(result.terms.allowedProviderIds).toEqual(providers);
    expect(result.terms.allowedProviderIds).not.toBe(providers);
  });

  const invalid: [string, unknown][] = [
    ["not an object", "terms"],
    ["null", null],
    ["an array", [TERMS]],
    ["a class instance", Object.assign(new (class Form {})(), TERMS)],
    ["an extra key (a model-proposed field)", { ...TERMS, approvedBy: "model" }],
    ["an extra symbol key", { ...TERMS, [Symbol("x")]: 1 }],
    ["a missing key", Object.fromEntries(Object.entries(TERMS).filter(([key]) => key !== "validUntil"))],
    ["an undefined value", { ...TERMS, validUntil: undefined }],
    ["an inherited key", Object.assign(Object.create({ mint: ADDRESS[0] }) as object, { ...TERMS, mint: undefined })],
    ["a numeric amount", { ...TERMS, totalBudget: 10000000 }],
    ["a fractional amount", { ...TERMS, perJobCap: "2500000.5" }],
    ["a float-formatted amount", { ...TERMS, totalBudget: "1e7" }],
    ["a negative amount", { ...TERMS, feeAllowanceLamports: "-1" }],
    ["a leading zero", { ...TERMS, totalBudget: "010000000" }],
    ["an amount above u64", { ...TERMS, totalBudget: "18446744073709551616" }],
    ["a bigint amount", { ...TERMS, totalBudget: 10000000n }],
    ["a zero per-job cap", { ...TERMS, perJobCap: "0" }],
    ["a per-job cap above the budget", { ...TERMS, perJobCap: "10000001" }],
    ["a mint outside base58", { ...TERMS, mint: "0".repeat(32) }],
    ["a mint of the wrong byte length", { ...TERMS, mint: "z".repeat(44) }],
    ["a numeric mint", { ...TERMS, mint: 1 }],
    ["an empty allowlist", { ...TERMS, allowedServiceIds: [] }],
    ["an oversized allowlist", { ...TERMS, allowedProviderIds: ids(MAX_ALLOWLIST_ENTRIES + 1) }],
    ["a duplicate allowlist entry", { ...TERMS, allowedProviderIds: ["provider-a", "provider-a"] }],
    ["a malformed allowlist entry", { ...TERMS, allowedServiceIds: ["bad id"] }],
    ["a non-string allowlist entry", { ...TERMS, allowedServiceIds: [7] }],
    ["an allowlist string", { ...TERMS, allowedServiceIds: "product-content" }],
    ["a time with an offset", { ...TERMS, validFrom: "2026-01-01T04:00:00+04:00" }],
    ["a time with a zero offset", { ...TERMS, validFrom: "2026-01-01T00:00:00+00:00" }],
    ["a time without a zone", { ...TERMS, validFrom: "2026-01-01T00:00:00" }],
    ["a date without a time", { ...TERMS, validFrom: "2026-01-01" }],
    ["an impossible date", { ...TERMS, validFrom: "2026-02-30T00:00:00Z" }],
    ["a Date object", { ...TERMS, validFrom: new Date() }],
    ["an end not after the start", { ...TERMS, validUntil: TERMS.validFrom }]
  ];
  it.each(invalid)("rejects %s", (_name, input) => {
    const result = validatePolicyTerms(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.length).toBeGreaterThan(0);
  });

  it("names the offending fields", () => {
    expect(validatePolicyTerms({ ...TERMS, grant: "all", spendAll: true })).toEqual({ ok: false, issues: ["unknown fields: grant, spendAll"] });
    expect(validatePolicyTerms(Object.fromEntries(Object.entries(TERMS).filter(([key]) => key !== "validUntil"))))
      .toEqual({ ok: false, issues: ["validUntil is required"] });
    expect(validatePolicyTerms({ ...TERMS, perJobCap: 5, mint: "x" })).toEqual({ ok: false, issues: [
      "mint must be a Solana address", "perJobCap must be a canonical base-unit decimal string within u64"] });
  });
});

let db: TestDatabase;
let api: pg.Pool;
let worker: pg.Pool;
let policies = 0;

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  return "none";
}

/** Creates a fresh policy for `user-1` through the API role. */
async function created(terms: PolicyTerms = TERMS): Promise<string> {
  policies += 1;
  const policyId = `policy-p${policies}`;
  expect(await createPolicy(api, { ownerId: "user-1", policyId, terms })).toEqual({ status: "created", revision: 1 });
  return policyId;
}

async function row(policyId: string) {
  const { rows } = await db.owner.query<{ revision: number; total_budget: string; reserved_amount: string }>(
    "SELECT revision, total_budget::text, reserved_amount::text FROM aetherx.policies WHERE id = $1", [policyId]);
  return rows[0];
}

describe.skipIf(!TEST_ADMIN_URL)("S2-04 durable policies and revisions (actual database)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    api = db.pool("api");
    worker = db.pool("worker");
    await db.owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ('user-1', 'Demo'), ('user-2', 'Other')");
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("creates a policy at revision 1 and reads it back for its owner with base-unit strings", async () => {
    const policyId = await created();
    const record = await getPolicy(api, "user-1", policyId);
    expect(record).toMatchObject({ policyId, ownerId: "user-1", revision: 1, terms: TERMS, reservedAmount: "0", spentAmount: "0",
      feeSpentLamports: "0", revokedAt: null });
    expect(typeof record?.updatedAt).toBe("string");
    expect((await listPolicies(api, "user-1")).map((p) => p.policyId)).toContain(policyId);
  });

  it("refuses duplicate ids, unknown owners, and invalid terms, writing nothing", async () => {
    const policyId = await created();
    expect(await createPolicy(api, { ownerId: "user-1", policyId, terms: TERMS })).toEqual({ status: "refused", reason: "already-exists" });
    expect(await createPolicy(api, { ownerId: "user-2", policyId, terms: TERMS })).toEqual({ status: "refused", reason: "already-exists" });
    expect(await createPolicy(api, { ownerId: "user-none", policyId: "policy-orphan", terms: TERMS }))
      .toEqual({ status: "refused", reason: "owner-not-found" });
    const invalid = await createPolicy(api, { ownerId: "user-1", policyId: "policy-bad", terms: { ...TERMS, totalBudget: 5 } });
    expect(invalid.status).toBe("invalid");
    const { rows } = await db.owner.query("SELECT id FROM aetherx.policies WHERE id IN ('policy-orphan', 'policy-bad')");
    expect(rows).toHaveLength(0);
    expect((await getPolicy(api, "user-2", policyId))).toBeNull();
    await expect(createPolicy(api, { ownerId: "user-1", policyId: "bad id", terms: TERMS })).rejects.toThrow(TypeError);
    await expect(getPolicy(api, "user'1", policyId)).rejects.toThrow(TypeError);
    await expect(listPolicies(api, "")).rejects.toThrow(TypeError);
  });

  it("scopes reads and updates to the owner", async () => {
    const policyId = await created();
    expect(await getPolicy(api, "user-2", policyId)).toBeNull();
    expect((await listPolicies(api, "user-2")).map((p) => p.policyId)).not.toContain(policyId);
    expect(await updatePolicyTerms(api, { ownerId: "user-2", policyId, expectedRevision: 1, terms: { ...TERMS, perJobCap: "1", totalBudget: "1" } }))
      .toEqual({ status: "refused", reason: "not-found" });
    expect(await updatePolicyTerms(api, { ownerId: "user-1", policyId: "policy-none", expectedRevision: 1, terms: TERMS }))
      .toEqual({ status: "refused", reason: "not-found" });
    expect(await row(policyId)).toMatchObject({ revision: 1, total_budget: "10000000" });
  });

  const changes: [keyof PolicyTerms, PolicyTerms[keyof PolicyTerms]][] = [
    ["mint", ADDRESS[3]],
    ["allowedProviderIds", ["provider-a"]],
    ["allowedServiceIds", ["product-content", "translation"]],
    ["perJobCap", "2500001"],
    ["totalBudget", "10000001"],
    ["feeAllowanceLamports", "50000001"],
    ["validFrom", "2026-01-01T00:00:00.001Z"],
    ["validUntil", "2098-12-31T00:00:00.000Z"]
  ];
  it.each(changes)("raises the revision by exactly one when %s changes", async (key, value) => {
    const policyId = await created();
    const terms = { ...TERMS, [key]: value };
    expect(await updatePolicyTerms(api, { ownerId: "user-1", policyId, expectedRevision: 1, terms }))
      .toEqual({ status: "updated", revision: 2, changed: true });
    expect(await getPolicy(api, "user-1", policyId)).toMatchObject({ revision: 2, terms });
  });

  it("keeps the revision when the terms are unchanged, and counts each later change", async () => {
    const policyId = await created();
    expect(await updatePolicyTerms(api, { ownerId: "user-1", policyId, expectedRevision: 1, terms: TERMS }))
      .toEqual({ status: "updated", revision: 1, changed: false });
    expect(await updatePolicyTerms(api, { ownerId: "user-1", policyId, expectedRevision: 1, terms: { ...TERMS, totalBudget: "9" } }))
      .toMatchObject({ status: "invalid" });
    const second = { ...TERMS, perJobCap: "1", totalBudget: "1" };
    expect(await updatePolicyTerms(api, { ownerId: "user-1", policyId, expectedRevision: 1, terms: second })).toMatchObject({ revision: 2 });
    expect(await updatePolicyTerms(api, { ownerId: "user-1", policyId, expectedRevision: 2, terms: TERMS })).toMatchObject({ revision: 3 });
    await expect(updatePolicyTerms(api, { ownerId: "user-1", policyId, expectedRevision: 0, terms: TERMS })).rejects.toThrow(RangeError);
    await expect(updatePolicyTerms(api, { ownerId: "user-1", policyId, expectedRevision: 1.5, terms: TERMS })).rejects.toThrow(RangeError);
    await expect(updatePolicyTerms(api, { ownerId: "user-1", policyId, expectedRevision: 2 ** 31, terms: TERMS })).rejects.toThrow(RangeError);
  });

  it("refuses a stale revision, and exactly one of concurrent updates from the same revision wins", async () => {
    const policyId = await created();
    await updatePolicyTerms(api, { ownerId: "user-1", policyId, expectedRevision: 1, terms: { ...TERMS, totalBudget: "20000000" } });
    expect(await updatePolicyTerms(api, { ownerId: "user-1", policyId, expectedRevision: 1, terms: { ...TERMS, totalBudget: "30000000" } }))
      .toEqual({ status: "refused", reason: "revision-conflict" });
    expect(await row(policyId)).toMatchObject({ revision: 2, total_budget: "20000000" });

    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => updatePolicyTerms(api, {
      ownerId: "user-1", policyId, expectedRevision: 2, terms: { ...TERMS, totalBudget: String(40000000 + i) } })));
    expect(results.filter((r) => r.status === "updated")).toEqual([{ status: "updated", revision: 3, changed: true }]);
    expect(results.filter((r) => r.status === "refused" && r.reason === "revision-conflict")).toHaveLength(5);
    expect((await row(policyId))?.revision).toBe(3);
  });

  it("refuses to lower the budget below spent + reserved, or the fee allowance below the fees spent", async () => {
    const policyId = await created();
    await db.owner.query("UPDATE aetherx.policies SET reserved_amount = 3000000, spent_amount = 2000000, fee_spent_lamports = 5000 WHERE id = $1",
      [policyId]);
    const update = (terms: PolicyTerms, expectedRevision = 1) => updatePolicyTerms(api, { ownerId: "user-1", policyId, expectedRevision, terms });
    expect(await update({ ...TERMS, perJobCap: "1", totalBudget: "4999999" })).toEqual({ status: "refused", reason: "below-commitments" });
    expect(await update({ ...TERMS, feeAllowanceLamports: "4999" })).toEqual({ status: "refused", reason: "below-commitments" });
    expect(await row(policyId)).toMatchObject({ revision: 1, total_budget: "10000000" });
    expect(await update({ ...TERMS, perJobCap: "1", totalBudget: "5000000", feeAllowanceLamports: "5000" }))
      .toEqual({ status: "updated", revision: 2, changed: true });
  });

  it("refuses term changes on a revoked policy, for the API and in the database for every role", async () => {
    const policyId = await created();
    const revocation = await revokePolicy(api, "user-1", policyId);
    // Revocation is not a change of terms.
    expect(await getPolicy(api, "user-1", policyId)).toMatchObject({ revision: 1, revokedAt: revocation?.revokedAt.toISOString() });
    expect(await updatePolicyTerms(api, { ownerId: "user-1", policyId, expectedRevision: 1, terms: { ...TERMS, totalBudget: "20000000" } }))
      .toEqual({ status: "refused", reason: "revoked" });
    expect(await code(api.query("UPDATE aetherx.policies SET total_budget = 20000000 WHERE id = $1", [policyId]))).toBe("23514");
    expect(await code(db.owner.query("UPDATE aetherx.policies SET valid_until = valid_until + interval '1 day' WHERE id = $1", [policyId])))
      .toBe("23514");
    // Revoking and changing terms in one statement is refused too.
    const other = await created();
    expect(await code(db.owner.query("UPDATE aetherx.policies SET revoked_at = now(), total_budget = 20000000 WHERE id = $1", [other])))
      .toBe("23514");
    // Counters still move after revocation (S2-11 releases, S3-10 settles authorized payments).
    await db.owner.query("UPDATE aetherx.policies SET reserved_amount = 1 WHERE id = $1", [policyId]);
    expect(await row(policyId)).toMatchObject({ revision: 1, reserved_amount: "1" });
  });

  it("never lets counter changes raise the revision, and keeps the payment worker off terms and counters", async () => {
    const policyId = await created();
    // Counters move only through the reservation, release, and settlement paths (S3-10 triggers), never by the worker directly.
    await db.owner.query("UPDATE aetherx.policies SET reserved_amount = 2500000, updated_at = now() WHERE id = $1", [policyId]);
    await db.owner.query("UPDATE aetherx.policies SET reserved_amount = 0, spent_amount = 2500000, fee_spent_lamports = 5000 WHERE id = $1",
      [policyId]);
    expect(await getPolicy(api, "user-1", policyId)).toMatchObject({ revision: 1, reservedAmount: "0", spentAmount: "2500000",
      feeSpentLamports: "5000" });
    for (const set of ["reserved_amount = 0", "spent_amount = 0", "fee_spent_lamports = 0", "total_budget = 1", "per_job_cap = 1", "mint = mint", "allowed_provider_ids = '{provider-z}'",
      "valid_until = now()", "revision = 2", "revoked_at = now()", "owner_id = 'user-2'"]) {
      expect(await code(worker.query(`UPDATE aetherx.policies SET ${set} WHERE id = $1`, [policyId])), set).toBe("42501");
    }
    expect(await code(worker.query(`INSERT INTO aetherx.policies (id, owner_id, mint, allowed_provider_ids, allowed_service_ids,
        per_job_cap, total_budget, fee_allowance_lamports, valid_from, valid_until)
      VALUES ('policy-w', 'user-1', $1, '{provider-a}', '{s}', 1, 1, 0, now(), now() + interval '1 day')`, [ADDRESS[0]]))).toBe("42501");
  });

  it("gives providers no access to policies", async () => {
    const provider = db.pool("provider");
    const policyId = await created();
    expect(await code(getPolicy(provider, "user-1", policyId))).toBe("42501");
    expect(await code(provider.query("UPDATE aetherx.policies SET reserved_amount = 0 WHERE id = $1", [policyId]))).toBe("42501");
    expect(await code(createPolicy(provider, { ownerId: "user-1", policyId: "policy-prov", terms: TERMS }))).toBe("42501");
  });

  it("enforces the revision rules in the database for every role, the schema owner included", async () => {
    const policyId = await created();
    // A term change takes OLD + 1 whatever revision the statement wrote.
    await db.owner.query("UPDATE aetherx.policies SET total_budget = 20000000, revision = 99 WHERE id = $1", [policyId]);
    expect((await row(policyId))?.revision).toBe(2);
    await api.query("UPDATE aetherx.policies SET per_job_cap = 1 WHERE id = $1", [policyId]);
    expect((await row(policyId))?.revision).toBe(3);
    // Without a term change the revision cannot move, even for the owner.
    expect(await code(db.owner.query("UPDATE aetherx.policies SET revision = 4 WHERE id = $1", [policyId]))).toBe("23514");
    expect(await code(db.owner.query("UPDATE aetherx.policies SET revision = revision WHERE id = $1", [policyId]))).toBe("none");
    expect(await code(db.owner.query("UPDATE aetherx.policies SET owner_id = 'user-2' WHERE id = $1", [policyId]))).toBe("23514");
    expect(await code(db.owner.query("UPDATE aetherx.policies SET id = 'policy-renamed' WHERE id = $1", [policyId]))).toBe("23514");
    // Since S2-08 the API may write only terms and revocation, never the revision, owner, id, or counters.
    for (const set of ["revision = 4", "revision = revision", "owner_id = 'user-2'", "id = 'policy-renamed'", "reserved_amount = 0", "spent_amount = 0"]) {
      expect(await code(api.query(`UPDATE aetherx.policies SET ${set} WHERE id = $1`, [policyId])), set).toBe("42501");
    }
    expect((await row(policyId))?.revision).toBe(3);
    // A new policy starts at revision 1 whatever the insert wrote.
    await db.owner.query(`INSERT INTO aetherx.policies (id, owner_id, revision, mint, allowed_provider_ids, allowed_service_ids,
        per_job_cap, total_budget, fee_allowance_lamports, valid_from, valid_until)
      VALUES ('policy-r5', 'user-1', 5, $1, '{provider-a}', '{s}', 1, 1, 0, now(), now() + interval '1 day')`, [ADDRESS[0]]);
    expect((await row("policy-r5"))?.revision).toBe(1);
  });

  it("bounds the allowlists in the database for every role", async () => {
    const policyId = await created();
    const bad = ["'{}'", `'{${ids(MAX_ALLOWLIST_ENTRIES + 1).join(",")}}'`, "'{provider-a,provider-a}'", "'{\"bad id\"}'",
      "ARRAY['provider-a', NULL]", "'{{provider-a},{provider-b}}'"];
    for (const value of bad) {
      for (const column of ["allowed_provider_ids", "allowed_service_ids"]) {
        expect(await code(db.owner.query(`UPDATE aetherx.policies SET ${column} = ${value} WHERE id = $1`, [policyId])), value).toBe("23514");
        expect(await code(api.query(`UPDATE aetherx.policies SET ${column} = ${value} WHERE id = $1`, [policyId])), value).toBe("23514");
      }
    }
    await db.owner.query(`UPDATE aetherx.policies SET allowed_provider_ids = '{${ids(MAX_ALLOWLIST_ENTRIES).join(",")}}' WHERE id = $1`, [policyId]);
    expect(await code(db.owner.query(`INSERT INTO aetherx.policies (id, owner_id, mint, allowed_provider_ids, allowed_service_ids,
        per_job_cap, total_budget, fee_allowance_lamports, valid_from, valid_until)
      VALUES ('policy-empty', 'user-1', $1, '{}', '{s}', 1, 1, 0, now(), now() + interval '1 day')`, [ADDRESS[0]]))).toBe("23514");
  });

  it("makes the S2-09 signing authorization refuse a job accepted under changed terms, but not after counter updates", async () => {
    async function validated(jobId: string): Promise<string> {
      const payment = { network: "devnet", mint: ADDRESS[0], recipientOwner: ADDRESS[1], recipientTokenAccount: ADDRESS[2],
        amount: "2500000", paymentExpiry: new Date(Date.now() + 86_400_000).toISOString() };
      const bytes = Buffer.from(JSON.stringify({ jobId, buyerId: "buyer-1", providerId: "provider-a", serviceId: "product-content", payment }));
      await seedValidatedJob(db.owner, { jobId, agreementBytes: bytes, agreementHash: createHash("sha256").update(bytes).digest("hex"),
        amount: "2500000", mint: ADDRESS[0], recipientOwner: ADDRESS[1], recipientTokenAccount: ADDRESS[2] });
      return `policy-${jobId}`;
    }
    const changedPolicy = await validated("job-p1");
    const current = await getPolicy(api, "user-1", changedPolicy);
    if (!current) throw new Error("seeded policy missing");
    // Even a change in the user's favour (a larger budget) invalidates jobs accepted under the old terms.
    expect(await updatePolicyTerms(api, { ownerId: "user-1", policyId: changedPolicy, expectedRevision: 1,
      terms: { ...current.terms, totalBudget: "5000000" } })).toEqual({ status: "updated", revision: 2, changed: true });
    expect(await authorizeSigning(api, "user-1", "job-p1")).toEqual({ status: "refused", reason: "policy-changed" });

    const countersPolicy = await validated("job-p2");
    await db.owner.query("UPDATE aetherx.policies SET spent_amount = 0, fee_spent_lamports = 1 WHERE id = $1", [countersPolicy]);
    expect((await authorizeSigning(api, "user-1", "job-p2")).status).toBe("authorized");
  });
});
