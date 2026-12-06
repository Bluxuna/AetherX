/**
 * S3-09: receipt verification from the landed transaction. Real transactions
 * signed with an in-memory key generated for each run (never stored), and
 * fake RPC answers in the `getTransaction` base64 format. No network.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createAgreementNonce, hashAgreement } from "@aetherx/protocol";
import type { Agreement } from "@aetherx/protocol";
import { agreementFixture } from "@aetherx/test-support";
import { getAddMemoInstruction } from "@solana-program/memo";
import {
  appendTransactionMessageInstructions, compileTransaction, generateKeyPairSigner, getAddressDecoder, getBase58Decoder,
  getBase64Decoder, getBase64EncodedWireTransaction, getBase64Encoder, getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction, getTransactionDecoder, signTransaction
} from "@solana/kit";
import type { Address, KeyPairSigner } from "@solana/kit";
import {
  DEVNET_GENESIS_HASH_FULL, SPL_MEMO_PROGRAM_ID, SettlementCheckError, TOKEN_PROGRAM_ID, buildSettlementMessage,
  checkSettlementReceipt, fetchLandedTransaction, parseLandedTransaction
} from "../src/index.js";
import type { JsonRpcCall, LandedTransaction, ReceiptExpectation, SettlementLifetime } from "../src/index.js";

const addr = (n: number): Address => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const SOURCE = addr(2);
const MINT = addr(3);
const RECIPIENT_OWNER = addr(4);
const RECIPIENT_ACCOUNT = addr(5);
const OTHER = addr(6);
const BLOCKHASH = addr(9);
const NOW = new Date("2026-12-05T14:30:00Z");
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const lifetime: SettlementLifetime = { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000n };

let payer: KeyPairSigner;
let other: KeyPairSigner;

function agreement(payment: Partial<Agreement["payment"]> = {}, signer: KeyPairSigner = payer): Agreement {
  const base = agreementFixture();
  return {
    ...base,
    payment: { ...base.payment, mint: MINT, payer: signer.address, sourceTokenAccount: SOURCE, recipientOwner: RECIPIENT_OWNER,
      recipientTokenAccount: RECIPIENT_ACCOUNT, ...payment }
  };
}

interface Signed { wire: string; signature: string; accounts: readonly string[] }

/** Signs the narrow settlement for `terms`, optionally with extra instructions appended. */
async function sign(terms: Agreement, options: { signer?: KeyPairSigner; lifetime?: SettlementLifetime; extra?: boolean } = {}): Promise<Signed> {
  const message = buildSettlementMessage({ agreement: terms, lifetime: options.lifetime ?? lifetime, now: NOW });
  const compiled = options.extra
    ? compileTransaction(appendTransactionMessageInstructions([getAddMemoInstruction({ memo: "extra" }, { programAddress: SPL_MEMO_PROGRAM_ID })], message))
    : compileTransaction(message);
  const signed = await signTransaction([(options.signer ?? payer).keyPair], compiled);
  const accounts = getCompiledTransactionMessageDecoder().decode(signed.messageBytes).staticAccounts;
  return { wire: getBase64EncodedWireTransaction(signed), signature: getSignatureFromTransaction(signed), accounts };
}

interface Answer {
  wire: string;
  accounts: readonly string[];
  err?: unknown;
  fee?: number;
  blockTime?: number | null;
  slot?: number;
  inner?: unknown[];
  loaded?: { writable: string[]; readonly: string[] };
  pre?: unknown[];
  post?: unknown[];
}

const balance = (accounts: readonly string[], account: string, amount: bigint, extra: Record<string, unknown> = {}) => ({
  accountIndex: accounts.indexOf(account), mint: MINT, owner: account === SOURCE ? payer.address : RECIPIENT_OWNER, programId: TOKEN_PROGRAM_ID,
  uiTokenAmount: { amount: amount.toString(), decimals: 6, uiAmount: null, uiAmountString: "0" }, ...extra
});

/** A `getTransaction` (base64) result for a transfer of 2.5 tokens that moved exactly the agreed amount. */
function answer(a: Answer): Record<string, unknown> {
  const failed = a.err !== undefined && a.err !== null;
  return {
    slot: a.slot ?? 4242,
    blockTime: a.blockTime === undefined ? Math.floor(NOW.getTime() / 1000) : a.blockTime,
    transaction: [a.wire, "base64"],
    meta: {
      err: a.err ?? null, fee: a.fee ?? 5000, status: failed ? { Err: a.err } : { Ok: null },
      preBalances: [], postBalances: [], logMessages: [], innerInstructions: a.inner ?? [],
      loadedAddresses: a.loaded ?? { writable: [], readonly: [] },
      preTokenBalances: a.pre ?? [balance(a.accounts, SOURCE, 7_500_000n), balance(a.accounts, RECIPIENT_ACCOUNT, 0n)],
      postTokenBalances: a.post ?? (failed
        ? [balance(a.accounts, SOURCE, 7_500_000n), balance(a.accounts, RECIPIENT_ACCOUNT, 0n)]
        : [balance(a.accounts, SOURCE, 5_000_000n), balance(a.accounts, RECIPIENT_ACCOUNT, 2_500_000n)])
    },
    version: 0
  };
}

const without = (object: Record<string, unknown>, key: string): Record<string, unknown> =>
  Object.fromEntries(Object.entries(object).filter(([k]) => k !== key));

function landed(a: Answer, commitment: "confirmed" | "finalized" = "finalized"): LandedTransaction {
  const parsed = parseLandedTransaction(answer(a), commitment);
  if (!parsed) throw new Error("no transaction");
  return parsed;
}

const expect_ = (terms: Agreement, s: Signed, overrides: Partial<ReceiptExpectation> = {}): ReceiptExpectation =>
  ({ agreement: terms, signature: s.signature, wireTransaction: s.wire, lifetime, ...overrides });

async function failures(a: Answer, expectation: ReceiptExpectation): Promise<string[]> {
  const result = await checkSettlementReceipt(landed(a), expectation);
  if (result.status !== "mismatch") throw new Error(`expected a mismatch, got ${result.status}`);
  return result.failures;
}

describe("S3-09 receipt verification", () => {
  let terms: Agreement;
  let good: Signed;
  beforeAll(async () => {
    payer = await generateKeyPairSigner();
    other = await generateKeyPairSigner();
    terms = agreement();
    good = await sign(terms);
  });

  it("verifies the persisted settlement and returns its facts without bytes", async () => {
    const result = await checkSettlementReceipt(landed({ wire: good.wire, accounts: good.accounts, fee: 5000, slot: 77 }), expect_(terms, good));
    expect(result).toEqual({
      status: "verified",
      receipt: {
        signature: good.signature, commitment: "finalized", slot: 77n, blockTime: NOW, agreementHash: hashAgreement(terms).hash,
        amount: "2500000", mint: MINT, sourceTokenAccount: SOURCE, recipientTokenAccount: RECIPIENT_ACCOUNT, feeLamports: 5000n
      }
    });
    const confirmed = await checkSettlementReceipt(landed({ wire: good.wire, accounts: good.accounts }, "confirmed"), expect_(terms, good));
    expect(confirmed).toMatchObject({ status: "verified", receipt: { commitment: "confirmed" } });
  });

  it("rejects an unrelated transaction, even a valid one by the same payer", async () => {
    const unrelated = await sign(agreement({ amount: "2500001" }));
    const result = await failures({ wire: unrelated.wire, accounts: unrelated.accounts }, expect_(terms, good));
    expect(result).toEqual(expect.arrayContaining(["transaction signature differs from the persisted signature", "landed bytes differ from the persisted attempt"]));
    // Same terms, another blockhash: another signature, so another transaction.
    const relifed = await sign(terms, { lifetime: { blockhash: addr(10), lastValidBlockHeight: 2_000n } });
    expect(await failures({ wire: relifed.wire, accounts: relifed.accounts }, expect_(terms, good)))
      .toContain("transaction signature differs from the persisted signature");
  });

  it("rejects a transaction signed by anyone but the agreement payer", async () => {
    const byOther = await sign(agreement({}, other), { signer: other });
    const result = await failures({ wire: byOther.wire, accounts: byOther.accounts }, expect_(terms, byOther));
    expect(result).toContain(`transaction is signed by ${other.address}, not the agreement payer`);
  });

  it("rejects persisted bytes whose signature does not verify", async () => {
    const bytes = Uint8Array.from(getBase64Encoder().encode(good.wire));
    bytes[1] = (bytes[1] ?? 0) ^ 0xff; // first signature byte (after the one-byte count)
    const forged = getBase64Decoder().decode(bytes);
    const signature = getBase58Decoder().decode(bytes.slice(1, 65));
    const result = await failures({ wire: forged, accounts: good.accounts }, { ...expect_(terms, good), wireTransaction: forged, signature });
    expect(result).toEqual(["payer signature does not verify over the landed message"]);
  });

  it("rejects extra instructions, even when the payer signed them", async () => {
    const extra = await sign(terms, { extra: true });
    const result = await failures({ wire: extra.wire, accounts: extra.accounts }, expect_(terms, extra));
    expect(result).toContain("expected exactly 2 instructions, found 3");
  });

  it.each([
    ["amount", { amount: "2400000" }],
    ["mint", { mint: OTHER }],
    ["destination", { recipientTokenAccount: OTHER }],
    ["source", { sourceTokenAccount: OTHER }]
  ] as const)("rejects a signed transfer whose %s differs from the agreement", async (_name, payment) => {
    const different = await sign(agreement(payment));
    // The persisted bytes themselves are wrong here, so identity holds and the contents must catch it.
    const result = await failures({ wire: different.wire, accounts: different.accounts, pre: [], post: [] }, expect_(terms, different));
    expect(result.length).toBeGreaterThan(0);
    expect(result.some((f) => /differ|not transferChecked|unexpected account/.test(f))).toBe(true);
  });

  it("rejects a memo for another agreement and a lifetime other than the persisted one", async () => {
    const otherAgreement: Agreement = { ...terms, agreementNonce: createAgreementNonce() };
    expect(await failures({ wire: good.wire, accounts: good.accounts }, expect_(otherAgreement, good))).toContain("memo differs from the agreement hash memo");
    expect(await failures({ wire: good.wire, accounts: good.accounts }, expect_(terms, good, { lifetime: { blockhash: addr(10), lastValidBlockHeight: 1_000n } })))
      .toContain("blockhash differs from the approved lifetime");
  });

  it("reports the persisted transaction that executed and failed, with its fee", async () => {
    const err = { InstructionError: [0, { Custom: 1 }] };
    expect(await checkSettlementReceipt(landed({ wire: good.wire, accounts: good.accounts, err, fee: 5000 }), expect_(terms, good))).toEqual({
      status: "failed-on-chain", signature: good.signature, commitment: "finalized", slot: 4242n, feeLamports: 5000n,
      error: JSON.stringify(err)
    });
    // A failed unrelated transaction is still just unrelated.
    const unrelated = await sign(agreement({ amount: "1" }));
    expect((await checkSettlementReceipt(landed({ wire: unrelated.wire, accounts: unrelated.accounts, err }), expect_(terms, good))).status).toBe("mismatch");
    // A failed transaction whose contents are not the narrow settlement, or that cannot be inspected, is a mismatch, not a fee.
    const extra = await sign(terms, { extra: true });
    expect(await failures({ wire: extra.wire, accounts: extra.accounts, err }, expect_(terms, extra))).toContain("expected exactly 2 instructions, found 3");
    expect(await failures({ wire: good.wire, accounts: good.accounts, err, blockTime: null }, expect_(terms, good))).toEqual(["block time is unavailable"]);
  });

  it("rejects a transaction with more than one signature", async () => {
    const message = appendTransactionMessageInstructions(
      [getAddMemoInstruction({ memo: "co-signed", signers: [other] }, { programAddress: SPL_MEMO_PROGRAM_ID })],
      buildSettlementMessage({ agreement: terms, lifetime, now: NOW }));
    const signed = await signTransaction([payer.keyPair, other.keyPair], compileTransaction(message));
    const wire = getBase64EncodedWireTransaction(signed);
    const accounts = getCompiledTransactionMessageDecoder().decode(signed.messageBytes).staticAccounts;
    const result = await failures({ wire, accounts }, expect_(terms, { wire, accounts, signature: getSignatureFromTransaction(signed) }));
    expect(result).toEqual(["transaction has 2 signatures, expected exactly 1"]);
  });

  it("rejects inner instructions, lookup tables, a missing block time, and execution after the payment expiry", async () => {
    const base = { wire: good.wire, accounts: good.accounts };
    expect(await failures({ ...base, inner: [{ index: 0, instructions: [] }] }, expect_(terms, good))).toEqual(["transaction ran inner instructions"]);
    expect(await failures({ ...base, loaded: { writable: [OTHER], readonly: [] } }, expect_(terms, good)))
      .toEqual(["transaction loaded addresses from a lookup table"]);
    expect(await failures({ ...base, blockTime: null }, expect_(terms, good))).toEqual(["block time is unavailable"]);
    const late = Math.floor(Date.parse("2026-12-05T15:00:00Z") / 1000);
    expect(await failures({ ...base, blockTime: late }, expect_(terms, good))).toEqual(["payment terms expired at 2026-12-05T15:00:00Z"]);
    expect((await checkSettlementReceipt(landed({ ...base, blockTime: late - 1 }), expect_(terms, good))).status).toBe("verified");
  });

  it("checks the token balance changes exactly", async () => {
    const a = good.accounts;
    const base = { wire: good.wire, accounts: a };
    const pre = [balance(a, SOURCE, 7_500_000n), balance(a, RECIPIENT_ACCOUNT, 0n)];
    expect(await failures({ ...base, post: [balance(a, SOURCE, 5_000_001n), balance(a, RECIPIENT_ACCOUNT, 2_499_999n)] }, expect_(terms, good)))
      .toEqual(["source balance changed by -2499999, expected -2500000", "destination balance changed by 2499999, expected 2500000"]);
    expect(await failures({ ...base, pre: [balance(a, SOURCE, 7_500_000n)] }, expect_(terms, good)))
      .toEqual(["destination token balance is not reported before and after"]);
    expect(await failures({ ...base, pre: [...pre, { ...balance(a, SOURCE, 1n), accountIndex: a.indexOf(MINT) }] }, expect_(terms, good)))
      .toContain(`pre token balance for an unexpected account ${MINT}`);
    expect(await failures({ ...base, pre: [...pre, balance(a, SOURCE, 7_500_000n)] }, expect_(terms, good))).toContain(`pre token balance listed twice for ${SOURCE}`);
    expect(await failures({ ...base, post: [balance(a, SOURCE, 5_000_000n, { mint: OTHER }), balance(a, RECIPIENT_ACCOUNT, 2_500_000n)] }, expect_(terms, good)))
      .toEqual([`post token balance of ${SOURCE} is in mint ${OTHER}`]);
    expect(await failures({ ...base, post: [balance(a, SOURCE, 5_000_000n), balance(a, RECIPIENT_ACCOUNT, 2_500_000n, { owner: OTHER })] }, expect_(terms, good)))
      .toEqual([`post token balance of ${RECIPIENT_ACCOUNT} is owned by ${OTHER}`]);
    expect(await failures({ ...base, post: [balance(a, SOURCE, 5_000_000n), balance(a, RECIPIENT_ACCOUNT, 2_500_000n, { programId: OTHER })] }, expect_(terms, good)))
      .toEqual([`post token balance of ${RECIPIENT_ACCOUNT} is under program ${OTHER}`]);
    const sixDecimals = balance(a, RECIPIENT_ACCOUNT, 2_500_000n);
    expect(await failures({ ...base, post: [balance(a, SOURCE, 5_000_000n), { ...sixDecimals, uiTokenAmount: { amount: "2500000", decimals: 9 } }] }, expect_(terms, good)))
      .toEqual([`post token balance of ${RECIPIENT_ACCOUNT} has 9 decimals`]);
  });

  it("refuses an invalid stored agreement or persisted signature", async () => {
    expect(await failures({ wire: good.wire, accounts: good.accounts }, expect_(terms, good, { agreement: { jobId: "x" } })))
      .toEqual(["the stored agreement is not a valid agreement"]);
    expect(await failures({ wire: good.wire, accounts: good.accounts }, expect_(terms, good, { signature: "not base58 0OIl" })))
      .toEqual(["persisted signature is not a 64-byte base58 signature"]);
    // Valid base58, but 32 bytes (an address), is not a signature either.
    expect(await failures({ wire: good.wire, accounts: good.accounts }, expect_(terms, good, { signature: payer.address })))
      .toEqual(["persisted signature is not a 64-byte base58 signature"]);
    expect(await failures({ wire: "AAAA", accounts: good.accounts }, expect_(terms, good))).toEqual(["landed bytes do not decode as a transaction"]);
  });

  it("parses only well-formed answers", () => {
    const ok = answer({ wire: good.wire, accounts: good.accounts });
    expect(parseLandedTransaction(null, "finalized")).toBeNull();
    const meta = ok["meta"] as Record<string, unknown>;
    for (const broken of [
      "nope", { ...ok, slot: -1 }, { ...ok, slot: 1.5 }, { ...ok, blockTime: "x" }, { ...ok, transaction: [good.wire, "base58"] },
      { ...ok, transaction: good.wire }, { ...ok, meta: null }, { ...ok, meta: { ...meta, err: undefined, fee: 1 } },
      { ...ok, meta: without(meta, "err") }, { ...ok, meta: { ...meta, fee: -1 } },
      { ...ok, meta: { ...meta, innerInstructions: null } }, { ...ok, meta: { ...meta, loadedAddresses: { writable: [] } } },
      { ...ok, meta: { ...meta, preTokenBalances: {} } },
      { ...ok, meta: { ...meta, postTokenBalances: [{ accountIndex: 0, mint: MINT, uiTokenAmount: { amount: "1.5", decimals: 6 } }] } },
      { ...ok, meta: { ...meta, postTokenBalances: [{ accountIndex: 0, mint: MINT, uiTokenAmount: { amount: "18446744073709551616", decimals: 6 } }] } },
      { ...ok, meta: { ...meta, postTokenBalances: [{ accountIndex: 0, mint: MINT, owner: 7, uiTokenAmount: { amount: "1", decimals: 6 } }] } },
      { ...ok, meta: { ...meta, postTokenBalances: [{ accountIndex: 0, mint: 3, uiTokenAmount: { amount: "1", decimals: 6 } }] } }
    ]) {
      expect(() => parseLandedTransaction(broken, "finalized"), JSON.stringify(broken).slice(0, 80)).toThrow(/getTransaction: malformed/);
    }
    // Missing loaded addresses are treated as none (legacy answers).
    expect(parseLandedTransaction({ ...ok, meta: without(meta, "loadedAddresses") }, "finalized")?.loadedAddressCount).toBe(0);
  });

  it("reads finalized first, then confirmed, only from a Devnet RPC, in base64", async () => {
    const ok = answer({ wire: good.wire, accounts: good.accounts });
    const rpc = (byCommitment: Record<string, unknown>, genesis = DEVNET_GENESIS_HASH_FULL) => vi.fn<JsonRpcCall>(async (method, params) => {
      if (method === "getGenesisHash") return genesis;
      if (method === "getTransaction") return byCommitment[(params[1] as { commitment: string }).commitment] ?? null;
      throw new Error(`unexpected ${method}`);
    });
    const finalized = rpc({ finalized: ok, confirmed: ok });
    expect((await fetchLandedTransaction(finalized, good.signature))?.commitment).toBe("finalized");
    expect(finalized.mock.calls[1]).toEqual(["getTransaction", [good.signature, { commitment: "finalized", encoding: "base64", maxSupportedTransactionVersion: 0 }]]);
    expect(finalized).toHaveBeenCalledTimes(2);
    const confirmedOnly = rpc({ confirmed: ok });
    expect((await fetchLandedTransaction(confirmedOnly, good.signature))?.commitment).toBe("confirmed");
    expect(await fetchLandedTransaction(rpc({}), good.signature)).toBeNull();
    const mainnet = rpc({ finalized: ok }, MAINNET_GENESIS);
    await expect(fetchLandedTransaction(mainnet, good.signature)).rejects.toThrow(SettlementCheckError);
    expect(mainnet).toHaveBeenCalledTimes(1);
    await expect(fetchLandedTransaction(rpc({}, 7 as unknown as string), good.signature)).rejects.toThrow(/getGenesisHash: malformed/);
  });

  it("decodes the landed bytes itself", () => {
    // The verifier never trusts the node's parsed view: the answer carries only raw bytes.
    const decoded = getTransactionDecoder().decode(landed({ wire: good.wire, accounts: good.accounts }).transactionBytes);
    expect(Object.keys(decoded.signatures)).toEqual([payer.address]);
  });
});
