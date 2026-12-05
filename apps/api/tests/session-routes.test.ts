import { createServer, request as httpRequest } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { createDemoSessions } from "../src/sessions.js";
import type { SessionRecord, SessionStore } from "../src/sessions.js";
import { createSessionRoutes } from "../src/session-routes.js";

const credential = "offline-route-credential";
const initialTime = 1_800_000_000_000;

/** Only this fixture starts HTTP or provides temporary storage. */
async function withServer(action: (fixture: {
  origin: string; records: Map<string, SessionRecord>; store: SessionStore;
  setTime(value: number): void;
}) => Promise<void>, bodyTimeoutMs = 2000) {
  let time = initialTime;
  const records = new Map<string, SessionRecord>();
  const store: SessionStore = {
    insert: vi.fn(async (record) => {
      if (records.has(record.idHash)) return false;
      records.set(record.idHash, record);
      return true;
    }),
    get: vi.fn(async (idHash) => records.get(idHash) ?? null),
    delete: vi.fn(async (idHash) => { records.delete(idHash); })
  };
  const server = createServer({ maxHeaderSize: 16_384 }, (request, response) => routes(request, response));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  const origin = `http://127.0.0.1:${address.port}`;
  const routes = createSessionRoutes(createDemoSessions({
    origin, credential, userId: "demo-user", allowLoopbackHttp: true,
    lifetimeMs: 60_000, now: () => time
  }, store), { bodyTimeoutMs });
  try {
    await action({ origin, records, store, setTime: (value) => { time = value; } });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

function post(origin: string, path: string, body: string, headers: Record<string, string> = {}) {
  return fetch(`${origin}${path}`, {
    method: "POST", body, headers: { origin, "content-type": "application/json", ...headers }
  });
}

async function login(origin: string) {
  const response = await post(origin, "/auth/login", JSON.stringify({ credential }));
  expect(response.status).toBe(200);
  const body = await response.json() as { userId: string; csrfToken: string; expiresAt: number };
  const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  return { body, cookie, response };
}

function rawPost(origin: string, options: {
  headers?: Record<string, string | string[]>; chunks?: string[]; finish?: boolean;
}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const outgoing = httpRequest(`${origin}/auth/login`, {
      method: "POST", headers: { origin, "content-type": "application/json", ...options.headers }
    }, (incoming) => {
      const chunks: Buffer[] = [];
      incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
      incoming.on("error", reject);
      incoming.on("end", () => resolve({
        status: incoming.statusCode!, body: Buffer.concat(chunks).toString("utf8")
      }));
    });
    outgoing.on("error", reject);
    outgoing.setTimeout(3000, () => outgoing.destroy(new Error("Fixture timeout")));
    outgoing.flushHeaders();
    for (const chunk of options.chunks ?? []) outgoing.write(chunk);
    if (options.finish !== false) outgoing.end();
  });
}

describe("session HTTP integration", () => {
  it("logs in, reads identity, and logs out over real loopback HTTP", async () => {
    await withServer(async ({ origin, records }) => {
      const loggedIn = await login(origin);
      expect(loggedIn.body.userId).toBe("demo-user");
      expect(loggedIn.body.csrfToken).toMatch(/^[0-9a-f]{64}$/);
      expect(loggedIn.body.expiresAt).toBe(initialTime + 60_000);
      expect(loggedIn.response.headers.get("set-cookie")).toContain("HttpOnly; SameSite=Strict");
      expect(records.size).toBe(1);
      const identity = await fetch(`${origin}/auth/session`, { headers: { cookie: loggedIn.cookie } });
      expect(identity.status).toBe(200);
      expect(await identity.json()).toEqual({
        userId: "demo-user", issuedAt: initialTime, expiresAt: initialTime + 60_000
      });
      const logout = await post(origin, "/auth/logout", "{}", {
        cookie: loggedIn.cookie, "x-csrf-token": loggedIn.body.csrfToken
      });
      expect(logout.status).toBe(200);
      expect(await logout.json()).toEqual({ loggedOut: true });
      expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
      expect(records.size).toBe(0);
      const rejected = await fetch(`${origin}/auth/session`, { headers: { cookie: loggedIn.cookie } });
      expect(rejected.status).toBe(401);
    });
  });
  it("marks both success and error responses no-store", async () => {
    await withServer(async ({ origin }) => {
      const loggedIn = await login(origin);
      const missing = await fetch(`${origin}/auth/session`);
      const wrong = await post(origin, "/auth/login", '{"credential":"wrong"}');
      for (const response of [loggedIn.response, missing, wrong]) {
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("pragma")).toBe("no-cache");
        expect(response.headers.get("vary")).toBe("Cookie");
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(response.headers.get("access-control-allow-origin")).toBeNull();
      }
      await missing.text();
      await wrong.text();
    });
  });
  it("rejects expiry at the exact boundary over HTTP", async () => {
    await withServer(async ({ origin, setTime, records }) => {
      const loggedIn = await login(origin);
      setTime(initialTime + 60_000);
      const result = await fetch(`${origin}/auth/session`, { headers: { cookie: loggedIn.cookie } });
      expect(result.status).toBe(401);
      expect(records.size).toBe(0);
    });
  });
  it("returns no response body for an authenticated HEAD", async () => {
    await withServer(async ({ origin }) => {
      const loggedIn = await login(origin);
      const result = await fetch(`${origin}/auth/session`, {
        method: "HEAD", headers: { cookie: loggedIn.cookie }
      });
      expect(result.status).toBe(200);
      expect(await result.text()).toBe("");
      expect(result.headers.get("cache-control")).toBe("no-store");
    });
  });
  it.each([
    "/missing", "/auth/login?next=/", "/auth/%6cogin", "/auth//login"
  ])("does not normalize or redirect path %s", async (path) => {
    await withServer(async ({ origin }) => {
      const result = await post(origin, path, JSON.stringify({ credential }));
      expect(result.status).toBe(404);
      expect(result.headers.get("location")).toBeNull();
    });
  });
  it.each([
    ["/auth/login", "GET", "POST"], ["/auth/logout", "GET", "POST"],
    ["/auth/session", "POST", "GET, HEAD"], ["/auth/session", "OPTIONS", "GET, HEAD"]
  ])("rejects %s %s without mutation", async (path, method, allowed) => {
    await withServer(async ({ origin, records }) => {
      const result = await fetch(`${origin}${path}`, { method });
      expect(result.status).toBe(405);
      expect(result.headers.get("allow")).toBe(allowed);
      expect(records.size).toBe(0);
    });
  });
  it.each([
    '{"credential":"offline-route-credential","credential":"wrong"}',
    '{"credential":"offline-route-credential","userId":"other-user"}',
    "null", "[]", "{}", "{"
  ])("rejects malformed or ambiguous login bodies: %s", async (body) => {
    await withServer(async ({ origin, records }) => {
      const result = await post(origin, "/auth/login", body);
      expect(result.status).toBe(400);
      expect(records.size).toBe(0);
      expect(await result.text()).not.toContain(credential);
    });
  });
  it.each(["text/plain", "application/x-www-form-urlencoded"])("requires JSON, not %s", async (type) => {
    await withServer(async ({ origin, records }) => {
      const result = await post(origin, "/auth/login", JSON.stringify({ credential }), { "content-type": type });
      expect(result.status).toBe(415);
      expect(records.size).toBe(0);
    });
  });
  it("rejects declared and chunked oversized bodies", async () => {
    await withServer(async ({ origin, records }) => {
      const declared = await post(origin, "/auth/login", "x".repeat(2049));
      expect(declared.status).toBe(413);
      const chunked = await rawPost(origin, { chunks: ["x".repeat(1024), "x".repeat(1025)] });
      expect(chunked.status).toBe(413);
      expect(records.size).toBe(0);
    });
  });
  it("accepts a valid JSON login at the exact body-size limit", async () => {
    await withServer(async ({ origin }) => {
      const json = JSON.stringify({ credential });
      const result = await post(origin, "/auth/login", json + " ".repeat(2048 - Buffer.byteLength(json)));
      expect(result.status).toBe(200);
      expect(result.headers.get("set-cookie")).not.toBeNull();
      expect(result.headers.get("cache-control")).toBe("no-store");
    });
  });
  it("times out an unfinished body without creating a session", async () => {
    await withServer(async ({ origin, records }) => {
      const result = await rawPost(origin, { chunks: ["{"], finish: false });
      expect(result.status).toBe(408);
      expect(result.body).toBe('{"error":"BODY_TIMEOUT"}');
      expect(records.size).toBe(0);
    }, 30);
  });
  it("rejects duplicate Origin headers rather than accepting the first", async () => {
    await withServer(async ({ origin }) => {
      const result = await rawPost(origin, {
        headers: { origin: [origin, origin] }, chunks: [JSON.stringify({ credential })]
      });
      expect(result.status).toBe(400);
      expect(result.body).toBe('{"error":"DUPLICATE_HEADER"}');
    });
  });
  it("rejects encoded bodies and invalid UTF-8", async () => {
    await withServer(async ({ origin, records }) => {
      const encoded = await post(origin, "/auth/login", JSON.stringify({ credential }), {
        "content-encoding": "gzip"
      });
      expect(encoded.status).toBe(415);
      const invalid = await fetch(`${origin}/auth/login`, {
        method: "POST", body: new Uint8Array([0xff]), headers: { origin, "content-type": "application/json" }
      });
      expect(invalid.status).toBe(400);
      expect(records.size).toBe(0);
    });
  });
  it("blocks login CSRF and does not trust forwarded Host", async () => {
    await withServer(async ({ origin, records }) => {
      const result = await post(origin, "/auth/login", JSON.stringify({ credential }), {
        origin: "https://attacker.example", "x-forwarded-host": new URL(origin).host
      });
      expect(result.status).toBe(403);
      expect(records.size).toBe(0);
    });
  });
  it("requires the session's CSRF token before logout", async () => {
    await withServer(async ({ origin, records }) => {
      const first = await login(origin);
      const second = await login(origin);
      for (const token of ["", "invalid", second.body.csrfToken]) {
        const result = await post(origin, "/auth/logout", "{}", {
          cookie: first.cookie, "x-csrf-token": token
        });
        expect(result.status).toBe(403);
        expect(records.size).toBe(2);
        expect(result.headers.get("set-cookie")).toBeNull();
      }
    });
  });
  it("rejects cross-origin logout even with the correct CSRF token", async () => {
    await withServer(async ({ origin, records }) => {
      const loggedIn = await login(origin);
      const result = await post(origin, "/auth/logout", "{}", {
        cookie: loggedIn.cookie, "x-csrf-token": loggedIn.body.csrfToken,
        origin: "https://attacker.example"
      });
      expect(result.status).toBe(403);
      expect(records.size).toBe(1);
      expect(result.headers.get("set-cookie")).toBeNull();
    });
  });
  it("validates logout bodies before deleting a session", async () => {
    await withServer(async ({ origin, records }) => {
      const loggedIn = await login(origin);
      const result = await post(origin, "/auth/logout", '{"unexpected":true}', {
        cookie: loggedIn.cookie, "x-csrf-token": loggedIn.body.csrfToken
      });
      expect(result.status).toBe(400);
      expect(records.size).toBe(1);
    });
  });
  it("redacts storage failures in HTTP responses", async () => {
    await withServer(async ({ origin, store }) => {
      vi.mocked(store.insert).mockRejectedValue(new Error(`private-${credential}`));
      const result = await post(origin, "/auth/login", JSON.stringify({ credential }));
      expect(result.status).toBe(503);
      expect(await result.text()).toBe('{"error":"SESSION_UNAVAILABLE"}');
      expect(result.headers.get("set-cookie")).toBeNull();
      expect(result.headers.get("cache-control")).toBe("no-store");
    });
  });
  it.each([0, 5001, 1.5])("refuses invalid body timeout %s", (bodyTimeoutMs) => {
    const store: SessionStore = {
      insert: async () => false, get: async () => null, delete: async () => {}
    };
    const sessions = createDemoSessions({ credential, userId: "demo-user", origin: "https://demo.example" }, store);
    expect(() => createSessionRoutes(sessions, { bodyTimeoutMs })).toThrow("configuration");
  });
});
