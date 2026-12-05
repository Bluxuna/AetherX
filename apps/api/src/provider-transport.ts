import { lookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import type { LookupFunction } from "node:net";
import { AgentCard } from "@a2a-js/sdk";
import { ClientFactory, JsonRpcTransportFactory } from "@a2a-js/sdk/client";
import { COMMERCE_EXTENSION, MAX_MESSAGE_BYTES, parseStrictJson } from "@aetherx/protocol";
import type { ProviderRegistry } from "@aetherx/protocol";

const blocked = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]
] as const) blocked.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]
] as const) blocked.addSubnet(address, prefix, "ipv6");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

/** Conservative public-unicast policy; mapped IPv4 and transition IPv6 are refused. */
export function isPublicProviderAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  return family === 6 && !address.includes("%") &&
    globalV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
}

export type ProviderResolver = (hostname: string) => Promise<readonly LookupAddress[]>;

/**
 * Runs inside the socket's lookup, not as a preflight followed by another DNS
 * lookup. Every answer must be public. Each request uses a fresh non-pooled
 * connection; TLS still verifies the original pinned hostname.
 */
export function providerLookup(hostname: string, resolve: ProviderResolver): LookupFunction {
  return (requested, options, callback) => {
    if (requested !== hostname) {
      callback(new Error("Unpinned provider hostname"), "");
      return;
    }
    void Promise.resolve().then(() => resolve(hostname)).then((answers) => {
      if (answers.length === 0 || answers.length > 32 || answers.some(
        ({ address, family }) => !isPublicProviderAddress(address) || isIP(address) !== family
      )) throw new Error("Provider DNS contains a forbidden address");
      const family = options.family;
      const matches = family === 4 || family === 6
        ? answers.filter((answer) => answer.family === family) : answers;
      if (matches.length === 0) throw new Error("Provider DNS has no matching address");
      if (options.all) callback(null, matches.map((answer) => ({ ...answer })));
      else callback(null, matches[0]!.address, matches[0]!.family);
    }).catch(() => callback(new Error("Provider DNS rejected"), ""));
  };
}

function providerEndpoint(endpoint: string): URL {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.username || url.password ||
    endpoint.includes("?") || endpoint.includes("#") || url.href !== endpoint) {
    throw new Error("Provider transport requires a canonical pinned HTTPS endpoint");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname) && !isPublicProviderAddress(hostname)) {
    throw new Error("Provider endpoint contains a forbidden address");
  }
  return url;
}

/** Shared by local fixtures and the HTTPS adapter; cards never grant new pins. */
export function assertPinnedProviderCard(
  registry: ProviderRegistry, providerId: string, card: AgentCard
): void {
  const pinned = registry.get(providerId);
  const extensions = card.capabilities?.extensions;
  if (card.name !== providerId || card.supportedInterfaces.length !== 1 ||
    card.supportedInterfaces[0]?.url !== pinned.endpoint ||
    card.supportedInterfaces[0]?.protocolBinding !== "JSONRPC" ||
    card.supportedInterfaces[0]?.protocolVersion !== "1.0" ||
    card.supportedInterfaces[0]?.tenant ||
    extensions?.length !== 1 || extensions[0]?.uri !== COMMERCE_EXTENSION || !extensions[0]?.required ||
    !card.defaultInputModes.includes("application/json") ||
    !card.defaultOutputModes.includes("application/json") ||
    !card.skills.some((skill) => skill.id === pinned.serviceId)) {
    throw new Error("A2A card differs from pinned fixture capabilities");
  }
  registry.validateMetadata(providerId, extensions[0].params);
}

interface TransportDependencies {
  resolve?: ProviderResolver;
  request?: typeof request;
}

/**
 * Trusted application construction only. Dependency injection is for offline
 * tests, never provider/model configuration. No proxy, redirect, custom Host,
 * shared agent, or caller-controlled TLS/request options reach Node HTTPS.
 */
export function createPinnedProviderFetch(
  registry: ProviderRegistry,
  providerId: string,
  token: string,
  timeoutMs = 2000,
  dependencies: TransportDependencies = {}
): typeof fetch {
  const endpoint = registry.get(providerId).endpoint;
  const url = providerEndpoint(endpoint);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (!/^[0-9a-f]{64}$/.test(token) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) {
    throw new Error("Invalid provider transport configuration");
  }
  const cardUrl = `${url.origin}/.well-known/agent-card.json`;
  const resolve = dependencies.resolve ?? ((host) => lookup(host, { all: true, verbatim: true }));
  const send = dependencies.request ?? request;
  return async (input, init) => {
    const target = input instanceof Request ? input.url : String(input);
    if (input instanceof Request || (target !== endpoint && target !== cardUrl)) {
      throw new Error("Unpinned provider fetch");
    }
    const method = init?.method ?? "GET";
    if ((target === cardUrl && method !== "GET") || (target === endpoint && method !== "POST")) {
      throw new Error("Unsupported provider request method");
    }
    const body = init?.body;
    if ((body !== undefined && body !== null && typeof body !== "string") ||
      (typeof body === "string" && Buffer.byteLength(body) > MAX_MESSAGE_BYTES) ||
      (method === "GET" && body !== undefined && body !== null)) {
      throw new Error("Invalid or oversized provider request body");
    }
    const supplied = new Headers(init?.headers);
    for (const name of supplied.keys()) {
      if (!["content-type", "accept", "a2a-version", "a2a-extensions"].includes(name)) {
        throw new Error("Unsupported provider request header");
      }
    }
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json",
      "a2a-version": "1.0",
      "a2a-extensions": COMMERCE_EXTENSION
    };
    const signal = init?.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    if (signal.aborted) throw new Error("Provider request aborted");
    return new Promise<Response>((resolveResponse, reject) => {
      let settled = false;
      const finish = (error?: Error, response?: Response) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolveResponse(response!);
      };
      const abort = () => {
        finish(new Error("Provider request aborted or timed out"));
        outgoing.destroy();
      };
      const outgoing = send(new URL(target), {
        method, headers, agent: false, rejectUnauthorized: true,
        lookup: providerLookup(hostname, resolve), maxHeaderSize: 16_384
      }, (incoming) => {
        const fail = () => {
          finish(new Error("Provider response rejected"));
          incoming.destroy();
          outgoing.destroy();
        };
        incoming.on("error", fail);
        incoming.on("aborted", fail);
        incoming.on("close", () => { if (!settled) fail(); });
        const status = incoming.statusCode ?? 0;
        const length = incoming.headers["content-length"];
        if (status < 200 || status >= 300 ||
          incoming.headers["content-type"]?.split(";")[0]?.trim() !== "application/json" ||
          (incoming.headers["content-encoding"] && incoming.headers["content-encoding"] !== "identity") ||
          (length !== undefined && (!/^(0|[1-9][0-9]*)$/.test(length) || Number(length) > MAX_MESSAGE_BYTES))) {
          fail();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        incoming.on("data", (chunk: Buffer) => {
          if (settled) return;
          size += chunk.length;
          if (size > MAX_MESSAGE_BYTES) fail();
          else chunks.push(chunk);
        });
        incoming.on("end", () => {
          if (settled) return;
          if (!incoming.complete) {
            fail();
            return;
          }
          try {
            const raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
            parseStrictJson(raw);
            finish(undefined, new Response(raw, { status, headers: { "content-type": "application/json" } }));
          } catch {
            fail();
          }
        });
      });
      outgoing.on("error", () => finish(new Error("Provider request failed")));
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      if (!settled) outgoing.end(typeof body === "string" ? body : undefined);
    });
  };
}

/** Optional SDK connector; production entry points remain disabled. */
export async function connectPinnedProvider(
  registry: ProviderRegistry, providerId: string, token: string,
  dependencies: TransportDependencies = {}
) {
  const endpoint = providerEndpoint(registry.get(providerId).endpoint);
  const fetchImpl = createPinnedProviderFetch(registry, providerId, token, 2000, dependencies);
  const response = await fetchImpl(`${endpoint.origin}/.well-known/agent-card.json`);
  const card = AgentCard.fromJSON(parseStrictJson(await response.text()));
  assertPinnedProviderCard(registry, providerId, card);
  return new ClientFactory({
    transports: [new JsonRpcTransportFactory({ fetchImpl })],
    preferredTransports: ["JSONRPC"]
  }).createFromAgentCard(card);
}
