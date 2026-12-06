# AetherX — Full-Stack Packaging, Setup, and Public HTTPS Evidence (S7-01, S7-02, S7-10)

**Recorded at UTC:** 2026-12-06T12:20:02Z by Nini / Claude Code under [SC-40](sprints.md#scope-changes-and-follow-up-work).

Devnet and test tokens only. No mainnet, no real funds. The run below made two model calls and one 0.5-test-token Devnet transfer, as the user authorized for this task batch.

## S7-01 — Compose packaging

**Files**
- **Process entries** (each validates its configuration profile and logs one JSON line per event, with no keys, credentials, or prompts):
  - `apps/api/src/main.ts`: dashboard routes, built web assets, and the coordinator. It sends the security headers CSP, `X-Frame-Options: DENY`, `nosniff`, and `no-referrer`. `/healthz` checks the database.
  - `apps/api/src/coordinator.ts`: consumes the durable `coordinate_job` work that the dashboard enqueues and runs `runQueuedContentJob`.
    - A payable outcome has exactly one `settle_payment`, queued with the signing authorization (after the `LAST_CHANGES` merge, by `authorizeSigningAndQueue` in the workflow).
    - An approved changed-term replacement runs `runApprovedContentJob` (added on `LAST_CHANGES`), which checks the exact durable human approval.
    - A clarification, unsupported goal, error, or no-offer before acceptance ends as `REJECTED` with a public reason. It is never retried and never makes a second model call.
    - A `WORKING` job is resumed at most three times; its reservation stays held meanwhile.
    - At most 20 goals start per rolling hour (`AETHERX_MAX_JOBS_PER_HOUR`); further goals stay queued.
  - `apps/service-agent/src/main.ts`: one tariff provider per container. It uses a stable identity key, a durable task store through the provider role, and a loopback health endpoint on port + 100.
  - `apps/api/src/setup-main.ts` with `packages/db/src/setup.ts`: the one-shot setup job.
    - It applies the migrations and creates or updates `aetherx_api_login`, `aetherx_worker_login`, and `aetherx_provider_login`.
    - It records the demo user and upserts the provider pins.
    - It is idempotent, and it never touches jobs, reservations, or payment attempts.
- **Configuration:**
  - `packages/config/src/stack.ts`: parser for the public stack file and a reader for private secret files. The reader refuses group- or world-readable files, and its errors name the file only.
  - `infra/stack.json`: public facts. The demo owner, the Devnet payment pins (mint, payer, and source account from `bootstrap.json`), and the provider tariffs, ports, and recipient.
- **Secrets:** `infra/init-stack.mjs` writes them outside the repository (default `~/.aetherx-stack`, directory 0700, files 0600):
  - random database passwords and the demo credential;
  - Ed25519 identity keys for the buyer and both providers, and the A2A tokens;
  - one env file per process. Only the five model settings are copied from the given model env file.
  - The payer key file for the worker.
- **Image:** `infra/app.Dockerfile` with an allowlist `.dockerignore`. The base image is pinned by digest, as in `infra/payment-worker.Dockerfile`. It contains the API, service agent, and web build; it holds no secrets and no payment-worker code.
- **Compose:** `infra/compose.yaml` adds `setup`, `api`, `provider-a`, and `provider-b` (profile `app`) and `tunnel` (profile `public`).
  - Every application container has a read-only root, no capabilities, and `no-new-privileges`.
  - The providers share the api's network namespace (`network_mode: service:api`), so their A2A ports are loopback-only, as `local-a2a.ts` requires.
  - Startup order: `postgres` healthy → `setup` completed → `api` healthy → providers healthy. The payment worker also waits for `setup` when it is present.
- **Isolation check:** `infra/check-isolation.ts` now also checks the new services:
  - only `api` publishes a port, and only on `127.0.0.1`;
  - each provider receives only its own identity key and token;
  - `setup` receives passwords and public keys only;
  - no application service receives the payment key;
  - the payment worker does not join the api's network.

**Verification**
- `pnpm infra:check`: passed, all static and live checks (2026-12-06T12:17Z).
- `apps/api/tests/coordinator.test.ts`: 3 tests on actual PostgreSQL with two loopback A2A providers and a fake model.
  - A queued goal reaches the signing authorization with one model call and one generation; `coordinate_job` is DONE and exactly one `settle_payment` is queued. A second sweep makes no further call.
  - A clarification ends as `REJECTED` with no reservation and no second call.
  - The hourly limit keeps the next goal queued.
- Full `pnpm check` with the database: see the [S7 change log row](sprints.md#change-log).

## S7-01 — Full-stack run

Commands (as in the [README](../README.md#run-the-full-stack-docker-compose)), host port 8088 because 8080 was taken on this machine:

```sh
node infra/init-stack.mjs --model-env .env --devnet-env spikes/devnet/.env --port 8088
docker compose --env-file ~/.aetherx-stack/compose.env -f infra/compose.yaml --profile app --profile payment-worker up -d --build --wait
```

- **Startup (12:10:59Z):**
  - `setup` applied migrations 1–18 and created the three LOGIN users and both provider pins.
  - `api`, `provider-a`, and `provider-b` were healthy on the first start.
  - The payment worker started with payer `DXgfjELR…`, mint `stNM8D5n…`, and 2 approved recipients.
  - On a later restart, `setup` reported all 18 migrations as already applied, and the data persisted in the volume.
- **One goal through the dashboard API**, the same calls the browser makes:
  - The run went: login → spending limit (cap 600000, total 1000000) → goal → polling.
  - Requests without a session got 401.
  - Metadata showed `executionMode: live`, `coordinatorAvailable: true`, and providers a and b.
- **Timeline (UTC):**
  - 12:11:41.9 job picked;
  - 12:11:46.1 payable, settlement queued;
  - 12:11:51.98 the payment worker reported `paid`;
  - the dashboard showed `PAYMENT_FINALIZED` by 12:11:54.
- **Outcome:**
  - provider-a was selected at 500000 base units (0.5 test tokens).
  - The result was validated: ka “ხელნაკეთი კერამიკული ჭიქა, 300 მლ, ლურჯი მინანქრით, ჭურჭლის სარეცხ მანქანაში გამოსაყენებლად.”, en “Handmade ceramic mug, 300 ml, blue glaze, dishwasher-safe.”
- **Transaction:** [`2WfqszxufNc1Z3vbYJjpM3BF4iLURrAd51qXFnhsujmZCZueqtPTb98bRmA1rRRdNpSW8ZR9F57osctQHZDFEpcV`](https://explorer.solana.com/tx/2WfqszxufNc1Z3vbYJjpM3BF4iLURrAd51qXFnhsujmZCZueqtPTb98bRmA1rRRdNpSW8ZR9F57osctQHZDFEpcV?cluster=devnet), slot 530098884, receipt commitment `finalized`.
- **Independent check:** `getTransaction` (finalized, jsonParsed) on the public Devnet RPC shows:
  - `err: null`;
  - one `transferChecked` of 500000 (6 decimals) of mint `stNM8D5n…` from source `EHQKoNW7…` to recipient `9eL7DPBA…`, signed by payer authority `DXgfjELR…`;
  - memo `aetherx:v1:f40322faadadbd8c372887a7496fbcf3e39c19e180f5123904879177f18d3be5`, equal to the stored agreement hash.
  - The source token account now holds 500000 base units, enough for one more job.
- **Model calls:** 2 (classification + provider-a content). Provider-b generated nothing.

## S7-02 — Setup instructions

The [README full-stack section](../README.md#run-the-full-stack-docker-compose) documents:
- prerequisites and the env placeholders (`.env.example` variables);
- the test assets: `infra/devnet/bootstrap.json`, `infra/stack.json`, and the funding minimums;
- migrations (the `setup` job), start/stop, logs, the expected states and output;
- tests: `pnpm check`, `pnpm infra:check`, the coordinator test, and `pnpm preflight`.

Every command shown was run in this session. The exception is the preflight command line, whose checks were run separately; see [demo preflight](demo-preflight.md).

## S7-10 — Public source and HTTPS

- **Source:** https://github.com/Bluxuna/AetherX is public. The unauthenticated GitHub API returned HTTP 200 for the repository at 2026-12-06T12:02Z. The work in this record becomes visible there only after it is committed and pushed.
- **Pre-publication checks:** the secret scan of history and tree is clean ([security audit](security-audit.md)). The `.dockerignore` allowlists keep env files and keys out of images, and secrets live outside the repository.
- **HTTPS hosting:**
  - The `tunnel` service (`cloudflare/cloudflared:2026.12.0`, pinned by digest, profile `public`) forwards a Cloudflare quick-tunnel URL to the api. It needs no account, no secret, and no published port.
  - Started at 2026-12-06T12:18Z: `https://turns-refurbished-whom-voltage.trycloudflare.com`, with the api origin set to it.
- **HTTPS checks (12:19Z):**
  - `/` returned 200 with CSP and `X-Frame-Options: DENY`; `/healthz` returned 200; `/auth/session` returned 401 without a session.
  - Login from a foreign Origin got 403, and a wrong credential got 401.
  - A correct login set `__Host-aetherx-session` with `Secure; HttpOnly; SameSite=Strict; Path=/`.
  - The dashboard metadata showed live mode with the coordinator connected.
  - No job was run through the public URL.
- **Limits:**
  - A quick tunnel serves only while this machine runs the stack, and its URL changes when the tunnel restarts. The origin must then be set again (README).
  - Anyone with the demo credential can spend the remaining Devnet test tokens and model calls. The hourly goal limit and each user's own spending policy bound this.
  - Only Devnet and test tokens are reachable.
- **Separate Vercel project:** `aetheri`, at https://aetheri.vercel.app, existed before this work.
  - It serves only the static dashboard build. Its API paths (`/auth/session`, `/dashboard`) return the HTML page, so sign-in cannot work there.
  - It is not the demo URL.
