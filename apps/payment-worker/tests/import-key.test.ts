import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { importExistingDevnetKey } from "../src/import-key.js";
import { tempKeyFile } from "./helpers.js";
import { getBase58Decoder } from "@solana/kit";

describe("operator-approved existing Devnet key conversion (offline ephemeral keys)", () => {
  it("copies only the matching existing payer, keeps bytes exact and refuses overwrites", async () => {
    const temp = tempKeyFile();
    const env = join(temp.dir, "source.env");
    const output = join(temp.dir, "new-key.json");
    const bytes = readFileSync(temp.path, "utf8");
    writeFileSync(env, `DEVNET_PAYER_SECRET_KEY=${bytes}\n`, { mode: 0o600 });
    const options = { sourceEnvFile: env, outputFile: output,
      repositoryRoot: fileURLToPath(new URL("../../../", import.meta.url)), expectedPayer: temp.address };
    try {
      expect(await importExistingDevnetKey(options)).toBe(temp.address);
      expect(readFileSync(output, "utf8")).toBe(bytes);
      await expect(importExistingDevnetKey(options)).rejects.toThrow("refused");
    } finally { temp.cleanup(); }
  });
  it("rejects a different payer and an insecure source without printing key bytes", async () => {
    const temp = tempKeyFile();
    const env = join(temp.dir, "source.env");
    const bytes = readFileSync(temp.path, "utf8");
    writeFileSync(env, `DEVNET_PAYER_SECRET_KEY=${bytes}\n`, { mode: 0o644 });
    try {
      await expect(importExistingDevnetKey({ sourceEnvFile: env, outputFile: join(temp.dir, "new-key.json"),
        repositoryRoot: fileURLToPath(new URL("../../../", import.meta.url)), expectedPayer: "wrong-payer" })).rejects.toThrow("owner-only");
      chmodSync(env, 0o600);
      await expect(importExistingDevnetKey({ sourceEnvFile: env, outputFile: join(temp.dir, "new-key.json"),
        repositoryRoot: fileURLToPath(new URL("../../../", import.meta.url)), expectedPayer: "wrong-payer" })).rejects.toThrow("matching");
    } finally { temp.cleanup(); }
  });
  it("converts base58 env keys without exposing them and refuses repository output", async () => {
    const temp = tempKeyFile();
    const env = join(temp.dir, "source.env");
    const bytes = JSON.parse(readFileSync(temp.path, "utf8")) as number[];
    const secret = getBase58Decoder().decode(Uint8Array.from(bytes));
    writeFileSync(env, `DEVNET_PAYER_SECRET_KEY=${secret}\n`, { mode: 0o600 });
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    try {
      await expect(importExistingDevnetKey({ sourceEnvFile: env, outputFile: join(root, "must-not-write.keypair.json"),
        repositoryRoot: root, expectedPayer: temp.address })).rejects.toThrow("outside");
      await importExistingDevnetKey({ sourceEnvFile: env, outputFile: join(temp.dir, "converted.json"), repositoryRoot: root, expectedPayer: temp.address });
      expect(JSON.parse(readFileSync(join(temp.dir, "converted.json"), "utf8"))).toEqual(bytes);
    } finally { temp.cleanup(); }
  });
});
