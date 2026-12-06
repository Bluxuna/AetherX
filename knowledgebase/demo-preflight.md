# Demo Preflight and Safe Recovery (S6-09)

**Recorded at UTC:** 2026-12-06T12:16:00Z. **Owner:** Nini (S6-09). **Branch:** `main` working tree, uncommitted. **Status:** implemented and tested locally; one read-only Devnet run. No transaction, model call, key access, push, or deployment.

This document has two parts: how to run the preflight before a demo, and what to do when a check fails. The recovery rules follow the accepted [trust boundaries](trust-boundaries.md) (TB-3, TB-5, TB-6) and the [settlement evidence](settlement-evidence.md) (S3-05–S3-08, S7-01). **No recovery step may delete, reset, release, or re-sign unresolved payment state.**

## 1. What the preflight checks

`pnpm preflight` (`scripts/preflight.mjs`, after `pnpm build`) runs read-only checks and prints one line per check: `OK`, `WARN`, `FAIL`, or `SKIP`. It exits `0` only when nothing failed; `WARN` and `SKIP` do not block. It exits `2` on a usage error. It holds no key and sends no transaction.

| Check | What it reads | Contacts | Fails when |
| --- | --- | --- | --- |
| `config.api`, `config.service-agent`, `config.payment-worker` | Each process's private env file, validated with the S1-03 profiles (`packages/config`) | Nothing | A required variable is missing, invalid, or a placeholder; a forbidden variable is present (for example `PAYMENT_KEY_FILE` outside the worker); the file is readable by group or others; git would track it. A missing file is `SKIP`. |
| `database` | `AETHERX_PREFLIGHT_DATABASE_URL` (the schema owner's URL) | Local PostgreSQL | The server cannot be reached or refuses the login. |
| `database.migrations` | `aetherx_migrations.applied` against `packages/db/migrations` | PostgreSQL | A migration is not applied, an applied one has a different checksum, or the database has one this code does not know. |
| `database.roles` | `pg_roles` | PostgreSQL | One of the four group roles (`aetherx_api`, `aetherx_payment_worker`, `aetherx_provider`, `aetherx_record_worker`) is missing or can log in. |
| `database.unresolved-payments` | Counts of unfinished intents, attempts that may still execute (`SIGNED`, `BROADCAST`, `CONFIRMED`, `UNKNOWN`), jobs in payment states, held reservations, and unreconciled record signatures | PostgreSQL | Never fails. A non-zero count is `WARN`; see [§4](#4-unresolved-payments-the-warning). |
| `network.devnet` | `getGenesisHash` from `SOLANA_RPC_URL` (else the worker's or API's env file, else the public Devnet RPC) | Devnet RPC (read-only) | The genesis hash is not the pinned Solana Devnet hash, or the RPC does not answer. |
| `account.bootstrap` | `infra/devnet/bootstrap.json` through `checkDevnetBootstrap` (S3-01) | Devnet RPC (read-only) | The payer is below its SOL fee reserve, or the mint or either token account is missing or wrong. The detail lists the provisioning step. |
| `account.min-tokens` | The source token balance | Devnet RPC (read-only) | The balance is below `--min-tokens` base units (default: the bootstrap's `minSourceBalance`). |
| `account.mint` | `SOLANA_TEST_MINT` in the env files | Nothing | It differs from the bootstrap mint. |
| `model.config` | `OPENAI_*` / `LLM_*` from `--model-env`, `AETHERX_MODEL_ENV_FILE`, or the API env file | Nothing | A model variable is missing or invalid, or the endpoint host is not in `--model-host`. |
| `model.call` | One minimal JSON request, only with `--model-call` | Azure model endpoint | The call fails. Capped at one request; **every use needs separate approval**. Otherwise `SKIP`. |
| `provider.N` | `<origin>/.well-known/agent-card.json` for each `--provider <url>` | That provider | The card is unreachable (5-second timeout, redirects refused), needs a token, or is not an A2A 1.0 JSONRPC card with the required `urn:aetherx:commerce:v1` extension, protocol `1`, and Devnet payment pins. |

Details are value-free. They name variables, hosts, public Devnet addresses, counts, versions, and error codes. URLs, keys, passwords, tokens, and server messages are never printed.

## 2. How to run it

```bash
pnpm build
# Full check before a live demo (database, Devnet, model settings, two providers):
AETHERX_PREFLIGHT_DATABASE_URL=<schema-owner URL of the demo database> \
  pnpm preflight --provider <provider-a URL> --provider <provider-b URL> --provider-token-env <VAR holding a provider token>
# Offline (no Devnet RPC): env files, database, model settings, providers given on the command line
pnpm preflight --offline
# Machine-readable output
pnpm preflight --json
```

| Option or variable | Meaning |
| --- | --- |
| `--api-env`, `--service-agent-env`, `--payment-worker-env` (or `AETHERX_API_ENV_FILE`, `AETHERX_SERVICE_AGENT_ENV_FILE`, `AETHERX_PAYMENT_WORKER_ENV_FILE`) | Private env file per process. Defaults: `.env.api`, `.env.service-agent`, `.env.payment-worker` in the repository root. A missing file is skipped. |
| `AETHERX_PREFLIGHT_DATABASE_URL` | Schema owner's URL. The process roles cannot read the migration ledger; with one, `database.migrations` reports `SQLSTATE 42501`. Unset: the database checks are skipped. |
| `SOLANA_RPC_URL` | HTTPS Devnet RPC without `user:password`. |
| `--bootstrap <path>`, `--min-tokens <base units>` | Bootstrap file (default `infra/devnet/bootstrap.json`); the source balance the demo needs (0.5 test tokens is `500000`). |
| `--model-env <file>`, `--model-host <host>` | Model env file; pin the endpoint host (repeatable). |
| `--model-call` | One minimal model call. **Separate approval required.** |
| `--provider <url>`, `--provider-token-env <VAR>` | Provider endpoint (repeatable); the name of an environment variable holding a 64-hex bearer token. The token value is never printed. |
| `--offline`, `--json` | Skip the Devnet checks; print JSON. |

Read the result:
- **All `OK` or `SKIP` for what the demo uses:** ready. An all-`SKIP` run checked nothing, so configure the parts the demo uses.
- **`WARN` on unresolved payments:** the demo may run; read [§4](#4-unresolved-payments-the-warning) first.
- **Any `FAIL`:** fix it with [§3](#3-what-each-failure-means-and-safe-recovery) and run the preflight again.

## 3. What each failure means, and safe recovery

| Failure | Meaning | Safe recovery |
| --- | --- | --- |
| `config.*`: readable by group or others | The env file may expose secrets | `chmod 600 <file>`. |
| `config.*`: not git-ignored | Secrets could be committed | Rename it to a `.env.*` name (ignored), or move it outside the repository. Never commit it. |
| `config.*`: missing, invalid, or placeholder variable | The process would refuse to start | Edit that process's own env file. Never copy one shared file into every process. |
| `config.*`: `must not be set for <process>` | A secret reached the wrong process (for example `PAYMENT_KEY_FILE` in the API) | Remove it from that file. The payment key belongs to the payment worker only (TB-2). |
| `database`: connection refused, host not found, timed out | PostgreSQL is not running or not reachable | Start PostgreSQL (for Compose: `docker compose -f infra/compose.yaml up -d postgres`). Do not recreate its volume. |
| `database`: `28P01` authentication failed, `3D000` database missing | Wrong URL or password, or wrong database | Fix the URL in your shell. Do not create a fresh database in place of one that holds payment state. |
| `database.migrations`: not applied | The code is newer than the schema | Apply the pending migrations with the migration runner (`migrate` in `@aetherx/db`) as the schema owner. It only adds migrations, in order, under a lock. |
| `database.migrations`: checksum differs, or unknown to this code | An applied migration file was edited, or the code is older than the database | Stop. Check out the code that matches the database. Never edit the ledger or the migration file to make them match. |
| `database.migrations`: `SQLSTATE 42501` | The URL logs in as a process role | Use the schema owner's URL for the preflight only. |
| `database.roles`: missing or can log in | The group roles are not as migrations 0002/0018 created them. Roles are cluster-wide, so a database restored into another cluster lacks them. | As the cluster administrator, create the missing role `NOLOGIN` with the statement from that migration, or `ALTER ROLE … NOLOGIN`. Deployments add separate LOGIN members; never give a group role LOGIN. |
| `network.devnet`: genesis is not Solana Devnet | The RPC is another network | Stop using that RPC. Set `SOLANA_RPC_URL` to a Devnet HTTPS endpoint. Never switch to mainnet. |
| `network.devnet`: timed out, HTTP 429, connection errors | The RPC is down or rate-limited | Wait and retry, or use another Devnet RPC. A failed read never means a payment failed. |
| `account.bootstrap`: payer below the fee reserve, or missing | Not enough test SOL for fees | Fund the payer address shown in the detail with test SOL at the Devnet faucet (`https://faucet.solana.com`; RPC airdrops are refused, B-06). |
| `account.bootstrap`: mint or token account missing or wrong | Bootstrap and chain disagree | Check `infra/devnet/bootstrap.json` against the S3-01 evidence. Creating a mint or an account is a Devnet transaction and needs separate approval. |
| `account.min-tokens`: below the required amount | Not enough test tokens for the demo amount | Run a smaller approved demo amount, or add test tokens. Adding tokens is a Devnet transaction and needs separate approval. Do not lower the bootstrap minimum below the demo amount just to pass the check. |
| `account.mint`: `SOLANA_TEST_MINT` differs | A process would pay with another mint | Set `SOLANA_TEST_MINT` to the bootstrap mint in each env file. |
| `model.config` | The model client would refuse its configuration | Fix the model variables in the API and service-agent env files. A leaked key is rotated out of band (S6-07); never paste it anywhere else. |
| `model.call` | The approved call failed (code only: `http 401`, `timeout`, `refusal`, …) | Fix the configuration and wait for a new approval before calling again. A failed model call never authorizes spending. |
| `provider.N`: connection refused or timed out | The provider process is not running | Restart that provider process. |
| `provider.N`: requires authentication | The card needs the provider's bearer token | Pass `--provider-token-env <VAR>`. |
| `provider.N`: different endpoint, wrong extension or protocol, non-Devnet pins | The card does not match a pinned AetherX provider | Fix or restart the provider. Never change the registry pins to match a card; cards never grant new pins. |

### Allowed recovery actions

Recovery is limited to these:
1. **Wait and reconcile.** Let the payment worker reconcile unresolved attempts from the persisted signature.
2. **Restart a process.** Restarting the payment worker (`docker compose -f infra/compose.yaml --profile payment-worker restart payment-worker`, or its process entry) resumes the persisted attempt: the settlement lease is returned after every round, and the same signed bytes are rebroadcast only within their lifetime ([S7-01](settlement-evidence.md#s7-01--payment-worker-process-and-image)). Starting the worker sends real Devnet transfers, so running it needs separate approval. Restarting the API, a provider, or PostgreSQL (with its volume kept) is safe.
3. **Fund via the faucet.** Add test SOL to the payer from the Devnet faucet.
4. **Fix configuration.** Edit env files, the RPC URL, or provider tokens, and apply pending migrations.

## 4. Unresolved payments (the warning)

`database.unresolved-payments` reports `WARN` when the database still holds payment work that is not finished. The check counts it in read-only transactions and changes nothing.

| Counted | Why it is not finished |
| --- | --- |
| Payment intents `AUTHORIZED`, `PENDING`, `CONFIRMED`, `UNKNOWN` | Signing was authorized; the payment is not finalized. Revocation cannot recall it after the cutoff (TB-3). |
| Attempts `SIGNED`, `BROADCAST`, `CONFIRMED`, `UNKNOWN` | Signed bytes that may still execute on Devnet. `UNKNOWN` is not a failure (TB-5). |
| Jobs `PAYMENT_PENDING`, `PAYMENT_CONFIRMED`, `PAYMENT_UNKNOWN` | Their payment is in progress. |
| Reservations `RESERVED` for an unfinalized intent | The money stays held until the outcome is conclusive (S2-11). |
| Agent records `SIGNED`, `UNKNOWN` | Record signatures and their separate fee reservations are reconciled, never replaced (SC-35). |

What to do:
1. **Start or restart the payment worker** (with approval). It resumes from the persisted attempt and reconciles it. It never signs a replacement.
2. **Wait.** Confirmed and pending attempts usually finalize within a minute. Run the preflight again.
3. **Look it up read-only.** Check the persisted signature on the Devnet Explorer.
4. **If an attempt stays `UNKNOWN` after its blockhash expired, stop and investigate.** The running worker does not record conclusive expiry, because that needs two independent Devnet RPCs that agree (S3-08, not configured). Only conclusive evidence (a finalized failure, or conclusive expiry) ends an attempt.
5. **A new attempt** after conclusive non-execution needs the user's fresh authorization through the API (the dashboard retry, `authorize_new_attempt`). It is never automatic.
6. **Choose another job for the demo** if a payment is unresolved. A new job has its own reservation; the old one stays held until it resolves.

The `scripts/live-demo.mjs` run keeps its throwaway database when it stops with an attempt in progress, so that attempt can still be reconciled. The same rules apply to it.

## 5. Forbidden actions

Never do any of these, whatever the preflight says:

1. Delete or update rows of `payment_attempts`, `payment_intents`, `budget_reservations`, `payment_receipts`, `agent_records`, or `agent_record_attempts`, or move a job out of a payment state by hand.
2. Reset an attempt or intent state, change `authorized_attempts`, or disable a trigger (`ALTER TABLE … DISABLE TRIGGER`) to get around a guard.
3. Re-sign, rebuild, or replace a transaction for an intent with an unresolved attempt, or broadcast any bytes other than the persisted ones.
4. Release a reservation held by an authorized, pending, unknown, or confirmed payment, or edit policy counters (`reserved_amount`, `spent_amount`, fee counters) to free budget.
5. Record a fresh authorization without conclusive non-execution and the user's approval.
6. Treat a missing RPC status, an RPC error, or a timeout as proof that a payment did not execute.
7. Drop the database or its schema, run `docker compose down -v`, remove the `postgres-data` volume, or drop a kept throwaway demo database while the preflight reports unresolved payments. Never restore an older backup over newer payment state.
8. Edit an applied migration or the migration ledger to make checksums match.
9. Point any process at mainnet or a non-Devnet RPC, or use real funds.
10. Print, paste, or log env file contents, keys, database URLs, or tokens (including in issues, chat, or model input).
11. Run `--model-call`, `live-demo.mjs --live`, the payment worker, or any other Devnet transaction without separate approval.

## 6. Evidence

**Files:**
- `packages/config/src/preflight.ts`: the checks, with injected dependencies, value-free details, and the exit code. Exported from `@aetherx/config`.
- `packages/config/src/index.ts`: `variableProblems`, the model-variable check, with the S1-03 rules.
- `packages/db/src/preflight.ts`: `checkDatabase` and `countUnresolvedPayments`, each query in its own `READ ONLY` transaction that is rolled back.
- `scripts/preflight.mjs` and the root `preflight` script.

**Tests** (`AETHERX_TEST_DATABASE_URL` set to a throwaway local PostgreSQL):
- `packages/config/tests/preflight.test.ts` (17 offline cases, fakes only). They cover config pass and fail (permissions, git, forbidden, invalid), model settings and host allowlist, one model call (success, failure by code), the Devnet genesis (match, mainnet, malformed, RPC error), account and funding (ready, low tokens, fee reserve, read error), and provider cards. Provider cards: timeout, `redirect: "error"`, headers, unsafe URLs refused before any request, 401, HTTP error, redirect error, oversize, non-JSON, wrong name, origin, extension, protocol, and payment pins. They also cover exit codes, formatting, and redaction. Cases whose inputs carry fake secrets check that none appears in the details or the formatted report.
- `packages/config/tests/preflight-script.test.ts` (4 cases): the built script with `--offline`. A valid owner-only file exits `0`; a group-readable or invalid file exits `1`. An unreachable loopback provider fails (`ECONNREFUSED`). `--model-call` with invalid settings is refused without a call. Unknown options or a malformed amount exit `2`. No secret appears in the output.
- `packages/db/tests/preflight.test.ts` (8 cases, actual PostgreSQL). They cover a clean migrated database; a missing, changed, or unknown migration with the ledger unchanged; an unmigrated database; and a missing role. A seeded `UNKNOWN` attempt with an authorized intent and a held reservation is reported as `WARN` (1/1/1/1/1). The rows of jobs, intents, attempts, reservations, policies, work items, and events are byte-identical before and after. Every query is a read inside `READ ONLY`. A process-role login fails with `SQLSTATE 42501`, without a URL.

**Results:**
- 29 new tests pass, plus the existing `config.test.ts` (47) and the payment-key isolation test (3).
- `pnpm exec tsc -p tsconfig.tests.json --noEmit` and ESLint on the changed files pass.
- `pnpm exec tsc -b packages/config packages/db packages/solana packages/llm` builds.

**End to end:**
- The script against a throwaway migrated database holding one `UNKNOWN` attempt printed migrations `OK` (18 of 18), roles `OK`, and unresolved payments `WARN`, and exited `0`. The attempt was still `UNKNOWN` afterwards, and the output held no password.
- One read-only Devnet run (2026-12-06, `api.devnet.solana.com`):
  - `network.devnet` OK: genesis matches pinned Solana Devnet;
  - `account.bootstrap` OK: payer 997 910 300 lamports, fee reserve met, mint, source, and recipient token accounts valid;
  - `account.min-tokens` OK: source holds 1 000 000 base units (at least 500 000).
  - The database pointed at the unmigrated administrator database, so `database.migrations` failed as expected.
  - No transaction, model call, or key access.

## 7. Limits

- The preflight checks configuration and reachability at one moment. It does not prove that the demo will succeed or that a provider's output is good (TB-7).
- The `config.payment-worker` check validates `PAYMENT_KEY_FILE` as an absolute path only; it never opens the key. Inside Compose the key is a mounted secret that the host cannot see.
- Provider checks fetch the card only. They do not send a signed request, and they do not apply the API's connection-time DNS/SSRF pinning (S1-07). Use only the team's own provider URLs.
- Conclusive expiry is not run by the preflight or the worker (S3-08 needs a second Devnet RPC). An expired `UNKNOWN` attempt therefore stays a warning until a person investigates.
- The `model.call` path is implemented and tested with fakes. It has not been run live.
