# AetherX — Personal Agents, Agreements, and Payments

> AetherX lets personal AI agents negotiate and complete paid services with other agents, under user-defined permissions, with verifiable settlement on Solana.

## Document Status

This is the approved product concept and proposed hackathon MVP, not documentation of an implemented system. Capabilities, security controls, and demo flows below must be built and tested before being presented as working features.

The concept targets the Superteam Georgia Solana Track at the GAIA National AI Hackathon 2026. Alignment is based on the requirements supplied by the team. The main GAIA challenge requirements, team capacity, and remaining build time still need confirmation.

## 1. Problem and Vision

People increasingly use personal AI agents to prepare requests, evaluate options, and produce work. However, coordinating with another person's or business's agent often still requires a human intermediary: copying messages, switching platforms, clarifying terms, and making a separate payment.

AetherX removes that manual relay without removing human authority.

The user defines the goal and permissions. Their agent communicates directly with other agents, negotiates a structured agreement, requests a service, and initiates an authorized payment.

The long-term vision assumes widespread personal-agent adoption. That adoption is a hypothesis, not a demonstrated market fact. The initial product should solve one concrete coordination problem rather than depend on universal adoption.

**Core principle:** Humans define the rules; agents execute agreements within those rules.

## 2. Initial User and Use Case

The initial target user is a small-business owner who delegates bounded digital-service purchases to a personal agent.

The hackathon demonstration uses product-content preparation:

> “Prepare this product description in Georgian and English. You may spend up to 5 test tokens on the required service.”

The personal agent requests offers from two independently running service agents. Offers specify price, scope, deadline, and output format. The personal agent selects an eligible offer, accepts it, receives the result, and initiates settlement after the agreed checks pass.

Use a non-sensitive sample product brief and a strictly defined output schema. Do not imply that schema validation guarantees translation accuracy or commercial quality.

This scenario demonstrates the protocol. It does not prove market demand for a translation marketplace.

## 3. Product Definition

AetherX is a proposed agent-to-agent agreement protocol with an execution layer and user interface. It is not a new messenger, a general-purpose marketplace, or a wallet connection feature.

Its useful distinction is the transition from conversational requests to explicit, permission-bound agreements and verifiable payment.

### Proposed protocol lifecycle

| Stage | Meaning |
| --- | --- |
| `REQUEST` | Describe the job, constraints, and required output. |
| `OFFER` | Propose price, deadline, service scope, and terms. |
| `ACCEPT` | Accept one exact version of an offer. |
| `DELIVER` | Submit a result associated with the accepted job. |
| `VERIFY` | Record the outcome of predefined acceptance checks. |
| `SETTLE` | Submit and verify the authorized payment. |
| `REJECT` / `EXPIRE` | Reject an offer or close an expired request. |

These are proposed application-level messages and states, not existing Solana instructions. The implementation must also distinguish cancellation, payment pending, payment failure, and an unknown payment outcome.

Every message must reference a `job_id` and an agreement version. Accepted financial terms must include the exact network, token or mint, amount, destination, and expiry. Amounts must use exact base units, not floating-point arithmetic.

Natural-language input helps agents interpret the task. Structured fields determine financial obligations.

## 4. Core MVP Flow

1. The user submits a goal and a spending policy.
2. The personal agent queries two preconfigured service agents.
3. Service agents return structured offers.
4. The personal agent chooses an offer that satisfies the user's constraints.
5. The authorization layer checks the offer and records the accepted agreement.
6. The selected service agent completes the task and returns a structured result.
7. A separate verifier checks the required fields and predefined acceptance conditions.
8. A deterministic payment gateway rechecks permissions and agreement terms.
9. The gateway submits a transaction using test funds on Solana Devnet.
10. The system verifies the transaction and displays a receipt linked to the job.

If no offer is eligible, validation fails, or permission is insufficient, the agent must stop or request explicit human approval. It must not invent consent or silently change the job terms.

## 5. AI Responsibilities

AI is used to interpret the user's request, prepare service requests, compare eligible offers, and perform the digital task.

The model does not hold a private key, authorize its own spending, or decide whether a blockchain transaction succeeded.

Separate deterministic components enforce permissions, validate structured messages, check payment details, and reconcile transaction outcomes.

Remote-agent content is untrusted input. It must not override the personal agent's system instructions, user policy, or payment rules.

## 6. Why Solana Is Meaningful

Solana provides the settlement component of the workflow:

- The agent-initiated service payment executes on Devnet.
- Both parties can independently inspect the payment.
- Verification checks the expected recipient, token or mint, amount, and transaction outcome.
- The interface associates the verified payment with its accepted job and provides an Explorer link.

Full prompts, product briefs, negotiations, and results remain off-chain. Solana is not used to store every conversation message.

### Approved extension: request and completion records (SC-35)

After selecting a provider and accepting an agreement, the coordinator may publish a hash-only Devnet request record before dispatch. After finishing its durable task, the provider may publish a separate completion record containing the result hash and the original request signature. Dedicated agent record identities sign memo-only transactions through an isolated narrow signer; the payment key is never reused.

The dashboard associates both records with the task, identifies their signers, and displays exact statuses, Devnet Explorer links and locally generated QR codes for real signatures. Synthetic records are explicitly labeled and have no real transaction links or QR codes. Each task has an authenticated deep link.

A record proves a binding to bytes, not delivery, semantic quality or payment. Full task and result data still travel through A2A off-chain. Independent result validation and service settlement remain separate. The optional record path waits for a finalized request before work and a finalized, matching completion plus an accepted result before payment authorization. Local implementation is not live verification; record-key provisioning and every Devnet run require separate approval.

Under SC-36, an explicit-start local runtime now automatically processes this path: A's verified finalized request triggers B's already-accepted task, and B's dedicated record worker automatically returns a linked completion transaction after work. Unknown or unauthorized requests do not trigger B. The runnable offline fixture uses synthetic model/RPC responses; live provisioning and execution are not verified. This is not arbitrary public transaction ingestion.

Under SC-37, ordinary tasks submitted in the local dashboard now use this automatic workflow in the same running preview database. The UI shows the request, waiting state, provider's synthetic answer and linked completion signature, followed by separate simulated settlement. The immutable user brief is retained; both records remain accessible across browser reloads. Production/live integration and gate acceptance remain unverified.

SC-38 implements a separate loopback live-payment dashboard launcher with a persistent dedicated database, authenticated user controls, independent provider processes and the isolated payment worker. Offline tests cover its execution and receipt contracts; no new live browser run is claimed. This first runtime leaves optional request/completion chain records disabled. Live startup, conversion of the existing payer key and every Devnet operation require separate approval; no automatic live spending policy is created.

For the MVP, the job-to-transaction association may remain in the application database. An on-chain agreement reference or hash can be added only if implemented and useful; it must not be claimed as an existing feature.

The application must demonstrate more than wallet connection or a standalone payment button: the payment must result from the agent's accepted, permission-checked service agreement.

Use test funds exclusively. Real funds and mainnet transactions are outside the permitted scope. A Devnet test token does not represent real economic value or a production stablecoin deployment.

## 7. Delegation and Human Control

The proposed policy includes:

- A total delegated budget.
- A maximum amount per job.
- Allowed service categories.
- Allowed recipient addresses and tokens.
- A validity window.
- Conditions requiring additional human approval.
- A way to revoke permission for future payments.

An agent's identity and its authority are separate. A signed message can establish control of a key, but does not by itself prove permission to spend on behalf of a person.

For a hackathon MVP, these restrictions may be enforced by the backend payment gateway. Such restrictions are not on-chain guarantees and depend on the gateway and signer remaining trustworthy.

## 8. Agreement Lock and Reliability

### Agreement Lock

Acceptance fixes one exact agreement version. The payment gateway must match the payment against that version immediately before signing.

If the service agent changes the price, recipient, token, or other material terms, the existing authorization cannot cover the change. A new agreement and permission check are required.

If agreement hashes are used, serialization must be deterministic. A result hash proves correspondence to particular bytes, not truth, quality, or successful delivery.

### Required failure controls

- Keep signing keys isolated from LLM prompts and tools that expose secrets.
- Validate incoming messages and permitted state transitions.
- Prevent duplicate settlement for the same `job_id`, including concurrent attempts.
- Reserve or otherwise account for concurrent spending before payment.
- Reject expired, revoked, or mismatched authorizations before signing.
- Persist payment attempts and signatures for reconciliation.
- On RPC timeout, check the existing transaction before considering a retry.
- Distinguish pending and unknown outcomes from confirmed success.
- Authenticate agent endpoints and reject forged or replayed messages.

Revocation cannot undo a payment already submitted or settled. The UI must make that boundary clear.

## 9. MVP Architecture

| Component | Responsibility |
| --- | --- |
| User interface | Goal entry, permission settings, approvals, timeline, and receipts. |
| Personal agent | Request preparation, offer comparison, and workflow coordination. |
| Service agents | Independent endpoints that offer and perform bounded services. |
| Protocol layer | Message validation, agreement versions, identity checks, and lifecycle rules. |
| Result verifier | Predefined structural and acceptance checks. |
| Policy and payment gateway | Deterministic authorization, isolated signing, and submission. |
| Persistence and reconciler | Job records, budget accounting, duplicate prevention, and transaction status. |
| Solana Devnet | Test-fund payment execution and independent verification. |

Run the personal agent and service agents as separate processes or services. Two simulated characters inside one model conversation do not demonstrate independent agent interoperability.

The MVP may use preconfigured endpoints and test identities. Open discovery and compatibility with arbitrary third-party agents are not required or proven.

## 10. Demo Plan

### Scene A: Successful autonomous coordination

The user submits one goal. Two service agents offer terms. The personal agent chooses one, receives a result, and settles an authorized Devnet payment without manual message forwarding.

Show the accepted agreement, policy checks, result, transaction signature, and Explorer link.

### Scene B: Changed payment terms

After acceptance, a service agent requests a higher amount or a different recipient.

The gateway blocks payment because the request does not match the accepted agreement. The UI explains the reason and offers an explicit approval path where appropriate.

### Scene C: Uncertain network outcome

Simulate a delayed or missing RPC response. Label the injected failure clearly.

The system reconciles the existing payment rather than blindly paying again. Do not present simulated blockchain execution as a real Devnet transaction.

## 11. Scope Boundaries and Limitations

Do not include a universal marketplace, social feed, reputation system, custom escrow contract, automated dispute resolution, or numerous integrations in the first version.

Payment after delivery leaves the service provider exposed to non-payment. The MVP therefore demonstrates a controlled workflow between configured participants, not trustless fair exchange between strangers.

Escrow could address part of that risk later, but introduces contract, release-condition, refund, and dispute complexity.

Result validation is deliberately narrow. Schema compliance does not prove semantic correctness. High-stakes or subjective work may require human review.

The proposed protocol is not yet a standard. Broad interoperability, production security, commercial demand, and performance remain unverified.

## 12. Hackathon Alignment

| Judging criterion | Proposed evidence |
| --- | --- |
| Solana Integration — 30% | An agent agreement causes a real, verified Devnet payment. |
| Technical Execution — 25% | Independent services complete one bounded end-to-end workflow. |
| Innovation & Commercial Potential — 20% | Permission-bound agreements replace manual agent-to-agent relay. |
| Security & Reliability — 15% | Changed terms, duplicate settlement, and uncertain outcomes are handled visibly. |
| Product Experience & Presentation — 10% | One user request produces an understandable agreement, result, and receipt. |

This is a reasoned fit assessment, not a prediction of judges' scores or a guarantee of winning.

## 13. Acceptance Checks and Submission Evidence

Before calling the MVP functional, demonstrate:

- Two independent agents reach a structured agreement without a human copying messages.
- A permitted service completes and produces the defined output.
- At least one real Devnet transaction verifies against the expected payment terms.
- A changed amount or recipient is blocked.
- Concurrent or repeated settlement requests do not create duplicate payments.
- A timeout does not trigger blind repayment.
- Sensitive inputs and signing keys are not exposed in public records or model context.

The submission should include an English project overview, public source repository, README, architecture overview, run instructions, demo video, Devnet signature or Explorer link, and team contributions.

Before expanding scope, validate the core assumption with a realistic user workflow: can the agents complete the structured agreement without manual correction, and does it remove a coordination step the user currently performs?

## Final Positioning

**AetherX is the agreement and settlement layer for personal agents: no manual message relay, no unrestricted financial authority, and verifiable payments on Solana.**

The strongest hackathon submission is a small, complete, honest demonstration of that claim—not a broad platform promise.
