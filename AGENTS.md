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
- `pnpm config:check <api|service-agent|payment-worker>`: validate a process's environment and print a secret-free readiness report (after `pnpm build`).
- `AETHERX_TEST_DATABASE_URL=<admin URL of a throwaway local PostgreSQL> pnpm test`: also run the `packages/db` schema/role tests (skipped without it; see `knowledgebase/persistence-evidence.md`). Never point it at a server holding real data.
- `pnpm infra:check`: Docker check of the payment worker's Compose isolation (`infra/compose.yaml`); placeholder secrets only, no Devnet contact.
- CI (`.github/workflows/ci.yml`) runs frozen installation, `pnpm check` and `pnpm test:e2e` on pull requests and pushes to `main`, with pinned PostgreSQL/Chromium and no live secrets. The S5 additions have not run on GitHub yet.
- `pnpm devnet:check [config]` (after `pnpm build`): S3-01 read-only Devnet bootstrap check of `infra/devnet/bootstrap.json` (addresses only); holds no key, sends nothing.
- No live-service command exists in the product yet; application entry points are intentionally disabled skeletons. The only payment paths are the S3-12 opt-in test `apps/payment-worker/tests/devnet-settlement.test.ts`, skipped unless `AETHERX_DEVNET_SETTLEMENT=1`, `AETHERX_DEVNET_ENV_FILE`, and `AETHERX_TEST_DATABASE_URL` are set, and the S4-12 opt-in test `apps/payment-worker/tests/live-workflow.test.ts` (live model plus Devnet), skipped unless `AETHERX_LIVE_WORKFLOW=1`, `AETHERX_MODEL_ENV_FILE`, `AETHERX_DEVNET_ENV_FILE`, `AETHERX_LIVE_WORKFLOW_REPORT` (a new path), and `AETHERX_TEST_DATABASE_URL` are set. Both send a real Devnet transfer, so every run needs separate approval.
- `apps/api/tests/live-evaluation.test.ts` (S4-10): live model evaluation of `apps/api/tests/fixtures/s4-10-briefs.json`, skipped unless `AETHERX_LIVE_EVALUATION=1`, `AETHERX_MODEL_ENV_FILE` (git-ignored, mode 0600; only its `OPENAI_*`/`LLM_*` are read), and `AETHERX_EVALUATION_REPORT` (a new path) are set. Capped at 54 calls; every run needs separate approval.
- `node scripts/live-demo.mjs <success|changed-terms|over-budget> [--live]` (after build): the SC-30 demo for the video; needs `AETHERX_DEMO_DATABASE_URL` (throwaway local PostgreSQL) except `changed-terms`. `--live` (success only) makes two model calls and sends one real 0.5-test-token Devnet transfer, so every live run needs approval (SC-30 covers the video takes).
- `AETHERX_MCP_DATABASE_URL=<URL> node apps/mcp-server/dist/main.js` (after build): SC-31 read-only MCP server on stdio (five tools; read-only PostgreSQL transactions; no keys, no network port).
- `node apps/api/local-a2a-demo.mjs <scenario>` (after build): SC-05-approved local fixture launcher; two separate loopback A2A providers. No model, database, payment, or production startup. Never expose the fixture providers publicly.
- `pnpm dashboard:fixture`: SC-32/SC-33-approved loopback dashboard at `127.0.0.1:4105` (originally branch-local SC-29/SC-30); explicitly loads the private, ignored root `.env.dashboard` containing only fixture opt-in and a throwaway local administrator URL. PostgreSQL must already be running. Fresh test database and synthetic offers/results/chain receipts only; no model, RPC, payment key or transaction. Never expose publicly or pass model/payment environment settings. Ctrl+C drops its temporary database/roles. Do not load this file during ordinary tests or real app startup.
- `pnpm --filter @aetherx/spike-a2a spike`: run the isolated S0-06 A2A spike (SC-07; loopback only, after `pnpm build`).
- `pnpm --filter @aetherx/spike-devnet spike` / `spike:local`: S0-08 Devnet test-token transfer spike, or its rehearsal on a local `solana-test-validator` (SC-07; Devnet/test funds only; keys in the git-ignored `spikes/devnet/.env`, never committed).

## Layout

- `apps/api`, `apps/service-agent`: Giorgi's coordinator and provider runtime boundaries.
- `packages/protocol`, `packages/domain`, `packages/llm`: Giorgi's contracts, state rules, and future model adapter.
- `apps/web`, `apps/payment-worker`, `apps/mcp-server` (SC-31), `infra`, bootstrap scripts, CI: Nini's areas.
- `packages/db`, `packages/solana`: shared areas with module ownership in the backlog.
- `packages/config`: Nini's per-process runtime configuration. Add a variable there (with its process profile) and to `.env.example` together; tests enforce that they match.
- Put offline fixtures in `packages/test-support`; never add actual credentials or signed payment bytes.
- S5's PostgreSQL/browser execution fixture is in `apps/api/tests/dashboard-fixture.ts` and `apps/web/e2e/server.ts`; product modules must never import these files. `@aetherx/protocol/dashboard` is the browser-safe contract subpath and must not import Node crypto, database, signing or secrets.
- The SC-34 guided story (`apps/web/src/story.ts`, `GuidedStory.tsx`; originally branch-local SC-31) projects recorded facts only. Replay/animation must never create work, consent or payment evidence. Keep current financial status and exact changed terms visible; respect reduced-motion settings. Playwright uses `4106` via its test-only port setting, while normal preview stays at `4105`; do not stop the user's preview for tests.
- `spikes/`: Nini's isolated S0 feasibility spikes. Not product code; apps/packages must not import them. Follow `spikes/README.md` (keys only in git-ignored `.env` files, never committed; public output only).
- Do not invent unverified SDK, model, database, or Solana compatibility. Record spike findings in `knowledgebase/spike-evidence.md`.
