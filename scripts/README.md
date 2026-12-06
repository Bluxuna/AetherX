# Operational scripts

`live-demo.mjs` (SC-30): the video demo; the live run is recorded in [settlement evidence](../knowledgebase/settlement-evidence.md#demo-command-run-sc-30). It runs the coordinator, providers, and payment worker in one process for presentation only; the product keeps them in separate packages and the worker isolation test covers `apps/` and `packages/`.

The Devnet bootstrap check is `pnpm devnet:check` (`packages/solana`). Demo preflight (S6-09) is not implemented. Their later tasks
require approved test-only operations and verified network/account checks.
No script may reset or discard unresolved payment attempts.
