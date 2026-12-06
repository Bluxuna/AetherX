import { setTimeout as pause } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { startPollingLoop } from "../src/polling.js";

describe("bounded runtime polling", () => {
  it("starts only explicitly, never overlaps ticks and stops cleanly", async () => {
    let active = 0;
    let maximum = 0;
    let calls = 0;
    const loop = startPollingLoop(async () => {
      active += 1; maximum = Math.max(maximum, active); calls += 1;
      await pause(15); active -= 1;
    }, { intervalMs: 10 });
    await pause(90);
    await loop.stop();
    const stopped = calls;
    await pause(30);
    expect(calls).toBe(stopped);
    expect(calls).toBeGreaterThan(1);
    expect(maximum).toBe(1);
    expect(active).toBe(0);
  });
  it("does not start for an already aborted signal and rejects unbounded configuration", async () => {
    const abort = new AbortController(); abort.abort();
    const tick = vi.fn(async () => {});
    await startPollingLoop(tick, { intervalMs: 10, signal: abort.signal }).done;
    expect(tick).not.toHaveBeenCalled();
    expect(() => startPollingLoop(tick, { intervalMs: 0 })).toThrow();
  });
  it("reports an error without forwarding raw exception details", async () => {
    const onError = vi.fn();
    const loop = startPollingLoop(async () => { throw new Error("private raw payload"); }, { intervalMs: 10, onError });
    await pause(30); await loop.stop();
    expect(onError).toHaveBeenCalled();
    expect(onError.mock.calls.every((args) => args.length === 0)).toBe(true);
  });
});
