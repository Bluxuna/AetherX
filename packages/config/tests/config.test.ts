import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import { DEVNET_GENESIS_HASH } from "@aetherx/protocol";
import {
  ConfigError, PROCESS_NAMES, PROCESS_PROFILES, SECRET_VARIABLES, VARIABLE_NAMES,
  loadConfig, readinessReport
} from "../src/index.js";
import type { ProcessName } from "../src/index.js";

// Distinctive fake secrets, so any leak into messages/reports is detectable.
const SECRETS = {
  DATABASE_URL: "postgresql://api_role:db-secret-7f3a@127.0.0.1:5432/aetherx",
  OPENAI_API_KEY: "sk-test-model-secret-9c1e",
  DEMO_CREDENTIAL: "demo-secret-credential-4b8d",
  SOLANA_RPC_URL: "https://rpc.example.test/?api-key=rpc-secret-2d6f",
  PAYMENT_KEY_FILE: "/run/secrets/devnet-test-key-5e0a",
  AETHERX_DASHBOARD_ADMIN_URL: "postgresql://postgres:setup-secret@127.0.0.1:55432/postgres",
  AETHERX_DASHBOARD_STATE_DIR: "/private/dashboard-state",
  AETHERX_MODEL_ENV_FILE: "/private/model.env",
  AETHERX_PAYMENT_WORKER_ENV_FILE: "/private/worker.env"
} as const;

const PUBLIC = {
  OPENAI_MODEL: "test-model-2026",
  OPENAI_CHAT_COMPLETIONS_URL: "https://supernovadevs.services.ai.azure.com/openai/v1/chat/completions",
  LLM_TIMEOUT_MS: "30000",
  LLM_MAX_OUTPUT_TOKENS: "1500",
  SOLANA_NETWORK: "devnet",
  SOLANA_GENESIS_HASH: DEVNET_GENESIS_HASH,
  SOLANA_TEST_MINT: "11111111111111111111111111111111",
  AETHERX_LIVE_DASHBOARD: "1",
  AETHERX_DASHBOARD_PORT: "4107"
} as const;

/** A valid environment for one process: exactly its required variables. */
function validEnv(processName: ProcessName): Record<string, string> {
  const all: Record<string, string> = { ...SECRETS, ...PUBLIC };
  return Object.fromEntries(PROCESS_PROFILES[processName].required.map((name) => [name, all[name] ?? ""]));
}

function problemsFor(processName: ProcessName, env: Record<string, string | undefined>): string[] {
  try {
    loadConfig(processName, env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).problems.map((problem) => `${problem.variable}: ${problem.reason}`);
  }
  throw new Error("Expected configuration to be rejected");
}

function expectNoSecretValues(text: string): void {
  for (const secret of Object.values(SECRETS)) expect(text).not.toContain(secret);
  expect(text).not.toContain("db-secret-7f3a");
  expect(text).not.toContain("rpc-secret-2d6f");
}

describe("per-process configuration profiles", () => {
  it("loads a valid configuration for every runtime process", () => {
    for (const processName of PROCESS_NAMES) {
      const config = loadConfig(processName, validEnv(processName));
      expect(Object.keys(config).sort()).toEqual([...PROCESS_PROFILES[processName].required].sort());
    }
    expect(loadConfig("payment-worker", validEnv("payment-worker")).PAYMENT_KEY_FILE).toBe(SECRETS.PAYMENT_KEY_FILE);
  });

  it("ignores unrelated environment variables and returns a frozen object", () => {
    const config = loadConfig("service-agent", { ...validEnv("service-agent"), HOME: "/home/test", PATH: "/bin" });
    expect(Object.isFrozen(config)).toBe(true);
    expect(config).not.toHaveProperty("HOME");
  });

  it("gives the payment key path only to the payment worker", () => {
    for (const processName of PROCESS_NAMES) {
      const profile = PROCESS_PROFILES[processName];
      const receivesKey = (profile.required as readonly string[]).includes("PAYMENT_KEY_FILE");
      expect(receivesKey).toBe(processName === "payment-worker");
      if (!receivesKey) expect(profile.forbidden).toContain("PAYMENT_KEY_FILE");
    }
  });

  it("keeps model and demo-login secrets away from the payment worker", () => {
    expect(PROCESS_PROFILES["payment-worker"].forbidden).toEqual(
      expect.arrayContaining(["OPENAI_API_KEY", "DEMO_CREDENTIAL"])
    );
    expect(PROCESS_PROFILES["service-agent"].forbidden).toContain("DEMO_CREDENTIAL");
  });

  it("rejects unknown process names", () => {
    expect(() => loadConfig("web" as ProcessName, {})).toThrow(/Unknown process/);
  });
});

describe("clear failures for missing or invalid values", () => {
  it("lists every missing variable by name", () => {
    const problems = problemsFor("payment-worker", {});
    expect(problems).toEqual(PROCESS_PROFILES["payment-worker"].required.map((name) => `${name}: is missing`));
  });

  it("treats empty and whitespace-only values as missing", () => {
    const problems = problemsFor("service-agent", { ...validEnv("service-agent"), OPENAI_MODEL: "  ", OPENAI_API_KEY: "" });
    expect(problems).toEqual(["OPENAI_API_KEY: is missing", "OPENAI_MODEL: is missing"]);
  });

  it("rejects unreplaced placeholders", () => {
    const problems = problemsFor("api", { ...validEnv("api"), OPENAI_API_KEY: "REPLACE_WITH_PRIVATE_MODEL_KEY" });
    expect(problems).toEqual(["OPENAI_API_KEY: still contains a placeholder value"]);
  });

  it("rejects payment and secret variables in processes that must not receive them", () => {
    expect(problemsFor("api", { ...validEnv("api"), PAYMENT_KEY_FILE: SECRETS.PAYMENT_KEY_FILE }))
      .toEqual(["PAYMENT_KEY_FILE: must not be set for api"]);
    expect(problemsFor("payment-worker", { ...validEnv("payment-worker"), OPENAI_API_KEY: SECRETS.OPENAI_API_KEY }))
      .toEqual(["OPENAI_API_KEY: must not be set for payment-worker"]);
  });

  it.each([
    ["SOLANA_NETWORK", "mainnet-beta", "must be devnet"],
    ["SOLANA_NETWORK", "testnet", "must be devnet"],
    ["SOLANA_GENESIS_HASH", "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", "must equal the pinned Devnet genesis hash"],
    ["SOLANA_RPC_URL", "http://rpc.example.test", "must be an https URL"],
    ["SOLANA_RPC_URL", "not a url", "must be an https URL"],
    ["SOLANA_RPC_URL", "https://api.mainnet-beta.solana.com", "must not point to a mainnet endpoint"],
    ["SOLANA_RPC_URL", "https://rpc-user:rpc-pass@rpc.example.test", "must not embed user:password credentials"],
    ["SOLANA_RPC_URL", "https://rpc-token@rpc.example.test", "must not embed user:password credentials"],
    ["SOLANA_TEST_MINT", "not-a-mint", "must be a base58 Solana address of 32 bytes"],
    ["DATABASE_URL", "mysql://user:pw@localhost/db", "must be a postgres:// or postgresql:// URL with a database name"],
    ["DATABASE_URL", "postgresql://user:pw@localhost", "must be a postgres:// or postgresql:// URL with a database name"],
    ["PAYMENT_KEY_FILE", "secrets/key.json", "must be an absolute file path"]
  ])("rejects %s=%s", (variable, value, reason) => {
    expect(problemsFor("payment-worker", { ...validEnv("payment-worker"), [variable]: value }))
      .toEqual([`${variable}: ${reason}`]);
  });

  it("never shows an API key pasted into the public model variable", () => {
    const env = { ...validEnv("api"), OPENAI_MODEL: SECRETS.OPENAI_API_KEY };
    expect(problemsFor("api", env)).toEqual(["OPENAI_MODEL: looks like an API key, not a model identifier"]);
    const report = readinessReport("api", env);
    expect(report.variables["OPENAI_MODEL"]).toBe("[invalid]");
    expectNoSecretValues(JSON.stringify(report));
  });

  it.each([
    ["OPENAI_MODEL", "model with spaces", "must be a model identifier"],
    ["DEMO_CREDENTIAL", "short", "must be at least 16 characters"]
  ])("rejects api %s=%s", (variable, value, reason) => {
    expect(problemsFor("api", { ...validEnv("api"), [variable]: value })).toEqual([`${variable}: ${reason}`]);
  });

  it("never includes secret values in error messages", () => {
    const env = {
      ...validEnv("api"),
      DATABASE_URL: "mysql://api_role:db-secret-7f3a@127.0.0.1/aetherx",
      SOLANA_RPC_URL: "http://rpc.example.test/?api-key=rpc-secret-2d6f",
      PAYMENT_KEY_FILE: SECRETS.PAYMENT_KEY_FILE
    };
    try {
      loadConfig("api", env);
      throw new Error("Expected configuration to be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expectNoSecretValues(String(error));
      expectNoSecretValues(JSON.stringify((error as ConfigError).problems));
    }
  });
});

describe("secret-free readiness reports", () => {
  it("reports valid configuration with secrets redacted and public settings visible", () => {
    const report = readinessReport("api", validEnv("api"));
    expect(report.ready).toBe(true);
    expect(report.problems).toEqual([]);
    expect(report.dependencyChecks).toBe("not_implemented");
    expect(report.variables["OPENAI_API_KEY"]).toBe("[set]");
    expect(report.variables["DATABASE_URL"]).toBe("[set]");
    expect(report.variables["SOLANA_RPC_URL"]).toBe("[set]");
    expect(report.variables["SOLANA_NETWORK"]).toBe("devnet");
    expect(report.variables["OPENAI_MODEL"]).toBe(PUBLIC.OPENAI_MODEL);
    expectNoSecretValues(JSON.stringify(report));
  });

  it("reports invalid configuration without throwing or leaking values", () => {
    const report = readinessReport("payment-worker", {
      ...validEnv("payment-worker"),
      SOLANA_NETWORK: "mainnet-beta",
      OPENAI_API_KEY: SECRETS.OPENAI_API_KEY
    });
    expect(report.ready).toBe(false);
    expect(report.problems.map((problem) => problem.variable)).toEqual(["SOLANA_NETWORK", "OPENAI_API_KEY"]);
    expect(report.variables["SOLANA_NETWORK"]).toBe("[invalid]");
    expect(report.variables["PAYMENT_KEY_FILE"]).toBe("[set]");
    expectNoSecretValues(JSON.stringify(report));
  });

  it("marks missing variables explicitly", () => {
    const report = readinessReport("service-agent", {});
    expect(report.ready).toBe(false);
    expect(Object.values(report.variables)).toEqual(PROCESS_PROFILES["service-agent"].required.map(() => "[missing]"));
  });
});

describe("Azure model configuration", () => {
  it.each([
    ["OPENAI_CHAT_COMPLETIONS_URL", "http://supernovadevs.services.ai.azure.com/openai/v1/chat/completions"],
    ["OPENAI_CHAT_COMPLETIONS_URL", "https://attacker.test/openai/v1/chat/completions"],
    ["OPENAI_CHAT_COMPLETIONS_URL", `${PUBLIC.OPENAI_CHAT_COMPLETIONS_URL}?key=secret`],
    ["OPENAI_CHAT_COMPLETIONS_URL", `${PUBLIC.OPENAI_CHAT_COMPLETIONS_URL}#secret`],
    ["OPENAI_CHAT_COMPLETIONS_URL", `${PUBLIC.OPENAI_CHAT_COMPLETIONS_URL}?`],
    ["OPENAI_CHAT_COMPLETIONS_URL", `${PUBLIC.OPENAI_CHAT_COMPLETIONS_URL}#`],
    ["OPENAI_API_KEY", "key\nheader"],
    ["LLM_TIMEOUT_MS", "99"], ["LLM_TIMEOUT_MS", "120001"], ["LLM_TIMEOUT_MS", "1e3"],
    ["LLM_MAX_OUTPUT_TOKENS", "0"], ["LLM_MAX_OUTPUT_TOKENS", "4097"]
  ])("rejects invalid model setting %s", (variable, value) => {
    expect(problemsFor("api", { ...validEnv("api"), [variable]: value })).toHaveLength(1);
  });

  it("redacts the model endpoint and forbids it in the payment worker", () => {
    expect(readinessReport("api", validEnv("api")).variables["OPENAI_CHAT_COMPLETIONS_URL"]).toBe("[set]");
    expect(problemsFor("payment-worker", {
      ...validEnv("payment-worker"), OPENAI_CHAT_COMPLETIONS_URL: PUBLIC.OPENAI_CHAT_COMPLETIONS_URL
    })).toEqual(["OPENAI_CHAT_COMPLETIONS_URL: must not be set for payment-worker"]);
  });
});

describe(".env.example", () => {
  const example = parseEnv(readFileSync(new URL("../../../.env.example", import.meta.url), "utf8"));

  it("documents every configuration variable", () => {
    expect(Object.keys(example).sort()).toEqual([...VARIABLE_NAMES].sort());
  });

  it("contains placeholders only for secret variables", () => {
    // A failure must never print an accidentally pasted real credential.
    for (const name of SECRET_VARIABLES) {
      expect(example[name]?.includes("REPLACE"), `${name} must contain a placeholder`).toBe(true);
    }
  });

  it("cannot start any process without replacing its placeholders", () => {
    for (const processName of PROCESS_NAMES) {
      const env = Object.fromEntries(PROCESS_PROFILES[processName].required.map((name) => [name, example[name]]));
      expect(readinessReport(processName, env).ready).toBe(false);
    }
  });
});

describe("explicit local live dashboard configuration", () => {
  it("requires a separate live opt-in", () => {
    expect(problemsFor("dashboard-launcher", { ...validEnv("dashboard-launcher"), AETHERX_LIVE_DASHBOARD: "0" }))
      .toEqual(["AETHERX_LIVE_DASHBOARD: must be 1 to explicitly enable live model work and Devnet settlement"]);
  });
  it.each(["postgresql://postgres@remote.example/postgres", "postgresql://postgres@192.168.1.1/postgres", "mysql://postgres@127.0.0.1/postgres"])(
    "refuses non-loopback setup administrators", (url) => {
      expect(problemsFor("dashboard-setup", { ...validEnv("dashboard-setup"), AETHERX_DASHBOARD_ADMIN_URL: url })).toHaveLength(1);
    }
  );
  it("does not pass payment, model or administrator secrets into the live supervisor", () => {
    expect(PROCESS_PROFILES["dashboard-launcher"].forbidden).toEqual(
      expect.arrayContaining(["PAYMENT_KEY_FILE", "OPENAI_API_KEY", "AETHERX_DASHBOARD_ADMIN_URL"])
    );
    expect(problemsFor("dashboard-launcher", { ...validEnv("dashboard-launcher"), PAYMENT_KEY_FILE: SECRETS.PAYMENT_KEY_FILE }))
      .toEqual(["PAYMENT_KEY_FILE: must not be set for dashboard-launcher"]);
  });
});

describe("config:check command", () => {
  // fileURLToPath decodes %20 etc., so checkouts with spaces or non-ASCII paths work.
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const run = (args: string[], env: Record<string, string>) => {
    try {
      return { code: 0, stdout: execFileSync(process.execPath, [cli, ...args], { env, encoding: "utf8", stdio: "pipe" }) };
    } catch (error) {
      const failed = error as { status: number; stdout: string; stderr: string };
      return { code: failed.status, stdout: failed.stdout + failed.stderr };
    }
  };

  it("prints a ready report and exits 0 for valid configuration", () => {
    const result = run(["payment-worker"], validEnv("payment-worker"));
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ process: "payment-worker", ready: true });
    expectNoSecretValues(result.stdout);
  });

  it("exits 1 for invalid configuration without printing secrets", () => {
    const result = run(["api"], { ...validEnv("api"), PAYMENT_KEY_FILE: SECRETS.PAYMENT_KEY_FILE });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ process: "api", ready: false });
    expectNoSecretValues(result.stdout);
  });

  it("exits 2 with usage for an unknown process", () => {
    const result = run(["unknown"], {});
    expect(result.code).toBe(2);
    expect(result.stdout).toContain("Usage");
  });
});
