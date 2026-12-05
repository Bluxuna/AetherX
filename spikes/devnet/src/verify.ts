/**
 * Independent receipt check for the S0-08 spike. Uses plain JSON-RPC (not the
 * Kit client that built the transaction) and reads the finalized transaction.
 * A signature, balance, or send response alone is never treated as proof.
 */

export interface ExpectedTransfer {
  signature: string;
  genesisHash: string;
  tokenProgram: string;
  mint: string;
  decimals: number;
  authority: string;
  source: string;
  destination: string;
  recipientOwner: string;
  amount: string;
  memo: string;
  memoProgram: string;
}

interface ParsedInstruction {
  programId?: string;
  program?: string;
  parsed?: unknown;
}

interface TokenBalance {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string; decimals: number };
}

async function call<T>(rpcUrl: string, method: string, params: unknown[]): Promise<T> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  const body = await response.json() as { result?: T; error?: unknown };
  if (body.error !== undefined) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result as T;
}

function amountAt(balances: TokenBalance[] | undefined, index: number): bigint {
  const entry = balances?.find((b) => b.accountIndex === index);
  return entry ? BigInt(entry.uiTokenAmount.amount) : 0n;
}

export async function verifyTransfer(
  rpcUrl: string, e: ExpectedTransfer
): Promise<{ failures: string[]; slot?: number; feeLamports?: number }> {
  const failures: string[] = [];
  const fail = (message: string) => failures.push(message);

  const genesis = await call<string>(rpcUrl, "getGenesisHash", []);
  if (genesis !== e.genesisHash) fail(`network genesis ${genesis}`);

  const tx = await call<{
    slot: number;
    meta: { err: unknown; fee: number; innerInstructions?: unknown[];
      preTokenBalances?: TokenBalance[]; postTokenBalances?: TokenBalance[] } | null;
    transaction: { signatures: string[]; message: {
      accountKeys: { pubkey: string; signer: boolean }[]; instructions: ParsedInstruction[] } };
  } | null>(rpcUrl, "getTransaction", [e.signature, {
    encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 0
  }]);
  if (!tx) return { failures: ["transaction not found at finalized commitment"] };
  if (!tx.meta) fail("missing transaction metadata");
  else if (tx.meta.err !== null) fail(`execution error ${JSON.stringify(tx.meta.err)}`);
  if (tx.transaction.signatures[0] !== e.signature) fail("signature mismatch");

  const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey);
  if (keys[0] !== e.authority) fail(`fee payer ${keys[0]}`);

  const instructions = tx.transaction.message.instructions;
  if (instructions.length !== 2) fail(`expected exactly 2 instructions, found ${instructions.length}`);
  if ((tx.meta?.innerInstructions ?? []).length !== 0) fail("unexpected inner instructions");

  const transfer = instructions.find((i) => i.programId === e.tokenProgram);
  const parsed = transfer?.parsed as { type?: string; info?: Record<string, unknown> } | undefined;
  const info = parsed?.info ?? {};
  const tokenAmount = info["tokenAmount"] as { amount?: string; decimals?: number } | undefined;
  if (parsed?.type !== "transferChecked") fail(`token instruction ${parsed?.type ?? "missing"}`);
  if (info["mint"] !== e.mint) fail(`mint ${String(info["mint"])}`);
  if (info["source"] !== e.source) fail(`source ${String(info["source"])}`);
  if (info["destination"] !== e.destination) fail(`destination ${String(info["destination"])}`);
  if (info["authority"] !== e.authority) fail(`authority ${String(info["authority"])}`);
  if (tokenAmount?.amount !== e.amount) fail(`amount ${tokenAmount?.amount}`);
  if (tokenAmount?.decimals !== e.decimals) fail(`decimals ${tokenAmount?.decimals}`);

  const memo = instructions.find((i) => i.programId === e.memoProgram);
  if (memo?.parsed !== e.memo) fail(`memo ${JSON.stringify(memo?.parsed)}`);

  const destinationIndex = keys.indexOf(e.destination);
  const post = tx.meta?.postTokenBalances?.find((b) => b.accountIndex === destinationIndex);
  if (destinationIndex < 0 || !post) fail("destination token balance missing");
  else {
    if (post.mint !== e.mint) fail(`destination balance mint ${post.mint}`);
    if (post.owner !== e.recipientOwner) fail(`destination owner ${post.owner}`);
    const delta = amountAt(tx.meta?.postTokenBalances, destinationIndex) - amountAt(tx.meta?.preTokenBalances, destinationIndex);
    if (delta !== BigInt(e.amount)) fail(`destination received ${delta}`);
  }

  return { failures, slot: tx.slot, ...(tx.meta ? { feeLamports: tx.meta.fee } : {}) };
}
