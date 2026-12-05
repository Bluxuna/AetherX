import { generateKeyPairSync } from "node:crypto";
import process from "node:process";
import {
  COMMERCE_EXTENSION, createProviderRegistry, PROTOCOL_VERSION, signEnvelope
} from "@aetherx/protocol";
import { selectOffer } from "../../apps/api/dist/offer-selection.js";
import { acceptSelectedOffer } from "../../apps/api/dist/acceptance.js";
import { providerRegistryFixture, selectionScenarioFixture } from "./dist/index.js";

const scenario = process.argv[2] ?? "success";
if (!["success", "no-offers", "changed-terms", "wrong-signature"].includes(scenario)) {
  process.stderr.write("Usage: node packages/test-support/demo-agreements.mjs [success|no-offers|changed-terms|wrong-signature]\n");
  process.exitCode = 1;
} else {
  const now = new Date();
  now.setUTCMilliseconds(0);
  const fixture = selectionScenarioFixture(now);
  const keys = [generateKeyPairSync("ed25519"), generateKeyPairSync("ed25519")];
  const registry = createProviderRegistry(providerRegistryFixture(
    keys[0].publicKey.export({ type: "spki", format: "pem" }).toString(),
    keys[1].publicKey.export({ type: "spki", format: "pem" }).toString()
  ));
  const responses = fixture.offers.map((offer, index) => ({
    providerId: offer.providerId,
    expectedOfferVersion: offer.offerVersion,
    raw: JSON.stringify(signEnvelope({
      protocolVersion: PROTOCOL_VERSION,
      extension: COMMERCE_EXTENSION,
      messageId: `offer-message-${index}`,
      senderId: offer.providerId,
      recipientId: fixture.request.buyerId,
      jobId: fixture.request.jobId,
      offerVersion: offer.offerVersion,
      issuedAt: fixture.issuedAt,
      expiresAt: fixture.envelopeExpiry,
      nonce: String(index + 1).repeat(64),
      kind: "OFFER",
      payload: offer
    }, keys[scenario === "wrong-signature" && index === 0 ? 1 : index].privateKey))
  }));
  const input = {
    request: fixture.request,
    policy: {
      ...fixture.policy,
      availableBudget: scenario === "no-offers" ? "0" : fixture.policy.availableBudget
    },
    registry, responses, now
  };
  const write = (line) => process.stdout.write(`${line}\n`);
  write("OFFLINE FIXTURE DEMO — no independent A2A processes, model, database, or payments.");
  write(`REQUESTED: ${fixture.request.productId}`);
  write("QUOTING: two signed in-process fixture offers");
  for (const offer of fixture.offers) write(`OFFER: ${offer.providerId} ${offer.payment.amount} base units`);
  const selection = selectOffer(input);
  for (const rejection of selection.rejected) write(`REJECTED: ${rejection.providerId} ${rejection.reason}`);
  if (!selection.selected) {
    write("STOPPED: no eligible offers; no acceptance or work dispatched.");
  } else {
    const acceptance = acceptSelectedOffer(input);
    write(`SELECTED: ${acceptance.agreement.providerId} — cheapest eligible offer; ordinal provider-ID tie-break`);
    write(`OFFER_ACCEPTED: ${acceptance.agreement.payment.amount} base units; version ${acceptance.agreement.offerVersion}`);
    write(`AGREEMENT_HASH: ${acceptance.agreementHash}`);
    if (scenario === "changed-terms") {
      try {
        acceptance.assertOfferMatches({
          ...selection.selected,
          payment: { ...selection.selected.payment, amount: "4000000" }
        });
        throw new Error("Demo failure: changed terms were accepted");
      } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith("Changed agreement terms")) throw error;
        write(`BLOCKED: injected price change to 4000000 — ${error.message}`);
        write(`UNCHANGED: accepted amount ${acceptance.agreement.payment.amount}; cap ${fixture.policy.perJobCap}`);
      }
    }
  }
  write("Agreement demo finished. Work dispatch and payment remain disabled.");
}
