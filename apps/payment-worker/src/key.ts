/**
 * S3-03: loads the Devnet payment key. Only the payment worker imports this
 * module (enforced by tests/isolation.test.ts). The key file is mounted outside
 * the repository, readable by its owner only, and parsed into a
 * non-extractable signing key. Errors never include the path or contents.
 */
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import type { KeyPairSigner } from "@solana/kit";

const MAX_KEY_FILE_BYTES = 1024;

/** Repository root, resolved from this module (`apps/payment-worker/{src,dist}`). */
const REPOSITORY_ROOT = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));

export class PaymentKeyError extends Error {
  constructor(reason: string) {
    super(`Payment key rejected: ${reason}`);
    this.name = "PaymentKeyError";
  }
}

function parseKeyBytes(text: string): Uint8Array {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new PaymentKeyError("file is not a JSON keypair (solana-keygen format)");
  }
  if (!Array.isArray(parsed) || parsed.length !== 64 ||
      !parsed.every((b) => typeof b === "number" && Number.isInteger(b) && b >= 0 && b <= 255)) {
    throw new PaymentKeyError("file is not a 64-byte keypair array");
  }
  return Uint8Array.from(parsed as number[]);
}

/**
 * Reads the key file and returns a signer whose private key cannot be
 * exported. Refuses relative paths, paths inside the repository, non-regular
 * files, oversized files, and files readable by group or others.
 */
export async function loadPaymentKey(path: string, repositoryRoot: string = REPOSITORY_ROOT): Promise<KeyPairSigner> {
  if (!isAbsolute(path)) throw new PaymentKeyError("path must be absolute");
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    throw new PaymentKeyError("file does not exist or is not accessible");
  }
  const root = realpathSync(repositoryRoot);
  if (real === root || real.startsWith(root + sep)) {
    throw new PaymentKeyError("file must not be inside the repository");
  }
  const stat = statSync(real);
  if (!stat.isFile() || !lstatSync(real).isFile()) throw new PaymentKeyError("not a regular file");
  if ((stat.mode & 0o077) !== 0) throw new PaymentKeyError("file is readable by group or others; use mode 0400 or 0600");
  if (stat.size > MAX_KEY_FILE_BYTES) throw new PaymentKeyError("file is too large to be a keypair");

  const bytes = parseKeyBytes(readFileSync(real, "utf8"));
  try {
    // Non-extractable by default; Kit also checks that both halves belong together.
    return await createKeyPairSignerFromBytes(bytes);
  } catch {
    throw new PaymentKeyError("private and public halves do not form a valid Ed25519 keypair");
  } finally {
    bytes.fill(0);
  }
}
