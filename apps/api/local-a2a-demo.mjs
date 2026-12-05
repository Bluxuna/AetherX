import { fork } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { URL } from "node:url";
import {
  COMMERCE_EXTENSION, createProviderRegistry, hashAgreement, PROTOCOL_VERSION, signEnvelope
} from "@aetherx/protocol";
import { providerRegistryFixture, selectionScenarioFixture } from "@aetherx/test-support";
import {
  collectLocalOffers, deliverLocalFixture, fixtureMessage
} from "./dist/local-a2a.js";

const scenarios = [
  "success", "changed-terms", "no-offers", "provider-unavailable", "wrong-signature", "wrong-offer-signature"
];
const scenario = process.argv[2] ?? "success";
if (!scenarios.includes(scenario)) throw new Error(`Choose one of: ${scenarios.join(", ")}`);
const fixture = selectionScenarioFixture(new Date());
const buyer = generateKeyPairSync("ed25519");
const children = [];
const readiness = [];

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 1000);
  try {
    await exited;
  } finally {
    clearTimeout(timer);
  }
}

try {
  for (const offer of fixture.offers) {
    const token = randomBytes(32).toString("hex");
    // Do not inherit model, payment, or login secrets, or parent Node loader flags.
    const child = fork(new URL("../service-agent/dist/local-fixture-main.js", import.meta.url), {
      env: {}, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"]
    });
    children.push(child);
    const ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Fixture provider startup timed out")), 5000);
      const failed = () => {
        clearTimeout(timer);
        reject(new Error("Fixture provider exited before readiness"));
      };
      child.once("error", failed);
      child.once("exit", failed);
      child.once("message", (message) => {
        clearTimeout(timer);
        if (message.error || message.providerId !== offer.providerId || message.pid !== child.pid) {
          reject(new Error("Invalid fixture readiness"));
        } else resolve(message);
      });
      child.send({
        offer, token, buyerPublicKeyPem: buyer.publicKey.export({ type: "spki", format: "pem" }).toString()
      });
    });
    readiness.push({ ...ready, token });
  }
  const configuration = providerRegistryFixture(readiness[0].publicKeyPem, readiness[1].publicKeyPem)
    .map((provider, index) => ({ ...provider, endpoint: readiness[index].endpoint }));
  const registry = createProviderRegistry(configuration, { allowLoopbackHttp: true });
  if (scenario === "provider-unavailable") await stop(children[0]);
  const collected = await collectLocalOffers({
    request: fixture.request, policy: {
      ...fixture.policy, availableBudget: scenario === "no-offers" ? "0" : fixture.policy.availableBudget
    },
    registry, providers: readiness.map(({ providerId, token }) => ({ providerId, token })),
    buyerPrivateKey: buyer.privateKey
  });
  const report = {
    scenario, fixtureOnly: true, sdkVersion: "1.3.0", a2aVersion: "1.0",
    providers: readiness.map(({ providerId, pid, endpoint }) => ({ providerId, pid, endpoint })),
    selectedProvider: collected.acceptance?.agreement.providerId ?? null,
    eligibleOffers: collected.selection.eligible.map((offer) => ({
      providerId: offer.providerId, amount: offer.payment.amount
    })),
    unavailable: collected.unavailable, rejected: collected.selection.rejected,
    agreementHash: collected.acceptance?.agreementHash ?? null,
    delivery: null, blocked: false, paymentExecuted: false
  };
  if (scenario !== "no-offers" && !collected.acceptance) {
    throw new Error("Expected an eligible fixture offer");
  }
  if (collected.acceptance) {
    const acceptance = collected.acceptance;
    const client = collected.clients.get(acceptance.agreement.providerId);
    if (scenario === "changed-terms") {
      const changed = hashAgreement({
        ...acceptance.agreement, payment: { ...acceptance.agreement.payment, amount: "4000000" }
      });
      try {
        await deliverLocalFixture(client, {
          ...acceptance, agreement: changed.agreement, agreementHash: changed.hash
        }, registry, buyer.privateKey);
        throw new Error("Changed terms were not blocked");
      } catch (error) {
        if (error.message === "Changed terms were not blocked") throw error;
        report.blocked = true;
      }
    } else if (scenario === "wrong-signature") {
      const bad = signEnvelope({
        protocolVersion: PROTOCOL_VERSION, extension: COMMERCE_EXTENSION,
        messageId: randomUUID(), senderId: fixture.request.buyerId,
        recipientId: acceptance.agreement.providerId, jobId: fixture.request.jobId, offerVersion: 1,
        issuedAt: fixture.issuedAt, expiresAt: fixture.envelopeExpiry,
        nonce: randomBytes(32).toString("hex"), kind: "REQUEST", payload: fixture.request
      }, buyer.privateKey);
      bad.signature = "A".repeat(86);
      const result = await client.sendMessage({
        tenant: "", metadata: undefined, configuration: undefined,
        message: fixtureMessage(JSON.stringify(bad), bad.envelope.messageId)
      });
      report.blocked = !("role" in result);
      if (!report.blocked) throw new Error("Invalid incoming signature was not blocked");
    } else if (scenario === "wrong-offer-signature") {
      const { selectOffer } = await import("./dist/offer-selection.js");
      const responses = collected.selectionInput.responses.map((response) => {
        if (response.providerId !== "provider-a") return response;
        const changed = JSON.parse(response.raw);
        changed.signature = "A".repeat(86);
        return { ...response, raw: JSON.stringify(changed) };
      });
      const selection = selectOffer({ ...collected.selectionInput, responses });
      report.blocked = selection.rejected.some((entry) => entry.reason === "INVALID_AUTHENTICATION");
      report.selectedProvider = selection.selected?.providerId ?? null;
      report.agreementHash = null;
    } else {
      report.delivery = (await deliverLocalFixture(client, acceptance, registry, buyer.privateKey)).payload;
    }
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} finally {
  await Promise.all(children.map(stop));
}
