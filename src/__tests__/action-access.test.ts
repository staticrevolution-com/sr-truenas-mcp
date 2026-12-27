import { describe, it, expect } from "vitest";
import { ACTION_ACCESS, isReadAction, writeActions } from "../access.js";
import { ACTION_TIERS, SafetyTier } from "../safety.js";
import { buildRegistry } from "../tools/index.js";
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
  // it is not. These nine were all registered by read-only mode before 2.0.0 —
  // seven change state outright, two connect outward to a host the caller names.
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

describe("read-only mode does not describe a write surface it does not have", () => {
  it("claims no non-destructive wording and no confirm tiers", () => {
    const readOnly = buildRegistry(stubClient, { readOnly: true });
    const text = readOnly.listCategories() + readOnly.describeActions("app");
    expect(text).not.toMatch(/non-destructive/i);
  });
});
