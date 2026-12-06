/** Explicitly offline launcher. Never load model/payment/record key env files. */
import { setTimeout as pause } from "node:timers/promises";
import { createAutomaticReplyFixture } from "./automatic-fixture.js";
import { validateReplyFixtureEnvironment } from "./fixture-settings.js";

validateReplyFixtureEnvironment(process.env);
const fixture = await createAutomaticReplyFixture();
try {
  await fixture.submit();
  fixture.start();
  const deadline = Date.now() + 30_000;
  let job;
  while (Date.now() < deadline) {
    job = await fixture.fx.store.job(fixture.fx.owner, fixture.jobId);
    if (job?.agentRecords.length === 2 && job.agentRecords.every((record) => record.state === "FINALIZED") && job.signingAuthorized) break;
    await pause(25);
  }
  if (!job?.signingAuthorized || job.agentRecords.length !== 2) throw new Error("Offline automatic reply did not complete");
  console.info(JSON.stringify({
    mode: "OFFLINE SYNTHETIC — no real Devnet transactions or model calls",
    jobId: fixture.jobId, records: job.agentRecords.map((view) => ({
      kind: view.record.kind, agent: view.record.agentId, state: view.state,
      signature: view.signature, ...(view.record.kind === "response" ? { requestSignature: view.record.requestSignature } : {})
    })),
    metrics: fixture.metrics(), paymentSent: false
  }, null, 2));
} finally { await fixture.close(); }
