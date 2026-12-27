import { describe, it, expect, vi } from "vitest";
import { buildRegistry } from "../tools/index.js";
import { ToolRegistry, summariseKeys, declineKeyParams } from "../registry.js";
import { z } from "zod";
import type { TrueNASClient } from "../client.js";

/**
 * A parameter the action does not declare used to be dropped in silence and the
 * action run without it. On a write that is indistinguishable from the
 * parameter having taken effect: `filesystem_put` with `apend: true` overwrote
 * a file and reported success.
 */

const spyClient = () => {
  const calls: string[] = [];
  const client = {
    call: vi.fn(async (method: string) => {
      calls.push(method);
      return {};
    }),
  } as unknown as TrueNASClient;
  return { client, calls };
};

const codeOf = (r: unknown) => (r as { code?: string }).code;
const textOf = (r: unknown) => {
  const c = (r as { content?: Array<{ text: string }> }).content;
  return c ? c.map((b) => b.text).join("\n") : "";
};

describe("a write carrying an unknown parameter is refused, not run without it", () => {
  it("refuses before the middleware is called at all", async () => {
    const { client, calls } = spyClient();
    const reg = buildRegistry(client);
    const out = await reg.execute("filesystem", "filesystem_put", {
      path: "/mnt/tank/f",
      content: "x",
      apend: true,
      confirm: true,
    });

    expect(codeOf(out)).toBe("unknown_parameter");
    // The refusal precedes the call. A note afterwards would arrive once the
    // file had already been overwritten.
    expect(calls).toHaveLength(0);
  });

  it("names the rejected parameter and what the action accepts", async () => {
    const reg = buildRegistry(spyClient().client);
    const out = (await reg.execute("filesystem", "filesystem_put", {
      path: "/mnt/tank/f",
      content: "x",
      apend: true,
      confirm: true,
    })) as { rejected?: string[]; accepted?: string[]; error?: string };

    expect(out.rejected).toEqual(["apend"]);
    expect(out.accepted).toContain("append");
    expect(out.error).toMatch(/apend/);
    expect(out.error).toMatch(/append/);
  });

  it("covers an action that declares NO parameters, where any key is unknown", async () => {
    const { client, calls } = spyClient();
    const reg = buildRegistry(client);
    // `boot_scrub` takes nothing, so a key sent to it can only be a mistake —
    // and an empty schema used to skip validation entirely.
    const out = await reg.execute("update", "boot_scrub", { pool: "boot-pool", confirm: true });
    expect(codeOf(out)).toBe("unknown_parameter");
    expect(calls).toHaveLength(0);
  });
});

describe("a read is not refused for it, but the caller is told", () => {
  it("runs, because a stray key cannot damage a read", async () => {
    const { client, calls } = spyClient();
    const reg = buildRegistry(client);
    const out = await reg.execute("storage", "dataset_get", { id: "tank", verbose: true });

    expect(codeOf(out)).toBeUndefined();
    expect(calls.length).toBeGreaterThan(0);
  });

  // ⚠ Dropping a key in silence on a read is the same failure in a quieter
  // form: a misspelled filter on a list action returns EVERYTHING and looks
  // exactly like the filtered answer that was asked for. A debug log does not
  // reach the caller, so the note travels with the result.
  it("attaches a note naming the ignored and the accepted parameters", async () => {
    const reg = buildRegistry(spyClient().client);
    const out = await reg.execute("storage", "dataset_get", { id: "tank", recurse: true });
    const note = textOf(out);

    expect(note).toMatch(/IGNORED PARAMETER\(S\)/);
    expect(note).toMatch(/recurse/);
    expect(note).toMatch(/NOT narrowed/);
    // It says what the action does accept, so the next call is fixable.
    expect(note).toMatch(/Accepted parameter\(s\)/);
  });

  it("says nothing when every parameter is declared", async () => {
    const reg = buildRegistry(spyClient().client);
    const out = await reg.execute("storage", "dataset_get", { id: "tank" });
    expect(textOf(out)).not.toMatch(/IGNORED PARAMETER/);
  });

  it("leaves the handler's own payload parseable, in its own block", async () => {
    const reg = buildRegistry(spyClient().client);
    const out = (await reg.execute("storage", "dataset_get", { id: "tank", recurse: true })) as {
      content: Array<{ text: string }>;
    };

    // The note is appended as a separate block, so the first block is still
    // the handler's JSON and a machine caller can parse it unchanged.
    expect(out.content.length).toBeGreaterThan(1);
    expect(() => JSON.parse(out.content[0].text)).not.toThrow();
    expect(out.content[out.content.length - 1].text).toMatch(/IGNORED PARAMETER/);
  });

  it("bounds the names in the note too", async () => {
    const reg = buildRegistry(spyClient().client);
    const params: Record<string, unknown> = { id: "tank" };
    for (let i = 0; i < 40; i++) params[`bogus${i}`] = 1;
    expect(textOf(await reg.execute("storage", "dataset_get", params))).toMatch(/and 30 more/);
  });
});

describe("a doomed write is refused before anyone is asked to approve it", () => {
  // ⚠ The check used to sit after the confirmation gates, so an unconfirmed
  // tier 1 call with a typo got the normal warning — or a PERSON was asked to
  // approve a wipe that the next call would refuse anyway.
  // ⚠ The approver is built in the REAL shape — `canElicit()` and `request()`.
  // An earlier version of this test passed `{ approve: fn }` cast to `never`,
  // which the registry never calls, so `not.toHaveBeenCalled()` held however the
  // code behaved. A fake that cannot be called is not a control; the positive
  // case below is what makes the negative one mean anything.
  const fakeApprover = () => {
    const request = vi.fn(async () => ({ kind: "approved" as const }));
    return { approver: { canElicit: () => true, request }, request };
  };

  it("refuses an unconfirmed tier 1 call, asks nobody, and reads no state", async () => {
    const { client, calls } = spyClient();
    const { approver, request } = fakeApprover();
    const reg = buildRegistry(client, { approver: approver as never });

    const out = await reg.execute("disk", "disk_wipe", { dev: "sda", mode: "QUICK" });

    expect(codeOf(out)).toBe("unknown_parameter");
    // Nobody was asked, and nothing was read to ask them with.
    expect(request).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("DOES reach the approver without the stray key (the control)", async () => {
    const { client } = spyClient();
    const { approver, request } = fakeApprover();
    const reg = buildRegistry(client, { approver: approver as never });

    await reg.execute("disk", "disk_wipe", { dev_name: "sda", mode: "QUICK" });

    // Without this, the assertion above would pass for a fake that can never
    // be called at all — which is exactly what it used to do.
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("the same call without the stray key still warns as before", async () => {
    const reg = buildRegistry(spyClient().client);
    const out = await reg.execute("disk", "disk_wipe", { dev_name: "sda", mode: "QUICK" });

    expect(codeOf(out)).not.toBe("unknown_parameter");
    expect(textOf(out)).toMatch(/disk_wipe/);
    expect(textOf(out)).toMatch(/confirm/i);
  });
});

describe("the wrapper's own control fields are never 'unknown'", () => {
  // ⚠ The gate that most needed proving. `confirm`, `reason` and
  // `confirm_token` are stripped before the check; if they were not, EVERY
  // tier 1 and tier 2 action would be permanently unsatisfiable — the
  // confirmation a caller is told to send would itself be the refusal.
  it("a tier 1 confirmation goes through, carrying confirm and reason", async () => {
    const { client, calls } = spyClient();
    const reg = buildRegistry(client);
    const out = await reg.execute("storage", "pool_export", {
      id: 1,
      cascade: false,
      destroy: false,
      confirm: true,
      reason: "decommissioned",
      acknowledge_consumers: true,
    });

    expect(codeOf(out)).not.toBe("unknown_parameter");
    expect(calls.length).toBeGreaterThan(0);
  });

  it("a tier 2 confirmation goes through, carrying confirm", async () => {
    const { client, calls } = spyClient();
    const reg = buildRegistry(client);
    const out = await reg.execute("sharing", "smb_share_delete", { id: 1, confirm: true });

    expect(codeOf(out)).not.toBe("unknown_parameter");
    expect(calls.length).toBeGreaterThan(0);
  });

  it("an unconfirmed tier 1 call still returns its warning, not a parameter refusal", async () => {
    const reg = buildRegistry(spyClient().client);
    const out = await reg.execute("storage", "pool_export", { id: 1, cascade: false, destroy: false });
    expect(codeOf(out)).not.toBe("unknown_parameter");
    expect(textOf(out)).toMatch(/confirm/i);
  });

  // ⚠ A WRAPPER FIELD AND AN ACTION'S OWN PARAMETER CAN SHARE A NAME, and
  // stripping unconditionally discarded a real argument — the exact failure
  // this release exists to stop, reintroduced by the fix for it.
  // `reporting_get_data` declares a real `detail` (raw / downsampled). Asserted
  // on the mechanism rather than through that handler, which needs live data.
  it("keeps `detail` for an action that declares it as a real parameter", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const reg = new ToolRegistry({});
    reg.tool(
      "reporting_get_data",
      "declares its own detail",
      { graphs: z.array(z.unknown()).optional(), detail: z.string().optional() },
      async (params) => {
        seen.push(params as Record<string, unknown>);
        return { content: [{ type: "text", text: "{}" }] };
      },
    );

    const out = await reg.execute("reporting", "reporting_get_data", { detail: "raw" });
    expect(codeOf(out)).not.toBe("unknown_parameter");
    expect(seen[0]).toEqual({ detail: "raw" });
  });

  it("still drops `detail` for an action that does not declare it", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const reg = new ToolRegistry({});
    reg.tool("dataset_get", "declares no detail", { id: z.string().optional() }, async (params) => {
      seen.push(params as Record<string, unknown>);
      return { content: [{ type: "text", text: "{}" }] };
    });

    const out = await reg.execute("storage", "dataset_get", { id: "tank", detail: true });
    expect(codeOf(out)).not.toBe("unknown_parameter");
    expect(seen[0]).toEqual({ id: "tank" });
  });

  it("detail mode is not a parameter either", async () => {
    const reg = buildRegistry(spyClient().client);
    const out = await reg.execute("update", "boot_scrub", { detail: true } as never);
    expect(codeOf(out)).not.toBe("unknown_parameter");
  });
});

describe("the reported names are bounded, because a caller chose them", () => {
  it("strips control characters, which can forge a second log entry", () => {
    expect(summariseKeys(["ok\nlevel=error msg=forged"])).toEqual(["oklevel=error msg=forged"]);
    expect(summariseKeys(["a\u0000b", "c\u001b[31m"])).toEqual(["ab", "c[31m"]);
  });

  it("caps the length of any one name", () => {
    const [only] = summariseKeys(["k".repeat(500)]);
    expect(only.length).toBeLessThanOrEqual(65);
    expect(only.endsWith("…")).toBe(true);
  });

  it("caps how many are listed, and counts the rest", () => {
    const out = summariseKeys(Array.from({ length: 40 }, (_, i) => `k${i}`));
    expect(out).toHaveLength(11);
    expect(out[10]).toBe("(and 30 more)");
  });

  it("bounds what a refusal echoes back, not just what it logs", async () => {
    const reg = buildRegistry(spyClient().client);
    const params: Record<string, unknown> = { path: "/mnt/tank/f", content: "x", confirm: true };
    for (let i = 0; i < 40; i++) params[`bogus${i}`] = 1;
    const out = (await reg.execute("filesystem", "filesystem_put", params)) as {
      rejected?: string[];
      error?: string;
    };

    expect(out.rejected).toHaveLength(11);
    expect(out.error).toMatch(/and 30 more/);
  });
});

describe("a refused write is logged at warn, where it can actually be seen", () => {
  // The default level is `error`, so an info line is invisible on a normally
  // configured deployment — which is exactly where the question "who is sending
  // this?" gets asked.
  const loggerSpy = () => {
    const warn = vi.fn();
    return { logger: { error: vi.fn(), warn, info: vi.fn(), debug: vi.fn() }, warn };
  };

  it("emits the action and the names, and no values", async () => {
    const { logger, warn } = loggerSpy();
    const reg = buildRegistry(spyClient().client, { logger: logger as never });
    await reg.execute("filesystem", "filesystem_put", {
      path: "/mnt/tank/f",
      content: "a-secret-value",
      apend: true,
      confirm: true,
    });

    expect(warn).toHaveBeenCalledTimes(1);
    const [msg, fields] = warn.mock.calls[0];
    expect(msg).toMatch(/unknown parameter/i);
    expect(fields).toMatchObject({ action: "filesystem_put", keys: ["apend"] });
    // Names only. A value can be a credential and a name cannot.
    expect(JSON.stringify(fields)).not.toMatch(/a-secret-value/);
  });

  it("says nothing at warn when a read ignores one", async () => {
    const { logger, warn } = loggerSpy();
    const reg = buildRegistry(spyClient().client, { logger: logger as never });
    await reg.execute("storage", "dataset_get", { id: "tank", verbose: true });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("the decline key ignores keys the handler never sees", () => {
  // A decline is remembered against the question a person was asked. A wrapper
  // field or an undeclared key in the raw params made two identical questions
  // hash differently, so re-sending with one extra key lost the record.
  it("drops wrapper fields and undeclared keys alike", () => {
    const schema = { id: 1, recursive: 1 };
    expect(
      declineKeyParams(schema, {
        id: "tank/x",
        recursive: true,
        confirm: true,
        reason: "r",
        confirm_token: "t",
        detail: true,
        stray: "x",
      }),
    ).toEqual({ id: "tank/x", recursive: true });
  });

  it("is stable across calls that differ only in those keys", () => {
    const schema = { id: 1 };
    const a = declineKeyParams(schema, { id: "tank/x", confirm: true });
    const b = declineKeyParams(schema, { id: "tank/x", reason: "different", stray: 9 });
    expect(a).toEqual(b);
  });
});
