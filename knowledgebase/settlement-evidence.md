# AetherX — S3 Settlement Evidence

**Recorded at UTC:** 2026-12-05T19:09:39Z. **Owner:** Nini (Person 1), with Claude Code.
**Branch:** `nini/s3-02-s3-04-narrow-transfer` from `main` at `ae668a7`.
**Approval:** [SC-11](sprints.md#scope-changes-and-follow-up-work), an early offline exception before S0-GATE/S2-GATE.
**Nature:** Offline code and tests in `packages/solana`. This batch does not sign, broadcast, hold keys, call Devnet, or accept any gate.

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
