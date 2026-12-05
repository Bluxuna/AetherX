/**
 * S3-06: broadcast only persisted bytes, within lifetime and retry limits.
 * Attempts are signed by the real signer (ephemeral key) and persisted in an
 * actual PostgreSQL database as the `aetherx_payment_worker` role. The RPC is a
 * fake: nothing is sent to any network. Skipped without AETHERX_TEST_DATABASE_URL.
 */
import { claimSettlementLease } from "@aetherx/db";
import type { BroadcastLimits, SettlementLease } from "@aetherx/db";
import { createAgreementNonce, hashAgreement } from "@aetherx/protocol";
import type { Agreement } from "@aetherx/protocol";
import { DEVNET_GENESIS_HASH_FULL, JsonRpcError, SettlementCheckError } from "@aetherx/solana";
import type { JsonRpcCall } from "@aetherx/solana";
import type { KeyPairSigner } from "@solana/kit";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TEST_ADMIN_URL, createTestDatabase, seedSettlement } from "../../../packages/db/tests/test-database.js";
import type { TestDatabase } from "../../../packages/db/tests/test-database.js";
import { broadcastSettlementAttempt, createSettlementSigner, loadPaymentKey, prepareSettlementAttempt } from "../src/index.js";
import type { BroadcastDependencies } from "../src/index.js";
import { MINT, NOW, RECIPIENT_ACCOUNT, RECIPIENT_OWNER, agreementFor, lifetime, signerPolicy, snapshotFor, tempKeyFile } from "./helpers.js";
import type { TempKey } from "./helpers.js";

let temp: TempKey;
let key: KeyPairSigner;
let db: TestDatabase;
let pool: pg.Pool;
let jobs = 0;

interface Persisted { intentId: string; lease: SettlementLease; attemptId: string; signature: string; wire: string }

/** Seeds an authorized intent and signs + persists its attempt (S3-05). */
async function persisted(owner = "worker-a"): Promise<Persisted> {
  jobs += 1;
  const agreement: Agreement = { ...agreementFor(key.address), jobId: `job-b${jobs}`, agreementNonce: createAgreementNonce() };
  const { bytes, hash } = hashAgreement(agreement);
  const intentId = await seedSettlement(db.owner, {
    jobId: agreement.jobId, providerId: agreement.providerId, agreementBytes: bytes, agreementHash: hash,
    amount: agreement.payment.amount, mint: MINT, recipientOwner: RECIPIENT_OWNER, recipientTokenAccount: RECIPIENT_ACCOUNT
  });
  const outcome = await prepareSettlementAttempt({
    db: pool, signer: createSettlementSigner(key, signerPolicy, () => NOW), workerId: owner, leaseMs: 60_000,
    readLifetime: async () => lifetime, readSnapshot: async () => snapshotFor(key.address)
  }, intentId);
  if (outcome.status !== "persisted") throw new Error(outcome.status);
  const { rows } = await db.owner.query<{ wire_transaction: string }>("SELECT wire_transaction FROM aetherx.payment_attempts WHERE id = $1", [outcome.attemptId]);
  return { intentId, lease: outcome.lease, attemptId: outcome.attemptId, signature: outcome.signature, wire: rows[0]?.wire_transaction ?? "" };
}

interface FakeRpc { genesis?: string; height?: number; send?: (wire: string) => Promise<unknown> }

/** A fake RPC; `send` decides what `sendTransaction` answers. */
function fakeRpc(p: Persisted, options: FakeRpc = {}) {
  return vi.fn<JsonRpcCall>(async (method, params) => {
    if (method === "getGenesisHash") return options.genesis ?? DEVNET_GENESIS_HASH_FULL;
    if (method === "getBlockHeight") return options.height ?? 500;
    if (method === "sendTransaction") return options.send ? options.send(params[0] as string) : p.signature;
    throw new Error(`unexpected ${method}`);
  });
}

const limits: BroadcastLimits = { maxBroadcasts: 3, minIntervalMs: 0 };
const deps = (rpc: JsonRpcCall, overrides: Partial<BroadcastLimits> = {}): BroadcastDependencies =>
  ({ db: pool, rpc, limits: { ...limits, ...overrides } });

const sends = (rpc: ReturnType<typeof fakeRpc>) => rpc.mock.calls.filter(([method]) => method === "sendTransaction");

async function state(p: Persisted) {
  const { rows } = await db.owner.query<{ attempt: string; count: number; error: string | null; intent: string; job: string; reservation: string }>(
    `SELECT a.state AS attempt, a.broadcast_count AS count, a.last_broadcast_error AS error, i.state AS intent, j.state AS job, r.state AS reservation
       FROM aetherx.payment_attempts a JOIN aetherx.payment_intents i ON i.id = a.intent_id
       JOIN aetherx.jobs j ON j.id = i.job_id JOIN aetherx.budget_reservations r ON r.job_id = i.job_id WHERE a.id = $1`, [p.attemptId]);
  return rows[0];
}

describe.skipIf(!TEST_ADMIN_URL)("S3-06 broadcast only persisted bytes (actual database, fake RPC)", () => {
  beforeAll(async () => {
    temp = tempKeyFile();
    key = await loadPaymentKey(temp.path);
    db = await createTestDatabase();
    pool = db.pool("worker");
  });
  afterAll(async () => {
    await db?.drop();
    temp?.cleanup();
  });

  it("sends exactly the persisted bytes and records the accepted broadcast", async () => {
    const p = await persisted();
    const rpc = fakeRpc(p);
    const outcome = await broadcastSettlementAttempt(deps(rpc), p.lease);
    expect(outcome).toEqual({ status: "sent", attemptId: p.attemptId, signature: p.signature, broadcastNumber: 1, recorded: true });
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(["getGenesisHash", "getBlockHeight", "sendTransaction"]);
    expect(sends(rpc)[0]?.[1]).toEqual([p.wire, { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed" }]);
    expect(await state(p)).toEqual({ attempt: "BROADCAST", count: 1, error: null, intent: "PENDING", job: "PAYMENT_PENDING", reservation: "RESERVED" });
  });

  it("retransmits only identical bytes, up to the retry limit", async () => {
    const p = await persisted();
    const rpc = fakeRpc(p);
    for (const n of [1, 2, 3]) expect(await broadcastSettlementAttempt(deps(rpc), p.lease)).toMatchObject({ status: "sent", broadcastNumber: n });
    expect(await broadcastSettlementAttempt(deps(rpc), p.lease)).toEqual({ status: "retry-limit", attemptId: p.attemptId, signature: p.signature });
    expect(sends(rpc).map(([, params]) => params[0])).toEqual([p.wire, p.wire, p.wire]);
    expect((await state(p))?.count).toBe(3);
  });

  it("waits the minimum interval between sends", async () => {
    const p = await persisted();
    const rpc = fakeRpc(p);
    expect((await broadcastSettlementAttempt(deps(rpc, { minIntervalMs: 60_000 }), p.lease)).status).toBe("sent");
    expect(await broadcastSettlementAttempt(deps(rpc, { minIntervalMs: 60_000 }), p.lease)).toMatchObject({ status: "too-soon" });
    expect(sends(rpc)).toHaveLength(1);
  });

  it("does not send once the block height passes the last valid block height", async () => {
    const p = await persisted();
    const atLimit = fakeRpc(p, { height: 1_000 });
    expect((await broadcastSettlementAttempt(deps(atLimit), p.lease)).status).toBe("sent");
    const past = fakeRpc(p, { height: 1_001 });
    expect(await broadcastSettlementAttempt(deps(past), p.lease)).toEqual({ status: "lifetime-passed", attemptId: p.attemptId, signature: p.signature });
    expect(sends(past)).toHaveLength(0);
    expect((await state(p))?.count).toBe(1);
  });

  it("does not send to an RPC that is not Devnet or answers nonsense", async () => {
    const p = await persisted();
    const mainnetLike = fakeRpc(p, { genesis: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" });
    await expect(broadcastSettlementAttempt(deps(mainnetLike), p.lease)).rejects.toThrow(SettlementCheckError);
    const badHeight = fakeRpc(p, { height: -1 });
    await expect(broadcastSettlementAttempt(deps(badHeight), p.lease)).rejects.toThrow(/getBlockHeight/);
    expect(sends(mainnetLike)).toHaveLength(0);
    expect(sends(badHeight)).toHaveLength(0);
    expect(await state(p)).toMatchObject({ attempt: "SIGNED", count: 0 });
  });

  it("marks a timed-out send UNKNOWN, keeps the reservation, and later retransmits the same bytes", async () => {
    const p = await persisted();
    const timeout = fakeRpc(p, { send: async () => { throw new Error("sendTransaction: The operation was aborted due to timeout"); } });
    expect(await broadcastSettlementAttempt(deps(timeout), p.lease)).toMatchObject({ status: "uncertain", broadcastNumber: 1, recorded: true });
    expect(await state(p)).toEqual({
      attempt: "UNKNOWN", count: 1, error: "sendTransaction: The operation was aborted due to timeout",
      intent: "UNKNOWN", job: "PAYMENT_UNKNOWN", reservation: "RESERVED"
    });

    const retry = fakeRpc(p);
    expect((await broadcastSettlementAttempt(deps(retry), p.lease)).status).toBe("sent");
    expect(sends(retry)[0]?.[1]?.[0]).toBe(p.wire);
    // The node accepted the bytes, but whether they executed is for reconciliation (S3-07).
    expect(await state(p)).toEqual({ attempt: "BROADCAST", count: 2, error: null, intent: "UNKNOWN", job: "PAYMENT_UNKNOWN", reservation: "RESERVED" });
  });

  it("records a node's error without freeing anything", async () => {
    const p = await persisted();
    const rejected = fakeRpc(p, { send: async () => { throw new JsonRpcError("sendTransaction", -32002, `Transaction simulation failed:\n${"log ".repeat(100)}`); } });
    const outcome = await broadcastSettlementAttempt(deps(rejected), p.lease);
    expect(outcome).toMatchObject({ status: "rejected", code: -32002, recorded: true });
    const after = await state(p);
    expect(after).toMatchObject({ attempt: "UNKNOWN", intent: "UNKNOWN", job: "PAYMENT_UNKNOWN", reservation: "RESERVED" });
    expect(after?.error).toMatch(/^-32002: Transaction simulation failed: log/);
    expect(after?.error?.length).toBeLessThanOrEqual(300);
    expect(after?.error).not.toContain("\n");
  });

  it("keeps an accepted broadcast BROADCAST when a retransmission fails", async () => {
    const p = await persisted();
    await broadcastSettlementAttempt(deps(fakeRpc(p)), p.lease);
    const failing = fakeRpc(p, { send: async () => { throw new Error("socket hang up"); } });
    expect((await broadcastSettlementAttempt(deps(failing), p.lease)).status).toBe("uncertain");
    expect(await state(p)).toMatchObject({ attempt: "BROADCAST", intent: "PENDING", job: "PAYMENT_PENDING", error: "socket hang up" });
  });

  it("treats a different returned signature as uncertain", async () => {
    const p = await persisted();
    const other = fakeRpc(p, { send: async () => "1".repeat(88) });
    expect((await broadcastSettlementAttempt(deps(other), p.lease)).status).toBe("uncertain");
    expect((await state(p))?.attempt).toBe("UNKNOWN");
  });

  it("sends nothing for a worker that lost its lease", async () => {
    const p = await persisted();
    await db.owner.query("UPDATE aetherx.payment_intents SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [p.intentId]);
    const rpc = fakeRpc(p);
    expect(await broadcastSettlementAttempt(deps(rpc), p.lease)).toEqual({ status: "not-current" });
    const takeover = await claimSettlementLease(pool, { intentId: p.intentId, owner: "worker-b", durationMs: 60_000 });
    expect(await broadcastSettlementAttempt(deps(rpc), p.lease)).toEqual({ status: "not-current" });
    expect(rpc).not.toHaveBeenCalled();
    // The new holder sends the same persisted bytes.
    if (!takeover) throw new Error("takeover failed");
    const fresh = fakeRpc(p);
    expect((await broadcastSettlementAttempt(deps(fresh), takeover)).status).toBe("sent");
    expect(sends(fresh)[0]?.[1]?.[0]).toBe(p.wire);
  });

  it("does not record a result after the lease was lost during the send", async () => {
    const p = await persisted();
    const rpc = fakeRpc(p, {
      send: async () => {
        await db.owner.query("UPDATE aetherx.payment_intents SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [p.intentId]);
        return p.signature;
      }
    });
    expect(await broadcastSettlementAttempt(deps(rpc), p.lease)).toMatchObject({ status: "sent", recorded: false });
    expect(await state(p)).toMatchObject({ attempt: "SIGNED", count: 1, intent: "AUTHORIZED" });
  });

  it("refuses persisted bytes that do not carry the persisted signature", async () => {
    const a = await persisted();
    const b = await persisted();
    await db.owner.query("ALTER TABLE aetherx.payment_attempts DISABLE TRIGGER payment_attempts_bytes_immutable");
    await db.owner.query("UPDATE aetherx.payment_attempts SET wire_transaction = $2 WHERE id = $1", [a.attemptId, b.wire]);
    await db.owner.query("ALTER TABLE aetherx.payment_attempts ENABLE TRIGGER payment_attempts_bytes_immutable");
    const rpc = fakeRpc(a);
    await expect(broadcastSettlementAttempt(deps(rpc), a.lease)).rejects.toThrow(/do not carry the persisted signature/);
    expect(rpc).not.toHaveBeenCalled();
  });
});
