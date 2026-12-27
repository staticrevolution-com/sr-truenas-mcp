import { describe, it, expect, vi } from "vitest";
import { buildRegistry } from "../tools/index.js";
import { filterSensitiveFields } from "../filters.js";
import { ACTION_TIERS, SafetyTier } from "../safety.js";
import { isReadAction } from "../access.js";
import type { TrueNASClient } from "../client.js";

// The shape measured against a live TrueNAS 27.0. Every field below was
// present on the real reply; `provisioning_uri` is the one that was null
// there, and is given a value here precisely because the live system could
// not have told us whether it is handled.
const LIVE_SHAPE = {
  pw_name: "someone",
  pw_uid: 0,
  sid: "S-1-5-21-1111111111-2222222222-3333333333-1001",
  local: true,
  source: "LOCAL",
  attributes: { preferences: { userTheme: "ix-dark", lifetime: 2147482 } },
  two_factor_config: {
    provisioning_uri: "otpauth://totp/Example?secret=JBSWY3DPEHPK3PXP&issuer=Example",
    secret_configured: false,
    interval: 30,
  },
  privilege: {
    // ⚠ Not a plain array. This wrapper is what the middleware really sends.
    roles: { $set: ["DATASET_READ", "FULL_ADMIN", "READONLY_ADMIN", "POOL_WRITE"] },
    allowlist: [{ method: "*", resource: "*" }],
    web_shell: true,
  },
};

const clientReturning = (reply: unknown) => {
  const call = vi.fn(async () => reply);
  return { client: { call } as unknown as TrueNASClient, call };
};

const run = async (reply: unknown) => {
  const { client } = clientReturning(reply);
  const out = await buildRegistry(client).execute("system", "system_whoami", {});
  const text = (out.content ?? []).map((c: { text?: string }) => c.text).join("");
  return { text, data: JSON.parse(text) };
};

describe("system_whoami", () => {
  it("is a tier-3 read, so it is available in read-only mode", () => {
    expect(ACTION_TIERS.system_whoami).toBe(SafetyTier.Open);
    expect(isReadAction("system_whoami")).toBe(true);

    const ro = buildRegistry(clientReturning({}).client, { readOnly: true });
    expect(ro.registeredActionNames()).toContain("system_whoami");
  });

  it("unwraps the $set roles the middleware actually sends", async () => {
    const { data } = await run(LIVE_SHAPE);

    // Without the unwrap, roles is an object: `includes` returns false and the
    // key reads as having no privileges at all — the reassuring answer.
    expect(data.roles).toEqual(["DATASET_READ", "FULL_ADMIN", "POOL_WRITE", "READONLY_ADMIN"]);
    expect(data.has_full_admin).toBe(true);
    expect(data.has_readonly_admin).toBe(true);
    expect(data.role_count).toBe(4);
  });

  it("accepts a plain array too, in case the wrapper goes away", async () => {
    const { data } = await run({ privilege: { roles: ["READONLY_ADMIN"] } });
    expect(data.roles).toEqual(["READONLY_ADMIN"]);
    expect(data.has_full_admin).toBe(false);
  });

  // ⚠ The whole point of the action. A caller writing `if (!has_full_admin)`
  // must not be told "no" by a reply we could not parse, so every unknown is
  // null and never false. Four ways the roles can be unreadable:
  it.each([
    ["an unrecognised wrapper", { privilege: { roles: { somethingElse: ["X"] } } }],
    ["no privilege object at all", { pw_name: "someone" }],
    ["a null reply", null],
    ["non-string entries", { privilege: { roles: { $set: ["DATASET_READ", { nested: true }] } } }],
  ])("reports %s as UNKNOWN, never as absence of privilege", async (_label, reply) => {
    const { data } = await run(reply);

    expect(data.has_full_admin).toBeNull();
    expect(data.has_readonly_admin).toBeNull();
    expect(data.roles).toBeNull();
    expect(data.role_count).toBeNull();
    expect(data.note).toMatch(/UNKNOWN/);

    // The distinction that matters: null is falsy, so a careless check still
    // reads it as "no". It must be distinguishable from a genuine false.
    expect(data.has_full_admin).not.toBe(false);
  });

  it("returns none of the credential record's sensitive or bulky fields", async () => {
    const { text, data } = await run(LIVE_SHAPE);

    // The TOTP enrolment URI contains the shared secret.
    expect(text).not.toContain("JBSWY3DPEHPK3PXP");
    expect(text).not.toContain("otpauth://");
    expect(text).not.toContain("S-1-5-21");
    expect(text).not.toContain("ix-dark");
    expect(data.roles_reported).toBeUndefined();
    for (const k of ["sid", "attributes", "two_factor_config", "pw_name", "pw_uid", "privilege"]) {
      expect(Object.keys(data)).not.toContain(k);
    }
  });

  it("recognises the wildcard allowlist entry the middleware really sends", async () => {
    expect((await run(LIVE_SHAPE)).data.method_allowlist_unrestricted).toBe(true);
  });

  it("reports an unreadable allowlist as UNKNOWN, not as a fence in force", async () => {
    // ⚠ `false` would read as "something is restricting this key", which is the
    // dangerous direction: it invents a protection that was never established.
    for (const allowlist of [undefined, "not-an-array", [["nested"]], [null]]) {
      const { data } = await run({ privilege: { roles: { $set: ["DATASET_READ"] }, allowlist } });
      expect(data.method_allowlist_unrestricted).toBeNull();
    }
  });

  it("reports a readable allowlist with no wildcard entry as not-unrestricted", async () => {
    // ⚠ The restricting forms are NOT documented. `privilege.allowlist` appears
    // in no published method schema — `ui_allowlist` on system.general.config is
    // a list of IP addresses and a different field — so this asserts only what
    // can be defended: no wildcard entry was found. It does not assert that
    // such an entry fences anything, and no realistic restricting shape is
    // invented here.
    const { data } = await run({
      privilege: { roles: { $set: ["DATASET_READ"] }, allowlist: [{ method: "CALL", resource: "pool.query" }] },
    });
    expect(data.method_allowlist_unrestricted).toBe(false);
  });
});

describe("the response filter and the two-factor enrolment URI", () => {
  it("redacts provisioning_uri, which no suffix pattern covers", () => {
    const out = filterSensitiveFields({
      two_factor_config: { provisioning_uri: "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP" },
    }) as { two_factor_config: { provisioning_uri: string } };

    // ⚠ It was null on the system this was measured against, so no amount of
    // looking at real replies would have revealed that it passes through.
    expect(out.two_factor_config.provisioning_uri).toBe("[REDACTED]");
  });

  it("still leaves ordinary URL fields alone", () => {
    const out = filterSensitiveFields({ url: "https://example.com", uri: "https://example.com" }) as Record<string, string>;
    expect(out.url).toBe("https://example.com");
    expect(out.uri).toBe("https://example.com");
  });
});
