import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Server as HttpServer } from "node:http";
import { createServer, connect, type AddressInfo, type Server, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EgressConfigError, createEgressProxy, parseAllowlist, type EgressProxyOptions } from "../proxy.js";

const PROXY_PATH = fileURLToPath(new URL("../proxy.ts", import.meta.url));
const ALLOWED = "rpc.test:443";
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

async function listen(server: Server | HttpServer): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  closers.push(() => new Promise((resolve) => {
    server.close(() => resolve());
    if ("closeAllConnections" in server) server.closeAllConnections();
  }));
  return (server.address() as AddressInfo).port;
}

/** Loopback echo server standing in for the RPC host. */
async function echoServer(): Promise<{ port: number; sockets: Socket[] }> {
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.pipe(socket);
  });
  const port = await listen(server);
  closers.push(async () => sockets.forEach((s) => s.destroy()));
  return { port, sockets };
}

async function startProxy(options: Partial<EgressProxyOptions> & { upstreamPort?: number } = {}) {
  const log = vi.fn<NonNullable<EgressProxyOptions["log"]>>();
  const connectSpy = vi.fn((port: number, host: string) => {
    void port;
    void host;
    return connect(options.upstreamPort ?? 1, "127.0.0.1");
  });
  const server = createEgressProxy({ allow: new Set([ALLOWED]), connect: connectSpy, log, ...options });
  const port = await listen(server);
  return { port, log, connectSpy };
}

/** Sends raw bytes to the proxy and collects the reply until `until` matches or the socket closes. */
async function exchange(port: number, request: string, until?: RegExp, after?: string): Promise<string> {
  const socket = connect(port, "127.0.0.1");
  closers.push(async () => void socket.destroy());
  let data = "";
  let sentAfter = false;
  return new Promise((resolve, reject) => {
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
      if (after !== undefined && !sentAfter && data.includes("\r\n\r\n")) {
        sentAfter = true;
        socket.write(after);
      }
      if (until?.test(data)) {
        socket.destroy();
        resolve(data);
      }
    });
    socket.on("close", () => resolve(data));
    socket.on("error", reject);
    socket.write(request);
  });
}

const connectRequest = (target: string) => `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`;

describe("egress allowlist parsing", () => {
  it("accepts exact lowercase host:port entries", () => {
    expect([...parseAllowlist(" api.devnet.solana.com:443 , rpc.test:8443")]).toEqual(["api.devnet.solana.com:443", "rpc.test:8443"]);
  });

  it.each([
    ["missing", undefined],
    ["empty", " , "],
    ["wildcard", "*.solana.com:443"],
    ["uppercase", "API.devnet.solana.com:443"],
    ["no port", "api.devnet.solana.com"],
    ["port zero", "api.devnet.solana.com:0"],
    ["port too large", "api.devnet.solana.com:70000"],
    ["url", "https://api.devnet.solana.com:443"],
    ["single label", "localhost:443"],
    ["IP literal", "127.0.0.1:443"],
    ["mainnet", "api.mainnet-beta.solana.com:443"],
  ])("refuses %s", (_name, value) => {
    expect(() => parseAllowlist(value)).toThrow(EgressConfigError);
  });
});

describe("egress proxy", () => {
  it("tunnels bytes only to an allowed host:port", async () => {
    const upstream = await echoServer();
    const { port, log, connectSpy } = await startProxy({ upstreamPort: upstream.port });
    const reply = await exchange(port, connectRequest(ALLOWED), /ping-through-tunnel/, "ping-through-tunnel");
    expect(reply).toMatch(/^HTTP\/1\.1 200 Connection Established\r\n\r\n/);
    expect(reply).toContain("ping-through-tunnel");
    expect(connectSpy).toHaveBeenCalledExactlyOnceWith(443, "rpc.test");
    expect(log).toHaveBeenCalledWith({ method: "CONNECT", target: ALLOWED, decision: "allowed" });
  });

  it.each([
    ["another host", "evil.test:443"],
    ["the allowed host on another port", "rpc.test:22"],
    ["a different case", "RPC.TEST:443"],
    ["an IP literal", "127.0.0.1:443"],
    ["a suffix trick", "rpc.test.evil.test:443"],
    ["an empty target", ":443"],
  ])("refuses %s without connecting", async (_name, target) => {
    const { port, log, connectSpy } = await startProxy();
    const reply = await exchange(port, connectRequest(target));
    expect(reply).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
    expect(connectSpy).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith({ method: "CONNECT", target, decision: "denied" });
  });

  it("refuses plain HTTP proxying, even to the allowed host", async () => {
    const { port, connectSpy } = await startProxy();
    const reply = await exchange(port, "GET http://rpc.test:443/ HTTP/1.1\r\nHost: rpc.test:443\r\n\r\n", /\r\n\r\n/);
    expect(reply).toMatch(/^HTTP\/1\.1 405 Method Not Allowed\r\n/);
    expect(reply).toMatch(/allow: CONNECT/i);
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it("answers 502 when the allowed upstream cannot be reached", async () => {
    const closed = createServer();
    const closedPort = await listen(closed);
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const { port, log } = await startProxy({ upstreamPort: closedPort });
    const reply = await exchange(port, connectRequest(ALLOWED));
    expect(reply).toMatch(/^HTTP\/1\.1 502 Bad Gateway\r\n/);
    expect(log).toHaveBeenCalledWith({ method: "CONNECT", target: ALLOWED, decision: "failed" });
  });

  it("closes an idle tunnel", async () => {
    const upstream = await echoServer();
    const { port } = await startProxy({ upstreamPort: upstream.port, idleTimeoutMs: 50 });
    const reply = await exchange(port, connectRequest(ALLOWED));
    expect(reply).toBe("HTTP/1.1 200 Connection Established\r\n\r\n");
  });
});

describe("egress proxy entry point", () => {
  function run(env: Record<string, string>): Promise<{ code: number | null; output: string }> {
    const child = spawn(process.execPath, [PROXY_PATH], { env: { PATH: process.env.PATH ?? "", ...env } });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
      if (output.includes("listening")) child.kill();
    });
    child.stderr.on("data", (chunk) => (output += String(chunk)));
    return new Promise((resolve) => child.on("close", (code) => resolve({ code, output })));
  }

  it("refuses to start without a valid allowlist", async () => {
    const result = await run({ EGRESS_ALLOW: "*:443" });
    expect(result.code).toBe(2);
    expect(result.output).toContain("EGRESS_ALLOW entry is not a lowercase host:port");
  });

  it("starts with an allowlist and reports only the allowed targets", async () => {
    const result = await run({ EGRESS_ALLOW: "api.devnet.solana.com:443", EGRESS_PORT: "0", EGRESS_HOST: "127.0.0.1" });
    expect(result.output).toContain('"allow":["api.devnet.solana.com:443"]');
  });
});
