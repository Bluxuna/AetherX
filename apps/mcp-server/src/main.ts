/**
 * Stdio entry point: `AETHERX_MCP_DATABASE_URL=<read-capable role URL> node apps/mcp-server/dist/main.js`.
 * Local use only; it opens no network port.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "./server.js";
import { createReadOnlyStore } from "./store.js";

const url = process.env["AETHERX_MCP_DATABASE_URL"];
if (!url) {
  process.stderr.write("AETHERX_MCP_DATABASE_URL is required\n");
  process.exit(2);
}
const store = createReadOnlyStore(url);
const server = createMcpServer(store);
await server.connect(new StdioServerTransport());
const shutdown = (): void => {
  void server.close().finally(() => store.close());
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
