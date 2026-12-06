# AetherX — Demo Video Run Sheet (S7-09)

**Prepared at UTC:** 2026-12-06T08:02:26Z by Nini / Claude Code under [SC-30](sprints.md#scope-changes-and-follow-up-work). The commands were tested on 2026-12-06, offline and with one live run (recorded below).

## Before recording

1. Start the throwaway PostgreSQL ([README](../README.md#run-it)) and run `pnpm build`.
2. Set `AETHERX_DEMO_DATABASE_URL` to its admin URL.
3. Run `pnpm devnet:check` and confirm the source account holds at least 0.5 test tokens.
   - The balance was 2.0 test tokens after the verification run, which is enough for four live takes.
   - Each live take spends 0.5 test tokens and two model calls. Each needs approval; SC-30 approves the takes for this video.
4. Use a large terminal font. The output is plain text in numbered steps.

## Two-minute plan

| Time | Show | Say (English) |
| --- | --- | --- |
| 0:00–0:15 | README top section | “AetherX lets a small business's AI agent buy digital work from other agents — within limits the owner sets — and pay only for validated results, on Solana Devnet.” |
| 0:15–1:05 | `node scripts/live-demo.mjs success --live` | Walk through the steps as they print: the policy, two independent agents, the goal, the model only classifying, signed offers, the cheapest accepted and the budget reserved, only the chosen agent working, the Georgian/English result validated, then the separate payment worker signing once and finalizing. |
| 1:05–1:20 | Click the printed Explorer link | “The memo carries the agreement hash, so the payment is tied to exactly what was accepted.” |
| 1:20–1:40 | `node scripts/live-demo.mjs changed-terms` | “If an agent changes the price or the recipient after agreement, it is refused, and nothing is generated or paid.” |
| 1:40–1:55 | `node scripts/live-demo.mjs over-budget` | “If no offer fits the owner's cap, nothing is accepted or reserved.” |
| 1:55–2:00 | — | “Devnet test tokens only; the model never controls money.” |

**Be honest on screen:**
- `changed-terms` and `over-budget` run offline with fake model answers. Their output header says so.
- The live take uses the real model and real Devnet.
- There is no web dashboard yet.

## Verification run (live)

- **Command:** `node scripts/live-demo.mjs success --live`.
- **Model calls:** 2.
- **Selection:** provider-a at 500000 base units (0.5 test tokens); provider-b generated nothing.
- **Validated result:**
  - `ka`: ხელნაკეთი კერამიკული ჭიქა, 300 მლ, ცისფერი მინანქრით, ჭურჭლის სარეცხ მანქანაში რეცხვადი.
  - `en`: Handmade ceramic mug, 300 ml, blue glaze, dishwasher-safe.
- **Transaction:** [`D8x1vCgb…fT7uYX`](https://explorer.solana.com/tx/D8x1vCgbUeQGGmpgJv3dn8TsN46GBemYbZxTYUwgZLAVHCMP51a2uWXHwsJ6C49W5BQmKYsVfVeZYKkKzfT7uYX?cluster=devnet).
  - Slot 530035837, block time 2026-12-06T07:59:12Z, fee 5000 lamports.
  - Job `PAYMENT_FINALIZED`, reservation `SPENT`.
- **Independent `jsonParsed` check:**
  - success, one signature, the payer is the fee payer;
  - exactly `transferChecked` + memo;
  - source `EHQKoNW7…`, destination `9eL7DPBA…`, mint `stNM8D5n…`, amount 500000, decimals 6;
  - memo `aetherx:v1:9572ddc4b8a9f8f0c5b57900d05fd59d33eb6bc11df055dcde8528e1ebff182b`, equal to the accepted agreement's hash.
- **Recipient balance:** 7.5 → 8.0 test tokens.
