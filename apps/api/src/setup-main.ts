/**
 * S7-01: one-shot setup job (`node apps/api/dist/setup-main.js`), run before
 * the processes start. As the database administrator it applies the
 * migrations, sets one LOGIN user per process role, records the demo user,
 * and pins the configured providers' loopback endpoints, public identity
 * keys, and recipients (`setupDeployment`). It only reads public keys: no
 * private identity key, token, or payment key is mounted here.
 *
 * Environment: AETHERX_SETUP_DATABASE_URL (administrator URL without the
 * password), AETHERX_STACK_FILE (default infra/stack.json). Secrets:
 * postgres_admin_password, db_api_password, db_worker_password,
 * db_provider_password, <provider>_identity_public.
 */
import { createPublicKey } from "node:crypto";
import { loadStackConfig, providerEndpoint, readSecretFile } from "@aetherx/config";
import { setupDeployment } from "@aetherx/db";
import pg from "pg";

function log(entry: Record<string, unknown>): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), process: "setup", ...entry }));
}

async function main(): Promise<void> {
  const stack = loadStackConfig(process.env["AETHERX_STACK_FILE"] ?? "infra/stack.json");
  const raw = process.env["AETHERX_SETUP_DATABASE_URL"];
  if (!raw) throw new Error("AETHERX_SETUP_DATABASE_URL is not set");
  const url = new URL(raw);
  if (url.password) throw new Error("Put the administrator password in the postgres_admin_password secret, not the URL");
  url.password = readSecretFile("postgres_admin_password");
  const providers = stack.providers.map((provider) => {
    const pem = readSecretFile(`${provider.providerId.replace(/-/g, "_")}_identity_public`);
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== "ed25519") throw new Error(`${provider.providerId} identity is not an Ed25519 public key`);
    return {
      providerId: provider.providerId, endpoint: providerEndpoint(provider),
      publicKeyPem: key.export({ type: "spki", format: "pem" }).toString(),
      mint: stack.payment.mint, recipientOwner: provider.recipientOwner, recipientTokenAccount: provider.recipientTokenAccount
    };
  });
  const owner = new pg.Client({ connectionString: url.toString() });
  await owner.connect();
  try {
    const result = await setupDeployment(owner, {
      passwords: {
        api: readSecretFile("db_api_password"),
        worker: readSecretFile("db_worker_password"),
        provider: readSecretFile("db_provider_password")
      },
      demoUser: { id: stack.ownerId, displayName: stack.ownerDisplayName },
      providers
    });
    log({ event: "done", appliedMigrations: result.migrations.applied, alreadyApplied: result.migrations.alreadyApplied.length,
      logins: result.logins, providers: result.providers });
  } finally {
    await owner.end();
  }
}

main().catch((error: unknown) => {
  log({ event: "fatal", error: error instanceof Error ? `${error.name}: ${error.message}` : "unknown error" });
  process.exitCode = 1;
});
