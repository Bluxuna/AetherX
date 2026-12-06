/**
 * S7-01: the public stack description (`infra/stack.json`) and the private
 * per-process secret files that Compose mounts under `/run/secrets`.
 *
 * The stack file holds only public facts: the demo owner, the Devnet payment
 * pins, and each provider's tariff, loopback port, and recipient. Secrets
 * (database passwords, identity keys, A2A tokens) are separate files; errors
 * name the file, never its contents.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DEVNET_GENESIS_HASH, TOKEN_PROGRAM, addressSchema } from "@aetherx/protocol";

export interface StackProvider {
  providerId: string;
  price: string;
  port: number;
  recipientOwner: string;
  recipientTokenAccount: string;
}

export interface StackConfig {
  ownerId: string;
  ownerDisplayName: string;
  payment: {
    network: "devnet";
    genesisHash: typeof DEVNET_GENESIS_HASH;
    tokenProgram: typeof TOKEN_PROGRAM;
    mint: string;
    decimals: number;
    payer: string;
    sourceTokenAccount: string;
  };
  providers: StackProvider[];
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const BASE_UNITS = /^[1-9][0-9]{0,19}$/;

function fail(reason: string): never {
  throw new Error(`Invalid stack configuration: ${reason}`);
}

function address(value: unknown, field: string): string {
  if (typeof value !== "string" || !addressSchema.safeParse(value).success) fail(`${field} must be a Solana address`);
  return value;
}

export function parseStackConfig(value: unknown): StackConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("not an object");
  const raw = value as Record<string, unknown>;
  const payment = raw["payment"] as Record<string, unknown> | undefined;
  if (typeof raw["ownerId"] !== "string" || !ID.test(raw["ownerId"])) fail("ownerId");
  if (typeof raw["ownerDisplayName"] !== "string" || raw["ownerDisplayName"].length < 1 || raw["ownerDisplayName"].length > 200) {
    fail("ownerDisplayName");
  }
  if (!payment || typeof payment !== "object") fail("payment");
  if (payment["network"] !== "devnet") fail("payment.network must be devnet");
  if (payment["genesisHash"] !== DEVNET_GENESIS_HASH) fail("payment.genesisHash must be the pinned Devnet genesis hash");
  if (payment["tokenProgram"] !== TOKEN_PROGRAM) fail("payment.tokenProgram must be the original SPL Token program");
  if (!Number.isInteger(payment["decimals"]) || (payment["decimals"] as number) < 0 || (payment["decimals"] as number) > 9) {
    fail("payment.decimals");
  }
  const providers = raw["providers"];
  if (!Array.isArray(providers) || providers.length < 1 || providers.length > 10) fail("providers");
  const seenIds = new Set<string>();
  const seenPorts = new Set<number>();
  const parsedProviders = providers.map((entry: unknown, index): StackProvider => {
    const p = (entry ?? {}) as Record<string, unknown>;
    const providerId = p["providerId"];
    const port = p["port"];
    if (typeof providerId !== "string" || !ID.test(providerId) || seenIds.has(providerId)) fail(`providers[${index}].providerId`);
    if (typeof p["price"] !== "string" || !BASE_UNITS.test(p["price"]) || BigInt(p["price"]) > 18_446_744_073_709_551_615n) {
      fail(`providers[${index}].price must be base units`);
    }
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535 || seenPorts.has(port)) {
      fail(`providers[${index}].port`);
    }
    seenIds.add(providerId);
    seenPorts.add(port);
    return {
      providerId, price: p["price"], port,
      recipientOwner: address(p["recipientOwner"], `providers[${index}].recipientOwner`),
      recipientTokenAccount: address(p["recipientTokenAccount"], `providers[${index}].recipientTokenAccount`)
    };
  });
  return {
    ownerId: raw["ownerId"], ownerDisplayName: raw["ownerDisplayName"],
    payment: {
      network: "devnet", genesisHash: DEVNET_GENESIS_HASH, tokenProgram: TOKEN_PROGRAM,
      mint: address(payment["mint"], "payment.mint"),
      decimals: payment["decimals"] as number,
      payer: address(payment["payer"], "payment.payer"),
      sourceTokenAccount: address(payment["sourceTokenAccount"], "payment.sourceTokenAccount")
    },
    providers: parsedProviders
  };
}

export function loadStackConfig(path: string): StackConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    fail("the stack file is missing or not JSON");
  }
  return parseStackConfig(parsed);
}

/** Loopback A2A endpoint of a provider inside the shared network namespace. */
export function providerEndpoint(provider: Pick<StackProvider, "port">): string {
  return `http://127.0.0.1:${provider.port}/a2a`;
}

export const SECRET_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Reads one private file from the secrets directory (default `/run/secrets`).
 * Refuses group- or world-readable files and anything that is not a small
 * regular file. The error names the secret, never its value.
 */
export function readSecretFile(name: string, dir: string = process.env["AETHERX_SECRETS_DIR"] ?? "/run/secrets"): string {
  if (!SECRET_NAME.test(name)) throw new Error("Invalid secret name");
  const path = join(dir, name);
  let stat;
  try {
    stat = statSync(path);
  } catch {
    throw new Error(`Secret ${name} is not mounted`);
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > 16_384) throw new Error(`Secret ${name} is not a small regular file`);
  if ((stat.mode & 0o077) !== 0) throw new Error(`Secret ${name} is readable by group or others; use mode 0400 or 0600`);
  return readFileSync(path, "utf8").trim();
}
