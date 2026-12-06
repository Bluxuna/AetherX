/**
 * SC-31 read-only MCP server: the tool surface through a real MCP client over
 * an in-memory transport (offline), and the PostgreSQL views against an actual
 * database (skipped without AETHERX_TEST_DATABASE_URL). No network, no keys.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { hashAgreement } from "@aetherx/protocol";
import { agreementFixture } from "@aetherx/test-support";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_ADMIN_URL, createTestDatabase, seedValidatedJob } from "../../../packages/db/tests/test-database.js";
import type { TestDatabase } from "../../../packages/db/tests/test-database.js";
import { MCP_TOOL_NAMES, createMcpServer } from "../src/server.js";
import { createStoreFromPool, readOnly } from "../src/store.js";
import type { ReadOnlyStore } from "../src/store.js";

async function connect(store: ReadOnlyStore): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(store).connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}

const text = (result: unknown): string => {
  const first = (result as CallToolResult).content[0];
  return first?.type === "text" ? first.text : "";
};

const fakeJob = {
  jobId: "job-1", state: "PAYMENT_FINALIZED", policyId: "policy-1", providerId: "provider-a",
  agreementHash: "ab".repeat(32), amount: "500000", updatedAt: "2026-12-06T07:59:12.000Z",
  reservation: { state: "SPENT", amount: "500000" }, result: null, paymentIntent: null
};
const calls: string[] = [];
const fakeStore: ReadOnlyStore = {
  listJobs: async (limit) => { calls.push(`listJobs:${limit}`); return [{ jobId: "job-1", state: "PAYMENT_FINALIZED", updatedAt: fakeJob.updatedAt }]; },
  getJob: async (jobId) => jobId === "job-1" ? fakeJob : null,
  getReceipts: async (jobId) => jobId === "job-1" ? [] : null,
  getBudget: async () => null,
  getAp2Mandates: async () => null,
  close: async () => undefined
};

describe("AetherX MCP server tool surface (SC-31, offline)", () => {
  it("offers only the read-only tools, each annotated read-only and non-destructive", async () => {
    const client = await connect(fakeStore);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([...MCP_TOOL_NAMES].sort());
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(tool.name).not.toMatch(/create|accept|authorize|sign|pay|send|transfer|release|revoke|update|delete/);
    }
    await client.close();
  });

  it("returns job state as JSON, refuses unknown and malformed IDs, and bounds the list size", async () => {
    const client = await connect(fakeStore);
    const job = await client.callTool({ name: "get_job", arguments: { jobId: "job-1" } });
    expect(JSON.parse(text(job))).toEqual(fakeJob);
    const missing = await client.callTool({ name: "get_job", arguments: { jobId: "job-2" } });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toBe("job not found");
    const malformed = await client.callTool({ name: "get_job", arguments: { jobId: "'; DROP TABLE x; --" } });
    expect(malformed.isError).toBe(true);
    const tooMany = await client.callTool({ name: "list_jobs", arguments: { limit: 1000 } });
    expect(tooMany.isError).toBe(true);
    await client.callTool({ name: "list_jobs", arguments: {} });
    expect(calls).toEqual(["listJobs:10"]);
    expect((await client.callTool({ name: "get_budget", arguments: { policyId: "p" } })).isError).toBe(true);
    await client.close();
  });
});

describe.skipIf(!TEST_ADMIN_URL)("AetherX MCP server PostgreSQL views (actual database)", () => {
  let db: TestDatabase;
  let api: pg.Pool;
  let client: Client;
  const agreement = { ...agreementFixture(), jobId: "job-mcp" };
  const { bytes, hash } = hashAgreement(agreement);

  beforeAll(async () => {
    db = await createTestDatabase();
    api = db.pool("api");
    await seedValidatedJob(db.owner, {
      jobId: agreement.jobId, agreementBytes: bytes, agreementHash: hash, amount: agreement.payment.amount,
      mint: agreement.payment.mint, recipientOwner: agreement.payment.recipientOwner,
      recipientTokenAccount: agreement.payment.recipientTokenAccount
    });
    client = await connect(createStoreFromPool(api));
  });
  afterAll(async () => {
    await client?.close();
    await db?.drop();
  });

  it("reads job, budget, receipts, and AP2 views through the API role", async () => {
    const job = JSON.parse(text(await client.callTool({ name: "get_job", arguments: { jobId: "job-mcp" } })));
    expect(job).toMatchObject({
      jobId: "job-mcp", state: "RESULT_VALIDATED", policyId: "policy-job-mcp", providerId: "provider-a",
      agreementHash: hash, amount: "2500000", reservation: { state: "RESERVED", amount: "2500000" }, paymentIntent: null
    });
    const budget = JSON.parse(text(await client.callTool({ name: "get_budget", arguments: { policyId: "policy-job-mcp" } })));
    expect(budget).toMatchObject({ totalBudget: "2500000", reserved: "2500000", spent: "0", available: "0", revoked: false });
    const receipts = JSON.parse(text(await client.callTool({ name: "get_receipts", arguments: { jobId: "job-mcp" } })));
    expect(receipts).toEqual([]);
    const ap2 = JSON.parse(text(await client.callTool({ name: "get_ap2_mandates", arguments: { jobId: "job-mcp" } })));
    expect(ap2.intentMandate).toMatchObject({ merchants: ["provider-a"], skus: ["product-content"], requires_refundability: false });
    expect(ap2.cartMandate.merchant_authorization).toBeNull();
    expect(ap2.cartMandate.contents.payment_request.method_data[0].data.memo).toBe(`aetherx:v1:${hash}`);
    expect(ap2.cartMandate.contents.payment_request.details.total.amount).toEqual({ currency: "XTS", value: 2.5 });
    const list = JSON.parse(text(await client.callTool({ name: "list_jobs", arguments: { limit: 5 } })));
    expect(list).toEqual([expect.objectContaining({ jobId: "job-mcp", state: "RESULT_VALIDATED" })]);
  });

  it("runs every view in a transaction PostgreSQL itself keeps read-only", async () => {
    await expect(readOnly(api, (tx) => tx.query("UPDATE aetherx.jobs SET state = 'CANCELLED' WHERE id = 'job-mcp'")))
      .rejects.toThrow(/read-only transaction/);
    const { rows } = await db.owner.query("SELECT state FROM aetherx.jobs WHERE id = 'job-mcp'");
    expect(rows[0]?.state).toBe("RESULT_VALIDATED");
  });
});
