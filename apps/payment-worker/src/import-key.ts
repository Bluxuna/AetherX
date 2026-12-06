/**
 * SC-38 operator-invoked conversion of an EXISTING Devnet payer key.
 * No wallet creation or network call. Never imported by API/provider/web.
 */
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, sep } from "node:path";
import { parseEnv } from "node:util";
import { createKeyPairSignerFromBytes, getBase58Encoder } from "@solana/kit";

export async function importExistingDevnetKey(options: {
  sourceEnvFile: string; outputFile: string; repositoryRoot: string; expectedPayer: string;
}): Promise<string> {
  let bytes: Uint8Array | undefined;
  try {
    if (!isAbsolute(options.sourceEnvFile) || !isAbsolute(options.outputFile) ||
      !lstatSync(options.sourceEnvFile).isFile() || statSync(options.sourceEnvFile).size > 32_768 ||
      (statSync(options.sourceEnvFile).mode & 0o077) !== 0) throw new Error("Invalid source");
    const root = realpathSync(options.repositoryRoot);
    const source = realpathSync(options.sourceEnvFile);
    if (source.startsWith(root + sep)) execFileSync("git", ["check-ignore", "-q", "--", source], { cwd: root, stdio: "ignore" });
    const parent = realpathSync(dirname(options.outputFile));
    if (parent === root || parent.startsWith(root + sep)) throw new Error("Output must be outside repository");
    const secret = parseEnv(readFileSync(source, "utf8"))["DEVNET_PAYER_SECRET_KEY"];
    if (!secret) throw new Error("Missing existing key");
    if (secret.trim().startsWith("[")) {
      const array: unknown = JSON.parse(secret);
      if (!Array.isArray(array) || array.length !== 64 ||
        !array.every((value) => Number.isInteger(value) && value >= 0 && value <= 255)) throw new Error("Invalid key array");
      bytes = Uint8Array.from(array);
    } else {
      bytes = Uint8Array.from(getBase58Encoder().encode(secret.trim()));
    }
    if (bytes.length !== 64) throw new Error("Invalid key length");
    const signer = await createKeyPairSignerFromBytes(bytes);
    if (signer.address !== options.expectedPayer) throw new Error("Wrong payer");
    // Never overwrite an existing key or follow an existing output symlink.
    writeFileSync(options.outputFile, JSON.stringify([...bytes]), { mode: 0o600, flag: "wx" });
    return signer.address;
  } catch {
    throw new Error("Key import refused: require an owner-only private source, matching existing Devnet payer, and a new output file outside the repository");
  } finally { bytes?.fill(0); }
}
