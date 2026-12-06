/**
 * SC-38 actual loopback dashboard/session/A2A/PostgreSQL/worker integration.
 * Injected fake models and chain only. No live env/key files or Devnet calls.
 */
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { appendJobEvent, authorizeSigningAndQueue, claimWork, createJob, createPolicy, enqueueWork, failWork, getJob, transitionJobState } from "@aetherx/db";
import { createAzureModelClient } from "../../../packages/llm/src/client.js";
import { canonicalBytes, createProviderRegistry, DEVNET_GENESIS_HASH, hashContentInput, TOKEN_PROGRAM } from "@aetherx/protocol";
import type { ProviderConfiguration } from "@aetherx/protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TEST_ADMIN_URL } from "../../../packages/db/tests/test-database.js";
import { createProviderContentGenerator } from "../../service-agent/src/model-content.js";
import { createPostgresTaskStore, quoteFor, startTariffProvider } from "../../service-agent/src/tariff-provider.js";
import { createSettlementFixture } from "./settlement-fixture.js";
import { createFakeChain } from "./chain.js";
import { createSettlementSigner } from "../src/signer.js";
import { processNextSettlement } from "../src/run.js";
import type { WorkLoopDependencies } from "../src/run.js";
import { lifetime, MINT, RECIPIENT_ACCOUNT, RECIPIENT_OWNER, signerPolicy, snapshotFor, SOURCE } from "./helpers.js";
import { createLiveCoordinator } from "../../api/src/live-coordinator.js";
import { startLiveDashboardServer } from "../../api/src/live-server.js";
import { runQueuedContentJob } from "../../api/src/workflow.js";
import type { WorkflowConfig } from "../../api/src/workflow.js";

const credential = "offline-live-runtime-test-credential";
const content = { productId: "event-night", ka: "სატესტო ღონისძიების აღწერა ქართულ ენაზე.", en: "An event announcement in English." };
const model = (answer: unknown) => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({
    choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(answer) } }]
  })));
  return { fetch, client: createAzureModelClient({ OPENAI_API_KEY: "offline-only-test", OPENAI_MODEL: "DeepSeek-V4-Pro",
    OPENAI_CHAT_COMPLETIONS_URL: "https://supernovadevs.services.ai.azure.com/openai/v1/chat/completions",
    LLM_TIMEOUT_MS: "5000", LLM_MAX_OUTPUT_TOKENS: "1500" }, { fetch }) };
};

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

describe.skipIf(!TEST_ADMIN_URL)("SC-38 live runtime contracts (offline dependencies)", () => {
  let fx: Awaited<ReturnType<typeof createSettlementFixture>>;
  let dashboard: Awaited<ReturnType<typeof startLiveDashboardServer>>;
  let coordinator: ReturnType<typeof createLiveCoordinator>;
  let base: Omit<WorkflowConfig, "policyId">;
  const extraction = model({ status: "ready", serviceId: "product-content" });
  const generation = model(content);
  const unusedGeneration = model(content);
  const providers: Array<Awaited<ReturnType<typeof startTariffProvider>>> = [];
  let directory: string;
  let cookie = "";
  let csrf = "";
  let counter = 0;
  let errors = 0;
  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), "aetherx-live-http-test-"));
    fx = await createSettlementFixture("dashboard-live");
    const pool = fx.db.pool("api");
    const providerPool = fx.db.pool("provider");
    const lockPool = fx.db.pool("api");
    await fx.db.owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ('local-owner', 'Offline runtime test')");
    const buyer = generateKeyPairSync("ed25519");
    const payment = { network: "devnet" as const, genesisHash: DEVNET_GENESIS_HASH, tokenProgram: TOKEN_PROGRAM,
      mint: MINT, decimals: 6, payer: fx.key.address, sourceTokenAccount: SOURCE };
    const configuration: ProviderConfiguration[] = [];
    for (const [index, providerId] of ["provider-a", "provider-b"].entries()) {
      const provider = await startTariffProvider({
        tariff: { providerId, buyerId: "local-owner", price: index === 0 ? "500000" : "600000", paymentWindowMs: 300_000,
          payment: { ...payment, recipientOwner: RECIPIENT_OWNER, recipientTokenAccount: RECIPIENT_ACCOUNT } },
        token: index === 0 ? "ab".repeat(32) : "cd".repeat(32), tasks: createPostgresTaskStore(providerPool, providerId),
        buyerPublicKeyPem: buyer.publicKey.export({ format: "pem", type: "spki" }).toString(),
        contentGenerator: createProviderContentGenerator(providerId, index === 0 ? generation.client : unusedGeneration.client)
      });
      providers.push(provider);
      configuration.push({ providerId, endpoint: provider.endpoint, publicKeyPem: provider.publicKeyPem,
        protocolVersion: "1", extension: "urn:aetherx:commerce:v1", serviceId: "product-content", outputSchemaVersion: "product-content:v1",
        acceptanceRules: "bounded-bilingual-content:v1", payment: { network: "devnet", genesisHash: payment.genesisHash,
          tokenProgram: TOKEN_PROGRAM, mint: MINT, decimals: 6, recipientOwner: RECIPIENT_OWNER, recipientTokenAccount: RECIPIENT_ACCOUNT } });
      await fx.db.owner.query(`INSERT INTO aetherx.agents (provider_id, endpoint, public_key_pem, mint, recipient_owner, recipient_token_account)
        VALUES ($1,$2,$3,$4,$5,$6)`, [providerId, provider.endpoint, provider.publicKeyPem, MINT, RECIPIENT_OWNER, RECIPIENT_ACCOUNT]);
    }
    base = { pool, ownerId: "local-owner", buyerId: "local-owner", buyerPrivateKey: buyer.privateKey,
      registry: createProviderRegistry(configuration, { allowLoopbackHttp: true }),
      providers: [{ providerId: "provider-a", token: "ab".repeat(32) }, { providerId: "provider-b", token: "cd".repeat(32) }],
      payment, model: extraction.client, serviceTimeoutMs: 10_000, maxClarifications: 1 };
    coordinator = createLiveCoordinator({ pool, lockPool, ownerId: "local-owner", workerId: "test-live-consumer",
      configure: (policyId) => ({ ...base, policyId }), retryAfterMs: 0, onError: () => { errors += 1; } });
    writeFileSync(join(directory, "index.html"), "<!doctype html><title>Offline runtime test</title>");
    writeFileSync(join(directory, "private.env"), "never-serve-this-secret");
    dashboard = await startLiveDashboardServer({ pool, ownerId: "local-owner", credential, port: await freePort(), assetsDir: directory });
    const login = await fetch(`${dashboard.origin}/auth/login`, { method: "POST", headers: { origin: dashboard.origin, "content-type": "application/json" },
      body: JSON.stringify({ credential }) });
    expect(login.status).toBe(200);
    cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    csrf = (await login.json() as { csrfToken: string }).csrfToken;
  });
  afterAll(async () => {
    await dashboard?.close();
    for (const provider of providers) provider.close();
    await fx?.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  const request = (path: string, body?: unknown) => fetch(`${dashboard.origin}${path}`, {
    method: body === undefined ? "GET" : "POST", headers: { cookie, "x-csrf-token": csrf, origin: dashboard.origin, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  async function queue() {
    counter += 1;
    const policyId = `live-policy-${counter}`;
    const jobId = `live-job-${counter}`;
    expect((await request("/policies", { policyId, terms: { mint: MINT, allowedProviderIds: ["provider-a", "provider-b"],
      allowedServiceIds: ["product-content"], totalBudget: "1000000", perJobCap: "1000000", feeAllowanceLamports: "50000000",
      validFrom: new Date(Date.now() - 60_000).toISOString(), validUntil: new Date(Date.now() + 3_600_000).toISOString() } })).status).toBe(200);
    const goal = { jobId, policyId, productId: "event-night", brief: "Prepare Georgian and English descriptions of an AI networking event." };
    expect((await request("/jobs", goal)).status).toBe(201);
    return { jobId, goal };
  }
  function settlement() {
    const chain = createFakeChain(500_000n);
    let clock = 0;
    const deps: WorkLoopDependencies = {
      db: fx.pool, signer: createSettlementSigner(fx.key, signerPolicy), rpc: chain.rpc, workerId: `test-worker-${randomUUID()}`,
      leaseMs: 60_000, workLeaseMs: 60_000, roundMs: 20, pollMs: 5, retryAfterMs: 0,
      limits: { maxBroadcasts: 5, minIntervalMs: 0 }, readLifetime: async () => lifetime,
      readSnapshot: async () => snapshotFor(fx.key.address), sleep: async (ms) => { clock += ms; chain.advance("finalized"); },
      now: () => clock, log: () => undefined
    };
    return { chain, deps };
  }
  it("runs a browser goal to accepted content and independently verified finalized payment", async () => {
    const { jobId, goal } = await queue();
    // Repeating the browser request does not enqueue another coordination item.
    expect((await request("/jobs", goal)).status).toBe(201);
    await Promise.all([coordinator.runOnce(), coordinator.runOnce()]);
    expect(errors).toBe(0);
    expect(extraction.fetch).toHaveBeenCalledTimes(1);
    expect(generation.fetch).toHaveBeenCalledTimes(1);
    expect(unusedGeneration.fetch).not.toHaveBeenCalled();
    const { chain, deps } = settlement();
    expect(await processNextSettlement(deps)).toBe(true);
    const job = await (await request(`/jobs/${jobId}`)).json() as { state: string; result: { accepted: boolean }; receipts: unknown[] };
    expect(job.state).toBe("PAYMENT_FINALIZED");
    expect(job.result.accepted).toBe(true);
    expect(job.receipts).toHaveLength(1);
    expect(chain.successes()).toHaveLength(1);
    expect((await getJob(base.pool, base.ownerId, jobId))?.request).toEqual({ brief: goal.brief, productId: goal.productId });
    expect(await processNextSettlement(deps)).toBe(false);
  });
  it("atomic authorization cannot enqueue another payment on replay", async () => {
    const { jobId } = await queue();
    await coordinator.runOnce();
    const before = await fx.db.owner.query("SELECT count(*)::int AS n FROM aetherx.work_items WHERE job_id = $1 AND kind = 'settle_payment'", [jobId]);
    await Promise.all([authorizeSigningAndQueue(base.pool, base.ownerId, jobId), authorizeSigningAndQueue(base.pool, base.ownerId, jobId)]);
    const after = await fx.db.owner.query("SELECT count(*)::int AS n FROM aetherx.work_items WHERE job_id = $1 AND kind = 'settle_payment'", [jobId]);
    expect(before.rows[0]?.n).toBe(1); expect(after.rows[0]?.n).toBe(1);
    await processNextSettlement(settlement().deps);
  });
  it("serves live metadata, requires sessions and refuses private assets", async () => {
    const response = await fetch(`${dashboard.origin}/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(response.status).toBe(401);
    expect((await (await request("/dashboard")).json() as { executionMode: string }).executionMode).toBe("live");
    expect((await fetch(`${dashboard.origin}/private.env`)).status).toBe(404);
    expect((await fetch(`${dashboard.origin}/`)).status).toBe(200);
  });
  it("does not repeat extraction after an interrupted pre-acceptance attempt", async () => {
    const { jobId } = await queue();
    const before = extraction.fetch.mock.calls.length;
    const work = await claimWork(base.pool, { owner: "interrupted-test-consumer", kinds: ["coordinate_job"], durationMs: 60_000 });
    expect(work?.jobId).toBe(jobId);
    await failWork(base.pool, work!, 0);
    await coordinator.runOnce();
    expect(extraction.fetch).toHaveBeenCalledTimes(before);
    expect((await getJob(base.pool, base.ownerId, jobId))?.state).toBe("REJECTED");
  });
  it("rolls back authorization if settlement enqueue fails, then resumes the accepted result without another model call", async () => {
    const { jobId } = await queue();
    const abort = new AbortController();
    const job = (await getJob(base.pool, base.ownerId, jobId))!;
    const held = await runQueuedContentJob({ ...base, policyId: job.policyId, signal: abort.signal,
      records: { request: async () => true, response: async () => { abort.abort(); return true; } } },
    { jobId, deliveryDeadline: new Date(Math.floor((Date.now() + 300_000) / 1000) * 1000).toISOString().replace(".000Z", "Z") });
    expect(held.status).toBe("delivery-pending");
    expect((await getJob(base.pool, base.ownerId, jobId))?.state).toBe("RESULT_VALIDATED");
    await fx.db.owner.query(`CREATE FUNCTION aetherx.test_reject_settlement_queue() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.kind = 'settle_payment' THEN RAISE EXCEPTION 'offline queue failure'; END IF; RETURN NEW; END; $$;
      CREATE TRIGGER test_reject_settlement_queue BEFORE INSERT ON aetherx.work_items
      FOR EACH ROW EXECUTE FUNCTION aetherx.test_reject_settlement_queue();`);
    try {
      await expect(authorizeSigningAndQueue(base.pool, base.ownerId, jobId)).rejects.toThrow("offline queue failure");
      expect((await getJob(base.pool, base.ownerId, jobId))?.state).toBe("RESULT_VALIDATED");
      expect((await fx.db.owner.query("SELECT 1 FROM aetherx.payment_intents WHERE job_id = $1", [jobId])).rows).toHaveLength(0);
    } finally {
      await fx.db.owner.query("DROP TRIGGER test_reject_settlement_queue ON aetherx.work_items; DROP FUNCTION aetherx.test_reject_settlement_queue()");
    }
    const calls = generation.fetch.mock.calls.length;
    const extractions = extraction.fetch.mock.calls.length;
    await coordinator.runOnce();
    expect((await getJob(base.pool, base.ownerId, jobId))?.state).toBe("PAYMENT_PENDING");
    expect(generation.fetch).toHaveBeenCalledTimes(calls);
    expect(extraction.fetch).toHaveBeenCalledTimes(extractions);
    await processNextSettlement(settlement().deps);
  });
  it("rejects bad bilingual content before any settlement work exists", async () => {
    generation.fetch.mockImplementationOnce(async () => new Response(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ ...content, ka: "Not Georgian" }) } }]
    })));
    const { jobId } = await queue();
    await coordinator.runOnce();
    expect((await getJob(base.pool, base.ownerId, jobId))?.state).toBe("RESULT_REJECTED");
    expect((await fx.db.owner.query("SELECT 1 FROM aetherx.payment_intents WHERE job_id = $1", [jobId])).rows).toHaveLength(0);
    expect((await fx.db.owner.query("SELECT 1 FROM aetherx.work_items WHERE job_id = $1 AND kind = 'settle_payment'", [jobId])).rows).toHaveLength(0);
  });
  it("asks the user to submit a clarified goal instead of spending on ambiguous input", async () => {
    const previous = base.model;
    base.model = model({ status: "clarification", question: "What is the event date?" }).client;
    try {
      const { jobId } = await queue();
      await coordinator.runOnce();
      expect((await getJob(base.pool, base.ownerId, jobId))?.state).toBe("REJECTED");
      expect((await fx.db.owner.query("SELECT 1 FROM aetherx.payment_intents WHERE job_id = $1", [jobId])).rows).toHaveLength(0);
    } finally { base.model = previous; }
  });
  it("executes a replacement only under the exact stored human-approved provider, price and deadline", async () => {
    const { jobId, goal } = await queue();
    await transitionJobState(base.pool, { ownerId: base.ownerId, jobId, from: "REQUESTED", to: "QUOTING" });
    const deliveryDeadline = new Date(Math.floor((Date.now() + 300_000) / 1000) * 1000).toISOString().replace(".000Z", "Z");
    const offer = quoteFor({ providerId: "provider-a", buyerId: base.buyerId, price: "500000", paymentWindowMs: 300_000,
      payment: { ...base.payment, recipientOwner: RECIPIENT_OWNER, recipientTokenAccount: RECIPIENT_ACCOUNT } }, {
      jobId, buyerId: base.buyerId, productId: goal.productId, serviceId: "product-content", outputSchemaVersion: "product-content:v1",
      inputHash: hashContentInput({ productId: goal.productId, serviceId: "product-content", brief: goal.brief, outputSchemaVersion: "product-content:v1" }),
      deliveryDeadline
    });
    await transitionJobState(base.pool, { ownerId: base.ownerId, jobId, from: "QUOTING", to: "NEEDS_APPROVAL" });
    await appendJobEvent(base.pool, jobId, "APPROVAL_REQUIRED", { reason: "Offline exact-approval test", proposedOffer: offer });
    const original = (await getJob(base.pool, base.ownerId, jobId))!;
    const newJobId = `${jobId}-approved`;
    expect((await request(`/jobs/${jobId}/approval`, { expectedRevision: original.revision, newJobId, policyId: goal.policyId,
      offerHash: createHash("sha256").update(canonicalBytes(offer)).digest("hex") })).status).toBe(200);
    await coordinator.runOnce(); // Canceled original, never execute it.
    await coordinator.runOnce(); // Approved replacement.
    expect((await getJob(base.pool, base.ownerId, newJobId))?.state).toBe("PAYMENT_PENDING");
    await processNextSettlement(settlement().deps);
  });
  it("refuses a shared lock/workflow pool", () => {
    expect(() => createLiveCoordinator({ pool: base.pool, lockPool: base.pool, ownerId: base.ownerId, workerId: "unsafe",
      configure: (policyId) => ({ ...base, policyId }) })).toThrow("separate");
  });
  it("does not execute a different owner's queued job", async () => {
    const { goal } = await queue();
    await coordinator.runOnce();
    await processNextSettlement(settlement().deps);
    await fx.db.owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ('another-owner', 'Other')");
    await createPolicy(base.pool, { ownerId: "another-owner", policyId: "other-live-policy", terms: {
      mint: MINT, allowedProviderIds: ["provider-a"], allowedServiceIds: ["product-content"], totalBudget: "1000000",
      perJobCap: "1000000", feeAllowanceLamports: "50000000", validFrom: new Date(Date.now() - 60_000).toISOString(),
      validUntil: new Date(Date.now() + 3_600_000).toISOString()
    } });
    await createJob(base.pool, { ownerId: "another-owner", jobId: "other-live-job", policyId: "other-live-policy",
      request: { productId: goal.productId, brief: goal.brief } });
    await enqueueWork(base.pool, { kind: "coordinate_job", jobId: "other-live-job" });
    const before = extraction.fetch.mock.calls.length;
    await coordinator.runOnce();
    expect(extraction.fetch).toHaveBeenCalledTimes(before);
  });
});
