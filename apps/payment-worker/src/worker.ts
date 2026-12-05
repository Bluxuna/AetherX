/**
 * S3-03: assembles the payment worker from validated configuration. Nothing
 * here starts a server or listens on a port: the worker has no inbound
 * endpoint. Its only outbound calls go to the configured Devnet RPC.
 */
import { loadConfig } from "@aetherx/config";
import type { Environment } from "@aetherx/config";
import type { PinnedProvider } from "@aetherx/protocol";
import { createJsonRpcCall, fetchSettlementSnapshot } from "@aetherx/solana";
import type { SettlementSnapshot } from "@aetherx/solana";
import { loadPaymentKey } from "./key.js";
import { createSettlementSigner } from "./signer.js";
import type { SettlementSigner } from "./signer.js";

export interface PaymentWorkerOptions {
  /** Pinned providers; their payment recipients are the only approved destinations. */
  providers: readonly PinnedProvider[];
  /** Fee reserve the payer must keep, in lamports (TB-6). */
  minPayerLamports: bigint;
  /** Injected in tests; defaults to global fetch. */
  fetch?: typeof fetch;
}

export interface PaymentWorker {
  readonly signer: SettlementSigner;
  /** Reads the accounts a settlement touches from the configured RPC. */
  readSnapshot(terms: unknown): Promise<SettlementSnapshot>;
}

/** Validates the payment-worker profile, loads the key, and binds the policy. */
export async function createPaymentWorker(env: Environment, options: PaymentWorkerOptions): Promise<PaymentWorker> {
  const config = loadConfig("payment-worker", env);
  const key = await loadPaymentKey(config.PAYMENT_KEY_FILE);
  const approvedDestinations = options.providers
    .filter((p) => p.payment.mint === config.SOLANA_TEST_MINT)
    .map((p) => ({ recipientOwner: p.payment.recipientOwner, recipientTokenAccount: p.payment.recipientTokenAccount }));
  const signer = createSettlementSigner(key, {
    allowedMint: config.SOLANA_TEST_MINT,
    approvedDestinations,
    minPayerLamports: options.minPayerLamports
  });
  const call = createJsonRpcCall(config.SOLANA_RPC_URL, options.fetch ? { fetch: options.fetch } : {});
  return Object.freeze({ signer, readSnapshot: (terms: unknown) => fetchSettlementSnapshot(call, terms) });
}
