# AetherX — MCP Server and AP2 Mandate Evidence (SC-31)

**Recorded at UTC:** 2026-12-06T08:17:59Z by Nini / Claude Code under [SC-31](sprints.md#scope-changes-and-follow-up-work).

This covers two hackathon requirements that the [requirements mapping](sprints.md#s0-02-official-requirements-mapping) listed as gaps: the Model Context Protocol (MCP) and a commerce/payment standard (AP2, UCP, or ACP simulation). Both are read-only or simulation layers on top of the tested product path. Neither moves money, holds a key, or changes the financial rules.

## Read-only MCP server

- **Code:** `apps/mcp-server` (`@aetherx/mcp-server`). It uses `@modelcontextprotocol/sdk` 1.32.2, pinned exactly in the lockfile; SC-31 approved the new dependency.
- **Transport:** stdio only. It opens no network port.
  - Start it with `pnpm build`, then `AETHERX_MCP_DATABASE_URL=<URL> node apps/mcp-server/dist/main.js`.
  - Use the URL of a role that can read the tables, such as the API role.
- **Tools:** all are annotated `readOnlyHint: true` and `destructiveHint: false`.

| Tool | Returns |
| --- | --- |
| `list_jobs` | Recent jobs and their state (1–50, default 10) |
| `get_job` | State, selected provider, agreement hash, amount, budget reservation, result validation, payment intent |
| `get_receipts` | Verified Devnet receipts with Explorer links, and whether each matches the accepted agreement hash, amount, mint, and recipient |
| `get_budget` | A policy's per-job cap, total, reserved, spent, and available amounts, fee allowance, validity, revocation |
| `get_ap2_mandates` | The job's policy as an AP2 IntentMandate and its agreement as AP2 CartContents (below) |

- **Why it cannot change anything:**
  - No tool creates jobs, accepts offers, authorizes, signs, releases, or revokes.
  - Every query runs inside `BEGIN TRANSACTION READ ONLY`, on a connection whose default is also read-only. PostgreSQL itself refuses writes.
  - Inputs are bounded identifiers. Amounts stay base-unit strings, and the arithmetic uses `bigint`.
- **Tests:** `apps/mcp-server/tests/mcp-server.test.ts`.
  - **Offline**, through a real MCP client over the SDK's in-memory transport:
    - only the five tools exist, each annotated read-only;
    - unknown and malformed IDs are refused;
    - the list size is bounded.
  - **With PostgreSQL** (`AETHERX_TEST_DATABASE_URL`):
    - reads a seeded validated job through the API role (job, budget, receipts, AP2 view);
    - an `UPDATE` inside the read-only transaction is rejected by PostgreSQL, and the row is unchanged.
- **Stdio smoke check (2026-12-06):** the built entry point, launched by the SDK's stdio client, listed the five tools. A lookup against a database without the schema returned a tool error, not a crash.
- **Limits:**
  - It is an operator-local tool and has no per-user authentication.
  - Give it only to the database owner's own assistant.
  - Do not expose it over a network.

## AP2-shaped mandates (simulation)

- **Code:** `packages/protocol/src/ap2.ts`, exported from `@aetherx/protocol`.
- **Source of the format:** field names follow Google's AP2 Python models (Apache-2.0), read on 2026-12-06:
  - `code/sdk/python/ap2/models/mandate.py`;
  - `payment_request.py` in `google-agentic-commerce/AP2`;
  - the data keys `ap2.mandates.IntentMandate`, `ap2.mandates.CartMandate`, and `ap2.mandates.PaymentMandate`.
- **What it is:** AetherX does not speak AP2 on the wire. These are AP2-shaped views of AetherX's own records.

| AP2 object | Built from | Signed by |
| --- | --- | --- |
| `IntentMandate` | The owner's stored policy: allowed providers as `merchants`, services as `skus`, `intent_expiry` = policy expiry. `user_cart_confirmation_required: false` because the policy pre-authorizes purchases within its limits; `requires_refundability: false` (no refunds in the MVP) | — |
| `CartMandate` | The accepted agreement. `payment_request` carries the exact base units, mint, recipient, and the memo `aetherx:v1:<agreement hash>` in a `urn:aetherx:solana-devnet-spl-transfer:v1` method | Provider identity key: `merchant_authorization` is an EdDSA JWT over the canonical cart hash and the agreement hash |
| `PaymentMandate` | The finalized Devnet payment: signature, slot, Explorer link | Buyer key: `user_authorization` is an EdDSA JWT over the cart hash and the payment contents hash |

- **Money:** AP2's amount `value` is a float.
  - The conversion is exact or refused: the float must convert back to the same base units.
  - Amounts beyond a float's exact range, extra decimals, and non-canonical strings are refused.
  - The currency is ISO 4217 `XTS` ("reserved for testing"), because these are Devnet test tokens.
- **`checkCartMandate`** verifies:
  - the provider's signature;
  - that the cart is unchanged;
  - that it binds this agreement and merchant;
  - the expiry, amount, currency, mint, recipient, and memo.
- **Tests:** `packages/protocol/tests/ap2.test.ts` (8 cases).
  - **Exact conversion and refusals:** `ap2Amount` and `baseUnitsOf`.
  - **JWT verification:**
    - wrong key, forged payload, `alg: none`, and malformed tokens are refused.
  - **Cart and payment mandates:**
    - the mandates bind the agreement hash;
    - a changed price or recipient is refused (`cart-changed`);
    - a cart for another agreement is refused;
    - re-signed carts whose contents disagree with the agreement are refused for each field;
    - the payment mandate is authorized only by the buyer's key.
- **Where it shows:** the MCP tool `get_ap2_mandates` returns the IntentMandate and the CartContents for any job. `merchant_authorization` is null there, because only the provider can sign and the MCP server holds no key.
- **Limits:**
  - This is a simulation of the AP2 data model, not certified interoperability.
  - There is no AP2 transport, no credentials provider, and no human-present cart confirmation.
  - The product's binding remains the AetherX agreement hash and the base-unit amount.
