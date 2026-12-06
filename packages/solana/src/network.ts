/**
 * S3-02: network and account checks before any settlement work. Wrong network,
 * asset, payer, destination, or account state blocks execution. Network access
 * goes through an injected JSON-RPC caller so the checks run offline in tests.
 */
import { paymentTermsSchema } from "@aetherx/protocol";
import type { Agreement } from "@aetherx/protocol";
import { AccountState, getMintDecoder, getMintSize, getTokenDecoder, getTokenSize } from "@solana-program/token";
import { DEVNET_GENESIS_HASH_FULL, SYSTEM_PROGRAM_ID, SettlementCheckError, TOKEN_PROGRAM_ID } from "./constants.js";

export type PaymentTerms = Agreement["payment"];

/** Deployment-side settlement policy. Holds addresses only, never key material. */
export interface SettlementPolicy {
  /** Address of the payment worker's signing key. */
  payer: string;
  /** The single approved test mint (`SOLANA_TEST_MINT`). */
  allowedMint: string;
  /** Destinations approved by the pinned provider registry. */
  approvedDestinations: readonly { recipientOwner: string; recipientTokenAccount: string }[];
  /** Lamports the fee payer must hold; fees are tracked apart from the token budget (TB-6). */
  minPayerLamports: bigint;
}

/** One account as read from RPC (`encoding: "base64"`). */
export interface RawAccount {
  owner: string;
  lamports: bigint;
  executable: boolean;
  data: Uint8Array;
}

/** What the chain reported for the accounts a settlement touches; `null` means not found. */
export interface SettlementSnapshot {
  genesisHash: string;
  payer: RawAccount | null;
  mint: RawAccount | null;
  source: RawAccount | null;
  destination: RawAccount | null;
}

/** Returns an error message if `genesisHash` is not Solana Devnet. */
export function checkDevnetGenesis(genesisHash: string): string | undefined {
  return genesisHash === DEVNET_GENESIS_HASH_FULL ? undefined : `network genesis ${genesisHash} is not Solana Devnet`;
}

/** Checks one SPL token account's program, size, mint, owner, and state; returns its balance when readable. */
export function checkTokenAccount(
  label: string, account: RawAccount | null, mint: string, owner: string, failures: string[]
): bigint | undefined {
  if (!account) {
    failures.push(`${label} token account does not exist`);
    return undefined;
  }
  if (account.owner !== TOKEN_PROGRAM_ID) {
    failures.push(`${label} token account is not owned by the SPL Token program`);
    return undefined;
  }
  if (account.data.length !== getTokenSize()) {
    failures.push(`${label} token account has unexpected size ${account.data.length}`);
    return undefined;
  }
  const token = getTokenDecoder().decode(account.data);
  if (token.mint !== mint) failures.push(`${label} token account holds mint ${token.mint}`);
  if (token.owner !== owner) failures.push(`${label} token account is owned by ${token.owner}`);
  if (token.state !== AccountState.Initialized) {
    failures.push(`${label} token account is ${token.state === AccountState.Frozen ? "frozen" : "uninitialized"}`);
  }
  return token.amount;
}

/**
 * Compares the agreed payment terms with policy and on-chain state. Returns
 * every failure found; an empty list means the settlement may proceed to
 * construction. Does not authorize payment by itself.
 */
export function checkSettlementAccounts(
  termsInput: unknown, policy: SettlementPolicy, snapshot: SettlementSnapshot
): string[] {
  const parsed = paymentTermsSchema.safeParse(termsInput);
  if (!parsed.success) return [`payment terms are invalid: ${parsed.error.issues.map((i) => i.message).join(", ")}`];
  const terms = parsed.data;
  const failures: string[] = [];

  const network = checkDevnetGenesis(snapshot.genesisHash);
  if (network) return [network];

  if (terms.mint !== policy.allowedMint) failures.push(`mint ${terms.mint} is not the approved test mint`);
  if (terms.payer !== policy.payer) failures.push(`payer ${terms.payer} is not the payment worker`);
  const approved = policy.approvedDestinations.some((d) =>
    d.recipientOwner === terms.recipientOwner && d.recipientTokenAccount === terms.recipientTokenAccount);
  if (!approved) failures.push(`destination ${terms.recipientTokenAccount} for ${terms.recipientOwner} is not approved`);
  if (terms.sourceTokenAccount === terms.recipientTokenAccount) failures.push("source and destination token accounts are the same");
  if (terms.payer === terms.recipientOwner) failures.push("payer and recipient owner are the same");

  const payer = snapshot.payer;
  if (!payer) failures.push("payer account does not exist");
  else {
    if (payer.owner !== SYSTEM_PROGRAM_ID || payer.executable) failures.push("payer is not an ordinary system account");
    if (payer.lamports < policy.minPayerLamports) {
      failures.push(`payer holds ${payer.lamports} lamports, below the ${policy.minPayerLamports} fee reserve`);
    }
  }

  const mint = snapshot.mint;
  if (!mint) failures.push("mint account does not exist");
  else if (mint.owner !== TOKEN_PROGRAM_ID) failures.push("mint is not owned by the SPL Token program");
  else if (mint.data.length !== getMintSize()) failures.push(`mint account has unexpected size ${mint.data.length}`);
  else {
    const decoded = getMintDecoder().decode(mint.data);
    if (!decoded.isInitialized) failures.push("mint is not initialized");
    if (decoded.decimals !== terms.decimals) failures.push(`mint has ${decoded.decimals} decimals, terms say ${terms.decimals}`);
  }

  const balance = checkTokenAccount("source", snapshot.source, terms.mint, terms.payer, failures);
  if (balance !== undefined && balance < BigInt(terms.amount)) {
    failures.push(`source balance ${balance} is below the agreed amount ${terms.amount}`);
  }
  checkTokenAccount("destination", snapshot.destination, terms.mint, terms.recipientOwner, failures);
  return failures;
}

/** Throws `SettlementCheckError` unless every check passes. */
export function assertSettlementAccounts(termsInput: unknown, policy: SettlementPolicy, snapshot: SettlementSnapshot): void {
  const failures = checkSettlementAccounts(termsInput, policy, snapshot);
  if (failures.length > 0) throw new SettlementCheckError(failures);
}

/** Minimal JSON-RPC call; inject a fake in tests. */
export type JsonRpcCall = (method: string, params: readonly unknown[]) => Promise<unknown>;

/**
 * The node answered with a JSON-RPC error object. Unlike a timeout or a
 * transport failure, this is a definite answer from that node (it still does
 * not prove what the rest of the network did).
 */
export class JsonRpcError extends Error {
  constructor(readonly method: string, readonly code: number | undefined, readonly rpcMessage: string) {
    super(`${method}: RPC error ${JSON.stringify({ code, message: rpcMessage }).slice(0, 200)}`);
    this.name = "JsonRpcError";
  }
}

const MAX_RPC_RESPONSE_BYTES = 1_048_576;

/**
 * JSON-RPC over HTTPS with a timeout, no redirects, and a response size cap.
 * The RPC URL itself is validated by `@aetherx/config`; the genesis check
 * above, not the URL, decides which network this is.
 * S6-07: a URL with embedded user:password credentials is refused up front,
 * with a value-free error, because Node's fetch echoes such a URL, password
 * included, in its error message, which CLIs and the demo script print.
 */
export function createJsonRpcCall(
  rpcUrl: string, options: { fetch?: typeof fetch; timeoutMs?: number } = {}
): JsonRpcCall {
  let parsed: URL;
  try {
    parsed = new URL(rpcUrl);
  } catch {
    throw new TypeError("RPC URL is not a valid URL");
  }
  if (parsed.username || parsed.password) throw new TypeError("RPC URL must not embed user:password credentials");
  const doFetch = options.fetch ?? fetch;
  let nextId = 1;
  return async (method, params) => {
    const id = nextId++;
    const response = await doFetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000)
    });
    if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`);
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_RPC_RESPONSE_BYTES) throw new Error(`${method}: response too large`);
    const body = JSON.parse(text) as { jsonrpc?: unknown; id?: unknown; result?: unknown; error?: unknown };
    if (body.jsonrpc !== "2.0" || body.id !== id) throw new Error(`${method}: malformed JSON-RPC response`);
    if (body.error !== undefined) {
      const error = body.error as { code?: unknown; message?: unknown } | null;
      const code = typeof error?.code === "number" && Number.isSafeInteger(error.code) ? error.code : undefined;
      const message = typeof error?.message === "string" ? error.message.slice(0, 200) : "";
      throw new JsonRpcError(method, code, message);
    }
    return body.result;
  };
}

/** Parses one `getMultipleAccounts` entry (`encoding: "base64"`); `null` means not found. Throws on anything malformed. */
export function parseAccount(value: unknown, label: string): RawAccount | null {
  if (value === null) return null;
  const v = value as { owner?: unknown; lamports?: unknown; executable?: unknown; data?: unknown };
  if (typeof v.owner !== "string" || typeof v.executable !== "boolean" ||
      typeof v.lamports !== "number" || !Number.isSafeInteger(v.lamports) || v.lamports < 0 ||
      !Array.isArray(v.data) || v.data.length !== 2 || v.data[1] !== "base64" || typeof v.data[0] !== "string") {
    throw new Error(`getMultipleAccounts: malformed ${label} account`);
  }
  return { owner: v.owner, lamports: BigInt(v.lamports), executable: v.executable, data: Buffer.from(v.data[0], "base64") };
}

/**
 * Reads the network identity first and stops there if it is not Devnet. Then
 * reads payer, mint, source, and destination in one finalized
 * `getMultipleAccounts` call so they describe the same slot.
 */
export async function fetchSettlementSnapshot(call: JsonRpcCall, termsInput: unknown): Promise<SettlementSnapshot> {
  const terms = paymentTermsSchema.parse(termsInput);
  const genesisHash = await call("getGenesisHash", []);
  if (typeof genesisHash !== "string") throw new Error("getGenesisHash: malformed response");
  const empty = { genesisHash, payer: null, mint: null, source: null, destination: null };
  if (checkDevnetGenesis(genesisHash)) return empty;

  const result = await call("getMultipleAccounts", [
    [terms.payer, terms.mint, terms.sourceTokenAccount, terms.recipientTokenAccount],
    { encoding: "base64", commitment: "finalized" }
  ]) as { value?: unknown };
  if (!Array.isArray(result?.value) || result.value.length !== 4) throw new Error("getMultipleAccounts: malformed response");
  const [payer, mint, source, destination] = result.value as unknown[];
  return {
    genesisHash,
    payer: parseAccount(payer, "payer"),
    mint: parseAccount(mint, "mint"),
    source: parseAccount(source, "source"),
    destination: parseAccount(destination, "destination")
  };
}
