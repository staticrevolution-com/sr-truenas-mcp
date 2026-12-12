import { describe, it, expect } from "vitest";
import type { TrueNASClient } from "../client.js";
import { buildRegistry } from "../tools/index.js";
import { validateDatasetName } from "../validation.js";

/**
 * Regression gates for #81 — `dataset_zfs_query` rejected snapshot paths with
 * a charset error.
 *
 * ⚠ THE ISSUE'S PROPOSED FIX WAS WRONG, and these gates exist mostly to stop
 * it being applied later. #81 asked for a `validateZfsResourceName` that
 * permits `@`, on the premise that "`zfs.resource.query` underneath is happy
 * to be asked about a snapshot". That premise was explicitly unverified, and
 * it is false. Measured against the live middleware on 2026-12-12:
 *
 *   paths: ["pool/ds@snap"]  -> [EINVAL] zfs.resource.query: Use
 *                               `zfs.resource.snapshot.query` to query
 *                               snapshot information.
 *   paths: ["pool/ds#mark"]  -> [EINVAL] [EZFS_INVALIDNAME]: bookmark
 *                               delimiter '#' is not expected here
 *
 * `zfs.resource.query` does not address snapshots at all. Loosening the
 * validator would not have made them reachable — it would have replaced one
 * refusal with another, further away, and discarded the only actionable fact
 * (which action DOES answer the question).
 *
 * So the defect was never the charset. It was that the message named
 * characters when the caller's mistake was the address space.
 */

function registryRecording() {
  const calls: string[] = [];
  const client = {
    call: async (method: string) => {
      calls.push(method);
      return [];
    },
  } as unknown as TrueNASClient;
  return { calls, registry: buildRegistry(client) };
}

describe("#81 — a snapshot path gets an actionable error", () => {
  it("names snapshot_list, not the permitted character set", async () => {
    const { registry } = registryRecording();
    await expect(
      registry.execute("storage", "dataset_zfs_query", {
        paths: ["data-pool/vm@auto-2026-12-06_00-00"],
      }),
    ).rejects.toThrow(/snapshot_list/);
  });

  it("offers the dataset filter already filled in, so the next call is obvious", async () => {
    const { registry } = registryRecording();
    await expect(
      registry.execute("storage", "dataset_zfs_query", {
        paths: ["data-pool/vm@auto-2026-12-06_00-00"],
      }),
    ).rejects.toThrow(/data-pool\/vm/);
  });

  it("does NOT complain about characters, which was the unhelpful message", async () => {
    const { registry } = registryRecording();
    const err = await registry
      .execute("storage", "dataset_zfs_query", { paths: ["data-pool/vm@snap"] })
      .catch((e: Error) => e);
    expect((err as Error).message).not.toMatch(/may only contain alphanumerics/);
  });

  it("refuses before reaching the middleware, so no pointless round trip", async () => {
    // The middleware would refuse this too. Failing locally is not merely an
    // optimisation: the local message can name the right action, and the
    // middleware's cannot name anything in this server's vocabulary.
    const { calls, registry } = registryRecording();
    await registry
      .execute("storage", "dataset_zfs_query", { paths: ["data-pool/vm@snap"] })
      .catch(() => undefined);
    expect(calls).toEqual([]);
  });

  it("checks every element of paths, not just the first", async () => {
    const { calls, registry } = registryRecording();
    await expect(
      registry.execute("storage", "dataset_zfs_query", {
        paths: ["data-pool/ok", "data-pool/vm@snap"],
      }),
    ).rejects.toThrow(/snapshot_list/);
    expect(calls).toEqual([]);
  });
});

describe("#81 — a bookmark path gets its own error", () => {
  it("is named as a bookmark rather than a charset problem", async () => {
    const { registry } = registryRecording();
    await expect(
      registry.execute("storage", "dataset_zfs_query", { paths: ["data-pool/vm#keep"] }),
    ).rejects.toThrow(/bookmark/);
  });
});

describe("#81 — the positive control", () => {
  it("an ordinary dataset path still reaches the middleware", async () => {
    // Without this, every assertion above would pass against a handler that
    // refuses everything.
    const { calls, registry } = registryRecording();
    await registry.execute("storage", "dataset_zfs_query", { paths: ["data-pool/ix-apps"] });
    expect(calls).toEqual(["zfs.resource.query"]);
  });
});

describe("#81 — validateDatasetName must stay narrow", () => {
  /**
   * This is the gate that matters most. #81's suggested remedy was to widen
   * the ZFS-side charset; it is shared by 8 call sites including
   * `dataset_create` and `replication_create`, and widening it there would be
   * a real weakening for no gain, since the middleware refuses `@` anyway.
   */
  it("still rejects '@', so nobody re-applies the proposed fix", () => {
    expect(() => validateDatasetName("tank/data@snap")).toThrow();
  });

  it("still rejects '#'", () => {
    expect(() => validateDatasetName("tank/data#mark")).toThrow();
  });

  it("still rejects traversal and null bytes", () => {
    expect(() => validateDatasetName("tank/../etc")).toThrow(/traversal/);
    expect(() => validateDatasetName("tank/\0data")).toThrow(/null bytes/);
  });

  it("still accepts the names it is supposed to", () => {
    expect(validateDatasetName("tank/data")).toBe("tank/data");
    expect(validateDatasetName("data-pool/ix-apps")).toBe("data-pool/ix-apps");
  });
});
