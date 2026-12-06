# AetherX — Hackathon Pitch Deck

**Prepared:** 2026-12-06T10:21:00Z, OpenCode, at the user's request to create a hackathon pitch-deck PDF.
**Scope:** Local submission artifacts only. No product behavior, acceptance gate, numbered-task count or product scope changed.

## Deliverables

- [Pitch-deck PDF](../submission/AetherX-Hackathon-Pitch-Deck.pdf): 14 landscape 16:9 pages, comprising 12 pitch slides and two evidence/limitations appendices.
- [Editable HTML](../submission/aetherx-pitch-deck.html): local, self-contained slide content and vector illustrations, without external resources.
- [Presenter notes](../submission/presenter-notes.md): approximately two-minute video narration, longer-pitch talking points, judge questions and remaining submission checks.
- [Slide contact sheet](../submission/previews/contact-sheet.png) and individual slide previews.
- [Renderer](../submission/render-deck.mjs) and [layout audit](../submission/layout-audit.json).

Regenerate using the repository's existing pinned Playwright installation:

```sh
node submission/render-deck.mjs
```

This command reads the local HTML, runs a layout audit, writes the PDF and previews, and blocks HTTP/HTTPS resource requests. It does not start the product, connect to PostgreSQL, load private environment files, call a model or contact Devnet.

## Narrative and claim boundaries

The deck covers the manual-relay problem, bounded purchasing, the recorded ceramic-mug workflow, an illustrated dashboard, component boundaries, meaningful Solana settlement, failure handling, prior verification evidence, a commercial hypothesis, next milestones and team areas.

- The S4-12 live workflow and transaction are sourced from [AI evidence](ai-evidence.md).
- The 1,249 automated tests and 18 browser checks are prior SC-35 observations from [agent-record evidence](agent-record-evidence.md), not reruns for the deck.
- The 2.29-second measurement ends at signing authorization and excludes settlement/finality; it is a single observed run.
- Slide 5 is an illustration of implemented UI behavior, not a screenshot. Dashboard execution remains synthetic and live runtime integration remains open.
- Optional request/completion records are described as locally implemented, not live verified. Concurrent SC-36 runtime work is not presented as accepted or live.
- Commercial fees, user demand and broader adoption remain hypotheses. No revenue, customer traction, market-size estimate or competitor finding is invented.
- Structural validation, Georgian quality issues, trusted operator custody, missing escrow, standards limitations and organizer compliance gaps are disclosed.
- Team areas follow the accountable allocation in `sprints.md`, not invented biographies or exclusive authorship claims.
- Repository and prior evidence links are embedded, but current remote publication/accessibility was not checked.

## Verification actually performed

- `node submission/render-deck.mjs`: passed, 14 slides, zero audited overflow/boundary/footer problems, zero external resource requests.
- Visually inspected the complete contact sheet, detailed cover/demo/dashboard/commercial slides, and the cover rasterized from the actual PDF.
- `pdfinfo`: 14 pages, 960 × 540 points, tagged PDF, no encryption, no embedded JavaScript, approximately 250 KB.
- `pdffonts`: all seven font subsets embedded, with Unicode mappings, including Georgian text support.
- Inspected PDF link annotations: seven links, including the exact S4-12 Devnet transaction and source/evidence pages.
- `pdftotext`: text extraction succeeded.
- `git diff --check`: passed.

No application test suite was rerun. No dependencies were installed or changed. Existing application work and tracking claims were preserved.

## Handoff

The user can review and upload the PDF as an optional presentation artifact. This does not complete S7-07, S7-09, S7-11, S7-12 or any gate. Final eligibility, organizer requirements, accessible source/video links, team review and submission remain separate.

No new model call, RPC operation, wallet provisioning, transaction, commit, push, publication, deployment or submission occurred. Upload to Atlassian Artifacts is optional and requires the user's choice.
