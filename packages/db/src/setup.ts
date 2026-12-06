/**
 * S7-01: one-shot deployment setup, run as the schema owner (administrator).
 *
 * Applies the migrations, creates or updates one LOGIN user per process group
 * role with its own password, records the demo user, and pins the configured
 * providers (endpoint, public identity key, test mint, recipient). It is safe
 * to run again: roles get the new password, rows are upserted, and nothing
 * touching jobs, reservations, or payment attempts is changed.
 */
import type { ClientBase } from "pg";
import { migrate } from "./migrate.js";
import type { MigrationResult } from "./migrate.js";

/** Group role per process; the LOGIN users are members of exactly one. */
export const DEPLOYMENT_LOGINS = {
  api: { login: "aetherx_api_login", group: "aetherx_api" },
  worker: { login: "aetherx_worker_login", group: "aetherx_payment_worker" },
  provider: { login: "aetherx_provider_login", group: "aetherx_provider" }
} as const;
export type DeploymentRole = keyof typeof DEPLOYMENT_LOGINS;

export interface ProviderPin {
  providerId: string;
  endpoint: string;
  publicKeyPem: string;
  mint: string;
  recipientOwner: string;
  recipientTokenAccount: string;
}

export interface DeploymentSetup {
  passwords: Record<DeploymentRole, string>;
  demoUser: { id: string; displayName: string };
  providers: readonly ProviderPin[];
}

export interface DeploymentSetupResult {
  migrations: MigrationResult;
  logins: string[];
  providers: string[];
}

// Inlined into CREATE/ALTER ROLE (PASSWORD takes no bind parameter), so only
// a plain alphanumeric secret of reasonable length is accepted.
const PASSWORD = /^[A-Za-z0-9]{24,128}$/;

export async function setupDeployment(owner: ClientBase, setup: DeploymentSetup): Promise<DeploymentSetupResult> {
  for (const role of Object.keys(DEPLOYMENT_LOGINS) as DeploymentRole[]) {
    if (!PASSWORD.test(setup.passwords[role] ?? "")) throw new Error(`The ${role} database password must be 24-128 letters or digits`);
  }
  if (new Set(Object.values(setup.passwords)).size !== Object.keys(DEPLOYMENT_LOGINS).length) {
    throw new Error("Each process role needs its own database password");
  }
  const migrations = await migrate(owner);
  await owner.query("BEGIN");
  try {
    for (const role of Object.keys(DEPLOYMENT_LOGINS) as DeploymentRole[]) {
      const { login, group } = DEPLOYMENT_LOGINS[role];
      const exists = await owner.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [login]);
      const password = setup.passwords[role];
      await owner.query(exists.rowCount
        ? `ALTER ROLE ${login} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${password}'`
        : `CREATE ROLE ${login} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${password}'`);
      await owner.query(`GRANT ${group} TO ${login}`);
    }
    await owner.query(
      "INSERT INTO aetherx.users (id, display_name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name",
      [setup.demoUser.id, setup.demoUser.displayName]);
    for (const provider of setup.providers) {
      await owner.query(
        `INSERT INTO aetherx.agents (provider_id, endpoint, public_key_pem, mint, recipient_owner, recipient_token_account, enabled)
         VALUES ($1, $2, $3, $4, $5, $6, true)
         ON CONFLICT (provider_id) DO UPDATE SET endpoint = EXCLUDED.endpoint, public_key_pem = EXCLUDED.public_key_pem,
           mint = EXCLUDED.mint, recipient_owner = EXCLUDED.recipient_owner,
           recipient_token_account = EXCLUDED.recipient_token_account, enabled = true`,
        [provider.providerId, provider.endpoint, provider.publicKeyPem, provider.mint, provider.recipientOwner, provider.recipientTokenAccount]);
    }
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  }
  return {
    migrations,
    logins: Object.values(DEPLOYMENT_LOGINS).map(({ login }) => login),
    providers: setup.providers.map(({ providerId }) => providerId)
  };
}
