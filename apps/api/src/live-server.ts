/** SC-38 loopback-only dashboard HTTP host. No payment or record signer. */
import { createServer } from "node:http";
import { readFile, realpath } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { createPostgresSessionStore } from "@aetherx/db";
import type { Pool } from "pg";
import { createDemoSessions } from "./sessions.js";
import { createPostgresDashboardStore } from "./dashboard-store.js";
import { createDashboardRoutes } from "./dashboard-routes.js";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon"
};

export async function startLiveDashboardServer(options: {
  pool: Pool; ownerId: string; credential: string; port: number; assetsDir: string;
}) {
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw new Error("Invalid live dashboard port");
  const root = await realpath(options.assetsDir);
  const origin = `http://127.0.0.1:${options.port}`;
  const store = createPostgresDashboardStore(options.pool, { executionMode: "live", coordinatorAvailable: true });
  const sessions = createDemoSessions({ credential: options.credential, userId: options.ownerId, origin,
    allowLoopbackHttp: true }, createPostgresSessionStore(options.pool));
  const routes = createDashboardRoutes(sessions, store, { origin, pollIntervalMs: 250 });
  const server = createServer({ maxHeaderSize: 16_384, requestTimeout: 10_000, headersTimeout: 5000 }, (request, response) => {
    if (request.headers.host !== `127.0.0.1:${options.port}`) {
      response.writeHead(400).end("Invalid host"); return;
    }
    if (/^\/(?:auth|dashboard|policies|jobs)(?:[/?]|$)/.test(request.url ?? "")) { routes(request, response); return; }
    void (async () => {
      if (request.method !== "GET" && request.method !== "HEAD") { response.writeHead(405).end(); return; }
      const pathname = decodeURIComponent(new URL(request.url ?? "/", origin).pathname);
      const file = await realpath(resolve(root, pathname === "/" ? "index.html" : `.${pathname}`));
      if (!file.startsWith(root + sep) || !TYPES[extname(file)]) { response.writeHead(404).end(); return; }
      const bytes = await readFile(file);
      response.writeHead(200, { "content-type": TYPES[extname(file)]!, "x-content-type-options": "nosniff",
        "cache-control": "no-store", "referrer-policy": "no-referrer" });
      response.end(request.method === "HEAD" ? undefined : bytes);
    })().catch(() => { if (!response.headersSent) response.writeHead(404); response.end(); });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject); server.listen(options.port, "127.0.0.1", resolve);
  });
  return { origin, store, close: () => new Promise<void>((resolve, reject) => {
    server.closeAllConnections(); server.close((error) => error ? reject(error) : resolve());
  }) };
}
