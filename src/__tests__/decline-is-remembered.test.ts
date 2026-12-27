import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { z } from "zod";
import { ToolRegistry } from "../registry.js";
import { SafetyTier } from "../safety.js";
import type { ApprovalOutcome, Approver } from "../approval.js";
import {
  CONFIRM_TOKEN_TTL_MS,
  clearDeclines,
  hasDeclineFor,
  lookupDecline,
  recordDecline,
  type FingerprintState,
  type StateBinder,
} from "../confirmation.js";

/**
 * #87 — a declined elicitation was enforced in prose only.
 *
 * Measured before the fix, with an always-declining approver: the first call
 * refused and did not run; the second call carrying `confirm: true` **never
 * asked again and executed**, as an ordinary success with no annotation saying
 * a person had said no.
 *
 * The mechanism is that the elicitation block is reached only when
 * `needsConfirm && params.confirm !== true`. A re-send carries `confirm: true`,
 * so the condition is false and the decline recorded moments earlier is never
 * consulted — and nothing persisted it, so there was nothing to consult.
 *
 * `declinedText()` already said "do NOT re-send it with confirm: true", and
 * that sentence was enforced by nothing. A caller that reads a refusal, sees
 * `confirm: true` is what the tier gate wants, and supplies it is behaving
 * exactly as the gate's own instructions describe. The wording was both the
 * prevention and the suggestion.
 *
 * NOT an authorization control: a caller that never elicits never acquires
 * a decline to be bound by. These tests cover the path that actually occurs —
 * asked a person, was told no, asked again.
 */

const TIER1 = "dataset_delete";

function approverThat(outcome: () => ApprovalOutcome, onAsk: () => void): Approver {
  return {
    canElicit: () => true,
    request: async (_req) => {
      onAsk();
      return outcome();
    },
  };
}

function setup(opts: {
  outcome?: () => ApprovalOutcome;
  facts?: () => FingerprintState["facts"];
  canElicit?: boolean;
}) {
  let asked = 0;
  let ran = 0;
  const facts = opts.facts ?? (() => ({ snapshots: 3 }));
  const binder: StateBinder = {
    covers: (a) => a === TIER1,
    read: async () => ({
      kind: "state",
      state: { summary: ["  dataset: tank/x", `  snapshots: ${facts().snapshots}`], facts: facts() },
    }),
  };
  const approver = approverThat(
    opts.outcome ?? (() => ({ kind: "declined", detail: "not today" })),
    () => (asked += 1),
  );
  if (opts.canElicit === false) approver.canElicit = () => false;
  const reg = new ToolRegistry({ stateBinder: binder, approver });
  reg.tool(TIER1, "Delete a dataset", { id: z.string().optional(), dataset: z.string().optional(), confirm: z.boolean().optional(), recursive: z.boolean().optional(), name: z.string().optional() }, async () => {
    ran += 1;
    return { content: [{ type: "text", text: JSON.stringify({ deleted: true }) }] };
  });
  return { reg, counts: () => ({ asked, ran }) };
}

const text = (r: unknown): string =>
  (r as { content?: Array<{ text?: string }> }).content?.map((c) => c.text ?? "").join("\n") ?? "";

beforeEach(clearDeclines);
afterEach(() => vi.useRealTimers());

// ═══════════════════════════════════════════════════════════════════
// 1. The exact re-send that was measured
// ═══════════════════════════════════════════════════════════════════

describe("#87 — the measured re-send", () => {
  it("a declined call re-sent with confirm: true is refused and does not run", async () => {
    const { reg, counts } = setup({});

    const first = text(await reg.execute("storage", TIER1, { id: "tank/x" }));
    expect(first).toContain("DECLINED");
    expect(counts()).toEqual({ asked: 1, ran: 0 });

    const second = text(
      await reg.execute("storage", TIER1, { id: "tank/x", confirm: true, reason: "r" }),
    );
    expect(second).toContain("DECLINED");
    expect(second).toContain("ALREADY ANSWERED");
    expect(second).toContain("does NOT override");

    // The load-bearing assertion: `ran` is still 0, and `asked` is still 1.
    // Asked-once proves the refusal came from the RECORD and not from a second
    // prompt — without it, a second decline would make this pass while the
    // actual defect (no record at all) remained.
    expect(counts()).toEqual({ asked: 1, ran: 0 });
  });

  it("a different call to the same action is unaffected", async () => {
    // The record is keyed on the fingerprint, not the action name, so
    // declining one dataset must not refuse a different one.
    const { reg, counts } = setup({ outcome: () => ({ kind: "declined", detail: "no" }) });
    await reg.execute("storage", TIER1, { id: "tank/x" });
    const other = text(await reg.execute("storage", TIER1, { id: "tank/OTHER" }));
    expect(other).toContain("DECLINED");
    expect(other).not.toContain("ALREADY ANSWERED");
    expect(counts().asked).toBe(2); // it asked about the other one
  });
});

// ═══════════════════════════════════════════════════════════════════
// 2. Changed state is a new question
// ═══════════════════════════════════════════════════════════════════

describe("#87 — moving a bound fact re-asks rather than applying the old no", () => {
  it("asks again, and confirm: true alone still does not execute", async () => {
    let snapshots = 3;
    let answer: ApprovalOutcome = { kind: "declined", detail: "not yet" };
    const { reg, counts } = setup({
      facts: () => ({ snapshots }),
      outcome: () => answer,
    });

    await reg.execute("storage", TIER1, { id: "tank/x" });
    expect(counts()).toEqual({ asked: 1, ran: 0 });

    // A periodic task fired: the fact the decline was bound to has moved.
    snapshots = 4;

    // Still declining, so it must still refuse — but by ASKING, not from the
    // record, because this is a state the person never saw.
    const again = text(
      await reg.execute("storage", TIER1, { id: "tank/x", confirm: true, reason: "r" }),
    );
    expect(counts().asked).toBe(2);
    expect(counts().ran).toBe(0);
    expect(again).toContain("DECLINED");
    // Asked afresh, so it is not the already-answered refusal.
    expect(again).not.toContain("ALREADY ANSWERED");

    // And if the person now approves the NEW state, it runs.
    answer = { kind: "approved", reason: "fine now" };
    snapshots = 5;
    await reg.execute("storage", TIER1, { id: "tank/x" });
    expect(counts().ran).toBe(1);
  });
});

// ═══════════════════════════════════════════════════════════════════
// 3. TTL expiry
// ═══════════════════════════════════════════════════════════════════

describe("#87 — a single no does not become permanent", () => {
  it("past the window the decline no longer refuses, and the person is asked again", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T12:00:00Z"));
    let answer: ApprovalOutcome = { kind: "declined", detail: "no" };
    const { reg, counts } = setup({ outcome: () => answer });

    await reg.execute("storage", TIER1, { id: "tank/x" });
    expect(counts()).toEqual({ asked: 1, ran: 0 });

    // Inside the window: refused from the record, nobody asked.
    vi.advanceTimersByTime(CONFIRM_TOKEN_TTL_MS - 1000);
    const inside = text(
      await reg.execute("storage", TIER1, { id: "tank/x", confirm: true, reason: "r" }),
    );
    expect(inside).toContain("ALREADY ANSWERED");
    expect(counts().asked).toBe(1);

    // Past it: a stale answer must not block a legitimate request forever.
    vi.advanceTimersByTime(2000);
    answer = { kind: "approved" };
    await reg.execute("storage", TIER1, { id: "tank/x" });
    expect(counts().asked).toBe(2);
    expect(counts().ran).toBe(1);
  });
});

/**
 * THE TTL IS ENFORCED IN TWO PLACES, AND THE TEST ABOVE GATES NEITHER ONE.
 *
 * Found by mutation, and only because a mutation came back GREEN. Disabling
 * `lookupDecline`'s expiry check alone: suite passes. Disabling
 * `hasDeclineFor`'s alone: suite passes. Disabling BOTH: the test above fails.
 * So the end-to-end test proves the TTL works somewhere, and would not notice
 * either half being deleted.
 *
 * The redundancy is deliberate and both halves are wanted — `hasDeclineFor`
 * needs it so an expired record does not buy a state read (the cost control),
 * and `lookupDecline` needs it to be correct when called on its own. But
 * "wanted" is not "checked", so each is now gated directly.
 *
 * This is the green-mutation trap: had I stopped at "four mutations, four
 * failures" I would have reported a gate I did not have.
 */
describe("#87 — each TTL check is gated on its own, not just in combination", () => {
  it("hasDeclineFor stops reporting a decline past the window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T12:00:00Z"));
    recordDecline(TIER1, { id: "tank/x" }, { snapshots: 3 }, "no");
    expect(hasDeclineFor(TIER1, { id: "tank/x" })).toBe(true);
    vi.advanceTimersByTime(CONFIRM_TOKEN_TTL_MS + 1);
    expect(hasDeclineFor(TIER1, { id: "tank/x" })).toBe(false);
  });

  it("lookupDecline returns none past the window, even with matching facts", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T12:00:00Z"));
    recordDecline(TIER1, { id: "tank/x" }, { snapshots: 3 }, "no");
    expect(lookupDecline(TIER1, { id: "tank/x" }, { snapshots: 3 }).kind).toBe("declined");
    vi.advanceTimersByTime(CONFIRM_TOKEN_TTL_MS + 1);
    expect(lookupDecline(TIER1, { id: "tank/x" }, { snapshots: 3 }).kind).toBe("none");
  });

  it("the confirm-control fields are excluded from the key, as they are for a token", () => {
    // Otherwise the confirming call would never match the declined one — the
    // record would be keyed on params that differ by construction.
    recordDecline(TIER1, { id: "tank/x" }, { snapshots: 3 }, "no");
    expect(
      lookupDecline(TIER1, { id: "tank/x", confirm: true, reason: "r" }, { snapshots: 3 }).kind,
    ).toBe("declined");
  });

  it("an unbindable call records a WEAKER record, keyed on params alone", () => {
    // Stated rather than hidden: where the state could not be read there are
    // no facts to bind to, so the record cannot notice the world moving. It
    // still refuses the same call, which is the behaviour that matters, but
    // it is a params-only match and the TTL is the only thing bounding it.
    recordDecline(TIER1, { id: "tank/x" }, undefined, "no");
    expect(lookupDecline(TIER1, { id: "tank/x" }, undefined).kind).toBe("declined");
    // And a bindable read of the same call is a different question, not a hit.
    expect(lookupDecline(TIER1, { id: "tank/x" }, { snapshots: 3 }).kind).toBe("stale-state");
  });
});

// ═══════════════════════════════════════════════════════════════════
// 4. Negative controls
// ═══════════════════════════════════════════════════════════════════

describe("#87 — negative controls", () => {
  it("an approved elicitation is unaffected", async () => {
    const { reg, counts } = setup({ outcome: () => ({ kind: "approved", reason: "ok" }) });
    await reg.execute("storage", TIER1, { id: "tank/x" });
    await reg.execute("storage", TIER1, { id: "tank/x" });
    expect(counts()).toEqual({ asked: 2, ran: 2 });
  });

  it("a tier-3 action never consults any of this", async () => {
    // Asserted through the registry rather than by reading the code: a read
    // must not become refusable because something else was declined.
    let ran = 0;
    const binder: StateBinder = {
      covers: () => true,
      read: async () => ({ kind: "state", state: { summary: [], facts: { x: 1 } } }),
    };
    const reg = new ToolRegistry({
      stateBinder: binder,
      approver: { canElicit: () => true, request: async () => ({ kind: "declined", detail: "no" }) },
    });
    reg.tool("dataset_list", "List datasets", { id: z.string().optional(), dataset: z.string().optional(), confirm: z.boolean().optional(), recursive: z.boolean().optional(), name: z.string().optional() }, async () => {
      ran += 1;
      return { content: [{ type: "text", text: "[]" }] };
    });
    expect(reg.tools.get("dataset_list")!.tier).toBe(SafetyTier.Open);
    await reg.execute("storage", "dataset_list", {});
    await reg.execute("storage", "dataset_list", {});
    expect(ran).toBe(2);
  });

  it("no state read happens on a confirm path with no decline on file", async () => {
    // The cost control. The decline check needs live facts, and that read
    // is on the hot path. It must be paid only by a call that actually has a
    // decline recorded against it.
    let reads = 0;
    const binder: StateBinder = {
      covers: (a) => a === TIER1,
      read: async () => {
        reads += 1;
        return { kind: "state", state: { summary: [], facts: { snapshots: 3 } } };
      },
    };
    const reg = new ToolRegistry({ stateBinder: binder });
    reg.tool(TIER1, "Delete a dataset", { id: z.string().optional(), dataset: z.string().optional(), confirm: z.boolean().optional(), recursive: z.boolean().optional(), name: z.string().optional() }, async () => ({
      content: [{ type: "text", text: "{}" }],
    }));
    await reg.execute("storage", TIER1, { id: "tank/x", confirm: true, reason: "r" });
    expect(reads).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════
// 5. Elicitation unavailable must refuse, not fall through
// ═══════════════════════════════════════════════════════════════════

describe("#87 — a decline outranks the handshake fallback", () => {
  it("refuses for the rest of the window even where elicitation is gone", async () => {
    /**
     * Falling through to the two-call handshake here would let the caller
     * approve on the person's behalf moments after they declined.
     *
     * The suite already refuses exactly that for a CANCELLED prompt. Treating
     * a decline more weakly than a cancellation would be backwards — a
     * cancellation is the absence of an answer; a decline IS one.
     */
    let answer: ApprovalOutcome = { kind: "declined", detail: "no" };
    let canElicit = true;
    let ran = 0;
    const binder: StateBinder = {
      covers: (a) => a === TIER1,
      read: async () => ({ kind: "state", state: { summary: [], facts: { snapshots: 3 } } }),
    };
    const reg = new ToolRegistry({
      stateBinder: binder,
      approver: { canElicit: () => canElicit, request: async () => answer },
    });
    reg.tool(TIER1, "Delete a dataset", { id: z.string().optional(), dataset: z.string().optional(), confirm: z.boolean().optional(), recursive: z.boolean().optional(), name: z.string().optional() }, async () => {
      ran += 1;
      return { content: [{ type: "text", text: "{}" }] };
    });

    await reg.execute("storage", TIER1, { id: "tank/x" });
    expect(ran).toBe(0);

    // The client goes away — exactly the situation the handshake exists for.
    canElicit = false;
    const out = text(
      await reg.execute("storage", TIER1, { id: "tank/x", confirm: true, reason: "r" }),
    );
    expect(out).toContain("ALREADY ANSWERED");
    expect(out).not.toContain("HIGH-RISK OPERATION");
    expect(ran).toBe(0);
  });
});
