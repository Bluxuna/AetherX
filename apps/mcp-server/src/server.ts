/**
 * AetherX read-only MCP server (SC-31).
 *
 * Lets an MCP client (for example an assistant on the owner's machine) inspect
 * jobs, budgets, Devnet receipts, and AP2-shaped mandates. It exposes no tool
 * that creates jobs, accepts offers, authorizes, signs, or moves money, holds no
 * key, and reads through read-only PostgreSQL transactions.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ReadOnlyStore } from "./store.js";

export const MCP_TOOL_NAMES = ["list_jobs", "get_job", "get_receipts", "get_budget", "get_ap2_mandates"] as const;

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const readOnlyHints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function notFound(what: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: `${what} not found` }] };
}

export function createMcpServer(store: ReadOnlyStore): McpServer {
  const server = new McpServer({ name: "aetherx-readonly", version: "0.1.0" }, {
    instructions: "Read-only view of AetherX jobs, budgets, Devnet receipts, and AP2-shaped mandates. " +
      "It cannot create jobs, accept offers, sign, or move money. Amounts are base-unit strings of a Devnet test token."
  });

  server.registerTool("list_jobs", {
    title: "List recent jobs",
    description: "The most recent jobs with their state.",
    inputSchema: { limit: z.number().int().min(1).max(50).default(10) },
    annotations: readOnlyHints
  }, async ({ limit }) => json(await store.listJobs(limit)));

  server.registerTool("get_job", {
    title: "Job status",
    description: "A job's state, selected provider, agreement hash, budget reservation, result validation, and payment intent.",
    inputSchema: { jobId: id },
    annotations: readOnlyHints
  }, async ({ jobId }) => {
    const job = await store.getJob(jobId);
    return job ? json(job) : notFound("job");
  });

  server.registerTool("get_receipts", {
    title: "Devnet payment receipts",
    description: "Verified Devnet receipts for a job, with Explorer links, and whether each matches the accepted agreement hash, amount, mint, and recipient.",
    inputSchema: { jobId: id },
    annotations: readOnlyHints
  }, async ({ jobId }) => {
    const receipts = await store.getReceipts(jobId);
    return receipts ? json(receipts) : notFound("job");
  });

  server.registerTool("get_budget", {
    title: "Budget state",
    description: "A spending policy's caps, reserved, spent, and available amounts, expiry, and revocation.",
    inputSchema: { policyId: id },
    annotations: readOnlyHints
  }, async ({ policyId }) => {
    const budget = await store.getBudget(policyId);
    return budget ? json(budget) : notFound("policy");
  });

  server.registerTool("get_ap2_mandates", {
    title: "AP2-shaped mandates",
    description: "The job's policy as an AP2 IntentMandate and its accepted agreement as AP2 CartContents. " +
      "merchant_authorization is null: only the provider can sign it, and this server holds no keys.",
    inputSchema: { jobId: id },
    annotations: readOnlyHints
  }, async ({ jobId }) => {
    const view = await store.getAp2Mandates(jobId);
    return view ? json(view) : notFound("job");
  });

  return server;
}
