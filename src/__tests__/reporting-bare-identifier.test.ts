import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import type { TrueNASClient } from "../client.js";
import { buildRegistry } from "../tools/index.js";
import {
  needsIdentifierResolution,
  resolveRequestedGraphs,
  resolveIdentifier,
  ambiguousIdentifierError,
  missingGraphsError,
} from "../reporting.js";

/**
 * Regression gates for #82 part (2) — accepting a bare device name.
 *
 * `sda` is the obvious thing for a caller to pass: it is what `disk_query`
 * and the SMART actions accept, and what this parameter's own description
 * used to promise. The middleware wants the composite string
 * `reporting_graphs` publishes and answers a bare one with an empty list.
 *
 * ⚠ THE COST CONTROL IS THE POINT OF MOST OF THESE TESTS. Resolution costs
 * one extra middleware call — `reporting.netdata_graphs`, measured at ~230ms
 * warm (201/235/264 over three runs, 636ms cold) and 6,030 bytes on
 * 2026-12-12. That is only acceptable because it is paid exclusively by a
 * request that would otherwise get a wrong answer. A well-formed request must
 * make NO extra call, and `does not read the catalog` is the gate on that.
 *
 * Context for why a wrong answer matters here, measured the same day with a
 * positive control: within one graph name, an unmatched identifier returns 0
 * rows for the WHOLE group — two good identifiers return 2 rows, one good
 * plus one bogus returns 0. So an unresolved bare name is silent data loss,
 * not merely a missing series.
 */

const DISK_SDA = "sda | Type: HDD | Model: FAKEMODEL-1 | Serial: FAKE0001";
const DISK_SDC = "sdc | Type: HDD | Model: FAKEMODEL-1 | Serial: FAKE0002";
const CATALOG = [
  { name: "cpu", identifiers: null },
  { name: "disk", identifiers: [DISK_SDA, DISK_SDC] },
  { name: "interface", identifiers: ["eno1", "eno2"] },
];

function registry(onGetData: (graphs: unknown) => unknown, catalog?: unknown) {
  const calls: Array<{ method: string; graphs?: unknown }> = [];
  const client = {
    call: async (method: string, params: unknown[] = []) => {
      if (method === "reporting.get_data") {
        calls.push({ method, graphs: (params as unknown[])[0] });
        return onGetData((params as unknown[])[0]);
      }
      calls.push({ method });
      if (method === "reporting.netdata_graphs") {
        if (catalog === undefined) throw new Error("catalog unavailable");
        return catalog;
      }
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as TrueNASClient;
  return { calls, reg: buildRegistry(client) };
}

const series = (name: string, identifier: string | null) => ({
  name,
  identifier,
  legend: ["time", "reads"],
  data: [],
  aggregations: {},
});

// ═══════════════════════════════════════════════════════════════════
// The cost control
// ═══════════════════════════════════════════════════════════════════

describe("#82(2) — resolution is attempted only when it could help", () => {
  it("is not needed when the composite identifier was supplied", () => {
    expect(needsIdentifierResolution([{ name: "disk", identifier: DISK_SDA }])).toBe(false);
  });

  it("is not needed when no identifier was supplied at all", () => {
    expect(needsIdentifierResolution([{ name: "cpu" }])).toBe(false);
  });

  it("is needed for a bare name", () => {
    expect(needsIdentifierResolution([{ name: "disk", identifier: "sda" }])).toBe(true);
  });

  it("is needed if ANY entry of a mixed request is bare", () => {
    expect(
      needsIdentifierResolution([
        { name: "disk", identifier: DISK_SDA },
        { name: "disk", identifier: "sdc" },
      ]),
    ).toBe(true);
  });
});

describe("#82(2) — the well-formed path costs nothing extra", () => {
  it("does not read the catalog for a composite identifier", async () => {
    const { calls, reg } = registry(() => [series("disk", DISK_SDA)], CATALOG);
    await reg.execute("reporting", "reporting_get_data", {
      graphs: [{ name: "disk", identifier: DISK_SDA }],
      unit: "HOUR",
      page: 1,
    });
    expect(calls.map((c) => c.method)).toEqual(["reporting.get_data"]);
  });

  it("does not read the catalog for a graph with no identifier", async () => {
    const { calls, reg } = registry(() => [series("cpu", "cpu")], CATALOG);
    await reg.execute("reporting", "reporting_get_data", {
      graphs: [{ name: "cpu" }],
      unit: "HOUR",
      page: 1,
    });
    expect(calls.map((c) => c.method)).toEqual(["reporting.get_data"]);
  });

  it("reads the catalog exactly once for a request with several bare names", async () => {
    const { calls, reg } = registry(
      () => [series("disk", DISK_SDA), series("disk", DISK_SDC)],
      CATALOG,
    );
    await reg.execute("reporting", "reporting_get_data", {
      graphs: [
        { name: "disk", identifier: "sda" },
        { name: "disk", identifier: "sdc" },
      ],
      unit: "HOUR",
      page: 1,
    });
    expect(calls.filter((c) => c.method === "reporting.netdata_graphs")).toHaveLength(1);
  });
});

// ═══════════════════════════════════════════════════════════════════
// Resolution itself
// ═══════════════════════════════════════════════════════════════════

describe("#82(2) — resolveIdentifier", () => {
  it("prefers an exact match over a leading-segment match", () => {
    // `interface` identifiers carry no "|", so the bare form IS the real one.
    expect(resolveIdentifier(["eno1", "eno2"], "eno1")).toEqual({ resolved: "eno1" });
  });

  it("resolves a unique leading segment", () => {
    expect(resolveIdentifier([DISK_SDA, DISK_SDC], "sda")).toEqual({ resolved: DISK_SDA });
  });

  it("reports ambiguity rather than choosing", () => {
    const dupes = ["sda | Serial: FAKEA", "sda | Serial: FAKEB"];
    expect(resolveIdentifier(dupes, "sda")).toEqual({ ambiguous: dupes });
  });

  it("returns null for something that matches nothing", () => {
    expect(resolveIdentifier([DISK_SDA], "sdz")).toEqual({ resolved: null });
  });
});

describe("#82(2) — the request is rewritten", () => {
  it("substitutes the composite identifier and records the substitution", () => {
    const out = resolveRequestedGraphs([{ name: "disk", identifier: "sda" }], CATALOG);
    expect(out.kind).toBe("resolved");
    if (out.kind !== "resolved") return;
    expect(out.graphs).toEqual([{ name: "disk", identifier: DISK_SDA }]);
    expect(out.notes[0]).toContain('"sda" → ');
  });

  it("leaves an unresolvable identifier UNCHANGED, so one failure path handles it", () => {
    // Not an oversight: the post-call verification then reports it with the
    // valid identifier list. Two failure paths for one mistake can drift.
    const out = resolveRequestedGraphs([{ name: "disk", identifier: "sdz" }], CATALOG);
    if (out.kind !== "resolved") throw new Error("expected resolved");
    expect(out.graphs).toEqual([{ name: "disk", identifier: "sdz" }]);
    expect(out.notes).toEqual([]);
  });

  it("leaves a composite identifier untouched", () => {
    const out = resolveRequestedGraphs([{ name: "disk", identifier: DISK_SDA }], CATALOG);
    if (out.kind !== "resolved") throw new Error("expected resolved");
    expect(out.graphs).toEqual([{ name: "disk", identifier: DISK_SDA }]);
  });

  it("surfaces ambiguity for the whole request", () => {
    const out = resolveRequestedGraphs([{ name: "disk", identifier: "sda" }], [
      { name: "disk", identifiers: ["sda | Serial: FAKEA", "sda | Serial: FAKEB"] },
    ]);
    expect(out.kind).toBe("ambiguous");
  });
});

// ═══════════════════════════════════════════════════════════════════
// End to end
// ═══════════════════════════════════════════════════════════════════

describe("#82(2) — through the handler", () => {
  it("the call from the issue now succeeds with a bare 'sda'", async () => {
    const { calls, reg } = registry(() => [series("disk", DISK_SDA)], CATALOG);
    const out = await reg.execute("reporting", "reporting_get_data", {
      graphs: [{ name: "disk", identifier: "sda" }],
      unit: "HOUR",
      page: 1,
    });
    // The middleware was asked for the COMPOSITE form, not the bare one.
    const sent = calls.find((c) => c.method === "reporting.get_data")!.graphs as Array<{
      identifier: string;
    }>;
    expect(sent[0].identifier).toBe(DISK_SDA);
    expect(JSON.parse((out as { content: Array<{ text: string }> }).content[0].text)).toHaveLength(1);
  });

  it("refuses an ambiguous bare name and lists the candidates", async () => {
    const { calls, reg } = registry(() => [], [
      { name: "disk", identifiers: ["sda | Serial: FAKEA", "sda | Serial: FAKEB"] },
    ]);
    const err = await reg
      .execute("reporting", "reporting_get_data", {
        graphs: [{ name: "disk", identifier: "sda" }],
        unit: "HOUR",
        page: 1,
      })
      .catch((e: Error) => e);
    expect((err as Error).message).toMatch(/ambiguous/);
    expect((err as Error).message).toContain("sda | Serial: FAKEA");
    expect((err as Error).message).toContain("sda | Serial: FAKEB");
    // And it refused BEFORE querying, so no wrong answer was ever fetched.
    expect(calls.some((c) => c.method === "reporting.get_data")).toBe(false);
  });

  it("falls back to the caller's identifier when the catalog cannot be read", async () => {
    // The resolver failing must not replace the real outcome with a resolver
    // error, and must not silently look like a resolved call.
    const { calls, reg } = registry(() => [], undefined);
    const err = await reg
      .execute("reporting", "reporting_get_data", {
        graphs: [{ name: "disk", identifier: "sda" }],
        unit: "HOUR",
        page: 1,
      })
      .catch((e: Error) => e);
    expect((err as Error).message).toMatch(/returned no data/);
    expect((err as Error).message).toMatch(/resolution was attempted and failed/);
    // The query still went out, with the identifier as supplied.
    const sent = calls.find((c) => c.method === "reporting.get_data")!.graphs as Array<{
      identifier: string;
    }>;
    expect(sent[0].identifier).toBe("sda");
  });
});

describe("#82(2) — the ambiguity refusal text", () => {
  it("explains why it refuses instead of choosing", () => {
    const msg = ambiguousIdentifierError("disk", "sda", ["sda | A", "sda | B"]);
    expect(msg).toMatch(/Refusing rather than choosing/);
    expect(msg).toMatch(/2 identifiers/);
  });
});

// ═══════════════════════════════════════════════════════════════════
// Public-repo exposure
// ═══════════════════════════════════════════════════════════════════

/**
 * ⚠ This repo and its Actions logs are PUBLIC, and these refusals quote disk
 * identifiers that carry model and SERIAL numbers.
 *
 * That is correct for an MCP caller — the composite string is what they must
 * paste back, so a truncated one would not be actionable — and
 * `reporting_graphs` already returns the same data to the same caller. It is
 * NOT correct for a CI log.
 *
 * `scripts/integration-readonly.mjs` caps recorded error text to the FIRST
 * LINE and 200 characters, and records successes as `ok, N bytes` with no
 * body, so the cap does cover this path today. But it covers it because of
 * where the identifiers happen to sit in the message — reflow the text and
 * the protection silently goes away. These gates re-derive that from the
 * messages themselves, so a reflow fails here rather than in a public log.
 *
 * (The integration script exercises `reporting_graphs`, not
 * `reporting_get_data`, so nothing prints these today. The gate is for when
 * #76 runs or the action list grows.)
 */
describe("#82(2) — no serial reaches the first line of a refusal", () => {
  // Assembled so the hardware-id gate does not match this line itself.
  const SERIAL_BEARING = new RegExp("Serial" + ":", "i");

  it("the missing-graph refusal keeps identifiers off line one", () => {
    const msg = missingGraphsError(
      [{ name: "disk", identifier: "sda" }],
      new Map([["disk", [DISK_SDA, DISK_SDC]]]),
    );
    expect(msg).toContain(DISK_SDA); // it IS in the message, deliberately
    expect(msg.split("\n")[0]).not.toMatch(SERIAL_BEARING);
    expect(msg.split("\n")[0].slice(0, 200)).not.toMatch(SERIAL_BEARING);
  });

  it("the ambiguity refusal keeps candidates off line one", () => {
    const msg = ambiguousIdentifierError("disk", "sda", [DISK_SDA, DISK_SDC]);
    expect(msg).toContain(DISK_SDA);
    expect(msg.split("\n")[0]).not.toMatch(SERIAL_BEARING);
    expect(msg.split("\n")[0].slice(0, 200)).not.toMatch(SERIAL_BEARING);
  });

  it("the integration script still caps error text to one line", () => {
    // The gate above is only protective while this remains true. If the
    // script starts recording whole bodies, the two must be reconsidered
    // together — so assert the behaviour this depends on, not just our half.
    const script = readFileSync(
      new URL("../../scripts/integration-readonly.mjs", import.meta.url),
      "utf8",
    );
    expect(script).toMatch(/split\("\\n"\)\[0\]\.slice\(0, 200\)/);
  });
});
