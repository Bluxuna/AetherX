# AetherX

Permission-bound agreements between independent agents, with planned Solana
Devnet test-token settlement. Humans define spending rules; models do not
authorize money or hold payment keys.

## Status

Local foundation only. The TypeScript workspace, strict commerce contracts,
canonical agreement hashing, Ed25519 identity signatures, and guarded domain
state transitions exist and have deterministic offline tests. The coordinator
also has offline signed-offer selection and immutable acceptance, with a runnable
terminal agreement demo.

The API, dashboard, service-agent runtime, database, model adapter, and payment
worker are disabled skeletons. No A2A transport, login, durable budget controls,
RPC verification, transactions, or user-facing workflow exists yet.

Start with [knowledgebase/init.md](knowledgebase/init.md), then read the
[backlog](knowledgebase/sprints.md) and [repository instructions](AGENTS.md).
Person 0 is Giorgi; Person 1 is Nini.

## Local setup

Prerequisites: Node.js **24.14.0** and pnpm **8.15.0**. Runtime versions are
strictly enforced. Install these versions using your preferred version manager;
do not silently substitute another runtime.

```sh
pnpm install --frozen-lockfile
pnpm check
```

`pnpm check` runs strict type checking, linting, offline tests, and compilation.
The tests require no credentials, model access, PostgreSQL, wallets, or RPC.
Build output lives under each app/package's ignored `dist/` directory.

Individual checks:

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm audit
```

`pnpm test` builds workspace packages first so fixture imports cannot use missing
or stale output on a clean checkout.

No `dev`, server, migration, wallet, payment, Compose, or deployment command
exists yet. Running a skeleton entry point does not start a service.

## Run the offline agreement demo

Build first, then run one scenario from the repository root:

```sh
pnpm build
node apps/api/demo-agreements.mjs success
node apps/api/demo-agreements.mjs changed-terms
node apps/api/demo-agreements.mjs no-offers
node apps/api/demo-agreements.mjs wrong-signature
```

The demo compares two signed in-process fixture offers, selects the cheapest
eligible provider, freezes accepted terms, and prints the agreement hash.
`changed-terms` visibly rejects a price change from `"2500000"` to `"4000000"`
while the fixture cap remains `"5000000"`. `wrong-signature` rejects provider A
and selects valid provider B; `no-offers` stops without acceptance.

These are synthetic policy/account fixtures, not user spending authorization.
Ephemeral agent identity keys stay in memory; no payment key is created or used.
There are no network requests, independent A2A processes, model calls, database
writes, work dispatch, or transactions. This demonstrates acceptance-layer term
binding, not the later signing boundary or a completed S0-03 payment demo.

## Workspace

| Path | Current purpose |
| --- | --- |
| `apps/api/` | Disabled HTTP API; offline authenticated offer selection and immutable agreement acceptance. |
| `apps/service-agent/` | Disabled shared provider source; later launched twice with distinct identities. |
| `apps/payment-worker/` | Disabled settlement boundary; no key loading or signing. |
| `apps/web/` | Disabled dashboard boundary; React/Vite integration remains future work. |
| `packages/protocol/` | Strict Zod contracts, exported JSON Schemas, canonical bytes/hashes, identity signatures, strict raw JSON parsing, offline pinned provider registry. |
| `packages/domain/` | Pure, guarded financial lifecycle contract; not a persistent state store. |
| `packages/test-support/` | Public deterministic fixtures; addresses are not provisioned accounts. |
| `packages/config/` | Per-process startup configuration validation and secret-free readiness reports (`config:check`). |
| `packages/db/`, `packages/llm/`, `packages/solana/` | Disabled future integration boundaries. |
| `.github/workflows/` | Offline CI (`ci.yml`): `pnpm check` on pull requests and pushes to `main`, without secrets or live services. |
| `infra/`, `scripts/` | Documented ownership boundaries; no runnable infrastructure yet. |

## Configuration and safety

`.env.example` contains placeholders only. No credentials are needed for the
current checks. `packages/config` defines what each process (`api`,
`service-agent`, `payment-worker`) requires and what it must not receive: only
the payment worker may get `PAYMENT_KEY_FILE`, and the payment worker may not
get model or demo-login secrets. Missing values, unreplaced placeholders,
non-Devnet networks, and forbidden variables fail with variable names only;
values are never printed.

Keep one private, git-ignored env file per process (for example `.env.api`),
then check it:

```sh
pnpm build
node --env-file=.env.api packages/config/dist/cli.js api
```

`pnpm config:check <process>` runs the same check against the current shell
environment. It prints a readiness report with secrets shown as `[set]` and
exits `0` when ready, `1` when invalid, `2` for an unknown process.
Readiness covers configuration only; database, RPC, and model connectivity
checks are not implemented yet. The app entry points are still disabled
skeletons and do not call this validation yet.

Commerce version `1` uses extension `urn:aetherx:commerce:v1`. Monetary amounts
are positive canonical decimal base-unit strings bounded by SPL Token `u64`.
The initial contract allows decimals `0–9`; a later verified mint must pin one
exact value. Network/program literals are contract restrictions, not evidence
that any RPC or account has been verified.

Canonicalization follows RFC 8785 without Unicode normalization. Raw message
parsing rejects duplicate decoded JSON keys, nesting deeper than 32, and input
over 65,536 UTF-8 bytes. Identity signatures bind participants, job/offer
version, timestamps, nonce, and payload. An envelope may live at most 10
minutes (`expiresAt - issuedAt`). Payloads that do not name both parties
(request, delivery, receipt) are bound to an accepted agreement with
`assertEnvelopeMatchesAgreement`: right sender and recipient for the message
direction, same job and offer version (requests are bound by content), the
same request/offer terms, agreement hash, delivered product, and, for receipts,
the exact accepted payment terms. Receipt slots are bounded by u64.

Exported JSON Schemas describe wire shape. Custom runtime checks additionally
enforce u64/address bounds, participant binding, Unicode validity, and deadline
ordering. Consumers must still use the runtime validators.

Signature verification **does not** implement durable replay/idempotency,
authorization, immutable storage, result quality checks, or chain receipt
verification. Domain evidence flags are internal fixture contracts, never
user/model/provider-supplied authorization. Provider completion is not result
acceptance or payment finalization.

The offline provider registry accepts trusted application configuration only.
It pins public identity keys, canonical endpoints, capabilities, and asset/
destination terms. Its metadata checks are not an A2A card parser. No network
requests occur; future transport must separately enforce redirects and DNS/
network restrictions. Matching registry terms does not authorize spending.

Mainnet and real funds are prohibited. The approved initial batch excludes live
model calls, wallet setup, Devnet transactions, pushes, publication, and
deployment. Unknown payments must never trigger blind repayment.

## Verification and next work

See [foundation evidence](knowledgebase/foundation-evidence.md) for actual
versions, check results, known limits, and the review handoff. All sprint gates
remain unaccepted. The original offline agreement batch passed 165 tests;
combined configuration/agreement checks now pass 197 tests. See the
[agreement evidence](knowledgebase/foundation-evidence.md#offline-agreement-selection-and-acceptance-s1-09s1-10).
Next resolve S0 feasibility/approval requirements and obtain
Nini's review of the foundation before integrating independent A2A processes,
persistence, model work, or settlement.
