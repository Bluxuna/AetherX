import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashAgreement } from "@aetherx/protocol";
import { SettlementCheckError, compileSettlementMessage } from "@aetherx/solana";
import {
  getBase58Encoder, getBase64Encoder, getPublicKeyFromAddress, getTransactionDecoder, verifySignature
} from "@solana/kit";
import type { KeyPairSigner, SignatureBytes } from "@solana/kit";
import { createSettlementSigner, loadPaymentKey } from "../src/index.js";
import { NOW, OTHER, agreementFor, lifetime, signerPolicy, snapshotFor, tempKeyFile } from "./helpers.js";
import type { TempKey } from "./helpers.js";

let temp: TempKey;
let key: KeyPairSigner;
beforeAll(async () => {
  temp = tempKeyFile();
  key = await loadPaymentKey(temp.path);
});
afterAll(() => temp.cleanup());

const signerAt = (now = NOW) => createSettlementSigner(key, signerPolicy, () => now);

describe("S3-03 narrow settlement signing", () => {
  it("signs exactly the inspected narrow transfer and returns what S3-05 must persist", async () => {
    const agreement = agreementFor(key.address);
    const signed = await signerAt().signSettlement({ agreement, lifetime, snapshot: snapshotFor(key.address) });

    const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(signed.wireTransaction));
    const expected = compileSettlementMessage({ agreement, lifetime, now: NOW });
    expect(Uint8Array.from(transaction.messageBytes)).toEqual(expected);
    expect(Object.keys(transaction.signatures)).toEqual([key.address]);

    const signature = transaction.signatures[key.address] as SignatureBytes;
    expect(Uint8Array.from(getBase58Encoder().encode(signed.signature))).toEqual(Uint8Array.from(signature));
    const publicKey = await getPublicKeyFromAddress(key.address);
    await expect(verifySignature(publicKey, signature, transaction.messageBytes)).resolves.toBe(true);

    expect(signed.agreementHash).toBe(hashAgreement(agreement).hash);
    expect(signed.lastValidBlockHeight).toBe(1_000n);
  });

  it("produces the same signature for the same agreement and lifetime (Ed25519 is deterministic)", async () => {
    const request = { agreement: agreementFor(key.address), lifetime, snapshot: snapshotFor(key.address) };
    const [a, b] = await Promise.all([signerAt().signSettlement(request), signerAt().signSettlement(request)]);
    expect(a.signature).toBe(b.signature);
    expect(a.wireTransaction).toBe(b.wireTransaction);
  });

  it.each([
    ["a non-Devnet network", () => ({ snapshot: snapshotFor(key.address, { genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" }) })],
    ["an agreement naming another payer", () => ({ agreement: agreementFor(OTHER), snapshot: snapshotFor(OTHER) })],
    ["an unapproved destination", () => ({ agreement: agreementFor(key.address, { recipientTokenAccount: OTHER }) })],
    ["a mint other than the approved one", () => ({ agreement: agreementFor(key.address, { mint: OTHER }) })],
    ["an insufficient payer fee reserve", () => ({ snapshot: snapshotFor(key.address, { payer: null }) })],
    ["a missing destination account", () => ({ snapshot: snapshotFor(key.address, { destination: null }) })]
  ])("refuses to sign for %s", async (_name, change) => {
    const request = { agreement: agreementFor(key.address), lifetime, snapshot: snapshotFor(key.address), ...change() };
    await expect(signerAt().signSettlement(request)).rejects.toThrow(SettlementCheckError);
  });

  it("always uses the key's own address as payer, even if the policy object carries another", async () => {
    const sneaky = { ...signerPolicy, payer: OTHER } as typeof signerPolicy;
    const signer = createSettlementSigner(key, sneaky, () => NOW);
    await expect(signer.signSettlement({ agreement: agreementFor(OTHER), lifetime, snapshot: snapshotFor(OTHER) }))
      .rejects.toThrow(/is not the payment worker/);
  });

  it("uses the worker clock, so expired terms cannot be signed", async () => {
    const request = { agreement: agreementFor(key.address), lifetime, snapshot: snapshotFor(key.address) };
    await expect(signerAt(new Date("2026-12-05T15:00:00Z")).signSettlement(request)).rejects.toThrow(/expired/);
  });

  it("refuses invalid agreements and invalid blockhashes", async () => {
    const snapshot = snapshotFor(key.address);
    await expect(signerAt().signSettlement({ agreement: { ...agreementFor(key.address), protocolVersion: "2" }, lifetime, snapshot })).rejects.toThrow();
    await expect(signerAt().signSettlement({ agreement: agreementFor(key.address, { amount: "0" }), lifetime, snapshot })).rejects.toThrow();
    await expect(signerAt().signSettlement({ agreement: agreementFor(key.address), lifetime: { blockhash: "x", lastValidBlockHeight: 1n }, snapshot })).rejects.toThrow();
  });

  it("exposes no generic signing capability and no key material", () => {
    const signer = signerAt();
    expect(Object.keys(signer).sort()).toEqual(["address", "signSettlement"]);
    expect(Object.isFrozen(signer)).toBe(true);
    for (const name of ["keyPair", "signMessages", "signTransactions", "privateKey"]) expect(name in signer).toBe(false);
    expect(JSON.stringify(signer)).toBe(JSON.stringify({ address: key.address }));
  });
});
