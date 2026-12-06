import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { once } from "node:events";
import { parseStrictJson } from "@aetherx/protocol";
import {
  approvalSchema, entityIdSchema, eventSchema, goalSchema, jobSummarySchema, jobViewSchema,
  metadataSchema, policySchema, policyTermsSchema, revisionSchema
} from "@aetherx/protocol/dashboard";
import { DashboardError } from "./dashboard-store.js";
import type { DashboardStore } from "./dashboard-store.js";
import { createSessionRoutes } from "./session-routes.js";
import { SessionError } from "./sessions.js";
import type { createDemoSessions, SessionRequest } from "./sessions.js";

function context(request: IncomingMessage): SessionRequest {
  const headers = new Headers();
  let size = 0;
  const unique = new Set(["origin", "cookie", "x-csrf-token", "content-type", "content-length", "transfer-encoding", "last-event-id"]);
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const name = request.rawHeaders[i]!;
    const value = request.rawHeaders[i + 1]!;
    size += Buffer.byteLength(name) + Buffer.byteLength(value) + 4;
    if (size > 16_384 || (unique.has(name.toLowerCase()) && headers.has(name))) {
      throw new DashboardError(400, "INVALID_HEADERS");
    }
    headers.append(name, value);
  }
  return { method: request.method ?? "", headers };
}

function reply(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json" ||
    (request.headers["content-encoding"] && request.headers["content-encoding"] !== "identity")) {
    throw new DashboardError(400, "JSON_REQUIRED");
  }
  const declared = request.headers["content-length"];
  if (declared && (!/^(0|[1-9][0-9]*)$/.test(declared) || Number(declared) > 32_768)) {
    throw new DashboardError(400, "BODY_TOO_LARGE");
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => finish(new DashboardError(400, "BODY_TIMEOUT")), 2000);
    const data = (chunk: Buffer) => {
      size += chunk.length;
      if (size > 32_768) finish(new DashboardError(400, "BODY_TOO_LARGE"));
      else chunks.push(chunk);
    };
    const end = () => {
      try {
        if (!request.complete) throw new Error("Incomplete body");
        finish(undefined, parseStrictJson(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
      } catch { finish(new DashboardError(400, "INVALID_JSON")); }
    };
    const error = () => finish(new DashboardError(400, "INCOMPLETE_BODY"));
    let done = false;
    function finish(failure?: Error, value?: unknown): void {
      if (done) return;
      done = true;
      clearTimeout(timer);
      request.off("data", data); request.off("end", end); request.off("aborted", error);
      if (failure) { request.pause(); reject(failure); } else resolve(value);
    }
    request.on("data", data); request.once("end", end); request.once("aborted", error);
    request.on("error", error);
    request.once("close", () => request.off("error", error));
  });
}

function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    throw new DashboardError(400, "INVALID_BODY");
  }
  return value as Record<string, unknown>;
}

function cursor(value: string | null): number {
  if (value === null) return 0;
  if (!/^(0|[1-9][0-9]{0,9})$/.test(value) || Number(value) > 2_147_483_647) throw new DashboardError(400, "INVALID_CURSOR");
  return Number(value);
}

/**
 * S5 local/embeddable HTTP integration. Startup remains an explicit caller
 * choice. Store must be PostgreSQL for financial operations; tests may inject
 * deterministic doubles. Sessions, ownership and CSRF precede every mutation.
 */
export function createDashboardRoutes(
  sessions: ReturnType<typeof createDemoSessions>, store: DashboardStore,
  options: { origin: string; pollIntervalMs?: number; maxStreams?: number }
): RequestListener {
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const maxStreams = options.maxStreams ?? 50;
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 10 || pollIntervalMs > 10_000 ||
    !Number.isInteger(maxStreams) || maxStreams < 1 || maxStreams > 1000 ||
    new URL(options.origin).origin !== options.origin) throw new Error("Invalid dashboard route configuration");
  const authRoutes = createSessionRoutes(sessions);
  let streams = 0;

  async function stream(request: IncomingMessage, response: ServerResponse, input: SessionRequest, ownerId: string, jobId: string, after: number): Promise<void> {
    if (!await store.job(ownerId, jobId)) throw new DashboardError(404, "NOT_FOUND");
    if (streams >= maxStreams) throw new DashboardError(503, "STREAM_LIMIT");
    streams += 1;
    const abort = new AbortController();
    const close = () => abort.abort();
    response.once("close", close);
    const timeout = setTimeout(close, 30 * 60_000);
    try {
      response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store",
        "x-accel-buffering": "no", "x-content-type-options": "nosniff", "connection": "keep-alive" });
      response.flushHeaders();
      response.write("retry: 1000\n\n");
      while (!abort.signal.aborted) {
        // Logout, revocation and expiry terminate existing connections too.
        await sessions.authenticate(input);
        const events = await store.events(ownerId, jobId, after);
        for (const event of events) {
          if (abort.signal.aborted) break;
          const checked = eventSchema.parse(event);
          if (checked.seq <= after) continue;
          if (!response.write(`id: ${checked.seq}\nevent: progress\ndata: ${JSON.stringify(checked)}\n\n`)) {
            await once(response, "drain", { signal: abort.signal });
          }
          after = checked.seq;
        }
        if (events.length >= 100) continue;
        response.write(": heartbeat\n\n");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(finish, pollIntervalMs);
          function finish() { clearTimeout(timer); abort.signal.removeEventListener("abort", finish); resolve(); }
          abort.signal.addEventListener("abort", finish, { once: true });
          if (abort.signal.aborted) finish();
        });
      }
    } finally {
      clearTimeout(timeout); response.off("close", close); abort.abort(); streams -= 1;
      if (!response.destroyed) response.end();
      // Do not retain the IncomingMessage after the connection closes.
      void request;
    }
  }

  return (request, response) => {
    if (request.url === "/auth/login" || request.url === "/auth/logout" || request.url === "/auth/session") {
      authRoutes(request, response); return;
    }
    void (async () => {
      const raw = request.url ?? "";
      if (raw.length > 512 || !/^\/(?:dashboard|policies|jobs)(?:[/?]|$)/.test(raw) ||
        /%|\\|#/.test(raw)) throw new DashboardError(404, "NOT_FOUND");
      const input = context(request);
      if ((input.headers.has("origin") && input.headers.get("origin") !== options.origin) ||
        (input.headers.has("sec-fetch-site") && input.headers.get("sec-fetch-site") !== "same-origin")) {
        throw new SessionError("CSRF_REJECTED", 403);
      }
      const authenticated = await sessions.authenticate(input);
      const owner = authenticated.userId;
      const queryIndex = raw.indexOf("?");
      const path = queryIndex === -1 ? raw : raw.slice(0, queryIndex);
      const query = queryIndex === -1 ? undefined : raw.slice(queryIndex + 1);
      const parts = path.split("/").slice(1);
      const method = input.method;
      const allowed = parts[0] === "dashboard" ? ["GET"] :
        parts[0] === "policies" ? (parts.length === 1 ? ["GET", "POST"] : parts.length === 2 ? ["PUT"] : ["POST"]) :
          parts.length === 1 ? ["GET", "POST"] : parts.length === 2 || parts[2] === "events" ? ["GET"] : ["POST"];
      if (!allowed.includes(method)) {
        response.setHeader("allow", allowed.join(", "));
        throw new SessionError("METHOD_NOT_ALLOWED", 405);
      }
      if (method === "GET" && (request.headers["transfer-encoding"] || (request.headers["content-length"] && request.headers["content-length"] !== "0"))) {
        throw new DashboardError(400, "UNEXPECTED_BODY");
      }
      if (query !== undefined && !(parts[0] === "jobs" && parts[2] === "events" && /^after=(0|[1-9][0-9]{0,9})$/.test(query))) {
        throw new DashboardError(400, "INVALID_QUERY");
      }
      if (parts[0] === "dashboard" && parts.length === 1) {
        reply(response, 200, metadataSchema.parse(await store.metadata())); return;
      }
      if (parts[0] === "policies") {
        if (parts.length === 1 && method === "GET") {
          reply(response, 200, (await store.policies(owner)).map((policy) => policySchema.parse(policy))); return;
        }
        const body = await readBody(request);
        if (parts.length === 1) {
          const fields = object(body, ["policyId", "terms"]);
          await store.savePolicy(owner, entityIdSchema.parse(fields["policyId"]), policyTermsSchema.parse(fields["terms"]));
        } else if (parts.length === 2) {
          const fields = object(body, ["expectedRevision", "terms"]);
          await store.savePolicy(owner, entityIdSchema.parse(parts[1]), policyTermsSchema.parse(fields["terms"]), revisionSchema.parse(fields["expectedRevision"]));
        } else if (parts.length === 3 && parts[2] === "revoke") {
          object(body, []); await store.revoke(owner, entityIdSchema.parse(parts[1]));
        } else throw new DashboardError(404, "NOT_FOUND");
        reply(response, 200, { saved: true }); return;
      }
      if (parts[0] === "jobs") {
        if (parts.length === 1) {
          if (method === "GET") reply(response, 200, (await store.jobs(owner)).map((job) => jobSummarySchema.parse(job)));
          else { await store.create(owner, goalSchema.parse(await readBody(request))); reply(response, 201, { queued: true }); }
          return;
        }
        const jobId = entityIdSchema.parse(parts[1]);
        if (parts.length === 2) {
          const job = await store.job(owner, jobId);
          if (!job) throw new DashboardError(404, "NOT_FOUND");
          reply(response, 200, jobViewSchema.parse(job)); return;
        }
        if (parts.length !== 3) throw new DashboardError(404, "NOT_FOUND");
        if (parts[2] === "events") {
          const after = cursor(input.headers.get("last-event-id") ?? (query === undefined ? null : query.slice(6)));
          await stream(request, response, input, owner, jobId, after); return;
        }
        const body = await readBody(request);
        if (parts[2] === "approval") {
          const newJobId = await store.approve(owner, jobId, approvalSchema.parse(body));
          reply(response, 200, { newJobId }); return;
        }
        const fields = object(body, ["expectedRevision"]);
        const expectedRevision = revisionSchema.parse(fields["expectedRevision"]);
        if (parts[2] === "cancel") await store.cancel(owner, jobId, expectedRevision);
        else if (parts[2] === "retry") await store.retry(owner, jobId, expectedRevision);
        else throw new DashboardError(404, "NOT_FOUND");
        reply(response, 200, { saved: true }); return;
      }
      throw new DashboardError(404, "NOT_FOUND");
    })().catch((error: unknown) => {
      if (response.headersSent) { response.end(); return; }
      const known = error instanceof SessionError || error instanceof DashboardError;
      const invalid = typeof error === "object" && error !== null && "name" in error && error.name === "ZodError";
      response.setHeader("connection", "close");
      response.once("finish", () => request.destroy());
      reply(response, known ? error.status : invalid ? 400 : 503, {
        error: known ? error.code : invalid ? "INVALID_INPUT" : "DASHBOARD_UNAVAILABLE"
      });
    });
  };
}
