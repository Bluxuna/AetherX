/**
 * Opt-in S5 fixture server. Loopback only, fresh throwaway PostgreSQL, synthetic
 * providers/model/chain. Never load private env files or expose this publicly.
 */
import { createServer } from "node:http";
import { resolve } from "node:path";
import { createServer as createViteServer } from "vite";
import { createPostgresSessionStore, getJob } from "@aetherx/db";
import { createDashboardRoutes } from "../../api/src/dashboard-routes.js";
import { createDemoSessions } from "../../api/src/sessions.js";
import { createDashboardFixture, fixtureCredential, fixtureOwner } from "../../api/tests/dashboard-fixture.js";
import type { GoalInput } from "@aetherx/protocol/dashboard";

if (process.env["AETHERX_S5_FIXTURE"] !== "1" || !process.env["AETHERX_TEST_DATABASE_URL"]) {
  throw new Error("Set AETHERX_S5_FIXTURE=1 and AETHERX_TEST_DATABASE_URL to a throwaway local PostgreSQL administrator URL");
}
// Reject entire model/payment configuration families without reading values or
// giving the web boundary knowledge of any payment-key path.
if (Object.keys(process.env).some((key) => /^(OPENAI_|PAYMENT_|SOLANA_)|DEVNET_SETTLEMENT/.test(key))) {
  throw new Error("The S5 fixture server must not receive model or payment configuration");
}
// Browser tests use a separate loopback port without stopping a user's preview.
const configuredPort = process.env["AETHERX_S5_TEST_PORT"] ?? "4105";
if (!/^[1-9][0-9]{0,4}$/.test(configuredPort) || Number(configuredPort) > 65535) throw new Error("Invalid fixture port");
const port = Number(configuredPort);
const origin = `http://127.0.0.1:${port}`;
const fixture = await createDashboardFixture();
const sessions = createDemoSessions({
  credential: fixtureCredential, origin, userId: fixtureOwner, allowLoopbackHttp: true
}, createPostgresSessionStore(fixture.pool));

async function advance(goal: GoalInput): Promise<void> {
  const existing = await getJob(fixture.pool, fixtureOwner, goal.jobId);
  if (existing?.state !== "REQUESTED" || goal.brief.includes("queue-only")) return;
  if (goal.brief.includes("changed-price") && !existing.request["approval"]) await fixture.propose(goal);
  else if (goal.brief.includes("changed-recipient") && !existing.request["approval"]) await fixture.propose(goal, true);
  else if (goal.brief.includes("unknown-payment")) await fixture.finish(goal, "unknown");
  else if (goal.brief.includes("expired-payment")) {
    await fixture.finish(goal, "unknown");
    await fixture.db.owner.query(`UPDATE aetherx.payment_attempts a
      SET state = 'EXPIRED', reconciliation = '{"outcome":"conclusive-expiry","fixture":true}'
      FROM aetherx.payment_intents i WHERE i.id = a.intent_id AND i.job_id = $1`, [goal.jobId]);
  }
  else if (goal.brief.includes("confirmed-payment")) await fixture.finish(goal, "confirmed");
  else if (goal.brief.includes("failed-payment")) await fixture.finish(goal, "failed");
  else await fixture.finish(goal);
}
const store = {
  ...fixture.store,
  async create(ownerId: string, goal: GoalInput) {
    await fixture.store.create(ownerId, goal);
    await advance(goal);
  },
  async approve(...args: Parameters<typeof fixture.store.approve>) {
    const jobId = await fixture.store.approve(...args);
    const job = (await getJob(fixture.pool, fixtureOwner, jobId))!;
    await advance({ jobId, policyId: job.policyId, productId: String(job.request["productId"]), brief: String(job.request["brief"]) });
    return jobId;
  }
};
const routes = createDashboardRoutes(sessions, store, { origin, pollIntervalMs: 50 });
const vite = await createViteServer({
  root: resolve("apps/web"), configFile: resolve("apps/web/vite.config.ts"),
  server: { middlewareMode: true, host: "127.0.0.1", hmr: false, ws: false }, appType: "spa"
});
const server = createServer({ maxHeaderSize: 16_384, requestTimeout: 10_000, headersTimeout: 5000 }, (request, response) => {
  if (request.url === "/fixture-health") {
    response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" }); response.end("offline fixture ready");
  } else if (/^\/(?:auth|dashboard|policies|jobs)(?:[/?]|$)/.test(request.url ?? "")) {
    routes(request, response);
  } else vite.middlewares(request, response, () => { response.statusCode = 404; response.end(); });
});
let closing = false;
async function close(): Promise<void> {
  if (closing) return;
  closing = true;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await vite.close();
  await fixture.close();
}
process.once("SIGTERM", () => { void close().then(() => process.exit(0)); });
process.once("SIGINT", () => { void close().then(() => process.exit(0)); });
await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
console.info(`S5 OFFLINE fixture dashboard: ${origin}. Synthetic output and chain evidence only.`);
