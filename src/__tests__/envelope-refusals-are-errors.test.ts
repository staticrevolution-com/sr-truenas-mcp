import { describe, it, expect, beforeEach } from "vitest";
import { z } from "zod";
import { ToolRegistry } from "../registry.js";
import type { ApprovalOutcome, Approver } from "../approval.js";
import { clearDeclines, FAIL_CLOSED_ON_DRIFT, type StateBinder } from "../confirmation.js";
import { dispatch } from "../mcp-adapter.js";

/**
 * Family B: refusals that already carried MCP content but reported success.
 *
 * The `{ error }` family (#102) was promoted at the SDK boundary. These three
 * already returned a content envelope, so they returned a *successful* one —
 * and for the two declines that is the worst place for it: a person was asked
 * and said no, and the protocol said the call went fine.
 *
 * The discriminator is unchanged and is what keeps the confirm handshake
 * out: *does re-calling as instructed yield the data?* `declinedText()` says
 * in so many words "do NOT re-send it with confirm: true", so re-calling is
 * the one thing a caller must not do — while the confirm-gate warning and
 * REASON REQUIRED say re-call and you get your answer. Both of those stay
 * successes, asserted below so the boundary lives next to the thing it bounds.
 *
 * Asserted through `dispatch()`, so what is checked is what a client sees.
 */

const TIER1 = "dataset_delete";

interface Envelope {
  content: Array<{ text: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

function setup(outcome: () => ApprovalOutcome, facts: () => Record<string, number> = () => ({
  snapshots: 3,
})) {
  let asked = 0;
  let ran = 0;
  const binder: StateBinder = {
    covers: (a) => a === TIER1,
    read: async () => ({
      kind: "state",
      state: { summary: [`  snapshots: ${facts().snapshots}`], facts: facts() },
    }),
  };
  const approver: Approver = {
    canElicit: () => true,
    request: async () => {
      asked += 1;
      return outcome();
    },
  };
  const reg = new ToolRegistry({ stateBinder: binder, approver });
  reg.tool(TIER1, "Delete a dataset", { id: z.string().optional(), dataset: z.string().optional(), confirm: z.boolean().optional(), recursive: z.boolean().optional(), name: z.string().optional() }, async () => {
    ran += 1;
    return { content: [{ type: "text", text: JSON.stringify({ deleted: true }) }] };
  });
  return { reg, counts: () => ({ asked, ran }) };
}

beforeEach(clearDeclines);

describe("a decline is an error result", () => {
  it("a fresh decline reports isError and code approval_declined", async () => {
    const { reg, counts } = setup(() => ({ kind: "declined", detail: "not today" }));
    const r = (await dispatch(reg, {
      category: "storage",
      action: TIER1,
      params: { id: "tank/x" },
    })) as unknown as Envelope;

    expect(r.isError).toBe(true);
    expect(r.structuredContent?.code).toBe("approval_declined");
    expect(r.content[0].text).toContain("DECLINED");
    // The action did not run, which is the fact the flag now agrees with.
    expect(counts()).toEqual({ asked: 1, ran: 0 });
  });

  it("a remembered decline is told apart from a fresh one, and carries its age", async () => {
    // `age_ms` is the one fact a caller cannot derive: the refusal is
    // replayed from the store, so without it there is no way to tell a
    // refusal just earned from one inherited from a call minutes ago. The two
    // codes differ for the same reason — "you were refused" and "you were
    // ALREADY refused and re-sent anyway" are different things to log.
    const { reg, counts } = setup(() => ({ kind: "declined", detail: "not today" }));
    await dispatch(reg, { category: "storage", action: TIER1, params: { id: "tank/x" } });

    const again = (await dispatch(reg, {
      category: "storage",
      action: TIER1,
      params: { id: "tank/x" },
      confirm: true,
      reason: "r",
    })) as unknown as Envelope;

    expect(again.isError).toBe(true);
    expect(again.structuredContent?.code).toBe("approval_declined_remembered");
    expect(typeof again.structuredContent?.age_ms).toBe("number");
    // Asked ONCE: the refusal came from the record, not from a second prompt.
    // Without this, a second decline would satisfy the test while the thing
    // under test — that the record is what refuses — was broken.
    expect(counts()).toEqual({ asked: 1, ran: 0 });
  });
});

describe("the detail+execute refusal gains a code it never had", () => {
  it("reports the cause as the request's own shape", async () => {
    // This path ALREADY returned isError: true — the only refusal in the
    // server that always did, which is why it is not one of the paths this
    // change fixes. It is here because it lacked a code: a caller could tell
    // that something failed but not that the cause was its own request shape,
    // which is the one cause it can fix by itself.
    const { reg } = setup(() => ({ kind: "approved" }));
    const r = (await dispatch(reg, {
      category: "storage",
      action: TIER1,
      detail: true,
      confirm: true,
    })) as unknown as Envelope;

    expect(r.isError).toBe(true);
    expect(r.structuredContent?.code).toBe("detail_with_execution_intent");
    expect(r.content[0].text).toContain("REFUSED");
  });
});

describe("the boundary: what stays a success", () => {
  it("an APPROVED elicitation runs and is a success", async () => {
    const { reg, counts } = setup(() => ({ kind: "approved" }));
    const r = (await dispatch(reg, {
      category: "storage",
      action: TIER1,
      params: { id: "tank/x" },
    })) as unknown as Envelope;

    expect(r.isError).toBeUndefined();
    expect(counts()).toEqual({ asked: 1, ran: 1 });
  });

  it("the confirm-gate warning stays a success — re-calling IS the instruction", async () => {
    // Elicitation unavailable, so the two-call handshake is what happens. This
    // is the production shape on a backend without elicitation, and flagging
    // it would make every destructive-action handshake render as a failure.
    const { reg, counts } = setup(() => ({ kind: "unavailable" }));
    const r = (await dispatch(reg, {
      category: "storage",
      action: TIER1,
      params: { id: "tank/x" },
    })) as unknown as Envelope;

    expect(r.isError).toBeUndefined();
    expect(r.structuredContent).toBeUndefined();
    expect(counts()).toEqual({ asked: 1, ran: 0 });
  });

  it("the drift refusal is deliberately uncoded while it is unreachable", async () => {
    // Not an omission. It is a no-data refusal by the same test as the
    // declines, so it WILL need a code — but the constant that reaches it is
    // false, so no call has ever taken the branch. A marker on an unreachable
    // path is one no caller can observe and no test can exercise, which is
    // how a marker becomes a claim. The gate is this assertion: when the
    // constant flips, this fails and names the work.
    expect(FAIL_CLOSED_ON_DRIFT).toBe(false);
  });
});
