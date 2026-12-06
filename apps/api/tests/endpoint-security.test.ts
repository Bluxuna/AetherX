/**
 * S6-02 user and endpoint security tests. Offline and deterministic: loopback
 * HTTP servers, injected fake HTTPS/DNS transports, synthetic keys and data.
 * The cross-user section needs AETHERX_TEST_DATABASE_URL (throwaway database).
 * No model call, Devnet contact, payment key or non-loopback network traffic.
 */
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import type { ClientRequest, IncomingHttpHeaders, IncomingMessage, RequestListener } from "node:http";
import type { request as httpsRequest, RequestOptions } from "node:https";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Message } from "@a2a-js/sdk";
import type { Client } from "@a2a-js/sdk/client";
import { COMMERCE_EXTENSION, createProviderRegistry, hashAgreement, PROTOCOL_VERSION, signEnvelope } from "@aetherx/protocol";
import type { Agreement, SignedEnvelope } from "@aetherx/protocol";
import type { DashboardMetadata, JobView, PolicyTerms } from "@aetherx/protocol/dashboard";
import { agreementFixture, providerRegistryFixture, selectionScenarioFixture } from "@aetherx/test-support";
import { TEST_ADMIN_URL } from "../../../packages/db/tests/test-database.js";
import { createMemoryTaskStore, startTariffProvider } from "../../service-agent/src/tariff-provider.js";
import { createDashboardFixture } from "./dashboard-fixture.js";
import { createDashboardRoutes } from "../src/dashboard-routes.js";
import type { DashboardStore } from "../src/dashboard-store.js";
import { collectLocalOffers, deliverLocalFixture, fixtureFetch, localEndpoint } from "../src/local-a2a.js";
import { createPinnedProviderFetch } from "../src/provider-transport.js";
import { createDemoSessions } from "../src/sessions.js";
import type { SessionRecord, SessionStore } from "../src/sessions.js";

const credential = "s6-02-offline-dashboard-credential";
const pem = (key: KeyObject) => key.export({ type: "spki", format: "pem" }).toString();
const timestamp = (deltaMs: number) => new Date(Math.floor((Date.now() + deltaMs) / 1000) * 1000).toISOString().replace(".000Z", "Z");

// ---------------------------------------------------------------- helpers

function memorySessionStore(): SessionStore & { records: Map<string, SessionRecord> } {
  const records = new Map<string, SessionRecord>();
  return {
    records,
    async insert(record) { if (records.has(record.idHash)) return false; records.set(record.idHash, record); return true; },
    async get(idHash) { return records.get(idHash) ?? null; },
    async delete(idHash) { records.delete(idHash); }
  };
}

async function listen(handler?: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test address");
  return {
    server, origin: `http://127.0.0.1:${address.port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

/** One dashboard server for one demo user. Session storage may be shared to test misbinding. */
async function dashboardServer(userId: string, store: DashboardStore, sessionStore: SessionStore) {
  const http = await listen();
  const origin = http.origin;
  const sessions = createDemoSessions({ credential, origin, userId, allowLoopbackHttp: true, lifetimeMs: 60_000 }, sessionStore);
  http.server.on("request", createDashboardRoutes(sessions, store, { origin, pollIntervalMs: 10, maxStreams: 4 }));
  async function login() {
    const response = await fetch(`${origin}/auth/login`, {
      method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ credential })
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { csrfToken: string };
    return { cookie: response.headers.get("set-cookie")!.split(";")[0]!, csrf: body.csrfToken };
  }
  async function send(method: string, path: string, headers: Record<string, string>, body?: unknown) {
    const response = await fetch(`${origin}${path}`, {
      method, headers, redirect: "manual", ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, headers: response.headers, body: await response.text() };
  }
  return { origin, login, send, close: http.close };
}

/** Exact raw request target, without fetch/URL normalization. */
function rawRequest(origin: string, path: string, headers: Record<string, string> = {}, method = "GET") {
  const url = new URL(origin);
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const outgoing = httpRequest({ host: url.hostname, port: url.port, path, method, headers, agent: false }, (incoming) => {
      let body = "";
      incoming.setEncoding("utf8");
      incoming.on("data", (chunk: string) => { body += chunk; });
      incoming.on("end", () => resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, body }));
      incoming.on("error", reject);
    });
    outgoing.on("error", reject);
    outgoing.end();
  });
}

const terms: PolicyTerms = {
  mint: "11111111111111111111111111111111", allowedProviderIds: ["provider-a"], allowedServiceIds: ["product-content"],
  totalBudget: "10000000", perJobCap: "5000000", feeAllowanceLamports: "50000000",
  validFrom: "2026-12-06T00:00:00.000Z", validUntil: "2027-12-06T00:00:00.000Z"
};

/** Every state-changing dashboard route with a body the route would otherwise accept. */
const MUTATIONS = [
  ["POST", "/policies", { policyId: "policy-2", terms }],
  ["PUT", "/policies/policy-1", { expectedRevision: 1, terms }],
  ["POST", "/policies/policy-1/revoke", {}],
  ["POST", "/jobs", { jobId: "job-2", policyId: "policy-1", productId: "mug", brief: "Blue mug" }],
  ["POST", "/jobs/job-1/approval", { expectedRevision: 1, policyId: "policy-1", newJobId: "job-3", offerHash: "ab".repeat(32) }],
  ["POST", "/jobs/job-1/cancel", { expectedRevision: 1 }],
  ["POST", "/jobs/job-1/retry", { expectedRevision: 1 }]
] as const;
const READS = ["/dashboard", "/policies", "/jobs", "/jobs/job-1", "/jobs/job-1/events"] as const;

// ------------------------------------------- unauthenticated and CSRF (spy store)

describe("S6-02 unauthenticated and cross-site dashboard requests (real loopback HTTP)", () => {
  const metadata: DashboardMetadata = { network: "devnet", executionMode: "offline", coordinatorAvailable: false, providers: [] };
  const job: JobView = {
    agentRecords: [], id: "job-1", policyId: "policy-1", policyRevision: 1, revision: 1, state: "REQUESTED", providerId: null,
    agreementHash: null, amount: null, createdAt: "2026-12-06T00:00:00Z", updatedAt: "2026-12-06T00:00:00Z",
    brief: "Mug", productId: "mug", agreement: null, offers: [], result: null, receipts: [], reservation: null,
    signingAuthorized: false, retryAllowed: false, approvalAllowed: false, proposal: null, blockReason: null
  };
  const store = {
    metadata: vi.fn<DashboardStore["metadata"]>(async () => metadata),
    policies: vi.fn<DashboardStore["policies"]>(async () => []),
    savePolicy: vi.fn<DashboardStore["savePolicy"]>(async () => {}),
    revoke: vi.fn<DashboardStore["revoke"]>(async () => {}),
    jobs: vi.fn<DashboardStore["jobs"]>(async () => []),
    job: vi.fn<DashboardStore["job"]>(async (owner, id) => owner === "demo-user" && id === "job-1" ? job : null),
    create: vi.fn<DashboardStore["create"]>(async () => {}),
    approve: vi.fn<DashboardStore["approve"]>(async (_owner, _job, input) => input.newJobId),
    cancel: vi.fn<DashboardStore["cancel"]>(async () => {}),
    retry: vi.fn<DashboardStore["retry"]>(async () => {}),
    events: vi.fn<DashboardStore["events"]>(async () => [])
  } satisfies DashboardStore;
  const mutators = () => [store.savePolicy, store.revoke, store.create, store.approve, store.cancel, store.retry]
    .reduce((count, spy) => count + spy.mock.calls.length, 0);
  let dashboard: Awaited<ReturnType<typeof dashboardServer>>;

  beforeAll(async () => { dashboard = await dashboardServer("demo-user", store, memorySessionStore()); });
  afterAll(async () => { await dashboard?.close(); });
  beforeEach(() => { vi.clearAllMocks(); });

  it.each(MUTATIONS)("refuses unauthenticated %s %s before any store call", async (method, path, body) => {
    const { origin } = dashboard;
    const json = { origin, "content-type": "application/json", "x-csrf-token": "ab".repeat(32) };
    for (const headers of [
      json,
      { ...json, cookie: `aetherx-fixture-session=${randomBytes(32).toString("hex")}` },
      { ...json, cookie: `__Host-aetherx-session=${randomBytes(32).toString("hex")}` },
      { ...json, cookie: "aetherx-fixture-session=not-a-token" }
    ]) {
      const response = await dashboard.send(method, path, headers, body);
      expect(response.status).toBe(401);
      expect(JSON.parse(response.body)).toEqual({ error: "UNAUTHENTICATED" });
    }
    expect(mutators()).toBe(0);
  });

  it.each(READS)("refuses forged, logged-out and foreign-named cookies for %s", async (path) => {
    const identity = await dashboard.login();
    expect((await dashboard.send("POST", "/auth/logout", {
      origin: dashboard.origin, "content-type": "application/json", cookie: identity.cookie, "x-csrf-token": identity.csrf
    }, {})).status).toBe(200);
    const token = identity.cookie.split("=")[1]!;
    for (const cookie of [identity.cookie, `aetherx-fixture-session=${"cd".repeat(32)}`, `__Host-aetherx-session=${token}`]) {
      const response = await dashboard.send("GET", path, { cookie });
      expect(response.status).toBe(401);
      expect(response.body).not.toContain("demo-user");
    }
    expect(store.metadata).not.toHaveBeenCalled();
    expect(store.jobs).not.toHaveBeenCalled();
    expect(store.policies).not.toHaveBeenCalled();
    expect(store.job).not.toHaveBeenCalled();
    expect(store.events).not.toHaveBeenCalled();
  });

  it.each(MUTATIONS)("refuses %s %s without the session's CSRF token, exact Origin, or same-origin fetch metadata", async (method, path, body) => {
    const { origin } = dashboard;
    const identity = await dashboard.login();
    const other = await dashboard.login();
    const base = { cookie: identity.cookie, "content-type": "application/json" };
    for (const headers of [
      { ...base, origin },
      { ...base, origin, "x-csrf-token": "ab".repeat(32) },
      { ...base, origin, "x-csrf-token": other.csrf },
      { ...base, origin, "x-csrf-token": `${identity.csrf}, ${identity.csrf}` },
      { ...base, origin, "x-csrf-token": identity.csrf.toUpperCase() },
      { ...base, "x-csrf-token": identity.csrf },
      { ...base, origin: "null", "x-csrf-token": identity.csrf },
      { ...base, origin: "https://attacker.example", "x-csrf-token": identity.csrf },
      { ...base, origin: origin.replace("127.0.0.1", "localhost"), "x-csrf-token": identity.csrf },
      { ...base, origin: `${origin}.attacker.example`, "x-csrf-token": identity.csrf },
      { ...base, origin, "x-csrf-token": identity.csrf, "sec-fetch-site": "cross-site" },
      { ...base, origin, "x-csrf-token": identity.csrf, "sec-fetch-site": "same-site" }
    ]) {
      const response = await dashboard.send(method, path, headers, body);
      expect(response.status, JSON.stringify(headers)).toBe(403);
      expect(JSON.parse(response.body)).toEqual({ error: "CSRF_REJECTED" });
    }
    // A simple cross-site form body type is refused even with a valid token.
    const form = await fetch(`${origin}${path}`, {
      method, body: JSON.stringify(body),
      headers: { cookie: identity.cookie, origin, "x-csrf-token": identity.csrf, "content-type": "text/plain" }
    });
    expect(form.status).toBe(400);
    expect(mutators()).toBe(0);
    // Control: the same request with the exact session token and Origin succeeds for the session owner only.
    const accepted = await dashboard.send(method, path, { ...base, origin, "x-csrf-token": identity.csrf }, body);
    expect(accepted.status).toBe(path === "/jobs" ? 201 : 200);
    expect(mutators()).toBe(1);
    const called = [store.savePolicy, store.revoke, store.create, store.approve, store.cancel, store.retry]
      .find((spy) => spy.mock.calls.length === 1)!;
    expect(called.mock.calls[0]?.[0]).toBe("demo-user");
  });

  it("refuses cross-origin reads and never grants CORS access", async () => {
    const identity = await dashboard.login();
    for (const path of READS) {
      const response = await dashboard.send("GET", path, { cookie: identity.cookie, origin: "https://attacker.example" });
      expect(response.status).toBe(403);
      expect([...response.headers.keys()].filter((name) => name.startsWith("access-control-"))).toEqual([]);
    }
    const preflight = await dashboard.send("OPTIONS", "/jobs", {
      origin: "https://attacker.example", "access-control-request-method": "POST", "access-control-request-headers": "x-csrf-token"
    });
    expect(preflight.status).toBe(403);
    expect([...preflight.headers.keys()].filter((name) => name.startsWith("access-control-"))).toEqual([]);
    const allowed = await dashboard.send("GET", "/dashboard", { cookie: identity.cookie, origin: dashboard.origin });
    expect(allowed.status).toBe(200);
    expect([...allowed.headers.keys()].filter((name) => name.startsWith("access-control-"))).toEqual([]);
    expect(store.metadata).toHaveBeenCalledTimes(1);
  });

  it.each([
    "//attacker.example/jobs", "/jobs/", "/jobs//job-1", "/dashboard/", "/JOBS", "/jobs/%2e%2e/auth/login",
    "/jobs/job-1?next=https://attacker.example", "/jobs/job-1/events?after=0&next=//attacker.example",
    "/auth/login?next=//attacker.example", "/policies/../auth/logout", "/\\attacker.example/jobs",
    "http://attacker.example/jobs", "/jobs/job-1#fragment"
  ])("never redirects or normalizes request target %s", async (path) => {
    const identity = await dashboard.login();
    const response = await rawRequest(dashboard.origin, path, { cookie: identity.cookie });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
    expect(response.headers.location).toBeUndefined();
    expect(response.body).not.toContain("attacker.example");
    expect(mutators()).toBe(0);
  });
});

// ----------------------------------------------------- cross-user (PostgreSQL)

describe.skipIf(!TEST_ADMIN_URL)("S6-02 cross-user records over HTTP (PostgreSQL API role, synthetic data)", () => {
  let fx: Awaited<ReturnType<typeof createDashboardFixture>>;
  let owner: Awaited<ReturnType<typeof dashboardServer>>;
  let intruder: Awaited<ReturnType<typeof dashboardServer>>;
  const jobs: Record<"finished" | "proposed" | "uncertain" | "queued", string> = { finished: "", proposed: "", uncertain: "", queued: "" };
  const goal = () => ({ jobId: `job-${randomUUID()}`, policyId: "fixture-policy", productId: "mug", brief: "Blue ceramic mug" });

  beforeAll(async () => {
    fx = await createDashboardFixture();
    // One shared session store: a stored session must still bind to its own user and origin.
    const sessions = memorySessionStore();
    owner = await dashboardServer(fx.owner, fx.store, sessions);
    intruder = await dashboardServer("other-user", fx.store, sessions);
    const finished = goal(); await fx.finish(finished); jobs.finished = finished.jobId;
    const proposed = goal(); await fx.propose(proposed); jobs.proposed = proposed.jobId;
    const uncertain = goal(); await fx.finish(uncertain, "unknown"); jobs.uncertain = uncertain.jobId;
    await fx.db.owner.query(`UPDATE aetherx.payment_attempts a
      SET state = 'EXPIRED', reconciliation = '{"outcome":"conclusive-expiry","fixture":true}'
      FROM aetherx.payment_intents i WHERE i.id = a.intent_id AND i.job_id = $1`, [uncertain.jobId]);
    const queued = goal(); await fx.store.create(fx.owner, queued); jobs.queued = queued.jobId;
  }, 30_000);
  afterAll(async () => {
    await owner?.close(); await intruder?.close(); await fx?.close();
  });

  async function ownerSnapshot() {
    const views = await Promise.all(Object.values(jobs).map((id) => fx.store.job(fx.owner, id)));
    const policies = await fx.store.policies(fx.owner);
    const { rows } = await fx.db.owner.query(
      `SELECT (SELECT count(*)::int FROM aetherx.jobs WHERE owner_id = 'other-user') AS "intruderJobs",
              (SELECT count(*)::int FROM aetherx.work_items) AS "workItems",
              (SELECT count(*)::int FROM aetherx.human_approvals) AS approvals,
              (SELECT coalesce(sum(authorized_attempts), 0)::int FROM aetherx.payment_intents) AS "authorizedAttempts"`);
    return { views, policies, counts: rows[0] };
  }

  it("lets the owner see the records (control) while another user lists none of them", async () => {
    const ownerIdentity = await owner.login();
    const ownerJobs = await owner.send("GET", "/jobs", { cookie: ownerIdentity.cookie });
    expect(ownerJobs.status).toBe(200);
    for (const id of Object.values(jobs)) expect(ownerJobs.body).toContain(id);
    expect((await owner.send("GET", `/jobs/${jobs.finished}`, { cookie: ownerIdentity.cookie })).status).toBe(200);

    const identity = await intruder.login();
    for (const path of ["/jobs", "/policies"]) {
      const response = await intruder.send("GET", path, { cookie: identity.cookie });
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual([]);
      expect(response.body).not.toContain("fixture-policy");
    }
  });

  it("answers another user's job, event stream and job actions exactly like a missing job, and changes nothing", async () => {
    const before = await ownerSnapshot();
    const identity = await intruder.login();
    const headers = { cookie: identity.cookie, origin: intruder.origin, "content-type": "application/json", "x-csrf-token": identity.csrf };
    const missing = `job-${randomUUID()}`;
    const ownerView = (await fx.store.job(fx.owner, jobs.proposed))!;
    const requests = (id: string) => [
      ["GET", `/jobs/${id}`, undefined],
      ["GET", `/jobs/${id}/events`, undefined],
      ["GET", `/jobs/${id}/events?after=0`, undefined],
      ["POST", `/jobs/${id}/cancel`, { expectedRevision: ownerView.revision }],
      ["POST", `/jobs/${id}/retry`, { expectedRevision: 1 }],
      ["POST", `/jobs/${id}/approval`, {
        expectedRevision: ownerView.revision, policyId: "fixture-policy", newJobId: `job-${randomUUID()}`, offerHash: ownerView.proposal!.hash
      }]
    ] as const;
    const reference = await Promise.all(requests(missing).map(([method, path, body]) => intruder.send(method, path, headers, body)));
    for (const response of reference) {
      expect(response.status).toBe(404);
      expect(JSON.parse(response.body)).toEqual({ error: "NOT_FOUND" });
    }
    for (const id of Object.values(jobs)) {
      const responses = await Promise.all(requests(id).map(([method, path, body]) => intruder.send(method, path, headers, body)));
      expect(responses.map(({ status, body }) => ({ status, body }))).toEqual(reference.map(({ status, body }) => ({ status, body })));
      for (const response of responses) {
        expect(response.body).not.toContain(id);
        expect(response.headers.get("content-type")).not.toContain("event-stream");
      }
    }
    expect(await ownerSnapshot()).toEqual(before);
  });

  it("cannot edit, revoke, take over or spend from another user's policy", async () => {
    const before = await ownerSnapshot();
    const identity = await intruder.login();
    const headers = { cookie: identity.cookie, origin: intruder.origin, "content-type": "application/json", "x-csrf-token": identity.csrf };
    const compare = async (method: string, path: (policyId: string) => string, body: (policyId: string) => unknown) => {
      const foreign = await intruder.send(method, path("fixture-policy"), headers, body("fixture-policy"));
      const missing = await intruder.send(method, path("missing-policy"), headers, body("missing-policy"));
      expect({ status: foreign.status, body: foreign.body }).toEqual({ status: missing.status, body: missing.body });
      expect(foreign.status).toBeGreaterThanOrEqual(400);
      return foreign;
    };
    const generous = { ...fx.terms, perJobCap: fx.terms.totalBudget };
    expect(JSON.parse((await compare("PUT", (id) => `/policies/${id}`, () => ({ expectedRevision: 1, terms: generous }))).body))
      .toEqual({ error: "not-found" });
    expect(JSON.parse((await compare("POST", (id) => `/policies/${id}/revoke`, () => ({}))).body)).toEqual({ error: "NOT_FOUND" });
    expect(JSON.parse((await compare("POST", () => "/jobs", (policyId) => ({
      jobId: `job-${randomUUID()}`, policyId, productId: "mug", brief: "Spend from another user's budget"
    }))).body)).toEqual({ error: "policy-not-found" });
    // Policy IDs are one namespace: creating the same ID is refused without replacing the owner's policy.
    const takeover = await intruder.send("POST", "/policies", headers, { policyId: "fixture-policy", terms: generous });
    expect(takeover.status).toBe(409);
    expect(JSON.parse(takeover.body)).toEqual({ error: "already-exists" });
    expect(await ownerSnapshot()).toEqual(before);
    expect((await fx.db.owner.query("SELECT owner_id FROM aetherx.policies WHERE id = 'fixture-policy'")).rows).toEqual([{ owner_id: fx.owner }]);
  });

  it("refuses each user's session cookie on the other user's server, even with a shared session store", async () => {
    const ownerIdentity = await owner.login();
    const intruderIdentity = await intruder.login();
    for (const [server, identity] of [[intruder, ownerIdentity], [owner, intruderIdentity]] as const) {
      expect((await server.send("GET", "/jobs", { cookie: identity.cookie })).status).toBe(401);
      const mutation = await server.send("POST", `/jobs/${jobs.queued}/cancel`, {
        cookie: identity.cookie, origin: server.origin, "content-type": "application/json", "x-csrf-token": identity.csrf
      }, { expectedRevision: 1 });
      expect(mutation.status).toBe(401);
    }
    expect((await fx.store.job(fx.owner, jobs.queued))?.state).toBe("REQUESTED");
  });
});

// -------------------------------------------------------------------- SSRF

const TOKEN = "ab".repeat(32);

function httpsRegistry(endpoint: string) {
  const key = () => pem(generateKeyPairSync("ed25519").publicKey);
  return createProviderRegistry([{ ...providerRegistryFixture(key(), key())[0], endpoint }], { allowLoopbackHttp: true });
}

/** Injected Node HTTPS stand-in: runs the pinned lookup, then stops. It never opens a socket. */
function lookupOnlyRequest(connected: string[]) {
  return ((target: URL, options: RequestOptions) => {
    const outgoing = new EventEmitter() as ClientRequest;
    outgoing.destroy = vi.fn(() => outgoing);
    outgoing.end = vi.fn(() => {
      options.lookup!(target.hostname, { all: true }, (error, addresses) => {
        if (error) { outgoing.emit("error", error); return; }
        connected.push(JSON.stringify(addresses));
        outgoing.emit("error", new Error("Fixture stops before any socket"));
      });
      return outgoing;
    }) as ClientRequest["end"];
    return outgoing;
  }) as unknown as typeof httpsRequest;
}

describe("S6-02 SSRF: provider endpoints are pinned and network-checked", () => {
  it.each([
    "http://0x7f000001:3000/a2a", "http://2130706433:3000/a2a", "http://127.1:3000/a2a", "http://0177.0.0.1:3000/a2a",
    "http://[::ffff:127.0.0.1]:3000/a2a", "http://127.0.0.1:80/a2a", "http://127.0.0.1:3000/a2a/../a2a",
    "http://127.0.0.1:3000//a2a", "http://127.0.0.1:3000/a2a/", "http://127.0.0.1:3000/%61%32%61",
    "http://user:pass@127.0.0.1:3000/a2a", "http://127.0.0.1:3000@attacker.example/a2a",
    "http://169.254.169.254:3000/a2a", "http://10.0.0.1:3000/a2a", "file:///etc/passwd"
  ])("refuses noncanonical, credentialed or non-loopback fixture endpoint %s", (endpoint) => {
    expect(() => localEndpoint(endpoint)).toThrow();
    expect(() => fixtureFetch(endpoint, TOKEN)).toThrow();
  });

  it.each([
    "http://169.254.169.254/latest/meta-data/", "http://127.0.0.1:3000/a2a?x=1", "http://127.0.0.1:3000/a2a#x",
    "http://127.0.0.1:3001/a2a", "http://localhost:3000/a2a", "file:///etc/passwd", "http://127.0.0.1:3000/admin"
  ])("refuses unpinned fixture target %s before any request", async (target) => {
    await expect(fixtureFetch("http://127.0.0.1:3000/a2a", TOKEN)(target)).rejects.toThrow("Unpinned");
  });

  it.each([
    "https://user:pass@provider.example/a2a", "https://provider.example@attacker.example/a2a",
    "https://2130706433/a2a", "https://0x7f.1/a2a", "https://169.254.169.254/a2a", "https://100.100.100.200/a2a",
    "https://[fd00::1]/a2a", "https://[::ffff:a9fe:a9fe]/a2a", "http://provider.example/a2a", "http://127.0.0.1:3000/a2a"
  ])("refuses HTTPS provider pin %s", (endpoint) => {
    expect(() => createPinnedProviderFetch(httpsRegistry(endpoint), "provider-a", TOKEN)).toThrow();
  });

  it.each([
    [[{ address: "169.254.169.254", family: 4 }]],
    [[{ address: "100.100.100.200", family: 4 }]],
    [[{ address: "fd00::1", family: 6 }]],
    [[{ address: "::ffff:169.254.169.254", family: 6 }]],
    [[{ address: "93.184.216.34", family: 4 }, { address: "192.168.0.10", family: 4 }]]
  ])("never connects when the pinned hostname resolves to an internal address %j", async (answers) => {
    const connected: string[] = [];
    const resolve = vi.fn(async () => answers);
    const fetchImpl = createPinnedProviderFetch(httpsRegistry("https://provider.example/a2a"), "provider-a", TOKEN, 2000, {
      resolve, request: lookupOnlyRequest(connected)
    });
    await expect(fetchImpl("https://provider.example/.well-known/agent-card.json")).rejects.toThrow("Provider request failed");
    expect(resolve).toHaveBeenCalledWith("provider.example");
    expect(connected).toEqual([]);
  });

  it("the lookup-only stand-in records a public answer (control)", async () => {
    const connected: string[] = [];
    const fetchImpl = createPinnedProviderFetch(httpsRegistry("https://provider.example/a2a"), "provider-a", TOKEN, 2000, {
      resolve: async () => [{ address: "93.184.216.34", family: 4 }], request: lookupOnlyRequest(connected)
    });
    await expect(fetchImpl("https://provider.example/.well-known/agent-card.json")).rejects.toThrow();
    expect(connected).toHaveLength(1);
  });
});

// --------------------------------------------------------------- redirects

describe("S6-02 unexpected redirects are never followed", () => {
  it.each([301, 302, 303, 307, 308])("fixture transport refuses a %i redirect; the target never receives the request or token", async (status) => {
    const seen: (string | undefined)[] = [];
    const target = await listen((request, response) => {
      seen.push(request.headers.authorization);
      response.setHeader("content-type", "application/json");
      response.end("{}");
    });
    let redirects = 0;
    const source = await listen((_request, response) => {
      redirects += 1;
      response.writeHead(status, { location: `${target.origin}/a2a`, "content-type": "application/json" }).end("{}");
    });
    try {
      const endpoint = `${source.origin}/a2a`;
      await expect(fixtureFetch(endpoint, TOKEN)(endpoint, { method: "POST", body: "{}" })).rejects.toThrow();
      expect(redirects).toBe(1);
      expect(seen).toEqual([]);
    } finally {
      await source.close(); await target.close();
    }
  });

  it("fixture transport refuses a redirect even to its own pinned card URL", async () => {
    let hits = 0;
    const source = await listen((request, response) => {
      hits += 1;
      if (request.url === "/.well-known/agent-card.json") { response.setHeader("content-type", "application/json"); response.end("{}"); return; }
      response.writeHead(307, { location: "/.well-known/agent-card.json" }).end();
    });
    try {
      const endpoint = `${source.origin}/a2a`;
      await expect(fixtureFetch(endpoint, TOKEN)(endpoint, { method: "POST", body: "{}" })).rejects.toThrow();
      expect(hits).toBe(1);
    } finally { await source.close(); }
  });

  it.each([301, 303, 307, 308])("pinned HTTPS transport refuses a %i response instead of following it", async (status) => {
    const calls: string[] = [];
    const send = ((target: URL, _options: RequestOptions, callback: (incoming: IncomingMessage) => void) => {
      calls.push(target.href);
      const outgoing = new EventEmitter() as ClientRequest;
      outgoing.destroy = vi.fn(() => outgoing);
      outgoing.end = vi.fn(() => {
        queueMicrotask(() => {
          const stream = new PassThrough();
          const incoming = stream as unknown as IncomingMessage;
          incoming.statusCode = status;
          incoming.headers = { "content-type": "application/json", location: "https://attacker.example/a2a" };
          incoming.complete = true;
          callback(incoming);
          stream.end("{}");
        });
        return outgoing;
      }) as ClientRequest["end"];
      return outgoing;
    }) as unknown as typeof httpsRequest;
    const fetchImpl = createPinnedProviderFetch(httpsRegistry("https://provider.example/a2a"), "provider-a", TOKEN, 2000, {
      resolve: async () => [{ address: "93.184.216.34", family: 4 }], request: send
    });
    await expect(fetchImpl("https://provider.example/a2a", { method: "POST", body: "{}" })).rejects.toThrow("rejected");
    expect(calls).toEqual(["https://provider.example/a2a"]);
  });
});

// --------------------------------------------------- provider impersonation

describe("S6-02 provider impersonation: deliveries bind to the pinned provider key and identity", () => {
  const keys = { a: generateKeyPairSync("ed25519"), b: generateKeyPairSync("ed25519"), rogue: generateKeyPairSync("ed25519") };
  const buyer = generateKeyPairSync("ed25519");
  const registry = createProviderRegistry(providerRegistryFixture(pem(keys.a.publicKey), pem(keys.b.publicKey)));
  const base = agreementFixture();
  const agreement: Agreement = {
    ...base, deliveryDeadline: timestamp(300_000), payment: { ...base.payment, paymentExpiry: timestamp(600_000) }
  };
  const agreementHash = hashAgreement(agreement).hash;
  const acceptance = { agreement, agreementHash, canonicalJson: "", assertOfferMatches: () => {} };

  function delivery(key: KeyObject, senderId: string, change: { agreementHash?: string; recipientId?: string } = {}): SignedEnvelope {
    return signEnvelope({
      protocolVersion: PROTOCOL_VERSION, extension: COMMERCE_EXTENSION, messageId: randomUUID(),
      senderId, recipientId: change.recipientId ?? agreement.buyerId, jobId: agreement.jobId, offerVersion: agreement.offerVersion,
      issuedAt: timestamp(0), expiresAt: timestamp(120_000), nonce: randomBytes(32).toString("hex"), kind: "DELIVER",
      payload: {
        jobId: agreement.jobId, providerId: senderId, offerVersion: agreement.offerVersion,
        agreementHash: change.agreementHash ?? agreementHash, inputHash: agreement.inputHash,
        outputSchemaVersion: agreement.outputSchemaVersion,
        result: { productId: agreement.productId, ka: "ლურჯი ჭიქა", en: "Blue mug" }
      }
    }, key);
  }
  /** A connected provider client that answers with exactly one prepared signed message. */
  function answering(signed: SignedEnvelope, messageId = signed.envelope.messageId): Client {
    return {
      sendMessage: vi.fn(async () => Message.fromJSON({
        messageId, contextId: "context-1", role: "ROLE_AGENT", extensions: [COMMERCE_EXTENSION],
        parts: [{ text: JSON.stringify(signed), mediaType: "application/json" }]
      }))
    } as unknown as Client;
  }

  it("accepts a delivery signed by the pinned provider key (control)", async () => {
    const verified = await deliverLocalFixture(answering(delivery(keys.a.privateKey, "provider-a")), acceptance, registry, buyer.privateKey);
    expect(verified.payload.agreementHash).toBe(agreementHash);
  });

  it.each([
    ["an unpinned key claiming provider-a", () => delivery(keys.rogue.privateKey, "provider-a"), "signature"],
    ["provider-b's pinned key claiming provider-a", () => delivery(keys.b.privateKey, "provider-a"), "signature"],
    ["provider-b answering as itself for provider-a's agreement", () => delivery(keys.b.privateKey, "provider-b"), "expected sender"],
    ["provider-a for another agreement", () => delivery(keys.a.privateKey, "provider-a", { agreementHash: "ef".repeat(32) }), "agreement hash"],
    ["provider-a addressed to another buyer", () => delivery(keys.a.privateKey, "provider-a", { recipientId: "buyer-2" }), "expected sender"]
  ] as const)("refuses a delivery from %s", async (_name, signed, message) => {
    await expect(deliverLocalFixture(answering(signed()), acceptance, registry, buyer.privateKey)).rejects.toThrow(message);
  });

  it("refuses a correctly signed delivery whose A2A message ID differs from the signed message", async () => {
    await expect(deliverLocalFixture(answering(delivery(keys.a.privateKey, "provider-a"), randomUUID()), acceptance, registry, buyer.privateKey))
      .rejects.toThrow("binding failed");
  });
});

describe("S6-02 provider impersonation and bearer/buyer authentication with loopback tariff providers", () => {
  const scenario = selectionScenarioFixture(new Date());
  const buyer = generateKeyPairSync("ed25519");
  const attacker = generateKeyPairSync("ed25519");
  const TOKENS = { "provider-a": "ab".repeat(32), "provider-b": "cd".repeat(32) } as const;
  const PRICES = { "provider-a": "2500000", "provider-b": "3000000" } as const;
  type Started = Awaited<ReturnType<typeof startTariffProvider>>;
  const providers: Partial<Record<"provider-a" | "provider-b", Started>> = {};
  const extra: Started[] = [];
  const { recipientOwner, recipientTokenAccount } = scenario.policy.allowedDestinations[0]!;
  const payment = { ...scenario.policy.payment, recipientOwner, recipientTokenAccount };

  function start(providerId: "provider-a" | "provider-b", identityPrivateKey: KeyObject, token: string = TOKENS[providerId]) {
    return startTariffProvider({
      tariff: { providerId, buyerId: scenario.policy.buyerId, price: PRICES[providerId], paymentWindowMs: 300_000, payment },
      buyerPublicKeyPem: pem(buyer.publicKey), token, identityPrivateKey,
      contentGenerator: async (request) => ({ productId: request.productId, ka: "ხელნაკეთი ლურჯი ჭიქა.", en: "A handmade blue mug." }),
      tasks: createMemoryTaskStore(), requestTimeoutMs: 5000
    });
  }
  function pinned(entries: { providerId: string; endpoint: string; publicKeyPem: string }[]) {
    const { network, genesisHash, tokenProgram, mint, decimals } = scenario.policy.payment;
    return createProviderRegistry(entries.map((entry) => ({
      ...entry, protocolVersion: PROTOCOL_VERSION, extension: COMMERCE_EXTENSION, serviceId: "product-content",
      outputSchemaVersion: "product-content:v1", acceptanceRules: "bounded-bilingual-content:v1",
      payment: { network, genesisHash, tokenProgram, mint, decimals, recipientOwner, recipientTokenAccount }
    })), { allowLoopbackHttp: true });
  }
  const realRegistry = () => pinned((["provider-a", "provider-b"] as const).map((providerId) => ({
    providerId, endpoint: providers[providerId]!.endpoint, publicKeyPem: providers[providerId]!.publicKeyPem
  })));
  const configured = (Object.keys(TOKENS) as ("provider-a" | "provider-b")[]).map((providerId) => ({ providerId, token: TOKENS[providerId] }));

  beforeAll(async () => {
    providers["provider-a"] = await start("provider-a", generateKeyPairSync("ed25519").privateKey);
    providers["provider-b"] = await start("provider-b", generateKeyPairSync("ed25519").privateKey);
  });
  afterAll(() => {
    for (const provider of [...Object.values(providers), ...extra]) provider?.close();
  });

  it("refuses missing, wrong, foreign-provider and malformed bearer tokens on discovery and messaging", async () => {
    const provider = providers["provider-b"]!;
    const origin = new URL(provider.endpoint).origin;
    for (const authorization of [
      undefined, `Bearer ${TOKENS["provider-a"]}`, `Bearer ${"00".repeat(32)}`, `Basic ${TOKENS["provider-b"]}`,
      `bearer ${TOKENS["provider-b"]}`, `Bearer ${TOKENS["provider-b"].toUpperCase()}`, `Bearer  ${TOKENS["provider-b"]}`,
      `Bearer ${TOKENS["provider-b"]}0`, TOKENS["provider-b"]
    ]) {
      const headers: Record<string, string> = {
        "a2a-version": "1.0", "a2a-extensions": COMMERCE_EXTENSION, "content-type": "application/json",
        ...(authorization === undefined ? {} : { authorization })
      };
      const card = await fetch(`${origin}/.well-known/agent-card.json`, { headers });
      const message = await fetch(provider.endpoint, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: {} }) });
      for (const response of [card, message]) {
        expect(response.status).toBe(401);
        const text = await response.text();
        expect(text).not.toContain(TOKENS["provider-b"]);
        expect(text).not.toContain("BEGIN PUBLIC KEY");
      }
    }
    expect(provider.generations()).toBe(0);
  });

  it("refuses quote requests and acceptances signed by a key other than the pinned buyer", async () => {
    const registry = realRegistry();
    const forged = await collectLocalOffers({ request: scenario.request, policy: scenario.policy, registry, providers: configured, buyerPrivateKey: attacker.privateKey });
    expect(forged.unavailable).toEqual(["provider-a", "provider-b"]);
    expect(forged.selection.selected).toBeNull();

    const collected = await collectLocalOffers({ request: scenario.request, policy: scenario.policy, registry, providers: configured, buyerPrivateKey: buyer.privateKey });
    const acceptance = collected.acceptance!;
    expect(acceptance.agreement.providerId).toBe("provider-a");
    const client = collected.clients.get("provider-a")!;
    await expect(deliverLocalFixture(client, acceptance, registry, attacker.privateKey)).rejects.toThrow();
    expect(providers["provider-a"]!.generations()).toBe(0);
    const delivered = await deliverLocalFixture(client, acceptance, registry, buyer.privateKey);
    expect(delivered.payload.agreementHash).toBe(acceptance.agreementHash);
    expect(providers["provider-a"]!.generations()).toBe(1);
  });

  it("never selects an endpoint that copies provider-a's public card but signs with another key", async () => {
    // The impostor serves the real provider-a card identity (public data) through a
    // proxy at the pinned endpoint, so card validation passes; only its key differs.
    const impostor = await start("provider-a", generateKeyPairSync("ed25519").privateKey);
    extra.push(impostor);
    let posts = 0;
    let proxyEndpoint = "";
    const legitimatePem = providers["provider-a"]!.publicKeyPem;
    const swap = (value: unknown): unknown => value === impostor.endpoint ? proxyEndpoint : value === impostor.publicKeyPem ? legitimatePem :
      Array.isArray(value) ? value.map(swap) : value && typeof value === "object" ?
        Object.fromEntries(Object.entries(value).map(([key, item]) => [key, swap(item)])) : value;
    const proxy = await listen((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        const card = request.url === "/.well-known/agent-card.json";
        if (request.method === "POST") posts += 1;
        const forwarded: Record<string, string> = {};
        for (const name of ["authorization", "a2a-version", "a2a-extensions", "content-type"]) {
          const value = request.headers[name];
          if (typeof value === "string") forwarded[name] = value;
        }
        const upstream = await fetch(card ? `${new URL(impostor.endpoint).origin}${request.url}` : impostor.endpoint, {
          method: request.method ?? "GET", headers: forwarded, ...(request.method === "POST" ? { body: Buffer.concat(chunks) } : {})
        });
        let text = await upstream.text();
        if (card && upstream.ok) text = JSON.stringify(swap(JSON.parse(text)));
        response.writeHead(upstream.status, { "content-type": "application/json" }).end(text);
      })().catch(() => { if (!response.headersSent) response.writeHead(502); response.end(); });
    });
    proxyEndpoint = `${proxy.origin}/a2a`;
    try {
      const registry = pinned([
        { providerId: "provider-a", endpoint: proxyEndpoint, publicKeyPem: legitimatePem },
        { providerId: "provider-b", endpoint: providers["provider-b"]!.endpoint, publicKeyPem: providers["provider-b"]!.publicKeyPem }
      ]);
      const collected = await collectLocalOffers({ request: scenario.request, policy: scenario.policy, registry, providers: configured, buyerPrivateKey: buyer.privateKey });
      expect(posts).toBeGreaterThan(0); // The card was accepted; the signed offer was refused.
      expect(collected.unavailable).toEqual(["provider-a"]);
      expect(collected.selection.selected?.providerId).toBe("provider-b");
      expect(collected.clients.has("provider-a")).toBe(false);
      expect(collected.acceptance?.agreement.providerId).toBe("provider-b");
      expect(impostor.generations()).toBe(0);
    } finally {
      await proxy.close();
    }
  });
});
