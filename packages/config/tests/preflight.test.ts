/**
 * S6-09 demo preflight core, offline: every dependency is a fake, nothing
 * contacts a network, and no detail may echo a secret.
 */
import { describe, expect, it, vi } from "vitest";
import { COMMERCE_EXTENSION, DEVNET_GENESIS_HASH } from "@aetherx/protocol";
import {
  checkConfig, checkFunding, checkModelCall, checkModelConfig, checkNetwork, checkProvider, describeError,
  formatPreflight, preflightExitCode, preflightResult, redactDetail
} from "../src/preflight.js";
import type { FundingReport, PreflightResult } from "../src/preflight.js";

const FULL_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

// Distinctive fake secrets; any leak into a detail is detectable.
const SECRETS = {
  DATABASE_URL: "postgresql://api_role:db-secret-7f3a@127.0.0.1:5432/aetherx",
  OPENAI_API_KEY: "sk-test-model-secret-9c1e",
  DEMO_CREDENTIAL: "demo-secret-credential-4b8d",
  SOLANA_RPC_URL: "https://rpc.example.test/?api-key=rpc-secret-2d6f",
  PAYMENT_KEY_FILE: "/run/secrets/devnet-test-key-5e0a"
} as const;
const SECRET_FRAGMENTS = ["db-secret-7f3a", "model-secret-9c1e", "secret-credential-4b8d", "rpc-secret-2d6f", "devnet-test-key-5e0a", "tok-secret"];

const MODEL = {
  OPENAI_API_KEY: SECRETS.OPENAI_API_KEY,
  OPENAI_MODEL: "test-model-2026",
  OPENAI_CHAT_COMPLETIONS_URL: "https://supernovadevs.services.ai.azure.com/openai/v1/chat/completions",
  LLM_TIMEOUT_MS: "30000",
  LLM_MAX_OUTPUT_TOKENS: "1500"
};
const SOLANA = {
  SOLANA_NETWORK: "devnet", SOLANA_RPC_URL: SECRETS.SOLANA_RPC_URL, SOLANA_GENESIS_HASH: DEVNET_GENESIS_HASH,
  SOLANA_TEST_MINT: "11111111111111111111111111111111"
};
const API_ENV = { DATABASE_URL: SECRETS.DATABASE_URL, ...MODEL, DEMO_CREDENTIAL: SECRETS.DEMO_CREDENTIAL, ...SOLANA };
const WORKER_ENV = { DATABASE_URL: SECRETS.DATABASE_URL, ...SOLANA, PAYMENT_KEY_FILE: SECRETS.PAYMENT_KEY_FILE };

function expectValueFree(results: PreflightResult | readonly PreflightResult[]): void {
  const text = JSON.stringify(results) + formatPreflight([results].flat());
  for (const fragment of SECRET_FRAGMENTS) expect(text).not.toContain(fragment);
  expect(text).not.toMatch(/[a-z]+:\/\/[^\s"]*@/i);
}

describe("S6-09 config check", () => {
  it("skips a process without an env file", () => {
    expect(checkConfig({ processName: "api" })).toEqual({ name: "config.api", status: "skip", detail: "no env file given or found" });
  });

  it("passes valid private env files for each process", () => {
    const api = checkConfig({ processName: "api", env: API_ENV, ownerOnly: true, gitIgnored: true });
    const worker = checkConfig({ processName: "payment-worker", env: WORKER_ENV, ownerOnly: true, gitIgnored: true });
    const agent = checkConfig({ processName: "service-agent", env: { DATABASE_URL: SECRETS.DATABASE_URL, ...MODEL }, ownerOnly: true });
    expect([api.status, worker.status, agent.status]).toEqual(["ok", "ok", "ok"]);
    expectValueFree([api, worker, agent]);
  });

  it("fails on readable-by-others or tracked files, invalid, missing, and forbidden variables, without values", () => {
    const result = checkConfig({
      processName: "payment-worker",
      env: { ...WORKER_ENV, SOLANA_NETWORK: "mainnet", OPENAI_API_KEY: SECRETS.OPENAI_API_KEY, SOLANA_TEST_MINT: "" },
      ownerOnly: false, gitIgnored: false
    });
    expect(result.status).toBe("fail");
    expect(result.detail).toContain("readable by group or others");
    expect(result.detail).toContain("not git-ignored");
    expect(result.detail).toContain("SOLANA_NETWORK must be devnet");
    expect(result.detail).toContain("SOLANA_TEST_MINT is missing");
    expect(result.detail).toContain("OPENAI_API_KEY must not be set for payment-worker");
    expectValueFree(result);
  });
});

describe("S6-09 model checks", () => {
  it("validates settings without a call", () => {
    const result = checkModelConfig(MODEL);
    expect(result.status).toBe("ok");
    expect(result.detail).toContain("no call made");
    expect(checkModelConfig(undefined).status).toBe("skip");
    expectValueFree(result);
  });

  it("fails an invalid endpoint, a placeholder key, or a host outside the allowlist", () => {
    const bad = checkModelConfig({ ...MODEL, OPENAI_CHAT_COMPLETIONS_URL: "https://user:pw-tok-secret@evil.example/v1", OPENAI_API_KEY: "REPLACE_ME" });
    expect(bad.status).toBe("fail");
    expect(bad.detail).toContain("OPENAI_CHAT_COMPLETIONS_URL");
    expect(bad.detail).toContain("OPENAI_API_KEY still contains a placeholder value");
    const host = checkModelConfig(MODEL, { allowedHosts: ["other.services.ai.azure.com"] });
    expect(host).toMatchObject({ status: "fail", detail: "OPENAI_CHAT_COMPLETIONS_URL host is not in the allowed model hosts" });
    expect(checkModelConfig(MODEL, { allowedHosts: ["supernovadevs.services.ai.azure.com"] }).status).toBe("ok");
    expectValueFree([bad, host]);
  });

  it("makes the model call only when one is given, and reports failures by code", async () => {
    expect((await checkModelCall(undefined)).status).toBe("skip");
    const ok = await checkModelCall(async () => ({ durationMs: 812.4 }));
    expect(ok).toMatchObject({ status: "ok", detail: "one minimal call answered with valid JSON in 812 ms" });
    const failure = Object.assign(new Error(`HTTP 401 for ${SECRETS.OPENAI_API_KEY} at ${MODEL.OPENAI_CHAT_COMPLETIONS_URL}`),
      { name: "ModelClientError", code: "http", status: 401 });
    const failed = await checkModelCall(async () => { throw failure; });
    expect(failed).toMatchObject({ status: "fail", detail: "model call failed: ModelClientError http HTTP 401" });
    expectValueFree(failed);
  });
});

describe("S6-09 network check", () => {
  it("passes only the pinned Devnet genesis", async () => {
    const rpc = vi.fn(async () => FULL_GENESIS);
    expect(await checkNetwork(rpc, FULL_GENESIS, "api.devnet.solana.com")).toMatchObject({ status: "ok" });
    expect(rpc).toHaveBeenCalledWith("getGenesisHash", []);
    expect(rpc).toHaveBeenCalledTimes(1);
    const mainnet = await checkNetwork(async () => "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", FULL_GENESIS, "rpc.example");
    expect(mainnet).toMatchObject({ status: "fail", detail: "rpc.example: genesis is not Solana Devnet; nothing may use this RPC" });
    expect((await checkNetwork(async () => 42, FULL_GENESIS, "rpc.example")).status).toBe("fail");
    expect((await checkNetwork(rpc, "notTheDevnetHash", "rpc.example")).status).toBe("fail");
  });

  it("reports an RPC failure by code without its message", async () => {
    const error = Object.assign(new TypeError(`fetch failed ${SECRETS.SOLANA_RPC_URL}`), { cause: { code: "ENOTFOUND" } });
    const result = await checkNetwork(async () => { throw error; }, FULL_GENESIS, "rpc.example.test");
    expect(result).toMatchObject({ status: "fail", detail: "rpc.example.test: getGenesisHash failed: TypeError ENOTFOUND (host not found)" });
    expectValueFree(result);
  });
});

describe("S6-09 account and funding checks", () => {
  const ready: FundingReport = {
    ready: true, observed: { payerLamports: "997930300", sourceBalance: "2000000", recipientBalance: "8000000" }, failures: [], provisioning: []
  };

  it("passes a ready bootstrap with enough test tokens", async () => {
    const results = await checkFunding(async () => ready, 500000n);
    expect(results.map((r) => [r.name, r.status])).toEqual([["account.bootstrap", "ok"], ["account.min-tokens", "ok"]]);
  });

  it("fails below the minimum tokens or the fee reserve, with the provisioning steps", async () => {
    const low = await checkFunding(async () => ready, 2500000n);
    expect(low[1]).toMatchObject({ status: "fail" });
    expect(low[1]?.detail).toContain("below the required 2500000");
    const unfunded = await checkFunding(async () => ({
      ready: false, observed: { payerLamports: "5", sourceBalance: null, recipientBalance: null },
      failures: ["payer holds 5 lamports, below the 10000000 fee reserve", "source token account does not exist"],
      provisioning: ["fund the payer DXgfjELRBr6x9oEY1JrpVimudaKfcRgEndjPetWysRkT with test SOL at https://faucet.solana.com (RPC airdrops are refused)"]
    }), 1n);
    expect(unfunded.map((r) => r.status)).toEqual(["fail", "fail"]);
    expect(unfunded[0]?.detail).toContain("fee reserve");
    expect(unfunded[0]?.detail).toContain("to fix: fund the payer DXgfjELRBr6x9oEY1JrpVimudaKfcRgEndjPetWysRkT");
    expect(unfunded[1]?.detail).toBe("source token balance not readable");
  });

  it("fails without leaking when the read throws", async () => {
    const results = await checkFunding(async () => { throw new Error(`boom ${SECRETS.SOLANA_RPC_URL}`); }, 1n);
    expect(results.map((r) => r.status)).toEqual(["fail", "skip"]);
    expectValueFree(results);
  });
});

function card(overrides: Record<string, unknown> = {}, origin = "http://127.0.0.1:4101") {
  return {
    name: "provider-a", description: "d", version: "0.0.0",
    supportedInterfaces: [{ url: `${origin}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    capabilities: { streaming: false, extensions: [{ uri: COMMERCE_EXTENSION, required: true, params: {
      providerId: "provider-a", protocolVersion: "1", extension: COMMERCE_EXTENSION,
      payment: { network: "devnet", genesisHash: DEVNET_GENESIS_HASH }
    } }] },
    defaultInputModes: ["application/json"], defaultOutputModes: ["application/json"],
    skills: [{ id: "product-content", name: "Product content", description: "d" }],
    ...overrides
  };
}

function fakeFetch(response: () => Response) {
  return vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(async () => response());
}

describe("S6-09 provider check", () => {
  it("fetches the card from the origin with a timeout, no redirects, and the A2A headers", async () => {
    const fetch = fakeFetch(() => new Response(JSON.stringify(card())));
    const token = "a".repeat(64);
    const result = await checkProvider("http://127.0.0.1:4101/a2a", 0, { fetch, token });
    expect(result).toMatchObject({ name: "provider.1", status: "ok" });
    expect(result.detail).toContain('card "provider-a"');
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe("http://127.0.0.1:4101/.well-known/agent-card.json");
    expect(init).toMatchObject({ method: "GET", redirect: "error", credentials: "omit" });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.headers).toMatchObject({ "a2a-version": "1.0", "a2a-extensions": COMMERCE_EXTENSION, authorization: `Bearer ${token}` });
    expect(result.detail).not.toContain(token);
  });

  it("refuses unsafe endpoints before any request", async () => {
    const fetch = fakeFetch(() => new Response("{}"));
    for (const endpoint of ["https://user:pw-tok-secret@provider.example/a2a", "http://provider.example/a2a", "https://provider.example/a2a?k=tok-secret",
      "ftp://provider.example/", "not a url"]) {
      const result = await checkProvider(endpoint, 1, { fetch });
      expect(result.status, endpoint).toBe("fail");
      expectValueFree(result);
    }
    expect((await checkProvider("https://provider.example/a2a", 0, { fetch, token: "tok-secret" })).status).toBe("fail");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fails on authentication, HTTP errors, redirects, oversized or invalid cards", async () => {
    const endpoint = "https://provider.example/a2a";
    const origin = "https://provider.example";
    const cases: [Response | Error, string][] = [
      [new Response("no", { status: 401 }), "requires authentication"],
      [new Response("no", { status: 500 }), "HTTP 500"],
      [Object.assign(new TypeError("fetch failed: redirect"), { cause: { name: "TypeError" } }), "card request failed: TypeError"],
      [new Response("x".repeat(70_000)), "larger than"],
      [new Response("not json"), "not JSON"],
      [new Response(JSON.stringify(card({}, origin))), ""],
      [new Response(JSON.stringify(card({ name: "provider b!" }, origin))), "card name"],
      [new Response(JSON.stringify(card({}, "https://other.example"))), "different endpoint origin"],
      [new Response(JSON.stringify(card({ capabilities: { extensions: [] } }, origin))), "exactly one extension"],
      [new Response(JSON.stringify(card({ capabilities: { extensions: [{ uri: "urn:other", required: true, params: {} }] } }, origin))), "commerce extension"],
      [new Response(JSON.stringify(card({ supportedInterfaces: [{ url: `${origin}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "0.3" }] }, origin))), "A2A 1.0"],
      [new Response(JSON.stringify(card({ capabilities: { extensions: [{ uri: COMMERCE_EXTENSION, required: true, params: {
        providerId: "provider-a", protocolVersion: "1", extension: COMMERCE_EXTENSION, payment: { network: "mainnet", genesisHash: "x" }
      } }] } }, origin))), "not Solana Devnet"]
    ];
    for (const [answer, expected] of cases) {
      const fetch = vi.fn(async () => { if (answer instanceof Error) throw answer; return answer; });
      const result = await checkProvider(endpoint, 0, { fetch });
      if (expected === "") expect(result.status).toBe("ok");
      else expect(result, expected).toMatchObject({ status: "fail", detail: expect.stringContaining(expected) as unknown });
    }
  });
});

describe("S6-09 summary and redaction", () => {
  it("exits 0 only without a failure; warnings and skips do not block", () => {
    const ok = preflightResult("a", "ok", "fine");
    const warn = preflightResult("b", "warn", "2 attempts unresolved");
    const skip = preflightResult("c", "skip", "not configured");
    const fail = preflightResult("d", "fail", "broken");
    expect(preflightExitCode([])).toBe(0);
    expect(preflightExitCode([ok, warn, skip])).toBe(0);
    expect(preflightExitCode([ok, fail])).toBe(1);
    const text = formatPreflight([ok, warn, skip, fail]);
    expect(text).toContain("1 ok, 1 warn, 1 fail, 1 skip");
    expect(text).toContain("knowledgebase/demo-preflight.md");
    expect(formatPreflight([ok])).not.toContain("Recovery");
  });

  it("removes URLs, API keys, and bearer tokens from any detail", () => {
    const detail = redactDetail(`at ${SECRETS.DATABASE_URL} and ${SECRETS.SOLANA_RPC_URL} with ${SECRETS.OPENAI_API_KEY}, Bearer tok-secret\nnext`);
    expect(detail).toBe("at [url] and [url] with [key], Bearer [token] next");
    expect(preflightResult("x", "fail", SECRETS.DATABASE_URL).detail).toBe("[url]");
    expect(redactDetail("y".repeat(1000)).length).toBe(600);
  });

  it("describes errors by name and code only", () => {
    expect(describeError(Object.assign(new Error(`password authentication failed ${SECRETS.DATABASE_URL}`), { code: "28P01" })))
      .toBe("Error 28P01 (authentication failed)");
    expect(describeError(Object.assign(new Error("x"), { name: "TimeoutError" }))).toBe("TimeoutError (timed out)");
    expect(describeError("plain string")).toBe("Error");
    expect(describeError({ name: "Bad name with spaces", code: "has spaces" })).toBe("Error");
  });
});
