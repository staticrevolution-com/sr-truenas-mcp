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
import { type Fence } from "./fence.js";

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
   * Register only actions that read. Every action that changes anything is
   * dropped at registration, at every tier — see `ToolRegistry.readOnly` and
   * `ACTION_ACCESS` in `src/access.ts`.
   */
  readOnly?: boolean;
  /** Ceiling on a single response's text in bytes; 0 disables. */
  maxResponseBytes?: number;
  /**
   * Limit this process to a set of datasets — see `src/fence.ts`. Absent on
   * every ordinary deployment, and absent means no fence at all.
   */
  fence?: Fence;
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
    version: "2.0.0",
    description:
      "Hardened MCP server for TrueNAS SCALE — 279 safety-tiered actions behind a single hierarchical interface",
    registry: buildRegistry(client, {
      readOnly: config.readOnly === true,
      // Threaded so a refused write can name the parameters it refused. Without
      // this the registry has no logger at all and the line is never emitted.
      logger: config.logger,
      maxResponseBytes: config.maxResponseBytes,
      fence: config.fence,
    }),
    // A FENCED BACKEND REGISTERS NO RESOURCES AT ALL.
    //
    // The 12 MCP resources bypass the registry entirely — they hold their own
    // `client.call`s — so the fence in `execute()` does not touch them. One of
    // them, `truenas://storage/datasets`, is an unfiltered `pool.dataset.query`
    // over the whole box, and `storage/pools`, `sharing` and `apps` leak
    // comparable topology. A fence that guarded only the tool path would still
    // hand a fenced caller a complete production inventory.
    //
    // Withheld rather than filtered, deliberately: filtering twelve ad-hoc
    // payload shapes is twelve chances to miss one, and the resources are of no
    // use to the consumer this fence exists for. Prompts need no equivalent —
    // this server registers none.
    registerResources: config.fence ? undefined : (server) => registerResources(server, client),
  });
}

export async function startStdio(config: ServerConfig): Promise<void> {
  await connectStdio(createServer(config));
}
