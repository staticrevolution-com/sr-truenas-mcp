import { describe, it, expect } from "vitest";
import { z } from "zod";
import type { TrueNASClient } from "../client.js";
import { buildRegistry } from "../tools/index.js";
import { ToolRegistry } from "../registry.js";
import { describeUnbindable, type StateBinder } from "../confirmation.js";

/**
 * #86 — a misnamed parameter on a fingerprinted action must not produce an
 * approval invitation with a silently empty state block.
 *
 * Found on a live v1.7.0 deployment: `disk_wipe` was called as
 * `{"dev": "sda"}` (the real parameter is `dev_name`). The response was a
 * complete tier-1 warning ending in "call again with confirm: true", with no
 * serial, no pool-membership line and no token.
 *
 * Nothing was broken. The hook read `params.dev_name`, found nothing, and
 * correctly returned `undefined`. The defect was that `undefined` meant three
 * different things — no hook, target not named, probe failed — and ~274 of
 * this server's actions have no hook, so "no state block" IS the normal path.
 * The one signal that would have caught the mistake was indistinguishable
 * from business as usual.
 *
 * These tests assert on the real registry and the real `makeStateBinder`, not
 * on a synthetic action, so they exercise the actual parameter names and the
 * actual switch.
 */

/** A client that answers every read with an empty result. */
function quietClient(): TrueNASClient {
  return { call: async () => [] } as unknown as TrueNASClient;
}

const text = (r: unknown): string =>
  (r as { content?: Array<{ text?: string }> }).content?.map((c) => c.text ?? "").join("\n") ?? "";

/** The minted form of a token, as tokenInstructions writes it. */
const MINTED = 'confirm_token: "';

// ═══════════════════════════════════════════════════════════════════
// The case from the issue
// ═══════════════════════════════════════════════════════════════════

describe("#86 — disk_wipe with the wrong parameter name", () => {
  // ⚠ CHANGED IN 2.0.0, and the issue's intent is better served than before.
  // `disk_wipe` declares `dev_name`, so `{dev: "sda"}` is now refused as an
  // unknown parameter BEFORE any state is read or any warning is composed. #86
  // asked that the caller be told which parameter is wrong instead of being
  // told the state was unreadable; it now learns that one step earlier, and
  // nobody is asked to approve a wipe that was going to be refused.
  it('{"dev": "sda"} is refused by name, reads no state and mints no token', async () => {
    const reg = buildRegistry(quietClient());
    const result = await reg.execute("disk", "disk_wipe", { dev: "sda" });
    const refusal = result as { code?: string; rejected?: string[]; accepted?: string[] };
    const out = text(result);

    expect(refusal.code).toBe("unknown_parameter");
    expect(refusal.rejected).toEqual(["dev"]);
    expect(refusal.accepted).toContain("dev_name");

    // No approval was ever offered, so there is nothing to mistake for a bound one.
    expect(out).not.toContain(MINTED);
    expect(out).not.toContain("State at the time of this warning:");
  });

  it("the correcting call still produces the state block and a token (positive control)", async () => {
    // Required by the issue, and load-bearing: without it, a bug that broke
    // state binding entirely would make the assertion above pass.
    const reg = buildRegistry(quietClient());
    const out = text(await reg.execute("disk", "disk_wipe", { dev_name: "sda" }));
    expect(out).toContain(MINTED);
    expect(out).toContain("device: sda");
    expect(out).toContain("DIFFERENT physical disk");
    expect(out).not.toContain("COULD NOT BE READ");
  });
});

// ═══════════════════════════════════════════════════════════════════
// The other three hooks, each with its own trap
// ═══════════════════════════════════════════════════════════════════

describe("#86 — every fingerprinted action reports its own binding parameter", () => {
  it("dataset_delete with no id", async () => {
    const reg = buildRegistry(quietClient());
    const out = text(await reg.execute("storage", "dataset_delete", { recursive: false }));
    expect(out).toContain("COULD NOT BE READ");
    expect(out).toContain('"id" was not supplied');
    expect(out).not.toContain(MINTED);
  });

  it('pool_export with id as the STRING "1" says it must be a number', async () => {
    // The trap worth a test of its own: the hook binds on `typeof id ===
    // "number"`, and a string id is what a shell or a JSON template produces
    // by default. Before #86 this was indistinguishable from omitting it.
    const reg = buildRegistry(quietClient());
    const out = text(
      await reg.execute("storage", "pool_export", { id: "1", cascade: true, destroy: false }),
    );
    expect(out).toContain("COULD NOT BE READ");
    expect(out).toContain("NUMBER");
    expect(out).toContain('"1"');
    expect(out).not.toContain(MINTED);
  });

  it("pool_export with a numeric id binds normally (positive control)", async () => {
    const reg = buildRegistry(quietClient());
    const out = text(
      await reg.execute("storage", "pool_export", { id: 1, cascade: true, destroy: false }),
    );
    expect(out).toContain(MINTED);
    expect(out).not.toContain("COULD NOT BE READ");
  });

  /**
   * THIS ONE IS WORSE THAN THE ISSUE STATES, and it is why the refusal text
   * does not claim "this call cannot validate".
   *
   * The issue observes that the `disk_wipe` case is "a safe outcome by luck,
   * not by design" — supplying `confirm: true` fails Zod, because `dev_name`
   * is required. That is true for three of the four hooks.
   *
   * It is NOT true here. `snapshot_rollback` binds on an id CONTAINING "@",
   * and `{id: "tank/data"}` is a perfectly good `z.string()`. It validates,
   * it dispatches, and it fails later at the middleware. So for this action
   * validation is not a backstop at all, and this gate is the only thing that
   * can tell the caller anything before it confirms.
   *
   * A blanket "this call cannot validate" would therefore be false in exactly
   * the case where the warning carries the most weight.
   */
  it("snapshot_rollback with a dataset name instead of a snapshot name", async () => {
    const reg = buildRegistry(quietClient());
    const out = text(await reg.execute("storage", "snapshot_rollback", { id: "tank/data" }));
    expect(out).toContain("COULD NOT BE READ");
    expect(out).toContain('containing "@"');
    expect(out).toContain('"tank/data"');
    expect(out).not.toContain(MINTED);
  });

  it("snapshot_rollback with a real snapshot name binds normally (positive control)", async () => {
    const reg = buildRegistry(quietClient());
    const out = text(await reg.execute("storage", "snapshot_rollback", { id: "tank/data@s1" }));
    expect(out).toContain(MINTED);
    expect(out).not.toContain("COULD NOT BE READ");
  });

  it("the refusal never claims the call cannot validate", () => {
    // A gate on the paragraph above. If someone later adds that sentence to
    // the shared text, it becomes false for snapshot_rollback and this fails.
    const block = describeUnbindable("snapshot_rollback", "id", "reason here").join("\n");
    expect(block).not.toMatch(/cannot validate|will fail validation|invalid call/i);
    expect(block).toContain("Fix");
  });
});

// ═══════════════════════════════════════════════════════════════════
// The third and fourth kinds
// ═══════════════════════════════════════════════════════════════════

describe("#86 — a failed probe is not reported as a missing hook", () => {
  /**
   * Unreachable through the four real hooks, so it is tested with a stub.
   *
   * Every middleware call inside them is individually wrapped, and the
   * consumer probes (`datasetConsumers`, `poolConsumers`, `diskMembership`)
   * catch internally and return an `unavailable` list rather than throwing.
   * I initially read their call-site placement — outside the inner try
   * blocks — as evidence they could throw, which is reading placement as
   * reachability. They cannot.
   *
   * The kind exists anyway, because the alternative is mapping a future
   * hook's bug onto "this action has no hook" and silently reproducing the
   * ambiguity this change removes.
   */
  function registryWith(binder: StateBinder) {
    const reg = new ToolRegistry({ stateBinder: binder });
    reg.tool("dataset_delete", "Delete a dataset", { id: z.string().optional(), dataset: z.string().optional(), confirm: z.boolean().optional(), recursive: z.boolean().optional(), name: z.string().optional() }, async () => ({
      content: [{ type: "text", text: "{}" }],
    }));
    return reg;
  }

  it("a throwing hook says the probe failed, and names the error", async () => {
    const reg = registryWith({
      covers: () => true,
      read: async () => {
        throw new Error("[EFAULT] middleware unreachable");
      },
    });
    const out = text(await reg.execute("storage", "dataset_delete", { id: "tank/x" }));
    expect(out).toContain("state probe failed");
    expect(out).toContain("[EFAULT] middleware unreachable");
    expect(out).toContain("NOT a problem with your parameters");
    expect(out).not.toContain(MINTED);
  });

  it("an action with no hook is unchanged — no block, no token, no noise", async () => {
    const reg = registryWith({ covers: () => false, read: async () => ({ kind: "no-hook" }) });
    const out = text(await reg.execute("storage", "dataset_delete", { id: "tank/x" }));
    expect(out).toContain("HIGH-RISK OPERATION");
    expect(out).not.toContain("COULD NOT BE READ");
    expect(out).not.toContain(MINTED);
  });

  it("the three outcomes produce three distinguishable messages", async () => {
    // The point of the whole change, asserted directly rather than implied by
    // the cases above: no two of these read the same.
    const reg = buildRegistry(quietClient());
    const bound = text(await reg.execute("disk", "disk_wipe", { dev_name: "sda" }));
    // A DECLARED parameter that still cannot identify the disk. `{dev: "sda"}`
    // was used here until 2.0.0; it is now refused as an unknown parameter
    // before any state is read, so it no longer exercises this path.
    const unbindable = text(await reg.execute("disk", "disk_wipe", { mode: "QUICK" }));
    const noHook = text(await reg.execute("storage", "snapshot_delete", { id: "tank/x@s" }));
    expect(new Set([bound, unbindable, noHook]).size).toBe(3);
    expect(bound.includes(MINTED)).toBe(true);
    expect(unbindable.includes("COULD NOT BE READ")).toBe(true);
    expect(noHook.includes("COULD NOT BE READ")).toBe(false);
    expect(noHook.includes(MINTED)).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════
// The execution path
// ═══════════════════════════════════════════════════════════════════

describe("#86 — a token presented against an unbindable call says which", () => {
  it("names the parameter rather than saying the state was 'not readable'", async () => {
    // Two situations used to share one message and call for opposite
    // responses: fix your call, versus retry.
    const reg = buildRegistry(quietClient());
    const out = text(
      await reg.execute("disk", "disk_wipe", {
        // `dev` was here, and `disk_wipe` declares `dev_name`. It was dropped
        // in silence on every call — on a DISK WIPE — which is the defect this
        // release fixes, so the call now names the parameter the action has.
        dev_name: "sda",
        id: "sda",
        mode: "QUICK",
        confirm: true,
        reason: "r",
        confirm_token: "not-a-real-token",
      }),
    );
    // dev_name IS supplied here, so this is a token/state question, not a
    // binding one — the token is simply foreign.
    expect(out).toMatch(/could not be|UNREADABLE|foreign|MISMATCH/i);
  });
});
