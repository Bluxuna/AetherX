/**
 * S2-01 migration runner. Applies `migrations/NNNN_name.sql` in order, each in
 * its own transaction, under an advisory lock so two runners cannot race.
 * Applied files are recorded with a SHA-256 checksum; a changed or unknown
 * applied migration stops the run instead of guessing.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ClientBase } from "pg";

/** `packages/db/migrations`, next to `src` and `dist`. */
export const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));

/** Arbitrary constant key for `pg_advisory_lock`; identifies AetherX migrations. */
const LOCK_KEY = 4_206_093_101;

export interface Migration {
  version: number;
  name: string;
  sql: string;
  checksum: string;
}

export function loadMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  const migrations = readdirSync(dir).filter((file) => file.endsWith(".sql")).sort().map((file) => {
    const match = /^(\d{4})_([a-z0-9_]+)\.sql$/.exec(file);
    if (!match) throw new Error(`Migration file name must be NNNN_name.sql: ${file}`);
    const sql = readFileSync(join(dir, file), "utf8");
    return { version: Number(match[1]), name: match[2] ?? "", sql, checksum: createHash("sha256").update(sql).digest("hex") };
  });
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`Migrations must be numbered 0001 upward without gaps; found ${m.version} at position ${i + 1}`);
  });
  return migrations;
}

export interface MigrationResult {
  applied: number[];
  alreadyApplied: number[];
}

/** Brings the database to the latest migration. Run as the schema owner. */
export async function migrate(client: ClientBase, migrations: Migration[] = loadMigrations()): Promise<MigrationResult> {
  await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
  try {
    await client.query(`CREATE SCHEMA IF NOT EXISTS aetherx_migrations;
      CREATE TABLE IF NOT EXISTS aetherx_migrations.applied (
        version integer PRIMARY KEY,
        name text NOT NULL,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      );
      REVOKE ALL ON SCHEMA aetherx_migrations FROM PUBLIC;`);
    const { rows } = await client.query<{ version: number; checksum: string }>(
      "SELECT version, checksum FROM aetherx_migrations.applied ORDER BY version");
    const known = new Map(migrations.map((m) => [m.version, m]));
    for (const row of rows) {
      const migration = known.get(row.version);
      if (!migration) throw new Error(`Database has migration ${row.version}, which this code does not know`);
      if (migration.checksum !== row.checksum) throw new Error(`Applied migration ${row.version} was changed after it ran`);
    }
    const done = new Set(rows.map((r) => r.version));
    const applied: number[] = [];
    for (const migration of migrations) {
      if (done.has(migration.version)) continue;
      await client.query("BEGIN");
      try {
        await client.query(migration.sql);
        await client.query("INSERT INTO aetherx_migrations.applied (version, name, checksum) VALUES ($1, $2, $3)",
          [migration.version, migration.name, migration.checksum]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${migration.version} (${migration.name}) failed: ${(error as Error).message}`, { cause: error });
      }
      applied.push(migration.version);
    }
    return { applied, alreadyApplied: [...done] };
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]);
  }
}
