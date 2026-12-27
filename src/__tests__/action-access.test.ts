import { describe, it, expect } from "vitest";
import { ACTION_ACCESS, isReadAction, writeActions } from "../access.js";
import { ACTION_TIERS, SafetyTier } from "../safety.js";
import { buildRegistry } from "../tools/index.js";
import { toolDescriptionFor } from "../mcp-adapter.js";
import type { TrueNASClient } from "../client.js";

const stubClient = { call: async () => ({}) } as unknown as TrueNASClient;

describe("ACTION_ACCESS covers the action surface", () => {
  it("classifies every action that has a tier, and nothing that does not", () => {
    const tiered = Object.keys(ACTION_TIERS).sort();
    const classified = Object.keys(ACTION_ACCESS).sort();
    expect(classified).toEqual(tiered);
  });

  it("uses only read or write", () => {
    for (const [action, access] of Object.entries(ACTION_ACCESS)) {
      expect(access, action).toMatch(/^(read|write)$/);
    }
  });

  // Fail-closed: the whole point of the table is that an action nobody has
  // classified is withheld, not registered.
  it("treats an unclassified action as a write", () => {
    expect(isReadAction("an_action_nobody_classified")).toBe(false);
  });
});

describe("read-only mode registers no action that changes anything", () => {
  const readOnly = buildRegistry(stubClient, { readOnly: true });

  it("registers not one write action", () => {
    const registered = new Set(readOnly.registeredActionNames());
    const leaked = writeActions().filter((a) => registered.has(a));
    expect(leaked).toEqual([]);
  });

  // The defect this release fixes: tier 3 was treated as the read surface, and
  // it is not. Every action below was registered by read-only mode before 2.0.0;
  // all but the last two change state outright, and those two connect outward to
  // a host the caller names.
  it("withholds the tier 3 actions that change something", () => {
    const registered = new Set(readOnly.registeredActionNames());
    for (const action of [
      "app_stop",
      "app_upgrade",
      "app_redeploy",
      "dataset_update",
      "snapshot_create",
      "vm_start",
      "mail_send",
      "pool_scrub",
      "network_checkin",
      "bootenv_keep",
      "cloudsync_abort",
      "alertservice_test",
      "directory_services_cache_refresh",
      "cloudsync_credentials_verify",
      "keychaincredential_remote_ssh_scan",
    ]) {
      expect(ACTION_TIERS[action], `${action} should still be tier 3`).toBe(SafetyTier.Open);
      expect(registered.has(action), `${action} must not be registered read-only`).toBe(false);
    }
  });

  it("still registers the reads, including the ones with a verb in their name", () => {
    const registered = new Set(readOnly.registeredActionNames());
    for (const action of [
      "pool_list",
      "dataset_list",
      "snapshot_list",
      "app_available",
      "app_outdated_images",
      "update_check",
      "cloud_backup_snapshots",
      "cloudsync_list_buckets",
      "disk_smart_test_run",
      "pool_attachments",
      "system_mcp_version",
    ]) {
      expect(registered.has(action), `${action} should be registered read-only`).toBe(true);
    }
  });
});

describe("the description a read-only server actually serves", () => {
  // Called inside each test, not at collection time: `toolDescriptionFor` throws
  // when a replacement pattern stops matching, and a throw during collection
  // reports as "no tests" — which reads like a skipped suite rather than a
  // failure. Inside a test it fails by name.
  const ro = () => toolDescriptionFor(true);
  const rw = () => toolDescriptionFor(false);

  it("does not tell a read-only caller that actions require confirm", () => {
    expect(rw()).toMatch(/require confirm/);
    expect(ro()).not.toMatch(/require confirm/);
  });

  it("does not announce destructiveHint on a server with no write surface", () => {
    expect(rw()).toMatch(/destructiveHint: true/);
    expect(ro()).not.toMatch(/destructiveHint: true/);
    expect(ro()).toMatch(/readOnlyHint: true/);
  });

  it("states the mode, and that it constrains the server and not the key", () => {
    expect(ro()).toMatch(/READ-ONLY MODE: this server was started read-only/);
    expect(ro()).toMatch(/constrains the server, not the API key/);
  });

  // ⚠ The rewrite is two pattern replacements against the base description. A
  // replacement that stops matching returns the text unchanged and says
  // nothing, which would put the confirm sentence and the destructive hint back
  // into a read-only server's description with every test still green. It
  // throws instead, so rewording the base text fails loudly at startup.
  // ⚠ A source-text gate, and it is the point of this block. The rewrite is two
  // pattern replacements against the base description; a replacement that stops
  // matching returns the text UNCHANGED and says nothing, which would put the
  // confirm sentence and the destructive hint back into a read-only server's
  // description with every other test still green. These two assertions fail the
  // moment the base text is reworded past the patterns. If one fires, fix the
  // pattern in mcp-adapter.ts — do not relax the assertion.
  it("still contains the two paragraphs the read-only rewrite replaces", () => {
    expect(rw()).toMatch(/\nSafety tiers: [^\n]*\n/);
    expect(rw()).toMatch(/\nTool-level annotation: destructiveHint: true\.[^\n]*\n/);
  });

  it("rewrites rather than appends, so the read-only text is not a contradiction", () => {
    // Same length check in spirit: the mode paragraph is added, but the two
    // replaced paragraphs must not also still be present.
    expect(ro().match(/Safety tiers:/g)).toHaveLength(1);
    expect(ro().match(/Tool-level annotation:/g)).toHaveLength(1);
  });
});
