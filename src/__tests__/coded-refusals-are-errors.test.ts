import { describe, it, expect } from "vitest";
import { z } from "zod";
import { ToolRegistry } from "../registry.js";
import { ACTION_TIERS, SafetyTier } from "../safety.js";
import { dispatch } from "../mcp-adapter.js";

/**
 * A refusal that never reached a handler must report itself as an error.
 *
 * These five returned `{ error: "..." }` from `execute`, which
 * `mcp-adapter` then `JSON.stringify`d into an **ordinary success** — so an
 * unknown action, a wrong category, a failed validation and a read-only
 * refusal all arrived with no `isError`, which asserts the call delivered what
 * was asked for. The payload at least decoded and carried an `error` key, so
 * this family was milder than the response-cap case that preceded it, but it
 * made the same false claim.
 *
 * 🔑 **The discriminator is not "was this a refusal" but "does re-calling as
 * instructed yield the data".** It does not here: no retry fixes a misspelled
 * action, and nothing the CALLER does fixes a read-only refusal at all — only
 * the operator restarting the server. The confirm-gate warning and REASON
 * REQUIRED are the opposite case, which is why they stay successes.
 *
 * ⚠ Asserted through `dispatch()`, not `registry.execute()`. The promotion
 * happens at the SDK boundary, so a test against `execute` would pass while
 * the client still saw a success — and `execute`'s own return is deliberately
 * unchanged in shape apart from the added `code`.
 */

interface Envelope {
  content: Array<{ text: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

function populate(registry: ToolRegistry): ToolRegistry {
  for (const name of Object.keys(ACTION_TIERS)) {
    registry.tool(name, `description of ${name}`, {}, async () => ({
      content: [{ type: "text", text: "{}" }],
    }));
  }
  return registry;
}

const openAction = Object.entries(ACTION_TIERS).find(([, t]) => t === SafetyTier.Open)![0];
const tier1 = Object.entries(ACTION_TIERS).find(([, t]) => t === SafetyTier.ConfirmWithReason)![0];

/** The category the registry really files `openAction` under. */
function categoryOf(registry: ToolRegistry, action: string): string {
  return (registry as unknown as { tools: Map<string, { category: string }> }).tools.get(action)!
    .category;
}

describe("a coded refusal is an error result", () => {
  const cases: Array<[string, string, string, string]> = [
    // [label, category, action, expected code]
    ["an unknown action", "storage", "dataset_delte", "unknown_action"],
    // ⚠ BOTH must be bogus to reach `unknown_category`. Tools are keyed by
    // action name, not by (category, action), so a misspelled category with a
    // REAL action resolves the tool and reports `wrong_category` instead —
    // which is the more useful answer, and is asserted separately below. The
    // first version of this case used a real action and got `wrong_category`,
    // which is how the ordering came to be written down.
    ["an unknown category", "storgae", "dataset_delte_nonexistent", "unknown_category"],
  ];

  for (const [label, category, action, code] of cases) {
    it(`${label} reports isError and code "${code}"`, async () => {
      const reg = populate(new ToolRegistry());
      const r = (await dispatch(reg, { category, action, params: {} })) as unknown as Envelope;

      expect(r.isError).toBe(true);
      expect(r.structuredContent?.code).toBe(code);
    });
  }

  it("a wrong category for a real action is told apart from an unknown one", async () => {
    // The two are a caller's most confusable mistake and have different fixes:
    // one is "look it up", the other is "you already have it, under this name".
    const reg = populate(new ToolRegistry());
    const real = categoryOf(reg, openAction);
    const wrong = real === "storage" ? "system" : "storage";
    const r = (await dispatch(reg, {
      category: wrong,
      action: openAction,
      params: {},
    })) as unknown as Envelope;

    expect(r.isError).toBe(true);
    expect(r.structuredContent?.code).toBe("wrong_category");
  });

  it("a failed validation reports isError — the refusal a caller meets most", async () => {
    const reg = new ToolRegistry();
    reg.tool("dataset_list", "a listing", { pool: z.string() }, async () => ({
      content: [{ type: "text", text: "[]" }],
    }));
    const r = (await dispatch(reg, {
      category: categoryOf(reg, "dataset_list"),
      action: "dataset_list",
      params: { pool: 42 },
    })) as unknown as Envelope;

    expect(r.isError).toBe(true);
    expect(r.structuredContent?.code).toBe("validation_failed");
  });

  it("a read-only refusal reports isError, and it is the one no retry can fix", async () => {
    const reg = populate(new ToolRegistry({ readOnly: true }));
    const r = (await dispatch(reg, {
      category: "storage",
      action: tier1,
      params: {},
    })) as unknown as Envelope;

    expect(r.isError).toBe(true);
    expect(r.structuredContent?.code).toBe("read_only_withheld");
    // Still says it is withheld rather than unknown — the distinction a caller
    // needs in order not to report the feature as unsupported.
    expect(r.content[0].text).toContain("READ-ONLY MODE");
  });

  it("the code in the marker and the code in the payload cannot disagree", async () => {
    // Both come from one object. This asserts the property rather than
    // trusting it, because two representations of one fact is the shape that
    // drifts.
    const reg = populate(new ToolRegistry());
    const r = (await dispatch(reg, {
      category: "storage",
      action: "no_such_action",
      params: {},
    })) as unknown as Envelope;

    expect(JSON.parse(r.content[0].text).code).toBe(r.structuredContent?.code);
  });
});

describe("the promotion fires on the CODE, never on an error key", () => {
  it("an UNCODED top-level error object stays a success", async () => {
    // 🔑 This is the case that actually exercises the guard's `code`
    // requirement, and it was added after a mutation exposed that nothing did.
    //
    // Promoting on the `error` key alone — the obvious shortcut — would make
    // any non-envelope `{ error }` return a failed tool call. No path in the
    // server returns one today (every refusal `execute` produces is coded, and
    // handlers always wrap in `content`), so this asserts the guard's boundary
    // with a synthetic handler rather than leaving it untested on the grounds
    // that it is unreachable. Unreachable today is not unreachable.
    const reg = new ToolRegistry();
    reg.tool("dataset_list", "a listing", {}, async () =>
      // Deliberately NOT an MCP envelope, and deliberately uncoded.
      ({ error: "something a handler made up" }) as unknown as {
        content: Array<{ type: string; text: string }>;
      },
    );
    const r = (await dispatch(reg, {
      category: categoryOf(reg, "dataset_list"),
      action: "dataset_list",
      params: {},
    })) as unknown as Envelope;

    expect(r.isError).toBeUndefined();
    expect(r.structuredContent).toBeUndefined();
  });

  it("a handler payload containing an `error` field stays a success", async () => {
    // ⚠ HONEST SCOPE: this case does NOT exercise the guard. `job_list`
    // returns a content ENVELOPE, so it is passed through before
    // `isActionRefusal` is ever consulted — verified by mutating the guard to
    // promote on the error key alone, which left this case passing and was
    // caught only by the uncoded case above.
    //
    // It is kept because it asserts the real-world property that motivated the
    // guard: `job_list` legitimately returns an `error` field PER JOB — it is
    // where a failed job's message lives — and this repo has already shipped
    // one bug from treating `error`-anywhere as a failure. A future refactor
    // that routes handler payloads through the refusal check would fail here.
    const reg = new ToolRegistry();
    reg.tool("job_list", "jobs", {}, async () => ({
      content: [
        { type: "text", text: JSON.stringify([{ id: 1, state: "FAILED", error: "boom" }]) },
      ],
    }));
    const r = (await dispatch(reg, {
      category: categoryOf(reg, "job_list"),
      action: "job_list",
      params: {},
    })) as unknown as Envelope;

    expect(r.isError).toBeUndefined();
    expect(JSON.parse(r.content[0].text)[0].error).toBe("boom");
  });

  it("a successful read is untouched", async () => {
    const reg = populate(new ToolRegistry());
    const r = (await dispatch(reg, {
      category: categoryOf(reg, openAction),
      action: openAction,
      params: {},
    })) as unknown as Envelope;

    expect(r.isError).toBeUndefined();
    expect(r.structuredContent).toBeUndefined();
  });

  it("a confirm-gate warning stays a success, because re-calling yields the data", async () => {
    // The other side of the discriminator, asserted in the same file as the
    // family it excludes — so the boundary is visible in one place rather than
    // inferred from two.
    const reg = populate(new ToolRegistry());
    const r = (await dispatch(reg, {
      category: categoryOf(reg, tier1),
      action: tier1,
      params: {},
    })) as unknown as Envelope;

    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toMatch(/confirm|REASON REQUIRED|DESTRUCTIVE/i);
  });
});
