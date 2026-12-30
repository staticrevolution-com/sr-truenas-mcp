/**
 * Pre-flight health check (B5).
 *
 * Runs once at MCP-server startup before announcing capabilities, so a
 * misconfigured deployment fails loudly at agent-spawn time rather than at
 * first tool call. Verifies: (1) WebSocket can connect, (2) DDP handshake +
 * api-key auth succeed, (3) a trivial read-only call returns. Disable via
 * `TRUENAS_SKIP_PREFLIGHT=1` for environments where TrueNAS may legitimately
 * be unreachable at MCP startup (offline dev, intermittent VPN, etc).
 */

import { isRateLimitRefusal } from "./client.js";

/**
 * The longest delay the server imposes before refusing a call that exceeded its
 * rate limit.
 *
 * Over the limit it does not refuse at once: it sleeps a random delay and
 * returns the refusal afterwards. This is the top of that range, and the check
 * below has to outlast it.
 */
export const MAX_SERVER_PENALTY_DELAY_MS = 10_000;

/**
 * How long the start-up check waits before giving up.
 *
 * It outlasts `MAX_SERVER_PENALTY_DELAY_MS` deliberately. Give up sooner and a
 * refusal the server is holding back arrives as a timeout instead, which reads
 * as an unreachable host and sends whoever is diagnosing it to the network
 * rather than to the limit. The margin over the penalty is kept small so the
 * check still finishes inside a supervisor's own start-up budget.
 */
export const PREFLIGHT_TIMEOUT_MS = 12_000;

export interface PreflightClient {
  connect(): Promise<void>;
  call(method: string, params?: unknown[], timeoutMs?: number): Promise<unknown>;
  close?(): void;
}

export interface PreflightResult {
  ok: boolean;
  error?: string;
  durationMs: number;
  /**
   * Set when the server refused because its rate limit was exceeded, so the
   * diagnostic can say so. Carried as a flag because the result keeps the
   * error as text, and the distinction is lost once it is a string.
   */
  rateLimited?: boolean;
}

export async function preflight(
  client: PreflightClient,
  timeoutMs = PREFLIGHT_TIMEOUT_MS,
): Promise<PreflightResult> {
  const start = Date.now();
  try {
    // Race the work against a hard timeout so a hung connect() can't stall
    // startup forever — TrueNAS unreachable is the most common failure shape.
    await Promise.race([
      (async () => {
        await client.connect();
        await client.call("system.info", [], timeoutMs);
      })(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`pre-flight timed out after ${timeoutMs}ms`)), timeoutMs),
      ),
    ]);
    return { ok: true, durationMs: Date.now() - start };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - start,
      rateLimited: isRateLimitRefusal(err),
    };
  }
}

/**
 * Format a preflight failure into a human-readable diagnostic for stderr.
 * Pulled out so it can be unit-tested independently of the runtime path.
 */
export function formatPreflightFailure(
  result: PreflightResult,
  baseUrl: string,
): string {
  if (result.rateLimited) {
    return (
      `Pre-flight check failed (${result.durationMs}ms): ${result.error}\n` +
      `\n` +
      `TrueNAS refused the login for exceeding its rate limit. That limit counts\n` +
      `the methods it accepts before a session is authenticated, per method and\n` +
      `per source address, so every client logging in from this address shares\n` +
      `one budget and one of them need not be at fault.\n` +
      `\n` +
      `The limit clears on its own. What to look at:\n` +
      `  - How many processes start against this server, and how often. Each\n` +
      `    start spends a login whether or not a tool is ever called.\n` +
      `  - Whether callers can share one longer-lived session instead of each\n` +
      `    starting its own.\n` +
      `\n` +
      `TRUENAS_SKIP_PREFLIGHT=1 skips this check. It does NOT save a login for a\n` +
      `process that goes on to serve a call: the check hands its connection to\n` +
      `the server, so that process spends one login either way. It saves the\n` +
      `login only for a process that never calls anything.\n`
    );
  }
  return (
    `Pre-flight check failed (${result.durationMs}ms): ${result.error}\n` +
    `\n` +
    `Possible causes:\n` +
    `  - TRUENAS_URL is unreachable: ${baseUrl}\n` +
    `  - TRUENAS_API_KEY is invalid or revoked\n` +
    `  - TLS verification is failing (set TRUENAS_VERIFY_SSL=false to skip)\n` +
    `  - Network path between agent and TrueNAS is blocked\n` +
    `\n` +
    `Set TRUENAS_SKIP_PREFLIGHT=1 to bypass this check at startup.\n`
  );
}
