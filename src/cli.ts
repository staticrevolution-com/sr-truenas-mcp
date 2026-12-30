#!/usr/bin/env node

import { startStdio } from "./index.js";
import { assertRulesCoherent, describeFence, fenceFromEnv } from "./fence.js";
import { BUILD_VERSION } from "./version.js";
import { TrueNASClient } from "./client.js";
import { preflight, formatPreflightFailure, PREFLIGHT_TIMEOUT_MS } from "./preflight.js";
import { createLogger } from "./logger.js";

// Early exits — must run before env-var validation so they work without
// TRUENAS_URL/TRUENAS_API_KEY set.
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) {
  console.log(BUILD_VERSION);
  process.exit(0);
}
if (args.includes("--help") || args.includes("-h")) {
  console.log(
    `sr-truenas-mcp ${BUILD_VERSION}\n` +
      "\n" +
      "Hardened MCP server for TrueNAS SCALE. Reads its TrueNAS endpoint\n" +
      "from environment variables and speaks MCP over stdio.\n" +
      "\n" +
      "Required environment:\n" +
      "  TRUENAS_URL          TrueNAS base URL (e.g. wss://truenas.local:444)\n" +
      "  TRUENAS_API_KEY      API key from TrueNAS UI (Credentials -> API Keys)\n" +
      "\n" +
      "Optional environment:\n" +
      "  TRUENAS_READ_ONLY        set '1' or 'true' to register ONLY actions that read\n" +
      "  TRUENAS_MAX_RESPONSE_BYTES   ceiling on one response (default 262144; 0 disables)\n" +
      "  TRUENAS_VERIFY_SSL       set 'false' to skip TLS verification (warns on stderr)\n" +
      "  TRUENAS_SKIP_PREFLIGHT   set '1' to bypass the startup health check\n" +
      "  TRUENAS_LOG_LEVEL        error|warn|info|debug — structured stderr logs (default: error)\n" +
      "  TRUENAS_KEEPALIVE_INTERVAL_MS  ms between idle system.info pings (default: 0 = disabled)\n" +
      "\n" +
      "Flags:\n" +
      "  --read-only          register only actions that read; every action that\n" +
      "                       changes anything is dropped at startup, at every tier,\n" +
      "                       and is not\n" +
      "                       callable, whatever a client sends. Pair it with a TrueNAS\n" +
      "                       API key owned by a READONLY_ADMIN account so the server's\n" +
      "                       own credential cannot write either.\n" +
      "  -v, --version        print version and exit\n" +
      "  -h, --help           print this help and exit\n",
  );
  process.exit(0);
}

const baseUrl = process.env.TRUENAS_URL || process.env.TRUENAS_HOST;
const apiKey = process.env.TRUENAS_API_KEY;

if (!baseUrl) {
  console.error(
    "Error: TRUENAS_URL environment variable is required.\n" +
      "Set it to your TrueNAS instance URL, e.g.:\n" +
      "  export TRUENAS_URL=https://truenas.local\n" +
      "  export TRUENAS_API_KEY=1-abc123...\n"
  );
  process.exit(1);
}

if (!apiKey || !apiKey.trim()) {
  console.error(
    "Error: TRUENAS_API_KEY environment variable is required.\n" +
      "Generate an API key in TrueNAS UI: Credentials → API Keys → Add\n"
  );
  process.exit(1);
}

const verifySsl = process.env.TRUENAS_VERIFY_SSL !== "false";

/**
 * Read-only mode. Either channel turns it on, and neither can turn it off —
 * there is deliberately no `--read-write` and no falsy env value that
 * overrides the flag. A safety switch with an off switch beside it is one an
 * argument-order mistake can disable, and the recovery for "I meant to be
 * read-only" is a restart, not a surprise write.
 */
const readOnly =
  args.includes("--read-only") ||
  process.env.TRUENAS_READ_ONLY === "1" ||
  process.env.TRUENAS_READ_ONLY === "true";

/**
 * The dataset fence, from the environment.
 *
 * RESOLVED AND REFUSED HERE, before the preflight and before any MCP
 * capability is announced. A fence that is configured but unusable must stop
 * the process rather than run unfenced: a backend registered as the fenced one
 * and serving unfenced is indistinguishable from a working fence to everything
 * downstream, including the gateway grant that trusts it.
 *
 * `assertRulesCoherent()` runs on every start, fenced or not, because it is an
 * assertion about this file's own tables rather than about the operator's
 * configuration — an action listed as allowed with no usable dataset rule is a
 * defect that must not reach a deployment.
 */
assertRulesCoherent();
const fenceResult = fenceFromEnv();
if (fenceResult.error) {
  console.error(`Dataset fence: ${fenceResult.error}`);
  process.exit(1);
}
const fence = fenceResult.fence;

// Security warnings
if (!verifySsl) {
  console.error("Warning: TLS certificate verification is disabled (TRUENAS_VERIFY_SSL=false)");
}
if (baseUrl.startsWith("http://") || baseUrl.startsWith("ws://")) {
  console.error("Warning: Connecting over plaintext (no TLS). API key will be transmitted unencrypted.");
}

// Announced on stderr because the operator's evidence that the flag took
// effect should not be the absence of actions in a client's tool list.
if (readOnly) {
  console.error(
    "Read-only mode: only actions that read will be registered. " +
      "Every action that changes anything is dropped at startup, at every tier, and is not callable. " +
      "This does NOT restrict the TrueNAS API key itself — pair it with a READONLY_ADMIN key.",
  );
}

// Announced for the same reason read-only mode is: the operator's evidence
// that the fence took effect must not be the absence of something.
if (fence) {
  console.error(describeFence(fence));
}

/**
 * Response cap, from the environment.
 *
 * An unparseable value is ignored rather than treated as 0, because 0 DISABLES
 * the cap: a typo must not silently remove a limit the operator was trying to
 * set. A negative number is likewise ignored.
 */
function maxResponseBytesFromEnv(): number | undefined {
  const raw = process.env.TRUENAS_MAX_RESPONSE_BYTES;
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    console.error(
      `Warning: TRUENAS_MAX_RESPONSE_BYTES=${raw} is not a non-negative number; ignoring it and using the default cap.`,
    );
    return undefined;
  }
  return Math.floor(parsed);
}

async function main(): Promise<void> {
  const logger = createLogger();

  // Optional keepalive — env-driven. Default disabled (0).
  const rawKeepalive = process.env.TRUENAS_KEEPALIVE_INTERVAL_MS;
  const keepaliveIntervalMs = rawKeepalive ? Math.max(0, parseInt(rawKeepalive, 10) || 0) : 0;

  // Pre-flight health check — verifies WS connect + auth + a trivial read
  // before MCP capabilities are announced. Bypassable for environments where
  // TrueNAS may legitimately be unreachable at startup.
  // The check connects and logs in. That login is handed on to the server
  // below rather than thrown away, because TrueNAS counts logins against a
  // rate limit shared by every caller from one address — see `preflight.ts`.
  let client: TrueNASClient | undefined;
  if (process.env.TRUENAS_SKIP_PREFLIGHT !== "1") {
    client = new TrueNASClient({
      baseUrl: baseUrl!,
      apiKey: apiKey!,
      verifySsl,
      logger,
      keepaliveIntervalMs,
    });
    const result = await preflight(client, PREFLIGHT_TIMEOUT_MS);
    if (!result.ok) {
      client.close();
      console.error(formatPreflightFailure(result, baseUrl!));
      process.exit(1);
    }
    logger.info("preflight ok", { durMs: result.durationMs });
  }

  await startStdio({
    baseUrl: baseUrl!,
    apiKey: apiKey!,
    verifySsl,
    logger,
    keepaliveIntervalMs,
    readOnly,
    maxResponseBytes: maxResponseBytesFromEnv(),
    fence,
    client,
  });
}

main().catch((err) => {
  console.error("Failed to start TrueNAS MCP server:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
