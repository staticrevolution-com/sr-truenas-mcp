import { describe, it, expect, vi, afterEach } from "vitest";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ToolRegistry } from "../registry.js";
import {
  CONFIRM_TOKEN_TTL_MS,
  FAIL_CLOSED_ON_DRIFT,
  bindableParams,
  issueConfirmToken,
  verifyConfirmToken,
  type FingerprintState,
  type StateBinder,
} from "../confirmation.js";
import { FINGERPRINTED_ACTIONS, makeStateBinder } from "../fingerprints.js";
import type { TrueNASClient } from "../client.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel: string) => readFileSync(resolve(REPO, rel), "utf8");

/**
 * State-bound confirmation, in its warn-only mode.
 *
 * **The failure being gated.** `confirm: true` carries no information about
 * WHICH state was approved. A warning describes a dataset with 3 snapshots and
 * one SMB share; the approval comes back as a boolean; and between the two
 * calls the dataset can be destroyed and recreated under the same name. The
 * approval is for a description and the execution is against whatever is there
 * now — time-of-check to time-of-use, with ZFS datasets behind it.
 *
 * These tests assert WARN-ONLY behaviour: on drift the action still runs and
 * the result is annotated. That is the decision, not an oversight, and
 * `FAIL_CLOSED_ON_DRIFT` is the single constant that changes it. The last
 * describe block pins both halves so a flip cannot happen silently.
 */

const TIER1 = "dataset_delete";

/**
 * Unwrap a successful read, asserting the kind on the way through.
 *
 * Deliberately NOT a cast. Since #86 a read can come back `unbindable`,
 * `unreadable` or `no-hook`, and a cast would let a test that means to
 * inspect live facts pass quietly against a result that carries none.
 */
/**
 * Assert no token was MINTED.
 *
 * Not `not.toContain("confirm_token")`. That was a proxy for "no token
 * exists", and #86 broke the proxy: the new warning blocks explain that "no
 * confirm_token is offered", so the bare substring now appears precisely when
 * a token does NOT. `UNBOUND_APPROVAL_NOTE` has always named the parameter in
 * prose for the same reason, so the collision was waiting to happen.
 *
 * The unambiguous marker is the minted form — the parameter followed by a
 * quoted value, under tokenInstructions' own heading.
 */
function expectNoMintedToken(text: string): void {
  expect(text).not.toContain('confirm_token: "');
  expect(text).not.toContain("State at the time of this warning:");
}

function expectState(read: StateReadResult): FingerprintState {
  expect(read.kind).toBe("state");
  if (read.kind !== "state") throw new Error(`expected state, got ${read.kind}`);
  return read.state;
}

function binderFor(state: () => FingerprintState, covered = [TIER1]): StateBinder {
  return {
    covers: (action) => covered.includes(action),
    read: async () => ({ kind: "state", state: state() }),
  };
}

function registryWith(binder: StateBinder | undefined, onCall: (name: string) => void = () => {}) {
  const registry = new ToolRegistry(binder ? { stateBinder: binder } : {});
  registry.tool(TIER1, "Delete a dataset", { id: z.string().optional(), dataset: z.string().optional(), confirm: z.boolean().optional(), recursive: z.boolean().optional(), name: z.string().optional() }, async () => {
    onCall(TIER1);
    return { content: [{ type: "text", text: JSON.stringify({ deleted: true }, null, 2) }] };
  });
  return registry;
}

const stateWith = (facts: FingerprintState["facts"], summary = ["  dataset: tank/x"]) => ({
  summary,
  facts,
});

const allText = (result: unknown) =>
  (result as { content: Array<{ text: string }> }).content.map((c) => c.text).join("\n---\n");

function tokenFrom(result: unknown): string {
  const m = allText(result).match(/confirm_token: "([^"]+)"/);
  if (!m) throw new Error(`no token in:\n${allText(result)}`);
  return m[1];
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the warning carries the state and a token bound to it", () => {
  it("shows the live state summary and mints a token", async () => {
    const registry = registryWith(binderFor(() => stateWith({ created: "1780675968", snapshots: 3 })));
    const warning = allText(await registry.execute("storage", TIER1, { id: "tank/x" }));
    expect(warning).toContain("HIGH-RISK OPERATION");
    expect(warning).toContain("dataset: tank/x");
    expect(warning).toMatch(/confirm_token: "[A-Za-z0-9_.-]+"/);
    // The warning has to say that omitting it is allowed, or an agent reading
    // it will treat the token as a second mandatory gate and report a blocker.
    expect(warning).toContain("Omitting it is");
  });

  it("mints no token for an action with no hook, leaving the warning as it was", async () => {
    const registry = registryWith(binderFor(() => stateWith({}), []));
    const warning = allText(await registry.execute("storage", TIER1, { id: "tank/x" }));
    expect(warning).toContain("HIGH-RISK OPERATION");
    expectNoMintedToken(warning);
  });

  it("still warns when the state read fails — the warning matters more than the binding", async () => {
    const registry = registryWith({
      covers: () => true,
      read: async () => {
        throw new Error("[EFAULT] middleware unreachable");
      },
    });
    const warning = allText(await registry.execute("storage", TIER1, { id: "tank/x" }));
    expect(warning).toContain("HIGH-RISK OPERATION");
    expectNoMintedToken(warning);
    // And it now says WHY, which is the #86 change: an absent state block
    // used to be the whole message.
    expect(warning).toContain("COULD NOT BE READ");
    expect(warning).toContain("state probe failed");
  });
});

describe("a matching token executes with no annotation", () => {
  it("runs, and says nothing extra", async () => {
    let ran = false;
    const state = stateWith({ created: "1780675968", snapshots: 3 });
    const registry = registryWith(binderFor(() => state), () => {
      ran = true;
    });
    const token = tokenFrom(await registry.execute("storage", TIER1, { id: "tank/x" }));
    const out = allText(
      await registry.execute("storage", TIER1, {
        id: "tank/x",
        confirm: true,
        reason: "cleanup",
        confirm_token: token,
      }),
    );
    expect(ran).toBe(true);
    expect(out).toContain('"deleted": true');
    expect(out).not.toContain("⚠");
  });
});

describe("drift: the action runs and the result names what changed", () => {
  it("annotates the specific facts that moved, with both values", async () => {
    let ran = false;
    let facts: FingerprintState["facts"] = { created: "1780675968", snapshots: 3 };
    const registry = registryWith(binderFor(() => stateWith(facts)), () => {
      ran = true;
    });
    const token = tokenFrom(await registry.execute("storage", TIER1, { id: "tank/x" }));

    // The dataset was destroyed and recreated under the same name, and a
    // periodic task has since taken a snapshot. Neither is visible to a
    // boolean confirm.
    facts = { created: "1780999999", snapshots: 1 };

    const out = allText(
      await registry.execute("storage", TIER1, {
        id: "tank/x",
        confirm: true,
        reason: "cleanup",
        confirm_token: token,
      }),
    );
    // Warn-only: it RAN.
    expect(ran).toBe(true);
    expect(out).toContain('"deleted": true');
    expect(out).toContain("state changed between the approval and this call");
    expect(out).toContain('created: approved against "1780675968", now "1780999999"');
    expect(out).toContain('snapshots: approved against 3, now 1');
    expect(out).toContain("it ran against state nobody approved");
  });

  it("puts the annotation in its own content block, leaving the handler's JSON parseable", async () => {
    let facts: FingerprintState["facts"] = { snapshots: 3 };
    const registry = registryWith(binderFor(() => stateWith(facts)));
    const token = tokenFrom(await registry.execute("storage", TIER1, { id: "tank/x" }));
    facts = { snapshots: 9 };
    const result = (await registry.execute("storage", TIER1, {
      id: "tank/x",
      confirm: true,
      reason: "r",
      confirm_token: token,
    })) as { content: Array<{ text: string }> };
    expect(result.content.length).toBe(2);
    // A note spliced into the handler's own block would either corrupt the
    // JSON or be read as part of the response.
    expect(() => JSON.parse(result.content[0].text)).not.toThrow();
    expect(result.content[1].text).toContain("state changed");
  });
});

describe("every failure mode is distinguished, not collapsed into 'bad token'", () => {
  const state = stateWith({ snapshots: 3 });

  it("a token for a different action or different params is MISMATCHED, not drift", async () => {
    const registry = registryWith(binderFor(() => state));
    const token = tokenFrom(await registry.execute("storage", TIER1, { id: "tank/x" }));
    const out = allText(
      await registry.execute("storage", TIER1, {
        // Same action, DIFFERENT target: the approval was for tank/x.
        id: "tank/y",
        confirm: true,
        reason: "r",
        confirm_token: token,
      }),
    );
    expect(out).toContain("does not belong to this call");
    expect(out).toContain("treat this as unapproved");
    expect(out).not.toContain("state changed between");
  });

  it("an unreadable token says so, and says a token does not survive a restart", async () => {
    const registry = registryWith(binderFor(() => state));
    const out = allText(
      await registry.execute("storage", TIER1, {
        id: "tank/x",
        confirm: true,
        reason: "r",
        confirm_token: "bm90LWEtdG9rZW4.YmFkc2ln",
      }),
    );
    expect(out).toContain("could not be verified");
    expect(out).toContain("not survive a restart of this server");
  });

  it("a tampered payload does not verify", () => {
    const token = issueConfirmToken(TIER1, { id: "tank/x" }, stateWith({ snapshots: 3 }));
    const [body, mac] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({ a: TIER1, p: "whatever", f: { snapshots: 3 }, t: Date.now() }),
    ).toString("base64url");
    // Keeping the original signature with a new body is the obvious forgery.
    const verdict = verifyConfirmToken(
      `${forged}.${mac}`,
      TIER1,
      { id: "tank/x" },
      stateWith({ snapshots: 3 }),
    );
    expect(verdict.kind).toBe("unreadable");
    expect(body).not.toEqual(forged);
  });

  it("an expired token is EXPIRED, which is a weaker statement than drift", async () => {
    vi.useFakeTimers();
    const registry = registryWith(binderFor(() => state));
    const token = tokenFrom(await registry.execute("storage", TIER1, { id: "tank/x" }));
    vi.advanceTimersByTime(CONFIRM_TOKEN_TTL_MS + 1000);
    const out = allText(
      await registry.execute("storage", TIER1, {
        id: "tank/x",
        confirm: true,
        reason: "r",
        confirm_token: token,
      }),
    );
    expect(out).toContain("older than the");
    expect(out).toContain("no claim is made about drift");
  });

  it("a token presented when the state cannot be read says the check did not happen", async () => {
    let fail = false;
    const registry = registryWith({
      covers: () => true,
      read: async () => {
        if (fail) throw new Error("[EFAULT] gone");
        return { kind: "state", state };
      },
    });
    const token = tokenFrom(await registry.execute("storage", TIER1, { id: "tank/x" }));
    fail = true;
    const out = allText(
      await registry.execute("storage", TIER1, {
        id: "tank/x",
        confirm: true,
        reason: "r",
        confirm_token: token,
      }),
    );
    expect(out).toContain("could not be checked");
    // Strengthened in #86 rather than relaxed. This used to assert the
    // generic "not readable at execution time", which was returned for a
    // misnamed parameter AND for a failed probe — two situations calling for
    // opposite responses (fix your call vs. retry). The message now names
    // which, so the assertion names it too.
    expect(out).toContain("the state probe failed");
    expect(out).toContain("[EFAULT] gone");
    expect(out).toContain("not bound to any live state");
  });
});

describe("an unbound approval is visible as unbound", () => {
  it("annotates when a hooked action is confirmed with no token", async () => {
    const registry = registryWith(binderFor(() => stateWith({ snapshots: 3 })));
    const out = allText(
      await registry.execute("storage", TIER1, { id: "tank/x", confirm: true, reason: "r" }),
    );
    expect(out).toContain("not state-bound");
  });

  it("says nothing for an action with no hook — behaviour there is unchanged", async () => {
    const registry = registryWith(binderFor(() => stateWith({}), []));
    const out = allText(
      await registry.execute("storage", TIER1, { id: "tank/x", confirm: true, reason: "r" }),
    );
    expect(out).not.toContain("not state-bound");
    expect(out).toContain('"deleted": true');
  });

  it("reads no state when no token is presented", async () => {
    // The common path must not pay for a comparison nobody asked for.
    let reads = 0;
    const registry = registryWith({
      covers: () => true,
      read: async () => {
        reads += 1;
        return { kind: "state", state: stateWith({ snapshots: 3 }) };
      },
    });
    await registry.execute("storage", TIER1, { id: "tank/x", confirm: true, reason: "r" });
    expect(reads).toBe(0);
  });
});

describe("the token never reaches the handler or the upstream call", () => {
  it("is stripped like reason is", async () => {
    let seen: Record<string, unknown> | undefined;
    const registry = new ToolRegistry({ stateBinder: binderFor(() => stateWith({ s: 1 })) });
    registry.tool(TIER1, "d", { id: z.string().optional(), dataset: z.string().optional(), confirm: z.boolean().optional(), recursive: z.boolean().optional(), name: z.string().optional() }, async (params) => {
      seen = params;
      return { content: [{ type: "text", text: "{}" }] };
    });
    await registry.execute("storage", TIER1, {
      id: "tank/x",
      confirm: true,
      reason: "r",
      confirm_token: "anything",
    });
    expect(seen).toBeDefined();
    expect(Object.keys(seen!)).not.toContain("confirm_token");
    expect(Object.keys(seen!)).not.toContain("reason");
  });

  it("bindableParams drops the three gate controls and keeps the rest", () => {
    expect(
      bindableParams({ id: "tank/x", recursive: true, confirm: true, reason: "r", confirm_token: "t" }),
    ).toEqual({ id: "tank/x", recursive: true });
  });
});

describe("the fingerprint facts are the ones that would mean 'a different thing'", () => {
  function clientReturning(map: Record<string, unknown>): TrueNASClient {
    return {
      call: async (method: string) => {
        if (!(method in map)) throw new Error(`unexpected ${method}`);
        return map[method];
      },
    } as unknown as TrueNASClient;
  }

  it("a dataset's creation time is bound, so a name reused is seen as a different dataset", async () => {
    const binder = makeStateBinder(
      clientReturning({
        "pool.dataset.query": [
          {
            id: "tank/x",
            type: "FILESYSTEM",
            encrypted: false,
            creation: { rawvalue: "1780675968" },
          },
        ],
        "pool.snapshot.query": [{ name: "tank/x@a", createtxg: "100" }],
        "pool.dataset.attachments": [],
        "pool.dataset.processes": [],
      }),
    );
    const state = expectState(await binder.read("dataset_delete", { id: "tank/x" }));
    expect(state.facts.created).toBe("1780675968");
    expect(state.facts.snapshots).toBe(1);
    expect(state.facts.newest_snapshot_txg).toBe("100");
    // Said out loud in the warning, because an approver cannot act on a fact
    // they are not shown.
    expect(state.summary.join("\n")).toContain("DIFFERENT dataset");
  });

  it("a disk's SERIAL is bound, because a device name can move to another disk", async () => {
    const binder = makeStateBinder(
      clientReturning({
        "disk.query": [{ name: "sdb", serial: "FAKESERIAL00001", size: 500107862016 }],
        "pool.get_disks": ["nvme0n1"],
        "boot.get_disks": ["sdi"],
      }),
    );
    const state = expectState(await binder.read("disk_wipe", { dev_name: "sdb", id: "sdb" }));
    expect(state.facts.disk_serial).toBe("FAKESERIAL00001");
    expect(state.facts.in_pool).toBe(false);
    expect(state.facts.in_boot).toBe(false);
    expect(state.summary.join("\n")).toContain("DIFFERENT physical disk");
  });

  it("a pool's GUID is bound, not just its name or id", async () => {
    const binder = makeStateBinder(
      clientReturning({
        "pool.query": [
          // guid is synthetic: the real one identifies the operator's pool.
          { id: 1, name: "tank", guid: "1111111111111111111", status: "ONLINE", healthy: true },
        ],
        "pool.attachments": [],
        "pool.processes": [],
      }),
    );
    const state = expectState(await binder.read("pool_export", { id: 1, cascade: true, destroy: false }));
    // A pool can be exported and a different one imported under the same name
    // and id; the guid is what notices.
    expect(state.facts.pool_guid).toBe("1111111111111111111");
    expect(state.facts.pool_name).toBe("tank");
  });

  it("an unreadable fact is recorded as unreadable, not omitted", async () => {
    // Omitting it would make the token silently narrower than it looks, and a
    // narrower token reports fewer drifts without saying so.
    const binder = makeStateBinder({
      call: async (method: string) => {
        if (method === "pool.dataset.query") throw new Error("[EFAULT] nope");
        return [];
      },
    } as unknown as TrueNASClient);
    const state = expectState(await binder.read("dataset_delete", { id: "tank/x" }));
    expect(state.facts.exists).toBe("unreadable");
  });

  it("covers() agrees with the switch that actually decides", async () => {
    // A list beside a switch is two things that can disagree, and the switch
    // is the one with the behaviour. This re-derives rather than restating.
    const binder = makeStateBinder({
      call: async () => [],
    } as unknown as TrueNASClient);
    const probeParams: Record<string, Record<string, unknown>> = {
      dataset_delete: { id: "tank/x" },
      disk_wipe: { dev_name: "sdb" },
      pool_export: { id: 1 },
      snapshot_rollback: { id: "tank/x@s" },
    };
    for (const action of FINGERPRINTED_ACTIONS) {
      expect(binder.covers(action)).toBe(true);
      // `kind === "state"`, not merely "defined". Since #86 every read
      // returns an object, so `toBeDefined()` would now pass for an action
      // the switch does not handle at all — the exact disagreement this test
      // exists to catch would stop being catchable.
      expect((await binder.read(action, probeParams[action])).kind).toBe("state");
    }
    expect(binder.covers("snapshot_delete")).toBe(false);
    expect((await binder.read("snapshot_delete", { id: "tank/x@s" })).kind).toBe("no-hook");
  });
});

describe("warn-only is the mode, and the flip is one constant", () => {
  it("FAIL_CLOSED_ON_DRIFT is false", () => {
    // Pinned so that flipping it is a deliberate, reviewed change with a
    // failing test attached, rather than an edit nobody sees.
    expect(FAIL_CLOSED_ON_DRIFT).toBe(false);
  });

  it("the refusal text already exists for both modes, from one function", () => {
    // The flip cannot produce a message nobody has read: describeVerdict
    // renders both modes, so the fail-closed wording is reviewable today.
    const src = read("src/confirmation.ts");
    expect(src).toContain("export function driftShouldRefuse");
    expect(src).toContain("refusing ?");
    // And exactly one place in the registry acts on it.
    const registrySrc = read("src/registry.ts");
    expect(registrySrc.match(/driftShouldRefuse\(\)/g)?.length).toBe(1);
  });

  it("documents what to have in hand before flipping it", () => {
    expect(read("src/confirmation.ts")).toContain("Before flipping it");
  });
});
