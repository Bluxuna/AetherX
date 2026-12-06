/**
 * S7-01 coordinator loop on an actual PostgreSQL server: a dashboard goal's
 * durable `coordinate_job` work runs the S4 workflow against two loopback A2A
 * providers (fake model, no network, no payment) and ends with exactly one
 * `settle_payment` work item; a goal that needs clarification ends REJECTED
 * without a reservation and is never retried.
 */
import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ModelClient, ModelRequest, ModelResult } from "@aetherx/llm";
import { createProviderRegistry } from "@aetherx/protocol";
import { agreementFixture } from "@aetherx/test-support";
import { TEST_ADMIN_URL } from "../../../packages/db/tests/test-database.js";
import { createProviderContentGenerator } from "../../service-agent/src/model-content.js";
import { createPostgresTaskStore, startTariffProvider } from "../../service-agent/src/tariff-provider.js";
import { createCoordinator } from "../src/coordinator.js";
import type { CoordinatorConfig } from "../src/coordinator.js";
import { createDashboardFixture } from "./dashboard-fixture.js";

function model(output: unknown, calls: { count: number }): ModelClient {
  return {
    async generate<T>(request: ModelRequest<T>): Promise<ModelResult<T>> {
      calls.count += 1;
      const parsed = request.validator.safeParse(output);
      if (!parsed.success) throw new Error("Invalid offline model fixture");
      return { data: parsed.data, model: "offline-fixture", promptVersion: request.promptVersion,
        schemaVersion: request.schemaVersion, durationMs: 1, usage: null };
    }
  };
}

describe.skipIf(!TEST_ADMIN_URL)("S7-01 coordinator loop (actual database, loopback providers)", () => {
  let fx: Awaited<ReturnType<typeof createDashboardFixture>>;
  let base: Omit<CoordinatorConfig, "model">;
  const servers: Array<Awaited<ReturnType<typeof startTariffProvider>>> = [];
  const generations = { count: 0 };

  beforeAll(async () => {
    fx = await createDashboardFixture();
    const buyer = generateKeyPairSync("ed25519");
    const { amount: _amount, paymentExpiry: _expiry, ...providerPayment } = agreementFixture().payment;
    void _amount; void _expiry;
    const tokens = { "provider-a": "ab".repeat(32), "provider-b": "cd".repeat(32) };
    for (const providerId of ["provider-a", "provider-b"] as const) {
      // The stack's providers: no agent-record channel, durable tasks through the provider role.
      servers.push(await startTariffProvider({
        tariff: { providerId, buyerId: fx.owner, price: providerId === "provider-a" ? "2500000" : "3000000",
          payment: providerPayment, paymentWindowMs: 300_000 },
        buyerPublicKeyPem: buyer.publicKey.export({ type: "spki", format: "pem" }).toString(),
        token: tokens[providerId], tasks: createPostgresTaskStore(fx.db.pool("provider"), providerId),
        contentGenerator: createProviderContentGenerator(providerId, model({ productId: "ceramic-mug",
          ka: "ლურჯი კერამიკული ჭიქა, 300 მლ.", en: "Blue ceramic mug, 300 ml." }, generations))
      }));
    }
    const registry = createProviderRegistry(servers.map((server, index) => ({
      providerId: index === 0 ? "provider-a" : "provider-b", endpoint: server.endpoint, publicKeyPem: server.publicKeyPem,
      protocolVersion: "1", extension: "urn:aetherx:commerce:v1", serviceId: "product-content",
      outputSchemaVersion: "product-content:v1", acceptanceRules: "bounded-bilingual-content:v1",
      payment: { network: providerPayment.network, genesisHash: providerPayment.genesisHash, tokenProgram: providerPayment.tokenProgram,
        mint: providerPayment.mint, decimals: providerPayment.decimals, recipientOwner: providerPayment.recipientOwner,
        recipientTokenAccount: providerPayment.recipientTokenAccount }
    })), { allowLoopbackHttp: true });
    const { recipientOwner: _owner, recipientTokenAccount: _account, ...payment } = providerPayment;
    void _owner; void _account;
    base = { pool: fx.pool, ownerId: fx.owner, buyerId: fx.owner, buyerPrivateKey: buyer.privateKey, registry, payment,
      providers: Object.entries(tokens).map(([providerId, token]) => ({ providerId, token })),
      maxClarifications: 0, serviceTimeoutMs: 10_000 };
  });
  afterAll(async () => {
    for (const server of servers) await server.close();
    await fx?.close();
  });

  const workFor = async (jobId: string) => (await fx.db.owner.query<{ kind: string; state: string }>(
    "SELECT kind, state FROM aetherx.work_items WHERE job_id = $1 ORDER BY id", [jobId])).rows;

  it("runs a queued dashboard goal to a signing authorization and queues one settlement", async () => {
    const calls = { count: 0 };
    const coordinator = createCoordinator({ ...base, model: model({ status: "ready", serviceId: "product-content" }, calls) },
      { workerId: "coordinator-test" });
    const goal = { jobId: "coordinated-1", policyId: "fixture-policy", productId: "ceramic-mug", brief: "Blue ceramic mug, 300 ml." };
    await fx.store.create(fx.owner, goal);
    expect(await workFor(goal.jobId)).toEqual([{ kind: "coordinate_job", state: "PENDING" }]);

    await coordinator.runOnce();
    const job = await fx.store.job(fx.owner, goal.jobId);
    expect(job?.state).toBe("PAYMENT_PENDING");
    expect(job?.providerId).toBe("provider-a");
    expect(job?.signingAuthorized).toBe(true);
    expect(calls.count).toBe(1);
    expect(generations.count).toBe(1);
    expect(await workFor(goal.jobId)).toEqual([
      { kind: "coordinate_job", state: "DONE" }, { kind: "settle_payment", state: "PENDING" }
    ]);

    await coordinator.runOnce();
    expect(calls.count).toBe(1);
    expect((await workFor(goal.jobId)).filter((item) => item.kind === "settle_payment")).toHaveLength(1);
  });

  it("ends a goal that needs clarification as REJECTED, without money or a second model call", async () => {
    const calls = { count: 0 };
    const coordinator = createCoordinator({
      ...base, model: model({ status: "clarification", question: "Which product?" }, calls)
    }, { workerId: "coordinator-test" });
    const goal = { jobId: "coordinated-2", policyId: "fixture-policy", productId: "ceramic-mug", brief: "Write something." };
    await fx.store.create(fx.owner, goal);
    await coordinator.runOnce();
    await coordinator.runOnce();
    const job = await fx.store.job(fx.owner, goal.jobId);
    expect(job?.state).toBe("REJECTED");
    expect(job?.reservation).toBeNull();
    expect(calls.count).toBe(1);
    expect(generations.count).toBe(1);
    expect(await workFor(goal.jobId)).toEqual([{ kind: "coordinate_job", state: "DONE" }]);
    const events = await fx.store.events(fx.owner, goal.jobId, 0);
    expect(events.map((event) => event.type)).toContain("COORDINATOR_STOPPED");
  });

  it("keeps further goals queued once the hourly job limit is reached", async () => {
    const calls = { count: 0 };
    const coordinator = createCoordinator({ ...base, model: model({ status: "clarification", question: "Which product?" }, calls) },
      { workerId: "coordinator-test", maxJobsPerHour: 1, now: () => 1_000_000 });
    for (const jobId of ["limited-1", "limited-2"]) {
      await fx.store.create(fx.owner, { jobId, policyId: "fixture-policy", productId: "ceramic-mug", brief: "Write something." });
    }
    await coordinator.runOnce();
    await coordinator.runOnce();
    expect(calls.count).toBe(1);
    expect((await fx.store.job(fx.owner, "limited-1"))?.state).toBe("REJECTED");
    expect((await fx.store.job(fx.owner, "limited-2"))?.state).toBe("REQUESTED");
    expect(await workFor("limited-2")).toEqual([{ kind: "coordinate_job", state: "PENDING" }]);
  });
});
