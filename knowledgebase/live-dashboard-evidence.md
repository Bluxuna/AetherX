# SC-38 — Local live dashboard runtime

## Scope and acceptance boundary

The user approved the codebase-review plan with “do which is needed to finnish it”.
SC-38 / AX-LIVE-01 covers local implementation, configuration, setup tooling and
offline tests. Baseline task/gate totals remain 55/96 and 3/8. The feature is
in review, not live accepted. No real model/RPC call, funded wallet, payer-key
copy, Devnet transaction, publication or deployment was performed by this work.

This runtime settles service payments only. SC-35–SC-37's optional hash-only
request/completion record path remains disabled; no record signer is provisioned.

## Implemented paths

- `pnpm dashboard:setup` explicitly loads `.env.dashboard-setup`, validates a
  disposable loopback administrator URL, creates a new `aetherx_live_*` database
  and API/provider/worker LOGIN members, migrates it and registers stable
  off-chain Ed25519 commerce identities. Private state lives outside the
  repository, directory mode `0700`, files `0600`. No spending policy is seeded.
- `pnpm dashboard:key:import ... --approve-key-copy` is an operator-invoked
  conversion utility implemented inside the payment-worker boundary. It accepts
  a private env-encoded existing payer (base58 or JSON), verifies the public
  address against the bootstrap, refuses repository output/overwrites and
  creates no wallet or network traffic. It has not read the user's real key.
- `pnpm dashboard:live` explicitly loads `.env.dashboard-live`, requires live
  opt-in, checks private state/model/worker profiles, then starts two independent
  provider children, the existing payment worker and the dashboard/API child.
  The default dashboard port is `4107`; providers use persisted `4111`/`4112`.
  Fixture preview `4105` and browser tests `4106` remain unchanged.
- Child environments are explicit allowlists with no inherited `NODE_OPTIONS`,
  fixture opt-ins or administrator credentials. Only the worker receives its
  key path. Model fields are taken from the private model file selectively.
- `apps/api/src/live-server.ts` hosts existing authenticated HTTP/SSE controls
  and built web assets on literal loopback, checks Host and refuses traversal,
  unknown asset extensions and secret files. It holds no signer/RPC capability.
- `apps/api/src/live-coordinator.ts` consumes durable `coordinate_job` work with
  a separate advisory-lock pool and a durable attempt cap. New work uses the
  original immutable goal; accepted work resumes its original agreement.
- `authorizeSigningAndQueue` commits the initial authorization and
  `settle_payment` work in one database transaction. An already-authorized
  replay does not create another settlement item.
- `runApprovedContentJob` checks the owner-bound durable human-approval record,
  restricts selection to the explicitly approved provider and compares exact
  price, recipient, asset, source, scope, input and deadlines before acceptance.
  Only the replacement job and deterministic offer identifier may differ.
  Changed terms return to explicit approval; no silent substitution occurs.
- Shutdown retains state and the database. Interrupted pre-acceptance extraction
  is not blindly repeated. Completed provider work replays its durable delivery;
  a provider restart does not repeat an uncertain `WORKING` generation.
  Unknown payments keep reservations and persisted signatures.

## Offline verification

Initial complete check:

```sh
AETHERX_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/postgres pnpm check
```

Passed strict type checking, full ESLint, build and **1293 tests**; three live
opt-ins skipped. This includes the merged S7-01 worker tests and the new runtime
tests. PostgreSQL was the documented disposable local server; test databases and
ephemeral test identities were created and cleaned up. No private live env file
was loaded during ordinary tests.

New evidence includes:

- Actual HTTP login, policy consent, queued browser goal, two loopback A2A
  providers, fake model responses, the real worker flow against a fake chain,
  independently verified receipt persistence and dashboard result/receipt view.
- Duplicate submission and concurrent authorization replay: one initial
  settlement item and one synthetic transfer.
- Queue-insert failure: signing authorization rolls back; the accepted result
  resumes without another extraction or provider generation.
- Rejected bilingual text and ambiguous goals: no payment intent or work.
- Exact human-approved replacement and owner isolation.
- Interrupted pre-acceptance extraction: a new user goal is required.
- Secret-file filtering, private file modes, child environment isolation,
  public bootstrap derivation without network access and missing-opt-in refusal.
- Persistent setup is exercised in a fresh test-owned database; rerunning
  retains the same identity/state and creates no spending policy.
- Existing-payer conversion is exercised only with ephemeral offline test keys.

Final verification (2026-12-06T12:38:26Z):

| Command | Observed result |
| --- | --- |
| `AETHERX_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/postgres pnpm check` | Strict type checking, full ESLint, build and **1294 tests passed**; three live opt-ins skipped, 67 test files passed and two skipped. |
| `AETHERX_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/postgres pnpm test:e2e` | **20 Chromium checks passed**, real loopback HTTP/PostgreSQL with synthetic execution, on `4106`; no user preview stopped. |
| `git diff --check` | Passed. |

The extra final test verifies base58 existing-key conversion and repository
output refusal using only an ephemeral offline key. Final counts supersede the
initial 1293-test count above. The browser checks preserve the fixture workflow;
they are not a live Devnet browser demonstration. The full suite emits existing
`pg` concurrent-query deprecation warnings; all checks still pass.

## Local configuration and remaining handoff

Follow [README live dashboard instructions](../README.md#run-the-local-live-dashboard).
The original SC-38 code implementation did not rewrite private user files.
SC-39 separately approved and completed local preparation, recorded below.

Before actual use, configure the two private setup/launcher files, run local
setup, separately approve conversion of the existing payer key and set the
generated worker file's absolute `PAYMENT_KEY_FILE`. Do not replace its generated
worker-role URL with a PostgreSQL administrator URL. Login credential is private
state `login.txt`; never publish it.

Starting live mode may settle previously authorized jobs; approval must cover
that restart as well as newly submitted goals. Create a user policy explicitly.
Do not delete state or create a new database to hide an uncertain payment.

Remaining: independently approved live browser run, human usability/quality
review, acceptance and publication. This is a local demo runtime, not hardened
public deployment, trustless custody, arbitrary agent interoperability or
semantic quality assurance.

## SC-39 private preparation (2026-12-06T12:44:56Z)

The user explicitly approved local configuration, dedicated database setup,
existing-key conversion and validation with “do it”. No live startup or
model/RPC/transaction was approved or performed.

- Created new `.env.dashboard-setup` and `.env.dashboard-live`, git-ignored and
  mode `0600`. Existing `.env.api`, fixture env files and `spikes/.env` were
  preserved. The model-file reference is `.env.api`.
- `pnpm dashboard:setup` succeeded against the existing disposable loopback
  PostgreSQL on `55432`. New persistent state lives at
  `/home/blux/.local/state/aetherx-dashboard-live`; directory `0700`, files `0600`.
- `pnpm dashboard:key:import ... --approve-key-copy` succeeded. The copied
  existing payer matches public bootstrap address
  `DXgfjELRBr6x9oEY1JrpVimudaKfcRgEndjPetWysRkT`. The new JSON file is outside
  the repository, owner-only; the original key was not changed. No new wallet,
  airdrop, token or record identity was provisioned.
- Updated only the generated worker env's `PAYMENT_KEY_FILE` placeholder. Its
  generated worker-role database URL remains unchanged.
- Setup, launcher and payment-worker `config:check` reports are ready.
  API/provider profiles also validate using the selectively loaded model fields.
  These are configuration checks, not proof of external service availability.
- Read-only local connections as API/provider/worker succeeded. All three roles
  are non-superuser and cannot create roles or databases. Two enabled providers
  exist; policy, job and payment-intent counts are all zero.
- Ports `4107`, `4111` and `4112` were free at verification. No preview stopped.
- No application code changed during this preparation; the earlier full test
  and browser results remain the code evidence. No new live acceptance claimed.

The workspace is now locally configured for `pnpm dashboard:live` when the
operator separately approves live startup. Login credential is private
`/home/blux/.local/state/aetherx-dashboard-live/login.txt`; it was not printed.
Create spending policy and task consent through the UI, never automatically.

## Provider startup blocker (2026-12-06T12:50:43Z)

The user reported that `pnpm dashboard:live` builds successfully but stops after
the generic private-values-withheld error. Read-only resolution checks and an
isolated offline subprocess reproduce the actual first-provider failure:

```text
Error: Cannot find module 'pg'
Require stack:
- /home/blux/Desktop/aetherx/apps/service-agent/package.json
```

`scripts/dashboard-provider.mjs:13` resolves `pg` from the service-agent manifest,
which does not declare that runtime dependency. pnpm's strict layout correctly
refuses the lookup. The database package does declare `pg`, and resolution from
`packages/db/package.json` succeeds. API resolution also succeeds.

Changing only that resolution anchor **in memory**, not in repository files,
lets the offline provider subprocess report ready and exit cleanly. The
diagnostic uses ephemeral off-chain identities, fake model configuration, an
unreachable fake database URL and disabled external fetch; no task is submitted.
No real key, live model, RPC, payment worker or user's live database is used.
Ports `4107`/`4111`/`4112` are currently free, so this is not a port conflict.

The smallest proposed fix is to anchor the provider script's `createRequire`
at `../packages/db/package.json`, matching the existing setup script. Add an
offline actual-provider-subprocess regression test; the prior checks validated
modules/configuration but did not exercise this script's runtime dependency
resolution. Application-code changes await approval. AX-LIVE-01 is blocked;
prior local preparation and offline results remain valid, not live acceptance.

### Provider resolution fix (2026-12-06T12:52:39Z)

The user approved “do it without regresion tests”. Changed only the provider
script's `createRequire` anchor to `../packages/db/package.json`; no dependency,
lockfile, private config, database or key changed. Node syntax checking, scoped
ESLint and importing `pg` through the corrected anchor passed. No regression
test was added or run, as requested. The previous in-memory offline startup
diagnosis remains supporting evidence; no actual live stack was restarted.

B-11 is resolved at the code level. AX-LIVE-01 returns to in review; full live
startup, model/RPC/Devnet verification and acceptance remain separate.
