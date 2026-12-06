import { eventSchema } from "@aetherx/protocol/dashboard";
import type { ProgressEvent } from "@aetherx/protocol/dashboard";

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

const CSRF_KEY = "aetherx.csrf";

/** Only the CSRF token is kept in sessionStorage. Session cookie is HttpOnly. */
export function forgetCsrf(): void { sessionStorage.removeItem(CSRF_KEY); }
export function rememberCsrf(token: string): void {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Invalid CSRF response");
  sessionStorage.setItem(CSRF_KEY, token);
}
export function hasCsrf(): boolean { return /^[a-f0-9]{64}$/.test(sessionStorage.getItem(CSRF_KEY) ?? ""); }

export async function api(path: string, options: { method?: "POST" | "PUT"; body?: unknown; signal?: AbortSignal } = {}): Promise<unknown> {
  const headers: Record<string, string> = {};
  if (options.method) {
    headers["content-type"] = "application/json";
    const csrf = sessionStorage.getItem(CSRF_KEY);
    if (csrf) headers["x-csrf-token"] = csrf;
  }
  const response = await fetch(path, {
    method: options.method ?? "GET", credentials: "same-origin", cache: "no-store", headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000)
  });
  const body: unknown = await response.json();
  if (!response.ok) {
    const code = body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : "REQUEST_FAILED";
    if (response.status === 401) forgetCsrf();
    throw new ApiError(response.status, code);
  }
  return body;
}

export function openProgress(
  jobId: string, onEvent: (event: ProgressEvent) => void,
  onConnection: (connected: boolean) => void, onExpired: () => void
): () => void {
  const stream = new EventSource(`/jobs/${encodeURIComponent(jobId)}/events`, { withCredentials: true });
  let stopped = false;
  stream.onopen = () => onConnection(true);
  stream.addEventListener("progress", (message: MessageEvent<string>) => {
    try { onEvent(eventSchema.parse(JSON.parse(message.data))); }
    catch { stream.close(); onConnection(false); }
  });
  stream.onerror = () => {
    onConnection(false);
    // EventSource hides HTTP status. Check the session, not a new payment.
    void api("/auth/session").catch((error: unknown) => {
      if (!stopped && error instanceof ApiError && error.status === 401) {
        stream.close(); onExpired();
      }
    });
  };
  return () => { stopped = true; stream.close(); };
}

/** SSE replay may repeat events. Sequence is the sole timeline ordering key. */
export function mergeEvents(previous: ProgressEvent[], incoming: ProgressEvent): ProgressEvent[] {
  const indexed = new Map(previous.map((event) => [event.seq, event]));
  if (!indexed.has(incoming.seq)) indexed.set(incoming.seq, incoming);
  return [...indexed.values()].sort((left, right) => left.seq - right.seq).slice(-1000);
}
