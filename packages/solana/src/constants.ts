import { DEVNET_GENESIS_HASH, TOKEN_PROGRAM } from "@aetherx/protocol";
import { LEGACY_MEMO_PROGRAM_ADDRESS_V3 } from "@solana-program/memo";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { address } from "@solana/kit";
import type { Address } from "@solana/kit";

/**
 * Full Devnet genesis hash as returned by `getGenesisHash`. The protocol's
 * `DEVNET_GENESIS_HASH` (carried in agreements) is its 32-character CAIP-2
 * prefix; see knowledgebase/stack-pins.md, change 2.
 */
export const DEVNET_GENESIS_HASH_FULL = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

/** Original SPL Token program (not Token-2022). */
export const TOKEN_PROGRAM_ID: Address = address(TOKEN_PROGRAM);

/**
 * SPL Memo program used for agreement references. `@solana-program/memo`
 * defaults to a different program, so every memo instruction passes this
 * address explicitly (stack-pins.md, change 3).
 */
export const SPL_MEMO_PROGRAM_ID: Address = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

/** System program: the owner of an ordinary fee-payer account. */
export const SYSTEM_PROGRAM_ID: Address = address("11111111111111111111111111111111");

export const AGREEMENT_MEMO_PREFIX = "aetherx:v1:";

// Fail at import if a pinned package or protocol constant drifts from what S0-08 verified.
if (!DEVNET_GENESIS_HASH_FULL.startsWith(DEVNET_GENESIS_HASH)) {
  throw new Error("DEVNET_GENESIS_HASH is not the prefix of the full Devnet genesis hash");
}
if (TOKEN_PROGRAM_ADDRESS !== TOKEN_PROGRAM_ID) {
  throw new Error("@solana-program/token targets an unexpected token program");
}
if (LEGACY_MEMO_PROGRAM_ADDRESS_V3 !== SPL_MEMO_PROGRAM_ID) {
  throw new Error("@solana-program/memo no longer exports the SPL Memo address");
}

/** `aetherx:v1:<agreement hash>`; the hash must be lowercase SHA-256 hex. */
export function agreementMemo(agreementHash: string): string {
  if (!/^[a-f0-9]{64}$/.test(agreementHash)) throw new Error("Agreement hash must be 64 lowercase hex characters");
  return `${AGREEMENT_MEMO_PREFIX}${agreementHash}`;
}

/** Thrown when a settlement must not proceed; lists every reason found. */
export class SettlementCheckError extends Error {
  constructor(readonly failures: readonly string[]) {
    super(`Settlement blocked: ${failures.join("; ")}`);
    this.name = "SettlementCheckError";
  }
}
