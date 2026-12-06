/**
 * S3-09 / S3-10 from the worker: verify the landed transaction of a really
 * signed and persisted attempt, then settle it in an actual PostgreSQL
 * database. A fake Devnet chain answers the RPC; no network. Skipped without
 * AETHERX_TEST_DATABASE_URL.
 */
import { listReceipts } from "@aetherx/db";
import { SettlementCheckError } from "@aetherx/solana";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_ADMIN_URL } from "../../../packages/db/tests/test-database.js";
import { reconcileSettlementAttempt, recordNetworkFees, verifySettlementReceipt } from "../src/index.js";
import { createFakeChain } from "./chain.js";
import type { FakeChain } from "./chain.js";
import type { PersistedAttempt, SettlementFixture } from "./settlement-fixture.js";
import { createSettlementFixture } from "./settlement-fixture.js";

const AMOUNT = 2_500_000n;
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
let fx: SettlementFixture;

async function money(intentId: string) {
  const { rows } = await fx.db.owner.query<{ reserved: string; spent: string; fee_spent: string; fee: string | null }>(
    `SELECT p.reserved_amount::text AS reserved, p.spent_amount::text AS spent, p.fee_spent_lamports::text AS fee_spent,
            (SELECT max(fee_lamports)::text FROM aetherx.payment_attempts WHERE intent_id = i.id) AS fee
       FROM aetherx.payment_intents i JOIN aetherx.budget_reservations r ON r.job_id = i.job_id
       JOIN aetherx.policies p ON p.id = r.policy_id WHERE i.id = $1`, [intentId]);
  return rows[0];
}

const HELD = { reserved: AMOUNT.toString(), spent: "0", fee_spent: "0", fee: null };

/** Persists an attempt and lands its bytes on the fake chain at `commitment`, then reconciles. */
async function landedAttempt(commitment: "confirmed" | "finalized", err: unknown = null): Promise<{ p: PersistedAttempt; chain: FakeChain }> {
  const p = await fx.persisted();
  const chain = createFakeChain(AMOUNT);
  chain.executeWith = err;
  chain.land(p.wire, commitment);
  await reconcileSettlementAttempt({ db: fx.pool, primary: chain.rpc }, p.lease);
  return { p, chain };
}

describe.skipIf(!TEST_ADMIN_URL)("S3-09/S3-10 verify the receipt and settle (actual database, fake chain)", () => {
  beforeAll(async () => {
    fx = await createSettlementFixture("v");
  });
  afterAll(async () => {
    await fx?.close();
  });

  it("verifies the finalized transfer, spends the reservation once, and records the fee", async () => {
    const { p, chain } = await landedAttempt("finalized");
    const outcome = await verifySettlementReceipt({ db: fx.pool, rpc: chain.rpc }, p.lease);
    expect(outcome).toEqual({
      status: "recorded", attemptId: p.attemptId, signature: p.signature,
      recording: { status: "recorded", commitment: "finalized", newReceipt: true, jobState: "PAYMENT_FINALIZED", spent: true, fee: "recorded" }
    });
    expect(await fx.states(p.attemptId)).toMatchObject({ attempt: "FINALIZED", intent: "FINALIZED", job: "PAYMENT_FINALIZED", reservation: "SPENT" });
    expect(await money(p.intentId)).toEqual({ reserved: "0", spent: AMOUNT.toString(), fee_spent: "5000", fee: "5000" });
    const { rows } = await fx.db.owner.query<{ job_id: string }>("SELECT job_id FROM aetherx.payment_intents WHERE id = $1", [p.intentId]);
    expect(await listReceipts(fx.db.pool("api"), "user-1", rows[0]?.job_id ?? "")).toMatchObject([
      { attemptNumber: 1, commitment: "finalized", signature: p.signature, amount: AMOUNT.toString(), feeLamports: "5000" }
    ]);
    // Settled: the lease ended, so nothing can be applied again.
    expect(await verifySettlementReceipt({ db: fx.pool, rpc: chain.rpc }, p.lease)).toEqual({ status: "not-current" });
    expect(chain.sent()).toEqual([]);
  });

  it("records a confirmed receipt first, and spends only once the attempt is finalized", async () => {
    const { p, chain } = await landedAttempt("confirmed");
    const deps = { db: fx.pool, rpc: chain.rpc };
    expect(await verifySettlementReceipt(deps, p.lease)).toMatchObject({ status: "recorded", recording: { commitment: "confirmed", jobState: "PAYMENT_CONFIRMED", spent: false } });
    expect(await money(p.intentId)).toEqual(HELD);
    // The node now has it finalized, but reconciliation has not recorded that: stay confirmed.
    chain.advance("finalized");
    expect(await verifySettlementReceipt(deps, p.lease)).toMatchObject({ status: "recorded", recording: { commitment: "confirmed", newReceipt: false, spent: false } });
    expect(await money(p.intentId)).toEqual(HELD);
    await reconcileSettlementAttempt({ db: fx.pool, primary: chain.rpc }, p.lease);
    expect(await verifySettlementReceipt(deps, p.lease)).toMatchObject({ status: "recorded", recording: { commitment: "finalized", jobState: "PAYMENT_FINALIZED", spent: true } });
    expect(await money(p.intentId)).toMatchObject({ reserved: "0", spent: AMOUNT.toString(), fee_spent: "5000" });
  });

  it("records nothing for a transaction the node does not have, or that is not the agreed transfer", async () => {
    const { p, chain } = await landedAttempt("finalized");
    const empty = createFakeChain(AMOUNT);
    expect(await verifySettlementReceipt({ db: fx.pool, rpc: empty.rpc }, p.lease)).toEqual({ status: "not-found", attemptId: p.attemptId, signature: p.signature });
    // A node that reports a different balance change: not provably the agreed transfer.
    const lying = createFakeChain(AMOUNT - 1n);
    lying.land(p.wire, "finalized");
    const mismatch = await verifySettlementReceipt({ db: fx.pool, rpc: lying.rpc }, p.lease);
    expect(mismatch).toMatchObject({ status: "mismatch", attemptId: p.attemptId });
    expect(mismatch.status === "mismatch" && mismatch.failures.join("\n")).toMatch(/source balance changed by -2499999, expected -2500000/);
    // A node that says the transaction failed, although reconciliation saw it succeed.
    const failing = createFakeChain(AMOUNT);
    failing.executeWith = { InstructionError: [0, { Custom: 1 }] };
    failing.land(p.wire, "finalized");
    const failed = await verifySettlementReceipt({ db: fx.pool, rpc: failing.rpc }, p.lease);
    expect(failed.status === "mismatch" && failed.failures).toEqual([expect.stringMatching(/^reconciliation saw success, but the transaction failed/) as string]);
    expect(await fx.states(p.attemptId)).toMatchObject({ attempt: "FINALIZED", intent: "AUTHORIZED", job: "PAYMENT_PENDING", reservation: "RESERVED" });
    expect(await money(p.intentId)).toEqual(HELD);
    // The honest node still settles it afterwards.
    expect(await verifySettlementReceipt({ db: fx.pool, rpc: chain.rpc }, p.lease)).toMatchObject({ status: "recorded", recording: { spent: true } });
  });

  it("never reads a receipt from a node that is not Devnet", async () => {
    const { p, chain } = await landedAttempt("finalized");
    chain.genesis = MAINNET_GENESIS;
    await expect(verifySettlementReceipt({ db: fx.pool, rpc: chain.rpc }, p.lease)).rejects.toThrow(SettlementCheckError);
    expect(chain.rpc.mock.calls.filter(([m]) => m === "getTransaction")).toHaveLength(0);
    expect(await money(p.intentId)).toEqual(HELD);
  });

  it("does nothing without a succeeded attempt or the current lease", async () => {
    const pending = await fx.persisted();
    const chain = createFakeChain(AMOUNT);
    expect(await verifySettlementReceipt({ db: fx.pool, rpc: chain.rpc }, pending.lease)).toEqual({ status: "not-current" });
    expect(chain.rpc).not.toHaveBeenCalled();

    const { p, chain: landed } = await landedAttempt("finalized");
    await fx.db.owner.query("UPDATE aetherx.payment_intents SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [p.intentId]);
    expect(await verifySettlementReceipt({ db: fx.pool, rpc: landed.rpc }, p.lease)).toEqual({ status: "not-current" });
    expect(landed.rpc.mock.calls.filter(([m]) => m === "getTransaction")).toHaveLength(0);

    // The lease is lost while the receipt is being read: nothing is recorded.
    const { p: other, chain: racing } = await landedAttempt("finalized");
    const rpc = racing.rpc.getMockImplementation();
    racing.rpc.mockImplementation(async (method, params) => {
      if (method === "getTransaction") {
        await fx.db.owner.query("UPDATE aetherx.payment_intents SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [other.intentId]);
      }
      return rpc?.(method, params);
    });
    expect(await verifySettlementReceipt({ db: fx.pool, rpc: racing.rpc }, other.lease)).toEqual({ status: "not-current" });
    expect(await money(other.intentId)).toEqual(HELD);
  });

  it("records the fee of a finalized failure once, and only for the attempt's own bytes", async () => {
    const { p, chain } = await landedAttempt("finalized", { InstructionError: [0, { Custom: 1 }] });
    expect(await fx.states(p.attemptId)).toMatchObject({ attempt: "FAILED", reservation: "RESERVED" });
    // A node that claims it succeeded is a mismatch, not a fee.
    const succeeded = createFakeChain(AMOUNT);
    succeeded.land(p.wire, "finalized");
    expect((await recordNetworkFees({ db: fx.pool, rpc: succeeded.rpc })).find((o) => o.attemptId === p.attemptId))
      .toEqual({ attemptId: p.attemptId, status: "mismatch", failures: ["the attempt was recorded as failed, but its transfer succeeded"] });
    // Not finalized at this node yet: try later.
    const behind = createFakeChain(AMOUNT);
    behind.executeWith = { InstructionError: [0, { Custom: 1 }] };
    behind.land(p.wire, "confirmed");
    expect((await recordNetworkFees({ db: fx.pool, rpc: behind.rpc })).find((o) => o.attemptId === p.attemptId)).toEqual({ attemptId: p.attemptId, status: "not-found" });
    expect(await money(p.intentId)).toEqual(HELD);

    expect((await recordNetworkFees({ db: fx.pool, rpc: chain.rpc })).find((o) => o.attemptId === p.attemptId)).toEqual({ attemptId: p.attemptId, status: "recorded" });
    expect(await money(p.intentId)).toEqual({ ...HELD, fee_spent: "5000", fee: "5000" });
    expect((await recordNetworkFees({ db: fx.pool, rpc: chain.rpc })).find((o) => o.attemptId === p.attemptId)).toBeUndefined();
  });

  it("leaves a fee beyond the allowance unrecorded until the allowance is raised", async () => {
    const { p, chain } = await landedAttempt("finalized", { InstructionError: [0, { Custom: 1 }] });
    const { rows } = await fx.db.owner.query<{ policy_id: string }>(
      "SELECT r.policy_id FROM aetherx.payment_intents i JOIN aetherx.budget_reservations r ON r.job_id = i.job_id WHERE i.id = $1", [p.intentId]);
    const policy = rows[0]?.policy_id;
    await fx.db.owner.query("UPDATE aetherx.policies SET fee_allowance_lamports = 4999 WHERE id = $1", [policy]);
    expect((await recordNetworkFees({ db: fx.pool, rpc: chain.rpc })).find((o) => o.attemptId === p.attemptId)).toEqual({ attemptId: p.attemptId, status: "allowance-exceeded" });
    expect(await money(p.intentId)).toEqual(HELD);
    await fx.db.owner.query("UPDATE aetherx.policies SET fee_allowance_lamports = 50000000 WHERE id = $1", [policy]);
    expect((await recordNetworkFees({ db: fx.pool, rpc: chain.rpc })).find((o) => o.attemptId === p.attemptId)).toEqual({ attemptId: p.attemptId, status: "recorded" });
  });
});
