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
| Guided dashboard with authenticated HTTP/SSE, explicit approvals and synthetic execution; sixteen browser checks in the original S5 verification | [S5 evidence](knowledgebase/dashboard-evidence.md) |
| The full Docker Compose stack: a goal submitted through the dashboard API ran through the containerized coordinator, both provider agents, and the payment worker to a finalized 0.5-test-token payment, verified on Devnet | [S7-01 run](knowledgebase/deployment-evidence.md#s7-01--full-stack-run), [Explorer](https://explorer.solana.com/tx/2WfqszxufNc1Z3vbYJjpM3BF4iLURrAd51qXFnhsujmZCZueqtPTb98bRmA1rRRdNpSW8ZR9F57osctQHZDFEpcV?cluster=devnet) |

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
| Dashboard (`apps/web`, served by `apps/api`) | Authenticated policy controls, persisted timeline, explicit changed-terms approvals, validated results and verified receipts | Browser holds no keys and the dashboard routes hold no RPC or signing. Two live launchers queue goals for a coordinator: the Docker Compose stack, and the local `pnpm dashboard:live` launcher (offline verified; live browser acceptance pending) |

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
| A2A 1.0 over HTTP between separate provider processes (separate containers in the Compose stack) | Providers use loopback ports (in Compose, inside one network namespace), not public hosts |
| PostgreSQL with per-process roles and triggers; the Compose stack ran the dashboard against the live coordinator to a finalized Devnet payment | `pnpm dashboard:fixture` remains a synthetic offline preview. The separate `pnpm dashboard:live` launcher is offline verified; its live browser run remains unverified |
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

## Run the full stack (Docker Compose)

The complete product runs as separate containers (S7-01):

| Service | What it runs | Gets |
| --- | --- | --- |
| `postgres` | PostgreSQL 18.7 (pinned digest), data in the `postgres-data` volume | its admin password |
| `setup` | One-shot: applies the migrations, sets one LOGIN user per process role, records the demo user, pins the providers' endpoints, public keys, and recipients. Safe to run again | DB passwords, provider public keys |
| `api` | Dashboard (sessions, policies, goals, timeline) + coordinator (S4 workflow) on `127.0.0.1:8080` | its DB login, model settings, demo credential, buyer identity key, A2A tokens |
| `provider-a`, `provider-b` | Tariff provider agents (0.5 / 0.6 test tokens), loopback A2A inside the api's network namespace | its own identity key and token, the model settings |
| `payment-worker` | The only key holder; settles `settle_payment` work, reaches only the Devnet RPC through `egress-proxy` | the Devnet test payer key |
| `tunnel` (optional) | Public HTTPS through a Cloudflare quick tunnel | nothing |

**Prerequisites**
- Docker with Compose v2.20 or later, and Node.js 24.14.0 to run the setup script;
- a private env file (mode 0600) with the five model settings from [`.env.example`](.env.example):
  `OPENAI_API_KEY`, `OPENAI_MODEL`, `OPENAI_CHAT_COMPLETIONS_URL`, `LLM_TIMEOUT_MS`, `LLM_MAX_OUTPUT_TOKENS`;
- for payments: the Devnet test accounts in [`infra/devnet/bootstrap.json`](infra/devnet/bootstrap.json) and
  [`infra/stack.json`](infra/stack.json), and a private env file with `DEVNET_PAYER_SECRET_KEY` (base58).
  The payer needs at least 0.01 test SOL ([faucet](https://faucet.solana.com)); the source token account needs at least 0.5 test tokens per job.

**1. Create the private files** (outside the repository, default `~/.aetherx-stack`, mode 0600):

```sh
node infra/init-stack.mjs --model-env <model env file> --devnet-env <devnet env file> [--port 8080]
# Stack files in /home/you/.aetherx-stack
# New: postgres_admin_password, db_api_password, ..., payment_key; env files rewritten: api.env, ...
# Demo login credential: in /home/you/.aetherx-stack/demo_credential (not printed)
```

It generates random database passwords, the demo login credential, Ed25519 identity keys for the buyer and both providers,
and the A2A tokens; it copies only the five model settings. Existing secrets are kept when you run it again.

**2. Check before a demo** (S6-09, read-only: configuration, Devnet genesis, accounts, and balances):

```sh
pnpm build
pnpm preflight --api-env ~/.aetherx-stack/api.env --service-agent-env ~/.aetherx-stack/service-agent.env \
  --payment-worker-env ~/.aetherx-stack/payment-worker.env
```

What each failure means and how to recover safely: [demo preflight](knowledgebase/demo-preflight.md).

**3. Start** (builds the images and waits until every service is healthy; the `setup` job runs the migrations first):

```sh
export AX="docker compose --env-file $HOME/.aetherx-stack/compose.env -f infra/compose.yaml --profile app --profile payment-worker"
$AX up -d --build --wait
$AX ps        # api, provider-a, provider-b healthy; payment-worker, postgres, egress-proxy up; setup exited 0
```

**4. Use it.** Open `http://127.0.0.1:8080` and sign in with the credential from `~/.aetherx-stack/demo_credential`.
Save a spending limit (for example, per-job cap 0.6, total 1 test token; providers a and b), then submit a goal such as
“Handmade ceramic mug, 300 ml, blue glaze. Write Georgian and English descriptions.” Expected, within about 15 seconds:
`WORKING` → `PAYMENT_PENDING` → `PAYMENT_FINALIZED`. The result shows the validated ka/en text, and the receipt links to the Devnet transaction.
Each goal makes up to two model calls and one real Devnet test-token transfer. The coordinator starts at most
20 goals per hour (`AETHERX_MAX_JOBS_PER_HOUR`).

```sh
$AX logs -f api payment-worker   # one JSON line per event; no keys, credentials, or prompts
```

**5. Stop.** `$AX stop` (or `$AX down`) keeps the database volume, and a restart resumes unfinished settlement from the stored attempt.
Do **not** run `$AX down -v` while any payment is unresolved: it deletes the only record of a signed transfer
([recovery rules](knowledgebase/demo-preflight.md)).

**Without payments:** omit `--devnet-env` and the `payment-worker` profile; jobs stop at `PAYMENT_PENDING`, with the signing authorization recorded.

**Public HTTPS (optional, S7-10).** Add `--profile public` to start the `tunnel` service, read its
`https://….trycloudflare.com` URL from `$AX --profile public logs tunnel`, then set it as the origin and restart:

```sh
node infra/init-stack.mjs --model-env <file> --devnet-env <file> --origin https://<name>.trycloudflare.com
$AX --profile public up -d --wait
```

The session cookie is then `__Host-`, `Secure`, `HttpOnly`, `SameSite=Strict`, and other origins are refused.
A quick-tunnel URL changes when the tunnel restarts, so repeat both steps.

**Tests for the stack:** `pnpm infra:check` (Compose isolation: key, secrets, networks, ports; needs Docker) and
`AETHERX_TEST_DATABASE_URL=… pnpm exec vitest run apps/api/tests/coordinator.test.ts` (coordinator loop on PostgreSQL).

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

S5 is **in review, not complete**: the separately approved live browser run,
actual teammate usability feedback, review/merge and S5-GATE acceptance remain.
See [dashboard evidence and the runtime handoff](knowledgebase/dashboard-evidence.md).

`pnpm infra:check` verifies the worker's Compose isolation with placeholder
secrets and no Devnet contact. S7-01 added the payment-worker process entry.
The separate SC-38 loopback live launcher below now wires the dashboard to the
coordinator, two provider processes and that worker. This is not a public
deployment or a complete production Compose stack.

## Run the local live dashboard

**New commands:** `pnpm dashboard:setup` creates dedicated persistent local state;
`pnpm dashboard:live` starts real model work and Devnet settlement. The existing
`pnpm dashboard:fixture` stays synthetic and unchanged.

Starting live mode can settle already-authorized work left in the database.
Every live startup requires separate approval. Devnet/test tokens only; never
expose the server publicly or use a PostgreSQL server holding real data.

### One-time offline setup

Create owner-only, git-ignored `.env.dashboard-setup` in the repository root:

```dotenv
AETHERX_DASHBOARD_ADMIN_URL=postgresql://postgres@127.0.0.1:55432/postgres
AETHERX_DASHBOARD_STATE_DIR=/home/blux/.local/state/aetherx-dashboard-live
```

The URL above matches this workspace's disposable PostgreSQL configuration.
Use your own disposable administrator URL if authentication differs. The state
path must be absolute, outside the repository, and private to your user.

```sh
chmod 600 .env.dashboard-setup
pnpm dashboard:setup
```

Setup creates a **new** `aetherx_live_*` database with API/provider/worker LOGIN
members, stable off-chain commerce identities, and `0700`/`0600` private state.
It creates no payment key, no spending policy and makes no model/RPC calls.
Rerunning setup retains state; it never drops or resets financial records.
The generated `payment-worker.env` contains a placeholder key-file path.

### Prepare the existing Devnet payer key

The isolated worker needs a `solana-keygen` JSON keypair outside the repository,
not an env-encoded key. Preparing that file requires separate operator approval.
If your existing payer is in `spikes/.env`, you can explicitly copy it:

```sh
chmod 600 spikes/.env
pnpm dashboard:key:import \
  "$PWD/spikes/.env" \
  "$HOME/.local/state/aetherx-dashboard-live/payment-key.json" \
  --approve-key-copy
```

This command verifies the existing key matches `infra/devnet/bootstrap.json`,
copies its bytes into a **new**, owner-only JSON file, and refuses overwrites.
It does not create a wallet, fund an account or contact Devnet.

Edit the generated private
`/home/blux/.local/state/aetherx-dashboard-live/payment-worker.env`. Replace only
its `PAYMENT_KEY_FILE` placeholder with the absolute JSON key path. Keep its
generated worker-role `DATABASE_URL`; do not replace it with an administrator URL.
Never put model credentials into this worker file or share key contents.

### Configure and start

Create owner-only, git-ignored `.env.dashboard-live`:

```dotenv
AETHERX_LIVE_DASHBOARD=1
AETHERX_DASHBOARD_STATE_DIR=/home/blux/.local/state/aetherx-dashboard-live
AETHERX_DASHBOARD_PORT=4107
AETHERX_MODEL_ENV_FILE=/home/blux/Desktop/aetherx/.env.api
AETHERX_PAYMENT_WORKER_ENV_FILE=/home/blux/.local/state/aetherx-dashboard-live/payment-worker.env
```

The model file must be owner-only and contain valid `OPENAI_*`/`LLM_*` settings.
The launcher takes only the five model fields from it; its administrator URL,
payment variables and login settings are never forwarded. Runtime database
credentials and the local access credential come from dedicated private state.

```sh
chmod 600 .env.dashboard-live .env.api
node --env-file=.env.dashboard-live packages/config/dist/cli.js dashboard-launcher
node --env-file="$HOME/.local/state/aetherx-dashboard-live/payment-worker.env" \
  packages/config/dist/cli.js payment-worker

# Start only after approval for live model calls and Devnet settlement:
pnpm dashboard:live
```

Open **http://127.0.0.1:4107/**. Read the access credential locally from private
state `login.txt`; never paste it into chat or a public screenshot. Create a
spending policy in the UI, select the allowed providers, select that policy,
and explicitly consent to each task. Provider tariffs are `"500000"` and
`"600000"` base units (0.5/0.6 test tokens at six decimals). No live policy or
task consent is created automatically.

The UI shows actual signed offers, model-written content and the worker's
independently verified Devnet receipts/Explorer links. Optional on-chain agent
request/completion records are **disabled** in this first live-payment runtime;
their dedicated key provisioning remains separate.

Ctrl+C stops the child processes and **retains** database/state. Restart reuses
the same identities, agreements, budgets and persisted payment attempts.
Interrupted extraction requires a new user goal. Interrupted provider generation
is not repeated automatically; unfinished unpaid work may require cancellation.
Unknown payments keep their reservation and never get a blind replacement.

**Verification:** the new runtime contracts have passed offline HTTP/A2A/
PostgreSQL/worker tests. No live browser run or new Devnet transaction has been
performed by this implementation. See [SC-38 evidence](knowledgebase/live-dashboard-evidence.md).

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
- **Demo hosting only.** The full stack runs with Docker Compose on one machine. Public HTTPS is a temporary Cloudflare quick tunnel to that machine, so it is reachable only while the stack runs ([deployment evidence](knowledgebase/deployment-evidence.md)). Providers are not on public hosts. Both coordinators run approved changed-term replacements through `runApprovedContentJob`; no live replacement has run yet. The `pnpm dashboard:live` browser run remains unverified ([live dashboard evidence](knowledgebase/live-dashboard-evidence.md)). Do not run both coordinators against the same database: both consume `coordinate_job` work.
- **Scaling has not been measured.** Single-run timings are in [S4-11](knowledgebase/ai-evidence.md#s4-11--cost-and-latency).
- **Standards.** MCP is a read-only side server, and AP2 is a simulation of its data model ([evidence](knowledgebase/standards-evidence.md)). Callbacks and refunds are not built. See the [requirements mapping](knowledgebase/sprints.md#s0-02-official-requirements-mapping).

## Documentation

- [knowledgebase/init.md](knowledgebase/init.md): index of all project documents.
- [Product concept (English)](knowledgebase/aetherx-agentic-payments.md) · [ქართულად](knowledgebase/aetherx-agentic-payments.ka.md).
- [Architecture](knowledgebase/aetherx-architecture.md) · [backlog and progress](knowledgebase/sprints.md).
- [Project overview](knowledgebase/project-overview.md): problem, users, solution, why Solana, and commercial hypotheses.
- Evidence: [settlement](knowledgebase/settlement-evidence.md) · [persistence](knowledgebase/persistence-evidence.md) · [AI and execution](knowledgebase/ai-evidence.md) · [MCP and AP2](knowledgebase/standards-evidence.md) · [dashboard](knowledgebase/dashboard-evidence.md) · [deployment](knowledgebase/deployment-evidence.md) · [security audit](knowledgebase/security-audit.md) · [demo preflight](knowledgebase/demo-preflight.md).
- [Development log](knowledgebase/development-log.md): the former README with dated history and earlier demos.
- [Repository instructions](AGENTS.md).

**Team:** Giorgi and Nini; task allocation is in the [backlog](knowledgebase/sprints.md#team-allocation).
