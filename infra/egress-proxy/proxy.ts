/**
 * S3-03 payment-worker egress proxy. The worker sits only on internal Compose
 * networks with no route out; this proxy is its one way out, and it opens a
 * TCP tunnel only to the exact `host:port` entries in its allowlist (the
 * Devnet RPC). Anything else — plain HTTP, other hosts, other ports, IP
 * literals not listed — is refused before any DNS lookup or connection.
 *
 * Dependency-free so the pinned Node image runs it directly (Node 24 strips
 * the types). It sees only the CONNECT target, never tunnel contents, keys,
 * or transactions. Logs carry the method, target, and decision only.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect as tcpConnect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";

const TARGET = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+):([1-9][0-9]{0,4})$/;

export class EgressConfigError extends Error {}

/**
 * Parses `EGRESS_ALLOW` (comma-separated `host:port`). Refuses empty lists,
 * wildcards, single-label or IP-literal hosts, and mainnet hosts.
 */
export function parseAllowlist(value: string | undefined): ReadonlySet<string> {
  const entries = (value ?? "").split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
  if (entries.length === 0) throw new EgressConfigError("EGRESS_ALLOW must list at least one host:port");
  for (const entry of entries) {
    const match = TARGET.exec(entry);
    if (!match || Number(match[2]) > 65_535) throw new EgressConfigError(`EGRESS_ALLOW entry is not a lowercase host:port: ${entry}`);
    if (/^[0-9.]+$/.test(match[1] ?? "")) throw new EgressConfigError(`EGRESS_ALLOW needs a host name, not an IP literal: ${entry}`);
    if (match[1]?.includes("mainnet")) {
      throw new EgressConfigError(`EGRESS_ALLOW refuses mainnet hosts: ${entry}`);
    }
  }
  return new Set(entries);
}

export type EgressDecision = "allowed" | "denied" | "failed";

export interface EgressProxyOptions {
  allow: ReadonlySet<string>;
  /** Opens the upstream TCP connection; injectable for tests. */
  connect?: (port: number, host: string) => Socket;
  log?: (entry: { method: string; target: string; decision: EgressDecision }) => void;
  /** Idle tunnel timeout. */
  idleTimeoutMs?: number;
}

function refuse(socket: Duplex, status: string): void {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function createEgressProxy(options: EgressProxyOptions): Server {
  const { allow, connect = tcpConnect, log = () => undefined, idleTimeoutMs = 60_000 } = options;
  const server = createServer((request, response) => {
    log({ method: request.method ?? "", target: "", decision: "denied" });
    response.writeHead(405, { Allow: "CONNECT", Connection: "close" }).end();
  });

  server.on("connect", (request: IncomingMessage, client: Duplex, head: Buffer) => {
    const target = request.url ?? "";
    const match = TARGET.exec(target);
    if (!match || !allow.has(target)) {
      log({ method: "CONNECT", target, decision: "denied" });
      refuse(client, "403 Forbidden");
      return;
    }
    const upstream = connect(Number(match[2]), match[1] ?? "");
    let established = false;
    const fail = () => {
      upstream.destroy();
      if (established) {
        client.destroy();
        return;
      }
      log({ method: "CONNECT", target, decision: "failed" });
      if (!client.destroyed) refuse(client, "502 Bad Gateway");
    };
    upstream.on("error", fail);
    upstream.setTimeout(idleTimeoutMs, fail);
    upstream.once("connect", () => {
      established = true;
      client.on("error", () => upstream.destroy());
      log({ method: "CONNECT", target, decision: "allowed" });
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
  });
  return server;
}

/** Entry point: `node proxy.ts` inside the egress-proxy container. */
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const allow = parseAllowlist(process.env.EGRESS_ALLOW);
    const server = createEgressProxy({ allow, log: (entry) => console.log(JSON.stringify(entry)) });
    server.listen(Number(process.env.EGRESS_PORT ?? "3128"), process.env.EGRESS_HOST ?? "0.0.0.0", () => {
      const { port } = server.address() as { port: number };
      console.log(JSON.stringify({ listening: port, allow: [...allow] }));
    });
  } catch (error) {
    console.error((error as Error).message);
    process.exit(2);
  }
}
