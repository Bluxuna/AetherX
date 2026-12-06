/**
 * S7-01: API process entry (`node apps/api/dist/main.js`).
 *
 * One process, two roles that share the API database role:
 * - the dashboard: demo sessions, policies, goals, approvals, job views and
 *   progress streams (S5 routes), plus the built web assets;
 * - the coordinator: consumes queued goals and runs the S4 workflow against
 *   the configured providers over A2A (loopback, shared network namespace).
 *
 * It validates the `api` configuration profile (no payment key may be
 * present), reads the buyer identity key and the providers' A2A tokens from
 * mounted secrets, and pins provider endpoints and identity keys from the
 * `aetherx.agents` rows written by the setup job. It signs no transaction and
 * holds no payment key: settlement is queued for the payment worker.
 * Logs are one JSON object per line, without credentials or prompts.
 */
import { createPrivateKey } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { hostname } from "node:os";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { loadConfig, loadStackConfig, readSecretFile } from "@aetherx/config";
import { createPostgresSessionStore } from "@aetherx/db";
import { createAzureModelClient } from "@aetherx/llm";
import { createProviderRegistry } from "@aetherx/protocol";
import pg from "pg";
import { createCoordinator } from "./coordinator.js";
import { createDashboardRoutes } from "./dashboard-routes.js";
import { createPostgresDashboardStore } from "./dashboard-store.js";
import { createDemoSessions } from "./sessions.js";

const secretName = (providerId: string) => providerId.replace(/-/g, "_");

function log(entry: Record<string, unknown>): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), process: "api", ...entry }));
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".woff2": "font/woff2"
};
const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
};

/** Serves the built dashboard; unknown paths fall back to index.html (single-page app). */
function staticFiles(root: string) {
  const base = resolve(root);
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { allow: "GET, HEAD", ...SECURITY_HEADERS }).end();
      return;
    }
    let path: string;
    try {
      path = decodeURIComponent(new URL(request.url ?? "/", "http://local").pathname);
    } catch {
      response.writeHead(400, SECURITY_HEADERS).end();
      return;
    }
    let file = normalize(join(base, path));
    if (file !== base && !file.startsWith(base + sep)) {
      response.writeHead(404, SECURITY_HEADERS).end();
      return;
    }
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) file = join(base, "index.html");
    const body = await readFile(file).catch(() => null);
    if (!body) {
      response.writeHead(404, SECURITY_HEADERS).end();
      return;
    }
    const immutable = file.includes(`${sep}assets${sep}`);
    response.writeHead(200, {
      "content-type": TYPES[extname(file)] ?? "application/octet-stream",
      "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-store",
      ...SECURITY_HEADERS
    });
    response.end(request.method === "HEAD" ? undefined : body);
  };
}

async function main(): Promise<void> {
  const config = loadConfig("api", process.env);
  const stack = loadStackConfig(process.env["AETHERX_STACK_FILE"] ?? "infra/stack.json");
  if (stack.payment.mint !== config.SOLANA_TEST_MINT) throw new Error("the stack mint differs from SOLANA_TEST_MINT");
  const origin = process.env["AETHERX_PUBLIC_ORIGIN"] ?? "http://127.0.0.1:8080";
  const listenHost = process.env["AETHERX_LISTEN_HOST"] ?? "127.0.0.1";
  const listenPort = Number(process.env["AETHERX_LISTEN_PORT"] ?? "8080");
  if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) throw new Error("Invalid AETHERX_LISTEN_PORT");
  const coordinatorEnabled = process.env["AETHERX_COORDINATOR"] !== "0";
  const maxJobsPerHour = Number(process.env["AETHERX_MAX_JOBS_PER_HOUR"] ?? "20");

  const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 8 });
  pool.on("error", () => log({ event: "database-connection-error" }));
  await pool.query("SELECT 1");

  const store = createPostgresDashboardStore(pool, { executionMode: "live", coordinatorAvailable: coordinatorEnabled });
  const sessions = createDemoSessions({
    credential: config.DEMO_CREDENTIAL, userId: stack.ownerId, origin,
    allowLoopbackHttp: new URL(origin).protocol === "http:"
  }, createPostgresSessionStore(pool));
  const routes = createDashboardRoutes(sessions, store, { origin });
  const assets = staticFiles(process.env["AETHERX_WEB_ROOT"] ?? "apps/web/site");

  let loop: { stop(): Promise<void>; done: Promise<void> } | null = null;
  if (coordinatorEnabled) {
    const { rows } = await pool.query<{ provider_id: string; endpoint: string; public_key_pem: string; recipient_owner: string; recipient_token_account: string }>(
      `SELECT provider_id, endpoint, public_key_pem, recipient_owner, recipient_token_account
         FROM aetherx.agents WHERE enabled AND mint = $1 ORDER BY provider_id`, [stack.payment.mint]);
    const configured = new Set(stack.providers.map((p) => p.providerId));
    const pinned = rows.filter((row) => configured.has(row.provider_id));
    if (pinned.length === 0) throw new Error("no configured provider is pinned in aetherx.agents; run the setup job");
    const { payer: _payer, sourceTokenAccount: _source, ...network } = stack.payment;
    void _payer; void _source;
    const registry = createProviderRegistry(pinned.map((row) => ({
      providerId: row.provider_id, endpoint: row.endpoint, publicKeyPem: row.public_key_pem,
      protocolVersion: "1", extension: "urn:aetherx:commerce:v1", serviceId: "product-content",
      outputSchemaVersion: "product-content:v1", acceptanceRules: "bounded-bilingual-content:v1",
      payment: { ...network, recipientOwner: row.recipient_owner, recipientTokenAccount: row.recipient_token_account }
    })), { allowLoopbackHttp: true });
    const model = createAzureModelClient(config);
    const coordinator = createCoordinator({
      pool, ownerId: stack.ownerId, buyerId: stack.ownerId, registry, model,
      buyerPrivateKey: createPrivateKey(readSecretFile("buyer_identity")),
      providers: pinned.map((row) => ({ providerId: row.provider_id, token: readSecretFile(`${secretName(row.provider_id)}_token`) })),
      payment: stack.payment, maxClarifications: 0, serviceTimeoutMs: 120_000
    }, { log, maxJobsPerHour, workerId: `coordinator-${hostname()}`.replace(/[^A-Za-z0-9._:-]/g, "-").slice(0, 64) });
    loop = coordinator.start();
    log({ event: "coordinator-started", providers: pinned.map((row) => row.provider_id) });
  }

  const server = createServer({ maxHeaderSize: 16_384, requestTimeout: 30_000, headersTimeout: 10_000 }, (request, response) => {
    const url = request.url ?? "/";
    if (url === "/healthz") {
      pool.query("SELECT 1").then(
        () => response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" }).end("ok"),
        () => response.writeHead(503, { "content-type": "text/plain", "cache-control": "no-store" }).end("database unavailable"));
    } else if (/^\/(?:auth|dashboard|policies|jobs)(?:[/?]|$)/.test(url)) {
      routes(request, response);
    } else {
      assets(request, response).catch(() => { if (!response.headersSent) response.writeHead(500).end(); });
    }
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(listenPort, listenHost, resolveListen);
  });
  log({ event: "started", origin, listen: `${listenHost}:${listenPort}`, coordinator: coordinatorEnabled });

  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      if (stopping) return;
      stopping = true;
      log({ event: "stopping", signal });
      server.closeAllConnections();
      server.close();
      void (loop ? loop.stop() : Promise.resolve()).finally(() => pool.end().finally(() => log({ event: "stopped" })));
    });
  }
}

main().catch((error: unknown) => {
  log({ event: "fatal", error: error instanceof Error ? `${error.name}: ${error.message}` : "unknown error" });
  process.exitCode = 1;
});
