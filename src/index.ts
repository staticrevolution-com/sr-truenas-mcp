import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TrueNASClient } from "./client.js";
import { buildRegistry } from "./tools/index.js";
import { registerResources } from "./resources.js";
import {
  createMcpServer,
  connectStdio,
  TRUENAS_TOOL_ANNOTATIONS,
  TRUENAS_TOOL_ANNOTATIONS_READ_ONLY,
} from "./mcp-adapter.js";
import { type Logger } from "./logger.js";

/**
 * Re-exported for tests and external consumers. Defined in `mcp-adapter.ts`
 * (the SDK boundary).
 */
export { TRUENAS_TOOL_ANNOTATIONS, TRUENAS_TOOL_ANNOTATIONS_READ_ONLY };

export interface ServerConfig {
  baseUrl: string;
  apiKey: string;
  verifySsl?: boolean;
  /** Optional structured logger threaded into the WebSocket client. */
  logger?: Logger;
  /** Keepalive ping interval in ms. 0 disables. See `TrueNASClientConfig`. */
  keepaliveIntervalMs?: number;
  /**
   * Register only tier 3 (non-destructive) actions. Every tier 1 and tier 2
   * action is dropped at registration — see `ToolRegistry.readOnly`.
   */
  readOnly?: boolean;
  /** Ceiling on a single response's text in bytes; 0 disables. */
  maxResponseBytes?: number;
}

export function createServer(config: ServerConfig): McpServer {
  const client = new TrueNASClient({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    verifySsl: config.verifySsl,
    logger: config.logger,
    keepaliveIntervalMs: config.keepaliveIntervalMs,
  });

  return createMcpServer({
    name: "truenas-mcp",
    // Asserted against package.json by the test suite — this literal is
    // what the MCP handshake reports as serverInfo.version, so a stale
    // one misidentifies the running server to every client.
    version: "1.6.1",
    description:
      "Hardened MCP server for TrueNAS SCALE — 278 safety-tiered actions behind a single hierarchical interface",
    registry: buildRegistry(client, {
      readOnly: config.readOnly === true,
      maxResponseBytes: config.maxResponseBytes,
    }),
    registerResources: (server) => registerResources(server, client),
  });
}

export async function startStdio(config: ServerConfig): Promise<void> {
  await connectStdio(createServer(config));
}
