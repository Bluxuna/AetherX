/**
 * S2-01: PostgreSQL schema, per-process roles, and the migration runner.
 * Repositories that read and write these tables arrive with S2-03–S2-11.
 * No in-memory store may authorize payments.
 */
export { MIGRATIONS_DIR, loadMigrations, migrate } from "./migrate.js";
export type { Migration, MigrationResult } from "./migrate.js";

/** Process roles created by migration 0002; deployments add LOGIN members. */
export const DATABASE_ROLES = ["aetherx_api", "aetherx_payment_worker", "aetherx_provider"] as const;

export const persistenceEnabled = false;
