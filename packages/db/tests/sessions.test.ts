/**
 * S2-02: the PostgreSQL session store keeps only hashes, never overwrites a
 * session, and survives a restart. Runs as LOGIN members of the real roles
 * against an actual PostgreSQL server. Skipped without AETHERX_TEST_DATABASE_URL
 * (CI always sets it).
 */
import { createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPostgresSessionStore } from "../src/index.js";
import type { PostgresSessionStore, StoredSession } from "../src/index.js";
import { TEST_ADMIN_URL, createTestDatabase } from "./test-database.js";
import type { TestDatabase } from "./test-database.js";

let db: TestDatabase;
let api: pg.Pool;
let store: PostgresSessionStore;
const ISSUED = 1_800_000_000_000;
const LIFETIME = 60_000;
const ORIGIN = "https://demo.aetherx.example";

const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

/** A session as the core would create it, with the raw tokens it hands to the browser. */
function session(overrides: Partial<StoredSession> = {}): { record: StoredSession; token: string; csrfToken: string } {
  const token = randomBytes(32).toString("hex");
  const csrfToken = randomBytes(32).toString("hex");
  const record = {
    idHash: sha256(token), csrfHash: sha256(csrfToken), userId: "demo-user", origin: ORIGIN,
    issuedAt: ISSUED, expiresAt: ISSUED + LIFETIME, ...overrides
  };
  return { record, token, csrfToken };
}

async function count(): Promise<number> {
  const { rows } = await db.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM aetherx.sessions");
  return rows[0]?.n ?? -1;
}

async function errorCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe.skipIf(!TEST_ADMIN_URL)("S2-02 PostgreSQL session store (actual database, API role)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    api = db.pool("api");
    store = createPostgresSessionStore(api);
    await db.owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ('demo-user', 'Demo'), ('other-user', 'Other')");
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("stores a session and returns exactly the stored record", async () => {
    const { record } = session();
    await expect(store.insert(record)).resolves.toBe(true);
    const loaded = await store.get(record.idHash);
    expect(loaded).toEqual(record);
    expect(typeof loaded?.issuedAt).toBe("number");
    expect(Object.isFrozen(loaded)).toBe(true);
  });

  it("returns a stored row as is: expiry is the session core's decision", async () => {
    // Already expired by any clock; the core deletes it when it is presented.
    const { record } = session({ issuedAt: 1000, expiresAt: 2000 });
    await store.insert(record);
    await expect(store.get(record.idHash)).resolves.toEqual(record);
  });

  it("rejects an existing id hash without overwriting it", async () => {
    const { record } = session();
    await expect(store.insert(record)).resolves.toBe(true);
    const rebound = { ...record, csrfHash: sha256("attacker"), userId: "other-user", expiresAt: record.expiresAt + 1000 };
    await expect(store.insert(rebound)).resolves.toBe(false);
    await expect(store.get(record.idHash)).resolves.toEqual(record);
  });

  it("lets exactly one of two concurrent inserts of the same id hash win", async () => {
    const { record } = session();
    const second = { ...record, csrfHash: sha256("second") };
    const results = await Promise.all([store.insert(record), store.insert(second)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const winner = results[0] ? record : second;
    await expect(store.get(record.idHash)).resolves.toEqual(winner);
  });

  it("returns null for an unknown id hash and treats deleting it as a no-op", async () => {
    const before = await count();
    await expect(store.get(sha256("never-issued"))).resolves.toBeNull();
    await expect(store.delete(sha256("never-issued"))).resolves.toBeUndefined();
    expect(await count()).toBe(before);
  });

  it("deletes only the given session (logout)", async () => {
    const a = session().record;
    const b = session().record;
    await store.insert(a);
    await store.insert(b);
    await store.delete(a.idHash);
    await expect(store.get(a.idHash)).resolves.toBeNull();
    await expect(store.get(b.idHash)).resolves.toEqual(b);
  });

  it("cleans up expired sessions at the same boundary as the core", async () => {
    await db.owner.query("DELETE FROM aetherx.sessions");
    const early = session({ issuedAt: ISSUED, expiresAt: ISSUED + 1000 }).record;
    const late = session({ issuedAt: ISSUED, expiresAt: ISSUED + 2000 }).record;
    await store.insert(early);
    await store.insert(late);
    await expect(store.deleteExpired(early.expiresAt - 1)).resolves.toBe(0);
    await expect(store.deleteExpired(early.expiresAt)).resolves.toBe(1);
    await expect(store.get(early.idHash)).resolves.toBeNull();
    await expect(store.get(late.idHash)).resolves.toEqual(late);
    await expect(store.deleteExpired(late.expiresAt + 5000)).resolves.toBe(1);
    expect(await count()).toBe(0);
  });

  it("stores only hashes: neither raw token appears anywhere in the table", async () => {
    const { record, token, csrfToken } = session();
    await store.insert(record);
    const { rows } = await db.owner.query<{ row: string }>("SELECT s::text AS row FROM aetherx.sessions s");
    const table = rows.map((r) => r.row).join("\n");
    expect(table).toContain(record.idHash);
    expect(table).toContain(record.csrfHash);
    expect(table).not.toContain(token);
    expect(table).not.toContain(csrfToken);
  });

  it("requires an existing user (foreign key) and stores nothing otherwise", async () => {
    const { record } = session({ userId: "ghost-user" });
    expect(await errorCode(store.insert(record))).toBe("23503");
    await expect(store.get(record.idHash)).resolves.toBeNull();
  });

  it.each<[string, Partial<StoredSession>]>([
    ["a raw (unhashed) token as id", { idHash: "not-a-hash" }],
    ["an uppercase id hash", { idHash: "A".repeat(64) }],
    ["a short CSRF hash", { csrfHash: "ab" }],
    ["a user id outside the entity pattern", { userId: "-bad" }],
    ["an empty origin", { origin: "" }],
    ["an over-long origin", { origin: `https://${"a".repeat(2050)}` }],
    ["a fractional issue time", { issuedAt: ISSUED + 0.5 }],
    ["a negative issue time", { issuedAt: -1, expiresAt: 1000 }],
    ["an unsafe expiry", { expiresAt: Number.MAX_SAFE_INTEGER + 2 }],
    ["an expiry not after issue", { expiresAt: ISSUED }]
  ])("refuses to store %s", async (_name, overrides) => {
    const before = await count();
    await expect(store.insert(session(overrides).record)).rejects.toThrow(TypeError);
    expect(await count()).toBe(before);
  });

  it("validates hashes and times before querying", async () => {
    await expect(store.get("raw-token")).rejects.toThrow(TypeError);
    await expect(store.delete("A".repeat(64))).rejects.toThrow(TypeError);
    await expect(store.deleteExpired(-1)).rejects.toThrow(TypeError);
    await expect(store.deleteExpired(1.5)).rejects.toThrow(TypeError);
  });

  it("treats a stored time outside the safe integer range as corrupt", async () => {
    const { record } = session();
    await db.owner.query(`INSERT INTO aetherx.sessions (id_hash, csrf_hash, user_id, origin, issued_at_ms, expires_at_ms)
      VALUES ($1, $2, 'demo-user', $3, 0, 1152921504606846976)`, [record.idHash, record.csrfHash, ORIGIN]);
    await expect(store.get(record.idHash)).rejects.toThrow("out of range");
  });

  it("keeps sessions across closing and reopening the connection pool (restart)", async () => {
    const options = db.pool("api").options;
    const before = new pg.Pool({ ...options });
    const { record } = session();
    await expect(createPostgresSessionStore(before).insert(record)).resolves.toBe(true);
    await before.end();
    const after = new pg.Pool({ ...options });
    try {
      await expect(createPostgresSessionStore(after).get(record.idHash)).resolves.toEqual(record);
    } finally {
      await after.end();
    }
  });

  it("gives the API role no UPDATE: a session is never extended or rebound in place", async () => {
    const { record } = session();
    await store.insert(record);
    expect(await errorCode(api.query("UPDATE aetherx.sessions SET expires_at_ms = expires_at_ms + 1000 WHERE id_hash = $1",
      [record.idHash]))).toBe("42501");
    await expect(store.get(record.idHash)).resolves.toEqual(record);
  });

  it.each(["worker", "provider"] as const)("gives the %s role no access to sessions", async (role) => {
    const { record } = session();
    await store.insert(record);
    const pool = db.pool(role);
    const other = createPostgresSessionStore(pool);
    expect(await errorCode(other.get(record.idHash))).toBe("42501");
    expect(await errorCode(other.insert(session().record))).toBe("42501");
    expect(await errorCode(other.delete(record.idHash))).toBe("42501");
    expect(await errorCode(other.deleteExpired(Number.MAX_SAFE_INTEGER))).toBe("42501");
    expect(await errorCode(pool.query("UPDATE aetherx.sessions SET expires_at_ms = 1"))).toBe("42501");
    await expect(store.get(record.idHash)).resolves.toEqual(record);
  });
});
