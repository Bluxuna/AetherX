import { createServer } from "node:http";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardMetadata, JobView, ProgressEvent } from "@aetherx/protocol/dashboard";
import { createDashboardRoutes } from "../src/dashboard-routes.js";
import type { DashboardStore } from "../src/dashboard-store.js";
import { createDemoSessions } from "../src/sessions.js";
import type { SessionRecord } from "../src/sessions.js";

const credential = "local-dashboard-test-credential";
const metadata: DashboardMetadata = { network: "devnet", executionMode: "offline", coordinatorAvailable: false, providers: [] };
const job: JobView = {
  agentRecords: [],
  id: "job-1", policyId: "policy-1", policyRevision: 1, revision: 1, state: "REQUESTED", providerId: null,
  agreementHash: null, amount: null, createdAt: "2026-12-06T00:00:00Z", updatedAt: "2026-12-06T00:00:00Z",
  brief: "Mug", productId: "mug", agreement: null, offers: [], result: null, receipts: [], reservation: null,
  signingAuthorized: false, retryAllowed: false, approvalAllowed: false, proposal: null, blockReason: null
};
const events: ProgressEvent[] = [1, 2].map((seq) => ({
  seq, type: "STATE_CHANGED", payload: { to: "QUOTING" }, createdAt: "2026-12-06T00:00:00Z"
}));
let server: Server;
let origin: string;
let sessions: ReturnType<typeof createDemoSessions>;
let time = Date.now();
const records = new Map<string, SessionRecord>();
const create = vi.fn<DashboardStore["create"]>(async () => {});
const savePolicy = vi.fn<DashboardStore["savePolicy"]>(async () => {});
const store: DashboardStore = {
  metadata: async () => metadata, policies: async () => [], savePolicy, revoke: async () => {},
  jobs: async () => [], job: async (owner, id) => owner === "demo-user" && id === "job-1" ? job : null,
  create, approve: async (_owner, _job, input) => input.newJobId, cancel: async () => {}, retry: async () => {},
  events: async (_owner, _job, after) => events.filter((event) => event.seq > after)
};

function post(path: string, body: string, headers: Record<string, string> = {}) {
  return fetch(`${origin}${path}`, { method: "POST", body, headers: { origin, "content-type": "application/json", ...headers } });
}
async function login() {
  const response = await post("/auth/login", JSON.stringify({ credential }));
  const body = await response.json() as { csrfToken: string };
  return { cookie: response.headers.get("set-cookie")!.split(";")[0]!, csrf: body.csrfToken };
}
async function streamChunk(cookie: string, path: string, extra: Record<string, string> = {}) {
  const abort = new AbortController();
  const response = await fetch(`${origin}${path}`, { headers: { cookie, ...extra }, signal: abort.signal });
  if (!response.ok) { abort.abort(); return { status: response.status, text: "" }; }
  const reader = response.body!.getReader();
  let text = "";
  try {
    while (!text.includes("event: progress")) {
      const chunk = await reader.read(); if (chunk.done) break;
      text += new TextDecoder().decode(chunk.value);
    }
  } finally { abort.abort(); reader.releaseLock(); }
  return { status: response.status, text };
}

describe("S5 authenticated dashboard routes (real loopback HTTP)", () => {
  beforeAll(async () => {
    server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing address");
    origin = `http://127.0.0.1:${address.port}`;
    sessions = createDemoSessions({ credential, origin, userId: "demo-user", allowLoopbackHttp: true, lifetimeMs: 60_000, now: () => time }, {
      async insert(record) { records.set(record.idHash, record); return true; },
      async get(hash) { return records.get(hash) ?? null; }, async delete(hash) { records.delete(hash); }
    });
    server.on("request", createDashboardRoutes(sessions, store, { origin, pollIntervalMs: 10, maxStreams: 2 }));
  });
  beforeEach(() => { time = Date.now(); records.clear(); create.mockClear(); savePolicy.mockClear(); });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  it.each(["/dashboard", "/policies", "/jobs", "/jobs/job-1", "/jobs/job-1/events"])("protects %s", async (path) => {
    expect((await fetch(`${origin}${path}`)).status).toBe(401);
  });
  it("uses the authenticated owner, never a user-supplied owner field", async () => {
    const identity = await login();
    const body = { jobId: "job-2", policyId: "policy-1", productId: "mug", brief: "Blue mug" };
    const response = await post("/jobs", JSON.stringify(body), { cookie: identity.cookie, "x-csrf-token": identity.csrf });
    expect(response.status).toBe(201);
    expect(create).toHaveBeenCalledWith("demo-user", body);
    const malicious = await post("/jobs", JSON.stringify({ ...body, ownerId: "another-user" }), { cookie: identity.cookie, "x-csrf-token": identity.csrf });
    expect(malicious.status).toBe(400);
    expect(create).toHaveBeenCalledTimes(1);
  });
  it("rejects mutation without CSRF and cross-origin reads", async () => {
    const identity = await login();
    expect((await post("/jobs", "{}", { cookie: identity.cookie })).status).toBe(403);
    expect((await fetch(`${origin}/dashboard`, { headers: { cookie: identity.cookie, origin: "https://attacker.example" } })).status).toBe(403);
    expect(create).not.toHaveBeenCalled();
  });
  it.each([
    '{"jobId":"job-2","jobId":"job-3"}', '{"amount":1.2}', '{"budget":1e6}',
    JSON.stringify({ jobId: "j", policyId: "p", productId: "m", brief: " " })
  ])("rejects malformed or unexpected input", async (body) => {
    const identity = await login();
    expect((await post("/jobs", body, { cookie: identity.cookie, "x-csrf-token": identity.csrf })).status).toBe(400);
    expect(create).not.toHaveBeenCalled();
  });
  it("rejects excessive bodies, invalid cursor and unknown paths", async () => {
    const identity = await login();
    const headers = { cookie: identity.cookie, "x-csrf-token": identity.csrf };
    expect((await post("/jobs", JSON.stringify({ brief: "x".repeat(40_000) }), headers)).status).toBe(400);
    expect((await fetch(`${origin}/jobs/job-1/events?after=-1`, { headers })).status).toBe(400);
    expect((await fetch(`${origin}/jobs/job-1/events?after=1?after=2`, { headers })).status).toBe(400);
    expect((await fetch(`${origin}/jobs/job-1/events`, { headers: { ...headers, "last-event-id": "1.2" } })).status).toBe(400);
    expect((await fetch(`${origin}/jobs/job-1/unknown`, { headers })).status).toBe(405);
  });
  it("returns 404 for another owner's or missing job, including its event stream", async () => {
    const identity = await login();
    for (const path of ["/jobs/other-job", "/jobs/other-job/events"]) {
      expect((await fetch(`${origin}${path}`, { headers: { cookie: identity.cookie } })).status).toBe(404);
    }
  });
  it("replays missed committed events after Last-Event-ID", async () => {
    const identity = await login();
    const first = await streamChunk(identity.cookie, "/jobs/job-1/events");
    expect(first.status).toBe(200);
    expect(first.text).toContain("id: 1");
    const replay = await streamChunk(identity.cookie, "/jobs/job-1/events", { "last-event-id": "1" });
    expect(replay.text).toContain("id: 2");
    expect(replay.text).not.toContain("id: 1");
  });
  it("accepts a query cursor for an initial stream and prefers Last-Event-ID on reconnect", async () => {
    const identity = await login();
    const replay = await streamChunk(identity.cookie, "/jobs/job-1/events?after=0", { "last-event-id": "1" });
    expect(replay.text).toContain("id: 2");
    expect(replay.text).not.toContain("id: 1");
  });
  it("closes existing streams when logout invalidates their session", async () => {
    const identity = await login();
    const response = await fetch(`${origin}/jobs/job-1/events`, { headers: { cookie: identity.cookie } });
    const reader = response.body!.getReader();
    await reader.read();
    expect((await post("/auth/logout", "{}", { cookie: identity.cookie, "x-csrf-token": identity.csrf })).status).toBe(200);
    let done = false;
    for (let index = 0; index < 20 && !done; index += 1) done = (await reader.read()).done;
    expect(done).toBe(true);
    reader.releaseLock();
  });
  it("closes existing streams at session expiry", async () => {
    const identity = await login();
    const response = await fetch(`${origin}/jobs/job-1/events`, { headers: { cookie: identity.cookie } });
    const reader = response.body!.getReader();
    await reader.read();
    time += 60_000;
    let done = false;
    for (let index = 0; index < 20 && !done; index += 1) done = (await reader.read()).done;
    expect(done).toBe(true);
    expect((await fetch(`${origin}/dashboard`, { headers: { cookie: identity.cookie } })).status).toBe(401);
    reader.releaseLock();
  });
  it("redacts unexpected storage failures", async () => {
    const identity = await login();
    create.mockRejectedValueOnce(new Error("private credential value must not escape"));
    const response = await post("/jobs", JSON.stringify({ jobId: "j", policyId: "p", productId: "m", brief: "mug" }),
      { cookie: identity.cookie, "x-csrf-token": identity.csrf });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "DASHBOARD_UNAVAILABLE" });
  });
});
