# AetherX — Presenter Notes

## How to use this deck

- Slides 1–12 are the main pitch. Slides 13–14 support questions and verification.
- The PDF is a 16:9 deck with clickable source and Devnet evidence links.
- The HTML is the editable source. Regenerate with `node submission/render-deck.mjs` using the existing pinned Playwright installation.
- Slide 5 is an illustration of implemented dashboard behavior, not a product screenshot. The dashboard fixture uses synthetic execution.
- Tests and timing numbers are historical recorded evidence, not checks run while preparing the deck.
- Do not claim that the deck resolves organizer eligibility or technical compliance gaps. The PDF does not replace the required video, source repository, form or final review.
- No new live run is required to present the recorded evidence. Any new model call or Devnet transfer needs separate approval.

## Two-minute submission-video narration

Use slides 1, 2, 3, 4, 7, 8, 9 and 12. The narration below is approximately 240 words; rehearse to the organizer's exact time limit.

**Slide 1 — Opening**

AetherX lets your AI agent buy digital work while your rules control the money.

**Slide 2 — Problem**

A Georgian shop owner needs product copy in Georgian and English. AI can write it, but the owner still relays messages, compares quotes, confirms terms and pays separately. Giving an agent unrestricted spending authority is not the answer.

**Slide 3 — Solution**

The owner defines a spending policy. A coordinator asks two provider agents for signed quotes, selects the cheapest eligible offer, freezes the agreement and reserves the budget. Only the selected provider works. Independent checks bind its result to the accepted job.

**Slide 4 — Working demo**

This ceramic-mug job ran with a live model. Provider A quoted 2.5 test tokens; Provider B quoted 3.0. Only A generated the bilingual content. After validation, the payment worker finalized one Devnet transfer.

**Slide 7 — Why Solana**

The payment includes the agreement hash in its memo. We verify the actual transaction: network, token, amount, recipient and finality. The Explorer link is real; the tokens are Devnet test tokens, not real funds.

**Slide 8 — Safety**

Models never control wallets or budgets. Changed terms require fresh acceptance. Unknown payments keep their reservation while the worker reconciles the saved signature; it never blindly signs a replacement.

**Slide 9 — Evidence and limits**

Recorded checks include 1,249 automated tests and 18 synthetic browser checks. The dashboard is local and not connected to the live runtime. Structural validation does not guarantee translation quality.

**Slide 12 — Closing**

We are Giorgi and Nini. Humans define the rules. Agents execute the agreement. Solana proves the payment.

## Longer pitch / judge questions

| Slide | Point to emphasize |
| --- | --- |
| 5 | Explicit human consent, changed-term review and recorded-only replay. Clearly disclose the illustrative view and synthetic dashboard execution. |
| 6 | Two bounded model calls. Deterministic quotes and financial control. Separate payment worker and database roles. |
| 9 | The 2.29-second observation ends at signing authorization, not chain finality. It is one live run, not a benchmark or SLA. |
| 10 | The intended first buyer is a small shop owner. Customer demand, pricing and platform fees remain hypotheses; no traction was invented. |
| 11 | Live dashboard integration and real user review come before broader services. Optional hash-only agent records are locally implemented, not live verified. |
| 13 | Five of 23 original content calls failed. Seven of 16 reviewed realistic Georgian outputs had issues. Semantic checks need improvement. |
| 13 | Budgets are backend-enforced, not on-chain mandates. The operator is trusted. There is no escrow or provider non-payment guarantee. |
| 13 | MCP is read-only. AP2 is a data-model simulation. Model tool calling, callbacks and refunds are not built. Confirm organizer expectations. |
| 14 | The full signature links to the recorded S4-12 transaction. Remote publication of the latest working-tree changes was not checked. |

## Submission checks still owned by the team

- Confirm the exact track, eligibility, deadline and unresolved organizer requirements.
- Rehearse and record the required video, including a clearly labeled failure case.
- Check that repository and video links are accessible to judges.
- Review the deck against any newer implementation or evidence changes before uploading.
- Obtain separate approval for publication, upload, final submission or another live run.
