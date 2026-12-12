import { describe, it, expect } from "vitest";
import type { TrueNASClient } from "../client.js";
import { buildRegistry } from "../tools/index.js";
import { DEFAULT_SNAPSHOT_PROPERTIES } from "../tools/storage.js";

/**
 * Regression gates for #80 — `snapshot_list` and `snapshot_get` returned
 * `properties: {}` for every snapshot, so no snapshot's size was reachable
 * through this server.
 *
 * Evidence class: the defect and the remedy were BOTH reproduced live against
 * the production middleware on 2026-12-12 (TrueNAS 27.0). The empty object is
 * what the middleware returns when the query asks for no properties; the
 * option that populates it is `extra.properties`, and a top-level
 * `options.properties` is refused outright:
 *
 *   [EAGAIN] [EINVAL] options.properties: Extra inputs are not permitted
 *
 * The assertions below are on the OUTGOING call, deliberately. A test that
 * checked only the returned text would pass against a stub that fabricates
 * properties the real middleware would never have sent — the defect was an
 * omitted request argument, so the request is what has to be gated.
 */

interface Recorded {
  method: string;
  params: unknown[];
}

function recordingRegistry(result: unknown = []) {
  const calls: Recorded[] = [];
  const client = {
    call: async (method: string, params: unknown[] = []) => {
      calls.push({ method, params });
      return result;
    },
  } as unknown as TrueNASClient;
  return { calls, registry: buildRegistry(client) };
}

async function run(action: string, params: Record<string, unknown>, result: unknown = []) {
  const { calls, registry } = recordingRegistry(result);
  const out = await registry.execute("storage", action, params);
  return { calls, out };
}

function optionsOf(call: Recorded): Record<string, unknown> {
  // pool.snapshot.query takes [filters, options]; get_instance takes [id, options]
  return (call.params[1] ?? {}) as Record<string, unknown>;
}

describe("#80 — the default property set", () => {
  it("is non-empty, because asking for nothing is the defect", () => {
    // A negative assertion ("the request carries properties") passes
    // trivially if the default set is empty, which is exactly the broken
    // state. Gate the population, not just the plumbing.
    expect(DEFAULT_SNAPSHOT_PROPERTIES.length).toBeGreaterThan(0);
  });

  it("includes `used`, the only property that answers what a destroy reclaims", () => {
    expect(DEFAULT_SNAPSHOT_PROPERTIES).toContain("used");
  });
});

describe("#80 — snapshot_list asks the middleware for properties", () => {
  it("sends extra.properties by default", async () => {
    const { calls } = await run("snapshot_list", {});
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("pool.snapshot.query");
    expect(optionsOf(calls[0]).extra).toEqual({ properties: DEFAULT_SNAPSHOT_PROPERTIES });
  });

  it("does NOT use a top-level options.properties, which the middleware refuses", async () => {
    const { calls } = await run("snapshot_list", {});
    expect(optionsOf(calls[0])).not.toHaveProperty("properties");
  });

  it("honours an explicit property list", async () => {
    const { calls } = await run("snapshot_list", { properties: ["used"] });
    expect(optionsOf(calls[0]).extra).toEqual({ properties: ["used"] });
  });

  it("omits extra entirely for an explicit empty list (a bare existence check)", async () => {
    const { calls } = await run("snapshot_list", { properties: [] });
    expect(optionsOf(calls[0])).not.toHaveProperty("extra");
  });

  it("still sends the dataset filter server-side alongside the properties", async () => {
    // Guards the #80 change against regressing the 2026-09-13 fix, which is
    // in the same handler and was itself a silently-wrong-empty defect.
    const { calls } = await run("snapshot_list", { dataset: "tank/data", limit: 50 });
    expect(calls[0].params[0]).toEqual([["dataset", "=", "tank/data"]]);
    expect(optionsOf(calls[0]).limit).toBe(50);
    expect(optionsOf(calls[0]).extra).toEqual({ properties: DEFAULT_SNAPSHOT_PROPERTIES });
  });
});

describe("#80 — snapshot_get asks the middleware for properties", () => {
  it("sends extra.properties by default", async () => {
    const { calls } = await run("snapshot_get", { id: "tank/data@snap1" }, {});
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("pool.snapshot.get_instance");
    expect(calls[0].params[0]).toBe("tank/data@snap1");
    expect(optionsOf(calls[0]).extra).toEqual({ properties: DEFAULT_SNAPSHOT_PROPERTIES });
  });

  it("omits the options argument for an explicit empty list", async () => {
    const { calls } = await run("snapshot_get", { id: "tank/data@snap1", properties: [] }, {});
    expect(calls[0].params).toHaveLength(1);
  });
});

describe("#80 — the documented response shape matches the middleware", () => {
  it("describes properties.<key>.value rather than a top-level figure", async () => {
    // The live shape is {value, rawvalue, source, parsed} — NOT the
    // {value, raw, source} that dataset_zfs_query returns. A caller reading
    // node.used gets undefined, which parses as 0 for every row, so the
    // description has to say where the number is.
    const { registry } = recordingRegistry();
    for (const action of ["snapshot_list", "snapshot_get"]) {
      const description = registry.tools.get(action)!.description;
      expect(description).toMatch(/properties\./);
      expect(description).toMatch(/rawvalue|parsed/);
    }
  });
});
