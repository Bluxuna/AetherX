# Persistence evidence

Evidence for PostgreSQL work. Product scope lives in the [architecture](aetherx-architecture.md); task state lives in [sprints](sprints.md).

## S2-01 — PostgreSQL migrations and roles

**Recorded at UTC:** 2026-12-05T19:41:52Z. **Branch:** `nini/s3-03-payment-worker` from `main` at `e6ba8e6` (with S3-03, because the payment worker's database role is part of its isolation). **Approval:** [SC-13](sprints.md#scope-changes-and-follow-up-work). **Status:** complete (2026-12-05T20:02:10Z) through `8aa2afb`, PR #15 merge `266e4d7`; [PR CI](https://github.com/Bluxuna/AetherX/actions/runs/47561542571) and [main CI](https://github.com/Bluxuna/AetherX/actions/runs/47561678838) passed with the PostgreSQL service. The logs were not read (they need GitHub authentication), but with `AETHERX_TEST_DATABASE_URL` set the database tests cannot skip, and a failed connection fails the run.

### What exists (`packages/db`)

**`migrations/0001_schema.sql`** — schema `aetherx`.
- Domains:
  - `u64` is unconstrained `numeric` with a CHECK for whole numbers from 0 to 2^64−1. Money and lamports are stored exactly; no column is floating point.
  - `sha256_hex`, `entity_id`, `solana_address`, `solana_signature`.
- 14 tables: `users`, `sessions`, `agents`, `policies`, `jobs`, `offers`, `messages`, `results`, `budget_reservations`, `payment_intents`, `payment_attempts`, `job_events`, `work_items`, `provider_tasks`.
- Constraints that protect money:
  - `policies`: `spent_amount + reserved_amount <= total_budget`, `per_job_cap <= total_budget`, and a separate fee allowance (`fee_spent_lamports <= fee_allowance_lamports`).
  - `jobs`: the state must be one of the 16 domain states. Once an agreement hash is set, a trigger keeps the agreement hash, amount, provider, policy, and owner unchanged.
  - `payment_intents`: one per job.
  - `payment_attempts`:
    - the signature is unique; the wire transaction is base64 of at most 1700 characters;
    - at most one live attempt (`SIGNED`, `BROADCAST`, `CONFIRMED`, `UNKNOWN`) per intent;
    - a trigger keeps the signature, signed bytes, and lifetime unchanged after insert.
  - `messages`: `(sender_id, nonce)` is unique, for replay protection.
  - `sessions` store only hashes of the session ID and CSRF token.

**`migrations/0002_roles.sql`** — three NOLOGIN group roles. All access is revoked from `PUBLIC`. Each deployment adds its own LOGIN member with a private password; no credential is in the repository.
- `aetherx_api`:
  - Reads and writes users, sessions, policies, jobs, messages, reservations, and work items.
  - Can only insert offers, results, events, and payment intents.
  - Can only read agents and payment attempts. It never writes signed bytes.
- `aetherx_payment_worker`:
  - Reads agents, policies, jobs, reservations, and intents.
  - Updates only settlement-progress columns: policy reserved/spent/fee spent, job state/revision, reservation state, and intent state.
  - Owns payment attempts. Can only insert events. Reads and updates work items.
  - No access to users, sessions, messages, offers, results, or provider tasks. It cannot create intents or change policy terms.
- `aetherx_provider`: only `provider_tasks`.

**`src/migrate.ts` — `migrate(client)`.**
- Applies `NNNN_name.sql` files in order, each in its own transaction.
- Holds an advisory lock so two runners cannot race.
- Records each version with its SHA-256 checksum in `aetherx_migrations.applied`.
- Stops if an applied file was changed or if the database has a version this code does not know.
- `loadMigrations` refuses gaps and bad file names.

`persistenceEnabled` stays `false`. Repositories that use these tables arrive with S2-03–S2-11. The first one, settlement persistence with migration `0003_settlement_lease.sql`, is S3-05 ([evidence](settlement-evidence.md#s3-05--persisted-intents-and-signed-attempts)); S3-06 adds `0004_broadcast_tracking.sql` ([evidence](settlement-evidence.md#s3-06--broadcast-only-persisted-bytes)); S3-08 adds `0005_attempt_authorization.sql` ([evidence](settlement-evidence.md#s3-08--safe-expiry-and-retry)).

### Tests (`packages/db/tests/database.test.ts`, 13 cases)

The tests run against an actual PostgreSQL 18.7 server.
- Each run creates a fresh `aetherx_test_<random>` database and per-run LOGIN users with a random password.
- It drops all of them afterwards; a check after the runs found no leftover test databases.
- Without `AETHERX_TEST_DATABASE_URL`, the 12 database cases are skipped. CI sets `AETHERX_REQUIRE_DB_TESTS=1`, and then a missing URL fails the run.

| Group | Cases |
| --- | --- |
| Migrations | All 14 tables on a fresh database; a second run applies nothing. Refuses a changed applied migration, a newer database, gaps, and bad names. A failing migration leaves no table and no record behind |
| Money and constraints | `u64` stores 0 and 2^64−1 exactly and rejects fractions, negatives, and overflow; no `real`/`double precision` columns. Budget and fee invariants. Immutable agreement binding and valid job states. One intent per job, one live attempt, immutable signed bytes, and a new attempt only after the previous one has `FAILED`. Session hash and address formats |
| Roles | The worker can read what it rechecks, update only the allowed columns, and write attempts. It cannot read users or sessions, insert intents, change policy terms, or touch provider tasks. The API cannot write attempts or update offers. Providers reach only their task store. A login without a group role cannot read jobs or provider tasks |

**Mutation check.** Seven safeguards were removed one at a time:
- `UNKNOWN` was left out of the live-attempt unique index;
- the budget CHECK was removed;
- the `u64` CHECK was reduced to `>= 0`;
- the binding trigger stopped protecting the amount;
- the worker was granted SELECT on sessions;
- the API was granted INSERT on payment attempts;
- the worker's column UPDATE on policies was widened to the whole table.

Each change made a test fail.

### CI

`.github/workflows/ci.yml` runs a PostgreSQL service with the same pinned image (`postgres:18.7-alpine@sha256:0115267a…`). It uses trust authentication and listens only on the runner's loopback. CI has no secrets. This setup was rehearsed locally with the same image and settings: 13/13 passed.

### Running the database tests locally

```sh
docker run -d --rm --name aetherx-test-pg -e POSTGRES_PASSWORD="$(openssl rand -hex 16)" \
  -p 127.0.0.1:55432:5432 \
  postgres:18.7-alpine@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71
AETHERX_TEST_DATABASE_URL="postgresql://postgres:<that password>@127.0.0.1:55432/postgres" pnpm test
docker stop aetherx-test-pg
```

Use a throwaway local container only. The tests create and drop their own database and roles, but the URL must be an administrator on a server that holds nothing else.

### Limits

- At S2-01 merge nothing in the product read or wrote these tables. Durable sessions, jobs, and reservations arrive with S2-03–S2-11; attempts with S3-05.
- Production LOGIN users, their passwords, and migration startup belong to S7-01.
- The schema follows the current domain model. Later tasks may add migrations; an applied migration must never be edited.
