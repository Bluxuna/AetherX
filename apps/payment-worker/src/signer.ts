/**
 * S3-03: the only signing capability in AetherX. It signs nothing but the
 * narrow settlement transaction for an accepted agreement, after the network,
 * account, and byte-level checks pass. There is no method that signs arbitrary
 * bytes, messages, or transactions, and the key pair never leaves this closure.
 *
 * Signing does not broadcast. Persisting the signed bytes before any broadcast
 * (S3-05) and the durable signing authorization (S2-09) are the caller's job.
 */
import { hashAgreement } from "@aetherx/protocol";
import {
  assertNarrowSettlementMessage, assertSettlementAccounts, buildSettlementMessage
} from "@aetherx/solana";
import type { SettlementLifetime, SettlementPolicy, SettlementSnapshot } from "@aetherx/solana";
import {
  compileTransaction, getBase64EncodedWireTransaction, getSignatureFromTransaction, signTransaction
} from "@solana/kit";
import type { KeyPairSigner } from "@solana/kit";

export interface SettlementRequest {
  /** The accepted agreement exactly as authorized. */
  agreement: unknown;
  /** Recent blockhash lifetime for this attempt. */
  lifetime: SettlementLifetime;
  /** Chain state read just before signing (`fetchSettlementSnapshot`). */
  snapshot: SettlementSnapshot;
}

/** What S3-05 must persist before broadcasting. Contains no key material. */
export interface SignedSettlement {
  agreementHash: string;
  /** Base58 transaction signature (the deterministic payment identifier). */
  signature: string;
  /** Base64 wire transaction: the exact bytes to persist and later broadcast. */
  wireTransaction: string;
  lastValidBlockHeight: bigint;
}

export interface SettlementSigner {
  /** Public address of the payment key. */
  readonly address: string;
  signSettlement(request: SettlementRequest): Promise<SignedSettlement>;
}

export type SignerPolicy = Omit<SettlementPolicy, "payer">;

/**
 * Wraps the payment key. The policy payer is always the key's own address, so
 * an agreement naming another payer is refused. `now` is the worker's clock,
 * not a caller-supplied time.
 */
export function createSettlementSigner(
  key: KeyPairSigner, policy: SignerPolicy, now: () => Date = () => new Date()
): SettlementSigner {
  const keyPair = key.keyPair;
  const fullPolicy: SettlementPolicy = Object.freeze({ ...policy, payer: key.address });

  async function signSettlement(request: SettlementRequest): Promise<SignedSettlement> {
    const { agreement, hash } = hashAgreement(request.agreement);
    assertSettlementAccounts(agreement.payment, fullPolicy, request.snapshot);

    const intent = { agreement, lifetime: request.lifetime, now: now() };
    const transaction = compileTransaction(buildSettlementMessage(intent));
    // Inspect the exact bytes that will be signed, independently of how they were built.
    assertNarrowSettlementMessage(Uint8Array.from(transaction.messageBytes), intent);

    const signed = await signTransaction([keyPair], transaction);
    return {
      agreementHash: hash,
      signature: getSignatureFromTransaction(signed),
      wireTransaction: getBase64EncodedWireTransaction(signed),
      lastValidBlockHeight: request.lifetime.lastValidBlockHeight
    };
  }

  return Object.freeze({ address: key.address, signSettlement });
}
