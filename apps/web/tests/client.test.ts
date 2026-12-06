import { describe, expect, it } from "vitest";
import { mergeEvents } from "../src/client.js";

const event = (seq: number) => ({ seq, type: "STATE_CHANGED", payload: { to: "QUOTING" }, createdAt: "2026-12-06T07:00:00Z" });
describe("S5 timeline replay", () => {
  it("orders by durable sequence and deduplicates reconnects", () => {
    expect(mergeEvents([event(3), event(1)], event(2)).map((item) => item.seq)).toEqual([1, 2, 3]);
    expect(mergeEvents([event(1)], event(1))).toHaveLength(1);
  });
  it("keeps the first committed event when a conflicting duplicate arrives", () => {
    expect(mergeEvents([event(1)], { ...event(1), type: "FAKE" })[0]?.type).toBe("STATE_CHANGED");
  });
  it("bounds visible history without changing durable sequence numbers", () => {
    const merged = mergeEvents(Array.from({ length: 1000 }, (_, index) => event(index + 1)), event(1001));
    expect(merged).toHaveLength(1000);
    expect(merged[0]?.seq).toBe(2);
    expect(merged[999]?.seq).toBe(1001);
  });
});
