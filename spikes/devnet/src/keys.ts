/**
 * Devnet-only test keypairs for the S0-08 spike. Keys live outside the
 * repository (default `~/.aetherx-devnet`), use the 64-byte solana-keygen JSON
 * format, and are never printed. Only public addresses leave this module.
 */
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import type { KeyPairSigner } from "@solana/kit";

const REPO_ROOT = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));

/** Resolves the key directory and refuses any location inside the repository. */
export function keyDirectory(subdirectory?: string): string {
  const root = resolve(process.env["AETHERX_DEVNET_KEY_DIR"] ?? join(homedir(), ".aetherx-devnet"));
  const dir = subdirectory ? join(root, subdirectory) : root;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const real = realpathSync(dir);
  if (real === REPO_ROOT || real.startsWith(REPO_ROOT + sep)) {
    throw new Error("Refusing to store Devnet keys inside the repository");
  }
  chmodSync(real, 0o700);
  return real;
}

function newSecretKeyBytes(): number[] {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const d = privateKey.export({ format: "jwk" }).d;
  const x = publicKey.export({ format: "jwk" }).x;
  if (!d || !x) throw new Error("Key export failed");
  return [...Buffer.from(d, "base64url"), ...Buffer.from(x, "base64url")];
}

/** Loads a keypair file, creating it with mode 0600 if it does not exist. */
export async function loadOrCreateSigner(dir: string, name: string): Promise<{ signer: KeyPairSigner; created: boolean }> {
  const path = join(dir, `${name}.json`);
  let created = false;
  if (!existsSync(path)) {
    writeFileSync(path, JSON.stringify(newSecretKeyBytes()), { mode: 0o600, flag: "wx" });
    created = true;
  }
  if ((statSync(path).mode & 0o077) !== 0) {
    throw new Error(`${name} key file is readable by other users; expected mode 0600`);
  }
  const bytes = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!Array.isArray(bytes) || bytes.length !== 64 || !bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
    throw new Error(`${name} key file is not a 64-byte keypair`);
  }
  return { signer: await createKeyPairSignerFromBytes(Uint8Array.from(bytes as number[])), created };
}

/** Public spike state (addresses and signatures only). */
export interface SpikeState { mint?: string; setupSignature?: string }

export function readState(dir: string): SpikeState {
  const path = join(dir, "state.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as SpikeState : {};
}

export function writeState(dir: string, state: SpikeState): void {
  writeFileSync(join(dir, "state.json"), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}
