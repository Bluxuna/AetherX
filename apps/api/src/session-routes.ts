import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { parseStrictJson } from "@aetherx/protocol";
import { SessionError } from "./sessions.js";
import type { createDemoSessions, SessionRequest } from "./sessions.js";

const MAX_BODY_BYTES = 2048;
const MAX_HEADER_BYTES = 16_384;
const ROUTES = new Map([
  ["/auth/login", "POST"],
  ["/auth/logout", "POST"],
  ["/auth/session", "GET, HEAD"]
]);

class RouteError extends Error {
  constructor(readonly status: 400 | 404 | 408 | 413 | 415 | 431, readonly code: string) {
    super(code);
  }
}

function context(request: IncomingMessage): SessionRequest {
  let bytes = 0;
  const headers = new Headers();
  const unique = new Set(["origin", "cookie", "x-csrf-token", "content-type", "content-length", "transfer-encoding"]);
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    const name = request.rawHeaders[index]!;
    const value = request.rawHeaders[index + 1]!;
    bytes += Buffer.byteLength(name) + Buffer.byteLength(value) + 4;
    if (bytes > MAX_HEADER_BYTES) throw new RouteError(431, "HEADERS_TOO_LARGE");
    if (unique.has(name.toLowerCase()) && headers.has(name)) throw new RouteError(400, "DUPLICATE_HEADER");
    headers.append(name, value);
  }
  return { method: request.method ?? "", headers };
}

function readJsonBody(request: IncomingMessage, timeoutMs: number): Promise<unknown> {
  const type = request.headers["content-type"];
  if (typeof type !== "string" || type.split(";")[0]?.trim() !== "application/json" ||
    (request.headers["content-encoding"] && request.headers["content-encoding"] !== "identity")) {
    return Promise.reject(new RouteError(415, "JSON_REQUIRED"));
  }
  const declared = request.headers["content-length"];
  if (declared !== undefined && (!/^(0|[1-9][0-9]*)$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) {
    return Promise.reject(new RouteError(413, "BODY_TOO_LARGE"));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (error?: RouteError, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.removeListener("data", data);
      request.removeListener("end", end);
      request.removeListener("aborted", aborted);
      // Keep the error listener until close; abort and error can arrive together.
      if (error) {
        request.pause();
        reject(error);
      } else resolve(value);
    };
    const data = (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) finish(new RouteError(413, "BODY_TOO_LARGE"));
      else chunks.push(chunk);
    };
    const end = () => {
      try {
        if (!request.complete) throw new Error("Incomplete request");
        const raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
        finish(undefined, parseStrictJson(raw));
      } catch {
        finish(new RouteError(400, "INVALID_JSON"));
      }
    };
    const aborted = () => finish(new RouteError(400, "INCOMPLETE_REQUEST"));
    const error = () => finish(new RouteError(400, "INCOMPLETE_REQUEST"));
    const timer = setTimeout(() => finish(new RouteError(408, "BODY_TIMEOUT")), timeoutMs);
    request.on("data", data);
    request.once("end", end);
    request.once("aborted", aborted);
    request.on("error", error);
    request.once("close", () => request.removeListener("error", error));
  });
}

function reply(
  response: ServerResponse, status: number, payload: unknown, setCookie?: string
): void {
  if (response.destroyed || response.writableEnded) return;
  const raw = JSON.stringify(payload);
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("content-length", Buffer.byteLength(raw));
  response.setHeader("cache-control", "no-store");
  response.setHeader("pragma", "no-cache");
  response.setHeader("vary", "Cookie");
  response.setHeader("x-content-type-options", "nosniff");
  if (setCookie) response.setHeader("set-cookie", setCookie);
  response.end(raw);
}

/**
 * Injectable HTTP handlers, not production startup. The caller supplies the
 * session core/store and must configure server header/connection limits, TLS,
 * login rate limiting, and durable storage before any approved deployment.
 */
export function createSessionRoutes(
  sessions: ReturnType<typeof createDemoSessions>,
  options: { bodyTimeoutMs?: number } = {}
): RequestListener {
  const { bodyTimeoutMs = 2000 } = options;
  if (!Number.isInteger(bodyTimeoutMs) || bodyTimeoutMs < 1 || bodyTimeoutMs > 5000) {
    throw new Error("Invalid session route configuration");
  }
  return (request, response) => {
    void (async () => {
      // Match raw paths: no Host-derived base URL, redirects, or normalization.
      const path = request.url ?? "";
      const allowed = ROUTES.get(path);
      if (!allowed) throw new RouteError(404, "NOT_FOUND");
      const input = context(request);
      if (!allowed.split(", ").includes(input.method)) {
        response.setHeader("allow", allowed);
        throw new SessionError("METHOD_NOT_ALLOWED", 405);
      }
      if (path === "/auth/session") {
        if (request.headers["transfer-encoding"] ||
          (request.headers["content-length"] && request.headers["content-length"] !== "0")) {
          throw new RouteError(400, "UNEXPECTED_BODY");
        }
        reply(response, 200, await sessions.authenticate(input));
        return;
      }
      const body = await readJsonBody(request, bodyTimeoutMs);
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        throw new RouteError(400, "INVALID_BODY");
      }
      const fields = Object.keys(body);
      if (path === "/auth/login") {
        if (fields.length !== 1 || fields[0] !== "credential") throw new RouteError(400, "INVALID_BODY");
        const result = await sessions.login(input, (body as { credential: unknown }).credential);
        reply(response, 200, {
          userId: result.userId, csrfToken: result.csrfToken, expiresAt: result.expiresAt
        }, result.setCookie);
      } else {
        if (fields.length !== 0) throw new RouteError(400, "INVALID_BODY");
        const result = await sessions.logout(input);
        reply(response, 200, { loggedOut: true }, result.setCookie);
      }
    })().catch((error: unknown) => {
      const known = error instanceof SessionError || error instanceof RouteError;
      const status = known ? error.status : 503;
      const code = known ? error.code : "SESSION_UNAVAILABLE";
      // Close after sending the error: unread or oversized bodies cannot linger.
      if (!response.destroyed && !response.writableEnded) {
        response.setHeader("connection", "close");
        response.once("finish", () => request.destroy());
        reply(response, status, { error: code });
      }
    });
  };
}
