# Infrastructure boundary

Nini's area: Compose packaging, private networking, PostgreSQL roles, health
checks, and payment-worker key mounts. The full stack (API, service agents, web,
built images, startup order) is S7-01. Do not mount payment keys into API,
provider, or web processes.

## Payment-worker isolation slice (S3-03, S2-01)

`compose.yaml` holds PostgreSQL, the egress proxy, and the payment worker
(profile `payment-worker`). All images are pinned by digest and no service
publishes a port.

| Network | Internal | Members |
| --- | --- | --- |
| `data` | yes | PostgreSQL, payment worker (later the API) |
| `worker-egress` | yes | payment worker, egress proxy |
| `outbound` | no | egress proxy only |

The worker has no route out. Its `fetch` goes through
`HTTPS_PROXY=http://egress-proxy:3128` (`NODE_USE_ENV_PROXY=1`).
`egress-proxy/proxy.ts` opens CONNECT tunnels only to the exact `host:port`
entries in `EGRESS_ALLOW` (default `api.devnet.solana.com:443`) and refuses
everything else.

Variables (paths to private files outside the repository):

| Variable | Contents |
| --- | --- |
| `AETHERX_POSTGRES_ADMIN_PASSWORD_FILE` | PostgreSQL administrator password |
| `AETHERX_PAYMENT_KEY_FILE` | solana-keygen JSON Devnet test key, mode `0400` or `0600`, readable by the container's `node` user (uid 1000 on Linux); mounted only into the worker at `/run/secrets/payment_key` |
| `AETHERX_PAYMENT_WORKER_ENV_FILE` | the worker's private `.env.payment-worker` (see `.env.example`); `DATABASE_URL` uses host `postgres` and a LOGIN member of `aetherx_payment_worker` |
| `AETHERX_WORKER_EGRESS_ALLOW` | optional; must match the host of `SOLANA_RPC_URL` |

Check: `pnpm infra:check` (`node infra/check-isolation.ts`). It runs under a
separate Compose project with throwaway placeholder files, verifies the
resolved configuration and the live networks from inside the worker container,
and removes everything afterwards. It never contacts Devnet.

The worker service is built from `payment-worker.Dockerfile` (S7-01; the
context is limited by `payment-worker.Dockerfile.dockerignore`) and runs
`apps/payment-worker/dist/main.js`, the `settle_payment` loop. Evidence:
[settlement evidence](../knowledgebase/settlement-evidence.md#restricted-network-access-infracomposeyaml)
and [S7-01](../knowledgebase/settlement-evidence.md#s7-01--payment-worker-process-and-image).

Build and start (Devnet test key and private env file only):
`docker compose -f infra/compose.yaml --profile payment-worker up -d --build`.
The database must already be migrated with a LOGIN member of
`aetherx_payment_worker` and at least one enabled `aetherx.agents` row for the mint.
