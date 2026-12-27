import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ToolRegistry } from "../registry.js";
import { ACTION_TIERS, SafetyTier, BLOCKED_ACTIONS } from "../safety.js";
import { isReadAction } from "../access.js";
import {
  annotationsFor,
  dispatch,
  TRUENAS_TOOL_ANNOTATIONS,
  TRUENAS_TOOL_ANNOTATIONS_READ_ONLY,
} from "../mcp-adapter.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel: string) => readFileSync(resolve(REPO, rel), "utf8");

/**
 * Read-only mode (`--read-only` / `TRUENAS_READ_ONLY`).
 *
 * The mechanism under test is that the write surface is removed AT
 * REGISTRATION rather than refused at dispatch. Every assertion here is
 * aimed at that distinction, because a dispatch-time check would satisfy a
 * naive "destructive actions are blocked" test while still advertising every
 * one of them to the model.
 */

/** Register one tool per entry in the tier map, so the registry under test has the real shape. */
function populate(registry: ToolRegistry): ToolRegistry {
  for (const name of Object.keys(ACTION_TIERS)) {
    registry.tool(name, `description of ${name}`, {}, async () => ({
      content: [{ type: "text", text: "{}" }],
    }));
  }
  return registry;
}

// Tier 3 AND classified read — the contract from 2.0.0. Before then this was
// tier 3 alone, which registered 39 actions that change something: stopping an
// app, updating a dataset, creating a snapshot or a VM, starting a scrub,
// sending mail. Derived from both maps so neither needs editing here.
const openActions = Object.entries(ACTION_TIERS)
  .filter(([name, tier]) => tier === SafetyTier.Open && isReadAction(name))
  .map(([name]) => name);
const tier1 = Object.entries(ACTION_TIERS).find(([, t]) => t === SafetyTier.ConfirmWithReason)![0];
const tier2 = Object.entries(ACTION_TIERS).find(([, t]) => t === SafetyTier.Confirm)![0];
const tier0 = [...BLOCKED_ACTIONS][0];

describe("read-only mode drops the write surface at registration", () => {
  const ro = populate(new ToolRegistry({ readOnly: true }));
  const rw = populate(new ToolRegistry());

  it("registers exactly the tier 3 actions THAT READ, derived from both maps", () => {
    // Derived, not a literal: adding an Open action should not need this
    // number edited, and reclassifying one — into another tier, or from read
    // to write — changes what this asserts without anyone touching the test.
    expect([...ro.tools.keys()].sort()).toEqual([...openActions].sort());
  });

  it("registers no action whose tier is not Open", () => {
    for (const tool of ro.tools.values()) expect(tool.tier).toBe(SafetyTier.Open);
  });

  it("the read-write registry still has the full surface (the flag is what differs)", () => {
    expect(rw.tools.has(tier1)).toBe(true);
    expect(rw.tools.has(tier2)).toBe(true);
    expect(rw.tools.size).toBeGreaterThan(ro.tools.size);
  });

  it("records every withheld action: tiers 1 and 2, plus the tier 3 writes", () => {
    expect(ro.withheldByReadOnly.has(tier1)).toBe(true);
    expect(ro.withheldByReadOnly.has(tier2)).toBe(true);
    // Tier 3 writes are withheld too from 2.0.0, so the count is no longer
    // "every tier 1 and 2 action" — it is everything registered minus the reads.
    expect(ro.withheldByReadOnly.size).toBe(
      Object.entries(ACTION_TIERS).filter(
        ([name, t]) => t !== SafetyTier.Open || !isReadAction(name),
      ).length -
        [...BLOCKED_ACTIONS].length,
    );
    // And the headline case: a tier 3 action that changes something is in there.
    expect(ro.withheldByReadOnly.has("app_stop")).toBe(true);
  });

  it("does NOT record tier 0 actions, which stay invisible in every mode", () => {
    // Tier 0 is not "withheld by read-only" — it is withheld always, and a
    // refusal that named it would make it discoverable through the refusal.
    expect(ro.withheldByReadOnly.has(tier0)).toBe(false);
    expect(ro.tools.has(tier0)).toBe(false);
    expect(rw.tools.has(tier0)).toBe(false);
  });

  it("withholds nothing when the flag is off", () => {
    expect(rw.withheldByReadOnly.size).toBe(0);
    expect(rw.readOnly).toBe(false);
  });
});

describe("a withheld action is refused as withheld, not as unknown", () => {
  const ro = populate(new ToolRegistry({ readOnly: true }));

  it("names read-only mode and says the action exists", async () => {
    const result = (await ro.execute("storage", tier1, { confirm: true, reason: "x" })) as {
      error?: string;
    };
    expect(result.error).toContain("READ-ONLY MODE");
    expect(result.error).toContain(tier1);
    // The failure this guards against: an agent reads "unknown action",
    // concludes the server lacks the capability, and reports that to its
    // operator — who turned the flag on and is now debugging a phantom gap.
    expect(result.error).not.toContain("Unknown action");
    expect(result.error).toContain("The action exists and is supported");
  });

  it("is not satisfiable by confirmation, a reason, or a retry", async () => {
    for (const params of [{}, { confirm: true }, { confirm: true, reason: "because" }]) {
      const r = (await ro.execute("storage", tier1, params)) as { error?: string };
      expect(r.error).toContain("READ-ONLY MODE");
    }
  });

  it("a genuinely unknown action still reads as unknown", async () => {
    const r = (await ro.execute("storage", "no_such_action_at_all", {})) as { error?: string };
    expect(r.error).toContain("Unknown action");
    expect(r.error).not.toContain("READ-ONLY");
  });

  it("end to end through dispatch, with confirm at the top level", async () => {
    const result = await dispatch(ro, {
      category: "storage",
      action: tier1,
      confirm: true,
      reason: "operator asked",
    });
    expect(JSON.stringify(result)).toContain("READ-ONLY MODE");
  });
});

describe("read-only mode is stated, not left as an absence", () => {
  const ro = populate(new ToolRegistry({ readOnly: true }));
  const rw = populate(new ToolRegistry());

  it("the category listing announces it and gives the count withheld", () => {
    const listing = ro.listCategories();
    expect(listing).toContain("READ-ONLY MODE is active");
    expect(listing).toContain(String(ro.withheldByReadOnly.size));
    expect(rw.listCategories()).not.toContain("READ-ONLY");
  });

  it("a category emptied by read-only explains why instead of reporting nothing found", () => {
    // Measured: with the current tier map NO category empties out — every
    // one of the 17 keeps at least one tier 3 action — so this branch is
    // defensive rather than reachable today, and the gate says so instead of
    // pretending otherwise. It is still worth holding: a reclassification, or
    // a future category that is write-only, would reach it, and a bare "No
    // actions found" there reads as a defect in the server rather than as the
    // startup flag the operator chose.
    const emptied = [...rw.tools.values()]
      .map((t) => t.category)
      .filter((c) => ![...ro.tools.values()].some((t) => t.category === c));
    expect(emptied).toEqual([]);

    const bare = new ToolRegistry({ readOnly: true });
    expect(bare.listActions("update")).toContain("READ-ONLY MODE is active");
    expect(bare.listActions("update")).not.toMatch(/^No actions found/);
    expect(bare.describeActions("update")).toContain("READ-ONLY MODE is active");
    // And the read-write path still gives the plain answer, so the branch
    // above is about read-only mode and not about emptiness in general.
    expect(new ToolRegistry().listActions("update")).toBe(
      'No actions found in category "update".',
    );
  });

  it("the tool annotations describe the registry that was built", () => {
    // Not cosmetic: a gateway can filter a backend's tools by annotation, so
    // a read-only deployment that announces destructiveHint: true is invisible
    // to the policy that should be admitting it.
    expect(annotationsFor(true)).toBe(TRUENAS_TOOL_ANNOTATIONS_READ_ONLY);
    expect(annotationsFor(false)).toBe(TRUENAS_TOOL_ANNOTATIONS);
    expect(TRUENAS_TOOL_ANNOTATIONS_READ_ONLY.readOnlyHint).toBe(true);
    expect(TRUENAS_TOOL_ANNOTATIONS_READ_ONLY.destructiveHint).toBe(false);
  });
});

describe("the flag has no off switch", () => {
  const cli = read("src/cli.ts");

  it("both channels enable it and neither disables it", () => {
    expect(cli).toContain('args.includes("--read-only")');
    expect(cli).toContain('process.env.TRUENAS_READ_ONLY === "1"');
    // A safety switch with an off switch beside it is one an argument-order
    // mistake can disable. Recovery from "I meant read-only" is a restart.
    expect(cli).not.toMatch(/includes\("--read-write"\)/);
    expect(cli).not.toMatch(/includes\("--no-read-only"\)/);
    expect(cli).not.toMatch(/TRUENAS_READ_ONLY\s*===\s*"(0|false)"/);
  });

  it("is documented in --help and announced on stderr at startup", () => {
    expect(cli).toContain("--read-only          register only actions that read");
    expect(cli).toContain("TRUENAS_READ_ONLY        set '1' or 'true'");
    expect(cli).toMatch(/Read-only mode: only actions that read/);
  });

  it("says in --help and at startup that the TrueNAS key itself is unaffected", () => {
    // The flag constrains this process, not the credential. An operator who
    // believes otherwise has a read-only server holding a key that can wipe
    // the pool, and no reason to think so.
    expect(cli).toContain("READONLY_ADMIN");
    expect(cli).toMatch(/does NOT restrict the TrueNAS API key itself/);
  });
});
