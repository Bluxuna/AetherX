import { generateKeyPairSync } from "node:crypto";
import type { LookupAddress } from "node:dns";
import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import type { request, RequestOptions } from "node:https";
import { request as httpsRequest } from "node:https";
import { createServer as createTcpServer } from "node:net";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { AgentCard, Message } from "@a2a-js/sdk";
import { COMMERCE_EXTENSION, createProviderRegistry, MAX_MESSAGE_BYTES } from "@aetherx/protocol";
import { providerRegistryFixture } from "@aetherx/test-support";
import {
  assertPinnedProviderCard, connectPinnedProvider, createPinnedProviderFetch,
  isPublicProviderAddress, providerLookup
} from "../src/provider-transport.js";
import type { ProviderResolver } from "../src/provider-transport.js";

const token = "ab".repeat(32);
const endpoint = "https://provider.example/a2a";
const cardUrl = "https://provider.example/.well-known/agent-card.json";
const publicAddress = "93.184.216.34";

function registryFor(url = endpoint) {
  const key = () => generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
  const configuration = providerRegistryFixture(key(), key());
  return createProviderRegistry([{ ...configuration[0], endpoint: url }], { allowLoopbackHttp: true });
}

const publicResolver: ProviderResolver = async () => [{ address: publicAddress, family: 4 }];

/**
 * No external I/O. The fake socket invokes the exact lookup supplied to Node
 * HTTPS, then emits a response. Assertions inspect hostname/TLS/agent options.
 */
function transport(response: {
  status?: number; headers?: IncomingMessage["headers"]; body?: string | Buffer;
  chunks?: Buffer[]; silent?: boolean; error?: boolean; incomplete?: boolean;
} = {}, resolve: ProviderResolver = publicResolver) {
  const calls: { target: URL; options: RequestOptions; body?: string }[] = [];
  const connected: string[] = [];
  const outgoing = new EventEmitter() as ClientRequest;
  outgoing.destroy = vi.fn(() => outgoing);
  const send = vi.fn((target: URL, options: RequestOptions, callback: (message: IncomingMessage) => void) => {
    const call: (typeof calls)[number] = { target, options };
    calls.push(call);
    outgoing.end = vi.fn((body?: string) => {
      if (body !== undefined) call.body = body;
      queueMicrotask(() => {
        options.lookup!(target.hostname, { all: true }, (error, addresses) => {
          if (error) {
            outgoing.emit("error", error);
            return;
          }
          if (!Array.isArray(addresses)) throw new Error("Expected all lookup addresses");
          connected.push(...addresses.map(({ address }) => address));
          if (response.silent) return;
          const stream = new PassThrough();
          const incoming = stream as unknown as IncomingMessage;
          incoming.statusCode = response.status ?? 200;
          incoming.headers = response.headers ?? { "content-type": "application/json" };
          incoming.complete = !response.incomplete;
          callback(incoming);
          if (response.error) incoming.destroy(new Error("Fixture response error"));
          else {
            for (const chunk of response.chunks ?? []) stream.write(chunk);
            stream.end(response.body ?? '{"ok":true}');
          }
        });
      });
      return outgoing;
    }) as ClientRequest["end"];
    return outgoing;
  }) as unknown as typeof request;
  return { dependencies: { request: send, resolve }, calls, connected, outgoing };
}

describe("public provider address policy", () => {
  it.each([
    "0.0.0.0", "0.1.2.3", "10.1.2.3", "100.64.0.1", "100.127.255.255", "127.0.0.1",
    "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.0.0.9", "192.0.2.1",
    "192.88.99.1", "192.168.1.1", "198.18.0.1", "198.19.255.255",
    "198.51.100.1", "203.0.113.1", "224.0.0.1", "255.255.255.255",
    "::", "::1", "::ffff:93.184.216.34", "::ffff:127.0.0.1", "fc00::1", "fe80::1",
    "fe80::1%eth0", "ff02::1", "64:ff9b::a00:1", "2001::1", "2001:db8::1",
    "2002:7f00:1::1", "3fff::1", "not-an-address"
  ])("rejects %s", (address) => {
    expect(isPublicProviderAddress(address)).toBe(false);
  });
  it.each([publicAddress, "8.8.8.8", "100.128.0.1", "172.32.0.1", "2001:4860:4860::8888"])(
    "permits public unicast %s", (address) => expect(isPublicProviderAddress(address)).toBe(true)
  );
});

describe("connection-time DNS validation", () => {
  function lookupResult(resolve: ProviderResolver, options = {}, host = "provider.example") {
    return new Promise<{ address: string | LookupAddress[]; family?: number }>(
      (success, reject) => providerLookup("provider.example", resolve)(host, options, (error, address, family) => {
        if (error) reject(error);
        else success({ address, ...(family === undefined ? {} : { family }) });
      })
    );
  }
  it("returns the checked address directly to the socket", async () => {
    await expect(lookupResult(publicResolver)).resolves.toEqual({ address: publicAddress, family: 4 });
  });
  it.each([
    [], [{ address: "127.0.0.1", family: 4 }],
    [{ address: publicAddress, family: 4 }, { address: "10.0.0.1", family: 4 }],
    [{ address: publicAddress, family: 6 }],
    Array.from({ length: 33 }, () => ({ address: publicAddress, family: 4 }))
  ].map((answers) => ({ answers })))("rejects empty, mixed, malformed, or oversized answers: %j", async ({ answers }) => {
    await expect(lookupResult(async () => answers)).rejects.toThrow("DNS rejected");
  });
  it("refuses another hostname without invoking DNS", async () => {
    const resolve = vi.fn(publicResolver);
    await expect(lookupResult(resolve, {}, "attacker.example")).rejects.toThrow("Unpinned");
    expect(resolve).not.toHaveBeenCalled();
  });
  it("respects requested family without falling back to an unchecked address", async () => {
    await expect(lookupResult(publicResolver, { family: 6 })).rejects.toThrow();
  });
  it("redacts resolver failures", async () => {
    await expect(lookupResult(async () => { throw new Error(`secret-${token}`); }))
      .rejects.toThrow("Provider DNS rejected");
  });
  it("returns copied answers when Node requests all addresses", async () => {
    const answers = [{ address: publicAddress, family: 4 }];
    const result = await lookupResult(async () => answers, { all: true });
    expect(result.address).toEqual(answers);
    expect(result.address).not.toBe(answers);
  });
});

describe("actual Node HTTPS DNS rejection", () => {
  it.each([
    [{ address: "127.0.0.1", family: 4 }],
    [{ address: "127.0.0.1", family: 4 }, { address: publicAddress, family: 4 }],
    [{ address: "::1", family: 6 }]
  ].map((answers) => ({ answers })))("never opens a socket for forbidden answers %j", async ({ answers }) => {
    let connections = 0;
    const server = createTcpServer((socket) => { connections++; socket.destroy(); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const url = `https://provider.example:${address.port}/a2a`;
    const resolve = vi.fn<ProviderResolver>().mockResolvedValue(answers);
    let requestError: Error | undefined;
    const observedRequest = ((...args: Parameters<typeof httpsRequest>) => {
      const outgoing = httpsRequest(...args);
      outgoing.once("error", (error) => { requestError = error; });
      return outgoing;
    }) as typeof request;
    try {
      // Node HTTPS runs unchanged; the wrapper only observes its error.
      const fetchImpl = createPinnedProviderFetch(registryFor(url), "provider-a", token, 2000, {
        resolve, request: observedRequest
      });
      await expect(fetchImpl(`${new URL(url).origin}/.well-known/agent-card.json`))
        .rejects.toThrow("Provider request failed");
      expect(resolve).toHaveBeenCalledWith("provider.example");
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(requestError?.message).toBe("Provider DNS rejected");
      expect(connections).toBe(0);
    } finally {
      await new Promise<void>((success, reject) => server.close((error) => error ? reject(error) : success()));
    }
  });
});

describe("pinned HTTPS request boundary", () => {
  it("uses a fresh TLS-verified request and preserves the pinned hostname", async () => {
    const fake = transport();
    const fetchImpl = createPinnedProviderFetch(registryFor(), "provider-a", token, 2000, fake.dependencies);
    const result = await fetchImpl(endpoint, { method: "POST", body: '{"request":1}' });
    expect(await result.json()).toEqual({ ok: true });
    expect(fake.calls[0]?.target.hostname).toBe("provider.example");
    expect(fake.calls[0]?.options).toMatchObject({
      agent: false, rejectUnauthorized: true, maxHeaderSize: 16_384,
      headers: { authorization: `Bearer ${token}`, "a2a-version": "1.0", "a2a-extensions": COMMERCE_EXTENSION }
    });
    expect(fake.connected).toEqual([publicAddress]);
    expect(fake.calls[0]?.body).toBe('{"request":1}');
  });
  it("revalidates DNS on each connection and blocks a rebinding answer", async () => {
    const resolve = vi.fn<ProviderResolver>()
      .mockResolvedValueOnce([{ address: publicAddress, family: 4 }])
      .mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
    const fake = transport({}, resolve);
    const fetchImpl = createPinnedProviderFetch(registryFor(), "provider-a", token, 2000, fake.dependencies);
    await fetchImpl(cardUrl);
    await expect(fetchImpl(cardUrl)).rejects.toThrow("Provider request failed");
    expect(fake.connected).toEqual([publicAddress]);
    expect(resolve).toHaveBeenCalledTimes(2);
  });
  it.each([
    "http://127.0.0.1:3000/a2a", "https://127.0.0.1/a2a", "https://10.0.0.1/a2a",
    "https://[::1]/a2a", "https://[::ffff:7f00:1]/a2a"
  ])("rejects non-public/non-HTTPS pin %s", (url) => {
    expect(() => createPinnedProviderFetch(registryFor(url), "provider-a", token)).toThrow();
  });
  it.each([
    "https://attacker.example/a2a", `${endpoint}?x=1`, `${endpoint}#x`,
    "https://provider.example/other", "http://provider.example/a2a"
  ])("refuses %s before request/DNS", async (url) => {
    const fake = transport();
    await expect(createPinnedProviderFetch(registryFor(), "provider-a", token, 2000, fake.dependencies)(url))
      .rejects.toThrow("Unpinned");
    expect(fake.calls).toHaveLength(0);
  });
  it.each(["host", "authorization", "cookie", "proxy-authorization", "connection"])(
    "refuses caller header %s before request", async (header) => {
      const fake = transport();
      await expect(createPinnedProviderFetch(registryFor(), "provider-a", token, 2000, fake.dependencies)(
        cardUrl, { headers: { [header]: "attacker" } }
      )).rejects.toThrow("header");
      expect(fake.calls).toHaveLength(0);
    }
  );
  it("rejects Request objects, unsupported methods, streamed and oversized bodies", async () => {
    const fake = transport();
    const fetchImpl = createPinnedProviderFetch(registryFor(), "provider-a", token, 2000, fake.dependencies);
    await expect(fetchImpl(new Request(cardUrl))).rejects.toThrow("Unpinned");
    await expect(fetchImpl(cardUrl, { method: "POST" })).rejects.toThrow("method");
    await expect(fetchImpl(endpoint, { method: "GET" })).rejects.toThrow("method");
    await expect(fetchImpl(endpoint, { method: "POST", body: new Uint8Array(1) })).rejects.toThrow("body");
    await expect(fetchImpl(endpoint, { method: "POST", body: "x".repeat(MAX_MESSAGE_BYTES + 1) })).rejects.toThrow("body");
    expect(fake.calls).toHaveLength(0);
  });
  it.each([0, -1, 5001, 1.5, NaN])("rejects invalid timeout %s", (timeout) => {
    expect(() => createPinnedProviderFetch(registryFor(), "provider-a", token, timeout)).toThrow();
  });
  it("rejects invalid credentials", () => {
    expect(() => createPinnedProviderFetch(registryFor(), "provider-a", "short")).toThrow();
  });
  it("cancels a silent request and destroys the socket", async () => {
    const fake = transport({ silent: true });
    const controller = new AbortController();
    const fetchImpl = createPinnedProviderFetch(registryFor(), "provider-a", token, 2000, fake.dependencies);
    const result = fetchImpl(cardUrl, { signal: controller.signal });
    controller.abort();
    await expect(result).rejects.toThrow("aborted");
    expect(fake.outgoing.destroy).toHaveBeenCalled();
  });
  it("applies the absolute deadline even while DNS hangs", async () => {
    const fake = transport({}, () => new Promise(() => {}));
    const keepAlive = setInterval(() => {}, 100);
    try {
      await expect(createPinnedProviderFetch(registryFor(), "provider-a", token, 20, fake.dependencies)(cardUrl))
        .rejects.toThrow("timed out");
      expect(fake.outgoing.destroy).toHaveBeenCalled();
    } finally {
      clearInterval(keepAlive);
    }
  });
  it.each([
    { status: 302, headers: { "content-type": "application/json", location: "https://attacker.example" } },
    { status: 500 },
    { headers: { "content-type": "text/plain" } },
    { headers: { "content-type": "application/json", "content-encoding": "gzip" } },
    { headers: { "content-type": "application/json", "content-length": String(MAX_MESSAGE_BYTES + 1) } },
    { body: '{"x":1,"x":2}' },
    { body: Buffer.from([0xff]) },
    { chunks: [Buffer.alloc(MAX_MESSAGE_BYTES), Buffer.alloc(1)] },
    { incomplete: true },
    { error: true }
  ])("rejects unsafe response %j", async (response) => {
    const fake = transport(response);
    await expect(createPinnedProviderFetch(registryFor(), "provider-a", token, 2000, fake.dependencies)(cardUrl))
      .rejects.toThrow("rejected");
    expect(fake.calls).toHaveLength(1);
    expect(fake.outgoing.destroy).toHaveBeenCalled();
  });
});

describe("pinned SDK card validation", () => {
  function card(registry: ReturnType<typeof registryFor>) {
    const pinned = registry.get("provider-a");
    return {
      name: "provider-a", description: "Offline test card", version: "0.0.0",
      supportedInterfaces: [{ url: endpoint, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
      defaultInputModes: ["application/json"], defaultOutputModes: ["application/json"],
      capabilities: { extensions: [{ uri: COMMERCE_EXTENSION, required: true, params: pinned }] },
      skills: [{ id: pinned.serviceId, name: "Content", description: "Fixture", tags: [] }]
    };
  }
  it("connects the official client through the bounded fetch adapter", async () => {
    const registry = registryFor();
    const fake = transport({ body: JSON.stringify(card(registry)) });
    const client = await connectPinnedProvider(registry, "provider-a", token, fake.dependencies);
    expect(client).toBeDefined();
    expect(fake.calls[0]?.target.href).toBe(cardUrl);
  });
  it("sends an SDK message through the same protected POST boundary", async () => {
    const registry = registryFor();
    const discovery = transport({ body: JSON.stringify(card(registry)) });
    const reply = transport({ body: JSON.stringify({
      jsonrpc: "2.0", id: 1,
      result: { message: {
        messageId: "reply-1", role: "ROLE_AGENT",
        parts: [{ text: "offline response", mediaType: "application/json" }]
      } }
    }) });
    const send = vi.fn<typeof request>()
      .mockImplementationOnce(discovery.dependencies.request)
      .mockImplementation(reply.dependencies.request);
    const client = await connectPinnedProvider(registry, "provider-a", token, {
      request: send as unknown as typeof request, resolve: publicResolver
    });
    const result = await client.sendMessage({
      tenant: "", metadata: undefined, configuration: undefined,
      message: Message.fromJSON({
        messageId: "request-1", role: "ROLE_USER", parts: [{ text: "offline request" }]
      })
    });
    expect("messageId" in result && result.messageId).toBe("reply-1");
    expect(reply.calls[0]?.target.href).toBe(endpoint);
    expect(reply.calls[0]?.options.method).toBe("POST");
    expect(reply.connected).toEqual([publicAddress]);
  });
  it.each(["identity", "url", "extension", "version", "payment", "skill"])("rejects mismatched %s", (field) => {
    const registry = registryFor();
    const value = card(registry);
    if (field === "identity") value.name = "attacker";
    if (field === "url") value.supportedInterfaces[0]!.url = "https://attacker.example/a2a";
    if (field === "extension") value.capabilities.extensions[0]!.required = false;
    if (field === "version") value.supportedInterfaces[0]!.protocolVersion = "0.3";
    if (field === "skill") Object.assign(value.skills[0]!, { id: "other-service" });
    if (field === "payment") value.capabilities.extensions[0]!.params = {
      ...registry.get("provider-a"),
      payment: { ...registry.get("provider-a").payment, decimals: 9 }
    };
    expect(() => assertPinnedProviderCard(registry, "provider-a", AgentCard.fromJSON(value))).toThrow();
  });
});
