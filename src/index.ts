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
  /**
   * A client to serve from, already built and possibly already connected.
   *
   * The start-up check has to connect and log in to do its job, and a login is
   * the scarcest thing this server spends: TrueNAS counts it against a rate
   * limit shared by every caller from one address. Handing that same client on
   * rather than closing it and building a second one is what keeps a process to
   * one login instead of two.
   */
  client?: TrueNASClient;
}

/**
 * The client this server will serve from: the one handed in, or a new one.
 *
 * Exported because it is the whole of the one-login-per-process decision, and a
 * test that rebuilt the choice itself would pass whatever `createServer` went on
 * to do. Asserting on this function asserts on the code that actually runs.
 */
export function resolveClient(config: ServerConfig): TrueNASClient {
  return (
    config.client ??
    new TrueNASClient({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      verifySsl: config.verifySsl,
      logger: config.logger,
      keepaliveIntervalMs: config.keepaliveIntervalMs,
    })
  );
}

export function createServer(config: ServerConfig): McpServer {
  const client = resolveClient(config);

  return createMcpServer({
    name: "truenas-mcp",
    // Asserted against package.json by the test suite — this literal is
    // what the MCP handshake reports as serverInfo.version, so a stale
    // one misidentifies the running server to every client.
    version: "2.1.0",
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
