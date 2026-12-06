# AetherX — MVP Architecture and Technology Decisions

> Build a small agreement and payment layer for independently running personal and service agents. Use standard agent communication off-chain, deterministic financial controls, and verified test-token settlement on Solana Devnet.

**Status:** Proposed MVP architecture with a locally implemented foundation and SC-05-approved loopback A2A fixture integration. Live model/payment integrations and sprint gates remain unverified.

> **Update (2026-12-06):** The status line above is historical. The live model and Devnet payment path has now run end to end; see [Shipped implementation](#shipped-implementation-2026-12-06). Gate status lives in [sprints.md](sprints.md).

**Scope:** The [English concept](aetherx-agentic-payments.md) and [Georgian concept](aetherx-agentic-payments.ka.md). This architecture preserves direct agent coordination and permission-bound payments, not the original idea of placing every conversation message on-chain.

## Shipped implementation (2026-12-06)

_Recorded at 2026-12-06T08:08:44Z (UTC) under [SC-31](sprints.md#scope-changes-and-follow-up-work)._ This section separates what the code contains from what the rest of this document still proposes. Plain-language summary: [project overview](project-overview.md).

| Component | Exists now | Still proposed or not built |
| --- | --- | --- |
| Coordinator (`apps/api`) | `runContentJob` in `src/workflow.ts`: 1 extraction call, durable job, deterministic quotes and selection, immutable acceptance, atomic reservation, dispatch, independent result validation, signing authorization. `resumeContentJob` resumes a `WORKING` job. Demo sessions and embeddable authenticated dashboard job/policy routes and SSE on `node:http`. | No running production API service: `apiEnabled = false`. Dashboard integration with the live S4 runtime remains pending. |
| Provider agents (`apps/service-agent`) | Tariff providers on A2A 1.0 (`@a2a-js/sdk`) with signed commerce messages, a durable PostgreSQL task store, and model content generation only after a valid acceptance. | `serviceAgentEnabled = false`. In the live test and the demo, both providers run on separate loopback ports inside one process. No public hosts. |
| Model (`packages/llm`) | Azure `DeepSeek-V4-Pro` through Chat Completions in JSON mode, using native `fetch`. Exactly 2 calls per job. Bounded output tokens. No automatic retry. | The OpenAI SDK / Responses API / `gpt-6.1-terra` choice in §2 and §8 was not used. |
| Database (`packages/db`) | PostgreSQL 18.7 with plain `pg` (no ORM). Migrations 0001–0017, per-process roles, and triggers. 0016 requires a validated result before a job becomes payable; 0017 adds append-only human approvals and owner-checked dashboard locking. | Kysely was not adopted. |
| Payment worker (`apps/payment-worker`) | Only key holder. Persists signed bytes under a fenced lease before sending. Broadcasts only those bytes, reconciles to finalized, and verifies the receipt from the transaction. | Entry point disabled. In S4-12 and in the demo, it ran in the same process after the agent phase, not in its Compose network. |
| Solana (`packages/solana`) | Devnet-only checks. Exactly `transferChecked` + memo `aetherx:v1:<agreement hash>`, with no compute-budget instructions. Test mint `stNM8D5n…` (6 decimals, original SPL Token program). | — |
| Web dashboard (`apps/web`) | React/Vite guided dashboard with recorded-event replay, explicit policy/approval controls, validated-result and verified-receipt views; opt-in loopback fixture and Playwright checks. | Live S4 runtime integration and human usability acceptance remain open. The separate live demo is `scripts/live-demo.mjs`. |
| Infrastructure (`infra`) | `compose.yaml` with PostgreSQL, an egress proxy, and the payment worker (isolation slice, `pnpm infra:check`). CI on GitHub Actions with PostgreSQL and S5 Chromium tests configured. | Full Compose stack (S7-01). Pino/observability. Supertest. S5 GitHub CI execution is not verified. |
| MCP / AP2 adapters | `apps/mcp-server` (read-only stdio MCP server, five tools); `packages/protocol/src/ap2.ts` (AP2 mandate simulation) | Built under SC-31 ([evidence](standards-evidence.md)); neither is in the payment path, and AP2 is a data-model simulation, not AP2 on the wire. |

**Live evidence:**
- [S4-12 workflow](ai-evidence.md#s4-12--live-end-to-end-agent-workflow) ([transaction](https://explorer.solana.com/tx/54DLUMfeo7YsSNVp3HJMy6Wd19APoJobd8aBwtetmKejXHAuDYR9SP1TxSbw6mSmsbecrqzZPSnVQVhF2MRtKQnW?cluster=devnet));
- [S3-12 settlement](settlement-evidence.md#s3-12--one-complete-devnet-settlement);
- [demo run](settlement-evidence.md#demo-command-run-sc-30).

**Known gaps:**
- Ambiguous goals were first classified `ready`; fixed by the `content-intent:v2` prompt (S4-03, SC-31).
- 5 of 23 content calls returned invalid output.
- S4-10 human review found no invented facts and correct English, but Georgian issues in 7 of 16 realistic outputs (4 affecting meaning or grammar) that structural checks cannot catch ([observations](ai-evidence.md#s4-10--bilingual-evaluation)).

**Merged-tree update (2026-12-06T09:06:50Z):** The local feature branch combines
the S4 live implementation and the S5 offline dashboard. Historical statements
below that no UI, React/Vite, SSE or Playwright exists describe the pre-S5 tree.
React/Vite, native CSS, SSE and Playwright now exist; Tailwind, Pino and Supertest
remain unimplemented. The merge does not wire the live S4 runtime into the UI.
See [merge evidence](dashboard-evidence.md#remote-main-synchronization-2026-12-06t090650z).

## 1. Current Architecture and Evidence

### SC-35 optional bidirectional agent records

**SC-37 dashboard update (2026-12-06):** Ordinary local dashboard goals now use
`runQueuedContentJob` to enter the existing automatic A2A/record path without
rewriting the immutable raw request. `createAutomaticReplyFixture` can share
the dashboard database, drain both configured provider identities and create
policy-scoped listeners; its trusted job filter excludes legacy failure cases.
The preview's separate synthetic settlement loop consumes only its own
authorized jobs and never replaces existing/unknown attempts. B's escaped
answer and linked record signature remain visible outside story replay.
Plain preview startup shares the private `.env.agent-reply` fixture URL.
This does not enable live production startup or accept S5-GATE.

**SC-36 runtime update (2026-12-06):** Explicit-start `createAutomaticRecordRuntime`
loops now drain each isolated record identity's queue. The API's
`createAutomaticReplyRuntime` resumes only accepted owner/policy/buyer-bound jobs
after the verified finalized request, then observes B's automatically published
completion. A separate API-role session-lock pool avoids workflow-pool starvation;
redacted event counters cap dispatch attempts, and shutdown/lock-loss signals
stop further workflow commits where possible. No transaction spans external I/O.
`pnpm agent:reply:fixture` demonstrates the automatic path offline without manual
per-job worker steps. Public transaction ingestion, live key provisioning and
the original S5 raw-goal durable-work consumer remain outside this update.

`packages/protocol/src/agent-records.ts` defines bounded request/completion records. `packages/solana/src/agent-records.ts` constructs and independently verifies memo-only transactions. Migration 0018 stores immutable bindings and one signed attempt per record, separate public identity pins and fee allowances, and an isolated `aetherx_record_worker` role.

`apps/agent-record-worker` is an embeddable, disabled-startup boundary. Each instance wraps a dedicated agent identity, never the service-payment key. The worker proves Devnet, checks a fee quote against a separate cap, reserves that cap, signs and persists exact bytes before broadcasting, and verifies landed bytes/signatures/memos. Sends are bounded to three copies of the same bytes. Unknown or expired attempts keep their fee reservations; there is no replacement-signature path. Finalized success/failure records the actual fee once.

The optional coordinator channel queues the selected provider's request after acceptance and before dispatch; it pauses without starting work until the request is finalized. The provider channel checks that request before work and queues a response only after durable task completion. The response references the request signature and SHA-256 of the content's PostgreSQL JSONB text representation, matching migration 0016. The coordinator independently validates the result; a finalized completion record alone never authorizes payment. A trigger rejects payment-intent creation for record-enabled jobs without both finalized linked records and a matching accepted result.

Existing workflows without the optional channel retain their previous contract. This is not the missing S5 durable-work runtime or full Compose packaging. No new key provisioning, model call or Devnet operation is included in SC-35's local implementation. Tests use ephemeral in-memory cryptographic identities and fake RPC, not funded wallets. The dashboard fixture injects explicitly synthetic public record evidence; its Explorer links and QR codes stay suppressed. See [agent-record evidence](agent-record-evidence.md).

The original architecture baseline contained concept documents, a knowledgebase marker, and an empty `README.md`.

At that baseline, no repository-local `AGENTS.md`, `docs/`, ADRs, application code, dependency manifests, Dockerfiles, or CI configuration were found. There was no implementation, AI pipeline, model configuration, build convention, or measured performance to preserve.

Technology choices below are recommendations, not discoveries about an existing stack. Official documentation was consulted for A2A, Solana Kit, token and memo clients, structured model outputs, PostgreSQL locking, and x402. Sources and verification limits appear at the end.

### Implemented foundation (2026-12-05)

The architecture-aligned app/package directories, exact dependency manifests,
lockfile, strict TypeScript checks, linting, offline tests, and repository
instructions now exist. Protocol contracts implement versioned bounded
messages, canonical agreement hashes, and Ed25519 identity envelopes. Domain
rules model result acceptance separately from payment commitment.

The API, web UI, production provider runtime, database, model adapter, payment worker, and
Solana integration remain disabled skeletons. A2A transport is now available
only through the separate local fixture launcher described below. No durable budget
reservation, signing worker, or verified receipt exists. The original foundation
had 64 passing offline tests. The approved offline S1-07 registry on
`giorgi/s1-07-offline-registry` adds trusted immutable provider configuration,
normalized metadata/offer checks, and 39 tests; local `pnpm check` passes with
103 tests. These checks and the original same-machine clean-source check do not
complete any integration gate. The registry does not fetch real A2A cards,
enforce transport redirects/DNS restrictions, or grant spending authority.

> **Update (2026-12-06):** This paragraph is historical. The database, model adapter, payment worker, Solana integration, budget reservation, signing worker, and receipt verification are now implemented, and the full path has run on Devnet. Production entry points are still disabled, and the web UI is not built. See [Shipped implementation](#shipped-implementation-2026-12-06).

See [foundation evidence](foundation-evidence.md) for exact versions, actual
checks, the SC-01 approval exception, provisional local contract choices, and
Nini's outstanding review. The rest of this document continues to describe the
target MVP unless explicitly identified as implemented.

The next approved offline S1-09/S1-10 batch adds coordinator selection over signed
fixture offers and immutable acceptance in `apps/api/src`. The terminal runner
`apps/api/demo-agreements.mjs` demonstrates request-to-acceptance and negative cases;
The original agreement batch passed 165 tests; combined configuration/agreement
checks pass 197 tests. This does not start an HTTP server or independent A2A
provider, reserve a durable budget, dispatch work, or authorize payment. SC-04
records this limited early-work exception. See the
[agreement evidence](foundation-evidence.md#offline-agreement-selection-and-acceptance-s1-09s1-10).

### Local A2A fixture integration (S1-08)

SC-05 permits the local integration before S0-GATE. `apps/api/local-a2a-demo.mjs`
starts two independent IPC-bootstrapped providers using `@a2a-js/sdk` `1.3.0`
and A2A `1.0` JSON-RPC. Node's HTTP server handles only bounded loopback I/O;
the official SDK handles the A2A protocol. Each child creates its own ephemeral
identity, receives only a public buyer identity pin, and uses a distinct
temporary service credential. The coordinator validates pinned cards, requests
signed offers independently, selects/accepts existing immutable terms, and
receives a signed synthetic result from the selected provider.

This demonstrates local SDK compatibility, not arbitrary remote interoperability,
durable replay, paid dispatch, quality acceptance, or payment verification.
The two-process demo and negative tests pass within `pnpm check` (246 tests).
Non-local transport, production startup/configuration, database integration,
models, and settlement remain deferred. See
[verification evidence](foundation-evidence.md#local-a2a-fixture-integration-s1-08).

### Assumptions that affect the recommendation

- The team can work in TypeScript. Giorgi and Nini are assigned; actual skills, capacity, and deadline remain unknown.
- The MVP has one authenticated demo user, two preconfigured service providers, and one allowed test-token mint.
- Services process small, non-sensitive product briefs and return bounded JSON results.
- The hackathon allows ordinary Devnet token settlement without a custom program, as stated in the supplied rules.
- A paid model API and Devnet RPC are accessible to the team; account access and quotas are not verified.

If the team is substantially stronger in Python, revisit the language decision before implementation. Do not introduce two backend languages solely because this is an AI project.

## 2. Recommended Stack

> **Update (2026-12-06):** The shipped stack differs from this proposal in several places:
> - `node:http` instead of Express;
> - plain `pg` instead of Kysely;
> - Azure `DeepSeek-V4-Pro` through Chat Completions with native `fetch`, instead of the OpenAI SDK and `gpt-6.1-terra`.
>
> React/Vite/Tailwind, SSE, Pino, and Supertest/Playwright are not in the code. Compose exists only as the payment-worker isolation slice. Exact pins: [stack-pins.md](stack-pins.md).

| Layer | Choice | Reason |
| --- | --- | --- |
| Language and runtime | TypeScript on a supported Node.js LTS release | One language for UI, agent endpoints, validation, and Solana integration. |
| Workspace | pnpm workspaces | Share protocol packages without adding a monorepo orchestration framework. |
| UI | React, Vite, Tailwind CSS | A small interactive dashboard without unnecessary SSR or serverless workflow constraints. |
| HTTP backend | Express | Direct integration with the official A2A JavaScript SDK; sufficient for a bounded MVP. |
| Agent transport | A2A using `@a2a-js/sdk`, one JSON-RPC binding over HTTP | Reuse agent discovery, messages, tasks, and artifacts instead of inventing all transport semantics. |
| Application contracts | Zod and exported JSON Schemas | Validate untrusted inputs at runtime and share agreed commerce types. |
| LLM integration | Official OpenAI Node SDK and Responses API structured outputs | Direct, limited calls without an agent framework in the financial path. |
| Initial model candidate | `gpt-6.1-terra` | Current official documentation supports structured outputs; benchmark Georgian output and latency before fixing the choice. |
| Persistence | PostgreSQL with Kysely and `pg` | Explicit transactions, row locking, exact monetary storage, and persistent jobs. The A2A SDK also documents Kysely-backed stores. |
| Solana integration | `@solana/kit`, `@solana-program/token`, `@solana-program/memo` | Typed RPC/signing and existing programs; no custom Rust program needed. |
| Agent-message cryptography | Node.js Ed25519, SHA-256, and RFC 8785 canonicalization via `canonicalize` | Bind accepted agreements to stable bytes without designing cryptographic primitives. |
| Live progress | Server-Sent Events with database-backed event replay | One-way timeline updates; no need for a WebSocket message broker. |
| Tests | Vitest, Supertest, Playwright | Policy/state tests, HTTP integration tests, and an end-to-end UI demonstration. |
| Logs | Pino with explicit secret and payload redaction | Correlated job and payment logs without recording sensitive content. |
| Local deployment | Docker Compose | Reproducible processes, private networking, and PostgreSQL persistence. |
| CI | GitHub Actions | Type checking, unit tests, database integration tests, and frontend build. |

Pin compatible package versions and runtime versions during the first integration spike. Do not install unbounded `latest` versions or copy older Solana/A2A tutorials without checking compatibility.

**Pinned versions (S0-09, 2026-12-05T18:57:03Z):** [stack-pins.md](stack-pins.md) lists the exact tested versions, the spike-only versions, and the choices above that are still assumptions. It also records architecture changes found by the spikes. Among them: HTTP is currently served with `node:http`, not Express. In addition, the Devnet network check must use the full genesis hash, and the memo program must be set explicitly. The model choice is not pinned until S0-07.

**Not needed for the MVP:** LangChain, LangGraph, CrewAI, Redis, Kafka, Kubernetes, a vector database, RAG, fine-tuning, a custom blockchain, or an escrow program.

## 3. Main Architecture Decisions

### Decision A: Extend agent communication; do not replace it

A2A already addresses communication between independent agents. AetherX should add explicit commerce agreements, spending permissions, settlement, and receipts rather than claim to invent agent interoperability itself.

Use the official SDK for agent cards, messages, tasks, and artifacts. Advertise a project-defined commerce extension, provisionally identified as `urn:aetherx:commerce:v1`, and place validated commerce data in structured parts/extension metadata supported by the selected SDK version.

That identifier and commerce schema are proposed AetherX contracts, not existing standardized capabilities. Define extension negotiation and reject missing or unsupported required versions before processing a paid job.

A normal A2A `completed` task means the service produced its artifact. It does not mean AetherX has accepted the result or finalized payment. Keep task status and financial status separate.

### Decision B: Use a deterministic state machine, not an autonomous financial loop

Models interpret the task and perform content work. Code selects eligible offers using explicit rules, reserves budget, validates results, and handles settlement.

For the MVP, choose the cheapest eligible offer, with a stable provider-ID tie-break. Both providers advertise the same bounded service/output contract. The LLM may explain the choice but cannot relax eligibility or invent a price.

An LLM-generated spending suggestion is not a grant of authority. Permission settings come from explicit user actions.

### Decision C: Use existing token transfers, not a custom contract

Settle a fixed amount of a single Devnet test token through the original SPL Token program. Avoid Token-2022 extensions, transfer fees, dynamic assets, and custom escrow in the core flow.

Include a compact agreement-hash memo in the same transaction as the transfer. This gives the demo an independently inspectable agreement reference without placing private content on-chain.

The memo binds the transaction to a reference; it does not enforce permissions, prove service quality, or make the backend trustless.

### Decision D: Separate signing from model execution

Deploy one privileged payment worker that constructs, signs, submits, and reconciles authorized payments. The API and service-agent processes never receive the payment key.

Do not expose a generic `signTransaction` endpoint or allow an agent to submit arbitrary transaction bytes. The worker accepts a persisted job identifier and builds the narrowly allowed transaction itself.

This is a backend-enforced, test-fund custody model. A compromised worker or backend remains a trust risk. The MVP must not advertise smart-contract-enforced spending or production-grade custody.

## 4. Process Boundaries

**SC-38 update (2026-12-06):** `pnpm dashboard:live` now implements the loopback
runtime boundary: separate dashboard/API-coordinator, two A2A provider processes
and the existing payment-worker process, with persistent role-separated
PostgreSQL. `pnpm dashboard:setup` creates only dedicated local database/state
and off-chain identities. Initial signing authorization and settlement enqueue
commit atomically. API/provider children never receive payment keys, and the
launcher never imports test fixtures. The optional on-chain record path remains
disabled. Offline verification is recorded in [live dashboard evidence](live-dashboard-evidence.md);
live startup/key preparation/Devnet verification need separate approval.
The earlier runtime statement below is historical.

> **Update (2026-12-06):** No browser UI exists yet. In the live runs (S4-12 and the demo), the coordinator, both providers (on separate loopback ports), and then the payment worker ran in one Node process. They used separate database roles, and the key was loaded only after the agent phase. Only the worker isolation slice runs as its own Compose service.

```text
Browser UI
  | authenticated goal, policy, approval, and event requests
Control API + personal-agent coordinator
  | A2A client                                  | PostgreSQL
  +--------------------+-----------------------+        |
                       |                                |
             Service Agent A                  Payment Worker
             Service Agent B                  (only payment signer)
                       |                                |
                Model API                         Solana Devnet

The coordinator also uses the model API for bounded task extraction.
```

Deployable units:

1. Web UI, served through the same public origin as the API where practical.
2. Control API containing job coordination, user controls, protocol adapters, and result validation.
3. One payment worker with a restricted key mount and private network access.
4. Two service-agent processes with distinct identities, endpoints, and provider configuration.
5. PostgreSQL with private access and persistent storage.

These are trust and demonstration boundaries, not a general microservices platform. The two providers can share source code and a model provider; independent execution does not require different LLM vendors.

Use separate database roles for the API, payment worker, and provider task stores. Providers cannot read or modify user policies or settlement tables. Never let a service provider's A2A task store become the authority for a buyer's budget.

## 5. Protocol and Identity

### Agent discovery

Configure two allowed provider endpoints and pinned identity keys in a registry. Fetch their A2A cards and check declared capabilities against the configured provider.

Do not accept arbitrary URLs from model output. Enforce an endpoint allowlist, disable unexpected redirects, and restrict outbound networking to prevent SSRF. Provider file URLs and webhooks are unnecessary in the first version; return small JSON artifacts directly.

Use HTTPS outside local development. Local HTTP is permitted only for isolated loopback/Compose development, not public deployment.

### Authentication

Use an authenticated, single-user demo session established through a server-side configured demo credential. Store the browser session in an HttpOnly cookie, check authorization on every job/policy/result route, and protect state-changing requests against CSRF. Do not treat knowing a `job_id` as permission to access it.

Use distinct, scoped service credentials for configured A2A participants. Never forward browser session credentials to providers. Secrets belong in private environment configuration or mounted files, not agent messages.

### Signed commerce envelopes

AetherX commerce messages should bind:

- Protocol and extension version.
- Message ID, sender, and intended recipient.
- Message kind, job ID, and offer/agreement version.
- Issued-at time, expiry, and a replay-resistant nonce.
- The structured commerce payload.

Canonicalize the unsigned envelope using RFC 8785 and sign it with the sender's Ed25519 identity key. Verify against a pinned registry key before accepting the message. Reject duplicate JSON property names, invalid schemas, invalid signatures, expired envelopes, and conflicting reuse of message IDs/nonces. Treat an exact authenticated retry as an idempotent replay of its recorded outcome, not a new action.

Signature verification and state mutation must be followed by a database uniqueness check in the same atomic handling path. A duplicate with identical content returns the previous outcome; a reused ID with changed content is rejected.

These envelope signatures are an application-level extension. Do not confuse them with A2A card JWS signing or Solana transaction signatures. Keep agent identity keys separate from payment keys.

### Acceptance and agreement hashing

Freeze these accepted fields:

| Category | Fields |
| --- | --- |
| Identity | Buyer/provider IDs, job ID, offer ID, version. |
| Work | Service ID, input hash, output-schema version, acceptance rules, delivery deadline. |
| Payment | Devnet identity, token-program ID, mint, decimals, payer, source token account, recipient owner, recipient token account, exact amount, payment expiry. |
| Binding | Random agreement nonce and protocol version. |

Represent monetary amounts as canonical decimal strings in JSON, `bigint` in TypeScript, and exact integer-valued `NUMERIC` columns in PostgreSQL. Validate bounds compatible with SPL Token `u64`; do not use JavaScript `number` or floating-point database columns for money.

Generate `agreement_hash = SHA-256(JCS(accepted_agreement))`. Preserve the exact canonical accepted bytes. Hash checking does not authorize a job by itself; the policy and authenticated owner must also authorize it.

Include a strong random nonce in the hashed agreement. This reduces guessing of predictable private briefs from their public hash, but does not eliminate all metadata leakage. Public memos must contain no names, prompts, input text, result text, or confidential identifiers.

Any material change requires a new offer and acceptance. Old authorization must not carry forward automatically.

## 6. State, Data, and Financial Invariants

### Financial job state

```text
REQUESTED
QUOTING
OFFER_ACCEPTED
WORKING
DELIVERED
RESULT_VALIDATED
PAYMENT_PENDING
PAYMENT_CONFIRMED
PAYMENT_FINALIZED
```

Additional branches: `NEEDS_APPROVAL`, `REJECTED`, `EXPIRED`, `CANCELED`, `RESULT_REJECTED`, `PAYMENT_UNKNOWN`, and `PAYMENT_FAILED`.

`PAYMENT_CONFIRMED` is an intermediate status. Treat `PAYMENT_FINALIZED` as the terminal settled state after verifying payment contents at finalized commitment. An unknown outcome is not a failure and must not free the budget for another payment.

A failed payment may still incur a network fee. Track test-token budget and the separate fee-payer SOL allowance independently.

### Proposed tables

| Table | Purpose |
| --- | --- |
| `users` / `sessions` | Demo identity and access control. |
| `agents` | Allowed providers, endpoint configuration, and pinned public keys. |
| `policies` | Owner, permitted mint/providers/services, caps, validity, revision, and revocation. |
| `jobs` | Owner, accepted agreement, immutable binding, state, and optimistic revision. |
| `offers` | Provider-authenticated offers and immutable versions. |
| `messages` | Message digest, sender, nonce, and deduplicated processing outcome. |
| `results` | Bounded output, result hash, and verifier outcome. |
| `budget_reservations` | Reserved, released, or spent amounts linked to a job. |
| `payment_intents` | One settlement intent per job. |
| `payment_attempts` | Signed bytes, signature, validity window, state, and reconciliation evidence. |
| `job_events` | Ordered UI/audit events with explicit payload redaction. |
| `work_items` | Durable pending actions, leases, and retry counts. |

Use a unique settlement intent per job and at most one potentially executable payment attempt per intent. Uniqueness constraints alone do not guarantee exactly-once blockchain execution.

### Budget reservation

In a short database transaction, lock the policy row and job in a consistent order. Check owner, current policy revision, expiry, service/provider/mint allowlists, per-job cap, and available budget. Reserve the accepted amount before dispatching paid work.

The invariant is:

```text
spent_amount + reserved_amount <= total_budget
```

Two concurrently accepted jobs must not both spend the same remaining budget. Use row locks and database constraints, not in-memory mutexes.

Before signing, recheck current authorization and the exact accepted agreement. Serialize revocation and payment authorization through the same policy-locking path. Define the durable signing authorization as the cutoff: revocation prevents new authorizations but cannot recall a payment that has crossed this boundary.

Release a reservation only after cancellation/result rejection before signing authorization, or after conclusive non-execution with no remaining live attempt. Keep reservations for pending, confirmed, and unknown payments. Policy revocation alone does not release money associated with a potentially executable transaction.

Do not keep a transaction open during an LLM call, provider request, or RPC request. Persist a work item with the state change, commit, and then perform the external operation.

Lease expiry must not let another worker create a new signature while the first payment remains live. A takeover first loads persisted signed bytes and reconciles the existing attempt. Use a fenced lease and conditional database writes: a worker may broadcast only bytes it successfully persisted as the current active attempt. A stale worker that loses its lease or persistence race must never broadcast its own alternative bytes.

## 7. Solana Settlement and Recovery

### Devnet bootstrap

Create or configure one original SPL Token test mint and distinct buyer/provider test wallets. Display the asset as an AetherX test token, not real USDC or a dollar-backed asset.

Fund the fee payer with Devnet SOL before the demo. Pre-create the permitted token accounts to remove account-creation rent and setup variability from the core purchase flow.

Validate configured token-account ownership, mint, program, decimals, and usable account state. Verify the RPC network using a pinned Devnet genesis identity, rather than trusting a URL label. Refuse unsupported networks and mainnet configurations.

The setup step must prove a real token transfer using the pinned Kit/token client versions before application work expands.

### Narrow transaction construction

Construct only an approved instruction set:

- One checked transfer of the agreed test token.
- One short memo, such as `aetherx:v1:<agreement_hash>`.
- Optional explicitly bounded compute-budget instructions if required.

> **Update (2026-12-06):** The shipped transaction contains exactly `transferChecked` + memo, with no compute-budget instructions. It was confirmed from `jsonParsed` in [S3-12](settlement-evidence.md#s3-12--one-complete-devnet-settlement) and [S4-12](ai-evidence.md#s4-12--live-end-to-end-agent-workflow).

Use the approved deployed token and memo programs. The memo repository contains multiple implementations/clients; verify the selected client targets the intended Devnet program instead of assuming its development build is deployed.

Set a recent blockhash and record its last valid block height. Validate the full instruction set, payer, source account, destination account, mint, decimals, amount, and memo before signing. Simulation can catch execution errors, but it does not replace authorization or guarantee final success.

### Crash-safe payment sequence

1. Claim the durable settlement work item and verify the accepted job and reservation.
2. Obtain the transaction lifetime and build the narrowly allowed message.
3. Recheck authorization through the serialized signing-authorization path.
4. Sign once and persist the signed bytes, deterministic signature, and validity information before any broadcast.
5. Broadcast those exact persisted bytes.
6. Reconcile signature status and retrieve transaction details.
7. Verify successful execution and all expected transfer/memo details.
8. At finalized commitment, atomically mark settlement complete and convert the reservation to spent.

If the process crashes after signing but before persistence, it must not have broadcast. If it crashes after persistence or broadcast, recovery uses the stored signature and bytes.

Retransmitting identical signed bytes does not create a distinct transaction. Creating a transaction with a new blockhash creates a new signature and can cause a second payment.

### Uncertain outcomes

On a timeout, store `PAYMENT_UNKNOWN`, keep the reservation, and reconcile the existing signature. A null RPC response is not proof that the transaction never landed.

For the first MVP, disable automatic rebuilding/re-signing of uncertain attempts. Retry the same bytes only while valid and within bounded limits. If expiry/failure cannot be conclusively established using appropriate finalized network/history evidence, stop for manual investigation; do not pay again.

A definitive failed transaction or conclusively expired unexecuted attempt may permit a new attempt after fresh authorization. Never let a manual reset bypass unresolved prior execution.

Use a secondary verified Devnet RPC only as a reconciliation fallback. It is not evidence by itself that absence on one node means non-execution.

### Receipt verification

Verify transaction success, signature, network, intended authority/source, original token program, mint, source/destination accounts, exact transfer amount, memo reference, and commitment. Because the worker creates a narrow transaction, reject extra unexpected instructions or transfers.

Do not accept a user-provided signature, balance display, memo, or `sendTransaction` response alone as proof of settlement.

Store the signature, verified slot, commitment, agreement hash, and verification timestamp. Show the Explorer link with `cluster=devnet` and distinguish confirmed from finalized.

## 8. Model Design, Quality, and Cost

> **Update (2026-12-06):** The shipped design uses Azure `DeepSeek-V4-Pro` in JSON mode with exactly 2 calls per job and **no retry**, contrary to the "one bounded transient retry" below. Measured results are in [S4-10/S4-11](ai-evidence.md#s4-10--bilingual-evaluation): 5 of 23 content calls failed schema validation, and ambiguous goals were classified `ready` (S4-03 open).

### Model choice

**Live verification update (SC-15, 2026-12-05T20:20:50Z):** One opt-in request
to the selected Azure deployment passed Bearer authentication, JSON-object mode,
`max_tokens: 300` and strict result validation. Duration was 2002 ms; usage was
100 input and 87 output tokens. This verifies this deployment path, not an
independent model snapshot, price, tool calling, or human bilingual quality.
See [live smoke evidence](foundation-evidence.md#successful-azure-model-smoke-s0-07).
The earlier unverified-live wording below is historical; apps remain disabled.

**Selected candidate update (SC-14, 2026-12-05T20:10:01Z):** The user chose Azure
deployment `DeepSeek-V4-Pro` at
`https://supernovadevs.services.ai.azure.com/openai/v1/chat/completions`.
`packages/llm` now has an offline-tested, dependency-free Chat Completions
adapter using native fetch, Bearer authentication, JSON-object response mode,
and independent caller-supplied `safeParse` validation. No automatic retries or
tool execution exist. Prompt/schema versions are explicit request fields;
endpoint, model, timeout and token cap come from process configuration.
This supersedes the earlier OpenAI candidate below for the next spike only.
Deployment availability, accepted request parameters, credentials, cost and
Georgian quality have not been tested live; S0-07 remains blocked. Application
entry points and financial authority are unchanged.

Start with `gpt-6.1-terra` through the OpenAI Responses API, behind a small provider adapter. Official documentation identifies it as a current fast model with structured outputs; that is not a measured claim about this application.

The consulted model pages mark `gpt-4.1-mini` and `gpt-5-mini` deprecated. Do not make them the default for this new build merely because older tutorials use them.

Account availability, exact parameters, prices, and Georgian quality must be checked in the integration spike. Fix the deployed model identifier and prompt/schema versions in configuration; use a dated snapshot if the provider offers one.

### Two necessary model calls

**SC-16 implementation (2026-12-05T20:29:17Z):** API request extraction now
classifies intent with a strict non-financial schema and preserves the original
brief; caller context supplies IDs/deadline. `hashContentInput` canonically binds
service, product, brief and output-schema version. Ready requests connect to
existing deterministic fixture quotes. An explicitly injected provider
generator runs only after authenticated acceptance and exact offer matching,
with only product ID/brief in its model input. Schema/product/hash/deadline
checks and memory-only concurrent retry coalescing are offline-tested. Default
local fixtures remain synthetic. No new live calls or paid execution occurred;
durable permissions/provider task persistence and production startup remain
separate prerequisites. See [integration evidence](foundation-evidence.md#offline-model-request-and-provider-integration-s4-02s4-07).

1. The personal agent extracts a bounded service request from the user's brief. Financial permission fields come from the UI policy, not model output.
2. Only the selected service agent generates Georgian/English product content under the agreed schema.

Provider quotes can use deterministic configured tariffs. Offer filtering, selection, state transitions, payment authorization, and chain verification require no LLM calls.

If the task is unclear, ask the user rather than let agents negotiate indefinitely. Limit clarification to a small configured number of turns. No autonomous recursive agent creation, general browsing, shell tools, or arbitrary URL-fetch tools.

### Output validation

Require provider structured outputs and validate them again with Zod. Handle refusals, incomplete outputs, schema failures, provider errors, and unsupported fields as explicit outcomes.

Validate required language fields, nonempty bounded text, preserved product identifiers, and agreement/input binding. Language detection and factual correctness are not guaranteed by checking a field named `ka` or `en`.

Use human-reviewed Georgian/English fixtures for evaluation. The MVP can validate a bounded result contract, but must not promise that arbitrary generated content is correct.

### Proposed limits and measurements

Initial tuning values, not measured capabilities: a small input cap, roughly 1,500 output tokens per content response, one bounded transient retry, and a configurable per-call timeout. Select actual values using realistic fixtures before the demo.

Measure extraction time, provider time, policy/database time, RPC submission time, and confirmation/finalization time separately. Record input/output tokens and failures by model and prompt version.

For a successful job without retries:

```text
LLM calls = 1 task-extraction call + 1 selected-provider content call
Estimated model cost = sum(input_tokens * input_rate + output_tokens * output_rate)
```

Account separately for cached inputs or billed reasoning tokens where relevant. Chain fees, RPC fees, and infrastructure costs are not model-token costs. Do not promise a fixed per-job price or latency before measurements.

Parallelize independent quote requests, not financial writes. Cache static provider cards with explicit validity; do not cache a dynamic offer beyond its signed expiry. Send only the accepted task context to the selected provider, not the full user/agent history.

## 9. User Experience and Observability

S5 local implementation now exists under SC-32 (originally branch-local SC-29). See [dashboard evidence](dashboard-evidence.md)
for its HTTP/SSE contracts, native CSS choice, approval transaction and S4 runtime
handoff. Synthetic browser tests do not complete the live integration gate.

The separate S4 demo prints its steps in a terminal (`scripts/live-demo.mjs`,
[run evidence](settlement-evidence.md#demo-command-run-sc-30)). The merge does not connect
that live runtime to the dashboard.

Provide three main views:

1. Goal and delegation policy, with test-network/test-token labels.
2. Job timeline showing requests, offers, acceptance, result checks, blocks, and payment progress.
3. Result and receipt with the accepted terms and Devnet Explorer link.

`NEEDS_APPROVAL` must show the exact changed terms. Approval creates a new accepted authorization; it does not silently mutate an old one.

Serve job events through an authenticated SSE endpoint. Commit state changes and events together. Reconnect with an event cursor and replay from PostgreSQL; in-memory progress notifications are not the source of truth.

Use correlation IDs across agent messages, model requests, jobs, and payment attempts. Keep private keys, credentials, signed transaction payloads, user briefs, and full model outputs out of ordinary logs. Treat local audit events as application records, not immutable on-chain evidence.

## 10. Alternatives and Tradeoffs

| Alternative | Strength | Why not the default |
| --- | --- | --- |
| Python/FastAPI and the A2A Python SDK | Strong choice for a Python-heavy team. | TypeScript currently offers one shared stack and direct Solana Kit integration. Choose Python instead if team skill outweighs this advantage. |
| Entire backend in Next.js | Fewer visible application components. | Long-lived workers, A2A endpoints, and recovery are clearer in an ordinary Node process; SSR adds little to this dashboard. |
| Custom HTTP/JSON agent protocol | Very small initial surface. | Recreates discovery/task transport and weakens interoperability. Acceptable fallback only if the A2A spike fails; label it AetherX-only. |
| LangGraph or another agent framework | Useful for complex resumable reasoning graphs. | This MVP has a short deterministic workflow; PostgreSQL state and explicit handlers are sufficient. |
| SQLite | Easy single-process local setup. | Less suitable for this multi-process budget/settlement design. Use PostgreSQL to test real concurrency rules. |
| Legacy `@solana/web3.js` v1 | Familiar examples and existing team experience. | Kit is the modern SDK. Use legacy only if a documented compatibility blocker or existing skill advantage wins the spike; do not mix APIs throughout the code. |
| x402 | Standardized paid-resource requests and Solana/SVM support. | A resource-payment protocol does not replace negotiation, user policy, or result acceptance. Adding a facilitator now expands failure modes and may change payment timing. |
| Anchor/Rust escrow | Can enforce specified release rules on-chain. | More contract/security work and unresolved subjective quality/disputes. Not needed for qualifying token settlement. |
| All communication on-chain | Public, chain-ordered records. | Adds public-data exposure and transaction handling to ordinary conversation without proving extra customer value. |
| On-chain delegation vault | Stronger spending enforcement than trusting a signer backend. | Valuable later, but changes the contract and custody scope. Do not claim its guarantees in this MVP. |

A2A and x402 solve different layers. MCP is primarily an agent-to-tool integration surface, not a replacement for the selected agent-to-agent commerce transport.

A later x402 adapter can expose a fixed-price API service, but first verify the selected scheme, network, mint, facilitator, and settlement semantics. Never wrap a second payment around an already settled job. Do not advertise x402 compatibility until its actual wire flow is tested.

## 11. Proposed Repository Structure and Files Affected

> **Update (2026-12-06):** Differences from the tree below:
> - `packages/db` uses plain `pg`, not Kysely types;
> - `apps/web` is only a boundary file;
> - the Devnet bootstrap is `infra/devnet/bootstrap.json` with `pnpm devnet:check`, and the demo is `scripts/live-demo.mjs`, not `scripts/*.ts`;
> - `infra/compose.yaml` and `.github/workflows/ci.yml` exist (the Compose file covers only the worker isolation slice).

This layout was proposed in the original architecture request. The app/package boundaries now exist as a local foundation; operational scripts, Compose, and CI files shown below remain planned:

```text
apps/
  web/                 React dashboard
  api/                 Control API and personal-agent coordinator
  service-agent/       Provider runtime, launched twice with distinct configuration
  payment-worker/      Privileged settlement and reconciliation worker
packages/
  protocol/            Commerce schemas, canonicalization, signatures, A2A adapter
  domain/              State machine, policy checks, agreement/result rules
  db/                  Kysely types, migrations, repositories, durable work items
  llm/                 Provider adapter, prompts, structured output parsing
  solana/              Transaction construction and receipt verification
  test-support/        Fixtures and fault injection
  config/              Per-process startup configuration and readiness (S1-03)
scripts/
  devnet-bootstrap.ts  Test-mint/account setup, separate from purchase execution
  demo-preflight.ts    Network, funds, providers, model, and database checks
infra/
  compose.yaml         Local processes, private network, persistent PostgreSQL
.github/workflows/
  ci.yml               Offline checks and database integration tests
knowledgebase/
  aetherx-architecture.md
```

The local foundation now includes package manifests, a lockfile, TypeScript/lint configuration, a documentation-only `.env.example`, `.gitignore`, and a usable README. Local dependencies were installed under the approved batch. No deployment, wallet creation, model call, or transaction was performed. S1-03 adds `packages/config` (branch `nini/s1-03-config-readiness`): per-process required/forbidden variables, value-free errors, and configuration-only readiness reports. Apps do not call it yet, and dependency connectivity checks remain later work.

Proposed configuration categories: model key/model ID, Devnet RPC and genesis identity, approved mint/program/accounts, provider endpoints/public keys/credentials, database connections, demo authentication, payment-key file path, fee limits, and timeouts. Exact variable names are to be defined during implementation rather than presented as existing configuration.

## 12. Build Plan with Independent Verification Gates

### Gate 0: Resolve constraints and prove dependencies

Confirm team skills, available time, main GAIA requirements, model access, and Devnet access.

Run isolated spikes for one structured Georgian/English model response, two independently running A2A endpoints exchanging structured data, and one checked Devnet token transfer with a memo and verified receipt.

**Pass:** All three work with pinned versions and recorded evidence. **Fail:** Narrow scope or change the blocked dependency before building the dashboard.

### Gate 1: Contracts and non-AI service exchange

Implement schemas, agent registry/authentication, signed offers, agreement hashing, extension handling, and state-transition tests. Use deterministic service fixtures first.

**Pass:** One client accepts one signed offer and rejects tampering, expiry, replay, unsupported versions, and unauthorized endpoints.

### Gate 2: Persistence and permissions

Implement migrations, user ownership checks, immutable agreement versions, budget reservation, work items, and ordered events.

**Pass:** Concurrent jobs cannot exceed a policy budget. Revoked/expired permissions block new authorization. Restarting a process preserves accepted jobs.

### Gate 3: Settlement and recovery

Implement the isolated worker, narrow transaction construction, durable signed-byte persistence, broadcasting, receipt checks, and reconciliation.

**Pass:** One permitted job finalizes a real Devnet payment. A crash after broadcast or an RPC timeout does not produce a second payment. Unknown outcomes remain blocked.

### Gate 4: Live agent content work

Add task extraction and selected-provider content generation. Keep policy and settlement behavior unchanged.

**Pass:** Valid results advance the job; refusal, invalid output, model timeout, and instruction-injection attempts cannot authorize spending or alter accepted terms.

### Gate 5: UI and required failure demonstration

Add goal/policy controls, offers, timeline, result, approval, and receipt views.

**Pass:** A viewer sees independent coordination, a real Devnet signature, a blocked amount/recipient change, and clearly labeled network fault handling.

### Gate 6: Submission readiness

Add run instructions, architecture summary, team contributions, public-safe configuration, automated checks, and a short video.

**Pass:** Another team member can run the core flow from the README without private setup knowledge. Secrets are absent from the public repository.

Do not assign calendar estimates until the team's capacity and deadline are known. If time is short, remove optional UI polish, streaming conveniences, and adapters—not authorization, persistence, or receipt verification.

## 13. Verification Matrix

| Area | Required checks |
| --- | --- |
| Protocol | Valid signature; altered payload; expired quote; replay; conflicting duplicate ID; unsupported extension. |
| State | Invalid transitions; changed agreement; late delivery; cancellation before signing; independent A2A completion versus settlement. |
| Money | Base-unit bounds; wrong decimals/mint; cap violation; concurrent reservations; separate SOL fee allowance. |
| User access | Unauthenticated policy changes; cross-user job/result access; CSRF; revoked session. |
| Remote inputs | Prompt injection; provider impersonation; SSRF URL; unexpected redirect; oversized artifacts. |
| Worker | Unauthorized instructions; wrong recipient/source; signing key absent from API/provider environments. |
| Chain recovery | Crash before persistence; crash after persistence; crash after broadcast; RPC timeout; finalized failure; unresolved signature; restart/takeover. |
| Receipt | Wrong network; failed transaction; wrong mint/amount/memo; unrelated signature; insufficient commitment; unexpected instructions. |
| AI | Georgian/English fixtures; identifiers preserved; refusal; incomplete JSON; timeout; unsupported content; bounded call count. |
| UI | Approval explains exact differences; SSE reconnect; pending/unknown/finalized labels; Devnet test-fund labeling. |

Most CI tests use deterministic model/RPC fixtures and an actual test PostgreSQL instance. Keep live Devnet and model smoke tests explicitly triggered and separate from ordinary CI; they consume external resources and can fail for unrelated service outages.

Suggested initial evaluation: 20 realistic bilingual briefs plus targeted malformed, ambiguous, and adversarial fixtures. Require zero unauthorized signatures and zero duplicate payments in the defined test suite. That is a test acceptance criterion, not a universal security proof.

No application tests or benchmarks ran during the original architecture-document task. Later foundation work ran 64 offline protocol/domain tests, strict checks, compilation, dependency audit, and clean-source reproduction; see [actual evidence](foundation-evidence.md#commands-actually-run). Live/database/browser tests and application benchmarks remain unrun.

## 14. Remaining Risks and Production Boundary

- A2A and Solana package integration remains untested in this repository despite documented support. **Update (2026-12-06):** Both are now exercised by tests and by the live S4-12 run, only for the pinned versions and loopback hosts.
- Backend-enforced permissions trust the payment worker and control infrastructure.
- Post-delivery payment does not protect providers against buyer non-payment; this is not trustless fair exchange.
- Structured output does not prove content quality. A hash does not prove truth, delivery, or user authorization.
- Devnet and model availability can disrupt a live demonstration. Preflight and recorded evidence help, but a recording must be labeled honestly.
- Protocol-level interoperability is limited to the extension/version combinations actually tested.
- The initial customer problem and willingness to adopt/pay still require user validation.

A production design would separately address identity onboarding, enforceable delegation, custody, key rotation, independent audits, disputes, privacy retention, and operational monitoring. Mainnet and real funds remain prohibited for this hackathon.

## 15. Sources and Verification Limits

Official project documentation consulted while preparing this proposal:

- [Solana Kit README](https://github.com/anza-xyz/kit): modern SDK, typed RPC, transaction lifetimes, and signers.
- [SPL Token repository](https://github.com/solana-program/token): original token program and `@solana-program/token` client.
- [SPL Memo repository](https://github.com/solana-program/memo): memo behavior and modern/legacy clients.
- [A2A specification](https://a2a-protocol.org/latest/specification/): independent agents, task/artifact semantics, extensions, and authentication; consulted page reports v1.0.0.
- [A2A JavaScript SDK](https://github.com/a2aproject/a2a-js): `@a2a-js/sdk`, Express transport adapters, and persistent Kysely-backed stores.
- [OpenAI structured outputs](https://platform.openai.com/docs/guides/structured-outputs): schema constraints and the need to handle refusals, incomplete responses, and business rules.
- [GPT-6.1 Terra model documentation](https://developers.openai.com/api/docs/models/gpt-6.1-terra): initial model candidate and documented structured-output support.
- [GPT-4.1 mini](https://developers.openai.com/api/docs/models/gpt-4.1-mini) and [GPT-5 mini](https://developers.openai.com/api/docs/models/gpt-5-mini): consulted pages mark these older candidates deprecated.
- [PostgreSQL explicit locking](https://www.postgresql.org/docs/current/explicit-locking.html): row locks, consistent lock ordering, and avoiding long external operations inside transactions.
- [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785.txt): JSON canonicalization and string representation for exact large integers.
- [x402 project README](https://github.com/coinbase/x402): SVM packages and payment flow; the consulted repository points to the [x402 Foundation repository](https://github.com/x402-foundation/x402) as its new upstream.

The supplied Solana agentic-payments page and the Solana frontend Kit page returned HTTP 429 during this task. Equivalent SDK/program documentation was consulted instead. Their unavailable page contents were not independently verified.

Documentation describes capabilities, not compatibility tests or account availability. Mutable upstream pages can change; record package and protocol versions at Gate 0.

## Approval Boundary

Saving this requested document does not approve application implementation, dependency installation, deployment, or blockchain operations. Review the stack assumptions and approve the build plan before those steps.

The later “do all this” approval permits the local foundation batch and dependency installation recorded in [SC-01](sprints.md#scope-changes-and-follow-up-work). It does not authorize model calls, wallets, blockchain operations, pushes, publication, or deployment.

**Recommendation:** Ship one permission-bound agent agreement, one independently performed service, one verifiable Devnet settlement, and convincing failure recovery before expanding the platform.
