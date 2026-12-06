# AetherX

Permission-bound agreements between independent agents, with planned Solana
Devnet test-token settlement. Humans define spending rules; models do not
authorize money or hold payment keys.

## Run the S5 offline dashboard

The React/Vite dashboard and authenticated PostgreSQL HTTP/SSE integration now
exist. This launcher uses a **fresh throwaway database and synthetic provider,
model and chain evidence**. It makes no model/RPC calls, loads no payment keys
and sends no transactions. Never expose it publicly.

Use Node.js `24.14.0`, pnpm `8.15.0`, and an administrator URL for a disposable
local PostgreSQL server only. Never point the fixture at a server holding real
data. Do not pass model or payment environment settings.

Create a private, git-ignored `.env.dashboard` in the repository root containing
only these fixture settings (already created on the current local workspace):

```dotenv
AETHERX_S5_FIXTURE=1
AETHERX_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/postgres
```

Restrict that file to your user. The command explicitly loads it through Node;
it never loads `.env.api`, `.env.service-agent` or payment configuration.

```sh
chmod 600 .env.dashboard
pnpm install --frozen-lockfile
pnpm dashboard:fixture
```

PostgreSQL must already be running. The launcher does not start the database.
Explicit variables inherited from the shell take precedence over the env file.

The example URL assumes a disposable, loopback-only PostgreSQL server with test
authentication. See [the test database instructions](knowledgebase/persistence-evidence.md#running-the-database-tests-locally)
for a password-authenticated local container.

Open `http://127.0.0.1:4105/`. The fixture-only access credential is
`offline-dashboard-credential`; it is not a deployment credential. Select
`fixture-policy` or create a policy, then enter a goal and explicitly authorize
it. Ctrl+C stops the launcher and drops its test database and temporary roles.

The dashboard now opens as a guided visual story:

1. Click **Happy path** or describe your product.
2. Inspect the selected spending limit and check explicit task consent.
3. Click **Start my task**.
4. Watch the assistant/specialist cards and six short recorded steps.
5. Use **Pause story**, **Replay story**, or **Show latest** to control the view.
6. Inspect the result and payment; use **Technical details** only when needed.

In offline mode the demo spending preset is selected for convenience, but task
consent is never automatic. Animations replay recorded facts; they do not
contact agents, call a model, authorize another job or send another payment.
Changed terms open a review dialog with explicit **Approve changes** and
**Decline changes** actions. Closing the dialog does neither.

Fixture scenarios use a marker in the brief:

| Marker | Observable behavior |
| --- | --- |
| Ordinary product brief | Two synthetic offers, immutable acceptance, escaped bilingual result and simulated finalized receipt. |
| `changed-price` | A price change from `"2500000"` to `"4000000"` base units requires explicit approval; approval creates a distinct job. |
| `changed-recipient` | A recipient outside the registry pin cannot be approved. |
| `unknown-payment` | Unknown payment, reservation held, no blind retry. |
| `expired-payment` | Injected conclusive expiry permits an explicit fresh attempt authorization; the dashboard never signs automatically. |
| `confirmed-payment` | Confirmed receipt, not finalized, reservation held. |
| `failed-payment` | Conclusively failed payment, no verified-success receipt. |
| `queue-only` | Persisted queued job without execution; useful for cancellation and SSE replay. |

These markers are **test-fixture behavior, not model interpretation**. Synthetic
receipts suppress Explorer links and are explicitly labeled. The dashboard's
live-mode branch links only backend-verified receipt signatures to Devnet
Explorer; no live S5 verification is claimed.

Browser verification:

```sh
pnpm exec playwright install chromium
AETHERX_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/postgres pnpm test:e2e
```

The sixteen browser checks use real HTTP, sessions and PostgreSQL with synthetic
execution. Tests use port `4106`, leaving a running preview at `4105` intact.
CI installs pinned Chromium and runs them. GitHub CI has not run for
the uncommitted S5 changes.

S5 is **in review, not complete**: S4 live runtime integration, actual teammate
usability feedback, review/merge and S5-GATE acceptance remain. See
[dashboard evidence and the runtime handoff](knowledgebase/dashboard-evidence.md).

## Azure DeepSeek client configuration (offline implementation)

`packages/llm` now exports `createAzureModelClient`. No app starts it automatically,
and app integration remains pending. One approved S0-07 smoke request verified
the supplied `DeepSeek-V4-Pro` deployment path, Bearer authentication,
JSON-object mode and `max_tokens: 300`. Human bilingual quality, the underlying
model snapshot and broader request settings remain unverified.

Create private `.env.api` and `.env.service-agent` files in the repository root.
Both names are git-ignored. Put these model settings in each process that will
call the model, together with its other required settings from `.env.example`:

```dotenv
OPENAI_API_KEY=REPLACE_WITH_YOUR_AZURE_DEPLOYMENT_KEY
OPENAI_MODEL=DeepSeek-V4-Pro
OPENAI_CHAT_COMPLETIONS_URL=https://supernovadevs.services.ai.azure.com/openai/v1/chat/completions
LLM_TIMEOUT_MS=30000
LLM_MAX_OUTPUT_TOKENS=1500
```

The `OPENAI_*` names describe the wire API, not an OpenAI-hosted model. Use the
Azure deployment's key, not a key issued by the DeepSeek website. Never put the
key in `.env.example`, the browser, the payment worker, chat, or version control.
Restrict each private file with `chmod 600 .env.api .env.service-agent`.
The client never reads `.env` files implicitly; pass a validated process config
to `createAzureModelClient(config)`. Node can load a selected file with
`--env-file=.env.api`. Existing app entry points remain disabled.

After building, check configuration without contacting Azure:

```sh
node --env-file=.env.api packages/config/dist/cli.js api
node --env-file=.env.service-agent packages/config/dist/cli.js service-agent
```

Call `client.generate({ instructions, input, promptVersion, schemaVersion,
validator })` from server-side code only. `validator` must implement `safeParse`
(for example a strict Zod schema). Output remains untrusted; this client cannot
grant policy, sign payments, or mark a job settled. Calls have bounded input,
output tokens, response bytes, and an overall deadline. Errors omit provider
bodies and credentials; no retries occur automatically. Usage is `null` when
Azure omits token counts. Request extraction and provider execution wiring
remain later S4 tasks.

### Opt-in model smoke test (S0-07)

`packages/llm/smoke.mjs` sends exactly one request to the supplied Azure endpoint
and `DeepSeek-V4-Pro` deployment. It overrides the output limit to 300 tokens
and the deadline to 30 seconds, uses a fixed synthetic mug brief, and validates
against the existing strict product-content schema. It never retries or prints
the key, raw output, or provider error body. The report includes token usage and
structural/script checks only, not a claim of translation quality.

Every live run needs explicit approval because Azure may charge the account.
Do not run it until any exposed credential is rotated and `.env.example`
contains placeholders only. With approval and a built workspace, the command is:

```sh
node --env-file=.env.api packages/llm/smoke.mjs
```

This command does not need a database, providers, or payment keys. Routine tests
use injected transports and never run the live command.

### Request extraction and selected-provider execution (SC-16)

The server-side integration is now connected, but production startup, durable
permissions and paid execution remain disabled:

- `apps/api/src/model-requests.ts` exports `extractServiceRequest` and
  `collectLocalModelOffers`. One model call classifies the goal as supported,
  needing one clarification, or unsupported. The coordinator preserves the
  original brief and caller-supplied job/buyer/product/deadline fields, then
  hashes the content input. The model cannot set payment or permission fields.
- Supported requests use the existing pinned loopback quote path with the
  caller's explicit fixture policy. Quotes and cheapest-offer selection are
  deterministic and do not invoke provider models. Clarification/unsupported
  outcomes stop before provider contact; no negotiation loop exists.
- `apps/service-agent/src/model-content.ts` exports
  `createProviderContentGenerator(providerId, model)`. Inject it through
  `startLocalFixture(bootstrap, { contentGenerator, requestTimeoutMs: 35000 })`
  only for separately approved local model integration. Default fixtures
  remain synthetic and do not load model credentials.
- The selected provider generates only after authenticated ACCEPT validation
  and exact configured-offer matching. The model receives only product ID and
  brief, not buyer policy, accepted prices, destinations or agreement metadata.
  Result schema, product ID, input hash and deadlines are checked; signed
  deliveries retain deterministic agreement/input/provider bindings.
- For model-capable loopback delivery, call
  `deliverLocalFixture(client, acceptance, registry, buyerPrivateKey, 35000)`.
  The original default stays at 2000 ms. Transport/server limits are trusted
  caller settings, not values from model output or provider cards.
- Concurrent exact retries share generation; success and failure remain cached
  in this process, with no automatic model retry. This memory-only behavior is
  **not restart-safe provider task persistence**. A signed delivery is neither
  quality approval nor permission to pay.

The normal local integration test uses one extraction call and one selected
provider call, both through fake model transports. No new live Azure calls
were made for SC-16. Existing independent-process fixture demos remain passing;
the new injected-model tests use two loopback provider servers in one test
process. Financial reservation, ownership, replay persistence, recovery and
production integration still require their S2/S3/S4 tasks and approvals.

## Status

Local implementation with an offline dashboard. The TypeScript workspace, strict commerce contracts,
canonical agreement hashing, Ed25519 identity signatures, and guarded domain
state transitions exist and have deterministic offline tests. The coordinator
also has offline signed-offer selection and immutable acceptance, with a runnable
terminal agreement demo. A separate local A2A demo now runs two independent
provider processes using the official JavaScript SDK, selects a signed offer,
and receives a signed synthetic bilingual result.

The production API, service-agent and payment-worker entry points remain
disabled. Durable sessions, policies, jobs, budgets, settlement/recovery and
verified receipt persistence exist, as recorded in the S2/S3 evidence. S5 adds
an embeddable authenticated dashboard API and a React/Vite UI with a local
fixture launcher. Actual S4 integration and live S5 acceptance remain pending.
The pinned HTTPS provider adapter has offline security tests but has not
contacted a live provider. The isolated A2A spike (`spikes/a2a`) separately
checks SDK discovery and envelope byte integrity.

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

`pnpm dashboard:fixture` starts only the opt-in local S5 fixture described above.
The web package also has Vite `dev`/`preview` commands, but these do not supply
an authenticated backend on their own. No production/full-stack launcher is
enabled; running a skeleton entry point does not start a live service.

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
| `apps/api/` | Disabled production startup; selection/A2A/model cores, protected transport, sessions and embeddable authenticated PostgreSQL dashboard API/SSE. |
| `apps/service-agent/` | Disabled production entry point; IPC-only loopback fixture providers with distinct identities. |
| `apps/payment-worker/` | Payment-key loading (outside the repository, owner-only), the only, narrow settlement signer, sign-once-and-persist under a fenced lease, bounded broadcast of persisted bytes, status reconciliation, and conclusive-expiry checks (no automatic re-signing); process startup still disabled. |
| `apps/web/` | S5 React/Vite dashboard, exact policy controls, durable timeline, approvals, result/receipt/payment/budget views, browser tests and opt-in loopback fixture launcher. |
| `packages/protocol/` | Strict contracts, canonical bytes/hashes, identity signatures, pinned registry, and browser-safe `./dashboard` HTTP schemas. |
| `packages/domain/` | Pure, guarded financial lifecycle contract; not a persistent state store. |
| `packages/test-support/` | Public deterministic fixtures; addresses are not provisioned accounts. |
| `packages/config/` | Per-process startup configuration validation and secret-free readiness reports (`config:check`). |
| `packages/db/` | PostgreSQL migrations (schema, exact `u64` money, financial constraints, per-process roles, fenced settlement lease, attempt-authorization guards, signing authorization serialized with revocation), the migration runner, and settlement persistence for the payment worker. |
| `packages/solana/` | Offline Devnet network/account checks and narrow `transferChecked` + memo construction. |
| `packages/llm/` | Bounded Azure adapter with offline tests and one historical approved smoke; no automatic live calls. |
| `.github/workflows/` | CI (`ci.yml`): `pnpm check` and S5 Playwright tests with loopback fixtures and pinned PostgreSQL/Chromium, without live credentials. |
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

Latest guided-dashboard verification (2026-12-06T08:21:24Z, SC-31): 1171 tests
passed, one Devnet opt-in skipped, and sixteen Playwright checks passed.
Recorded-only replay, native approval/decline, result/receipt safeguards,
reconnect and reduced motion are covered. Financial backend rules remain
unchanged; live S4 integration and human usability acceptance remain open.

Current S5 local check (2026-12-06T07:46:57Z): 1150 tests passed, one Devnet opt-in
test skipped, and eleven Playwright checks passed. Frozen installation, strict
types, lint, TypeScript/Vite builds and audit passed. No live model/RPC/payment
operation occurred. S5 tasks/gate remain unchecked pending the recorded live
integration and review boundaries. The earlier verification snapshots below
are historical and do not override [dashboard evidence](knowledgebase/dashboard-evidence.md).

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
S1-07 was then merged through PR #11 and is complete under SC-28 (26-mutation
check, three new regression cases; see the
[completion record](knowledgebase/foundation-evidence.md#s1-07-completion-sc-28)).
No live provider endpoint or TLS handshake has been contacted.

Historical local `main` at PR #8 merge `730f624` passed `pnpm check` with 246 tests
on 2026-12-05. The backlog records ten technically complete tasks under the
user's SC-06 tracking exception, without an additional teammate approval:
S1-01–S1-02, S1-04–S1-06, and S1-08–S1-12. S1-03 startup wiring and S1-07
non-local transport protection were incomplete at that record. Nini's PR #9
records acceptance of S0-10 and S1-03, bringing progress to **12/96** tasks:
Giorgi **7/48**, Nini **5/48**. S0-05 and S0-06 then completed through PR #9,
bringing progress to **14/96** (Nini **7/48**); S0-08 completed through PR #10,
giving **15/96** (Nini **8/48**); S3-02 and S3-04 completed through PR #14, giving
**17/96** (Nini **10/48**); S2-01 and S3-03 completed through PR #15, giving
**19/96** (Nini **12/48**); S3-05–S3-08 completed through PR #17, giving
**23/96** (Nini **16/48**); S2-09 and the remaining S2 tasks completed through
PRs #18 and #19, giving **34/96**; S3-01 and S3-09–S3-12 completed through
PR #20, giving **39/96**; S1-07 and S0-04 completed under SC-28, giving
**41/96** (Giorgi **19/48**, Nini **22/48**). S2-GATE and S3-GATE are accepted
at the user's decision (SC-27) and S1-GATE under SC-28, so S1, S2, and S3 are
done; the other five gates remain open. The protected transport (S1-07) and
session handlers (S2-02) are complete. Technical completion and gate acceptance
do not authorize further live work or payments.

See [foundation evidence](knowledgebase/foundation-evidence.md) for actual
versions, check results, known limits, and the review handoff. Only S1-GATE (SC-28),
S2-GATE, and S3-GATE (SC-27) are accepted. The original offline agreement batch passed 165 tests;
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
network isolation are in place (S3-03 with S2-01, complete). It now persists
each signed attempt under a fenced lease before anything could be broadcast
(S3-05) and broadcasts only those persisted bytes within lifetime and retry
limits (S3-06), and reconciles outcomes from Devnet-verified signature
statuses, never treating a missing status as non-payment (S3-07). It never
rebuilds an attempt by itself: one ends only on conclusive evidence, and a new
one needs fresh authorization that only the API can record (S3-08); all
complete, tested with fake RPCs, nothing sent. The signing authorization itself
is serialized with policy revocation on the policy row lock (S2-09, complete).
Every job state change now writes its timeline event in the same transaction,
and durable work items use fenced leases with no transaction open during
external calls (S2-10, complete). A reservation is released only before the
signing authorization or after conclusive non-execution, never while a payment
may still execute (S2-11, complete). Durable demo sessions, owner checks on
every API operation, policies with database-owned revisions, immutable
agreements, message replay checks, stable provider tasks, and atomic budget
reservation are complete too (S2-02–S2-08), with combined durability tests
(S2-12); all S2 tasks merged through PR #19. All S3 tasks are complete too
(uncommitted at this record): receipts verified from the landed transaction
itself (S3-09), a reservation spent exactly once at a finalized receipt with
network fees on the separate SOL allowance (S3-10), a crash and concurrency
test matrix (S3-11), a reproducible Devnet bootstrap check (`pnpm devnet:check`,
S3-01), and one real Devnet settlement of a persisted fixture job through the
worker steps, verified independently (S3-12,
[Explorer](https://explorer.solana.com/tx/48byPJWWCThcbU7MgD7P91kP37Ycxs7FyXzv1ST6RSK6ucsbLzMCNMpuUrWVK6kuF3XT8F4cK33J2VEHU2EffPpN?cluster=devnet)). See
[settlement evidence](knowledgebase/settlement-evidence.md) and
[persistence evidence](knowledgebase/persistence-evidence.md).
Exact tested versions are listed in [stack-pins.md](knowledgebase/stack-pins.md)
(S0-09; the model choice waits for S0-07). Next: the
remaining S0 feasibility/approval requirements before persistence, model work,
or settlement.
