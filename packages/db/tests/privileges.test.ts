/**
 * S6-07: least-privilege snapshot of the four process roles after all
 * migrations, read from the PostgreSQL catalog of a throwaway database
 * (`AETHERX_TEST_DATABASE_URL`; skipped without it). Any new grant must be
 * added here deliberately. Behavioural denials are in database.test.ts.
 */
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_ROLES } from "../src/index.js";
import { TEST_ADMIN_URL, createTestDatabase } from "./test-database.js";
import type { TestDatabase } from "./test-database.js";

const ROLES = [...DATABASE_ROLES];

/** Table-level privileges per role (column-only grants are listed separately). */
const TABLES: Record<string, Record<string, string>> = {
  aetherx_api: {
    agent_records: "SELECT", agents: "SELECT", budget_reservations: "SELECT", dispatches: "SELECT",
    human_approvals: "INSERT,SELECT", job_events: "INSERT,SELECT", jobs: "SELECT,UPDATE",
    messages: "INSERT,SELECT,UPDATE", offers: "INSERT,SELECT", payment_attempts: "SELECT",
    payment_intents: "INSERT,SELECT", payment_receipts: "SELECT", policies: "INSERT,SELECT",
    results: "INSERT,SELECT", sessions: "DELETE,INSERT,SELECT", users: "INSERT,SELECT,UPDATE",
    work_items: "INSERT,SELECT,UPDATE"
  },
  aetherx_payment_worker: {
    agents: "SELECT", budget_reservations: "SELECT", job_events: "INSERT", jobs: "SELECT",
    payment_attempts: "INSERT,SELECT,UPDATE", payment_intents: "SELECT", payment_receipts: "INSERT,SELECT",
    policies: "SELECT", work_items: "SELECT,UPDATE"
  },
  aetherx_provider: { provider_tasks: "INSERT,SELECT,UPDATE" },
  aetherx_record_worker: {
    agent_record_attempts: "INSERT,SELECT,UPDATE", agent_records: "SELECT", record_identities: "SELECT"
  }
};

/** Column-only UPDATE grants: every other column of these tables stays immutable for the role. */
const COLUMN_UPDATES: Record<string, Record<string, string>> = {
  aetherx_api: {
    dispatches: "task_id,task_recorded_at",
    policies: "allowed_provider_ids,allowed_service_ids,fee_allowance_lamports,mint,per_job_cap,revoked_at,total_budget,updated_at,valid_from,valid_until"
  },
  aetherx_payment_worker: {
    budget_reservations: "state,updated_at", jobs: "revision,state,updated_at",
    payment_intents: "lease_expires_at,lease_fence,lease_owner,state,updated_at", policies: "updated_at"
  },
  aetherx_provider: {},
  aetherx_record_worker: {
    agent_records: "fee_lamports,signature,slot,state,verified_at",
    record_identities: "reserved_fee_lamports,spent_fee_lamports"
  }
};

/** Functions each role may call directly; all other functions are owner-only. */
const FUNCTIONS: Record<string, string> = {
  aetherx_api: "authorize_new_attempt_for,authorize_signing_for,create_job,is_entity_id_set,lock_dashboard_job," +
    "queue_agent_request,record_dispatch,release_reservation_for,reserve_budget",
  aetherx_payment_worker: "is_entity_id_set",
  aetherx_provider: "has_agent_request,queue_agent_response",
  aetherx_record_worker: ""
};

describe.skipIf(!TEST_ADMIN_URL)("S6-07 database privilege boundaries (actual database)", () => {
  let db: TestDatabase;
  let owner: pg.Client;
  beforeAll(async () => {
    db = await createTestDatabase();
    owner = db.owner;
  });
  afterAll(async () => {
    await db?.drop();
  });

  async function grouped(sql: string): Promise<Record<string, Record<string, string>>> {
    const { rows } = await owner.query<{ role: string; name: string; list: string }>(sql, [ROLES]);
    const result: Record<string, Record<string, string>> = Object.fromEntries(ROLES.map((role) => [role, {}]));
    for (const row of rows) (result[row.role] ??= {})[row.name] = row.list;
    return result;
  }

  it("grants each process role only its listed table privileges, and nothing to PUBLIC", async () => {
    const actual = await grouped(`
      SELECT r.rolname AS role, c.relname AS name, string_agg(p, ',' ORDER BY p) AS list
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'aetherx'
        CROSS JOIN pg_roles r
        CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
       WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f') AND r.rolname = ANY($1) AND has_table_privilege(r.oid, c.oid, p)
       GROUP BY 1, 2`);
    expect(actual).toEqual(TABLES);
    const publicAcl = await owner.query(`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname IN ('aetherx', 'aetherx_migrations')
       CROSS JOIN LATERAL aclexplode(c.relacl) a WHERE a.grantee = 0`);
    expect(publicAcl.rows).toEqual([]);
  });

  it("limits partial UPDATE rights to the listed progress columns", async () => {
    const actual = await grouped(`
      SELECT r.rolname AS role, c.relname AS name, string_agg(a.attname, ',' ORDER BY a.attname) AS list
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'aetherx'
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        CROSS JOIN pg_roles r
       WHERE c.relkind = 'r' AND r.rolname = ANY($1)
         AND has_column_privilege(r.oid, c.oid, a.attnum, 'UPDATE') AND NOT has_table_privilege(r.oid, c.oid, 'UPDATE')
       GROUP BY 1, 2`);
    expect(actual).toEqual(COLUMN_UPDATES);
    // No column-only SELECT or INSERT grants exist that the table list would hide.
    const hidden = await owner.query(`
      SELECT r.rolname, c.relname, a.attname, p
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'aetherx'
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        CROSS JOIN pg_roles r CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'REFERENCES']) p
       WHERE c.relkind = 'r' AND r.rolname = ANY($1)
         AND has_column_privilege(r.oid, c.oid, a.attnum, p) AND NOT has_table_privilege(r.oid, c.oid, p)`, [ROLES]);
    expect(hidden.rows).toEqual([]);
  });

  it("keeps signed record bytes and record identities away from the API, providers and the payment worker", async () => {
    for (const role of ["aetherx_api", "aetherx_provider", "aetherx_payment_worker"]) {
      for (const table of ["agent_record_attempts", "record_identities"]) {
        const { rows } = await owner.query<{ ok: boolean }>("SELECT has_table_privilege($1, $2, 'SELECT') AS ok", [role, `aetherx.${table}`]);
        expect(rows[0]?.ok, `${role} ${table}`).toBe(false);
      }
    }
    for (const table of ["payment_attempts", "payment_intents", "payment_receipts", "policies", "sessions", "jobs"]) {
      for (const role of ["aetherx_provider", "aetherx_record_worker"]) {
        const { rows } = await owner.query<{ ok: boolean }>("SELECT has_table_privilege($1, $2, 'SELECT') AS ok", [role, `aetherx.${table}`]);
        expect(rows[0]?.ok, `${role} ${table}`).toBe(false);
      }
    }
  });

  it("lets roles call only their listed functions; every SECURITY DEFINER function pins search_path", async () => {
    const { rows } = await owner.query<{ role: string; list: string | null }>(`
      SELECT r.rolname AS role, string_agg(p.proname, ',' ORDER BY p.proname) AS list
        FROM pg_roles r
        LEFT JOIN (pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'aetherx')
          ON has_function_privilege(r.oid, p.oid, 'EXECUTE')
       WHERE r.rolname = ANY($1)
       GROUP BY 1`, [ROLES]);
    expect(Object.fromEntries(rows.map((row) => [row.role, row.list ?? ""]))).toEqual(FUNCTIONS);
    const unsafe = await owner.query(`
      SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'aetherx'
       WHERE p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0)
          OR (p.prosecdef AND NOT coalesce(p.proconfig, '{}') @> ARRAY['search_path=pg_catalog, pg_temp'])`);
    expect(unsafe.rows).toEqual([]);
  });

  it("creates the process roles without login or administrative attributes", async () => {
    const { rows } = await owner.query(`
      SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolreplication, rolcanlogin
        FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname`, [ROLES]);
    expect(rows).toEqual([...ROLES].sort().map((rolname) => ({
      rolname, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false, rolreplication: false, rolcanlogin: false
    })));
    // The process roles are not members of one another (no inherited cross-process rights).
    const memberships = await owner.query(`
      SELECT m.rolname FROM pg_auth_members am JOIN pg_roles g ON g.oid = am.roleid JOIN pg_roles m ON m.oid = am.member
       WHERE g.rolname = ANY($1) AND m.rolname = ANY($1)`, [ROLES]);
    expect(memberships.rows).toEqual([]);
  });
});
