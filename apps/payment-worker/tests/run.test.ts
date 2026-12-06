/**
 * S7-01: the payment worker's run loop against an actual PostgreSQL database
 * and the fake Devnet chain. It claims `settle_payment` work, settles the
 * job's intent once, resumes an unresolved attempt after a restart without
 * signing again, and stops (money held) on failure or a missing intent.
 * Skipped without AETHERX_TEST_DATABASE_URL.
 */
import { enqueueWork } from "@aetherx/db";
import { createAgreementNonce, hashAgreement } from "@aetherx/protocol";
import type { Agreement } from "@aetherx/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_ADMIN_URL, seedSettlement } from "../../../packages/db/tests/test-database.js";
import { createSettlementSigner } from "../src/index.js";
import { SETTLE_WORK_KIND, drainSettlements, processNextSettlement } from "../src/run.js";
import type { WorkLoopDependencies } from "../src/run.js";
import { createFakeChain } from "./chain.js";
import type { FakeChain } from "./chain.js";
import { MINT, NOW, RECIPIENT_ACCOUNT, RECIPIENT_OWNER, agreementFor, lifetime, signerPolicy, snapshotFor } from "./helpers.js";
import type { SettlementFixture } from "./settlement-fixture.js";
import { createSettlementFixture } from "./settlement-fixture.js";

const AMOUNT = 2_500_000n;
let fx: SettlementFixture;
let jobs = 0;

/** An authorized job with its `settle_payment` work item, as the API leaves it. */
async function authorizedJob(): Promise<{ jobId: string; intentId: string }> {
  jobs += 1;
  const agreement: Agreement = { ...agreementFor(fx.key.address), jobId: `job-run${jobs}`, agreementNonce: createAgreementNonce() };
  const { bytes, hash } = hashAgreement(agreement);
  const intentId = await seedSettlement(fx.db.owner, {
    jobId: agreement.jobId, providerId: agreement.providerId, agreementBytes: bytes, agreementHash: hash,
    amount: agreement.payment.amount, mint: MINT, recipientOwner: RECIPIENT_OWNER, recipientTokenAccount: RECIPIENT_ACCOUNT
  });
  await enqueueWork(fx.db.owner, { kind: SETTLE_WORK_KIND, jobId: agreement.jobId });
  return { jobId: agreement.jobId, intentId };
}

/** Loop dependencies on a fake clock; every sleep runs `onSleep` (the chain moving on). */
function deps(chain: FakeChain, onSleep: () => void = () => undefined, workerId = "worker-run") {
  let clock = 0;
  const logs: Record<string, unknown>[] = [];
  const d: WorkLoopDependencies = {
    db: fx.pool, signer: createSettlementSigner(fx.key, signerPolicy, () => NOW), rpc: chain.rpc, workerId,
    readLifetime: async () => lifetime, readSnapshot: async () => snapshotFor(fx.key.address),
    leaseMs: 60_000, workLeaseMs: 60_000, roundMs: 20, pollMs: 5, retryAfterMs: 0,
    limits: { maxBroadcasts: 5, minIntervalMs: 0 },
    sleep: async (ms) => {
      clock += ms;
      onSleep();
    },
    now: () => clock,
    log: (entry) => logs.push(entry)
  };
  return { d, logs };
}

async function state(jobId: string) {
  const { rows } = await fx.db.owner.query<Record<string, string>>(
    `SELECT j.state AS job, i.state AS intent, r.state AS reservation, w.state AS work,
            (SELECT count(*)::text FROM aetherx.payment_attempts a WHERE a.intent_id = i.id) AS attempts
       FROM aetherx.jobs j JOIN aetherx.payment_intents i ON i.job_id = j.id
       JOIN aetherx.budget_reservations r ON r.job_id = j.id JOIN aetherx.work_items w ON w.job_id = j.id
      WHERE j.id = $1`, [jobId]);
  return rows[0];
}

describe.skipIf(!TEST_ADMIN_URL)("S7-01 payment worker run loop (actual database, fake chain)", () => {
  beforeAll(async () => {
    fx = await createSettlementFixture("run");
  });
  afterAll(async () => {
    await fx?.close();
  });

  it("claims settle_payment work and pays the job exactly once", async () => {
    const chain = createFakeChain(AMOUNT);
    const { jobId } = await authorizedJob();
    const { d, logs } = deps(chain, () => chain.advance("finalized"));
    expect(await processNextSettlement(d)).toBe(true);
    expect(logs.at(-1)).toMatchObject({ event: "settlement", jobId, status: "paid" });
    expect(await state(jobId)).toMatchObject({ job: "PAYMENT_FINALIZED", intent: "FINALIZED", reservation: "SPENT", work: "DONE", attempts: "1" });
    expect(chain.successes()).toHaveLength(1);
    expect(chain.balances().destination).toBe(AMOUNT);
    // Nothing is due any more.
    expect(await processNextSettlement(d)).toBe(false);
  });

  it("gives unresolved work back and resumes the same attempt after a restart, never signing again", async () => {
    const chain = createFakeChain(AMOUNT);
    const { jobId } = await authorizedJob();
    // First worker: the transfer lands but never reaches finalized within the round.
    const first = deps(chain, () => undefined, "worker-one");
    expect(await processNextSettlement(first.d)).toBe(true);
    expect(first.logs.at(-1)).toMatchObject({ status: "retry", reason: "not-finalized-yet" });
    expect(await state(jobId)).toMatchObject({ reservation: "RESERVED", work: "PENDING", attempts: "1" });

    // A restarted worker takes over: the same bytes, one transfer, paid once.
    const second = deps(chain, () => chain.advance("finalized"), "worker-two");
    expect(await processNextSettlement(second.d)).toBe(true);
    expect(second.logs.at(-1)).toMatchObject({ status: "paid" });
    expect(await state(jobId)).toMatchObject({ job: "PAYMENT_FINALIZED", reservation: "SPENT", work: "DONE", attempts: "1" });
    expect(chain.sent()).toHaveLength(1);
    expect(chain.successes()).toHaveLength(1);
  });

  it("stops on a finalized failure with the money held and nothing signed again", async () => {
    const chain = createFakeChain(AMOUNT);
    chain.executeWith = { InstructionError: [0, { Custom: 1 }] };
    const { jobId } = await authorizedJob();
    const { d, logs } = deps(chain, () => chain.advance("finalized"));
    expect(await processNextSettlement(d)).toBe(true);
    expect(logs.at(-1)).toMatchObject({ status: "halted", reason: "finalized-failure" });
    expect(await state(jobId)).toMatchObject({ reservation: "RESERVED", work: "FAILED", attempts: "1" });
    expect(chain.successes()).toEqual([]);
  });

  it("drains every due item in one polling tick", async () => {
    const chain = createFakeChain(AMOUNT);
    const a = await authorizedJob();
    const b = await authorizedJob();
    const { d, logs } = deps(chain, () => chain.advance("finalized"));
    await drainSettlements(d, new AbortController().signal);
    expect(logs.filter((l) => l["status"] === "paid").map((l) => l["jobId"]).sort()).toEqual([a.jobId, b.jobId].sort());
    expect(chain.successes()).toHaveLength(2);
  });

  it("stops work that names no authorized job, sending nothing", async () => {
    const chain = createFakeChain(AMOUNT);
    const workId = await enqueueWork(fx.db.owner, { kind: SETTLE_WORK_KIND });
    const { d, logs } = deps(chain);
    expect(await processNextSettlement(d)).toBe(true);
    expect(logs.at(-1)).toMatchObject({ status: "halted", reason: "no-payment-intent" });
    expect(chain.sent()).toEqual([]);
    const { rows } = await fx.db.owner.query<{ state: string }>("SELECT state FROM aetherx.work_items WHERE id = $1", [workId]);
    expect(rows[0]?.state).toBe("FAILED");
  });
});
