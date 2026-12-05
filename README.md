# AetherX

Permission-bound agreements between independent agents, with planned Solana
Devnet test-token settlement. Humans define spending rules; models do not
authorize money or hold payment keys.

## Status

Local foundation only. The TypeScript workspace, strict commerce contracts,
canonical agreement hashing, Ed25519 identity signatures, and guarded domain
state transitions exist and have deterministic offline tests. The coordinator
also has offline signed-offer selection and immutable acceptance, with a runnable
terminal agreement demo. A separate local A2A demo now runs two independent
provider processes using the official JavaScript SDK, selects a signed offer,
and receives a signed synthetic bilingual result.

The API, dashboard, service-agent runtime, database, model adapter, and payment
worker production entry points remain disabled skeletons. The loopback demo runs
locally; a separate pinned HTTPS SDK adapter now has offline security tests but
has not contacted a live provider. Session authentication and injectable HTTP
login/session/logout handlers have offline and loopback integration tests, but
production startup and durable session storage are not wired.
Durable budget controls, RPC verification, transactions, and a user-facing
workflow do not exist yet. An isolated A2A
spike (`spikes/a2a`) separately checks SDK discovery and envelope byte integrity.

Start with [knowledgebase/init.md](knowledgebase/init.md), then read the
[backlog](knowledgebase/sprints.md) and [repository instructions](AGENTS.md).
Person 0 is Giorgi; Person 1 is Nini.

## Local setup

Prerequisites: Node.js **24.14.0** and pnpm **8.15.0**. Runtime versions are
strictly enforced. Install these versions using your preferred version manager;
do not silently substitute another runtime.

```sh
pnpm install --frozen-lockfile
pnpm check
```

`pnpm check` runs strict type checking, linting, tests, and compilation.
The tests require no supplied credentials, model access, wallets, or RPC. The
PostgreSQL schema and role tests (`packages/db`) are skipped unless
`AETHERX_TEST_DATABASE_URL` points to a throwaway local server; CI always runs
them against a pinned PostgreSQL service. See the
[local test-database command](knowledgebase/persistence-evidence.md#running-the-database-tests-locally). Local A2A tests bind ephemeral IPv4 loopback ports and generate temporary
service credentials and agent identity keys in memory.
Build output lives under each app/package's ignored `dist/` directory.

Individual checks:

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm audit
```

`pnpm test` builds workspace packages first so fixture imports cannot use missing
or stale output on a clean checkout.

`pnpm infra:check` (needs Docker) verifies the payment worker's Compose
isolation in `infra/compose.yaml`: internal networks, egress only through a proxy
allowlisted to the Devnet RPC, and the key mounted only in the worker. It uses
throwaway placeholder secrets and never contacts Devnet.

No `dev`, server, migration, wallet, payment, Compose, or deployment command
exists yet. Running a skeleton entry point does not start a service.

## Run the offline agreement demo

Build first, then run one scenario from the repository root:

```sh
pnpm build
node apps/api/demo-agreements.mjs success
node apps/api/demo-agreements.mjs changed-terms
node apps/api/demo-agreements.mjs no-offers
node apps/api/demo-agreements.mjs wrong-signature
```

The demo compares two signed in-process fixture offers, selects the cheapest
eligible provider, freezes accepted terms, and prints the agreement hash.
`changed-terms` visibly rejects a price change from `"2500000"` to `"4000000"`
while the fixture cap remains `"5000000"`. `wrong-signature` rejects provider A
and selects valid provider B; `no-offers` stops without acceptance.

These are synthetic policy/account fixtures, not user spending authorization.
Ephemeral agent identity keys stay in memory; no payment key is created or used.
There are no network requests, independent A2A processes, model calls, database
writes, work dispatch, or transactions. This demonstrates acceptance-layer term
binding, not the later signing boundary or a completed S0-03 payment demo.

## Run the local A2A fixture demo

```sh
pnpm build
node apps/api/local-a2a-demo.mjs success
node apps/api/local-a2a-demo.mjs changed-terms
node apps/api/local-a2a-demo.mjs no-offers
node apps/api/local-a2a-demo.mjs provider-unavailable
node apps/api/local-a2a-demo.mjs wrong-signature
node apps/api/local-a2a-demo.mjs wrong-offer-signature
```

The launcher starts two child processes on distinct `127.0.0.1` ports. Each
provider creates its own Ed25519 identity. The coordinator discovers and checks
their pinned A2A cards, sends signed requests, compares signed offers, and sends
acceptance only to the selected provider. `success` returns a signed synthetic
Georgian/English result bound to the accepted agreement. Output includes provider
PIDs/endpoints, base-unit prices, agreement hash, and `paymentExecuted: false`.

The transport uses `@a2a-js/sdk` **1.3.0**, A2A **1.0** JSON-RPC, and the required
`urn:aetherx:commerce:v1` extension. Separate temporary bearer credentials protect
each provider, including card discovery. The launcher supplies public identity
pins and credentials through IPC, never private keys or parent environment
secrets. Providers stop when the launcher finishes.

`changed-terms` rejects a newly signed acceptance for `"4000000"` instead of the
quoted `"2500000"`. This is a provider acceptance check, not a payment-signing
test. `provider-unavailable` stops provider A and selects B. `wrong-signature`
rejects an incoming corrupted buyer signature. `wrong-offer-signature` injects
corruption into the collected A offer before selection, which then selects B;
that scenario does not dispatch acceptance or delivery.

Only canonical literal IPv4 loopback endpoints are allowed. Redirects, alternate
card-controlled URLs, unsupported extensions, task references, and push
notifications are disabled. Requests/responses are bounded to 65,536 bytes;
client requests time out after two seconds. Providers support one fixture job
per process with temporary exact-retry/replay handling, lost on restart.

These fixtures do not authorize spending or paid work. No model, durable state,
result-quality evaluation, Solana RPC, wallet, payment, or production server
startup is enabled. Do not expose these providers publicly.

## Workspace

| Path | Current purpose |
| --- | --- |
| `apps/api/` | Disabled production HTTP API; offline selection/acceptance, local A2A demo, protected HTTPS adapter, and injected session authentication core. |
| `apps/service-agent/` | Disabled production entry point; IPC-only loopback fixture providers with distinct identities. |
| `apps/payment-worker/` | Payment-key loading (outside the repository, owner-only) and the only, narrow settlement signer; process startup still disabled, no broadcast. |
| `apps/web/` | Disabled dashboard boundary; React/Vite integration remains future work. |
| `packages/protocol/` | Strict Zod contracts, exported JSON Schemas, canonical bytes/hashes, identity signatures, strict raw JSON parsing, offline pinned provider registry. |
| `packages/domain/` | Pure, guarded financial lifecycle contract; not a persistent state store. |
| `packages/test-support/` | Public deterministic fixtures; addresses are not provisioned accounts. |
| `packages/config/` | Per-process startup configuration validation and secret-free readiness reports (`config:check`). |
| `packages/db/` | PostgreSQL migrations (schema, exact `u64` money, financial constraints, per-process roles) and the migration runner; no repositories use them yet. |
| `packages/solana/` | Offline Devnet network/account checks and narrow `transferChecked` + memo construction. |
| `packages/llm/` | Disabled future model boundary. |
| `.github/workflows/` | CI (`ci.yml`): `pnpm check`, including local loopback fixtures and the PostgreSQL tests against a pinned PostgreSQL service, without secrets. |
| `infra/` | `compose.yaml` payment-worker isolation slice (PostgreSQL, egress proxy, worker), the egress proxy, and `check-isolation.ts`. The full stack is S7-01. |
| `scripts/` | Documented ownership boundary. |
| `spikes/` | Isolated S0 feasibility spikes, not product code ([rules](spikes/README.md)). `spikes/a2a`: two provider processes and a buyer exchange signed envelopes over A2A JSON-RPC on loopback. |

## Configuration and safety

`.env.example` contains placeholders only. No credentials are needed for the
current checks. `packages/config` defines what each process (`api`,
`service-agent`, `payment-worker`) requires and what it must not receive: only
the payment worker may get `PAYMENT_KEY_FILE`, and the payment worker may not
get model or demo-login secrets. Missing values, unreplaced placeholders,
non-Devnet networks, and forbidden variables fail with variable names only;
values are never printed.

Keep one private, git-ignored env file per process (for example `.env.api`),
then check it:

```sh
pnpm build
node --env-file=.env.api packages/config/dist/cli.js api
```

`pnpm config:check <process>` runs the same check against the current shell
environment. It prints a readiness report with secrets shown as `[set]` and
exits `0` when ready, `1` when invalid, `2` for an unknown process.
Readiness covers configuration only; database, RPC, and model connectivity
checks are not implemented yet. The app entry points are still disabled
skeletons and do not call this validation yet.

Commerce version `1` uses extension `urn:aetherx:commerce:v1`. Monetary amounts
are positive canonical decimal base-unit strings bounded by SPL Token `u64`.
The initial contract allows decimals `0–9`; a later verified mint must pin one
exact value. Network/program literals are contract restrictions, not evidence
that any RPC or account has been verified.

Canonicalization follows RFC 8785 without Unicode normalization. Raw message
parsing rejects duplicate decoded JSON keys, nesting deeper than 32, and input
over 65,536 UTF-8 bytes. Identity signatures bind participants, job/offer
version, timestamps, nonce, and payload. An envelope may live at most 10
minutes (`expiresAt - issuedAt`). Payloads that do not name both parties
(request, delivery, receipt) are bound to an accepted agreement with
`assertEnvelopeMatchesAgreement`: right sender and recipient for the message
direction, same job and offer version (requests are bound by content), the
same request/offer terms, agreement hash, delivered product, and, for receipts,
the exact accepted payment terms. Receipt slots are bounded by u64.

Exported JSON Schemas describe wire shape. Custom runtime checks additionally
enforce u64/address bounds, participant binding, Unicode validity, and deadline
ordering. Consumers must still use the runtime validators.

Signature verification **does not** implement durable replay/idempotency,
authorization, immutable storage, result quality checks, or chain receipt
verification. Domain evidence flags are internal fixture contracts, never
user/model/provider-supplied authorization. Provider completion is not result
acceptance or payment finalization.

The offline provider registry accepts trusted application configuration only.
It pins public identity keys, canonical endpoints, capabilities, and asset/
destination terms. Its metadata checks are not an A2A card parser. The local
adapter separately validates SDK cards, rejects redirects, and restricts fetches
to pinned loopback URLs. Non-local discovery and DNS/network protection remain
outside the fixture adapter. `apps/api/src/provider-transport.ts` supplies a
separate protected HTTPS adapter with connection-time DNS checks, redirect
rejection, pinned cards, TLS verification enabled, and bounded I/O. Its non-local
tests inject DNS and request implementations; no live TLS/provider verification
or production startup has occurred. Infrastructure egress controls remain
future work. Matching registry terms does not authorize spending.

Mainnet and real funds are prohibited. SC-07 approves only Nini's A2A and
Devnet test-token spikes (keys in a git-ignored `.env`, never committed); live model calls,
publication, and deployment remain excluded. Unknown payments must never
trigger blind repayment.

## Verification and next work

The published session/transport commit `45f4a7d` and PR #9 main `bd455a5` are
synchronized in a verified local feature-branch merge snapshot. Frozen
installation and `pnpm check` passed with **457 tests**; the isolated A2A spike
passed **11/11** checks. Both source trees and Nini's task acceptance are
preserved. The local merge is being finalized; GitHub main has not been merged.
`apps/api/src/session-routes.ts` provides `POST /auth/login`,
`GET`/`HEAD /auth/session`, and `POST /auth/logout`, with bounded JSON requests,
body deadlines, strict paths/methods, no-store responses, and session/CSRF guards.
Tests run these handlers on ephemeral loopback HTTP servers with temporary stores.
Node HTTPS rejection tests additionally prove forbidden DNS answers are rejected
by the real request implementation before connecting. See
[HTTP integration evidence](knowledgebase/foundation-evidence.md#local-session-http-integration-and-node-https-rejection-sc-09).
Production startup, durable storage, login rate limiting, and real-provider/TLS
smoke verification remain deferred; S1-07/S2-02 stay IN_REVIEW.

The earlier uncommitted S2-02 session-core check passed with **421 tests**
(84 new session cases above the transport baseline). See
[session evidence](knowledgebase/foundation-evidence.md#offline-demo-session-core-s2-02).
`apps/api/src/sessions.ts` provides credential checks, hash-only session storage,
expiry/logout, secure HttpOnly cookies, and Origin/CSRF guards through injected
storage. Temporary storage exists only in tests. Production routes, durable
storage, login rate limits, and browser integration remain deferred; S2-02 is
IN_REVIEW, not complete. Existing S1-07/S0 changes are preserved.

The earlier uncommitted S1-07 transport check passed with **337 tests**
(91 new offline transport cases). See
[transport evidence](knowledgebase/foundation-evidence.md#pinned-https-provider-transport-s1-07).
S1-07 remains IN_REVIEW pending review/merge/acceptance; no live endpoint,
model, wallet, payment, commit, or push was performed.

Historical local `main` at PR #8 merge `730f624` passed `pnpm check` with 246 tests
on 2026-12-05. The backlog records ten technically complete tasks under the
user's SC-06 tracking exception, without an additional teammate approval:
S1-01–S1-02, S1-04–S1-06, and S1-08–S1-12. S1-03 startup wiring and S1-07
non-local transport protection were incomplete at that record. Nini's PR #9
records acceptance of S0-10 and S1-03, bringing progress to **12/96** tasks:
Giorgi **7/48**, Nini **5/48**. S0-05 and S0-06 then completed through PR #9,
bringing progress to **14/96** (Nini **7/48**); S0-08 completed through PR #10,
giving **15/96** (Nini **8/48**); S3-02 and S3-04 completed through PR #14, giving
**17/96** (Nini **10/48**). The protected transport and
session handlers remain IN_REVIEW. All eight sprint gates remain unchecked; technical completion
does not authorize live work or payments.

See [foundation evidence](knowledgebase/foundation-evidence.md) for actual
versions, check results, known limits, and the review handoff. All sprint gates
remain unaccepted. The original offline agreement batch passed 165 tests;
combined configuration/agreement checks passed 197 tests. Current local A2A
checks pass 246 tests, including 38 new transport/provider/integration cases. See the
[agreement evidence](knowledgebase/foundation-evidence.md#offline-agreement-selection-and-acceptance-s1-09s1-10).
See [local A2A evidence](knowledgebase/foundation-evidence.md#local-a2a-fixture-integration-s1-08)
for the SC-05 exception, actual compatibility checks, and limitations. S0 spike
evidence is in [spike-evidence.md](knowledgebase/spike-evidence.md). S0-10 and
S1-03 are accepted under SC-07; S1-03 startup wiring stays a recorded limitation.
The Devnet transfer spike (S0-08) is complete (PR #10).
`packages/solana` now has offline Devnet network/account checks and narrow
transfer construction (S3-02/S3-04, complete). `apps/payment-worker` now loads the
payment key and signs only that narrow transfer; its database role and Compose
network isolation are in place (S3-03 with S2-01, in review; no broadcast). See
[settlement evidence](knowledgebase/settlement-evidence.md) and
[persistence evidence](knowledgebase/persistence-evidence.md).
Exact tested versions are listed in [stack-pins.md](knowledgebase/stack-pins.md)
(S0-09; the model choice waits for S0-07). Next: the
remaining S0 feasibility/approval requirements before persistence, model work,
or settlement.
