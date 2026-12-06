/**
 * S3-01: the Devnet bootstrap configuration and readiness check, offline with
 * fake RPC answers. The committed configuration must derive exactly the token
 * accounts recorded by the S0-08 Devnet run.
 */
import { readFileSync } from "node:fs";
import { AccountState, getMintEncoder, getTokenEncoder } from "@solana-program/token";
import { address } from "@solana/kit";
import { describe, expect, it, vi } from "vitest";
import { DEVNET_GENESIS_HASH_FULL, SYSTEM_PROGRAM_ID, SettlementCheckError, TOKEN_PROGRAM_ID, checkDevnetBootstrap, deriveBootstrapAccounts, parseBootstrapConfig } from "../src/index.js";
import type { JsonRpcCall } from "../src/index.js";

const RAW = JSON.parse(readFileSync(new URL("../../../infra/devnet/bootstrap.json", import.meta.url), "utf8")) as Record<string, unknown>;
const config = parseBootstrapConfig(RAW);
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const OTHER = "11111111111111111111111111111112";

interface Account { owner: string; lamports: number; data: Uint8Array; executable?: boolean }

const mintAccount = (overrides: { decimals?: number; freeze?: boolean; initialized?: boolean } = {}): Account => ({
  owner: TOKEN_PROGRAM_ID, lamports: 1_461_600,
  data: Uint8Array.from(getMintEncoder().encode({
    mintAuthority: address(config.payer), supply: 10_000_000n, decimals: overrides.decimals ?? 6, isInitialized: overrides.initialized ?? true,
    freezeAuthority: overrides.freeze ? address(config.payer) : null
  }))
});
const tokenAccount = (owner: string, amount: bigint, overrides: { mint?: string; state?: AccountState } = {}): Account => ({
  owner: TOKEN_PROGRAM_ID, lamports: 2_039_280,
  data: Uint8Array.from(getTokenEncoder().encode({
    mint: address(overrides.mint ?? config.mint), owner: address(owner), amount, delegate: null, state: overrides.state ?? AccountState.Initialized,
    isNative: null, delegatedAmount: 0n, closeAuthority: null
  }))
});
const payerAccount = (lamports = 997_935_300): Account => ({ owner: SYSTEM_PROGRAM_ID, lamports, data: new Uint8Array() });

type Accounts = [Account | null, Account | null, Account | null, Account | null];
const READY: Accounts = [payerAccount(), mintAccount(), tokenAccount(config.payer, 7_500_000n), tokenAccount(config.recipientOwner, 2_500_000n)];

function rpc(accounts: Accounts = READY, genesis = DEVNET_GENESIS_HASH_FULL) {
  return vi.fn<JsonRpcCall>(async (method) => {
    if (method === "getGenesisHash") return genesis;
    if (method === "getMultipleAccounts") {
      return {
        context: { slot: 1 },
        value: accounts.map((a) => a && ({ owner: a.owner, lamports: a.lamports, executable: a.executable ?? false, rentEpoch: 0, space: a.data.length, data: [Buffer.from(a.data).toString("base64"), "base64"] }))
      };
    }
    throw new Error(`unexpected ${method}`);
  });
}

const with_ = (index: number, account: Account | null): Accounts => READY.map((a, i) => (i === index ? account : a)) as Accounts;

describe("S3-01 Devnet bootstrap", () => {
  it("derives the S0-08 token accounts from the committed address-only configuration", async () => {
    expect(config).toEqual({
      network: "devnet", mint: "stNM8D5nBYyDFrSSiN33xFNuxUkC3YhdPA2FQfPEkPW", decimals: 6, payer: "DXgfjELRBr6x9oEY1JrpVimudaKfcRgEndjPetWysRkT",
      recipientOwner: "6u3nGzejpu6LpLGuxxH9wYKrKtcFQtVVqRfQzkf7h33T", minPayerLamports: 10_000_000n, minSourceBalance: 2_500_000n
    });
    expect(await deriveBootstrapAccounts(config)).toEqual({
      mint: config.mint, payer: config.payer, sourceTokenAccount: "EHQKoNW7KsCSSUZuLbVD4bvXngGxEH26RaVgNrzvapjD",
      recipientOwner: config.recipientOwner, recipientTokenAccount: "9eL7DPBAua2ENhjTVxFfAmsbhMTjsnpeutZY4HzwHPuY"
    });
    // Addresses only: nothing in it can sign.
    expect(Object.keys(RAW).some((key) => /secret|key|private/i.test(key))).toBe(false);
  });

  it("reports a ready bootstrap from finalized account reads", async () => {
    const fake = rpc();
    const report = await checkDevnetBootstrap(fake, config);
    expect(report).toEqual({
      genesisHash: DEVNET_GENESIS_HASH_FULL, ready: true, accounts: await deriveBootstrapAccounts(config),
      observed: { payerLamports: "997935300", mintDecimals: 6, mintSupply: "10000000", sourceBalance: "7500000", recipientBalance: "2500000" },
      failures: [], provisioning: []
    });
    expect(fake.mock.calls[1]?.[1]).toEqual([
      [config.payer, config.mint, report.accounts.sourceTokenAccount, report.accounts.recipientTokenAccount], { encoding: "base64", commitment: "finalized" }
    ]);
  });

  it("stops at the genesis check before reading any account of another network", async () => {
    const fake = rpc(READY, MAINNET_GENESIS);
    await expect(checkDevnetBootstrap(fake, config)).rejects.toThrow(SettlementCheckError);
    expect(fake.mock.calls.map(([m]) => m)).toEqual(["getGenesisHash"]);
  });

  it("lists the provisioning steps for an empty Devnet, without taking any", async () => {
    const report = await checkDevnetBootstrap(rpc([null, null, null, null]), config);
    expect(report.ready).toBe(false);
    expect(report.failures).toEqual([
      "payer account does not exist", "mint account does not exist", "source token account does not exist", "destination token account does not exist"
    ]);
    expect(report.provisioning).toEqual([
      `fund the payer ${config.payer} with test SOL at https://faucet.solana.com (RPC airdrops are refused)`,
      "create an original 6-decimal test mint with no freeze authority on Devnet and record its address as the mint"
    ]);
    const accounts = await checkDevnetBootstrap(rpc([payerAccount(), mintAccount(), null, null]), config);
    expect(accounts.provisioning).toEqual([
      `create the payer's associated token account ${accounts.accounts.sourceTokenAccount}`,
      `create the recipient's associated token account ${accounts.accounts.recipientTokenAccount}`
    ]);
  });

  it.each<[string, Accounts, string[], string[]]>([
    ["a payer below the fee reserve", with_(0, payerAccount(9_999_999)), ["payer holds 9999999 lamports, below the 10000000 fee reserve"],
      [`fund the payer DXgfjELRBr6x9oEY1JrpVimudaKfcRgEndjPetWysRkT with test SOL at https://faucet.solana.com (RPC airdrops are refused)`]],
    ["a payer that is a program account", with_(0, { ...payerAccount(), executable: true }), ["payer is not an ordinary system account"], []],
    ["a mint under another program", with_(1, { ...mintAccount(), owner: SYSTEM_PROGRAM_ID }), ["mint is not owned by the SPL Token program"], []],
    ["a mint of another size", with_(1, { ...mintAccount(), data: new Uint8Array(10) }), ["mint account has unexpected size 10"], []],
    ["other decimals", with_(1, mintAccount({ decimals: 9 })), ["mint has 9 decimals, the bootstrap says 6"], []],
    ["a freeze authority", with_(1, mintAccount({ freeze: true })), ["mint has a freeze authority"], []],
    ["an uninitialized mint", with_(1, mintAccount({ initialized: false })), ["mint is not initialized"], []],
    ["a low token balance", with_(2, tokenAccount(config.payer, 2_499_999n)), ["source balance 2499999 is below the required 2500000"],
      ["mint or transfer at least 1 more base units of the test mint to EHQKoNW7KsCSSUZuLbVD4bvXngGxEH26RaVgNrzvapjD"]],
    ["a source owned by someone else", with_(2, tokenAccount(OTHER, 7_500_000n)), [`source token account is owned by ${OTHER}`], []],
    ["a destination in another mint", with_(3, tokenAccount(config.recipientOwner, 0n, { mint: OTHER })), [`destination token account holds mint ${OTHER}`], []],
    ["a frozen destination", with_(3, tokenAccount(config.recipientOwner, 0n, { state: AccountState.Frozen })), ["destination token account is frozen"], []]
  ])("is not ready with %s", async (_name, accounts, failures, provisioning) => {
    const report = await checkDevnetBootstrap(rpc(accounts), config);
    expect(report.ready).toBe(false);
    expect(report.failures).toEqual(failures);
    expect(report.provisioning).toEqual(provisioning);
  });

  it("refuses malformed RPC answers", async () => {
    const malformed = vi.fn<JsonRpcCall>(async (method) => (method === "getGenesisHash" ? DEVNET_GENESIS_HASH_FULL : { value: [null] }));
    await expect(checkDevnetBootstrap(malformed, config)).rejects.toThrow("getMultipleAccounts: malformed response");
    const three = vi.fn<JsonRpcCall>(async (method) => (method === "getGenesisHash" ? DEVNET_GENESIS_HASH_FULL : { value: [null, null, null] }));
    await expect(checkDevnetBootstrap(three, config)).rejects.toThrow("getMultipleAccounts: malformed response");
    await expect(checkDevnetBootstrap(vi.fn<JsonRpcCall>(async () => 7), config)).rejects.toThrow("getGenesisHash: malformed response");
  });

  it.each<[string, unknown, RegExp]>([
    ["a non-object", [], /must be an object/],
    ["an unknown field", { ...RAW, payerSecretKey: "x" }, /unknown bootstrap fields: payerSecretKey/],
    ["another network", { ...RAW, network: "mainnet-beta" }, /network must be devnet/],
    ["an invalid address", { ...RAW, mint: "not-an-address" }, /mint must be a base58 address/],
    ["a missing address", { ...RAW, recipientOwner: undefined }, /recipientOwner must be a base58 address/],
    ["decimals out of range", { ...RAW, decimals: 10 }, /decimals must be an integer 0..9/],
    ["money as a number", { ...RAW, minPayerLamports: 10_000_000 }, /minPayerLamports must be a u64 base-unit string/],
    ["money above u64", { ...RAW, minSourceBalance: "18446744073709551616" }, /minSourceBalance must be a u64/],
    ["negative money", { ...RAW, minPayerLamports: "-1" }, /minPayerLamports must be a u64 base-unit string/],
    ["money with a leading zero", { ...RAW, minSourceBalance: "02500000" }, /minSourceBalance must be a u64 base-unit string/],
    ["a zero token minimum", { ...RAW, minSourceBalance: "0" }, /minSourceBalance must be positive/],
    ["the payer as recipient", { ...RAW, recipientOwner: RAW["payer"] }, /must differ/]
  ])("refuses a configuration with %s", (_name, input, message) => {
    expect(() => parseBootstrapConfig(input)).toThrow(message);
  });
});
