# Integration spikes (S0-05)

Isolated S0 feasibility experiments. They prove that a dependency works with
this repository; they are **not product code**. Apps and packages must not
import from `spikes/`. Findings move into the product only through the normal
backlog tasks (for example S1-08 for A2A transport, S3-04 for transfers).

Approval: [SC-07](../knowledgebase/sprints.md#scope-changes-and-follow-up-work).
Evidence: [spike evidence](../knowledgebase/spike-evidence.md).

## Rules

- Exact-pinned dependencies only, recorded in `pnpm-lock.yaml`. Each spike is a
  private workspace package that `pnpm check` type-checks, lints, and builds.
- Solana Devnet and an original test token only. No mainnet, real funds, or
  real USDC. No model calls in these spikes.
- **Keys are never committed.** Spike identity keys are ephemeral and stay in
  memory. Devnet keypairs (S0-08) live in `spikes/devnet/.env` (mode `0600`),
  which `.gitignore` excludes; the script refuses the file if git does not
  ignore it or other users can read it. `spikes/devnet/.env.example` lists the
  variables without values. `.gitignore` also blocks `*.keypair.json` and
  `spikes/**/keys/` as a second line of defence.
- Print only public data (public keys, endpoints, signatures, explorer links).
  Never print, log, or commit private keys or signed transaction bytes.
- Loopback only for A2A spikes; no public hosting.

## A2A spike (S0-06)

`spikes/a2a` starts two provider processes, each with its own ephemeral
Ed25519 identity key. A third process acts as the buyer. It discovers each
provider through its A2A agent card and sends a buyer-signed `REQUEST` over
A2A JSON-RPC. It then verifies each provider-signed `OFFER` against the public
key pinned at process start.

```sh
pnpm build
pnpm --filter @aetherx/spike-a2a spike
```

The command prints a JSON report and exits non-zero if any check fails.

## Devnet transfer spike (S0-08)

`spikes/devnet` creates an original 6-decimal test mint on Devnet. It sends one
`transferChecked` with an `aetherx:v1:<agreement hash>` memo, then verifies the
finalized transaction with plain JSON-RPC. Keys and the public mint state
stay in the git-ignored `spikes/devnet/.env` (mode `0600`) as base58 secret
keys: `DEVNET_*` for Devnet and `LOCALNET_*` for the local rehearsal. Missing
keys are created and saved there on the first run. Never commit, paste, or
share that file.

```sh
pnpm build
pnpm --filter @aetherx/spike-devnet spike         # Devnet; payer needs test SOL
pnpm --filter @aetherx/spike-devnet spike:local   # rehearsal on solana-test-validator
```

The public Devnet RPC no longer serves airdrops. Fund the printed payer address
at https://faucet.solana.com.

For the local rehearsal, first start the validator with its ledger outside the
repository:

```sh
solana-test-validator --ledger /tmp/aetherx-test-ledger --reset --bind-address 127.0.0.1
```

The local report is labelled as not being S0-08 evidence.
