import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createDemoSessions, SessionError } from "../src/sessions.js";
import type { DemoSessionOptions, SessionRecord, SessionStore } from "../src/sessions.js";

const credential = "offline-demo-credential";
const origin = "https://demo.example";
const initialTime = 1_800_000_000_000;

/** Temporary test storage only. Never exported or used by application code. */
function fixture(options: Partial<DemoSessionOptions> = {}) {
  const records = new Map<string, SessionRecord>();
  let time = initialTime;
  const store: SessionStore = {
    insert: vi.fn(async (record) => {
      if (records.has(record.idHash)) return false;
      records.set(record.idHash, record);
      return true;
    }),
    get: vi.fn(async (idHash) => records.get(idHash) ?? null),
    delete: vi.fn(async (idHash) => { records.delete(idHash); })
  };
  const sessions = createDemoSessions({
    credential, origin, userId: "demo-user", lifetimeMs: 60_000, now: () => time, ...options
  }, store);
  const request = (method = "GET", headers: Record<string, string> = {}) => ({
    method, headers: new Headers(headers)
  });
  const login = async () => sessions.login(request("POST", {
    origin: options.origin ?? origin, "content-type": "application/json"
  }), credential);
  return { sessions, records, store, request, login, setTime: (value: number) => { time = value; } };
}

function browserCookie(setCookie: string): string {
  return setCookie.split(";")[0]!;
}

describe("demo session configuration", () => {
  it.each([
    { credential: "" }, { credential: "short" }, { credential: "x".repeat(1025) },
    { credential: ` ${credential}` }, { userId: "" }, { userId: "bad\nuser" },
    { origin: "invalid" }, { origin: `${origin}/` }, { origin: `${origin}?x=1` },
    { origin: "https://user:password@demo.example" }, { origin: "http://demo.example" },
    { origin: "http://localhost:3000", allowLoopbackHttp: true },
    { origin: "http://192.168.1.1:3000", allowLoopbackHttp: true },
    { lifetimeMs: 0 }, { lifetimeMs: 999 }, { lifetimeMs: 1001 },
    { lifetimeMs: 86_401_000 }, { lifetimeMs: NaN }
  ])("rejects invalid config without echoing values: %j", (options) => {
    expect(() => fixture(options)).toThrow("Invalid demo session configuration");
  });
  it("uses secure HttpOnly host cookies by default", async () => {
    const context = fixture();
    const result = await context.login();
    expect(result.setCookie).toMatch(/^__Host-aetherx-session=[0-9a-f]{64}; /);
    expect(result.setCookie).toContain("Path=/; HttpOnly; SameSite=Strict; Max-Age=60; Secure");
    expect(result.setCookie).not.toContain("Domain=");
    expect(result.setCookie).not.toContain(credential);
  });
  it.each(["http://127.0.0.1:3000", "http://[::1]:3000"])(
    "permits an explicitly enabled loopback fixture origin %s", async (localOrigin) => {
      const context = fixture({ origin: localOrigin, allowLoopbackHttp: true });
      const result = await context.login();
      expect(result.setCookie).toMatch(/^aetherx-fixture-session=/);
      expect(result.setCookie).toContain("HttpOnly; SameSite=Strict");
      expect(result.setCookie).not.toContain("Secure");
    }
  );
  it("keeps Secure for HTTPS even when loopback HTTP is enabled", async () => {
    const result = await fixture({ allowLoopbackHttp: true }).login();
    expect(result.setCookie).toContain("; Secure");
  });
});

describe("credential login and stored credentials", () => {
  it("creates independent opaque sessions and stores only their hashes", async () => {
    const context = fixture();
    const first = await context.login();
    const second = await context.login();
    expect(first.setCookie).not.toBe(second.setCookie);
    expect(first.csrfToken).toMatch(/^[0-9a-f]{64}$/);
    expect(first.csrfToken).not.toBe(second.csrfToken);
    const token = browserCookie(first.setCookie).split("=")[1]!;
    const digest = (value: string) => createHash("sha256").update(value).digest("hex");
    const record = context.records.get(digest(token));
    expect(record).toMatchObject({
      idHash: digest(token), csrfHash: digest(first.csrfToken), userId: "demo-user",
      origin, issuedAt: initialTime, expiresAt: initialTime + 60_000
    });
    expect(JSON.stringify([...context.records.values()])).not.toContain(token);
    expect(JSON.stringify([...context.records.values()])).not.toContain(first.csrfToken);
    expect(JSON.stringify([...context.records.values()])).not.toContain(credential);
    expect(Object.isFrozen(record)).toBe(true);
  });
  it.each(["wrong-credential", "", null, 42, {}, "x".repeat(1025), `${credential} `])(
    "rejects invalid credentials without writing a session: %j", async (input) => {
      const context = fixture();
      await expect(context.sessions.login(context.request("POST", {
        origin, "content-type": "application/json"
      }), input)).rejects.toMatchObject({ code: "UNAUTHENTICATED", status: 401 });
      expect(context.store.insert).not.toHaveBeenCalled();
    }
  );
  it.each([
    {}, { origin: "https://attacker.example", "content-type": "application/json" },
    { origin: "null", "content-type": "application/json" },
    { origin, "content-type": "application/x-www-form-urlencoded" },
    { origin, "content-type": "text/plain" },
    { origin, "content-type": "application/json", "sec-fetch-site": "cross-site" },
    { origin, "content-type": "application/json", "sec-fetch-site": "same-site" }
  ])("blocks login CSRF: %j", async (headers) => {
    const context = fixture();
    await expect(context.sessions.login(context.request("POST", headers), credential))
      .rejects.toMatchObject({ code: "CSRF_REJECTED", status: 403 });
    expect(context.store.insert).not.toHaveBeenCalled();
  });
  it("does not use Referer, Host, or forwarded headers as an Origin fallback", async () => {
    const context = fixture();
    await expect(context.sessions.login(context.request("POST", {
      referer: `${origin}/login`, host: "demo.example", "x-forwarded-host": "demo.example",
      "content-type": "application/json"
    }), credential)).rejects.toMatchObject({ status: 403 });
  });
  it("accepts JSON charset and same-origin browser requests", async () => {
    const context = fixture();
    await expect(context.sessions.login(context.request("POST", {
      origin, "content-type": "application/json; charset=utf-8", "sec-fetch-site": "same-origin"
    }), credential)).resolves.toMatchObject({ userId: "demo-user" });
  });
  it.each(["GET", "HEAD", "DELETE", "OPTIONS"])("refuses %s login", async (method) => {
    const context = fixture();
    await expect(context.sessions.login(context.request(method), credential))
      .rejects.toMatchObject({ status: 405 });
  });
  it("rejects insert collisions without replacing an existing record", async () => {
    const context = fixture();
    vi.mocked(context.store.insert).mockResolvedValue(false);
    await expect(context.login()).rejects.toMatchObject({ code: "SESSION_UNAVAILABLE", status: 503 });
    expect(context.records.size).toBe(0);
  });
  it("does not reuse a caller-supplied session cookie during login", async () => {
    const context = fixture();
    const result = await context.sessions.login(context.request("POST", {
      origin, "content-type": "application/json", cookie: `__Host-aetherx-session=${"ab".repeat(32)}`
    }), credential);
    expect(result.setCookie).not.toContain("ab".repeat(32));
  });
});

describe("authentication, expiry, and cookie parsing", () => {
  it.each(["GET", "HEAD"])("authenticates %s without exposing session secrets", async (method) => {
    const context = fixture();
    const login = await context.login();
    const identity = await context.sessions.authenticate(context.request(method, {
      cookie: `other=value; ${browserCookie(login.setCookie)}`
    }));
    expect(identity).toEqual({ userId: "demo-user", issuedAt: initialTime, expiresAt: initialTime + 60_000 });
    expect(Object.isFrozen(identity)).toBe(true);
  });
  it.each([
    "", "other=value", "__Host-aetherx-session=", "__Host-aetherx-session=invalid",
    `__Host-aetherx-session=${"ab".repeat(32)}`,
    `__Host-aetherx-session=${"AB".repeat(32)}`,
    `__Host-aetherx-session=%61${"ab".repeat(32)}`,
    `aetherx-fixture-session=${"ab".repeat(32)}`,
    `other=${"x".repeat(8193)}`
  ])("rejects missing, malformed, unknown, or oversized cookies", async (cookie) => {
    const context = fixture();
    await expect(context.sessions.authenticate(context.request("GET", { cookie })))
      .rejects.toMatchObject({ code: "UNAUTHENTICATED", status: 401 });
  });
  it("rejects duplicate session cookies rather than choosing one", async () => {
    const context = fixture();
    const login = await context.login();
    const cookie = browserCookie(login.setCookie);
    await expect(context.sessions.authenticate(context.request("GET", { cookie: `${cookie}; ${cookie}` })))
      .rejects.toMatchObject({ status: 401 });
  });
  it.each([60_000, 60_001, -1])("rejects expired or future-issued sessions at offset %s", async (offset) => {
    const context = fixture();
    const login = await context.login();
    context.setTime(initialTime + offset);
    await expect(context.sessions.authenticate(context.request("GET", {
      cookie: browserCookie(login.setCookie)
    }))).rejects.toMatchObject({ status: 401 });
    expect(context.records.size).toBe(0);
  });
  it("allows the last millisecond before expiry", async () => {
    const context = fixture();
    const login = await context.login();
    context.setTime(initialTime + 59_999);
    await expect(context.sessions.authenticate(context.request("GET", {
      cookie: browserCookie(login.setCookie)
    }))).resolves.toMatchObject({ userId: "demo-user" });
  });
  it.each([
    { userId: "other-user" }, { origin: "https://other.example" }, { csrfHash: "invalid" },
    { idHash: "ab".repeat(32) }, { issuedAt: NaN }, { expiresAt: initialTime + 120_000 }
  ])("rejects corrupt or misbound storage rows: %j", async (change) => {
    const context = fixture();
    const login = await context.login();
    const [key, record] = [...context.records][0]!;
    context.records.set(key, { ...record, ...change });
    await expect(context.sessions.authenticate(context.request("GET", {
      cookie: browserCookie(login.setCookie)
    }))).rejects.toMatchObject({ status: 401 });
  });
  it.each([NaN, Infinity, -1, 8_640_000_000_000_000])("fails closed on invalid clock %s", async (time) => {
    const context = fixture();
    context.setTime(time);
    await expect(context.login()).rejects.toMatchObject({ status: 503 });
  });
  it("redacts a failing injected clock", async () => {
    const context = fixture({ now: () => { throw new Error(`private-${credential}`); } });
    await expect(context.login()).rejects.toEqual(new SessionError("SESSION_UNAVAILABLE", 503));
  });
});

describe("unsafe request CSRF and logout", () => {
  it.each(["POST", "PUT", "PATCH", "DELETE"])("requires both Origin and CSRF token for %s", async (method) => {
    const context = fixture();
    const login = await context.login();
    const cookie = browserCookie(login.setCookie);
    for (const headers of [
      { cookie }, { cookie, origin }, { cookie, "x-csrf-token": login.csrfToken },
      { cookie, origin: "https://attacker.example", "x-csrf-token": login.csrfToken },
      { cookie, origin, "x-csrf-token": "ab".repeat(32) },
      { cookie, origin, "x-csrf-token": login.csrfToken, "sec-fetch-site": "cross-site" }
    ]) {
      await expect(context.sessions.authenticate(context.request(method, headers)))
        .rejects.toMatchObject({ code: "CSRF_REJECTED", status: 403 });
    }
    await expect(context.sessions.authenticate(context.request(method, {
      cookie, origin, "x-csrf-token": login.csrfToken
    }))).resolves.toMatchObject({ userId: "demo-user" });
  });
  it("rejects a valid CSRF token from another session", async () => {
    const context = fixture();
    const first = await context.login();
    const second = await context.login();
    await expect(context.sessions.authenticate(context.request("POST", {
      cookie: browserCookie(first.setCookie), origin, "x-csrf-token": second.csrfToken
    }))).rejects.toMatchObject({ status: 403 });
  });
  it("deletes only the authenticated session and clears the exact cookie", async () => {
    const context = fixture();
    const first = await context.login();
    const second = await context.login();
    const result = await context.sessions.logout(context.request("POST", {
      cookie: browserCookie(first.setCookie), origin, "x-csrf-token": first.csrfToken
    }));
    expect(result.setCookie).toBe("__Host-aetherx-session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Secure");
    await expect(context.sessions.authenticate(context.request("GET", {
      cookie: browserCookie(first.setCookie)
    }))).rejects.toMatchObject({ status: 401 });
    await expect(context.sessions.authenticate(context.request("GET", {
      cookie: browserCookie(second.setCookie)
    }))).resolves.toMatchObject({ userId: "demo-user" });
  });
  it("does not let GET or unprotected POST log out a session", async () => {
    const context = fixture();
    const login = await context.login();
    const cookie = browserCookie(login.setCookie);
    await expect(context.sessions.logout(context.request("GET", { cookie }))).rejects.toMatchObject({ status: 405 });
    await expect(context.sessions.logout(context.request("POST", { cookie }))).rejects.toMatchObject({ status: 403 });
    expect(context.store.delete).not.toHaveBeenCalled();
  });
  it("refuses unsupported methods even with a valid cookie", async () => {
    const context = fixture();
    const login = await context.login();
    await expect(context.sessions.authenticate(context.request("TRACE", {
      cookie: browserCookie(login.setCookie)
    }))).rejects.toMatchObject({ status: 405 });
  });
});

describe("storage failure containment", () => {
  it("never authenticates an expired session when cleanup fails", async () => {
    const context = fixture();
    const login = await context.login();
    context.setTime(initialTime + 60_000);
    vi.mocked(context.store.delete).mockRejectedValue(new Error("Unavailable test store"));
    await expect(context.sessions.authenticate(context.request("GET", {
      cookie: browserCookie(login.setCookie)
    }))).rejects.toMatchObject({ status: 503 });
  });
  it.each(["insert", "get", "delete"] as const)("redacts %s failures and fails closed", async (operation) => {
    const context = fixture();
    const login = await context.login();
    vi.mocked(context.store[operation]).mockRejectedValue(new Error(`private-${credential}`));
    const action = operation === "insert" ? context.login() :
      operation === "get" ? context.sessions.authenticate(context.request("GET", {
        cookie: browserCookie(login.setCookie)
      })) : context.sessions.logout(context.request("POST", {
        cookie: browserCookie(login.setCookie), origin, "x-csrf-token": login.csrfToken
      }));
    await expect(action).rejects.toEqual(new SessionError("SESSION_UNAVAILABLE", 503));
  });
});
