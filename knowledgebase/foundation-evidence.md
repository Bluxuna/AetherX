# Local Foundation — Implementation and Verification Evidence

## S1-07 completion (SC-28)

**Recorded at UTC:** 2026-12-06T07:01:06Z. **Owner:** Giorgi by the allocation; completed by
Nini / Claude Code at the user's request under SC-28. **Code:** registry
`b65c22e` (PR #3 merge `16342f5`); transport and shared card guard `45f4a7d`
(PR #11 merge `d7e538d`). Three new regression cases are uncommitted.

Each acceptance clause, checked against the source and its tests:

| Clause | Where enforced | Tests |
| --- | --- | --- |
| Only approved endpoints | `createProviderRegistry` takes trusted configuration only; `createPinnedProviderFetch` fetches only the pinned endpoint (POST) and its same-origin card URL (GET); socket lookup refuses non-public DNS answers | `registry.test.ts`, `provider-transport.test.ts` |
| Identities | Ed25519 SPKI key pinned per provider; private-key input refused; duplicates refused | `registry.test.ts` |
| Assets | Network, genesis hash, token program, mint, decimals, recipient owner, and token account must match on metadata and offers | `registry.test.ts`, `local-a2a.test.ts` |
| Capabilities | Service, output contract, acceptance rules, commerce extension (required), and card skill must match | `registry.test.ts`, `provider-transport.test.ts` |
| Model-supplied URLs | The intent schema is strict; model output carrying an endpoint or card URL is refused, and no URL from a card or message is fetched | `model-requests.test.ts`, `local-a2a.test.ts` |
| Unexpected redirects | Any non-2xx response, including a 302 with a `Location`, is rejected; the SDK client gets no redirect-following fetch | `provider-transport.test.ts`, `local-a2a.test.ts` |
| Mismatched provider cards | `assertPinnedProviderCard` rejects a different name, URL, interface, version, extension, payment pin, or skill | `provider-transport.test.ts`, `local-a2a.test.ts` |

- **Mutation check:** 26 mutants across `registry.ts` and
  `provider-transport.ts`. 24 were caught at first. A username-only endpoint
  and a card without the pinned skill survived, so two cases were added; then
  26/26 were caught.
- **New cases:** `https://user@provider.example/a2a` refused by the registry;
  a card whose only skill is another service refused; model output with
  `endpoint` or `agentCardUrl` refused.
- **Counts:** registry 40, transport 95, local A2A 38, model requests 17.
- **Full check:** `pnpm check` with the test database: 1097 passed, 1 skipped
  (the Devnet opt-in), and three more full runs clean; without the database 771
  passed, 327 skipped. Node.js `24.14.0`, pnpm `8.15.0`, SDK `1.3.0`.
- **Limits:** no real provider or live TLS handshake was contacted; DNS and
  requests are injected, and Node HTTPS DNS rejection is tested with the real
  request implementation. Production startup and infrastructure egress
  enforcement for the coordinator remain later work.

## Offline Model Request and Provider Integration (S4-02–S4-07)

**Recorded at UTC:** 2026-12-05T20:29:17Z. **Scope:** SC-16, offline integration
portions only. **Branch:** Uncommitted `giorgi/s4-01-azure-deepseek-client`.

- API `model-requests.ts` invokes the existing model client once to classify
  supported bilingual content, a bounded clarification, or unsupported work.
  Strict `contentIntentSchema` rejects financial/routing fields. The original
  goal remains the brief; IDs/deadline come from caller context, not the model.
  Expired requests are blocked before and after model invocation.
- Protocol `hashContentInput` hashes canonical service/product/brief/schema
  fields. This is the explicit content-binding convention for new model
  integration; existing fixture hashes and agreement/wire formats are unchanged.
- `collectLocalModelOffers` connects ready requests to existing pinned quote,
  selection and immutable-acceptance logic using caller fixture policy.
  It stops without provider contact for clarification/unsupported outcomes.
  It does not dispatch ACCEPT or reserve budgets.
- Provider `model-content.ts` creates a generator for an authenticated ACCEPT
  handler. It validates provider/job/request/accepted-hash/input/deadline
  bindings before generation, sends only product ID and brief, and independently
  validates output and deadline afterward. No model decides financial terms.
- `startLocalFixture` accepts an explicit injected content generator while
  preserving synthetic defaults. Its authenticated A2A handler still checks
  exact configured offer terms before generation. Concurrent identical messages
  join one promise; signed success and failed generation are memory-cached.
  This does not provide durable provider tasks or restart-safe execution.
- Caller-controlled loopback deadlines now allow up to 120000 ms. Original
  defaults remain 2000 ms transport and 5000 ms server. The model integration
  selects 35000 ms; quotes keep their short request deadline.
- Apps link the existing `@aetherx/llm` workspace package. Manifest/reference and
  lockfile changes add only two workspace links, with no third-party version
  changes. `pnpm install --frozen-lockfile --offline` passed.
- Added tests cover source preservation, context and hash binding, ambiguous/
  unsupported stopping, prohibited financial fields, result validation,
  selected-only generation, changed-price rejection before model invocation,
  expiration, failure caching and concurrent exact acceptance retries.
  New A2A tests use two loopback servers in one test process and injected fake
  model fetches. Existing independent subprocess fixture tests still pass.
- Final `pnpm check`: **683 passed**, **12 DB tests skipped**, **22 files**;
  typecheck/lint/build pass. This is 42 new tests above the SC-15 snapshot.
  The initial duplicate-key test-fixture failure was corrected with distinct
  ephemeral identities. Placeholder assertions now compare booleans so failure
  output cannot reveal an accidentally pasted secret.
- No new Azure/model call, private env read, database operation, payment,
  production startup, commit or push occurred. The prior SC-15 one-call
  allowance remains consumed. S4-02–S4-07 integration portions are IN_REVIEW,
  unchecked. Full live tasks, durable financial prerequisites, human quality
  evaluation and all gates remain pending.

## Successful Azure Model Smoke (S0-07)

**Recorded at UTC:** 2026-12-05T20:20:50Z. **Scope:** SC-15, one live request.
**Branch:** Uncommitted `giorgi/s4-01-azure-deepseek-client`.

After the credential warning, the user reported removing the example key and
explicitly instructed proceeding. A value-free preflight confirmed all secret
fields in `.env.example` were placeholders and no configuration fields were
missing. Rotation is not verified; the earlier exposure record remains valid.

Executed exactly once:

```sh
node --env-file=.env.api packages/llm/smoke.mjs
```

- Azure endpoint:
  `https://supernovadevs.services.ai.azure.com/openai/v1/chat/completions`.
- Configured deployment: `DeepSeek-V4-Pro`; this is a deployment label, not
  independent proof of the underlying model snapshot.
- Bearer authentication, JSON-object mode and `max_tokens: 300` worked on this
  request. No retries or additional live requests occurred.
- Duration: **2002 ms**. Reported usage: **100 input tokens**, **87 output
  tokens**, **187 total tokens**. Monetary price was not calculated.
- Result passed the strict `product-content:v1` schema, matched `ceramic-mug`,
  contained Georgian script in `ka` and English letters in `en`.
  Raw generated text and credentials were not logged or saved.
- Prompt version: `model-smoke:v1`. Human bilingual quality and factual
  evaluation remain pending; script presence is not proof of correct language.
  Refusal/error/timeout paths are covered by offline tests, not further live
  calls. Tool calling was neither requested nor verified.
- Final `pnpm check`: **641 passed**, **12 PostgreSQL tests skipped**,
  18 test files. Typecheck, lint and build passed. The earlier full-check
  blocker from `.env.example` is resolved; earlier failures remain history.
- S0-07 is IN_REVIEW, not accepted or merged. S4-01 remains IN_REVIEW; no
  application startup, extraction/provider integration, payment, commit or
  push occurred. The SC-15 single-request allowance is consumed.
- Update (2026-12-06T08:36:58Z): the missing quality observation now exists.
  Nini confirmed human observations on the 18 S4-10 outputs of the same
  model ([S4-10](ai-evidence.md#s4-10--bilingual-evaluation)): no invented
  facts, correct English, and Georgian issues in 7 of 16 realistic outputs.
  S0-07 is complete (model `DeepSeek-V4-Pro`, usage in the S4-10 and S4-11
  records).

## Offline Azure/DeepSeek Model Client (S4-01)

**Recorded at UTC:** 2026-12-05T20:10:01Z. **Owner:** Giorgi / OpenCode.
**Scope:** SC-14, uncommitted local work on `giorgi/s4-01-azure-deepseek-client`,
based on `main` at `266e4d7`. No commit or push.

- `packages/llm/src/client.ts` exports a server-side Azure OpenAI-v1 Chat
  Completions client; `src/index.ts` retains `liveModelEnabled = false`.
  Construction sends nothing. Application entry points remain disabled.
- The user-selected endpoint and deployment are documented in `.env.example`
  and README. `packages/config` requires endpoint, timeout and output-token
  limit in the API/service-agent profiles. The endpoint is redacted in reports
  and forbidden in the payment worker along with the model key.
- Only HTTPS Azure `*.services.ai.azure.com` Chat Completions endpoints without
  credentials, query, fragment or non-default port are accepted. Redirects are
  rejected. This is a configuration allowlist, not a measured DNS/network
  isolation guarantee.
- Requests contain fixed system/user roles, JSON-object mode, `max_tokens` and
  no tools or streaming. Input is bounded to 16 KiB, instructions to 8 KiB,
  response bytes to 128 KiB, timeout to 100–120000 ms and tokens to 1–4096.
  Defaults in the example are 30000 ms and 1500 tokens.
- Caller-supplied `safeParse` validates returned JSON independently. Refusal,
  truncation, malformed response, invalid output, HTTP and transport failures,
  deadline expiry and oversized bodies produce bounded errors without provider
  text, original error causes, prompts or keys. There is no logger or retry.
  Usage is reported when valid and otherwise missing usage is `null`.
- Offline tests inject fetch and simulate HTTP failures, invalid output,
  refusals, unsafe configuration, response limits and stalled fetch/body reads.
  No external request, TLS handshake, real key read or cost occurred.
- Final `pnpm check` (2026-12-05T20:11:57Z): typecheck, lint, build passed;
  632 tests passed and 12 PostgreSQL tests skipped across 17 files (62 new cases).
  Diff inspection included client cancellation, key redaction and no startup
  side effects.
- S4-01 remains IN_REVIEW. The deployment name `DeepSeek-V4-Pro`, Bearer auth,
  JSON mode, `max_tokens`, model snapshot, price and Georgian quality are
  unverified live. S0-07 needs separate permission and user-supplied credentials.
  S4 extraction/provider wiring and durable financial prerequisites remain
  separate work. This does not complete any task or gate.

## Azure Smoke Runner and Credential Blocker (S0-07)

**Recorded at UTC:** 2026-12-05T20:18:37Z. **Scope:** SC-15; uncommitted work on
`giorgi/s4-01-azure-deepseek-client`. No additional live request was made.

- `packages/llm/src/smoke.ts` and `packages/llm/smoke.mjs` implement an opt-in
  runner restricted to the exact user-supplied Azure endpoint/deployment,
  300 output tokens and a 30-second deadline. One fixed synthetic mug brief is
  sent with no retries. The CLI passes only model settings, not the whole
  process environment. It uses the existing protocol `resultSchema`; checks
  include the product ID and presence of Georgian script/English letters.
  Reports omit raw content, endpoint, key and provider errors.
- The user approved one potentially charged request. **Zero live requests
  were sent:** offline verification found a non-placeholder model key in
  tracked `.env.example`. The existing placeholder test printed that value in
  its failure diff. No credential is reproduced here. User edits to that file
  are preserved pending explicit cleanup approval; Azure rotation is required.
  No commit/history/publication leak is claimed without further inspection.
- Private `.env.api` and `.env.service-agent` were confirmed git-ignored.
  Their permissions changed from `0664` to `0600`; contents were not edited
  or printed. Do not rerun the full suite while `.env.example` holds a key:
  its failing placeholder test can print the value again.
- The initial full check reached 640 passing tests, two failures and
  12 DB skips. One failure was the new runner mentioning a payment-only
  environment variable; the runner now selects only model settings and the
  payment isolation tests pass. The other was the credential placeholder test.
  Final `pnpm typecheck` and `pnpm lint` pass.
  `pnpm exec vitest run packages/llm/tests apps/payment-worker/tests/isolation.test.ts`
  passes 61 tests across three files. The full suite was not rerun after finding
  the key. Diff whitespace checks exclude the user-edited `.env.example`.
- S0-07 is BLOCKED on B-08 (credential rotation/placeholder cleanup) and still
  lacks live availability, output and usage evidence. The single-request
  allowance remains unused. S4-01 and all gates remain unaccepted.

## Historical Foundation Records

**Originally recorded at UTC:** 2026-12-05T13:10:52Z.
**Updated at UTC:** 2026-12-05T18:16:39Z.
**Branch:** Original foundation and registry sources merged into `main`; agreement work `0ed0eaf` and synchronization/correction `78832ff` committed/pushed on `giorgi/s1-09-s1-10-offline-agreements`, including config merge `3cf4784`.
**Commits:** Foundation `26fb8cfaa1b635778d8df6f0b0b40d6567ddb7b5`; PR #1 merge `270251135250195aade80ad3c06c31aac4c4d25d`.
**Actor:** OpenCode working for Giorgi (Person 0).
**Status:** Local `main` and `origin/main` are at PR #8 merge `730f62422da3f8cdeb545212b4037c300e893fd6`, containing A2A commit `6448876` and trust-proposal PR #7 merge `25eef38`. Fresh `pnpm check` passed with type checks, lint, build, and 246 tests across six files. Ten tasks are technically complete under SC-06; [per-task completion evidence](sprints.md#completion-evidence) records scope and ownership. S1-03/S1-07 remain partial; production entry points remain disabled and all gates remain unchecked. No new teammate sign-off, GitHub CI lookup, commit, push, model call, wallet, or payment occurred. Dated records below, including zero-completion and uncommitted statements, are historical and superseded by this status.

**Current branch status at that record:** Uncommitted `giorgi/s1-07-pinned-transport` from documentation commit `20cd0f1` implements the SC-10 HTTPS adapter (originally branch-local SC-07) with 337 passing tests. S1-07 is IN_REVIEW, not accepted/merged. The preceding main-status paragraph and dated records are historical; the transport evidence below describes implementation and verification limits.

**Latest branch status:** Uncommitted `giorgi/s2-02-offline-sessions` from `20cd0f1` carries the earlier S1-07 and S0 changes intact and adds the SC-08 session core. Final `pnpm check`: 421 tests passed across eight files, type checks/lint/build passed. S2-02 is IN_REVIEW for its offline portion; production routes and durable storage remain disabled. Previous branch statements are historical, not claims that these changes were committed or published.

**Current integration status:** The same uncommitted branch adds SC-09 session HTTP handlers and actual Node HTTPS rejection evidence. `pnpm check` passed with 457 tests across nine files, type checks/lint/build passed. Local route integration exists; production entry points and durable storage remain disabled. This supersedes older statements that no HTTP handlers exist, not the separate production-startup boundary.

## Feature synchronization with main PR #9

**Recorded at UTC:** 2026-12-05T18:16:39Z. **Branch:** `giorgi/s2-02-offline-sessions`.
**Verified merge parents:** published feature `45f4a7dda0a0c0b72950ceae6292191f3851d65f` and fetched main `bd455a5004f502293d15b65854a6701cb94b493e`.

- The user authorized local synchronization, conflict resolution, verification, and a local merge; they will handle the GitHub main merge. No feature push or GitHub merge is performed here.
- Actual Git merge reported conflicts in README, index, and sprints. Resolution preserves both histories, Nini's S0-10/S1-03 acceptance, her spike files, and Giorgi's source/tests and S0 research. The automatically merged trust document retains all 18 acceptance entries; its stale review-Pending wording is identified as a historical snapshot.
- Nini keeps canonical SC-07. Giorgi's colliding transport approval becomes SC-10, with its original branch-local ID, date, and published commit recorded; SC-08/SC-09 remain unchanged.
- `pnpm install --frozen-lockfile --offline` initially failed because required tarballs were absent from the cache. `pnpm install --frozen-lockfile` then passed, without regenerating the merged lockfile.
- `pnpm check` passed on the combined snapshot: type checks, lint, build, nine files, **457 tests**.
- `pnpm --filter @aetherx/spike-a2a spike` passed **11/11** loopback checks, with separate buyer/provider PIDs `228709`, `228716`, `228717`; endpoints were distinct loopback ports. No model, database, wallet, RPC, or payment was used.
- A preservation check compared every app/package source file against the feature parent and every spike/workspace/lockfile file against main: exact matches. Tracking verification found 96 tasks, 12 checked, eight unchecked gates, ten unique scope IDs, and trust acceptance rows identical to main.
- This record describes the tested local merge snapshot before its merge commit is finalized. S1-07/S2-02 remain IN_REVIEW; startup, durable storage, live provider/TLS verification, infrastructure egress, and task/gate acceptance remain deferred.

## Local session HTTP integration and Node HTTPS rejection (SC-09)

**Recorded at UTC:** 2026-12-05T18:00:51Z. **Owner:** Giorgi / OpenCode.
**Approval:** The user's “yes do” after the explicit integration plan.
**Branch:** `giorgi/s2-02-offline-sessions`, uncommitted; earlier S1-07/S0 work retained.

### Implemented handlers and verification

- `apps/api/src/session-routes.ts` provides an injectable Node HTTP listener for `POST /auth/login`, `GET`/`HEAD /auth/session`, and `POST /auth/logout`. It starts no server and creates no store. Login accepts exactly a JSON `credential` field; logout accepts `{}`. Session identity responses contain no raw session/CSRF credentials.
- Raw paths and methods are matched without Host-derived routing or redirects. Headers are bounded to 16,384 bytes, security-sensitive duplicate headers fail, JSON bodies are bounded to 2,048 bytes, encoded/invalid/duplicate-key JSON fails, and body reception has a two-second absolute deadline configurable up to five seconds.
- Success and application error responses use `Cache-Control: no-store`, `Pragma: no-cache`, `Vary: Cookie`, JSON content type, and `nosniff`; no permissive CORS response is added. Errors expose only coarse codes. Unread/error bodies close after the response, preventing lingering uploads.
- The existing session core handles identity, expiry, cookie flags, Origin checks, CSRF, and logout. Only tests supply temporary storage and bind ephemeral IPv4 loopback ports.
- `apps/api/tests/session-routes.test.ts` adds **33 cases** using real HTTP: successful login/read/logout, cookie clearing, expiry, HEAD, no-store/error redaction, strict methods/paths, exact/max/oversized/chunked/unfinished bodies, duplicate Origin, wrong content types/encodings/UTF-8, login/logout CSRF, wrong-session tokens, and invalid configuration.
- `apps/api/tests/provider-transport.test.ts` adds **three cases** running Node's actual HTTPS request implementation, not the fake request adapter. DNS is injected with forbidden answers; a request observer records the specific `Provider DNS rejected` error, distinguishing it from connection refusal. A loopback TCP sentinel receives zero connections. The mixed-address case places loopback first so a regression fails locally instead of attempting a public connection. No remote DNS lookup, outbound provider socket, or TLS handshake occurs.

### Checks and remaining work

- Final `pnpm check`: **457 tests passed across nine files**, strict type checks, lint, and build passed. The 421-test baseline remains passing; SC-09 adds 36 cases in total.
- Targeted `pnpm exec vitest run apps/api/tests/session-routes.test.ts apps/api/tests/provider-transport.test.ts`: **127 tests passed**.
- Inline review strengthened actual DNS-error observation, mixed-answer test safety, cross-origin logout protection, and the exact body-size boundary. One test-harness lint error was fixed before final verification.
- Production must separately configure TLS, Node parser/header/connection limits, login rate limiting, and durable SessionStore integration with Nini's schema. These handlers are not wired into the disabled application entry point; live TLS/provider verification, persistence/restart tests, publication/merge/acceptance, and gates remain pending.
- S1-07 and S2-02 stay IN_REVIEW and unchecked. No task acceptance is inferred from local integration. No model, wallet, payment, commit, push, or deployment.

## Offline demo session core (S2-02)

**Recorded at UTC:** 2026-12-05T17:27:27Z. **Owner:** Giorgi / OpenCode.
**Branch/base:** `giorgi/s2-02-offline-sessions` from `20cd0f1`, uncommitted.
**Approval:** SC-08, the user's “do it” response to the offline session plan and before-S1-GATE question.

### Implemented code

- `apps/api/src/sessions.ts` exposes `createDemoSessions` with `login`, `authenticate`, and `logout`, using a required injected `SessionStore`. There is no default in-memory store, server, database connection, or production route.
- The configured demo credential is hashed and compared using equal-length `timingSafeEqual` buffers. Invalid credentials create no session. New logins generate separate 256-bit random session and CSRF tokens; caller cookies are never reused. Stored records contain token hashes, configured user/origin, and fixed issue/expiry times, not raw credentials/tokens.
- HTTPS cookies use `__Host-aetherx-session`, `Path=/`, `HttpOnly`, `SameSite=Strict`, `Secure`, and bounded `Max-Age`, without Domain. Explicit literal-loopback HTTP fixture mode uses a separate cookie name without Secure; it is not a public deployment option.
- Login requires POST, exact configured Origin, JSON content type, and same-origin Fetch Metadata when present. Other unsafe methods additionally require the session's matching `X-CSRF-Token`. Referer/Host/forwarded headers do not substitute for Origin. GET/HEAD are read-only authentication paths; routes must never use them for mutations.
- Cookie headers are bounded; missing, invalid, unknown, and duplicate session cookies fail. Expiry rejects at the exact boundary. Misbound/corrupt records and invalid/failing clocks fail closed; expired/future-issued records are removed. Logout requires protected POST, deletes only that session, and clears the exact cookie.
- Storage failures return coarse `SESSION_UNAVAILABLE` errors. Session/browser credentials are returned only to the caller and must not be logged or sent to providers/models. This identity core grants no record ownership or financial authority.

### Verification and review

- Node.js `24.14.0`, pnpm `8.15.0`; no dependency, manifest, lockfile, or runtime environment-profile changes.
- Final `pnpm check` passed: strict type checks, lint, build, **421 tests across eight files**. The prior 337 tests remain passing; **84 new tests** are in `apps/api/tests/sessions.test.ts`.
- Only the test file supplies a temporary Map-backed store. Tests cover credential failures, independent tokens and stored hashes, cookie flags/fixture mode, login CSRF, session fixation, expiry boundaries, corrupt records, unsafe methods, cross-session CSRF, logout, unsupported methods, storage failures, and clock failure redaction.
- Inline source/test review added failing-clock redaction and an expired-session cleanup failure regression. No production security approval or teammate acceptance is claimed.

### Deferred integration

Agree a durable `SessionStore` adapter and database schema with Nini; insertion must atomically reject duplicate IDs. Later approved routes must consistently apply the guards, enforce request/header limits and login rate limits, return no-store authentication responses, and never log credential-bearing return values. No route, browser workflow, CORS policy, production startup, restart durability, or real database test is provided by this batch. Authentication does not replace S2-03 record ownership or S2 financial authorization. S2-02 remains unchecked/IN_REVIEW, and gates remain unaccepted. No model, wallet, payment, commit, push, or deployment occurred.

## Pinned HTTPS provider transport (S1-07)

**Recorded at UTC:** 2026-12-05T17:20:07Z. **Owner:** Giorgi / OpenCode.
**Branch/base:** `giorgi/s1-07-pinned-transport` from `20cd0f1`, uncommitted.
**Approval:** SC-10 (originally SC-07 on Giorgi's branch), after the explicit offline implementation and early-work question. Canonical SC-07 remains Nini's separate acceptance/spike approval.

### Implemented code

- `apps/api/src/provider-transport.ts` supplies a Node HTTPS fetch adapter and optional official SDK connector using existing dependencies. Only the trusted registry's exact canonical HTTPS endpoint and same-origin agent-card URL are usable. Caller-controlled Host, credentials, proxy headers, agents, redirects, and TLS settings do not reach the request.
- Socket lookup resolves and validates all DNS answers, rejects private/loopback/link-local/documentation/multicast/reserved ranges, and returns the checked addresses directly to Node. IPv6 is restricted conservatively to global-unicast space with transition/special ranges excluded. There is no preflight followed by a second unchecked DNS lookup. Literal IPs are checked before request creation; new requests do not share connections.
- TLS certificate verification remains enabled against the original pinned hostname through Node's URL-based HTTPS request. This was checked by inspecting request options; no live TLS endpoint or certificate handshake was tested.
- Only GET card discovery and POST to the pinned endpoint are supported. Headers pin the service bearer credential, A2A version, and commerce extension. I/O is limited to 65,536 body bytes and 16,384 response-header bytes. A two-second absolute timeout (configurable up to five seconds) covers DNS/connection/body reception, with caller cancellation and socket destruction.
- Redirect/non-success responses, non-JSON or encoded bodies, invalid content length, incomplete streams, malformed UTF-8, duplicate JSON keys, and oversized payloads fail. Ordinary DNS/request/response errors are coarse; no result, token, or key is logged.
- `assertPinnedProviderCard` checks SDK card identity, interface/version, commerce extension, capability/output contract, public identity, and payment pins. `apps/api/src/local-a2a.ts` now reuses this guard, preserving the existing fixture checks and errors.

### Verification and review

- Node.js `24.14.0`, pnpm `8.15.0`, SDK `1.3.0`; no manifest/lockfile/dependency changes.
- Final `pnpm check` passed: strict type checks, lint, build, seven test files, **337 tests**. The 246-test baseline remains passing; **91 new tests** are in `apps/api/tests/provider-transport.test.ts`.
- Non-local DNS and HTTPS requests are injected offline. Tests cover special IP ranges/families, mixed/empty/oversized DNS answers, rebinding across requests, hostname pinning, TLS/non-pooling options, disallowed URLs/headers/methods/bodies, cancellation and hanging DNS deadlines, unsafe/oversized/incomplete responses, card mismatches, and official SDK discovery plus POST.
- Existing six loopback subprocess scenarios still pass. No actual external provider request, live TLS endpoint, model, database, wallet, transaction, publication, or deployment occurred.
- Inline review of source, SDK request behavior, and tests added incomplete-response rejection and SDK POST compatibility regressions. Initial TypeScript/lint test-harness errors were fixed before the final passing check.

### Remaining boundaries

Production entry points remain disabled. Future approved startup must construct the adapter only from trusted configuration and use scoped provider credentials; provider content/model output must not supply registry pins or injected dependencies. This adapter does not implement persistent replay, user authorization, spending reservations, result-quality verification, or payments. Infrastructure egress controls and a separately approved real-provider/TLS smoke run are still needed before operational claims. Task review/merge/acceptance and all sprint gates remain pending; prior S0 documentation changes are preserved.

## Merge status

At 2026-12-05T13:35:16Z, the user reported pushing changes to `main` and approved
updating the knowledgebase. Local Git inspection found `main` and the
remote-tracking ref `origin/main` at `2702511`, with a clean working tree before
these documentation edits. The merge message records PR #1 from
`Bluxuna/giorgi/foundation-protocol`; its commit time is
2026-12-05T13:32:43Z. The foundation commit is `26fb8cf`.

No fetch or live GitHub review lookup was performed. Matching local refs do not
independently prove the current remote state or Nini's approval. No application
checks were rerun on merged `main` during this update. The 64-test results below
remain pre-push evidence, not a new shared-branch verification run.

**Later merged-main run (2026-12-05T13:40:35Z, Nini's machine):** on `main`
at `a3a02eb`, Node.js `24.14.0` and pnpm `8.15.0`, frozen install, `pnpm check`
(64 passed, 0 failed), and `pnpm audit` (no known vulnerabilities) passed. See
the sprint readiness section. Nini's code review is still not recorded.

The six implemented foundation tasks remain `IN_REVIEW` until Nini's code review
is recorded; shared-branch checks are now available. Counts remain 0/96 accepted tasks and 0/8 gates.
The agent made no commit, push, deployment, model call, or payment operation.

### Later CI merge and review

At 2026-12-05T13:48:41Z, local `main` and `origin/main` identify PR #2 merge
`375dd122653bbdce5a9a6fa0d57cd835801da238`, containing Nini's CI commit
`a829f3d12d3c4102184bb9bba94cc07974a147b8`. Read-only GitHub API lookups
independently confirmed successful [PR CI](https://github.com/Bluxuna/AetherX/actions/runs/47526743368)
and [merged-main CI](https://github.com/Bluxuna/AetherX/actions/runs/47526760670).
OpenCode reviewed the CI diff for Giorgi and found no blocking CI code defect.
The stale tracking finding is corrected by this documentation update.
Full evidence and acceptance limits are in the sprint
[S1-12 CI review record](sprints.md#s1-12-ci-verification-and-review).
This CI review is not Nini's review of the foundation. No local application tests
were rerun and no new workflow run was triggered.

## Offline provider registry (S1-07)

**Recorded at UTC:** 2026-12-05T13:57:43Z. **Branch:** `giorgi/s1-07-offline-registry`.
**Commit:** `b65c22e32e6f181d6a11b7977ce356e68e05ac73`, pushed to `origin/giorgi/s1-07-offline-registry`.
**Owner:** Giorgi. **Status:** IN_REVIEW for the approved offline portion only.

**Later merge observation (2026-12-05T14:09:56Z):** Local `main` and
`origin/main` identify registry PR #3 merge `16342f5`, which includes `b65c22e`
and publication record `ab8185e`. The working tree was clean before the next
agreement batch. This is local Git evidence, not a fresh remote/GitHub review
lookup or full S1-07 acceptance. The original publication receipt below remains
historical.

The user answered “yes” to the explicit one-task offline registry plan, including
its before-S0-GATE exception, code, tests, and tracking. SC-02 records this scope;
it does not approve live integration, deployment, commits/pushes, or payments.
Existing uncommitted S0-03 documentation was preserved.

**Publication receipt (2026-12-05T14:00:48Z):** The user later authorized
preparing and pushing the feature changes without waiting for Nini's review.
Fresh `pnpm check` passed with 103 tests; staged whitespace/diff inspection
and a bounded credential/private-key-pattern scan of all 9 intended files
passed. The inspected remote is `git@github.com:Bluxuna/AetherX.git`.
`git push -u origin giorgi/s1-07-offline-registry` successfully created the
remote feature branch at `b65c22e`. The S0-03 proposal was included and preserved.
No PR or merge was performed. This receipt follows the implementation commit;
it supersedes historical uncommitted/no-push statements for current status.

### Implemented registry behavior

- `packages/protocol/src/registry.ts` constructs a bounded registry of one or two
  providers from trusted application configuration only. It copies and freezes
  all exposed fields and nested payment terms; its mutable lookup map stays
  private. Duplicate provider IDs, endpoints, and identity keys fail.
- Entries pin provider ID, endpoint, Ed25519 SPKI public key, commerce version/
  extension, service/output contract, and network/program/mint/decimals/
  recipient terms. Private PEM input is rejected before public-key derivation.
- Endpoints must use canonical absolute HTTPS URLs without credentials, query
  markers, or fragments. Explicit `allowLoopbackHttp: true` permits HTTP only
  for literal `127.0.0.1` and `[::1]`; localhost/DNS aliases and noncanonical
  numeric loopback representations are rejected.
- `get`, `validateMetadata`, and `validateOffer` reject unknown providers and
  mismatches. Metadata is a strict application-normalized subset, not an A2A
  wire-card schema. Equivalent public PEM line endings canonicalize to the
  pinned identity. Offer checks reuse existing schemas and exact payment pins.
- `packages/protocol/src/index.ts` exports the registry API.
  `packages/test-support/src/index.ts` supplies two reserved `.example`
  endpoints and existing unprovisioned addresses; tests supply ephemeral public
  identity keys. No payment key or real credential is stored.

### Verification and review

`pnpm check` passed after the final code edits with type checks, lint, build,
3 test files, **103 tests passed**, and no failed/skipped tests. This includes
the existing 64 tests plus **39 registry cases** in
`packages/protocol/tests/registry.test.ts`. No dependency or lockfile changed.
No new audit, clean-source installation, or GitHub run is claimed.
`git diff --check` passed; 94 local Markdown links/anchors resolved across the
README and knowledgebase. Tracking validation confirmed 96 unchecked tasks,
8 unchecked gates, and one S1-07 IN_REVIEW claim. New registry source/test
files also passed whitespace and final-newline checks.

Cases cover trusted lookup, registry bounds/duplicates, immutable snapshots,
malformed/private/non-Ed25519 keys, metadata impersonation, unsupported
capabilities, alternate assets/destinations, endpoint confusion, and integration
with existing Ed25519 verification using the registry-selected key.
Inline security/correctness review caught empty `?`/`#` URL markers and added
regressions. Alternate-recipient tests use valid address encodings so failures
exercise pin matching, not just malformed-address rejection.
Independent teammate review has not yet occurred.

### Limits

The registry does not fetch cards, follow redirects, resolve DNS, communicate
with providers, or authorize spending. Future transport must separately enforce
redirect and DNS/network SSRF rules. Signed-message authentication, replay
persistence, request matching, price/deadline eligibility, user permissions,
budget reservation, and real account verification remain separate checks.
A structurally valid changed price can pass registry checks; that is not a
grant of authority or permission to mutate an accepted agreement.

All apps remain disabled. No SDK/card compatibility, model quality, live
integration, payment, or full S1-07 acceptance is proven. Nini must review the
offline batch; later authorized transport work must satisfy remaining criteria.
Counts remain 0/96 accepted numbered tasks and 0/8 gates.

## Offline agreement selection and acceptance (S1-09/S1-10)

**Recorded at UTC:** 2026-12-05T14:13:21Z.
**Owner:** Giorgi. **Branch:** `giorgi/s1-09-s1-10-offline-agreements`.
**Base:** locally inspected registry merge `16342f5`.
**Status:** Originally uncommitted; later published as `0ed0eaf`. IN_REVIEW for the approved offline portions only.

### Implemented behavior

- `apps/api/src/offer-selection.ts` validates bounded signed offer responses
  against pinned provider identities, expected participants/job/version, request
  fields, exact asset/source/destination terms, deadlines, and a trusted fixture
  policy snapshot. It compares canonical base-unit amounts using `bigint`,
  returns coarse rejection reasons, selects the cheapest eligible offer, and
  breaks ties by ordinal provider ID. Duplicate provider responses fail; no
  eligible offers stop acceptance.
- `apps/api/src/acceptance.ts` rechecks selection at acceptance time, adds the
  agreement nonce/version, and freezes a copied agreement and nested payment
  terms. Canonical accepted JSON and its hash remain fixed. Its term-matching
  guard rejects changed price, recipient, mint, version, scope, deadline, or
  other offer fields. This is not immutable persistent storage.
- `packages/test-support/src/index.ts` adds public fixture terms with injected
  time. Existing fixed-date fixtures remain unchanged. Fixture input hashes and
  addresses are synthetic; no real accounts or chain records are claimed.
- `packages/test-support/demo-agreements.mjs` runs four terminal scenarios after
  `pnpm build`: `success`, `changed-terms`, `no-offers`, and `wrong-signature`.
  Identity keys are ephemeral and never printed or persisted. The runner is
  separate from disabled application entry points and imports compiled modules.
- Later move (branch `nini/review-main`, 2026-12-05T14:41:12Z): the runner is now
  `apps/api/demo-agreements.mjs` and its tests are
  `apps/api/tests/agreements.test.ts`. The paths below record the original
  verification.

### Verification and review

With Node.js `24.14.0` and pnpm `8.15.0`, fresh `pnpm check` passed:
strict type checks, lint, build, **4 test files / 165 passing tests**, no failures
or skips. The **62 new cases** in
`packages/test-support/tests/agreements.test.ts` cover selection, exact large
amounts, request/payment mismatches, policy exclusions/caps, invalid budgets and
clock, signature tampering, unknown identities, unsupported protocol/extension,
duplicate/oversized JSON, expiry, version conflicts, immutable acceptance,
changed terms, nonce binding, policy rechecking, and all four CLI scenarios.

The `changed-terms` runner was also executed directly. It selected provider A at
`"2500000"`, rejected an injected `"4000000"` price, and retained the original
amount with cap `"5000000"`. `git diff --check` passed before the final
documentation update. No fresh dependency audit or GitHub run is claimed.

Review method: inline inspection of authentication-to-selection-to-acceptance
paths, immutable snapshots, bounded inputs, and negative tests. Review caught
numeric available-budget coercion; the runtime now requires a canonical string,
with a regression test. An initial test package-resolution error and a lint
error were fixed before the successful check. No manifest, lockfile, dependency,
provider runtime, payment worker, UI, or CI configuration changed.

### Limits and handoff

SC-04 (originally SC-03) authorizes this offline portion before S0-GATE, not full task/gate
acceptance. S1-09 still needs independently queried A2A providers; durable
acceptance/replay/authorization follow in S2. There is no network, model,
database, real budget reservation, work dispatch, signing authorization, or
payment operation. The price-change rejection is at the acceptance layer, not
proof of the S0-03/S3 signing-boundary failure demo. No payment signature exists.

Nini's review and later authorized integration remain pending. Keep task/gate
checkboxes unchanged: 0/96 tasks and 0/8 gates accepted.

### Later configuration synchronization

At 2026-12-05T14:24:48Z, the user authorized correcting merge readiness and
publishing the feature correction. The existing agreement feature commit
`0ed0eaf` was already published. Fetched `origin/main` identifies config PR #4
merge `3cf4784`; the feature branch now contains its code in the pending merge
snapshot. No source or tests from either batch were altered by the correction.

Actual Git merge found conflicts in `knowledgebase/init.md` and `sprints.md`,
despite an earlier read-only dry-run reporting no text conflicts. Resolution
preserves both histories and keeps Nini's configuration approval as SC-03;
Giorgi's agreement approval and references are now SC-04. Configuration
publication/review status was corrected without accepting a task or gate.

`pnpm install --frozen-lockfile --offline` passed with no lockfile changes.
Combined `pnpm check` passed with strict type checks, lint, build, 5 test files,
**197 tests passed**, no failed/skipped tests. Counts are 103 original
foundation/registry tests, 32 configuration tests, and 62 agreement tests.
Config PR/main CI evidence and review are in the sprint
[synchronization record](sprints.md#s1-03-configuration-review-and-feature-synchronization).

Correction commit/push and feature PR CI are pending at this record. A read-only
lookup found no open PR for the feature branch. Main remains at `3cf4784`;
Nini's agreement review and full integration criteria remain pending. No live
operation, payment, or task/gate acceptance occurred.

**Publication receipt (2026-12-05T14:26:18Z):** Correction merge commit
`78832ff224cbad0fea08a7395364f69bdd9a7699` was pushed successfully to
`origin/giorgi/s1-09-s1-10-offline-agreements`, advancing it from `0ed0eaf`.
Both parent histories remain intact; no force-push occurred. Final pre-push
`pnpm check` passed with 197 tests, and 103 local links, unchanged task/gate
counts, and unique SC-01–SC-04 IDs were validated. This supersedes the pending
correction-publication status above; feature PR CI/review are still pending.
Local `main` and fetched `origin/main` remain at `3cf4784`.

## First push recheck

This historical pre-push record is preserved; the merge status above supersedes
its branch and readiness statements.

**Updated at UTC:** 2026-12-05T13:16:37Z. The user requested a sprint update and
said they will push to GitHub, then approved the local readiness work with
“do what is needed.”

The current branch is `giorgi/foundation-protocol`; configured remote `origin`
points to `git@github.com:Bluxuna/AetherX.git`. These are inspected local Git
settings, not proof of remote access or a successful push.

Fresh `pnpm check` passed with 64 tests, no failures/skips, strict type checks,
lint, and build. Fresh `pnpm audit` reported no known vulnerabilities.
`git diff --check` passed. A bounded scan of 59 repository-visible files found
no private environment files, generated/private paths, or tested private-key,
API-key, or GitHub-token patterns; this does not replace a full secrets audit.

The foundation is ready for the user to review, stage, commit, and push for
Nini's review. No commit, push, PR, or merge was made by the agent. Six numbered
tasks have locally verified implementation; all remain `IN_REVIEW`, not
accepted. Partial configuration/CI work and all integration gates remain
unchecked. See the current sprint readiness section for the status breakdown.

No database is required to run current offline checks. PostgreSQL remains a
later prerequisite for durable financial execution; no database-free payment
workflow is approved or implemented.

## Approval and ownership

The user requested knowledgebase-first work, Giorgi's assigned tasks, and the
project skeleton. The proposed first batch explicitly included repository
instructions, local TypeScript/pnpm setup, protocol/domain foundations,
offline tests, README, and knowledgebase updates. The user approved that batch
with “do all this.”

SC-01 in [sprints.md](sprints.md#scope-changes-and-follow-up-work) records the
early-work exception. Giorgi temporarily covers Nini's S1-01–S1-02 skeleton and
navigation implementation without changing accountable ownership. S1-04–S1-06
and S1-11 remain Giorgi's work.

This is not approval for live model calls, wallet creation, Devnet transactions,
pushes, hosting, deployment, or submission. S0 constraints/spikes remain open.

## Implemented files and behavior

| Task | Files | Locally verified behavior |
| --- | --- | --- |
| S1-01 | Root `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, TypeScript/ESLint/Vitest configuration, app/package manifests and entry points | Eleven workspace projects including root; strict checks and project-reference compilation. Four apps and six shared packages follow planned boundaries. |
| S1-02 | `AGENTS.md`, `README.md` | Knowledgebase-first instructions, ownership, approvals, actual commands, disabled-service boundaries, and maintenance rules. |
| S1-04 | `packages/protocol/src/schemas.ts`, `json.ts` | Strict request/offer/acceptance/delivery/receipt/envelope schemas; exact positive u64 amounts; explicit unsupported versions; bounded text/JSON; duplicate-key rejection; exported JSON Schemas. |
| S1-05 | `packages/protocol/src/canonical.ts` | RFC 8785 canonical accepted bytes, SHA-256 agreement binding, random 256-bit nonces, no Unicode normalization, lone-surrogate rejection. |
| S1-06 | `packages/protocol/src/signatures.ts` | Node Ed25519 identity signatures; pinned-key/context verification; sender/recipient/job/version/timestamp/nonce binding; tampering and expired/future messages rejected. |
| S1-11 | `packages/domain/src/index.ts` | Pure fixture-only transition rules; independent result acceptance and payment commitment guards; unresolved payments cannot cancel, expire, or restart settlement. |
| Supporting offline checks | `packages/protocol/tests/protocol.test.ts`, `packages/domain/tests/state.test.ts`, `packages/test-support/src/index.ts` | Deterministic contracts and negative cases; ephemeral identity keys generated in memory, no payment keys. |

`.env.example`, `.gitignore`, and the `infra/`, `scripts/`, and
`.github/workflows/` boundary README files support the skeleton. They do not
complete S1-03 readiness/configuration or S1-12 CI.

The API, dashboard, service agent, payment worker, database, model adapter, and
Solana integration export disabled markers only. They do not run services.
Fixture addresses have valid byte encodings but are not provisioned or verified
accounts. Receipt validation checks a contract, not a blockchain transaction.

## Exact versions

| Component | Version |
| --- | --- |
| Node.js | `24.14.0` |
| pnpm | `8.15.0` |
| TypeScript | `5.9.3` |
| Node.js types | `24.10.1` |
| Zod | `4.6.7` |
| canonicalize | `5.1.0` |
| ESLint / @eslint/js | `10.16.0` / `10.0.1` |
| typescript-eslint | `8.74.0` |
| Vitest | `5.1.2` |
| AetherX protocol / extension | `1` / `urn:aetherx:commerce:v1` |

Manifest versions are exact; the lockfile pins the dependency graph. Registry
engine/peer metadata and actual local checks confirm this foundation's
compatibility. A2A, Express, React/Vite, PostgreSQL clients, OpenAI, and Solana
SDKs are deliberately not installed before their integration tasks.

## Commands actually run

| Command/check | Observed result |
| --- | --- |
| `pnpm install` | Created workspace links and the lockfile. |
| `pnpm install --frozen-lockfile` | Passed with no resolution change. |
| `pnpm check` | Type checking, linting, offline tests, and compilation passed. |
| `pnpm test` | 64 passed, 0 failed, 0 skipped; two test files. Builds packages before tests. |
| `pnpm audit` | No known vulnerabilities in the recorded graph at verification time. |
| Independent Python canonical JSON/SHA-256 comparison | Fixture agreement hash matched the golden value below. |
| Final `pnpm check` and `git diff --check` (2026-12-05T13:12:47Z record) | Passed after implementation/documentation updates; 64 tests passed. |
| Repository-visible file validation | 86 local Markdown links/anchors resolved; 96 unique tasks and 8 gates remain unchecked; no trailing whitespace or private-key/API-key pattern matches across 59 files. This is a bounded pattern scan, not a full secrets audit. |

A clean source snapshot, excluding `.git`, `node_modules`, ignored build files,
and private configuration, was copied to
`/tmp/opencode/aetherx-foundation-m9p7p099`. The snapshot had no preexisting
dependencies or compiled output. Frozen installation, standalone tests,
`pnpm check`, and audit all passed there. This is a same-machine clean-source
check using the existing pnpm cache, not a fresh-machine release test.

Golden hash for `agreementFixture()`:

```text
9cfbf7eb8df6133a05fb405fc69428cc9383c2331d86a3b731ec22990ee0c6de
```

The independent comparison used Python `json.dumps` with sorted keys, compact
separators, and UTF-8, then `hashlib.sha256`. The fixture contains no floating
point values. Unicode fixtures separately check RFC 8785 behavior and reject
lone surrogates.

## Review and fixes

Review method: inline code inspection of all new runtime/configuration files,
negative tests, dependency metadata/audit, and clean-source reproduction.
Independent teammate review evidence has not been recorded; the PR merge alone
does not establish who reviewed or what they accepted.

- Initial older Zod pin produced a high-severity audit advisory
  `GHSA-mrhx-c7xc-m3w5`; upgraded to `4.6.7`.
- Initial ESLint pin was deprecated; moved to verified compatible ESLint 10 and
  typescript-eslint versions.
- Initial canonicalize CommonJS typings failed NodeNext type checking; the
  current ESM release passes.
- Zod refinements initially attempted `BigInt` on invalid decimal/exponent
  strings; guarded conversion now rejects them as validation failures.
- Receipt signatures now validate decoded byte length rather than assuming
  every valid 64-byte signature has 87–88 base58 characters.
- Added explicit nested agreement-version rejection and a golden hash fixture.
- Standalone tests now compile workspace dependencies first, preventing stale
  or missing fixture imports.

No unresolved local check failure was observed. pnpm 8 emits Node's
`DEP0169` deprecation warning during installation/audit; no global tool was
upgraded. A future toolchain change belongs to coordinated foundation work.

## Remaining limits and handoff

1. The foundation is merged and shared-branch checks passed. Record Nini's
   foundation code review before acceptance. S1-12 CI review and GitHub runs
   passed, but its sprint prerequisite or explicit early-acceptance exception
   remains pending. All claimed tasks remain unchecked and in review.
2. Confirm S0 team capacity, schedule, full rules, scenario, user feedback, and
   any separate model/Devnet permissions. No requirements or approvals were invented.
3. The first local output contract uses `product-content:v1`, bounded `ka`/`en`
   strings, and decimals `0–9`. These are reviewable foundation choices, not
   proof that the full first scenario or one exact mint has been agreed.
4. Exported JSON Schemas cannot express every custom runtime refinement.
   Consumers must use runtime checks for u64/base58 bounds, Unicode,
   participant binding, deadline ordering, and agreement hashes.
5. Signature verification does not implement registry discovery, durable replay
   checks, user authorization, or record ownership. Persist replay outcomes
   atomically with state changes in later S2 repositories.
6. Domain evidence flags are internal fixture inputs, not grants of authority.
   Durable locked records must supply evidence in real execution.
7. No A2A, model, PostgreSQL, Solana RPC, account, payment, browser, or Compose
   integration was tested. No real model usage, token cost, bilingual quality,
   concurrency, crash recovery, or settlement safety is claimed.
8. Failed payment retry remains disabled in this foundation. The later worker
   must reconcile unresolved attempts and require fresh authorization before
   any permitted replacement.
9. No payment was attempted; there are no unresolved transaction signatures.

## Local A2A fixture integration (S1-08)

**Current merge/completion receipt (2026-12-05T17:04:17Z):** Local Git history identifies `6448876` merged through PR #8 at `730f624`. Fresh `pnpm check` on merged `main` passed all 246 tests, type checks, lint, and build. S1-08–S1-10 are technically complete under SC-06 for their fixture-based task criteria. Durable state, real output, paid work, production startup, non-local protection, and payment remain deferred. The original pre-publication record below is preserved; no new GitHub CI result is claimed.

**Recorded at UTC:** 2026-12-05T16:53:45Z. **Owner:** Giorgi / OpenCode.
**Branch/base:** `giorgi/s1-08-local-a2a` from `25eef38`; changes are uncommitted.
**Approval:** SC-05 records the user's “okay do it” after the explicit local
A2A implementation/dependency/early-work approval question.

### Implementation

- `apps/service-agent/src/local-fixture.ts`: IPv4 loopback HTTP adapter around
  the official `DefaultRequestHandler` and `JsonRpcTransportHandler`; signed
  fixture REQUEST/OFFER/ACCEPT/DELIVER exchange. Quotes are configured synthetic
  tariffs, not model output. Changed price, destination, mint, and product scope
  are rejected before synthetic delivery.
- `apps/service-agent/src/local-fixture-main.ts`: isolated IPC-only launcher.
  Each child creates its own Ed25519 identity; only public pins, a per-provider
  ephemeral bearer credential, and public fixture terms cross IPC.
- `apps/api/src/local-a2a.ts`: official SDK card/client integration; card metadata
  is checked against the existing trusted registry. Exact literal loopback URLs,
  no redirects, bounded strict JSON, two-second client timeouts, signed offer
  verification, deterministic selection, immutable acceptance, and agreement-
  bound fixture delivery.
- `apps/api/local-a2a-demo.mjs`: launches two separate processes with empty
  environments and no inherited Node loader flags; prints PIDs/endpoints and
  secret-free results; terminates both children after each scenario.
- `packages/test-support/src/index.ts`: synthetic mug result fixture.
- Exact SDK `1.3.0` dependency in API/provider manifests; provider fixture support
  is a development dependency. `pnpm-lock.yaml` pins the resolved graph.

### Verification actually run

Node.js `24.14.0`, pnpm `8.15.0`, SDK `1.3.0`, A2A `1.0` JSON-RPC.
Upstream SDK README and installed declaration/implementation files were inspected;
package metadata reports Node >=20. No Express, model, database, or Solana SDK
was added. Actual compile and process tests, not metadata alone, establish this
limited compatibility result.

- `pnpm install --frozen-lockfile --offline`: passed after lockfile update.
- `pnpm check`: type checks, lint, build, and 246 tests passed across six files.
  The prior baseline had 208 tests; this batch adds 38 cases.
- `pnpm audit`: no known vulnerabilities at verification time.
- Final `git diff --check`: passed. Local Markdown link/anchor validation found
  no broken links; tracking validation found 96 unchecked tasks, eight unchecked
  gates, and five unique SC approval records.
- `node apps/api/local-a2a-demo.mjs success`: directly observed two different PIDs
  and ports, signed offers at `"2500000"` and `"3000000"`, provider A selected,
  matching delivery/agreement hash, and `paymentExecuted: false`.
- Automated subprocess tests run all six demo scenarios: success, changed terms,
  no eligible offers, unavailable A with B fallback, corrupted incoming buyer
  signature, and collected-offer signature corruption before selection.
- Boundary tests cover credentials, extension/version requirements, arbitrary
  methods, caller task/context references, response/request size limits, strict
  duplicate keys, timeouts, redirect refusal, endpoint/card identity restrictions,
  exact retries, conflicting IDs/nonces, wrong signing keys, expiry, outer/inner
  message IDs, and changed amount/destination/mint/product scope. After each
  rejected altered acceptance, the original terms still deliver successfully.

### Review and limits

Inline review inspected new runtime code, dependency changes, protocol bindings,
and failure tests. An observed SDK integration issue was fixed: the SDK assigns
task/context IDs internally, so caller references must be rejected before SDK
normalization, not after it. The final retry test requires actual signed
messages; false boolean comparisons cannot pass as retry evidence.

Production API/provider entry points remain disabled. The provider serves one
fixture job per process with bounded temporary retry/replay state. Restart loses
that state; this is not S2 durability or idempotent paid-work execution. Synthetic
delivery is not result-quality acceptance or permission to spend. No payment
key, live model, RPC, wallet, transaction, publication, deployment, or unresolved
payment signature exists in this batch.

S1-08 and local S1-09/S1-10 integration remain IN_REVIEW. S0-06 is Nini's task;
this provides supporting compatibility evidence without claiming its acceptance.
All 96 numbered task and eight gate checkboxes remain unchecked. No GitHub CI
run, commit, push, or main merge was performed.
