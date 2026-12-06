import { isAbsolute } from "node:path";
import { DEVNET_GENESIS_HASH, addressSchema } from "@aetherx/protocol";

/**
 * S1-03: startup configuration for each runtime process. Validation reports
 * variable names and reasons only; values never appear in errors or reports.
 * The web dashboard is static assets and has no runtime configuration here.
 */

/**
 * secret: credential or key location; `.env.example` must hold a placeholder.
 * redacted: may embed provider credentials (for example an RPC API key), so it
 * is hidden in reports, but a public example value is allowed.
 * public: safe to show in readiness reports.
 */
type Sensitivity = "secret" | "redacted" | "public";

interface VariableSpec {
  sensitivity: Sensitivity;
  /** Returns a reason when the value is invalid. Must never echo the value. */
  check: (value: string) => string | undefined;
}

const MIN_DEMO_CREDENTIAL_LENGTH = 16;

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

const VARIABLES = {
  DATABASE_URL: {
    sensitivity: "secret",
    check: (value) => {
      const url = parseUrl(value);
      const valid = url !== undefined && (url.protocol === "postgres:" || url.protocol === "postgresql:") &&
        url.hostname !== "" && url.pathname.length > 1;
      return valid ? undefined : "must be a postgres:// or postgresql:// URL with a database name";
    }
  },
  OPENAI_API_KEY: {
    sensitivity: "secret",
    check: (value) => value.length <= 4096 && !/[\r\n]/.test(value)
      ? undefined : "must be a single-line key of at most 4096 characters"
  },
  OPENAI_CHAT_COMPLETIONS_URL: {
    sensitivity: "redacted",
    check: (value) => {
      const url = parseUrl(value);
      return url !== undefined && url.protocol === "https:" &&
        /^[a-z0-9-]+\.services\.ai\.azure\.com$/.test(url.hostname) &&
        url.pathname === "/openai/v1/chat/completions" && !url.port &&
        !url.username && !url.password && !value.includes("?") && !value.includes("#")
        ? undefined : "must be an Azure HTTPS /openai/v1/chat/completions URL without credentials, non-default port, query or fragment";
    }
  },
  LLM_TIMEOUT_MS: {
    sensitivity: "public",
    check: (value) => /^(0|[1-9][0-9]*)$/.test(value) && Number(value) >= 100 && Number(value) <= 120000
      ? undefined : "must be an integer from 100 to 120000"
  },
  LLM_MAX_OUTPUT_TOKENS: {
    sensitivity: "public",
    check: (value) => /^[1-9][0-9]*$/.test(value) && Number(value) <= 4096
      ? undefined : "must be an integer from 1 to 4096"
  },
  OPENAI_MODEL: {
    sensitivity: "public",
    // Public values are printed in readiness reports, so refuse a pasted API key.
    check: (value) => /^sk-/i.test(value)
      ? "looks like an API key, not a model identifier"
      : /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) ? undefined : "must be a model identifier"
  },
  DEMO_CREDENTIAL: {
    sensitivity: "secret",
    check: (value) => value.length >= MIN_DEMO_CREDENTIAL_LENGTH
      ? undefined
      : `must be at least ${MIN_DEMO_CREDENTIAL_LENGTH} characters`
  },
  SOLANA_NETWORK: {
    sensitivity: "public",
    check: (value) => value === "devnet" ? undefined : "must be devnet"
  },
  SOLANA_RPC_URL: {
    sensitivity: "redacted",
    check: (value) => {
      const url = parseUrl(value);
      if (url === undefined || url.protocol !== "https:" || url.hostname === "") return "must be an https URL";
      // S6-07: fetch errors echo user:password URLs verbatim; use a query or header token instead.
      if (url.username || url.password) return "must not embed user:password credentials";
      // Defense in depth only; S3-02 verifies the genesis hash over RPC.
      return url.hostname.toLowerCase().includes("mainnet") ? "must not point to a mainnet endpoint" : undefined;
    }
  },
  SOLANA_GENESIS_HASH: {
    sensitivity: "public",
    check: (value) => value === DEVNET_GENESIS_HASH ? undefined : "must equal the pinned Devnet genesis hash"
  },
  SOLANA_TEST_MINT: {
    sensitivity: "public",
    check: (value) => addressSchema.safeParse(value).success
      ? undefined
      : "must be a base58 Solana address of 32 bytes"
  },
  PAYMENT_KEY_FILE: {
    sensitivity: "secret",
    // Only the payment worker reads this file (apps/payment-worker/src/key.ts, S3-03).
    check: (value) => isAbsolute(value) ? undefined : "must be an absolute file path"
  },
  AETHERX_LIVE_DASHBOARD: {
    sensitivity: "public",
    check: (value) => value === "1" ? undefined : "must be 1 to explicitly enable live model work and Devnet settlement"
  },
  AETHERX_DASHBOARD_ADMIN_URL: {
    sensitivity: "secret",
    check: (value) => {
      const url = parseUrl(value);
      return url && ["postgres:", "postgresql:"].includes(url.protocol) &&
        ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && url.pathname.length > 1
        ? undefined : "must be an administrator URL for a disposable loopback PostgreSQL server";
    }
  },
  AETHERX_DASHBOARD_STATE_DIR: {
    sensitivity: "secret",
    check: (value) => isAbsolute(value) ? undefined : "must be an absolute private state directory"
  },
  AETHERX_DASHBOARD_PORT: {
    sensitivity: "public",
    check: (value) => /^[1-9][0-9]{0,4}$/.test(value) && Number(value) <= 65535
      ? undefined : "must be a port from 1 to 65535"
  },
  AETHERX_MODEL_ENV_FILE: {
    sensitivity: "secret",
    check: (value) => isAbsolute(value) ? undefined : "must be an absolute private model environment file path"
  },
  AETHERX_PAYMENT_WORKER_ENV_FILE: {
    sensitivity: "secret",
    check: (value) => isAbsolute(value) ? undefined : "must be an absolute private payment-worker environment file path"
  }
} as const satisfies Record<string, VariableSpec>;

export type VariableName = keyof typeof VARIABLES;
export const VARIABLE_NAMES = Object.keys(VARIABLES) as readonly VariableName[];
export const SECRET_VARIABLES: readonly VariableName[] =
  VARIABLE_NAMES.filter((name) => VARIABLES[name].sensitivity === "secret");

/**
 * Each process receives only what it needs. Forbidden variables are rejected
 * when present so a misconfigured deployment fails instead of leaking keys.
 */
export const PROCESS_PROFILES = {
  api: {
    required: [
      "DATABASE_URL", "OPENAI_API_KEY", "OPENAI_MODEL",
      "OPENAI_CHAT_COMPLETIONS_URL", "LLM_TIMEOUT_MS", "LLM_MAX_OUTPUT_TOKENS", "DEMO_CREDENTIAL",
      "SOLANA_NETWORK", "SOLANA_RPC_URL", "SOLANA_GENESIS_HASH", "SOLANA_TEST_MINT"
    ],
    forbidden: ["PAYMENT_KEY_FILE"]
  },
  "service-agent": {
    required: [
      "DATABASE_URL", "OPENAI_API_KEY", "OPENAI_MODEL",
      "OPENAI_CHAT_COMPLETIONS_URL", "LLM_TIMEOUT_MS", "LLM_MAX_OUTPUT_TOKENS"
    ],
    forbidden: ["PAYMENT_KEY_FILE", "DEMO_CREDENTIAL"]
  },
  "payment-worker": {
    required: [
      "DATABASE_URL", "SOLANA_NETWORK", "SOLANA_RPC_URL", "SOLANA_GENESIS_HASH",
      "SOLANA_TEST_MINT", "PAYMENT_KEY_FILE"
    ],
    forbidden: ["OPENAI_API_KEY", "OPENAI_CHAT_COMPLETIONS_URL", "DEMO_CREDENTIAL"]
  },
  "dashboard-launcher": {
    required: [
      "AETHERX_LIVE_DASHBOARD", "AETHERX_DASHBOARD_STATE_DIR", "AETHERX_DASHBOARD_PORT",
      "AETHERX_MODEL_ENV_FILE", "AETHERX_PAYMENT_WORKER_ENV_FILE"
    ],
    forbidden: ["PAYMENT_KEY_FILE", "OPENAI_API_KEY", "DEMO_CREDENTIAL", "AETHERX_DASHBOARD_ADMIN_URL"]
  },
  "dashboard-setup": {
    required: ["AETHERX_DASHBOARD_ADMIN_URL", "AETHERX_DASHBOARD_STATE_DIR"],
    forbidden: ["PAYMENT_KEY_FILE", "OPENAI_API_KEY", "DEMO_CREDENTIAL"]
  }
} as const satisfies Record<string, { required: readonly VariableName[]; forbidden: readonly VariableName[] }>;

export type ProcessName = keyof typeof PROCESS_PROFILES;
export const PROCESS_NAMES = Object.keys(PROCESS_PROFILES) as readonly ProcessName[];

export type ProcessConfig<P extends ProcessName> = {
  readonly [K in (typeof PROCESS_PROFILES)[P]["required"][number]]: string;
};

export type Environment = Readonly<Record<string, string | undefined>>;

export interface ConfigProblem {
  variable: VariableName;
  reason: string;
}

export class ConfigError extends Error {
  readonly processName: ProcessName;
  readonly problems: readonly ConfigProblem[];

  constructor(processName: ProcessName, problems: readonly ConfigProblem[]) {
    super(`Invalid ${processName} configuration:\n${problems.map((p) => `- ${p.variable}: ${p.reason}`).join("\n")}`);
    this.name = "ConfigError";
    this.processName = processName;
    this.problems = problems;
  }
}

export function isProcessName(value: unknown): value is ProcessName {
  return typeof value === "string" && Object.hasOwn(PROCESS_PROFILES, value);
}

function assertProcessName(value: unknown): asserts value is ProcessName {
  if (!isProcessName(value)) throw new Error(`Unknown process; expected one of: ${PROCESS_NAMES.join(", ")}`);
}

function present(env: Environment, name: VariableName): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

function checkRequired(variables: readonly VariableName[], env: Environment): {
  values: Partial<Record<VariableName, string>>;
  problems: ConfigProblem[];
} {
  const values: Partial<Record<VariableName, string>> = {};
  const problems: ConfigProblem[] = [];
  for (const variable of variables) {
    const value = present(env, variable);
    if (value === undefined) {
      problems.push({ variable, reason: "is missing" });
      continue;
    }
    const reason = /REPLACE/.test(value) ? "still contains a placeholder value" : VARIABLES[variable].check(value);
    if (reason === undefined) values[variable] = value;
    else problems.push({ variable, reason });
  }
  return { values, problems };
}

/**
 * S6-09: checks only the named variables (for example the model settings) with
 * the same rules as `loadConfig`. Problems name variables and reasons only.
 */
export function variableProblems(variables: readonly VariableName[], env: Environment): ConfigProblem[] {
  return checkRequired(variables, env).problems;
}

function validate(processName: ProcessName, env: Environment): {
  values: Partial<Record<VariableName, string>>;
  problems: ConfigProblem[];
} {
  const profile = PROCESS_PROFILES[processName];
  const { values, problems } = checkRequired(profile.required, env);
  for (const variable of profile.forbidden) {
    if (present(env, variable) !== undefined) problems.push({ variable, reason: `must not be set for ${processName}` });
  }
  return { values, problems };
}

/** Validates startup configuration. Throws ConfigError listing every problem. */
export function loadConfig<P extends ProcessName>(processName: P, env: Environment): ProcessConfig<P> {
  assertProcessName(processName);
  const { values, problems } = validate(processName, env);
  if (problems.length > 0) throw new ConfigError(processName, problems);
  return Object.freeze(values) as ProcessConfig<P>;
}

export type ReportedValue = "[set]" | "[missing]" | "[invalid]" | (string & {});

export interface ReadinessReport {
  process: ProcessName;
  /** Configuration readiness only; dependency checks arrive with S2–S4 and S6-09. */
  ready: boolean;
  problems: readonly ConfigProblem[];
  variables: Readonly<Record<string, ReportedValue>>;
  dependencyChecks: "not_implemented";
}

/** Never throws for a known process and never includes secret or redacted values. */
export function readinessReport(processName: ProcessName, env: Environment): ReadinessReport {
  assertProcessName(processName);
  const { values, problems } = validate(processName, env);
  const variables: Record<string, ReportedValue> = {};
  for (const variable of PROCESS_PROFILES[processName].required) {
    const value = values[variable];
    variables[variable] = value === undefined
      ? present(env, variable) === undefined ? "[missing]" : "[invalid]"
      : VARIABLES[variable].sensitivity === "public" ? value : "[set]";
  }
  return { process: processName, ready: problems.length === 0, problems, variables, dependencyChecks: "not_implemented" };
}

// S6-09: dependency checks run separately, before a demo (`pnpm preflight`).
export * from "./preflight.js";

export { loadStackConfig, parseStackConfig, providerEndpoint, readSecretFile } from "./stack.js";
export type { StackConfig, StackProvider } from "./stack.js";
