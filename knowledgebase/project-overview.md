# AetherX — Project Overview (S7-07)

**Prepared at UTC:** 2026-12-06T08:08:44Z by Nini / Claude Code under [SC-31](sprints.md#scope-changes-and-follow-up-work).
**Nature:** A plain-language summary of what is built and has run. Technical detail: [architecture](aetherx-architecture.md#shipped-implementation-2026-12-06). Evidence: [AI and execution](ai-evidence.md) and [settlement](settlement-evidence.md).

## Problem

Small businesses often buy small pieces of digital work, such as product descriptions, translations, and shop copy. AI agents can already do this work. When one agent buys from another, though, a person still has to relay the messages, compare prices, check the result, and pay separately.

Handing money to an agent is risky:
- a prompt injection could redirect a payment;
- a seller could change the price after agreement;
- an unclear network response could lead to paying twice.

## Target users

The intended user is a small online shop owner who needs bilingual (Georgian/English) product content and wants an agent to buy it within fixed limits. This is our working assumption, **not a validated finding**: no target-user walkthrough or feedback has taken place yet ([S0-11](sprints.md#s0-11-target-user-walkthrough) is blocked).

## Solution

The owner sets a spending policy: a per-job cap, a total budget, allowed providers and services, an expiry, and revocation. The owner then states a goal. A coordinator agent buys the work from independent provider agents. Money moves only within the policy, only on the accepted terms, and only after a validated result.

## How the agents interact

These steps are what `runContentJob` (`apps/api/src/workflow.ts`) and the payment worker do:

1. **Classify.** The coordinator makes one model call that labels the goal `ready`, `clarification`, or `unsupported`. IDs, deadline, and money come from trusted context, never from the model.
2. **Create the job.** It records a durable job under the owner's policy.
3. **Collect quotes.** Two independent provider agents return signed offers over A2A 1.0, each from a configured tariff, without a model call. Selection is deterministic: the cheapest offer that fits the policy wins.
4. **Accept and reserve.** The agreement is stored immutably with its hash, and the budget is reserved atomically before any paid work.
5. **Dispatch.** Only the selected provider works. It makes one model call to write the Georgian and English text. If the outcome is unknown, the reservation stays held.
6. **Validate.** The coordinator checks the result independently: it must match the provider, agreement, input, schema, and product, and pass script checks. The database accepts only a validated result as payable.
7. **Authorize.** The coordinator records a signing authorization. It holds no key.
8. **Settle.** The payment worker, the only key holder:
   - signs one `transferChecked` + memo transaction and stores it before sending;
   - broadcasts only those bytes;
   - reconciles the transaction to finalized;
   - verifies the receipt from the transaction itself.

A normal job uses exactly two model calls and no retries.

## Why Solana matters

- **The memo binds the agreement.** Each payment carries `aetherx:v1:<agreement hash>`, so anyone can check which agreement a transfer paid for.
- **Finality is verifiable.** The worker waits for `finalized` status and checks the network, program, mint, amount, source, destination, and memo against the accepted terms.
- **We use a test-token mint we created.** The mint `stNM8D5n…` has 6 decimals, uses the original SPL Token program, and exists only on Devnet. It is not USDC or real value.
- **The instruction set is narrow.** The worker signs exactly `transferChecked` + memo, with no generic signing API.

Recorded Devnet transactions:
- [S4-12 live workflow, 2.5 test tokens](https://explorer.solana.com/tx/54DLUMfeo7YsSNVp3HJMy6Wd19APoJobd8aBwtetmKejXHAuDYR9SP1TxSbw6mSmsbecrqzZPSnVQVhF2MRtKQnW?cluster=devnet);
- [demo run, 0.5 test tokens](https://explorer.solana.com/tx/D8x1vCgbUeQGGmpgJv3dn8TsN46GBemYbZxTYUwgZLAVHCMP51a2uWXHwsJ6C49W5BQmKYsVfVeZYKkKzfT7uYX?cluster=devnet);
- [S3-12 persisted-job settlement](https://explorer.solana.com/tx/48byPJWWCThcbU7MgD7P91kP37Ycxs7FyXzv1ST6RSK6ucsbLzMCNMpuUrWVK6kuF3XT8F4cK33J2VEHU2EffPpN?cluster=devnet).

## Trust boundaries

Spending limits are enforced by AetherX's backend (PostgreSQL roles and triggers plus the isolated worker), not on-chain. Whoever operates the worker and the database must be trusted. Payment after delivery does not protect providers from a buyer who never pays. Structured validation does not prove quality. Full statement: [trust-boundaries.md](trust-boundaries.md).

## Current limits

- No web dashboard (S5); the demo is the terminal script [`scripts/live-demo.mjs`](../README.md#run-it).
- The providers run on loopback, not on public hosts. In the live runs, all components ran in one process with separate database roles.
- Ambiguous goals were first classified `ready`; the `content-intent:v2` prompt now asks for clarification (S4-03, re-checked live under SC-31). The content evaluation and live runs predate v2.
- In the evaluation, 5 of 23 content calls returned invalid output. Those jobs stay unpaid.
- Bilingual quality: human review found no invented facts and correct English, but Georgian issues in 7 of 16 realistic outputs (4 affecting meaning or grammar) that structural checks cannot catch ([S4-10](ai-evidence.md#s4-10--bilingual-evaluation)).
- Standards: a read-only MCP server and an AP2 data-model simulation exist ([evidence](standards-evidence.md)); callbacks and refunds are not built.
- Cost is measured in tokens only; the price per token is unverified ([S4-11](ai-evidence.md#s4-11--cost-and-latency)).

## Commercial hypotheses (unvalidated)

> **None of the following has been tested with users or customers.** S0-11 target-user feedback has **not** happened. These are hypotheses to test, not findings.

- **H1 — Who pays.** The shop owner (buyer) pays a per-job platform fee on top of the provider's price.
- **H2 — Alternative payer.** Providers pay a small take rate on settled jobs in exchange for discovery and guaranteed, verifiable payment.
- **H3 — Pricing idea.** A flat per-job fee suits small, frequent content jobs better than a subscription. No price point has been chosen or tested.
- **H4 — Value.** Owners value bounded autonomy (caps, revocation, payment only after validation) more than the lowest possible price.

**Risks to these hypotheses:**
- Owners may not trust any agent with spending, even with caps.
- Provider supply may be thin.
- Structural validation may not satisfy quality expectations.
- Production would require real stablecoins, custody, compliance, and dispute handling, none of which is in scope.
- Mainnet and real funds are prohibited in this project.

**Next validation step:** run the prepared [S0-11 walkthrough](sprints.md#s0-11-target-user-walkthrough) with an actual shop owner and record their feedback verbatim.
