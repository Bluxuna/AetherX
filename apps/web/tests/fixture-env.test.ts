import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const url = "postgresql://postgres@127.0.0.1:55432/postgres";

describe("S5 explicit dashboard env-file launcher", () => {
  it("loads both fixture variables and the pinned TypeScript loader without starting services", () => {
    const directory = mkdtempSync(join(tmpdir(), "aetherx-dashboard-env-"));
    const file = join(directory, ".env.dashboard");
    try {
      writeFileSync(file, `AETHERX_S5_FIXTURE=1\nAETHERX_TEST_DATABASE_URL=${url}\n`, { mode: 0o600 });
      const result = spawnSync(process.execPath, [
        `--env-file=${file}`, "--import", "tsx", "--input-type=module", "--eval",
        `import { mergeEvents } from "./apps/web/src/client.ts";
         if (process.env.AETHERX_S5_FIXTURE !== "1" ||
             process.env.AETHERX_TEST_DATABASE_URL !== ${JSON.stringify(url)} ||
             typeof mergeEvents !== "function") process.exit(1);
         console.log("fixture environment ready");`
      ], { cwd: root, env: {}, encoding: "utf8", timeout: 5000 });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe("fixture environment ready");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("fails closed when the selected env file is absent", () => {
    const directory = mkdtempSync(join(tmpdir(), "aetherx-dashboard-env-"));
    try {
      const result = spawnSync(process.execPath, [
        `--env-file=${join(directory, "missing.env")}`, "--eval", 'console.log("must not execute")'
      ], { cwd: root, env: {}, encoding: "utf8", timeout: 5000 });
      expect(result.status).not.toBe(0);
      expect(result.stdout).not.toContain("must not execute");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("keeps env loading confined to opt-in fixture commands, not ordinary or browser tests", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(manifest.scripts["dashboard:fixture"]).toBe("pnpm build && AETHERX_S5_FIXTURE=1 node --env-file-if-exists=.env.agent-reply --import tsx apps/web/e2e/server.ts");
    expect(manifest.scripts["test"]).not.toContain(".env.dashboard");
    expect(manifest.scripts["test:e2e"]).not.toContain(".env.dashboard");
    expect(manifest.scripts["test"]).not.toContain(".env.agent-reply");
    expect(manifest.scripts["test:e2e"]).not.toContain(".env.agent-reply");
  });
});
