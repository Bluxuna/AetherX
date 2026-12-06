# S5 — Dashboard, approvals, and receipts

**Recorded at UTC:** 2026-12-06T07:46:57Z.  
**Branch:** `s5/dashboard-workflow`, based on `5f5b797798e1a83a101f1b851448724cb749628e`.  
**Implementation:** OpenCode under SC-32 (originally branch-local SC-29); task ownership remains Giorgi/Nini as allocated.

**Status:** Committed in `3ed3ccf`; local implementation in review. S5 is not accepted or complete.

## Remote-main synchronization (2026-12-06T09:06:50Z)

At the user's request, `origin/main` at `c746a38` was fetched and merged into
`s5/dashboard-workflow` from `3ed3ccf`. Both implementations and their evidence
remain present. This is a local feature-branch merge, not a push or a merge into
GitHub's `main`.

- Main retains canonical SC-29–SC-31 for S4, submission preparation and standards.
  Dashboard approvals are SC-32–SC-34; older dashboard references to SC-29,
  SC-30 and SC-31 identify their original branch-local IDs respectively.
- Main's `0016_result_validation.sql` remains unchanged. Dashboard approvals
  move unchanged to `0017_dashboard_approvals.sql`, preserving ordered migrations.
  A previous S5-only disposable database with dashboard migration 0016 must not
  be reused with this tree. Restart the fixture to create a fresh disposable
  database; do not edit migration history or reset an existing data-bearing database.
- The dashboard reads S4's content-only result rows, independently checks their
  persisted provider/agreement/input/schema/version binding and PostgreSQL
  SHA-256, and hides rejected or corrupted content.
- Synthetic dashboard execution now uses `recordResult`, including the existing
  result validation triggers and atomic state transitions. No trigger is disabled
  during normal fixture execution. A corruption regression disables the result
  trigger only inside the existing test-only transactional helper.
- The jury README and S5 launcher instructions coexist. Accepted totals remain
  55/96, Giorgi 30/48, Nini 25/48; three gates accepted. S4 is 12/12 with its gate
  open; S5 remains in review, 0/12 accepted. The merge does not connect the live
  S4 runtime to the dashboard or supply human usability feedback.

Verification actually run on the combined tree:

| Command / check | Result |
| --- | --- |
| `pnpm install --frozen-lockfile` | Passed after merging both recorded dependency graphs; no direct dependency version changed. |
| `AETHERX_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/postgres pnpm check` | Typecheck, lint, build and 1232 tests passed; three live opt-ins skipped, 57 test files passed and two skipped. |
| `AETHERX_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/postgres pnpm test:e2e` | Sixteen Chromium tests passed using port 4106, preserving the user's 4105 preview. |
| `git diff --check` | Passed. |

Both test commands explicitly unset live evaluation/settlement/workflow opt-ins
and model/payment env-file settings. Only the existing disposable loopback
PostgreSQL server and fresh isolated test databases were used. No live model,
RPC, Devnet transaction, wallet, payment key, push or deployment occurred.
The original offline lockfile-only attempt failed on missing MCP metadata;
frozen installation of the resolved recorded graph then passed.

## Guided-story follow-up (SC-31)

**Verified at UTC:** 2026-12-06T08:21:24Z.

The user approved a visual story understandable to a newcomer. The main screen
now shows the user, personal assistant, two specialist agents, short step
captions, side-by-side quoted prices, the selected specialist, bilingual result,
payment state and compact available/on-hold/used budget counters.

- Six steps: request, looking for offers, comparing offers, selecting a specialist, checking content and payment.
- SVG message animation illustrates recorded phases, not a fabricated conversation or live socket activity.
- Completed activity plays back at readable intervals with Pause, Play, Replay and Show latest controls. A queued request cannot unlock offers, content or payment that were never recorded.
- Current payment/approval status remains visible independently of the replay position. A finalized status without a matching finalized receipt never displays completion.
- A native, keyboard-accessible change-review dialog shows every changed term and offers explicit approval/decline. Closing or pressing Escape neither approves nor declines. Unchanged full terms remain inspectable.
- Technical IDs, hashes, addresses, raw events and advanced policy fields are collapsed by default. Generated content remains escaped text.
- The synthetic spending preset is selected only in offline fixture mode; explicit per-task consent is still required. No live authorization or policy is created automatically.
- Reduced-motion preferences disable automatic initial replay and animated messages.
- Tests use loopback port `4106` and disabled Vite WebSockets so the user's running preview at `4105` stays untouched.

Files: `apps/web/src/story.ts`, `GuidedStory.tsx`, `App.tsx`, `styles.css`,
`apps/web/tests/story.test.ts`, the browser tests, and their fixture-port
configuration. No API permissions, protocol wire format, database migration,
provider execution, agreement verification or settlement rule changed.

Verification actually run:

| Command / check | Result |
| --- | --- |
| `pnpm exec vitest run apps/web/tests/story.test.ts apps/web/tests/client.test.ts apps/web/tests/fixture-env.test.ts` | 24 passed, including 18 new recorded-fact/receipt/result story tests. |
| `AETHERX_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/postgres pnpm check` | Strict types, lint, build and 1171 tests passed; one opt-in Devnet test skipped, 52 files. |
| `AETHERX_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/postgres AETHERX_CAPTURE_GUIDE=1 pnpm test:e2e` | Sixteen Chromium tests passed, including replay without another mutation, disabled unrecorded steps, dismissing approval without consent, reduced motion, keyboard and narrow-screen layout. |
| Inline review and local screenshot inspection | Reviewed receipt/result guards, unchanged action payloads, reduced-motion behavior and the synthetic screenshot. No screenshot or evidence was uploaded. |
| `git diff --check` | Passed before this documentation update. |

The screenshot is a local synthetic fixture artifact, not customer/live-service
evidence. Test databases were isolated from the user's running preview.
Backend signing, reservation release and fresh-attempt authorization remain
unchanged. S5 tasks/gates stay unchecked; S4 live integration and actual
teammate usability acceptance remain separate.

## Local environment follow-up (SC-30)

At the user's request, `.env.dashboard` now contains the explicit fixture
opt-in and the disposable loopback PostgreSQL URL. The file is git-ignored
and owner-only (`0600`). `pnpm dashboard:fixture` explicitly loads it with
`node --env-file=.env.dashboard --import tsx`; no model/payment env file is
loaded. Other scripts keep their existing explicit environment requirements.
PostgreSQL must already be running; the command does not start a database.

Verification at 2026-12-06T07:57:16Z: the actual file loaded both variables
correctly, three isolated environment-launcher tests passed, and type checking,
lint and diff whitespace checks passed. The tests use temporary synthetic env
files, not the private workspace file, and start no server or database. The
earlier full-suite and browser counts below remain dated evidence; no fresh
full suite, browser run, live call or payment is claimed for this follow-up.

## What exists

| Task | Implementation and local evidence | Remaining acceptance |
| --- | --- | --- |
| S5-01 | React/Vite dashboard; durable session login, restoration, protected views, logout, loading/error states, and test-fund labels. Browser login/reload/logout and keyboard checks pass. | Integration with the approved S4 runtime and review/merge. |
| S5-02 | Explicit goal/policy forms; backend owner/CSRF checks; policy creation/editing/revocation and durable job creation. Browser/backend money validation uses canonical base-unit strings; policy validation parity tests pass. | Live coordinator consumption of the queued request. |
| S5-03 | Persisted offers, identity fingerprints, current-policy eligibility, immutable accepted version/hash, and persisted selection reasons. | Actual S4 independent-provider quotes in the dashboard. |
| S5-04 | Authenticated SSE reads committed PostgreSQL events, supports Last-Event-ID/query cursors, replay and pagination, bounds active streams, and closes on logout/expiry. Real HTTP tests and a browser offline/reconnect test pass. | Runtime integration/review, not another SSE implementation. |
| S5-05 | Sequence-ordered, deduplicated persisted timeline, including request, offer, acceptance, delivery, validation, signing, payment, cancellation and rejection states. | Live S4 events; the UI never fabricates provider progress. |
| S5-06 | Exact proposed terms, approve/decline, owner/revision/hash checks, and one append-only human authorization per source job. Approval cancels safely and creates a distinct replacement job; the old agreement is unchanged. Concurrency, replay, rollback, revocation, cap and pinned-recipient tests pass. | S4 must requote/execute the replacement under the exact authorized terms. |
| S5-07 | Only accepted, hash-checked, schema- and agreement-bound delivery content is shown. Generated text is escaped; browser injection fixture creates no HTML elements. Quality limits remain explicit. | Real human-evaluated bilingual output from S4. |
| S5-08 | Owner-checked persisted verified receipts, accepted terms/hash, signature, network, mint, amount, destination, commitment, slot and fee. Explorer URLs are generated from validated signatures, only in live mode. | Live-mode receipt/Explorer presentation with the approved full workflow. |
| S5-09 | Pending/unknown/confirmed/finalized/failed are distinct. Unknown reservations stay held; no blind retry exists. Fresh authorization is backend-checked after conclusive non-execution; a replay cannot create another authorization or signed attempt. | Live reconciliation demonstration is separate from synthetic evidence. |
| S5-10 | Available/reserved/spent token budget, independent SOL fee accounting, policy revisions, permanent revocation and signing-cutoff wording. | Review with real S4 jobs and settlement records. |
| S5-11 | Sixteen Playwright interactions against real HTTP and throwaway PostgreSQL, plus protocol, route and persistence tests. CI is configured to install pinned Chromium and run them. | GitHub CI has not run for this uncommitted branch; live acceptance remains separate. |
| S5-12 | Keyboard login, narrow-screen layout, labels, error paths, escaping and financial wording have automated/inline checks. | Another teammate must use the UI and explain the workflow. No human observation is invented. |

The sprint checkboxes remain unchanged: the default S4 integration prerequisite, review/merge workflow, actual live demonstration and human review are not completed by these local tests.

## Files and boundaries

- `packages/protocol/src/dashboard.ts`: browser-safe schemas/types, exact amount rendering, and validated Devnet Explorer links. The `@aetherx/protocol/dashboard` subpath imports no Node crypto, database or signing code.
- `apps/api/src/dashboard-routes.ts`: bounded Node HTTP routes, session/CSRF/ownership guards and SSE. Errors redact storage details. No route accepts a user-supplied owner or financial evidence flags.
- `apps/api/src/dashboard-store.ts`: API-role PostgreSQL adapter, read-only consistent job snapshots, public event allowlisting, policy/job mutations, approval, safe cancellation, and fresh attempt authorization. It never loads a key, calls a model/RPC, signs, broadcasts, or starts the payment worker.
- `packages/db/migrations/0017_dashboard_approvals.sql` (originally 0016 on the S5-only branch): append-only human approvals and an owner-checked lock helper. Lock order stays intent, reservation, job, policy. The helper avoids granting the API direct UPDATE on payment intents.
- `apps/web/src/`: dashboard, same-origin client, timeline merging, styles and browser entry point. Session cookies remain HttpOnly; only the CSRF token is kept in sessionStorage. Generated content is rendered as text.
- `apps/api/tests/dashboard-*.ts`, `packages/protocol/tests/dashboard.test.ts`, `apps/web/tests/client.test.ts`, `apps/web/e2e/`, and `playwright.config.ts`: local verification and fixtures.
- Root/app manifests, lockfile, TypeScript/ESLint configuration and CI: pinned frontend/browser dependencies and build/test integration.

React/Vite use a small native stylesheet; Tailwind is not installed. Production API, provider and payment-worker startup remain disabled. The local fixture server is not a production launcher.

## HTTP contract

All dashboard routes require a valid session. Mutations also require the exact Origin and session CSRF token.

| Method / path | Behavior |
| --- | --- |
| `GET /dashboard` | Trusted public provider pins, Devnet label, execution mode and coordinator readiness. |
| `GET /policies` | The authenticated owner's durable policies/counters. |
| `POST /policies` | Create an explicit policy with `{ policyId, terms }`. |
| `PUT /policies/:id` | Replace terms with `{ expectedRevision, terms }`; the database owns revisions. |
| `POST /policies/:id/revoke` | Permanent revocation, body `{}`. |
| `GET /jobs` | The owner's latest job summaries. |
| `POST /jobs` | Persist `{ jobId, policyId, productId, brief }` and one `coordinate_job` work item. Exact retries do not enqueue again. |
| `GET /jobs/:id` | Consistent owner-checked offers, agreement, result checks, receipt and financial-control projection. |
| `GET /jobs/:id/events` | Committed event replay and streaming; optional `?after=N`, with Last-Event-ID preferred on reconnect. |
| `POST /jobs/:id/approval` | `{ expectedRevision, policyId, newJobId, offerHash }`; a new explicit authorization, never an edit to the accepted agreement. |
| `POST /jobs/:id/cancel` | `{ expectedRevision }`; use existing safe reservation-release rules. |
| `POST /jobs/:id/retry` | `{ expectedRevision }`; fresh backend authorization and `settle_payment` work only after the existing conclusive-non-execution checks. No signing occurs here. |

`/auth/login`, `/auth/session`, and `/auth/logout` reuse the existing session handlers.

## S4/runtime handoff

**SC-38 implementation follow-up (2026-12-06T12:38:26Z):** A separate persistent
loopback live launcher, durable coordinator consumer, exact-approval execution
and atomic initial settlement enqueue are now implemented. Full checks passed
1294 tests (three live skips) and all twenty browser checks pass. The checklist
below describes the contracts used; actual live browser startup and acceptance
remain separately approved. See [live runtime evidence](live-dashboard-evidence.md).

1. Configure the existing session core with the durable PostgreSQL session store and the API-role pool.
2. Embed `createDashboardRoutes` with `createPostgresDashboardStore`. Do not enable `executionMode: "live"` or coordinator readiness for a synthetic or incomplete runtime.
3. The approved S4 consumer must read `coordinate_job` work from PostgreSQL. The saved goal contains `brief` and `productId`; permissions come only from its owner-checked policy.
4. Derive agent identity, payment source, deadlines and credentials from trusted runtime configuration, not model text or the browser.
5. Commit state changes and events together. Persist authenticated offers and the deterministic selection reason. A changed-terms block uses `APPROVAL_REQUIRED` with a strict `proposedOffer` and public reason; no brief, prompt, key or signed bytes belongs in its payload.
6. A replacement job contains `request.approval = { sourceJobId, offerHash, proposedOffer }`. Requote for the new job ID and enforce the exact explicitly approved terms. Do not silently substitute a different provider, price, recipient, asset or deadline.
7. Use S4's `recordResult` after independent delivery validation. Store the content object in `results.result`, with separate provider/agreement/input/schema/version binding columns, delivery digest and verifier outcome. Migration 0016 computes `result_hash` from PostgreSQL's JSONB text representation; the dashboard recomputes that same hash before showing accepted content. Do not store a delivery envelope in the content column.
8. Consume settlement work through the existing isolated worker. Its verified receipt records, not provider task completion or a browser-supplied signature, feed the receipt view.
9. Run the separately approved live workflow, then collect teammate usability observations and gate acceptance.

The S5 implementation does not finish S4 or supply approval for any external operation.

## Verification actually run

Environment: Node.js `24.14.0`, pnpm `8.15.0`, local throwaway PostgreSQL `18.7` with the existing pinned image digest. Container name: `aetherx-s5-test-pg`; IPv4 loopback port `55432`; ephemeral trust authentication only on that disposable local container.

| Command / check | Result |
| --- | --- |
| `pnpm install --frozen-lockfile` | Passed; recorded graph matches manifests. |
| `AETHERX_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/postgres pnpm check` | Passed: strict type checking, lint, Vite/TypeScript builds, 1150 tests passed, one opt-in Devnet test skipped, 50 files. |
| `AETHERX_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/postgres pnpm exec playwright test` | Eleven passed in Chromium: access/login/reload/logout, policy validation, allowed purchase, changed price, changed recipient, unknown outcome, fresh authorization, confirmed/failed distinction, SSE replay, revocation and keyboard/narrow-screen layout. |
| `AETHERX_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/postgres pnpm test:e2e` | Subsequent complete build/browser-script rerun passed all eleven checks. |
| `pnpm audit` | No known vulnerabilities reported. Not a full security audit. |
| `git diff --check` | Passed before the evidence update. |
| Built browser bundle scan | No Node crypto, model/payment key variables, signed-transaction field or database import found in generated JS. |
| Test database cleanup | Zero `aetherx_test_%` databases remained after the successful runs. |

The final full `pnpm check` rerun also passed with 1150 tests and one Devnet
opt-in skip. The disposable `aetherx-s5-test-pg` container was stopped after
verification; no fixture server or test database was left running.

Early failures exposed an implicit select-label problem, a browser selector collision, missing database lock privilege, and migration-test assumptions about the next version. These were fixed and the full checks rerun. Existing source comments and unrelated work were preserved.

Ordinary tests and the browser fixture make **zero live model calls, zero RPC calls and zero Devnet transactions**. They do not use payment keys. Synthetic receipt evidence goes through the worker-role persistence functions with placeholder bytes; it does **not** exercise transaction-content verification. S3's independent receipt tests remain in the passing full suite. The UI labels simulated receipts and suppresses Explorer links for them.

## Local use and human review

See [README local dashboard instructions](../README.md#run-the-s5-offline-dashboard).

For S5-12, ask the other teammate to:

- Sign in, create a policy, submit a goal and explain which component authorizes spending.
- Identify both providers, the accepted price/version and result-quality limit.
- Explain the old/proposed changed terms and why approval creates a new job.
- Distinguish reserved budget from spending and SOL fees.
- Explain why unknown payments cannot be retried blindly and why revocation cannot recall a signing authorization.
- Repeat the main controls with keyboard navigation and explain every error.
- Confirm that the offline fixture never looks like a real Devnet payment or real USDC.

Record the person's actual observations in `sprints.md`. Do not substitute this checklist or automated browser tests for their review.
