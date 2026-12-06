import { describe, expect, it, vi } from "vitest";
import { DEVNET_GENESIS_HASH, hashAgreement } from "@aetherx/protocol";
import type { Agreement } from "@aetherx/protocol";
import { agreementFixture } from "@aetherx/test-support";
import { MEMO_PROGRAM_ADDRESS, getAddMemoInstruction } from "@solana-program/memo";
import {
  AccountState, getMintEncoder, getMintSize, getTokenEncoder, getTokenSize,
  getTransferCheckedInstruction, getTransferInstruction
} from "@solana-program/token";
import {
  address, appendTransactionMessageInstructions, blockhash, compileTransactionMessage, createNoopSigner, createTransactionMessage,
  getAddressDecoder, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder, getUtf8Decoder,
  pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash
} from "@solana/kit";
import type { Address, Instruction } from "@solana/kit";
import {
  DEVNET_GENESIS_HASH_FULL, SPL_MEMO_PROGRAM_ID, SYSTEM_PROGRAM_ID, SettlementCheckError, TOKEN_PROGRAM_ID,
  agreementMemo, assertNarrowSettlementMessage, assertSettlementAccounts, buildSettlementMessage,
  JsonRpcError, checkSettlementAccounts, compileSettlementMessage, createJsonRpcCall, fetchSettlementSnapshot,
  inspectSettlementMessage
} from "../src/index.js";
import type { JsonRpcCall, RawAccount, SettlementIntent, SettlementPolicy, SettlementSnapshot } from "../src/index.js";

/** Deterministic public test addresses (32 identical bytes each); no keys exist for them. */
const addr = (n: number): Address => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const PAYER = addr(1);
const SOURCE = addr(2);
const MINT = addr(3);
const RECIPIENT_OWNER = addr(4);
const RECIPIENT_ACCOUNT = addr(5);
const OTHER = addr(6);
const BLOCKHASH = addr(9);
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const NOW = new Date("2026-12-05T14:30:00Z");

function agreement(payment: Partial<Agreement["payment"]> = {}): Agreement {
  const base = agreementFixture();
  return {
    ...base,
    payment: {
      ...base.payment,
      mint: MINT, payer: PAYER, sourceTokenAccount: SOURCE,
      recipientOwner: RECIPIENT_OWNER, recipientTokenAccount: RECIPIENT_ACCOUNT,
      ...payment
    }
  };
}

const policy: SettlementPolicy = {
  payer: PAYER,
  allowedMint: MINT,
  approvedDestinations: [{ recipientOwner: RECIPIENT_OWNER, recipientTokenAccount: RECIPIENT_ACCOUNT }],
  minPayerLamports: 5_000_000n
};

function mintAccount(options: { decimals?: number; isInitialized?: boolean; owner?: string } = {}): RawAccount {
  const data = Uint8Array.from(getMintEncoder().encode({
    mintAuthority: PAYER, supply: 10_000_000n, decimals: options.decimals ?? 6,
    isInitialized: options.isInitialized ?? true, freezeAuthority: null
  }));
  return { owner: options.owner ?? TOKEN_PROGRAM_ID, lamports: 1_461_600n, executable: false, data };
}

function tokenAccount(owner: Address, options: { mint?: Address; amount?: bigint; state?: AccountState; program?: string } = {}): RawAccount {
  const data = Uint8Array.from(getTokenEncoder().encode({
    mint: options.mint ?? MINT, owner, amount: options.amount ?? 7_500_000n, delegate: null,
    state: options.state ?? AccountState.Initialized, isNative: null, delegatedAmount: 0n, closeAuthority: null
  }));
  return { owner: options.program ?? TOKEN_PROGRAM_ID, lamports: 2_039_280n, executable: false, data };
}

function snapshot(overrides: Partial<SettlementSnapshot> = {}): SettlementSnapshot {
  return {
    genesisHash: DEVNET_GENESIS_HASH_FULL,
    payer: { owner: SYSTEM_PROGRAM_ID, lamports: 997_935_300n, executable: false, data: new Uint8Array() },
    mint: mintAccount(),
    source: tokenAccount(PAYER),
    destination: tokenAccount(RECIPIENT_OWNER, { amount: 0n }),
    ...overrides
  };
}

function intent(payment: Partial<Agreement["payment"]> = {}, overrides: Partial<SettlementIntent> = {}): SettlementIntent {
  return {
    agreement: agreement(payment),
    lifetime: { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000n },
    now: NOW,
    ...overrides
  };
}

/** Builds an arbitrary message so tests can tamper with structure the module never produces. */
function customMessage(instructions: Instruction[], options: { payer?: Address; hash?: string; version?: 0 | "legacy" } = {}): Uint8Array {
  const message = pipe(
    createTransactionMessage({ version: options.version ?? 0 }),
    (m) => setTransactionMessageFeePayer(options.payer ?? PAYER, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash(options.hash ?? BLOCKHASH), lastValidBlockHeight: 1_000n }, m),
    (m) => appendTransactionMessageInstructions(instructions, m)
  );
  return Uint8Array.from(getCompiledTransactionMessageEncoder().encode(compileTransactionMessage(message)));
}

function narrowInstructions(overrides: { amount?: bigint; decimals?: number; memo?: string; memoProgram?: Address } = {}): Instruction[] {
  const { hash } = hashAgreement(agreement());
  return [
    getTransferCheckedInstruction({
      source: SOURCE, mint: MINT, destination: RECIPIENT_ACCOUNT, authority: PAYER,
      amount: overrides.amount ?? 2_500_000n, decimals: overrides.decimals ?? 6
    }),
    getAddMemoInstruction({ memo: overrides.memo ?? agreementMemo(hash) }, { programAddress: overrides.memoProgram ?? SPL_MEMO_PROGRAM_ID })
  ];
}

describe("pinned settlement constants", () => {
  it("binds the protocol's CAIP-2 prefix to the full Devnet genesis hash and the verified programs", () => {
    expect(DEVNET_GENESIS_HASH_FULL.startsWith(DEVNET_GENESIS_HASH)).toBe(true);
    expect(DEVNET_GENESIS_HASH_FULL).toHaveLength(44);
    expect(TOKEN_PROGRAM_ID).toBe("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    expect(SPL_MEMO_PROGRAM_ID).toBe("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
    expect(SPL_MEMO_PROGRAM_ID).not.toBe(MEMO_PROGRAM_ADDRESS);
  });

  it("formats only a lowercase SHA-256 agreement hash as the memo", () => {
    expect(agreementMemo("ab".repeat(32))).toBe(`aetherx:v1:${"ab".repeat(32)}`);
    expect(() => agreementMemo("AB".repeat(32))).toThrow();
    expect(() => agreementMemo("ab".repeat(31))).toThrow();
  });
});

describe("S3-02 network and account checks", () => {
  it("accepts matching Devnet terms, policy, and account state", () => {
    expect(checkSettlementAccounts(agreement().payment, policy, snapshot())).toEqual([]);
    expect(() => assertSettlementAccounts(agreement().payment, policy, snapshot())).not.toThrow();
  });

  it("stops at the network check when the RPC is not Devnet", () => {
    expect(checkSettlementAccounts(agreement().payment, policy, snapshot({ genesisHash: MAINNET_GENESIS })))
      .toEqual([`network genesis ${MAINNET_GENESIS} is not Solana Devnet`]);
    expect(checkSettlementAccounts(agreement().payment, policy, snapshot({ genesisHash: DEVNET_GENESIS_HASH })))
      .toHaveLength(1);
  });

  it("rejects invalid payment terms before reading state", () => {
    const failures = checkSettlementAccounts({ ...agreement().payment, amount: "2.5" }, policy, snapshot());
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/payment terms are invalid/);
  });

  it.each([
    ["unapproved mint", { mint: OTHER }, /not the approved test mint/],
    ["payer other than the worker", { payer: OTHER }, /not the payment worker/],
    ["unapproved destination", { recipientTokenAccount: OTHER }, /is not approved/],
    ["unapproved recipient owner", { recipientOwner: OTHER }, /is not approved/],
    ["source equal to destination", { sourceTokenAccount: RECIPIENT_ACCOUNT }, /source and destination token accounts are the same/],
    ["payer paying itself", { recipientOwner: PAYER }, /payer and recipient owner are the same/]
  ] as const)("blocks %s", (_name, payment, message) => {
    const failures = checkSettlementAccounts(agreement(payment).payment, policy, snapshot());
    expect(failures.some((f) => message.test(f))).toBe(true);
  });

  it.each([
    ["missing payer", { payer: null }, /payer account does not exist/],
    ["program-owned payer", { payer: { owner: TOKEN_PROGRAM_ID, lamports: 10n ** 9n, executable: false, data: new Uint8Array() } }, /not an ordinary system account/],
    ["payer below the fee reserve", { payer: { owner: SYSTEM_PROGRAM_ID, lamports: 4_999_999n, executable: false, data: new Uint8Array() } }, /below the 5000000 fee reserve/],
    ["missing mint", { mint: null }, /mint account does not exist/],
    ["Token-2022 mint", { mint: mintAccount({ owner: TOKEN_2022 }) }, /mint is not owned by the SPL Token program/],
    ["mint with the wrong size", { mint: { ...mintAccount(), data: new Uint8Array(getMintSize() + 1) } }, /unexpected size/],
    ["uninitialized mint", { mint: mintAccount({ isInitialized: false }) }, /mint is not initialized/],
    ["mint decimals mismatch", { mint: mintAccount({ decimals: 9 }) }, /mint has 9 decimals, terms say 6/],
    ["missing source", { source: null }, /source token account does not exist/],
    ["source owned by Token-2022", { source: tokenAccount(PAYER, { program: TOKEN_2022 }) }, /source token account is not owned by the SPL Token program/],
    ["source with the wrong size", { source: { ...tokenAccount(PAYER), data: new Uint8Array(getTokenSize() - 1) } }, /source token account has unexpected size/],
    ["source holding another mint", { source: tokenAccount(PAYER, { mint: OTHER }) }, /source token account holds mint/],
    ["source owned by someone else", { source: tokenAccount(OTHER) }, /source token account is owned by/],
    ["frozen source", { source: tokenAccount(PAYER, { state: AccountState.Frozen }) }, /source token account is frozen/],
    ["insufficient source balance", { source: tokenAccount(PAYER, { amount: 2_499_999n }) }, /below the agreed amount 2500000/],
    ["missing destination", { destination: null }, /destination token account does not exist/],
    ["destination owned by someone else", { destination: tokenAccount(OTHER) }, /destination token account is owned by/],
    ["uninitialized destination", { destination: tokenAccount(RECIPIENT_OWNER, { state: AccountState.Uninitialized }) }, /destination token account is uninitialized/]
  ] as const)("blocks %s", (_name, overrides, message) => {
    const failures = checkSettlementAccounts(agreement().payment, policy, snapshot(overrides as Partial<SettlementSnapshot>));
    expect(failures.some((f) => message.test(f)), failures.join(" | ")).toBe(true);
  });

  it("accepts a source balance exactly equal to the amount", () => {
    expect(checkSettlementAccounts(agreement().payment, policy, snapshot({ source: tokenAccount(PAYER, { amount: 2_500_000n }) }))).toEqual([]);
  });

  it("reports every failure at once and throws a typed error", () => {
    const bad = snapshot({ mint: mintAccount({ decimals: 9 }), destination: null });
    let error: unknown;
    try {
      assertSettlementAccounts(agreement().payment, policy, bad);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(SettlementCheckError);
    expect((error as SettlementCheckError).failures).toHaveLength(2);
  });
});

describe("S3-02 snapshot reading", () => {
  const account = (raw: RawAccount) => ({
    owner: raw.owner, lamports: Number(raw.lamports), executable: raw.executable,
    data: [Buffer.from(raw.data).toString("base64"), "base64"], rentEpoch: 0, space: raw.data.length
  });

  it("reads genesis first, then all four accounts in one finalized call", async () => {
    const expected = snapshot();
    const call = vi.fn<JsonRpcCall>(async (method) => method === "getGenesisHash"
      ? DEVNET_GENESIS_HASH_FULL
      : { context: { slot: 1 }, value: [expected.payer, expected.mint, expected.source, expected.destination].map((a) => account(a as RawAccount)) });
    const read = await fetchSettlementSnapshot(call, agreement().payment);
    expect(call.mock.calls.map((c) => c[0])).toEqual(["getGenesisHash", "getMultipleAccounts"]);
    expect(call.mock.calls[1]?.[1]).toEqual([[PAYER, MINT, SOURCE, RECIPIENT_ACCOUNT], { encoding: "base64", commitment: "finalized" }]);
    expect(checkSettlementAccounts(agreement().payment, policy, read)).toEqual([]);
    expect(read.mint?.data).toEqual(Buffer.from(expected.mint?.data ?? []));
  });

  it("does not read accounts from a non-Devnet RPC", async () => {
    const call = vi.fn(async () => MAINNET_GENESIS);
    const read = await fetchSettlementSnapshot(call, agreement().payment);
    expect(call).toHaveBeenCalledTimes(1);
    expect(checkSettlementAccounts(agreement().payment, policy, read)).toEqual([`network genesis ${MAINNET_GENESIS} is not Solana Devnet`]);
  });

  it("maps missing accounts to null and rejects malformed responses", async () => {
    const withNulls = vi.fn(async (method: string) => method === "getGenesisHash" ? DEVNET_GENESIS_HASH_FULL : { value: [null, null, null, null] });
    const read = await fetchSettlementSnapshot(withNulls, agreement().payment);
    expect([read.payer, read.mint, read.source, read.destination]).toEqual([null, null, null, null]);

    for (const value of [[null], { not: "an array" }, [null, null, null, { owner: 1 }], [null, null, null, { owner: "x", lamports: 1.5, executable: false, data: ["", "base64"] }]]) {
      const call = vi.fn(async (method: string) => method === "getGenesisHash" ? DEVNET_GENESIS_HASH_FULL : { value });
      await expect(fetchSettlementSnapshot(call, agreement().payment)).rejects.toThrow(/getMultipleAccounts/);
    }
    await expect(fetchSettlementSnapshot(async () => 42, agreement().payment)).rejects.toThrow(/getGenesisHash/);
    await expect(fetchSettlementSnapshot(async () => DEVNET_GENESIS_HASH_FULL, { ...agreement().payment, decimals: 99 })).rejects.toThrow();
  });
});

describe("S3-02 JSON-RPC caller", () => {
  function fakeFetch(respond: (body: { id: number; method: string }) => Response) {
    return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => respond(JSON.parse(String(init?.body)) as { id: number; method: string }));
  }

  it("posts JSON-RPC without following redirects and returns the result", async () => {
    const fetchImpl = fakeFetch((body) => Response.json({ jsonrpc: "2.0", id: body.id, result: DEVNET_GENESIS_HASH_FULL }));
    const call = createJsonRpcCall("https://rpc.example.test", { fetch: fetchImpl });
    await expect(call("getGenesisHash", [])).resolves.toBe(DEVNET_GENESIS_HASH_FULL);
    const init = fetchImpl.mock.calls[0]?.[1];
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(init?.body))).toMatchObject({ jsonrpc: "2.0", method: "getGenesisHash", params: [] });
  });

  it.each([
    ["HTTP error", () => new Response("no", { status: 410 }), /HTTP 410/],
    ["RPC error", (b: { id: number }) => Response.json({ jsonrpc: "2.0", id: b.id, error: { code: -32601 } }), /RPC error/],
    ["mismatched id", (b: { id: number }) => Response.json({ jsonrpc: "2.0", id: b.id + 1, result: 1 }), /malformed/],
    ["oversized body", (b: { id: number }) => Response.json({ jsonrpc: "2.0", id: b.id, result: "x".repeat(1_048_577) }), /too large/]
  ] as const)("rejects an %s", async (_name, respond, message) => {
    const call = createJsonRpcCall("https://rpc.example.test", { fetch: fakeFetch(respond) });
    await expect(call("getGenesisHash", [])).rejects.toThrow(message);
  });

  it("S6-07: refuses an RPC URL with embedded credentials without echoing them", async () => {
    // Node's own fetch error would print such a URL, password included.
    const leaked = await fetch("https://rpc-user:rpc-pass-9c1e@127.0.0.1:1/").catch((e: unknown) => String(e));
    expect(leaked).toContain("rpc-pass-9c1e");
    for (const url of ["https://rpc-user:rpc-pass-9c1e@rpc.example.test", "https://rpc-pass-9c1e@rpc.example.test", "not a url rpc-pass-9c1e"]) {
      const fetchImpl = vi.fn();
      let message = "";
      try {
        createJsonRpcCall(url, { fetch: fetchImpl });
      } catch (error) {
        message = String(error);
      }
      expect(message).toMatch(/RPC URL/);
      expect(message).not.toContain("rpc-pass-9c1e");
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("reports a node's JSON-RPC error object as JsonRpcError, and nothing else", async () => {
    const rpcError = createJsonRpcCall("https://rpc.example.test", { fetch: fakeFetch((b) =>
      Response.json({ jsonrpc: "2.0", id: b.id, error: { code: -32002, message: `Transaction simulation failed ${"x".repeat(500)}` } })) });
    const error = await rpcError("sendTransaction", []).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonRpcError);
    expect(error).toMatchObject({ method: "sendTransaction", code: -32002 });
    expect((error as JsonRpcError).rpcMessage.length).toBe(200);

    const http = createJsonRpcCall("https://rpc.example.test", { fetch: fakeFetch(() => new Response("no", { status: 503 })) });
    const transport = createJsonRpcCall("https://rpc.example.test", { fetch: async () => { throw new TypeError("fetch failed"); } });
    for (const call of [http, transport]) {
      const other = await call("sendTransaction", []).catch((e: unknown) => e);
      expect(other).toBeInstanceOf(Error);
      expect(other).not.toBeInstanceOf(JsonRpcError);
    }
  });
});

describe("S3-04 narrow transfer construction", () => {
  it("builds exactly transferChecked plus the agreement memo, paid and signed only by the payer", () => {
    const bytes = compileSettlementMessage(intent());
    const message = getCompiledTransactionMessageDecoder().decode(bytes);
    if (message.version !== 0) throw new Error("expected a v0 message");
    const keys = message.staticAccounts;
    expect(keys[0]).toBe(PAYER);
    expect(message.header).toEqual({ numSignerAccounts: 1, numReadonlySignerAccounts: 0, numReadonlyNonSignerAccounts: 3 });
    expect(message.instructions).toHaveLength(2);
    const [transfer, memo] = message.instructions;
    expect(keys[transfer?.programAddressIndex ?? -1]).toBe(TOKEN_PROGRAM_ID);
    expect(transfer?.accountIndices?.map((i) => keys[i])).toEqual([SOURCE, MINT, RECIPIENT_ACCOUNT, PAYER]);
    // Same bytes as the Devnet S0-08 transfer decoded by `solana confirm -v`: 2500000 at 6 decimals.
    expect(Array.from(transfer?.data ?? [])).toEqual([12, 160, 37, 38, 0, 0, 0, 0, 0, 6]);
    expect(keys[memo?.programAddressIndex ?? -1]).toBe(SPL_MEMO_PROGRAM_ID);
    expect(getUtf8Decoder().decode(memo?.data ?? new Uint8Array())).toBe(agreementMemo(hashAgreement(agreement()).hash));
    expect(inspectSettlementMessage(bytes, intent())).toEqual([]);
    expect(() => assertNarrowSettlementMessage(bytes, intent())).not.toThrow();
  });

  it("produces the same bytes as an independently built narrow message", () => {
    expect(compileSettlementMessage(intent())).toEqual(customMessage(narrowInstructions()));
    expect(buildSettlementMessage(intent()).instructions).toHaveLength(2);
  });

  it.each([
    ["amount", { amount: "2500001" }],
    ["recipient token account", { recipientTokenAccount: OTHER }],
    ["recipient owner", { recipientOwner: OTHER }],
    ["mint", { mint: OTHER }],
    ["decimals", { decimals: 9 }],
    ["source account", { sourceTokenAccount: OTHER }],
    ["payer", { payer: OTHER }]
  ] as const)("rejects bytes signed for different %s terms", (_name, payment) => {
    const bytes = compileSettlementMessage(intent());
    expect(inspectSettlementMessage(bytes, intent(payment)).length).toBeGreaterThan(0);
  });

  it("rejects a memo for another agreement and a different blockhash", () => {
    const bytes = compileSettlementMessage(intent());
    const otherNonce = { ...intent(), agreement: { ...agreement(), agreementNonce: "ef".repeat(32) } };
    expect(inspectSettlementMessage(bytes, otherNonce)).toContain("memo differs from the agreement hash memo");
    expect(inspectSettlementMessage(customMessage(narrowInstructions(), { hash: addr(10) }), intent()))
      .toContain("blockhash differs from the approved lifetime");
  });

  it("rejects the memo client's default program", () => {
    const failures = inspectSettlementMessage(customMessage(narrowInstructions({ memoProgram: address(MEMO_PROGRAM_ADDRESS) })), intent());
    expect(failures).toContain("second instruction is not the SPL Memo program");
  });

  it("rejects an unchecked transfer, a different amount, and a different decimals value", () => {
    const { hash } = hashAgreement(agreement());
    const unchecked = customMessage([
      getTransferInstruction({ source: SOURCE, destination: RECIPIENT_ACCOUNT, authority: PAYER, amount: 2_500_000n }),
      getAddMemoInstruction({ memo: agreementMemo(hash) }, { programAddress: SPL_MEMO_PROGRAM_ID })
    ]);
    expect(inspectSettlementMessage(unchecked, intent()).length).toBeGreaterThan(0);
    expect(inspectSettlementMessage(customMessage(narrowInstructions({ amount: 2_500_001n })), intent()))
      .toContain("transfer is not transferChecked of 2500000 at 6 decimals");
    expect(inspectSettlementMessage(customMessage(narrowInstructions({ decimals: 5 })), intent()))
      .toContain("transfer is not transferChecked of 2500000 at 6 decimals");
  });

  it("rejects extra instructions, extra signers, reordered instructions, and a missing memo", () => {
    const [transfer, memo] = narrowInstructions();
    if (!transfer || !memo) throw new Error("fixture");
    const second = getTransferCheckedInstruction({ source: SOURCE, mint: MINT, destination: OTHER, authority: PAYER, amount: 1n, decimals: 6 });
    expect(inspectSettlementMessage(customMessage([transfer, memo, second]), intent()))
      .toEqual(expect.arrayContaining([`unexpected account ${OTHER}`, "expected exactly 2 instructions, found 3"]));
    const signedMemo = getAddMemoInstruction({ memo: agreementMemo(hashAgreement(agreement()).hash), signers: [createNoopSigner(OTHER)] },
      { programAddress: SPL_MEMO_PROGRAM_ID });
    expect(inspectSettlementMessage(customMessage([transfer, signedMemo]), intent())).toContain("only the payer may sign");
    expect(inspectSettlementMessage(customMessage([memo, transfer]), intent()))
      .toEqual(expect.arrayContaining(["first instruction is not the SPL Token program", "second instruction is not the SPL Memo program"]));
    expect(inspectSettlementMessage(customMessage([transfer]), intent())).toContain("expected exactly 2 instructions, found 1");
  });

  it("rejects another fee payer, legacy messages, and bytes that do not decode", () => {
    expect(inspectSettlementMessage(customMessage(narrowInstructions(), { payer: OTHER }), intent()))
      .toEqual(expect.arrayContaining([`fee payer ${OTHER}, expected ${PAYER}`]));
    expect(inspectSettlementMessage(customMessage(narrowInstructions(), { version: "legacy" }), intent()))
      .toEqual(["message version legacy, expected 0"]);
    expect(inspectSettlementMessage(new Uint8Array([1, 2, 3]), intent())).toEqual(["message bytes do not decode as a transaction message"]);
  });

  it("refuses expired terms, invalid agreements, and invalid blockhashes before building", () => {
    const expired = intent({}, { now: new Date("2026-12-05T15:00:00Z") });
    expect(() => compileSettlementMessage(expired)).toThrow(SettlementCheckError);
    expect(inspectSettlementMessage(compileSettlementMessage(intent()), expired)).toEqual(["payment terms expired at 2026-12-05T15:00:00Z"]);
    expect(() => compileSettlementMessage(intent({ amount: "0" }))).toThrow();
    expect(() => compileSettlementMessage(intent({ sourceTokenAccount: RECIPIENT_ACCOUNT }))).toThrow(SettlementCheckError);
    expect(() => compileSettlementMessage(intent({}, { lifetime: { blockhash: "not-a-hash", lastValidBlockHeight: 1n } }))).toThrow();
    expect(() => assertNarrowSettlementMessage(new Uint8Array([0]), intent())).toThrow(SettlementCheckError);
  });
});
