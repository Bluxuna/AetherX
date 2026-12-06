/**
 * S3-01: a reproducible Devnet bootstrap. The deployment names its Devnet
 * test assets in one address-only configuration (`infra/devnet/bootstrap.json`):
 * the single approved original test mint and its decimals, the buyer (the
 * payment worker's key, also the fee payer), the provider's recipient owner,
 * and the minimum fee reserve and token balance. The token accounts are not
 * configured: they are the canonical associated token accounts, derived here.
 *
 * `checkDevnetBootstrap` proves the RPC is Devnet before anything else, reads
 * every account at finalized commitment, and reports what is ready, what is
 * wrong, and the provisioning steps that are missing. It never holds a key and
 * never sends a transaction; provisioning stays a deliberate, separate step
 * (the public Devnet RPC refuses airdrops, so SOL comes from the faucet).
 */
import { findAssociatedTokenPda, getMintDecoder, getMintSize } from "@solana-program/token";
import { address } from "@solana/kit";
import { SYSTEM_PROGRAM_ID, SettlementCheckError, TOKEN_PROGRAM_ID } from "./constants.js";
import { checkDevnetGenesis, checkTokenAccount, parseAccount } from "./network.js";
import type { JsonRpcCall } from "./network.js";

export interface DevnetBootstrapConfig {
  network: "devnet";
  /** The single approved original test mint (`SOLANA_TEST_MINT`). */
  mint: string;
  decimals: number;
  /** Buyer and fee payer: the payment worker's key address. */
  payer: string;
  /** The provider's recipient owner. */
  recipientOwner: string;
  /** Lamports the payer must hold for fees (TB-6). */
  minPayerLamports: bigint;
  /** Base units the buyer's token account must hold. */
  minSourceBalance: bigint;
}

export interface BootstrapAccounts {
  mint: string;
  payer: string;
  sourceTokenAccount: string;
  recipientOwner: string;
  recipientTokenAccount: string;
}

export interface BootstrapReport {
  genesisHash: string;
  ready: boolean;
  accounts: BootstrapAccounts;
  /** What the chain reported, as base-unit strings; `null` when unreadable. */
  observed: {
    payerLamports: string | null;
    mintDecimals: number | null;
    mintSupply: string | null;
    sourceBalance: string | null;
    recipientBalance: string | null;
  };
  failures: string[];
  /** Steps that would make the bootstrap ready; none is taken here. */
  provisioning: string[];
}

const FIELDS = ["network", "mint", "decimals", "payer", "recipientOwner", "minPayerLamports", "minSourceBalance"] as const;
const U64 = /^(0|[1-9][0-9]{0,19})$/;
const U64_MAX = 18_446_744_073_709_551_615n;
const FAUCET = "https://faucet.solana.com";

function base58Address(value: unknown, label: string): string {
  if (typeof value !== "string") throw new TypeError(`${label} must be a base58 address`);
  try {
    return address(value);
  } catch {
    throw new TypeError(`${label} must be a base58 address`);
  }
}

function baseUnits(value: unknown, label: string): bigint {
  if (typeof value !== "string" || !U64.test(value) || BigInt(value) > U64_MAX) throw new TypeError(`${label} must be a u64 base-unit string`);
  return BigInt(value);
}

/** Validates the bootstrap configuration; unknown fields and money as numbers are refused. */
export function parseBootstrapConfig(input: unknown): DevnetBootstrapConfig {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new TypeError("bootstrap configuration must be an object");
  const record = input as Record<string, unknown>;
  const unknown = Object.keys(record).filter((key) => !(FIELDS as readonly string[]).includes(key));
  if (unknown.length > 0) throw new TypeError(`unknown bootstrap fields: ${unknown.join(", ")}`);
  if (record["network"] !== "devnet") throw new TypeError("network must be devnet");
  const decimals = record["decimals"];
  if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 9) throw new TypeError("decimals must be an integer 0..9");
  const config: DevnetBootstrapConfig = {
    network: "devnet",
    mint: base58Address(record["mint"], "mint"),
    decimals,
    payer: base58Address(record["payer"], "payer"),
    recipientOwner: base58Address(record["recipientOwner"], "recipientOwner"),
    minPayerLamports: baseUnits(record["minPayerLamports"], "minPayerLamports"),
    minSourceBalance: baseUnits(record["minSourceBalance"], "minSourceBalance")
  };
  if (new Set([config.mint, config.payer, config.recipientOwner]).size !== 3) throw new TypeError("mint, payer, and recipientOwner must differ");
  if (config.minSourceBalance === 0n) throw new TypeError("minSourceBalance must be positive");
  return config;
}

/** The canonical associated token accounts of the buyer and the provider for the mint. */
export async function deriveBootstrapAccounts(config: DevnetBootstrapConfig): Promise<BootstrapAccounts> {
  const mint = address(config.mint);
  const [source] = await findAssociatedTokenPda({ owner: address(config.payer), mint, tokenProgram: TOKEN_PROGRAM_ID });
  const [recipient] = await findAssociatedTokenPda({ owner: address(config.recipientOwner), mint, tokenProgram: TOKEN_PROGRAM_ID });
  return { mint: config.mint, payer: config.payer, sourceTokenAccount: source, recipientOwner: config.recipientOwner, recipientTokenAccount: recipient };
}

/**
 * Reads the bootstrap's accounts from a Devnet-verified RPC and reports
 * readiness. Throws `SettlementCheckError` before any account read if the RPC
 * is not Devnet.
 */
export async function checkDevnetBootstrap(call: JsonRpcCall, config: DevnetBootstrapConfig): Promise<BootstrapReport> {
  const genesisHash = await call("getGenesisHash", []);
  if (typeof genesisHash !== "string") throw new Error("getGenesisHash: malformed response");
  const network = checkDevnetGenesis(genesisHash);
  if (network) throw new SettlementCheckError([network]);

  const accounts = await deriveBootstrapAccounts(config);
  const result = await call("getMultipleAccounts", [
    [accounts.payer, accounts.mint, accounts.sourceTokenAccount, accounts.recipientTokenAccount],
    { encoding: "base64", commitment: "finalized" }
  ]) as { value?: unknown };
  if (!Array.isArray(result?.value) || result.value.length !== 4) throw new Error("getMultipleAccounts: malformed response");
  const [payerValue, mintValue, sourceValue, recipientValue] = result.value as unknown[];
  const payer = parseAccount(payerValue, "payer");
  const mint = parseAccount(mintValue, "mint");
  const source = parseAccount(sourceValue, "source");
  const recipient = parseAccount(recipientValue, "destination");

  const failures: string[] = [];
  const provisioning: string[] = [];
  const observed: BootstrapReport["observed"] = { payerLamports: null, mintDecimals: null, mintSupply: null, sourceBalance: null, recipientBalance: null };

  if (!payer) {
    failures.push("payer account does not exist");
    provisioning.push(`fund the payer ${accounts.payer} with test SOL at ${FAUCET} (RPC airdrops are refused)`);
  } else {
    observed.payerLamports = payer.lamports.toString();
    if (payer.owner !== SYSTEM_PROGRAM_ID || payer.executable) failures.push("payer is not an ordinary system account");
    if (payer.lamports < config.minPayerLamports) {
      failures.push(`payer holds ${payer.lamports} lamports, below the ${config.minPayerLamports} fee reserve`);
      provisioning.push(`fund the payer ${accounts.payer} with test SOL at ${FAUCET} (RPC airdrops are refused)`);
    }
  }

  if (!mint) {
    failures.push("mint account does not exist");
    provisioning.push(`create an original ${config.decimals}-decimal test mint with no freeze authority on Devnet and record its address as the mint`);
  } else if (mint.owner !== TOKEN_PROGRAM_ID) {
    failures.push("mint is not owned by the SPL Token program");
  } else if (mint.data.length !== getMintSize()) {
    failures.push(`mint account has unexpected size ${mint.data.length}`);
  } else {
    const decoded = getMintDecoder().decode(mint.data);
    observed.mintDecimals = decoded.decimals;
    observed.mintSupply = decoded.supply.toString();
    if (!decoded.isInitialized) failures.push("mint is not initialized");
    if (decoded.decimals !== config.decimals) failures.push(`mint has ${decoded.decimals} decimals, the bootstrap says ${config.decimals}`);
    if (decoded.freezeAuthority.__option === "Some") failures.push("mint has a freeze authority");
  }

  const mintReadable = observed.mintDecimals !== null;
  const sourceBalance = checkTokenAccount("source", source, config.mint, config.payer, failures);
  if (!source && mintReadable) provisioning.push(`create the payer's associated token account ${accounts.sourceTokenAccount}`);
  if (sourceBalance !== undefined) {
    observed.sourceBalance = sourceBalance.toString();
    if (sourceBalance < config.minSourceBalance) {
      failures.push(`source balance ${sourceBalance} is below the required ${config.minSourceBalance}`);
      provisioning.push(`mint or transfer at least ${config.minSourceBalance - sourceBalance} more base units of the test mint to ${accounts.sourceTokenAccount}`);
    }
  }
  const recipientBalance = checkTokenAccount("destination", recipient, config.mint, config.recipientOwner, failures);
  if (!recipient && mintReadable) provisioning.push(`create the recipient's associated token account ${accounts.recipientTokenAccount}`);
  if (recipientBalance !== undefined) observed.recipientBalance = recipientBalance.toString();

  return { genesisHash, ready: failures.length === 0, accounts, observed, failures, provisioning };
}
