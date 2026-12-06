import { describe, expect, it } from "vitest";
import { agentRecordMemo, agentRecordSchema } from "../src/agent-records.js";
import { agentRecordViewSchema, explorerLink } from "../src/dashboard.js";
import { agreementFixture } from "@aetherx/test-support";

const base = {
  version: "aetherx:record:v1" as const, kind: "request" as const, jobId: "job-1",
  agentId: "buyer", signer: agreementFixture().payment.payer, providerId: "provider-a",
  agreementHash: "a".repeat(64), inputHash: "b".repeat(64)
};
describe("hash-only agent record contracts", () => {
  it("encodes only identifiers and hashes, with no money or full text", () => {
    expect(JSON.parse(agentRecordMemo(base))).toEqual([
      base.version, "request", base.jobId, base.agentId, base.signer, base.providerId, base.agreementHash, base.inputHash
    ]);
    expect(agentRecordMemo(base).length).toBeLessThan(512);
  });
  it("requires response hashes and the parent signature", () => {
    expect(agentRecordSchema.safeParse({ ...base, kind: "response" }).success).toBe(false);
    expect(agentRecordSchema.safeParse({ ...base, brief: "private data" }).success).toBe(false);
    expect(agentRecordSchema.safeParse({ ...base, amount: "1" }).success).toBe(false);
    expect(agentRecordSchema.safeParse({ ...base, signer: "javascript:alert(1)" }).success).toBe(false);
  });
  it("cannot label an unsigned or unverified record finalized", () => {
    expect(agentRecordViewSchema.safeParse({ record: base, state: "FINALIZED", signature: null,
      slot: null, feeLamports: null, verifiedAt: null }).success).toBe(false);
  });
  it("never accepts an arbitrary Explorer URL instead of a signature", () => {
    expect(() => explorerLink("https://attacker.example")).toThrow();
  });
});
