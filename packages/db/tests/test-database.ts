/**
 * Shared helper for tests against an actual PostgreSQL server
 * (`AETHERX_TEST_DATABASE_URL`, an administrator on a throwaway server). Each
 * call creates a fresh migrated database plus per-run LOGIN users in the
 * process roles, with a random password, and `drop()` removes all of them.
 */
import { randomBytes } from "node:crypto";
import pg from "pg";
import { migrate } from "../src/index.js";

export const TEST_ADMIN_URL = process.env["AETHERX_TEST_DATABASE_URL"];

const GROUPS = { api: "aetherx_api", worker: "aetherx_payment_worker", provider: "aetherx_provider", record: "aetherx_record_worker" } as const;
export type TestRole = keyof typeof GROUPS;

export interface TestDatabase {
  /** Schema owner (the administrator) connected to the test database. */
  owner: pg.Client;
  /** A pool that logs in as a member of the given process role. */
  pool(role: TestRole): pg.Pool;
  drop(): Promise<void>;
}

/**
 * Roles are cluster-wide, while the migration runner's advisory lock is per
 * database. Test files run in parallel against one cluster, so they take this
 * lock (on the administrator's database) while creating roles.
 */
export async function withClusterSetupLock<T>(admin: pg.Client, fn: () => Promise<T>): Promise<T> {
  await admin.query("SELECT pg_advisory_lock(4206093102)");
  try {
    return await fn();
  } finally {
    await admin.query("SELECT pg_advisory_unlock(4206093102)");
  }
}

export async function createTestDatabase(): Promise<TestDatabase> {
  if (!TEST_ADMIN_URL) throw new Error("AETHERX_TEST_DATABASE_URL is not set");
  const run = randomBytes(4).toString("hex");
  const name = `aetherx_test_${run}`;
  const password = randomBytes(18).toString("hex");
  const logins = Object.fromEntries(Object.keys(GROUPS).map((role) => [role, `aetherx_t${run}_${role}`])) as Record<TestRole, string>;
  const urlFor = (user?: string): string => {
    const url = new URL(TEST_ADMIN_URL);
    url.pathname = `/${name}`;
    if (user) {
      url.username = user;
      url.password = password;
    }
    return url.toString();
  };

  const admin = new pg.Client({ connectionString: TEST_ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const owner = new pg.Client({ connectionString: urlFor() });
  await owner.connect();
  await withClusterSetupLock(admin, async () => {
    await migrate(owner);
    for (const role of Object.keys(GROUPS) as TestRole[]) {
      await admin.query(`CREATE ROLE ${logins[role]} LOGIN PASSWORD '${password}' IN ROLE ${GROUPS[role]}`);
    }
  });

  const pools: pg.Pool[] = [];
  return {
    owner,
    pool(role) {
      const pool = new pg.Pool({ connectionString: urlFor(logins[role]), max: 4 });
      pools.push(pool);
      return pool;
    },
    async drop() {
      await Promise.all(pools.map((pool) => pool.end()));
      await owner.end();
      // `pool.end()` resolves before its clients' sockets close; a forced drop
      // in that window terminates them mid-close (57P01, an unhandled client
      // error). Wait, bounded, until the server has no backend left here.
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const { rows } = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1", [name]);
        if (rows[0]?.n === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      for (const login of Object.values(logins)) await admin.query(`DROP ROLE IF EXISTS ${login}`);
      await admin.end();
    }
  };
}

/** Base58 values that satisfy the address and signature domains. */
/**
 * SQL `SET` clause that ends an attempt as a finalized failure with the
 * evidence migration 0005 requires; what S3-07 records for such an outcome.
 */
export const FAILED_WITH_EVIDENCE = `state = 'FAILED', reconciliation = '{"outcome": "finalized-failure"}'`;

export const ADDRESS = ["11111111111111111111111111111112", "SysvarRent111111111111111111111111111111111",
  "SysvarC1ock11111111111111111111111111111111", "Vote111111111111111111111111111111111111111"] as const;
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** A distinct 64-character base58 string for each `n` (not a real signature). */
export function fakeSignature(n: number): string {
  let digits = "";
  for (let value = n; value > 0; value = Math.floor(value / 58)) digits = (BASE58[value % 58] ?? "") + digits;
  return digits.padStart(64, "z");
}

export interface SettlementSeed {
  jobId: string;
  /** Defaults to `provider-a`. */
  providerId?: string;
  agreementBytes: Buffer;
  agreementHash: string;
  amount: string;
  mint: string;
  recipientOwner: string;
  recipientTokenAccount: string;
}

/**
 * Inserts, as the schema owner, a job that is ready for the signing
 * authorization (S2-09): user, provider, policy, a `RESULT_VALIDATED` job
 * with its accepted agreement, and a held reservation. No intent.
 */
export async function seedValidatedJob(owner: pg.Client, seed: SettlementSeed): Promise<void> {
  await owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ('user-1', 'Demo') ON CONFLICT DO NOTHING");
  await owner.query(`INSERT INTO aetherx.agents (provider_id, endpoint, public_key_pem, mint, recipient_owner, recipient_token_account)
    VALUES ($4, 'https://provider.example/a2a', 'pem', $1, $2, $3) ON CONFLICT DO NOTHING`,
  [seed.mint, seed.recipientOwner, seed.recipientTokenAccount, seed.providerId ?? "provider-a"]);
  await owner.query(`INSERT INTO aetherx.policies (id, owner_id, mint, allowed_provider_ids, allowed_service_ids, per_job_cap,
      total_budget, reserved_amount, fee_allowance_lamports, valid_from, valid_until)
    VALUES ($1, 'user-1', $2, ARRAY[$4::text], '{product-content}', $3, $3, $3, 50000000, now(), now() + interval '1 day')`,
  [`policy-${seed.jobId}`, seed.mint, seed.amount, seed.providerId ?? "provider-a"]);
  await owner.query(`INSERT INTO aetherx.jobs (id, owner_id, policy_id, policy_revision, state, request, provider_id, agreement_bytes, agreement_hash, amount)
    VALUES ($1, 'user-1', $2, 1, 'RESULT_VALIDATED', '{}', $6, $3, $4, $5)`,
  [seed.jobId, `policy-${seed.jobId}`, seed.agreementBytes, seed.agreementHash, seed.amount, seed.providerId ?? "provider-a"]);
  await owner.query(`INSERT INTO aetherx.budget_reservations (job_id, policy_id, amount, state) VALUES ($1, $2, $3, 'RESERVED')`,
    [seed.jobId, `policy-${seed.jobId}`, seed.amount]);
}

/**
 * Inserts, as the schema owner, what the API would have created by the signing
 * authorization: everything from `seedValidatedJob`, the job moved to
 * `PAYMENT_PENDING`, and an `AUTHORIZED` intent. (Bypasses the S2-09 checks;
 * the S3 tests use fixture agreement bytes.)
 */
export async function seedSettlement(owner: pg.Client, seed: SettlementSeed): Promise<string> {
  await seedValidatedJob(owner, seed);
  await owner.query("UPDATE aetherx.jobs SET state = 'PAYMENT_PENDING' WHERE id = $1", [seed.jobId]);
  const { rows } = await owner.query<{ id: string }>(`INSERT INTO aetherx.payment_intents
      (job_id, agreement_hash, amount, mint, recipient_token_account, authorized_at, state)
    VALUES ($1, $2, $3, $4, $5, now(), 'AUTHORIZED') RETURNING id::text`,
  [seed.jobId, seed.agreementHash, seed.amount, seed.mint, seed.recipientTokenAccount]);
  const id = rows[0]?.id;
  if (!id) throw new Error("intent insert returned no row");
  return id;
}

/**
 * Runs one statement as the schema owner with the S2-11 release guards
 * (migration 0008) disabled, in a single transaction. Only for tests of the
 * application's own defense-in-depth checks against a state those guards now
 * refuse for every role, such as a reservation released under a live intent.
 */
export async function withoutReleaseGuards(owner: pg.Client, sql: string, params: unknown[]): Promise<void> {
  await withTriggersDisabled(owner, [["budget_reservations", "budget_reservations_guard"], ["jobs", "jobs_end_after_release"]], sql, params);
}

/**
 * An ACCEPTED result row for a seeded job (S4-06, migration 0016), so a test
 * can move the job to DELIVERED or RESULT_VALIDATED. Seed agreements are not
 * full agreements, so the binding check is skipped; only for test setup.
 */
export async function seedAcceptedResult(owner: pg.Client, jobId: string): Promise<void> {
  await withTriggersDisabled(owner, [["results", "results_guard"]],
    `INSERT INTO aetherx.results (job_id, result, result_hash, verifier_outcome, provider_id, agreement_hash, input_hash,
        output_schema_version, offer_version, delivery_digest)
     SELECT id, '{}'::jsonb, repeat('0', 64), 'ACCEPTED', provider_id, agreement_hash, repeat('0', 64), 'product-content:v1', 1, repeat('0', 64)
       FROM aetherx.jobs WHERE id = $1`, [jobId]);
}

/**
 * Runs one statement as the schema owner with the named triggers disabled, in
 * a single transaction (DDL is transactional, so nothing else sees them off).
 * Only for setting up states a test needs that the triggers now refuse.
 */
export async function withTriggersDisabled(
  owner: pg.Client, triggers: readonly (readonly [table: string, trigger: string])[], sql: string, params: unknown[]
): Promise<void> {
  await owner.query("BEGIN");
  try {
    for (const [table, trigger] of triggers) await owner.query(`ALTER TABLE aetherx.${table} DISABLE TRIGGER ${trigger}`);
    await owner.query(sql, params);
    for (const [table, trigger] of triggers) await owner.query(`ALTER TABLE aetherx.${table} ENABLE TRIGGER ${trigger}`);
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  }
}
