/**
 * SC-36 offline fixture only: ephemeral in-memory identities, two loopback A2A
 * providers, fake model/RPC, fresh disposable database. Never import in product.
 */
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { generateKeyPairSigner, getSignatureFromTransaction, getTransactionDecoder } from "@solana/kit";
import { createProviderRegistry } from "@aetherx/protocol";
import { DEVNET_GENESIS_HASH_FULL } from "@aetherx/solana";
import type { JsonRpcCall } from "@aetherx/solana";
import type { ModelClient, ModelRequest, ModelResult } from "../../../packages/llm/src/client.js";
import { createDashboardFixture } from "../../api/tests/dashboard-fixture.js";
import { createPostgresRecordChannel } from "../../api/src/record-channel.js";
import { createAutomaticReplyRuntime } from "../../api/src/automatic-replies.js";
import { runContentJob, runQueuedContentJob } from "../../api/src/workflow.js";
import type { GoalInput } from "@aetherx/protocol/dashboard";
import { createPostgresTaskStore, createProviderRecordChannel, startTariffProvider } from "../../service-agent/src/tariff-provider.js";
import { createProviderContentGenerator } from "../../service-agent/src/model-content.js";
import { createAgentRecordSigner, createAgentRecordWorker, createAutomaticRecordRuntime } from "../src/index.js";
import { agreementFixture } from "../../../packages/test-support/src/index.js";

export async function createAutomaticReplyFixture(options: {
  fixture?: Awaited<ReturnType<typeof createDashboardFixture>>; displayDelayMs?: number;
} = {}) {
  const delayMs = options.displayDelayMs ?? 0;
  if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 1000) throw new Error("Invalid synthetic display delay");
  const ownsFixture = options.fixture === undefined;
  const fx = options.fixture ?? await createDashboardFixture();
  const servers: Array<Awaited<ReturnType<typeof startTariffProvider>>> = [];
  const loops: Array<{ stop(): Promise<void> }> = [];
  const recordPool = fx.db.pool("record");
  const providerPool = fx.db.pool("provider");
  const lockPool = fx.db.pool("api");
  const sent: string[] = [];
  const landed = new Map<string, string>();
  let errors = 0;
  let generations = 0;
  let extractions = 0;
  let holdRequests = false;
  const onError = () => { errors += 1; };
  const automatedJobs = new Set<string>();
  const extraPolicies = new Map<string, ReturnType<typeof createAutomaticReplyRuntime>>();
  let started = false;
  try {
    const a = await generateKeyPairSigner();
    const b = await generateKeyPairSigner();
    const c = await generateKeyPairSigner();
    const buyer = generateKeyPairSync("ed25519");
    const original = agreementFixture();
    await fx.db.owner.query(`INSERT INTO aetherx.record_identities(agent_id, address, kind, max_fee_lamports, fee_allowance_lamports)
      VALUES ($1,$2,'coordinator',10000,$4), ('provider-a',$3,'provider',10000,$4),
        ('provider-b',$5,'provider',10000,$4)`,
    [fx.owner, a.address, b.address, ownsFixture ? "100000" : "1000000000", c.address]);
    const rpc: JsonRpcCall = async (method, params) => {
      if (method === "getGenesisHash") return DEVNET_GENESIS_HASH_FULL;
      if (method === "getLatestBlockhash") return { value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1000 } };
      if (method === "getFeeForMessage") return { value: 5000 };
      if (method === "getBlockHeight") return 100;
      if (method === "sendTransaction") {
        if (delayMs) await pause(delayMs);
        const wire = String(params[0]);
        const signature = getSignatureFromTransaction(getTransactionDecoder().decode(Buffer.from(wire, "base64")));
        sent.push(wire);
        const signer = Object.keys(getTransactionDecoder().decode(Buffer.from(wire, "base64")).signatures)[0];
        if (!holdRequests || signer !== a.address) landed.set(signature, wire);
        return signature;
      }
      if (method === "getTransaction") {
        const wire = landed.get(String(params[0]));
        return wire ? { slot: 1234, blockTime: 1796540000, transaction: [wire, "base64"],
          meta: { err: null, fee: 5000, innerInstructions: [], preTokenBalances: [], postTokenBalances: [] } } : null;
      }
      throw new Error("Unexpected offline RPC method");
    };
    function model(output: unknown | ((input: string) => unknown), count: () => void): ModelClient {
      return {
        async generate<T>(request: ModelRequest<T>): Promise<ModelResult<T>> {
          count();
          if (delayMs && request.schemaVersion === "product-content:v1") await pause(delayMs * 2);
          const parsed = request.validator.safeParse(typeof output === "function" ? output(request.input) : output);
          if (!parsed.success) throw new Error("Invalid offline model fixture");
          return { data: parsed.data, model: "offline-fixture", promptVersion: request.promptVersion,
            schemaVersion: request.schemaVersion, durationMs: 1, usage: null };
        }
      };
    }
    const { amount: _amount, paymentExpiry: _expiry, ...providerPayment } = original.payment;
    void _amount; void _expiry;
    for (const providerId of ["provider-a", "provider-b"]) {
      servers.push(await startTariffProvider({
        tariff: { providerId, buyerId: fx.owner, price: providerId === "provider-a" ? "2500000" : "3000000",
          payment: providerPayment, paymentWindowMs: 300_000 },
        buyerPublicKeyPem: buyer.publicKey.export({ type: "spki", format: "pem" }).toString(),
        token: (providerId === "provider-a" ? "ab" : "cd").repeat(32),
        tasks: createPostgresTaskStore(providerPool, providerId),
        contentGenerator: createProviderContentGenerator(providerId, model((input: string) => {
          const brief = JSON.parse(input) as { productId: string; brief: string };
          return { productId: brief.productId, ka: "სატესტო პასუხი თქვენი პროდუქტის აღწერისთვის.",
            en: `Simulated answer for: ${brief.brief.slice(0, 300)}. <img src=x onerror=alert('unsafe')>` };
        }, () => { generations += 1; })),
        // Only queue completion. No test calls worker.run() here.
        agentRecords: createProviderRecordChannel(providerPool, providerId)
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
    for (const [index, server] of servers.entries()) {
      await fx.db.owner.query("UPDATE aetherx.agents SET endpoint = $2, public_key_pem = $3 WHERE provider_id = $1",
        [index === 0 ? "provider-a" : "provider-b", server.endpoint, server.publicKeyPem]);
    }
    const { recipientOwner: _recipient, recipientTokenAccount: _account, ...paymentPins } = providerPayment;
    void _recipient; void _account;
    const config = {
      pool: fx.pool, ownerId: fx.owner, policyId: "fixture-policy", buyerId: fx.owner,
      buyerPrivateKey: buyer.privateKey, registry,
      providers: [{ providerId: "provider-a", token: "ab".repeat(32) }, { providerId: "provider-b", token: "cd".repeat(32) }],
      payment: paymentPins, model: model({ status: "ready", serviceId: "product-content" }, () => { extractions += 1; }),
      maxClarifications: 1, serviceTimeoutMs: 10_000, records: createPostgresRecordChannel(fx.pool, fx.owner)
    };
    const aWorker = createAgentRecordWorker({ pool: recordPool,
      signer: createAgentRecordSigner(a, { agentId: fx.owner, expectedAddress: a.address, paymentAddress: original.payment.payer }), rpc });
    const bWorker = createAgentRecordWorker({ pool: recordPool,
      signer: createAgentRecordSigner(b, { agentId: "provider-a", expectedAddress: b.address, paymentAddress: original.payment.payer }), rpc });
    const cWorker = createAgentRecordWorker({ pool: recordPool,
      signer: createAgentRecordSigner(c, { agentId: "provider-b", expectedAddress: c.address, paymentAddress: original.payment.payer }), rpc });
    // Keep the legacy failure fixtures out of these automatic workers/listeners.
    const scopedWorker = (worker: typeof aWorker) => ({
      run: (jobId: string, kind: "request" | "response") => automatedJobs.has(jobId) ? worker.run(jobId, kind) : Promise.resolve("SKIPPED")
    });
    const aRuntime = createAutomaticRecordRuntime({ pool: recordPool, agentId: fx.owner, worker: scopedWorker(aWorker), intervalMs: 20, onError });
    const bRuntime = createAutomaticRecordRuntime({ pool: recordPool, agentId: "provider-a", worker: scopedWorker(bWorker), intervalMs: 20, onError });
    const cRuntime = createAutomaticRecordRuntime({ pool: recordPool, agentId: "provider-b", worker: scopedWorker(cWorker), intervalMs: 20, onError });
    const shouldHandleJob = (jobId: string) => automatedJobs.has(jobId);
    const coordinator = createAutomaticReplyRuntime(config, { lockPool, intervalMs: 20, onError, shouldHandleJob });
    const jobId = `auto-reply-${randomUUID()}`;
    return {
      fx, config, recordPool, lockPool, aRuntime, bRuntime, cRuntime, coordinator, jobId, sent, landed,
      metrics: () => ({ extractions, generations, errors, landed: landed.size }),
      holdRequests: () => { holdRequests = true; },
      submit: () => {
        automatedJobs.add(jobId);
        return runContentJob(config, {
          jobId, productId: "ceramic-mug", goal: "Blue ceramic mug",
          deliveryDeadline: new Date(Date.now() + 300_000).toISOString().slice(0, 19) + "Z", clarificationsUsed: 0
        });
      },
      async submitDashboard(goal: GoalInput) {
        const job = await fx.store.job(fx.owner, goal.jobId);
        if (!job || job.state !== "REQUESTED" || automatedJobs.has(goal.jobId)) return;
        automatedJobs.add(goal.jobId);
        if (goal.policyId !== config.policyId && !extraPolicies.has(goal.policyId)) {
          const runtime = createAutomaticReplyRuntime({ ...config, policyId: goal.policyId },
            { lockPool, intervalMs: 20, onError, shouldHandleJob });
          extraPolicies.set(goal.policyId, runtime);
          if (started) loops.push(runtime.start());
        }
        return runQueuedContentJob({ ...config, policyId: goal.policyId }, {
          jobId: goal.jobId, deliveryDeadline: new Date(Date.now() + 300_000).toISOString().slice(0, 19) + "Z"
        });
      },
      ownsJob: shouldHandleJob,
      start() {
        if (started) return;
        started = true;
        loops.push(aRuntime.start(), bRuntime.start(), cRuntime.start(), coordinator.start(),
          ...[...extraPolicies.values()].map((runtime) => runtime.start()));
      },
      async stop() { started = false; await Promise.all(loops.splice(0).map((loop) => loop.stop())); },
      async close() {
        await Promise.all(loops.splice(0).map((loop) => loop.stop()));
        for (const server of servers) await server.close();
        if (ownsFixture) await fx.close();
      }
    };
  } catch (error) {
    for (const server of servers) await server.close();
    if (ownsFixture) await fx.close();
    throw error;
  }
}
