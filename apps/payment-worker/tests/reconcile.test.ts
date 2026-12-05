/**
 * S3-07: reconcile from Devnet-verified signature statuses. Real signed and
 * persisted attempts in an actual PostgreSQL database; fake primary and
 * fallback RPCs, so no network is contacted. Skipped without
 * AETHERX_TEST_DATABASE_URL.
 */
import { DEVNET_GENESIS_HASH_FULL, SettlementCheckError } from "@aetherx/solana";
import type { JsonRpcCall } from "@aetherx/solana";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TEST_ADMIN_URL } from "../../../packages/db/tests/test-database.js";
import { reconcileSettlementAttempt } from "../src/index.js";
import type { PersistedAttempt, SettlementFixture } from "./settlement-fixture.js";
import { createSettlementFixture } from "./settlement-fixture.js";

const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

let fx: SettlementFixture;

type StatusAnswer = null | { commitment: "processed" | "confirmed" | "finalized" | null; err?: unknown } | "throw" | "malformed";

/** Fake RPC: Devnet unless told otherwise; `status` decides the signature status; `height` the finalized block height. */
function rpc(options: { genesis?: string; status?: StatusAnswer; height?: number | "throw" } = {}) {
  return vi.fn<JsonRpcCall>(async (method) => {
    if (method === "getGenesisHash") return options.genesis ?? DEVNET_GENESIS_HASH_FULL;
    if (method === "getSignatureStatuses") {
      const status = options.status ?? null;
      if (status === "throw") throw new Error("fetch failed");
      if (status === "malformed") return { value: "nope" };
      if (status === null) return { context: { slot: 1 }, value: [null] };
      const err = status.err ?? null;
      return { context: { slot: 1 }, value: [{ slot: 42, confirmations: null, err, status: err ? { Err: err } : { Ok: null }, confirmationStatus: status.commitment }] };
    }
    if (method === "getBlockHeight") {
      if (options.height === "throw") throw new Error("fetch failed");
      return options.height ?? 900;
    }
    throw new Error(`unexpected ${method}`);
  });
}

const calls = (fake: ReturnType<typeof rpc>, method: string) => fake.mock.calls.filter(([m]) => m === method);

describe.skipIf(!TEST_ADMIN_URL)("S3-07 reconcile confirmed and unknown outcomes (actual database, fake RPCs)", () => {
  let p: PersistedAttempt;
  beforeAll(async () => {
    fx = await createSettlementFixture("r");
  });
  afterAll(async () => {
    await fx?.close();
  });

  async function fresh(): Promise<PersistedAttempt> {
    p = await fx.persisted();
    return p;
  }

  it("records a finalized success on the attempt only, asking for the status with history search", async () => {
    await fresh();
    const primary = rpc({ status: { commitment: "finalized" } });
    const outcome = await reconcileSettlementAttempt({ db: fx.pool, primary }, p.lease);
    expect(outcome).toMatchObject({ status: "finalized-success", attemptId: p.attemptId, signature: p.signature, attemptState: "FINALIZED", recorded: true });
    expect(calls(primary, "getSignatureStatuses")[0]?.[1]).toEqual([[p.signature], { searchTransactionHistory: true }]);
    const after = await fx.states(p.attemptId);
    // Confirming the job and spending the reservation need content verification (S3-09) and accounting (S3-10).
    expect(after).toMatchObject({ attempt: "FINALIZED", intent: "AUTHORIZED", job: "PAYMENT_PENDING", reservation: "RESERVED" });
    expect(after.reconciliation).toMatchObject({ outcome: "finalized-success", observations: [{ source: "primary", kind: "found", commitment: "finalized", slot: 42, failed: false }] });
    // A finalized attempt is no longer live: nothing further to reconcile.
    expect(await reconcileSettlementAttempt({ db: fx.pool, primary }, p.lease)).toEqual({ status: "not-current" });
  });

  it("moves only forward: a confirmed attempt never becomes unknown because a node forgets it", async () => {
    await fresh();
    expect((await reconcileSettlementAttempt({ db: fx.pool, primary: rpc({ status: { commitment: "confirmed" } }) }, p.lease)).status).toBe("confirmed-success");
    expect((await fx.states(p.attemptId)).attempt).toBe("CONFIRMED");
    const forgotten = await reconcileSettlementAttempt({ db: fx.pool, primary: rpc({ status: null, height: 5_000 }) }, p.lease);
    expect(forgotten).toMatchObject({ status: "not-found-after-expiry", attemptState: "CONFIRMED" });
    expect(await fx.states(p.attemptId)).toMatchObject({ attempt: "CONFIRMED", intent: "AUTHORIZED", job: "PAYMENT_PENDING", reservation: "RESERVED" });
    expect(await reconcileSettlementAttempt({ db: fx.pool, primary: rpc({ status: { commitment: "finalized" } }) }, p.lease)).toMatchObject({ attemptState: "FINALIZED" });
  });

  it("keeps processed-only and confirmed-but-failed statuses pending", async () => {
    await fresh();
    for (const status of [{ commitment: "processed" as const }, { commitment: null }, { commitment: "confirmed" as const, err: { InstructionError: [0, "Custom"] } }]) {
      expect((await reconcileSettlementAttempt({ db: fx.pool, primary: rpc({ status }) }, p.lease)).status).toBe("pending");
    }
    expect((await fx.states(p.attemptId)).attempt).toBe("SIGNED");
  });

  it("records a finalized failure as FAILED without failing the job or releasing the reservation", async () => {
    await fresh();
    const outcome = await reconcileSettlementAttempt({ db: fx.pool, primary: rpc({ status: { commitment: "finalized", err: { InstructionError: [0, { Custom: 1 }] } } }) }, p.lease);
    expect(outcome).toMatchObject({ status: "finalized-failure", attemptState: "FAILED" });
    expect(await fx.states(p.attemptId)).toMatchObject({ attempt: "FAILED", intent: "AUTHORIZED", job: "PAYMENT_PENDING", reservation: "RESERVED" });
  });

  it("never treats a missing status as non-execution", async () => {
    await fresh();
    expect((await reconcileSettlementAttempt({ db: fx.pool, primary: rpc({ status: null, height: 1_000 }) }, p.lease)).status).toBe("pending");
    expect((await fx.states(p.attemptId)).attempt).toBe("SIGNED");
    const expired = await reconcileSettlementAttempt({ db: fx.pool, primary: rpc({ status: null, height: 1_001 }) }, p.lease);
    expect(expired).toMatchObject({ status: "not-found-after-expiry", attemptState: "UNKNOWN" });
    const after = await fx.states(p.attemptId);
    expect(after).toMatchObject({ attempt: "UNKNOWN", intent: "UNKNOWN", job: "PAYMENT_UNKNOWN", reservation: "RESERVED" });
    expect(after.reconciliation).toMatchObject({ outcome: "not-found-after-expiry", finalizedBlockHeight: 1_001, lastValidBlockHeight: "1000" });
    // Still the same live attempt; nothing allows a new one here.
    expect(await reconcileSettlementAttempt({ db: fx.pool, primary: rpc({ status: null, height: 9_999 }) }, p.lease)).toMatchObject({ attemptState: "UNKNOWN" });
  });

  it("does not conclude expiry when no verified RPC reports the block height", async () => {
    await fresh();
    const outcome = await reconcileSettlementAttempt({ db: fx.pool, primary: rpc({ status: null, height: "throw" }), fallback: rpc({ status: null, height: "throw" }) }, p.lease);
    expect(outcome).toMatchObject({ status: "pending", attemptState: "SIGNED" });
    expect((await fx.states(p.attemptId)).reconciliation).toMatchObject({ finalizedBlockHeight: null });
  });

  it("uses a verified fallback when the primary has no status or fails", async () => {
    await fresh();
    const viaFallback = await reconcileSettlementAttempt({ db: fx.pool, primary: rpc({ status: null }), fallback: rpc({ status: { commitment: "confirmed" } }) }, p.lease);
    expect(viaFallback).toMatchObject({ status: "confirmed-success", attemptState: "CONFIRMED" });
    expect(viaFallback.status !== "not-current" && viaFallback.observations.map((o) => `${o.source}:${o.kind}`)).toEqual(["primary:not-found", "fallback:found"]);
    const failingPrimary = await reconcileSettlementAttempt({ db: fx.pool, primary: rpc({ status: "throw" }), fallback: rpc({ status: { commitment: "finalized" } }) }, p.lease);
    expect(failingPrimary).toMatchObject({ status: "finalized-success", attemptState: "FINALIZED" });
  });

  it("never asks a fallback that is not Devnet, and stops if the primary is not Devnet", async () => {
    await fresh();
    const wrongFallback = rpc({ genesis: MAINNET_GENESIS, status: { commitment: "finalized" } });
    const outcome = await reconcileSettlementAttempt({ db: fx.pool, primary: rpc({ status: null }), fallback: wrongFallback }, p.lease);
    expect(outcome).toMatchObject({ status: "pending", attemptState: "SIGNED" });
    expect(calls(wrongFallback, "getSignatureStatuses")).toHaveLength(0);
    expect(outcome.status !== "not-current" && outcome.observations).toContainEqual({ source: "fallback", kind: "not-devnet" });

    const wrongPrimary = rpc({ genesis: MAINNET_GENESIS, status: { commitment: "finalized" } });
    await expect(reconcileSettlementAttempt({ db: fx.pool, primary: wrongPrimary }, p.lease)).rejects.toThrow(SettlementCheckError);
    expect(calls(wrongPrimary, "getSignatureStatuses")).toHaveLength(0);
    expect((await fx.states(p.attemptId)).attempt).toBe("SIGNED");
  });

  it("records nothing when no verified RPC answers, and treats malformed answers as no answer", async () => {
    await fresh();
    const outcome = await reconcileSettlementAttempt({ db: fx.pool, primary: rpc({ status: "throw" }), fallback: rpc({ status: "malformed" }) }, p.lease);
    expect(outcome).toMatchObject({ status: "unavailable" });
    expect(await fx.states(p.attemptId)).toMatchObject({ attempt: "SIGNED", reconciliation: null });
  });

  it("treats disagreement at the highest commitment as pending", async () => {
    await fresh();
    const outcome = await reconcileSettlementAttempt({
      db: fx.pool, primary: rpc({ status: { commitment: "finalized" } }), fallback: rpc({ status: { commitment: "finalized", err: "AccountInUse" } })
    }, p.lease);
    expect(outcome).toMatchObject({ status: "pending", attemptState: "SIGNED" });
    expect((await fx.states(p.attemptId)).reconciliation).toMatchObject({ conflict: true });
  });

  it("reconciles nothing for a worker without the current lease", async () => {
    await fresh();
    await fx.db.owner.query("UPDATE aetherx.payment_intents SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [p.intentId]);
    const primary = rpc({ status: { commitment: "finalized" } });
    expect(await reconcileSettlementAttempt({ db: fx.pool, primary }, p.lease)).toEqual({ status: "not-current" });
    expect(primary).not.toHaveBeenCalled();

    const other = await fresh();
    const losing = vi.fn<JsonRpcCall>(async (method, params) => {
      if (method === "getSignatureStatuses") {
        await fx.db.owner.query("UPDATE aetherx.payment_intents SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [other.intentId]);
      }
      return rpc({ status: { commitment: "finalized" } })(method, params);
    });
    expect(await reconcileSettlementAttempt({ db: fx.pool, primary: losing }, other.lease)).toMatchObject({ status: "finalized-success", recorded: false, attemptState: "SIGNED" });
    expect((await fx.states(other.attemptId)).attempt).toBe("SIGNED");
  });
});
