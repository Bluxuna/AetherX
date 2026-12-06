/**
 * S6-09: read-only database preflight. Every query runs in its own
 * `READ ONLY` transaction that is rolled back, so the check cannot change
 * anything, including unresolved payment state, which it only counts and
 * reports as a warning. Results have the `{ name, status, detail }` shape of
 * `@aetherx/config`'s preflight; details hold counts, versions, role names,
 * and SQLSTATE codes only, never the connection URL or a server message.
 *
 * Run it with the schema owner's (administrator's) URL: the process roles
 * cannot read the migration ledger (`REVOKE ALL ... FROM PUBLIC`).
 */
import type { ClientBase } from "pg";
import { loadMigrations } from "./migrate.js";
import type { Migration } from "./migrate.js";

export interface DatabaseCheckResult {
  readonly name: string;
  readonly status: "ok" | "warn" | "fail" | "skip";
  readonly detail: string;
}

/** Counts of payment work that is not finished; none of it may be deleted or reset. */
export interface UnresolvedPaymentCounts {
  /** Intents `AUTHORIZED`, `PENDING`, `CONFIRMED`, or `UNKNOWN`. */
  intents: number;
  /** Attempts that may still execute: `SIGNED`, `BROADCAST`, `CONFIRMED`, `UNKNOWN`. */
  liveAttempts: number;
  /** Of those, attempts whose outcome is `UNKNOWN`. */
  unknownAttempts: number;
  /** Jobs in `PAYMENT_PENDING`, `PAYMENT_CONFIRMED`, or `PAYMENT_UNKNOWN`. */
  jobs: number;
  /** `RESERVED` reservations whose job has a payment intent that is not finalized. */
  heldReservations: number;
  /** SC-35 agent records with a signature not yet reconciled (`SIGNED`, `UNKNOWN`). */
  pendingRecords: number;
}

/** Group roles created by the migrations (mirrors `DATABASE_ROLES`). */
const GROUP_ROLES = ["aetherx_api", "aetherx_payment_worker", "aetherx_provider", "aetherx_record_worker"] as const;

type Queryable = Pick<ClientBase, "query">;

const SQLSTATE_HINTS: Readonly<Record<string, string>> = {
  "42501": "permission denied; use the schema owner's URL",
  "42P01": "table missing",
  "3F000": "schema missing",
  "25006": "write refused in read-only transaction",
  "57014": "statement timed out"
};

function describeDatabaseError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z0-9]{5}$/.test(code)) return `SQLSTATE ${code}${SQLSTATE_HINTS[code] ? ` (${SQLSTATE_HINTS[code]})` : ""}`;
  return "query failed";
}

/**
 * From the catalog, which every login can read, so a missing privilege later
 * fails with 42501 instead of looking like a missing table.
 */
async function tableExists(client: Queryable, schema: string, table: string): Promise<boolean> {
  const { rows } = await client.query<{ present: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2) AS present`, [schema, table]);
  return rows[0]?.present === true;
}

/** Runs `fn` in a read-only transaction that is always rolled back. */
async function readOnly<T>(client: Queryable, fn: () => Promise<T>): Promise<T> {
  await client.query("BEGIN READ ONLY");
  try {
    await client.query("SET LOCAL statement_timeout = '10s'");
    return await fn();
  } finally {
    await client.query("ROLLBACK");
  }
}

async function checkMigrations(client: Queryable, expected: readonly Pick<Migration, "version" | "checksum">[]): Promise<DatabaseCheckResult> {
  const name = "database.migrations";
  return readOnly(client, async () => {
    const ledger = await tableExists(client, "aetherx_migrations", "applied");
    if (!ledger) return { name, status: "fail", detail: "no migration ledger: the database has not been migrated" } as const;
    const { rows } = await client.query<{ version: number; checksum: string }>(
      "SELECT version, checksum FROM aetherx_migrations.applied ORDER BY version");
    const known = new Map(expected.map((m) => [m.version, m.checksum]));
    const applied = new Set(rows.map((r) => r.version));
    const unknown = rows.filter((r) => !known.has(r.version)).map((r) => r.version);
    const changed = rows.filter((r) => known.has(r.version) && known.get(r.version) !== r.checksum).map((r) => r.version);
    const pending = expected.filter((m) => !applied.has(m.version)).map((m) => m.version);
    const problems = [
      pending.length ? `not applied: ${pending.join(", ")}` : "",
      changed.length ? `checksum differs from the code (changed after it ran): ${changed.join(", ")}` : "",
      unknown.length ? `applied but unknown to this code: ${unknown.join(", ")}` : ""
    ].filter(Boolean);
    return problems.length === 0
      ? { name, status: "ok", detail: `${expected.length} of ${expected.length} migrations applied; checksums match` } as const
      : { name, status: "fail", detail: problems.join("; ") } as const;
  });
}

async function checkRoles(client: Queryable, roles: readonly string[]): Promise<DatabaseCheckResult> {
  const name = "database.roles";
  return readOnly(client, async () => {
    const { rows } = await client.query<{ rolname: string; rolcanlogin: boolean }>(
      "SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname = ANY($1::text[])", [[...roles]]);
    const found = new Map(rows.map((r) => [r.rolname, r.rolcanlogin]));
    const missing = roles.filter((role) => !found.has(role));
    const login = roles.filter((role) => found.get(role) === true);
    const problems = [
      missing.length ? `missing group roles: ${missing.join(", ")}` : "",
      login.length ? `group roles must be NOLOGIN: ${login.join(", ")}` : ""
    ].filter(Boolean);
    return problems.length === 0
      ? { name, status: "ok", detail: `${roles.length} group roles present (NOLOGIN): ${roles.join(", ")}` } as const
      : { name, status: "fail", detail: problems.join("; ") } as const;
  });
}

/** Counts unresolved payment state without changing it. */
export async function countUnresolvedPayments(client: Queryable): Promise<UnresolvedPaymentCounts> {
  return readOnly(client, async () => {
    const { rows: [row] } = await client.query<Record<Exclude<keyof UnresolvedPaymentCounts, "pendingRecords">, number>>(`
      SELECT
        (SELECT count(*) FROM aetherx.payment_intents WHERE state IN ('AUTHORIZED', 'PENDING', 'CONFIRMED', 'UNKNOWN'))::int AS "intents",
        (SELECT count(*) FROM aetherx.payment_attempts WHERE state IN ('SIGNED', 'BROADCAST', 'CONFIRMED', 'UNKNOWN'))::int AS "liveAttempts",
        (SELECT count(*) FROM aetherx.payment_attempts WHERE state = 'UNKNOWN')::int AS "unknownAttempts",
        (SELECT count(*) FROM aetherx.jobs WHERE state IN ('PAYMENT_PENDING', 'PAYMENT_CONFIRMED', 'PAYMENT_UNKNOWN'))::int AS "jobs",
        (SELECT count(*) FROM aetherx.budget_reservations r JOIN aetherx.payment_intents i ON i.job_id = r.job_id
          WHERE r.state = 'RESERVED' AND i.state <> 'FINALIZED')::int AS "heldReservations"`);
    if (!row) throw new Error("count query returned no row");
    let pendingRecords = 0;
    if (await tableExists(client, "aetherx", "agent_records")) {
      const { rows: [r] } = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM aetherx.agent_records WHERE state IN ('SIGNED', 'UNKNOWN')");
      pendingRecords = r?.n ?? 0;
    }
    return { ...row, pendingRecords };
  });
}

async function checkUnresolved(client: Queryable): Promise<DatabaseCheckResult> {
  const name = "database.unresolved-payments";
  const schema = await readOnly(client, () => tableExists(client, "aetherx", "payment_attempts"));
  if (!schema) return { name, status: "skip", detail: "no payment tables: the database has not been migrated" };
  const c = await countUnresolvedPayments(client);
  if (Object.values(c).every((n) => n === 0)) {
    return { name, status: "ok", detail: "no unresolved payment intents, attempts, held reservations, or record signatures" };
  }
  return {
    name, status: "warn",
    detail: `${c.intents} unfinished payment intents, ${c.liveAttempts} attempts that may still execute (${c.unknownAttempts} UNKNOWN), ` +
      `${c.jobs} jobs in payment states, ${c.heldReservations} reservations held, ${c.pendingRecords} record signatures unreconciled; ` +
      "left unchanged. Let the payment worker reconcile them; never delete, reset, release, or re-sign"
  };
}

export interface DatabaseCheckOptions {
  /** Defaults to the migration files in `packages/db/migrations`. */
  migrations?: readonly Pick<Migration, "version" | "checksum">[];
  /** Defaults to the four group roles. */
  roles?: readonly string[];
}

/**
 * Read-only checks on a connected client: migrations applied with matching
 * checksums, the group roles present, and unresolved payment state counted
 * (a warning). A query that fails becomes a `fail` result with its SQLSTATE.
 */
export async function checkDatabase(client: Queryable, options: DatabaseCheckOptions = {}): Promise<DatabaseCheckResult[]> {
  const migrations = options.migrations ?? loadMigrations();
  const roles = options.roles ?? GROUP_ROLES;
  const guarded = async (name: string, run: () => Promise<DatabaseCheckResult>): Promise<DatabaseCheckResult> => {
    try {
      return await run();
    } catch (error) {
      return { name, status: "fail", detail: describeDatabaseError(error) };
    }
  };
  return [
    await guarded("database.migrations", () => checkMigrations(client, migrations)),
    await guarded("database.roles", () => checkRoles(client, roles)),
    await guarded("database.unresolved-payments", () => checkUnresolved(client))
  ];
}
