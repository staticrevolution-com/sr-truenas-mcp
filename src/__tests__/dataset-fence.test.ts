import { describe, it, expect } from "vitest";
import { ToolRegistry } from "../registry.js";
import { dispatch } from "../mcp-adapter.js";
import { buildRegistry } from "../tools/index.js";
import { createServer } from "../index.js";
import {
  ALLOWED,
  assertRulesCoherent,
  components,
  parseFence,
  REFUSED_FLAGS,
  splitSnapshotId,
  strictlyUnder,
  type Fence,
} from "../fence.js";

/**
 * The dataset fence — one negative test per rule in §12 of the 2026-12-24
 * plan, plus the two properties the plan asks to be proved rather than
 * asserted: that the fence covers actions added later, and that nothing can
 * go round it.
 *
 * ⚠ Asserted through `dispatch()` wherever a caller-visible result matters, so
 * what is checked is what a client sees — a fence refusal must arrive as an
 * error result, not as a success carrying prose.
 *
 * 🔑 Every rule here was checked by REMOVING the rule and watching its test
 * fail by name. A test that passes because of the structure around it, rather
 * than because of the rule it names, is the failure mode this suite exists to
 * avoid — and it has bitten this repo three times.
 */

const PREFIX = "data-pool/apps/_rehearsal";

function prefixFence(): Fence {
  const r = parseFence({
    TRUENAS_DATASET_FENCE: "prefix",
    TRUENAS_DATASET_PREFIX: PREFIX,
    TRUENAS_DATASET_APPS: "sonarr=data-pool/apps/sonarr,radarr=data-pool/apps/radarr",
  });
  expect(r.error).toBeUndefined();
  return r.fence!;
}

function exactFence(): Fence {
  const r = parseFence({
    TRUENAS_DATASET_FENCE: "exact",
    TRUENAS_DATASET_ALLOWLIST: "data-pool/apps/sonarr,data-pool/apps/radarr",
  });
  expect(r.error).toBeUndefined();
  return r.fence!;
}

interface Envelope {
  content: Array<{ text: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

/**
 * A registry carrying the fence and a handler per allowed action, each
 * recording that it ran.
 *
 * The handlers return a plausible payload shape rather than a stub, because
 * the list rules are enforced on the RESULT and a stub would not exercise them.
 */
function setup(fence: Fence, rows: unknown[] = []) {
  const ran: string[] = [];
  const reg = new ToolRegistry({ fence });
  for (const action of Object.keys(ALLOWED[fence.mode])) {
    reg.tool(action, `test ${action}`, {}, async () => {
      ran.push(action);
      return { content: [{ type: "text", text: JSON.stringify(rows, null, 2) }] };
    });
  }
  return { reg, ran };
}

async function call(
  reg: ToolRegistry,
  action: string,
  params: Record<string, unknown>,
  category = "storage",
): Promise<Envelope> {
  return (await dispatch(reg, { category, action, params })) as unknown as Envelope;
}

// ── Rule: every action not on the allowed list is refused ─────────────────────

describe("the allowed-action list is default-deny", () => {
  it("refuses an action that is not on the list, reads included", async () => {
    const { reg, ran } = setup(prefixFence());
    reg.tool("dataset_get", "read one dataset", {}, async () => {
      ran.push("dataset_get");
      return { content: [{ type: "text", text: "{}" }] };
    });

    const r = await call(reg, "dataset_get", { id: `${PREFIX}/sonarr` });

    expect(r.isError).toBe(true);
    expect(r.structuredContent?.code).toBe("fence_action_not_allowed");
    // ⚠ Inside the fence and still refused: being a harmless read of a
    // permitted dataset is not what earns an action its place on the list.
    expect(ran).toEqual([]);
  });

  /**
   * 🔑 THE COVERS-ACTIONS-ADDED-LATER TEST, asked for by omarchy-1.
   *
   * Walks every action the real registry registers and asserts a refusal for
   * each one the fence does not allow — so an action added to this server in a
   * year is refused by this fence without anyone editing this file, and this
   * test proves it rather than the design claiming it.
   *
   * ⚠ The count is checked against the registry, not hard-coded. A hard-coded
   * expectation passes unchanged when the registry shrinks to nothing, which is
   * the one way this test could pass while testing nothing.
   */
  it("refuses every registered action outside the allowed set, counted against the registry", async () => {
    const fence = prefixFence();
    const real = buildRegistry(
      // The client is never reached: every call is refused before dispatch.
      { call: async () => [] } as never,
      { fence },
    );
    const allowed = new Set(Object.keys(ALLOWED[fence.mode]));
    const all = [...real.tools.keys()];

    expect(all.length).toBeGreaterThan(200); // the population is real, not empty
    for (const name of allowed) {
      expect(all, `allowed action "${name}" is no longer registered`).toContain(name);
    }

    const outside = all.filter((a) => !allowed.has(a));
    expect(outside.length).toBe(all.length - allowed.size);

    let refused = 0;
    for (const action of outside) {
      const r = await call(real, action, {}, real.tools.get(action)!.category);
      if (r.structuredContent?.code === "fence_action_not_allowed") refused += 1;
    }
    expect(refused).toBe(outside.length);
  });

  it("exact mode allows rollback alone — not even a list", async () => {
    const { reg, ran } = setup(exactFence());
    expect(Object.keys(ALLOWED.exact)).toEqual(["snapshot_rollback"]);

    const r = await call(reg, "snapshot_rollback", {
      id: "data-pool/apps/sonarr@pre",
      confirm: true,
      reason: "restore",
    });
    expect(r.isError).toBeUndefined();
    expect(ran).toEqual(["snapshot_rollback"]);
  });
});

// ── Rule: the five flags are refused on every action ─────────────────────────

describe("the five flags are refused outright", () => {
  it.each(REFUSED_FLAGS)("refuses %s, on an otherwise valid call", async (flag) => {
    const { reg, ran } = setup(prefixFence());

    const r = await call(reg, "snapshot_rollback", {
      id: `${PREFIX}/sonarr@pre`,
      confirm: true,
      reason: "rehearsal",
      [flag]: true,
    });

    expect(r.isError).toBe(true);
    expect(r.structuredContent?.code).toBe("fence_flag_refused");
    expect(r.content[0].text).toContain(flag);
    expect(ran).toEqual([]);
  });

  it("refuses a flag even when it is false", async () => {
    // ⚠ The VALUE is not consulted. `recursive: false` is harmless today, but
    // reading the value means the refusal depends on a boolean the caller
    // supplies, and a fence whose scope the caller decides is not a fence.
    const { reg } = setup(prefixFence());
    const r = await call(reg, "snapshot_delete", {
      id: `${PREFIX}/sonarr@pre`,
      confirm: true,
      recursive: false,
    });
    expect(r.structuredContent?.code).toBe("fence_flag_refused");
  });
});

// ── Rule: parameters are allow-listed, not merely screened ───────────────────

describe("parameters are allow-listed per action", () => {
  it("refuses a parameter that is not permitted, naming it", async () => {
    // The case that motivated the rule: a clone call carrying dataset
    // properties could set a mountpoint and lay the copy over a production
    // path — which no dataset check would catch, because the dataset named is
    // entirely legitimate.
    const { reg, ran } = setup(prefixFence());

    const r = await call(reg, "snapshot_clone", {
      id: "data-pool/apps/sonarr@pre",
      dataset_dst: `${PREFIX}/sonarr`,
      properties: { mountpoint: "/mnt/data-pool/apps/sonarr" },
    });

    expect(r.isError).toBe(true);
    expect(r.structuredContent?.code).toBe("fence_parameter_not_allowed");
    expect(r.content[0].text).toContain("properties");
    expect(ran).toEqual([]);
  });

  it("refuses a parameter the handler itself accepts today", async () => {
    // `defer` is a real `snapshot_delete` parameter. Default-deny means a
    // parameter is refused because it is unlisted, not because it is unknown
    // to the handler — which is what makes a parameter added LATER refused.
    const { reg } = setup(prefixFence());
    const r = await call(reg, "snapshot_delete", {
      id: `${PREFIX}/sonarr@pre`,
      confirm: true,
      defer: true,
    });
    expect(r.structuredContent?.code).toBe("fence_parameter_not_allowed");
  });

  it("permits confirm and reason, or a tier 1 action is unsatisfiable", async () => {
    const { reg, ran } = setup(prefixFence());
    const r = await call(reg, "snapshot_rollback", {
      id: `${PREFIX}/sonarr@pre`,
      confirm: true,
      reason: "rehearsal",
    });
    expect(r.isError).toBeUndefined();
    expect(ran).toEqual(["snapshot_rollback"]);
  });
});

// ── Rule: clone destination exact, source exactly the paired dataset ─────────

describe("snapshot_clone pins the destination and the source", () => {
  it("admits the paired source cloned into the app's own slot", async () => {
    const { reg, ran } = setup(prefixFence());
    const r = await call(reg, "snapshot_clone", {
      id: "data-pool/apps/sonarr@pre",
      dataset_dst: `${PREFIX}/sonarr`,
    });
    expect(r.isError).toBeUndefined();
    expect(ran).toEqual(["snapshot_clone"]);
  });

  it("refuses a destination deeper than one component below the prefix", async () => {
    const { reg } = setup(prefixFence());
    const r = await call(reg, "snapshot_clone", {
      id: "data-pool/apps/sonarr@pre",
      dataset_dst: `${PREFIX}/sonarr/inner`,
    });
    expect(r.structuredContent?.code).toBe("fence_dataset_outside");
  });

  it("refuses a deeper destination whose LAST component is a listed app", async () => {
    // ⚠ THIS is the depth test that discriminates, and the one above is not.
    // With the depth check removed, `<prefix>/sonarr/inner` is still refused —
    // by the app lookup, because "inner" is not a listed app — so that test
    // passes for a reason other than the rule it names. Found by mutation:
    // removing the depth check failed NOTHING until this case existed.
    //
    // Here the last component IS a listed app, so the app lookup succeeds and
    // the depth check is the only thing left standing between the caller and a
    // clone two levels down, inside another app's slot.
    const { reg, ran } = setup(prefixFence());
    const r = await call(reg, "snapshot_clone", {
      id: "data-pool/apps/sonarr@pre",
      dataset_dst: `${PREFIX}/radarr/sonarr`,
    });
    expect(r.structuredContent?.code).toBe("fence_dataset_outside");
    expect(ran).toEqual([]);
  });

  it("refuses a destination of the right depth that is not under the prefix", async () => {
    // ⚠ The depth check and the prefix check are two rules, and mutation
    // showed the second was ungated: dropping the component comparison while
    // keeping the depth comparison failed nothing, because every case tried
    // so far happened to sit under the prefix. This one is the right shape
    // (one component below a three-component parent, ending in a listed app)
    // and the wrong place.
    const { reg, ran } = setup(prefixFence());
    const r = await call(reg, "snapshot_clone", {
      id: "data-pool/apps/sonarr@pre",
      dataset_dst: "data-pool/apps/elsewhere/sonarr",
    });
    expect(r.structuredContent?.code).toBe("fence_dataset_outside");
    expect(ran).toEqual([]);
  });

  it("refuses the prefix itself as a destination", async () => {
    const { reg } = setup(prefixFence());
    const r = await call(reg, "snapshot_clone", {
      id: "data-pool/apps/sonarr@pre",
      dataset_dst: PREFIX,
    });
    expect(r.structuredContent?.code).toBe("fence_dataset_outside");
  });

  it("refuses an unlisted app as the destination slot", async () => {
    const { reg } = setup(prefixFence());
    const r = await call(reg, "snapshot_clone", {
      id: "data-pool/apps/sonarr@pre",
      dataset_dst: `${PREFIX}/plex`,
    });
    expect(r.structuredContent?.code).toBe("fence_dataset_outside");
    expect(r.content[0].text).toContain("plex");
  });

  it("refuses a production source that is not this app's pair", async () => {
    // 🔑 The pairing. `radarr`'s snapshot into `sonarr`'s slot names two
    // datasets that are each individually permitted, and the call is still
    // wrong: the fence is on the PAIR.
    const { reg, ran } = setup(prefixFence());
    const r = await call(reg, "snapshot_clone", {
      id: "data-pool/apps/radarr@pre",
      dataset_dst: `${PREFIX}/sonarr`,
    });
    expect(r.structuredContent?.code).toBe("fence_dataset_outside");
    expect(ran).toEqual([]);
  });

  it("refuses a source that merely starts with the paired dataset's name", async () => {
    // ⚠ EQUALS, not starts-with. `sonarr-old` shares a string prefix with
    // `sonarr` and is a different dataset; a `startsWith` admits it.
    const { reg } = setup(prefixFence());
    const r = await call(reg, "snapshot_clone", {
      id: "data-pool/apps/sonarr-old@pre",
      dataset_dst: `${PREFIX}/sonarr`,
    });
    expect(r.structuredContent?.code).toBe("fence_dataset_outside");
  });

  it("refuses a source whose snapshot belongs to a CHILD of the paired dataset", async () => {
    // The plan's wording: the part before "@" must EQUAL the listed dataset,
    // not merely start with it.
    const { reg } = setup(prefixFence());
    const r = await call(reg, "snapshot_clone", {
      id: "data-pool/apps/sonarr/config@pre",
      dataset_dst: `${PREFIX}/sonarr`,
    });
    expect(r.structuredContent?.code).toBe("fence_dataset_outside");
  });
});

// ── Rule: every other write targets something inside ─────────────────────────

describe("write actions must target something inside the fence", () => {
  it("refuses a production dataset for every allowed write except clone", async () => {
    const { reg, ran } = setup(prefixFence());
    const cases: Array<[string, Record<string, unknown>]> = [
      ["snapshot_create", { dataset: "data-pool/apps/sonarr", name: "x" }],
      ["snapshot_rollback", { id: "data-pool/apps/sonarr@pre", confirm: true, reason: "r" }],
      ["snapshot_delete", { id: "data-pool/apps/sonarr@pre", confirm: true }],
      ["dataset_delete", { id: "data-pool/apps/sonarr", confirm: true }],
    ];
    for (const [action, params] of cases) {
      const r = await call(reg, action, params);
      expect(r.structuredContent?.code, `${action} admitted a production target`).toBe(
        "fence_dataset_outside",
      );
    }
    expect(ran).toEqual([]);
  });

  it("refuses the prefix itself and its parents as a target", async () => {
    const { reg } = setup(prefixFence());
    for (const id of [PREFIX, "data-pool/apps", "data-pool"]) {
      const r = await call(reg, "dataset_delete", { id, confirm: true });
      expect(r.structuredContent?.code, `${id} was admitted`).toBe("fence_dataset_outside");
    }
  });

  it("refuses a sibling whose name merely extends the prefix", async () => {
    const { reg } = setup(prefixFence());
    const r = await call(reg, "dataset_delete", {
      id: "data-pool/apps/_rehearsal-x",
      confirm: true,
    });
    expect(r.structuredContent?.code).toBe("fence_dataset_outside");
  });

  it("refuses a traversal that resolves inside", async () => {
    const { reg } = setup(prefixFence());
    const r = await call(reg, "dataset_delete", {
      id: `${PREFIX}/../sonarr`,
      confirm: true,
    });
    expect(r.structuredContent?.code).toBe("fence_dataset_outside");
  });
});

// ── Rule: a snapshot id names exactly one snapshot ───────────────────────────

describe("snapshot ids are strict", () => {
  it.each([
    ["a range", `${PREFIX}/sonarr@a%z`],
    ["a comma list", `${PREFIX}/sonarr@a,b`],
    ["two @ signs", `${PREFIX}/sonarr@a@b`],
    ["no @ at all", `${PREFIX}/sonarr`],
    ["an empty snapshot name", `${PREFIX}/sonarr@`],
  ])("refuses %s", async (_label, id) => {
    const { reg, ran } = setup(prefixFence());
    const r = await call(reg, "snapshot_delete", { id, confirm: true });
    expect(r.isError).toBe(true);
    expect(r.structuredContent?.code).toBe("fence_snapshot_id_invalid");
    expect(ran).toEqual([]);
  });

  it("parses the dataset from the FIRST @, so a second cannot move the fence", () => {
    // 🔑 Why "exactly one @" is its own rule. Splitting on the LAST "@" — the
    // other plausible reading — makes `<prefix>/sonarr@a@b` parse as dataset
    // `<prefix>/sonarr@a`, which passes the component check (nothing forbids
    // "@" inside a component) and so lands INSIDE the fence while naming a
    // dataset that does not exist. The two readings disagree about which
    // dataset is being fenced, which is why the ambiguity is refused rather
    // than resolved.
    expect(splitSnapshotId(`${PREFIX}/sonarr@a@b`)).toBeUndefined();
    expect(components(`${PREFIX}/sonarr@a`)).toBeDefined();
    expect(strictlyUnder(`${PREFIX}/sonarr@a`, PREFIX)).toBe(true);
  });

  it("admits an ordinary snapshot name", () => {
    expect(splitSnapshotId("data-pool/apps/x@pre-deploy_2026.12.24:1")).toEqual({
      dataset: "data-pool/apps/x",
      snapshot: "pre-deploy_2026.12.24:1",
    });
  });
});

// ── Rule: lists return nothing from outside ──────────────────────────────────

describe("lists return nothing from outside the fence", () => {
  const datasets = [
    { name: "data-pool/apps/sonarr" },
    { name: "data-pool/apps/_rehearsal" },
    { name: "data-pool/apps/_rehearsal-x" },
    { name: `${PREFIX}/sonarr` },
    { name: `${PREFIX}/radarr` },
  ];

  it("drops every dataset row outside the fence, keeping children only", async () => {
    // ⚠ This is the half a params check cannot do. `dataset_list`'s only
    // filter is an OPTIONAL pool name applied client-side over an unfiltered
    // `pool.dataset.query`, so the handler legitimately returns the whole box
    // and the fence has to narrow the answer.
    const { reg } = setup(prefixFence(), datasets);
    const r = await call(reg, "dataset_list", {});
    const rows = JSON.parse(r.content[0].text) as Array<{ name: string }>;

    expect(rows.map((d) => d.name)).toEqual([`${PREFIX}/sonarr`, `${PREFIX}/radarr`]);
    // The prefix node itself is not a child, and the sibling is not inside.
    expect(rows.map((d) => d.name)).not.toContain(PREFIX);
    expect(rows.map((d) => d.name)).not.toContain("data-pool/apps/_rehearsal-x");
  });

  it("drops snapshot rows outside the fence, by dataset and by id", async () => {
    const { reg } = setup(prefixFence(), [
      { id: "data-pool/apps/sonarr@pre", dataset: "data-pool/apps/sonarr" },
      { id: `${PREFIX}/sonarr@pre`, dataset: `${PREFIX}/sonarr` },
      { id: `${PREFIX}/radarr@pre` }, // no `dataset` field — derived from `id`
    ]);
    const r = await call(reg, "snapshot_list", {});
    const rows = JSON.parse(r.content[0].text) as Array<{ id: string }>;
    expect(rows.map((s) => s.id)).toEqual([`${PREFIX}/sonarr@pre`, `${PREFIX}/radarr@pre`]);
  });

  it("refuses a list query aimed outside rather than answering it empty", async () => {
    // ⚠ An empty list reads as "nothing there", which for a reaper licenses
    // doing nothing. A query outside the fence is a different fact and gets a
    // different answer.
    const { reg } = setup(prefixFence(), datasets);
    const r = await call(reg, "snapshot_list", { dataset: "data-pool/apps/sonarr" });
    expect(r.isError).toBe(true);
    expect(r.structuredContent?.code).toBe("fence_dataset_outside");
  });

  it("withholds a payload that is not an array of rows", async () => {
    // ⚠ A SEPARATE CASE from the unattributable row below, and mutation
    // proved it: `[{unexpected: "shape"}]` IS an array, so it exercises the
    // per-row branch and leaves the not-an-array branch untested. Making the
    // not-an-array branch fail open failed no test at all until this existed.
    const { reg } = setup(prefixFence());
    reg.tools.get("dataset_list")!.handler = async () => ({
      content: [{ type: "text", text: JSON.stringify({ datasets: [] }) }],
    });
    const r = await call(reg, "dataset_list", {});
    expect(r.isError).toBe(true);
    expect(r.structuredContent?.code).toBe("fence_result_unfilterable");
  });

  it("withholds a list whose rows it cannot attribute, rather than passing it through", async () => {
    // ⚠ FAILS CLOSED on an unrecognised shape. Passing it through would hand
    // over exactly the inventory the fence withholds, on the one occasion
    // nobody is watching: an upstream shape change.
    const { reg } = setup(prefixFence(), [{ unexpected: "shape" }]);
    const r = await call(reg, "dataset_list", {});
    expect(r.isError).toBe(true);
    expect(r.structuredContent?.code).toBe("fence_result_unfilterable");
  });
});

// ── Rule: boot fails closed ──────────────────────────────────────────────────

describe("the fence fails closed at boot", () => {
  it("is absent, and changes nothing, when the mode is unset", () => {
    const r = parseFence({});
    expect(r.error).toBeUndefined();
    expect(r.fence).toBeUndefined();
  });

  it.each([
    ["an unknown mode", { TRUENAS_DATASET_FENCE: "on" }],
    ["prefix mode with no prefix", { TRUENAS_DATASET_FENCE: "prefix", TRUENAS_DATASET_APPS: "a=p/q" }],
    ["prefix mode with no apps", { TRUENAS_DATASET_FENCE: "prefix", TRUENAS_DATASET_PREFIX: PREFIX }],
    [
      "an empty app list",
      { TRUENAS_DATASET_FENCE: "prefix", TRUENAS_DATASET_PREFIX: PREFIX, TRUENAS_DATASET_APPS: " , " },
    ],
    [
      "an unpaired app",
      { TRUENAS_DATASET_FENCE: "prefix", TRUENAS_DATASET_PREFIX: PREFIX, TRUENAS_DATASET_APPS: "sonarr" },
    ],
    [
      "a duplicate app",
      {
        TRUENAS_DATASET_FENCE: "prefix",
        TRUENAS_DATASET_PREFIX: PREFIX,
        TRUENAS_DATASET_APPS: "sonarr=p/a,sonarr=p/b",
      },
    ],
    [
      "a duplicate source",
      {
        TRUENAS_DATASET_FENCE: "prefix",
        TRUENAS_DATASET_PREFIX: PREFIX,
        TRUENAS_DATASET_APPS: "sonarr=p/a,radarr=p/a",
      },
    ],
    [
      "an app that is not one component",
      {
        TRUENAS_DATASET_FENCE: "prefix",
        TRUENAS_DATASET_PREFIX: PREFIX,
        TRUENAS_DATASET_APPS: "a/b=p/q",
      },
    ],
    [
      "a pool-root prefix",
      { TRUENAS_DATASET_FENCE: "prefix", TRUENAS_DATASET_PREFIX: "data-pool", TRUENAS_DATASET_APPS: "a=p/q" },
    ],
    [
      "a malformed prefix",
      {
        TRUENAS_DATASET_FENCE: "prefix",
        TRUENAS_DATASET_PREFIX: "data-pool//_rehearsal",
        TRUENAS_DATASET_APPS: "a=p/q",
      },
    ],
    ["exact mode with no list", { TRUENAS_DATASET_FENCE: "exact" }],
    ["an empty allowlist", { TRUENAS_DATASET_FENCE: "exact", TRUENAS_DATASET_ALLOWLIST: " , " }],
    [
      "a pool root on the allowlist",
      { TRUENAS_DATASET_FENCE: "exact", TRUENAS_DATASET_ALLOWLIST: "data-pool" },
    ],
    [
      "prefix data in exact mode",
      {
        TRUENAS_DATASET_FENCE: "exact",
        TRUENAS_DATASET_ALLOWLIST: "p/q",
        TRUENAS_DATASET_PREFIX: PREFIX,
      },
    ],
    [
      "an allowlist in prefix mode",
      {
        TRUENAS_DATASET_FENCE: "prefix",
        TRUENAS_DATASET_PREFIX: PREFIX,
        TRUENAS_DATASET_APPS: "a=p/q",
        TRUENAS_DATASET_ALLOWLIST: "p/q",
      },
    ],
  ])("refuses to start on %s", (_label, env) => {
    const r = parseFence(env as Record<string, string | undefined>);
    expect(r.fence).toBeUndefined();
    expect(r.error).toBeTruthy();
  });

  it("refuses a prefix set with the mode forgotten, rather than running unfenced", () => {
    // 🔑 THE CASE THAT MATTERS MOST. To whoever set it, the fence is on. With
    // no check, the process runs with no fence at all — honouring the typo
    // instead of the intent, which is the one outcome worse than not starting.
    const r = parseFence({ TRUENAS_DATASET_PREFIX: PREFIX, TRUENAS_DATASET_APPS: "a=p/q" });
    expect(r.fence).toBeUndefined();
    expect(r.error).toContain("TRUENAS_DATASET_FENCE");
  });

  it("holds the rule tables coherent", () => {
    // Also asserted at boot in `cli.ts`: an allowed action whose dataset rule
    // names a parameter it does not permit would refuse every call to itself.
    expect(() => assertRulesCoherent()).not.toThrow();
  });
});

// ── The matching primitives, directly ────────────────────────────────────────

describe("matching is by path component", () => {
  it.each([
    [`${PREFIX}/sonarr`, true],
    [`${PREFIX}/sonarr/deeper`, true],
    [PREFIX, false],
    ["data-pool/apps", false],
    ["data-pool/apps/_rehearsal-x", false],
    [`${PREFIX}/../sonarr`, false],
    [`${PREFIX}//sonarr`, false],
    [`/${PREFIX}/sonarr`, false],
    [`${PREFIX}/sonarr/`, false],
  ])("strictlyUnder(%s) is %s", (path, expected) => {
    expect(strictlyUnder(path, PREFIX)).toBe(expected);
  });

  it("rejects a path carrying a null byte", () => {
    expect(components("data-pool/apps/\0x")).toBeUndefined();
  });
});

// ── The two-call handshake, for charm ────────────────────────────────────────

describe("the tier 1 handshake survives a fresh process per call", () => {
  /**
   * 🔑 ASKED FOR BY omarchy-1, and the answer is that it works — because the
   * handshake carries NO server-side state. `confirm` and `reason` are
   * ordinary parameters, so a backend that starts a fresh process per client
   * session loses nothing between the warning call and the executing one.
   *
   * ⚠ The thing that WOULD NOT survive is a `confirm_token`: the signing key
   * is random per process and never persisted, deliberately. A token is a
   * correctness aid, not an authorisation control, and omitting it is always
   * permitted — so charm sends `id`, `confirm` and `reason` and nothing else.
   */
  it("warns without confirm, and executes on a second call carrying confirm and reason alone", async () => {
    const warnReg = setup(prefixFence());
    const first = await call(warnReg.reg, "snapshot_rollback", { id: `${PREFIX}/sonarr@pre` });
    expect(first.isError).toBeUndefined();
    expect(warnReg.ran).toEqual([]); // nothing ran: this is the warning

    // A SEPARATE registry, standing in for a fresh process with no memory of
    // the first call at all.
    const execReg = setup(prefixFence());
    const second = await call(execReg.reg, "snapshot_rollback", {
      id: `${PREFIX}/sonarr@pre`,
      confirm: true,
      reason: "rehearsal",
    });
    expect(second.isError).toBeUndefined();
    expect(execReg.ran).toEqual(["snapshot_rollback"]);
  });
});

// ── The Resources hole ───────────────────────────────────────────────────────

describe("a fenced backend registers no MCP resources", () => {
  /**
   * ⚠ THE HOLE §12 DID NOT NAME. The 12 resources hold their own
   * `client.call`s and so are never reached by the gate in `execute()` —
   * `truenas://storage/datasets` is an unfiltered `pool.dataset.query` over
   * the whole box, and `storage/pools`, `sharing` and `apps` leak comparable
   * topology. A fence that guarded only the tool path would still hand a
   * fenced caller a complete production inventory, through a channel nobody
   * was looking at.
   *
   * Asserted by counting what the SDK actually registered, not by reading the
   * call site: the whole failure class here is a path that bypasses the thing
   * you are looking at.
   */
  function registered(server: unknown): number {
    const internals = server as { _registeredResources?: object; _registeredResourceTemplates?: object };
    return (
      Object.keys(internals._registeredResources ?? {}).length +
      Object.keys(internals._registeredResourceTemplates ?? {}).length
    );
  }

  const config = { baseUrl: "wss://example.invalid:444", apiKey: "k", verifySsl: false };

  it("registers resources with no fence, and none with one", () => {
    // The positive control matters more than the negative here: "no resources"
    // is also what a broken assertion reports, and the two are told apart only
    // by showing that the unfenced server does register some.
    const unfenced = registered(createServer(config));
    expect(unfenced).toBeGreaterThan(0);

    const fenced = registered(createServer({ ...config, fence: prefixFence() }));
    expect(fenced).toBe(0);
  });

  it("registers none in exact mode either", () => {
    expect(registered(createServer({ ...config, fence: exactFence() }))).toBe(0);
  });
});
