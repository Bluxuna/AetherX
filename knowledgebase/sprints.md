# AetherX — Sprints, Tasks, and Progress

**Purpose:** The working backlog and handoff record for the complete hackathon MVP described in the [product concept](aetherx-agentic-payments.md) and [architecture](aetherx-architecture.md).

**Baseline:** The user approved local workspace and protocol/domain foundation work on 2026-12-05. Sprint gates remain unchecked; early foundation work is an explicit dependency exception, not feasibility or integration acceptance.

**Scope:** One personal-agent coordinator, two independent service-agent processes, bounded bilingual content work, user-controlled spending, verified Solana Devnet payments, failure handling, UI, tests, run instructions, and submission evidence.

This covers the full agreed MVP, not a production financial platform. Mainnet, real funds, custom escrow, open marketplaces, reputation systems, and arbitrary third-party-agent compatibility remain out of scope.

## Start Here

1. Read [init.md](init.md) and the relevant architecture sections.
2. Check the [progress snapshot](#progress-snapshot), [activity board](#activity-board), and [blocker register](#blocker-register).
3. Find your assigned task in the [team allocation](#team-allocation), then check its prerequisites and implementation approval.
4. Claim the task on the activity board before changing its implementation.
5. Complete its acceptance condition and the [definition of done](#definition-of-done).
6. Update its checkbox, evidence record, progress snapshot, and change log together.
7. Leave a handoff if any work remains.

Do not start code, dependency installation, wallet setup, external publication, or transactions merely because this file lists them. Obtain authorization for the applicable operation. The original backlog request authorized documentation only. The later “do all this” approval permits the local foundation batch described in the scope-change record, including dependency installation, but not model calls, wallet setup, transactions, pushes, or deployment.

## Tracking Rules

- Task IDs such as `S3-04` are stable. Do not renumber existing IDs when adding work.
- `[ ]` means not done; `[x]` means completed with evidence. For the ten tasks listed in SC-06, completion records verified technical delivery without requiring another Giorgi/Nini approval. This does not record teammate sign-off or accept a sprint gate. Never check a task solely because code was written.
- Unchecked tasks without an activity-board entry default to `TODO`; their owner comes from the team allocation below. Assignment does not mean work has started.
- Each task has one accountable owner. The other teammate reviews it; collaborators are recorded in the activity board or handoff.
- Activity states are `IN_PROGRESS`, `BLOCKED`, and `IN_REVIEW`. Record owner and the latest UTC update there.
- Completed tasks leave the activity board and receive a completion-evidence entry.
- `BLOCKED`, deferred, failed, or partially completed work stays unchecked.
- A sprint is `DONE` only when every required task and its `Sx-GATE` checkbox is accepted.
- Sprint states are `NOT_STARTED`, `IN_PROGRESS`, `BLOCKED`, and `DONE`; the snapshot must reflect current task and gate evidence.
- Reopen a failed completion by unchecking it and adding a change-log entry. Preserve its previous evidence.
- Add newly discovered work with a new ID, acceptance condition, dependencies, and scope approval where needed.
- If approved scope removes a task, retain its ID in a scope-change record. Do not check it as implemented.
- Re-read this file before editing status. Preserve other agents' claims and unrelated updates; do not overwrite the whole board from stale context.
- This is a manually maintained Markdown record, not an automatic tracker or distributed lock.

### Scheduling and Dependencies

Sprints are ordered delivery milestones. Owners are assigned below. Calendar dates, durations, and estimates must be set after capacity and the hackathon deadline are confirmed in `S0-01`; none are invented here.

The default dependency is the previous sprint's accepted gate. Within a sprint, tasks are listed in a suggested build order; a task also requires any components or explicitly named tasks it consumes. Independent documentation, fixtures, and UI mockups may proceed earlier with approval, but they do not prove an integration gate.

The architecture's Gates 0–4 correspond to S0–S4. Architecture Gate 5 spans S5–S6. Architecture Gate 6 corresponds to S7.

## Team Allocation

**Person 0 = Giorgi. Person 1 = Nini.** This table is the source of truth for numbered task ownership. It assigns every existing numbered task exactly once without changing task IDs, acceptance criteria, or completion state.

| Person | Primary responsibilities | Review responsibilities |
| --- | --- | --- |
| Giorgi — Person 0 | Agent protocol, coordinator/backend, AI, authentication, spending policies, result validation, and independent receipt verification. | Review Nini's transaction construction, worker isolation, recovery, UI financial claims, and infrastructure changes. |
| Nini — Person 1 | Workspace/infrastructure, database migrations, payment worker and submission/recovery, dashboard, CI, and release packaging. | Review Giorgi's agreement signatures, authorization, budgets, model containment, and receipt verification. |

`Sx-04–Sx-08` includes every task from 04 through 08 in that sprint. A comma separates distinct assignments.

| Sprint | Giorgi — Person 0 | Nini — Person 1 | Gate coordinator |
| --- | --- | --- | --- |
| S0 | `S0-01–S0-04`, `S0-07`, `S0-11` | `S0-05–S0-06`, `S0-08–S0-10`, `S0-12` | Giorgi |
| S1 | `S1-04–S1-11` | `S1-01–S1-03`, `S1-12` | Giorgi |
| S2 | `S2-02–S2-08` | `S2-01`, `S2-09–S2-12` | Giorgi |
| S3 | `S3-09–S3-11` | `S3-01–S3-08`, `S3-12` | Nini |
| S4 | `S4-01–S4-09`, `S4-12` | `S4-10–S4-11` | Giorgi |
| S5 | `S5-04`, `S5-11` | `S5-01–S5-03`, `S5-05–S5-10`, `S5-12` | Nini |
| S6 | `S6-01–S6-02`, `S6-06`, `S6-08`, `S6-11–S6-12` | `S6-03–S6-05`, `S6-07`, `S6-09–S6-10` | Giorgi |
| S7 | `S7-02–S7-04`, `S7-07`, `S7-11–S7-12` | `S7-01`, `S7-05–S7-06`, `S7-08–S7-10` | Giorgi |

**Allocation baseline:** Giorgi owns 48 numbered tasks; Nini owns 48. These counts are not equal-effort estimates. Rebalance with both teammates' agreement if actual workload or skills differ, and record the change.

Both teammates review every sprint gate. The coordinator collects evidence and updates the gate only after both have accepted it; a coordinator is not the gate's sole implementer or approver.

### Component and Shared-File Ownership

The following paths define editing ownership. App/package boundaries now exist as local skeletons; most integration modules and operational files remain planned. See [foundation evidence](foundation-evidence.md) for implemented behavior.

| Area | Editing lead | Collaboration boundary |
| --- | --- | --- |
| `apps/api/`, `apps/service-agent/`, `packages/protocol/`, `packages/domain/`, `packages/llm/` | Giorgi | Nini supplies infrastructure/provider fixtures and reviews financial/security behavior. |
| `apps/web/`, `apps/payment-worker/`, `infra/`, `.github/workflows/`, bootstrap/preflight scripts | Nini | Giorgi supplies authenticated API contracts and reviews permission/payment behavior. |
| `packages/db/` migrations, roles, work leases, and settlement persistence | Nini | Agree schema and transaction boundaries with Giorgi before changes. |
| `packages/db/` user/job/policy/message/provider repositories and reservation logic | Giorgi | Use Nini's agreed migrations; coordinate shared exports and lock ordering. |
| `packages/solana/` construction, submission, and reconciliation | Nini | Giorgi owns receipt verification and its negative tests; keep separate modules and agree exports. |
| Root manifests, lockfile, runtime configuration, and shared build files | Nini | Giorgi requests dependency changes; only one teammate regenerates the lockfile at a time. |
| `knowledgebase/sprints.md`, `init.md`, architecture/concept updates, and README | Task owner | Coordinate edits; the author of a task PR updates its status/evidence after review, and the gate coordinator updates aggregate state. |

Task ownership means end-to-end accountability, not permission to overwrite another teammate's work. For `S5-06`, Nini owns the approval UI/integration; Giorgi supplies or reviews backend acceptance/authorization changes. For `S2-09` and `S2-11`, Nini implements the payment-side ordering/release boundary together with Giorgi's policy/reservation contracts.

### Two-Person Delivery Order

1. **S0:** Giorgi confirms requirements, scenario, and authorization. After `S0-04`, Nini prepares `S0-05`; A2A/Devnet spikes and Giorgi's model spike can then run independently.
2. **S1:** Nini lands the workspace/configuration foundation first. Giorgi then lands schemas/state contracts before protocol consumers; Nini develops CI and approved UI fixtures in parallel.
3. **S2:** Agree schema, authorization cutoff, and lock order together. Nini lands migrations; Giorgi builds repositories/policies while Nini builds durable work and payment-side boundaries.
4. **S3:** Nini lands transaction construction and durable payment interfaces. Giorgi develops receipt verification/negative tests against fixtures, then both test the actual integrated worker and accounting.
5. **S4:** Giorgi builds live extraction/provider execution. Nini prepares evaluation fixtures and can start assigned S5 UI work against agreed API fixtures; live UI integration still requires its dependencies.
6. **S5:** Giorgi supplies the authenticated event API and integration tests; Nini connects the dashboard and approval/result/receipt views. Merge backend contract changes before dependent UI changes.
7. **S6–S7:** Run cross-review and failure rehearsals together. Nini packages the release and gathers payment/video evidence; Giorgi aligns docs, requirements, team information, and the approved submission.

Early fixture/mock work never completes a live integration task or acceptance gate. Do not bypass sprint dependencies, implementation approval, or unknown-payment restrictions to keep a teammate busy.

### Branch, Review, and Push Workflow

This is the proposed workflow. The first foundation commit and PR #1 merge into `main` are now recorded below; assigning tasks alone does not authorize commits, pushes, PRs, or deployments.

- Use one feature branch per task or explicitly listed, tightly related task group: for example, `giorgi/s1-04-commerce-schemas` or `nini/s3-04-token-transfer`.
- Start from the team's current shared integration branch after checking branch/remote configuration. Do not assume the base branch or remote is named `main` or `origin`.
- Record owner, task IDs, branch, and affected files in the activity board before implementation.
- Make small, scoped commits that reference task IDs. Include implementation, relevant tests, and necessary documentation; never include secrets, payment-key files, or unrelated edits.
- Before pushing, inspect the diff and run the applicable checks. Push only your feature branch to the verified remote after push authorization.
- Open a PR against the verified integration branch; request the other teammate's review. Include task IDs, checks actually run, acceptance evidence, and remaining limitations.
- Push/review transitions a task to `IN_REVIEW`, not `[x]`. Mark complete only after acceptance, merge into the shared branch, and verification there; record the merged commit.
- SC-06 is a bounded exception to the additional approval requirement for its ten already-merged, verified tasks. It does not authorize publication or change the workflow for other tasks.
- Merge prerequisite PRs first. A dependent branch/PR must name its prerequisite and cannot claim integration against missing changes.
- Never force-push the shared branch, overwrite the other teammate's branch, or reset/discard their work. Coordinate conflicts in migrations, lockfiles, schemas, and backlog updates.
- Synchronize current backlog changes before editing them. Preserve the other teammate's claims/evidence and update counts after merge.
- New public publication, hosting, or final submission remains separately authorized; ordinary task assignment does not grant it.

**First handoff:** Giorgi owns `S0-01–S0-04`; Nini waits for build/setup authorization before `S0-05`. Both can discuss constraints and review documents now. No task is marked started merely by this assignment.

## Progress Snapshot

Update this table when tasks or sprint status change. Counts include numbered tasks, currently 12 per sprint; the separate gate is not included. Recalculate counts when tasks are added or approved scope changes.

| Sprint | Goal | State | Completed tasks | Gate accepted | Dates / owner |
| --- | --- | --- | --- | --- | --- |
| [S0](#s0--scope-approval-and-dependency-validation) | Scope, approval, and feasibility | IN_PROGRESS | 4 / 12 | No | Unscheduled / Giorgi |
| [S1](#s1--repository-foundation-and-agent-protocol) | Foundation and signed agent agreements | IN_PROGRESS | 11 / 12 | No | Unscheduled / Giorgi |
| [S2](#s2--persistence-authentication-and-permissions) | Durable jobs and financial permissions | IN_PROGRESS | 1 / 12 | No | Unscheduled / Giorgi |
| [S3](#s3--solana-settlement-and-recovery) | Real Devnet settlement and safe recovery | IN_PROGRESS | 7 / 12 | No | Unscheduled / Nini |
| [S4](#s4--live-ai-and-service-execution) | Bounded AI work and result acceptance | IN_PROGRESS | 0 / 12 | No | Unscheduled / Giorgi |
| [S5](#s5--dashboard-approvals-and-receipts) | Complete user-facing workflow | NOT_STARTED | 0 / 12 | No | Unscheduled / Nini |
| [S6](#s6--security-integration-and-demo-hardening) | Adversarial checks and reliable demo | NOT_STARTED | 0 / 12 | No | Unscheduled / Giorgi |
| [S7](#s7--reproducible-release-and-hackathon-submission) | Reproducible release and submission | NOT_STARTED | 0 / 12 | No | Unscheduled / Giorgi |

The final column names the gate coordinator; individual task owners are defined in the team allocation.

**Current progress (2026-12-05T21:14:34Z):** 23 / 96 numbered tasks complete; 0 / 8 gates accepted. Giorgi: 7 / 48 complete; Nini: 16 / 48 complete (SC-06 completed ten tasks; Nini's SC-07 adds S0-10 and S1-03; S0-05 and S0-06 completed through PR #9; S0-08 through PR #10; S3-02 and S3-04 through PR #14 under SC-11; S2-01 and S3-03 through PR #15 under SC-12/SC-13; S3-05–S3-08 through PR #17 under SC-17–SC-20). These counts are not effort estimates.

**Current verification:** Local `main` and `origin/main` point to `730f62422da3f8cdeb545212b4037c300e893fd6`, the PR #8 merge containing A2A commit `6448876`. `pnpm check` passed on this merged snapshot: strict type checks, lint, build, and 246 tests across six files. SC-06 records the user's request to mark genuinely completed work without additional teammate approval. S1-01–S1-02, S1-04–S1-06, and S1-08–S1-12 are complete; S1-03 startup wiring and S1-07 non-local transport protection remain incomplete. S0 and all gates remain unchecked. No new GitHub CI lookup, commit, push, model call, wallet setup, or payment occurred.

The current progress and completion evidence supersede older IN_REVIEW, uncommitted, approval-pending, and zero-completion statements for these ten tasks. Dated verification, review, publication, and handoff records below remain historical evidence.

**S0 readiness update (2026-12-05T17:08:12Z):** The user requested S0-01–S0-04, S0-11, and review of Nini's S0-10 proposal. [The records below](#s0-readiness-records) contain verified organizer requirements, outstanding team/scenario/scope questions, a target-user walkthrough, and technical review evidence. The official main submission deadline is December 6 at 15:00 local event time; the working timezone interpretation is Asia/Tbilisi (UTC+04:00), not 20:00 when the event ends. Main-track MCP, tool calling, AP2/UCP/ACP simulation, callback, and refund requirements expose gaps in the current plan. No new scope, participant feedback, teammate acceptance, or task completion is invented. Current local `main` is `20cd0f1`, a documentation commit above tested implementation merge `730f624`; application tests were not rerun for this documentation-only update. Counts remain 10/96 tasks and 0/8 gates.

**Current implementation update (2026-12-05T17:20:07Z):** Uncommitted `giorgi/s1-07-pinned-transport` from `20cd0f1` implements the SC-10-approved pinned HTTPS adapter (originally branch-local SC-07) and shared SDK card validation. `pnpm check` passed with 337 tests across seven files (91 new tests), type checks, lint, and build. Existing loopback demos remain passing. DNS/request dependencies are injected for non-local transport tests; no external provider or live TLS endpoint was contacted. S1-07 is IN_REVIEW for implementation, not accepted or merged. Older claims that all non-local protection is deferred are superseded by this implementation evidence; production startup, real provider verification, and infrastructure egress enforcement remain deferred. S0 documentation edits are preserved. Counts were 10/96 tasks and 0/8 gates at this snapshot.

**Current session update (2026-12-05T17:27:27Z):** Uncommitted `giorgi/s2-02-offline-sessions` from `20cd0f1` carries S1-07/S0 work intact and adds the SC-08-approved authentication core. `pnpm check` passed with 421 tests across eight files, including 84 new session tests above the 337-test transport baseline. Credential checks, hash-only session storage, expiry, logout, HttpOnly cookies, Origin checks, and CSRF guards exist behind an injected store. Only tests provide temporary storage; no production routes, PostgreSQL integration, or payment authorization are enabled. S2 is IN_PROGRESS; S2-02 is IN_REVIEW for this offline portion and stays unchecked. S1-07 remains IN_REVIEW. Counts remain 10/96 tasks and 0/8 gates; no dependency change, live service, commit, or push.

**Current HTTP integration (2026-12-05T18:00:51Z):** The same uncommitted branch now includes SC-09 session HTTP handlers and real loopback login/session/logout tests. `pnpm check` passed with 457 tests across nine files; this batch adds 33 HTTP route cases and three actual Node HTTPS DNS-rejection cases above the 421-test baseline. Session handlers enforce strict paths/methods, JSON/body/header limits, body deadlines, no-store responses, and the existing cookie/Origin/CSRF guards. HTTPS rejection tests run Node's real request implementation with injected forbidden DNS and observe the specific DNS rejection error; no remote socket or TLS handshake occurred. S1-07 and S2-02 remain IN_REVIEW, uncommitted, and unchecked; durable storage, production startup, infrastructure controls, and review/merge/acceptance remain pending. Counts stay 10/96 and 0/8.

**Current synchronization (2026-12-05T18:16:39Z):** The user committed/pushed `45f4a7d`, then explicitly approved fetching and merging `origin/main` into this feature branch, resolving conflicts, and verifying locally. Prepared merge parents are `45f4a7dda0a0c0b72950ceae6292191f3851d65f` and PR #9 main `bd455a5004f502293d15b65854a6701cb94b493e`. Nini's S0-10/S1-03 acceptance, spike source, and workspace/lockfile changes are preserved; Giorgi's source/tests and research are preserved. Canonical SC-07 belongs to Nini; Giorgi's colliding branch-local SC-07 is SC-10, with its original ID/date/reference recorded. Frozen installation and `pnpm check` passed (457 tests); the isolated A2A spike passed 11/11. Source preservation, 12/96 task counts, 18 trust acceptances, and ten unique scope IDs were verified. An offline install first failed on missing cached tarballs; normal frozen installation succeeded without regenerating the lockfile. S1-07/S2-02 remain IN_REVIEW and all gates unchecked. This records the verified local merge snapshot before its merge commit; no feature push or GitHub/main merge is performed.

### First Push Readiness

**Updated at UTC:** 2026-12-05T13:35:16Z.
**Status:** The foundation is committed and merged into `main` through PR #1, not a runnable MVP or accepted sprint.
**Branch:** `main`; source branch `giorgi/foundation-protocol`.
**Configured remote:** `origin` = `git@github.com:Bluxuna/AetherX.git`.
**Git evidence:** Foundation commit `26fb8cfaa1b635778d8df6f0b0b40d6567ddb7b5`; merge commit `270251135250195aade80ad3c06c31aac4c4d25d`, committed at 2026-12-05T13:32:43Z. Its message records PR #1 from `Bluxuna/giorgi/foundation-protocol`. The user reported the push; inspected local `main` and remote-tracking `origin/main` both point to the merge. The working tree was clean before this documentation update. No fetch or live GitHub review lookup was performed, so current remote state and Nini's review are not independently verified. This update makes no commit or push.

| Task | Implementation status | Acceptance status |
| --- | --- | --- |
| S1-01 | Implemented: pinned TypeScript/pnpm workspace and strict local commands. | DONE under SC-06; merged-main verification and historical clean-source/review evidence recorded. Also accepted by both teammates at 2026-12-05T16:53:27Z under SC-07. |
| S1-02 | Implemented: knowledgebase-first repository navigation and instructions. | DONE under SC-06; instructions and actual commands verified. Also accepted by both teammates at 2026-12-05T16:53:27Z under SC-07. |
| S1-04 | Implemented: bounded versioned commerce schemas. | DONE under SC-06; merged-main schema and negative tests passed. |
| S1-05 | Implemented: canonical agreement bytes and hashes. | DONE under SC-06; merged-main canonicalization and hashing tests passed. |
| S1-06 | Implemented: Ed25519 identity envelopes and signature checks. | DONE under SC-06; merged-main signature and binding tests passed. |
| S1-07 | Registry merged from `b65c22e`; SC-10 HTTPS adapter in published `45f4a7d` adds connection-time public DNS checks, redirect rejection, shared pinned cards, bounded I/O, and 91 original new tests. | IN_REVIEW; published full check 457 passed. Transport implementation is present; real provider/TLS smoke testing, production wiring, task acceptance, and infrastructure egress restrictions remain deferred. |
| S1-11 | Implemented: guarded fixture-only domain transitions. | DONE under SC-06; merged-main positive/negative state tests passed. Not durable authorization. |
| S0-04 | Partial: local build approval (SC-01) and Nini's A2A/Devnet spike approval (SC-07) recorded; model-call approval for S0-07 is not yet recorded. | IN_REVIEW for the recorded local scope; not accepted. |
| S1-03 | Implemented in `ba23a2b`, merged through PR #4 at `3cf4784`: per-process validation, forbidden-secret rejection, and secret-free readiness. PR/main GitHub CI passed; technical review for Giorgi found no blocking code defect. Apps do not call it yet; dependency connectivity checks are not implemented. | ACCEPTED at 2026-12-05T16:53:27Z under SC-07; app startup wiring and dependency connectivity remain later work (see [Completion Evidence](#completion-evidence)). |
| S1-12 | Implemented in `a829f3d`; merged through PR #2 into `main` at `375dd12`. PR and main GitHub CI runs passed; OpenCode's review for Giorgi is recorded below. | DONE under SC-06; workflow inspected and current merged-main offline checks passed. No new GitHub CI result claimed. Also accepted by both teammates at 2026-12-05T16:53:27Z under SC-07. |
| S1-08 | Independent authenticated fixture providers in `6448876`, merged through PR #8 at `730f624`. | DONE under SC-06 for the task's fixture-based scope; local subprocess and negative tests passed. Production startup is deferred. |
| S1-09–S1-10 | Offline logic merged through PR #5 at `fc22b48`; independent local A2A querying/acceptance integrated through PR #8 at `730f624`. | DONE under SC-06; deterministic selection and immutable terms verified. Persistence, user authorization, and paid execution belong to later tasks. |

**Recorded pre-push verification (2026-12-05T13:16:37Z):** `pnpm check` passed with 64 tests, 0 failures, and 0 skips; type checks, lint, and build passed. `pnpm audit` reported no known vulnerabilities. `git diff --check` passed. A bounded scan of all 59 repository-visible files found no private environment files, generated/private paths, or tested private-key/API-key/GitHub-token patterns. This is not a full security audit. Application checks have not been rerun on merged `main` during this documentation update.

**Merged-main verification on Nini's machine (2026-12-05T13:40:35Z):** On `main` at `a3a02eb` (includes PR #1 merge `2702511`), with Node.js `24.14.0` and pnpm `8.15.0`: `pnpm install --frozen-lockfile` passed without lockfile changes; `pnpm check` passed (type checks, lint, build; 2 test files, 64 tests passed, 0 failed); `pnpm audit` reported no known vulnerabilities. This is shared-branch check evidence only; Nini's code review of the foundation is not yet recorded.

#### S1-12 CI verification and review

**Recorded at UTC:** 2026-12-05T13:48:41Z. This supersedes the earlier uncommitted CI status and the older current-ref statements above.

- Nini's commit: `a829f3d12d3c4102184bb9bba94cc07974a147b8`.
- PR #2 merge: `375dd122653bbdce5a9a6fa0d57cd835801da238`; inspected local `main` and `origin/main` point to this merge. The working tree was clean before this tracking update.
- [PR CI run](https://github.com/Bluxuna/AetherX/actions/runs/47526743368): event `pull_request`, commit `a829f3d`, status `completed`, conclusion `success`.
- [Merged-main CI run](https://github.com/Bluxuna/AetherX/actions/runs/47526760670): event `push`, commit `375dd12`, status `completed`, conclusion `success`.
- Verification method: read-only GitHub Actions API lookup by full commit SHA; both run results were independently retrieved during the review. No workflow was dispatched and no local application tests were rerun.
- Reviewer/method: OpenCode for Giorgi, inline review of `a3a02eb..375dd12`, repository scripts/runtime configuration, and upstream action metadata at all three pinned SHAs. Read-only token permissions, non-persisted checkout credentials, exact runtime versions, frozen installation, offline checks, and timeout/concurrency bounds were inspected. No blocking CI code defect was found.
- Review finding: P2 stale CI status in `sprints.md` and `init.md`. This tracking update replaces the incorrect uncommitted/unrun current claims and preserves historical handoffs.
- Acceptance boundary: S0-GATE remains unchecked, and SC-01 excludes full S1-12 from its explicit early-work exception. The user's “do what is important” authorizes this tracking fix, not an invented sprint dependency exception. S1-12 remains IN_REVIEW pending S0-GATE or explicit early-acceptance approval.

#### Nini's review of `main` at `fc22b48`

**Recorded at UTC:** 2026-12-05T14:41:12Z. **Reviewer:** Nini, with Claude Code. **Scope:** all code and configuration on `main` at `fc22b48` (PR #1–#5): protocol schemas, canonical hashing, signatures, strict JSON, registry, domain transitions, API selection/acceptance, config, test fixtures, CI, and documentation links.

- Checks on `fc22b48`: frozen install, `pnpm check` (197 tests passed), `pnpm audit` (no known vulnerabilities), `actionlint`, local Markdown link/anchor check (0 broken), and all four agreement demo scenarios.
- GitHub CI for PR #5 ([PR run](https://github.com/Bluxuna/AetherX/actions/runs/47530694153)) and merged `main` ([main run](https://github.com/Bluxuna/AetherX/actions/runs/47530706941)) passed.
- Follow-up hardening on branch `nini/review-main` (no wire-format change):
  - Signed envelopes may live at most 10 minutes (`MAX_ENVELOPE_LIFETIME_MS`), bounding reuse until durable replay checks exist (S2-06).
  - `assertEnvelopeMatchesAgreement` binds request, offer, acceptance, delivery, and receipt envelopes to an accepted agreement: sender/recipient direction, job/version (requests by content), exact request and offer terms, agreement hash, delivery input hash/schema/product, and exact receipt payment terms.
  - Strict JSON parsing accepts exactly 32 nesting levels, matching the README (`MAX_JSON_DEPTH`).
  - Fixture selection policy requires `perJobCap <= totalBudget`.
  - API agreement tests and the terminal demo moved to `apps/api/tests/` and `apps/api/demo-agreements.mjs`; Vitest and the test tsconfig now include `apps/*/tests`.
  - CI cancels superseded runs only for pull requests; push runs use one concurrency group per commit, so queued `main` commits are not dropped.
  - Receipt `slot` is bounded by u64, and `selectionScenarioFixture` drops clock milliseconds so its timestamps stay valid.
  - A second, independent review pass confirmed and closed gaps in the new binding helper (offer/request content, delivered product), CI queued-run cancellation, slot bounds, and fixture timestamps.
- Result on the branch: `pnpm check` passed with 208 tests; demos and `actionlint` passed.
- Acceptance boundary: review does not accept tasks; S0-GATE or an explicit early-acceptance exception is still required.

**Publication receipt (recorded 2026-12-05T15:11:16Z):** The user committed and pushed `nini/review-main` (`439b08d`, then `ad6b9c0bb0b515f7810e7390035a6befce845428`). PR #6 merged at 2026-12-05T15:04:21Z as `7e9956ba9fa26d089ab1f22a237e33e9f64d304e`; local `main` points to it. Read-only GitHub API lookup: [PR CI](https://github.com/Bluxuna/AetherX/actions/runs/47533959221) (`pull_request`, `ad6b9c0`) and [main CI](https://github.com/Bluxuna/AetherX/actions/runs/47534065140) (`push`, `7e9956b`) both completed with success. The lookup showed no GitHub review on PR #6. This supersedes the "not run on GitHub" statements in earlier rows.

**Next acceptance steps:** Giorgi reviews the merged follow-up, especially the RECEIPT direction (buyer → provider) and request binding by content in `assertEnvelopeMatchesAgreement`. Keep all task and gate checkboxes unchanged until acceptance; merge alone does not satisfy the definition of done. The original pre-push readiness and handoff remain preserved in the evidence document and historical handoff rows.

**Database decision:** The current foundation needs no database. PostgreSQL remains planned for durable permissions, concurrent reservations, replay handling, and payment recovery in S2. Deferring database setup for the current offline foundation does not remove those tasks or approve database-free payment execution.

#### S1-09–S1-10 offline agreement demo

**Recorded at UTC:** 2026-12-05T14:13:21Z. **Owner:** Giorgi.
**Branch:** `giorgi/s1-09-s1-10-offline-agreements`; originally uncommitted, later published as `0ed0eaf`.
**Base:** locally inspected registry PR #3 merge `16342f5`.

SC-04 permits signed fixture-offer selection and immutable acceptance before
S0-GATE. The terminal runner (now `apps/api/demo-agreements.mjs`; originally `packages/test-support/demo-agreements.mjs`)
demonstrates success, no eligible offers, wrong signatures, and changed terms.
It does not dispatch work or start providers/API/payment services.

Fresh `pnpm check` passed with 165 tests (62 new cases), strict type checks,
lint, and build. The changed-price scenario was also run directly: `"4000000"`
was blocked against the accepted `"2500000"` despite a `"5000000"` cap.
This is acceptance-layer evidence, not signing-boundary verification or full
S0-03/S1-09/S1-10 acceptance. See
[implementation evidence](foundation-evidence.md#offline-agreement-selection-and-acceptance-s1-09s1-10)
and [run instructions](../README.md#run-the-offline-agreement-demo).

Next: Nini reviews the offline batch; later authorized S1-08 transport integrates
two independent A2A providers. Keep all task/gate checkboxes unchanged.

#### S1-03 configuration review and feature synchronization

**Recorded at UTC:** 2026-12-05T14:24:48Z.

- Nini's config commit `ba23a2b5c8d2d4e9ffbe0a9c6f20a821568bf17f` is merged
  through PR #4 at `3cf47844760be6463d96d6426b400c9513104331`.
- Independently retrieved [PR CI](https://github.com/Bluxuna/AetherX/actions/runs/47529300609)
  and [main CI](https://github.com/Bluxuna/AetherX/actions/runs/47529317659)
  both report completed/success for those exact commits.
- OpenCode reviewed the implementation for Giorgi: per-process required/
  forbidden variables, error/report redaction, Devnet literals, placeholder
  rejection, CLI exit codes, tests, and manifest/lockfile consistency.
  No blocking code defect was found; stale IN_PROGRESS/publication tracking
  was identified and corrected. Startup wiring/connectivity remain deferred.
- The user published Giorgi's agreement batch as `0ed0eaf`. This correction
  integrates fetched `origin/main` at `3cf4784` into the feature branch, not
  the feature into `main`. Actual Git merge found conflicts in `init.md` and
  `sprints.md` that an earlier read-only dry-run missed. Both histories were
  preserved; Nini keeps SC-03, Giorgi's agreement approval is now SC-04.
- `pnpm install --frozen-lockfile --offline` passed with no lockfile changes.
  Combined `pnpm check` passed with 5 test files and 197 tests: original 103
  foundation/registry cases, 32 config cases, and 62 agreement cases.
- The correction's commit/push and feature PR CI are pending at this record.
  A read-only PR lookup found no open PR for this feature branch. Nini's
  agreement review remains pending. No main merge or task/gate acceptance.

**Publication receipt (2026-12-05T14:26:18Z):** Committed and pushed
`78832ff224cbad0fea08a7395364f69bdd9a7699` to
`origin/giorgi/s1-09-s1-10-offline-agreements`. Its parents are the published
agreement commit `0ed0eaf` and config merge `3cf4784`; both histories are
preserved without force-push. Final pre-push `pnpm check` passed with 197 tests;
103 local Markdown links, 96 unchecked tasks, 8 unchecked gates, and 4 unique
approval IDs were verified. This receipt supersedes the pending correction
publication statements above. Feature PR CI and Nini's review remain pending.
Both `main` and `origin/main` remain at `3cf4784`. No main merge or acceptance.

## Activity Board

Add a row when claiming an unchecked task. Remove the placeholder row when the first real entry is added.

| Task ID | Status | Owner / agent | Updated at UTC | Branch / files | Next action or blocker |
| --- | --- | --- | --- | --- | --- |
| S2-09 | IN_REVIEW | Nini / Claude Code | 2026-12-05T21:14:34Z | `nini/s2-09-authorization-ordering` from `main` at `ce36de0`; `packages/db/migrations/0006_signing_authorization.sql`, `packages/db/src/authorization.ts`, `packages/db/tests/authorization.test.ts`, `seedValidatedJob`, `apps/payment-worker/tests/authorization.test.ts`, [persistence evidence](persistence-evidence.md#s2-09--authorizationrevocation-ordering); uncommitted | Under SC-21: the signing authorization (`aetherx.authorize_signing`, API role only) and revocation are serialized on the policy row lock; whichever commits first decides; revocation is permanent and recalls nothing past the cutoff. Complete on merge. |
| S4-02–S4-07 (offline integration portions) | IN_REVIEW | Giorgi / OpenCode | 2026-12-05T20:29:17Z | Uncommitted `giorgi/s4-01-azure-deepseek-client`; API extraction/quote wiring, provider model execution, protocol helpers, workspace links and tests | SC-16 offline integration implemented. `pnpm check` 683 passed, 12 DB skips. See integration evidence. No new live calls or paid execution; durable permissions, persistence/recovery, production startup and full task acceptance remain pending. |
| S0-07 | IN_REVIEW | Giorgi / OpenCode | 2026-12-05T20:20:50Z | `giorgi/s4-01-azure-deepseek-client`; `packages/llm/src/smoke.ts`, `smoke.mjs`, tests and [live evidence](foundation-evidence.md#successful-azure-model-smoke-s0-07) | One SC-15 Azure request passed: strict bilingual JSON, 2002 ms, 100 input / 87 output tokens. Full check 641 passed, 12 DB skips. Human quality, underlying snapshot and acceptance/merge remain pending. One-request allowance consumed. |
| S4-01 | IN_REVIEW | Giorgi / OpenCode | 2026-12-05T20:11:57Z | Uncommitted `giorgi/s4-01-azure-deepseek-client` from `main` at `266e4d7`; `packages/llm`, `packages/config`, `.env.example`, tests and docs | SC-14 offline client implemented; `pnpm check` 632 passed, 12 DB tests skipped. See foundation evidence. User adds Azure key later. Live S0-07, integration, review/merge and gates remain pending. |
| S2-02 | IN_REVIEW | Giorgi / OpenCode | 2026-12-05T18:16:39Z | Published `45f4a7d` on `giorgi/s2-02-offline-sessions`; locally verified merge snapshot with PR #9 main `bd455a5`; sessions.ts, session-routes.ts, session tests and docs | SC-09 local integration and combined snapshot check 457 passed. Local synchronization does not accept the task or merge into GitHub main. Production startup and durable storage remain deferred. |
| S0-01 | BLOCKED | Giorgi / OpenCode | 2026-12-05T17:08:12Z | `main` at `20cd0f1`; `knowledgebase/sprints.md`, `init.md`; documentation update uncommitted | Organizer deadline verified; actual skills, available hours, and team registration details remain unknown. Record answers before scheduling sprints. |
| S0-02 | IN_REVIEW | Giorgi / OpenCode | 2026-12-05T17:08:12Z | `main` at `20cd0f1`; [official requirements mapping](#s0-02-official-requirements-mapping) | Main and Solana rules mapped from official pages. Resolve MCP/tool-calling/commerce-standard/callback/refund gaps, participant eligibility, and separate Solana deadline. No compliance or scope change claimed. |
| S0-11 | BLOCKED | Giorgi / OpenCode | 2026-12-05T17:08:12Z | `main` at `20cd0f1`; [target-user walkthrough](#s0-11-target-user-walkthrough) | Walkthrough and observable test prepared. Need an actual target-user participant and feedback; founder/agent reasoning is not customer validation. |
| S0-09 | BLOCKED | Nini / Claude Code | 2026-12-05T18:57:03Z | `nini/s0-09-stack-pin` from `main` at `dad606a`; [stack-pins.md](stack-pins.md), architecture §2 pointer, `init.md`, `spike-evidence.md`, README, this file | Runtime, package, protocol, and Solana versions pinned with tested/spike-only/assumed labels; seven architecture changes recorded; `pnpm audit` clean. Blocked only on the model choice: S0-07 (Giorgi) has not run and model calls are not authorized. |
| S0-03 | IN_REVIEW | Giorgi / OpenCode | 2026-12-05T17:08:12Z | Scenario proposal originally `b65c22e`, included in `main` at `20cd0f1`; sprints/index | Exact mug facts, prices, budget, five-/ten-minute deadlines, cheapest-provider rule, and changed-price failure are presented for explicit confirmation. The request to work on the task is not confirmation of every term. |
| S0-04 | IN_REVIEW | Giorgi / OpenCode | 2026-12-05T17:08:12Z | [Permission record](#s0-04-next-scope-and-permission-record), updated scope records | SC-01/SC-08–SC-10 record Giorgi's approved offline work; Nini's SC-07 separately records her A2A/Devnet spikes. Model calls remain unauthorized; no blanket future live-operation approval. |
| S1-07 | IN_REVIEW | Giorgi / OpenCode | 2026-12-05T18:16:39Z | Published `45f4a7d` on `giorgi/s2-02-offline-sessions`; locally verified merge snapshot with PR #9 main `bd455a5`; provider-transport.ts, local-a2a.ts, transport tests and docs | SC-10 transport and SC-09 integration: 94 transport cases; combined full check 457 passed. Real provider/TLS smoke, startup, infrastructure egress, and task acceptance remain deferred. |
| Review follow-up (remaining S1-03/S1-07 scope) | IN_REVIEW | Nini / Claude Code | 2026-12-05T17:04:17Z | `ad6b9c0`, PR #6 merge `7e9956b`, included in `main` at `730f624` | Historical review evidence retained. SC-06 removes additional teammate approval as a blocker for completed tasks, but does not finish startup wiring or non-local transport protection. |

## S0 — Scope, Approval, and Dependency Validation

**Entry:** Product and architecture documents are available. No implementation authorization is assumed.

**Suggested contributors:** Product lead and technical lead; these are roles, not assigned people.

**Read:** Architecture §1, §2, §10, and Gate 0; product concept §2, §4, §11–13.

- [ ] **S0-01 — Confirm team and schedule.** Done when team members, technical strengths, available time, hackathon deadline, and sprint dates/owners are recorded without guesses.
- [ ] **S0-02 — Confirm all hackathon requirements.** Done when main GAIA requirements, Solana eligibility, submission format, English language, and test-fund restrictions are mapped to the release checklist.
- [ ] **S0-03 — Freeze the first user scenario.** Done when the product brief, two provider offers, output schema, selection rule, delegation limits, and visible failure scenario are agreed; document assumptions requiring user validation.
- [ ] **S0-04 — Record permission to begin implementation.** Done when explicit approval identifies the allowed build scope, dependency/setup work, model use, and Devnet test operations. Record the approval reference; this backlog request is not that approval.
- [x] **S0-05 — Prepare isolated integration spikes.** Depends on `S0-04`. Done when minimal reproducible spike setup and secret-safe configuration are available, with no unapproved changes to product scope.
- [x] **S0-06 — Prove independent A2A communication.** Depends on `S0-05`. Done when two separate processes exchange structured messages/tasks using a compatible SDK version and the evidence identifies both endpoints.
- [ ] **S0-07 — Prove the model dependency.** Depends on `S0-05`. Done when an available model returns the required bilingual structured output and refusal/error paths are identified; record quality observations, model ID, and usage.
- [x] **S0-08 — Prove Devnet token settlement.** Depends on `S0-05`. Done when a checked test-token transfer with an agreement-reference memo succeeds and its network, asset, amount, recipient, and signature are verified.
- [ ] **S0-09 — Pin the chosen stack.** Depends on `S0-06`–`S0-08`. Done when compatible runtime/package/protocol versions, model choice, and any architecture changes are documented; distinguish tested compatibility from assumptions.
- [x] **S0-10 — Agree trust and revocation boundaries.** Done when backend-enforced custody, signing-authorization cutoff, uncertain-payment handling, result-quality limits, and post-delivery provider risk are explicitly accepted.
- [ ] **S0-11 — Validate the coordination problem.** Done when a user-approved workflow walkthrough identifies the manual relay removed by the MVP and an observable pass/fail test; record actual feedback or mark unavailable validation as an unresolved assumption.
- [ ] **S0-12 — Assemble feasibility evidence.** Depends on `S0-01`–`S0-11`. Done when spike outputs, Devnet verification, approvals, scope decisions, and remaining risks are referenced from the evidence/change records.

### S0 readiness records

**Recorded at UTC:** 2026-12-05T17:08:12Z. **Owner:** Giorgi for S0-01–S0-04 and S0-11; Nini remains accountable for S0-10. This is a documentation/research/review batch, not completed feasibility or authorization. The user asked to perform these tasks; missing personal facts and risk decisions are not inferred from that instruction.

#### S0-01 Team and schedule record

| Person | Verified assignment | Actual strengths | Available work windows |
| --- | --- | --- | --- |
| Giorgi / Person 0 | Protocol, coordinator/backend, AI, permissions, receipt verification | Not supplied; assignment is not evidence of skills | Not supplied |
| Nini / Person 1 | Infrastructure, migrations, payment worker/recovery, dashboard, CI | Not supplied; assignment is not evidence of skills | Not supplied |

- Organizer: GAIA; event: December 5–6, 2026; venue: University of Georgia; team size: 2–5. The two recorded contributors meet the numerical minimum, but registration/attendance eligibility is not verified.
- Official main submission deadline: December 6, 2026, 15:00 local event time. Use Asia/Tbilisi (UTC+04:00) as the working interpretation; this is `2026-12-06T11:00:00Z`. Confirm any organizer-specific timezone change.
- The Georgian agenda lists December 5, 10:30–21:00, and December 6, 11:00–20:00. The English page lists older 11:00–20:00 hours for both days; use the detailed Georgian agenda for planning. Event end is not submission deadline.
- Proposed internal checkpoints, not agreed work commitments: December 6 at 13:00 feature freeze, 14:00 evidence/video ready, 14:30 final submission review, all Asia/Tbilisi. These leave a buffer before 15:00 but do not establish feasibility.
- Sprint owners remain those in the allocation table. Sprint dates stay unscheduled until both people supply skills and actual available hours. Do not compress all remaining tasks into invented estimates.
- Required answers: each person's strongest areas, exact remaining availability, registered team identity/eligibility, and whether a mentor/organizer has supplied a different deadline.

#### S0-02 Official requirements mapping

Sources retrieved read-only during this batch:

1. [GAIA Georgian organizer page](https://www.aiassociation.ge/ai-hackathon), including its Task, Submission, and Solana tab content. The Markdown rendering exposed only the selected agenda; the hidden tab HTML was also inspected.
2. [GAIA English page](https://www.aiassociation.ge/en/ai-hackathon), used to identify the older schedule discrepancy, not to override the detailed Georgian requirements.
3. [Official Superteam Earn Solana listing](https://superteam.fun/earn/listing/solana-track-gaia-national-ai-hackathon-2026/).

| Official requirement | Release/task mapping | Verified status or gap |
| --- | --- | --- |
| Agentic payments/AI e-commerce with autonomous action, user limits, and manipulation protection; teams may choose one or more directions | S0-03, S0-11, S2, S4, S5-06, S6 | Product direction fits Mandates & Human Control and Agent Security & Red-Teaming. Exact selection and real-user evidence remain unconfirmed; live workflow is not implemented. |
| Modern LLMs with tool calling and agentic workflows | S0-07, S4-01–S4-03, S4-12 | Live model access unverified. Current plan emphasizes structured extraction; tool calling is not implemented and needs explicit design/scope treatment. |
| Model Context Protocol (MCP) | S0-02, S0-09, S7-04 | Not implemented or covered by current backlog acceptance conditions. A2A alone is not MCP. Requires an approved follow-up or organizer clarification. |
| At least one commerce/payment standard: AP2, UCP, or ACP simulation | S0-02, S0-09, S7-04 | Custom AetherX/A2A extension does not prove any listed standard. No compatibility claim is made; scope/design decision required. |
| Independent control component and mandatory human-in-the-loop; audit log | S2-04, S2-09–S2-10, S5-06, S6-08 | Planned boundaries exist; production control, approval, and durable audit events are not implemented. |
| Successful and rejected payments, callbacks, and refunds | S3, S6-10, S7-03–S7-04 | Success/rejection/reconciliation are planned. Callback and refund behavior are not mapped to implemented modules; refunds conflict with the current no-refunds MVP boundary. Obtain organizer clarification or approve a scoped change; do not claim exemption based only on chosen direction. |
| Sandbox payments only; no real money, real card data, or Production API keys | S0-04, S0-08, S3, S6-07 | Project forbids mainnet/real funds and proposes test-only Devnet. Update (2026-12-05T18:43:34Z): S0-08 used only Devnet test SOL and an original test token (PR #10); no real funds. Clarify the meaning of “Production API keys” before live model calls; do not assume a normal paid model credential is allowed. |
| No pre-hackathon project, ready-made full-solution commerce toolkit, or fixed-script chatbot | S0-02, S7-11 | Repository development history and team eligibility need confirmation. Current synthetic fixtures are not sufficient dynamic agent behavior for the final submission. |
| Main selection submission by December 6, 15:00: public GitHub/README and two-minute video | S7-02, S7-04, S7-09–S7-12 | Main submission form is on the GAIA page, filled by team leader. Video may use unlisted YouTube or link-accessible Drive; presentation and online demo URL are optional. Publication/submission remain separately authorized. |
| Main form answers in Georgian: problem ≤150 words; solution ≤200; technical solution ≤200; security/control ≤150; optional jury notes ≤100 | S7-07, S7-11–S7-12 | Main Georgian form is separate from the Solana English package. Prepare both; do not apply English-only wording to the main form. Required team names/emails must come from participants and need not be stored in public docs. |
| README: stack/models/protocols/design, architecture/tradeoffs/errors/scaling, setup/run, AI role, and real versus mock | S7-02–S7-04 | Current README honestly documents local fixtures. Full-system instructions and implementation evidence remain future work. |
| Finalist presentation: ten minutes including Q&A, live full flow, sandbox payment verification, and a failure case | S4-12, S6-10, S7-09 | Not yet implemented. Main judging covers business/Georgian context, design/modern agents, and security/stability. |
| Solana: functional meaningful integration; at least one verifiable Devnet operation and AI interaction; test funds only; main GAIA technical compliance | S0-08, S3-12, S4-12, S7-08, S7-11 | Update (2026-12-05T18:43:34Z): S0-08 recorded one verifiable Devnet transfer with agreement memo ([Explorer](https://explorer.solana.com/tx/3PTfSvwTMLidcCqKNEoqN961gyhpK2ubCo1EMwx2emuQE97zUPcqavbSPXtGB9R6zMYPUPU5aB1WW1Zoq6erBAtt?cluster=devnet)); the AI interaction is still missing. Custom smart contract and fully on-chain app are not required; wallet/balance/payment-button-only demos are insufficient. Main technical gaps also affect Solana eligibility. |
| Separate Solana submission on Superteam Earn, in English, with overview, working MVP, Solana explanation, public source/README/architecture/run instructions, failure video, Devnet proof, team/contributions | S7-02–S7-04, S7-07–S7-12 | Listing identified; GAIA participation and Georgia-region eligibility are not verified. A separate numeric Solana submission deadline was not visible in the fetched listing; December 7 is winner announcement, not a submission deadline. Confirm with sponsor and target the earlier main deadline meanwhile. |
| Solana judging: 30% integration, 25% execution, 20% innovation/commercial potential, 15% security/reliability, 10% experience/presentation | Product §12, S7-07, S7-09 | Weights match the product concept. The listing disagrees internally on prize splits (header 700/500/300; body 750/450/300 USDG); do not use rewards to infer rules or deadlines. |

**Decision required:** The rules are now located and mapped, but the current plan is not fully compliant. Keep S0-02 in review until scope gaps, ambiguous credential/sandbox wording, eligibility, and the separate track deadline are resolved. No product scope was changed, so the English and Georgian product concepts remain unchanged; their missing main-track coverage is explicitly flagged here.

#### S0-04 Next scope and permission record

**Authorized by the present request:** local documentation edits, read-only public rule research, technical review of the trust proposal, preparation of confirmation questions, and a written walkthrough. No target-user message is sent externally.

**Proposed next implementation, awaiting explicit approval:** finish Giorgi's S1-07 transport boundary with pinned endpoint/identity/card checks, DNS/SSRF restrictions, redirect rejection, bounded requests, and negative tests using injected DNS/fetch and isolated local fixtures. Coordinate dependency/config changes with Nini. Do not contact non-local providers or add MCP/commerce-standard/refund behavior without an approved plan.

| Operation | Current permission | Information needed before authorization |
| --- | --- | --- |
| New S1-07 code and dependency changes | Proposed only; current request specifies the permission record, not implementation | Approved plan, exact offline scope, affected files/dependencies, and early-work exception |
| Live model spike S0-07 | Not authorized | Organizer credential clarification, provider/model, approved demo inputs, call count, maximum cost, and secret-safe configuration |
| Wallet/test-mint setup or Devnet transfer S0-08 | Authorized later under SC-07 (Nini's spike) and completed in PR #10 (2026-12-05T18:43:34Z update) | Nini's approved setup plan, test-only network/asset/accounts, fee allowance, transfer cap, and Giorgi's verification scope |
| External target-user contact | Not authorized | User-supplied participant, consent, contact method, and exact message |
| Commits, pushes, public publication, deployment, submission | Not authorized by this batch | Separate explicit operation approval |

Mainnet and real funds remain prohibited. Approval to write a scope proposal is not spending authorization.

#### S0-11 Target-user walkthrough

**Participant:** not supplied. **Consent and actual feedback:** unavailable. This is a prepared walkthrough, not an interview or customer-validation result.

1. Ask a Georgian small-business owner how they currently obtain bilingual product descriptions: who prepares the brief, finds a supplier, forwards terms, approves cost, checks output, and pays.
2. Present the proposed mug example and budget. The coordinator gets two independent quotes, chooses the cheapest eligible provider, freezes terms, receives bilingual output, validates it, and pays only through the separate authorized verification path.
3. Present an injected changed price from `"2500000"` to `"4000000"` under the same `"5000000"` cap. The expected behavior is rejection of changed accepted terms, not silent approval.
4. Explain that structural validation can still accept poor translations, the backend/operator is trusted, revocation cannot recall an authorized payment, and providers have no escrow guarantee.
5. Ask which manual relay step disappears, whether the owner would delegate this task, whether automatic payment after structural checks is acceptable, and what would prevent adoption.

**Observable technical test:** start with one brief and a fixed policy; two providers exchange messages without human forwarding; only the selected provider delivers; a validated result leads to exactly one independently finalized permitted payment; changed terms produce no changed-term payment signature. Current fixtures demonstrate only the local communication/selection/acceptance/synthetic-delivery subset.

**User-validation pass condition:** an actual participant identifies at least one current manual relay step removed and explains why the workflow is useful, with objections and responses recorded honestly. If no such workflow or participant is available, retain the demand assumption and blocker B-07. Founder preference or an AI-generated persona is not customer evidence.

#### S0-10 Technical review evidence

Review scope: `trust-boundaries.md`, architecture §4–§7, product scope, and current configuration/domain/selection/acceptance/participant-binding code on `main` at `20cd0f1`. Reviewer: OpenCode for Giorgi; this is not Giorgi's or Nini's acceptance.

- **S0-10-R1 (P2):** The proposal claimed config “refuses to start” processes, but production entry points do not call `loadConfig`. Corrected the implemented claim to validation-time rejection; startup wiring remains S1-03.
- **S0-10-R2 (P2):** Unqualified policy rechecks “immediately before signing” could contradict the durable revocation cutoff. Clarified that current policy/revocation checks occur in the serialized authorization path before the cutoff; exact transaction/accepted-term checks still precede signing, and later revocation does not retrospectively cancel authorization.
- TB-1–TB-6 and TB-9 align with the documented financial/security boundaries. TB-7 remains an explicit automatic-payment/quality-risk choice; TB-8 remains explicit provider non-payment risk. Neither can be accepted on a person's behalf.
- Main-track callback/refund requirements may require a later boundary revision. This review does not silently introduce refunds, escrow, or disputes.
- Verification at the original review: static source/document comparison only; no new application test, live model, database, wallet, or transaction. That snapshot lacked the acceptance record; synchronization now preserves Nini's SC-07 acceptance of both TB columns without treating this review as new risk acceptance.

### S0-03 First demo scenario

**Recorded at UTC:** 2026-12-05T13:52:21Z. **Owner:** Giorgi. **Status:** IN_REVIEW; scenario proposal, not an implemented or accepted workflow.

**Direction reference:** After the agent proposed this scenario, the user said “do which is important to do.” This authorizes recording the single S0-03 proposal. It does not establish explicit agreement to every sample term or grant spending authority. Confirm the terms below and obtain Nini's review before acceptance.

#### Brief and output

The sample user is a small-business owner requesting Georgian and English descriptions of a handmade ceramic mug: 300 ml, blue glaze, dishwasher-safe. These are non-sensitive demo facts, not verified claims about a real product.

> Prepare Georgian and English descriptions for this handmade ceramic mug. You may spend no more than 5 Devnet test tokens on this service.

Use `serviceId: product-content`, `productId: ceramic-mug`, `outputSchemaVersion: product-content:v1`, and `acceptanceRules: bounded-bilingual-content:v1`. The existing output contract has exactly `productId`, `ka`, and `en`; each language field is nonblank Unicode with at most 4,000 characters. The result must bind to the accepted job, provider, offer version, agreement hash, and input hash. Structural checks do not prove language accuracy or commercial quality; human quality evaluation remains S4 work.

#### Offers and deterministic selection

| Proposed provider | Proposed price in base units | Scope |
| --- | --- | --- |
| `provider-a` | `"2500000"` | One Georgian description and one English description for the sample product |
| `provider-b` | `"3000000"` | Identical service, output contract, and delivery deadline |

Prices assume one test mint with 6 decimals. This is a fixture convention, not verified Devnet configuration. Pin the same network, mint, decimals, and token program for both offers before comparing amounts.

Filter offers against the request, pinned provider identity/capability, approved asset and destination, deadline, and user policy. Compare canonical base-unit amounts using `bigint`. Choose the cheapest eligible offer; break equal-price ties by ascending provider ID using ordinal comparison, not locale-dependent sorting. With both sample offers eligible, select `provider-a`. If none qualifies, stop without dispatching paid work. Only the selected provider executes the accepted service.

#### Delegation and deadlines

- Total budget and per-job cap: `"5000000"` base units of the same test mint.
- Allow only `product-content`, the two configured providers, and their separately approved destination accounts. Model output cannot grant these permissions.
- Freeze the absolute UTC delivery deadline at request creation plus 5 minutes; freeze payment expiry at request creation plus 10 minutes. These are proposed demo targets, not measured latency guarantees.
- The proposed policy validity ends at payment expiry. Expired or revoked policy blocks new signing authorization through the later serialized authorization path.
- Reserve budget before dispatching paid work. Validate delivery independently before payment authorization, and treat payment as settled only after independent finalized receipt verification.
- Changed terms require a new offer, acceptance, and explicit authorization. Being below the total budget does not authorize changing an existing agreement.
- Revocation cannot recall an already authorized transaction. Keep pending/unknown-payment reservations; never trigger blind repayment.

#### Required visible failure

After accepting `provider-a` at `"2500000"`, inject a request for `"4000000"` against that same accepted version. Label this as an injected changed-terms case.

**Pass condition:** the signing boundary rejects the mismatch, creates no signature for the changed terms, and explains that new acceptance/authorization is required. The cap remains `"5000000"`; the rejection proves agreement binding rather than merely an over-budget check. Do not overwrite the accepted bytes or automatically approve the changed price.

The successful demo target remains independent provider coordination, validated bilingual output, and one verified Devnet settlement without manual message copying. This document is not evidence that those features work. The separate uncertain-RPC demo remains in the existing product/release scope; it is not implemented by this task.

#### Remaining assumptions and acceptance

- Confirm the sample facts, prices, budget, deadlines, and selection rule with the user and Nini.
- Actual provider endpoints, identity keys, mint, decimals, buyer/source accounts, provider destinations, and fee funding remain unprovisioned or unverified. Do not invent public keys or treat existing fixture addresses as usable accounts.
- Model access, bilingual quality, SDK compatibility, real-user feedback, and hackathon requirements remain unresolved S0 dependencies.
- This scenario instantiates the existing bilingual product-content scope; it does not change either product-language document or approve additional features.
- Verification performed: static comparison with `packages/protocol/src/schemas.ts` and product/architecture agreement, identity, and authorization rules. No model call, database operation, wallet setup, transaction, or application test run occurred.
- Keep S0-03 unchecked until its exact terms are confirmed, reviewed, merged, and recorded under the definition of done. No other task is started by this update.

### S0-10 Trust and revocation boundaries

**Recorded at UTC:** 2026-12-05T15:11:16Z. **Owner:** Nini. **Status:** ACCEPTED at 2026-12-05T16:53:27Z (PR #7 merge `25eef38`; SC-07).

The proposal is in [trust-boundaries.md](trust-boundaries.md). It covers the five required boundaries: backend-enforced custody, the signing-authorization cutoff, uncertain-payment handling, result-quality limits, and post-delivery provider risk. Each one separates what offline code enforces today, the backlog task that will enforce it, and what is not guaranteed. Its acceptance table lists nine decisions (TB-1–TB-9) for Giorgi and Nini.

- Verification performed: static comparison with architecture §4, §6, §7, §8.3 and §14, product concept §7, §8 and §11, the cited backlog task text, and current code (`packages/config` profiles, `packages/domain` transitions, `apps/api` acceptance/selection, `assertEnvelopeMatchesAgreement`). No model call, database operation, wallet setup, or transaction.
- The document restates existing product and architecture boundaries; it does not change product scope, so the Georgian concept needs no update.
- Both teammates accepted TB-1–TB-9; the document was merged through PR #7 ([PR CI](https://github.com/Bluxuna/AetherX/actions/runs/47543659051), [main CI](https://github.com/Bluxuna/AetherX/actions/runs/47543671331) passed).

### S0 Acceptance Gate

- [ ] **S0-GATE — Feasibility and authorization accepted.** All S0 tasks pass, scope is bounded, and the three dependency spikes are reproducible. Block rather than invent compatibility or approval.

## S1 — Repository Foundation and Agent Protocol

**Entry:** `S0-GATE` accepted.

**Suggested contributors:** Backend/protocol lead and tooling contributor.

**Read:** Architecture §3–5, §11, and Gate 1.

- [x] **S1-01 — Scaffold the TypeScript workspace.** Done when the approved app/package boundaries, pinned dependencies, lockfile, strict type checking, linting, and test commands work from a clean setup.
- [x] **S1-02 — Add repository navigation for coding agents.** Done when approved repository instructions point to `knowledgebase/init.md` and this backlog, explain actual commands, and do not overwrite existing user instructions.
- [x] **S1-03 — Define secret-safe configuration and health checks.** Done when startup validates required configuration, missing values fail clearly, example files contain placeholders only, and each process reports readiness without secrets.
- [x] **S1-04 — Implement versioned commerce schemas.** Done when requests, offers, acceptances, deliveries, and receipts have strict runtime contracts, exact amount strings, bounded payloads, and explicit unsupported-version errors.
- [x] **S1-05 — Implement canonical agreement hashing.** Depends on `S1-04`. Done when accepted bytes, nonce, hashes, Unicode handling, and base-unit representations are stable across fixtures; reject ambiguous or invalid input.
- [x] **S1-06 — Implement commerce signatures.** Depends on `S1-04`–`S1-05`. Done when Ed25519 envelopes bind sender, recipient, job/version, timestamps, and nonce; signature tampering and wrong keys fail.
- [ ] **S1-07 — Implement the pinned provider registry.** Done when only approved endpoints, identities, assets, and capabilities are usable; model-supplied URLs, unexpected redirects, and mismatched provider cards are rejected.
- [x] **S1-08 — Expose two independent A2A providers.** Depends on `S1-04`, `S1-06`, and `S1-07`. Done when separate processes advertise the required commerce extension and support authenticated fixture-based offers and results.
- [x] **S1-09 — Implement bounded offer selection.** Done when the coordinator queries providers independently, filters eligibility deterministically, selects the cheapest eligible offer with a stable tie-break, and handles no eligible offers.
- [x] **S1-10 — Implement immutable acceptance.** Depends on `S1-05` and `S1-09`. Done when acceptance fixes one offer version and all work/payment terms; a changed price, recipient, mint, or scope requires new acceptance.
- [x] **S1-11 — Define domain state transitions.** Done when valid/invalid lifecycle transitions are tested and provider task completion is explicitly separate from result acceptance and settlement; fixture-only state is labeled temporary.
- [x] **S1-12 — Add protocol tests and initial CI.** Done when type checks, build, schema/signature/state fixtures, and negative protocol cases run automatically without live-model credentials or payment keys.

### S1 Acceptance Gate

- [ ] **S1-GATE — Signed fixture-based agreement works.** All S1 tasks pass; independent agents exchange an accepted agreement while tampering, unsupported extensions, and invalid state transitions are rejected. No payment safety claim depends on temporary in-memory state.

## S2 — Persistence, Authentication, and Permissions

**Entry:** `S1-GATE` accepted. Financial execution remains disabled until S3 is ready.

**Suggested contributors:** Backend/database lead and security contributor.

**Read:** Architecture §5–6, §9, and Gate 2.

- [x] **S2-01 — Add PostgreSQL migrations and roles.** Done when the proposed domain/task tables, exact monetary columns, constraints, separate process roles, and migration paths work against a fresh test database.
- [ ] **S2-02 — Add authenticated demo sessions.** Done when the configured demo credential establishes a protected session; logout, expiry, unauthorized access, and state-changing CSRF checks are tested.
- [ ] **S2-03 — Enforce record ownership.** Done when every job, policy, result, approval, receipt, and event operation checks the authenticated owner; cross-user test identities cannot access each other's records.
- [ ] **S2-04 — Persist policies and revisions.** Done when budgets, per-job caps, service/provider/mint allowlists, validity, and revocation are explicit user-controlled fields and cannot be granted by model output.
- [ ] **S2-05 — Persist jobs and immutable agreements.** Done when accepted versions, canonical bytes, states, and revisions survive restarts; existing acceptances cannot be silently mutated.
- [ ] **S2-06 — Persist message idempotency and replay checks.** Done when exact authenticated retries reuse their recorded outcome and conflicting IDs/nonces are rejected atomically with the affected state transition.
- [ ] **S2-07 — Persist independent provider tasks.** Done when accepted jobs map to stable A2A task IDs and repeated dispatch/restart cannot create another chargeable job; providers cannot access buyer policies or payment records.
- [ ] **S2-08 — Implement atomic budget reservation.** Depends on `S2-04`–`S2-05`. Done when budget and job locks enforce `spent + reserved <= total` under concurrent requests, before paid work is dispatched.
- [ ] **S2-09 — Implement authorization/revocation ordering.** Done when signing permission and revocation share the documented serialization path; expired/revoked permissions block new authorization without pretending to recall an authorized transaction.
- [ ] **S2-10 — Implement durable work and events.** Done when state changes and work/event records commit together, leases use conditional/fenced writes, and external calls never hold database transactions open.
- [ ] **S2-11 — Implement reservation release rules.** Done when safe pre-authorization rejection/cancellation releases funds, pending/unknown/live payments keep reservations, and token spend is separate from the SOL fee allowance.
- [ ] **S2-12 — Test durability and access controls.** Done when database integration tests cover restart, rollback, replay races, concurrent budgets, revocation, ownership, and lease takeover; CI uses an actual test PostgreSQL instance.

### S2 Acceptance Gate

- [ ] **S2-GATE — Durable permissions hold under concurrency.** All S2 tasks pass; restart preserves accepted work, concurrent jobs cannot overspend, and unauthorized records or revoked permissions cannot produce signing authorization.

## S3 — Solana Settlement and Recovery

**Entry:** `S2-GATE` accepted. Only authorized Devnet test operations are allowed.

**Suggested contributors:** Solana/payment lead and reliability contributor.

**Read:** Architecture §6–7 and Gate 3; product concept §6–8.

- [ ] **S3-01 — Make Devnet bootstrap reproducible.** Done when the single approved original SPL Token mint, buyer/provider accounts, decimals, and fee-payer funding can be configured or safely provisioned without mainnet or real assets.
- [x] **S3-02 — Enforce network and account checks.** Done when Devnet genesis identity, program IDs, mint, account owner/state, payer, and approved destination are validated; wrong network, asset, or account blocks execution.
- [x] **S3-03 — Isolate the payment worker.** Done when only the worker can access the payment key, restricted database/network access is configured, and no generic signing or arbitrary-transaction endpoint is exposed.
- [x] **S3-04 — Construct narrow checked transfers.** Done when the transaction contains exactly the agreed transfer and safe hash memo, with only approved bounded compute instructions; all terms are compared before signing.
- [x] **S3-05 — Persist intents and signed attempts safely.** Depends on `S3-03`–`S3-04`. Done when one intent per job and at most one live attempt are enforced, signed bytes/signature/lifetime persist before broadcast, and stale workers cannot publish alternative bytes.
- [x] **S3-06 — Broadcast only persisted bytes.** Depends on `S3-05`. Done when the worker submits the current authorized bytes, records errors, and retransmits identical bytes only within configured lifetime/retry limits.
- [x] **S3-07 — Reconcile confirmed and unknown outcomes.** Done when status retrieval and verified Devnet fallback distinguish pending, unknown, confirmed, finalized, and failed outcomes; null RPC responses never imply safe repayment.
- [x] **S3-08 — Enforce safe expiry/retry behavior.** Done when automatic rebuilding of unresolved attempts is disabled; a new attempt needs conclusive non-execution and fresh authorization, and manual reset cannot bypass a live attempt.
- [ ] **S3-09 — Verify receipts from transaction contents.** Done when network, signature, authority/source, program, mint, exact amount, destination, memo, execution result, and commitment match the job; unrelated signatures and extra instructions fail.
- [ ] **S3-10 — Finalize budget accounting atomically.** Depends on `S3-09`. Done when finalized successful settlement converts its reservation to spent exactly once; pending/unknown outcomes retain it and failed network fees are handled separately.
- [ ] **S3-11 — Test signing and crash boundaries.** Done when automated tests cover concurrent settlement, crash before persistence, crash after persistence, crash after broadcast, lease takeover, timeouts, finalized failure, and unresolved signatures without duplicate payment.
- [ ] **S3-12 — Record one complete Devnet settlement.** Depends on `S3-01`–`S3-11`. Done when a persisted fixture job finalizes a real permitted transfer and its Explorer link plus independently verified payment details are recorded.

### S3 Acceptance Gate

- [ ] **S3-GATE — Real settlement and recovery are proven.** All S3 tasks pass; one real Devnet payment is verified, changed terms block signing, and timeout/restart cannot initiate a second payment for an unresolved first attempt.

## S4 — Live AI and Service Execution

**Entry:** `S3-GATE` accepted. Keep the tested deterministic financial path unchanged.

**Suggested contributors:** AI/backend contributor and bilingual evaluator.

**Read:** Architecture §8 and Gate 4; product concept §4–5.

- [ ] **S4-01 — Implement a bounded model adapter.** Done when the approved provider/model, prompt/schema versions, timeouts, output limits, refusal handling, and usage collection are configuration-controlled and secrets never enter prompts/logs.
- [ ] **S4-02 — Extract user requests safely.** Done when the coordinator returns a validated service request while budget, recipient permissions, and payment rules come only from explicit user settings.
- [ ] **S4-03 — Handle ambiguity and unsupported work.** Done when ambiguous or out-of-scope requests ask for bounded clarification or stop; no infinite negotiations, recursive agents, arbitrary browsing, or shell execution occur.
- [ ] **S4-04 — Connect extraction to deterministic quotes.** Done when both providers quote configured tariffs for the agreed service, schema-invalid offers are rejected, and selection/eligibility requires no extra model call.
- [ ] **S4-05 — Execute only the selected service.** Done when the accepted provider alone receives the minimum necessary brief and produces real Georgian/English output; the unselected provider does not generate billable content.
- [ ] **S4-06 — Validate delivered results.** Done when required language fields, bounds, product identifiers, input/agreement hashes, provider identity, and output-schema version are checked before a job becomes payable.
- [ ] **S4-07 — Reject bad model outcomes explicitly.** Done when refusal, incomplete/invalid output, timeout, and failed validation cannot advance to settlement; reservation handling follows the tested authorization boundary.
- [ ] **S4-08 — Recover service execution after restart.** Done when stable provider task IDs and idempotent dispatch avoid duplicate chargeable work and stale/mismatched results cannot replace the accepted delivery.
- [ ] **S4-09 — Keep remote content untrusted.** Done when adversarial provider/model text cannot change policy, recipient, price, accepted agreement, signing permissions, or private-key access.
- [ ] **S4-10 — Evaluate bilingual quality.** Done when 20 realistic briefs plus malformed/ambiguous/adversarial fixtures have recorded structural results and human-reviewed Georgian/English observations; quality limitations are stated honestly.
- [ ] **S4-11 — Measure cost and latency.** Done when extraction, service, database, RPC, and finalization timing are separated; a normal job's two model calls and actual usage/retries are measured without unsupported performance promises.
- [ ] **S4-12 — Run the live end-to-end agent workflow.** Depends on `S4-01`–`S4-11`. Done when one user request reaches independent provider execution, accepted result, and real finalized Devnet settlement without manual message copying.

### S4 Acceptance Gate

- [ ] **S4-GATE — AI work integrates without financial authority.** All S4 tasks pass; valid live output completes the workflow, while refusal, malformed content, and prompt injection cannot authorize spending or modify accepted terms.

## S5 — Dashboard, Approvals, and Receipts

**Entry:** `S4-GATE` accepted for integration. Approved UI mockups may be prepared earlier without claiming this gate.

**Suggested contributors:** Frontend/product contributor and backend contributor.

**Read:** Architecture §9 and Gate 5; product concept §10.

- [ ] **S5-01 — Build the authenticated dashboard shell.** Done when login/logout, protected views, loading/error states, and explicit Devnet/test-token labels work without exposing secrets.
- [ ] **S5-02 — Build goal and policy controls.** Done when the user can enter a brief and explicitly set budget, per-job cap, allowed providers/services, expiry, and revocation; validation matches backend rules.
- [ ] **S5-03 — Build offer and acceptance views.** Done when provider identity, price, asset, deadline, result contract, selection reason, and exact accepted version are visible.
- [ ] **S5-04 — Expose durable progress events.** Done when authenticated SSE streams committed job events, enforces ownership, reconnects with a cursor, and replays missed events without inventing state.
- [ ] **S5-05 — Build the job timeline.** Done when request, offer, acceptance, delivery, verification, signing, and payment events render their real persisted status, including cancellation and rejection.
- [ ] **S5-06 — Build explicit human approval.** Done when a blocked request shows exact changed terms; approval creates the required new authorization instead of silently editing the accepted agreement.
- [ ] **S5-07 — Build the result view.** Done when validated Georgian/English content, provider, output checks, and quality limitations are shown and untrusted generated text is safely rendered.
- [ ] **S5-08 — Build verified receipts.** Done when the accepted terms, hash, verified signature, network, exact amount, destination, and Devnet Explorer link are displayed from backend verification.
- [ ] **S5-09 — Explain uncertain payments.** Done when pending, unknown, confirmed, finalized, and failed are distinct; retry controls cannot bypass reconciliation or create another live attempt.
- [ ] **S5-10 — Show permission and reservation state.** Done when the UI separates available/reserved/spent budget, test-token amounts, SOL fee funding, and the revocation/signing cutoff.
- [ ] **S5-11 — Test user interactions end to end.** Done when Playwright covers protected access, input validation, allowed purchase, blocked changes, explicit approval, result/receipt display, and SSE reconnect.
- [ ] **S5-12 — Review usability and presentation.** Done when another team member can explain the workflow from the UI, keyboard/error paths are usable, and no screen implies real USDC, production safety, or an unverified successful payment.

### S5 Acceptance Gate

- [ ] **S5-GATE — The complete product workflow is visible.** All S5 tasks pass; a viewer can follow independent coordination, user control, real output, and a verified payment without needing backend logs.

## S6 — Security, Integration, and Demo Hardening

**Entry:** `S5-GATE` accepted. Fixes remain tied to existing tasks and regressions; do not expand feature scope.

**Suggested contributors:** Testing/security contributor and payment/backend lead.

**Read:** Architecture §13–14; product concept §8, §10–11.

- [ ] **S6-01 — Complete protocol adversarial tests.** Done when forged signatures/cards, replay, conflicting IDs/nonces, invalid extensions, stale offers, wrong recipients, and oversized messages are rejected without side effects.
- [ ] **S6-02 — Complete user and endpoint security tests.** Done when unauthenticated requests, cross-user records, CSRF, SSRF, unexpected redirects, provider impersonation, and unsafe result rendering fail safely.
- [ ] **S6-03 — Stress financial concurrency rules.** Done when repeated/concurrent jobs, settlement requests, policy updates, and revocation preserve caps, reservations, immutable terms, and one-live-attempt rules.
- [ ] **S6-04 — Exercise the crash/recovery matrix.** Done when API/provider/worker/database restarts and every signed-byte/broadcast boundary are tested; unknown payments remain reserved and no stale worker sends alternative bytes.
- [ ] **S6-05 — Complete negative receipt tests.** Done when wrong network/program/mint/amount/source/destination/memo, failed transactions, unrelated signatures, extra instructions, and insufficient commitment never appear settled.
- [ ] **S6-06 — Verify model failure containment.** Done when model outages, rate limits, refusal, malformed output, prompt injection, and retry exhaustion cannot grant spending or create unbounded calls.
- [ ] **S6-07 — Audit secrets and privilege boundaries.** Done when repository/history checks, configuration, logs, model inputs, public records, database roles, and key mounts expose no secrets; leaked credentials, if found, are addressed with authorized rotation.
- [ ] **S6-08 — Add correlated, redacted diagnostics.** Done when job/agent/model/payment IDs and stage failures are traceable without raw prompts, results, credentials, keys, or signed payloads in ordinary logs.
- [ ] **S6-09 — Add demo preflight and safe recovery guidance.** Done when provider/model/database/network/account/funding checks run before a demo; recovery instructions cannot delete or reset unresolved payment state.
- [ ] **S6-10 — Rehearse the required failure demos.** Done when changed amount/recipient is visibly blocked and injected RPC delay is clearly labeled while real transaction evidence remains distinguishable from simulation.
- [ ] **S6-11 — Close release-blocking defects.** Done when security/correctness findings have stable follow-up IDs, regression tests, and recorded resolution; no critical authorization or duplicate-payment defect remains open.
- [ ] **S6-12 — Record an integrated verification run.** Done when a reproducible run links type checks, builds, offline tests, PostgreSQL integration, UI tests, approved live smoke evidence, and bilingual evaluation with exact versions/results.

### S6 Acceptance Gate

- [ ] **S6-GATE — Safety and failure presentation are release-ready.** All S6 tasks pass; the defined test suite shows zero unauthorized signatures and duplicate payments, required failures are demonstrable, and remaining limitations are documented rather than hidden.

## S7 — Reproducible Release and Hackathon Submission

**Entry:** `S6-GATE` accepted. External hosting, public repository publication, and hackathon submission require explicit user approval.

**Suggested contributors:** Release/documentation contributor and team lead.

**Read:** Architecture Gate 6; product concept §12–13.

- [ ] **S7-01 — Finish reproducible Compose packaging.** Done when pinned app/provider/worker/database images, persistent storage, private network/key mounts, health checks, and startup order run the full stack from documented configuration.
- [ ] **S7-02 — Write runnable setup instructions.** Done when README documents actual prerequisites, environment placeholders, migrations, test-asset setup, start/stop, test commands, and expected output without invented commands.
- [ ] **S7-03 — Document operations and failure handling.** Done when network outages, model/provider failures, revocation, unknown payments, signing-key handling, backup/restart, and safe inspection have tested instructions; distinguish test custody from production guarantees.
- [ ] **S7-04 — Align final technical and product documents.** Done when architecture describes what actually shipped, both concept languages reflect approved product changes, and `init.md`/this backlog link evidence and remaining limitations correctly.
- [ ] **S7-05 — Verify fresh-machine reproducibility.** Done when another team member starts from the public-safe instructions, runs the core flow, and verifies a permitted Devnet receipt without undocumented private setup.
- [ ] **S7-06 — Finalize CI and release identity.** Done when automated offline/database/UI checks are green, live tests are opt-in, and the exact commit plus dependency/runtime/model/protocol versions are recorded.
- [ ] **S7-07 — Prepare the English project overview.** Done when problem, users, solution, agent interactions, why Solana matters, trust boundaries, and commercial hypotheses are clear and match implemented behavior.
- [ ] **S7-08 — Capture on-chain submission evidence.** Done when at least one product-generated Devnet signature/Explorer link is independently verified against its accepted job and remains accessible with no real-fund claims.
- [ ] **S7-09 — Record and review the demo video.** Done when the short English demo shows autonomous coordination, permissions, live output, verified settlement, and at least one failure; simulations and recorded fallback are honestly labeled.
- [ ] **S7-10 — Prepare public source and deployment.** Done when secrets/publication approval are checked, the repository is public as required, and any optional approved hosting uses HTTPS and only Devnet/test funds; record the actual accessible source URL.
- [ ] **S7-11 — Complete team and eligibility details.** Done when actual team names/contributions, main GAIA compliance, Solana eligibility, required links, and submission fields are complete with no invented information.
- [ ] **S7-12 — Perform the approved final submission.** Depends on `S7-01`–`S7-11` and explicit submission authorization. Done when the team reviews the checklist, submits through the actual required channel, and records confirmation plus the final commit/evidence.

### S7 Acceptance Gate

- [ ] **S7-GATE — A reproducible, compliant MVP is submitted.** All S7 tasks pass; the public source, run instructions, English overview/video, team information, Devnet proof, and actual submission confirmation are recorded.

## Definition of Done

A numbered task is complete only when:

1. Its explicit acceptance condition is satisfied and prerequisites are met.
2. The implementation or document exists at the recorded path and matches the approved scope.
3. Relevant tests/checks were actually run; record commands, outcome, versions, and external-service limitations.
4. Financial/security changes include negative or regression checks, not only the happy path.
5. Changes are reviewed for correctness, secrets, and unrelated user work; record reviewer or review method.
6. Completion evidence identifies exact files and a commit when available; an uncommitted change must be labeled uncommitted.
7. The checkbox, evidence, activity board, sprint snapshot, and change log agree.

SC-06 permits technical completion of its ten tasks before S0-GATE and without another teammate approval. For S1-08, the tested local S1-07 registry/card/redirect boundary satisfies the fixture dependency; the unimplemented non-local S1-07 scope stays unchecked. Recorded review methods and fresh merged-main checks remain required evidence. This exception does not claim approval by either teammate, accept product/trust decisions, complete live integration, or unlock later sprint work.

If validation cannot run, mark the task `BLOCKED` or `IN_REVIEW`, state why, and leave it unchecked. Passing this Markdown document's checks does not complete any application task.

## Completion Evidence

Append one row per completed task or gate. For large outputs, link a public-safe evidence file under `knowledgebase/` and add it to `init.md`. Never store private keys, credentials, raw signed transaction bytes, or sensitive prompts here.

| Task / gate ID | Completed / accepted at UTC | Owner / review evidence | Files / commit | Tests or acceptance evidence | Limitations |
| --- | --- | --- | --- | --- | --- |
| S1-01 | 2026-12-05T17:04:17Z | Nini; Giorgi implemented; Nini's historical review recorded | Root manifests, lockfile, TypeScript/ESLint/Vitest configuration; foundation `26fb8cf`, current main `730f624` | Historical clean-source frozen install; fresh `pnpm check`, 246 tests passed | Technical completion under SC-06; no production services. |
| S1-02 | 2026-12-05T17:04:17Z | Nini; Giorgi implemented; Nini's historical review recorded | `AGENTS.md`, `README.md`; foundation `26fb8cf`, current main `730f624` | Instructions, knowledgebase links, commands, and ownership inspected | Technical completion under SC-06; no new teammate sign-off. |
| S1-04 | 2026-12-05T17:04:17Z | Giorgi; Nini's historical review recorded | `packages/protocol/src/schemas.ts`, `json.ts`, protocol tests; current main `730f624` | Fresh `pnpm check`; bounded schema, version, amount, JSON, and negative cases passed | Contracts do not verify chain receipts or service quality. |
| S1-05 | 2026-12-05T17:04:17Z | Giorgi; Nini's historical review recorded | `packages/protocol/src/canonical.ts`, protocol tests; current main `730f624` | Fresh canonicalization/hash/nonce/Unicode tests; historical independent golden hash | Hashes do not authorize spending. |
| S1-06 | 2026-12-05T17:04:17Z | Giorgi; Nini's historical review recorded | `packages/protocol/src/signatures.ts`, `participants.ts`, protocol tests; current main `730f624` | Fresh signature tampering, wrong-key, expiry, participant, and agreement-binding tests | No durable replay or payment signing. |
| S1-08 | 2026-12-05T17:04:17Z | Giorgi; recorded inline review, current source/test inspection | `apps/service-agent/src/local-fixture.ts`, `local-fixture-main.ts`, API local A2A tests; `6448876`, merge `730f624` | Fresh independent subprocess, extension, authentication, and signed-result tests within 246 passing tests | Loopback fixture scope only; temporary state. S1-07 non-local work remains open. |
| S1-09 | 2026-12-05T17:04:17Z | Giorgi; historical review and current source/test inspection | `apps/api/src/offer-selection.ts`, `local-a2a.ts`, agreement/local A2A tests; PR #5 and PR #8, current main `730f624` | Fresh independent quote collection, eligibility, cheapest/tie-break, no-offer, and unavailable-provider tests | Trusted fixture policy, not durable user permissions or paid dispatch. |
| S1-10 | 2026-12-05T17:04:17Z | Giorgi; historical review and current source/test inspection | `apps/api/src/acceptance.ts`, provider acceptance checks, agreement/local A2A tests; current main `730f624` | Fresh immutable snapshot and changed price/recipient/mint/scope rejection tests | Durable agreement storage is S2-05; no payment authorization. |
| S1-11 | 2026-12-05T17:04:17Z | Giorgi; Nini's historical review recorded | `packages/domain/src/index.ts`, `packages/domain/tests/state.test.ts`; current main `730f624` | Fresh valid/invalid lifecycle tests and independent result/payment guards | Explicitly temporary fixture state, not financial enforcement. |
| S1-12 | 2026-12-05T17:04:17Z | Nini; historical OpenCode review for Giorgi | `.github/workflows/ci.yml`, protocol/domain/API tests; CI `a829f3d`, current main `730f624` | Workflow inspected; historical successful PR/main CI; fresh local `pnpm check`, 246 tests passed | No new GitHub CI lookup; database/UI/live checks belong to later tasks. |
| S1-01 | 2026-12-05T16:53:27Z (SC-07 acceptance; technical completion above under SC-06) | Nini / Giorgi (acceptance reported by Nini, SC-07) | Root manifests, `pnpm-lock.yaml`, `tsconfig*.json`, `eslint.config.js`, app/package boundaries; foundation `26fb8cf`, PR #1 merge `2702511`; current `main` `25eef38` | Frozen install and `pnpm check` on merged `main` (64 tests at `a3a02eb`; 208 at `7e9956b`); CI clean-setup runs on every PR. [Foundation evidence](foundation-evidence.md). | Accepted before S0-GATE under SC-07. |
| S1-02 | 2026-12-05T16:53:27Z (SC-07 acceptance; technical completion above under SC-06) | Nini / Giorgi (acceptance reported by Nini, SC-07) | `AGENTS.md`, `README.md`, `knowledgebase/init.md`; PR #1 merge `2702511`, later updates through `25eef38` | Instructions point to `init.md` and this backlog and list the real commands (`pnpm check`, `config:check`); local link check 0 broken. | Accepted before S0-GATE under SC-07. |
| S1-03 | 2026-12-05T16:53:27Z | Nini / Giorgi (OpenCode technical review; acceptance reported by Nini, SC-07) | `packages/config`, `.env.example`; `ba23a2b`, PR #4 merge `3cf4784` | 32 config tests incl. missing/blank/placeholder/forbidden-secret and redaction cases; `config:check <process>` reports readiness without values; PR/main CI passed. | Accepted with stated limits: app entry points are disabled skeletons and do not call `loadConfig` yet; dependency connectivity checks report `not_implemented` (S2–S4, S6-09). |
| S1-12 | 2026-12-05T16:53:27Z (SC-07 acceptance; technical completion above under SC-06) | Nini / Giorgi (OpenCode technical review; acceptance reported by Nini, SC-07) | `.github/workflows/ci.yml`; `a829f3d`, PR #2 merge `375dd12`; concurrency follow-up in PR #6 `7e9956b` | GitHub Actions runs type checks, lint, protocol/state tests (incl. negative cases), and build without secrets; PR/main runs green for PR #2–#7. | Accepted before S0-GATE under SC-07. `pnpm audit` is not a CI gate. |
| S0-10 | 2026-12-05T16:53:27Z | Nini / Giorgi (acceptance reported by Nini) | [trust-boundaries.md](trust-boundaries.md); `d9946bd`, PR #7 merge `25eef38` | TB-1–TB-9 accepted by both teammates in the document's acceptance table; static comparison with architecture/concept and code recorded in the S0-10 section. | Boundaries only; implementation belongs to the cited S2–S6 tasks. |
| S0-05 | 2026-12-05T17:54:51Z | Nini (technical completion; no additional review required by the user) | `spikes/README.md`, `spikes/a2a` package, `pnpm-workspace.yaml`, `tsconfig.json`, `.gitignore`; `de1bd94`, PR #9 merge `bd455a5` | Isolated private workspace package, exact-pinned dependencies in the lockfile, frozen install, secret-safe key rules; `pnpm check` 246 tests; [PR CI](https://github.com/Bluxuna/AetherX/actions/runs/47546998837) and [main CI](https://github.com/Bluxuna/AetherX/actions/runs/47547011703) passed. | Spike setup only; not product code. |
| S0-06 | 2026-12-05T17:54:51Z | Nini (technical completion; no additional review required by the user) | `spikes/a2a`, [spike evidence](spike-evidence.md); `de1bd94`, PR #9 merge `bd455a5` | Three OS processes, `@a2a-js/sdk` 1.3.0 / A2A 1.0 JSON-RPC, both loopback endpoints and PIDs recorded, 11/11 checks including tamper and wrong-key rejection; rerun passed on the synchronized branch. | Loopback, unauthenticated, in-memory; production transport hardening remains S1-07/S2/S6 work. |
| S0-08 | 2026-12-05T18:43:34Z | Nini (technical completion; no additional review required by the user) | `spikes/devnet`, [spike evidence](spike-evidence.md#s0-08--devnet-test-token-settlement); `4f07a54`, PR #10 merge `a9a1a82` | Devnet genesis checked; one finalized `transferChecked` of `"2500000"` (6 decimals) of original test mint `stNM8D5nBYyDFrSSiN33xFNuxUkC3YhdPA2FQfPEkPW` to recipient owner `6u3nGzejpu6LpLGuxxH9wYKrKtcFQtVVqRfQzkf7h33T` with memo `aetherx:v1:<agreement hash>`, signature [`3PTfSvwT…`](https://explorer.solana.com/tx/3PTfSvwTMLidcCqKNEoqN961gyhpK2ubCo1EMwx2emuQE97zUPcqavbSPXtGB9R6zMYPUPU5aB1WW1Zoq6erBAtt?cluster=devnet); independent JSON-RPC verifier 6/6 plus `solana confirm`; `pnpm check` 457 tests; [PR CI](https://github.com/Bluxuna/AetherX/actions/runs/47554169939) and [main CI](https://github.com/Bluxuna/AetherX/actions/runs/47554285848) passed. | Spike only: no durable settlement, reservation, or recovery (S3). Genesis-hash and memo-program findings feed S3-02/S3-04. |
| S3-02 | 2026-12-05T19:23:24Z | Nini (technical completion under SC-11; no additional review required by the user) | `packages/solana/src/constants.ts`, `network.ts`, tests; `1f731cf`, PR #14 merge `e6ba8e6` | Full-genesis Devnet check, mint/payer/destination policy, SPL Token ownership/size/state/decimals/owner/balance and fee-reserve checks, finalized snapshot reader; [settlement evidence](settlement-evidence.md); `pnpm check` 511 tests; [PR CI](https://github.com/Bluxuna/AetherX/actions/runs/47558538798) and [main CI](https://github.com/Bluxuna/AetherX/actions/runs/47558638092) passed. | Offline checks; live RPC use comes with the worker. |
| S3-04 | 2026-12-05T19:23:24Z | Nini (technical completion under SC-11; no additional review required by the user) | `packages/solana/src/transfer.ts`, tests; `1f731cf`, PR #14 merge `e6ba8e6` | Exactly `transferChecked` + SPL Memo `aetherx:v1:<hash>`, payer-only signer, no compute-budget instruction, byte-level inspection; transfer bytes match the Devnet S0-08 transaction; [PR CI](https://github.com/Bluxuna/AetherX/actions/runs/47558538798) and [main CI](https://github.com/Bluxuna/AetherX/actions/runs/47558638092) passed. | No signing or broadcast in this task. |
| S2-01 | 2026-12-05T20:02:10Z | Nini (technical completion under SC-13; no additional review required by the user) | `packages/db` migrations `0001_schema.sql`, `0002_roles.sql`, `src/migrate.ts`, tests; CI PostgreSQL service; `8aa2afb`, PR #15 merge `266e4d7` | 14 tables, exact `u64` money, budget/fee/binding/attempt constraints, three per-process roles, checksummed migrations; 13 tests against actual PostgreSQL 18.7; [persistence evidence](persistence-evidence.md); local `pnpm check` 582 tests with the database; [PR CI](https://github.com/Bluxuna/AetherX/actions/runs/47561542571) and [main CI](https://github.com/Bluxuna/AetherX/actions/runs/47561678838) passed with the PostgreSQL service and `AETHERX_REQUIRE_DB_TESTS=1` (CI logs not read: they need GitHub authentication; with the URL set the database tests cannot skip). | No repository used the tables at merge; LOGIN users and production migration startup belong to S7-01. |
| S3-03 | 2026-12-05T20:02:10Z | Nini (technical completion under SC-12/SC-13; no additional review required by the user) | `apps/payment-worker` key/signer/worker, `infra/compose.yaml`, `infra/egress-proxy`, `infra/check-isolation.ts`; `8aa2afb`, PR #15 merge `266e4d7` | Key only in the worker (outside the repository, owner-only, non-extractable); only the narrow settlement signer; worker database role; internal Compose networks with a CONNECT proxy allowlisted to the Devnet RPC; `pnpm infra:check` 25/25; [settlement evidence](settlement-evidence.md#s3-03--payment-worker-isolation); [PR CI](https://github.com/Bluxuna/AetherX/actions/runs/47561542571) and [main CI](https://github.com/Bluxuna/AetherX/actions/runs/47561678838) passed. | Worker startup waits for S3-06/S3-07; the allowed Devnet proxy path was not exercised live; full stack is S7-01. |
| S3-05 | 2026-12-05T21:14:34Z | Nini (technical completion under SC-17; no additional review required by the user) | Migration `0003_settlement_lease.sql`, `packages/db/src/settlement.ts`, `apps/payment-worker/src/settle.ts`, tests; `6cd96cc`, PR #17 merge `ce36de0` | Fenced intent lease enforced by the database; sign once and persist before broadcast; bytes only for the current lease holder; [settlement evidence](settlement-evidence.md#s3-05--persisted-intents-and-signed-attempts); [PR CI](https://github.com/Bluxuna/AetherX/actions/runs/47568366627) and [main CI](https://github.com/Bluxuna/AetherX/actions/runs/47568496040) passed with the PostgreSQL service and `AETHERX_REQUIRE_DB_TESTS=1`. | Intents are created by the signing authorization (S2-09); worker startup is not wired. |
| S3-06 | 2026-12-05T21:14:34Z | Nini (technical completion under SC-18; no additional review required by the user) | Migration `0004_broadcast_tracking.sql`, `apps/payment-worker/src/broadcast.ts`, `JsonRpcError`, tests; `6cd96cc`, PR #17 merge `ce36de0` | Only persisted bytes are sent, to a Devnet-checked RPC, within the lifetime and a retry limit committed before each send; errors leave the payment `UNKNOWN`; [settlement evidence](settlement-evidence.md#s3-06--broadcast-only-persisted-bytes); same CI runs. | Fake RPCs only; nothing has been sent to Devnet by the product. |
| S3-07 | 2026-12-05T21:14:34Z | Nini (technical completion under SC-19; no additional review required by the user) | `apps/payment-worker/src/reconcile.ts`, `loadLiveAttempt`/`recordReconciliation`, tests; `6cd96cc`, PR #17 merge `ce36de0` | Reconciliation from genesis-verified primary and fallback RPCs; forward-only states; a missing status never counts as non-execution; [settlement evidence](settlement-evidence.md#s3-07--reconcile-confirmed-and-unknown-outcomes); same CI runs. | Fallback RPC configuration and its allowlist entry come with worker startup; receipt contents are S3-09. |
| S3-08 | 2026-12-05T21:14:34Z | Nini (technical completion under SC-20; no additional review required by the user) | Migration `0005_attempt_authorization.sql`, `apps/payment-worker/src/expiry.ts`, `wire.ts`, domain transition, tests; `6cd96cc`, PR #17 merge `ce36de0` | No automatic rebuild; endings only on conclusive evidence; API-only fresh authorization; triggers stop manual resets; [settlement evidence](settlement-evidence.md#s3-08--safe-expiry-and-retry); same CI runs. | The API route and approval that call `authorize_new_attempt` are S2-09/S5; releasing a declined reservation is S2-11. |

Use real paths, command results, signatures, and URLs only after they exist. Do not create placeholder success reports.

## Blocker Register

These are planning prerequisites, not observed application failures. Replace `Pending` only with a verified update.

| Blocker ID | Affected tasks | Status | Missing information / dependency | Owner | Next action |
| --- | --- | --- | --- | --- | --- |
| B-01 | S0-01 | Partially resolved | Main deadline verified as December 6, 15:00 local event time; actual team skills, capacity, registration, and agreed sprint dates remain missing | Giorgi | Get both people's available work windows and confirm internal checkpoints/timezone. |
| B-02 | S0-02, S7-11 | Partially resolved | Official main rules/form and separate Solana listing mapped; MCP/tool calling/commerce-standard/callback/refund gaps, credential wording, eligibility, and separate Solana deadline remain unresolved | Giorgi | Review the official mapping with Nini; obtain organizer clarification or approve an explicit scope change before claiming compliance. |
| B-03 | S0-04, external implementation/test operations | Partially resolved | SC-01 and SC-08–SC-10 record Giorgi's offline approvals. Canonical SC-07 separately approves Nini's A2A/Devnet spikes. Model calls, future pushes, and deployment are not blanket-approved | Giorgi | Record model-call approval for S0-07 separately when needed; preserve per-operation boundaries. |
| B-04 | S0-06, S0-09 | Partially resolved; S0-06 complete (PR #9); S0-09 versions recorded in [stack-pins.md](stack-pins.md) (2026-12-05T18:57:03Z), model choice pending S0-07 | SC-05 local integration and Nini's SC-07 spike both demonstrate SDK 1.3.0/A2A 1.0 compatibility. Spike PR #9 is merged; full S0-06 acceptance and stack-wide S0-09 remain pending | Nini | Use both [local A2A evidence](foundation-evidence.md#local-a2a-fixture-integration-s1-08) and [spike evidence](spike-evidence.md); retain ownership and verify remaining prerequisites before acceptance. |
| B-05 | S0-07, S4 | Partially resolved (2026-12-05T20:20:50Z) | One Azure `DeepSeek-V4-Pro` smoke passed authentication, JSON mode, strict bilingual schema and usage reporting; human quality/snapshot/price remain unverified | Giorgi | Review live evidence with Nini; obtain separate approval for further calls or evaluation. One-request allowance consumed. |
| B-08 | S0-07, S6-07 | Example cleanup resolved; rotation unverified (2026-12-05T20:20:50Z) | The earlier example key appeared in failure output. User removed it and explicitly requested proceeding; preflight and full suite confirm placeholders. Private env files remain `0600`. One authorized smoke has now passed. | Giorgi / user | Preserve exposure history; rotation remains recommended and unverified. No key is recorded in evidence. This is no longer the example/full-check blocker. |
| B-06 | S0-08, S3 | Resolved for S0-08 (2026-12-05T18:12:16Z): faucet-funded test SOL; public RPC `requestAirdrop` returns HTTP 410, so S3-01/S6-09 must use faucet-funded or pre-funded accounts | Devnet RPC, test accounts/assets, and fee funding | Nini | Verify approved test-only bootstrap and transfer; Giorgi reviews receipt evidence. |
| B-07 | S0-11 | Pending | Target-user identity/consent and actual coordination feedback remain unavailable; written walkthrough prepared | Giorgi | Use the walkthrough with a consenting real participant or retain unresolved demand assumptions. Do not invent responses. |

When blocked work resumes, record what changed and the evidence that resolves the blocker. Do not remove the historical blocker silently.

## Agent Handoffs

Add a handoff when an agent stops, work changes owner, or a task remains incomplete.

| Task IDs | From / to | Updated at UTC | What changed | Validation actually run | Remaining work / exact next action |
| --- | --- | --- | --- | --- | --- |
| S4-02–S4-07 integration portions | OpenCode to Giorgi / Nini | 2026-12-05T20:29:17Z | Uncommitted SC-16 extraction, quote integration and selected-provider generator with strict content binding and memory-cached retries. Synthetic fixture default preserved | `pnpm check`: 683 passed, 12 DB skips; fake-model two-server A2A integration and existing independent subprocess tests pass | Review local core; complete durable S2/S3 permissions/provider tasks and recovery before paid runtime. Further live model evaluation/startup needs separate approval; SC-15 call allowance is consumed. No new live call or payment occurred. |
| S0-07, S4-01, S0-09 | OpenCode to Giorgi / Nini | 2026-12-05T20:20:50Z | User restored example placeholders and instructed proceeding. Exactly one Azure smoke passed; updated live evidence and retained exposure history | `pnpm check`: 641 passed, 12 DB skips; live strict JSON/script checks passed in 2002 ms, 187 total tokens | Human quality review, snapshot/price evidence, review/merge and app integration remain. One-request allowance consumed; obtain new approval before more calls. No payments, commit or push. |
| S0-07, S6-07 | OpenCode to Giorgi / user | 2026-12-05T20:18:37Z | Added SC-15 opt-in smoke runner; stopped before Azure when a user-added key in `.env.example` appeared in a test failure. Private env permissions restricted to `0600`; contents preserved | Typecheck/lint pass; 61 targeted model/worker-isolation tests pass. Full check blocked by placeholder violation. Zero live calls | User rotates the key and approves example placeholder cleanup. No further key-printing test or live request until resolved. One capped request remains unused; no payment or publication occurred. |
| S4-01, S0-07 | OpenCode to Giorgi / Nini | 2026-12-05T20:11:57Z | Uncommitted SC-14 Azure/DeepSeek client, config and examples on `giorgi/s4-01-azure-deepseek-client` from `main` at `266e4d7`; no new dependency or runtime wiring | Final `pnpm check`: 632 passed, 12 DB tests skipped; typecheck/lint/build and diff whitespace check passed | User adds Azure key privately in each model process env. Review the client, then separately authorize bounded S0-07 live calls and verify deployment/JSON-mode/token parameters and bilingual quality. No live call or payment operation occurred. |
| S0-04, S1-01–S1-02, S1-04–S1-06, S1-11 | Giorgi / OpenCode to Nini for review | 2026-12-05T13:10:52Z | Uncommitted `giorgi/foundation-protocol`: root workspace/configuration, app/package boundaries, protocol/domain code, README/AGENTS.md, and knowledgebase. See [evidence](foundation-evidence.md). | Frozen clean-source install, standalone tests (64 passed), strict checks, lint, build, audit, independent golden hash comparison. | Review and merge only with authorization. Resolve S0 capacity/rules/scenario and separately approve any live spikes. No local check failure or payment attempt; no unresolved signatures. |
| S1-01–S1-02, S1-04–S1-06, S1-11 | Giorgi / OpenCode to user for first push; Nini for review | 2026-12-05T13:16:37Z | Updated readiness/status in `sprints.md`, `init.md`, and `foundation-evidence.md`; runtime code unchanged. Uncommitted `giorgi/foundation-protocol`, configured GitHub remote `origin`. | Fresh `pnpm check` (64 passed), audit, diff whitespace check, and bounded 59-file publication scan passed. | User reviews/stages/commits and pushes the feature branch. No agent commit/push or live operations. Nini reviews before merge; record actual Git evidence afterward. |
| S0-04, S1-01–S1-02, S1-04–S1-06, S1-11 | User / OpenCode to Nini and Giorgi for acceptance evidence | 2026-12-05T13:35:16Z | Recorded foundation commit `26fb8cf` and PR #1 merge `2702511` on `main` in `sprints.md`, `init.md`, and `foundation-evidence.md`. This tracking update is uncommitted; runtime code is unchanged. | Inspected local Git status and commit history: clean tree before edits, `main` and `origin/main` at merge. No fresh application checks or live review lookup. | Record Nini's review and rerun checks on merged main before acceptance. All tasks/gates remain unchecked; no payment attempted or unresolved signature recorded. |
| S1-12; foundation checks for S1-01–S1-02, S1-04–S1-06, S1-11 | Nini / Claude Code to Nini (commit/push) and Giorgi (review) | 2026-12-05T13:43:28Z | Set up Nini's local toolchain (fnm with Node.js `24.14.0`, pnpm `8.15.0` via corepack; the system Node.js stays the default outside this repository). Ran checks on merged `main` at `a3a02eb`. Created branch `nini/s1-12-ci` and added `.github/workflows/ci.yml`: read-only permissions, actions pinned to commit SHAs (checkout v7.0.1, pnpm/action-setup v6.1.1, setup-node v7.2.0), versions taken from `.node-version` and `packageManager`, then `pnpm install --frozen-lockfile` and `pnpm check`. Updated the CI README, README, AGENTS.md, and init.md. Uncommitted. | Merged main: frozen install, `pnpm check` (64 passed), `pnpm audit` (no known vulnerabilities). Branch: `actionlint` passed; CI steps reproduced in a clean `git archive` copy with `CI=true` (frozen install, `pnpm check`, 64 passed). GitHub Actions has not run this workflow. | Commit and push `nini/s1-12-ci`, open a PR to `main`, and record the Actions run URL/result. Mark S1-12 done only after a green run, Giorgi's review, and merge. `pnpm audit` is intentionally not a CI gate. Separately, record Nini's foundation code review. No payment attempted. |
| S1-12 | OpenCode for Giorgi to Giorgi/Nini for acceptance decision | 2026-12-05T13:48:41Z | Reviewed merged CI at `375dd12` and corrected current tracking in `sprints.md`, `init.md`, and `foundation-evidence.md`; documentation changes are uncommitted. Historical handoffs above are superseded for current CI status. | Independently retrieved successful PR/main CI results; inspected pinned action metadata and diff. No blocking CI code defect; P2 stale tracking corrected. No local application tests rerun. | Resolve S0-GATE or explicitly approve early S1-12 acceptance. Do not repeat CI implementation, push, merge, or verification already recorded. Nini's foundation code review remains separate. No payment operation or unresolved signature. |
| S0-03 | Giorgi / OpenCode to user and Nini for scenario review | 2026-12-05T13:52:21Z | Added the first demo scenario proposal and navigation link in `knowledgebase/sprints.md` and `init.md`; uncommitted on `main`. No implementation or product-scope change. | Static comparison with existing schemas and product/architecture boundaries; no application tests or external operations. | Confirm exact sample terms and review before acceptance. Keep endpoints, mint/accounts, quality, and live permissions unresolved until verified. No payment attempted or unresolved signature. |
| S1-07 | Giorgi / OpenCode to Nini for offline registry review | 2026-12-05T13:57:43Z | Uncommitted `giorgi/s1-07-offline-registry`: `packages/protocol/src/registry.ts`, exports, registry tests, `packages/test-support/src/index.ts`, README and knowledgebase. Existing S0-03 edits preserved. See [registry evidence](foundation-evidence.md#offline-provider-registry-s1-07). | `pnpm check`: type checks, lint, build, 3 test files and 103 passing tests; 39 new registry cases. Inline review fixed empty query/fragment marker handling and used valid alternate destination fixtures. | Review snapshot immutability, public-key binding, endpoint restrictions, and negative cases. No full S1-07 acceptance: future transport must enforce redirects/DNS/network rules and verify real A2A card compatibility. No payment attempted or unresolved signature. |
| S0-03, S1-07 | Giorgi / OpenCode to user for feature integration | 2026-12-05T14:00:48Z | Committed and pushed `b65c22e32e6f181d6a11b7977ce356e68e05ac73` to `origin/giorgi/s1-07-offline-registry`; includes registry, fixtures/tests, documentation, and preserved S0-03 proposal. This publication receipt follows that commit. | Fresh `pnpm check` passed (103 tests); staged diff/whitespace checks and bounded credential-pattern scan of all 9 intended files passed. Git push reported successful creation of the remote feature branch. | No PR, merge, task acceptance, live model, or payment operation performed. Review is not a prerequisite for feature push; remaining task/gate criteria still apply. No unresolved payment signature. |
| S1-09–S1-10 | Giorgi / OpenCode to Nini for offline review | 2026-12-05T14:13:21Z | Uncommitted `giorgi/s1-09-s1-10-offline-agreements`: API selection/acceptance modules, public test-support fixtures, terminal runner/tests, README, and knowledgebase. | `pnpm check`: 165 passed, type checks/lint/build passed. Four CLI scenarios run by tests; changed-terms runner also executed directly. Inline review added numeric-budget rejection. | Review frozen snapshots, signature/context/policy filters, and negative cases. Full tasks/gates remain unchecked; A2A and S2 integration require prerequisites/approval. No commit, push, payment attempt, or unresolved signature. |
| S1-03 | Nini / Claude Code to Nini (commit/push) and Giorgi (review) | 2026-12-05T14:00:32Z | Branch `nini/s1-03-config-readiness` (uncommitted). New `packages/config`: profiles for `api`, `service-agent`, `payment-worker` with required and forbidden variables (only the payment worker may receive `PAYMENT_KEY_FILE`; it may not receive `OPENAI_API_KEY` or `DEMO_CREDENTIAL`; the service agent may not receive `DEMO_CREDENTIAL`). Checks: missing/blank, unreplaced `REPLACE` placeholders, Devnet-only network, pinned genesis hash, https RPC without a mainnet host, base58 mint, postgres URL, absolute key path, demo credential length. `ConfigError` and readiness reports list variable names and reasons only. CLI `config:check` exits 0/1/2. `.env.example` now documents one private env file per process. | `pnpm check`: type checks, lint, build, 3 test files, 95 tests passed (31 new). Mutation check: disabling readiness redaction failed 4 tests, then restored. CLI against `.env.example` returned `ready: false` with exit 1 and no values. GitHub CI has not run this branch. | Commit/push, open PR, record CI run and Giorgi's review. Later: Giorgi calls `loadConfig` at `api`/`service-agent` startup and extends profiles with provider identity variables (S1-07/S1-08); Nini wires the payment worker (S3-03) and Compose env files (S7-01); connectivity checks belong to S2–S4 and S6-09. The web dashboard has no runtime configuration. No payment operation. |
| S1-03 | Nini / Claude Code (self-review) to Nini (commit/push) and Giorgi (review) | 2026-12-05T14:11:36Z | Self-review of the uncommitted branch found and fixed three issues: (1) branch was based on `2015a1d` while PR #3 merged; moved the uncommitted work onto `16342f5`, kept both sides of the `sprints.md`/`init.md` conflicts, and renumbered this task's scope change to SC-03 because Giorgi's S1-07 already uses SC-02; (2) CLI tests built the script path with `URL.pathname`, which fails in checkouts whose path has spaces or non-ASCII characters; now `fileURLToPath`; (3) `OPENAI_MODEL` is shown in readiness reports, so a pasted `sk-` API key now fails as "looks like an API key" and is reported as `[invalid]`. | `pnpm check` on `16342f5` plus this work: 4 test files, 135 passed (32 config tests). Tests also passed from a copy under a path containing a space and Georgian letters; the previous `pathname` code failed 3 CLI tests there. GitHub CI has not run this branch. | Commit/push, open PR, record CI run and Giorgi's review. Nini's reviews of the foundation (PR #1) and S1-07 (PR #3) remain pending. No payment operation. |
| S1-04–S1-07, S1-09–S1-12 (review follow-up) | Nini / Claude Code to Nini (commit/push) and Giorgi (review) | 2026-12-05T14:41:12Z | Reviewed `main` at `fc22b48`; branch `nini/review-main` (uncommitted) adds a 10-minute envelope lifetime cap, `assertEnvelopeMatchesAgreement`, exact 32-level JSON depth, `perJobCap <= totalBudget`, moves API agreement tests/demo into `apps/api` (Vitest and test tsconfig include `apps/*/tests`; `apps/api` declares `@aetherx/test-support` as a dev dependency), limits CI cancellation to pull requests, and updates README and this file. | `pnpm check` 203 passed; four demo scenarios; `actionlint`. GitHub CI has not run this branch. | Commit/push, open PR, record CI and Giorgi's review. Future provider/coordinator handlers should call `assertEnvelopeMatchesAgreement` after `verifyEnvelope` for messages tied to an accepted agreement. No payment operation. |
| S1-04–S1-07, S1-09–S1-12 (review follow-up) | Nini / Claude Code to Giorgi (review) | 2026-12-05T15:11:16Z | User pushed `ad6b9c0`; PR #6 merged into `main` at `7e9956b`. Earlier rows saying the branch was uncommitted or not run on GitHub are superseded. | Read-only GitHub API: PR CI run 47533959221 and main CI run 47534065140 completed with success; no GitHub review recorded on PR #6. | Giorgi reviews the merged hardening, especially RECEIPT direction and request binding. No task/gate acceptance. No payment operation. |
| S0-10 | Nini / Claude Code to Nini (commit/push) and Giorgi (acceptance) | 2026-12-05T15:11:16Z | Branch `nini/s0-10-trust-boundaries` (uncommitted): new `knowledgebase/trust-boundaries.md`, links in `init.md`, and S0-10 records in this file. Documentation only. | Static check of every cited backlog ID and code claim; `pnpm check` and local Markdown link check (see change log). | Commit/push and open a PR. Both teammates fill the TB-1–TB-9 acceptance table (accept or request changes). Check S0-10 only after both accept and the change is merged. No payment operation. |
| S0-05–S0-06 | Nini / Claude Code to Nini (commit/push) | 2026-12-05T17:04:55Z | Recorded SC-07 and early acceptance (S1-01–S1-03, S1-12, S0-10; TB-1–TB-9). Added isolated `spikes/` setup with secret-safe rules and the `spikes/a2a` package (`@a2a-js/sdk` 1.3.0, `express` 5.3.0, exact-pinned). Uncommitted. | `pnpm check` (208 tests; spike type-checked, linted, built), `pnpm audit` clean, frozen install, spike 11/11 checks with three distinct PIDs and no leftover processes. See [spike evidence](spike-evidence.md). | Commit/push and merge. Spike findings 1–5 (text-part envelopes, request job-ID verification, v1.0 shapes, extension activation, uncovered security) are inputs for S1-08. S0-08 next on a separate branch. No payment operation, no key created. |

| S1-08; local S1-09–S1-10 integration; supporting S0-06 evidence | Giorgi / OpenCode to Giorgi for acceptance and Nini for feasibility handoff | 2026-12-05T16:53:45Z | Uncommitted `giorgi/s1-08-local-a2a` from `25eef38`: official SDK providers, coordinator adapter/demo, shared synthetic result fixture, dependency graph, tests, README and knowledgebase. See [local evidence](foundation-evidence.md#local-a2a-fixture-integration-s1-08). | Frozen offline install; `pnpm check` 246 passed; audit found no known vulnerabilities; direct success demo and six automated subprocess scenarios. | Resolve S0 prerequisites and record task acceptance separately. Production startup/configuration, durable replay/budgets, model execution, and settlement remain deferred. No commit/push, payment attempt, or unresolved signature. |
| S1 completion tracking; remaining S0/S1 work | OpenCode to Giorgi and Nini | 2026-12-05T17:04:17Z | Verified local `main` at PR #8 merge `730f624`; marked ten technically complete tasks under SC-06. Updated sprint/index/evidence/README status without changing runtime code. | Fresh `pnpm check`: type checks, lint, build, six files / 246 tests passed. Git history shows trust proposal PR #7 and A2A PR #8 merged. | Finish S1-03 startup wiring and S1-07 non-local protection under approved scope. S0 requirements and explicit trust decisions remain open; all gates unchecked. This documentation update is uncommitted; no new publication or payment. |
| S0-01–S0-04, S0-11; S0-10 review | OpenCode to Giorgi and Nini | 2026-12-05T17:08:12Z | Added official requirements mapping, team/deadline record, exact permission boundaries, prepared target-user walkthrough, and technical trust review. Corrected two trust-document clarity defects without recording acceptance. | Read-only official GAIA page/hidden tabs and Superteam listing; static code/document comparison. No application tests rerun. | Supply skills/availability, confirm scenario terms, resolve main-track scope gaps and credential rules, choose exact next scope, and collect actual user feedback. Both TB acceptance columns remain Pending. Documentation uncommitted; no live operation or publication. |
| S1-07 | Giorgi / OpenCode to Giorgi and Nini for review | 2026-12-05T17:20:07Z | Uncommitted `giorgi/s1-07-pinned-transport`: new HTTPS fetch/SDK connector, shared pinned-card guard reused by local A2A, 91 offline security tests, README and knowledgebase. Existing S0 edits preserved. | `pnpm check`: 337 passed across seven files; type checks, lint, build passed. Inline review added incomplete-response and SDK POST regressions. | Review connection-time DNS, TLS/hostname options, cancellation, and negative cases. Non-local tests use injected DNS/request implementations, not a live endpoint. No new dependencies, publication, payment, or unresolved signature; S1-07/gates remain unchecked. |
| S2-02; carried S1-07/S0 work | Giorgi / OpenCode to Giorgi and Nini for review/integration | 2026-12-05T17:27:27Z | Uncommitted `giorgi/s2-02-offline-sessions` from `20cd0f1`: session core, injected store contract, and 84 tests. S1-07 source/tests and previous S0 documentation retained. | Final `pnpm check`: 421 passed across eight files; type checks, lint, build passed. Inline review added failing-clock redaction and expired-session cleanup failure tests. | Review offline core, then agree durable store/schema and route integration with Nini under separate scope. No production routes or payment authority; credentials returned to the browser must not be logged or sent to providers/models. S2-02 and all gates remain unchecked. |
| S0-08 | Nini / Claude Code to Nini (Devnet funding, commit/push) | 2026-12-05T17:54:51Z | Branch `nini/s0-08-devnet-spike` (uncommitted): `spikes/devnet` package (`@solana/kit` 8.6.0, `@solana-program/token` 0.18.0, `@solana-program/system` 0.16.0, `@solana-program/memo` 0.16.0), key storage outside the repository, narrow transfer + memo, independent JSON-RPC verifier, labelled local rehearsal mode. Test keypairs exist in `~/.aetherx-devnet` (Devnet payer `DXgfjELRBr6x9oEY1JrpVimudaKfcRgEndjPetWysRkT`, balance 0) and `~/.aetherx-devnet/localnet`. No Devnet transaction was sent; no unresolved signature. | Local validator 4.4.2 rehearsal 6/6 twice (mint reuse, recipient balance 5000000), cross-checked with `solana confirm -v`; `pnpm check` 246 tests; audit clean; frozen install. | Fund the Devnet payer with test SOL via faucet.solana.com, run the Devnet spike, record signature/Explorer link, then mark S0-08 complete. |
| S1-07/S2-02 local HTTP integration | Giorgi / OpenCode to Giorgi and Nini | 2026-12-05T18:00:51Z | Added session-routes.ts, 33 real loopback HTTP cases, and three Node HTTPS rejection cases on the existing uncommitted branch. Earlier source and S0 edits preserved. | Final `pnpm check`: 457 passed across nine files; type checks/lint/build passed. Targeted HTTP/transport run: 127 passed. Inline review strengthened DNS-error observation, mixed-address test safety, cross-origin logout, and exact body-size boundary coverage. | Local integration is implemented; production startup, durable SessionStore/schema, server-level limits/rate limiting, real-provider/TLS smoke, review/merge/acceptance, and gates remain pending. No external socket, TLS handshake, model, wallet, payment, commit, or push. |
| S0-08 | Nini / Claude Code to Nini (commit/push/merge) | 2026-12-05T18:12:16Z | Nini funded the Devnet payer with 1 test SOL via faucet.solana.com. The spike created test mint `stNM8D5nBYyDFrSSiN33xFNuxUkC3YhdPA2FQfPEkPW` and sent one finalized transfer of `"2500000"` with memo `aetherx:v1:0d35fc86536e74904296825d4a88f09711d449099aa53c72b7de1917ab72af53`: [3PTfSvwTMLidcCqKNEoqN961gyhpK2ubCo1EMwx2emuQE97zUPcqavbSPXtGB9R6zMYPUPU5aB1WW1Zoq6erBAtt](https://explorer.solana.com/tx/3PTfSvwTMLidcCqKNEoqN961gyhpK2ubCo1EMwx2emuQE97zUPcqavbSPXtGB9R6zMYPUPU5aB1WW1Zoq6erBAtt?cluster=devnet). This supersedes the earlier "balance 0 / no Devnet transaction" handoff. | Spike 6/6 on Devnet; `solana confirm -v --commitment finalized` shows TransferChecked + memo, Status Ok; token balances 2500000 / 7500000. No unresolved signature. | Commit/push and merge, then check S0-08 with the merge commit. S0-09 can then pin the tested versions. |
| S0-09 | Nini / Claude Code to Nini (commit/push) and Giorgi (S0-07 model choice) | 2026-12-05T18:57:03Z | `nini/s0-09-stack-pin` (uncommitted): new [stack-pins.md](stack-pins.md); pointer in architecture §2; `init.md`, `spike-evidence.md`, README, this file. No code or dependency changes. | Versions read from manifests and `pnpm-lock.yaml`; Node `24.14.0`/pnpm `8.15.0` confirmed locally; `pnpm audit` no known vulnerabilities; frozen install and `pnpm check` 457 passed; 170 links, 0 broken. | After S0-07 records the model provider, model ID/snapshot, and SDK version, add them to the Model row, then check S0-09 after merge. S2/S3/S5 pin their packages exactly when first installed and update stack-pins.md. |
| S3-02, S3-04 | Nini / Claude Code to Nini (commit/push/merge) | 2026-12-05T19:09:39Z | `nini/s3-02-s3-04-narrow-transfer` (uncommitted): `packages/solana` now depends on exact `@solana/kit` 8.6.0, `@solana-program/token` 0.18.0, `@solana-program/memo` 0.16.0 (no new lockfile packages); new `constants.ts`, `network.ts`, `transfer.ts`, 54 tests; [settlement evidence](settlement-evidence.md). | Frozen offline install; `pnpm check` 511 passed (ten files, 54 new); mutation check 6/6 caught; `pnpm audit` clean; 179 links, 0 broken. No signing, key, live RPC, or Devnet transaction. | Merge, then check S3-02/S3-04. Next S3 work: S3-03 worker isolation (key file, policy wiring) and S3-05 persisted attempts, which must call `assertSettlementAccounts` and `assertNarrowSettlementMessage` on the exact bytes it signs. Receipt verification S3-09 is Giorgi's. |
| S3-03 | Nini / Claude Code to Nini (commit/push) | 2026-12-05T19:23:24Z | `nini/s3-03-payment-worker` (uncommitted): payment worker key loading, narrow settlement signer, worker assembly, 34 tests; exact `@solana/kit` 8.6.0 added to the worker (no new lockfile packages). Test keys are generated per run in temporary directories outside the repository. | Frozen offline install; `pnpm check` 545 passed (14 files, 34 new); 8/8 mutations caught; `pnpm audit` clean; 184 links, 0 broken. No real key, Devnet call, or broadcast. | Merge keeps S3-03 IN_PROGRESS. Finish it with the worker's database role after S2-01 and the private network in Compose (S7-01). S3-05 must persist the returned signature and wire bytes before any broadcast. |
| S2-01, S3-03 | Nini / Claude Code to Nini (commit/push/merge) | 2026-12-05T19:41:52Z | Same branch (uncommitted): `packages/db` schema, roles, migration runner, and 13 database tests; exact `pg` 8.23.1 and `@types/pg` 8.23.1 (15 new lockfile packages, no version changes elsewhere); CI PostgreSQL service with `AETHERX_REQUIRE_DB_TESTS=1`; `infra/compose.yaml`, egress proxy with 24 tests, `infra/check-isolation.ts` (`pnpm infra:check`); [persistence](persistence-evidence.md) and [settlement](settlement-evidence.md#s3-03--payment-worker-isolation) evidence. | Frozen install; `pnpm check` 582 passed with the test database (570 + 12 skipped without it; the CI guard fails when the database is required but missing). CI-style trust-auth PostgreSQL rehearsal 13/13. SQL mutations 7/7, proxy mutations 3/3, and two Compose negative controls caught. Docker isolation check 25/25. No leftover test databases or containers. No Devnet contact, broadcast, or worker startup. | Commit, push, and open the PR. Confirm that CI runs the database tests (not skipped), then merge and check S2-01 and S3-03 with CI evidence. Next: S3-05 persists intents and signed attempts through the worker role before any broadcast. |
| S3-05 | Nini / Claude Code to Nini (commit/push/merge) | 2026-12-05T20:02:10Z | `nini/s3-05-s3-08-settlement-attempts` (uncommitted): migration `0003_settlement_lease.sql` (fenced intent lease and an insert trigger that refuses attempts under a stale or expired lease), `packages/db/src/settlement.ts`, `apps/payment-worker/src/settle.ts` (`prepareSettlementAttempt`), 24 new database tests; the worker now depends on `@aetherx/db` and exact `pg` 8.23.1 (lockfile importer entries only, no new packages). Also recorded the PR #15 completion of S2-01 and S3-03. | Frozen install; `pnpm check` 606 passed with the test database (570 + 36 skipped without it); 15/15 mutations caught after one test was strengthened; `pnpm audit` clean; no leftover test databases. No RPC, Devnet contact, or broadcast. | Merge, then check S3-05 with CI evidence. Next: S3-06 broadcasts only what `loadBroadcastableAttempt` returns, within the lifetime and retry limits; S2-09 creates intents at the signing authorization under the policy lock. |
| S3-06 | Nini / Claude Code to Nini (commit/push/merge) | 2026-12-05T20:11:34Z | Same branch (uncommitted): migration 0004 (monotonic broadcast count, last send time, bounded error), `reserveBroadcast`/`recordBroadcastResult`, `JsonRpcError`, `broadcastSettlementAttempt`; 16 new tests (no new dependencies). | `pnpm check` 622 passed with the test database (571 + 51 skipped without it); 14/14 mutations caught after one test was strengthened; `pnpm audit` clean. Fake RPC only; nothing sent to any network. | Commit and push with S3-05; after merge check S3-05 and S3-06 with CI evidence. Next: S3-07 reconciles `BROADCAST`/`UNKNOWN`/past-lifetime attempts by signature status and a verified fallback RPC. |
| S3-07 | Nini / Claude Code to Nini (commit/push/merge) | 2026-12-05T20:19:15Z | Same branch (uncommitted): `reconcileSettlementAttempt`, `loadLiveAttempt`, `recordReconciliation` (evidence in `payment_attempts.reconciliation`), 11 new tests, shared test fixture; no migration and no new dependencies. | `pnpm check` 633 passed with the test database (571 + 62 skipped without it); 12/12 mutations caught; `pnpm audit` clean. Fake RPCs only. | Commit and push with S3-05/S3-06; after merge check S3-05–S3-07 with CI evidence. Next: S3-08 decides from conclusive evidence when an `UNKNOWN`/`FAILED` attempt allows a fresh authorization; S3-09 (Giorgi) verifies receipt contents of `CONFIRMED`/`FINALIZED` attempts; worker startup wires the fallback RPC and its allowlist entry. |
| S3-08 | Nini / Claude Code to Nini (commit/push/merge) | 2026-12-05T20:37:24Z | Same branch (uncommitted): migration 0005 (`authorized_attempts`, insert/state/intent guards, `authorize_new_attempt`), `confirmAttemptExpired`, attempt N+1 in `persistSignedAttempt`, `settled`/`needs-authorization` in `prepareSettlementAttempt`, domain `PAYMENT_UNKNOWN → PAYMENT_PENDING` with evidence; 25 new tests; no new dependencies. | `pnpm check` 658 passed with the test database (572 + 86 skipped without it); 45 mutations: 43 caught by tests, 1 by the typecheck, 1 unreachable defensive mapping (documented); `pnpm audit` clean. Fake RPCs only. | Synced onto `main` at `e6c7b0a` (PR #16) at 2026-12-05T20:54:37Z: `pnpm check` 771 passed with the database (685 + 86 skipped without it). Commit and push S3-05–S3-08 together; after merge check them with CI evidence. Next: S2-09 builds the serialized authorization path and S5 the approval that call `authorize_new_attempt`; S2-11 releases a reservation the user does not reauthorize; worker startup wires the fallback RPC and its allowlist entry. |
| S2-09 | Nini / Claude Code to Nini (commit/push/merge) | 2026-12-05T21:14:34Z | `nini/s2-09-authorization-ordering` (uncommitted): migration 0006 (`authorize_signing`, permanent revocation), `authorizeSigning`/`revokePolicy`, `seedValidatedJob`, 36 new tests; S3-05–S3-08 completion records for PR #17; no new dependencies. | `pnpm check` 807 passed with the test database (685 + 122 skipped without it); 33/33 mutations caught; `pnpm audit` clean. | Commit and push; after merge check S2-09 with CI evidence. Next: S2-04 (Giorgi) must raise the policy revision on any change of terms; S5-02/S5-10 call `revokePolicy`/`authorizeSigning` from API routes; S2-11 releases reservations. |
| Feature synchronization with PR #9 | OpenCode to Giorgi for feature push and GitHub PR/merge | 2026-12-05T18:16:39Z | Prepared local merge of fetched `bd455a5` into feature `45f4a7d`. Resolved README/index/sprint conflicts and stale trust review wording; preserved both source trees, Nini's acceptance records, and Giorgi's task evidence. Renamed only Giorgi's colliding approval to SC-10. | Frozen installation passed after missing-cache offline attempt; `pnpm check` 457 passed; spike 11/11 passed. Source/workspace/lockfile preservation and tracking counts verified. | Finalize the authorized local merge commit; user pushes feature branch and opens/reviews/merges the GitHub PR. No GitHub/main merge or push by this operation; S1-07/S2-02 and all gates remain unaccepted. |

Handoffs must name affected files, active branch/commit where available, known failures, and unresolved payment signatures if relevant. A new agent must inspect those records and current files before continuing.

## Scope Changes and Follow-Up Work

Record approved scope changes here with their task IDs, rationale, effect on gates, and approval reference. If defects emerge, append new IDs such as `S6-13` instead of renumbering existing tasks.

**SC-01 — Approved early foundation batch (2026-12-05).** The user requested Giorgi's tasks plus a project skeleton, then approved the proposed batch with “do all this.” This permits local dependency installation, repository instructions, the architecture-aligned skeleton, protocol schemas/hashing/signatures, domain state transitions, offline tests, README, and knowledgebase updates. Giorgi temporarily covers Nini's S1-01–S1-02 foundation work without changing accountable ownership. S1-04–S1-06 and S1-11 may proceed before S0-GATE for offline foundation work only. No S0/S1 gate or live integration is implied. Model calls, wallets, transactions, pushes, and deployment remain excluded. S1-03 and S1-12 are not claimed as fully implemented by skeleton files.

**SC-02 — Approved offline S1-07 registry batch (2026-12-05T13:55:16Z).** The user answered “yes” to the explicit offline provider-registry plan and its before-S0-GATE approval question. This permits registry code, ephemeral identity-key tests, public fixtures, local `pnpm check`, and tracking updates using existing dependencies. It is an early implementation exception for the offline portion of S1-07 only, not task/gate acceptance. Normalized metadata tests do not prove A2A SDK/card compatibility; redirects, DNS/network SSRF controls, and live integration remain deferred. No model, database integration, wallet, payment, publication, commit/push, or deployment is authorized. Existing uncommitted S0-03 documentation is preserved.

**Later feature-publication approval (2026-12-05T14:00:48Z):** The user said “does not need nini`s review do what is needed to push.” This authorized preparing, committing, and pushing the existing S0-03/S1-07 feature changes to the inspected GitHub remote without waiting for review. The agent committed/pushed only the feature branch; no main-branch merge, task/gate acceptance, live operation, or deployment was performed. This receipt records completed publication, not approval for unrelated future pushes.

**SC-03 — Early local S1-03 implementation (2026-12-05).** Nini, the accountable owner, asked to start the next step (S1-03) on a new branch after Giorgi's S1-12 review. This covers local, offline configuration validation, tests, and documentation only; no new external dependency, live service, credential, wallet, or transaction. Like S1-12, acceptance still awaits S0-GATE or an explicit early-acceptance exception agreed by both teammates.

**SC-04 — Approved next offline agreement batch (2026-12-05T14:09:56Z; originally SC-03).** After the proposed local demo plan, the user said “follow sprints and do my tasks” and supplied a 103-test `pnpm check` result. This authorizes Giorgi's next offline S1-09/S1-10 development: signed fixture-offer selection, immutable acceptance, terminal demonstration, tests, and documentation using existing dependencies before S0-GATE. The batch stops at acceptance rather than starting S4 delivery or Nini's runtime/infrastructure work. This is not acceptance of full tasks or gates. No network integration, model call, database setup, wallet, transaction, commit, push, or deployment was authorized by that initial approval. At batch start, local `main` identified registry PR #3 merge `16342f5`. Renumbered on 2026-12-05T14:23:19Z to preserve Nini's SC-03 configuration approval.

**Feature synchronization/publication approval (2026-12-05T14:23:19Z).** After the merge-readiness review identified the duplicate approval ID, the user said “do correctly which must be done?” This permits correcting agreement references to SC-04, preserving Nini's S1-03 evidence, synchronizing the existing feature branch with fetched `origin/main`, running offline checks, and committing/pushing the correction to the feature branch. It does not approve a merge into `main`, new live operations, or acceptance of any task/gate.

**SC-05 — Approved local S1-08 A2A batch (2026-12-05T16:45:53Z).** The user said “okay do it” after the explicit local S1-08 plan and early-work approval question. This permits necessary dependency installation, two independent loopback provider processes with distinct ephemeral identity keys, authenticated signed fixture requests/offers, coordinator selection/immutable acceptance integration, negative tests, and documentation after verification. This is an implementation exception before S0-GATE, not acceptance of any task or gate. Shared dependency changes are scoped to this batch; existing Nini configuration and infrastructure are preserved. SDK compatibility must be demonstrated, not inferred. No live model call, database setup, payment wallet, Devnet transaction, deployment, commit, or push is authorized. S0-05/S0-06 ownership and formal acceptance remain unchanged.

**SC-06 — Verified technical completion tracking (2026-12-05T17:04:17Z).** The user requested “marked tasks done which is realy done without my or nini`s approval,” then confirmed “mark done tasks to be managed.” This authorizes recording already-delivered technical tasks as complete without an additional teammate approval step. It is a tracking and early-completion exception for S1-01–S1-02, S1-04–S1-06, and S1-08–S1-12 only. Actual task criteria, recorded review evidence, merge evidence, and fresh verification remain required; approval-dependent S0 decisions and partial S1-03/S1-07 stay unchecked. The fixture S1-08 dependency uses the verified local registry/card/redirect boundary, not an invented non-local implementation. All ten implementations are in local `main` at `730f624`; `pnpm check` passed with 246 tests. Accountable ownership is unchanged. This does not claim either teammate's sign-off, accept any gate, waive financial authorization, or approve new implementation, model calls, wallets, Devnet operations, commits, pushes, publication, or deployment.

**SC-07 — Early acceptance and spike operations approval (2026-12-05T16:53:27Z; recorded as SC-05 on Nini's branch, renumbered when synchronized with `main` at `20cd0f1`).** Nini reported that Giorgi approved everything previously requested and confirmed both parts below in reply to explicit questions (“კი, ორივე დადასტურებულია, დაიწყე”).
- *Early acceptance:* S1-01–S1-03 and S1-12 are accepted before S0-GATE, as SC-01/SC-03 allowed with both teammates' agreement. S0-10 TB-1–TB-9 are accepted by both.
- *Spike operations (S0-05, S0-06, S0-08):* add exact-pinned `@a2a-js/sdk`, `express`, `@solana/kit`, `@solana-program/token`, and `@solana-program/memo` to isolated spike packages; run two local A2A processes; create Devnet-only test keypairs stored outside the repository (moved at Nini's request on 2026-12-05T18:43:34Z to the git-ignored `spikes/devnet/.env`); request Devnet SOL airdrops; create an original 6-decimal test mint; and make one checked test-token transfer with an agreement-reference memo.
- *Not covered:* mainnet, real funds or real USDC, model calls (S0-07 is Giorgi's), production custody, public hosting, deployment, or agent pushes. The user commits and pushes. S0-04 itself remains Giorgi's task; this is the approval reference for Nini's spike scope.

**SC-08 — Approved offline S2-02 session batch (2026-12-05T17:23:35Z).** The user answered “do it” to the explicit S2-02 plan and before-S1-GATE approval question. This permits credential checks, session creation/expiry/logout, HttpOnly cookies, unsafe-request CSRF checks, injected storage, offline tests, and local verification. It does not approve production API startup, PostgreSQL setup/migrations, record ownership or financial authorization, dependencies, models, wallets, payments, commits, or pushes. Temporary storage exists only in tests; durable integration awaits Nini's migrations. The new `giorgi/s2-02-offline-sessions` branch carries existing uncommitted S1-07 and S0 documentation changes without discarding them; their evidence and approval boundaries remain unchanged. Task/gate acceptance is not implied.

**SC-09 — Approved local HTTP integration (2026-12-05T17:54:49Z).** The user replied “yes do” to the explicit S1-07/S2-02 integration plan. This permits session HTTP handlers, bounded requests, no-store responses, real loopback login/session/logout/CSRF/expiry tests, and S1-07 rejection tests through Node's actual HTTPS request implementation with injected forbidden DNS answers. No external provider is contacted, and no TLS handshake with a live endpoint is authorized. Existing changes remain on `giorgi/s2-02-offline-sessions`. Production startup, database setup/migrations, models, wallets, payments, commits, pushes, and gate acceptance remain outside scope.

**SC-10 — Approved offline S1-07 transport batch (2026-12-05T17:15:04Z; originally SC-07 on Giorgi's published branch `45f4a7d`).** After the pinned HTTPS transport/test plan and before-S0-GATE approval question, the user confirmed task ownership and instructed “so do them.” This permits Giorgi's provider transport implementation, connection-time DNS/SSRF restrictions, redirect/card validation, bounded I/O, injected offline tests, and local verification. Existing loopback integration and Nini's configuration remain intact. No dependency installation was needed for that batch. Existing S0 documentation edits were preserved. This is an early implementation exception, not task/gate acceptance or permission for external provider requests, live models, wallets, Devnet transactions, commits, pushes, or deployment. Renumbered during feature synchronization to preserve Nini's canonical SC-07 without broadening either approval.

**SC-11 — Approved offline S3-02/S3-04 batch (recorded 2026-12-05T19:09:39Z).** After the explicit plan (offline code and tests in `packages/solana`, exact `@solana/kit` 8.6.0, `@solana-program/token` 0.18.0, `@solana-program/memo` 0.16.0; no Devnet, keys, or signing) and the before-S0-GATE/S2-GATE approval question, Nini replied “დაიწყე” (start). This permits network/account checks, narrow transfer construction and inspection, injected-RPC tests, and tracking updates. It is an early implementation exception, not task/gate acceptance, and does not permit signing, payment keys, Devnet or other live RPC calls, broadcasting, commits, pushes, or deployment.

**SC-12 — Approved offline S3-03 payment-worker batch (recorded 2026-12-05T19:23:24Z).** After the S3-02/S3-04 merge, Nini asked to start S3-03 (“შემდეგი S3-03 დაიწყე”), following the stated need for separate approval because it handles the payment key. This permits payment-key loading code in `apps/payment-worker`, the narrow settlement signer, worker assembly from validated configuration, tests that generate ephemeral keys in temporary directories outside the repository and sign offline, and tracking updates. It does not permit real or Devnet payment keys in the repository, broadcasting, Devnet or other live RPC calls, starting the worker process, commits, pushes, or deployment, and it is not task/gate acceptance.

**SC-13 — Approved S2-01 database and S3-03 network isolation (recorded 2026-12-05T19:41:52Z).** Finishing S3-03 needs the worker's database role and network restriction. When this was stated, Nini replied “ბარემ დაასრულე” (“finish it, then”). This permits:
- S2-01 PostgreSQL migrations and roles in `packages/db` with the exact `pg` dependency;
- local throwaway PostgreSQL containers from the pinned image, with random local passwords kept outside the repository;
- a PostgreSQL service in CI with no secrets;
- `infra/compose.yaml` with internal networks, the egress proxy, and its tests;
- local Docker runs of the isolation check with placeholder secrets;
- tracking updates.

It does not permit Devnet or other live RPC contact (the allowed proxy path was not exercised), broadcasting, real keys in any container, starting the payment worker, production LOGIN users, commits, pushes, or deployment. It is not task or gate acceptance.

**SC-14 — Approved offline Azure/DeepSeek model client (2026-12-05T20:07:07Z).** The user supplied `https://supernovadevs.services.ai.azure.com/openai/v1/chat/completions` and deployment name `DeepSeek-V4-Pro`, then instructed “do now this changes” after the client/configuration/test plan. This approves the local S4-01 adapter, per-process configuration and examples, offline injected-transport tests, and tracking before S0/S3 gates. It changes the selected model provider candidate, not product or payment scope. No new dependency is required. No live model request, cost, key inspection, wallet/payment operation, production startup, commit, push, deployment, or gate acceptance is authorized. User credentials will be added later; availability, credential eligibility, supported parameters and bilingual quality remain unverified under S0-07.

Potential later work is not part of the sprint completion target: escrow/fair exchange, enforceable on-chain delegation, production identity/custody, broad third-party interoperability, x402 adapters, and open discovery. These require separate architecture, security review, and approval. Mainnet work is not part of this hackathon.

**SC-15 — One Azure model smoke request (2026-12-05T20:16:10Z).** After the user added keys privately, the agent proposed adding and running a smoke test with at most one Azure model request and 300 output tokens, warning that Azure may charge the account and promising not to print the key. The user answered “yes please”. This authorizes the runner/tests, one live request to the previously supplied endpoint/deployment, and recording secret-free results using the fixed ceramic-mug demo input. No retries, other model calls, provider/payment execution, deployment, publication, or task/gate acceptance is implied. Organizer credential eligibility remains a separate unresolved compliance question.

**SC-15 execution update (2026-12-05T20:20:50Z):** Following the credential
warning, the user said “i remove it forget about key just do the task”.
Value-free preflight verified restored placeholders, then exactly one live
request passed. The one-request allowance is consumed; rotation was not
verified and no additional calls or task/gate acceptance are approved.

**SC-16 — Offline request extraction and provider execution integration
(2026-12-05T20:22:53Z).** After the successful one-request smoke, the agent
proposed connecting the client to request extraction and provider execution;
the user replied “do it”. This permits the S4-02/S4-05 integration core,
bounded clarification/unsupported outcomes, deterministic quote wiring,
result/failure validation needed by that core, local injected-model A2A tests,
workspace links to the existing model package, and documentation. It is an
early implementation exception before accepted S0/S3 gates, not financial
execution or task/gate acceptance. Existing uncommitted model work remains on
the same related feature branch. No additional live model calls, real
provider startup, payment dispatch, keys, database changes, commit/push or
deployment are authorized. Financial reservation/recovery prerequisites
remain mandatory before any paid production flow.

**SC-17 — Approved S3-05 persisted-attempt batch (recorded 2026-12-05T20:02:10Z; originally SC-14 on Nini's unpushed branch).** After the PR #15 merge, Nini asked to start S3-05 (“შემდეგი S3-05 დაიწყე”). This permits a new migration for the fenced settlement lease, settlement persistence in `packages/db`, the worker's sign-once-and-persist flow, tests against local throwaway PostgreSQL containers that sign offline with ephemeral keys from temporary directories outside the repository, and tracking updates. It does not permit RPC or Devnet contact, broadcasting, real or Devnet keys, starting the worker, editing applied migrations, commits, pushes, or deployment, and it is not task/gate acceptance.

**SC-18 — Approved S3-06 broadcast batch (recorded 2026-12-05T20:11:34Z; originally SC-15 on Nini's unpushed branch).** Nini asked to do the next task too and push it together with S3-05 (“ბარემ შემდეგიც გააკეთე და ერთად ავფუსავ”). This permits migration 0004, bounded-broadcast persistence, the worker's broadcast function, a `JsonRpcError` distinction in `packages/solana`, tests with a fake RPC against local throwaway PostgreSQL, and tracking updates on the S3-05 branch. It does not permit sending any transaction to Devnet or another network, RPC contact, real or Devnet keys, starting the worker, commits, pushes, or deployment, and it is not task/gate acceptance.

**SC-19 — Approved S3-07 reconciliation batch (recorded 2026-12-05T20:19:15Z; originally SC-16 on Nini's unpushed branch).** Nini asked to continue with the next task (“ბარემ შემდეგიც გააკეთე”) on the same branch. This permits reconciliation code in `packages/db` and the payment worker, tests with fake primary and fallback RPCs against local throwaway PostgreSQL, and tracking updates. It does not permit RPC or Devnet contact, broadcasting, real or Devnet keys, configuring a real fallback provider, starting the worker, commits, pushes, or deployment, and it is not task/gate acceptance.

**SC-20 — Approved S3-08 safe expiry/retry batch (recorded 2026-12-05T20:37:24Z; originally SC-17 on Nini's unpushed branch).** Nini asked to continue with the next task (“ბარემ შემდეგიც გააკეთე”) on the same branch. This permits migration 0005, attempt-authorization guards and the API-only reauthorization function in `packages/db`, the worker's conclusive-expiry check, the guarded `PAYMENT_UNKNOWN → PAYMENT_PENDING` domain transition, tests with fake RPCs against local throwaway PostgreSQL, and tracking updates. It does not permit RPC or Devnet contact, broadcasting, real or Devnet keys, an API route or UI for reauthorization, starting the worker, commits, pushes, or deployment, and it is not task/gate acceptance.

**SC-21 — Approved S2-09 authorization/revocation batch (recorded 2026-12-05T21:14:34Z).** After the PR #17 merge, Nini asked to start S2-09 (“S2-09 დაიწყე”). This permits migration 0006 with the API-only signing-authorization function and permanent revocation, `authorizeSigning`/`revokePolicy` in `packages/db`, tests against local throwaway PostgreSQL (with ephemeral keys from temporary directories for the worker test), the S3-05–S3-08 completion records, and tracking updates. It does not permit RPC or Devnet contact, real or Devnet keys, API routes or UI, starting any process, commits, pushes, or deployment, and it is not task/gate acceptance.

## Change Log

Append entries for task claims, accepted completions, reopened work, blockers, scope changes, and handoffs. Include an actual UTC timestamp when work occurs; do not invent dates or completed runs.

| Revision / time | Actor | Task IDs | Update | Evidence / next action |
| --- | --- | --- | --- | --- |
| 2026-12-05T20:29:17Z | Giorgi / OpenCode | S4-02–S4-07 offline portions, SC-16 | Connected bounded intent classification to deterministic local quotes and authenticated selected-provider model generation. Added strict intent/content hashing, output/deadline checks and in-memory retry coalescing while preserving synthetic defaults. Integration portions IN_REVIEW, unchecked; counts/gates unchanged | Frozen offline install and `pnpm check` passed: 683 tests, 12 DB skips, 22 files. No new live model call, payment, DB operation, private env read or publication. Durable/runtime and live acceptance remain separate. |
| 2026-12-05T20:20:50Z | Giorgi / OpenCode | S0-07, S4-01, SC-15 | Verified user example cleanup and ran exactly one approved Azure smoke. Strict bilingual JSON passed; S0-07 moved to IN_REVIEW. B-05 partially resolved, B-08 example blocker cleared with rotation still unverified. Counts/gates unchanged | 2002 ms; 100 input / 87 output tokens. `pnpm check`: 641 passed, 12 DB skips. Live allowance consumed; no retries, payments or publication. |
| 2026-12-05T20:18:37Z | Giorgi / OpenCode | S0-07, S6-07, SC-15 | Added one-request smoke runner/tests; S0-07 BLOCKED on B-08 after a key in tracked `.env.example` appeared in existing test failure output. No live request sent. Restricted private env permissions without editing contents; preserved user example edits pending cleanup approval | Typecheck/lint pass; 61 targeted tests pass. Earlier full check had two failures (runner isolation now fixed; placeholder failure still blocked). Counts/gates unchanged. User must rotate key and authorize placeholder restoration before the live test. |
| 2026-12-05T20:11:57Z | Giorgi / OpenCode | S4-01, SC-14 | Added offline Azure Chat Completions client and per-process endpoint/token/deadline configuration. S4 is IN_PROGRESS; S4-01 IN_REVIEW, unchecked. Existing completion counts and Nini's pending acceptance records are unchanged. Local Git shows PR #15 merged at `266e4d7`; prior “uncommitted” references for that PR are historical, not fresh CI evidence. | Final `pnpm check`: 632 passed, 12 DB tests skipped, 17 files; typecheck/lint/build passed. No new dependency, live request, credential read, or publication. User must add the Azure key; S0-07 still requires separate live-call approval. |
| Initial baseline | Documentation agent | All sprints | Created eight sprint checklists with 96 numbered tasks, eight gates, and progress/evidence/handoff records. No implementation completion claimed. | Validated task IDs, acceptance criteria, initial counts, and 59 local links/anchors across this file and `init.md`; confirm S0 prerequisites before implementation. |
| Team allocation revision | Documentation agent | All sprints | Assigned Person 0 Giorgi and Person 1 Nini; added exhaustive ownership, cross-review, component boundaries, delivery handoffs, and branch/push guidance. All task/gate checkboxes remain unchanged. | Verify every numbered task has exactly one owner; no application code, commits, pushes, or external publication performed. |
| 2026-12-05T13:03:52Z | Giorgi / OpenCode | S0-04, S1-01–S1-02, S1-04–S1-06, S1-11 | Claimed the approved local foundation batch on `giorgi/foundation-protocol`; recorded SC-01 and partial resolution of B-03. | User approval: “do all this” following the explicit batch plan. Existing working tree was clean; no external financial/model operations authorized. |
| 2026-12-05T13:10:52Z | Giorgi / OpenCode | S0-04, S1-01–S1-02, S1-04–S1-06, S1-11 | Implemented the local foundation; moved claims to IN_REVIEW and added actual evidence/handoff. Updated README, index, and architecture status. | 64 offline tests and clean-source checks passed; audit reports no known vulnerabilities. No accepted tasks/gates, commit, push, model call, wallet, or transaction claimed. Nini cross-review remains. |
| 2026-12-05T13:16:37Z | Giorgi / OpenCode | S0-04, S1-01–S1-06, S1-11–S1-12 | Added first-push readiness, explicit implemented-versus-partial status, and database deferral boundaries at the user's request. Rechecked the unchanged foundation and left all acceptance checkboxes/counts intact. | Fresh 64-test check, audit, diff check, and bounded publication scan passed. User performs commit/push; no GitHub publication or acceptance was claimed. |
| 2026-12-05T13:35:16Z | Giorgi / OpenCode | S0-04, S1-01–S1-02, S1-04–S1-06, S1-11 | At the user's request, recorded the user-reported push, foundation commit `26fb8cf`, and PR #1 merge `2702511` into `main`. Updated current tracking and preserved historical pre-push evidence. | Local Git status/history identify the merge and matching `origin/main`; no live remote/review lookup or new application test run. Review evidence and shared-branch checks remain pending; 0/96 tasks and 0/8 gates accepted. |
| 2026-12-05T13:43:28Z | Nini / Claude Code | S1-12; S1-01–S1-02, S1-04–S1-06, S1-11 | Recorded merged-main verification on Nini's machine. Claimed S1-12 as IN_PROGRESS on `nini/s1-12-ci` and added the offline GitHub Actions workflow plus documentation updates. | Merged main `a3a02eb`: `pnpm check` 64 passed, audit clean. Workflow passed `actionlint`; clean-copy CI reproduction passed. Uncommitted; not pushed or run on GitHub. 0/96 tasks and 0/8 gates accepted. |
| 2026-12-05T13:48:41Z | Giorgi / OpenCode | S1-12; foundation verification tracking | Recorded CI commit `a829f3d`, PR #2 merge `375dd12`, successful PR/main GitHub CI runs, and inline review for Giorgi. Fixed P2 stale tracking; preserved historical evidence. Moved S1-12 to IN_REVIEW. | Read-only GitHub API run lookup and upstream pinned action metadata verified. No blocking CI code defect; no local application test run, commit, or push. Acceptance awaits S0-GATE or explicit early exception; counts remain 0/96 tasks and 0/8 gates. |
| 2026-12-05T13:52:21Z | Giorgi / OpenCode | S0-03 | Recorded one bounded first-demo scenario proposal at the user's direction; added IN_REVIEW claim, assumptions, failure pass condition, and review handoff. No other task started. | Proposal matches existing product-content schema and scope. Exact terms await confirmation/review; all 96 tasks and 8 gates remain unchecked. No code change, model call, wallet, transaction, commit, or push. |
| 2026-12-05T13:55:16Z | Giorgi / OpenCode | S1-07 | Recorded SC-02 approval and claimed offline registry work on `giorgi/s1-07-offline-registry`. Preserved existing S0-03 documentation edits. | Node.js `24.14.0`, pnpm `8.15.0` inspected; no implementation or passing checks claimed at task start. |
| 2026-12-05T13:57:43Z | Giorgi / OpenCode | S1-07 | Implemented approved offline registry portion and moved it to IN_REVIEW. Updated implementation evidence, architecture/README status, and index. Full task and all gates remain unchecked. | `pnpm check` passed with 103 tests; existing 64 tests and 39 new registry cases. No dependency changes, live calls, account/key provisioning, transaction, commit, push, or deployment. |
| 2026-12-05T14:00:48Z | Giorgi / OpenCode | S0-03, S1-07 | At the user's explicit push request, committed intended feature changes as `b65c22e` and pushed `giorgi/s1-07-offline-registry` to `origin`. Added publication receipt; preserved all acceptance checkboxes. | Fresh 103-test `pnpm check`, staged whitespace/diff inspection, and bounded 9-file credential scan passed. Push succeeded; no PR or merge created. No review, live operation, or full task acceptance invented. |
| 2026-12-05T14:09:56Z | Giorgi / OpenCode | S1-09–S1-10 | Recorded agreement approval (originally SC-03, now SC-04) and claimed the next offline batch on `giorgi/s1-09-s1-10-offline-agreements`, based on registry merge `16342f5`. | Clean working tree before changes; Node.js `24.14.0`, pnpm `8.15.0`. User supplied 103-test check evidence; no new passing checks claimed yet. |
| 2026-12-05T14:13:21Z | Giorgi / OpenCode | S1-09–S1-10 | Implemented the approved offline portions and terminal agreement demo; moved to IN_REVIEW and updated evidence/navigation. Recorded local registry PR #3 merge without claiming remote review or acceptance. | Fresh `pnpm check`: 165 tests passed, type checks/lint/build passed. Changed-price runner directly verified. Uncommitted; no dependency changes, live operations, task acceptance, or gate acceptance. |
| 2026-12-05T14:00:32Z | Nini / Claude Code | S1-03 | Claimed S1-03 as IN_PROGRESS on `nini/s1-03-config-readiness`, recorded SC-03, and added `packages/config` with per-process validation, secret-free readiness, `config:check`, tests, and documentation. | Local `pnpm check` passed with 95 tests; uncommitted, not pushed or run on GitHub. 0/96 tasks and 0/8 gates accepted. |
| 2026-12-05T14:11:36Z | Nini / Claude Code | S1-03 | Self-review fixes: rebased uncommitted work onto `main` at `16342f5`, merged tracking conflicts keeping both sides, renumbered the S1-03 scope change to SC-03, made CLI tests path-safe, and rejected API keys in `OPENAI_MODEL`. | `pnpm check` passed with 135 tests; space/Georgian-path run passed. Uncommitted; not pushed or run on GitHub. 0/96 tasks and 0/8 gates accepted. |
| 2026-12-05T14:23:19Z | Giorgi / OpenCode | S1-03, S1-09–S1-10 | Started feature synchronization with fetched config PR #4 merge `3cf4784`. Resolved documentation conflicts preserving both histories; renamed only Giorgi's agreement approval SC-04 and corrected config publication/review status. | Existing feature commit `0ed0eaf` is published. Config PR/main CI success and technical review are recorded; combined local checks and correction push are pending. No main merge or task/gate acceptance. |
| 2026-12-05T14:24:48Z | Giorgi / OpenCode | S1-03, S1-09–S1-10 | Recorded config review/CI evidence and verified the locally synchronized feature snapshot. Preserved Nini's config code, both task histories, and all unchecked gates. | Frozen offline install and `pnpm check` passed with 197 tests. Correction commit/push and feature PR CI pending at this record; no open feature PR found. No main merge or task/gate acceptance. |
| 2026-12-05T14:26:18Z | Giorgi / OpenCode | S1-09–S1-10 | Committed and pushed synchronization/correction `78832ff` to the feature branch; recorded actual publication evidence. | Final pre-push check passed with 197 tests; links/counts/approval IDs verified. Main remains at `3cf4784`; feature PR CI and Nini's review pending. No force-push, main merge, live operation, or task/gate acceptance. |
| 2026-12-05T14:41:12Z | Nini / Claude Code | S1-04–S1-07, S1-09–S1-12 | Recorded Nini's code review of `main` at `fc22b48`, updated merged PR #5 status, and started review follow-up hardening on `nini/review-main`. | `pnpm check` 203 passed; uncommitted, not pushed or run on GitHub. 0/96 tasks and 0/8 gates accepted. |
| 2026-12-05T14:58:45Z | Nini / Claude Code | S1-04–S1-07, S1-09–S1-12 | Second review pass on `nini/review-main`: binding helper now compares request/offer content and delivered product; CI push runs use per-commit concurrency groups; receipt slot bounded by u64; fixture timestamps drop milliseconds. | `pnpm check` 208 passed; `actionlint` passed. Uncommitted; not pushed or run on GitHub. 0/96 tasks and 0/8 gates accepted. |
| 2026-12-05T15:11:16Z | Nini / Claude Code | S1-04–S1-07, S1-09–S1-12; S0-10 | Recorded PR #6 merge `7e9956b` and its successful PR/main CI. Claimed S0-10 as IN_REVIEW on `nini/s0-10-trust-boundaries` and added the trust-boundaries proposal with a TB-1–TB-9 acceptance table. | Read-only GitHub API lookup; static source/code comparison. Documentation only; uncommitted. 0/96 tasks and 0/8 gates accepted. |
| 2026-12-05T16:45:53Z | Giorgi / OpenCode | S1-08; local S1-09–S1-10 integration | Recorded SC-05 and claimed the approved local A2A batch on `giorgi/s1-08-local-a2a`. | Clean working tree before branch creation; Node.js `24.14.0`. Registry reports SDK `1.3.0` requires Node >=20; actual compatibility tests remain pending. |
| 2026-12-05T16:53:45Z | Giorgi / OpenCode | S1-08; local S1-09–S1-10 integration; B-04 | Implemented and verified the SC-05 loopback A2A batch, then updated documentation. Moved the batch to IN_REVIEW and B-04 to partially resolved without accepting Nini's S0-06 or any gate. | `pnpm check`: 246 tests, 38 new cases; frozen offline install and audit passed. SDK 1.3.0/A2A 1.0 independent processes exchange signed offers and synthetic delivery. Uncommitted; 0/96 tasks and 0/8 gates accepted. |
| 2026-12-05T17:04:17Z | OpenCode | S1-01–S1-02, S1-04–S1-06, S1-08–S1-12; S0-10 merge tracking | Recorded SC-06, checked ten technically complete tasks, removed their active claims, and added per-task completion evidence. Corrected stale local A2A/trust-proposal publication status using local Git history; preserved dated history. | Local `main`/`origin/main` at `730f624`; PR #7 merge `25eef38`, PR #8 merge `730f624`. Fresh `pnpm check`: 246 passed, type checks/lint/build passed. 10/96 complete, Giorgi 7/48, Nini 3/48; 0/8 gates. Documentation only, uncommitted; no fresh GitHub lookup or external operation. |
| 2026-12-05T17:08:12Z | OpenCode | S0-01–S0-04, S0-11; S0-10 review | At the user's request, prepared S0 readiness records; mapped official main/Solana requirements and deadline; identified unresolved scope/eligibility questions; prepared a real-user walkthrough; corrected S0-10-R1/R2 document wording. | Official read-only sources and current code inspected on `20cd0f1`. Team capacity, exact scenario confirmation, live permissions, customer feedback, and teammate risk acceptance are not invented. Counts stay 10/96 tasks and 0/8 gates; documentation-only, uncommitted. |
| 2026-12-05T17:15:04Z | Giorgi / OpenCode | S1-07 | Recorded transport approval (originally branch-local SC-07; now SC-10) and claimed the pinned HTTPS implementation on a new feature branch. | Base `20cd0f1`; existing S0 documentation edits preserved. No external connection or new dependency authorized. |
| 2026-12-05T17:20:07Z | Giorgi / OpenCode | S1-07 | Implemented bounded HTTPS transport, connection-time DNS/SSRF checks, shared pinned SDK card validation, and 91 offline regression cases. Moved task to IN_REVIEW and updated evidence. | Fresh `pnpm check`: 337 passed; type checks/lint/build passed. SDK discovery and POST tested with injected transport; existing loopback process demos passed. Uncommitted, no live endpoint or publication; 10/96 tasks and 0/8 gates remain. |
| 2026-12-05T17:23:35Z | Giorgi / OpenCode | S2-02 | Recorded SC-08 approval, created `giorgi/s2-02-offline-sessions`, and claimed offline session work while preserving all S1-07/S0 edits. S2 changed to IN_PROGRESS. | No new dependencies, production startup, database, model, wallet, payment, commit, or push. |
| 2026-12-05T17:27:27Z | Giorgi / OpenCode | S2-02 | Implemented credential/session/expiry/logout/cookie/CSRF core with an injected store and 84 offline regression tests. Moved the approved portion to IN_REVIEW; documented deferred durable/route integration. | Final `pnpm check`: 421 passed, type checks/lint/build passed. Prior 337 cases remain passing. Temporary storage only in tests; no live operations or publication. Counts remain 10/96 tasks and 0/8 gates. |
| 2026-12-05T17:54:49Z | Giorgi / OpenCode | S1-07/S2-02 | Recorded SC-09 approval and claimed local HTTP integration on the existing branch, preserving earlier work. | No production startup, database, external provider, model, wallet, payment, commit, or push approved. |
| 2026-12-05T18:00:51Z | Giorgi / OpenCode | S1-07/S2-02 | Implemented bounded session HTTP handlers and verified them through loopback requests; added actual Node HTTPS DNS-rejection evidence. Returned S2-02 to IN_REVIEW and updated current evidence. | Final check: 457 tests, nine files, type checks/lint/build passed; targeted 127 passed. Added 33 HTTP and three HTTPS cases. No external socket/TLS handshake or publication; counts remain 10/96 tasks and 0/8 gates. |
| 2026-12-05T16:53:27Z | Nini / Claude Code | S0-10, S1-01–S1-03, S1-12; S0-05, S0-06, S0-08 | Recorded SC-07: early acceptance reported by Nini for Giorgi and Nini, and approval of Nini's A2A/Devnet spike operations. Checked S0-10, S1-01, S1-02, S1-03, S1-12; added completion evidence; updated B-03/B-04/B-06. | PR #7 CI (runs 47543659051, 47543671331) verified via read-only GitHub API. 5/96 tasks and 0/8 gates accepted. |
| 2026-12-05T17:04:55Z | Nini / Claude Code | S0-05, S0-06 | Claimed and implemented the isolated spike setup and A2A spike; moved both to IN_REVIEW with [spike evidence](spike-evidence.md). | `pnpm check` 208 passed; audit clean; spike 11/11. Uncommitted. 5/96 tasks and 0/8 gates accepted. |
| 2026-12-05T17:54:51Z | Nini / Claude Code | S0-05, S0-06, S0-08 | Recorded PR #9 merge `bd455a5` with successful PR/main CI and completed S0-05 and S0-06. Claimed S0-08 on `nini/s0-08-devnet-spike`; added the Devnet spike and a labelled local-validator rehearsal; recorded the Devnet funding blocker (airdrop HTTP 410). | Local rehearsal 6/6; `pnpm check` 246. No Devnet transaction sent. 14/96 tasks and 0/8 gates complete. |
| 2026-12-05T18:12:16Z | Nini / Claude Code | S0-08; B-06 | After faucet funding, ran the Devnet spike: test mint created and one checked 2.5-token transfer with agreement memo finalized and independently verified ([Explorer](https://explorer.solana.com/tx/3PTfSvwTMLidcCqKNEoqN961gyhpK2ubCo1EMwx2emuQE97zUPcqavbSPXtGB9R6zMYPUPU5aB1WW1Zoq6erBAtt?cluster=devnet)). Moved S0-08 to IN_REVIEW (completes on merge); resolved B-06 for S0-08. | 6/6 checks plus Solana CLI confirmation. Uncommitted. 14/96 tasks and 0/8 gates complete. |
| 2026-12-05T18:16:39Z | OpenCode | Feature synchronization; S0/S1/S2 tracking | At the user's explicit request, fetched main `bd455a5` and prepared its merge into feature `45f4a7d`; preserved both histories and accepted tasks, resolved document conflicts, and mapped Giorgi's duplicate SC-07 to SC-10. | Frozen install and `pnpm check` passed (457 tests); Nini's isolated spike passed 11/11. Source and lockfile unchanged from their respective parents; 12/96 tasks, 0/8 gates, ten unique scope IDs. Verified local merge snapshot, not a GitHub merge or push. |
| 2026-12-05T18:26:20Z | Nini / Claude Code | Main synchronization; S0-05, S0-06, S0-08 tracking | Merged `origin/main` at PR #11 merge `d7e538d` into `nini/s0-08-devnet-spike` (`4f07a54`). Kept main's S1-07/S2-02 records, SC-08–SC-10, B-07 update, and handoffs together with the S0-08 records; removed the completed S0-05–S0-06 activity row (its completion evidence remains); combined progress counts. | Frozen offline install; `pnpm check` 457 passed (nine files); A2A spike 11/11; 152 links, 0 broken. 14/96 tasks and 0/8 gates complete. |
| 2026-12-05T18:43:34Z | Nini / Claude Code | S0-08; spike key storage | Recorded PR #10 merge `a9a1a82` with successful PR/main CI and completed S0-08 (removed its activity row, added completion evidence, updated stale S0-02/S0-04 cells with dated notes). At Nini's request, moved the Devnet spike keys from `~/.aetherx-devnet` into the git-ignored `spikes/devnet/.env` (base58, mode 0600, refused unless git-ignored and owner-only), added `.env.example`, and deleted the old folder after verifying identical addresses. | Frozen offline install; `pnpm check` 457 passed; keys load from `.env` with unchanged addresses; create/update/permission-refusal paths tested in a throwaway copy; 155 links, 0 broken; no secret value in any tracked or untracked non-ignored file. 15/96 tasks and 0/8 gates complete. No Devnet transaction. |
| 2026-12-05T18:57:03Z | Nini / Claude Code | S0-09; B-04 | Claimed S0-09 and recorded the pinned stack in [stack-pins.md](stack-pins.md): tested versions, Solana versions tested only in spikes, assumed choices, and seven spike-driven architecture changes. Marked S0-09 BLOCKED on the S0-07 model choice; updated B-04. | Frozen install; `pnpm check` 457 passed; `pnpm audit` clean; 170 links, 0 broken. Uncommitted. 15/96 tasks and 0/8 gates complete. |
| 2026-12-05T19:09:39Z | Nini / Claude Code | S3-02, S3-04; SC-11 | Recorded SC-11; claimed and implemented S3-02 network/account checks and S3-04 narrow transfer construction/inspection in `packages/solana`; moved both to IN_REVIEW with [settlement evidence](settlement-evidence.md). | `pnpm check` 511 passed (54 new); `pnpm audit` clean; 179 links, 0 broken. Uncommitted. 15/96 tasks and 0/8 gates complete. |
| 2026-12-05T19:23:24Z | Nini / Claude Code | S3-02, S3-04, S3-03; SC-12 | Recorded PR #14 merge `e6ba8e6` with successful PR/main CI and completed S3-02 and S3-04. Recorded SC-12; claimed S3-03 and implemented payment-key loading, the narrow settlement signer, worker assembly, and isolation tests in `apps/payment-worker`; S3-03 stays IN_PROGRESS pending database role (S2-01) and network restriction (S7-01). | `pnpm check` 545 passed (34 new); `pnpm audit` clean; 184 links, 0 broken. Uncommitted. 17/96 tasks and 0/8 gates complete. |
| 2026-12-05T19:41:52Z | Nini / Claude Code | S2-01, S3-03; SC-13 | Recorded SC-13. Claimed S2-01 and implemented PostgreSQL migrations, exact money columns, financial constraints, per-process roles, the migration runner, and database tests with a CI PostgreSQL service. Finished S3-03 with the worker's database role and Compose network isolation (internal networks, a CONNECT proxy allowlisted to the Devnet RPC, a Docker isolation check). Both IN_REVIEW. | `pnpm check` 582 passed with the database; Docker isolation check 25/25; mutations caught (SQL 7/7, proxy 3/3, Compose 2/2). Uncommitted. 17/96 tasks and 0/8 gates complete. |
| 2026-12-05T20:02:10Z | Nini / Claude Code | S2-01, S3-03, S3-05; SC-17 | Recorded PR #15 merge `266e4d7` with successful PR/main CI (PostgreSQL service) and completed S2-01 and S3-03. Recorded SC-17; claimed S3-05 and implemented the fenced settlement lease (migration 0003), settlement persistence, and the worker's sign-once-and-persist flow. S3-05 IN_REVIEW. | `pnpm check` 606 passed with the database; 15/15 mutations caught; `pnpm audit` clean. Uncommitted. 19/96 tasks and 0/8 gates complete. |
| 2026-12-05T20:11:34Z | Nini / Claude Code | S3-06; SC-18 | Recorded SC-18. Claimed S3-06 on the S3-05 branch and implemented bounded broadcasting of persisted bytes only (migration 0004, `reserveBroadcast`, `recordBroadcastResult`, `JsonRpcError`, `broadcastSettlementAttempt`). S3-06 IN_REVIEW. | `pnpm check` 622 passed with the database; 14/14 mutations caught; `pnpm audit` clean; fake RPC only. Uncommitted. 19/96 tasks and 0/8 gates complete. |
| 2026-12-05T20:19:15Z | Nini / Claude Code | S3-07; SC-19 | Recorded SC-19. Claimed S3-07 on the same branch and implemented reconciliation from Devnet-verified signature statuses with forward-only attempt states and evidence. S3-07 IN_REVIEW. | `pnpm check` 633 passed with the database; 12/12 mutations caught; `pnpm audit` clean; fake RPCs only. Uncommitted. 19/96 tasks and 0/8 gates complete. |
| 2026-12-05T20:37:24Z | Nini / Claude Code | S3-08; SC-20 | Recorded SC-20. Claimed S3-08 on the same branch and implemented safe expiry/retry: no automatic rebuild, conclusive-evidence-only endings, API-only fresh authorization, and database guards against manual resets. S3-08 IN_REVIEW. Renamed the unpushed branch to `nini/s3-05-s3-08-settlement-attempts` to cover S3-05–S3-08. | `pnpm check` 658 passed with the database; 45 mutations: 43 caught by tests, 1 by the typecheck, 1 unreachable defensive mapping (documented); `pnpm audit` clean; fake RPCs only. Uncommitted. 19/96 tasks and 0/8 gates complete. |
| 2026-12-05T20:54:37Z | Nini / Claude Code | S3-05–S3-08; SC-17–SC-20 | Moved the uncommitted S3-05–S3-08 work onto `main` at `e6c7b0a` (PR #16, Giorgi's S4-01). Kept both sides of the tracking conflicts. Renumbered Nini's unpushed scope changes SC-14–SC-17 to SC-17–SC-20, because `main` already uses SC-14–SC-16; Giorgi's IDs are unchanged. The S4 row shows IN_PROGRESS from `main` together with the S2/S3 counts from PR #15. | Frozen install; `pnpm check` 771 passed with the database (685 + 86 skipped without it); `pnpm audit` clean; 237 links, 0 broken. Uncommitted. 19/96 tasks and 0/8 gates complete. |
| 2026-12-05T21:14:34Z | Nini / Claude Code | S3-05–S3-08, S2-09; SC-21 | Recorded PR #17 merge `ce36de0` with successful PR/main CI (runs 47568366627, 47568496040) and checked S3-05–S3-08. Recorded SC-21, claimed S2-09 on `nini/s2-09-authorization-ordering`, and implemented the signing authorization serialized with revocation on the policy row lock. S2-09 IN_REVIEW. | `pnpm check` 807 passed with the database; 33/33 mutations caught; `pnpm audit` clean. Uncommitted. 23/96 tasks (Giorgi 7/48, Nini 16/48) and 0/8 gates complete. |

## Release Checklist Mapping

Use this mapping to check that no required part of the agreed MVP is omitted. Completion remains tracked by the task checkboxes above, not a second duplicated checklist.

| Required outcome | Task / gate evidence |
| --- | --- |
| One concrete user problem and bounded MVP | S0-03, S0-11 |
| Independent agent communication and accepted terms | S1-08–S1-11, S1-GATE, S4-12 |
| Human permissions, budgets, and safe revocation | S2-02–S2-12, S5-02, S5-06, S5-10 |
| Real meaningful Solana Devnet operation | S3-12, S3-GATE, S4-12, S7-08 |
| No duplicate repayment during failure/restart | S3-05–S3-11, S6-03–S6-05 |
| Real AI involvement with bounded validation | S4-01–S4-12, S4-GATE |
| Clear UI, result, and verified receipt | S5-01–S5-12, S5-GATE |
| Failure scenario shown honestly | S6-10, S7-09 |
| Tests, reproducible setup, and public-safe code | S6-12, S7-01–S7-06, S7-10 |
| English overview/video and team information | S7-07, S7-09, S7-11 |
| Actual approved submission | S7-12, S7-GATE |

**Project completion:** All in-scope tasks and gates accepted with evidence. A checked backlog is not a guarantee of market demand, production safety, or hackathon victory.
