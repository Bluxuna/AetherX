# AetherX Knowledgebase — Start Here

This file is the navigation entry point for agents and contributors. Use the links below to find product decisions, the Georgian translation, architecture recommendations, build requirements, and current task progress without reading every document.

## Recommended Reading Order

1. Read the [English product concept](aetherx-agentic-payments.md) for the problem, intended users, MVP, and scope.
2. Use the [Georgian product concept](aetherx-agentic-payments.ka.md) when Georgian explanations are needed. It translates the same concept; it is not a separate product design.
3. Read the relevant sections of the [architecture and technology plan](aetherx-architecture.md) before proposing or implementing technical changes.
4. Read [sprints.md](sprints.md) for Giorgi/Nini task ownership, checkable tasks, prerequisites, current claims, blockers, completion evidence, and handoffs.
5. Inspect actual code, dependency files, and repository instructions before implementation. These documents describe plans, not proof that features exist.

## File Map

All paths in this table are relative to `knowledgebase/`.

| File | Language | What is written there |
| --- | --- | --- |
| [init.md](init.md) | English | This navigation index, topic lookup, document status, and maintenance guidance. |
| [aetherx-agentic-payments.md](aetherx-agentic-payments.md) | English | Approved idea: personal-agent coordination, paid service agreements, user permissions, meaningful Solana integration, MVP, demo, hackathon criteria, and limitations. |
| [aetherx-agentic-payments.ka.md](aetherx-agentic-payments.ka.md) | Georgian | Georgian version of the product concept, with corresponding numbered sections. |
| [aetherx-architecture.md](aetherx-architecture.md) | English | Proposed technology stack, component boundaries, A2A extension, identity, signing, state/data model, budget controls, Devnet settlement/recovery, model design, alternatives, repository layout, build gates, tests, and sources. |
| [sprints.md](sprints.md) | English | Working MVP backlog: eight sprints, stable checkable task IDs, Giorgi/Nini ownership, dependencies, acceptance conditions, progress, blockers, evidence, handoffs, branch/push workflow, scope changes, and update log. |
| [foundation-evidence.md](foundation-evidence.md) | English | Foundation, registry, agreements, CI, and local A2A evidence; current merged-main check: 246 tests. Ten technical tasks complete under SC-06; no accepted gates. Historical versions, reviews, and publication records preserved. |
| [trust-boundaries.md](trust-boundaries.md) | English | S0-10 boundaries: backend-enforced custody and key holders, signing-authorization cutoff, uncertain-payment rules, result-quality limits, post-delivery provider risk, and the TB-1–TB-9 acceptance table. Accepted by both teammates (SC-07). |
| [foundation-evidence.md — local A2A](foundation-evidence.md#local-a2a-fixture-integration-s1-08) | English | SDK 1.3.0/A2A 1.0 independent loopback providers and signed fixtures, merged through PR #8 at `730f624`. S1-08–S1-10 technically complete under SC-06; 246 merged-main tests passed. No live execution or gate acceptance. |
| [spike-evidence.md](spike-evidence.md) | English | S0-05 spike setup and S0-06 A2A spike (complete, PR #9); S0-08 Devnet transfer spike (verified on Devnet; transfer and Explorer link recorded). Versions, checks, and findings for S0-09/S1-08/S3. Not product code or gate acceptance. |

## Topic Lookup

| Question or task | Read this location |
| --- | --- |
| What problem do we solve, and who uses it? | Product concept, [§1 Problem and Vision](aetherx-agentic-payments.md#1-problem-and-vision) and [§2 Initial User and Use Case](aetherx-agentic-payments.md#2-initial-user-and-use-case). |
| What is the product and its agent agreement lifecycle? | Product concept, [§3 Product Definition](aetherx-agentic-payments.md#3-product-definition). |
| What must the MVP do from start to finish? | Product concept, [§4 Core MVP Flow](aetherx-agentic-payments.md#4-core-mvp-flow). |
| Why use Solana rather than ordinary messaging alone? | Product concept, [§6 Why Solana Is Meaningful](aetherx-agentic-payments.md#6-why-solana-is-meaningful). |
| What is the recommended technology stack? | Architecture, [§2 Recommended Stack](aetherx-architecture.md#2-recommended-stack). |
| Why A2A, deterministic workflows, existing token programs, and isolated signing? | Architecture, [§3 Main Architecture Decisions](aetherx-architecture.md#3-main-architecture-decisions). |
| Which processes exist, and who can access keys/data? | Architecture, [§4 Process Boundaries](aetherx-architecture.md#4-process-boundaries). |
| How do discovery, authentication, signed messages, and agreement hashes work? | Architecture, [§5 Protocol and Identity](aetherx-architecture.md#5-protocol-and-identity). |
| Where are states, tables, budget reservations, revocation, and concurrency rules? | Architecture, [§6 State, Data, and Financial Invariants](aetherx-architecture.md#6-state-data-and-financial-invariants). |
| How do we construct, verify, and recover Devnet payments without duplicate settlement? | Architecture, [§7 Solana Settlement and Recovery](aetherx-architecture.md#7-solana-settlement-and-recovery). |
| Which model is proposed, and what should AI never control? | Product concept, [§5 AI Responsibilities](aetherx-agentic-payments.md#5-ai-responsibilities); architecture, [§8 Model Design, Quality, and Cost](aetherx-architecture.md#8-model-design-quality-and-cost). |
| How should UI progress, approvals, receipts, and logs work? | Architecture, [§9 User Experience and Observability](aetherx-architecture.md#9-user-experience-and-observability). |
| Why not Python, Next.js, x402, an agent framework, or custom escrow by default? | Architecture, [§10 Alternatives and Tradeoffs](aetherx-architecture.md#10-alternatives-and-tradeoffs). |
| Where do implementation files live? | Architecture, [§11 Proposed Repository Structure and Files Affected](aetherx-architecture.md#11-proposed-repository-structure-and-files-affected), and the root [README](../README.md#workspace). App/package boundaries now exist; most runtime integrations remain disabled skeletons. |
| In what order should we build, and what proves each step works? | Architecture, [§12 Build Plan with Independent Verification Gates](aetherx-architecture.md#12-build-plan-with-independent-verification-gates). |
| What tasks are done, active, blocked, or available next? | Sprint backlog, [Progress Snapshot](sprints.md#progress-snapshot), [Activity Board](sprints.md#activity-board), and [Blocker Register](sprints.md#blocker-register). |
| Which tasks belong to Giorgi or Nini, and how should they push changes? | Sprint backlog, [Team Allocation](sprints.md#team-allocation), [Component and Shared-File Ownership](sprints.md#component-and-shared-file-ownership), [Two-Person Delivery Order](sprints.md#two-person-delivery-order), and [Branch, Review, and Push Workflow](sprints.md#branch-review-and-push-workflow). |
| How should agents claim tasks, mark completion, and leave updates? | Sprint backlog, [Tracking Rules](sprints.md#tracking-rules), [Definition of Done](sprints.md#definition-of-done), [Completion Evidence](sprints.md#completion-evidence), [Agent Handoffs](sprints.md#agent-handoffs), and [Change Log](sprints.md#change-log). |
| What must be tested? | Architecture, [§13 Verification Matrix](aetherx-architecture.md#13-verification-matrix); product concept, [§13 Acceptance Checks and Submission Evidence](aetherx-agentic-payments.md#13-acceptance-checks-and-submission-evidence). |
| What should the demo show? | Product concept, [§10 Demo Plan](aetherx-agentic-payments.md#10-demo-plan). |
| What is the proposed first demo scenario? | Sprint [S0-03 First demo scenario](sprints.md#s0-03-first-demo-scenario): ceramic-mug bilingual content, two offers, bounded delegation, and a changed-price rejection. IN_REVIEW; exact terms await confirmation. |
| What is out of scope, and what is not guaranteed? | Product concept, [§11 Scope Boundaries and Limitations](aetherx-agentic-payments.md#11-scope-boundaries-and-limitations); architecture, [§14 Remaining Risks and Production Boundary](aetherx-architecture.md#14-remaining-risks-and-production-boundary). |
| Who must be trusted, when can a payment no longer be stopped, and which risks does the team accept? | [Trust and revocation boundaries](trust-boundaries.md) (S0-10, accepted) and its [accepted decisions](trust-boundaries.md#6-decisions-to-accept). |
| Does the A2A SDK work with our signed envelopes? | [Spike evidence](spike-evidence.md#s0-06--independent-a2a-communication): `@a2a-js/sdk` `1.3.0`, A2A `1.0`, three local processes; findings for S1-08. |
| How does the idea match judging criteria and submission requirements? | Product concept, [§12 Hackathon Alignment](aetherx-agentic-payments.md#12-hackathon-alignment) and [§13 Acceptance Checks and Submission Evidence](aetherx-agentic-payments.md#13-acceptance-checks-and-submission-evidence). |
| Where are official technical references and unverified assumptions? | Architecture, [§1 Current Architecture and Evidence](aetherx-architecture.md#1-current-architecture-and-evidence) and [§15 Sources and Verification Limits](aetherx-architecture.md#15-sources-and-verification-limits). |
| Which code and checks exist today? | [Foundation evidence](foundation-evidence.md#implemented-files-and-behavior), [actual verification](foundation-evidence.md#commands-actually-run), root [README](../README.md), and [AGENTS.md](../AGENTS.md). |
| Is the foundation merged, and what is implemented versus partial? | Sprint [Progress Snapshot](sprints.md#progress-snapshot) and [Completion Evidence](sprints.md#completion-evidence). Ten technical tasks are complete under SC-06 on merged `main` at `730f624`; S1-03/S1-07 remain partial and gates remain unchecked. |
| Has Nini's CI been reviewed and run on GitHub? | Sprint [S1-12 CI verification and review](sprints.md#s1-12-ci-verification-and-review). PR #2 merged at `375dd12`; PR and main CI passed; technical review found no blocking CI code defect. |
| What does the offline provider registry implement? | [Offline provider registry evidence](foundation-evidence.md#offline-provider-registry-s1-07): trusted immutable configuration, metadata/offer checks, and pinned public identities. No discovery, transport, or spending authorization. |
| What can I run now? | [README demo commands](../README.md#run-the-offline-agreement-demo) and [offline agreement evidence](foundation-evidence.md#offline-agreement-selection-and-acceptance-s1-09s1-10): signed fixture-offer selection, immutable acceptance, and visible rejection cases. No work dispatch or payments. |
| Can independent providers exchange real A2A messages locally? | [Local A2A demo](../README.md#run-the-local-a2a-fixture-demo) and [evidence](foundation-evidence.md#local-a2a-fixture-integration-s1-08): two separate loopback provider processes exchange signed fixtures using the official SDK. Synthetic results only; no paid work or payments. |

For Georgian product explanations, open `aetherx-agentic-payments.ka.md` and use the same numbered section as the English concept. No Georgian architecture translation currently exists.

## Status and Important Boundaries

- The product concept is approved as an idea. The architecture is a proposed implementation plan, not blanket approval to build or deploy it.
- The sprint backlog tracks the agreed MVP, not a production financial platform. Keep its checkboxes and evidence current; do not treat listed tasks as already implemented or automatically authorized.
- Current status (2026-12-05T17:04:17Z): local `main` and `origin/main` are at PR #8 merge `730f62422da3f8cdeb545212b4037c300e893fd6`, containing A2A commit `6448876` and trust-proposal PR #7 merge `25eef38`. Fresh `pnpm check` passed: type checks, lint, build, and 246 tests. Under the user's [SC-06 tracking request](sprints.md#scope-changes-and-follow-up-work), ten technical tasks are complete: S1-01–S1-02, S1-04–S1-06, S1-08–S1-12. Giorgi: 7/48; Nini: 3/48; overall: 10/96. S1-03 startup wiring and S1-07 non-local protection remain incomplete; all eight gates remain unchecked. No new teammate sign-off, live model, wallet, payment, GitHub CI lookup, commit, or push is claimed. This supersedes older zero-completion and pending-publication statements below; dated records remain historical.
- Nini's branch `nini/s0-05-s0-06-a2a-spike-v2` (from `main` at `20cd0f1`) adds [SC-07](sprints.md#scope-changes-and-follow-up-work): S0-10 (TB-1–TB-9 accepted by both teammates) and S1-03 (accepted with its startup-wiring limitation) are complete, giving Nini 5/48 and 12/96 overall. S0-05/S0-06 were completed through PR #9 at `bd455a5` (14/96 overall, Nini 7/48); S0-08 was verified on Devnet on `nini/s0-08-devnet-spike` and completes on merge ([evidence](spike-evidence.md#s0-08--devnet-test-token-settlement)).
- Current `main` (recorded 2026-12-05T15:11:16Z) is PR #6 merge `7e9956b`: Nini's review follow-up hardening (envelope lifetime, agreement binding, JSON depth, budget cap, API tests in `apps/api`, CI concurrency). PR and main CI passed; 208 local tests. Giorgi's review of it is pending. Older `main` references in the bullets below are historical. The [S0-10 trust-boundaries proposal](trust-boundaries.md) merged through PR #7 at `25eef38`.
- The offline S1-07 registry and preserved S0-03 scenario proposal were committed as `b65c22e` and merged through PR #3 at `16342f5`. Fetched `origin/main` is now at config PR #4 merge `3cf4784`. The registry's original check had 103 tests; the foundation had 64. Historical publication evidence is preserved.
- The S1-09/S1-10 batch was published as `0ed0eaf`; synchronization/correction `78832ff` is now committed and pushed on `giorgi/s1-09-s1-10-offline-agreements`, including config merge `3cf4784`. Frozen offline installation and `pnpm check` passed with 197 tests. Approval IDs and both task histories are preserved. It later merged through PR #5 at `fc22b48` with passing PR/main CI, and Nini's review is recorded. See [agreement evidence](foundation-evidence.md#offline-agreement-selection-and-acceptance-s1-09s1-10) and [README.md](../README.md). No task/gate acceptance is claimed.
- Shared-branch foundation checks, Nini's historical review, and S1-12 technical review/CI results are recorded. SC-06 records technical completion without an additional teammate approval; S0-GATE remains unaccepted.
- S1-03 (`packages/config`: per-process configuration validation and secret-free readiness via `config:check`) is merged through PR #4 at `3cf4784`. PR/main CI passed and OpenCode reviewed it for Giorgi. It remains IN_REVIEW for acceptance; startup wiring/connectivity and S0-GATE or an explicit acceptance exception remain deferred. Nini's review of the foundation and S1-07 is recorded at `fc22b48`.
- The user's “do all this” approval permits the local foundation batch and temporary skeleton coverage for Nini only. [SC-01](sprints.md#scope-changes-and-follow-up-work) records the early dependency exception. No sprint gate, live model/Devnet operation, push, or deployment is approved or completed by these checks.
- [SC-02](sprints.md#scope-changes-and-follow-up-work) separately approves the offline S1-07 registry before S0-GATE. Its partial implementation is in review; metadata fixtures do not establish SDK compatibility, network SSRF protection, or permission to spend.
- SC-03 records Nini's early offline S1-03 configuration scope. SC-04 records Giorgi's offline S1-09/S1-10 agreement scope. SC-05 supplies independent local provider integration; SC-06 records verified technical completion. These exceptions do not authorize paid work, durable financial execution, or later sprint gates.
- Use Solana Devnet and test funds only. Real funds and mainnet payments are prohibited for this hackathon.
- The selected design uses off-chain agent communication and on-chain settlement, not an on-chain record of every conversation.
- MVP spending limits are backend-enforced. Do not describe them as smart-contract-enforced permissions or trustless custody.
- Structured outputs and hashes do not guarantee service quality, truth, delivery, or user authorization.
- Local A2A SDK compatibility is demonstrated by SC-05 tests; S0-06 ownership/acceptance and stack-wide S0-09 remain pending. Model access/quality, Devnet dependencies, team capacity, and the main GAIA requirements still require architecture Gate 0 checks.
- Keep product intent, proposed technical details, and observed implementation behavior distinct. If documents conflict, surface the conflict rather than silently inventing a resolution.

## Keeping This Index Useful

When adding, renaming, or substantially changing a knowledgebase document:

1. Update the file map and relevant topic links here.
2. Keep local links and section anchors valid.
3. Identify whether the document describes an idea, a proposal, implemented behavior, or verified evidence.
4. Keep the English and Georgian concept versions aligned when product decisions change; flag translation drift explicitly.
5. Update the repository-status note when implementation files appear. Do not copy detailed architecture into this index; link to its maintained source.
6. Update task progress in `sprints.md`, not in a duplicate checklist here. Link any new evidence documents from this index.
