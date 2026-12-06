/**
 * S3-09: verify a settlement receipt from the transaction contents.
 *
 * `fetchLandedTransaction` reads the transaction for a persisted signature from
 * an RPC that first proves it is Devnet (genesis hash), asking for finalized
 * commitment and then confirmed, in raw `base64` encoding, so the checks below
 * decode the bytes themselves instead of trusting the node's parsed view.
 *
 * `checkSettlementReceipt` then compares what landed with what was persisted
 * and agreed:
 * - identity: exactly one signature, equal to the persisted one, valid for the
 *   agreement's payer over the landed message, and the landed bytes equal the
 *   persisted bytes exactly. Anything else is an unrelated transaction;
 * - contents: the landed message is exactly the narrow settlement for the
 *   agreement and the persisted lifetime (SPL Token `transferChecked` of the
 *   agreed mint, amount, and decimals from the agreed source to the agreed
 *   destination with the payer as authority, plus the agreement memo, and
 *   nothing else), and the agreement had not expired at the block time;
 * - execution: no error, no inner instructions (no program called another),
 *   no address lookup tables, and token balances that changed only on the
 *   source and the destination, by exactly the agreed amount, in the agreed
 *   mint;
 * - commitment: the one the transaction was read at.
 *
 * A signature, memo, balance, or `sendTransaction` answer alone is never
 * proof of settlement; only a `verified` result is.
 */
import { hashAgreement } from "@aetherx/protocol";
import {
  address, getBase58Decoder, getBase58Encoder, getBase64Encoder, getCompiledTransactionMessageDecoder, getPublicKeyFromAddress,
  getTransactionDecoder, verifySignature
} from "@solana/kit";
import type { SignatureBytes } from "@solana/kit";
import { SettlementCheckError, TOKEN_PROGRAM_ID } from "./constants.js";
import { checkDevnetGenesis } from "./network.js";
import type { JsonRpcCall } from "./network.js";
import { inspectSettlementMessage } from "./transfer.js";
import type { SettlementLifetime } from "./transfer.js";

export type ReceiptCommitment = "confirmed" | "finalized";

/** One `preTokenBalances`/`postTokenBalances` entry. */
export interface TokenBalance {
  accountIndex: number;
  mint: string;
  owner: string | undefined;
  programId: string | undefined;
  /** Base units. */
  amount: bigint;
  decimals: number;
}

/** A transaction as an RPC returned it for one signature. */
export interface LandedTransaction {
  commitment: ReceiptCommitment;
  slot: bigint;
  blockTime: Date | null;
  /** Raw wire bytes as landed. */
  transactionBytes: Uint8Array;
  /** `meta.err`: `null` when the transaction executed without error. */
  error: unknown;
  feeLamports: bigint;
  preTokenBalances: TokenBalance[];
  postTokenBalances: TokenBalance[];
  innerInstructionCount: number;
  loadedAddressCount: number;
}

/** What the receipt must match: the agreement and the persisted attempt. */
export interface ReceiptExpectation {
  /** The accepted agreement exactly as stored with the job. */
  agreement: unknown;
  /** The persisted attempt's signature. */
  signature: string;
  /** The persisted attempt's base64 wire bytes. */
  wireTransaction: string;
  /** The persisted attempt's blockhash and last valid block height. */
  lifetime: SettlementLifetime;
}

/** Verified settlement facts; money as base units. Contains no transaction bytes. */
export interface SettlementReceipt {
  signature: string;
  commitment: ReceiptCommitment;
  slot: bigint;
  blockTime: Date;
  agreementHash: string;
  amount: string;
  mint: string;
  sourceTokenAccount: string;
  recipientTokenAccount: string;
  feeLamports: bigint;
}

export type ReceiptCheck =
  /** The agreed transfer executed at this commitment. */
  | { status: "verified"; receipt: SettlementReceipt }
  /** The persisted transaction itself executed and failed: no transfer, but the fee was charged. */
  | { status: "failed-on-chain"; signature: string; commitment: ReceiptCommitment; slot: bigint; feeLamports: bigint; error: string }
  /** Not the agreed settlement, or not provably so. Never settled; investigate. */
  | { status: "mismatch"; failures: string[] };

const short = (value: unknown): string => (JSON.stringify(value) ?? String(value)).slice(0, 200);
const U64 = /^(0|[1-9][0-9]{0,19})$/;
const U64_MAX = 18_446_744_073_709_551_615n;

function safeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error(`getTransaction: malformed ${label}`);
  return value;
}

function u64(value: unknown, label: string): bigint {
  if (typeof value !== "string" || !U64.test(value) || BigInt(value) > U64_MAX) throw new Error(`getTransaction: malformed ${label}`);
  return BigInt(value);
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`getTransaction: malformed ${label}`);
  return value;
}

function parseBalances(value: unknown, label: string): TokenBalance[] {
  if (!Array.isArray(value)) throw new Error(`getTransaction: malformed ${label}`);
  return value.map((entry: unknown) => {
    const e = entry as { accountIndex?: unknown; mint?: unknown; owner?: unknown; programId?: unknown; uiTokenAmount?: unknown } | null;
    const ui = e?.uiTokenAmount as { amount?: unknown; decimals?: unknown } | undefined;
    if (typeof e?.mint !== "string" || typeof ui !== "object" || ui === null) throw new Error(`getTransaction: malformed ${label}`);
    return {
      accountIndex: safeInteger(e.accountIndex, `${label} account index`),
      mint: e.mint,
      owner: optionalString(e.owner, `${label} owner`),
      programId: optionalString(e.programId, `${label} program`),
      amount: u64(ui.amount, `${label} amount`),
      decimals: safeInteger(ui.decimals, `${label} decimals`)
    };
  });
}

/**
 * Parses a `getTransaction` result (`encoding: "base64"`). `null` means the
 * node has no transaction for the signature at that commitment. Throws on
 * anything malformed.
 */
export function parseLandedTransaction(result: unknown, commitment: ReceiptCommitment): LandedTransaction | null {
  if (result === null) return null;
  const r = result as { slot?: unknown; blockTime?: unknown; transaction?: unknown; meta?: unknown } | undefined;
  if (typeof r !== "object") throw new Error("getTransaction: malformed response");
  const slot = safeInteger(r.slot, "slot");
  const blockTime = r.blockTime === null || r.blockTime === undefined ? null : new Date(safeInteger(r.blockTime, "block time") * 1000);
  if (!Array.isArray(r.transaction) || r.transaction.length !== 2 || r.transaction[1] !== "base64" || typeof r.transaction[0] !== "string") {
    throw new Error("getTransaction: malformed transaction");
  }
  const meta = r.meta as {
    err?: unknown; fee?: unknown; preTokenBalances?: unknown; postTokenBalances?: unknown; innerInstructions?: unknown; loadedAddresses?: unknown;
  } | null | undefined;
  if (typeof meta !== "object" || meta === null) throw new Error("getTransaction: malformed meta");
  // Solana reports an error as null, a string (e.g. "AccountInUse"), or an object; a missing one is malformed.
  if (meta.err !== null && typeof meta.err !== "string" && typeof meta.err !== "object") throw new Error("getTransaction: malformed error");
  const inner = meta.innerInstructions;
  if (!Array.isArray(inner)) throw new Error("getTransaction: malformed inner instructions");
  const loaded = (meta.loadedAddresses ?? { writable: [], readonly: [] }) as { writable?: unknown; readonly?: unknown };
  if (!Array.isArray(loaded.writable) || !Array.isArray(loaded.readonly)) throw new Error("getTransaction: malformed loaded addresses");
  return {
    commitment,
    slot: BigInt(slot),
    blockTime,
    transactionBytes: Uint8Array.from(getBase64Encoder().encode(r.transaction[0])),
    error: meta.err,
    feeLamports: BigInt(safeInteger(meta.fee, "fee")),
    preTokenBalances: parseBalances(meta.preTokenBalances, "pre token balances"),
    postTokenBalances: parseBalances(meta.postTokenBalances, "post token balances"),
    innerInstructionCount: inner.length,
    loadedAddressCount: loaded.writable.length + loaded.readonly.length
  };
}

/**
 * Reads the transaction for `signature` from a Devnet-verified RPC: finalized
 * if the node has it at that commitment, otherwise confirmed, otherwise
 * `null`. A non-Devnet RPC throws `SettlementCheckError` before any other call.
 */
export async function fetchLandedTransaction(call: JsonRpcCall, signature: string): Promise<LandedTransaction | null> {
  const genesis = await call("getGenesisHash", []);
  if (typeof genesis !== "string") throw new Error("getGenesisHash: malformed response");
  const network = checkDevnetGenesis(genesis);
  if (network) throw new SettlementCheckError([network]);
  for (const commitment of ["finalized", "confirmed"] as const) {
    const result = await call("getTransaction", [signature, { commitment, encoding: "base64", maxSupportedTransactionVersion: 0 }]);
    const landed = parseLandedTransaction(result, commitment);
    if (landed) return landed;
  }
  return null;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/** The identity failures: is this exactly the persisted, payer-signed transaction? */
async function identityFailures(
  landed: LandedTransaction, expected: ReceiptExpectation, payer: string
): Promise<{ failures: string[]; messageBytes?: Uint8Array }> {
  let transaction;
  try {
    transaction = getTransactionDecoder().decode(landed.transactionBytes);
  } catch {
    return { failures: ["landed bytes do not decode as a transaction"] };
  }
  const failures: string[] = [];
  const entries = Object.entries(transaction.signatures);
  if (entries.length !== 1) failures.push(`transaction has ${entries.length} signatures, expected exactly 1`);
  const [signer, signatureBytes] = entries[0] ?? [];
  if (signer !== payer) failures.push(`transaction is signed by ${String(signer)}, not the agreement payer`);
  if (!signatureBytes) {
    failures.push("payer signature is missing");
  } else {
    const landedSignature = getBase58Decoder().decode(signatureBytes);
    if (landedSignature !== expected.signature) failures.push("transaction signature differs from the persisted signature");
    const valid = await getPublicKeyFromAddress(address(payer))
      .then((key) => verifySignature(key, signatureBytes as SignatureBytes, transaction.messageBytes))
      .catch(() => false);
    if (!valid) failures.push("payer signature does not verify over the landed message");
  }
  let persisted: Uint8Array;
  try {
    persisted = Uint8Array.from(getBase64Encoder().encode(expected.wireTransaction));
  } catch {
    persisted = new Uint8Array();
  }
  if (!sameBytes(landed.transactionBytes, persisted)) failures.push("landed bytes differ from the persisted attempt");
  return { failures, messageBytes: Uint8Array.from(transaction.messageBytes) };
}

/** Compares what landed with the persisted attempt and the agreement. */
export async function checkSettlementReceipt(landed: LandedTransaction, expected: ReceiptExpectation): Promise<ReceiptCheck> {
  let agreement;
  let agreementHash: string;
  try {
    ({ agreement, hash: agreementHash } = hashAgreement(expected.agreement));
  } catch {
    return { status: "mismatch", failures: ["the stored agreement is not a valid agreement"] };
  }
  const terms = agreement.payment;
  // The signature must be canonical base58 of 64 bytes, never a free-form value.
  try {
    if (getBase58Encoder().encode(expected.signature).length !== 64) throw new Error("length");
  } catch {
    return { status: "mismatch", failures: ["persisted signature is not a 64-byte base58 signature"] };
  }

  const identity = await identityFailures(landed, expected, terms.payer);
  if (identity.failures.length > 0 || !identity.messageBytes) return { status: "mismatch", failures: identity.failures };

  const failures: string[] = [];
  if (landed.blockTime === null) failures.push("block time is unavailable");
  else failures.push(...inspectSettlementMessage(identity.messageBytes, { agreement, lifetime: expected.lifetime, now: landed.blockTime }));
  if (landed.loadedAddressCount > 0) failures.push("transaction loaded addresses from a lookup table");
  if (landed.innerInstructionCount > 0) failures.push("transaction ran inner instructions");

  if (landed.error !== null) {
    if (failures.length > 0) return { status: "mismatch", failures };
    return {
      status: "failed-on-chain", signature: expected.signature, commitment: landed.commitment, slot: landed.slot,
      feeLamports: landed.feeLamports, error: short(landed.error)
    };
  }

  // Token balance entries name accounts by their index in the message's account list (no lookup
  // tables, checked above), so map each index to the account it names.
  const keys = getCompiledTransactionMessageDecoder().decode(identity.messageBytes).staticAccounts;
  failures.push(...balanceFailures(landed, keys, terms));

  if (failures.length > 0) return { status: "mismatch", failures };
  if (landed.blockTime === null) return { status: "mismatch", failures: ["block time is unavailable"] };
  return {
    status: "verified",
    receipt: {
      signature: expected.signature, commitment: landed.commitment, slot: landed.slot, blockTime: landed.blockTime, agreementHash,
      amount: terms.amount, mint: terms.mint, sourceTokenAccount: terms.sourceTokenAccount,
      recipientTokenAccount: terms.recipientTokenAccount, feeLamports: landed.feeLamports
    }
  };
}

interface BalanceTerms { mint: string; decimals: number; amount: string; payer: string; sourceTokenAccount: string; recipientOwner: string; recipientTokenAccount: string }

function balanceFailures(landed: LandedTransaction, keys: readonly string[], terms: BalanceTerms): string[] {
  const failures: string[] = [];
  const expected = new Map([[terms.sourceTokenAccount, terms.payer], [terms.recipientTokenAccount, terms.recipientOwner]]);
  const read = (label: string, balances: TokenBalance[]): Map<string, bigint> => {
    const amounts = new Map<string, bigint>();
    for (const balance of balances) {
      const account = keys[balance.accountIndex];
      if (account === undefined || !expected.has(account)) {
        failures.push(`${label} token balance for an unexpected account ${String(account)}`);
        continue;
      }
      if (amounts.has(account)) failures.push(`${label} token balance listed twice for ${account}`);
      if (balance.mint !== terms.mint) failures.push(`${label} token balance of ${account} is in mint ${balance.mint}`);
      if (balance.decimals !== terms.decimals) failures.push(`${label} token balance of ${account} has ${balance.decimals} decimals`);
      if (balance.owner !== undefined && balance.owner !== expected.get(account)) failures.push(`${label} token balance of ${account} is owned by ${balance.owner}`);
      if (balance.programId !== undefined && balance.programId !== TOKEN_PROGRAM_ID) failures.push(`${label} token balance of ${account} is under program ${balance.programId}`);
      amounts.set(account, balance.amount);
    }
    return amounts;
  };
  const pre = read("pre", landed.preTokenBalances);
  const post = read("post", landed.postTokenBalances);
  const amount = BigInt(terms.amount);
  const change = (account: string): bigint | undefined => {
    const before = pre.get(account);
    const after = post.get(account);
    return before === undefined || after === undefined ? undefined : after - before;
  };
  const source = change(terms.sourceTokenAccount);
  const destination = change(terms.recipientTokenAccount);
  if (source === undefined) failures.push("source token balance is not reported before and after");
  else if (source !== -amount) failures.push(`source balance changed by ${source}, expected -${amount}`);
  if (destination === undefined) failures.push("destination token balance is not reported before and after");
  else if (destination !== amount) failures.push(`destination balance changed by ${destination}, expected ${amount}`);
  return failures;
}
