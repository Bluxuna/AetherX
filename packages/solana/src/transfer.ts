/**
 * S3-04: construct the one narrow settlement message and compare every term
 * against the exact bytes that will be signed. The message holds exactly one
 * `transferChecked` of the agreed test token and one SPL Memo carrying the
 * agreement hash. No compute-budget instruction is approved yet, so any extra
 * instruction is rejected.
 *
 * Nothing here signs, holds keys, or talks to the network: the fee payer is an
 * address, and signing belongs to the isolated payment worker (S3-03, S3-05).
 */
import { hashAgreement } from "@aetherx/protocol";
import { getAddMemoInstruction } from "@solana-program/memo";
import { getTransferCheckedInstruction, getTransferCheckedInstructionDataEncoder } from "@solana-program/token";
import {
  address, appendTransactionMessageInstructions, assertIsBlockhash, blockhash, compileTransactionMessage,
  createTransactionMessage, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder,
  getUtf8Encoder, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash
} from "@solana/kit";
import { SPL_MEMO_PROGRAM_ID, SettlementCheckError, TOKEN_PROGRAM_ID, agreementMemo } from "./constants.js";
import type { PaymentTerms } from "./network.js";

/** Recent blockhash lifetime obtained just before construction. */
export interface SettlementLifetime {
  blockhash: string;
  lastValidBlockHeight: bigint;
}

/** Everything a settlement message is derived from. */
export interface SettlementIntent {
  /** The accepted agreement; its hash becomes the memo and its payment terms the transfer. */
  agreement: unknown;
  lifetime: SettlementLifetime;
  /** Construction and inspection refuse expired payment terms. */
  now: Date;
}

interface Resolved {
  terms: PaymentTerms;
  agreementHash: string;
  memo: string;
}

function resolve(intent: SettlementIntent): Resolved {
  const { agreement, hash } = hashAgreement(intent.agreement);
  const terms = agreement.payment;
  assertIsBlockhash(intent.lifetime.blockhash);
  if (intent.now.getTime() >= Date.parse(terms.paymentExpiry)) {
    throw new SettlementCheckError([`payment terms expired at ${terms.paymentExpiry}`]);
  }
  if (terms.sourceTokenAccount === terms.recipientTokenAccount) {
    throw new SettlementCheckError(["source and destination token accounts are the same"]);
  }
  return { terms, agreementHash: hash, memo: agreementMemo(hash) };
}

function buildMessage({ terms, memo }: Resolved, lifetime: SettlementLifetime) {
  const payer = address(terms.payer);
  return pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(
      { blockhash: blockhash(lifetime.blockhash), lastValidBlockHeight: lifetime.lastValidBlockHeight }, m),
    (m) => appendTransactionMessageInstructions([
      getTransferCheckedInstruction({
        source: address(terms.sourceTokenAccount),
        mint: address(terms.mint),
        destination: address(terms.recipientTokenAccount),
        authority: payer,
        amount: BigInt(terms.amount),
        decimals: terms.decimals
      }, { programAddress: TOKEN_PROGRAM_ID }),
      getAddMemoInstruction({ memo }, { programAddress: SPL_MEMO_PROGRAM_ID })
    ], m)
  );
}

/** Builds the narrow settlement message (unsigned, fee payer as an address). */
export function buildSettlementMessage(intent: SettlementIntent) {
  return buildMessage(resolve(intent), intent.lifetime);
}

/** The exact message bytes the payment worker will sign. */
export function compileSettlementMessage(intent: SettlementIntent): Uint8Array {
  return Uint8Array.from(getCompiledTransactionMessageEncoder().encode(compileTransactionMessage(buildSettlementMessage(intent))));
}

function sameBytes(a: ArrayLike<number> | undefined, b: ArrayLike<number>): boolean {
  if (a === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Decodes candidate message bytes independently and compares every agreed
 * term. Returns all failures; an empty list means these bytes are exactly the
 * approved narrow transfer for this agreement and lifetime.
 */
export function inspectSettlementMessage(messageBytes: Uint8Array, intent: SettlementIntent): string[] {
  let resolved: Resolved;
  try {
    resolved = resolve(intent);
  } catch (error) {
    return error instanceof SettlementCheckError ? [...error.failures] : [`settlement intent is invalid: ${String(error)}`];
  }
  const { terms, memo } = resolved;

  let message;
  try {
    message = getCompiledTransactionMessageDecoder().decode(messageBytes);
  } catch {
    return ["message bytes do not decode as a transaction message"];
  }
  if (message.version !== 0) return [`message version ${String(message.version)}, expected 0`];
  const failures: string[] = [];
  const fail = (text: string) => failures.push(text);

  if ("addressTableLookups" in message && (message.addressTableLookups?.length ?? 0) > 0) fail("address lookup tables are not allowed");
  if (message.header.numSignerAccounts !== 1 || message.header.numReadonlySignerAccounts !== 0) {
    fail("only the payer may sign");
  }
  const keys = message.staticAccounts;
  if (keys[0] !== terms.payer) fail(`fee payer ${keys[0]}, expected ${terms.payer}`);
  if (message.lifetimeToken !== intent.lifetime.blockhash) fail("blockhash differs from the approved lifetime");

  const allowed = new Set([terms.payer, terms.sourceTokenAccount, terms.mint, terms.recipientTokenAccount, TOKEN_PROGRAM_ID, SPL_MEMO_PROGRAM_ID]);
  for (const key of keys) if (!allowed.has(key)) fail(`unexpected account ${key}`);
  if (keys.length !== allowed.size) fail(`message lists ${keys.length} accounts, expected ${allowed.size}`);

  const instructions = message.instructions;
  if (instructions.length !== 2) fail(`expected exactly 2 instructions, found ${instructions.length}`);
  const [transfer, memoInstruction] = instructions;

  if (transfer) {
    if (keys[transfer.programAddressIndex] !== TOKEN_PROGRAM_ID) fail("first instruction is not the SPL Token program");
    const accounts = (transfer.accountIndices ?? []).map((i) => keys[i]);
    const expected = [terms.sourceTokenAccount, terms.mint, terms.recipientTokenAccount, terms.payer];
    if (accounts.length !== 4 || accounts.some((a, i) => a !== expected[i])) {
      fail("transfer accounts differ from source, mint, destination, authority");
    }
    const data = Uint8Array.from(getTransferCheckedInstructionDataEncoder().encode({ amount: BigInt(terms.amount), decimals: terms.decimals }));
    if (!sameBytes(transfer.data, data)) fail(`transfer is not transferChecked of ${terms.amount} at ${terms.decimals} decimals`);
  }
  if (memoInstruction) {
    if (keys[memoInstruction.programAddressIndex] !== SPL_MEMO_PROGRAM_ID) fail("second instruction is not the SPL Memo program");
    if ((memoInstruction.accountIndices ?? []).length !== 0) fail("memo instruction must not reference accounts");
    if (!sameBytes(memoInstruction.data, Uint8Array.from(getUtf8Encoder().encode(memo)))) fail("memo differs from the agreement hash memo");
  }

  // Final guard: the bytes must be exactly what this module would build.
  const reference = Uint8Array.from(getCompiledTransactionMessageEncoder().encode(compileTransactionMessage(buildMessage(resolved, intent.lifetime))));
  if (failures.length === 0 && !sameBytes(messageBytes, reference)) fail("message bytes differ from the expected narrow transfer");
  return failures;
}

/** Throws `SettlementCheckError` unless the bytes are exactly the approved narrow transfer. */
export function assertNarrowSettlementMessage(messageBytes: Uint8Array, intent: SettlementIntent): void {
  const failures = inspectSettlementMessage(messageBytes, intent);
  if (failures.length > 0) throw new SettlementCheckError(failures);
}
