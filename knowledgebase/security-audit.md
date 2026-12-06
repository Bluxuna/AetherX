# S6-07 secrets and privilege-boundary audit

## Scope and method

- Audit time: 2026-12-06T12:10:39Z (UTC). Auditor: Nini / Claude Code. Base commit `76c4f42` on `main`, plus the uncommitted working tree at that time.
- Read-only code review and offline checks only: no model call, RPC call, Devnet transaction, wallet creation, publication or push.
- Database checks ran against a throwaway local PostgreSQL (`AETHERX_TEST_DATABASE_URL`). That run created a fresh database and dropped it afterwards.
- Secrets were never printed. Scanner output gave only `file:line` and a match type. Private env files were checked only by mode, and by comparing their values with the repository without printing them (the result is a match count).
- Out of scope: uncommitted work-in-progress by other agents in this tree (`apps/api/src/main.ts`, `apps/api/src/coordinator.ts`, `apps/service-agent/src/main.ts`, `packages/config/src/stack.ts`, `packages/db/src/setup.ts`, new `infra/` files). This audit only touched them where noted.

## History and tree scan

- Baseline: the full-history scan of 2026-12-06T08:02:26Z (commit `8529668`) was clean. This pass covered `git log 8529668..HEAD` (10 commits, 91 added or modified text files) and every tracked or unignored file in the working tree.
- Patterns: PEM private-key headers, `sk-` keys, 64-number JSON key arrays, base58 strings of 86–88 characters, Azure-style key assignments, passwords in URLs, and real values in `.env.example`.
- Results:
  - **No PEM keys, `sk-` keys or 64-number key arrays** were found outside synthetic test fixtures. The one `sk-` hit (`packages/config/tests/config.test.ts:16`) is a synthetic value labelled as a test secret.
  - **Every 87–88-character base58 string is a public Devnet transaction signature.** These are in explorer links or signature tables in `README.md`, `knowledgebase/*`, `submission/aetherx-pitch-deck.html`, `scripts/live-demo.mjs` and `packages/protocol/tests/ap2.test.ts`. One `spike-evidence.md` line had no signature wording nearby: it is the mint setup transaction (row "Mint setup transaction").
  - **Every password in a URL is a placeholder or a synthetic test value.** Found in `.env.example:10` (a `REPLACE` placeholder), `packages/config/tests/config.test.ts`, `apps/agent-record-worker/tests/fixture-settings.test.ts:27`, `apps/payment-worker/tests/worker.test.ts`, `apps/api/tests/sessions.test.ts`, `packages/llm/tests/client.test.ts` and `packages/protocol/tests/registry.test.ts`.
- Private values, compared without printing them:
  - These values occur nowhere in the tracked tree or in any history (all refs): the model key in the root `.env`, `VERCEL_OIDC_TOKEN` in `.env.local`, and all four Devnet/localnet secret keys in `spikes/devnet/.env`.
  - The `DATABASE_URL`, `DEMO_CREDENTIAL` and `PAYMENT_KEY_FILE` values in the root `.env` match the tracked `.env.example` exactly. They are still the `REPLACE` placeholders, not secrets.
- History of `.env.example` and `spikes/devnet/.env.example`: no committed version ever held a non-placeholder key, secret or credential value. The B-08 key was never committed; it was only in an uncommitted working copy.
- Tracked `.env*` files: only `.env.example` and `spikes/devnet/.env.example`. No tracked key files (`*.pem`, `*.key`, `*keypair*`, `secrets/`) and no gitlinks.

## Configuration

- `packages/config` profiles:
  - The API forbids `PAYMENT_KEY_FILE`.
  - The service agent forbids `PAYMENT_KEY_FILE` and `DEMO_CREDENTIAL`.
  - The payment worker forbids `OPENAI_API_KEY`, `OPENAI_CHAT_COMPLETIONS_URL` and `DEMO_CREDENTIAL`.
  - `REPLACE` placeholders are rejected.
  - Errors and readiness reports name only variables and reasons. Secret and redacted values are reported only as `[set]`, `[missing]` or `[invalid]`.
  - `OPENAI_MODEL` rejects a pasted `sk-` key.
  - The model URL must be an Azure HTTPS URL without credentials, query or fragment.
- **Gap fixed:** `SOLANA_RPC_URL` accepted `https://user:password@host` URLs. These leak through fetch error messages (see Logs). It now rejects embedded credentials.
- `.env.example` holds placeholders only. It does contain the public Azure resource hostname, which identifies the deployment but is not a credential.
- `.gitignore` coverage, checked with `git check-ignore`:
  - `.env` and `.env.*` (except `.env.example`) are ignored at every depth. This covers `.env.dashboard`, `.env.agent-reply`, `.env.local` and `spikes/devnet/.env`.
  - `secrets/`, `*.keypair.json`, `spikes/**/keys/`, `.claude/settings.local.json` and `.claude/worktrees/` are also ignored.
- Private env file modes:
  - Root `.env` and `.env.local` are `-rw-------` (0600).
  - `spikes/devnet/.env` is 0600.
  - `.env.dashboard` and `.env.agent-reply` are not present in the repository root.
  - `.env.example` is 0644, which is correct because it is public.
- Loading of private env files is explicit. Live tests, the S4-12 test and `scripts/live-demo.mjs` require the file to be git-ignored (`git check-ignore`) and owner-only (`mode & 0o077 == 0`) before reading it. Nothing autoloads `.env`. The fixture launchers load only `.env.agent-reply`, with `--env-file-if-exists`.

## Logs

Every `console.*` and `process.std{out,err}.write` call in `apps/*/src`, `packages/*/src`, `scripts/`, the `apps/*/*.mjs` launchers, the fixture launchers and `infra/egress-proxy` was reviewed, including the error paths.

- **Payment worker (`apps/payment-worker/src/main.ts`, `run.ts`):**
  - Logs are JSON events with these fields: job id, outcome status, public signature or attempt fields, payer address, mint, and recipient count.
  - The settlement loop logs only `error.name`. `fatal` logs `name: message`.
  - The startup errors that can reach `fatal` carry no secret values: config errors, key errors (`PaymentKeyError` never includes the path or contents), bootstrap parse errors, and pg connection errors (user and host only).
- **`packages/config/src/cli.ts`:** prints the secret-free readiness report.
- **`packages/solana/src/bootstrap-cli.ts` (`pnpm devnet:check`):** prints the RPC host only on success, but `error.message` on failure.
- **`scripts/live-demo.mjs`:** prints `error.message` when stopped. Its output is otherwise addresses, amounts, hashes and public signatures. It writes the Devnet payer key to an owner-only file in a `mkdtemp` directory, removed in `finally`.
- **Clean:** the MCP server (fixed usage text), `apps/api/*.mjs` (fixture reports), the dashboard fixture (origin only), `automatic-demo.ts` (synthetic summary), and the egress proxy (CONNECT `host:port` and decision only; no headers).
- **LLM client:** errors are coded (`ModelClientError` kinds) and never include the key, URL or body. Provider transport and the registry reject endpoints with credentials.
- **Leak path found and fixed:** Node's `fetch` throws `Request cannot be constructed from a URL that includes credentials: <full URL>`, with the password included (verified with a synthetic value). `createJsonRpcCall` passed `SOLANA_RPC_URL` straight to `fetch`. A credentialed RPC URL would therefore have been printed in full by `pnpm devnet:check` and `scripts/live-demo.mjs`. The payment worker loop logs only `error.name`, so it was not affected. See Findings and fixes.

## Model inputs

- `apps/api/src/model-requests.ts`: the intent model receives the fixed instructions and the bounded user goal (`brief`) only. Context IDs, policy, offers, payment data and credentials are explicitly excluded.
- `apps/service-agent/src/model-content.ts`: the content model receives `{ productId, brief }` only.
- No other `model.generate` call site exists in `apps`, `packages` or `scripts`.
- `packages/llm/src/client.ts` sends the key only in the `Authorization` header to the validated Azure URL. The key is never part of the message content.
- The payment worker cannot receive model variables (config profile, plus the S3-03 import-isolation test).
- Residual risk: whatever the user types into the goal reaches the model provider. The UI should continue to say that it is a product brief.

## Public records

- **Payment memo:** `aetherx:v1:<sha256 agreement hash>` (`packages/protocol/src/ap2.ts`, `packages/solana/src/constants.ts`).
- **Agent-record memo** (`packages/protocol/src/agent-records.ts`, `agentRecordMemo`):
  - A strict schema with `version`, `kind`, job, agent and provider identifiers, the signer address, agreement, input and result hashes, and the request signature.
  - It contains no brief, generated text, token or key.
  - The record signer refuses the payment address and signs only memos it compiled itself (`apps/agent-record-worker/src/index.ts`).
- **MCP server** (`apps/mcp-server/src/store.ts`):
  - Read-only transactions.
  - Outputs are job state, amounts, hashes, policy limits, public receipt fields, and the AP2 intent/cart view.
  - The intent mandate repeats the user's own brief.
  - No signed wire bytes, session data or keys.
- **Dashboard API** (`apps/api/src/dashboard-store.ts`, `dashboard-routes.ts`, `session-routes.ts`):
  - Owner-scoped reads.
  - Errors are fixed codes only.
  - The session cookie is `HttpOnly; SameSite=Strict; Secure` outside loopback. Only the CSRF token is kept in `sessionStorage`.
  - Credentials are compared by hash with `timingSafeEqual`.
- Residual risk: `inputHash` and `resultHash` are unsalted SHA-256 hashes of content. Someone who can guess a brief exactly could confirm it against a public memo. No secret is exposed.

## Database roles

All four process roles have the same attributes and protections:

- `NOLOGIN`, with no superuser, `CREATEROLE`, `CREATEDB`, `BYPASSRLS` or replication rights.
- None is a member of another.
- PUBLIC has no table privileges in `aetherx`, and none on `aetherx_migrations`.
- Every function revokes PUBLIC `EXECUTE`. Every `SECURITY DEFINER` function pins `search_path = pg_catalog, pg_temp`.
- No role has `TRUNCATE`, `REFERENCES` or `TRIGGER`. Only the API can `DELETE`, and only on `sessions`.

Privileges per role:

- **`aetherx_api`:**
  - Reads its domain tables and `payment_receipts` (read-only).
  - Can update only the policy-term columns, and `dispatches.task_*`.
  - Cannot insert, update or delete payment attempts, update intents, or read `agent_record_attempts`, `record_identities` or `provider_tasks`.
  - Calls only its nine listed functions.
- **`aetherx_payment_worker`:**
  - Reads settlement inputs.
  - Can update only progress columns, append `job_events`, and insert receipts.
  - Cannot read users, sessions, messages, offers, results, provider tasks, human approvals or agent records.
- **`aetherx_provider`:** has only `provider_tasks`, plus `queue_agent_response` and `has_agent_request`.
- **`aetherx_record_worker`:**
  - Has only `agent_records` (read; update of state, signature, slot, fee and `verified_at`), `record_identities` (read; update of the fee counters), and `agent_record_attempts`.
  - Has no payment, policy, job or session access.

No table stores a private key, password or plaintext session token. Sessions store hashes only.

New test: `packages/db/tests/privileges.test.ts` takes a catalog snapshot of the complete grant matrix and checks the invariants above. Any new grant must be added to the test on purpose. The existing behavioural denials stay in `packages/db/tests/database.test.ts`.

Observation, not changed: `aetherx_api` can `SELECT` all of `payment_attempts`, including `wire_transaction`, although it only counts attempts.

- These are signed bytes of an already authorized transfer, not a credential. They become public on-chain when broadcast. Rebroadcasting them can execute only that same transfer once, before the blockhash expires.
- Optional hardening: replace the table grant with a column grant that excludes `wire_transaction`, in a new migration owned by the database module owner.

## Key mounts

Audited the payment-key mount in `infra/compose.yaml`; the full-stack services added later under S7-01 were re-checked (last bullet).

- **Mount:**
  - The payment key is a Compose `secrets:` file, sourced from `AETHERX_PAYMENT_KEY_FILE`. It is required, and must be outside the repository.
  - It is mounted only into `payment-worker` at `/run/secrets/payment_key`, with `PAYMENT_KEY_FILE` pointing there.
  - `postgres` receives only its admin password secret. `egress-proxy` receives no secret.
- **Container hardening:** the worker runs as `node`, with `read_only`, `cap_drop: [ALL]` and `no-new-privileges`. It has no published ports and joins only the internal `data` and `worker-egress` networks.
- **`infra/check-isolation.ts`:**
  - Asserts that only the payment worker has the key secret or `PAYMENT_KEY_FILE`.
  - Asserts that the networks are internal and that no service publishes ports.
  - Asserts digest-pinned images.
  - In its live part, with throwaway placeholder secrets, confirms the key is mounted in the worker and absent from the proxy.
- **Build context:** `infra/payment-worker.Dockerfile.dockerignore` is an allowlist. It also excludes `**/.env`, `**/.env.*`, `**/*.keypair.json` and `**/secrets`, so private files cannot enter the image.
- **`apps/payment-worker/src/key.ts`** refuses:
  - relative paths;
  - paths inside the repository (after `realpath`);
  - non-regular files and symlinks;
  - files that group or others can read (`mode & 0o077`);
  - files over 1 KiB;
  - anything that is not a 64-byte array.

  It zeroes the parsed bytes. The resulting signer is non-extractable. Only the payment worker imports this module (isolation test).
- **Operational note:** Compose (non-swarm) bind-mounts a file secret with the host file's owner and mode. The host key file must therefore be `0400` or `0600` and readable by the container's `node` user, otherwise `key.ts` rejects it. This was not exercised with a real key in this audit.
- **Full stack (S7-01, re-checked 2026-12-06T12:25Z after the new services were added):**
  - `pnpm infra:check` passed 50/50 checks.
  - Only `payment-worker` gets `payment_key`.
  - `api` gets only `buyer_identity` and the two A2A tokens.
  - Each provider gets only its own identity key, its own token, and the buyer's public key.
  - `setup` gets only the database passwords and the providers' public keys.
  - Every application container is read-only with no capabilities.
  - Only `api` publishes a port, on `127.0.0.1`. The providers share the api's network namespace and listen on loopback.
  - The `app.Dockerfile.dockerignore` allowlist excludes env files and keys.
  - `init-stack.mjs` writes every secret outside the repository: the directory is `0700` and the files are `0600`.
  - On Docker Desktop (macOS) the `0600` secret files, including the real Devnet payer key, were readable by `node` in the containers. `key.ts` and `readSecretFile` accepted them, and the worker started as the bootstrap payer.

## Findings and fixes

1. **Fixed: RPC URL credentials could be printed.**
   - Cause: `fetch` echoes `user:password@` URLs in its error message, and two CLIs print `error.message`.
   - Fix in `packages/solana/src/network.ts`: `createJsonRpcCall` now rejects an unparsable URL, or one with embedded credentials, before any fetch. The error is value-free.
   - Fix in `packages/config/src/index.ts`: `SOLANA_RPC_URL` now reports `must not embed user:password credentials`.
   - Tests:
     - `packages/solana/tests/settlement.test.ts`: first shows that plain `fetch` leaks the synthetic password, then that `createJsonRpcCall` refuses three URL shapes without echoing the password or calling fetch.
     - `packages/config/tests/config.test.ts`: two new rejection cases.
   - Providers whose RPC key goes in the query string are unaffected. `fetch` does not echo those URLs, and the readiness report shows them only as `[set]`.
2. **Added: database privilege snapshot test** (`packages/db/tests/privileges.test.ts`, five tests). It covers `aetherx_record_worker`, which had no role test before, the column-level grants, function `EXECUTE` grants, PUBLIC ACLs, and role attributes.
3. **No leaked credential was found** in the history since `8529668` or in the current tree. No rotation is triggered by this audit.

Verification at 2026-12-06T12:10Z (targeted only):

- `vitest run` of `privileges`, `database`, `config` and `settlement` tests, with the throwaway database: 4 files, 121 tests passed. The snapshot test was confirmed to fail when an expected grant is changed.
- `tsc -p tsconfig.tests.json --noEmit` passed.
- ESLint on the changed files passed.

## Residual risks

- **B-08 (Azure model key):** the earlier key appeared in local test failure output on 2026-12-05. It was never committed (confirmed again here), but its rotation is still **unverified**. Rotating it remains recommended, and the user must do it in the Azure portal.
- `.env.local` (0600, git-ignored) holds a `VERCEL_OIDC_TOKEN` that this project does not use. It is short-lived by design, but it could be deleted when no longer needed.
- The root `.env` combines a real model key with placeholders. `loadConfig` refuses shared files across processes, so this file should stay local-only and never be given to the payment worker.
- `scripts/live-demo.mjs --live` briefly writes the Devnet payer key to an owner-only file under the OS temp directory. It is removed in `finally`, but not by secure deletion. This applies to Devnet only and is approved per run.
- The MCP server has no dedicated database role. It relies on `READ ONLY` transactions and on whatever URL the operator gives it. A SELECT-only role would make that boundary structural.
- `aetherx_api` can read `payment_attempts.wire_transaction` (see Database roles). This is low risk; a column-level grant is optional hardening.
- The new stack, secret and process entries being added concurrently (`packages/config/src/stack.ts`, the API and service-agent `main.ts`, the new `infra/` services) were outside this audit. They need the same review before any live startup.
