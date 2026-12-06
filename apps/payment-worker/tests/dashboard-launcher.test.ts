/** SC-38 payment-boundary launcher tests. No live env files, model or RPC calls. */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { TEST_ADMIN_URL } from "../../../packages/db/tests/test-database.js";

interface Helpers {
  privateFile(path: string, label: string): string;
  privateState(path: string): string;
  childEnvironment(config: Record<string, string>): Record<string, string>;
  modelEnvironment(path: string): Record<string, string>;
  workerEnvironment(path: string): Record<string, string>;
  bootstrapPins(): Promise<{ payment: { network: string; payer: string }; bootstrap: { payer: string } }>;
}
const helperUrl = new URL("../../../scripts/dashboard-settings.mjs", import.meta.url);
const helpers = await import(helperUrl.href) as Helpers;

describe("SC-38 private launcher boundaries", () => {
  it("forwards only the explicit child profile, never inherited model/payment settings", () => {
    vi.stubEnv("PAYMENT_KEY_FILE", "/private/test-key");
    vi.stubEnv("NODE_OPTIONS", "--inspect");
    vi.stubEnv("OPENAI_API_KEY", "test-model-secret");
    try {
      expect(helpers.childEnvironment({ DATABASE_URL: "postgresql://test@127.0.0.1/test" }))
        .toEqual({ DATABASE_URL: "postgresql://test@127.0.0.1/test" });
    } finally { vi.unstubAllEnvs(); }
  });
  it("extracts only model fields from a private file; payment fields never reach a model process", () => {
    const directory = mkdtempSync(join(tmpdir(), "aetherx-live-model-settings-"));
    const file = join(directory, "model.env");
    writeFileSync(file, "OPENAI_API_KEY=offline-model-secret\nPAYMENT_KEY_FILE=/private/offline-test-key\nDEVNET_PAYER_SECRET_KEY=offline-test-secret\n", { mode: 0o600 });
    try {
      const model = helpers.modelEnvironment(file);
      expect(model["OPENAI_API_KEY"]).toBe("offline-model-secret");
      expect(model).not.toHaveProperty("PAYMENT_KEY_FILE");
      expect(model).not.toHaveProperty("DEVNET_PAYER_SECRET_KEY");
      expect(() => helpers.workerEnvironment(file)).toThrow("must not contain");
      chmodSync(file, 0o644);
      try { helpers.privateFile(file, "Model"); throw new Error("Expected rejection"); }
      catch (error) { expect(String(error)).not.toContain("offline-model-secret"); }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  it("refuses state inside the repository and derives only public bootstrap pins without network access", async () => {
    expect(() => helpers.privateState(fileURLToPath(new URL("../../../", import.meta.url)))).toThrow("outside");
    const fetch = vi.fn(() => { throw new Error("No network in this test"); });
    vi.stubGlobal("fetch", fetch);
    try {
      const pins = await helpers.bootstrapPins();
      expect(pins.payment.network).toBe("devnet");
      expect(pins.payment.payer).toBe(pins.bootstrap.payer);
      expect(fetch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });
  it("fails the live command before starting children when live opt-in is missing", () => {
    const launcher = fileURLToPath(new URL("../../../scripts/dashboard-live.mjs", import.meta.url));
    let output = "";
    try { execFileSync(process.execPath, [launcher], { env: {}, encoding: "utf8", stdio: "pipe" }); }
    catch (error) {
      const failure = error as { status: number; stdout: string; stderr: string };
      expect(failure.status).toBe(1);
      output = failure.stdout + failure.stderr;
    }
    expect(output).toContain("Live startup failed");
    expect(output).not.toContain("LIVE dashboard: model calls");
  });
});

describe.skipIf(!TEST_ADMIN_URL)("SC-38 offline persistent dashboard setup (disposable PostgreSQL)", () => {
  it("creates isolated roles and stable off-chain identities; rerunning never resets state or creates a spending policy", async () => {
    const directory = mkdtempSync(join(tmpdir(), "aetherx-live-setup-test-"));
    const script = fileURLToPath(new URL("../../../scripts/dashboard-setup.mjs", import.meta.url));
    const admin = new pg.Client({ connectionString: TEST_ADMIN_URL });
    await admin.connect();
    let database: pg.Client | undefined;
    let manifest: { databaseName: string; setupComplete: boolean } | undefined;
    const logins: string[] = [];
    try {
      const env = { AETHERX_DASHBOARD_ADMIN_URL: TEST_ADMIN_URL!, AETHERX_DASHBOARD_STATE_DIR: directory };
      const output = execFileSync(process.execPath, [script], { env, encoding: "utf8", stdio: "pipe" });
      expect(output).toContain("Offline setup complete");
      manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as typeof manifest;
      expect(manifest?.setupComplete).toBe(true);
      const initial = readFileSync(join(directory, "api.json"), "utf8");
      const state = JSON.parse(initial) as { DATABASE_URL: string; buyerPrivateKeyPem: string; credential: string; providers: unknown[] };
      expect(output).not.toContain(state.credential);
      expect(state.providers).toHaveLength(2);
      expect(state.buyerPrivateKeyPem).toContain("PRIVATE KEY");
      const provider = JSON.parse(readFileSync(join(directory, "provider-a.json"), "utf8")) as { DATABASE_URL: string };
      const worker = parseEnv(readFileSync(join(directory, "payment-worker.env"), "utf8"));
      for (const url of [state.DATABASE_URL, provider.DATABASE_URL, worker["DATABASE_URL"]!]) logins.push(new URL(url).username);
      const ownerUrl = new URL(TEST_ADMIN_URL!); ownerUrl.pathname = `/${manifest!.databaseName}`;
      database = new pg.Client({ connectionString: ownerUrl.toString() });
      await database.connect();
      expect((await database.query("SELECT 1 FROM aetherx.policies")).rows).toHaveLength(0);
      const api = new pg.Client({ connectionString: state.DATABASE_URL });
      await api.connect();
      try {
        const role = await api.query("SELECT rolsuper FROM pg_roles WHERE rolname = current_user");
        expect(role.rows[0]?.rolsuper).toBe(false);
      } finally { await api.end(); }
      expect(execFileSync(process.execPath, [script], { env, encoding: "utf8", stdio: "pipe" })).toContain("retained");
      expect(readFileSync(join(directory, "api.json"), "utf8")).toBe(initial);
      expect(worker["PAYMENT_KEY_FILE"]).toContain("REPLACE");
    } finally {
      await database?.end();
      if (manifest && /^aetherx_live_[a-f0-9]{12}$/.test(manifest.databaseName)) {
        await admin.query(`DROP DATABASE ${manifest.databaseName} WITH (FORCE)`);
        for (const login of logins) {
          if (/^aetherx_l[a-f0-9]{12}_(api|provider|worker)$/.test(login)) await admin.query(`DROP ROLE ${login}`);
        }
      }
      await admin.end();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
