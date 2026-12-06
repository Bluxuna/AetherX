# AetherX — Pinned Stack (S0-09)

**Model row filled (2026-12-06T07:01:06Z, SC-28):** the model choice below now comes from
S0-07 evidence: the user-selected Azure deployment `DeepSeek-V4-Pro`, tested
with one request. S0-09 is IN_REVIEW and stays unchecked until S0-07, its
dependency, is complete (a human quality observation is still missing there).

**Live model evidence update (2026-12-05T20:20:50Z):** One SC-15 request to
Azure deployment `DeepSeek-V4-Pro` succeeded using native Node fetch, Bearer
auth, OpenAI-v1 Chat Completions, JSON-object mode and `max_tokens: 300`.
It returned strict product-content JSON in 2002 ms, with 100 input / 87 output
tokens. No SDK dependency was added. [Evidence](foundation-evidence.md#successful-azure-model-smoke-s0-07)
does not establish an underlying snapshot, price or human bilingual quality.
S0-07 is IN_REVIEW and S0-09 remains unchecked; earlier no-live-call statements
below are historical.

**Recorded at UTC:** 2026-12-05T18:57:03Z. **Owner:** Nini (Person 1), with Claude Code.
**Branch:** `nini/s0-09-stack-pin` from `main` at `dad606a`.
**Status:** Partial. Runtime, package, protocol, and Solana versions are pinned below. The **model choice is not pinned**: it depends on S0-07 (Giorgi), and live model calls are not yet authorized. S0-09 stays unchecked until that row is filled from S0-07 evidence.

**Candidate update (SC-14, 2026-12-05T20:10:01Z):** The user selected Azure
deployment name `DeepSeek-V4-Pro`. The offline client uses Node's built-in fetch
and OpenAI-v1 Chat Completions JSON-object mode, not an OpenAI SDK or Responses
API. No dependencies were added. A deployment label is not a verified model
snapshot: availability, request compatibility, price and bilingual quality
still require S0-07 before the stack is pinned.

This file is the single list of versions the product should use. It separates three kinds of claims:
- **Tested**: exercised by `pnpm check`, CI, or a recorded spike run, with the evidence named.
- **Tested in a spike only**: proven in `spikes/`, not yet used by product code.
- **Assumed**: the architecture's choice, not installed or run yet.

## How versions are pinned

- `package.json` `engines` and `packageManager` pin Node.js and pnpm. `.npmrc` has `engine-strict=true`, so other versions are rejected. CI reads `.node-version`.
- Every dependency uses an exact version (`save-exact=true`, no `^` or `~`). `pnpm-lock.yaml` records the full graph, and CI installs with `--frozen-lockfile`.
- `pnpm audit` at this record: no known vulnerabilities.
- To change a version, update the manifest and lockfile together, rerun `pnpm check` (and the relevant spike if the package is listed there), and update this file.

## Tested

S5 additions (2026-12-06T07:46:57Z, SC-29): the frontend/browser rows below are
tested by 1150 passing local tests and eleven Playwright checks, with frozen
installation and Vite build. See [dashboard evidence](dashboard-evidence.md).
These are local compatibility checks, not deployment or live-workflow evidence.

SC-31 guided-story follow-up (2026-12-06T08:21:24Z): the same versions passed
1171 tests and sixteen browser checks. No dependency version changed.

Evidence: `pnpm check` on `main` (457 tests, nine files) and the GitHub Actions runs recorded in [sprints.md](sprints.md#completion-evidence).

| Area | Package or tool | Version | Where it is used |
| --- | --- | --- | --- |
| Runtime | Node.js | `24.14.0` | All processes; `.node-version`, `engines` |
| Package manager | pnpm | `8.15.0` | Workspace; `packageManager` |
| Language | `typescript` | `5.9.3` | Strict NodeNext, `skipLibCheck: false`, `exactOptionalPropertyTypes` |
| Node types | `@types/node` | `24.10.1` | All packages |
| Lint | `eslint` / `@eslint/js` / `typescript-eslint` | `10.16.0` / `10.0.1` / `8.74.0` | `pnpm lint` |
| Tests | `vitest` | `5.1.2` | `pnpm test` |
| Browser UI | `react` / `react-dom` | `19.3.1` / `19.3.1` | `apps/web`, S5 dashboard |
| Browser types | `@types/react` / `@types/react-dom` | `19.3.3` / `19.3.0` | Strict JSX type checking |
| Local transaction QR | `qrcode` / `@types/qrcode` | `1.5.4` / `1.5.6` | SC-35 local PNG generation in `apps/web`; no third-party image service |
| Web build | `vite` | `8.4.1` | S5 browser build and loopback fixture middleware |
| Browser tests | `@playwright/test` | `1.65.2` | S5 Chromium checks; bundled Chromium `159.0.8154.6`, Playwright revision `1255` |
| TypeScript fixture launcher | `tsx` | `4.23.15` | Opt-in local S5 fixture server only |
| Contracts | `zod` | `4.6.7` | `packages/protocol` runtime validation |
| Canonical JSON | `canonicalize` | `5.1.0` (needs Node `>=22`) | RFC 8785 agreement hashing |
| Signing and hashing | Node.js `crypto` (Ed25519, SHA-256) | built into Node `24.14.0` | Envelopes and agreement hashes; no extra package |
| Agent transport | `@a2a-js/sdk` | `1.3.0` (A2A protocol `1.0`, JSON-RPC binding) | `apps/api`, `apps/service-agent`; local A2A tests and S0-06 spike |
| JWT (transitive) | `jose` | `6.3.0` | Only runtime dependency of the A2A SDK |
| HTTP server | `node:http` / `node:https` | built in | Local A2A providers, session routes, pinned HTTPS transport |
| Solana client | `@solana/kit` / `@solana-program/token` / `@solana-program/memo` | `8.6.0` / `0.18.0` / `0.16.0` | `packages/solana` network checks and narrow transfer construction (S3-02/S3-04); `apps/payment-worker` key loading and signing uses `@solana/kit` (S3-03, offline tests since 2026-12-05T19:23:24Z); live use is the S0-08 spike below |
| Database server | `postgres:18.7-alpine@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71` | PostgreSQL `18.7` | S2-01 schema and role tests (local container and the CI service), `infra/compose.yaml` (since 2026-12-05T19:41:52Z) |
| Database client | `pg` / `@types/pg` | `8.23.1` / `8.23.1` | `packages/db` migration runner, settlement persistence, and tests; `apps/payment-worker` (S3-05); no ORM yet |
| Container runtime image | `node:24.14.0-alpine@sha256:7fddd9ddeae8196abf4a3ef2de34e11f7b1a722119f91f28ddf1e99dcafdf114` | Node `24.14.0` | `infra/compose.yaml` egress proxy and payment worker; runs `infra/egress-proxy/proxy.ts` directly (built-in type stripping) |
| Worker egress | `NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY` | built into Node `24.14.0` | Checked locally: `fetch` sends `CONNECT host:443` to the proxy and does no DNS of its own; without the flag it connects directly |
| Local orchestration | Docker Compose | `v5.4.0` (developer machine) | `pnpm infra:check` only; CI does not run Compose |

## Tested in a spike only

Evidence: [S0-06](spike-evidence.md#s0-06--independent-a2a-communication) (11/11) and [S0-08](spike-evidence.md#s0-08--devnet-test-token-settlement) (6/6 on Devnet, plus local rehearsal and `solana confirm`). Product packages must add these exact versions when they start using them. `packages/solana` added Kit, token, and memo on 2026-12-05T19:09:39Z (S3-02/S3-04); `system` stays spike-only.

| Area | Package or value | Version | Notes |
| --- | --- | --- | --- |
| Solana client | `@solana/kit` | `8.6.0` | Needs Node `>=20.18.0`, TypeScript `>=5.4.0` |
| Token instructions | `@solana-program/token` | `0.18.0` | Peer `@solana/kit ^8.5.0`; depends on `@solana-program/system` `0.16.0` |
| Account creation | `@solana-program/system` | `0.16.0` | Needed only to create a mint (bootstrap), not in the payment transaction |
| Memo instruction | `@solana-program/memo` | `0.16.0` | Pass the program address explicitly (see change 3 below) |
| Token program | SPL Token | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` | Original token program; `TOKEN_PROGRAM` in `packages/protocol` |
| Memo program | SPL Memo | `MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr` | Decoded by RPC `jsonParsed` and the CLI on Devnet |
| Network | Solana Devnet genesis hash | `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG` | Full value from `getGenesisHash` |
| Network server | Devnet RPC `getVersion` | `solana-core` `4.5.0-rc.1` | Observed at the S0-08 run; the operator changes it, so do not pin it |
| A2A server adapter | `express` | `5.3.0` (`@types/express` `5.0.6`) | Spike only. The SDK accepts `^4.21.2 \|\| ^5.1.0`; product code uses `node:http` |
| Developer tools | Solana CLI / `solana-test-validator` | `4.4.2` (Agave, Homebrew) | Local rehearsal and independent checks only; outside the repository |

## Model (from S0-07)

Recorded 2026-12-06T07:01:06Z from the [S0-07 smoke evidence](foundation-evidence.md#successful-azure-model-smoke-s0-07).

| Claim | Value | Kind |
| --- | --- | --- |
| Provider and API | Azure, OpenAI-v1 Chat Completions at the user-supplied `*.services.ai.azure.com` endpoint | Tested: one request (SC-15) |
| Model choice | Deployment `DeepSeek-V4-Pro`, selected by the user (SC-14) | Tested as a deployment label |
| Client | Native Node.js `fetch` in `packages/llm`; no SDK dependency | Tested: offline suite and one live request |
| Request settings | Bearer authentication, JSON-object mode, `max_tokens` 300 | Tested: one live request |
| Output | Strict `product-content:v1` JSON with Georgian and English text; 2002 ms; 100 input / 87 output tokens | Tested: one live request |
| Refusal, truncation, HTTP, and timeout paths | Bounded `ModelClientError` codes | Tested offline only |
| Underlying model snapshot | Not exposed by the deployment | Assumed |
| Price | Not calculated | Unknown |
| Georgian and English quality | Not yet observed by a person | Unverified: S0-07 |
| Tool calling | Not requested | Untested |

## Assumed (not installed or run yet)

These come from [architecture §2](aetherx-architecture.md#2-recommended-stack). Pin each one exactly when its task first installs and tests it, and move it to a tested table here.

| Area | Architecture choice | Needed by | Note |
| --- | --- | --- | --- |
| Model (superseded) | OpenAI Node SDK, Responses API structured outputs; candidate `gpt-6.1-terra` | — | Replaced by the tested choice in the model section below; no OpenAI SDK is installed. |
| Database access layer | Kysely | S2 | PostgreSQL and `pg` are now tested (above); Kysely is not installed. The A2A SDK's optional store peers accept `kysely ^0.28.17 \|\| ^0.29.0` and `pg ^8.0.0`; `pg` `8.23.1` is inside that range. |
| UI styling | Tailwind CSS | Optional | S5 uses a small native stylesheet instead; React/Vite are tested above. Tailwind is not installed. |
| HTTP tests | Supertest | S2, S5 | Current HTTP tests use real loopback requests instead (`apps/api/tests/session-routes.test.ts`). |
| Extended end-to-end coverage | Playwright | S6 | S5 Playwright is installed/tested above; S6 adversarial/live coverage remains separate. |
| Logs | Pino with redaction | S2, S6 | Not installed. |
| Deployment | Full Docker Compose stack with built images | S6, S7 | `infra/compose.yaml` has only the S3-03 isolation slice (PostgreSQL, egress proxy, payment worker). |

## Architecture changes found by the spikes

Each item says where it was found and which task must apply it.

1. **Envelopes travel as one A2A text part, not a data part.** A data part is re-serialized, so the receiver cannot check the sender's exact bytes. Found in S0-06; already used by the local A2A integration (S1-08).
2. **Devnet identity has two forms.** `getGenesisHash` returns the full 44-character hash above. `DEVNET_GENESIS_HASH` in `packages/protocol` is its 32-character CAIP-2 prefix, which the agreement carries. The RPC network check (S3-02) must compare against the full hash, or check that the constant is its prefix. Found in S0-08.
3. **Pass the memo program explicitly.** `@solana-program/memo` `0.16.0` defaults to `Memo4c2pN8afCj432Lb7RMVKi9PbQnnW7ewFFaV3oAH`. Verification was proven only with SPL Memo `MemoSq4…`. S3-04 must set the SPL Memo address and the receipt verifier must require it. Found in S0-08.
4. **No automatic Devnet airdrop.** The public Devnet RPC answers `requestAirdrop` with HTTP 410. Bootstrap (S3-01) and the demo preflight (S6-09) must use faucet-funded or pre-funded test accounts. Found in S0-08.
5. **Kit transactions need a lifetime assertion.** `sendAndConfirmTransactionFactory` accepts a signed transaction only after `assertIsTransactionWithBlockhashLifetime`. Found in S0-08.
6. **HTTP is served with `node:http`, not Express.** Architecture §2 lists Express, but the implemented A2A providers and session routes use `node:http` and `node:https` with the SDK's server classes. Express is used only in the S0-06 spike. Whether a production API adds Express is open for S2.
7. **HTTP tests use real loopback requests.** Architecture §2 lists Supertest; the current tests start real loopback servers instead. No change is required unless S2/S5 choose otherwise.

## Still open for S0-09

- ~~Model provider, exact model ID or dated snapshot, and SDK version, from S0-07 evidence.~~ Filled 2026-12-06T07:01:06Z (above); the snapshot remains an assumption.
- When S0-07 is complete, check S0-09 and record its completion evidence in [sprints.md](sprints.md#completion-evidence).
