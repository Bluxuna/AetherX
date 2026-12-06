# AetherX

**AI agents that buy work for you, within limits you set, and pay only for validated results on Solana Devnet.**

A small business owner describes a goal, for example “write Georgian and English
descriptions for this ceramic mug”. Their **coordinator agent**:
1. asks two **independent provider agents** for signed quotes;
2. picks the cheapest offer that fits the owner's **spending policy**;
3. freezes the agreed terms;
4. lets only the chosen provider do the work;
5. checks the delivered result;
6. only then has a separate **payment worker** pay the provider in test tokens on
   Solana Devnet.

The payment's memo binds the transaction to the agreement hash, so anyone can
check what was paid for.

Language models do useful work here: they classify the request and write the
bilingual text. They never decide money: budgets, recipients, prices, and
signing come only from the owner's stored policy, signed agreements, and
database rules.

> Devnet and test tokens only. No real funds, no mainnet, no real card data.

## What has actually run

| Evidence | Where |
| --- | --- |
| One goal → live model → two A2A provider agents → validated Georgian/English result → finalized Devnet payment, verified independently from the chain | [S4-12 run](knowledgebase/ai-evidence.md#s4-12--live-end-to-end-agent-workflow), [Explorer](https://explorer.solana.com/tx/54DLUMfeo7YsSNVp3HJMy6Wd19APoJobd8aBwtetmKejXHAuDYR9SP1TxSbw6mSmsbecrqzZPSnVQVhF2MRtKQnW?cluster=devnet) |
| The same flow through the demo command (0.5 test tokens) | [Explorer](https://explorer.solana.com/tx/D8x1vCgbUeQGGmpgJv3dn8TsN46GBemYbZxTYUwgZLAVHCMP51a2uWXHwsJ6C49W5BQmKYsVfVeZYKkKzfT7uYX?cluster=devnet) |
| A persisted job settled by the payment worker (S3-12) | [Explorer](https://explorer.solana.com/tx/48byPJWWCThcbU7MgD7P91kP37Ycxs7FyXzv1ST6RSK6ucsbLzMCNMpuUrWVK6kuF3XT8F4cK33J2VEHU2EffPpN?cluster=devnet) |
| Bilingual evaluation: 20 realistic briefs (9 in Georgian) plus malformed, ambiguous, unsupported, and prompt-injection cases, with measured latency and tokens | [S4-10/S4-11](knowledgebase/ai-evidence.md#s4-10--bilingual-evaluation) |
| Vague goals now get a clarification question, re-checked live on the same 28 fixtures | [S4-03 fix](knowledgebase/ai-evidence.md#s4-03-fix--content-intentv2-sc-31-2026-12-06t0808z) |
| Historical S4 check: 1157 automated tests for protocol, PostgreSQL rules, A2A transport, payment worker crash/retry boundaries, MCP and AP2 | `pnpm check`; current merge verification is in [dashboard evidence](knowledgebase/dashboard-evidence.md) |
| Guided dashboard with authenticated HTTP/SSE, explicit approvals and synthetic execution; sixteen browser checks in the original S5 verification | [S5 evidence](knowledgebase/dashboard-evidence.md); not a live dashboard payment |

## Architecture

```mermaid
flowchart LR
  U[Shop owner] -->|goal + spending policy| C[Coordinator agent<br/>apps/api]
  C -->|classify goal| M1[(DeepSeek-V4-Pro<br/>Azure)]
  C <-->|A2A 1.0 + signed commerce messages| A[Provider agent A<br/>apps/service-agent]
  C <-->|A2A 1.0 + signed commerce messages| B[Provider agent B<br/>apps/service-agent]
  A -->|write ka/en content| M2[(DeepSeek-V4-Pro)]
  C --> DB[(PostgreSQL<br/>per-process roles)]
  A --> DB
  W[Payment worker<br/>apps/payment-worker<br/>only key holder] --> DB
  W -->|transferChecked + memo| S[(Solana Devnet)]
```

| Component | Role | Can it move money? |
| --- | --- | --- |
| Coordinator (`apps/api`) | Classifies the goal, collects signed offers, selects, accepts, validates the delivery, authorizes signing | Only records an authorization in the database; holds no key |
| Provider agents (`apps/service-agent`) | Quote a configured tariff without a model call; after a valid acceptance, generate content with the model; one durable task per job | No |
| Payment worker (`apps/payment-worker`) | Signs exactly one narrow transfer for an authorized intent, stores it before sending, broadcasts only those bytes, reconciles to finalized, verifies the receipt | Yes, within database-enforced limits |
| PostgreSQL (`packages/db`) | Policies, jobs, immutable agreements, reservations, results, intents, attempts, receipts; triggers enforce the rules for every role | Enforces the rules |
| Protocol (`packages/protocol`) | Strict schemas, RFC 8785 canonical JSON, Ed25519 signatures, agreement hashes | No |
| Solana (`packages/solana`) | Devnet-only network and account checks, narrow `transferChecked` + memo construction, receipt parsing | No |
| MCP server (`apps/mcp-server`) | Read-only MCP tools for an assistant: jobs, budgets, Devnet receipts, AP2-shaped mandates; stdio only | No: read-only PostgreSQL transactions, no keys |
| Dashboard (`apps/web`, embeddable API routes) | Authenticated policy controls, persisted timeline, explicit changed-terms approvals, validated results and verified receipts | No keys, model calls, RPC or signing; live runtime integration remains pending |

### AI's role

A normal job makes exactly **two model calls**:
1. **Classification:** the coordinator classifies the goal as `ready`, `clarification`, or `unsupported`.
2. **Content:** the selected provider writes the Georgian and English text from only the product ID and the brief.

The models have no tools, no browsing, no shell, and no access to policy, prices,
recipients, or keys. Model output must pass strict schemas. A delivery is
accepted only if it binds the accepted provider, agreement, input, schema, and
product, and passes language-script checks. Refusals, malformed output,
timeouts, and failed validation never reach payment.

### Safety and human control

- **The owner sets the limits.** A per-job cap, a total budget, allowed providers and services, an expiry, and revocation. A budget is reserved atomically before any paid work starts.
- **Accepted terms are immutable.** Changed prices or recipients are refused by the provider and by the database. They need a new acceptance.
- **Signing comes last.** It is authorized only after a validated result, and it is serialized with revocation.
- **The payment key lives only in the payment worker.** It never reaches the API, the providers, the browser, model inputs, logs, or git. In the Compose slice, the worker reaches only the Devnet RPC, through an allowlisted proxy (`pnpm infra:check`).
- **Payments are signed once and never re-signed blindly.** The worker stores the signed bytes before sending. If the outcome is unknown, the reservation stays held and nothing is signed again without conclusive non-execution and fresh authorization.
- **The receipt is verified from the landed transaction itself.** The check covers network, program, mint, amount, source, destination, and the memo with the agreement hash.

### Trade-offs

- **The worker signs, not the user's wallet.** A server-side worker with a narrow signer gives autonomy within limits. It means trusting the operator's key custody; [trust boundaries](knowledgebase/trust-boundaries.md) records this.
- **Model output is untrusted.** Structured classification is used instead of tool calling, and model output never controls money.
- **Recovery relies on the database.** PostgreSQL triggers enforce the financial invariants, so a crash or restart cannot pay twice.

## Real versus simulated

| Real | Simulated or not yet built |
| --- | --- |
| Azure `DeepSeek-V4-Pro` calls (evaluation and live runs) | Product briefs are synthetic demo data |
| Solana Devnet transfers of a test-token mint we created | Test tokens are not USDC or real value |
| A2A 1.0 over HTTP between separate provider servers | Providers run on local loopback ports, not on public hosts |
| PostgreSQL with per-process roles and triggers | The dashboard is implemented locally, but its execution fixture is synthetic and not connected to the live S4 runtime |
| Ed25519 signatures, canonical agreement hashes, receipt verification | AP2 is simulated: AP2-shaped Intent/Cart/Payment mandates built from our records, not AP2 on the wire |
| A read-only MCP server (stdio), tested with an MCP client | No callbacks or refunds |

## Run it

Prerequisites:
- Node.js **24.14.0** and pnpm **8.15.0** (enforced);
- Docker, for a throwaway PostgreSQL.

```sh
pnpm install --frozen-lockfile
pnpm check                      # typecheck, lint, tests, build (database tests skip without a database)

# Throwaway PostgreSQL for the database tests and the demo
docker run -d --rm --name aetherx-test-pg -e POSTGRES_PASSWORD="$(openssl rand -hex 16)" \
  -p 127.0.0.1:55432:5432 \
  postgres:18.7-alpine@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71
export AETHERX_TEST_DATABASE_URL="postgresql://postgres:<that password>@127.0.0.1:55432/postgres"
pnpm test                       # now also runs the PostgreSQL rule tests
```

**Demo.** Build first with `pnpm build`. The offline scenarios need no keys:

```sh
export AETHERX_DEMO_DATABASE_URL="$AETHERX_TEST_DATABASE_URL"
node scripts/live-demo.mjs success        # fake model answers; stops before payment
node scripts/live-demo.mjs over-budget    # no offer fits the cap: nothing accepted or paid
node scripts/live-demo.mjs changed-terms  # changed price or recipient refused by the provider
```

**Live mode** makes 2 model calls and sends one real 0.5-test-token Devnet
transfer. Every live run requires separate approval:

```sh
AETHERX_MODEL_ENV_FILE=$PWD/.env \
AETHERX_DEVNET_ENV_FILE=$PWD/spikes/devnet/.env \
node scripts/live-demo.mjs success --live
```

Live mode requires:
- an Azure deployment key in a git-ignored, owner-only env file (see `.env.example`);
- the Devnet test accounts in [`infra/devnet/bootstrap.json`](infra/devnet/bootstrap.json), with their payer key in a git-ignored file.

Check readiness with `pnpm build && pnpm devnet:check`.

**Read-only MCP server** (stdio, for an assistant such as Claude Desktop). It needs
a role that can read the tables, for example the demo database:

```sh
AETHERX_MCP_DATABASE_URL="$AETHERX_DEMO_DATABASE_URL" node apps/mcp-server/dist/main.js
```

Its tools are `list_jobs`, `get_job`, `get_receipts`, `get_budget`, and
`get_ap2_mandates`. None of them can create, sign, or pay.

## Run the S5 offline dashboard

The React/Vite dashboard and authenticated PostgreSQL HTTP/SSE integration now
exist. This launcher uses a **fresh throwaway database and synthetic provider,
model and chain evidence**. It makes no model/RPC calls, loads no payment keys
and sends no transactions. Never expose it publicly.

Use Node.js `24.14.0`, pnpm `8.15.0`, and an administrator URL for a disposable
local PostgreSQL server only. Never point the fixture at a server holding real
data. Do not pass model or payment environment settings.

The dashboard now shares the automatic reply fixture's private, git-ignored
`.env.agent-reply` in the repository root (already created in this workspace):

```dotenv
AETHERX_AGENT_REPLY_FIXTURE=1
AETHERX_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/postgres
```

Restrict that file to your user. The command explicitly enables the S5 fixture
and loads this file through Node; it never loads `.env.api`, `.env.service-agent`
or payment configuration. The older `.env.dashboard` is left unchanged and is
not used by the updated plain command.

```sh
chmod 600 .env.agent-reply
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

Ordinary tasks now run through the automatic A2A/record runtime in this same
database. Watch **Agent A · task request**, then **Agent B · automatic answer
after completion**. The answer text, synthetic signature and original-request
signature link update from persisted events; a separate simulated payment
follows validation. These remain explicitly synthetic, with no real Explorer
links or transaction QR codes. Records remain available across browser reloads
while this preview is running. `pnpm agent:reply:fixture` remains a separate
terminal smoke test and does not populate this dashboard.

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
CI installs pinned Chromium and runs them. GitHub CI has not been verified for
the S5 changes.

S5 is **in review, not complete**: dashboard integration with the live S4 runtime,
actual teammate usability feedback, review/merge and S5-GATE acceptance remain.
See [dashboard evidence and the runtime handoff](knowledgebase/dashboard-evidence.md).

`pnpm infra:check` verifies the worker's Compose isolation with placeholder
secrets and no Devnet contact. Production API, provider and payment-worker entry
points remain disabled; no full-stack production launcher is enabled.

## Tech stack

### Agent request/completion records (SC-35)

An optional local implementation now binds the selected provider's request and
completed result to two separate Solana Devnet memo-only transactions. Records
contain identifiers/hashes only; A2A carries the actual request/result. The
provider's completion record is created after durable work, not merely receipt
of a request. Validation and the service-payment transaction remain separate.

The dashboard shows the two agent identities, exact record states and a task
deep link. Real signatures get Devnet Explorer links and locally generated QR
codes; the offline fixture shows synthetic records without real links or QR
codes. Replay does not create another record or payment.

`apps/agent-record-worker` is a separate disabled-startup signing boundary with
dedicated record identities and fee allowances. It never loads the payment key.
No record wallet was provisioned and no new Devnet record was sent. Live runtime
integration/provisioning requires separate approval; the existing live demo is
unchanged. [Implementation and handoff](knowledgebase/agent-record-evidence.md).

**Automatic A → B → A replies:** the configured local runtime now watches A's
verified finalized request, automatically runs B's accepted task, and publishes
B's linked completion record after work. No manual per-job worker call is needed.
Unknown or unauthorized requests cannot trigger B; restart reuses recorded work.

Try the complete offline example with a disposable loopback PostgreSQL:

```sh
AETHERX_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/postgres pnpm agent:reply:fixture
```

The plain `pnpm agent:reply:fixture` command now explicitly loads the private,
git-ignored `.env.agent-reply` file if present. This workspace's file points to
the existing disposable PostgreSQL on port `55432` and has mode `0600`; it does
not modify or load `.env.dashboard`. On another machine, create that file with
`AETHERX_TEST_DATABASE_URL` set to its disposable loopback PostgreSQL URL.
Shell settings take precedence. Never use a database server holding real data.

The command prints two **synthetic** finalized signatures and their link, then
cleans up. It uses fake model/RPC answers and ephemeral in-memory identities;
no live model call, real Devnet send or payment occurs. Live provisioning and
full-stack startup remain separately approved.

| Area | Choice |
| --- | --- |
| Language and runtime | TypeScript 5.9.3 (strict), Node.js 24.14.0, pnpm 8.15.0 workspace |
| Agent protocol | A2A 1.0 JSON-RPC via `@a2a-js/sdk` 1.3.0, plus the `urn:aetherx:commerce:v1` signed commerce extension |
| Tools and standards | MCP via `@modelcontextprotocol/sdk` 1.32.2 (read-only, stdio); AP2 mandate simulation in `packages/protocol` |
| Model | `DeepSeek-V4-Pro` on Azure AI Foundry (Chat Completions, JSON mode, bounded tokens, no automatic retries) |
| Contracts | Zod 4.6.7, RFC 8785 canonical JSON, Ed25519 and SHA-256 from Node `crypto` |
| Database | PostgreSQL 18.7 with `pg` 8.23.1; migrations, roles, and triggers in `packages/db` |
| Solana | `@solana/kit` 8.6.0, `@solana-program/token` 0.18.0, SPL Memo; Devnet only |
| Web | React 19.3.1, Vite 8.4.1, native CSS, browser-safe `@aetherx/protocol/dashboard` schemas |
| Quality | Vitest 5.1.2, ESLint 10, Playwright 1.65.2, GitHub Actions CI with PostgreSQL and Chromium |

Exact pins, and which ones are tested versus assumed, are in [stack-pins.md](knowledgebase/stack-pins.md).

## Known limitations

- **Ambiguous goals.** The first live evaluation classified vague goals as ready. The `content-intent:v2` prompt fixed this on re-evaluation (S4-03). The content evaluation and live runs predate v2.
- **Malformed model output.** About one content call in five returned JSON that failed the strict schema. The job then stays unpaid.
- **Quality checks are structural only.** They check fields, product, and script. Human review of 18 outputs found no invented facts and correct English, but 7 of 16 Georgian texts had an issue (for example, one changed fact and one grammar error) that these checks cannot catch ([S4-10](knowledgebase/ai-evidence.md#s4-10--bilingual-evaluation)).
- **No production deployment yet.** The local dashboard is not connected to the live S4 runtime. No public provider hosts or full Compose stack exist (S5, S7).
- **Scaling has not been measured.** Single-run timings are in [S4-11](knowledgebase/ai-evidence.md#s4-11--cost-and-latency).
- **Standards.** MCP is a read-only side server, and AP2 is a simulation of its data model ([evidence](knowledgebase/standards-evidence.md)). Callbacks and refunds are not built. See the [requirements mapping](knowledgebase/sprints.md#s0-02-official-requirements-mapping).

## Documentation

- [knowledgebase/init.md](knowledgebase/init.md): index of all project documents.
- [Product concept (English)](knowledgebase/aetherx-agentic-payments.md) · [ქართულად](knowledgebase/aetherx-agentic-payments.ka.md).
- [Architecture](knowledgebase/aetherx-architecture.md) · [backlog and progress](knowledgebase/sprints.md).
- [Project overview](knowledgebase/project-overview.md): problem, users, solution, why Solana, and commercial hypotheses.
- Evidence: [settlement](knowledgebase/settlement-evidence.md) · [persistence](knowledgebase/persistence-evidence.md) · [AI and execution](knowledgebase/ai-evidence.md) · [MCP and AP2](knowledgebase/standards-evidence.md) · [dashboard](knowledgebase/dashboard-evidence.md).
- [Development log](knowledgebase/development-log.md): the former README with dated history and earlier demos.
- [Repository instructions](AGENTS.md).

**Team:** Giorgi and Nini; task allocation is in the [backlog](knowledgebase/sprints.md#team-allocation).
