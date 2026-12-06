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
| 1157 automated tests: protocol, PostgreSQL rules, A2A transport, payment worker crash/retry boundaries, MCP and AP2; CI runs them against a pinned PostgreSQL | `pnpm check` |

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
| PostgreSQL with per-process roles and triggers | The web dashboard (S5) is not built; the demo is a terminal command |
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
transfer:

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

## Tech stack

| Area | Choice |
| --- | --- |
| Language and runtime | TypeScript 5.9.3 (strict), Node.js 24.14.0, pnpm 8.15.0 workspace |
| Agent protocol | A2A 1.0 JSON-RPC via `@a2a-js/sdk` 1.3.0, plus the `urn:aetherx:commerce:v1` signed commerce extension |
| Tools and standards | MCP via `@modelcontextprotocol/sdk` 1.32.2 (read-only, stdio); AP2 mandate simulation in `packages/protocol` |
| Model | `DeepSeek-V4-Pro` on Azure AI Foundry (Chat Completions, JSON mode, bounded tokens, no automatic retries) |
| Contracts | Zod 4.6.7, RFC 8785 canonical JSON, Ed25519 and SHA-256 from Node `crypto` |
| Database | PostgreSQL 18.7 with `pg` 8.23.1; migrations, roles, and triggers in `packages/db` |
| Solana | `@solana/kit` 8.6.0, `@solana-program/token` 0.18.0, SPL Memo; Devnet only |
| Quality | Vitest 5.1.2, ESLint 10, GitHub Actions CI with PostgreSQL |

Exact pins, and which ones are tested versus assumed, are in [stack-pins.md](knowledgebase/stack-pins.md).

## Known limitations

- **Ambiguous goals.** The first live evaluation classified vague goals as ready. The `content-intent:v2` prompt fixed this on re-evaluation (S4-03). The content evaluation and live runs predate v2.
- **Malformed model output.** About one content call in five returned JSON that failed the strict schema. The job then stays unpaid.
- **Quality checks are structural only.** They check fields, product, and script. Human review of 18 outputs found no invented facts and correct English, but 7 of 16 Georgian texts had an issue (for example, one changed fact and one grammar error) that these checks cannot catch ([S4-10](knowledgebase/ai-evidence.md#s4-10--bilingual-evaluation)).
- **No production deployment yet.** There is no dashboard, no public provider hosts, and no full Compose stack (S5, S7).
- **Scaling has not been measured.** Single-run timings are in [S4-11](knowledgebase/ai-evidence.md#s4-11--cost-and-latency).
- **Standards.** MCP is a read-only side server, and AP2 is a simulation of its data model ([evidence](knowledgebase/standards-evidence.md)). Callbacks and refunds are not built. See the [requirements mapping](knowledgebase/sprints.md#s0-02-official-requirements-mapping).

## Documentation

- [knowledgebase/init.md](knowledgebase/init.md): index of all project documents.
- [Product concept (English)](knowledgebase/aetherx-agentic-payments.md) · [ქართულად](knowledgebase/aetherx-agentic-payments.ka.md).
- [Architecture](knowledgebase/aetherx-architecture.md) · [backlog and progress](knowledgebase/sprints.md).
- [Project overview](knowledgebase/project-overview.md): problem, users, solution, why Solana, and commercial hypotheses.
- Evidence: [settlement](knowledgebase/settlement-evidence.md) · [persistence](knowledgebase/persistence-evidence.md) · [AI and execution](knowledgebase/ai-evidence.md) · [MCP and AP2](knowledgebase/standards-evidence.md).
- [Development log](knowledgebase/development-log.md): the former README with dated history and earlier demos.
- [Repository instructions](AGENTS.md).

**Team:** Giorgi and Nini; task allocation is in the [backlog](knowledgebase/sprints.md#team-allocation).
