import { describe, it, expect } from "vitest";
import type { TrueNASClient } from "../client.js";
import { buildRegistry } from "../tools/index.js";
import {
  missingGraphs,
  missingGraphsError,
  identifierLeadingSegment,
  looksBareIdentifier,
} from "../reporting.js";

/**
 * Regression gates for #82 — `reporting_get_data` returned `[]` with no error
 * for an identifier that matched nothing.
 *
 * Measured live on 2026-12-12 (TrueNAS 27.0), and the live behaviour is WORSE
 * than the issue reports. With a positive control to rule out a request-shape
 * artefact:
 *
 *   two GOOD disk identifiers              -> 2 rows
 *   one good + one bogus, same graph name  -> 0 rows   <- the good one is LOST
 *   cpu + bogus disk                       -> 1 row (cpu survives)
 *
 * So within a graph name an unmatched identifier does not merely return
 * nothing for itself — it discards the valid series requested alongside it.
 *
 * Also measured, and it narrows the fix usefully: a bogus graph NAME already
 * errors, because the middleware enum-validates it. Only the IDENTIFIER fails
 * silently, so this change is identifier-scoped and does not re-handle a class
 * the middleware already covers.
 */

const DISK_SDA = "sda | Type: HDD | Model: ST18000NM003D-3D | Serial: ZVTAZB5A";
const DISK_SDC = "sdc | Type: HDD | Model: ST18000NM003D-3D | Serial: ZVTAZFMW";

function registry(onGetData: (graphs: unknown) => unknown, catalog?: unknown) {
  const calls: string[] = [];
  const client = {
    call: async (method: string, params: unknown[] = []) => {
      calls.push(method);
      if (method === "reporting.get_data") return onGetData((params as unknown[])[0]);
      if (method === "reporting.netdata_graphs") {
        if (catalog === undefined) throw new Error("catalog unavailable");
        return catalog;
      }
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as TrueNASClient;
  return { calls, reg: buildRegistry(client) };
}

const CATALOG = [
  { name: "cpu", identifiers: null },
  { name: "disk", identifiers: [DISK_SDA, DISK_SDC] },
];

function series(name: string, identifier: string | null) {
  return { name, identifier, legend: ["time", "reads", "writes"], data: [], aggregations: {} };
}

// ═══════════════════════════════════════════════════════════════════
// The unit under the defect
// ═══════════════════════════════════════════════════════════════════

describe("#82 — missingGraphs reconciles the request against the response", () => {
  it("flags a requested identifier that came back with nothing", () => {
    expect(missingGraphs([{ name: "disk", identifier: "sda" }], [])).toEqual([
      { name: "disk", identifier: "sda" },
    ]);
  });

  it("accepts a full composite identifier echoed back verbatim", () => {
    expect(missingGraphs([{ name: "disk", identifier: DISK_SDA }], [series("disk", DISK_SDA)])).toEqual([]);
  });

  it("accepts a bare request reconciled against the composite the server returned", () => {
    // So a resolved bare name does not then report itself missing.
    expect(missingGraphs([{ name: "disk", identifier: "sda" }], [series("disk", DISK_SDA)])).toEqual([]);
  });

  it("does not let one graph's series satisfy a DIFFERENT identifier", () => {
    // The failure that matters: sdc's data must never stand in for sda's.
    expect(
      missingGraphs([{ name: "disk", identifier: "sda" }], [series("disk", DISK_SDC)]),
    ).toEqual([{ name: "disk", identifier: "sda" }]);
  });

  it("treats a graph requested without an identifier as satisfied by its row", () => {
    expect(missingGraphs([{ name: "cpu" }], [series("cpu", "cpu")])).toEqual([]);
  });

  it("flags a no-identifier graph that returned nothing at all", () => {
    expect(missingGraphs([{ name: "cpu" }], [])).toEqual([{ name: "cpu" }]);
  });

  it("reports only the absent entries in a mixed request", () => {
    const absent = missingGraphs(
      [{ name: "cpu" }, { name: "disk", identifier: "sda" }],
      [series("cpu", "cpu")],
    );
    expect(absent).toEqual([{ name: "disk", identifier: "sda" }]);
  });
});

describe("#82 — identifier helpers", () => {
  it("takes the leading segment of a composite identifier", () => {
    expect(identifierLeadingSegment(DISK_SDA)).toBe("sda");
  });
  it("leaves a bare name alone", () => {
    expect(identifierLeadingSegment("eno1")).toBe("eno1");
  });
  it("recognises a bare-looking identifier", () => {
    expect(looksBareIdentifier("sda")).toBe(true);
    expect(looksBareIdentifier(DISK_SDA)).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════
// The handler
// ═══════════════════════════════════════════════════════════════════

describe("#82 — the handler refuses a successful empty result", () => {
  it("throws instead of returning [] for an unmatched identifier", async () => {
    const { reg } = registry(() => [], CATALOG);
    await expect(
      reg.execute("reporting", "reporting_get_data", {
        graphs: [{ name: "disk", identifier: "sda" }],
        unit: "HOUR",
        page: 1,
      }),
    ).rejects.toThrow(/returned no data/);
  });

  it("names the offending identifier", async () => {
    // No catalog: nothing to resolve against, so the identifier is reported
    // exactly as the caller supplied it.
    const { reg } = registry(() => [], undefined);
    await expect(
      reg.execute("reporting", "reporting_get_data", {
        graphs: [{ name: "disk", identifier: "sda" }],
        unit: "HOUR",
        page: 1,
      }),
    ).rejects.toThrow(/"sda"/);
  });

  it("says where a resolved identifier came from, so it is not one the caller never typed", async () => {
    // With a catalog, "sda" resolves to the composite form — and if the data
    // is still missing, naming only the resolved string would be confusing.
    const { reg } = registry(() => [], CATALOG);
    const err = await reg
      .execute("reporting", "reporting_get_data", {
        graphs: [{ name: "disk", identifier: "sda" }],
        unit: "HOUR",
        page: 1,
      })
      .catch((e: Error) => e);
    expect((err as Error).message).toMatch(/a bare identifier was resolved/);
    expect((err as Error).message).toContain('"sda" → ');
  });

  it("lists the valid identifiers, so the next call can be right", async () => {
    const { reg } = registry(() => [], CATALOG);
    const err = await reg
      .execute("reporting", "reporting_get_data", {
        graphs: [{ name: "disk", identifier: "sda" }],
        unit: "HOUR",
        page: 1,
      })
      .catch((e: Error) => e);
    expect((err as Error).message).toContain(DISK_SDA);
    expect((err as Error).message).toMatch(/reporting_graphs/);
  });

  it("says the valid series are discarded too, because they are", async () => {
    // The live measurement: good + bogus in one graph name returns 0 rows.
    // A caller told only "your identifier was wrong" would not know the rest
    // of its request was thrown away.
    const { reg } = registry(() => [], CATALOG);
    const err = await reg
      .execute("reporting", "reporting_get_data", {
        graphs: [
          { name: "disk", identifier: DISK_SDA },
          { name: "disk", identifier: "sda" },
        ],
        unit: "HOUR",
        page: 1,
      })
      .catch((e: Error) => e);
    expect((err as Error).message).toMatch(/discards the valid series/);
  });

  it("still refuses when the catalog read fails, rather than masking the finding", async () => {
    // A resolver failure must not replace a precise answer with its own error.
    const { reg } = registry(() => [], undefined);
    await expect(
      reg.execute("reporting", "reporting_get_data", {
        graphs: [{ name: "disk", identifier: "sda" }],
        unit: "HOUR",
        page: 1,
      }),
    ).rejects.toThrow(/returned no data/);
  });

  it("does NOT read the catalog on the happy path", async () => {
    // The verification must cost a well-formed query nothing.
    const { calls, reg } = registry(() => [series("disk", DISK_SDA)], CATALOG);
    await reg.execute("reporting", "reporting_get_data", {
      graphs: [{ name: "disk", identifier: DISK_SDA }],
      unit: "HOUR",
      page: 1,
    });
    expect(calls).toEqual(["reporting.get_data"]);
  });

  it("passes a complete result through unchanged", async () => {
    // Positive control: without this, every assertion above would pass
    // against a handler that refuses everything.
    const { reg } = registry(() => [series("cpu", "cpu")], CATALOG);
    const out = await reg.execute("reporting", "reporting_get_data", {
      graphs: [{ name: "cpu" }],
      unit: "HOUR",
      page: 1,
    });
    const text = (out as { content: Array<{ text: string }> }).content[0].text;
    expect(JSON.parse(text)).toHaveLength(1);
  });
});

describe("#82 — the refusal text", () => {
  it("tells a caller to omit the identifier for a graph that publishes none", () => {
    const msg = missingGraphsError(
      [{ name: "cpu", identifier: "cpu0" }],
      new Map([["cpu", []]]),
    );
    expect(msg).toMatch(/publishes no identifiers/);
  });

  it("caps a long identifier list rather than dumping it", () => {
    const many = Array.from({ length: 30 }, (_, i) => `sd${i} | Serial: X${i}`);
    const msg = missingGraphsError([{ name: "disk", identifier: "nope" }], new Map([["disk", many]]));
    expect(msg).toMatch(/and 18 more/);
  });
});
