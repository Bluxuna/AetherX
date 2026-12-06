/**
 * S6-09: demo preflight core. Each check returns `{ name, status, detail }`
 * and never throws for an expected failure. Details are value-free: they name
 * variables, hosts, public Devnet addresses, counts, and error codes, never a
 * URL with credentials, a key, a password, a token, or a provider error body.
 *
 * Every check here is read-only. Network, RPC, model, and card fetches are
 * injected so the checks are testable offline; `scripts/preflight.mjs` wires
 * them to the real dependencies. The database check is in `@aetherx/db`
 * (`checkDatabase`) and returns the same shape.
 */
import { COMMERCE_EXTENSION, DEVNET_GENESIS_HASH, PROTOCOL_VERSION } from "@aetherx/protocol";
import { readinessReport, variableProblems } from "./index.js";
import type { Environment, ProcessName, VariableName } from "./index.js";

/** `warn`: usable, but needs attention (for example unresolved payments); only `fail` blocks a demo. */
export type PreflightStatus = "ok" | "warn" | "fail" | "skip";

export interface PreflightResult {
  readonly name: string;
  readonly status: PreflightStatus;
  readonly detail: string;
}

const MAX_DETAIL = 600;

/**
 * Defense in depth for details: removes anything URL-shaped (it may carry
 * credentials or an RPC key) and anything that looks like an API key.
 */
export function redactDetail(detail: string): string {
  const redacted = detail
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[url]")
    .replace(/\bsk-[A-Za-z0-9_-]+/g, "[key]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [token]")
    .replace(/[\r\n]+/g, " ");
  return redacted.length > MAX_DETAIL ? `${redacted.slice(0, MAX_DETAIL - 1)}…` : redacted;
}

export function preflightResult(name: string, status: PreflightStatus, detail: string): PreflightResult {
  return Object.freeze({ name, status, detail: redactDetail(detail) });
}

const CODE_HINTS: Readonly<Record<string, string>> = {
  ECONNREFUSED: "connection refused",
  ECONNRESET: "connection reset",
  ENOTFOUND: "host not found",
  EAI_AGAIN: "DNS lookup failed",
  ETIMEDOUT: "timed out",
  CERT_HAS_EXPIRED: "TLS certificate expired",
  UND_ERR_CONNECT_TIMEOUT: "connect timed out",
  "28P01": "authentication failed",
  "28000": "login refused",
  "3D000": "database does not exist",
  "42501": "permission denied",
  "42P01": "table does not exist",
  "57P03": "server is starting up"
};

function safeCode(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  return typeof value === "string" && /^[A-Za-z0-9_]{1,32}$/.test(value) ? value : undefined;
}

/**
 * A value-free description of an error: its class name, a short code, an HTTP
 * status, and a known hint. Never the message, which may echo a URL, a
 * connection string, or a provider body.
 */
export function describeError(error: unknown): string {
  const e = (typeof error === "object" && error !== null ? error : {}) as {
    name?: unknown; code?: unknown; status?: unknown; cause?: unknown;
  };
  const name = typeof e.name === "string" && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "Error";
  const cause = (typeof e.cause === "object" && e.cause !== null ? e.cause : {}) as { code?: unknown; name?: unknown };
  const code = safeCode(e.code) ?? safeCode(cause.code);
  const status = typeof e.status === "number" && Number.isSafeInteger(e.status) ? ` HTTP ${e.status}` : "";
  const timedOut = name === "TimeoutError" || name === "AbortError" || cause.name === "TimeoutError" ? " (timed out)" : "";
  const hint = code !== undefined && CODE_HINTS[code] ? ` (${CODE_HINTS[code]})` : "";
  return `${name}${code !== undefined ? ` ${code}` : ""}${status}${hint}${timedOut}`;
}

// --- config ---------------------------------------------------------------

export interface EnvFileInput {
  processName: ProcessName;
  /** Parsed variables; `undefined` when no file was given or found (skip). */
  env?: Environment | undefined;
  /** False when the file is readable by group or others. */
  ownerOnly?: boolean | undefined;
  /** False when git would track the file; `undefined` when not applicable. */
  gitIgnored?: boolean | undefined;
}

/** Validates one process's private env file with the S1-03 profile rules. */
export function checkConfig(input: EnvFileInput): PreflightResult {
  const name = `config.${input.processName}`;
  if (input.env === undefined) return preflightResult(name, "skip", "no env file given or found");
  const problems: string[] = [];
  if (input.ownerOnly === false) problems.push("env file is readable by group or others (chmod 600)");
  if (input.gitIgnored === false) problems.push("env file is not git-ignored");
  const report = readinessReport(input.processName, input.env);
  problems.push(...report.problems.map((p) => `${p.variable} ${p.reason}`));
  return problems.length === 0
    ? preflightResult(name, "ok", `ready: ${Object.keys(report.variables).length} variables valid, none forbidden`)
    : preflightResult(name, "fail", problems.join("; "));
}

// --- model ------------------------------------------------------------------

export const MODEL_VARIABLES = [
  "OPENAI_API_KEY", "OPENAI_MODEL", "OPENAI_CHAT_COMPLETIONS_URL", "LLM_TIMEOUT_MS", "LLM_MAX_OUTPUT_TOKENS"
] as const satisfies readonly VariableName[];

/** Model settings only; no request is made. `allowedHosts`, when given, pins the endpoint host. */
export function checkModelConfig(env: Environment | undefined, options: { allowedHosts?: readonly string[] } = {}): PreflightResult {
  const name = "model.config";
  if (env === undefined) return preflightResult(name, "skip", "no model env file given or found");
  const problems = variableProblems(MODEL_VARIABLES, env).map((p) => `${p.variable} ${p.reason}`);
  const allowed = options.allowedHosts ?? [];
  if (problems.length === 0 && allowed.length > 0) {
    const host = new URL(env["OPENAI_CHAT_COMPLETIONS_URL"]?.trim() ?? "").hostname;
    if (!allowed.includes(host)) problems.push("OPENAI_CHAT_COMPLETIONS_URL host is not in the allowed model hosts");
  }
  return problems.length === 0
    ? preflightResult(name, "ok", `model ${env["OPENAI_MODEL"]?.trim()}; endpoint, key, timeout and output limit valid; endpoint host allowed; no call made`)
    : preflightResult(name, "fail", problems.join("; "));
}

/**
 * One explicit, minimal model call (`--model-call`). `undefined` skips it.
 * The caller caps the transport at one request.
 */
export async function checkModelCall(call: (() => Promise<{ durationMs: number }>) | undefined): Promise<PreflightResult> {
  const name = "model.call";
  if (call === undefined) return preflightResult(name, "skip", "not requested (--model-call makes one minimal call)");
  try {
    const { durationMs } = await call();
    return preflightResult(name, "ok", `one minimal call answered with valid JSON in ${Math.round(durationMs)} ms`);
  } catch (error) {
    return preflightResult(name, "fail", `model call failed: ${describeError(error)}`);
  }
}

// --- network ----------------------------------------------------------------

export type RpcCall = (method: string, params: readonly unknown[]) => Promise<unknown>;

/** Read-only `getGenesisHash`; the RPC must be Solana Devnet. */
export async function checkNetwork(rpc: RpcCall, expectedGenesis: string, rpcHost: string): Promise<PreflightResult> {
  const name = "network.devnet";
  if (!expectedGenesis.startsWith(DEVNET_GENESIS_HASH)) {
    return preflightResult(name, "fail", "expected genesis hash is not the pinned Devnet genesis");
  }
  try {
    const genesis = await rpc("getGenesisHash", []);
    if (typeof genesis !== "string") return preflightResult(name, "fail", `${rpcHost}: malformed getGenesisHash answer`);
    return genesis === expectedGenesis
      ? preflightResult(name, "ok", `${rpcHost}: genesis matches pinned Solana Devnet`)
      : preflightResult(name, "fail", `${rpcHost}: genesis is not Solana Devnet; nothing may use this RPC`);
  } catch (error) {
    return preflightResult(name, "fail", `${rpcHost}: getGenesisHash failed: ${describeError(error)}`);
  }
}

// --- account / funding -----------------------------------------------------

/** The fields of `@aetherx/solana`'s `BootstrapReport` this check reads. */
export interface FundingReport {
  ready: boolean;
  observed: { payerLamports: string | null; sourceBalance: string | null; recipientBalance: string | null };
  failures: readonly string[];
  provisioning: readonly string[];
}

/**
 * Account and funding checks from a read-only bootstrap report: the payer's
 * SOL fee reserve, the configured accounts, and the source token balance
 * against `minTokens` base units.
 */
export async function checkFunding(read: () => Promise<FundingReport>, minTokens: bigint): Promise<PreflightResult[]> {
  let report: FundingReport;
  try {
    report = await read();
  } catch (error) {
    return [
      preflightResult("account.bootstrap", "fail", `bootstrap read failed: ${describeError(error)}`),
      preflightResult("account.min-tokens", "skip", "bootstrap not readable")
    ];
  }
  const { observed } = report;
  const bootstrap = report.ready
    ? preflightResult("account.bootstrap", "ok",
      `payer ${observed.payerLamports ?? "?"} lamports (fee reserve met); mint, source and recipient token accounts valid`)
    : preflightResult("account.bootstrap", "fail",
      [...report.failures, ...report.provisioning.map((step) => `to fix: ${step}`)].join("; "));
  let tokens: PreflightResult;
  if (observed.sourceBalance === null || !/^(0|[1-9][0-9]*)$/.test(observed.sourceBalance)) {
    tokens = preflightResult("account.min-tokens", "fail", "source token balance not readable");
  } else if (BigInt(observed.sourceBalance) < minTokens) {
    tokens = preflightResult("account.min-tokens", "fail",
      `source holds ${observed.sourceBalance} base units, below the required ${minTokens}; adding test tokens is a separately approved Devnet step`);
  } else {
    tokens = preflightResult("account.min-tokens", "ok", `source holds ${observed.sourceBalance} base units (at least ${minTokens})`);
  }
  return [bootstrap, tokens];
}

// --- providers --------------------------------------------------------------

const MAX_CARD_BYTES = 64 * 1024;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Returns a reason when the card is not an AetherX A2A 1.0 provider card for `origin`. */
function cardProblem(card: unknown, origin: string): string | undefined {
  if (!record(card)) return "card is not a JSON object";
  if (typeof card["name"] !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(card["name"])) return "card name is missing or invalid";
  const interfaces = card["supportedInterfaces"];
  if (!Array.isArray(interfaces) || interfaces.length !== 1 || !record(interfaces[0])) return "card must declare exactly one interface";
  const iface = interfaces[0];
  if (iface["protocolBinding"] !== "JSONRPC" || iface["protocolVersion"] !== "1.0") return "interface is not A2A 1.0 JSONRPC";
  let ifaceOrigin: string | undefined;
  try {
    ifaceOrigin = typeof iface["url"] === "string" ? new URL(iface["url"]).origin : undefined;
  } catch {
    ifaceOrigin = undefined;
  }
  if (ifaceOrigin !== origin) return "card advertises a different endpoint origin";
  const capabilities = card["capabilities"];
  const extensions = record(capabilities) ? capabilities["extensions"] : undefined;
  if (!Array.isArray(extensions) || extensions.length !== 1 || !record(extensions[0])) return "card must declare exactly one extension";
  const extension = extensions[0];
  if (extension["uri"] !== COMMERCE_EXTENSION || extension["required"] !== true) return "commerce extension missing or not required";
  const params = extension["params"];
  if (!record(params) || params["providerId"] !== card["name"] || params["extension"] !== COMMERCE_EXTENSION ||
    params["protocolVersion"] !== PROTOCOL_VERSION) return "extension parameters do not match the commerce protocol";
  const payment = params["payment"];
  if (!record(payment) || payment["network"] !== "devnet" || payment["genesisHash"] !== DEVNET_GENESIS_HASH) {
    return "provider payment pins are not Solana Devnet";
  }
  return undefined;
}

export interface ProviderCheckOptions {
  fetch: typeof globalThis.fetch;
  timeoutMs?: number;
  /** Optional bearer token (64 hex characters) if the provider requires one for its card. */
  token?: string | undefined;
}

/**
 * Fetches `<origin>/.well-known/agent-card.json` with a timeout and no
 * redirects, and checks name, interface, protocol, and extension. HTTPS, or
 * plain HTTP on loopback only; URLs with credentials, a query, or a fragment
 * are refused before any request.
 */
export async function checkProvider(endpoint: string, index: number, options: ProviderCheckOptions): Promise<PreflightResult> {
  const name = `provider.${index + 1}`;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return preflightResult(name, "fail", "not a valid URL");
  }
  if (url.username || url.password || url.search || url.hash || endpoint.includes("?") || endpoint.includes("#") ||
    !(url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)))) {
    return preflightResult(name, "fail", "endpoint must be https (or loopback http) without credentials, query or fragment");
  }
  if (options.token !== undefined && !/^[0-9a-f]{64}$/.test(options.token)) {
    return preflightResult(name, "fail", `${url.host}: provider token must be 64 lowercase hex characters`);
  }
  const headers: Record<string, string> = { accept: "application/json", "a2a-version": "1.0", "a2a-extensions": COMMERCE_EXTENSION };
  if (options.token !== undefined) headers["authorization"] = `Bearer ${options.token}`;
  try {
    const response = await options.fetch(`${url.origin}/.well-known/agent-card.json`, {
      method: "GET", redirect: "error", credentials: "omit", headers, signal: AbortSignal.timeout(options.timeoutMs ?? 5000)
    });
    if (response.status === 401 || response.status === 403) {
      void response.body?.cancel().catch(() => undefined);
      return preflightResult(name, "fail", `${url.host}: card requires authentication (set --provider-token-env)`);
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return preflightResult(name, "fail", `${url.host}: card request answered HTTP ${response.status}`);
    }
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_CARD_BYTES) return preflightResult(name, "fail", `${url.host}: card larger than ${MAX_CARD_BYTES} bytes`);
    let card: unknown;
    try {
      card = JSON.parse(text);
    } catch {
      return preflightResult(name, "fail", `${url.host}: card is not JSON`);
    }
    const problem = cardProblem(card, url.origin);
    if (problem) return preflightResult(name, "fail", `${url.host}: ${problem}`);
    return preflightResult(name, "ok",
      `${url.host}: card "${(card as { name: string }).name}", A2A 1.0 JSONRPC, ${COMMERCE_EXTENSION} protocol ${PROTOCOL_VERSION}, Devnet payment pins`);
  } catch (error) {
    return preflightResult(name, "fail", `${url.host}: card request failed: ${describeError(error)}`);
  }
}

// --- summary ----------------------------------------------------------------

/** 0 only when no check failed; `warn` and `skip` do not block. */
export function preflightExitCode(results: readonly PreflightResult[]): 0 | 1 {
  return results.some((r) => r.status === "fail") ? 1 : 0;
}

export function formatPreflight(results: readonly PreflightResult[]): string {
  const width = Math.max(0, ...results.map((r) => r.name.length));
  const lines = results.map((r) => `${r.status.toUpperCase().padEnd(4)}  ${r.name.padEnd(width)}  ${redactDetail(r.detail)}`);
  const count = (status: PreflightStatus) => results.filter((r) => r.status === status).length;
  lines.push("", `${count("ok")} ok, ${count("warn")} warn, ${count("fail")} fail, ${count("skip")} skip`);
  if (count("fail") + count("warn") > 0) {
    lines.push("Recovery: knowledgebase/demo-preflight.md. Never delete, reset, or re-sign unresolved payment state.");
  }
  return lines.join("\n");
}
