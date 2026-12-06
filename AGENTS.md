# Repository instructions

## Knowledgebase first

- Always read `knowledgebase/init.md` and `knowledgebase/sprints.md` before starting work.
- Read the relevant product and architecture sections before changing behavior.
- Treat the knowledgebase as the source of truth for product scope, task ownership, approval boundaries, and handoffs. Check code and tests before claiming implementation exists.
- Update the knowledgebase when implementation, decisions, blockers, or verification change. Keep `sprints.md` claims, checkboxes, evidence, counts, and handoffs consistent.
- Update `init.md` when adding evidence documents or changing repository status. Keep both product languages aligned when changing product scope.
- Preserve existing claims and unrelated changes. Re-read tracking files before updating them.

## Ownership and safety

- Person 0 is Giorgi; Person 1 is Nini. Use the allocation in `knowledgebase/sprints.md`.
- Work only within approved scope. The initial foundation batch permits local setup and offline tests before S0-GATE; it does not approve live integration.
- Never use mainnet or real funds. Model calls, wallet creation, Devnet transactions, publication, pushes, and deployment require separate approval.
- Keep payment keys out of API, provider, web, model inputs, logs, fixtures, and version control.
- Use canonical base-unit strings and `bigint` for money, never floating-point amounts.
- Keep provider task completion, result validation, and finalized payment separate.
- SC-35 adds optional hash-only request/completion records. `apps/agent-record-worker` is an isolated, memo-only, disabled-startup signer boundary with dedicated identities, never the payment key. Providers/API only queue records. Unknown record signatures and their separate fee reservations are not reset or replaced automatically. Live record operation and key provisioning require separate approval.
- SC-36 adds explicit-start automatic record/reply loops. Only finalized, owner/policy/provider-bound accepted requests may trigger work. Keep the coordinator's advisory-lock pool separate from its workflow pool, honor shutdown signals, and preserve durable attempt caps. `pnpm agent:reply:fixture` is offline only; runtime availability does not approve live startup.
- Do not release unknown-payment reservations or create replacement signatures without conclusive non-execution and fresh authorization.

## Workspace and commands

- Node.js `24.14.0`, pnpm `8.15.0`; exact package versions are in manifests and `pnpm-lock.yaml`.
- `pnpm install --frozen-lockfile`: install the recorded dependency graph.
- `pnpm typecheck`: strict TypeScript checks across apps/packages/tests.
- `pnpm lint`: ESLint checks.
- `pnpm test`: deterministic protocol/domain tests and local A2A fixture integration (ephemeral IPv4 loopback ports).
- `pnpm build`: compile apps/packages with TypeScript project references.
- `pnpm check`: run all four checks.
- `pnpm test:e2e`: build and run S5 Playwright tests against real loopback HTTP and a throwaway PostgreSQL (`AETHERX_TEST_DATABASE_URL` required; install pinned Chromium with `pnpm exec playwright install chromium`). Synthetic model/provider/chain evidence only.
- `pnpm config:check <api|service-agent|payment-worker|dashboard-launcher|dashboard-setup>`: validate a process's environment and print a secret-free readiness report (after `pnpm build`).
- `AETHERX_TEST_DATABASE_URL=<admin URL of a throwaway local PostgreSQL> pnpm test`: also run the `packages/db` schema/role tests (skipped without it; see `knowledgebase/persistence-evidence.md`). Never point it at a server holding real data.
- `pnpm infra:check`: Docker check of the payment worker's Compose isolation (`infra/compose.yaml`); placeholder secrets only, no Devnet contact.
- CI (`.github/workflows/ci.yml`) runs frozen installation, `pnpm check` and `pnpm test:e2e` on pull requests and pushes to `main`, with pinned PostgreSQL/Chromium and no live secrets. The S5 additions have not run on GitHub yet.
- `pnpm devnet:check [config]` (after `pnpm build`): S3-01 read-only Devnet bootstrap check of `infra/devnet/bootstrap.json` (addresses only); holds no key, sends nothing.
- SC-40 (S7-01; recorded on `main` as SC-38): the API (`apps/api/dist/main.js`: dashboard + coordinator), provider (`apps/service-agent/dist/main.js <providerId>`), and setup (`apps/api/dist/setup-main.js`) entries run in the Docker Compose stack: `node infra/init-stack.mjs --model-env <file> --devnet-env <file>` writes private files to `~/.aetherx-stack` (outside the repo), then `docker compose --env-file ~/.aetherx-stack/compose.env -f infra/compose.yaml --profile app --profile payment-worker up -d --build --wait` (README "Run the full stack"). Each goal makes up to two model calls and one real Devnet test-token transfer, so starting the live stack needs approval; `--profile public` adds a temporary HTTPS quick tunnel (publication). Never run `down -v` with unresolved payments. `pnpm preflight` (S6-09) is read-only.
- Historical: the API and service-agent entry points were intentionally disabled skeletons before SC-40. The payment worker has a process entry (S7-01): `node apps/payment-worker/dist/main.js` or the Compose `payment-worker` profile (`infra/README.md`); with a funded Devnet key and authorized `settle_payment` work it sends real Devnet transfers, so running it needs separate approval. The other payment paths are the S3-12 opt-in test `apps/payment-worker/tests/devnet-settlement.test.ts`, skipped unless `AETHERX_DEVNET_SETTLEMENT=1`, `AETHERX_DEVNET_ENV_FILE`, and `AETHERX_TEST_DATABASE_URL` are set, and the S4-12 opt-in test `apps/payment-worker/tests/live-workflow.test.ts` (live model plus Devnet), skipped unless `AETHERX_LIVE_WORKFLOW=1`, `AETHERX_MODEL_ENV_FILE`, `AETHERX_DEVNET_ENV_FILE`, `AETHERX_LIVE_WORKFLOW_REPORT` (a new path), and `AETHERX_TEST_DATABASE_URL` are set. Both send a real Devnet transfer, so every run needs separate approval.
- `apps/api/tests/live-evaluation.test.ts` (S4-10): live model evaluation of `apps/api/tests/fixtures/s4-10-briefs.json`, skipped unless `AETHERX_LIVE_EVALUATION=1`, `AETHERX_MODEL_ENV_FILE` (git-ignored, mode 0600; only its `OPENAI_*`/`LLM_*` are read), and `AETHERX_EVALUATION_REPORT` (a new path) are set. Capped at 54 calls; every run needs separate approval.
- `node scripts/live-demo.mjs <success|changed-terms|over-budget> [--live]` (after build): the SC-30 demo for the video; needs `AETHERX_DEMO_DATABASE_URL` (throwaway local PostgreSQL) except `changed-terms`. `--live` (success only) makes two model calls and sends one real 0.5-test-token Devnet transfer, so every live run needs approval (SC-30 covers the video takes).
- `AETHERX_MCP_DATABASE_URL=<URL> node apps/mcp-server/dist/main.js` (after build): SC-31 read-only MCP server on stdio (five tools; read-only PostgreSQL transactions; no keys, no network port).
- `node apps/api/local-a2a-demo.mjs <scenario>` (after build): SC-05-approved local fixture launcher; two separate loopback A2A providers. No model, database, payment, or production startup. Never expose the fixture providers publicly.
- `pnpm dashboard:fixture`: SC-32/SC-33-approved loopback dashboard at `127.0.0.1:4105` (originally branch-local SC-29/SC-30); explicitly loads the private, ignored root `.env.dashboard` containing only fixture opt-in and a throwaway local administrator URL. PostgreSQL must already be running. Fresh test database and synthetic offers/results/chain receipts only; no model, RPC, payment key or transaction. Never expose publicly or pass model/payment environment settings. Ctrl+C drops its temporary database/roles. Do not load this file during ordinary tests or real app startup.
- `AETHERX_TEST_DATABASE_URL=<disposable loopback administrator URL> pnpm agent:reply:fixture`: SC-36 automatic A → B → A offline example. Fresh database, ephemeral in-memory identities, two loopback A2A provider servers, fake model/RPC, two synthetic completion-linked records; stops and drops its test database/roles. No private env/key loading, Devnet contact or payment. Product modules must never import `apps/agent-record-worker/tests/automatic-*.ts`.
- The plain `pnpm agent:reply:fixture` launcher now explicitly loads only the optional private, ignored `.env.agent-reply` fixture file (mode `0600`). It contains fixture opt-in and a disposable loopback administrator URL; never load model/payment/key env files or load this fixture file during ordinary tests or real startup. Inherited shell values take precedence. The earlier no-private-env-loading statement excludes this approved fixture-only follow-up.
- SC-37 updates plain `pnpm dashboard:fixture` to explicitly set the S5 fixture opt-in and load `.env.agent-reply` as well; the older `.env.dashboard` loading statement is historical. Normal dashboard goals share one preview database with automatic loopback A2A request/completion workers. Legacy changed-term/failure scenarios stay synthetic and separate. A queued goal's immutable brief is never rewritten. No live model/RPC/payment or key-file loading is included.
- SC-38 adds `pnpm dashboard:setup` (explicit `.env.dashboard-setup`; disposable loopback administrator URL; new persistent database and separate LOGIN roles/off-chain identities; no payment key, model or RPC), `pnpm dashboard:key:import <absolute-private-env> <absolute-new-json-file> --approve-key-copy` (operator-approved conversion of the existing bootstrap payer only; outside-repository owner-only output; no wallet creation/network), and `pnpm dashboard:live` (explicit `.env.dashboard-live`; real model/Devnet settlement; every startup needs separate approval). The live launcher starts separate API, two provider and payment-worker processes, serves only `127.0.0.1:4107` by default, retains financial state on shutdown and never imports test fixtures. It does not start the optional agent-record path or provision record wallets. Interrupted generation stays unpaid; no blind new payment signature. Do not put administrator URLs in the live-launcher file or model credentials in its worker file. See `knowledgebase/live-dashboard-evidence.md` and README.
- `pnpm --filter @aetherx/spike-a2a spike`: run the isolated S0-06 A2A spike (SC-07; loopback only, after `pnpm build`).
- `pnpm --filter @aetherx/spike-devnet spike` / `spike:local`: S0-08 Devnet test-token transfer spike, or its rehearsal on a local `solana-test-validator` (SC-07; Devnet/test funds only; keys in the git-ignored `spikes/devnet/.env`, never committed).

## Layout

- `apps/api`, `apps/service-agent`: Giorgi's coordinator and provider runtime boundaries.
- `packages/protocol`, `packages/domain`, `packages/llm`: Giorgi's contracts, state rules, and future model adapter.
- `apps/web`, `apps/payment-worker`, `apps/mcp-server` (SC-31), `infra`, bootstrap scripts, CI: Nini's areas.
- `apps/agent-record-worker` (SC-35): Nini's isolated record-signing boundary; `packages/db/migrations/0018_agent_records.sql` adds its role and separate fee accounting. No key-file/environment loader or live launcher exists. Public record pins are provisioned only with separate approval. `@aetherx/protocol/agent-records` is browser-safe.
- `packages/db`, `packages/solana`: shared areas with module ownership in the backlog.
- `packages/config`: Nini's per-process runtime configuration. Add a variable there (with its process profile) and to `.env.example` together; tests enforce that they match.
- Put offline fixtures in `packages/test-support`; never add actual credentials or signed payment bytes.
- S5's PostgreSQL/browser execution fixture is in `apps/api/tests/dashboard-fixture.ts` and `apps/web/e2e/server.ts`; product modules must never import these files. `@aetherx/protocol/dashboard` is the browser-safe contract subpath and must not import Node crypto, database, signing or secrets.
- The SC-34 guided story (`apps/web/src/story.ts`, `GuidedStory.tsx`; originally branch-local SC-31) projects recorded facts only. Replay/animation must never create work, consent or payment evidence. Keep current financial status and exact changed terms visible; respect reduced-motion settings. Playwright uses `4106` via its test-only port setting, while normal preview stays at `4105`; do not stop the user's preview for tests.
- `spikes/`: Nini's isolated S0 feasibility spikes. Not product code; apps/packages must not import them. Follow `spikes/README.md` (keys only in git-ignored `.env` files, never committed; public output only).
- Do not invent unverified SDK, model, database, or Solana compatibility. Record spike findings in `knowledgebase/spike-evidence.md`.
