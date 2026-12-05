import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PaymentKeyError, loadPaymentKey } from "../src/index.js";
import { keypairBytes, tempKeyFile } from "./helpers.js";
import type { TempKey } from "./helpers.js";

const created: TempKey[] = [];
function key(contents?: string, mode?: number): TempKey {
  const k = tempKeyFile(contents, mode);
  created.push(k);
  return k;
}
afterEach(() => {
  while (created.length) created.pop()?.cleanup();
});

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a rejection");
}

describe("S3-03 payment key loading", () => {
  it("loads a 0600 or 0400 solana-keygen file into a non-extractable signer", async () => {
    const k = key();
    const signer = await loadPaymentKey(k.path);
    expect(signer.address).toBe(k.address);
    expect(signer.keyPair.privateKey.extractable).toBe(false);
    const readOnly = key(undefined, 0o400);
    await expect(loadPaymentKey(readOnly.path)).resolves.toMatchObject({ address: readOnly.address });
  });

  it("follows a symlink only to a valid file outside the repository", async () => {
    const k = key();
    const link = join(k.dir, "link.json");
    symlinkSync(k.path, link);
    await expect(loadPaymentKey(link)).resolves.toMatchObject({ address: k.address });
  });

  it.each([
    ["a relative path", () => "payment-key.json", /path must be absolute/],
    ["a missing file", () => join(key().dir, "missing.json"), /does not exist/],
    ["a directory", () => { const dir = join(key().dir, "d"); mkdirSync(dir, { mode: 0o700 }); return dir; }, /not a regular file/],
    ["a group-readable file", () => key(undefined, 0o640).path, /readable by group or others/],
    ["a world-readable file", () => key(undefined, 0o644).path, /readable by group or others/],
    ["an oversized file", () => key(" ".repeat(2048)).path, /too large/],
    ["non-JSON contents", () => key("not json").path, /not a JSON keypair/],
    ["a 32-byte array", () => key(JSON.stringify(keypairBytes().bytes.slice(0, 32))).path, /64-byte keypair/],
    ["an out-of-range byte", () => key(JSON.stringify([...keypairBytes().bytes.slice(0, 63), 256])).path, /64-byte keypair/],
    ["mismatched halves", () => key(JSON.stringify([...keypairBytes().bytes.slice(0, 32), ...keypairBytes().bytes.slice(32)])).path, /do not form a valid Ed25519 keypair/]
  ])("refuses %s", async (_name, path, message) => {
    const error = await rejection(loadPaymentKey(path()));
    expect(error).toBeInstanceOf(PaymentKeyError);
    expect(error.message).toMatch(message);
  });

  it("refuses a key inside the repository, directly or through a symlink", async () => {
    const k = key();
    expect((await rejection(loadPaymentKey(k.path, k.dir))).message).toMatch(/inside the repository/);
    const outside = key();
    const link = join(outside.dir, "into-repo.json");
    symlinkSync(k.path, link);
    expect((await rejection(loadPaymentKey(link, k.dir))).message).toMatch(/inside the repository/);
  });

  it("never puts the path or key bytes into an error message", async () => {
    const bytes = keypairBytes().bytes;
    const k = key(JSON.stringify([...bytes.slice(0, 32), ...keypairBytes().bytes.slice(32)]));
    const errors = [
      await rejection(loadPaymentKey(k.path)),
      await rejection(loadPaymentKey(key(JSON.stringify(bytes), 0o644).path))
    ];
    for (const error of errors) {
      expect(error.message).not.toContain(k.dir);
      expect(error.message).not.toContain(JSON.stringify(bytes.slice(0, 8)).slice(1, -1));
    }
  });

  it("keeps working when the file is replaced by a valid key later", async () => {
    const k = key("[]");
    await expect(loadPaymentKey(k.path)).rejects.toThrow(PaymentKeyError);
    const fresh = keypairBytes();
    writeFileSync(k.path, JSON.stringify(fresh.bytes), { mode: 0o600 });
    await expect(loadPaymentKey(k.path)).resolves.toMatchObject({ address: fresh.address });
  });
});
