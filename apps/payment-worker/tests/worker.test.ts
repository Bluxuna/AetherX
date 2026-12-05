import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfigError } from "@aetherx/config";
import type { PinnedProvider } from "@aetherx/protocol";
import { DEVNET_GENESIS_HASH, PROTOCOL_VERSION, COMMERCE_EXTENSION, TOKEN_PROGRAM } from "@aetherx/protocol";
import { DEVNET_GENESIS_HASH_FULL } from "@aetherx/solana";
import { PaymentKeyError, createPaymentWorker } from "../src/index.js";
import { MINT, OTHER, RECIPIENT_ACCOUNT, RECIPIENT_OWNER, agreementFor, lifetime, snapshotFor, tempKeyFile, tokenAccount } from "./helpers.js";
import type { TempKey } from "./helpers.js";

let temp: TempKey;
beforeAll(() => {
  temp = tempKeyFile();
});
afterAll(() => temp.cleanup());

const RPC = "https://rpc.devnet.example.test";

function env(overrides: Record<string, string | undefined> = {}) {
  return {
    DATABASE_URL: "postgresql://worker:secret-password@127.0.0.1:5432/aetherx",
    SOLANA_NETWORK: "devnet",
    SOLANA_RPC_URL: RPC,
    SOLANA_GENESIS_HASH: DEVNET_GENESIS_HASH,
    SOLANA_TEST_MINT: MINT,
    PAYMENT_KEY_FILE: temp.path,
    ...overrides
  };
}

function provider(providerId: string, payment: { mint: string; recipientOwner: string; recipientTokenAccount: string }): PinnedProvider {
  return {
    providerId, endpoint: `https://${providerId}.example/a2a`,
    publicKeyPem: "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n",
    protocolVersion: PROTOCOL_VERSION, extension: COMMERCE_EXTENSION, serviceId: "product-content",
    outputSchemaVersion: "product-content:v1", acceptanceRules: "bounded-bilingual-content:v1",
    payment: { network: "devnet", genesisHash: DEVNET_GENESIS_HASH, tokenProgram: TOKEN_PROGRAM, decimals: 6, ...payment }
  };
}

const providers = [
  provider("provider-a", { mint: MINT, recipientOwner: RECIPIENT_OWNER, recipientTokenAccount: RECIPIENT_ACCOUNT }),
  provider("provider-b", { mint: OTHER, recipientOwner: OTHER, recipientTokenAccount: OTHER })
];

describe("S3-03 payment worker assembly", () => {
  it("loads its key from PAYMENT_KEY_FILE and approves only registry recipients for the configured mint", async () => {
    const worker = await createPaymentWorker(env(), { providers, minPayerLamports: 5_000_000n });
    expect(worker.signer.address).toBe(temp.address);
    const snapshot = snapshotFor(temp.address);
    await expect(worker.signer.signSettlement({
      agreement: agreementFor(temp.address, { paymentExpiry: "2099-01-01T00:00:00Z", recipientOwner: RECIPIENT_OWNER, recipientTokenAccount: RECIPIENT_ACCOUNT }),
      lifetime, snapshot
    })).resolves.toMatchObject({ lastValidBlockHeight: 1_000n });
    // provider-b uses another mint, so its recipient is not an approved destination even
    // when the chain shows a valid token account for it.
    await expect(worker.signer.signSettlement({
      agreement: agreementFor(temp.address, { paymentExpiry: "2099-01-01T00:00:00Z", recipientOwner: OTHER, recipientTokenAccount: OTHER }),
      lifetime, snapshot: snapshotFor(temp.address, { destination: tokenAccount(OTHER, 0n) })
    })).rejects.toThrow(/is not approved/);
  });

  it("refuses configuration meant for other processes and missing or invalid key paths", async () => {
    const options = { providers, minPayerLamports: 5_000_000n };
    await expect(createPaymentWorker(env({ OPENAI_API_KEY: "sk-test" }), options)).rejects.toThrow(ConfigError);
    await expect(createPaymentWorker(env({ DEMO_CREDENTIAL: "x".repeat(20) }), options)).rejects.toThrow(ConfigError);
    await expect(createPaymentWorker(env({ PAYMENT_KEY_FILE: undefined }), options)).rejects.toThrow(ConfigError);
    await expect(createPaymentWorker(env({ PAYMENT_KEY_FILE: "relative/key.json" }), options)).rejects.toThrow(ConfigError);
    await expect(createPaymentWorker(env({ SOLANA_RPC_URL: "https://api.mainnet-beta.solana.com" }), options)).rejects.toThrow(ConfigError);
    await expect(createPaymentWorker(env({ PAYMENT_KEY_FILE: `${temp.dir}/missing.json` }), options)).rejects.toThrow(PaymentKeyError);
  });

  it("reads snapshots only from the configured RPC and stops on a non-Devnet genesis", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { id: number };
      expect(String(url)).toBe(RPC);
      return Response.json({ jsonrpc: "2.0", id: body.id, result: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" });
    });
    const worker = await createPaymentWorker(env(), { providers, minPayerLamports: 5_000_000n, fetch: fetchImpl });
    const snapshot = await worker.readSnapshot(agreementFor(temp.address).payment);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(snapshot.genesisHash).not.toBe(DEVNET_GENESIS_HASH_FULL);
    expect(snapshot.payer).toBeNull();
  });

  it("exposes only the narrow signer and the snapshot reader", async () => {
    const worker = await createPaymentWorker(env(), { providers, minPayerLamports: 5_000_000n });
    expect(Object.keys(worker).sort()).toEqual(["readSnapshot", "signer"]);
    expect(Object.isFrozen(worker)).toBe(true);
    expect(JSON.stringify(worker)).not.toContain(temp.dir);
  });
});
