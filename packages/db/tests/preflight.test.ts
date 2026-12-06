/**
 * S6-09: the database preflight against an actual PostgreSQL server. It
 * checks migrations, checksums, and group roles, and reports unresolved
 * payment state as a warning while leaving every row unchanged. Skipped
 * without AETHERX_TEST_DATABASE_URL.
 */
import { createHash } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_ROLES, claimSettlementLease, loadMigrations } from "../src/index.js";
import { checkDatabase, countUnresolvedPayments } from "../src/preflight.js";
import { ADDRESS, TEST_ADMIN_URL, createTestDatabase, fakeSignature, seedSettlement } from "./test-database.js";
import type { TestDatabase } from "./test-database.js";

let db: TestDatabase;

/** Every row a recovery action could touch, as text, for before/after comparison. */
async function snapshot(): Promise<string> {
  const tables = ["jobs", "payment_intents", "payment_attempts", "budget_reservations", "policies", "work_items", "job_events"];
  const parts: string[] = [];
  for (const table of tables) {
    const { rows } = await db.owner.query(`SELECT to_jsonb(t)::text AS row FROM aetherx.${table} t ORDER BY 1`);
    parts.push(`${table}:${rows.map((r: { row: string }) => r.row).join("|")}`);
  }
  return parts.join("\n");
}

describe.skipIf(!TEST_ADMIN_URL)("S6-09 database preflight (actual PostgreSQL)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("mirrors the exported group roles", async () => {
    const results = await checkDatabase(db.owner);
    expect(results.find((r) => r.name === "database.roles")?.detail).toContain(DATABASE_ROLES.join(", "));
  });

  it("passes a migrated database with no payment work", async () => {
    const results = await checkDatabase(db.owner);
    expect(results).toEqual([
      { name: "database.migrations", status: "ok", detail: `${loadMigrations().length} of ${loadMigrations().length} migrations applied; checksums match` },
      { name: "database.roles", status: "ok", detail: expect.stringContaining("4 group roles present (NOLOGIN)") as unknown },
      { name: "database.unresolved-payments", status: "ok", detail: expect.stringContaining("no unresolved") as unknown }
    ]);
  });

  it("fails on a missing, changed, or unknown migration without touching the ledger", async () => {
    const real = loadMigrations();
    const pending = [...real, { version: real.length + 1, checksum: "0".repeat(64) }];
    const [missing] = await checkDatabase(db.owner, { migrations: pending });
    expect(missing).toMatchObject({ status: "fail", detail: `not applied: ${real.length + 1}` });
    const changed = real.map((m) => m.version === 3 ? { ...m, checksum: "f".repeat(64) } : m);
    const [edited] = await checkDatabase(db.owner, { migrations: changed });
    expect(edited).toMatchObject({ status: "fail", detail: "checksum differs from the code (changed after it ran): 3" });
    const [unknown] = await checkDatabase(db.owner, { migrations: real.slice(0, -1) });
    expect(unknown).toMatchObject({ status: "fail", detail: `applied but unknown to this code: ${real.length}` });
    const { rows } = await db.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM aetherx_migrations.applied");
    expect(rows[0]?.n).toBe(real.length);
  });

  it("fails an unmigrated database and skips its payment counts", async () => {
    const admin = new pg.Client({ connectionString: TEST_ADMIN_URL });
    await admin.connect();
    try {
      const results = await checkDatabase(admin);
      expect(results[0]).toEqual({ name: "database.migrations", status: "fail", detail: "no migration ledger: the database has not been migrated" });
      expect(results[2]).toEqual({ name: "database.unresolved-payments", status: "skip", detail: "no payment tables: the database has not been migrated" });
    } finally {
      await admin.end();
    }
  });

  it("fails on a missing group role", async () => {
    const results = await checkDatabase(db.owner, { roles: [...DATABASE_ROLES, "aetherx_missing_role"] });
    expect(results[1]).toMatchObject({ status: "fail", detail: "missing group roles: aetherx_missing_role" });
  });

  it("reports unresolved payment state as a warning and leaves it unchanged", async () => {
    const bytes = Buffer.from(JSON.stringify({ jobId: "job-preflight", amount: "500000" }));
    const intentId = await seedSettlement(db.owner, {
      jobId: "job-preflight", agreementBytes: bytes, agreementHash: createHash("sha256").update(bytes).digest("hex"),
      amount: "500000", mint: ADDRESS[0], recipientOwner: ADDRESS[1], recipientTokenAccount: ADDRESS[2]
    });
    const lease = await claimSettlementLease(db.pool("worker"), { intentId, owner: "worker-a", durationMs: 60_000 });
    if (!lease) throw new Error("no settlement lease");
    await db.owner.query(
      `INSERT INTO aetherx.payment_attempts (intent_id, attempt_number, signature, wire_transaction, blockhash, last_valid_block_height, state, lease_owner, lease_fence)
       VALUES ($1, 1, $2, 'AAAA', $3, 1000, 'SIGNED', $4, $5)`, [intentId, fakeSignature(9001), ADDRESS[3], lease.owner, lease.fence.toString()]);
    await db.owner.query("UPDATE aetherx.payment_attempts SET state = 'UNKNOWN' WHERE intent_id = $1", [intentId]);

    const before = await snapshot();
    const results = await checkDatabase(db.owner);
    const again = await checkDatabase(db.owner);
    expect(await snapshot()).toBe(before);
    expect(again).toEqual(results);

    expect(results.map((r) => r.status)).toEqual(["ok", "ok", "warn"]);
    expect(results[2]?.detail).toContain("1 unfinished payment intents, 1 attempts that may still execute (1 UNKNOWN), 1 jobs in payment states, 1 reservations held");
    expect(results[2]?.detail).toContain("never delete, reset, release, or re-sign");
    expect(await countUnresolvedPayments(db.owner)).toEqual({
      intents: 1, liveAttempts: 1, unknownAttempts: 1, jobs: 1, heldReservations: 1, pendingRecords: 0
    });
    const { rows } = await db.owner.query<{ attempt: string; intent: string; reservation: string; job: string }>(
      `SELECT a.state AS attempt, i.state AS intent, r.state AS reservation, j.state AS job
         FROM aetherx.payment_attempts a JOIN aetherx.payment_intents i ON i.id = a.intent_id
         JOIN aetherx.jobs j ON j.id = i.job_id JOIN aetherx.budget_reservations r ON r.job_id = j.id WHERE i.id = $1`, [intentId]);
    expect(rows).toEqual([{ attempt: "UNKNOWN", intent: "AUTHORIZED", reservation: "RESERVED", job: "PAYMENT_PENDING" }]);
  });

  it("runs every query read-only, so a write cannot slip through", async () => {
    const writes: string[] = [];
    const spy = {
      query: async (sql: string, params?: unknown[]) => {
        if (!/^\s*(SELECT|BEGIN READ ONLY|SET LOCAL statement_timeout|ROLLBACK)\b/i.test(sql)) writes.push(sql);
        return db.owner.query(sql, params);
      }
    } as unknown as Parameters<typeof checkDatabase>[0];
    await checkDatabase(spy);
    expect(writes).toEqual([]);
    await db.owner.query("BEGIN READ ONLY");
    await expect(db.owner.query("UPDATE aetherx.jobs SET state = state")).rejects.toMatchObject({ code: "25006" });
    await db.owner.query("ROLLBACK");
  });

  it("reports a permission problem by SQLSTATE, not by message or URL", async () => {
    const api = await db.pool("api").connect();
    try {
      const results = await checkDatabase(api);
      expect(results[0]).toMatchObject({ name: "database.migrations", status: "fail", detail: expect.stringMatching(/^SQLSTATE 42501 \(permission denied/) as unknown });
      expect(JSON.stringify(results)).not.toMatch(/postgres(ql)?:\/\//);
    } finally {
      api.release();
    }
  });
});
