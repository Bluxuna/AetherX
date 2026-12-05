# AetherX — S0 Integration Spike Evidence

**Recorded at UTC:** 2026-12-05T17:04:24Z. **Owner:** Nini (Person 1), with Claude Code.
**Branch:** `nini/s0-05-s0-06-a2a-spike-v2` from `main` at `20cd0f1` (work started on `nini/s0-05-s0-06-a2a-spike` from `25eef38` and was moved unchanged); uncommitted at this record.
**Approval:** [SC-07](sprints.md#scope-changes-and-follow-up-work).
**Nature:** Feasibility evidence for S0-05 and S0-06. It is not product code and does not accept S0-09 or any gate. S0-08 (Devnet) is recorded separately when run.

## S0-05 — Isolated spike setup

- `spikes/` is a separate workspace folder (`pnpm-workspace.yaml` includes `spikes/*`). Each spike is a private package referenced from the root `tsconfig.json`, so `pnpm check` and CI type-check, lint, and build it. Apps and packages do not import it.
- Dependencies are exact-pinned (`save-exact=true`) and recorded in `pnpm-lock.yaml`; `pnpm install --frozen-lockfile` passes.
- Secret-safe rules are in [spikes/README.md](../spikes/README.md):
  - A2A identity keys are ephemeral and stay in memory;
  - Devnet keypairs must live outside the checkout (`~/.aetherx-devnet/`, mode `0600`);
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

## Remaining S0 work

- S0-08 Devnet transfer (Nini, approved under SC-07) — not run yet.
- S0-09 pins the chosen stack after S0-06–S0-08; S0-12 assembles feasibility evidence.
