import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validateReplyFixtureEnvironment } from "./fixture-settings.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const url = "postgresql://postgres@127.0.0.1:55432/postgres";
const valid = { AETHERX_AGENT_REPLY_FIXTURE: "1", AETHERX_TEST_DATABASE_URL: url };
describe("reply fixture environment validation", () => {
  it("distinguishes missing opt-in from a missing database URL", () => {
    expect(() => validateReplyFixtureEnvironment({})).toThrow("Run pnpm agent:reply:fixture");
    expect(() => validateReplyFixtureEnvironment({ AETHERX_AGENT_REPLY_FIXTURE: "1" })).toThrow("Missing AETHERX_TEST_DATABASE_URL");
  });
  it("accepts only PostgreSQL on a loopback host", () => {
    for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
      expect(() => validateReplyFixtureEnvironment({ ...valid, AETHERX_TEST_DATABASE_URL: `postgresql://postgres@${host}/postgres` })).not.toThrow();
    }
    expect(() => validateReplyFixtureEnvironment({ ...valid, AETHERX_TEST_DATABASE_URL: "invalid" })).toThrow("Invalid");
    expect(() => validateReplyFixtureEnvironment({ ...valid, AETHERX_TEST_DATABASE_URL: "https://localhost" })).toThrow("postgres://");
    expect(() => validateReplyFixtureEnvironment({ ...valid, AETHERX_TEST_DATABASE_URL: "postgresql://postgres@remote.example/postgres" })).toThrow("loopback");
  });
  it("rejects live environment families without exposing their values", () => {
    expect(() => validateReplyFixtureEnvironment({ ...valid, OPENAI_API_KEY: "private-value" })).toThrow("must not receive live");
    try { validateReplyFixtureEnvironment({ ...valid, AETHERX_TEST_DATABASE_URL: "postgresql://postgres:private-value@remote.example/postgres" }); }
    catch (error) { expect(String(error)).not.toContain("private-value"); }
  });
  it("loads synthetic env-file settings before validating, without starting services", () => {
    const directory = mkdtempSync(join(tmpdir(), "aetherx-reply-env-"));
    const file = join(directory, ".env.agent-reply");
    try {
      writeFileSync(file, `AETHERX_AGENT_REPLY_FIXTURE=1\nAETHERX_TEST_DATABASE_URL=${url}\n`, { mode: 0o600 });
      const result = spawnSync(process.execPath, [
        `--env-file-if-exists=${file}`, "--import", "tsx", "--input-type=module", "--eval",
        `import { validateReplyFixtureEnvironment } from "./apps/agent-record-worker/tests/fixture-settings.ts";
         validateReplyFixtureEnvironment(process.env); console.log("reply fixture settings ready");`
      ], { cwd: root, env: { AETHERX_AGENT_REPLY_FIXTURE: "1" }, encoding: "utf8", timeout: 5000 });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe("reply fixture settings ready");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  it("lets explicit shell settings work even without an env file", () => {
    const directory = mkdtempSync(join(tmpdir(), "aetherx-reply-env-"));
    try {
      const result = spawnSync(process.execPath, [
        `--env-file-if-exists=${join(directory, "missing.env")}`, "--import", "tsx", "--input-type=module", "--eval",
        `import { validateReplyFixtureEnvironment } from "./apps/agent-record-worker/tests/fixture-settings.ts";
         validateReplyFixtureEnvironment(process.env);`
      ], { cwd: root, env: valid, encoding: "utf8", timeout: 5000 });
      expect(result.status, result.stderr).toBe(0);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  it("confines private fixture settings loading to opt-in fixture commands", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(manifest.scripts["agent:reply:fixture"]).toContain("AETHERX_AGENT_REPLY_FIXTURE=1 node --env-file-if-exists=.env.agent-reply");
    for (const name of ["test", "test:e2e", "typecheck", "lint", "build"]) {
      expect(manifest.scripts[name]).not.toContain(".env.dashboard");
      expect(manifest.scripts[name]).not.toContain(".env.agent-reply");
    }
  });
});
