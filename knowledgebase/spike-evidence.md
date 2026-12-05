# AetherX — S0 Integration Spike Evidence

**Recorded at UTC:** 2026-12-05T17:04:24Z. **Owner:** Nini (Person 1), with Claude Code.
**Branch:** `nini/s0-05-s0-06-a2a-spike-v2` from `main` at `20cd0f1` (work started on `nini/s0-05-s0-06-a2a-spike` from `25eef38` and was moved unchanged); uncommitted at this record.
**Approval:** [SC-07](sprints.md#scope-changes-and-follow-up-work).
**Nature:** Feasibility evidence for S0-05, S0-06, and S0-08. It is not product code and does not accept S0-09 or any gate. S0-05 and S0-06 were completed through PR #9 (`bd455a5`); S0-08 was verified on Devnet below and completed through PR #10 (`a9a1a82`).

## S0-05 — Isolated spike setup

- `spikes/` is a separate workspace folder (`pnpm-workspace.yaml` includes `spikes/*`). Each spike is a private package referenced from the root `tsconfig.json`, so `pnpm check` and CI type-check, lint, and build it. Apps and packages do not import it.
- Dependencies are exact-pinned (`save-exact=true`) and recorded in `pnpm-lock.yaml`; `pnpm install --frozen-lockfile` passes.
- Secret-safe rules are in [spikes/README.md](../spikes/README.md):
  - A2A identity keys are ephemeral and stay in memory;
  - Devnet keypairs were first kept outside the checkout (`~/.aetherx-devnet/`, mode `0600`); since 2026-12-05T18:43:34Z they are in the git-ignored `spikes/devnet/.env` (see [key storage](#key-storage-update));
  - only public data is printed;
  - `.gitignore` additionally blocks `*.keypair.json` and `spikes/**/keys/`.
- No product scope changed. The A2A spike adds no live-service, model, or payment command.

## S0-06 — Independent A2A communication

### Versions actually used

| Item | Version |
| --- | --- |
| Node.js / pnpm | `24.14.0` / `8.15.0` |
| `@a2a-js/sdk` | `1.3.0` (A2A protocol `1.0`, `A2A_PROTOCOL_VERSION`); its only runtime dependency is `jose` `6.3.0` |
| `express` (SDK peer for the server adapter) | `5.3.0`; `@types/express` `5.0.6` |
| Transport | JSON-RPC over HTTP on `127.0.0.1` |

The SDK's bundled type declarations compile under this repository's strict settings (`skipLibCheck: false`, `exactOptionalPropertyTypes`, NodeNext). `pnpm audit` reported no known vulnerabilities after installation.

### What ran

`pnpm --filter @aetherx/spike-a2a spike` starts three OS processes: a buyer (`dist/run.js`) and two providers (`dist/provider.js`, `provider-a` and `provider-b`), each on its own ephemeral loopback port.

1. Each provider generates its own Ed25519 identity key in memory. It prints only its public key, PID, and endpoint on stdout; this stands in for the pinned registry. The buyer's public key reaches each provider through its environment.
2. The buyer discovers each provider with `ClientFactory.createFromUrl` from `/.well-known/agent-card.json`. It checks the JSON-RPC interface, protocol version `1.0`, and the advertised `urn:aetherx:commerce:v1` extension.
3. The buyer sends a buyer-signed `REQUEST` envelope with `client.sendMessage`. The provider's `AgentExecutor` verifies it with `verifyEnvelope` against the pinned buyer key. The provider answers with a provider-signed `OFFER` built from the fixture terms.
4. The buyer verifies each `OFFER` with `verifyEnvelope` against that provider's pinned key.

### Result (run started 2026-12-05T17:04:55Z on Nini's machine; 11/11 checks passed, exit code 0)

| Check | Result |
| --- | --- |
| Agent card for both providers: JSON-RPC, A2A `1.0`, commerce extension advertised | Passed |
| Envelope bytes unchanged in transit (SHA-256 of request and offer equal on both sides) | Passed for both |
| Provider-signed offer verified with the pinned key | Passed: `provider-a` `"2500000"`, `provider-b` `"3000000"`, product `ceramic-mug` |
| Request altered after signing is rejected by the provider | Passed for both |
| `provider-b` offer checked against `provider-a`'s key is rejected | Passed |
| Cheapest verified offer by `bigint` comparison | `provider-a` |
| Three distinct OS process IDs (buyer and two providers) | Passed |
| No provider process left running after the spike | Confirmed with `pgrep` |

Recorded run: buyer and providers were separate processes; `provider-a` (PID 15091) at `http://127.0.0.1:50040/a2a/jsonrpc` and `provider-b` (PID 15092) at `http://127.0.0.1:50041/a2a/jsonrpc`. Ports and PIDs change on each run. Earlier runs during development gave the same results.

### Findings for S1-08 and S0-09

Giorgi's S1-08 local A2A integration (PR #8, `730f624`) was merged while this spike ran. It already carries envelopes in one `text` part (`application/json`) and requires the `A2A-Extensions` header, which matches findings 1 and 4 below. It serves the SDK through `node:http`, while this spike uses the SDK's `express` adapter and `ClientFactory.createFromUrl` discovery. Both use `@a2a-js/sdk` `1.3.0`. On the synchronized branch, `pnpm check` passed with 246 tests and the spike again passed 11/11.

1. **Carry envelopes as text parts, not data parts.** An A2A `data` part is parsed and re-serialized by the transport, so the receiver could no longer reject duplicate keys or excessive depth on the sender's bytes. The spike uses one `text` part with media type `application/vnd.aetherx.signed-envelope+json`. Hashes confirmed that the bytes were unchanged.
2. **`verifyEnvelope` needs the job ID before parsing.** For an incoming `REQUEST`, the provider learns the job only from the message itself. The spike reads `jobId` with `parseStrictJson`, then runs the full verification. S1-08 should decide whether to add a request-specific verification entry point.
3. **A2A v1.0 shapes differ from v0.3 tutorials.** These include `supportedInterfaces` with `protocolBinding`/`protocolVersion`, enum `Role`/`TaskState` values, and `Part.content` as a `$case` union. Do not copy older examples.
4. **The extension is advertised but not activated per request.** The spike lists `urn:aetherx:commerce:v1` in `capabilities.extensions` (with `required: false`) and in `Message.extensions`. It does not test the `A2A-Extensions` header or `required: true`.
5. **Not covered by this spike:**
   - Agent cards are unsigned and endpoints are `http` on loopback. The offline registry requires `https` and is not used here.
   - There is no authentication (`UserBuilder.noAuthentication`).
   - Task stores are in memory.
   - There is no streaming, task lifecycle, ACCEPT/DELIVER exchange, replay persistence, or SSRF/redirect control.

   These remain S1-08, S2-06, and S6 work.

## S0-08 — Devnet test-token settlement

**Branch:** `nini/s0-08-devnet-spike` from `main` at `bd455a5`; uncommitted at this record (2026-12-05T18:12:16Z).

### Versions actually used

| Item | Version |
| --- | --- |
| `@solana/kit` | `8.6.0` |
| `@solana-program/token` / `system` / `memo` | `0.18.0` / `0.16.0` / `0.16.0` |
| Devnet RPC (`getVersion`) | `solana-core` `4.5.0-rc.1` |
| Local rehearsal validator | `solana-test-validator` `4.4.2` (Agave, Homebrew `solana` formula; installed outside the repository) |

### What the spike does (`spikes/devnet`)

1. Checks the network with `getGenesisHash` before any key is used.
2. Loads or creates the payer and recipient test keypairs. At the recorded runs they were in `~/.aetherx-devnet`:
   - File mode was `0600` and the folder `0700`.
   - The script refused a path inside the repository.
   - The keys are never printed.

   They now live in the git-ignored `spikes/devnet/.env` (see [key storage](#key-storage-update)).
3. Funds the payer with test SOL by airdrop. If the airdrop fails, the script prints the public address for the faucet and stops.
4. Creates an original 6-decimal test mint once, with no freeze authority and the payer as mint authority. It also creates both associated token accounts and mints 10 test tokens to the payer.
5. Builds an agreement from the fixture with the real mint, accounts, and amount `"2500000"`. It hashes the agreement and uses the memo `aetherx:v1:<agreement hash>`.
6. Simulates the same transfer with wrong decimals and expects a rejection. Nothing is sent.
7. Sends one narrow transaction with exactly two instructions, `transferChecked` and an SPL Memo, and waits for finalized commitment.
8. Verifies the result independently with plain JSON-RPC `getTransaction` (`jsonParsed`, `finalized`), not with the Kit client that built the transaction. The verifier checks:
   - the network;
   - success;
   - the signature and fee payer;
   - exactly two instructions and no inner instructions;
   - `transferChecked` mint, source, destination, authority, amount, and decimals;
   - the memo text;
   - the destination owner and balance increase.

   The verifier is also run with a wrong amount and a wrong memo; both must fail.

### Devnet result (S0-08 evidence)

**Funding.**
- The first run, at 2026-12-05T17:28:57Z, stopped because the public RPC airdrop returned HTTP 410. Nothing was created on-chain.
- Nini then funded the payer with 1 Devnet test SOL through https://faucet.solana.com.

**Run.** Started 2026-12-05T18:12:16Z; **6/6 checks passed** (exit code 0).

| Item | Value |
| --- | --- |
| Network | Devnet; `getGenesisHash` `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG` (protocol constant is its 32-character prefix) |
| Payer (buyer role, fee payer, mint authority) | `DXgfjELRBr6x9oEY1JrpVimudaKfcRgEndjPetWysRkT` |
| Recipient owner (provider role) | `6u3nGzejpu6LpLGuxxH9wYKrKtcFQtVVqRfQzkf7h33T` |
| Test mint (original, 6 decimals, no freeze authority, supply 10 tokens) | [`stNM8D5nBYyDFrSSiN33xFNuxUkC3YhdPA2FQfPEkPW`](https://explorer.solana.com/address/stNM8D5nBYyDFrSSiN33xFNuxUkC3YhdPA2FQfPEkPW?cluster=devnet) |
| Source token account → recipient token account | `EHQKoNW7KsCSSUZuLbVD4bvXngGxEH26RaVgNrzvapjD` → `9eL7DPBAua2ENhjTVxFfAmsbhMTjsnpeutZY4HzwHPuY` |
| Mint setup transaction | `2M85RUjYEPzCnv48Bny5HdfxnvN9XKD8FKVuzmk387MqoGKf9ZVe3M5ZEV1DBoBtutRq8qNftgui2w8DWVVHvZ6W` |
| Agreement | job `devnet-spike-1796494337869`, hash `0d35fc86536e74904296825d4a88f09711d449099aa53c72b7de1917ab72af53` |
| Memo | `aetherx:v1:0d35fc86536e74904296825d4a88f09711d449099aa53c72b7de1917ab72af53` |
| Amount | `"2500000"` base units (2.5 test tokens) |
| Transfer signature | [`3PTfSvwTMLidcCqKNEoqN961gyhpK2ubCo1EMwx2emuQE97zUPcqavbSPXtGB9R6zMYPUPU5aB1WW1Zoq6erBAtt`](https://explorer.solana.com/tx/3PTfSvwTMLidcCqKNEoqN961gyhpK2ubCo1EMwx2emuQE97zUPcqavbSPXtGB9R6zMYPUPU5aB1WW1Zoq6erBAtt?cluster=devnet) |
| Finalized slot / fee | 529829384 / 5000 lamports |

**Checks.**

| Check | Result |
| --- | --- |
| RPC is Devnet before any key use | Passed |
| Wrong decimals rejected in simulation (nothing sent) | Passed: `InstructionError [0, Custom 18]` (`MintDecimalsMismatch`) |
| Transfer verified at finalized commitment by the independent JSON-RPC verifier (network, success, fee payer, exactly two instructions, no inner instructions, mint, source, destination, authority, amount, decimals, memo, destination owner and balance increase) | Passed |
| Verifier rejects a wrong expected amount | Passed |
| Verifier rejects a wrong agreement memo | Passed |

**Independent check with Solana CLI 4.4.2** (`solana confirm -v --url devnet --commitment finalized`):
- Commitment was `finalized`, block time 2026-12-05T18:12:18Z, Status `Ok`.
- Instruction 0 was the Token program `TransferChecked`, from `EHQKoNW7KsCSSUZuLbVD4bvXngGxEH26RaVgNrzvapjD` to `9eL7DPBAua2ENhjTVxFfAmsbhMTjsnpeutZY4HzwHPuY`, with mint `stNM8D5nBYyDFrSSiN33xFNuxUkC3YhdPA2FQfPEkPW` and authority `DXgfjELRBr6x9oEY1JrpVimudaKfcRgEndjPetWysRkT`. Its data `[12, 160, 37, 38, 0, 0, 0, 0, 0, 6]` means 2500000 at 6 decimals.
- Instruction 1 was the memo above, on `MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`.

**Balances at finalized commitment:**
- recipient token account: `2500000` (2.5);
- source token account: `7500000` (7.5);
- payer: `997935300` lamports.

The whole first Devnet run (mint, two token accounts, two transactions) cost 0.0020647 SOL. Devnet rent for a token account was 0.000754475 SOL, lower than on the local validator.

No signature is unresolved, and no further Devnet transaction was sent.

### Local rehearsal (not S0-08 evidence)

`SPIKE_NETWORK=local` runs the identical code against a loopback `solana-test-validator`.
- Keys and state are kept separately (`~/.aetherx-devnet/localnet` at the recorded runs; now the `LOCALNET_*` variables in `spikes/devnet/.env`).
- The ledger is outside the repository, and `.gitignore` also blocks `test-ledger/`.
- The report labels the network "localnet rehearsal — NOT S0-08 evidence".

The run started at 2026-12-05T17:50:53Z and passed **6/6 checks**.

| Check | Result |
| --- | --- |
| Local validator, not Devnet | genesis `CCU4FMUMwrERT92hedm1x6Ku4JMe5bZdnFsiNmqtHxib` |
| Payer funded by local airdrop | 1 SOL (test validator) |
| Wrong decimals rejected in simulation | `InstructionError [0, Custom 18]` (token `MintDecimalsMismatch`) |
| Transfer verified at finalized commitment | slot 34, fee 5000 lamports |
| Verifier rejects a wrong expected amount | rejected |
| Verifier rejects a wrong agreement memo | rejected |

Transfer `3SuMLG8f2ZoAHPA6SNDCvbYnGnQxdwTcLZwgPmPVULgq6uS71oj6ghRMGkw4JiLkYgpzHfH86Sn7HtAhxveP4uzU` moved `"2500000"` base units of mint `Fb1iYxRJ3RxGaYpXzA7VjycaNh7VrmG4cWKpMfHHsqC5` with memo `aetherx:v1:a27d46082add3bb8c45766b2afc56ba09865ea5c5fba3613af6956173e050855`.

`solana confirm -v` confirmed this independently:
- Instruction 0 is `TransferChecked`. Its data `[12, 160, 37, 38, 0, 0, 0, 0, 0, 6]` encodes 2500000 at 6 decimals.
- Instruction 1 is the memo on `MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`.
- Status is `Ok`.

A second run reused the keys and mint and sent a new agreement hash and signature. It again passed 6/6, leaving the recipient token balance at `5000000`.

### Findings for S0-09 and S3

1. **Genesis hash form.** `getGenesisHash` returns `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG` (44 characters). The protocol constant `DEVNET_GENESIS_HASH` is its 32-character CAIP-2 prefix, so an exact comparison with the RPC value fails. S3-02 must compare against the full hash, or check that the constant is its prefix. The agreement wire field is unchanged here.
2. **Memo program address.** `@solana-program/memo` 0.16.0 defaults to `Memo4c2pN8afCj432Lb7RMVKi9PbQnnW7ewFFaV3oAH`, which exists on Devnet (upgradeable loader). RPC `jsonParsed` and CLI decoding were verified only with the long-established SPL Memo `MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`, which the spike passes explicitly. Architecture §7 already warns to verify the memo program; pin it in S3-04.
3. **Devnet funding.** The public Devnet RPC no longer serves `requestAirdrop` (HTTP 410). The web faucet (https://faucet.solana.com) funded 1 test SOL. Bootstrap (S3-01) and the demo preflight (S6-09) need faucet-funded or pre-funded test accounts, not automatic airdrops.
4. **Kit typing.** `sendAndConfirmTransactionFactory` needs `assertIsTransactionWithBlockhashLifetime` after signing. Simulating with wrong decimals is a cheap negative pre-check that sends nothing.

### Key storage update

At Nini's request (2026-12-05T18:43:34Z), the spike keys moved from `~/.aetherx-devnet` into `spikes/devnet/.env`, so they are visible in one place.
- The keys are the same, so the payer, recipient, and mint addresses above are unchanged. The old folder was deleted after the new code loaded the same addresses from `.env`.
- Format: base58 64-byte secret keys, under `DEVNET_*` and `LOCALNET_*` variables. The public mint and setup signature are stored next to them.
- `.gitignore` excludes `.env`. The script refuses the file if git does not ignore it or if it is readable by other users (mode must be `0600`).
- `spikes/devnet/.env.example` lists the variables without values.
- The file is parsed without changing `process.env`, so child processes do not inherit the keys.
- Trade-off: the keys now sit inside the checkout. Copying or archiving the folder, or a forced `git add -f`, would include them. They are Devnet/test keys only.

## Remaining S0 work

- S0-08 Devnet transfer (Nini, SC-07): verified on Devnet at 2026-12-05T18:12:16Z; completed through PR #10 (`a9a1a82`).
- S0-09: versions and spike-driven architecture changes are recorded in [stack-pins.md](stack-pins.md) (2026-12-05T18:57:03Z); the model choice waits for S0-07. S0-12 assembles feasibility evidence.
