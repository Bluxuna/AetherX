/**
 * S3-08: an attempt ends as EXPIRED only on conclusive evidence from two
 * Devnet-verified RPCs, and a new attempt still needs fresh authorization
 * through the API. Real signed and persisted attempts in an actual PostgreSQL
 * database; fake RPCs, so no network is contacted. Skipped without
 * AETHERX_TEST_DATABASE_URL.
 */
import { releaseSettlementLease } from "@aetherx/db";
import { DEVNET_GENESIS_HASH_FULL, SettlementCheckError } from "@aetherx/solana";
import type { JsonRpcCall } from "@aetherx/solana";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TEST_ADMIN_URL } from "../../../packages/db/tests/test-database.js";
import { confirmAttemptExpired, reconcileSettlementAttempt } from "../src/index.js";
import { addr } from "./helpers.js";
import type { PersistedAttempt, SettlementFixture } from "./settlement-fixture.js";
import { createSettlementFixture } from "./settlement-fixture.js";

const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const HOUR_AGO = () => Math.floor(Date.now() / 1000) - 3600;

interface Chain {
  genesis?: string;
  /** Finalized block height; the persisted attempt's last valid block height is 1000. */
  height?: number;
  status?: "found" | "malformed";
  transaction?: "found";
  /** Payer history newest first; default: one older unrelated entry. */
  history?: (attempt: PersistedAttempt) => unknown;
  fail?: string;
}

function rpc(chain: Chain = {}) {
  return vi.fn<JsonRpcCall>(async (method) => {
    if (method === chain.fail) throw new Error("fetch failed");
    switch (method) {
      case "getGenesisHash": return chain.genesis ?? DEVNET_GENESIS_HASH_FULL;
      case "getBlockHeight": return chain.height ?? 1_500;
      case "getSignatureStatuses":
        if (chain.status === "malformed") return { value: "nope" };
        return { context: { slot: 1 }, value: [chain.status === "found" ? { slot: 42, err: null, confirmationStatus: "processed" } : null] };
      case "getTransaction": return chain.transaction ? { slot: 42 } : null;
      case "getSignaturesForAddress":
        return chain.history ? chain.history(current) : [{ signature: "older", slot: 10, blockTime: HOUR_AGO(), err: null }];
      default: throw new Error(`unexpected ${method}`);
    }
  });
}

let fx: SettlementFixture;
let api: pg.Pool;
let current: PersistedAttempt;
const calls = (fake: ReturnType<typeof rpc>, method: string) => fake.mock.calls.filter(([m]) => m === method);

describe.skipIf(!TEST_ADMIN_URL)("S3-08 safe expiry and retry (actual database, fake RPCs)", () => {
  beforeAll(async () => {
    fx = await createSettlementFixture("e");
    api = fx.db.pool("api");
  });
  afterAll(async () => {
    await fx?.close();
  });

  async function fresh(): Promise<PersistedAttempt> {
    current = await fx.persisted();
    return current;
  }

  it("ends an unknown attempt as EXPIRED only on agreeing evidence, then signs again only after fresh authorization", async () => {
    const p = await fresh();
    // S3-07 first: not found after the lifetime is only UNKNOWN.
    await reconcileSettlementAttempt({ db: fx.pool, primary: rpc({ height: 1_001 }) }, p.lease);
    expect(await fx.states(p.attemptId)).toMatchObject({ attempt: "UNKNOWN", intent: "UNKNOWN", job: "PAYMENT_UNKNOWN" });

    const primary = rpc();
    const fallback = rpc();
    const outcome = await confirmAttemptExpired({ db: fx.pool, primary, fallback }, p.lease);
    expect(outcome).toMatchObject({ status: "expired", attemptId: p.attemptId, signature: p.signature, attemptState: "EXPIRED", recorded: true });
    for (const fake of [primary, fallback]) {
      expect(calls(fake, "getBlockHeight")[0]?.[1]).toEqual([{ commitment: "finalized" }]);
      expect(calls(fake, "getSignatureStatuses")[0]?.[1]).toEqual([[p.signature], { searchTransactionHistory: true }]);
      expect(calls(fake, "getTransaction")[0]?.[1]).toEqual([p.signature, { commitment: "finalized", encoding: "base64", maxSupportedTransactionVersion: 0 }]);
      // The fee payer is read from the persisted bytes: the worker's own key.
      expect(calls(fake, "getSignaturesForAddress")[0]?.[1]).toEqual([fx.key.address, { commitment: "finalized", limit: 1000 }]);
      expect(calls(fake, "sendTransaction")).toHaveLength(0);
    }
    const after = await fx.states(p.attemptId);
    // EXPIRED ends the attempt but changes no money and authorizes nothing.
    expect(after).toMatchObject({ attempt: "EXPIRED", intent: "UNKNOWN", job: "PAYMENT_UNKNOWN", reservation: "RESERVED" });
    expect(after.reconciliation).toMatchObject({ outcome: "conclusive-expiry", checks: [{ source: "primary", finalizedBlockHeight: 1_500 }, { source: "fallback" }] });

    // No automatic rebuild: the worker stops until the API records a fresh authorization.
    await releaseSettlementLease(fx.pool, p.lease);
    expect(await fx.prepare(p.intentId)).toEqual({ status: "needs-authorization" });
    const { rows } = await api.query<{ n: number }>("SELECT aetherx.authorize_new_attempt_for('user-1', $1) AS n", [p.intentId]);
    expect(rows[0]?.n).toBe(2);
    const next = await fx.prepare(p.intentId, { lifetime: { blockhash: addr(11), lastValidBlockHeight: 2_000n } });
    expect(next).toMatchObject({ status: "persisted", attemptNumber: 2 });
    if (next.status !== "persisted") throw new Error(next.status);
    expect(next.signature).not.toBe(p.signature);
    expect(await fx.states(next.attemptId)).toMatchObject({ attempt: "SIGNED", intent: "AUTHORIZED", job: "PAYMENT_PENDING", reservation: "RESERVED" });
    expect(await fx.prepare(p.intentId, { owner: "worker-b" })).toEqual({ status: "busy" });
  });

  it.each<[string, Chain, Chain, RegExp]>([
    ["the lifetime has not passed at finalized commitment", {}, { height: 1_000 }, /fallback: lifetime has not passed/],
    ["the primary still sees the lifetime", { height: 999 }, {}, /primary: lifetime has not passed/],
    ["a signature status exists", {}, { status: "found" }, /fallback: signature status exists/],
    ["a status answer is malformed", { status: "malformed" }, {}, /primary: malformed signature status/],
    ["the transaction exists", { transaction: "found" }, {}, /primary: transaction exists/],
    ["the signature is in the payer history", {}, { history: (p) => [{ signature: p.signature, blockTime: HOUR_AGO() }] }, /in the payer history/],
    // Five minutes before the attempt is inside the ten-minute margin.
    ["the payer history is too recent", {}, { history: () => [{ signature: "x", blockTime: Math.floor(Date.now() / 1000) - 300 }] }, /does not reach before/],
    ["the payer history is empty", { history: () => [] }, {}, /primary: payer history does not reach/],
    ["the payer history has no block time", {}, { history: () => [{ signature: "x", blockTime: null }] }, /does not reach before/],
    ["the payer history is malformed", {}, { history: () => ({ value: [] }) }, /malformed payer history/],
    ["an RPC fails", {}, { fail: "getTransaction" }, /fallback: unavailable/],
    ["the fallback is not Devnet", {}, { genesis: MAINNET_GENESIS }, /fallback: not Devnet/]
  ])("is not conclusive when %s, and records nothing", async (_name, primaryChain, fallbackChain, expected) => {
    const p = await fresh();
    const outcome = await confirmAttemptExpired({ db: fx.pool, primary: rpc(primaryChain), fallback: rpc(fallbackChain) }, p.lease);
    expect(outcome).toMatchObject({ status: "not-conclusive", attemptId: p.attemptId });
    expect(outcome.status === "not-conclusive" && outcome.reasons.join("; ")).toMatch(expected);
    expect(await fx.states(p.attemptId)).toMatchObject({ attempt: "SIGNED", intent: "AUTHORIZED", reservation: "RESERVED", reconciliation: null });
  });

  it("needs a second RPC: the primary alone, or passed twice, is not conclusive", async () => {
    const p = await fresh();
    const only = rpc();
    expect(await confirmAttemptExpired({ db: fx.pool, primary: only, fallback: only }, p.lease)).toMatchObject({
      status: "not-conclusive", reasons: ["fallback: same RPC as the primary"]
    });
    expect((await fx.states(p.attemptId)).attempt).toBe("SIGNED");
  });

  it("stops if the primary is not Devnet, before asking anything else", async () => {
    const p = await fresh();
    const wrong = rpc({ genesis: MAINNET_GENESIS });
    await expect(confirmAttemptExpired({ db: fx.pool, primary: wrong, fallback: rpc() }, p.lease)).rejects.toThrow(SettlementCheckError);
    expect(wrong.mock.calls.map(([m]) => m)).toEqual(["getGenesisHash"]);
  });

  it("never expires a confirmed or ended attempt, or for a worker without the current lease", async () => {
    const confirmed = await fresh();
    await fx.db.owner.query("UPDATE aetherx.payment_attempts SET state = 'CONFIRMED' WHERE id = $1", [confirmed.attemptId]);
    const asked = rpc();
    expect(await confirmAttemptExpired({ db: fx.pool, primary: asked, fallback: rpc() }, confirmed.lease)).toEqual({ status: "not-current" });
    expect(asked).not.toHaveBeenCalled();

    const stale = await fresh();
    await fx.db.owner.query("UPDATE aetherx.payment_intents SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [stale.intentId]);
    expect(await confirmAttemptExpired({ db: fx.pool, primary: rpc(), fallback: rpc() }, stale.lease)).toEqual({ status: "not-current" });

    const losing = await fresh();
    const fallback = vi.fn<JsonRpcCall>(async (method, params) => {
      if (method === "getSignaturesForAddress") {
        await fx.db.owner.query("UPDATE aetherx.payment_intents SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [losing.intentId]);
      }
      return rpc()(method, params);
    });
    expect(await confirmAttemptExpired({ db: fx.pool, primary: rpc(), fallback }, losing.lease)).toMatchObject({ status: "expired", recorded: false, attemptState: "SIGNED" });
    expect((await fx.states(losing.attemptId)).attempt).toBe("SIGNED");
  });
});
