/**
 * S3-11: the settlement crash and retry matrix. Each case runs the real
 * worker steps (sign and persist, broadcast, reconcile, expiry, receipt and
 * accounting) against an actual PostgreSQL database and a fake Devnet chain
 * that deduplicates identical signatures and moves token balances. A crash
 * is a step that stops part-way (a throwing signer, a lost answer, a lease
 * that expires mid-step) followed by another worker taking over.
 *
 * After every case: at most one successful transfer landed, the reservation
 * was spent exactly when that transfer was verified at finalized commitment,
 * reserved + spent equals the job amount, and no attempt was signed again
 * without conclusive non-execution and fresh authorization. Skipped without
 * AETHERX_TEST_DATABASE_URL.
 */
import { authorizeNewAttempt, releaseSettlementLease } from "@aetherx/db";
import type { SettlementLease } from "@aetherx/db";
import { createAgreementNonce, hashAgreement } from "@aetherx/protocol";
import type { Agreement } from "@aetherx/protocol";
import type { SettlementLifetime } from "@aetherx/solana";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TEST_ADMIN_URL, seedSettlement } from "../../../packages/db/tests/test-database.js";
import {
  broadcastSettlementAttempt, confirmAttemptExpired, createSettlementSigner, prepareSettlementAttempt, reconcileSettlementAttempt,
  recordNetworkFees, verifySettlementReceipt
} from "../src/index.js";
import type { SettlementOutcome, SettlementSigner } from "../src/index.js";
import { createFakeChain } from "./chain.js";
import type { FakeChain } from "./chain.js";
import { MINT, NOW, RECIPIENT_ACCOUNT, RECIPIENT_OWNER, addr, agreementFor, lifetime, signerPolicy, snapshotFor } from "./helpers.js";
import type { SettlementFixture } from "./settlement-fixture.js";
import { createSettlementFixture } from "./settlement-fixture.js";

const AMOUNT = 2_500_000n;
const FAILURE = { InstructionError: [0, { Custom: 1 }] };
const limits = { maxBroadcasts: 5, minIntervalMs: 0 };
let fx: SettlementFixture;
let api: pg.Pool;
let jobs = 0;

/** An authorized intent with no attempt yet. */
async function intent(): Promise<string> {
  jobs += 1;
  const agreement: Agreement = { ...agreementFor(fx.key.address), jobId: `job-c${jobs}`, agreementNonce: createAgreementNonce() };
  const { bytes, hash } = hashAgreement(agreement);
  return seedSettlement(fx.db.owner, {
    jobId: agreement.jobId, providerId: agreement.providerId, agreementBytes: bytes, agreementHash: hash,
    amount: agreement.payment.amount, mint: MINT, recipientOwner: RECIPIENT_OWNER, recipientTokenAccount: RECIPIENT_ACCOUNT
  });
}

const realSigner = (): SettlementSigner => createSettlementSigner(fx.key, signerPolicy, () => NOW);

function prepare(intentId: string, owner: string, options: { signer?: SettlementSigner; lifetime?: SettlementLifetime } = {}): Promise<SettlementOutcome> {
  return prepareSettlementAttempt({
    db: fx.pool, signer: options.signer ?? realSigner(), workerId: owner, leaseMs: 60_000,
    readLifetime: async () => options.lifetime ?? lifetime, readSnapshot: async () => snapshotFor(fx.key.address)
  }, intentId);
}

/** The lease of an outcome that holds one. */
function leaseOf(outcome: SettlementOutcome): SettlementLease {
  if (outcome.status !== "persisted" && outcome.status !== "existing") throw new Error(`no lease: ${outcome.status}`);
  return outcome.lease;
}

/** The worker holding `intentId`'s lease stops; its lease runs out. */
const crash = (intentId: string) =>
  fx.db.owner.query("UPDATE aetherx.payment_intents SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [intentId]);

const broadcast = (chain: FakeChain, lease: SettlementLease) => broadcastSettlementAttempt({ db: fx.pool, rpc: chain.rpc, limits }, lease);
const reconcile = (chain: FakeChain, lease: SettlementLease) => reconcileSettlementAttempt({ db: fx.pool, primary: chain.rpc }, lease);
const verify = (chain: FakeChain, lease: SettlementLease) => verifySettlementReceipt({ db: fx.pool, rpc: chain.rpc }, lease);

async function snapshot(intentId: string) {
  const { rows } = await fx.db.owner.query<{ intent: string; job: string; reservation: string; reserved: string; spent: string; fee_spent: string }>(
    `SELECT i.state AS intent, j.state AS job, r.state AS reservation, p.reserved_amount::text AS reserved, p.spent_amount::text AS spent,
            p.fee_spent_lamports::text AS fee_spent
       FROM aetherx.payment_intents i JOIN aetherx.jobs j ON j.id = i.job_id
       JOIN aetherx.budget_reservations r ON r.job_id = i.job_id JOIN aetherx.policies p ON p.id = r.policy_id WHERE i.id = $1`, [intentId]);
  const attempts = await fx.db.owner.query<{ n: number; state: string; signature: string }>(
    "SELECT attempt_number AS n, state, signature FROM aetherx.payment_attempts WHERE intent_id = $1 ORDER BY attempt_number", [intentId]);
  const receipts = await fx.db.owner.query<{ commitment: string; signature: string }>(
    `SELECT r.commitment, r.signature FROM aetherx.payment_receipts r JOIN aetherx.payment_attempts a ON a.id = r.attempt_id
      WHERE a.intent_id = $1 ORDER BY r.id`, [intentId]);
  const row = rows[0];
  if (!row) throw new Error(`no intent ${intentId}`);
  return { ...row, attempts: attempts.rows, receipts: receipts.rows };
}

/** The money invariants every case ends with. */
async function invariants(intentId: string, chain: FakeChain): Promise<Awaited<ReturnType<typeof snapshot>>> {
  const s = await snapshot(intentId);
  const successes = chain.successes();
  expect(successes.length, "at most one successful transfer").toBeLessThanOrEqual(1);
  expect(chain.balances().destination).toBe(AMOUNT * BigInt(successes.length));
  expect(BigInt(s.reserved) + BigInt(s.spent), "reserved + spent is the job amount").toBe(AMOUNT);
  expect(new Set(s.attempts.map((a) => a.signature)).size, "no signature is persisted twice").toBe(s.attempts.length);
  expect(s.attempts.filter((a) => a.state !== "FAILED" && a.state !== "EXPIRED").length, "at most one attempt may still execute").toBeLessThanOrEqual(1);
  if (s.reservation === "SPENT") {
    expect(s).toMatchObject({ intent: "FINALIZED", job: "PAYMENT_FINALIZED", reserved: "0", spent: AMOUNT.toString() });
    expect(successes).toHaveLength(1);
    expect(s.receipts.filter((r) => r.commitment === "finalized").map((r) => r.signature)).toEqual(successes);
  } else {
    expect(s).toMatchObject({ reservation: "RESERVED", reserved: AMOUNT.toString(), spent: "0" });
    expect(s.receipts.filter((r) => r.commitment === "finalized")).toEqual([]);
  }
  return s;
}

/** Runs reconciliation and receipt verification to the end on a finalized chain. */
async function settle(chain: FakeChain, lease: SettlementLease): Promise<void> {
  chain.advance("finalized");
  expect(await reconcile(chain, lease)).toMatchObject({ status: "finalized-success", recorded: true });
  expect(await verify(chain, lease)).toMatchObject({ status: "recorded", recording: { commitment: "finalized", spent: true } });
}

describe.skipIf(!TEST_ADMIN_URL)("S3-11 settlement crash and retry matrix (actual database, fake chain)", () => {
  beforeAll(async () => {
    fx = await createSettlementFixture("c");
    api = fx.db.pool("api");
  });
  afterAll(async () => {
    await fx?.close();
  });

  it("concurrent workers: exactly one signs, broadcasts, and settles", async () => {
    const intentId = await intent();
    const chain = createFakeChain(AMOUNT);
    const outcomes = await Promise.all(["worker-a", "worker-b", "worker-c", "worker-d"].map((owner) => prepare(intentId, owner)));
    expect(outcomes.filter((o) => o.status === "persisted")).toHaveLength(1);
    expect(outcomes.filter((o) => o.status === "busy")).toHaveLength(3);
    const winner = outcomes.find((o) => o.status === "persisted");
    if (!winner) throw new Error("no winner");
    const lease = leaseOf(winner);
    expect(await broadcast(chain, lease)).toMatchObject({ status: "sent", recorded: true });
    await settle(chain, lease);
    expect(chain.sent()).toHaveLength(1);
    expect((await invariants(intentId, chain)).reservation).toBe("SPENT");
  });

  it("crash after signing, before persisting: the bytes never existed, so the next worker signs attempt 1", async () => {
    const intentId = await intent();
    const chain = createFakeChain(AMOUNT);
    const real = realSigner();
    const dying: SettlementSigner = {
      address: real.address,
      signSettlement: vi.fn(async (request) => {
        await real.signSettlement(request);
        throw new Error("worker killed after signing");
      })
    };
    // A failure the worker survives gives the lease up at once; the signed bytes are discarded.
    await expect(prepare(intentId, "worker-a", { signer: dying })).rejects.toThrow("worker killed after signing");
    expect((await snapshot(intentId)).attempts).toEqual([]);
    // A worker process that dies after signing keeps the lease until it runs out.
    let signed!: () => void;
    const reached = new Promise<void>((resolve) => { signed = resolve; });
    const hanging: SettlementSigner = {
      address: real.address,
      signSettlement: async (request) => {
        await real.signSettlement(request);
        signed();
        return new Promise(() => undefined);
      }
    };
    void prepare(intentId, "worker-c", { signer: hanging });
    await reached;
    expect(await prepare(intentId, "worker-b")).toEqual({ status: "busy" });
    await crash(intentId);
    const next = await prepare(intentId, "worker-b");
    expect(next).toMatchObject({ status: "persisted", attemptNumber: 1 });
    await broadcast(chain, leaseOf(next));
    await settle(chain, leaseOf(next));
    expect(chain.sent()).toHaveLength(1);
    const s = await invariants(intentId, chain);
    expect(s.attempts).toHaveLength(1);
    expect(s.reservation).toBe("SPENT");
  });

  it("crash after persisting, before broadcasting: the next worker sends the same bytes", async () => {
    const intentId = await intent();
    const chain = createFakeChain(AMOUNT);
    const first = await prepare(intentId, "worker-a");
    if (first.status !== "persisted") throw new Error(first.status);
    await crash(intentId);
    const takeover = await prepare(intentId, "worker-b");
    expect(takeover).toMatchObject({ status: "existing", attemptId: first.attemptId, signature: first.signature, state: "SIGNED" });
    // The crashed worker's lease is stale: it can no longer send, reconcile, or settle.
    expect(await broadcast(chain, first.lease)).toEqual({ status: "not-current" });
    expect(await broadcast(chain, leaseOf(takeover))).toMatchObject({ status: "sent", signature: first.signature });
    await settle(chain, leaseOf(takeover));
    expect(chain.sent()).toHaveLength(1);
    const s = await invariants(intentId, chain);
    expect(s.attempts).toEqual([{ n: 1, state: "FINALIZED", signature: first.signature }]);
  });

  it("crash after broadcasting, before recording: the takeover finds the landed transfer and settles once", async () => {
    const intentId = await intent();
    const chain = createFakeChain(AMOUNT);
    const first = await prepare(intentId, "worker-a");
    if (first.status !== "persisted") throw new Error(first.status);
    chain.beforeSendAnswer = async () => {
      await crash(intentId);
    };
    expect(await broadcast(chain, first.lease)).toMatchObject({ status: "sent", recorded: false });
    chain.beforeSendAnswer = undefined;
    const takeover = await prepare(intentId, "worker-b");
    expect(takeover).toMatchObject({ status: "existing", signature: first.signature });
    // Sending again is harmless: the chain keeps one transaction per signature.
    expect(await broadcast(chain, leaseOf(takeover))).toMatchObject({ status: "sent", recorded: true });
    expect(chain.landed()).toEqual([first.signature]);
    await settle(chain, leaseOf(takeover));
    expect((await invariants(intentId, chain)).reservation).toBe("SPENT");
  });

  it("a stale worker changes nothing once another worker holds the lease", async () => {
    const intentId = await intent();
    const chain = createFakeChain(AMOUNT);
    const first = await prepare(intentId, "worker-a");
    if (first.status !== "persisted") throw new Error(first.status);
    await broadcast(chain, first.lease);
    chain.advance("finalized");
    await crash(intentId);
    const takeover = await prepare(intentId, "worker-b");
    const before = await snapshot(intentId);
    expect(await reconcile(chain, first.lease)).toEqual({ status: "not-current" });
    expect(await verify(chain, first.lease)).toEqual({ status: "not-current" });
    expect(await snapshot(intentId)).toEqual(before);
    await settle(chain, leaseOf(takeover));
    expect(await verify(chain, first.lease)).toEqual({ status: "not-current" });
    expect((await invariants(intentId, chain)).reservation).toBe("SPENT");
  });

  it("a send that timed out but landed is reconciled, never signed again", async () => {
    const intentId = await intent();
    const chain = createFakeChain(AMOUNT);
    chain.send = "land-then-timeout";
    const first = await prepare(intentId, "worker-a");
    if (first.status !== "persisted") throw new Error(first.status);
    expect(await broadcast(chain, first.lease)).toMatchObject({ status: "uncertain", recorded: true });
    await releaseSettlementLease(fx.pool, first.lease);
    const again = await prepare(intentId, "worker-b");
    expect(again).toMatchObject({ status: "existing", signature: first.signature });
    chain.advance("confirmed");
    expect(await reconcile(chain, leaseOf(again))).toMatchObject({ status: "confirmed-success" });
    expect(await verify(chain, leaseOf(again))).toMatchObject({ status: "recorded", recording: { commitment: "confirmed", spent: false } });
    expect((await invariants(intentId, chain)).reservation).toBe("RESERVED");
    await settle(chain, leaseOf(again));
    expect((await invariants(intentId, chain)).attempts).toHaveLength(1);
  });

  it("an unresolved signature stays UNKNOWN with the money held, and nothing is signed again", async () => {
    const intentId = await intent();
    const chain = createFakeChain(AMOUNT);
    chain.send = "drop";
    const first = await prepare(intentId, "worker-a");
    if (first.status !== "persisted") throw new Error(first.status);
    expect(await broadcast(chain, first.lease)).toMatchObject({ status: "uncertain" });
    chain.height = 1_500;
    expect(await reconcile(chain, first.lease)).toMatchObject({ status: "not-found-after-expiry", attemptState: "UNKNOWN" });
    // Without payer history that reaches before the attempt, expiry is not conclusive.
    const fallback = createFakeChain(AMOUNT);
    fallback.height = 1_500;
    expect(await confirmAttemptExpired({ db: fx.pool, primary: chain.rpc, fallback: fallback.rpc }, first.lease)).toMatchObject({ status: "not-conclusive" });
    expect(await verify(chain, first.lease)).toEqual({ status: "not-current" });
    await releaseSettlementLease(fx.pool, first.lease);
    expect(await prepare(intentId, "worker-b")).toMatchObject({ status: "existing", signature: first.signature, state: "UNKNOWN" });
    expect(await authorizeNewAttempt(api, "user-1", intentId)).toEqual({ status: "refused" });
    const s = await invariants(intentId, chain);
    expect(s).toMatchObject({ intent: "UNKNOWN", job: "PAYMENT_UNKNOWN", reservation: "RESERVED" });
    expect(s.attempts).toEqual([{ n: 1, state: "UNKNOWN", signature: first.signature }]);
    expect(chain.landed()).toEqual([]);
  });

  it("an UNKNOWN attempt that turns out to have landed is settled once from PAYMENT_UNKNOWN", async () => {
    const intentId = await intent();
    const chain = createFakeChain(AMOUNT);
    chain.send = "drop";
    const first = await prepare(intentId, "worker-a");
    if (first.status !== "persisted") throw new Error(first.status);
    await broadcast(chain, first.lease);
    chain.height = 1_500;
    expect(await reconcile(chain, first.lease)).toMatchObject({ attemptState: "UNKNOWN" });
    // Another node had relayed it after all.
    const { rows } = await fx.db.owner.query<{ wire_transaction: string }>("SELECT wire_transaction FROM aetherx.payment_attempts WHERE id = $1", [first.attemptId]);
    chain.land(rows[0]?.wire_transaction ?? "", "finalized");
    await settle(chain, first.lease);
    const { rows: events } = await fx.db.owner.query<{ payload: { from: string; to: string } }>(
      `SELECT e.payload FROM aetherx.job_events e JOIN aetherx.payment_intents i ON i.job_id = e.job_id
        WHERE i.id = $1 AND e.type = 'STATE_CHANGED' ORDER BY e.seq DESC LIMIT 2`, [intentId]);
    expect(events.map((e) => `${e.payload.from}->${e.payload.to}`).reverse()).toEqual(["PAYMENT_UNKNOWN->PAYMENT_CONFIRMED", "PAYMENT_CONFIRMED->PAYMENT_FINALIZED"]);
    expect((await invariants(intentId, chain)).reservation).toBe("SPENT");
  });

  it("a finalized failure records its fee, waits for fresh authorization, and the retry spends exactly once", async () => {
    const intentId = await intent();
    const chain = createFakeChain(AMOUNT);
    chain.executeWith = FAILURE;
    const first = await prepare(intentId, "worker-a");
    if (first.status !== "persisted") throw new Error(first.status);
    await broadcast(chain, first.lease);
    chain.advance("finalized");
    expect(await reconcile(chain, first.lease)).toMatchObject({ status: "finalized-failure", attemptState: "FAILED" });
    expect(await verify(chain, first.lease)).toEqual({ status: "not-current" });
    expect((await recordNetworkFees({ db: fx.pool, rpc: chain.rpc })).find((o) => o.attemptId === first.attemptId)).toEqual({ attemptId: first.attemptId, status: "recorded" });
    expect((await invariants(intentId, chain)).fee_spent).toBe("5000");

    await releaseSettlementLease(fx.pool, first.lease);
    expect(await prepare(intentId, "worker-a")).toEqual({ status: "needs-authorization" });
    expect(await authorizeNewAttempt(api, "user-1", intentId)).toEqual({ status: "authorized", authorizedAttempts: 2 });
    chain.executeWith = null;
    const second = await prepare(intentId, "worker-b", { lifetime: { blockhash: addr(11), lastValidBlockHeight: 2_000n } });
    expect(second).toMatchObject({ status: "persisted", attemptNumber: 2 });
    if (second.status !== "persisted") throw new Error(second.status);
    expect(second.signature).not.toBe(first.signature);
    // A replacement is only possible once: a second authorization is refused while attempt 2 may execute.
    expect(await authorizeNewAttempt(api, "user-1", intentId)).toEqual({ status: "refused" });
    await broadcast(chain, second.lease);
    await settle(chain, second.lease);
    const s = await invariants(intentId, chain);
    expect(s).toMatchObject({ reservation: "SPENT", fee_spent: "10000" });
    expect(s.attempts.map((a) => a.state)).toEqual(["FAILED", "FINALIZED"]);
    expect(chain.landed()).toEqual([first.signature, second.signature]);
    expect(chain.successes()).toEqual([second.signature]);
  });

  it("a rejected send lands nothing and keeps the same attempt live", async () => {
    const intentId = await intent();
    const chain = createFakeChain(AMOUNT);
    chain.send = "reject";
    const first = await prepare(intentId, "worker-a");
    if (first.status !== "persisted") throw new Error(first.status);
    expect(await broadcast(chain, first.lease)).toMatchObject({ status: "rejected", code: -32002 });
    chain.send = "land";
    expect(await broadcast(chain, first.lease)).toMatchObject({ status: "sent", broadcastNumber: 2 });
    await settle(chain, first.lease);
    expect(chain.sent()).toHaveLength(1);
    expect((await invariants(intentId, chain)).reservation).toBe("SPENT");
  });
});
