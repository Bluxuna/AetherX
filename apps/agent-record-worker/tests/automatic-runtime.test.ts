import { setTimeout as pause } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { TEST_ADMIN_URL } from "../../../packages/db/tests/test-database.js";
import { createAutomaticReplyRuntime } from "../../api/src/automatic-replies.js";
import { createAutomaticReplyFixture } from "./automatic-fixture.js";
import pg from "pg";
import { createAutomaticRecordRuntime } from "../src/runtime.js";
import { vi } from "vitest";

async function until(check: () => Promise<boolean>, timeout = 10_000): Promise<void> {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await check()) return; await pause(20); }
  throw new Error("Automatic fixture condition timed out");
}
describe.skipIf(!TEST_ADMIN_URL)("automatic A to B to A transaction runtime (offline)", () => {
  it("automatically returns B's completed answer transaction with no manual worker calls, then survives restart", async () => {
    const fixture = await createAutomaticReplyFixture();
    try {
      expect(await fixture.submit()).toMatchObject({ status: "record-pending", kind: "request" });
      expect(fixture.metrics().generations).toBe(0);
      fixture.start();
      await until(async () => {
        const job = await fixture.fx.store.job(fixture.fx.owner, fixture.jobId);
        return job?.signingAuthorized === true && job.agentRecords.length === 2 &&
          job.agentRecords.every((view) => view.state === "FINALIZED");
      });
      await fixture.stop();
      const job = (await fixture.fx.store.job(fixture.fx.owner, fixture.jobId))!;
      const request = job.agentRecords.find((view) => view.record.kind === "request")!;
      const response = job.agentRecords.find((view) => view.record.kind === "response")!;
      expect(response.record.kind === "response" && response.record.requestSignature).toBe(request.signature);
      expect(response.record.agentId).toBe("provider-a");
      expect(response.record.signer).not.toBe(request.record.signer);
      expect(fixture.metrics()).toMatchObject({ extractions: 1, generations: 1, errors: 0, landed: 2 });
      expect(job.receipts).toHaveLength(0);
      const signatures = job.agentRecords.map((view) => view.signature);
      fixture.start();
      await pause(100);
      await fixture.stop();
      expect((await fixture.fx.store.job(fixture.fx.owner, fixture.jobId))?.agentRecords.map((view) => view.signature)).toEqual(signatures);
      expect(fixture.sent).toHaveLength(2);
      expect(fixture.metrics().generations).toBe(1);
    } finally { await fixture.close(); }
  }, 20_000);
  it("never triggers B for an unknown request", async () => {
    const fixture = await createAutomaticReplyFixture();
    try {
      fixture.holdRequests();
      await fixture.submit();
      fixture.start();
      await until(async () => (await fixture.fx.store.job(fixture.fx.owner, fixture.jobId))?.agentRecords[0]?.state === "UNKNOWN");
      await pause(100);
      await fixture.stop();
      const job = (await fixture.fx.store.job(fixture.fx.owner, fixture.jobId))!;
      expect(job.agentRecords).toHaveLength(1);
      expect(job.signingAuthorized).toBe(false);
      expect(fixture.metrics().generations).toBe(0);
      expect(new Set(fixture.sent).size).toBe(1);
    } finally { await fixture.close(); }
  }, 20_000);
  it("rejects owner mismatch and serializes competing coordinator listeners", async () => {
    const fixture = await createAutomaticReplyFixture();
    let competing: { stop(): Promise<void> } | undefined;
    try {
      await fixture.submit();
      expect(() => createAutomaticReplyRuntime(fixture.config, { lockPool: fixture.config.pool })).toThrow("separate");
      const aLoop = fixture.aRuntime.start();
      await until(async () => (await fixture.fx.store.job(fixture.fx.owner, fixture.jobId))?.agentRecords[0]?.state === "FINALIZED");
      await aLoop.stop();
      const wrong = createAutomaticReplyRuntime({ ...fixture.config, ownerId: "other-user" }, { lockPool: fixture.lockPool, intervalMs: 20 });
      await wrong.runOnce();
      expect(fixture.metrics().generations).toBe(0);
      competing = createAutomaticReplyRuntime(fixture.config, { lockPool: fixture.lockPool, intervalMs: 20 }).start();
      fixture.start();
      await until(async () => (await fixture.fx.store.job(fixture.fx.owner, fixture.jobId))?.signingAuthorized === true);
      await competing.stop(); competing = undefined;
      await fixture.stop();
      expect(fixture.metrics().generations).toBe(1);
      expect(fixture.metrics().landed).toBe(2);
      expect(fixture.sent).toHaveLength(2);
      const intents = await fixture.fx.pool.query("SELECT count(*)::int AS n FROM aetherx.payment_intents WHERE job_id = $1", [fixture.jobId]);
      expect(intents.rows[0].n).toBe(1);
    } finally { await competing?.stop(); await fixture.close(); }
  }, 20_000);
  it("does not starve a one-connection workflow pool while holding a separate coordination lock", async () => {
    const fixture = await createAutomaticReplyFixture();
    const pool = new pg.Pool({ ...fixture.config.pool.options, max: 1 });
    const loops: Array<{ stop(): Promise<void> }> = [];
    try {
      await fixture.submit();
      loops.push(fixture.aRuntime.start(), fixture.bRuntime.start(),
        createAutomaticReplyRuntime({ ...fixture.config, pool }, { lockPool: fixture.lockPool, intervalMs: 20 }).start());
      await until(async () => (await fixture.fx.store.job(fixture.fx.owner, fixture.jobId))?.signingAuthorized === true);
      expect(fixture.metrics().generations).toBe(1);
      expect(fixture.metrics().landed).toBe(2);
    } finally {
      await Promise.all(loops.map((loop) => loop.stop()));
      await pool.end();
      await fixture.close();
    }
  }, 20_000);
});

describe("automatic record pagination", () => {
  it("processes beyond the first twenty unknown records and coalesces overlapping sweeps", async () => {
    const records = Array.from({ length: 21 }, (_, index) => ({
      job_id: `job-${String(index).padStart(3, "0")}`, kind: "request" as const,
      cursor_time: "2026-12-06 10:00:00.123456+00"
    }));
    const query = vi.fn(async (_sql: string, params: unknown[]) => {
      const start = params[1] === null ? 0 : records.findIndex((row) => row.job_id === params[2]) + 1;
      return { rows: records.slice(start, start + 20) };
    });
    const run = vi.fn(async () => "UNKNOWN");
    const runtime = createAutomaticRecordRuntime({
      pool: { query } as unknown as pg.Pool, agentId: "agent-a", worker: { run }
    });
    await Promise.all([runtime.runOnce(), runtime.runOnce()]);
    expect(run).toHaveBeenCalledTimes(20);
    await runtime.runOnce();
    expect(run).toHaveBeenCalledTimes(21);
    expect(run).toHaveBeenLastCalledWith("job-020", "request");
    await runtime.runOnce(); // Wrap the cursor only after the end of the page.
    await runtime.runOnce();
    expect(run).toHaveBeenCalledTimes(41);
    expect(query.mock.calls[1]![1][1]).toBe("2026-12-06 10:00:00.123456+00");
  });
});
