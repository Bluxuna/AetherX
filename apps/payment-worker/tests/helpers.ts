/**
 * Offline helpers. Keys are generated per test run in a temporary directory
 * outside the repository and deleted afterwards; no key is a fixture.
 */
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVNET_GENESIS_HASH_FULL, SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@aetherx/solana";
import type { RawAccount, SettlementSnapshot } from "@aetherx/solana";
import type { Agreement } from "@aetherx/protocol";
import { agreementFixture } from "@aetherx/test-support";
import { AccountState, getMintEncoder, getTokenEncoder } from "@solana-program/token";
import { getAddressDecoder } from "@solana/kit";
import type { Address } from "@solana/kit";

export const addr = (n: number): Address => getAddressDecoder().decode(new Uint8Array(32).fill(n));
export const SOURCE = addr(2);
export const MINT = addr(3);
export const RECIPIENT_OWNER = addr(4);
export const RECIPIENT_ACCOUNT = addr(5);
export const OTHER = addr(6);
export const BLOCKHASH = addr(9);
export const NOW = new Date("2026-12-05T14:30:00Z");

/** Fresh Ed25519 keypair as solana-keygen JSON bytes (private half then public half). */
export function keypairBytes(): { bytes: number[]; address: Address } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const d = Buffer.from(privateKey.export({ format: "jwk" }).d ?? "", "base64url");
  const x = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  return { bytes: [...d, ...x], address: getAddressDecoder().decode(x) };
}

export interface TempKey { dir: string; path: string; address: Address; cleanup(): void }

/** Writes a fresh key file (mode 0600 unless given) into a new temporary directory. */
export function tempKeyFile(contents?: string, mode = 0o600): TempKey {
  const dir = mkdtempSync(join(tmpdir(), "aetherx-worker-test-"));
  const path = join(dir, "payment-key.json");
  const key = keypairBytes();
  writeFileSync(path, contents ?? JSON.stringify(key.bytes), { mode });
  chmodSync(path, mode);
  return { dir, path, address: key.address, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function agreementFor(payer: string, payment: Partial<Agreement["payment"]> = {}): Agreement {
  const base = agreementFixture();
  return {
    ...base,
    payment: {
      ...base.payment,
      mint: MINT, payer, sourceTokenAccount: SOURCE,
      recipientOwner: RECIPIENT_OWNER, recipientTokenAccount: RECIPIENT_ACCOUNT,
      ...payment
    }
  };
}

export function tokenAccount(owner: Address, amount: bigint): RawAccount {
  const data = Uint8Array.from(getTokenEncoder().encode({
    mint: MINT, owner, amount, delegate: null, state: AccountState.Initialized,
    isNative: null, delegatedAmount: 0n, closeAuthority: null
  }));
  return { owner: TOKEN_PROGRAM_ID, lamports: 2_039_280n, executable: false, data };
}

export function snapshotFor(payer: Address, overrides: Partial<SettlementSnapshot> = {}): SettlementSnapshot {
  const mint = Uint8Array.from(getMintEncoder().encode({
    mintAuthority: payer, supply: 10_000_000n, decimals: 6, isInitialized: true, freezeAuthority: null
  }));
  return {
    genesisHash: DEVNET_GENESIS_HASH_FULL,
    payer: { owner: SYSTEM_PROGRAM_ID, lamports: 997_935_300n, executable: false, data: new Uint8Array() },
    mint: { owner: TOKEN_PROGRAM_ID, lamports: 1_461_600n, executable: false, data: mint },
    source: tokenAccount(payer, 7_500_000n),
    destination: tokenAccount(RECIPIENT_OWNER, 0n),
    ...overrides
  };
}

export const signerPolicy = {
  allowedMint: MINT,
  approvedDestinations: [{ recipientOwner: RECIPIENT_OWNER, recipientTokenAccount: RECIPIENT_ACCOUNT }],
  minPayerLamports: 5_000_000n
};

export const lifetime = { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000n };
