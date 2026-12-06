# SC-35 — Bidirectional agent request and completion records

**Scope:** AX-CHAIN-01, approved on 2026-12-06. Local implementation only.
**Base:** clean local `main` at `e36c69c` (PR #23); changes remain uncommitted.
**Current branch:** `giorgi/agent-records`; no commit or push.
**Accountable owner:** Giorgi; Nini leads persistence, signer boundary and dashboard.

## SC-37 dashboard integration (2026-12-06)

The user approved displaying the automatic reply flow in the dashboard with
“yees”, under AX-CHAIN-03. Normal dashboard tasks now share the running preview's
database with `createAutomaticReplyFixture` instead of finishing in a separate
terminal-only database.

`runQueuedContentJob` reads the authenticated owner's existing raw brief/product,
verifies policy/state and declines changed-term replacements, then runs the
normal classification/quote/acceptance path without rewriting the immutable
request. Resume reconstructs the transport context from the accepted agreement
and rechecks the stored brief/product input hash. The resulting request,
provider task, validated result, completion record and signing authorization are
the existing database-backed workflow, not invented browser progress.

The fixture's identity-scoped record workers automatically drain both configured
providers' completions. Additional explicit user policies get their own
owner/policy-bound coordinator listener. The provider returns bounded synthetic
content tied to the submitted product/brief. Small fixture-only delays make
request, waiting and completion states observable without fabricating events.

The existing dashboard fixture supplies a separate **synthetic** settlement
after the workflow's own authorization. It never replaces an existing or unknown
attempt. Legacy changed-price/recipient, queue-only and payment-failure scenarios
retain their original fixture path and are excluded from automatic workers;
approval replacements still take their separate exact-terms fixture route.

The UI shows A's request, a waiting-for-B message, B's answer after completion,
the synthetic response signature and the original request-signature reference.
Accepted content is escaped text and remains visible independently of story
replay. Synthetic records do not get real Explorer links or QR codes. Jobs and
records survive browser reload in the same running preview database; Ctrl+C
still stops all workers/providers and drops the disposable fixture database.

Plain `pnpm dashboard:fixture` now explicitly sets `AETHERX_S5_FIXTURE=1` and
loads the existing private `.env.agent-reply` URL on the disposable local port
`55432`. It does not change or load the old `.env.dashboard`. Ordinary tests do
not load either private file; browser checks use the explicit throwaway database
URL and port `4106`, preserving a user's `4105` preview.

Initial verification passed type checking, scoped lint, builds and 1266 tests
with three live opt-ins skipped. The first browser run passed 19/20 checks; the
synthetic live-presentation QR test was corrected to wait for the now-asynchronous
receipt instead of reading an empty receipt array. Final verification passed
strict type checking, scoped lint, builds and **1266 tests** (three live opt-ins
skipped, 63 files passed and two skipped). The standalone browser rerun passed
all **20 Chromium checks** in 52.7 seconds on `4106`. A combined command reached
its harness time limit near the last browser check; its identified, current-session
test server on `4106` was stopped before the standalone rerun. The user's
`4105` preview was never stopped. New browser coverage checks B's automatic
answer/signature linkage, reload without another task and an explicitly
provider-b-only spending policy.

No funded key, live model/RPC/Devnet call, real payment, publication, deployment
or sprint gate acceptance occurred. The product API/provider/worker live startup
and full-stack deployment remain disabled/unverified; this is local fixture
integration, not live S5 acceptance.

## SC-36 automatic A → B → A runtime

### Launcher configuration fix (2026-12-06T10:34:59Z)

The user reported the missing fixture-settings error twice and asked for a fix.
The reply command previously set its opt-in but did not load a database URL.
Testing env loading also identified that the unrelated `.env.dashboard` points
to PostgreSQL port `5432`, while the existing disposable container is exposed on
`55432`. The dashboard file was preserved.

The reply command now explicitly loads optional `.env.agent-reply`, a dedicated
private fixture file created locally with the known disposable loopback URL.
The file is git-ignored and mode `0600`; no credentials or payment keys were
added. Explicit shell values still take precedence, and an absent file still
permits an explicit shell URL. Ordinary tests and real startup never load it.

`fixture-settings.ts` distinguishes missing opt-in, missing/invalid URL,
non-PostgreSQL protocol, non-loopback host and forbidden live configuration,
without exposing URL/password values. Six new validation/loader tests and the
three existing dashboard loader tests passed. Strict type checking and scoped
lint passed. The reply command was verified without an inline database setting:
two linked synthetic finalized records, one extraction, one generation, zero
runtime errors and no payment. No live model/RPC/Devnet operation occurred.

Earlier statements below about no private env loading describe the original
SC-36 launcher; this approved fixture-only follow-up supersedes them.

Approved by the user with “do it” on 2026-12-06, under AX-CHAIN-02. Local runtime
automation is now implemented; real Devnet execution and key provisioning remain
separately approved.

- `apps/agent-record-worker/src/runtime.ts` polls only its configured identity's
  queued/signed/unknown/confirmed records and automatically calls the existing
  narrow worker. Pagination preserves PostgreSQL timestamp precision and
  prevents old unknown records from hiding later requests.
- `apps/api/src/automatic-replies.ts` selects only already-accepted jobs belonging
  to its configured owner/policy/buyer, after A's request is verified finalized.
  It automatically resumes the existing A2A dispatch. B's existing provider
  channel queues completion after durable work; B's record loop automatically
  signs/sends the linked response. No manual per-job worker calls are needed.
- Coordinator attempts are counted durably in redacted job events, with three
  attempts per stage by default (configuration range 1–10). Unknown requests do
  not dispatch B. Exhausted jobs are excluded rather than starving newer jobs.
- A separate API-role `lockPool` holds a session advisory lock during a bounded
  dispatch; the workflow pool remains available even with one connection. No
  transaction is held during A2A/model/RPC I/O. Competing local listeners serialize
  the same job. Shutdown or lock-connection loss signals the workflow to stop
  before further validation/authorization; an already committed authorization
  cannot be recalled.
- `packages/db/src/polling.ts` provides explicit-start, non-overlapping,
  abortable loops. Stop waits for current bounded work and prevents another
  batch. Raw exception details are never passed to the error callback.

Run the complete **offline** automatic example against a disposable local server:

```sh
AETHERX_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/postgres pnpm agent:reply:fixture
```

The command explicitly opts into `apps/agent-record-worker/tests/automatic-demo.ts`.
It creates a fresh migrated database, ephemeral in-memory record/A2A identities,
two separate loopback provider servers and synthetic model/RPC replies. Starting
the three loops makes A's request automatically trigger B's work and completion
transaction. It prints both synthetic signatures and their link, then stops the
loops/providers and drops its database/roles. It sends no payment, contacts no
Devnet/model service, and loads no private env/key file. The command rejects
non-loopback database URLs and inherited live model/payment configuration.

The recorded command run completed with one extraction, one selected-provider
generation, two synthetic finalized records and zero runtime errors. Automatic
runtime tests cover linked replies without manual worker calls, restart,
unknown-request blocking, competing listeners, one-connection pool safety,
pagination and shutdown. The initial six targeted automatic/polling tests passed.
The full `pnpm check` attempt passed type checking but stopped at five unrelated
browser-global lint errors in the concurrently added, untracked
`submission/render-deck.mjs`. That file was not changed. Verification excluding
only that file from the lint invocation passed: strict type checking, scoped
ESLint, builds, **1258 tests** (three live opt-ins skipped) and **18 Chromium
checks**. The automatic offline command passed again with one extraction, one
provider generation, two linked synthetic finalized records, zero runtime errors
and `paymentSent: false`. The last global `pnpm check` attempt stopped at that
unrelated file; no lint configuration or submission file was changed.

This replaces the earlier missing **record scheduler** handoff below. It does
not implement arbitrary external transaction ingestion, the S5 raw-goal
`coordinate_job` consumer, public hosting or full Compose process packaging.
Only recognized, accepted, persisted requests can trigger an automatic reply.
Local fixtures exercise logical/database boundaries in one supervisor process;
deployed OS/network isolation and multi-host exactly-once model execution are
not claimed.

## Implemented behavior

1. The coordinator accepts the selected provider's immutable agreement and reserves the service budget.
2. Its optional record channel queues a request containing the job, coordinator/provider IDs, dedicated signer address, agreement hash and input hash.
3. A dedicated isolated record worker publishes a memo-only transaction. The coordinator waits for a verified finalized request before dispatching paid work.
4. The provider verifies the finalized request's job/provider/agreement binding through a narrow database function before starting.
5. After durable task completion, the provider queues a completion containing the result hash and original request signature. This happens before independent result validation; completion is not quality acceptance.
6. The provider's separate record identity signs the completion through the same isolated worker boundary, configured as a separate instance.
7. The coordinator independently validates the A2A delivery and waits for a finalized, matching completion. A database trigger refuses payment-intent creation without both finalized linked records and an accepted result for record-enabled jobs.
8. Existing payment authorization and settlement remain separate. The extension never transfers service tokens.

Full briefs, generated results, credentials and signed payloads never appear in memos or ordinary public progress events. The result hash uses SHA-256 of UTF-8 PostgreSQL `result::text` (JSONB), matching migration 0016; it is not SHA-256 of arbitrary `JSON.stringify` output.

## Files and boundaries

- `packages/protocol/src/agent-records.ts`: browser-safe strict bounded schemas and compact positional memo format; exported as `@aetherx/protocol/agent-records`.
- `packages/solana/src/agent-records.ts`: unsigned memo-only construction; independent verification of exact landed wire bytes, signature, signer, instruction contents, commitment and execution.
- `packages/db/migrations/0018_agent_records.sql`: public identity pins and separate fee allowances; public records and private signed attempts; immutable bindings/signatures/bytes; bounded send counters; scoped queue functions; atomic redacted SSE events; payment-completion guard.
- `packages/db/src/agent-records.ts`: owner-checked public projection and role-scoped queue helpers.
- `apps/agent-record-worker/src/index.ts`: dedicated pinned signer, Devnet genesis checks, capped fee quote, serialized sign/persist, bounded broadcast and reconciliation. No key loader, model client, inbound endpoint or enabled process startup.
- `apps/api/src/record-channel.ts`, `workflow.ts`: optional request/completion waits and restart after `RESULT_VALIDATED` without another extraction or provider generation.
- `apps/service-agent/src/tariff-provider.ts`: optional provider channel; finalized-request check and durable-completion queueing, including replay after restart.
- `apps/web/src/AgentRecords.tsx`, `TransactionLink.tsx`: current persisted agent records outside replay, exact status/signers, authenticated task deep links, validated Devnet Explorer links and locally generated PNG QR codes.
- `apps/api/tests/dashboard-fixture.ts`: explicitly synthetic record evidence only; no cryptographic transaction signing or RPC in the preview fixture.

## Safety and recovery

The new NOLOGIN group role `aetherx_record_worker` can read record metadata and update only record progress, signed attempts and its separate fee counters. It cannot access policies, payment attempts or payment-signing authorization. The API cannot read signed record bytes. Providers can call only the scoped request/completion functions, not read buyer or record tables.

The signer rejects reuse of the configured payment address, derives its own memo bytes, and verifies returned signatures/bytes before persistence. Each record has one persisted attempt. RPC work runs outside database transactions, with a configurable 1–30000 ms deadline (5000 ms default). A send counter and UNKNOWN state commit before I/O. At most three copies of the same persisted bytes are submitted; node retries are disabled. Persisted bytes and signer identity are rechecked on restart.

Unknown or expired records retain their fee reservation. There is deliberately no replacement-signature or automatic release path. Only independently verified finalized success/failure releases the reserved fee cap and accounts the actual network fee once. Confirmed records remain nonterminal. Service-budget reservations and payment recovery are unchanged.

SSE summaries commit atomically with record states and contain only kind, agent ID, status and public signature. Replay/QR generation never creates another task, consent, record or payment.

## Verification

Runtime: Node.js `24.14.0`, pnpm `8.15.0`, existing disposable loopback PostgreSQL `18.7` at port `55432`. Each database integration test creates a new migrated database and ephemeral login roles, then removes them. Cryptographic tests generate only ephemeral in-memory identities, never funded or persisted wallets.

- Frozen installation passed after recording the new workspace and exact QR dependencies.
- Initial full `pnpm check`: 1246 passed, three live opt-ins skipped, 60 test files passed and two skipped.
- Initial updated `pnpm test:e2e`: eighteen Chromium checks passed at port `4106`, preserving the user's `4105` preview.
- Final targeted record suite: ten tests passed, including coordinator/two-A2A-provider integration, sign-once concurrency, lost answer/restart, expiry, timeout, finalized failure fee accounting, role isolation, wrong network, extra instructions and signer mismatch.
- `pnpm audit`: no known vulnerabilities reported. This is not an independent security audit.
- Final full rerun: `pnpm check` passed strict type checks, lint, builds and **1249 tests**; three live opt-ins skipped, 60 test files passed and two skipped.
- Final browser rerun: `pnpm test:e2e` passed all **18 Chromium tests** at loopback port `4106`. Synthetic execution only.

The live-presentation browser test intercepts only fixture metadata to exercise Explorer/QR rendering. Its transactions remain synthetic, no Explorer link is opened, and it is not live Devnet evidence.

Both full commands used the existing disposable PostgreSQL administrator URL and explicitly unset live evaluation/settlement/workflow flags and model/payment env-file settings. `git diff --check` passed. The existing pg query-concurrency deprecation warnings remain; no check failed.

Early verification failures identified missing migration-test table expectations, a too-short parallel database test timeout, a noncanonical synthetic signature in the QR test, and recipient fields incorrectly included in a coordinator-only test policy. These were corrected without weakening financial or signature guards.

## Runtime handoff and remaining limits

No real record wallet/key was created, no private environment file was loaded, and no model/RPC/Devnet call, payment, push or deployment occurred. `agentRecordWorkerEnabled = false`; no full-stack record launcher exists. Existing live demo behavior is unchanged. S4/S5 gates and the original 55/96 task count remain unchanged; AX-CHAIN-01 stays unchecked until separately approved live verification and acceptance.

To enable this path live later, obtain separate approval to provision public coordinator/provider record pins, dedicated non-extractable keys and funded Devnet fee accounts. Configure one isolated worker instance per identity with its own record-role pool and bounded Devnet RPC adapter. Wire `createPostgresRecordChannel` into `WorkflowConfig.records`, and `createProviderRecordChannel` into `TariffProviderOptions.agentRecords`. Start each identity's `createAutomaticRecordRuntime` in its isolated process, and `createAutomaticReplyRuntime` in the coordinator with a separate API-role lock pool. Do not put key handles in either channel. These loops are now available under SC-36; live provisioning/startup remains unverified.

The missing S5 `coordinate_job` consumer, exact changed-term replacement execution and full Compose packaging remain separate work. The provider database role remains shared as in S2; the current tests verify role boundaries, not per-provider database tenants or deployed OS/network isolation. Verification reads one Devnet-checked RPC; independent multi-RPC confirmation is not implemented for records.

For the local preview, restart `pnpm dashboard:fixture` yourself if it was started before migration 0018. This creates a fresh disposable fixture database; ordinary existing data-bearing databases must be migrated with the unchanged migration history, never reset. Existing preview jobs may show no record data until restart.
