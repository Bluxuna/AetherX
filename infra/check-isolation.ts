/**
 * S3-03 isolation check for `infra/compose.yaml`: `node infra/check-isolation.ts`.
 * Needs Docker; not part of `pnpm check`. Uses a separate Compose project and
 * throwaway files in a temporary directory (a random admin password and a
 * placeholder that is not key material), and removes both afterwards.
 *
 * 1. Static: the resolved configuration keeps the key and networks narrow.
 * 2. Live: from inside the payment-worker container, PostgreSQL and the proxy
 *    are reachable, a direct route out is not, and the proxy refuses a host
 *    outside its allowlist. It never contacts Devnet: the allowed path is
 *    covered by the loopback proxy tests.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const COMPOSE_FILE = fileURLToPath(new URL("./compose.yaml", import.meta.url));
const PROJECT = "aetherx-isolation-check";
/** TEST-NET-1 (RFC 5737): never routed, so nothing outside is contacted. */
const UNROUTED = "192.0.2.1";

interface ComposeService {
  image?: string;
  build?: { context?: string; dockerfile?: string };
  networks?: Record<string, unknown>;
  ports?: unknown[];
  secrets?: { source: string }[];
  environment?: Record<string, string | null>;
  read_only?: boolean;
  cap_drop?: string[];
}
interface ComposeConfig {
  services: Record<string, ComposeService>;
  networks: Record<string, { internal?: boolean }>;
}

const failures: string[] = [];
function expect(condition: boolean, message: string): void {
  console.log(`${condition ? "ok  " : "FAIL"} ${message}`);
  if (!condition) failures.push(message);
}

const dir = mkdtempSync(join(tmpdir(), "aetherx-isolation-"));
const env = {
  ...process.env,
  AETHERX_POSTGRES_ADMIN_PASSWORD_FILE: join(dir, "postgres-admin-password"),
  AETHERX_PAYMENT_KEY_FILE: join(dir, "payment-key-placeholder"),
  AETHERX_PAYMENT_WORKER_ENV_FILE: join(dir, "payment-worker.env"),
};
writeFileSync(env.AETHERX_POSTGRES_ADMIN_PASSWORD_FILE, randomBytes(24).toString("hex"), { mode: 0o600 });
writeFileSync(env.AETHERX_PAYMENT_KEY_FILE, "placeholder, not key material\n", { mode: 0o600 });
writeFileSync(env.AETHERX_PAYMENT_WORKER_ENV_FILE, "AETHERX_ISOLATION_PROBE=1\n", { mode: 0o600 });

function compose(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("docker", ["compose", "-f", COMPOSE_FILE, "-p", PROJECT, "--profile", "payment-worker", ...args], {
    env, encoding: "utf8", timeout: 300_000,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

const tcpProbe = `
const net = require("node:net");
const tcp = (host, port) => new Promise((resolve) => {
  const socket = net.connect({ host, port, timeout: 4000 });
  socket.on("connect", () => { socket.destroy(); resolve("connected"); });
  socket.on("timeout", () => { socket.destroy(); resolve("timeout"); });
  socket.on("error", (error) => resolve(error.code));
});`;

const workerProbe = `${tcpProbe}
(async () => {
  const fs = require("node:fs");
  const key = fs.statSync("/run/secrets/payment_key");
  console.log(JSON.stringify({
    postgres: await tcp("postgres", 5432),
    proxy: await tcp("egress-proxy", 3128),
    direct: await tcp("${UNROUTED}", 443),
    deniedHost: await fetch("https://denied.example.invalid/").then((r) => "status " + r.status, (e) => "refused"),
    keyMount: { file: key.isFile(), groupOtherBits: (key.mode & 0o077) !== 0 },
  }));
})();`;

const proxyProbe = `${tcpProbe}
(async () => console.log(JSON.stringify({
  postgres: await tcp("postgres", 5432),
  keyMounted: require("node:fs").existsSync("/run/secrets/payment_key"),
})))();`;

function lastJson(output: string): Record<string, unknown> {
  const line = output.trim().split("\n").reverse().find((l) => l.startsWith("{"));
  return line === undefined ? {} : (JSON.parse(line) as Record<string, unknown>);
}

try {
  console.log("Static configuration");
  const resolved = compose(["config", "--format", "json"]);
  if (resolved.status !== 0) throw new Error(`docker compose config failed: ${resolved.stderr}`);
  const config = JSON.parse(resolved.stdout) as ComposeConfig;
  const { services, networks } = config;
  const networksOf = (name: string) => Object.keys(services[name]?.networks ?? {}).sort().join(",");
  expect(networks.data?.internal === true, "data network is internal");
  expect(networks["worker-egress"]?.internal === true, "worker-egress network is internal");
  expect(networksOf("payment-worker") === "data,worker-egress", "payment worker joins only data and worker-egress");
  expect(networksOf("egress-proxy") === "outbound,worker-egress", "egress proxy joins only worker-egress and outbound");
  expect(networksOf("postgres") === "data", "postgres joins only data");
  for (const [name, service] of Object.entries(services)) {
    expect((service.ports ?? []).length === 0, `${name} publishes no ports`);
    if (service.build) {
      // A locally built image: every base image in its Dockerfile must be pinned by digest.
      const dockerfile = readFileSync(join(service.build.context ?? ".", service.build.dockerfile ?? "Dockerfile"), "utf8");
      const bases = [...dockerfile.matchAll(/^ARG NODE_IMAGE=(\S+)$/gm)].map((m) => m[1] ?? "");
      const froms = [...dockerfile.matchAll(/^FROM (\S+)/gm)].map((m) => m[1] ?? "");
      const pinned = bases.length === 1 && /@sha256:[0-9a-f]{64}$/.test(bases[0] ?? "")
        && froms.every((from) => from === "${NODE_IMAGE}");
      expect(pinned, `${name} is built from a digest-pinned base image`);
    } else {
      expect(/@sha256:[0-9a-f]{64}$/.test(service.image ?? ""), `${name} image is pinned by digest`);
    }
    const hasKey = (service.secrets ?? []).some((secret) => secret.source === "payment_key")
      || service.environment?.PAYMENT_KEY_FILE !== undefined;
    expect(hasKey === (name === "payment-worker"), `${name} ${name === "payment-worker" ? "receives" : "does not receive"} the payment key`);
  }
  const worker = services["payment-worker"];
  expect(worker?.read_only === true && worker.cap_drop?.includes("ALL") === true, "payment worker has a read-only root and no capabilities");
  expect(worker?.environment?.HTTPS_PROXY === "http://egress-proxy:3128" && worker.environment.NODE_USE_ENV_PROXY === "1",
    "payment worker fetch goes through the egress proxy");

  console.log("\nLive networks (separate project, throwaway secrets)");
  const up = compose(["up", "-d", "--wait", "postgres", "egress-proxy"]);
  if (up.status !== 0) throw new Error(`docker compose up failed: ${up.stderr}`);
  const fromWorker = compose(["run", "--rm", "--no-deps", "--entrypoint", "node", "payment-worker", "-e", workerProbe]);
  const w = lastJson(fromWorker.stdout);
  console.log(`  worker probe: ${JSON.stringify(w)}`);
  expect(w.postgres === "connected", "worker reaches PostgreSQL");
  expect(w.proxy === "connected", "worker reaches the egress proxy");
  expect(w.direct !== "connected" && w.direct !== "timeout", `worker has no direct route out (${String(w.direct)})`);
  expect(w.deniedHost === "refused", "proxy refuses a host outside the allowlist");
  const keyMount = w.keyMount as { file?: boolean } | undefined;
  expect(keyMount?.file === true, "payment key file is mounted in the worker");
  const proxyLogs = compose(["logs", "--no-color", "egress-proxy"]).stdout;
  expect(proxyLogs.includes('"target":"denied.example.invalid:443","decision":"denied"'), "proxy logged the denied CONNECT");
  expect(!proxyLogs.includes('"decision":"allowed"'), "proxy opened no tunnel during the check");

  const fromProxy = compose(["exec", "-T", "egress-proxy", "node", "-e", proxyProbe]);
  const p = lastJson(fromProxy.stdout);
  console.log(`  proxy probe: ${JSON.stringify(p)}`);
  expect(p.postgres !== "connected", `egress proxy cannot reach PostgreSQL (${String(p.postgres)})`);
  expect(p.keyMounted === false, "egress proxy has no payment key mount");
} catch (error) {
  failures.push((error as Error).message);
  console.error((error as Error).message);
} finally {
  compose(["down", "-v", "--remove-orphans"]);
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures.length === 0 ? "\nisolation check passed" : `\nisolation check FAILED (${failures.length})`);
process.exit(failures.length === 0 ? 0 : 1);
