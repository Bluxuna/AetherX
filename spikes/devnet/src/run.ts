/**
 * S0-08 spike: one checked test-token transfer on Solana Devnet with an
 * agreement-reference memo, then independent verification over JSON-RPC.
 *
 * `SPIKE_NETWORK=local` runs the identical flow against a local
 * `solana-test-validator` on loopback. That rehearsal is labelled in the
 * report and is never S0-08 evidence.
 *
 * Devnet only. Original 6-decimal test mint created by this spike; no real
 * funds or real USDC. Keys stay in the git-ignored spikes/devnet/.env (see keys.ts). Output
 * contains only public addresses, signatures, and Explorer links.
 */
import { randomBytes } from "node:crypto";
import {
  addSignersToTransactionMessage, airdropFactory, assertIsTransactionWithBlockhashLifetime, appendTransactionMessageInstructions, createSolanaRpc,
  createSolanaRpcSubscriptions, createTransactionMessage, getBase64EncodedWireTransaction,
  getSignatureFromTransaction, lamports, pipe, sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners, address, devnet, generateKeyPairSigner
} from "@solana/kit";
import type { Address, Instruction, KeyPairSigner, Signature } from "@solana/kit";
import { getAddMemoInstruction } from "@solana-program/memo";
import { getCreateAccountInstruction } from "@solana-program/system";
import {
  TOKEN_PROGRAM_ADDRESS, findAssociatedTokenPda, getCreateAssociatedTokenIdempotentInstruction,
  getInitializeMint2Instruction, getMintSize, getMintToCheckedInstruction, getTransferCheckedInstruction
} from "@solana-program/token";
import { DEVNET_GENESIS_HASH, TOKEN_PROGRAM, hashAgreement } from "@aetherx/protocol";
import { agreementFixture } from "@aetherx/test-support";
import { loadOrCreateSigner, readState, writeState } from "./keys.js";
import { verifyTransfer } from "./verify.js";
import type { ExpectedTransfer } from "./verify.js";

/** Full Devnet genesis hash returned by `getGenesisHash`. */
const DEVNET_GENESIS_HASH_FULL = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
/** Long-established SPL Memo program; @solana-program/memo 0.16.0 defaults to a different address. */
const SPL_MEMO_PROGRAM = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const DECIMALS = 6;
const MINT_AMOUNT = 10_000_000n; // 10 test tokens
const TRANSFER_AMOUNT = "2500000"; // 2.5 test tokens, the S0-03 provider-a price
const MIN_PAYER_LAMPORTS = 50_000_000n; // 0.05 SOL
const AIRDROP_LAMPORTS = 1_000_000_000n; // 1 Devnet SOL

const LOCAL = process.env["SPIKE_NETWORK"] === "local";
if (process.env["SPIKE_NETWORK"] !== undefined && !["local", "devnet"].includes(process.env["SPIKE_NETWORK"])) {
  throw new Error("SPIKE_NETWORK must be devnet or local");
}
const rpcUrl = process.env["SOLANA_RPC_URL"] ?? (LOCAL ? "http://127.0.0.1:8899" : "https://api.devnet.solana.com");
const url = new URL(rpcUrl);
if (LOCAL ? !["127.0.0.1", "localhost"].includes(url.hostname)
  : url.protocol !== "https:" || url.hostname.includes("mainnet")) {
  throw new Error(LOCAL ? "Local mode accepts only a loopback RPC URL" : "Devnet spike requires an https Devnet RPC URL");
}
// The test validator serves WebSocket subscriptions on the RPC port + 1.
const wsUrl = LOCAL ? `ws://${url.hostname}:${Number(url.port || 8899) + 1}` : rpcUrl.replace(/^https:/, "wss:");
// `devnet()` only brands the URL type for Kit's airdrop/send helpers; local mode is checked above.
const rpc = createSolanaRpc(devnet(rpcUrl));
const rpcSubscriptions = createSolanaRpcSubscriptions(devnet(wsUrl));
const sendAndConfirm = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions });
const checks: { name: string; passed: boolean; detail: string }[] = [];
const explorer = (kind: "tx" | "address", id: string) => LOCAL
  ? `https://explorer.solana.com/${kind}/${id}?cluster=custom&customUrl=${encodeURIComponent(url.origin)}`
  : `https://explorer.solana.com/${kind}/${id}?cluster=devnet`;

function isoSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
}

async function signed(payer: KeyPairSigner, instructions: Instruction[], extraSigners: KeyPairSigner[] = []) {
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) => addSignersToTransactionMessage(extraSigners, m)
  );
  const transaction = await signTransactionMessageWithSigners(message);
  assertIsTransactionWithBlockhashLifetime(transaction);
  return transaction;
}

async function send(payer: KeyPairSigner, instructions: Instruction[], extraSigners: KeyPairSigner[] = []): Promise<Signature> {
  const transaction = await signed(payer, instructions, extraSigners);
  await sendAndConfirm(transaction, { commitment: "confirmed" });
  return getSignatureFromTransaction(transaction);
}

async function waitFinalized(signature: Signature): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const { value } = await rpc.getSignatureStatuses([signature]).send();
    if (value[0]?.err) throw new Error("Transaction failed");
    if (value[0]?.confirmationStatus === "finalized") return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("Not finalized within 120 s; outcome unknown, do not resend");
}

async function main(): Promise<void> {
  // 1. Network identity.
  const genesis = await rpc.getGenesisHash().send();
  if (LOCAL) {
    check("RPC is a local test validator, not Devnet", genesis !== DEVNET_GENESIS_HASH_FULL,
      `local genesis ${genesis}; agreement still carries the Devnet constant, so this run is a rehearsal only`);
  } else {
    check("RPC is Solana Devnet", genesis === DEVNET_GENESIS_HASH_FULL && genesis.startsWith(DEVNET_GENESIS_HASH),
      `getGenesisHash ${genesis}; protocol constant ${DEVNET_GENESIS_HASH} is its 32-character prefix`);
    if (genesis !== DEVNET_GENESIS_HASH_FULL) throw new Error("Not Devnet; stopping before any key use");
  }

  // 2. Keys from the git-ignored spikes/devnet/.env (separate local-rehearsal keys and state).
  const network = LOCAL ? "LOCALNET" : "DEVNET";
  const payer = await loadOrCreateSigner(network, "payer");
  const recipient = await loadOrCreateSigner(network, "recipient");

  // 3. Devnet SOL for fees and rent.
  let balance = (await rpc.getBalance(payer.signer.address, { commitment: "confirmed" }).send()).value;
  if (balance < MIN_PAYER_LAMPORTS) {
    try {
      await airdropFactory({ rpc, rpcSubscriptions })({
        recipientAddress: payer.signer.address, lamports: lamports(AIRDROP_LAMPORTS), commitment: "confirmed"
      });
      balance = (await rpc.getBalance(payer.signer.address, { commitment: "confirmed" }).send()).value;
    } catch (error) {
      process.stderr.write(`Airdrop failed (${String(error).slice(0, 160)}).\n` +
        `Fund this Devnet address with test SOL at https://faucet.solana.com and rerun:\n${payer.signer.address}\n`);
      process.exitCode = 2;
      return;
    }
  }
  check(LOCAL ? "payer funded with local test SOL" : "payer funded with Devnet SOL", balance >= MIN_PAYER_LAMPORTS, `${balance} lamports`);

  // 4. Original test mint and token accounts (once).
  const state = readState(network);
  let mint: Address;
  const existing = state.mint ? (await rpc.getAccountInfo(address(state.mint), { encoding: "base64" }).send()).value : null;
  if (state.mint && existing) {
    mint = address(state.mint);
  } else {
    const mintSigner = await generateKeyPairSigner();
    mint = mintSigner.address;
    const rent = await rpc.getMinimumBalanceForRentExemption(BigInt(getMintSize())).send();
    const [payerAta] = await findAssociatedTokenPda({ owner: payer.signer.address, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
    const [newRecipientAta] = await findAssociatedTokenPda({ owner: recipient.signer.address, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
    const setup = await send(payer.signer, [
      getCreateAccountInstruction({
        payer: payer.signer, newAccount: mintSigner, lamports: rent, space: getMintSize(), programAddress: TOKEN_PROGRAM_ADDRESS
      }),
      getInitializeMint2Instruction({ mint, decimals: DECIMALS, mintAuthority: payer.signer.address, freezeAuthority: null }),
      getCreateAssociatedTokenIdempotentInstruction({ payer: payer.signer, ata: payerAta, owner: payer.signer.address, mint }),
      getCreateAssociatedTokenIdempotentInstruction({ payer: payer.signer, ata: newRecipientAta, owner: recipient.signer.address, mint }),
      getMintToCheckedInstruction({ mint, token: payerAta, mintAuthority: payer.signer, amount: MINT_AMOUNT, decimals: DECIMALS })
    ]);
    state.mint = mint;
    state.setupSignature = setup;
    writeState(network, state);
  }
  const [sourceAta] = await findAssociatedTokenPda({ owner: payer.signer.address, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  const [recipientAta] = await findAssociatedTokenPda({ owner: recipient.signer.address, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });

  // 5. Agreement with the real Devnet terms; memo carries only its hash.
  const now = Date.now();
  const base = agreementFixture();
  const { agreement, hash } = hashAgreement({
    ...base,
    agreementNonce: randomBytes(32).toString("hex"),
    jobId: `devnet-spike-${now}`,
    deliveryDeadline: isoSeconds(now + 300_000),
    payment: {
      ...base.payment,
      mint, decimals: DECIMALS, payer: payer.signer.address, sourceTokenAccount: sourceAta,
      recipientOwner: recipient.signer.address, recipientTokenAccount: recipientAta,
      amount: TRANSFER_AMOUNT, paymentExpiry: isoSeconds(now + 600_000)
    }
  });
  const memo = `aetherx:v1:${hash}`;

  // Narrow transaction: exactly one checked transfer and one memo.
  const transferInstructions = (decimals: number): Instruction[] => [
    getTransferCheckedInstruction({
      source: sourceAta, mint, destination: recipientAta, authority: payer.signer,
      amount: BigInt(agreement.payment.amount), decimals
    }),
    getAddMemoInstruction({ memo }, { programAddress: SPL_MEMO_PROGRAM })
  ];

  // 6. Negative pre-check: wrong decimals must fail in simulation (nothing sent).
  const wrong = await signed(payer.signer, transferInstructions(DECIMALS - 1));
  const simulation = await rpc.simulateTransaction(getBase64EncodedWireTransaction(wrong), {
    encoding: "base64", commitment: "confirmed"
  }).send();
  check("transfer with wrong decimals rejected in simulation", simulation.value.err !== null,
    `simulation error ${JSON.stringify(simulation.value.err, (_k, v) => typeof v === "bigint" ? v.toString() : v)}`);

  // 7. The real transfer.
  const signature = await send(payer.signer, transferInstructions(DECIMALS));
  await waitFinalized(signature);

  // 8. Independent verification at finalized commitment.
  const expected: ExpectedTransfer = {
    signature, genesisHash: genesis, tokenProgram: TOKEN_PROGRAM, mint, decimals: DECIMALS,
    authority: payer.signer.address, source: sourceAta, destination: recipientAta,
    recipientOwner: recipient.signer.address, amount: agreement.payment.amount, memo,
    memoProgram: SPL_MEMO_PROGRAM
  };
  const result = await verifyTransfer(rpcUrl, expected);
  check("transfer verified at finalized commitment", result.failures.length === 0,
    result.failures.length ? result.failures.join("; ") : `slot ${result.slot}, fee ${result.feeLamports} lamports`);
  const wrongAmount = await verifyTransfer(rpcUrl, { ...expected, amount: "2500001" });
  check("verifier rejects a different expected amount", wrongAmount.failures.length > 0, wrongAmount.failures.join("; "));
  const wrongMemo = await verifyTransfer(rpcUrl, { ...expected, memo: `aetherx:v1:${"0".repeat(64)}` });
  check("verifier rejects a different agreement memo", wrongMemo.failures.length > 0, wrongMemo.failures.join("; "));

  process.stdout.write(`${JSON.stringify({
    network: LOCAL ? "localnet rehearsal (solana-test-validator) — NOT S0-08 evidence" : "devnet",
    genesisHash: genesis, rpc: url.origin,
    payer: payer.signer.address, payerCreated: payer.created,
    recipientOwner: recipient.signer.address, recipientCreated: recipient.created,
    mint, decimals: DECIMALS, sourceTokenAccount: sourceAta, recipientTokenAccount: recipientAta,
    mintSetupSignature: state.setupSignature,
    agreementJobId: agreement.jobId, agreementHash: hash, memo, amount: agreement.payment.amount,
    transferSignature: signature, slot: result.slot,
    explorer: { transfer: explorer("tx", signature), mint: explorer("address", mint) },
    checks
  }, null, 2)}\n`);
  if (checks.some((c) => !c.passed)) process.exitCode = 1;
}

function check(name: string, passed: boolean, detail: string): void {
  checks.push({ name, passed, detail });
}

try {
  await main();
} catch (error) {
  process.stderr.write(`Spike stopped: ${String(error)}\n`);
  process.exitCode = 1;
}
