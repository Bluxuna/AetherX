/**
 * S6-02 unsafe result rendering. Server-side React rendering of the dashboard
 * components with hostile, schema-valid provider/model/event strings. Offline;
 * no browser, network, model or payment.
 */
import { readdirSync, readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { jobViewSchema, metadataSchema } from "@aetherx/protocol/dashboard";
import type { DashboardMetadata, JobView, ProgressEvent } from "@aetherx/protocol/dashboard";
import { agreementFixture } from "@aetherx/test-support";
import { AgentRecords } from "../src/AgentRecords.js";
import { GuidedStory } from "../src/GuidedStory.js";
import { TransactionLink } from "../src/TransactionLink.js";

const HOSTILE = `<script>alert("x")</script><img src=x onerror=alert(1)><a href="javascript:alert(2)">click</a>`;
const SIGNATURES = { request: "1".repeat(64), response: `${"1".repeat(63)}2`, receipt: `${"1".repeat(63)}3` } as const;
const EXPLORER = /^https:\/\/explorer\.solana\.com\/tx\/[1-9A-HJ-NP-Za-km-z]{64,88}\?cluster=devnet$/;

function metadata(executionMode: "offline" | "live"): DashboardMetadata {
  const { payment } = agreementFixture();
  return metadataSchema.parse({
    network: "devnet", executionMode, coordinatorAvailable: true,
    providers: [{ providerId: "provider-a", identityFingerprint: HOSTILE, mint: payment.mint,
      recipientOwner: payment.recipientOwner, recipientTokenAccount: payment.recipientTokenAccount }]
  });
}

/** A complete live job whose untrusted text fields all carry markup. Parsed by the real HTTP contract. */
function hostileJob(): JobView {
  const agreement = agreementFixture();
  const { protocolVersion: _version, agreementNonce: _nonce, ...offer } = agreement;
  void _version; void _nonce;
  const agreementHash = "ab".repeat(32);
  const common = {
    version: "aetherx:record:v1", jobId: agreement.jobId, signer: "11111111111111111111111111111112",
    providerId: agreement.providerId, agreementHash, inputHash: agreement.inputHash
  } as const;
  const verified = { state: "FINALIZED", slot: "4000", feeLamports: "5000", verifiedAt: "2026-12-06T08:00:00Z" } as const;
  return jobViewSchema.parse({
    id: agreement.jobId, policyId: "policy-1", policyRevision: 1, revision: 3, state: "PAYMENT_FINALIZED",
    providerId: agreement.providerId, agreementHash, amount: agreement.payment.amount,
    createdAt: "2026-12-06T08:00:00Z", updatedAt: "2026-12-06T08:00:00Z",
    brief: HOSTILE, productId: agreement.productId, agreement,
    offers: [{ offer, hash: "cd".repeat(32), eligible: true, reason: HOSTILE }],
    result: { content: { productId: agreement.productId, ka: HOSTILE, en: HOSTILE }, accepted: true, checks: [HOSTILE] },
    receipts: [{ network: "devnet", commitment: "finalized", signature: SIGNATURES.receipt, agreementHash,
      amount: agreement.payment.amount, mint: agreement.payment.mint, sourceTokenAccount: agreement.payment.sourceTokenAccount,
      recipientTokenAccount: agreement.payment.recipientTokenAccount, slot: "4000", feeLamports: "5000",
      verifiedAt: "2026-12-06T08:00:00Z" }],
    agentRecords: [
      { record: { ...common, kind: "request", agentId: agreement.buyerId }, signature: SIGNATURES.request, ...verified },
      { record: { ...common, kind: "response", agentId: agreement.providerId, resultHash: "ef".repeat(32),
        requestSignature: SIGNATURES.request }, signature: SIGNATURES.response, ...verified }
    ],
    reservation: { amount: agreement.payment.amount, state: "SPENT" },
    signingAuthorized: true, retryAllowed: false, approvalAllowed: false,
    proposal: null, blockReason: HOSTILE
  });
}

const events: ProgressEvent[] = [
  { seq: 1, type: "OFFER_SELECTED", payload: { reason: HOSTILE, providerId: "javascript:alert(3)" }, createdAt: "2026-12-06T08:00:00Z" }
];

/** Only real markup tags are inspected; escaped text cannot form a tag. */
function assertSafeMarkup(html: string): void {
  const tags = html.match(/<[a-zA-Z][^>]*>/g) ?? [];
  expect(tags.length).toBeGreaterThan(0);
  for (const tag of tags) {
    expect(tag).not.toMatch(/^<(script|iframe|object|embed|img|base|meta|link|form|style)\b/i);
    expect(tag).not.toMatch(/\son[a-z]+\s*=/i);
    expect(tag.toLowerCase()).not.toContain("javascript:");
  }
  for (const [, href] of html.matchAll(/\shref="([^"]*)"/g)) {
    expect(href).toMatch(/^#task=[A-Za-z0-9._:%-]+$|^https:\/\/explorer\.solana\.com\/tx\/[1-9A-HJ-NP-Za-km-z]{64,88}\?cluster=devnet$/);
  }
  for (const anchor of html.match(/<a\s[^>]*target="_blank"[^>]*>/g) ?? []) {
    expect(anchor).toContain('rel="noopener noreferrer"');
  }
}
const explorerLinks = (html: string) => [...html.matchAll(/\shref="(https:[^"]*)"/g)].map(([, href]) => href);

describe("S6-02 untrusted result, event and provider text is rendered as inert text", () => {
  beforeAll(() => {
    // Server rendering has no window; the story only asks for the reduced-motion preference.
    Object.defineProperty(globalThis, "window", {
      configurable: true, value: { matchMedia: () => ({ matches: true }) }
    });
  });
  afterAll(() => { Reflect.deleteProperty(globalThis, "window"); });

  it("escapes the validated provider answer and links only to Devnet Explorer signatures", () => {
    const html = renderToStaticMarkup(createElement(AgentRecords, { job: hostileJob(), metadata: metadata("live") }));
    expect(html).toContain('data-testid="agent-b-answer"');
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;");
    assertSafeMarkup(html);
    expect(explorerLinks(html).sort()).toEqual([SIGNATURES.request, SIGNATURES.response]
      .map((signature) => `https://explorer.solana.com/tx/${signature}?cluster=devnet`).sort());
    expect(explorerLinks(html).every((href) => EXPLORER.test(href!))).toBe(true);
  });

  it("shows no transaction link for simulated records or an invalid record binding", () => {
    const simulated = renderToStaticMarkup(createElement(AgentRecords, { job: hostileJob(), metadata: metadata("offline") }));
    expect(explorerLinks(simulated)).toEqual([]);
    assertSafeMarkup(simulated);
    const job = hostileJob();
    const misbound = { ...job, agentRecords: job.agentRecords.map((view) => ({ ...view, record: { ...view.record, providerId: "provider-b" } })) };
    const html = renderToStaticMarkup(createElement(AgentRecords, { job: misbound, metadata: metadata("live") }));
    expect(html).toContain("Record binding is invalid. No transaction link is displayed.");
    expect(explorerLinks(html)).toEqual([]);
    expect(html).not.toContain('data-testid="agent-b-answer"');
  });

  it("renders the guided story with hostile brief, offer reasons, checks, events and identity text inert", () => {
    const html = renderToStaticMarkup(createElement(GuidedStory, {
      job: hostileJob(), metadata: metadata("live"), events, connected: true, busy: false, policyId: "policy-1",
      action: async () => {}
    }));
    assertSafeMarkup(html);
    // Brief, offer reason, result check, event payload, provider fingerprint and the answer.
    expect(html.split("&lt;script&gt;").length - 1).toBeGreaterThanOrEqual(6);
    expect(html).toContain("providerId: javascript:alert(3)");
    expect(explorerLinks(html)).toContain(`https://explorer.solana.com/tx/${SIGNATURES.receipt}?cluster=devnet`);
  });

  it("renders a hostile change-approval reason and block reason as text", () => {
    const job = hostileJob();
    const { protocolVersion: _version, agreementNonce: _nonce, ...offer } = job.agreement!;
    void _version; void _nonce;
    const proposed = jobViewSchema.parse({
      ...job, state: "OFFER_ACCEPTED", receipts: [], result: null, signingAuthorized: false, reservation: null,
      proposal: { offer: { ...offer, offerVersion: 2, payment: { ...offer.payment, amount: "4000000" } }, hash: "ef".repeat(32), reason: HOSTILE }
    });
    const html = renderToStaticMarkup(createElement(GuidedStory, {
      job: proposed, metadata: metadata("live"), events: [], connected: false, busy: false, policyId: "policy-1", action: async () => {}
    }));
    expect(html).toContain("The terms changed. Do you approve?");
    assertSafeMarkup(html);
    expect(html.split("&lt;script&gt;").length - 1).toBeGreaterThanOrEqual(3);
  });

  it.each([
    "javascript:alert(1)", "https://attacker.example/tx/1", `${SIGNATURES.request}?cluster=mainnet-beta`,
    `${SIGNATURES.request}/../../evil`, "0".repeat(64), "1".repeat(100), `<img src=x onerror=alert(1)>`
  ])("fails closed instead of rendering a link for signature %s", (signature) => {
    expect(() => renderToStaticMarkup(createElement(TransactionLink, { signature, label: "View" }))).toThrow();
  });

  it("escapes a hostile link label while keeping the exact Explorer URL", () => {
    const html = renderToStaticMarkup(createElement(TransactionLink, { signature: SIGNATURES.receipt, label: HOSTILE }));
    assertSafeMarkup(html);
    expect(explorerLinks(html)).toEqual([`https://explorer.solana.com/tx/${SIGNATURES.receipt}?cluster=devnet`]);
  });

  it("uses no raw-HTML or dynamic-code sinks in dashboard source", () => {
    const directory = new URL("../src/", import.meta.url);
    const files = readdirSync(directory).filter((name) => /\.(ts|tsx)$/.test(name));
    expect(files.length).toBeGreaterThan(5);
    for (const name of files) {
      const source = readFileSync(new URL(name, directory), "utf8");
      expect(source, name).not.toMatch(/dangerouslySetInnerHTML|\.innerHTML|\.outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function\(|srcDoc/);
    }
  });
});
