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

**Teardown fix (2026-12-06T07:01:06Z, SC-28):** one full run reported an unhandled `57P01` ("terminating connection due to administrator command") from `durability.test.ts`. `pool.end()` resolves before its clients' sockets close, so the forced `DROP DATABASE` could terminate a client mid-close. `drop()` in `packages/db/tests/test-database.ts` now waits, bounded at about five seconds, until `pg_stat_activity` shows no backend in the test database before dropping it. Six repeated DB-test runs and four full runs then passed with no unhandled error.

### Limits

- At S2-01 merge nothing in the product read or wrote these tables. Attempts arrived with S3-05; sessions, policies, jobs, messages, provider tasks, reservations, and events with S2-02–S2-11 (below).
- Production LOGIN users, their passwords, and migration startup belong to S7-01.
- The schema follows the current domain model. Later tasks may add migrations; an applied migration must never be edited.

## S2-09 — Authorization/revocation ordering

**Recorded at UTC:** 2026-12-05T21:14:34Z. **Branch:** `nini/s2-09-authorization-ordering` from `main` at `ce36de0`. **Approval:** [SC-21](sprints.md#scope-changes-and-follow-up-work). **Status:** complete (2026-12-06T04:40:14Z) through `490ab19`, PR #18 merge `6cf7098`; [PR CI](https://github.com/Bluxuna/AetherX/actions/runs/47570714463) and [main CI](https://github.com/Bluxuna/AetherX/actions/runs/47570886393) passed with the PostgreSQL service. Local throwaway PostgreSQL only; no network, keys, or payments.

### Rule

The durable signing authorization is the payment intent. It is the revocation cutoff ([TB-3](trust-boundaries.md#2-signing-authorization-cutoff)). It and revocation are serialized on the **policy row lock**:
- the authorization reads the policy `FOR SHARE`;
- revocation updates the row, so it takes a conflicting lock.

Each waits for the other, and whichever commits first decides:
- **Revocation commits first.** The waiting authorization sees the revoked row and is refused.
- **Authorization commits first.** The intent stands. Revocation stops every later authorization, including a fresh authorization of a new attempt (`authorize_new_attempt`, migration 0005). It recalls nothing that already crossed the cutoff, and the payment worker never rechecks the policy.

### What exists

**`packages/db/migrations/0006_signing_authorization.sql`:**
- `aetherx.authorize_signing(job)`:
  - `SECURITY DEFINER` with a fixed `search_path`; `EXECUTE` for `aetherx_api` only.
  - Locks in the order of migration 0005: reservation, then job, then policy `FOR SHARE`.
  - Under those locks, rechecks the items listed below.
  - On success: creates the intent (`AUTHORIZED`, `authorized_at` = the check time, recipient taken from the provider registry) and moves the job to `PAYMENT_PENDING` with a new revision.
  - A second call returns the existing intent as `already-authorized`.
  - A refusal writes nothing and returns its reason.
- `policies_revocation_permanent`: once `revoked_at` is set, no role, the owner included, can clear or change it.

**What `authorize_signing` rechecks:**

| Check | Refusal |
| --- | --- |
| The job exists | `job-missing` |
| The job is `RESULT_VALIDATED` (result accepted, no intent yet) | `job-not-validated` |
| The policy is not revoked | `policy-revoked` |
| The time is within the policy's validity window | `policy-not-valid` |
| The policy revision is the one the job was accepted under, and the policy belongs to the job owner | `policy-changed` |
| The reservation is `RESERVED` for the job amount under the job's policy | `reservation-not-held` |
| The stored bytes hash to the agreement hash, are JSON, and name this job, provider, network `devnet`, and amount | `agreement-invalid` |
| The agreement's payment expiry has not passed | `agreement-expired` |
| The amount is within the per-job cap | `over-cap` |
| The provider and service are on the policy's allowlists | `not-allowed` |
| The provider is enabled and registered for the policy mint, and the agreement's mint, recipient owner, and recipient token account match the registry | `destination-not-allowed` |

**`packages/db/src/authorization.ts`:**
- `authorizeSigning(db, ownerId, jobId)` returns one of `authorized`, `already-authorized`, or `refused` with a reason.
- `revokePolicy(db, ownerId, policyId)` stamps `revoked_at` once. A repeat call reports `alreadyRevoked`; an unknown policy returns `null`.

Both take the API role's connection. Since S2-03 they take the authenticated owner, and the API calls `authorize_signing_for` (migration 0014) instead of `authorize_signing` ([S2-03](#s2-03--record-ownership)). `seedValidatedJob` in `packages/db/tests/test-database.ts` creates a job ready for authorization; `seedSettlement` now builds on it.

### Tests

- **`packages/db/tests/authorization.test.ts` (34 cases):**
  - one authorization, with the intent fields and the job transition, and idempotent repeats;
  - exactly one intent from six concurrent calls;
  - 27 single-condition refusals that write nothing;
  - unknown jobs and malformed identifiers;
  - only the API can execute the function (the worker and providers get `42501`);
  - no role can undo a revocation (`23514`/`42501`);
  - both serialization orders, with a second session shown waiting on the lock: an authorization that commits first stands, with `authorized_at` before `revoked_at`; a revocation that commits first blocks the waiting authorization;
  - after revocation, a fresh authorization of a new attempt is refused, with a control job that is not revoked.
- **`apps/payment-worker/tests/authorization.test.ts` (2 cases)**, with real canonical agreement bytes:
  - an intent authorized before the revocation is still signed and persisted;
  - after an earlier revocation there is nothing to sign.

**Mutation check.** 33 changes were made one at a time, each restored afterwards. They covered every check above, the policy lock, idempotency, the job transition, revocation permanence, the grant, the JSON error handling, and two changes in `authorization.ts`. All 33 were caught on the first pass.

### Limits

- **Callers.** No API route calls these yet. The routes and the user-facing revocation and approval controls belong to S5-02, S5-06, and S5-10. Durable policies and their revisions are [S2-04](#s2-04--policies-and-revisions), which raises the revision on every change of terms, and the reservation itself is [S2-08](#s2-08--atomic-budget-reservation).
- **Releasing money.** Releasing a reservation when the user cancels before authorization, or after a conclusive end the user does not reauthorize, is S2-11 ([evidence](#s2-11--reservation-release-rules)).
- **Validity.** The validity window is checked with the database clock at the moment of the check, and that time is stored as `authorized_at`.

## S2-10 — Durable work and events

**Recorded at UTC:** 2026-12-06T04:40:14Z. **Branch:** `nini/s2-10-durable-work-events` from `main` at `6cf7098`, renamed `nini/s2-10-s2-11-work-events-release` at 2026-12-06T04:52:17Z when S2-11 joined it. **Approval:** [SC-22](sprints.md#scope-changes-and-follow-up-work). **Status:** complete (2026-12-06T05:50:16Z) through `486877b` and `843449e`, PR #19 merge `b4d9e75`; [PR CI](https://github.com/Bluxuna/AetherX/actions/runs/47614574600) and [main CI](https://github.com/Bluxuna/AetherX/actions/runs/47614762239) passed with the PostgreSQL service. Local throwaway PostgreSQL only; no network, keys, model calls, or payments.

### Rule

- **A state change and its event commit together.** A trigger on `jobs` writes the event in the same transaction as the change, whichever role or function made it: the API, the payment worker, `authorize_signing` (S2-09), or `authorize_new_attempt` (S3-08). If the change rolls back, so does its event.
- **Events are gapless and append-only.** Each job's events are numbered 1, 2, 3, … in commit order. No role, the schema owner included, can change or delete one.
- **Only the current lease holder finishes a work item.** Every claim takes the next fence. Renewing, completing, and failing are conditional on the caller's owner, fence, and an unexpired lease, so a worker whose lease expired and was taken over writes nothing.
- **No transaction is open during an external call.** `processWork` claims and commits in short transactions and runs the call (RPC, provider, model) with no connection checked out. It then completes the item and records the result in one transaction, and discards the result if the lease was lost meanwhile.

### What exists

**`packages/db/migrations/0007_durable_work_events.sql`:**
- `job_events`:
  - the payload must be a JSON object of at most 4000 characters;
  - `job_events_seq` numbers each new event after the job's last one, replacing any number the caller sent. It locks the job row `FOR NO KEY UPDATE` (the lock a state change already holds), so concurrent writers wait for each other and rows that reference the job do not block it;
  - `job_events_append_only` refuses every `UPDATE` and `DELETE`.
- `jobs_state_events` (on `jobs`) writes `JOB_CREATED` (`state`, `revision`) for a new job and `STATE_CHANGED` (`from`, `to`, `revision`) when the state changes. A change that leaves the state alone adds no event. The trigger functions are `SECURITY DEFINER` with a fixed `search_path`, so the worker, which may insert events but not read them, still gets correct numbers.
- `work_items_guard` refuses:
  - a new item that is not `PENDING`, unleased, at fence 0 with no attempts;
  - a change of kind or job;
  - a new lease, or a takeover by another owner, without exactly the next fence;
  - any other fence change, and a lower attempt count;
  - any change of state or owner of a `DONE` or `FAILED` item.

**`packages/db/src/work.ts`** (exported from `@aetherx/db`):
- `transitionJobState(db, {jobId, from, to, evidence, expectedRevision, ownerId})` (`ownerId` added by S2-03; when given, another owner's job is not changed):
  - first checks the change with the domain's `transitionJob`, including its evidence rules;
  - then updates only if the job is still in `from` (and at `expectedRevision`, when given);
  - returns the new revision, or `null` if another writer got there first; nothing is written then.
- `appendJobEvent(db, jobId, type, payload)`:
  - refuses, at any depth, keys that could carry secrets or sensitive input (`packages/db/src/redaction.ts`, shared with S2-06 message responses): `secret`, `password`, `privateKey`, `apiKey`, `credential(s)`, `authorization`, `cookie`, `wireTransaction`, `signedBytes`, `brief`, `prompt`, `keyFile` (compared without case, `_`, or `-`);
  - checks the size before the database does;
  - uses no `RETURNING`, because the worker may not read events.
- `listJobEvents(db, ownerId, jobId, afterSeq, limit)` replays the owner's events after a cursor, for the timeline (owner added by S2-03).
- `enqueueWork`, `claimWork`, `renewWork`, `completeWork`, `failWork`:
  - `claimWork` takes the oldest due item of the requested kinds (pending and due, or leased with an expired lease) with `FOR UPDATE SKIP LOCKED`, so concurrent workers neither wait for nor share an item;
  - `failWork` makes the item pending again after a delay, or `FAILED` for good.
- `processWork(pool, options, {perform, commit})`:
  - does not run `perform` for an item that has used up `maxAttempts`;
  - a failed `perform` or `commit` is retried after `retryAfterMs` until the attempts run out;
  - a failed `commit` rolls back everything it wrote;
  - error messages are cut to 200 characters.

`packages/db` now depends on `@aetherx/domain` (workspace link only; no new external package).

### Tests (`packages/db/tests/work.test.ts`, 22 cases)

- **Events (8):**
  - creation and transitions with revisions, and no event for a change that leaves the state alone (even `SET state = state`);
  - domain-forbidden and evidence-less transitions throw before writing; stale `from` or revision returns `null` with nothing written;
  - a rolled-back transition leaves no event;
  - the trigger records changes made inside `authorize_signing` and by the worker; the worker can append but gets `42501` reading events;
  - 24 concurrent appends from two roles are numbered 1–26 with no gaps, and a caller's number is replaced;
  - append-only for the owner (`23514`) and the roles (`42501`);
  - seven secret-bearing payloads, an oversized one, an array, and a bad type are refused, and the database itself refuses non-object and oversized payloads;
  - cursor replay and its limits.
- **Work items (8):**
  - one lease per due item, with the next fence, then done exactly once;
  - ten concurrent claimers on five items get five different items;
  - a locked item is skipped instead of waited for;
  - an expired lease is taken over with fence 2, and the old holder (and any wrong owner or fence) can no longer renew, complete, or fail it;
  - renewal keeps the fence;
  - retry after a delay, and final failure;
  - the database guards above, run as the schema owner;
  - providers get `42501`, the worker cannot enqueue, and inputs are checked.
- **`processWork` (6):**
  - idle;
  - during `perform`, every pool connection is idle and the worker login has no open transaction; the result commits together with completion;
  - a worker whose lease was taken over during `perform` writes nothing;
  - retries until the attempts run out, with messages cut to 200 characters;
  - an item past `maxAttempts` is failed without running `perform`;
  - a failing `commit` rolls back its event and retries the item.

`database.test.ts` now expects migrations 1–7.

**Mutation check.** 55 changes were made one at a time, each restored afterwards. They covered every trigger and guard condition, the event lock and numbering, the payload checks, the redaction, every lease condition, `SKIP LOCKED`, retry and final failure, and each step of `processWork`.
- The first pass caught 43 of 47 with tests and 4 with the typecheck. Those 4 were rerun as changes that compile, and the tests caught them.
- Three survived the first pass:
  - a fence-decrease check that the stricter fence rule already covers. It was removed;
  - an event for `SET state = state`;
  - claiming without `SKIP LOCKED`.

  Tests were added for the last two.
- The final run caught all of them with tests.

### Limits

- **Callers.** No product process calls these yet:
  - no recovery loop drains work items yet: S3-09/S3-10 (complete, uncommitted at this record; [evidence](settlement-evidence.md#s3-10--final-budget-accounting)) settle a payment in one transaction of their own, and the worker loop that runs the steps comes with worker startup;
  - releasing reservations is S2-11 ([evidence](#s2-11--reservation-release-rules));
  - the timeline over `listJobEvents` (SSE) is S5;
  - the API routes that change job state are S5; S2-04–S2-08 add the repositories they will call.
- **Process startup.** Worker startup and how often it polls belong to the processes that use these helpers.
- **Redaction.** It is a list of keys. Callers must still put only public-safe values in events, and never raw provider output or user briefs.

## S2-11 — Reservation release rules

**Recorded at UTC:** 2026-12-06T04:52:17Z. **Branch:** `nini/s2-10-s2-11-work-events-release` (with S2-10, which the release builds on). **Approval:** [SC-23](sprints.md#scope-changes-and-follow-up-work). **Status:** complete (2026-12-06T05:50:16Z) through `486877b` and `843449e`, PR #19 merge `b4d9e75`; [PR CI](https://github.com/Bluxuna/AetherX/actions/runs/47614574600) and [main CI](https://github.com/Bluxuna/AetherX/actions/runs/47614762239) passed with the PostgreSQL service. Local throwaway PostgreSQL only; no network, keys, or payments.

### Rule

A reservation is released only when no payment for it can still execute:
- **Before the signing authorization** (no payment intent exists): when the job is canceled, expires, or is rejected.
- **After conclusive non-execution**, when the user does not authorize another attempt. Every attempt the intent authorized must have ended `FAILED` (finalized failure) or `EXPIRED` (conclusive expiry), and at least one must exist. The job becomes `PAYMENT_FAILED`.

What keeps the reservation:
- an authorized intent with no attempt yet;
- a fresh authorization that has not been used;
- any `SIGNED`, `BROADCAST`, `UNKNOWN`, `CONFIRMED`, or `FINALIZED` attempt.

Policy revocation alone releases nothing ([TB-3](trust-boundaries.md#2-signing-authorization-cutoff)). Releasing moves only the token amount (`reserved_amount`). Network fees stay on the separate SOL allowance (`fee_spent_lamports`, TB-6), so a failed transaction's fee remains recorded after its tokens are released.

### What exists

**`packages/db/migrations/0008_reservation_release.sql`.** The triggers apply to every role, the schema owner included:
- `budget_reservations_guard`:
  - a new reservation is `RESERVED`;
  - its job, policy, and amount never change;
  - `RELEASED` and `SPENT` are final;
  - `RELEASED` only when `payment_cannot_execute(job)` holds (otherwise `AXR01`);
  - `SPENT` only when the job's intent has a `FINALIZED` attempt (`AXR01`).
- `jobs_end_after_release`: a job cannot become `CANCELED`, `EXPIRED`, `REJECTED`, `RESULT_REJECTED`, or `PAYMENT_FAILED` while its reservation is held (`AXR01`), whoever moves it. This includes `transitionJobState`, so no reservation is left behind by an ended job.
- `aetherx.release_reservation(job, end_state)`:
  - `SECURITY DEFINER` with a fixed `search_path`; `EXECUTE` for `aetherx_api` only.
  - Locks in the order of 0005/0006: intent, reservation, job, then policy.
  - It rechecks for an intent after taking the reservation lock, because `authorize_signing` takes that lock first. An authorization that committed while the release waited is therefore seen.
  - On success, in one transaction, it:
    - marks the reservation `RELEASED`;
    - lowers `reserved_amount` by its amount;
    - marks the intent `FAILED` and clears its settlement lease, if there is an intent;
    - moves the job to the end state with a new revision;
    - appends `RESERVATION_RELEASED` (`amount`, `policyId`). The state change event comes from the S2-10 trigger.
  - The pre-authorization end states follow the domain's transitions exactly.
  - Refusals write nothing: `job-missing`, `no-reservation`, `reservation-spent`, `payment-may-execute`, `not-authorized` (`PAYMENT_FAILED` without an intent), and `invalid-transition`.
  - A repeat call returns `already-released` with the amount.
- `aetherx.payment_cannot_execute(job)` is the shared check, and no role may call it directly.

**`packages/db/src/release.ts`.** `releaseReservation(db, ownerId, jobId, endState)` (owner added by S2-03; the API calls `release_reservation_for`, migration 0014) returns `released` or `already-released` with the base-unit amount, or `refused` with a reason.

**Test helper.** `withoutReleaseGuards` in `packages/db/tests/test-database.ts` runs one statement as the owner with the two guards disabled, in a single transaction. Three existing S3 tests use it to keep testing the worker's own defense-in-depth check against a released reservation under a live intent, a state that no role can now reach. The worker check itself is unchanged.

### Tests (`packages/db/tests/release.test.ts`, 18 cases)

- **Release before authorization:**
  - one release, with the job, the policy amounts, and both events checked; repeats return `already-released`;
  - exactly one release from six concurrent calls.
- **Domain transitions:** all 44 combinations of the 11 non-ending states and the 4 pre-authorization end states. Each is released exactly when the domain allows it (19 combinations); every other one is refused as `invalid-transition`.
- **Reservation kept:**
  - an authorized intent with no attempt keeps it for every end state;
  - an attempt in each of `SIGNED`, `BROADCAST`, `UNKNOWN`, `CONFIRMED`, and `FINALIZED` keeps it, and neither the owner nor the worker can release it by hand (5 cases).
- **Release after conclusive non-execution:**
  - after a finalized failure: the job is `PAYMENT_FAILED`, the intent is `FAILED` with no lease, and nothing can authorize or lease it again. The fee already recorded stays on the SOL allowance, and `spent_amount` stays 0;
  - an unknown payment with an expired attempt, a fresh authorization, and an unknown second attempt is released only after that attempt fails conclusively. A direct release while the authorization is unused gets `AXR01`.
- **Refusals:** every other refusal, input checks, and `22023` for a non-ending state.
- **Database guards and roles:**
  - immutable terms;
  - final states;
  - no new reservation that is not held;
  - no job end while the reservation is held, by SQL or by `transitionJobState`;
  - spent only after finalization;
  - only the API may call the function.
- **Ordering:**
  - an authorization that commits first keeps the reservation;
  - a release that commits first blocks the authorization;
  - a fresh authorization of a new attempt that commits first keeps the reservation (on the intent lock);
  - 8 concurrent pairs never both release and authorize.

`database.test.ts` now expects migrations 1–8. The S2-09 refusal tests replace a reservation instead of editing its terms.

**Mutation check.** 41 changes were made one at a time, each restored afterwards. They covered every guard condition, the executability check, each lock, the intent recheck, every refusal, the allowed transitions, the accounting (no decrement, moving to spent, touching fees), the intent and lease update, the event, the grant, and the TypeScript mapping.
- The first pass caught 34 of 37. Of the 3 that survived:
  - one was a check that another condition already covers. It was removed from both places;
  - the other two led to two new tests: a direct release while a fresh authorization is unused, and ordering with `authorize_new_attempt` on the intent lock.
- The final run caught all of them.

### Limits

- **Callers.** No API route calls `releaseReservation` yet:
  - the cancel, reject, and decline controls belong to S5-06 and S5-10;
  - creating reservations (incrementing `reserved_amount`) is [S2-08](#s2-08--atomic-budget-reservation).
- **Spending and fees.** Converting a reservation to spent at a finalized payment, and recording each network fee against the SOL allowance from verified transaction details, are S3-09/S3-10 (complete, uncommitted at this record: migration 0015 requires a finalized receipt and moves the counters with the spend; [evidence](settlement-evidence.md#s3-10--final-budget-accounting)). The guard only refuses spending earlier.
- **Expiry.** No timer expires jobs yet. A job expiry handler would call `releaseReservation(job, "EXPIRED")`, for example from an S2-10 work item.
- **Owner.** The database owner can still disable triggers. That is a schema change, outside any application role.

## S2-02 to S2-08 and S2-12 — common record

**Recorded at UTC:** 2026-12-06T05:38:10Z. **Branch:** `nini/s2-02-s2-12-durable-permissions` from `main` at `6cf7098` (renamed from `nini/s2-10-s2-11-work-events-release`; with S2-10 and S2-11). **Approval:** [SC-24](sprints.md#scope-changes-and-follow-up-work), the user's request to do as much of S2 as possible in parallel, Giorgi's tasks included. **Status:** complete (2026-12-06T05:50:16Z) through `486877b` and `843449e`, PR #19 merge `b4d9e75`; [PR CI](https://github.com/Bluxuna/AetherX/actions/runs/47614574600) and [main CI](https://github.com/Bluxuna/AetherX/actions/runs/47614762239) passed with the PostgreSQL service. Local throwaway PostgreSQL only; no network, keys, model calls, or payments. No new external package: `packages/db` gains workspace links to `@aetherx/domain` and `@aetherx/protocol`, and `apps/api` a development link to `@aetherx/db`.

- Migrations 0009–0014 follow 0008. Each table rule is a trigger that holds for every role, the schema owner included. Each money-moving function is `SECURITY DEFINER` with a fixed `search_path`, revoked from `PUBLIC` and granted to one role.
- **Lock order, everywhere:** (message record,) intent, reservation, job, policy.
- `database.test.ts` expects migrations 1–14 and the new `dispatches` table.
- **Test totals.** With the test database, `pnpm check` passed 1018 tests. Without it, 721 passed and 297 were skipped. The 171 tests added by these tasks are listed per task below.
- **Mutation checks.** Changes were made one at a time and each was restored afterwards. Every mutant was caught in the final runs:

  | Task | Mutants |
  | --- | --- |
  | S2-02 | 24 |
  | S2-04 | 61 |
  | S2-05 | 75 |
  | S2-06 | 51 |
  | S2-07 | 87 |
  | S2-08 | 28 |
  | S2-03 | 13 |

- **Existing tests changed** to fit the new rules. The earlier tests did not exercise these rules, and no assertion was weakened:
  - policy term updates replace direct revision writes;
  - `createJob` replaces direct job inserts;
  - `reserveBudget` replaces a bare transition to `WORKING`;
  - a non-evidence transition (`QUOTING → NEEDS_APPROVAL`) replaces a bare transition to `OFFER_ACCEPTED`;
  - every API call passes the owner (`"user-1"`);
  - `withTriggersDisabled` (test helper) re-binds a job's policy revision for the S2-09 policy-change refusal.
- The redaction key list is shared (`packages/db/src/redaction.ts`) by event payloads (S2-10) and message responses (S2-06).

## S2-02 — Demo sessions over durable storage

The session core and HTTP handlers already existed in `apps/api` (`createDemoSessions`, `createSessionRoutes`, under SC-08/SC-09). They checked the demo credential, expiry, logout, HttpOnly cookies, and Origin and CSRF guards behind an injected `SessionStore`. That store was the remaining gap.

**What exists.** `createPostgresSessionStore(db)` in `packages/db/src/sessions.ts` is the PostgreSQL store, for the API role:
- It matches the core's interface structurally, because a package must not import an app.
- Only the SHA-256 hashes of the session cookie and the CSRF token are stored. The table's checks refuse a raw token, an uppercase or short hash, a bad user id, an empty or over-long origin, and fractional or negative times.
- The core owns time and expiry. `get` returns a stored row as is.
- `deleteExpired` removes sessions that expired without being presented again.
- The API role may select, insert, and delete sessions, but never update them (migration 0002). No migration was needed.

**Tests:**
- `packages/db/tests/sessions.test.ts` (25 cases):
  - exact round trip;
  - an existing id hash is never overwritten, including under two concurrent inserts;
  - logout deletes only its session;
  - expired cleanup uses the core's boundary;
  - no raw token appears anywhere in the table;
  - foreign key to the user;
  - 9 refused malformed records.
- `apps/api/tests/session-store-db.test.ts` (4 cases) runs the real core and handlers over loopback HTTP on the durable store:
  - login with the demo credential, protected access, CSRF on logout, and cookie revocation;
  - expiry at the exact boundary of an injected clock;
  - a session kept across a restart, with no fallback while the database is unreachable;
  - no session for a demo user that does not exist.

**Limits:**
- Production startup and the configured demo user row belong to S7-01: the demo user must exist.
- Nothing schedules `deleteExpired` yet.
- The core serves one demo user.

## S2-03 — Record ownership

**Rule.** Every API operation on a user's records takes the authenticated owner (`ownerId`). Another owner's record is reported exactly as a missing one, and nothing is written.

**What exists:**
- **`packages/db/migrations/0014_record_ownership.sql`** adds `authorize_signing_for(caller, job)`, `release_reservation_for(caller, job, state)`, and `authorize_new_attempt_for(caller, intent)`.
  - Each checks the owner, then calls the unchecked function, which keeps its own locks. A job's owner never changes (0010), so the check cannot go stale.
  - For another owner's job, `release_reservation_for` still validates the end state (`22023`), so a bad argument fails the same way for every job.
  - The API loses `EXECUTE` on the unchecked functions; the worker and providers cannot call the wrappers.
  - `reserve_budget` (0013) and `create_job` (0010) take the caller themselves.
- **In `packages/db/src`**, every API-role function takes the owner:
  - `authorizeSigning`, `revokePolicy`, and `releaseReservation`;
  - the new `authorizeNewAttempt(db, ownerId, intentId)`;
  - `listJobEvents` and `transitionJobState` (`ownerId`);
  - the policy, job, offer, dispatch, and budget functions of S2-04–S2-08.

**Tests.** `packages/db/tests/ownership.test.ts` (4 cases) uses two identities:
- policies: read, list, update, revoke, and create a job under the other user's policy;
- jobs, offers, events, and dispatches: read, list, transition, accept an agreement, dispatch, and record an offer;
- every money-moving operation: reserve, release, authorize signing, and a fresh authorization of a new attempt after a conclusive failure, where only ownership stands in the way.
- Nothing changes for the other user. The owner then succeeds.
- The API has no unchecked entry point, and the worker cannot call the wrappers.

**Limits:**
- Results and approvals have no repository yet (S4-06/S4-08, S5-06). Their operations must take the owner the same way. Receipts (S3-09/S3-10, complete, uncommitted at this record) are read only through the owner-scoped `listReceipts`; their UI is S5-08.
- The payment worker and providers are not user principals. Their roles see no user-facing operation.

## S2-04 — Policies and revisions

**What exists:**
- **`packages/db/migrations/0009_policy_revisions.sql`:**
  - The database owns `revision`. A new policy starts at 1, every change of terms raises it by exactly one, and a written value is replaced. An update that changes no term keeps it.
  - Counter updates (`reserved_amount`, `spent_amount`, `fee_spent_lamports`) never change it.
  - The id and owner never change, and a revoked policy's terms never change.
  - Each allowlist holds 1–50 distinct entity ids (`is_entity_id_set`).
- **`packages/db/src/policies.ts`:**
  - `validatePolicyTerms` accepts exactly the term fields and refuses any other key, such as a model-proposed field. The fields are:
    - mint;
    - provider and service allowlists;
    - per-job cap;
    - total budget;
    - network-fee allowance;
    - validity window.
  - Values are strictly typed:
    - amounts are canonical base-unit strings within u64;
    - the mint is a 32-byte base58 address;
    - times are UTC ISO strings, with the end after the start.
  - `createPolicy`, `getPolicy`, and `listPolicies`.
  - `updatePolicyTerms(…, expectedRevision)` refuses `not-found`, `revoked`, `revision-conflict`, and `below-commitments` (budget below spent + reserved, or fee allowance below fees spent).
- **Grants.** Migration 0013 narrows the API's `UPDATE` on policies to the term columns and the revocation, so the API cannot write the revision, owner, id, or counters.

**Tests.** `packages/db/tests/policies.test.ts` (56 cases):
- 36 validation cases;
- creation and owner scoping;
- a revision raised by one for each of the 8 terms;
- unchanged terms keep the revision;
- stale and concurrent updates;
- commitments;
- revoked policies;
- the worker moves only the counters;
- no provider access;
- the database rules for every role;
- the S2-09 signing authorization refuses a job accepted under changed terms, but not after counter updates.

**Limits:**
- Any change of terms invalidates jobs accepted under the old revision, even a change that would still allow them.
- The base58 check duplicates the one in `@aetherx/protocol`.
- The user-facing policy forms and routes are S5-02.

## S2-05 — Jobs and immutable agreements

**What exists:**
- **`packages/db/migrations/0010_job_agreements.sql`:**
  - `create_job(caller, job, policy, request)` is the API's only way to create a job (`INSERT` on jobs is revoked). The job starts `REQUESTED`, belongs to the policy's owner, and records the revision of an unrevoked, currently valid policy.
  - `jobs_acceptance_guard` sets the agreement (bytes, hash, amount) and its provider once, only in the `QUOTING → OFFER_ACCEPTED` update, and only when:
    - the hash is the SHA-256 of the bytes;
    - the bytes are a JSON object naming this job, provider, and amount;
    - the policy is not revoked.
  - `policy_revision` changes only then, to the current revision.
  - Identity, owner, policy, request, and creation time never change, and the revision never decreases.
  - `offers_append_only`.
- **`packages/db/src/jobs.ts`:**
  - `createJob`.
  - `recordOffer` appends a verified offer envelope while the job is quoting.
  - `acceptAgreement` checks what SQL cannot recompute: the JCS canonical form, the full agreement schema, and the recorded offer with exactly these terms. The update is conditional on the read revision. An exact retry is idempotent, and any other agreement is refused for good.
  - `getJob` and `listJobs` return exact bytes as a `Buffer` and money as base-unit strings.
- **Evidence rule.** Migration 0013 (`jobs_state_evidence`) adds that a job enters `OFFER_ACCEPTED` only with its agreement.

**Tests.** `packages/db/tests/jobs.test.ts` (25 cases):
- creation once, also under concurrency and alongside revocation;
- refused policies;
- the exact agreement survives closing every connection;
- no replacement through the API or by SQL as any role;
- hash, canonical-form, offer, revision, and revoked-policy refusals;
- one winner among concurrent different agreements;
- the database rules;
- grants.

**Limits:**
- Rows inserted directly by the schema owner skip the creation rules (seeding and tests).
- No API route or the coordinator in `apps/api` calls these yet.

## S2-06 — Message idempotency and replay checks

**What exists:**
- **`packages/db/migrations/0011_message_replay.sql`** adds the message id, expiry, and recorded response, and makes message ids unique per sender.
  - A record starts `PROCESSING` and can commit only finished, with its outcome and response (a deferred check at commit), so it commits or rolls back with the state change.
  - A finished outcome, its response, and its identity are final. A record cannot be deleted before its message expires.
  - The job reference is checked at commit, so a `REQUEST` may create its job in the same transaction without taking the job lock out of order.
- **`packages/db/src/messages.ts`** has `processMessage(pool, message, apply)` and `processMessageOnce(client, …)` (inside the caller's transaction). They run after `verifyEnvelope`:
  - an exact retry (same digest, sender, nonce, message id, kind, job, and expiry) gets the recorded outcome and response, and the message is not applied again;
  - a reused nonce or message id, or a digest claimed for a different message, is refused without applying;
  - a duplicate in flight waits, then replays, or applies if the first one rolled back;
  - an expired message is refused and not recorded;
  - responses refuse secret-bearing keys.

**Tests.** `packages/db/tests/messages.test.ts` (20 cases):
- apply once, then replay;
- recorded rejections;
- conflicts;
- atomic rejection inside the caller's transaction;
- failure leaves nothing;
- concurrent duplicates apply once;
- concurrent nonce reuse;
- waiting and rollback;
- a `REQUEST` that creates its job;
- expiry;
- nesting;
- the database rules;
- no access for the worker or providers.

**Limits:**
- Records are scoped by the signed sender.
- Nothing prunes expired records yet.

## S2-07 — Independent provider tasks

**What exists:**
- **`packages/db/migrations/0012_provider_tasks.sql`, provider side** (`provider_tasks`, provider role only):
  - one task per provider and job, with its A2A task id and the request digest it was created for;
  - states only move forward (`SUBMITTED → WORKING → COMPLETED | FAILED | CANCELED`), and the end states are final;
  - a `COMPLETED` task carries its bounded result (at most 64 KiB) so a retry replays it, and no other state carries one;
  - identity is immutable, and tasks are never deleted.
- **Buyer side** (`aetherx.dispatches`, API role only):
  - `record_dispatch` binds the owner's job once to its accepted provider and agreement hash. The job must be `WORKING` with its reservation held, and the function locks the reservation, then the job.
  - It is never deleted or redirected.
  - The provider's task id is recorded once.
- **`packages/db/src`:**
  - `acceptTask`, `updateTaskState`, and `getTask` (`provider-tasks.ts`);
  - `recordDispatch`, `recordDispatchTask`, and `getDispatch` (`dispatch.ts`).
- A provider's task state is never evidence for the buyer's job, result, or payment states.

**Tests.** `packages/db/tests/provider-tasks.test.ts` (24 cases):
- one stable task across repeats, a restart, and concurrent accepts;
- separate stores per provider;
- forward-only and final states;
- immutability and no deletion;
- one dispatch under concurrency;
- refused jobs, including another owner's, not working, or without a held reservation;
- a different task id is refused;
- ordering with releases and job transitions, without deadlock;
- providers are denied every buyer, policy, and payment table;
- the API and worker are kept out of task stores.

**Limits:**
- All providers share one provider database role, so separation between providers is by `provider_id` in the queries, not by the database.
- The A2A SDK task store is not wired to `acceptTask` yet (S4-08).

## S2-08 — Atomic budget reservation

**What exists:**
- **`packages/db/migrations/0013_budget_reservation.sql`** adds `reserve_budget(caller, job)` (API only).
- It locks the job `FOR UPDATE`, reads the reservation after that lock, then locks the policy `FOR UPDATE`. A reservation does not exist before this call, so the order matches the reservation, job, policy order used everywhere.
- Under those locks it rechecks the following:

  | Check | Refusal |
  | --- | --- |
  | The job exists and belongs to the caller | `job-missing` |
  | The job is `OFFER_ACCEPTED` | `job-not-accepted` |
  | The policy is not revoked | `policy-revoked` |
  | The time is within the validity window | `policy-not-valid` |
  | The policy revision is the one the agreement was accepted under | `policy-changed` |
  | The amount is within the per-job cap | `over-cap` |
  | The provider, service, and mint are allowed | `not-allowed` |
  | `spent + reserved + amount <= total` | `insufficient-budget` |

- On success, in one transaction, it:
  - inserts the reservation;
  - raises `reserved_amount`;
  - moves the job to `WORKING`;
  - appends `BUDGET_RESERVED` (`amount`, `policyId`).
- A repeat returns `already-reserved` with the amount.
- `jobs_state_evidence`: a job enters `WORKING` only with a held reservation for its amount and policy (`AXB01`), for every role.
- **Grants.** The API loses `INSERT`/`UPDATE` on reservations and `UPDATE` of policy counters, so budgets move only through `reserve_budget` and `release_reservation_for`.
- **`packages/db/src/budget.ts`:** `reserveBudget(db, ownerId, jobId)`.

**Tests.** `packages/db/tests/budget.test.ts` (8 cases):
- one reservation with its events;
- exactly one under concurrent calls;
- concurrent reservations on one policy never exceed the budget;
- earlier spending counts;
- every refusal writes nothing;
- both orders with revocation on the policy row;
- `WORKING` only with a held reservation, for every role;
- budgets move only through the functions.
- A second reservation of the same job is shown waiting on the job lock.

**Limits:**
- Spending a reservation at finalization is S3-09/S3-10 (complete, uncommitted at this record; [evidence](settlement-evidence.md#s3-10--final-budget-accounting)).
- No API route or the coordinator calls `reserveBudget` yet.

## S2-12 — Durability and access controls

**What exists.** `packages/db/tests/durability.test.ts` (5 cases) runs the S2 modules together, as LOGIN members of the real roles:
- **Restart.** Every connection is closed and reopened after each step, from reservation through dispatch, the provider task, delivery, validation, and the signing authorization. State, revision, money, the provider's task, and the gapless event history are unchanged. The other user sees none of it.
- **Rollback.** One transaction holds a reservation, a work item, and an event, and rolls back. All three disappear together, and the same request then succeeds.
- **Replay race.** Six concurrent duplicates of the message that reserves money apply it once and replay the outcome five times. A reused nonce is refused without touching the money.
- **Concurrent budgets.** Reservations, releases, and a revocation run together. The policy counter always equals the held reservations and stays within the budget, and nothing is reserved after the revocation committed.
- **Lease takeover.** A worker whose lease expired loses it to another worker, and only the current holder's dispatch commits.
- The per-module files cover each rule in depth: revocation (S2-09, S2-08), ownership (S2-03), lease fencing (S2-10), and replay (S2-06).

**CI.** `.github/workflows/ci.yml` already runs these tests against a pinned PostgreSQL service with `AETHERX_TEST_DATABASE_URL` set, so they cannot skip there.

**Limit.** The tests prove the database layer. The end-to-end flow through API routes belongs to S5/S6.

## Migration 0016 — validated results (S4-06)

**Recorded at UTC:** 2026-12-06T07:30:24Z, under [SC-29](sprints.md#scope-changes-and-follow-up-work); uncommitted from `main` at `5f5b797`. Full S4 evidence: [ai-evidence.md](ai-evidence.md#s4-06-and-s4-07--result-validation-and-bad-outcomes).

- **Columns:** `0016_result_validation.sql` extends the existing `aetherx.results` table with the delivery binding:
  - provider, agreement hash, input hash, output-schema version, and offer version;
  - the delivery digest and a rejection reason;
  - object and 64 KiB size constraints.
- **Insert guard:** `aetherx.guard_result()` (trigger `results_guard`) checks every insert.
  - Rows are insert-once; updates and deletes are refused for every role.
  - The job must be `WORKING`.
  - The binding must match the job's stored agreement bytes, and an accepted result must name the agreement's product. Otherwise the insert fails with AXR02.
  - The database computes `result_hash` and `validated_at`.
- **State guard:** `aetherx.require_validated_result()` (trigger `jobs_require_validated_result`) refuses `DELIVERED` or `RESULT_VALIDATED` without a matching `ACCEPTED` result. This applies to every role.
- **Repository:** `packages/db/src/results.ts` `recordResult` locks the job (owner-checked) and records the outcome in one transaction.
  - Accepted: `WORKING → DELIVERED → RESULT_VALIDATED`.
  - Rejected: `RESULT_REJECTED`, then the S2-11 release.
  - A repeated identical delivery returns `existing`; a different one is refused.
- **Tests:** `packages/db/tests/results.test.ts`, 13 cases. Existing seeds now insert an accepted result through `seedAcceptedResult` before moving a job past `WORKING`. The migration-count tests expect 16 versions.
