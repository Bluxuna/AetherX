/**
 * Devnet-only test keypairs for the S0-08 spike. Secrets live in
 * `spikes/devnet/.env` (mode 0600, ignored by git; see `.env.example`) as
 * base58 64-byte secret keys, the format wallets such as Phantom import.
 * The file is parsed here without touching `process.env`, so child processes
 * never inherit the keys. Keys are never printed; only public addresses leave
 * this module.
 */
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { createKeyPairSignerFromBytes, getBase58Decoder, getBase58Encoder } from "@solana/kit";
import type { KeyPairSigner } from "@solana/kit";

/** `spikes/devnet/.env`, next to this package's `package.json`. */
export const ENV_PATH = fileURLToPath(new URL("../.env", import.meta.url));

/** Variable prefix: `DEVNET` for Devnet, `LOCALNET` for the local-validator rehearsal. */
export type Network = "DEVNET" | "LOCALNET";
type Role = "PAYER" | "RECIPIENT";

/** Refuses to use the file unless git ignores it and only the owner can read it. */
function assertSafeEnvFile(): void {
  try {
    execFileSync("git", ["check-ignore", "-q", ENV_PATH], { stdio: "ignore" });
  } catch {
    throw new Error(`Refusing to use ${ENV_PATH}: it is not ignored by git`);
  }
  if (existsSync(ENV_PATH) && (statSync(ENV_PATH).mode & 0o077) !== 0) {
    throw new Error(`${ENV_PATH} is readable by other users; run chmod 600 on it`);
  }
}

function readEnv(): Record<string, string | undefined> {
  assertSafeEnvFile();
  return existsSync(ENV_PATH) ? parseEnv(readFileSync(ENV_PATH, "utf8")) : {};
}

/** Sets or appends `NAME=value` lines, keeping every other line and comment. */
function writeEnv(values: Record<string, string>, comment?: string): void {
  assertSafeEnvFile();
  const lines = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, "utf8").replace(/\n$/, "").split("\n") : [];
  const pending = new Map(Object.entries(values));
  const updated = lines.map((line) => {
    const name = /^([A-Z0-9_]+)=/.exec(line)?.[1];
    if (name === undefined || !pending.has(name)) return line;
    const value = pending.get(name);
    pending.delete(name);
    return `${name}=${value}`;
  });
  if (pending.size > 0) {
    if (comment) updated.push(comment);
    for (const [name, value] of pending) updated.push(`${name}=${value}`);
  }
  writeFileSync(ENV_PATH, `${updated.join("\n")}\n`, { mode: 0o600 });
  chmodSync(ENV_PATH, 0o600);
}

function newSecretKeyBytes(): Uint8Array {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const d = privateKey.export({ format: "jwk" }).d;
  const x = publicKey.export({ format: "jwk" }).x;
  if (!d || !x) throw new Error("Key export failed");
  return Uint8Array.from([...Buffer.from(d, "base64url"), ...Buffer.from(x, "base64url")]);
}

/** Loads `<NETWORK>_<ROLE>_SECRET_KEY`, creating and saving a new keypair if it is missing. */
export async function loadOrCreateSigner(
  network: Network, role: "payer" | "recipient"
): Promise<{ signer: KeyPairSigner; created: boolean }> {
  const name = `${network}_${role.toUpperCase() as Role}_SECRET_KEY`;
  const stored = readEnv()[name];
  let bytes: Uint8Array;
  let created = false;
  if (stored) {
    bytes = Uint8Array.from(getBase58Encoder().encode(stored));
    if (bytes.length !== 64) throw new Error(`${name} is not a base58 64-byte secret key`);
  } else {
    bytes = newSecretKeyBytes();
    created = true;
  }
  const signer = await createKeyPairSignerFromBytes(bytes);
  if (created) {
    writeEnv({ [name]: getBase58Decoder().decode(bytes) }, `# ${network} ${role} (address ${signer.address}), created by the spike`);
  }
  return { signer, created };
}

/** Public spike state (addresses and signatures only). */
export interface SpikeState { mint?: string; setupSignature?: string }

export function readState(network: Network): SpikeState {
  const env = readEnv();
  const mint = env[`${network}_MINT`];
  const setupSignature = env[`${network}_MINT_SETUP_SIGNATURE`];
  return { ...(mint ? { mint } : {}), ...(setupSignature ? { setupSignature } : {}) };
}

export function writeState(network: Network, state: SpikeState): void {
  writeEnv({
    ...(state.mint ? { [`${network}_MINT`]: state.mint } : {}),
    ...(state.setupSignature ? { [`${network}_MINT_SETUP_SIGNATURE`]: state.setupSignature } : {})
  }, `# ${network} test mint (public)`);
}
