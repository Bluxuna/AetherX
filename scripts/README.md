# Operational scripts

`live-demo.mjs` (SC-30): the video demo; the live run is recorded in [settlement evidence](../knowledgebase/settlement-evidence.md#demo-command-run-sc-30). It runs the coordinator, providers, and payment worker in one process for presentation only; the product keeps them in separate packages and the worker isolation test covers `apps/` and `packages/`.

`preflight.mjs` (S6-09): `pnpm preflight [options]` after `pnpm build`. Read-only checks before a demo: per-process env files, database migrations/roles and unresolved payment counts, Devnet genesis, bootstrap accounts and funding, model settings (one capped call only with `--model-call`, which needs approval), and provider agent cards. Options are listed in the script header; failures and safe recovery are in [demo-preflight.md](../knowledgebase/demo-preflight.md).

The Devnet bootstrap check is `pnpm devnet:check` (`packages/solana`). Provisioning and transfers
require approved test-only operations and verified network/account checks.
No script may reset or discard unresolved payment attempts.
