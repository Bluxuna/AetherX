# AetherX — Trust and Revocation Boundaries (S0-10)

**Status:** Proposed by Nini (Person 1) on 2026-12-05 for S0-10. ACCEPTED at 2026-12-05T16:53:27Z: both Giorgi and Nini accepted every decision in [§6](#6-decisions-to-accept). Giorgi's acceptance was reported by Nini (see SC-07 in [sprints.md](sprints.md#scope-changes-and-follow-up-work)).
**Nature:** Agreed product/security boundary, not implementation evidence. It changes no code and authorizes no live operation.
**Sources:** [Architecture](aetherx-architecture.md) §4, §6, §7, §8.3 and §14; [product concept](aetherx-agentic-payments.md) §7, §8 and §11.

This document states what the MVP protects, who must be trusted for that protection to hold, and which risks the team accepts for a Devnet hackathon demo. Each section separates **implemented today** (offline code on `main`), **planned** (backlog task), and **not guaranteed**.

## 1. Backend-enforced custody

**Boundary.** Spending limits are enforced by AetherX's own backend: the control API, PostgreSQL, and one isolated payment worker. They are not enforced on-chain and not by a smart contract.

**Keys.**

| Key | Holder | Never given to |
| --- | --- | --- |
| Devnet payment (signing) key | Payment worker only, as a mounted file | API, service agents, web UI, model prompts, logs, fixtures, Git |
| Agent identity keys (Ed25519) | Each agent process for its own identity | Other agents; never reused as a payment key |
| Model API key | API and service agents | Payment worker |
| Demo login credential | API only | Service agents, payment worker |

**Trusted parties.** The payment worker, the control API, the database and its roles, and whoever operates the infrastructure. If any of these is compromised, an attacker can spend up to the payment wallet's balance, regardless of user policy.

**Limits that contain that risk.** Devnet only (mainnet is refused); an original AetherX test token, not real USDC; the payment wallet holds only the demo amount; the fee payer holds only the SOL needed for the demo.

- *Implemented today:* when called, `packages/config` rejects `PAYMENT_KEY_FILE` for the API and service-agent profiles and rejects model and demo-login secrets for the payment-worker profile. The API and payment-worker profiles require the `devnet` literal and configured pinned Devnet genesis hash; the service-agent profile does not require Solana configuration. Production entry points do not call this validator yet (S1-03), and configuration checks do not verify an RPC's actual network or enforce key isolation.
- *Implemented (2026-12-05T19:23:24Z, S3-03, complete through PR #15):* only `apps/payment-worker` loads the payment key, from `PAYMENT_KEY_FILE` outside the repository with owner-only permissions, as a non-extractable key. Its only signing path is the narrow settlement after network, account, and byte-level checks; it has no inbound endpoint or generic signing API. Static tests keep key loading out of every other package ([evidence](settlement-evidence.md#s3-03--payment-worker-isolation)).
- *Implemented (2026-12-05T19:41:52Z, S2-01 and S3-03, complete through PR #15):* separate NOLOGIN roles for the API, the payment worker, and providers, with nothing granted to `PUBLIC`. The worker role reaches only settlement progress and cannot create intents or change policy terms or agreement bindings. This is tested against actual PostgreSQL ([evidence](persistence-evidence.md#s2-01--postgresql-migrations-and-roles)). In `infra/compose.yaml` the worker sits only on internal networks, and its one way out is a CONNECT proxy allowlisted to the Devnet RPC. Only the worker receives the key secret, and no service publishes a port. A Docker check verifies this ([evidence](settlement-evidence.md#restricted-network-access-infracomposeyaml)). Production LOGIN users and full startup belong to S7-01.
- *Implemented (2026-12-05T20:02:10Z, S3-05, complete through PR #17):* the worker signs once and persists the signed bytes before any broadcast, under a fenced lease that the database also enforces. Stored bytes go only to the current lease holder, and nothing is re-signed while an attempt may still execute ([evidence](settlement-evidence.md#s3-05--persisted-intents-and-signed-attempts)). S3-06 (complete, 2026-12-05T20:11:34Z) sends only those persisted bytes, to a Devnet-checked RPC, within their lifetime and a retry limit committed before each send. An error or a missing answer leaves the payment `UNKNOWN` with its reservation held ([evidence](settlement-evidence.md#s3-06--broadcast-only-persisted-bytes)). S3-07 (complete, 2026-12-05T20:19:15Z) reconciles only from Devnet-verified RPCs and moves attempts only forward. A missing status never counts as non-execution ([evidence](settlement-evidence.md#s3-07--reconcile-confirmed-and-unknown-outcomes)). S3-08 (complete, 2026-12-05T20:37:24Z) rebuilds nothing automatically: an attempt ends only on a finalized failure or conclusive expiry agreed by two Devnet-verified RPCs, a new attempt needs a fresh authorization that only the API role can record, and database triggers stop any role, the owner included, from bypassing a live attempt by hand ([evidence](settlement-evidence.md#s3-08--safe-expiry-and-retry)).
- *Planned:* secrets audit (S6-07).
- *Not guaranteed:* trustless custody, enforceable on-chain delegation, key rotation, or protection from a malicious operator.

## 2. Signing-authorization cutoff

**Definition.** The *signing authorization* is a durable record committed inside the same serialized policy-lock path that handles revocation (S2-09). It is the single point after which a payment can no longer be stopped by the user.

| When the user revokes, the policy expires, or terms change… | Result |
| --- | --- |
| Before signing authorization | New authorization is blocked; safe cancellation releases the reservation (S2-11). |
| After signing authorization | The payment continues through reconciliation. Revocation cannot recall it; the UI must say "authorized before revocation". |

**Rechecked before durable signing authorization.** Policy revision, validity window, revocation, caps, allowlisted provider and destination, and exact accepted agreement bytes are checked in the serialized policy-lock path. Immediately before signing, the worker verifies the persisted authorization and exact transaction/accepted terms. A later revocation does not retrospectively invalidate an authorization that already crossed the cutoff; the worker continues its authorized attempt through reconciliation. Any change to price, recipient, mint, scope, or deadline requires a new offer, acceptance, and authorization. Accepted terms are never edited in place. Human approval re-enters quoting (`NEEDS_APPROVAL → QUOTING`).

- *Implemented today:* the domain contract requires durable signing-authorization evidence before `PAYMENT_PENDING`; the immutable acceptance check rejects changed offer terms (`apps/api/src/acceptance.ts`); offer selection enforces revocation, `validUntil`, destination allowlist, per-job cap, and available budget on a fixture policy; envelopes live at most 10 minutes and are bound to the accepted agreement (`assertEnvelopeMatchesAgreement`).
- *Implemented (2026-12-05T21:14:34Z, S2-09, complete through PR #18):* the durable signing authorization (`aetherx.authorize_signing`, API role only) and revocation share the policy row lock, so whichever commits first decides. It rechecks policy revision, validity, revocation, cap, allowlists, registered destination, reservation, and the exact accepted agreement bytes; revocation is permanent and recalls nothing past the cutoff ([evidence](persistence-evidence.md#s2-09--authorizationrevocation-ordering)).
- *Implemented (2026-12-06T04:52:17Z, S2-11, complete through PR #19):* a reservation is released only before the signing authorization (cancel, expiry, rejection) or after conclusive non-execution of every authorized attempt with no fresh authorization; authorized, pending, unknown, confirmed, and finalized payments keep it, and no role can release it by hand or end the job while it is held ([evidence](persistence-evidence.md#s2-11--reservation-release-rules)).
- *Implemented (2026-12-06T05:38:10Z, S2-03/S2-04/S2-08, complete through PR #19):* durable policies whose revision the database raises on every change of terms, so a job accepted under older terms is refused at the cutoff; policy terms accept only the explicit user-controlled fields, never a model-proposed one; a reservation is taken atomically under the job and policy locks (`spent + reserved <= total`), and a job starts paid work only with it held; every money-moving entry point the API can call checks the authenticated owner ([evidence](persistence-evidence.md#s2-08--atomic-budget-reservation)).
- *Planned:* the API routes and the UI showing the cutoff (S5-02, S5-10).
- *Not guaranteed:* recalling a signed or broadcast transaction.

## 3. Uncertain-payment handling

**Rule.** An unknown outcome is not a failure. AetherX never pays a second time to resolve uncertainty.

1. On timeout or an inconclusive RPC answer, record `PAYMENT_UNKNOWN` and **keep the reservation**.
2. Reconcile the stored signature. A null RPC response is not proof of non-execution; a second verified Devnet RPC is only a fallback.
3. Retransmit only the identical persisted bytes, only while the blockhash is valid and within bounded retries.
4. No automatic rebuild or re-sign. A new attempt requires conclusive non-execution (definitive failure, or proven expiry with no execution) **and** fresh authorization.
5. If non-execution cannot be proven, stop for manual investigation. A manual reset must never bypass a live or unresolved attempt.
6. Network fees are tracked against a separate SOL allowance, not the test-token budget. A failed transaction may still cost a fee.

- *Implemented today:* in the pure domain transition contract (`packages/domain`), `PAYMENT_UNKNOWN` can move only to `PAYMENT_CONFIRMED`, `PAYMENT_FAILED`, or (S3-08) back to `PAYMENT_PENDING` with conclusive non-execution, no live attempt, and a signing authorization; `PAYMENT_FAILED` requires conclusive non-execution and no live attempt; cancellation, expiry, and result rejection require no live or authorized attempt. This is a fixture contract, not persistence.
- *Implemented (complete through PR #17):* persisted signed bytes before broadcast, one live attempt per job, reconciliation, and safe expiry/retry in the database and worker (S3-05 to S3-08; see above).
- *Implemented (2026-12-06T04:52:17Z, S2-11, complete through PR #19):* an unknown or live payment keeps its reservation in the database for every role; releasing moves only the token amount and leaves network fees on the separate SOL allowance ([evidence](persistence-evidence.md#s2-11--reservation-release-rules)).
- *Implemented (2026-12-06T06:35:15Z, S3-09–S3-11 under SC-25, complete, uncommitted at this record; exercised by the real S3-12 Devnet settlement):* a reservation is spent only with a finalized receipt verified from the landed transaction, exactly once, with the policy counters moved by the database; each executed attempt's network fee, a failed one included, is recorded once against the SOL allowance only; crash and takeover tests show at most one successful transfer ([evidence](settlement-evidence.md#s3-10--final-budget-accounting)).
- *Planned:* the API route and approval that record a fresh authorization (S5); the UI distinguishing pending, unknown, confirmed, finalized, and failed (S5-09).
- *Demo:* an injected RPC delay is labelled as a simulation (S6-10).

## 4. Result-quality limits

**Checked before a job becomes payable (S4-06):** output schema version, bounded non-empty `ka` and `en` text, product identifier, input and agreement hashes, and provider identity.

**Not guaranteed:** translation accuracy, factual correctness, tone or commercial quality, or that the `ka` field is actually Georgian. A hash proves which bytes were delivered, not that they are good.

**Accepted risk.** In the MVP, payment follows automatically once structural validation passes. The user can therefore pay for content that is structurally valid but poor. Exposure per job is bounded by the per-job cap in test tokens.

- *Planned mitigations:* human-reviewed bilingual evaluation of 20 briefs with honest limitations (S4-10); the result view states the limits and renders generated text safely (S5-07); refusal, malformed output, and prompt injection never advance to payment (S4-07, S4-09).

## 5. Post-delivery provider risk

**Boundary.** The buyer pays after delivery and validation. There is no escrow and no dispute process. This is a controlled workflow between pinned, configured participants, not trustless fair exchange.

**Provider exposure.** A provider may deliver and not be paid when:

- the result fails structural validation;
- the user revokes or the policy expires before signing authorization;
- the payment fails conclusively and the user does not authorize a new attempt.

**What the provider can rely on.** A buyer-signed acceptance fixes the agreement hash. A receipt envelope must come from the buyer, match the agreement, and carry the exact accepted payment terms (`assertEnvelopeMatchesAgreement`). The provider can verify the transfer and memo on Devnet independently.

- *Not guaranteed:* payment for delivered work, refunds, or dispute resolution. Escrow is deferred future work.

## 6. Decisions to accept

S0-10 is complete when both teammates accept every row. Record acceptance with the UTC date, or record the requested change. A later change to any row needs a new acceptance from both.

| ID | Decision | Giorgi | Nini |
| --- | --- | --- | --- |
| TB-1 | Spending limits are backend-enforced; the payment worker, API, database, and operators are trusted parties. | Accepted 2026-12-05 (reported by Nini) | Accepted 2026-12-05 |
| TB-2 | Only the payment worker holds the Devnet payment key; identity, model, and demo-login secrets follow the key table in §1. | Accepted 2026-12-05 (reported by Nini) | Accepted 2026-12-05 |
| TB-3 | The durable signing authorization (S2-09) is the revocation cutoff; revocation after it cannot recall a payment. | Accepted 2026-12-05 (reported by Nini) | Accepted 2026-12-05 |
| TB-4 | Any change to accepted terms requires a new offer, acceptance, and authorization; accepted terms are never edited. | Accepted 2026-12-05 (reported by Nini) | Accepted 2026-12-05 |
| TB-5 | Unknown payments keep their reservation; no automatic rebuild or re-sign; a new attempt needs conclusive non-execution plus fresh authorization; otherwise manual investigation. | Accepted 2026-12-05 (reported by Nini) | Accepted 2026-12-05 |
| TB-6 | Network fees are tracked separately from the test-token budget. | Accepted 2026-12-05 (reported by Nini) | Accepted 2026-12-05 |
| TB-7 | Payment follows structural validation without a human quality gate; quality is not guaranteed; exposure is bounded by the per-job cap. | Accepted 2026-12-05 (reported by Nini) | Accepted 2026-12-05 |
| TB-8 | Providers carry post-delivery non-payment risk; no escrow or disputes in the MVP. | Accepted 2026-12-05 (reported by Nini) | Accepted 2026-12-05 |
| TB-9 | Devnet and an original test token only; the UI and documents must not imply real funds, production custody, or guaranteed quality. | Accepted 2026-12-05 (reported by Nini) | Accepted 2026-12-05 |

## 7. What this does not do

It does not change product scope or code, and it does not approve wallet creation, Devnet transactions, model calls, or deployment. Those operations remain under blocker B-03 and S0-04.

## 8. Technical review record

**Reviewed at UTC:** 2026-12-05T17:08:12Z. **Reviewer:** OpenCode for Giorgi, using current source and the cited architecture/product boundaries. This is technical review, not either teammate's risk acceptance. The review snapshot did not contain the acceptance record; synchronization preserves Nini's SC-07 acceptance in §6. No decision is reopened by these wording corrections.

- **S0-10-R1 (P2), corrected:** configuration validation is implemented, but production startup wiring is not. Section 1 now states the actual process-profile behavior and separates configured Devnet literals from runtime network verification and key isolation.
- **S0-10-R2 (P2), corrected:** Section 2 now separates serialized pre-cutoff policy checks from pre-signing transaction checks. Revocation after the durable authorization cutoff cannot be treated as retroactive cancellation.
- **Accepted risks, not implementation guarantees:** TB-7 explicitly permits payment for structurally valid but poor output; TB-8 leaves providers exposed without escrow. The accepted entries in §6 are preserved; changing either decision would require new teammate acceptance.
- **Rules conflict:** the newly verified main GAIA rules mention callbacks and refunds, while this proposal excludes refunds/disputes. See the [official requirements mapping](sprints.md#s0-02-official-requirements-mapping). An organizer clarification or separately approved scope change is required; this review does not claim compliance or expand the MVP.
- **Verification limits:** static code/document review only. No new application test, model call, wallet setup, transaction, publication, or deployment.
