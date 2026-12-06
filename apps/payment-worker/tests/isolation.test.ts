/**
 * S3-03 static isolation checks: only the payment worker loads payment keys
 * or signs settlements, and the worker exposes no inbound endpoint and has no
 * model, A2A, or web dependency.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const WORKER = "apps/payment-worker";

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist") continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|mts|mjs|js|tsx)$/.test(entry)) out.push(path);
  }
  return out;
}

const productDirs = ["apps", "packages"].flatMap((top) =>
  readdirSync(join(ROOT, top)).map((name) => `${top}/${name}`)).filter((dir) => statSync(join(ROOT, dir)).isDirectory());

function manifest(dir: string): Record<string, Record<string, string> | undefined> {
  return JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
}

describe("S3-03 payment key isolation", () => {
  it("keeps key loading, the worker package, and the key path variable out of every other product package", () => {
    const offenders: string[] = [];
    for (const dir of productDirs.filter((d) => d !== WORKER)) {
      for (const file of sourceFiles(join(ROOT, dir))) {
        const text = readFileSync(file, "utf8");
        const rel = relative(ROOT, file);
        if (/@aetherx\/payment-worker|createKeyPairSignerFromBytes|createKeyPairFromBytes|loadPaymentKey|createSettlementSigner/.test(text)) offenders.push(rel);
        // Only configuration may name the key path variable (to forbid it in other processes).
        if (dir !== "packages/config" && /PAYMENT_KEY_FILE/.test(text)) offenders.push(`${rel} (PAYMENT_KEY_FILE)`);
      }
      const deps = { ...manifest(dir)["dependencies"], ...manifest(dir)["devDependencies"] };
      if ("@aetherx/payment-worker" in deps) offenders.push(`${dir}/package.json`);
    }
    expect(offenders).toEqual([]);
  });

  it("gives the worker no inbound server and no model, A2A, or web dependency", () => {
    const deps = { ...manifest(WORKER)["dependencies"], ...manifest(WORKER)["devDependencies"] };
    for (const forbidden of ["@aetherx/llm", "@aetherx/api", "@aetherx/service-agent", "@aetherx/web", "@a2a-js/sdk", "openai", "express"]) {
      expect(deps).not.toHaveProperty(forbidden);
    }
    for (const file of sourceFiles(join(ROOT, WORKER, "src"))) {
      const text = readFileSync(file, "utf8");
      expect(text, relative(ROOT, file)).not.toMatch(/from "node:(http|https|http2|net|dgram|tls)"|createServer|\.listen\(/);
    }
  });

  it("exports no generic signing function from the worker", async () => {
    const worker = await import("../src/index.js");
    expect(Object.keys(worker).sort()).toEqual(
      ["PaymentKeyError", "SettlementRefusedError", "broadcastSettlementAttempt", "confirmAttemptExpired", "createPaymentWorker", "createSettlementSigner",
        "loadPaymentKey", "paymentWorkerEnabled", "prepareSettlementAttempt", "reconcileSettlementAttempt", "recordNetworkFees",
        "verifySettlementReceipt"]);
    expect(worker.paymentWorkerEnabled).toBe(false);
  });
});
