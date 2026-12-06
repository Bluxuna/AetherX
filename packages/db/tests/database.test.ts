/**
 * S2-01 / S3-03 tests against an actual PostgreSQL server. Set
 * AETHERX_TEST_DATABASE_URL to a disposable server's admin URL (see
 * knowledgebase/persistence-evidence.md); without it these tests are skipped. Each run creates
 * a fresh database and per-run login users, and drops them afterwards.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_ROLES, loadMigrations, migrate } from "../src/index.js";
import { FAILED_WITH_EVIDENCE, withClusterSetupLock } from "./test-database.js";

const ADMIN_URL = process.env["AETHERX_TEST_DATABASE_URL"];
const run = randomBytes(4).toString("hex");
const DB = `aetherx_test_${run}`;
const password = randomBytes(18).toString("hex");
const logins = {
  api: `aetherx_t${run}_api`,
  worker: `aetherx_t${run}_worker`,
  provider: `aetherx_t${run}_provider`,
  outsider: `aetherx_t${run}_outsider`
} as const;

const A = (n: number) => ["11111111111111111111111111111112", "SysvarRent111111111111111111111111111111111",
  "SysvarC1ock11111111111111111111111111111111", "Vote111111111111111111111111111111111111111"][n] ?? "";
const SIG = (c: string) => c.repeat(64);

function urlFor(database: string, user?: string): string {
  const url = new URL(ADMIN_URL ?? "postgresql://localhost/postgres");
  url.pathname = `/${database}`;
  if (user) {
    url.username = user;
    url.password = password;
  }
  return url.toString();
}

async function connect(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}

let admin: pg.Client;
let owner: pg.Client;
const clients: Record<keyof typeof logins, pg.Client> = {} as Record<keyof typeof logins, pg.Client>;

async function denied(client: pg.Client, sql: string, params: unknown[] = []): Promise<boolean> {
  try {
    await client.query(sql, params);
    return false;
  } catch (error) {
    if ((error as { code?: string }).code === "42501") return true; // insufficient_privilege
    throw error;
  }
}

async function violates(client: pg.Client, sql: string, params: unknown[] = []): Promise<string> {
  try {
    await client.query(sql, params);
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  }
  return "none";
}

async function seed(jobId: string): Promise<number> {
  await owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ($1, 'Demo') ON CONFLICT DO NOTHING", ["user-1"]);
  await owner.query(`INSERT INTO aetherx.agents (provider_id, endpoint, public_key_pem, mint, recipient_owner, recipient_token_account)
    VALUES ('provider-a', 'https://provider-a.example/a2a', 'pem', $1, $2, $3) ON CONFLICT DO NOTHING`, [A(0), A(1), A(2)]);
  await owner.query(`INSERT INTO aetherx.policies (id, owner_id, mint, allowed_provider_ids, allowed_service_ids, per_job_cap,
      total_budget, fee_allowance_lamports, valid_from, valid_until)
    VALUES ('policy-1', 'user-1', $1, '{provider-a}', '{product-content}', 5000000, 10000000, 50000000, now(), now() + interval '1 day')
    ON CONFLICT DO NOTHING`, [A(0)]);
  await owner.query(`INSERT INTO aetherx.jobs (id, owner_id, policy_id, policy_revision, state, request, provider_id, agreement_bytes, agreement_hash, amount)
    VALUES ($1, 'user-1', 'policy-1', 1, 'PAYMENT_PENDING', '{}', 'provider-a', '\\x7b7d', $2, 2500000)`, [jobId, "ab".repeat(32)]);
  const { rows } = await owner.query<{ id: string }>(`INSERT INTO aetherx.payment_intents (job_id, agreement_hash, amount, mint, recipient_token_account, authorized_at, state)
    VALUES ($1, $2, 2500000, $3, $4, now(), 'AUTHORIZED') RETURNING id`, [jobId, "ab".repeat(32), A(0), A(2)]);
  // Attempts are persisted only under the intent's current settlement lease (migration 0003).
  await owner.query("UPDATE aetherx.payment_intents SET lease_owner = 'w-test', lease_fence = 1, lease_expires_at = now() + interval '1 hour' WHERE id = $1", [rows[0]?.id]);
  return Number(rows[0]?.id);
}

const attempt = (intent: number, n: number, sig: string, state = "SIGNED"): [string, unknown[]] => [
  `INSERT INTO aetherx.payment_attempts (intent_id, attempt_number, signature, wire_transaction, blockhash, last_valid_block_height, state, lease_owner, lease_fence)
   VALUES ($1, $2, $3, 'AAAA', $4, 1000, $5, 'w-test', 1)`, [intent, n, sig, A(3), state]];

describe("database test configuration", () => {
  it("runs the database tests when CI requires them", () => {
    if (process.env["AETHERX_REQUIRE_DB_TESTS"] === "1") expect(ADMIN_URL, "AETHERX_TEST_DATABASE_URL").toBeTruthy();
  });
});

describe.skipIf(!ADMIN_URL)("S2-01 PostgreSQL schema and roles (actual database)", () => {
  beforeAll(async () => {
    admin = await connect(ADMIN_URL ?? "");
    await admin.query(`CREATE DATABASE ${DB}`);
    owner = await connect(urlFor(DB));
    const groups = { api: "aetherx_api", worker: "aetherx_payment_worker", provider: "aetherx_provider" } as const;
    await withClusterSetupLock(admin, async () => {
      await migrate(owner);
      for (const [key, login] of Object.entries(logins)) {
        const group = groups[key as keyof typeof groups];
        await admin.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}'${group ? ` IN ROLE ${group}` : ""}`);
      }
    });
    for (const key of Object.keys(logins) as (keyof typeof logins)[]) clients[key] = await connect(urlFor(DB, logins[key]));
  });

  afterAll(async () => {
    for (const client of Object.values(clients)) await client.end();
    await owner?.end();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
      for (const login of Object.values(logins)) await admin.query(`DROP ROLE IF EXISTS ${login}`);
      await admin.end();
    }
  });

  describe("migrations", () => {
    it("creates every proposed table on a fresh database and is idempotent", async () => {
      const { rows } = await owner.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'aetherx' ORDER BY table_name");
      expect(rows.map((r) => r.table_name)).toEqual([
        "agent_record_attempts", "agent_records", "agents", "budget_reservations", "dispatches", "human_approvals", "job_events", "jobs", "messages", "offers", "payment_attempts",
        "payment_intents", "payment_receipts", "policies", "provider_tasks", "record_identities", "results", "sessions", "users", "work_items"]);
      await expect(migrate(owner)).resolves.toEqual({ applied: [], alreadyApplied: loadMigrations().map((migration) => migration.version) });
      const roles = await owner.query<{ rolname: string; rolcanlogin: boolean }>(
        "SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname", [[...DATABASE_ROLES]]);
      expect(roles.rows).toEqual([...DATABASE_ROLES].sort().map((rolname) => ({ rolname, rolcanlogin: false })));
    });

    it("refuses a changed applied migration and a database newer than the code", async () => {
      const changed = loadMigrations().map((m) => m.version === 1 ? { ...m, checksum: "0".repeat(64) } : m);
      await expect(migrate(owner, changed)).rejects.toThrow(/changed after it ran/);
      await expect(migrate(owner, loadMigrations().slice(0, 1))).rejects.toThrow(/does not know/);
    });

    it("refuses gaps and badly named files", () => {
      const dir = mkdtempSync(join(tmpdir(), "aetherx-migrations-"));
      try {
        writeFileSync(join(dir, "0001_a.sql"), "SELECT 1;");
        writeFileSync(join(dir, "0003_c.sql"), "SELECT 1;");
        expect(() => loadMigrations(dir)).toThrow(/without gaps/);
        writeFileSync(join(dir, "2_b.sql"), "SELECT 1;");
        expect(() => loadMigrations(dir)).toThrow(/NNNN_name/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("rolls back a failing migration completely", async () => {
      const migrations = loadMigrations();
      const nextVersion = migrations.at(-1)!.version + 1;
      const bad = [...migrations, { version: nextVersion, name: "bad", sql: "CREATE TABLE aetherx.half_done (x int); SELECT 1/0;", checksum: "x" }];
      await expect(migrate(owner, bad)).rejects.toThrow(`Migration ${nextVersion} (bad) failed`);
      const { rows } = await owner.query("SELECT 1 FROM information_schema.tables WHERE table_name = 'half_done'");
      expect(rows).toHaveLength(0);
      await expect(migrate(owner)).resolves.toMatchObject({ applied: [] });
    });
  });

  describe("exact money and financial constraints", () => {
    it("stores u64 base units exactly and rejects fractions, negatives, and overflow", async () => {
      expect(await violates(owner, "SELECT '2.5'::aetherx.u64")).toBe("23514");
      expect(await violates(owner, "SELECT '-1'::aetherx.u64")).toBe("23514");
      expect(await violates(owner, "SELECT '18446744073709551616'::aetherx.u64")).toBe("23514");
      const { rows } = await owner.query<{ v: string }>("SELECT '18446744073709551615'::aetherx.u64::text AS v");
      expect(rows[0]?.v).toBe("18446744073709551615");
      const types = await owner.query<{ data_type: string }>(`SELECT DISTINCT data_type FROM information_schema.columns
        WHERE table_schema = 'aetherx' AND data_type IN ('real', 'double precision', 'money')`);
      expect(types.rows).toEqual([]);
    });

    it("enforces spent + reserved <= total budget and the separate fee allowance", async () => {
      await seed("job-budget");
      expect(await violates(owner, "UPDATE aetherx.policies SET reserved_amount = 6000000, spent_amount = 5000000 WHERE id = 'policy-1'")).toBe("23514");
      expect(await violates(owner, "UPDATE aetherx.policies SET fee_spent_lamports = 50000001 WHERE id = 'policy-1'")).toBe("23514");
      await owner.query("UPDATE aetherx.policies SET reserved_amount = 5000000, spent_amount = 5000000 WHERE id = 'policy-1'");
      await owner.query("UPDATE aetherx.policies SET reserved_amount = 0, spent_amount = 0 WHERE id = 'policy-1'");
    });

    it("keeps the accepted agreement binding immutable and job states valid", async () => {
      await seed("job-binding");
      expect(await violates(owner, "UPDATE aetherx.jobs SET amount = 2500001 WHERE id = 'job-binding'")).toBe("23514");
      expect(await violates(owner, "UPDATE aetherx.jobs SET agreement_hash = $1 WHERE id = 'job-binding'", ["cd".repeat(32)])).toBe("23514");
      expect(await violates(owner, "UPDATE aetherx.jobs SET state = 'PAID' WHERE id = 'job-binding'")).toBe("23514");
      await owner.query("UPDATE aetherx.jobs SET state = 'PAYMENT_UNKNOWN', revision = revision + 1 WHERE id = 'job-binding'");
    });

    it("allows one intent per job and at most one live attempt, with immutable signed bytes", async () => {
      const intent = await seed("job-attempts");
      // The S2-01 index and constraints are tested on their own here; migration 0005's
      // authorization trigger would refuse these inserts first (tested in settlement.test.ts).
      await owner.query("ALTER TABLE aetherx.payment_attempts DISABLE TRIGGER payment_attempts_new_requires_authorization");
      try {
        expect(await violates(owner, `INSERT INTO aetherx.payment_intents (job_id, agreement_hash, amount, mint, recipient_token_account, authorized_at, state)
          VALUES ('job-attempts', $1, 1, $2, $3, now(), 'AUTHORIZED')`, ["ab".repeat(32), A(0), A(2)])).toBe("23505");
        await owner.query(...attempt(intent, 1, SIG("a")));
        expect(await violates(owner, ...attempt(intent, 2, SIG("b")))).toBe("23505");
        expect(await violates(owner, ...attempt(intent, 2, SIG("b"), "UNKNOWN"))).toBe("23505");
        expect(await violates(owner, "UPDATE aetherx.payment_attempts SET wire_transaction = 'BBBB' WHERE intent_id = $1", [intent])).toBe("23514");
        expect(await violates(owner, "UPDATE aetherx.payment_attempts SET signature = $2 WHERE intent_id = $1", [intent, SIG("c")])).toBe("23514");
        // Only after the first attempt is conclusively failed may another exist.
        await owner.query(`UPDATE aetherx.payment_attempts SET ${FAILED_WITH_EVIDENCE} WHERE intent_id = $1`, [intent]);
        await owner.query(...attempt(intent, 2, SIG("b")));
        expect(await violates(owner, ...attempt(intent, 3, SIG("a"), "FAILED"))).toBe("23505");
      } finally {
        await owner.query("ALTER TABLE aetherx.payment_attempts ENABLE TRIGGER payment_attempts_new_requires_authorization");
      }
    });

    it("validates sessions, hashes, and addresses", async () => {
      await seed("job-misc");
      expect(await violates(owner, "INSERT INTO aetherx.sessions VALUES ($1, $1, 'user-1', 'https://a.example', 10, 10)", ["ef".repeat(32)])).toBe("23514");
      expect(await violates(owner, "INSERT INTO aetherx.sessions VALUES ('ABC', $1, 'user-1', 'https://a.example', 10, 20)", ["ef".repeat(32)])).toBe("23514");
      expect(await violates(owner, "UPDATE aetherx.agents SET mint = '0OIl' WHERE provider_id = 'provider-a'")).toBe("23514");
    });
  });

  describe("per-process roles", () => {
    it("lets the payment worker touch only settlement progress", async () => {
      const intent = await seed("job-worker");
      const w = clients.worker;
      for (const table of ["users", "sessions", "messages", "offers", "results", "provider_tasks"]) {
        expect(await denied(w, `SELECT 1 FROM aetherx.${table} LIMIT 1`), table).toBe(true);
      }
      expect(await denied(w, "UPDATE aetherx.policies SET total_budget = 1 WHERE id = 'policy-1'")).toBe(true);
      expect(await denied(w, "UPDATE aetherx.policies SET revoked_at = NULL WHERE id = 'policy-1'")).toBe(true);
      expect(await denied(w, "UPDATE aetherx.jobs SET amount = 1 WHERE id = 'job-worker'")).toBe(true);
      expect(await denied(w, `INSERT INTO aetherx.payment_intents (job_id, agreement_hash, amount, mint, recipient_token_account, authorized_at, state)
        VALUES ('job-worker', $1, 1, $2, $3, now(), 'AUTHORIZED')`, ["ab".repeat(32), A(0), A(2)])).toBe(true);
      expect(await denied(w, "UPDATE aetherx.payment_intents SET amount = 1 WHERE id = $1", [intent])).toBe(true);
      expect(await denied(w, "DELETE FROM aetherx.payment_attempts")).toBe(true);
      // Allowed: read what it rechecks, record attempts and progress.
      await w.query("SELECT agreement_hash, amount FROM aetherx.jobs WHERE id = 'job-worker'");
      await w.query("SELECT total_budget, revoked_at FROM aetherx.policies WHERE id = 'policy-1'");
      await w.query(...attempt(intent, 1, SIG("w")));
      await w.query("UPDATE aetherx.payment_attempts SET state = 'BROADCAST' WHERE intent_id = $1", [intent]);
      await w.query("UPDATE aetherx.payment_intents SET state = 'PENDING' WHERE id = $1", [intent]);
      // Since S3-10 the policy counters move only through database triggers and functions, not by the worker directly.
      expect(await denied(w, "UPDATE aetherx.policies SET spent_amount = spent_amount WHERE id = 'policy-1'")).toBe(true);
      await w.query("UPDATE aetherx.policies SET updated_at = now() WHERE id = 'policy-1'");
      await w.query("INSERT INTO aetherx.job_events (job_id, seq, type) VALUES ('job-worker', 1, 'PAYMENT_SIGNED')");
    });

    it("keeps the API out of signed attempts and append-only offers", async () => {
      const intent = await seed("job-api");
      const api = clients.api;
      expect(await denied(api, ...attempt(intent, 1, SIG("p")))).toBe(true);
      expect(await denied(api, "UPDATE aetherx.payment_attempts SET state = 'FAILED'")).toBe(true);
      expect(await denied(api, "UPDATE aetherx.payment_intents SET state = 'FINALIZED' WHERE id = $1", [intent])).toBe(true);
      expect(await denied(api, "UPDATE aetherx.offers SET amount = 1")).toBe(true);
      expect(await denied(api, "UPDATE aetherx.sessions SET expires_at_ms = 1")).toBe(true);
      expect(await denied(api, "SELECT 1 FROM aetherx_migrations.applied")).toBe(true);
      await api.query("SELECT state FROM aetherx.payment_attempts WHERE intent_id = $1", [intent]);
      await api.query("INSERT INTO aetherx.sessions VALUES ($1, $1, 'user-1', 'https://a.example', 10, 20)", ["0a".repeat(32)]);
    });

    it("confines providers to their task store and denies unrelated logins", async () => {
      const p = clients.provider;
      for (const table of ["policies", "jobs", "payment_intents", "payment_attempts", "budget_reservations", "sessions", "users"]) {
        expect(await denied(p, `SELECT 1 FROM aetherx.${table} LIMIT 1`), table).toBe(true);
      }
      await p.query("INSERT INTO aetherx.provider_tasks (provider_id, task_id, job_id, request_digest, state) VALUES ('provider-a', 't-1', 'job-x', $1, 'SUBMITTED')", ["cd".repeat(32)]);
      expect(await denied(clients.outsider, "SELECT 1 FROM aetherx.jobs LIMIT 1")).toBe(true);
      expect(await denied(clients.outsider, "SELECT 1 FROM aetherx.provider_tasks LIMIT 1")).toBe(true);
    });
  });
});
