/**
 * Fingerprint hooks: what "the state the warning showed" means, per action.
 *
 * Separate from `confirmation.ts` on purpose. That file knows how to bind an
 * approval to a set of facts and says nothing about TrueNAS; this one knows
 * which TrueNAS facts are worth binding and nothing about tokens. The registry
 * holds neither — it receives a `Fingerprinter` callback, so `registry.ts`
 * still has no TrueNAS client and no middleware method names in it.
 *
 * 🔑 **Choosing the facts is the whole design, and the test is "would a change
 * in this fact mean the approval was for something else?"**
 *
 * The non-obvious one is **creation time**. `dataset_delete` on
 * `tank/apps/thing` approved at 10:00 and executed at 10:02 is not the same
 * operation if the dataset was destroyed and recreated at 10:01: the name
 * matches, the warning's snapshot count and dependants may even match, and the
 * thing being destroyed is a different dataset. Nothing in a boolean `confirm`
 * can see that. `creation` can, and it is the fact most worth having.
 *
 * ⚠ Only the four widest-blast-radius actions have hooks. Every other action
 * keeps the existing behaviour exactly — no token in the warning, no
 * annotation on the result — because a hook is a promise that the facts it
 * picked are the ones that matter, and that promise should not be made 115
 * times by pattern.
 */

import type { TrueNASClient } from "./client.js";
import type { FingerprintState, StateBinder, StateReadResult } from "./confirmation.js";
import { datasetConsumers, diskMembership, poolConsumers } from "./consumers.js";

/** Pull `creation`'s stable epoch form out of a dataset record. */
function creationStamp(record: unknown): string | null {
  if (!record || typeof record !== "object") return null;
  const creation = (record as Record<string, unknown>).creation;
  if (!creation || typeof creation !== "object") return null;
  const raw = (creation as Record<string, unknown>).rawvalue;
  return typeof raw === "string" ? raw : null;
}

/** A compact, comparable description of what depends on a target. */
function consumerFacts(attachments: { type: string; attachments: string[] }[]): string {
  return attachments
    .map((a) => `${a.type}:[${[...a.attachments].sort().join("|")}]`)
    .sort()
    .join(" ");
}

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : v == null ? [] : [v]);

async function datasetFingerprint(
  client: TrueNASClient,
  params: Record<string, unknown>,
  datasetId: string,
): Promise<FingerprintState> {
  const facts: FingerprintState["facts"] = {};
  const summary: string[] = [];

  let exists = false;
  try {
    const rows = asArray(await client.call("pool.dataset.query", [[["id", "=", datasetId]], {}]));
    const row = rows[0];
    exists = row !== undefined;
    facts.exists = exists;
    if (row && typeof row === "object") {
      const r = row as Record<string, unknown>;
      facts.created = creationStamp(r);
      facts.type = typeof r.type === "string" ? r.type : null;
      facts.encrypted = typeof r.encrypted === "boolean" ? r.encrypted : null;
      summary.push(
        `  dataset: ${datasetId} (${String(facts.type)}${facts.encrypted ? ", encrypted" : ""})`,
        `  created: ${String(facts.created)} — ⚠ if this changes, the name was reused and this is a DIFFERENT dataset`,
      );
    } else {
      summary.push(`  dataset: ${datasetId} — not currently present`);
    }
  } catch (err) {
    // A fact that could not be read is recorded as unreadable rather than
    // omitted. Omitting it would make the token silently narrower than it
    // looks, and a narrower token reports fewer drifts without saying so.
    facts.exists = "unreadable";
    summary.push(`  dataset: ${datasetId} — state unreadable (${(err as Error).message})`);
  }

  try {
    const snaps = asArray(
      await client.call("pool.snapshot.query", [[["dataset", "=", datasetId]], {}]),
    );
    facts.snapshots = snaps.length;
    const txgs = snaps
      .map((s) => (s && typeof s === "object" ? (s as Record<string, unknown>).createtxg : null))
      .filter((t): t is string => typeof t === "string")
      .sort();
    // The newest txg, not the whole list: a snapshot APPEARING after the
    // approval is the change worth naming (a periodic task fired), and a list
    // would also report every old snapshot that aged out of a different query.
    facts.newest_snapshot_txg = txgs.length > 0 ? txgs[txgs.length - 1] : null;
    summary.push(`  snapshots: ${snaps.length}${txgs.length ? ` (newest txg ${facts.newest_snapshot_txg})` : ""}`);
  } catch {
    facts.snapshots = "unreadable";
  }

  const consumers = await datasetConsumers(client, datasetId);
  facts.consumers = consumerFacts(consumers.attachments);
  facts.processes = consumers.processes.length;
  summary.push(
    `  dependants: ${consumers.attachments.length === 0 ? "none reported" : consumerFacts(consumers.attachments)}`,
    `  processes holding it open: ${consumers.processes.length}`,
  );

  if (params.recursive === true) summary.push("  recursive: true");
  return { summary, facts };
}

/**
 * Read the state for one action. Returns undefined for any action without a
 * hook, which is what keeps the rest of the surface unchanged.
 *
 * ⚠ Every call in here is a READ, and that is load-bearing: this runs before
 * the handler's own `validateDatasetName`, so the identifier it passes to
 * `pool.dataset.query` has not been validated yet. It travels as a query
 * filter VALUE, never as a path, and nothing here writes — so an invalid name
 * produces an empty result or an error, both of which the hook handles, and
 * the handler still rejects it a moment later.
 */
async function readFingerprint(
  client: TrueNASClient,
  action: string,
  params: Record<string, unknown>,
): Promise<StateReadResult> {
  switch (action) {
    case "dataset_delete": {
      const id = params.id;
      if (typeof id !== "string" || id.length === 0) {
        return {
          kind: "unbindable",
          parameter: "id",
          reason:
            id === undefined
              ? '"id" was not supplied, so there is no dataset to read'
              : `"id" must be a non-empty dataset name, got ${JSON.stringify(id)}`,
        };
      }
      return { kind: "state", state: await datasetFingerprint(client, params, id) };
    }

    case "snapshot_rollback": {
      const id = params.id;
      if (typeof id !== "string" || !id.includes("@")) {
        return {
          kind: "unbindable",
          parameter: "id",
          reason:
            id === undefined
              ? '"id" was not supplied, so there is no snapshot to read'
              : `"id" must be a snapshot name containing "@" (e.g. "tank/data@snap1"), got ${JSON.stringify(id)}`,
        };
      }
      const dataset = id.split("@")[0];
      const state = await datasetFingerprint(client, params, dataset);
      // The snapshot's own identity, and whether a NEWER one has appeared —
      // rolling back past a snapshot taken after the approval destroys
      // something nobody was shown.
      try {
        const rows = asArray(await client.call("pool.snapshot.query", [[["name", "=", id]], {}]));
        const row = rows[0] as Record<string, unknown> | undefined;
        state.facts.target_snapshot_txg =
          row && typeof row.createtxg === "string" ? row.createtxg : null;
        state.summary.push(
          `  target snapshot: ${id} (txg ${String(state.facts.target_snapshot_txg)})`,
        );
      } catch {
        state.facts.target_snapshot_txg = "unreadable";
      }
      return { kind: "state", state };
    }

    case "pool_export": {
      const id = params.id;
      if (typeof id !== "number") {
        return {
          kind: "unbindable",
          parameter: "id",
          reason:
            id === undefined
              ? '"id" was not supplied, so there is no pool to read'
              // ⚠ The numeric-vs-string trap: a caller passing "1" gets the
              // same empty block as one passing nothing, and the string form
              // is what a shell or a JSON template produces by default.
              : `"id" must be a pool id as a NUMBER, not a string, got ${JSON.stringify(id)}`,
        };
      }
      const facts: FingerprintState["facts"] = {};
      const summary: string[] = [];
      try {
        const rows = asArray(await client.call("pool.query", [[["id", "=", id]], {}]));
        const row = rows[0] as Record<string, unknown> | undefined;
        // The GUID, not the name: a pool can be exported and a different
        // pool imported under the same name and id, and the name would not
        // notice.
        facts.pool_guid = typeof row?.guid === "string" ? row.guid : null;
        facts.pool_name = typeof row?.name === "string" ? row.name : null;
        facts.pool_status = typeof row?.status === "string" ? row.status : null;
        facts.pool_healthy = typeof row?.healthy === "boolean" ? row.healthy : null;
        summary.push(
          `  pool: ${String(facts.pool_name)} (id ${id}, guid ${String(facts.pool_guid)})`,
          `  status: ${String(facts.pool_status)}, healthy: ${String(facts.pool_healthy)}`,
        );
      } catch {
        facts.pool_guid = "unreadable";
      }
      const consumers = await poolConsumers(client, id, `pool ${id}`);
      facts.consumers = consumerFacts(consumers.attachments);
      facts.processes = consumers.processes.length;
      summary.push(
        `  attachments: ${consumers.attachments.length === 0 ? "none reported" : consumerFacts(consumers.attachments)}`,
        `  processes using the pool: ${consumers.processes.length}`,
        `  destroy: ${String(params.destroy)}, cascade: ${String(params.cascade)}`,
      );
      return { kind: "state", state: { summary, facts } };
    }

    case "disk_wipe": {
      const device = typeof params.dev_name === "string" ? params.dev_name : undefined;
      if (!device) {
        return {
          kind: "unbindable",
          parameter: "dev_name",
          // ⚠ The case from #86, found on a live v1.7.0 deploy: the call was
          // `{"dev": "sda"}`. `dev` is dropped silently (#29) and `dev_name`
          // is absent, so the caller saw a full tier-1 invitation to wipe a
          // disk with no serial, no pool-membership line and no token.
          reason:
            params.dev_name === undefined
              ? '"dev_name" was not supplied (note it is "dev_name", not "dev" or "device"), so there is no disk to read'
              : `"dev_name" must be a device name such as "sda", got ${JSON.stringify(params.dev_name)}`,
        };
      }
      const facts: FingerprintState["facts"] = {};
      const summary: string[] = [];
      try {
        const rows = asArray(await client.call("disk.query", [[["name", "=", device]], {}]));
        const row = rows[0] as Record<string, unknown> | undefined;
        // The SERIAL is the fact that matters. Device names are assigned by
        // the kernel in discovery order, so `sdb` after a reboot or a
        // hot-swap can be a different physical disk than the `sdb` someone
        // approved wiping — and no amount of confirming a device name can
        // see that.
        facts.disk_serial = typeof row?.serial === "string" ? row.serial : null;
        facts.disk_size = typeof row?.size === "number" ? row.size : null;
        summary.push(
          `  device: ${device}`,
          `  serial: ${String(facts.disk_serial)} — ⚠ if this changes, ${device} is now a DIFFERENT physical disk`,
          `  size: ${String(facts.disk_size)} bytes`,
        );
      } catch {
        facts.disk_serial = "unreadable";
      }
      const membership = await diskMembership(client);
      facts.in_pool = membership.poolMembers.has(device);
      facts.in_boot = membership.bootMembers.has(device);
      summary.push(
        `  pool member: ${String(facts.in_pool)}, boot device: ${String(facts.in_boot)}`,
      );
      return { kind: "state", state: { summary, facts } };
    }

    default:
      // Unreachable while FINGERPRINTED_ACTIONS agrees with this switch, which
      // the suite asserts. Reported as no-hook rather than as an unbindable
      // parameter, because naming a parameter here would invent one.
      return { kind: "no-hook" };
  }
}

/**
 * The actions that have a hook.
 *
 * ⚠ Asserted against the switch above by the test suite, not trusted. A list
 * beside a switch is two things that can disagree, and the one that decides
 * behaviour is the switch.
 */
export const FINGERPRINTED_ACTIONS = [
  "dataset_delete",
  "disk_wipe",
  "pool_export",
  "snapshot_rollback",
] as const;

/** The binder the registry receives. */
export function makeStateBinder(client: TrueNASClient): StateBinder {
  const covered = new Set<string>(FINGERPRINTED_ACTIONS);
  return {
    covers: (action) => covered.has(action),
    read: (action, params) => readFingerprint(client, action, params),
  };
}
