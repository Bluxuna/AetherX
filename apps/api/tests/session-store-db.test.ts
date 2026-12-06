/**
 * S2-02 over durable storage: the real session core and HTTP handlers run on
 * the PostgreSQL session store (`@aetherx/db`) as the API role. Covers the
 * demo-credential login, protected access, CSRF on the state-changing route,
 * logout, expiry with an injected clock, and a restart. Loopback HTTP only; no
 * production startup. Skipped without AETHERX_TEST_DATABASE_URL (CI sets it).
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { RequestListener, Server } from "node:http";
import { createPostgresSessionStore } from "@aetherx/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase, TEST_ADMIN_URL } from "../../../packages/db/tests/test-database.js";
import type { TestDatabase } from "../../../packages/db/tests/test-database.js";
import { createSessionRoutes } from "../src/session-routes.js";
import { createDemoSessions } from "../src/sessions.js";

type Pool = ReturnType<TestDatabase["pool"]>;

const credential = "offline-durable-credential";
const initialTime = 1_800_000_000_000;
const lifetimeMs = 60_000;
const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

let db: TestDatabase;
let template: Pool;
let server: Server;
let origin: string;
/** Swapped to simulate a process restart; the HTTP listener itself is not the durable part. */
let routes: RequestListener = (_request, response) => response.end();
let pools: Pool[] = [];
let time = initialTime;

/**
 * A fresh API-role pool this file owns and may close. It copies the helper's
 * connection settings; this app has no direct `pg` dependency.
 */
function openPool(): Pool {
  const PoolClass = template.constructor as new (config: Pool["options"]) => Pool;
  const pool = new PoolClass({ ...template.options });
  pools.push(pool);
  return pool;
}

/** Everything a restarted API process would rebuild: pool, store, core, and routes. */
function startApi(userId = "demo-user"): Pool {
  const pool = openPool();
  routes = createSessionRoutes(createDemoSessions({
    origin, credential, userId, allowLoopbackHttp: true, lifetimeMs, now: () => time
  }, createPostgresSessionStore(pool)));
  return pool;
}

function post(path: string, body: string, headers: Record<string, string> = {}) {
  return fetch(`${origin}${path}`, { method: "POST", body, headers: { origin, "content-type": "application/json", ...headers } });
}

function identity(cookie?: string) {
  return fetch(`${origin}/auth/session`, cookie ? { headers: { cookie } } : {});
}

async function login() {
  const response = await post("/auth/login", JSON.stringify({ credential }));
  expect(response.status).toBe(200);
  const body = await response.json() as { userId: string; csrfToken: string; expiresAt: number };
  const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  return { body, cookie, token: cookie.slice(cookie.indexOf("=") + 1) };
}

async function rows() {
  const result = await db.owner.query<{ id_hash: string; csrf_hash: string; user_id: string; row: string }>(
    "SELECT id_hash, csrf_hash, user_id, s::text AS row FROM aetherx.sessions s");
  return result.rows;
}

describe.skipIf(!TEST_ADMIN_URL)("S2-02 demo sessions over the PostgreSQL store (actual database, API role)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    template = db.pool("api");
    await db.owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ('demo-user', 'Demo')");
    server = createServer({ maxHeaderSize: 16_384 }, (request, response) => routes(request, response));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    origin = `http://127.0.0.1:${address.port}`;
  });
  beforeEach(async () => {
    time = initialTime;
    await db.owner.query("DELETE FROM aetherx.sessions");
    startApi();
  });
  afterEach(async () => {
    await Promise.all(pools.filter((pool) => !pool.ended && !pool.ending).map((pool) => pool.end()));
    pools = [];
  });
  afterAll(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await db?.drop();
  });

  it("logs in with the demo credential, protects access and logout with CSRF, and revokes the cookie", async () => {
    const wrong = await post("/auth/login", JSON.stringify({ credential: "not-the-demo-credential" }));
    expect(wrong.status).toBe(401);
    expect(await rows()).toHaveLength(0);

    const loggedIn = await login();
    expect(loggedIn.body).toEqual({ userId: "demo-user", csrfToken: expect.stringMatching(/^[0-9a-f]{64}$/), expiresAt: initialTime + lifetimeMs });
    const stored = await rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ id_hash: sha256(loggedIn.token), csrf_hash: sha256(loggedIn.body.csrfToken), user_id: "demo-user" });
    expect(stored[0]?.row).not.toContain(loggedIn.token);
    expect(stored[0]?.row).not.toContain(loggedIn.body.csrfToken);

    const ok = await identity(loggedIn.cookie);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ userId: "demo-user", issuedAt: initialTime, expiresAt: initialTime + lifetimeMs });
    for (const cookie of [undefined, `aetherx-fixture-session=${"0".repeat(64)}`, `aetherx-fixture-session=${loggedIn.body.csrfToken}`]) {
      const refused = await identity(cookie);
      expect(refused.status).toBe(401);
      expect(await refused.json()).toEqual({ error: "UNAUTHENTICATED" });
    }

    // State change without the session's CSRF token, or cross-origin with it, is refused and deletes nothing.
    for (const headers of [{}, { "x-csrf-token": "0".repeat(64) }, { "x-csrf-token": loggedIn.body.csrfToken, origin: "http://127.0.0.1:1" }]) {
      const refused = await post("/auth/logout", "{}", { cookie: loggedIn.cookie, ...headers });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ error: "CSRF_REJECTED" });
    }
    expect(await rows()).toHaveLength(1);
    expect((await identity(loggedIn.cookie)).status).toBe(200);

    const logout = await post("/auth/logout", "{}", { cookie: loggedIn.cookie, "x-csrf-token": loggedIn.body.csrfToken });
    expect(logout.status).toBe(200);
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await rows()).toHaveLength(0);
    expect((await identity(loggedIn.cookie)).status).toBe(401);
    const again = await post("/auth/logout", "{}", { cookie: loggedIn.cookie, "x-csrf-token": loggedIn.body.csrfToken });
    expect(again.status).toBe(401);
  });

  it("expires at the exact boundary of the injected clock and deletes the durable row", async () => {
    const loggedIn = await login();
    time = initialTime + lifetimeMs - 1;
    expect((await identity(loggedIn.cookie)).status).toBe(200);
    time = initialTime + lifetimeMs;
    expect((await identity(loggedIn.cookie)).status).toBe(401);
    expect(await rows()).toHaveLength(0);
    // Rewinding the clock cannot revive it: the row is gone.
    time = initialTime;
    expect((await identity(loggedIn.cookie)).status).toBe(401);
  });

  it("keeps a session across a restart, with no fallback while the database is unreachable", async () => {
    const first = pools[0]!;
    const loggedIn = await login();
    await first.end();
    const down = await identity(loggedIn.cookie);
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ error: "SESSION_UNAVAILABLE" });

    startApi();
    expect((await identity(loggedIn.cookie)).status).toBe(200);
    const logout = await post("/auth/logout", "{}", { cookie: loggedIn.cookie, "x-csrf-token": loggedIn.body.csrfToken });
    expect(logout.status).toBe(200);
    startApi();
    expect((await identity(loggedIn.cookie)).status).toBe(401);
  });

  it("refuses a session for a demo user that does not exist and stores nothing", async () => {
    startApi("ghost-user");
    const response = await post("/auth/login", JSON.stringify({ credential }));
    expect(response.status).toBe(503);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(await rows()).toHaveLength(0);
  });
});
