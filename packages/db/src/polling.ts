/** Bounded, non-overlapping process loop. No background work starts on import. */
export function startPollingLoop(
  tick: (signal: AbortSignal) => Promise<void>, options: { intervalMs: number; onError?: () => void; signal?: AbortSignal }
): { stop(): Promise<void>; done: Promise<void> } {
  if (!Number.isInteger(options.intervalMs) || options.intervalMs < 10 || options.intervalMs > 60_000) {
    throw new RangeError("Polling interval must be 10..60000 ms");
  }
  const abort = new AbortController();
  const stop = () => abort.abort();
  options.signal?.addEventListener("abort", stop, { once: true });
  if (options.signal?.aborted) stop();
  const done = (async () => {
    try {
      while (!abort.signal.aborted) {
        try { await tick(abort.signal); } catch { options.onError?.(); } // Do not log raw errors/payloads.
        if (abort.signal.aborted) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(finish, options.intervalMs);
          function finish() { clearTimeout(timer); abort.signal.removeEventListener("abort", finish); resolve(); }
          abort.signal.addEventListener("abort", finish, { once: true });
          if (abort.signal.aborted) finish();
        });
      }
    } finally { options.signal?.removeEventListener("abort", stop); }
  })();
  return { done, async stop() { stop(); await done; } };
}
