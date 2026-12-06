/**
 * S6-09: the `pnpm preflight` script end to end, `--offline` (no Devnet, no
 * database, no model call): env files with distinctive fake secrets give a
 * value-free report and the right exit code. Needs the compiled packages
 * (`pnpm test` builds first). A provider check uses a closed loopback port.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEVNET_GENESIS_HASH } from "@aetherx/protocol";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SECRETS = ["db-secret-7f3a", "model-secret-9c1e", "secret-credential-4b8d", "rpc-secret-2d6f"];
const API_ENV = [
  "DATABASE_URL=postgresql://api_role:db-secret-7f3a@127.0.0.1:5432/aetherx",
  "OPENAI_API_KEY=sk-test-model-secret-9c1e",
  "OPENAI_MODEL=test-model-2026",
  "OPENAI_CHAT_COMPLETIONS_URL=https://supernovadevs.services.ai.azure.com/openai/v1/chat/completions",
  "LLM_TIMEOUT_MS=30000",
  "LLM_MAX_OUTPUT_TOKENS=1500",
  "DEMO_CREDENTIAL=demo-secret-credential-4b8d",
  "SOLANA_NETWORK=devnet",
  "SOLANA_RPC_URL=https://rpc.example.test/?api-key=rpc-secret-2d6f",
  `SOLANA_GENESIS_HASH=${DEVNET_GENESIS_HASH}`,
  "SOLANA_TEST_MINT=11111111111111111111111111111111"
].join("\n");

let dir: string;

interface Report { exitCode: number; results: { name: string; status: string; detail: string }[] }

function run(apiEnv: string, mode: number, extra: string[] = []): { status: number | null; report: Report; output: string } {
  const path = join(dir, `api-${mode.toString(8)}.env`);
  writeFileSync(path, apiEnv);
  chmodSync(path, mode);
  const env: Record<string, string> = {
    PATH: process.env["PATH"] ?? "",
    AETHERX_API_ENV_FILE: path,
    AETHERX_SERVICE_AGENT_ENV_FILE: join(dir, "absent-service-agent.env"),
    AETHERX_PAYMENT_WORKER_ENV_FILE: join(dir, "absent-payment-worker.env")
  };
  const child = spawnSync(process.execPath, ["scripts/preflight.mjs", "--offline", "--json", ...extra], { cwd: ROOT, env, encoding: "utf8", timeout: 20_000 });
  const output = `${child.stdout}${child.stderr}`;
  return { status: child.status, report: JSON.parse(child.stdout) as Report, output };
}

const statusOf = (report: Report, name: string) => report.results.find((r) => r.name === name)?.status;

describe("S6-09 preflight script (--offline)", () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "aetherx-preflight-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("passes valid owner-only configuration, skipping what is not configured, without printing values", () => {
    const { status, report, output } = run(API_ENV, 0o600);
    expect(status).toBe(0);
    expect(report.exitCode).toBe(0);
    expect(statusOf(report, "config.api")).toBe("ok");
    expect(statusOf(report, "config.service-agent")).toBe("skip");
    expect(statusOf(report, "database")).toBe("skip");
    expect(statusOf(report, "network.devnet")).toBe("skip");
    expect(statusOf(report, "model.config")).toBe("ok");
    expect(statusOf(report, "model.call")).toBe("skip");
    for (const secret of SECRETS) expect(output).not.toContain(secret);
  });

  it("fails a group-readable or invalid file with exit code 1, still without values", () => {
    const readable = run(API_ENV, 0o644);
    expect(readable.status).toBe(1);
    expect(readable.report.results.find((r) => r.name === "config.api")?.detail).toContain("chmod 600");
    const invalid = run(API_ENV.replace("SOLANA_NETWORK=devnet", "SOLANA_NETWORK=mainnet"), 0o600);
    expect(invalid.status).toBe(1);
    expect(statusOf(invalid.report, "config.api")).toBe("fail");
    for (const secret of SECRETS) expect(readable.output + invalid.output).not.toContain(secret);
  });

  it("fails an unreachable provider and refuses a model call when the model settings are invalid", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const { status, report } = run(API_ENV.replace("OPENAI_API_KEY=sk-test-model-secret-9c1e", "OPENAI_API_KEY=REPLACE_ME"), 0o600,
      ["--provider", `http://127.0.0.1:${port}/a2a`, "--model-call"]);
    expect(status).toBe(1);
    expect(report.results.find((r) => r.name === "provider.1")).toMatchObject({ status: "fail", detail: expect.stringContaining("ECONNREFUSED") as unknown });
    expect(report.results.find((r) => r.name === "model.call")).toMatchObject({ status: "fail", detail: "not attempted: the model configuration did not pass" });
  });

  it("refuses unknown options and malformed amounts with exit code 2", () => {
    for (const args of [["--unknown"], ["--min-tokens", "1.5"]]) {
      const child = spawnSync(process.execPath, ["scripts/preflight.mjs", ...args], { cwd: ROOT, env: { PATH: process.env["PATH"] ?? "" }, encoding: "utf8" });
      expect(child.status, args.join(" ")).toBe(2);
    }
  });
});
