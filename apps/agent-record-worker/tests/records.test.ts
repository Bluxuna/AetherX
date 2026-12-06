/**
 * SC-35 offline integration: ephemeral cryptographic test identities, fake RPC,
 * real throwaway PostgreSQL, API/provider/record-worker roles. No live wallet.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import {
  generateKeyPairSigner, getTransactionDecoder, getSignatureFromTransaction,
  appendTransactionMessageInstructions, compileTransaction, getBase64EncodedWireTransaction, signTransaction
} from "@solana/kit";
import type { KeyPairSigner } from "@solana/kit";
import { getAddMemoInstruction } from "@solana-program/memo";
import {
  acceptTask, authorizeSigning, listAgentRecords, queueAgentRequest, queueAgentResponse, recordResult, reserveBudget, updateTaskState
} from "@aetherx/db";
import { createProviderRegistry, hashAgreement } from "@aetherx/protocol";
import type { AgentRecord } from "@aetherx/protocol";
import {
  buildAgentRecordMessage, checkAgentRecord, DEVNET_GENESIS_HASH_FULL, parseLandedTransaction
} from "@aetherx/solana";
import type { JsonRpcCall, SettlementLifetime } from "@aetherx/solana";
import { createDashboardFixture } from "../../api/tests/dashboard-fixture.js";
import { createPostgresRecordChannel } from "../../api/src/record-channel.js";
import { runContentJob } from "../../api/src/workflow.js";
import { createPostgresTaskStore, createProviderRecordChannel, startTariffProvider } from "../../service-agent/src/tariff-provider.js";
import { createProviderContentGenerator } from "../../service-agent/src/model-content.js";
import type { ModelClient, ModelRequest, ModelResult } from "../../../packages/llm/src/client.js";
import { TEST_ADMIN_URL } from "../../../packages/db/tests/test-database.js";
import { createAgentRecordSigner, createAgentRecordWorker } from "../src/index.js";

let coordinator: KeyPairSigner;
let provider: KeyPairSigner;
let payment: KeyPairSigner;
beforeAll(async () => {
  coordinator = await generateKeyPairSigner(); provider = await generateKeyPairSigner(); payment = await generateKeyPairSigner();
});
const lifetime: SettlementLifetime = { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1000n };
const record = (): AgentRecord => ({
  version: "aetherx:record:v1", kind: "request", jobId: "test", agentId: "coordinator",
  signer: coordinator.address, providerId: "provider-a", agreementHash: "a".repeat(64), inputHash: "b".repeat(64)
});
function answer(wire: string, err: unknown = null) {
  return { slot: 1234, blockTime: 1796540000, transaction: [wire, "base64"],
    meta: { err, fee: 5000, innerInstructions: [], loadedAddresses: { writable: [], readonly: [] }, preTokenBalances: [], postTokenBalances: [] } };
}
function fakeChain() {
  const landed = new Map<string, string>();
  const sent: string[] = [];
  let loseAnswer = false;
  let land = true;
  const call: JsonRpcCall = vi.fn(async (method, params) => {
    if (method === "getGenesisHash") return DEVNET_GENESIS_HASH_FULL;
    if (method === "getLatestBlockhash") return { value: { blockhash: lifetime.blockhash, lastValidBlockHeight: 1000 } };
    if (method === "getFeeForMessage") return { value: 5000 };
    if (method === "getBlockHeight") return 100;
    if (method === "getTransaction") {
      const wire = landed.get(String(params[0])); return wire ? answer(wire) : null;
    }
    if (method === "sendTransaction") {
      const wire = String(params[0]);
      const signature = getSignatureFromTransaction(getTransactionDecoder().decode(Buffer.from(wire, "base64")));
      sent.push(wire);
      if (land) landed.set(signature, wire);
      if (loseAnswer) throw new Error("injected lost answer");
      return signature;
    }
    throw new Error(`Unexpected fake RPC: ${method}`);
  });
  return { call, sent, landed, lose: () => { loseAnswer = true; }, hold: () => { land = false; } };
}

describe("agent record signer and independent verifier", () => {
  it("refuses the payment key and wrong agent identity", async () => {
    expect(() => createAgentRecordSigner(payment, { agentId: "coordinator", expectedAddress: payment.address, paymentAddress: payment.address })).toThrow();
    const signer = createAgentRecordSigner(coordinator, { agentId: "coordinator", expectedAddress: coordinator.address, paymentAddress: payment.address });
    await expect(signer.sign({ ...record(), agentId: "other" }, lifetime)).rejects.toThrow();
  });
  it("verifies exact signed memo bytes and rejects another job or signer", async () => {
    const signer = createAgentRecordSigner(coordinator, { agentId: "coordinator", expectedAddress: coordinator.address, paymentAddress: payment.address });
    const signed = await signer.sign(record(), lifetime);
    const landed = parseLandedTransaction(answer(signed.wireTransaction), "finalized")!;
    const expected = { record: record(), lifetime, ...signed };
    expect((await checkAgentRecord(landed, expected)).status).toBe("verified");
    expect((await checkAgentRecord(landed, { ...expected, record: { ...record(), jobId: "other" } })).status).toBe("mismatch");
    expect((await checkAgentRecord(landed, { ...expected, record: { ...record(), signer: provider.address } })).status).toBe("mismatch");
    expect((await checkAgentRecord({ ...landed, loadedAddressCount: 1 }, expected)).status).toBe("mismatch");
    expect((await checkAgentRecord({ ...landed, error: "failed", commitment: "confirmed" }, expected)).status).toBe("mismatch");
    expect((await checkAgentRecord({ ...landed, error: "failed" }, expected)).status).toBe("failed");
  });
  it("rejects extra instructions even when the same pinned identity signs them", async () => {
    const tx = compileTransaction(appendTransactionMessageInstructions([getAddMemoInstruction({ memo: "extra" })],
      buildAgentRecordMessage(record(), lifetime)));
    const signed = await signTransaction([coordinator.keyPair], tx);
    const wire = getBase64EncodedWireTransaction(signed);
    const landed = parseLandedTransaction(answer(wire), "finalized")!;
    expect((await checkAgentRecord(landed, { record: record(), lifetime,
      wireTransaction: wire, signature: getSignatureFromTransaction(signed) })).status).toBe("mismatch");
  });
});

async function setup() {
  const fx = await createDashboardFixture();
  await fx.db.owner.query(`INSERT INTO aetherx.record_identities(agent_id, address, kind, max_fee_lamports, fee_allowance_lamports)
    VALUES ($1,$2,'coordinator',10000,100000), ('provider-a',$3,'provider',10000,100000)`,
  [fx.owner, coordinator.address, provider.address]);
  const recordPool = fx.db.pool("record");
  const providerPool = fx.db.pool("provider");
  const chain = fakeChain();
  const signer = createAgentRecordSigner(coordinator, { agentId: fx.owner, expectedAddress: coordinator.address,
    paymentAddress: payment.address });
  const worker = createAgentRecordWorker({ pool: recordPool, signer, rpc: chain.call });
  const providerSigner = createAgentRecordSigner(provider, { agentId: "provider-a", expectedAddress: provider.address,
    paymentAddress: payment.address });
  const responseWorker = createAgentRecordWorker({ pool: recordPool, signer: providerSigner, rpc: chain.call });
  const goal = { jobId: "record-job", policyId: "fixture-policy", productId: "ceramic-mug", brief: "Blue mug" };
  const agreement = await fx.accept(goal);
  await reserveBudget(fx.pool, fx.owner, goal.jobId);
  const channel = createPostgresRecordChannel(fx.pool, fx.owner);
  return { fx, recordPool, providerPool, chain, signer, worker, responseWorker, goal, agreement, channel };
}

describe.skipIf(!TEST_ADMIN_URL)("agent records with actual PostgreSQL and fake Devnet", () => {
  it("connects coordinator, two A2A providers and isolated record channels without a live model or payment", async () => {
    const s = await setup();
    const buyer = generateKeyPairSync("ed25519");
    const servers: Array<Awaited<ReturnType<typeof startTariffProvider>>> = [];
    let extractions = 0;
    let generations = 0;
    const model = (output: unknown, count: () => void): ModelClient => ({
      async generate<T>(request: ModelRequest<T>): Promise<ModelResult<T>> {
        count();
        const result = request.validator.safeParse(output);
        if (!result.success) throw new Error("Invalid synthetic model fixture");
        return { data: result.data, model: "offline-fixture", promptVersion: request.promptVersion,
          schemaVersion: request.schemaVersion, durationMs: 1, usage: null };
      }
    });
    try {
      const { amount: _amount, paymentExpiry: _expiry, ...paymentPins } = s.agreement.payment;
      void _amount; void _expiry;
      for (const providerId of ["provider-a", "provider-b"]) {
        const channel = createProviderRecordChannel(s.providerPool, providerId);
        servers.push(await startTariffProvider({
          tariff: { providerId, buyerId: s.fx.owner, price: providerId === "provider-a" ? "2500000" : "3000000",
            payment: paymentPins, paymentWindowMs: 300_000 },
          buyerPublicKeyPem: buyer.publicKey.export({ type: "spki", format: "pem" }).toString(),
          token: (providerId === "provider-a" ? "ab" : "cd").repeat(32),
          tasks: createPostgresTaskStore(s.providerPool, providerId),
          contentGenerator: createProviderContentGenerator(providerId, model(
            { productId: "ceramic-mug", ka: "ლურჯი კერამიკული ჭიქა", en: "Blue ceramic mug" }, () => { generations += 1; })),
          agentRecords: {
            request: channel.request,
            async complete(jobId) { await channel.complete(jobId); await s.responseWorker.run(jobId, "response"); }
          }
        }));
      }
      const registry = createProviderRegistry(servers.map((server, index) => ({
        providerId: index === 0 ? "provider-a" : "provider-b", endpoint: server.endpoint, publicKeyPem: server.publicKeyPem,
        protocolVersion: "1", extension: "urn:aetherx:commerce:v1", serviceId: "product-content",
        outputSchemaVersion: "product-content:v1", acceptanceRules: "bounded-bilingual-content:v1",
        payment: { network: paymentPins.network, genesisHash: paymentPins.genesisHash, tokenProgram: paymentPins.tokenProgram,
          mint: paymentPins.mint, decimals: paymentPins.decimals, recipientOwner: paymentPins.recipientOwner,
          recipientTokenAccount: paymentPins.recipientTokenAccount }
      })), { allowLoopbackHttp: true });
      const { recipientOwner: _recipient, recipientTokenAccount: _account, ...coordinatorPayment } = paymentPins;
      void _recipient; void _account;
      const outcome = await runContentJob({
        pool: s.fx.pool, ownerId: s.fx.owner, policyId: "fixture-policy", buyerId: s.fx.owner,
        buyerPrivateKey: buyer.privateKey, registry,
        providers: [{ providerId: "provider-a", token: "ab".repeat(32) }, { providerId: "provider-b", token: "cd".repeat(32) }],
        payment: coordinatorPayment, model: model({ status: "ready", serviceId: "product-content" }, () => { extractions += 1; }),
        maxClarifications: 1, serviceTimeoutMs: 10_000,
        records: {
          async request(jobId) {
            await s.channel.request(jobId);
            await s.worker.run(jobId, "request");
            return s.channel.request(jobId);
          },
          response: s.channel.response
        }
      }, { jobId: "full-record-workflow", productId: "ceramic-mug", goal: "Blue ceramic mug",
        deliveryDeadline: new Date(Date.now() + 300_000).toISOString().slice(0, 19) + "Z", clarificationsUsed: 0 });
      expect(outcome.status).toBe("payable");
      expect(extractions).toBe(1);
      expect(generations).toBe(1);
      expect(servers[1]!.generations()).toBe(0);
      expect(s.chain.sent).toHaveLength(2);
      const job = await s.fx.store.job(s.fx.owner, "full-record-workflow");
      expect(job?.agentRecords.map((view) => view.state)).toEqual(["FINALIZED", "FINALIZED"]);
      expect(job?.signingAuthorized).toBe(true);
      expect(job?.receipts).toHaveLength(0);
    } finally {
      for (const server of servers) await server.close();
      await s.fx.close();
    }
  }, 20_000);
  it("runs request then durable provider completion, without authorizing payment", async () => {
    const s = await setup();
    try {
      expect(await s.channel.request(s.goal.jobId)).toBe(false);
      expect(await s.worker.run(s.goal.jobId, "request")).toBe("FINALIZED");
      expect(await s.channel.request(s.goal.jobId)).toBe(true);
      await expect(queueAgentResponse(s.providerPool, "provider-a", s.goal.jobId)).rejects.toThrow();
      const delivery = { jobId: s.goal.jobId, providerId: "provider-a", agreementHash: hashAgreement(s.agreement).hash,
        inputHash: s.agreement.inputHash, outputSchemaVersion: s.agreement.outputSchemaVersion,
        offerVersion: s.agreement.offerVersion, result: { productId: "ceramic-mug", ka: "ლურჯი ჭიქა", en: "Blue mug" } };
      await acceptTask(s.providerPool, { providerId: "provider-a", jobId: s.goal.jobId, taskId: "task-record",
        requestDigest: delivery.agreementHash });
      await updateTaskState(s.providerPool, { providerId: "provider-a", taskId: "task-record", from: "SUBMITTED", to: "COMPLETED", result: delivery });
      const hash = await queueAgentResponse(s.providerPool, "provider-a", s.goal.jobId);
      expect(await queueAgentResponse(s.providerPool, "provider-a", s.goal.jobId)).toBe(hash);
      expect(await s.channel.response(s.goal.jobId)).toBe(false); // Provider completion alone is not acceptance.
      const recorded = await recordResult(s.fx.pool, { ownerId: s.fx.owner, jobId: s.goal.jobId,
        delivery, deliveryDigest: "c".repeat(64), outcome: { accepted: true, result: delivery.result } });
      expect(recorded.status).toBe("validated");
      await expect(authorizeSigning(s.fx.pool, s.fx.owner, s.goal.jobId)).rejects.toThrow();
      expect(await s.channel.response(s.goal.jobId)).toBe(false);
      expect(await s.responseWorker.run(s.goal.jobId, "response")).toBe("FINALIZED");
      expect(await s.channel.response(s.goal.jobId)).toBe(true);
      const views = await listAgentRecords(s.fx.pool, s.fx.owner, s.goal.jobId);
      expect(views.map((view) => view.state)).toEqual(["FINALIZED", "FINALIZED"]);
      expect(await listAgentRecords(s.fx.pool, "other-user", s.goal.jobId)).toEqual([]);
      const response = views.find((view) => view.record.kind === "response")!;
      expect(response.record.kind === "response" && response.record.resultHash).toBe(hash);
      const job = await s.fx.store.job(s.fx.owner, s.goal.jobId);
      expect(job?.agentRecords).toHaveLength(2);
      expect(job?.signingAuthorized).toBe(false);
      expect(job?.receipts).toHaveLength(0);
      const events = await s.fx.store.events(s.fx.owner, s.goal.jobId, 0);
      const recordEvents = events.filter((event) => event.type === "AGENT_RECORD_STATE");
      expect(recordEvents.filter((event) => event.payload["state"] === "FINALIZED")).toHaveLength(2);
      expect(JSON.stringify(recordEvents)).not.toContain("wire_transaction");
      expect(JSON.stringify(recordEvents)).not.toContain("Blue mug");
      expect(s.chain.sent).toHaveLength(2);
      await s.worker.run(s.goal.jobId, "request"); await s.responseWorker.run(s.goal.jobId, "response");
      expect(s.chain.sent).toHaveLength(2);
      const fees = await s.recordPool.query("SELECT reserved_fee_lamports::text, spent_fee_lamports::text FROM aetherx.record_identities ORDER BY agent_id");
      expect(fees.rows.every((row) => row.reserved_fee_lamports === "0" && row.spent_fee_lamports === "5000")).toBe(true);
    } finally { await s.fx.close(); }
  }, 20_000);
  it("serializes concurrent signing and recovers a lost send answer with persisted bytes", async () => {
    const s = await setup();
    try {
      await queueAgentRequest(s.fx.pool, s.fx.owner, s.goal.jobId);
      const spy = vi.spyOn(s.signer, "sign");
      await Promise.all([s.worker.prepare(s.goal.jobId, "request"), s.worker.prepare(s.goal.jobId, "request")]);
      expect(spy).toHaveBeenCalledTimes(1);
      s.chain.lose();
      expect(await s.worker.run(s.goal.jobId, "request")).toBe("UNKNOWN");
      const restarted = createAgentRecordWorker({ pool: s.fx.db.pool("record"), signer: s.signer, rpc: s.chain.call });
      expect(await restarted.run(s.goal.jobId, "request")).toBe("FINALIZED");
      expect(s.chain.sent).toHaveLength(1);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { await s.fx.close(); }
  }, 20_000);
  it("holds unknown records and their fee reservations after bounded sends; never re-signs", async () => {
    const s = await setup();
    try {
      await queueAgentRequest(s.fx.pool, s.fx.owner, s.goal.jobId);
      s.chain.hold();
      const spy = vi.spyOn(s.signer, "sign");
      for (let i = 0; i < 5; i++) expect(await s.worker.run(s.goal.jobId, "request")).toBe("UNKNOWN");
      expect(s.chain.sent).toHaveLength(3);
      expect(new Set(s.chain.sent).size).toBe(1);
      expect(spy).toHaveBeenCalledTimes(1);
      await expect(queueAgentResponse(s.providerPool, "provider-a", s.goal.jobId)).rejects.toThrow();
      const { rows } = await s.recordPool.query("SELECT reserved_fee_lamports::text FROM aetherx.record_identities WHERE agent_id = $1", [s.fx.owner]);
      expect(rows[0].reserved_fee_lamports).toBe("10000");
      await expect(s.recordPool.query("UPDATE aetherx.agent_records SET state = 'QUEUED', signature = null WHERE job_id = $1", [s.goal.jobId])).rejects.toThrow();
      await expect(s.recordPool.query("UPDATE aetherx.agent_record_attempts SET wire_transaction = 'AAAA' WHERE job_id = $1", [s.goal.jobId])).rejects.toThrow();
    } finally { await s.fx.close(); }
  }, 20_000);
  it("rejects wrong network, fee cap, identity mismatch and role escalation before any send", async () => {
    const s = await setup();
    try {
      await expect(queueAgentRequest(s.fx.pool, "other-user", s.goal.jobId)).rejects.toThrow();
      await queueAgentRequest(s.fx.pool, s.fx.owner, s.goal.jobId);
      const wrong = createAgentRecordWorker({ pool: s.recordPool, signer: s.signer, rpc: async () => "mainnet" });
      await expect(wrong.prepare(s.goal.jobId, "request")).rejects.toThrow("Devnet");
      const expensive: JsonRpcCall = (method, params) => method === "getFeeForMessage" ? Promise.resolve({ value: 20000 }) : s.chain.call(method, params);
      await expect(createAgentRecordWorker({ pool: s.recordPool, signer: s.signer, rpc: expensive }).prepare(s.goal.jobId, "request")).rejects.toThrow("cap");
      await expect(s.fx.pool.query("SELECT * FROM aetherx.agent_record_attempts")).rejects.toThrow();
      await expect(s.providerPool.query("SELECT * FROM aetherx.agent_records")).rejects.toThrow();
      await expect(s.recordPool.query("SELECT * FROM aetherx.payment_attempts")).rejects.toThrow();
      await expect(s.recordPool.query("UPDATE aetherx.record_identities SET address = $1", [payment.address])).rejects.toThrow();
      expect(s.chain.sent).toHaveLength(0);
    } finally { await s.fx.close(); }
  }, 20_000);
  it("never broadcasts expired bytes or signs a replacement for them", async () => {
    const s = await setup();
    try {
      await queueAgentRequest(s.fx.pool, s.fx.owner, s.goal.jobId);
      const spy = vi.spyOn(s.signer, "sign");
      const expiredRpc: JsonRpcCall = (method, params) => method === "getBlockHeight" ? Promise.resolve(2000) : s.chain.call(method, params);
      const worker = createAgentRecordWorker({ pool: s.recordPool, signer: s.signer, rpc: expiredRpc });
      expect(await worker.run(s.goal.jobId, "request")).toBe("UNKNOWN");
      expect(await worker.run(s.goal.jobId, "request")).toBe("UNKNOWN");
      expect(s.chain.sent).toHaveLength(0);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { await s.fx.close(); }
  }, 20_000);
  it("keeps a timed-out send unknown and accounts a finalized failure fee only once", async () => {
    const s = await setup();
    try {
      await queueAgentRequest(s.fx.pool, s.fx.owner, s.goal.jobId);
      const timeoutRpc: JsonRpcCall = (method, params) => method === "sendTransaction"
        ? new Promise(() => {}) : s.chain.call(method, params);
      const stalled = createAgentRecordWorker({ pool: s.recordPool, signer: s.signer, rpc: timeoutRpc, rpcTimeoutMs: 25 });
      expect(await stalled.run(s.goal.jobId, "request")).toBe("UNKNOWN");
      const failedRpc: JsonRpcCall = async (method, params) => {
        const result = await s.chain.call(method, params);
        if (method === "getTransaction" && result && typeof result === "object" && "transaction" in result) {
          const value = result as ReturnType<typeof answer>;
          return { ...value, meta: { ...value.meta, err: "injected failure" } };
        }
        return result;
      };
      const failed = createAgentRecordWorker({ pool: s.recordPool, signer: s.signer, rpc: failedRpc });
      expect(await failed.run(s.goal.jobId, "request")).toBe("FAILED");
      expect(await failed.run(s.goal.jobId, "request")).toBe("FAILED");
      const { rows } = await s.recordPool.query(`SELECT reserved_fee_lamports::text, spent_fee_lamports::text
        FROM aetherx.record_identities WHERE agent_id = $1`, [s.fx.owner]);
      expect(rows[0]).toEqual({ reserved_fee_lamports: "0", spent_fee_lamports: "5000" });
      expect(await s.channel.request(s.goal.jobId)).toBe(false);
      expect((await s.fx.store.job(s.fx.owner, s.goal.jobId))?.signingAuthorized).toBe(false);
    } finally { await s.fx.close(); }
  }, 20_000);
});
