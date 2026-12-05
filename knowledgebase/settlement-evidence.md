# AetherX — S3 Settlement Evidence

**Recorded at UTC:** 2026-12-05T19:09:39Z. **Owner:** Nini (Person 1), with Claude Code.
**Branch:** `nini/s3-02-s3-04-narrow-transfer` from `main` at `ae668a7`.
**Approval:** [SC-11](sprints.md#scope-changes-and-follow-up-work), an early offline exception before S0-GATE/S2-GATE.
**Nature:** Offline code and tests. S3-02 and S3-04 were completed through PR #14 (`e6ba8e6`). S3-03 (below, SC-12) adds the payment worker's key loading and narrow signing; nothing broadcasts, calls Devnet, or accepts a gate.

## S3-02 and S3-04 — network checks and narrow transfers

### What exists (`packages/solana/src`)

**`constants.ts`** holds the pinned values.
- The full Devnet genesis hash.
- The SPL Token program and SPL Memo `MemoSq4…` addresses.
- `agreementMemo(hash)`, which returns `aetherx:v1:<hash>`.
- `SettlementCheckError`, which carries every failure found.
- Import fails if the protocol's `DEVNET_GENESIS_HASH` stops being the prefix of the full hash, or if the pinned token or memo packages change their program addresses ([stack-pins.md](stack-pins.md), changes 2–3).

**`network.ts` (S3-02)** checks the network and accounts.
- `checkSettlementAccounts(terms, policy, snapshot)` returns every failure; `assertSettlementAccounts` throws.
- The policy holds addresses only: the payment worker's payer address, the single approved test mint (`SOLANA_TEST_MINT`), registry-approved destinations, and a fee reserve in lamports.
- Checks, in order:
  1. Payment terms parse with the protocol schema.
  2. Genesis equals the full Devnet hash. If not, checking stops here.
  3. Mint allowed, payer is the worker, destination owner and token account approved, source differs from destination, payer differs from recipient owner.
  4. Payer is an ordinary system account above the fee reserve.
  5. Mint is owned by SPL Token (not Token-2022), has the exact mint size, is initialized, and has the agreed decimals.
  6. Source and destination are owned by SPL Token, have the exact token-account size, hold the agreed mint, have the expected owners, and are `Initialized` (not frozen).
  7. Source balance is at least the agreed amount.
- `fetchSettlementSnapshot(call, terms)` reads `getGenesisHash` first and stops if the network is not Devnet. Otherwise it reads payer, mint, source, and destination in one finalized `getMultipleAccounts` call (base64), so all four describe the same slot. Account data is decoded with the pinned token decoders, not trusted from `jsonParsed`.
- `createJsonRpcCall(url)` sends POST JSON-RPC with a 10-second timeout, no redirects, a 1 MiB response cap, and an id check. Tests inject `fetch`.

**`transfer.ts` (S3-04)** builds and inspects the transfer.
- Input is the accepted agreement, a recent blockhash lifetime, and the current time. The agreement hash is computed from the agreement itself (`hashAgreement`), so the memo cannot drift from the terms.
- `buildSettlementMessage` / `compileSettlementMessage` build one v0 message.
  - The fee payer is the agreed payer address. No signer object or key is involved.
  - Instructions: exactly `transferChecked(source, mint, destination, authority = payer, amount, decimals)` and the SPL Memo `aetherx:v1:<hash>` with the memo program set explicitly.
  - No compute-budget instruction is approved, so none is added.
  - Expired terms, invalid agreements, invalid blockhashes, and source equal to destination are refused before building.
- `inspectSettlementMessage(bytes, intent)` decodes the candidate bytes independently and returns every difference:
  - version 0 with no address lookup tables;
  - only the payer signs, and the payer is the fee payer;
  - blockhash;
  - exactly the six expected accounts and exactly two instructions;
  - token program, account order, and `transferChecked` data (amount and decimals);
  - memo program, no memo accounts, and the exact memo text;
  - finally, the bytes must equal the module's own build byte for byte.
- `assertNarrowSettlementMessage` throws on any difference. The payment worker must call it on the exact bytes it signs (S3-05).

### Tests (`packages/solana/tests/settlement.test.ts`, 54 cases)

| Area | Cases |
| --- | --- |
| Pinned constants | Genesis prefix/full form, token and memo program IDs (the memo client's default is rejected), memo format |
| S3-02 checks | Valid state passes. Blocked: non-Devnet genesis (stops early), invalid terms, unapproved mint, payer other than the worker, unapproved destination or owner, source equal to destination, payer paying itself. Also blocked: missing, program-owned, or underfunded payer; missing, Token-2022, wrong-size, uninitialized, or wrong-decimals mint; source and destination missing, wrong program, wrong size, wrong mint, wrong owner, frozen, or uninitialized; insufficient balance. An exact-balance case passes. All failures are reported at once |
| S3-02 RPC | Genesis read first and accounts in one finalized base64 call; no account read on a non-Devnet RPC; missing accounts map to `null`; malformed responses rejected. The caller posts without redirects and rejects HTTP errors, RPC errors, mismatched ids, and oversized bodies |
| S3-04 construction | Exactly two instructions, payer-only signing, account order, and memo. The transfer data equals the Devnet S0-08 transaction decoded by `solana confirm -v` (`[12, 160, 37, 38, 0, 0, 0, 0, 0, 6]`). Bytes equal an independently built message |
| S3-04 rejection | Bytes built for different amount, recipient account or owner, mint, decimals, source, or payer. Also rejected: another agreement's memo, another blockhash, the memo client's default program, an unchecked `transfer`, a changed amount or decimals, an extra instruction or account, an extra signer, reordered instructions, a missing memo, another fee payer, a legacy message, undecodable bytes, expired terms, an invalid agreement or blockhash, and source equal to destination |

**Mutation check.** Six checks were disabled one at a time: token-account state, balance, early genesis stop, signer count, expiry, and explicit memo program. Each change made at least one test fail, and every file was restored afterwards.

### Limits

- Nothing here signs or broadcasts. `settlementEnabled` stays `false`. Key isolation (S3-03), persisted intents and attempts (S3-05), broadcasting (S3-06), reconciliation (S3-07–S3-08), and receipt verification (S3-09, Giorgi) remain open.
- The checks ran against encoded fixtures, not a live Devnet RPC. The live S0-08 transaction matches the constructed transfer bytes. A read-only Devnet run of `fetchSettlementSnapshot` against the S0-08 accounts was not part of SC-11.
- Approved destinations and the fee reserve come from the caller. Wiring them to the provider registry and configuration belongs to the payment worker (S3-03).
- A Devnet account can change between the check and broadcast. The check is a precondition, not proof of payment; only receipt verification at finalized commitment proves settlement.

## S3-03 — Payment worker isolation

**Recorded at UTC:** 2026-12-05T19:23:24Z; database and network isolation added 2026-12-05T19:41:52Z. **Branch:** `nini/s3-03-payment-worker` from `main` at `e6ba8e6`. **Approval:** [SC-12](sprints.md#scope-changes-and-follow-up-work) for the key and signer, [SC-13](sprints.md#scope-changes-and-follow-up-work) for the database role and network. **Status:** IN_REVIEW; complete after merge.

### What exists (`apps/payment-worker/src`)

**`key.ts` — `loadPaymentKey(path)`** reads the Devnet payment key. Nothing else in the product does.
- The path must be absolute. Its real path (after symlinks) must be outside the repository.
- The file must be a regular file of at most 1 KiB, readable only by its owner (mode `0400` or `0600`).
- Format: solana-keygen JSON (64 bytes). Kit checks that both halves belong together.
- The key becomes a non-extractable Web Crypto key. The byte buffer is zeroed after import.
- Errors name the reason only, never the path or the contents.

**`signer.ts` — `createSettlementSigner(key, policy)`** is the only signing capability.
- It exposes exactly `address` and `signSettlement`. The key pair stays inside a closure: no `keyPair`, `signMessages`, or `signTransactions` is reachable, and nothing accepts arbitrary bytes or transactions.
- The policy payer is always the key's own address, even if a policy object carries another payer.
- `signSettlement({ agreement, lifetime, snapshot })` runs, in order:
  1. hash the agreement;
  2. `assertSettlementAccounts` (S3-02) against the snapshot;
  3. build the message (S3-04);
  4. `assertNarrowSettlementMessage` on the exact compiled bytes;
  5. sign.
- The worker's own clock decides expiry; the caller cannot supply a time.
- It returns what S3-05 must persist before any broadcast: agreement hash, signature, base64 wire transaction, and last valid block height. It never broadcasts.

**`worker.ts` — `createPaymentWorker(env, { providers, minPayerLamports })`** assembles the worker.
- Configuration is validated with the `payment-worker` profile, which already forbids the model key and the demo credential.
- The key is loaded from `PAYMENT_KEY_FILE`.
- The approved destinations are the pinned registry providers whose payment mint is the configured test mint.
- It reads snapshots only from the configured RPC and exposes only `signer` and `readSnapshot`.
- It has no inbound endpoint. The process entry point stays disabled (`paymentWorkerEnabled = false`).

### Tests (`apps/payment-worker/tests`, 34 cases)

Keys are generated per test in a temporary directory outside the repository and deleted afterwards. No key is a fixture or committed.

| File | Cases |
| --- | --- |
| `key.test.ts` | Loads `0600` and `0400` files into a non-extractable signer, and follows a symlink to a valid outside file. Refuses: relative path, missing file, directory, group- or world-readable file, oversized file, non-JSON, 32-byte array, out-of-range byte, mismatched halves, and a file inside the repository (directly or through a symlink). Errors never contain the path or key bytes |
| `signer.test.ts` | The signed message bytes equal the S3-04 build, the only signature is the payer's and verifies, and the returned fields are correct. Signing the same request twice gives the same signature. Refused: non-Devnet network, another payer (including through the policy object), unapproved destination or mint, missing payer or destination account, expired terms by the worker clock, invalid agreement or blockhash. The signer exposes only `address` and `signSettlement` and leaks no key material |
| `worker.test.ts` | Key from `PAYMENT_KEY_FILE`. Only registry recipients with the configured mint are approved, even when the chain shows a valid account for another. Refused: model key, demo credential, missing or relative key path, mainnet RPC, missing key file. Reads only the configured RPC and stops on a non-Devnet genesis. Exposes only `signer` and `readSnapshot` |
| `isolation.test.ts` | No other app or package imports the worker or key-loading or signing functions. Only `packages/config` mentions `PAYMENT_KEY_FILE`. The worker has no model, A2A, web, or Express dependency, and no `node:http`/`net`/`tls` server code. Its exports contain no generic signing function |

**Mutation check.** Eight safeguards were disabled one at a time: mode check, repository check, account checks before signing, payer override, registry mint filter, key exposure, and two from the first pass. Each change made a test fail. The first pass found two weak tests (payer override and mint filter), which were strengthened. The same tests also found that the repository-root comparison needed `realpath` (on macOS `/var` is a symlink to `/private/var`); the code now resolves both sides.

### Restricted database access (with S2-01)

The worker connects as a LOGIN member of `aetherx_payment_worker` ([persistence evidence](persistence-evidence.md#s2-01--postgresql-migrations-and-roles)).
- It can read what it rechecks before signing and update only settlement-progress columns.
- It owns payment attempts.
- It cannot read users, sessions, messages, offers, results, or provider tasks.
- It cannot create intents or change policy terms, amounts, or agreement bindings.

These rules are tested against an actual PostgreSQL 18.7 server.

### Restricted network access (`infra/compose.yaml`)

Three Compose networks:
- `data` (internal): PostgreSQL and its clients.
- `worker-egress` (internal): the worker and the egress proxy only.
- `outbound`: only the proxy.

The worker joins only `data` and `worker-egress`, so it has no route out. Its `fetch` uses `HTTPS_PROXY=http://egress-proxy:3128` with `NODE_USE_ENV_PROXY=1`.
- Local check: with that flag Node 24.14 sends `CONNECT host:443` to the proxy and does no DNS of its own; without the flag it connects directly.
- On the internal networks, a direct connection fails either way.

Hardening:
- Only the worker receives the `payment_key` secret, mounted at `/run/secrets/payment_key`.
- No service publishes a port. Images are pinned by digest.
- The worker and the proxy run as `node` with a read-only root, no capabilities, and `no-new-privileges`.

**`infra/egress-proxy/proxy.ts`** is a dependency-free CONNECT-only proxy. The pinned Node image runs the TypeScript file directly.
- It tunnels only to exact `host:port` entries in `EGRESS_ALLOW`. The default is `api.devnet.solana.com:443`.
- It refuses other hosts, ports, cases, IP literals, suffix tricks, and plain HTTP proxying before any lookup or connection.
- It refuses to start with an empty, wildcard, IP-literal, or mainnet allowlist.
- It never sees tunnel contents. Its logs carry only the method, target, and decision.

Tests:
- `infra/egress-proxy/tests/proxy.test.ts`, 24 loopback cases:
  - allowlist parsing;
  - a tunnel through to an injected upstream, and six refusals that never connect;
  - plain HTTP refusal, a 502 on upstream failure, and idle-tunnel close;
  - entry-point start and refusal.
- Mutation check: three changes were made one at a time — skipping the allowlist, removing the mainnet refusal, and answering plain HTTP. Each made a test fail.

**`node infra/check-isolation.ts`** (`pnpm infra:check`, needs Docker; not part of `pnpm check`). It uses a separate Compose project and throwaway files (a random admin password and a placeholder that is not key material), and removes both afterwards. Result on 2026-12-05: 25/25 checks passed.
- Static checks on the resolved configuration:
  - both private networks are internal;
  - each service is on exactly its networks;
  - no published ports, and all images pinned;
  - only the worker has the key;
  - the worker has a read-only root and no capabilities, and its `fetch` goes through the proxy.
- Live probes from inside the worker container:
  - PostgreSQL: connected. Proxy: connected.
  - Direct connection to TEST-NET-1 `192.0.2.1:443`: `ENETUNREACH`.
  - A non-allowlisted host through the proxy: refused, and the proxy logged the denial and opened no tunnel.
  - The key mount: present.
- Probes from the proxy container: it cannot resolve PostgreSQL and has no key mount.
- Negative controls:
  - Making `worker-egress` non-internal failed the static check, and the live probe turned into a timeout.
  - Giving the proxy the key failed both the static and the live check.
  - Containers and networks were removed after each run.
- The allowed Devnet path was not contacted (no live RPC under SC-12/SC-13). The loopback proxy tests cover it.

### Remaining limits

- **Startup.** Wiring `createPaymentWorker` into a running process waits for persisted attempts (S3-05). The Compose worker service runs the disabled entry point from read-only source mounts; S7-01 replaces them with a built image and adds the other services.
- **Key file ownership.** Compose file secrets are bind mounts, so the host file's mode carries into the container. On Linux the host file must also be readable by the container's `node` user (uid 1000). The worker still refuses group- or world-readable files.
- **Production LOGIN users** for each role, and their passwords, belong to S7-01.

TB-2 is now enforced in code and tests, at the database, and at the network.
