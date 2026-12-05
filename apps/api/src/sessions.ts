import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const SAFE_METHODS = new Set(["GET", "HEAD"]);
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const MAX_COOKIE_BYTES = 8192;

export interface SessionRecord {
  readonly idHash: string;
  readonly csrfHash: string;
  readonly userId: string;
  readonly origin: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

/**
 * Trusted storage boundary. insert must atomically reject an existing idHash,
 * never overwrite it. Production must use durable storage; temporary stores
 * belong only in tests and cannot authorize jobs or payments.
 */
export interface SessionStore {
  insert(record: SessionRecord): Promise<boolean>;
  get(idHash: string): Promise<SessionRecord | null>;
  delete(idHash: string): Promise<void>;
}

export interface DemoSessionOptions {
  credential: string;
  userId: string;
  origin: string;
  lifetimeMs?: number;
  allowLoopbackHttp?: boolean;
  now?: () => number;
}

export type SessionRequest = Pick<Request, "method" | "headers">;

export class SessionError extends Error {
  constructor(
    readonly code: "UNAUTHENTICATED" | "CSRF_REJECTED" | "METHOD_NOT_ALLOWED" | "SESSION_UNAVAILABLE",
    readonly status: 401 | 403 | 405 | 503
  ) {
    super(code);
    this.name = "SessionError";
  }
}

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function matchesHash(value: string, expectedHash: string): boolean {
  return timingSafeEqual(Buffer.from(hash(value), "hex"), Buffer.from(expectedHash, "hex"));
}

/**
 * Reusable authentication core only: no server, default store, database, or
 * spending authorization. Return values contain browser credentials and must
 * never be logged, passed to providers/models, or stored in public events.
 */
export function createDemoSessions(options: DemoSessionOptions, store: SessionStore) {
  const { credential, userId, origin, lifetimeMs = 1_800_000, allowLoopbackHttp = false } = options;
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    throw new Error("Invalid demo session configuration");
  }
  const loopback = originUrl.hostname === "127.0.0.1" || originUrl.hostname === "[::1]";
  const localHttp = allowLoopbackHttp && loopback && originUrl.protocol === "http:";
  if (typeof credential !== "string" || Buffer.byteLength(credential) < 16 ||
    Buffer.byteLength(credential) > 1024 || credential.trim() !== credential ||
    typeof userId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(userId) ||
    originUrl.origin !== origin || (originUrl.protocol !== "https:" && !localHttp) ||
    typeof allowLoopbackHttp !== "boolean" ||
    !Number.isSafeInteger(lifetimeMs) || lifetimeMs < 1000 || lifetimeMs > 86_400_000 ||
    lifetimeMs % 1000 !== 0) {
    throw new Error("Invalid demo session configuration");
  }
  const credentialHash = hash(credential);
  const cookieName = localHttp ? "aetherx-fixture-session" : "__Host-aetherx-session";
  const clock = options.now ?? Date.now;

  function now(): number {
    let value: number;
    try {
      value = clock();
    } catch {
      throw new SessionError("SESSION_UNAVAILABLE", 503);
    }
    if (!Number.isSafeInteger(value) || value < 0 || value > 8_640_000_000_000_000 - lifetimeMs) {
      throw new SessionError("SESSION_UNAVAILABLE", 503);
    }
    return value;
  }

  function cookie(token: string, maxAge: number): string {
    return `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${localHttp ? "" : "; Secure"}`;
  }

  function checkMethod(request: SessionRequest): void {
    if (!METHODS.has(request.method)) throw new SessionError("METHOD_NOT_ALLOWED", 405);
  }

  function checkOrigin(request: SessionRequest): void {
    if (request.headers.get("origin") !== origin ||
      (request.headers.has("sec-fetch-site") && request.headers.get("sec-fetch-site") !== "same-origin")) {
      throw new SessionError("CSRF_REJECTED", 403);
    }
  }

  function sessionHash(request: SessionRequest): string {
    const raw = request.headers.get("cookie") ?? "";
    if (Buffer.byteLength(raw) > MAX_COOKIE_BYTES) throw new SessionError("UNAUTHENTICATED", 401);
    const tokens: string[] = [];
    for (const pair of raw.split(";")) {
      const separator = pair.indexOf("=");
      if (separator >= 0 && pair.slice(0, separator).trim() === cookieName) {
        tokens.push(pair.slice(separator + 1).trim());
      }
    }
    if (tokens.length !== 1 || !TOKEN_PATTERN.test(tokens[0]!)) {
      throw new SessionError("UNAUTHENTICATED", 401);
    }
    return hash(tokens[0]!);
  }

  async function storage<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch {
      throw new SessionError("SESSION_UNAVAILABLE", 503);
    }
  }

  async function load(request: SessionRequest): Promise<SessionRecord> {
    checkMethod(request);
    const idHash = sessionHash(request);
    const loaded = await storage(() => store.get(idHash));
    if (!loaded) throw new SessionError("UNAUTHENTICATED", 401);
    // Copy the trusted record before further awaits; reject corrupt/misbound rows.
    const record = { ...loaded };
    if (record.idHash !== idHash || !TOKEN_PATTERN.test(record.csrfHash) ||
      record.userId !== userId || record.origin !== origin ||
      !Number.isSafeInteger(record.issuedAt) || record.issuedAt < 0 ||
      !Number.isSafeInteger(record.expiresAt) || record.expiresAt - record.issuedAt !== lifetimeMs) {
      throw new SessionError("UNAUTHENTICATED", 401);
    }
    const current = now();
    if (current < record.issuedAt || current >= record.expiresAt) {
      await storage(() => store.delete(idHash));
      throw new SessionError("UNAUTHENTICATED", 401);
    }
    if (!SAFE_METHODS.has(request.method)) {
      checkOrigin(request);
      const csrf = request.headers.get("x-csrf-token") ?? "";
      if (!TOKEN_PATTERN.test(csrf) || !matchesHash(csrf, record.csrfHash)) {
        throw new SessionError("CSRF_REJECTED", 403);
      }
    }
    return record;
  }

  return Object.freeze({
    cookieName,
    async login(request: SessionRequest, suppliedCredential: unknown) {
      if (request.method !== "POST") throw new SessionError("METHOD_NOT_ALLOWED", 405);
      // Login has no session token yet; exact Origin plus JSON prevents login CSRF.
      checkOrigin(request);
      if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") {
        throw new SessionError("CSRF_REJECTED", 403);
      }
      if (typeof suppliedCredential !== "string" || Buffer.byteLength(suppliedCredential) > 1024 ||
        !matchesHash(suppliedCredential, credentialHash)) {
        throw new SessionError("UNAUTHENTICATED", 401);
      }
      const issuedAt = now();
      const token = randomBytes(32).toString("hex");
      const csrfToken = randomBytes(32).toString("hex");
      const record = Object.freeze({
        idHash: hash(token), csrfHash: hash(csrfToken), userId, origin,
        issuedAt, expiresAt: issuedAt + lifetimeMs
      });
      if (!await storage(() => store.insert(record))) throw new SessionError("SESSION_UNAVAILABLE", 503);
      return Object.freeze({
        userId, csrfToken, expiresAt: record.expiresAt, setCookie: cookie(token, lifetimeMs / 1000)
      });
    },
    async authenticate(request: SessionRequest) {
      const record = await load(request);
      return Object.freeze({ userId: record.userId, issuedAt: record.issuedAt, expiresAt: record.expiresAt });
    },
    async logout(request: SessionRequest) {
      if (request.method !== "POST") throw new SessionError("METHOD_NOT_ALLOWED", 405);
      const record = await load(request);
      await storage(() => store.delete(record.idHash));
      return Object.freeze({ setCookie: cookie("", 0) });
    }
  });
}
