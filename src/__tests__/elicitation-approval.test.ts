import { describe, it, expect, beforeEach } from "vitest";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ToolRegistry } from "../registry.js";
import {
  ELICITATION_TIMEOUT_MS,
  type ApprovalOutcome,
  type ApprovalRequest,
  type Approver,
} from "../approval.js";
import { clearDeclines } from "../confirmation.js";
import type { FingerprintState, StateBinder, StateReadResult } from "../confirmation.js";

/**
 * Required since #87. The decline store is deliberately module state in a
 * long-lived process, so without this a decline recorded by one test refuses
 * the next test's identical call — which is the feature working, not a bug,
 * and is worth knowing about when adding tests here.
 */
beforeEach(clearDeclines);

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel: string) => readFileSync(resolve(REPO, rel), "utf8");

/**
 * Human approval via MCP elicitation, with the two-call handshake as fallback.
 *
 * **The property under test is not "elicitation works" — it is that
 * elicitation can never make things worse.** A client that cannot elicit, one
 * that claims it can and errors, and one that never answers must all land on
 * the existing warning text with the existing semantics. That is what makes
 * this safe for a server whose primary consumer is an unattended agent behind
 * a gateway, and it is what most of these tests assert.
 */

const TIER1 = "dataset_delete";
const TIER2 = "snapshot_delete";

function registry(opts: {
  approver?: Approver;
  binder?: StateBinder;
  onRun?: (params: Record<string, unknown>) => void;
}) {
  const r = new ToolRegistry({ approver: opts.approver, stateBinder: opts.binder });
  for (const name of [TIER1, TIER2]) {
    r.tool(name, `Description of ${name}`, { id: z.string().optional(), dataset: z.string().optional(), confirm: z.boolean().optional(), recursive: z.boolean().optional(), name: z.string().optional() }, async (params) => {
      opts.onRun?.(params);
      return { content: [{ type: "text", text: JSON.stringify({ ran: name }, null, 2) }] };
    });
  }
  return r;
}

const text = (result: unknown) =>
  (result as { content: Array<{ text: string }> }).content.map((c) => c.text).join("\n---\n");

/** An approver that records what it was asked and answers as told. */
function fakeApprover(
  outcome: ApprovalOutcome | (() => Promise<ApprovalOutcome>),
  capable = true,
): Approver & { asked: ApprovalRequest[] } {
  const asked: ApprovalRequest[] = [];
  return {
    asked,
    canElicit: () => capable,
    request: async (req) => {
      asked.push(req);
      return typeof outcome === "function" ? outcome() : outcome;
    },
  };
}

const binder: StateBinder = {
  covers: (a) => a === TIER1,
  read: async (): Promise<StateReadResult> => ({
    kind: "state",
    state: {
      summary: ["  dataset: tank/x", "  snapshots: 3"],
      facts: { snapshots: 3 },
    },
  }),
};

describe("a person who approves replaces the second call", () => {
  it("runs the action, with no confirm argument ever supplied", async () => {
    let ranWith: Record<string, unknown> | undefined;
    const approver = fakeApprover({ kind: "approved", reason: "retiring the service" });
    const r = registry({ approver, onRun: (p) => (ranWith = p) });

    const out = text(await r.execute("storage", TIER1, { id: "tank/x" }));

    expect(ranWith).toBeDefined();
    expect(out).toContain('"ran": "dataset_delete"');
    // Recorded on the result: the approval did not arrive as an argument, so
    // nothing else in the transcript would show that a person said yes.
    expect(out).toContain("Approved interactively");
    expect(out).toContain("retiring the service");
  });

  it("is asked with the SAME text the fallback would have returned", async () => {
    // The thing a person approves must be the thing the handshake describes.
    // Two renderings would drift, and the one a human reads is the one that
    // matters.
    const approver = fakeApprover({ kind: "unavailable", detail: "no" });
    const r = registry({ approver, binder });
    const fallback = text(await r.execute("storage", TIER1, { id: "tank/x" }));
    expect(approver.asked).toHaveLength(1);
    expect(approver.asked[0].message).toBe(fallback);
    // And it carries the live state, so the person sees what they approve.
    expect(approver.asked[0].message).toContain("snapshots: 3");
  });

  it("asks for a reason on tier 1 and not on tier 2", async () => {
    const a1 = fakeApprover({ kind: "approved", reason: "r" });
    await registry({ approver: a1 }).execute("storage", TIER1, { id: "tank/x" });
    expect(a1.asked[0].requireReason).toBe(true);

    const a2 = fakeApprover({ kind: "approved" });
    await registry({ approver: a2 }).execute("storage", TIER2, { id: "tank/x@s" });
    expect(a2.asked[0].requireReason).toBe(false);
  });

  it("satisfies the tier 1 reason requirement from the form, not from the caller", async () => {
    let ranWith: Record<string, unknown> | undefined;
    const r = registry({
      approver: fakeApprover({ kind: "approved", reason: "decommissioned 2026-12-02" }),
      onRun: (p) => (ranWith = p),
    });
    const out = text(await r.execute("storage", TIER1, { id: "tank/x" }));
    expect(out).not.toContain("REASON REQUIRED");
    expect(ranWith).toBeDefined();
    expect(out).toContain("decommissioned 2026-12-02");
  });

  it("does not fail an approval a person just gave when the form omits the reason", async () => {
    // The form marks reason required, but a client is free to return content
    // that does not match. Refusing here would discard a real human decision
    // over a protocol detail.
    const r = registry({ approver: fakeApprover({ kind: "approved" }) });
    const out = text(await r.execute("storage", TIER1, { id: "tank/x" }));
    expect(out).toContain('"ran": "dataset_delete"');
    expect(out).not.toContain("REASON REQUIRED");
  });

  it("is not called 'unbound' — an elicited approval is state-bound by construction", async () => {
    // The state was read in this same call and shown to the approver, so there
    // is no second round trip for drift to happen in.
    const r = registry({ approver: fakeApprover({ kind: "approved", reason: "r" }), binder });
    const out = text(await r.execute("storage", TIER1, { id: "tank/x" }));
    expect(out).not.toContain("not state-bound");
  });
});

describe("a person who declines is a decision, not a missing parameter", () => {
  it("refuses, does not run, and says explicitly not to retry with confirm", async () => {
    let ran = false;
    const r = registry({
      approver: fakeApprover({ kind: "declined", detail: "The client reported that the user declined the request." }),
      onRun: () => (ran = true),
    });
    const out = text(await r.execute("storage", TIER1, { id: "tank/x" }));

    expect(ran).toBe(false);
    expect(out).toContain("DECLINED");
    // The failure mode this wording exists to prevent: a model reads a
    // refusal, sees that confirm: true is what the tier gate wants, and
    // supplies it — substituting its own judgement for the answer it just got.
    expect(out).toContain("Do NOT retry");
    expect(out).toContain("confirm: true — that would be");
    expect(out).not.toContain("To proceed, the user must explicitly approve");
  });

  it("treats a cancelled prompt as declined, not as 'no human available'", async () => {
    // Falling back to the handshake here would let the caller approve on the
    // person's behalf moments after they chose not to.
    const r = registry({ approver: fakeApprover({ kind: "declined", detail: "The approval prompt was cancelled without an answer." }) });
    const out = text(await r.execute("storage", TIER1, { id: "tank/x" }));
    expect(out).toContain("DECLINED");
    expect(out).toContain("cancelled");
  });
});

describe("no person reachable: identical to the behaviour before elicitation", () => {
  it("falls back to the warning when the client cannot elicit", async () => {
    const approver = fakeApprover({ kind: "approved" }, /* capable */ false);
    const r = registry({ approver });
    const out = text(await r.execute("storage", TIER1, { id: "tank/x" }));
    expect(approver.asked).toEqual([]);
    expect(out).toContain("HIGH-RISK OPERATION");
    expect(out).toContain("confirm: true");
  });

  it("falls back when the elicitation errors or times out", async () => {
    const r = registry({
      approver: fakeApprover({ kind: "unavailable", detail: "Request timed out after 120000ms" }),
    });
    const out = text(await r.execute("storage", TIER1, { id: "tank/x" }));
    expect(out).toContain("HIGH-RISK OPERATION");
    // An unavailable human is NOT a refusal: the caller must still be able to
    // proceed through the handshake, which is the unattended path.
    expect(out).not.toContain("DECLINED");
  });

  it("behaves exactly as before when no approver was ever attached", async () => {
    const r = registry({});
    const out = text(await r.execute("storage", TIER1, { id: "tank/x" }));
    expect(out).toContain("HIGH-RISK OPERATION");
    expect(out).toContain("confirm: true");
  });

  it("never asks a person when the caller already confirmed", async () => {
    // An agent that supplies confirm has already been through whatever
    // approval its own operator requires. Prompting a second person would be
    // a new gate, not a fallback.
    const approver = fakeApprover({ kind: "declined", detail: "x" });
    let ran = false;
    const r = registry({ approver, onRun: () => (ran = true) });
    await r.execute("storage", TIER1, { id: "tank/x", confirm: true, reason: "already approved" });
    expect(approver.asked).toEqual([]);
    expect(ran).toBe(true);
  });

  it("never asks a person for a tier 3 action", async () => {
    const approver = fakeApprover({ kind: "declined", detail: "x" });
    const r = new ToolRegistry({ approver });
    r.tool("pool_list", "List pools", { id: z.string().optional(), dataset: z.string().optional(), confirm: z.boolean().optional(), recursive: z.boolean().optional(), name: z.string().optional() }, async () => ({
      content: [{ type: "text", text: "[]" }],
    }));
    await r.execute("storage", "pool_list", {});
    expect(approver.asked).toEqual([]);
  });
});

describe("the timeout is the safety argument for an unattended deployment", () => {
  it("is bounded, and the module says why", () => {
    expect(ELICITATION_TIMEOUT_MS).toBeGreaterThan(0);
    expect(ELICITATION_TIMEOUT_MS).toBeLessThanOrEqual(5 * 60 * 1000);
    const src = read("src/approval.ts");
    // A gateway can advertise elicitation for a session nobody is watching, so
    // an unbounded wait would turn a tool call into a hang — and a hung
    // destructive call is indistinguishable from a slow one.
    expect(src).toContain("MCP_INTERACTIVE_SESSIONS");
    expect(src).toContain("unbounded wait");
  });

  it("is passed to the SDK call rather than left to the default", () => {
    const adapter = read("src/mcp-adapter.ts");
    expect(adapter).toContain("timeout: ELICITATION_TIMEOUT_MS");
  });

  it("mirrors the SDK's own capability check instead of guessing", () => {
    // elicitInput throws unless the client advertised elicitation.form
    // specifically; a bare `elicitation: {}` does not satisfy it.
    const adapter = read("src/mcp-adapter.ts");
    expect(adapter).toContain("elicitation as { form?: unknown }");
    expect(adapter).toContain("?.form");
  });

  it("maps every elicitation outcome, with cancel as declined", () => {
    const adapter = read("src/mcp-adapter.ts");
    expect(adapter).toContain('result.action === "accept"');
    expect(adapter).toContain('result.action === "decline"');
    expect(adapter).toContain("cancelled without an answer");
    // approve: false inside an accepted form is an explicit no.
    expect(adapter).toContain("content.approve === true");
  });
});
