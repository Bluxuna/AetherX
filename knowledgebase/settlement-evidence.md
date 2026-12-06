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

**Recorded at UTC:** 2026-12-05T19:23:24Z; database and network isolation added 2026-12-05T19:41:52Z. **Branch:** `nini/s3-03-payment-worker` from `main` at `e6ba8e6`. **Approval:** [SC-12](sprints.md#scope-changes-and-follow-up-work) for the key and signer, [SC-13](sprints.md#scope-changes-and-follow-up-work) for the database role and network. **Status:** complete (2026-12-05T20:02:10Z) through `8aa2afb`, PR #15 merge `266e4d7`; [PR CI](https://github.com/Bluxuna/AetherX/actions/runs/47561542571) and [main CI](https://github.com/Bluxuna/AetherX/actions/runs/47561678838) passed.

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

## S3-05 — Persisted intents and signed attempts

**Recorded at UTC:** 2026-12-05T20:02:10Z. **Branch:** `nini/s3-05-s3-08-settlement-attempts` from `main` at `266e4d7`. **Approval:** [SC-17](sprints.md#scope-changes-and-follow-up-work). **Status:** complete through PR #17 (merge `ce36de0`; PR and main CI passed).

### Rules this enforces

- **One intent per job.** `payment_intents.job_id` is unique (S2-01).
- **At most one attempt that may still execute.** The partial unique index from S2-01 covers `SIGNED`, `BROADCAST`, `CONFIRMED`, and `UNKNOWN`. On top of that, the first attempt is the only one this task allows: after an attempt ends, a new one needs fresh authorization ([S3-08](#s3-08--safe-expiry-and-retry)).
- **Sign once, persist before broadcast.** The signature, the base64 wire transaction, the blockhash, and the last valid block height are committed as a `SIGNED` attempt before anything can be broadcast. They can never be changed afterwards (S2-01 trigger).
- **Stale workers cannot publish alternative bytes.** Their bytes are never stored, and stored bytes are given out only to the current lease holder.

### Fenced lease (`packages/db/migrations/0003_settlement_lease.sql`)

- Each intent has a lease: owner, fence, and expiry.
  - A claim succeeds only if the lease is free or expired. It always increments the fence, and the fence can never decrease (trigger).
  - Settled (`FINALIZED`) and `FAILED` intents cannot be leased.
- An insert trigger on `payment_attempts`:
  - locks the intent row;
  - refuses (SQLSTATE `AXL01`) any attempt whose recorded lease owner and fence are not the intent's current, unexpired lease.

  This holds even for SQL written by hand with the worker role, not only for this code.
- The worker role can update only the three lease columns. The API cannot claim a lease.

### Repository (`packages/db/src/settlement.ts`)

- `claimSettlementLease`, `renewSettlementLease` (keeps the fence), and `releaseSettlementLease` (keeps the fence, so an old lease never becomes current again).
- `readSettlementContext` returns the intent with the job binding and reservation. `listAttempts` returns summaries without bytes.
- `persistSignedAttempt` runs in one transaction:
  1. Lock the intent. Recheck the lease, that the intent is still `AUTHORIZED`, and that its agreement hash is unchanged.
  2. Lock the reservation. Recheck that it is `RESERVED` for the intent amount. The lock order is always intent → reservation.
  3. Check that no attempt exists.
  4. Insert the attempt as `SIGNED` under the lease.
- `loadBroadcastableAttempt` is the only function that returns signed bytes. It returns the live `SIGNED`/`BROADCAST`/`UNKNOWN` attempt only while the given lease is current.

### Worker flow (`apps/payment-worker/src/settle.ts`)

`prepareSettlementAttempt(deps, intentId)`:
1. Claims the lease. If another worker holds it, the result is `busy`.
2. If an attempt that may still execute exists, the result is `existing` with its signature. Nothing is signed again.
3. If an earlier attempt ended, the result is `needs-authorization`.
4. Rechecks the stored terms. All of these must hold:
   - the stored agreement bytes are exactly the canonical bytes of a valid agreement;
   - its hash equals both the job's and the intent's;
   - its job, provider, amount, mint, and recipient token account match the job and intent;
   - the job is `PAYMENT_PENDING`, the intent is `AUTHORIZED`, and the reservation is held.
5. Reads the lifetime and the account snapshot with no database transaction open.
6. Signs with the S3-03 signer.
7. Persists. If the lease was lost meanwhile, the result is `lease-lost` and the signed bytes are dropped.

Every result except `persisted` and `existing` gives up the lease. The results never contain signed bytes.

### Tests (24 new cases, actual PostgreSQL 18.7, worker LOGIN role)

| File | Cases |
| --- | --- |
| `packages/db/tests/settlement.test.ts` (13) | Lease: one holder; the fence increments on every claim; renew and release; takeover after expiry; one winner among four simultaneous claims; no lease on settled or failed intents; input validation; the API cannot claim; the fence cannot decrease. Attempts: first attempt persisted under the lease and its bytes returned only to that lease; a stale worker after takeover is refused, and its bytes are neither stored nor loadable; an expired lease is refused. The database refuses another owner, no owner, the same owner with an old fence, and an expired lease. A second attempt (also after `FAILED`) is refused. Intent state, agreement hash, and reservation are rechecked in the transaction. Malformed bytes are refused |
| `apps/payment-worker/tests/settle.test.ts` (11) | Real signer with an ephemeral key. The persisted bytes decode to exactly the inspected narrow transfer and verify against the payment key. No re-signing while an attempt is `SIGNED`, `BROADCAST`, `UNKNOWN`, or `CONFIRMED`; stop after `FAILED`. A lease lost during the chain read means the signed bytes are discarded and the new holder's bytes are the only ones stored. Of two simultaneous workers, exactly one persists. A failure before persisting leaves nothing behind and a retry may sign. Refused without signing, lease given up, nothing stored: different recipient, non-canonical or invalid agreement bytes, another provider, job not payable, reservation released, intent not signable, missing intent |

The S2-01 tests now insert attempts under a lease, and they expect three migrations. Test files share `packages/db/tests/test-database.ts`. It creates each fresh database under a cluster-wide advisory lock, because roles are cluster-wide and parallel test files raced to create them.

**Mutation check.** Fifteen safeguards were removed one at a time:
- the trigger's fence check;
- the trigger's expiry check;
- the monotonic fence;
- the claim's lease-held condition;
- the fence increment;
- the reservation recheck;
- the intent-state recheck;
- the lease filter on loading bytes;
- the live-attempt stop;
- the ended-attempt stop;
- the canonical-bytes check;
- the recipient check;
- the job/provider check;
- the job-state check;
- keeping the lease after persisting.

All are caught. The first pass missed the trigger's fence and expiry checks, because every direct insert in the test also used another owner; a test with the same owner was added.

Two application checks in `persistSignedAttempt` are also enforced by the database: the lease check (the trigger) and "no attempt exists" (the unique `(intent_id, attempt_number)`). Removing only the application copy is therefore caught by the database copy, which is intended.

### Limits

- Broadcasting is [S3-06](#s3-06--broadcast-only-persisted-bytes). Reconciliation (S3-07) and a new attempt after a conclusive failure with fresh authorization (S3-08) are separate tasks.
- Creating the intent at the durable signing authorization, under the policy lock and in order with revocation, is S2-09. The tests seed intents as the schema owner.
- Events for the timeline (`job_events`): since S2-10 every job state change writes its event in the same transaction ([persistence evidence](persistence-evidence.md#s2-10--durable-work-and-events)); attempt-level events are not written yet.
- The worker process does not start yet. No RPC, Devnet contact, or broadcast happened.

## S3-06 — Broadcast only persisted bytes

**Recorded at UTC:** 2026-12-05T20:11:34Z. **Branch:** `nini/s3-05-s3-08-settlement-attempts` (with S3-05, pushed together at Nini's request). **Approval:** [SC-18](sprints.md#scope-changes-and-follow-up-work). **Status:** complete through PR #17 (merge `ce36de0`; PR and main CI passed). No transaction was sent to any network: every test uses a fake RPC.

### What exists

**`packages/db/migrations/0004_broadcast_tracking.sql`** adds three columns to `payment_attempts`:
- `broadcast_count` can never decrease (trigger) and is `0` exactly when nothing was sent yet.
- `last_broadcast_at` is the time of the last send.
- `last_broadcast_error` holds at most 300 characters.

**`packages/db/src/settlement.ts`:**
- `reserveBroadcast(pool, lease, attemptId, limits)` locks the intent and checks the lease. It then locks the attempt and checks that:
  - it is `SIGNED`, `BROADCAST`, or `UNKNOWN`;
  - it has fewer than `maxBroadcasts` sends (1–20);
  - at least `minIntervalMs` has passed since the last send.

  Then it commits `broadcast_count + 1` **before** the send. A crash right after sending therefore still counts against the limit.
- `recordBroadcastResult` writes only while the lease is current; otherwise the new holder reconciles.
  - Accepted: `SIGNED`/`UNKNOWN` becomes `BROADCAST`, and an `AUTHORIZED` intent becomes `PENDING`.
  - Node error or no usable answer: a `SIGNED` attempt becomes `UNKNOWN`, with the intent `UNKNOWN` and the job `PAYMENT_UNKNOWN`. A `BROADCAST` attempt stays `BROADCAST`.
  - The reservation is never touched, and the error is stored as one short line.

**`packages/solana`:** `JsonRpcError` marks a node's JSON-RPC error object (code and message, at most 200 characters). HTTP, transport, and timeout failures stay plain errors.

**`apps/payment-worker/src/broadcast.ts` — `broadcastSettlementAttempt(deps, lease)`:**
1. Loads the persisted attempt. Only the current lease holder gets it; otherwise the result is `not-current`.
2. Checks that the persisted bytes carry the persisted signature (fee payer signature decoded from the wire bytes). A mismatch throws and nothing is sent.
3. Checks the RPC's genesis hash is Devnet. Otherwise `SettlementCheckError` is thrown and nothing is sent.
4. Reads the `confirmed` block height. Above the attempt's last valid block height the result is `lifetime-passed` and nothing is sent; S3-07 then reconciles.
5. Reserves the send. If not allowed, the result is `retry-limit`, `too-soon`, or `not-current`.
6. `sendTransaction(persisted base64, { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed" })`.
7. Records the answer:
   - the attempt's own signature: `sent`;
   - `JsonRpcError`: `rejected` with its code;
   - anything else: `uncertain`.

   The result says whether it was recorded. It never contains the bytes.

It never builds or signs a transaction. A retransmission is the identical persisted bytes, so it is the same signature and cannot become a second payment. The node's own rebroadcasting (no `maxRetries` set) also resends only these bytes, until their blockhash expires.

### Tests (16 new cases)

| File | Cases |
| --- | --- |
| `apps/payment-worker/tests/broadcast.test.ts` (12) | Real signed and persisted attempts with a fake RPC. Sends exactly the persisted bytes with the stated options, then records `BROADCAST`/`PENDING`. Retransmits only identical bytes up to the limit. Minimum interval. Sends at the last valid block height but not past it. Refuses a non-Devnet genesis and a malformed height. A timeout becomes `UNKNOWN`/`PAYMENT_UNKNOWN` with the reservation still held, and a later retransmit sends the same bytes. A node error is recorded as one bounded line without freeing anything. A failed retransmit keeps `BROADCAST`. A different returned signature is uncertain. A worker that lost its lease sends nothing, while the new holder sends the same bytes. The result is not recorded if the lease is lost during the send. Bytes that do not carry their signature are refused |
| `packages/db/tests/settlement.test.ts` (+3) | The count is committed per send and stops at the limit; it cannot decrease or lose its time. Refused without the current lease or for an ended attempt; limit validation. Error text is one line of at most 300 characters |
| `packages/solana/tests/settlement.test.ts` (+1) | Only a JSON-RPC error object becomes `JsonRpcError`; HTTP and transport failures do not |

**Mutation check.** Fourteen safeguards were removed one at a time:
- the monotonic count;
- the retry limit;
- the minimum interval;
- the lease check when reserving;
- the lease check when recording;
- marking failures `UNKNOWN`;
- keeping `BROADCAST` on a failure;
- marking the job `PAYMENT_UNKNOWN`;
- the lifetime check;
- the genesis check;
- the bytes/signature check;
- comparing the returned signature;
- telling node errors apart;
- sending only after a reservation.

All are caught. The first pass missed the monotonic count, because the test lowered the count to 0, which another CHECK also refuses; a test that lowers it from 2 to 1 was added.

### Limits

- An `UNKNOWN` or past-lifetime attempt is not resolved here; see [S3-07](#s3-07--reconcile-confirmed-and-unknown-outcomes). A new attempt needs S3-08.
- Nothing has been broadcast to Devnet, and the worker process does not start. A real broadcast is part of S3-12 and needs its own approval.

## S3-07 — Reconcile confirmed and unknown outcomes

**Recorded at UTC:** 2026-12-05T20:19:15Z. **Branch:** `nini/s3-05-s3-08-settlement-attempts` (with S3-05 and S3-06, at Nini's request). **Approval:** [SC-19](sprints.md#scope-changes-and-follow-up-work). **Status:** complete through PR #17 (merge `ce36de0`; PR and main CI passed). Every test uses fake RPCs; no network was contacted.

### What exists

**`apps/payment-worker/src/reconcile.ts` — `reconcileSettlementAttempt({ db, primary, fallback? }, lease)`:**
1. Loads the intent's live attempt (`SIGNED`, `BROADCAST`, `CONFIRMED`, `UNKNOWN`) for the current lease holder only; otherwise the result is `not-current`.
2. Verifies the primary RPC's genesis hash is Devnet. Otherwise `SettlementCheckError` is thrown and nothing is asked or recorded.
3. Verifies the optional fallback RPC's genesis hash. A fallback that is not Devnet, or does not answer, is reported and never asked for a status.
4. Asks each verified RPC `getSignatureStatuses([signature], { searchTransactionHistory: true })`. A malformed answer counts as no answer.
5. Classifies by the highest commitment any verified RPC reports:

| What the verified RPCs show | Outcome | Attempt | Intent / job / reservation |
| --- | --- | --- | --- |
| Finalized, no error | `finalized-success` | → `FINALIZED` | unchanged: confirming the job needs verified contents (S3-09) and spending needs accounting (S3-10) |
| Confirmed, no error | `confirmed-success` | → `CONFIRMED` | unchanged |
| Finalized with an error (the transfer did not happen) | `finalized-failure` | → `FAILED` | unchanged; whether a new attempt is allowed is S3-08 |
| Processed only, a missing commitment, or an error not yet finalized | `pending` | unchanged | unchanged |
| Disagreement at the highest commitment | `pending` (`conflict: true`) | unchanged | unchanged |
| Not found, finalized block height not past the last valid block height (or unknown) | `pending` | unchanged | unchanged |
| Not found, finalized block height past the last valid block height | `not-found-after-expiry` | `SIGNED`/`BROADCAST` → `UNKNOWN` | intent → `UNKNOWN`, job → `PAYMENT_UNKNOWN`; reservation held |
| No verified RPC answered | `unavailable` | nothing recorded | nothing recorded |

**`packages/db/src/settlement.ts`:**
- `loadLiveAttempt` returns the live attempt without its bytes.
- `recordReconciliation` writes the outcome and evidence (observations from each RPC, the heights, `checkedAt`; at most 4000 characters) to `payment_attempts.reconciliation`, while the lease is current. States move only forward:
  - a `CONFIRMED` attempt never becomes `UNKNOWN` because a node later returns nothing;
  - a failure is recorded only from a not-yet-confirmed attempt.

**Why a missing status proves nothing.** Nodes drop recent statuses from their cache, and may not keep enough history for `searchTransactionHistory`. "Not found" therefore never marks an attempt `FAILED`, never frees the reservation, and never allows new bytes. After expiry it becomes `UNKNOWN`, and S3-08 decides from conclusive evidence.

A signature identifies exactly one message, so a status for the persisted signature is a status of the persisted bytes. Checking that those bytes transferred the agreed amount to the agreed recipient is still S3-09 (Giorgi).

### Tests (`apps/payment-worker/tests/reconcile.test.ts`, 11 cases)

These use real signed and persisted attempts with fake primary and fallback RPCs:
- **Success:** finalized success is recorded on the attempt only, with a history search and the evidence stored; a finalized attempt is no longer live. A confirmed attempt never regresses when a node forgets it, and later finalizes.
- **Pending:** processed-only, missing-commitment, and confirmed-with-error statuses stay pending.
- **Failure:** a finalized failure becomes `FAILED` without failing the job or freeing the reservation.
- **Not found:** within the lifetime it stays pending; after expiry it becomes `UNKNOWN`/`PAYMENT_UNKNOWN` with the reservation held, and is still `UNKNOWN` later. No expiry is concluded without a verified block height.
- **Fallback:** used when the primary has no status or fails. A fallback that is not Devnet is never asked. A primary that is not Devnet stops everything.
- **No answer:** nothing is recorded, and malformed answers count as no answer. A conflict at the highest commitment stays pending.
- **Lease:** nothing is reconciled or recorded without the current lease.

`apps/payment-worker/tests/settlement-fixture.ts` shares the signed-and-persisted setup.

**Mutation check.** Twelve changes were made one at a time:
- not found treated as failure;
- no expiry check;
- no conflict detection;
- fallback not verified;
- primary not verified;
- a missing commitment treated as finalized;
- no history search;
- no answer treated as not found;
- confirmed regressing to unknown;
- a finalized failure not recorded;
- expiry not marking the job unknown;
- recording without the lease.

All were caught on the first pass.

### Limits

- The fallback RPC is an injected dependency. Its configuration variable and its egress-proxy allowlist entry come with worker startup.
- `FINALIZED` on the attempt is a chain observation. `PAYMENT_CONFIRMED`/`PAYMENT_FINALIZED` on the job and spending the reservation come after receipt verification (S3-09) and accounting (S3-10).
- Deciding that an `UNKNOWN` or `FAILED` attempt allows a new one is [S3-08](#s3-08--safe-expiry-and-retry).

## S3-08 — Safe expiry and retry

**Recorded at UTC:** 2026-12-05T20:37:24Z. **Branch:** `nini/s3-05-s3-08-settlement-attempts` (with S3-05–S3-07, at Nini's request). **Approval:** [SC-20](sprints.md#scope-changes-and-follow-up-work). **Status:** complete through PR #17 (merge `ce36de0`; PR and main CI passed). Every test uses fake RPCs and a local throwaway PostgreSQL; no network was contacted.

### Rules this enforces

- **No automatic rebuild or re-sign.** The worker signs a new attempt only while the intent has an unused authorization. Each intent starts with one (`payment_intents.authorized_attempts = 1`). After that attempt, `prepareSettlementAttempt` returns `needs-authorization`, or `settled` for a finalized attempt, and signs nothing.
- **An attempt ends only on conclusive evidence.** `FAILED` needs a finalized failure, and `EXPIRED` needs conclusive expiry. The evidence must be written in the same update that changes the state. Everything else stays live: `SIGNED`, `BROADCAST`, `CONFIRMED`, `UNKNOWN`.
- **A new attempt needs fresh authorization.** Only the API role can record one, through `aetherx.authorize_new_attempt(intent)`. The worker and providers get `42501`. Since S2-03 (in review) the API reaches it only through the owner-checked `aetherx.authorize_new_attempt_for(caller, intent)` (`authorizeNewAttempt` in `@aetherx/db`; [evidence](persistence-evidence.md#s2-03--record-ownership)).
- **A manual reset cannot bypass a live attempt.** The guards are triggers, so they apply to every role, the database owner included. Only a schema change that disables triggers gets around them.

### Database (`packages/db/migrations/0005_attempt_authorization.sql`)

| Guard | Refuses | Error |
| --- | --- | --- |
| `payment_attempts_new_requires_authorization` (insert) | a new attempt unless it is `SIGNED`, every earlier attempt is `FAILED`/`EXPIRED`, its number is the next one, and the number is within `authorized_attempts`. It fires after the S3-05 lease trigger. | `AXA01` |
| `payment_attempts_state_forward` (update) | any change from `FINALIZED`, `FAILED`, or `EXPIRED`; any return to `SIGNED`; `CONFIRMED` becoming anything except `FINALIZED`; `FAILED` without newly written `finalized-failure` evidence; `EXPIRED` without newly written `conclusive-expiry` evidence | `AXA02` |
| `payment_intents_authorization_guard` (update) | `authorized_attempts` changing by anything other than +1. A +1 is refused unless the intent becomes `AUTHORIZED`, every attempt has ended, and every earlier authorization was used. An intent going back to `AUTHORIZED` without that +1 is refused too. | `AXA03` |
| `aetherx.authorize_new_attempt(bigint)` (`SECURITY DEFINER`, fixed `search_path`, `EXECUTE` for `aetherx_api` only) | everything above, plus: no attempt yet; an intent that is not `AUTHORIZED`/`PENDING`/`UNKNOWN`; a reservation not `RESERVED` for the intent amount; a job not `PAYMENT_PENDING`/`PAYMENT_UNKNOWN`; a revoked policy or one outside its validity window | `AXA03` |

The authorization takes its locks in this order: intent, then reservation, then job, then policy. The policy row is locked `FOR SHARE`, so a revocation that updates the row is serialized with it. The authorization then does three things:
- moves a `PAYMENT_UNKNOWN` job to `PAYMENT_PENDING` with a new revision;
- returns the intent to `AUTHORIZED` with `authorized_at = now()`;
- clears the settlement lease, so work begun before the authorization cannot continue.

The reservation stays held; it is not released and reserved again.

### Worker

**`packages/db/src/settlement.ts`:** `persistSignedAttempt` stores attempt N+1 only under the conditions above. If an earlier attempt is still open, the result is `attempt-exists`. If every authorization was used, it is `needs-authorization`; a database `AXA01` is reported the same way. `readSettlementContext` returns `authorizedAttempts`. `loadBroadcastableAttempt` returns `createdAt`. `recordReconciliation` accepts `conclusive-expiry`, which moves `SIGNED`/`BROADCAST`/`UNKNOWN` to `EXPIRED` and leaves the intent, job, and reservation unchanged.

**`apps/payment-worker/src/expiry.ts` — `confirmAttemptExpired({ db, primary, fallback }, lease)`:** records `EXPIRED` only when both RPCs show the same thing:
- the primary RPC;
- a required, separate fallback RPC (passing the primary twice does not count);
- each proven Devnet by its genesis hash; a primary that is not Devnet stops everything.

Each RPC must show, at finalized commitment:
1. the block height has passed the attempt's last valid block height, so the persisted bytes can never execute from now on;
2. `getSignatureStatuses` with `searchTransactionHistory` has no status for the signature;
3. `getTransaction` has no transaction for the signature;
4. `getSignaturesForAddress(fee payer, limit 1000)` does not contain the signature. Its oldest entry must also be at least 600 seconds older than the attempt's `createdAt`. That proves this node's history covers every block the transfer could have landed in. The fee payer is read from the persisted bytes.

Anything less is `not-conclusive`, with the reasons and nothing recorded. That includes an error, a malformed answer, an empty or too-short history, a missing block time, or a fallback that is not Devnet. The attempt stays as it is, the reservation stays held, and a person investigates. Nothing is ever sent. An expired attempt still allows no new attempt until the API records a fresh authorization.

**`apps/payment-worker/src/wire.ts`:** reads the signature and the fee payer from persisted wire bytes. `broadcast.ts` uses it too.

**`packages/domain`:** `PAYMENT_UNKNOWN → PAYMENT_PENDING` is now allowed. It needs conclusive non-execution, no live attempt, and a signing authorization. A first attempt still needs only the signing authorization.

### Tests

- **Database (`packages/db/tests/settlement.test.ts`, 7 cases):**
  - attempt 2 is stored only after a finalized failure and a fresh authorization, under a new lease;
  - the authorization is refused while an attempt is `SIGNED` or `UNKNOWN`, without any attempt, twice, to the worker and provider roles, and for an unknown intent;
  - it is also refused for a settled intent, a released reservation, a failed job, a revoked policy, and a policy that has expired or is not yet valid;
  - direct owner inserts that skip authorization, reuse a number, jump ahead, or start in another state are refused;
  - attempt states move only forward, and evidence written earlier does not count;
  - neither the worker nor the owner can re-authorize an intent by hand, including a second authorization before the first is used;
  - with the intent guard disabled, the reauthorization function and the insert guard still refuse on their own (defense in depth).
- **Worker (`apps/payment-worker/tests/expiry.test.ts`, 16 cases; `settle.test.ts`, 2 new):**
  - the full flow: an `UNKNOWN` attempt becomes `EXPIRED` on agreeing evidence; the worker stops with `needs-authorization`; the API authorizes; attempt 2 is signed with a new lifetime and a new signature;
  - twelve single-condition failures are each `not-conclusive` with nothing recorded;
  - a single RPC passed twice is not conclusive; a primary that is not Devnet stops at the genesis check;
  - confirmed attempts and stale leases are never expired;
  - a lease lost mid-check records nothing;
  - retrying after a finalized failure needs authorization; a finalized attempt is `settled`.
- **Domain:** one new case.
- Existing tests that ended attempts directly now write the finalized-failure evidence (`FAILED_WITH_EVIDENCE` in `packages/db/tests/test-database.ts`). The S2-01 unique-index test disables only the new insert trigger, so it still tests the index and constraints on their own.

**Mutation check.** 45 changes were made one at a time, each restored afterwards. They covered every condition of the three triggers and the reauthorization function, its grant, its lease clearing and job update, the worker's persistence and settle checks, each expiry check, and the domain evidence.
- 43 were caught by tests. Five of them survived the first pass: the function and the intent trigger check the same rules, so changing one copy was caught by the other. They were caught after adding the defense-in-depth test above, which disables the other copy.
- 1 was caught by the typecheck: dropping the `needs-authorization` mapping in `prepareSettlementAttempt`.
- 1 survives by design: mapping a database `AXA01` to `needs-authorization` in `persistSignedAttempt`. The same check runs first in the application, under the same intent lock, so the database copy cannot fire there. It is kept so that an unexpected refusal is still reported clearly.
- A `total = 0` condition in the function proved redundant (`authorized_attempts >= 1`) and was removed.

### Limits

- The API route and the user-facing approval that would call `authorize_new_attempt` are not built (S5). The function is the database boundary they must use. S2-09 adds the first signing authorization on the same policy lock ([evidence](persistence-evidence.md#s2-09--authorizationrevocation-ordering)).
- Failing the job and releasing the reservation after a conclusive end that the user does not reauthorize is S2-11 (`aetherx.release_reservation`, [evidence](persistence-evidence.md#s2-11--reservation-release-rules)). Spending, and the extra network fee of a new attempt against the SOL allowance, are S3-10.
- Conclusive expiry depends on two RPCs that keep transaction history (`searchTransactionHistory`, `getTransaction`, `getSignaturesForAddress`). With a node that has no such history, the answer stays `not-conclusive`, which is the safe default. The fallback's configuration and egress allowlist entry come with worker startup.
- The database owner can still disable triggers. That is a schema change, outside any application role, and it is recorded in migrations.
