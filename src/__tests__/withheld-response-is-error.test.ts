import { describe, it, expect } from "vitest";
import type { TrueNASClient } from "../client.js";
import { buildRegistry } from "../tools/index.js";
import { dispatch } from "../mcp-adapter.js";
import { DEFAULT_MAX_RESPONSE_BYTES, capResponseText } from "../filters.js";

/**
 * A withheld response must be distinguishable from data WITHOUT reading prose.
 *
 * Measured live on 2026-12-12 against the deployed v1.8.0 backend: an
 * automated retention sweep calls `storage/snapshot_list` with `params: {}` —
 * the whole pool, 2.29 MB — and got the cap's refusal text back as an ORDINARY
 * SUCCESS. It JSON-decoded the response, failed on the `R` of
 * `RESPONSE WITHHELD`, and could only report retention NOT ASSESSED.
 *
 * That it failed safe is luck, not design. The decode threw because the
 * refusal happens not to be JSON; a caller that instead checked for an array,
 * or read `.length`, or logged the text and carried on, would have treated "no
 * data" as "no snapshots" — and for a RETENTION sweep, "no snapshots" is the
 * answer that licenses doing nothing about a pool filling up. Nothing in the
 * response contradicted that reading, and the old text actively encouraged it:
 * it opened with "Nothing is wrong with the system and nothing failed".
 *
 * The distinction the server was collapsing: **the server being healthy and
 * the caller getting its answer are different claims.** An absent `isError`
 * asserts the second one. The refusal is deliberate, the NAS is fine, and the
 * call still did not return what was asked for.
 *
 * So the gate is on the FLAG and the STRUCTURED MARKER, not on the wording —
 * the wording is what a machine caller cannot use.
 */

/** A pool of `n` snapshots, each carrying the properties block #90 added. */
function snapshotClient(n: number) {
  return {
    call: async (method: string) => {
      expect(method).toBe("pool.snapshot.query");
      return Array.from({ length: n }, (_, i) => ({
        id: `data-pool/apps/svc${i}@auto-2026-12-12_00-00`,
        name: `auto-2026-12-12_00-00`,
        dataset: `data-pool/apps/svc${i}`,
        snapshot_name: "auto-2026-12-12_00-00",
        properties: {
          used: { value: "1.2M", rawvalue: "1258291", source: "NONE", parsed: 1258291 },
          referenced: { value: "4.0G", rawvalue: "4294967296", source: "NONE", parsed: 4294967296 },
          written: { value: "512K", rawvalue: "524288", source: "NONE", parsed: 524288 },
          creation: { value: "1765516800", rawvalue: "1765516800", source: "NONE", parsed: 1765516800 },
        },
      }));
    },
  } as unknown as TrueNASClient;
}

/** Enough snapshots to clear the cap — the real pool holds ~2,500. */
const OVER_CAP = 2_500;

interface Envelope {
  content: Array<{ text: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

describe("an over-cap response reports itself as an error", () => {
  it("sets isError, so a non-interactive caller branches on a flag not on prose", async () => {
    const reg = buildRegistry(snapshotClient(OVER_CAP));
    const r = (await reg.execute("storage", "snapshot_list", {})) as Envelope;

    expect(r.content[0].text).toContain("RESPONSE WITHHELD");
    expect(r.isError).toBe(true);
  });

  it("carries a structured marker with the two numbers needed to pick a page size", async () => {
    const reg = buildRegistry(snapshotClient(OVER_CAP));
    const r = (await reg.execute("storage", "snapshot_list", {})) as Envelope;

    // The shape mirrors a gateway's own `backend_unavailable` result, so a
    // client already branching on `code` needs no new parsing for this case.
    expect(r.structuredContent).toMatchObject({
      code: "response_withheld",
      action: "snapshot_list",
      limit: DEFAULT_MAX_RESPONSE_BYTES,
    });
    expect(r.structuredContent?.bytes).toBeGreaterThan(DEFAULT_MAX_RESPONSE_BYTES);
  });

  it("survives the SDK boundary, which is the only path a real client sees", async () => {
    // `reg.execute` is not what a remote caller talks to. dispatch() returns
    // the registry's envelope verbatim (mcp-adapter.ts), and a federating
    // gateway relays the backend's CallToolResult unchanged — so this
    // assertion is what makes the fix observable through a gateway rather
    // than merely true inside this repo.
    const reg = buildRegistry(snapshotClient(OVER_CAP));
    const r = (await dispatch(reg, {
      category: "storage",
      action: "snapshot_list",
      params: {},
    })) as unknown as Envelope;

    expect(r.isError).toBe(true);
    expect(r.structuredContent?.code).toBe("response_withheld");
  });

  it("the refusal text no longer claims nothing failed", async () => {
    // The flag and the prose have to agree. "Nothing failed" beside
    // isError: true is a server contradicting itself, and the reader who
    // believes the sentence is the one the flag was added for.
    const reg = buildRegistry(snapshotClient(OVER_CAP));
    const r = (await reg.execute("storage", "snapshot_list", {})) as Envelope;
    const text = r.content[0].text;

    expect(text).not.toContain("nothing failed");
    expect(text).toContain("THIS CALL RETURNED NO DATA");
    // Still says the NAS is fine, which remains true and is worth saying.
    expect(text).toContain("Nothing on the NAS is wrong");
    // And still tells the caller what to do instead.
    expect(text).toContain("Ask a narrower question");
  });
});

describe("the flag is set ONLY when data was withheld", () => {
  it("a response within the cap is a plain success", async () => {
    const reg = buildRegistry(snapshotClient(3));
    const r = (await reg.execute("storage", "snapshot_list", {})) as Envelope;

    expect(r.isError).toBeUndefined();
    expect(r.structuredContent).toBeUndefined();
    expect(JSON.parse(r.content[0].text)).toHaveLength(3);
  });

  it("a confirm-gate warning is NOT an error — it is a protocol step", async () => {
    // The boundary that keeps this change narrow. A tier 1/2 first call
    // returns a warning and expects to be called again; flagging it would
    // make every destructive-action handshake render as a failure, and the
    // caller DID get what the protocol owes it. The discriminator is "did
    // the caller get the data it asked for", not "was this a refusal".
    //
    // HONEST SCOPE: this case is green for a STRUCTURAL reason, not because
    // of the change above. The warning returns from `execute` directly
    // (registry.ts:737) and never traverses `filterToolResult`, so it cannot
    // acquire `isError` however that function is mutated — verified by
    // mutating the flag to fire unconditionally, which failed the plain-success
    // case and left this one passing. It is kept as a regression gate against
    // a later refactor that routes warnings through the envelope path, and it
    // must not be read as evidence that this change discriminates. The
    // plain-success case above is what does that.
    const reg = buildRegistry(snapshotClient(1));
    const r = (await reg.execute("storage", "dataset_delete", {
      id: "data-pool/apps/doomed",
    })) as Envelope;

    expect(r.content[0].text).toMatch(/DESTRUCTIVE|confirm/i);
    expect(r.isError).toBeUndefined();
  });

  it("an exempt action is never flagged, because its caller set the budget", async () => {
    // filesystem_get is cap-exempt; a large transfer there is the caller's
    // own `max_bytes` decision, not a server refusal.
    const { RESPONSE_CAP_EXEMPT } = await import("../filters.js");
    expect(RESPONSE_CAP_EXEMPT.has("filesystem_get")).toBe(true);
  });
});

/**
 * The refusal text must not name an action.
 *
 * A caller that reaches the cap has no data, so the advice in the refusal has
 * to be something it can act on. Four actions accept `limit`, `offset` or
 * query filters; some others accept a parameter that scopes the result, such
 * as a pool or a device; and many accept no parameter at all. So an
 * instruction to narrow the call is wrong for a large share of the callers
 * who will read it, and right only where the action happens to allow it.
 *
 * Naming the four would not fix that. A list of action names inside a message
 * has nothing keeping it in step with the registry, so it goes stale the first
 * time an action gains or loses a parameter, and a stale instruction inside a
 * refusal is worse than a general one. The text points the caller at the
 * action's own parameters instead, and this asserts that it names none of
 * them, reading the names from the registry rather than from a list written
 * out beside the assertion.
 */
describe("the over-cap refusal names no action", () => {
  it("contains no registered action name", () => {
    const client = { call: async () => [] } as unknown as TrueNASClient;
    const registry = buildRegistry(client);
    // The server's own list of what it registered, rather than a list written
    // out here, which would be one more thing to keep in step with it.
    const actions = registry.registeredActionNames();

    // The population check: a zero-length action list would make the
    // assertion below pass over nothing at all.
    expect(actions.length).toBeGreaterThan(250);

    const refusal = capResponseText("x".repeat(4096), 512).text;
    expect(refusal).toContain("Ask a narrower question");

    const named = actions.filter((a) => refusal.includes(a));
    expect(named).toEqual([]);
  });
});
