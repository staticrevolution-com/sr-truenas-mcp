import { describe, it, expect } from "vitest";
import type { TrueNASClient } from "../client.js";
import { buildRegistry } from "../tools/index.js";
import { dispatch } from "../mcp-adapter.js";
import {
  ADVISORY_ATTACHMENT_TYPES,
  datasetConsumers,
  describeConsumers,
  isInUse,
  poolConsumers,
} from "../consumers.js";

/**
 * Live in-use refusals.
 *
 * ⚠ **Response shapes here are recorded, not invented.** Every stub payload
 * below is the shape `core.get_methods` publishes on TrueNAS 27.0 for the
 * method being stubbed, cross-checked against live responses from one system
 * on 2026-12-02 — including the real oddity that an attachment's `service` is
 * `null` for a VM and `"cifs"` for an SMB share, and that asking about a
 * PARENT dataset reports a CHILD's periodic task.
 *
 * ⚠ **What these tests cannot do.** They cannot show that the middleware
 * reports a given consumer type; that is a property of TrueNAS, measured
 * separately and cited in `src/consumers.ts`. They show that whatever it
 * reports reaches a refusal, that an unanswered probe refuses too, and that
 * the override is a named parameter rather than a general force flag.
 */

type Handler = (method: string, params: unknown[]) => unknown;

function stub(handler: Handler): TrueNASClient {
  return {
    call: async (method: string, params: unknown[] = []) => handler(method, params),
  } as unknown as TrueNASClient;
}

const text = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0].text;
const err = (result: unknown) => (result as { error?: string }).error ?? "";

/** Live-recorded attachment records, 2026-12-02, TrueNAS 27.0. */
const SMB_SHARE = { type: "SMB Share", service: "cifs", attachments: ["isos"] };
const VM_ATTACHMENT = { type: "VM", service: null, attachments: ["charmworkspaces"] };
const SNAPSHOT_TASK = {
  type: "Snapshot Task",
  service: null,
  attachments: ["data-pool/apps/litellm/postgres"],
};

const CONFIRMED = { confirm: true, reason: "test" };

/** A client that reports the given consumers and records every method called. */
function clientWith(
  consumers: {
    attachments?: unknown[];
    processes?: unknown[];
    extents?: unknown[];
    poolAttachments?: unknown[];
    poolProcesses?: unknown[];
    fail?: string;
  },
  calls: string[] = [],
) {
  return stub((method, params) => {
    calls.push(method);
    if (method === consumers.fail) throw new Error("[ENOENT] middleware said no");
    switch (method) {
      case "pool.dataset.attachments":
        return consumers.attachments ?? [];
      case "pool.dataset.processes":
        return consumers.processes ?? [];
      case "iscsi.extent.query":
        return consumers.extents ?? [];
      case "pool.attachments":
        return consumers.poolAttachments ?? [];
      case "pool.processes":
        return consumers.poolProcesses ?? [];
      case "pool.snapshot.query":
        return [];
      case "pool.dataset.delete":
      case "pool.snapshot.rollback":
        return true;
      case "pool.export":
        return 12345;
      default:
        throw new Error(`unexpected method ${method}`);
    }
  });
}

describe("dataset_delete refuses a dataset something else depends on", () => {
  it("refuses, names every consumer, and does not call the delete", async () => {
    const calls: string[] = [];
    const registry = buildRegistry(
      clientWith({ attachments: [SMB_SHARE, VM_ATTACHMENT, SNAPSHOT_TASK] }, calls),
    );
    const out = text(
      await registry.execute("storage", "dataset_delete", {
        id: "data-pool/apps/litellm",
        ...CONFIRMED,
      }),
    );
    expect(out).toContain("REFUSED");
    // Every consumer, by type AND by identifier — a refusal that says "3
    // dependencies" without naming them cannot be acted on.
    expect(out).toContain("SMB Share");
    expect(out).toContain("isos");
    expect(out).toContain("service: cifs");
    expect(out).toContain("VM");
    expect(out).toContain("charmworkspaces");
    expect(out).toContain("Snapshot Task");
    expect(out).toContain("data-pool/apps/litellm/postgres");
    // The gate must prevent the call, not narrate it.
    expect(calls).not.toContain("pool.dataset.delete");
  });

  it("names the override parameter and warns against setting it from the message", async () => {
    const out = text(
      await buildRegistry(clientWith({ attachments: [SMB_SHARE] })).execute(
        "storage",
        "dataset_delete",
        { id: "data-pool/apps/litellm", ...CONFIRMED },
      ),
    );
    expect(out).toContain("acknowledge_consumers: true");
    expect(out).toContain("Do not set that flag on the strength of this message");
  });

  it("proceeds once the acknowledgement is given, with consumers still present", async () => {
    // Consumers present on purpose: with an empty list this would pass even if
    // the acknowledgement were ignored, because the gate would not fire.
    const calls: string[] = [];
    const registry = buildRegistry(clientWith({ attachments: [SMB_SHARE] }, calls));
    await registry.execute("storage", "dataset_delete", {
      id: "data-pool/apps/litellm",
      acknowledge_consumers: true,
      ...CONFIRMED,
    });
    expect(calls).toContain("pool.dataset.delete");
  });

  it("does not even probe once the acknowledgement is given", async () => {
    const calls: string[] = [];
    await buildRegistry(clientWith({}, calls)).execute("storage", "dataset_delete", {
      id: "data-pool/apps/litellm",
      acknowledge_consumers: true,
      ...CONFIRMED,
    });
    expect(calls).not.toContain("pool.dataset.attachments");
  });

  it("deletes normally when nothing depends on the dataset", async () => {
    const calls: string[] = [];
    await buildRegistry(clientWith({}, calls)).execute("storage", "dataset_delete", {
      id: "data-pool/apps/scratch",
      ...CONFIRMED,
    });
    expect(calls).toContain("pool.dataset.attachments");
    expect(calls).toContain("pool.dataset.delete");
  });

  it("refuses on a process holding it open, without reproducing the command line", async () => {
    const out = text(
      await buildRegistry(
        clientWith({
          processes: [
            // ⚠ The fixture's secret is kept SHORT on purpose. A realistic one
            // trips this machine's pre-commit secret scanner, which is correct
            // of it — and the answer to a gate firing on a fixture is a
            // smaller fixture, not an allowlist pragma that teaches the
            // scanner this shape is fine.
            { pid: 4711, name: "smbd", service: "cifs", cmdline: "smbd --password=pw-fixture" },
          ],
        }),
      ).execute("storage", "dataset_delete", { id: "data-pool/apps/litellm", ...CONFIRMED }),
    );
    expect(out).toContain("REFUSED");
    expect(out).toContain("pid 4711");
    expect(out).toContain("smbd");
    // ⚠ The whole reason cmdline is dropped: it is free text that can carry a
    // credential, and this server's filter matches field NAMES, so it cannot
    // redact a secret inside a string. Naming the process is enough.
    expect(out).not.toContain("pw-fixture");
    expect(out).not.toContain("--password");
  });

  it("refuses on an iSCSI extent backed by the zvol, found by the second probe", async () => {
    // ⚠ Scope: this probe's NECESSITY is unverified — the measured system has
    // no extents, so whether pool.dataset.attachments would have reported one
    // is unknown. Its mechanism is what is gated here.
    const out = text(
      await buildRegistry(
        clientWith({
          extents: [{ id: 3, name: "vmware-lun0", type: "DISK", disk: "zvol/data-pool/lun0" }],
        }),
      ).execute("storage", "dataset_delete", { id: "data-pool/lun0", ...CONFIRMED }),
    );
    expect(out).toContain("iSCSI Extent");
    expect(out).toContain("vmware-lun0");
  });

  it("ignores an extent that refers to a different zvol", async () => {
    const calls: string[] = [];
    await buildRegistry(
      clientWith(
        { extents: [{ id: 3, name: "other", type: "DISK", disk: "zvol/data-pool/somethingelse" }] },
        calls,
      ),
    ).execute("storage", "dataset_delete", { id: "data-pool/lun0", ...CONFIRMED });
    expect(calls).toContain("pool.dataset.delete");
  });
});

describe("an unanswered probe refuses — emptiness is not evidence of absence", () => {
  it("refuses when the attachment probe fails, and says the report is incomplete", async () => {
    const calls: string[] = [];
    const out = text(
      await buildRegistry(
        clientWith({ fail: "pool.dataset.attachments" }, calls),
      ).execute("storage", "dataset_delete", { id: "data-pool/apps/litellm", ...CONFIRMED }),
    );
    expect(out).toContain("REFUSED");
    expect(out).toContain("INCOMPLETE");
    expect(out).toContain("pool.dataset.attachments");
    expect(out).toContain("[ENOENT] middleware said no");
    expect(calls).not.toContain("pool.dataset.delete");
  });

  it("isInUse() treats a failed probe as in use", () => {
    expect(
      isInUse({
        target: "x",
        attachments: [],
        processes: [],
        unavailable: [{ probe: "pool.dataset.attachments", error: "boom" }],
      }),
    ).toBe(true);
    expect(isInUse({ target: "x", attachments: [], processes: [], unavailable: [] })).toBe(false);
  });
});

describe("pool_export refuses while anything is attached to the pool", () => {
  it("names the attachments and reports the cascade/destroy flags it was given", async () => {
    const calls: string[] = [];
    const out = text(
      await buildRegistry(
        clientWith({ poolAttachments: [SMB_SHARE, VM_ATTACHMENT] }, calls),
      ).execute("storage", "pool_export", {
        id: 1,
        cascade: true,
        destroy: true,
        ...CONFIRMED,
      }),
    );
    expect(out).toContain("REFUSED");
    expect(out).toContain("SMB Share");
    expect(out).toContain("DESTROYS THE DATA");
    expect(out).toContain("cascade: true");
    expect(calls).not.toContain("pool.export");
  });

  it("says what cascade: false means instead, and that data survives a plain export", async () => {
    const out = text(
      await buildRegistry(clientWith({ poolAttachments: [SMB_SHARE] })).execute(
        "storage",
        "pool_export",
        { id: 1, cascade: false, destroy: false, ...CONFIRMED },
      ),
    );
    expect(out).toContain("The data survives an export");
    expect(out).toContain("will FAIL or leave things broken");
  });

  it("exports once acknowledged", async () => {
    const calls: string[] = [];
    await buildRegistry(clientWith({ poolAttachments: [SMB_SHARE] }, calls)).execute(
      "storage",
      "pool_export",
      { id: 1, cascade: true, destroy: false, acknowledge_consumers: true, ...CONFIRMED },
    );
    expect(calls).toContain("pool.export");
  });
});

describe("snapshot_rollback refuses while the dataset is in use", () => {
  it("derives the dataset from the snapshot id and names the consumers", async () => {
    const calls: string[] = [];
    const out = text(
      await buildRegistry(clientWith({ attachments: [VM_ATTACHMENT] }, calls)).execute(
        "storage",
        "snapshot_rollback",
        { id: "data-pool/charm-workspaces@before-upgrade", ...CONFIRMED },
      ),
    );
    expect(out).toContain("REFUSED");
    expect(out).toContain("charmworkspaces");
    // The distinct hazard of a rollback: the dataset is not removed, so the
    // dependant keeps running on top of a filesystem that moved backwards.
    expect(out).toContain("discards EVERY write");
    expect(out).toContain("replaced underneath it");
    expect(calls).not.toContain("pool.snapshot.rollback");
  });

  it("warns additionally when recursive would destroy later snapshots", async () => {
    const out = text(
      await buildRegistry(clientWith({ attachments: [VM_ATTACHMENT] })).execute(
        "storage",
        "snapshot_rollback",
        { id: "data-pool/charm-workspaces@old", recursive: true, ...CONFIRMED },
      ),
    );
    expect(out).toContain("cannot be recovered by");
  });

  it("rolls back when nothing depends on the dataset", async () => {
    const calls: string[] = [];
    await buildRegistry(clientWith({}, calls)).execute("storage", "snapshot_rollback", {
      id: "data-pool/scratch@s1",
      ...CONFIRMED,
    });
    expect(calls).toContain("pool.snapshot.rollback");
  });
});

describe("disk_wipe refuses a pool member and a boot device", () => {
  function diskClient(poolDisks: string[], bootDisks: string[], calls: string[] = []) {
    return stub((method, params) => {
      calls.push(method);
      if (method === "pool.get_disks") {
        const id = params[0];
        if (id === null || id === undefined) return poolDisks;
        return id === 1 ? poolDisks : [];
      }
      if (method === "boot.get_disks") return bootDisks;
      if (method === "pool.query") return [{ id: 1, name: "data-pool" }];
      if (method === "disk.wipe") return 999;
      throw new Error(`unexpected method ${method}`);
    });
  }

  it("refuses a pool member and names the owning pool", async () => {
    const calls: string[] = [];
    const out = text(
      await buildRegistry(diskClient(["nvme0n1", "nvme1n1"], ["sdi", "sdj"], calls)).execute(
        "disk",
        "disk_wipe",
        { id: "nvme0n1", dev_name: "nvme0n1", mode: "QUICK", ...CONFIRMED },
      ),
    );
    expect(out).toContain("REFUSED");
    expect(out).toContain('pool "data-pool"');
    expect(calls).not.toContain("disk.wipe");
  });

  it("refuses a BOOT device with the consequence stated plainly", async () => {
    const calls: string[] = [];
    const out = text(
      await buildRegistry(diskClient(["nvme0n1"], ["sdi", "sdj"], calls)).execute(
        "disk",
        "disk_wipe",
        { id: "sdi", dev_name: "sdi", mode: "QUICK", ...CONFIRMED },
      ),
    );
    expect(out).toContain("BOOT POOL device");
    expect(out).toContain("does not come back");
    expect(calls).not.toContain("disk.wipe");
  });

  it("wipes a disk that belongs to neither", async () => {
    const calls: string[] = [];
    await buildRegistry(diskClient(["nvme0n1"], ["sdi"], calls)).execute("disk", "disk_wipe", {
      id: "sdz",
      dev_name: "sdz",
      mode: "QUICK",
      ...CONFIRMED,
    });
    expect(calls).toContain("disk.wipe");
  });

  it("refuses when membership cannot be established at all", async () => {
    const calls: string[] = [];
    const out = text(
      await buildRegistry(
        stub((method) => {
          calls.push(method);
          if (method === "pool.get_disks") throw new Error("[EFAULT] middleware unreachable");
          if (method === "boot.get_disks") return ["sdi"];
          if (method === "disk.wipe") return 1;
          throw new Error(`unexpected method ${method}`);
        }),
      ).execute("disk", "disk_wipe", { id: "sdz", dev_name: "sdz", mode: "QUICK", ...CONFIRMED }),
    );
    expect(out).toContain("cannot establish whether");
    expect(out).toContain("[EFAULT] middleware unreachable");
    expect(calls).not.toContain("disk.wipe");
  });

  it("wipes a pool member once that specific acknowledgement is given", async () => {
    const calls: string[] = [];
    await buildRegistry(diskClient(["nvme0n1"], ["sdi"], calls)).execute("disk", "disk_wipe", {
      id: "nvme0n1",
      dev_name: "nvme0n1",
      mode: "QUICK",
      acknowledge_pool_member: true,
      ...CONFIRMED,
    });
    expect(calls).toContain("disk.wipe");
  });
});

describe("the module keeps no list of consumer kinds", () => {
  it("reports an attachment type it has never heard of", async () => {
    // The point of deriving from pool.dataset.attachments: a consumer type
    // TrueNAS adds after this code was written still refuses, because nothing
    // here enumerates the types.
    const report = await datasetConsumers(
      stub((method) =>
        method === "pool.dataset.attachments"
          ? [{ type: "Quantum Blob Store", service: "qbs", attachments: ["blob-7"] }]
          : [],
      ),
      "data-pool/x",
    );
    expect(isInUse(report)).toBe(true);
    expect(describeConsumers(report).join("\n")).toContain("Quantum Blob Store");
  });

  it("the advisory set is empty, so every attachment refuses", () => {
    // This is the decision, asserted so that narrowing it is a visible change
    // with a failing test rather than a quiet edit.
    expect([...ADVISORY_ATTACHMENT_TYPES]).toEqual([]);
  });

  it("poolConsumers reads the pool-level methods, not the dataset ones", async () => {
    const calls: string[] = [];
    await poolConsumers(
      stub((method) => {
        calls.push(method);
        return [];
      }),
      7,
      "pool 7",
    );
    expect(calls).toEqual(["pool.attachments", "pool.processes"]);
  });
});

describe("an absent target is not an unanswered question", () => {
  /**
   * ⚠ Found by running the probes against the live system, not by reasoning:
   * `pool.dataset.attachments` on `data-pool/.system` returns
   * `[ENOENT] None: PoolDataset data-pool/.system does not exist (code 2)`,
   * and the fail-closed path turned that into an in-use refusal. So every
   * mistyped dataset name produced "a dependency probe failed" instead of the
   * honest "does not exist" — and a gate that fires on typos is a gate people
   * learn to pass a flag past.
   */
  const ENOENT = "TrueNAS API error: [ENOENT] None: PoolDataset data-pool/nope does not exist (code 2)";

  function absentClient(calls: string[] = []) {
    return stub((method) => {
      calls.push(method);
      if (method === "pool.dataset.attachments" || method === "pool.dataset.processes") {
        throw new Error(ENOENT);
      }
      if (method === "iscsi.extent.query") return [];
      if (method === "pool.snapshot.query") return [];
      if (method === "pool.dataset.delete") throw new Error(ENOENT);
      throw new Error(`unexpected method ${method}`);
    });
  }

  it("lets the destructive call report the absence in its own words", async () => {
    const calls: string[] = [];
    // Through dispatch, which is where a handler throw becomes a client-visible
    // error — the registry deliberately does not swallow it.
    const result = await dispatch(buildRegistry(absentClient(calls)), {
      category: "storage",
      action: "dataset_delete",
      params: { id: "data-pool/nope" },
      confirm: true,
      reason: "test",
    });
    // The handler reached the middleware, whose ENOENT is the honest answer.
    expect(calls).toContain("pool.dataset.delete");
    const out = JSON.stringify(result);
    expect(out).toContain("does not exist");
    expect(out).not.toContain("INCOMPLETE");
  });

  it("distinguishes an absence from a probe failure", async () => {
    const absent = await datasetConsumers(
      stub(() => {
        throw new Error(ENOENT);
      }),
      "data-pool/nope",
    );
    expect(absent.targetAbsent).toBe(true);
    expect(absent.unavailable).toEqual([]);
    expect(isInUse(absent)).toBe(false);

    const broken = await datasetConsumers(
      stub(() => {
        throw new Error("TrueNAS API error: [EFAULT] middleware unreachable");
      }),
      "data-pool/real",
    );
    expect(broken.targetAbsent).toBeUndefined();
    expect(broken.unavailable.length).toBe(2);
    expect(isInUse(broken)).toBe(true);
  });

  it("a dependant still wins over a reported absence", async () => {
    // Defensive: if one probe said 'absent' and the other reported a
    // dependant, the dependant is the finding that matters.
    expect(
      isInUse({
        target: "x",
        targetAbsent: true,
        attachments: [SMB_SHARE],
        processes: [],
        unavailable: [],
      }),
    ).toBe(true);
  });

  it("an unrecognised error wording falls back to refusing", () => {
    // If TrueNAS rewords its ENOENT, the match fails and the fail-closed path
    // takes over — a refusal nobody wanted rather than a deletion nobody
    // approved.
    expect(
      isInUse({
        target: "x",
        attachments: [],
        processes: [],
        unavailable: [{ probe: "pool.dataset.attachments", error: "[ENOENT] no such thing" }],
      }),
    ).toBe(true);
  });
});
