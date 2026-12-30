import { describe, it, expect } from "vitest";
import {
  preflight,
  formatPreflightFailure,
  MAX_SERVER_PENALTY_DELAY_MS,
  PREFLIGHT_TIMEOUT_MS,
  type PreflightClient,
  type PreflightResult,
} from "../preflight.js";
import { TrueNASApiError } from "../client.js";

/**
 * Tests for the pre-flight health check (B5). Uses stub clients implementing
 * the minimal PreflightClient interface; no real WebSocket involved.
 */

function stub(opts: {
  connectErr?: Error;
  callErr?: Error;
  callResult?: unknown;
  connectDelayMs?: number;
  callDelayMs?: number;
}): PreflightClient {
  return {
    async connect() {
      if (opts.connectDelayMs) await new Promise((r) => setTimeout(r, opts.connectDelayMs));
      if (opts.connectErr) throw opts.connectErr;
    },
    async call() {
      if (opts.callDelayMs) await new Promise((r) => setTimeout(r, opts.callDelayMs));
      if (opts.callErr) throw opts.callErr;
      return opts.callResult ?? { version: "TrueNAS-25.10.1" };
    },
  };
}

describe("preflight (B5)", () => {
  it("returns ok on a successful round-trip", async () => {
    const result = await preflight(stub({}));
    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("captures connect-time failures", async () => {
    const result = await preflight(stub({ connectErr: new Error("ECONNREFUSED") }));
    expect(result.ok).toBe(false);
    expect(result.error).toContain("ECONNREFUSED");
  });

  it("captures auth/call-time failures", async () => {
    const result = await preflight(
      stub({ callErr: new Error("TrueNAS API error: invalid api key") }),
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("invalid api key");
  });

  it("hard-fails when total time exceeds the timeout", async () => {
    // 200ms timeout, but call takes 500ms → race rejects on the timer.
    const result = await preflight(stub({ callDelayMs: 500 }), 200);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/pre-flight timed out after 200ms/);
    // Duration is bounded by the timer; allow some scheduling slack.
    expect(result.durationMs).toBeLessThan(400);
  });

  it("non-Error rejection reasons are stringified", async () => {
    const odd: PreflightClient = {
      async connect() {
        throw "raw string error";
      },
      async call() {
        return null;
      },
    };
    const result = await preflight(odd);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("raw string error");
  });
});

describe("formatPreflightFailure (B5)", () => {
  it("includes the error, duration, and base URL", () => {
    const text = formatPreflightFailure(
      { ok: false, error: "ECONNREFUSED", durationMs: 1234 },
      "wss://truenas.local:444",
    );
    expect(text).toContain("ECONNREFUSED");
    expect(text).toContain("1234ms");
    expect(text).toContain("wss://truenas.local:444");
  });

  it("mentions the bypass flag", () => {
    const text = formatPreflightFailure(
      { ok: false, error: "any", durationMs: 0 },
      "wss://x",
    );
    expect(text).toContain("TRUENAS_SKIP_PREFLIGHT=1");
  });

  it("lists the four common failure causes", () => {
    const text = formatPreflightFailure(
      { ok: false, error: "any", durationMs: 0 },
      "wss://x",
    );
    expect(text).toContain("TRUENAS_URL");
    expect(text).toContain("TRUENAS_API_KEY");
    expect(text).toContain("TRUENAS_VERIFY_SSL");
    expect(text).toContain("Network");
  });
});

/**
 * The start-up check has to outlast the delay the server imposes before it
 * refuses an over-limit call.
 *
 * The server does not refuse at once when its rate limit is exceeded: it sleeps
 * a random delay first and sends the refusal afterwards. A check that gives up
 * inside that delay reports a timeout for what is really a refusal — and a
 * timeout reads as an unreachable host, which sends whoever is diagnosing it to
 * the network instead of to the limit.
 */
describe("the start-up check outlasts the server's refusal delay", () => {
  it("waits longer than the longest delay the server imposes", () => {
    // Asserted as a relationship, not as two literals. If the server's maximum
    // delay is ever revised, this fails rather than quietly going back to
    // reporting refusals as timeouts.
    expect(PREFLIGHT_TIMEOUT_MS).toBeGreaterThan(MAX_SERVER_PENALTY_DELAY_MS);
  });

  it("is the default budget, so a caller cannot get the old one by omission", () => {
    expect(preflight.length).toBe(1);
  });

  it("reports a refusal held back longer than the old budget as a refusal", async () => {
    // Delivered after 6s — inside the new budget, outside the 5s it used to be.
    const held = new TrueNASApiError({
      error: 16,
      errname: "EBUSY",
      reason: "Rate Limit Exceeded",
    });
    const result = await preflight(stub({ callErr: held, callDelayMs: 6_000 }), PREFLIGHT_TIMEOUT_MS);

    expect(result.ok).toBe(false);
    expect(result.rateLimited).toBe(true);
    expect(result.error).toContain("Rate Limit Exceeded");
    expect(result.error).not.toContain("timed out");
  }, 20_000);
});

describe("naming the rate limit", () => {
  it("flags a rate-limit refusal from the server's own fields", async () => {
    const result = await preflight(
      stub({ callErr: new TrueNASApiError({ error: 16, errname: "EBUSY", reason: "Rate Limit Exceeded" }) }),
    );

    expect(result.rateLimited).toBe(true);
  });

  it("does NOT flag a different EBUSY as a rate-limit refusal", async () => {
    // The discriminator is errname AND the server's reason, not errname alone:
    // EBUSY is returned for ordinary busy-resource errors too.
    const result = await preflight(
      stub({ callErr: new TrueNASApiError({ error: 16, errname: "EBUSY", reason: "Pool is busy" }) }),
    );

    expect(result.rateLimited).toBe(false);
  });

  it("does NOT flag a plain connection failure", async () => {
    // The negative control. A timeout and an unreachable host must keep the
    // ordinary diagnostic, or the new text would appear on every fault.
    const result = await preflight(stub({ connectErr: new Error("WebSocket connection failed: ECONNREFUSED") }));

    expect(result.rateLimited).toBe(false);
  });

  it("explains the limit, and what to look at, when it is the cause", () => {
    const text = formatPreflightFailure(
      { ok: false, error: "TrueNAS API error: [EBUSY] Rate Limit Exceeded (code 16)", durationMs: 7_000, rateLimited: true },
      "wss://x",
    );

    expect(text).toContain("rate limit");
    expect(text).toContain("per source address");
    expect(text).toContain("TRUENAS_SKIP_PREFLIGHT");
  });

  it("a bad key still fails at once, with its own message and not the limit's", () => {
    // The regression control: naming the limit must not swallow the fault the
    // check exists to report. A wrong key can never succeed by waiting.
    const result: PreflightResult = {
      ok: false,
      error: "TrueNAS authentication failed — check API key",
      durationMs: 42,
    };
    const text = formatPreflightFailure(result, "wss://x");

    expect(result.rateLimited).toBeFalsy();
    expect(text).toContain("TRUENAS_API_KEY");
    expect(text).not.toContain("rate limit");
  });
});
