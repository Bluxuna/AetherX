/**
 * S5 deterministic database fixture only. Offers and model results are
 * synthetic. Chain evidence is injected through the worker-role persistence
 * functions; no cryptographic signing, RPC, model call or payment occurs.
 * Production code must never import this file.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  acceptAgreement, appendJobEvent, authorizeSigning, claimSettlementLease, getJob,
  persistSignedAttempt, recordOffer, recordReconciliation, recordVerifiedReceipt,
    recordResult, reserveBudget, transitionJobState, acceptTask, updateTaskState, queueAgentRequest, queueAgentResponse
} from "@aetherx/db";
import { canonicalBytes, hashAgreement, hashContentInput } from "@aetherx/protocol";
import type { Agreement, Offer } from "@aetherx/protocol";
import type { GoalInput, PolicyTerms } from "@aetherx/protocol/dashboard";
import { offerSchema } from "@aetherx/protocol/dashboard";
import { agreementFixture, offerEnvelopeFixture } from "@aetherx/test-support";
import { createTestDatabase } from "../../../packages/db/tests/test-database.js";
import { createPostgresDashboardStore } from "../src/dashboard-store.js";

const digest = (value: Record<string, unknown>) => createHash("sha256").update(canonicalBytes(value)).digest("hex");
export const fixtureCredential = "offline-dashboard-credential";
export const fixtureOwner = "demo-user";

function syntheticSignature(): string {
  // 64 synthetic bytes, not an actual signature or private key.
  const bytes = randomBytes(64);
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let value = BigInt(`0x${bytes.toString("hex")}`);
  let output = "";
  while (value > 0n) { output = alphabet[Number(value % 58n)]! + output; value /= 58n; }
  return "1".repeat(bytes.findIndex((byte) => byte !== 0)) + output;
}

export async function createDashboardFixture() {
  const db = await createTestDatabase();
  const pool = db.pool("api");
  const worker = db.pool("worker");
  const recordWorker = db.pool("record");
  const providerPool = db.pool("provider");
  const store = createPostgresDashboardStore(pool, { executionMode: "offline", coordinatorAvailable: true });
  const owner = fixtureOwner;
  const original = agreementFixture();
  await db.owner.query("INSERT INTO aetherx.users (id, display_name) VALUES ($1, 'Dashboard fixture'), ('other-user', 'Other')", [owner]);
  for (const provider of ["provider-a", "provider-b"]) {
    await db.owner.query(`INSERT INTO aetherx.agents (provider_id, endpoint, public_key_pem, mint, recipient_owner, recipient_token_account)
      VALUES ($1, $2, 'PUBLIC SYNTHETIC IDENTITY PIN', $3, $4, $5)`, [provider, `https://${provider}.example/a2a`,
      original.payment.mint, original.payment.recipientOwner, original.payment.recipientTokenAccount]);
  }
  const terms: PolicyTerms = {
    mint: original.payment.mint, allowedProviderIds: ["provider-a", "provider-b"], allowedServiceIds: ["product-content"],
    totalBudget: "1000000000", perJobCap: "5000000", feeAllowanceLamports: "50000000",
    validFrom: new Date(Date.now() - 60_000).toISOString(), validUntil: new Date(Date.now() + 86_400_000).toISOString()
  };
  await store.savePolicy(owner, "fixture-policy", terms);

  async function quote(goal: GoalInput): Promise<Agreement> {
    if (!await getJob(pool, owner, goal.jobId)) await store.create(owner, goal);
    const saved = (await getJob(pool, owner, goal.jobId))!;
    const approved = saved.request["approval"];
    const approvedOffer = approved && typeof approved === "object" && "proposedOffer" in approved ? offerSchema.parse(approved.proposedOffer) : null;
    await transitionJobState(pool, { ownerId: owner, jobId: goal.jobId, from: "REQUESTED", to: "QUOTING" });
    const agreement: Agreement = {
      ...original, ...(approvedOffer ?? {}), jobId: goal.jobId, buyerId: owner, productId: goal.productId,
      agreementNonce: randomBytes(32).toString("hex"),
      inputHash: hashContentInput({ serviceId: "product-content", outputSchemaVersion: "product-content:v1", productId: goal.productId, brief: goal.brief }),
      deliveryDeadline: new Date(Date.now() + 3600_000).toISOString().slice(0, 19) + "Z",
      payment: approvedOffer?.payment ?? { ...original.payment, paymentExpiry: new Date(Date.now() + 7200_000).toISOString().slice(0, 19) + "Z" }
    };
    const { protocolVersion: _protocolVersion, agreementNonce: _agreementNonce, ...base } = agreement;
    void _protocolVersion; void _agreementNonce;
    for (const [providerId, amount] of [["provider-a", base.payment.amount], ["provider-b", (BigInt(base.payment.amount) + 500000n).toString()]] as const) {
      const offer: Offer = { ...base, providerId, payment: { ...base.payment, amount } };
      const envelope = {
        ...offerEnvelopeFixture(), jobId: goal.jobId, senderId: providerId, recipientId: owner, offerVersion: offer.offerVersion,
        messageId: `quote-${randomBytes(8).toString("hex")}`, nonce: randomBytes(32).toString("hex"), payload: offer
      };
      const recorded = await recordOffer(pool, { ownerId: owner, envelope, envelopeHash: digest(envelope) });
      if (recorded.status === "refused") throw new Error(recorded.reason);
      await appendJobEvent(pool, goal.jobId, "OFFER_RECEIVED", { providerId, amount, offerVersion: 1 });
    }
    return agreement;
  }

  async function accept(goal: GoalInput): Promise<Agreement> {
    const agreement = await quote(goal);
    const job = await getJob(pool, owner, goal.jobId);
    const snapshot = hashAgreement(agreement);
    const result = await acceptAgreement(pool, { ownerId: owner, jobId: goal.jobId,
      expectedRevision: job!.revision, agreementBytes: snapshot.bytes, agreementHash: snapshot.hash,
      providerId: agreement.providerId, amount: agreement.payment.amount });
    if (result.status === "refused") throw new Error(result.reason);
    await appendJobEvent(pool, goal.jobId, "OFFER_SELECTED", { providerId: agreement.providerId, reason: "Cheapest of two configured eligible fixture offers" });
    return agreement;
  }

  async function propose(goal: GoalInput, changedRecipient = false): Promise<Agreement> {
    const agreement = await accept(goal);
    const { protocolVersion: _protocolVersion, agreementNonce: _agreementNonce, ...offer } = agreement;
    void _protocolVersion; void _agreementNonce;
    const proposedOffer = {
      ...offer, offerVersion: 2,
      payment: { ...offer.payment, amount: "4000000",
        ...(changedRecipient ? { recipientTokenAccount: "11111111111111111111111111111116" } : {}) }
    };
    await appendJobEvent(pool, goal.jobId, "APPROVAL_REQUIRED", {
      reason: changedRecipient ? "Recipient changed after acceptance" : "Price changed after acceptance",
      proposedOffer
    });
    return agreement;
  }

  async function finish(goal: GoalInput, outcome: "finalized" | "confirmed" | "unknown" | "pending" | "failed" = "finalized"): Promise<void> {
    const agreement = await accept(goal);
    // Public synthetic identity pins only. These are not wallets or signing keys.
    await db.owner.query(`INSERT INTO aetherx.record_identities(agent_id, address, kind, max_fee_lamports, fee_allowance_lamports)
      VALUES ($1,'11111111111111111111111111111111','coordinator',10000,1000000000),
        ('provider-a','SysvarRent111111111111111111111111111111111','provider',10000,1000000000)
      ON CONFLICT DO NOTHING`, [owner]);
    await queueAgentRequest(pool, owner, goal.jobId);
    async function syntheticRecord(kind: "request" | "response"): Promise<void> {
      const signature = syntheticSignature();
      await recordWorker.query(`INSERT INTO aetherx.agent_record_attempts
        (job_id, kind, signature, wire_transaction, blockhash, last_valid_block_height, fee_reserved)
        VALUES ($1,$2,$3,'AAAA',$4,1000,10000)`, [goal.jobId, kind, signature, original.payment.payer]);
      await recordWorker.query("UPDATE aetherx.agent_records SET state = 'SIGNED', signature = $3 WHERE job_id = $1 AND kind = $2",
        [goal.jobId, kind, signature]);
      await recordWorker.query(`UPDATE aetherx.agent_records SET state = 'FINALIZED', slot = 4000, fee_lamports = 5000, verified_at = now()
        WHERE job_id = $1 AND kind = $2`, [goal.jobId, kind]);
    }
    await syntheticRecord("request");
    const reserved = await reserveBudget(pool, owner, goal.jobId);
    if (reserved.status === "refused") throw new Error(reserved.reason);
    const delivery = { jobId: goal.jobId, providerId: agreement.providerId, offerVersion: agreement.offerVersion,
      agreementHash: hashAgreement(agreement).hash, inputHash: agreement.inputHash, outputSchemaVersion: agreement.outputSchemaVersion,
      result: { productId: goal.productId, ka: "ლურჯი ხელნაკეთი კერამიკული ჭიქა.",
        en: "Blue handmade ceramic mug. <img src=x onerror=alert('unsafe')>" } };
    await acceptTask(providerPool, { providerId: agreement.providerId, jobId: goal.jobId, taskId: `task-${goal.jobId}`,
      requestDigest: delivery.agreementHash });
    await updateTaskState(providerPool, { providerId: agreement.providerId, taskId: `task-${goal.jobId}`,
      from: "SUBMITTED", to: "COMPLETED", result: delivery });
    await queueAgentResponse(providerPool, agreement.providerId, goal.jobId);
    await syntheticRecord("response");
    const recorded = await recordResult(pool, {
      ownerId: owner, jobId: goal.jobId, delivery, deliveryDigest: digest(delivery),
      outcome: { accepted: true, result: delivery.result }
    });
    if (recorded.status !== "validated") throw new Error("Fixture result was not validated");
    const signing = await authorizeSigning(pool, owner, goal.jobId);
    if (signing.status === "refused") throw new Error(signing.reason);
    await settleAgreement(agreement, signing.intentId, outcome);
  }

  async function settleAgreement(agreement: Agreement, intentId: string,
    outcome: "finalized" | "confirmed" | "unknown" | "pending" | "failed"): Promise<void> {
    if (outcome === "pending") return;
    const lease = await claimSettlementLease(worker, { intentId, owner: "fixture-worker", durationMs: 60_000 });
    if (!lease) throw new Error("Missing fixture lease");
    const attempt = await persistSignedAttempt(worker, lease, {
      agreementHash: hashAgreement(agreement).hash, signature: syntheticSignature(), wireTransaction: "AAAA",
      blockhash: original.payment.payer, lastValidBlockHeight: 1000n
    });
    if (outcome === "unknown") {
      await recordReconciliation(worker, lease, attempt.id, "not-found-after-expiry", { fixture: true });
      return;
    }
    if (outcome === "failed") {
      await recordReconciliation(worker, lease, attempt.id, "finalized-failure", { outcome: "finalized-failure", fixture: true });
      const { releaseReservation } = await import("@aetherx/db");
      await releaseReservation(pool, owner, agreement.jobId, "PAYMENT_FAILED");
      return;
    }
    await recordReconciliation(worker, lease, attempt.id, outcome === "finalized" ? "finalized-success" : "confirmed-success", { fixture: true });
    await recordVerifiedReceipt(worker, lease, {
      attemptId: attempt.id, signature: attempt.signature, commitment: outcome, slot: 4000n,
      blockTime: new Date(), agreementHash: hashAgreement(agreement).hash, amount: agreement.payment.amount,
      mint: agreement.payment.mint, sourceTokenAccount: agreement.payment.sourceTokenAccount,
      recipientTokenAccount: agreement.payment.recipientTokenAccount, feeLamports: 5000n
    });
  }

  /** Synthetic settlement only, after the automatic workflow's own authorization. */
  async function settle(jobId: string): Promise<void> {
    const job = await getJob(pool, owner, jobId);
    if (!job || job.state !== "PAYMENT_PENDING" || !job.agreementBytes) return;
    const { rows } = await pool.query<{ id: string }>(
      `SELECT i.id::text FROM aetherx.payment_intents i WHERE i.job_id = $1
        AND NOT EXISTS (SELECT 1 FROM aetherx.payment_attempts a WHERE a.intent_id = i.id)`, [jobId]);
    if (!rows[0]) return; // Unknown/existing attempts are never replaced.
    const agreement = hashAgreement(JSON.parse(job.agreementBytes.toString("utf8"))).agreement;
    await settleAgreement(agreement, rows[0].id, "finalized");
  }
  return { db, pool, worker, store, terms, owner, quote, accept, propose, finish, settle, close: () => db.drop() };
}
