/**
 * An in-memory stand-in for Devnet, for S3-09–S3-11 tests. It keeps landed
 * transactions by signature (sending identical bytes twice lands once, as
 * Solana's signature deduplication does), tracks token balances so each
 * successful transfer really moves the agreed amount once, and answers the
 * JSON-RPC methods the worker uses. No network is contacted.
 */
import { DEVNET_GENESIS_HASH_FULL, JsonRpcError, TOKEN_PROGRAM_ID } from "@aetherx/solana";
import type { JsonRpcCall } from "@aetherx/solana";
import { getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder } from "@solana/kit";
import { vi } from "vitest";
import { signatureOfWire } from "../src/wire.js";
import { MINT, NOW, RECIPIENT_ACCOUNT, RECIPIENT_OWNER, SOURCE } from "./helpers.js";

type Commitment = "processed" | "confirmed" | "finalized";
const RANK: Record<Commitment, number> = { processed: 1, confirmed: 2, finalized: 3 };

interface Landed {
  wire: string;
  commitment: Commitment;
  err: unknown;
  fee: number;
  slot: number;
  accounts: readonly string[];
  payer: string;
  pre: { source: bigint; destination: bigint };
  post: { source: bigint; destination: bigint };
}

/** What `sendTransaction` does with the bytes it is given. */
export type SendBehaviour =
  /** Lands the transaction and returns its signature. */
  | "land"
  /** Lands the transaction, then the answer is lost (a timeout). */
  | "land-then-timeout"
  /** Never reaches the network; the answer is lost. */
  | "drop"
  /** The node refuses it (a JSON-RPC error); it never lands. */
  | "reject";

export interface FakeChain {
  readonly rpc: ReturnType<typeof vi.fn<JsonRpcCall>>;
  /** Block height at every commitment. */
  height: number;
  genesis: string;
  send: SendBehaviour;
  /** Error a landed transaction executes with (`null` = success). */
  executeWith: unknown;
  /** Runs before `sendTransaction` answers (after landing, if it lands). */
  beforeSendAnswer?: (() => Promise<void>) | undefined;
  /** Payer history for `getSignaturesForAddress`, newest first. */
  history: { signature: string; slot: number; blockTime: number; err: null }[];
  /** Lands `wire` directly at `commitment` (another worker or a resubmission). */
  land(wire: string, commitment?: Commitment): string;
  /** Raises every landed transaction to `commitment`. */
  advance(commitment: Commitment): void;
  /** Signatures of transactions that landed and moved tokens. */
  successes(): string[];
  /** Signatures of every landed transaction. */
  landed(): string[];
  /** Every distinct wire sent through `sendTransaction`. */
  sent(): string[];
  /** Source and destination token balances now. */
  balances(): { source: bigint; destination: bigint };
}

export function createFakeChain(amount: bigint, start = { source: 7_500_000n, destination: 0n }): FakeChain {
  const transactions = new Map<string, Landed>();
  const sentWires = new Set<string>();
  const balances = { ...start };
  let slot = 4_000;

  const chain: FakeChain = {
    rpc: vi.fn<JsonRpcCall>(async (method, params) => {
      switch (method) {
        case "getGenesisHash": return chain.genesis;
        case "getBlockHeight": return chain.height;
        case "sendTransaction": {
          const wire = (params as [string])[0];
          sentWires.add(wire);
          if (chain.send === "reject") throw new JsonRpcError("sendTransaction", -32002, "Transaction simulation failed");
          if (chain.send === "drop") throw new Error("fetch failed");
          const signature = chain.land(wire, "processed");
          await chain.beforeSendAnswer?.();
          if (chain.send === "land-then-timeout") throw new Error("The operation was aborted due to timeout");
          return signature;
        }
        case "getSignatureStatuses": {
          const [signatures] = params as [string[]];
          return {
            context: { slot },
            value: signatures.map((signature) => {
              const t = transactions.get(signature);
              return t ? { slot: t.slot, confirmations: null, err: t.err, status: t.err === null ? { Ok: null } : { Err: t.err }, confirmationStatus: t.commitment } : null;
            })
          };
        }
        case "getTransaction": {
          const [signature, options] = params as [string, { commitment: "confirmed" | "finalized" }];
          const t = transactions.get(signature);
          if (!t || RANK[t.commitment] < RANK[options.commitment]) return null;
          return answer(t);
        }
        case "getSignaturesForAddress": return chain.history;
        default: throw new Error(`unexpected ${method}`);
      }
    }),
    height: 900,
    genesis: DEVNET_GENESIS_HASH_FULL,
    send: "land",
    executeWith: null,
    history: [],
    land(wire, commitment = "processed") {
      const signature = signatureOfWire(wire);
      if (transactions.has(signature)) return signature;
      const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
      const accounts = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes).staticAccounts;
      const pre = { ...balances };
      if (chain.executeWith === null) {
        balances.source -= amount;
        balances.destination += amount;
      }
      slot += 1;
      transactions.set(signature, {
        wire, commitment, err: chain.executeWith, fee: 5000, slot, accounts, payer: accounts[0] ?? "", pre, post: { ...balances }
      });
      return signature;
    },
    advance(commitment) {
      for (const t of transactions.values()) if (RANK[t.commitment] < RANK[commitment]) t.commitment = commitment;
    },
    successes: () => [...transactions].filter(([, t]) => t.err === null).map(([signature]) => signature),
    landed: () => [...transactions.keys()],
    sent: () => [...sentWires],
    balances: () => ({ ...balances })
  };
  return chain;
}

function answer(t: Landed): Record<string, unknown> {
  const balance = (account: string, value: bigint) => ({
    accountIndex: t.accounts.indexOf(account), mint: MINT, owner: account === SOURCE ? t.payer : RECIPIENT_OWNER, programId: TOKEN_PROGRAM_ID,
    uiTokenAmount: { amount: value.toString(), decimals: 6, uiAmount: null, uiAmountString: "0" }
  });
  return {
    slot: t.slot,
    blockTime: Math.floor(NOW.getTime() / 1000),
    transaction: [t.wire, "base64"],
    meta: {
      err: t.err, fee: t.fee, status: t.err === null ? { Ok: null } : { Err: t.err },
      preBalances: [], postBalances: [], logMessages: [], innerInstructions: [], loadedAddresses: { writable: [], readonly: [] },
      preTokenBalances: [balance(SOURCE, t.pre.source), balance(RECIPIENT_ACCOUNT, t.pre.destination)],
      postTokenBalances: [balance(SOURCE, t.post.source), balance(RECIPIENT_ACCOUNT, t.post.destination)]
    },
    version: 0
  };
}
