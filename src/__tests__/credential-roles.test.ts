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

  it("reports an unreadable role list as UNKNOWN, not as no privilege", async () => {
    const { data } = await run({ privilege: { roles: { somethingElse: ["X"] } } });

    // ⚠ The whole point. `has_full_admin: false` is true of an empty list and
    // of a list we failed to parse, and only one of those is safe to act on.
    expect(data.roles_reported).toBe(false);
    expect(data.role_count).toBe(0);
    expect(data.has_full_admin).toBe(false);
    expect(data.note).toMatch(/UNKNOWN/);
  });

  it("returns none of the credential record's sensitive or bulky fields", async () => {
    const { text, data } = await run(LIVE_SHAPE);

    // The TOTP enrolment URI contains the shared secret.
    expect(text).not.toContain("JBSWY3DPEHPK3PXP");
    expect(text).not.toContain("otpauth://");
    expect(text).not.toContain("S-1-5-21");
    expect(text).not.toContain("ix-dark");
    for (const k of ["sid", "attributes", "two_factor_config", "pw_name", "pw_uid", "privilege"]) {
      expect(Object.keys(data)).not.toContain(k);
    }
  });

  it("names whether an API-method allowlist is in force", async () => {
    expect((await run(LIVE_SHAPE)).data.method_allowlist_unrestricted).toBe(true);
    const fenced = await run({
      privilege: { roles: { $set: ["DATASET_READ"] }, allowlist: [{ method: "pool.query", resource: "*" }] },
    });
    expect(fenced.data.method_allowlist_unrestricted).toBe(false);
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
