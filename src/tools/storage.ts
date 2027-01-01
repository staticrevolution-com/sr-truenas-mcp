import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { TrueNASClient } from "../client.js";
import { validateDatasetName, validateTrueNASPath } from "../validation.js";
import { ASYNC_JOB_HINT, awaitJobResult, describeAsyncJob } from "../job-utils.js";
import {
  consumerRefusal,
  datasetConsumers,
  isInUse,
  poolConsumers,
  zvolIscsiConsumers,
} from "../consumers.js";

// Union of all VDEV types accepted by pool.create across roles. TrueNAS
// rejects illegal type/role combinations server-side (e.g. RAIDZ in a log
// vdev); this enum's job is just to catch typos at the client boundary.
/**
 * Space-accounting properties requested for every snapshot by default.
 *
 * `pool.snapshot.query` / `get_instance` populate `properties` ONLY when the
 * query asks them to. Asking for nothing returns the key present and empty,
 * which is indistinguishable from a snapshot that genuinely has no
 * properties — so the default here is a small useful set rather than none.
 *
 * `used` is the figure that answers "what would destroying this snapshot
 * reclaim"; `referenced` is how much the snapshot's own view of the dataset
 * holds, most of which is usually shared with its siblings.
 */
export const DEFAULT_SNAPSHOT_PROPERTIES = ["used", "referenced", "written", "creation"];

const vdevType = z.enum([
  "STRIPE",
  "MIRROR",
  "RAIDZ1",
  "RAIDZ2",
  "RAIDZ3",
  "DRAID1",
  "DRAID2",
  "DRAID3",
]);

export function register(server: McpServer, client: TrueNASClient): void {
  // ---------------------------------------------------------------------------
  // POOLS
  // ---------------------------------------------------------------------------

  server.tool("pool_list", "List all storage pools", {}, async () => {
    const result = await client.call("pool.query");
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  });

  server.tool(
    "pool_get",
    "Get pool details by ID",
    { id: z.number().describe("Pool ID") },
    async ({ id }) => {
      const result = await client.call("pool.get_instance", [id]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "pool_create",
    "Create a new storage pool (destructive operation — requires confirm). " + ASYNC_JOB_HINT,
    {
      name: z
        .string()
        .min(1)
        .max(255)
        .regex(
          /^[a-zA-Z][a-zA-Z0-9._-]*$/,
          "Pool name must start with a letter and contain only letters, digits, '.', '_', '-'",
        )
        .describe("Pool name"),
      topology: z
        .object({
          data: z.array(
            z.object({
              type: vdevType.describe("VDEV type"),
              disks: z.array(z.string()).describe("List of disk identifiers"),
            }),
          ),
          log: z
            .array(
              z.object({
                type: vdevType,
                disks: z.array(z.string()),
              }),
            )
            .optional()
            .describe("Log VDEV(s)"),
          cache: z
            .array(
              z.object({
                type: vdevType,
                disks: z.array(z.string()),
              }),
            )
            .optional()
            .describe("Cache VDEV(s)"),
          spare: z
            .array(
              z.object({
                type: vdevType,
                disks: z.array(z.string()),
              }),
            )
            .optional()
            .describe("Spare VDEV(s)"),
          special: z
            .array(
              z.object({
                type: vdevType,
                disks: z.array(z.string()),
              }),
            )
            .optional()
            .describe("Special VDEV(s)"),
          dedup: z
            .array(
              z.object({
                type: vdevType,
                disks: z.array(z.string()),
              }),
            )
            .optional()
            .describe("Dedup VDEV(s)"),
        })
        .describe("Pool topology"),
      encryption: z.boolean().optional().describe("Enable encryption"),
      encryption_options: z
        .object({
          generate_key: z.boolean().optional(),
          key: z.string().optional(),
          passphrase: z
            .string()
            .min(8, "Encryption passphrase must be at least 8 characters")
            .optional(),
          algorithm: z
            .enum([
              "AES-128-CCM",
              "AES-192-CCM",
              "AES-256-CCM",
              "AES-128-GCM",
              "AES-192-GCM",
              "AES-256-GCM",
            ])
            .optional(),
        })
        .optional()
        .describe("Encryption options"),
      confirm: z.boolean().describe("Must be true to confirm this destructive operation"),
    },
    async ({ name, topology, encryption, encryption_options, confirm }) => {
      if (!confirm) {
        return {
          content: [{ type: "text", text: "Operation not confirmed. Set confirm to true to proceed." }],
        };
      }
      const body: Record<string, unknown> = { name, topology };
      if (encryption !== undefined) body.encryption = encryption;
      if (encryption_options !== undefined) body.encryption_options = encryption_options;
      const result = describeAsyncJob(await client.call("pool.create", [body]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "pool_update",
    "Update pool properties (e.g. autotrim) or add vdevs. " + ASYNC_JOB_HINT,
    {
      id: z.number().describe("Pool ID"),
      autotrim: z.boolean().optional().describe("Enable/disable autotrim"),
      topology: z
        .object({
          data: z
            .array(
              z.object({
                type: vdevType,
                disks: z.array(z.string()),
              }),
            )
            .optional(),
          log: z
            .array(z.object({ type: vdevType, disks: z.array(z.string()) }))
            .optional(),
          cache: z
            .array(z.object({ type: vdevType, disks: z.array(z.string()) }))
            .optional(),
          spare: z
            .array(z.object({ type: vdevType, disks: z.array(z.string()) }))
            .optional(),
          special: z
            .array(z.object({ type: vdevType, disks: z.array(z.string()) }))
            .optional(),
          dedup: z
            .array(z.object({ type: vdevType, disks: z.array(z.string()) }))
            .optional(),
        })
        .optional()
        .describe("Topology changes (for adding vdevs)"),
    },
    async ({ id, autotrim, topology }) => {
      const body: Record<string, unknown> = {};
      if (autotrim !== undefined) body.autotrim = autotrim;
      if (topology !== undefined) body.topology = topology;
      const result = describeAsyncJob(await client.call("pool.update", [id, body]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "pool_status",
    "Check pool health and status",
    { id: z.number().describe("Pool ID") },
    async ({ id }) => {
      const result = await client.call("pool.get_instance", [id]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "pool_scrub",
    "Start, stop, or pause a pool scrub. " + ASYNC_JOB_HINT,
    {
      name: z.string().describe("Pool name (e.g. 'tank')"),
      action: z.enum(["START", "STOP", "PAUSE"]).describe("Scrub action"),
    },
    async ({ name, action }) => {
      // pool.scrub.scrub START is a long-running @job; describe it rather than
      // blocking (STOP/PAUSE return synchronously and pass through unchanged).
      const result = describeAsyncJob(await client.call("pool.scrub.scrub", [name, action]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "pool_export",
    "Export (disconnect) a pool (destructive — requires confirm). " + ASYNC_JOB_HINT,
    {
      id: z.number().describe("Pool ID"),
      cascade: z.boolean().describe("Stop services using the pool"),
      destroy: z.boolean().describe("Destroy data on the pool (DANGEROUS)"),
      acknowledge_consumers: z
        .boolean()
        .optional()
        .describe("Affirms that the dependencies named in the in-use refusal are known and accepted"),
      confirm: z.boolean().describe("Must be true to confirm this destructive operation"),
    },
    async ({ id, cascade, destroy, confirm, acknowledge_consumers }) => {
      if (!confirm) {
        return {
          content: [{ type: "text", text: "Operation not confirmed. Set confirm to true to proceed." }],
        };
      }

      // Exporting a pool takes every dataset on it out from under everything
      // that was using any of them at once, so this is the single widest
      // blast radius in the action set. `cascade: true` tells the middleware
      // to stop the services it knows about — which is not the same as the
      // operator knowing WHICH services those were, and it is the list, not
      // the stopping, that this refusal exists to put in front of somebody.
      if (acknowledge_consumers !== true) {
        const report = await poolConsumers(client, id, `pool ${id}`);
        if (isInUse(report)) {
          return {
            content: [
              {
                type: "text",
                text: consumerRefusal({
                  action: "export",
                  target: String(id),
                  what: "pool",
                  report,
                  ackParam: "acknowledge_consumers",
                  consequence: [
                    `This call was made with cascade: ${String(cascade)} and destroy: ${String(destroy)}.`,
                    ...(destroy
                      ? [
                          "⚠ destroy: true DESTROYS THE DATA on the pool. Every dependency above loses",
                          "its backing store permanently, and no snapshot on this pool survives to roll",
                          "back to, because the snapshots are on the pool being destroyed.",
                        ]
                      : [
                          "The data survives an export and the pool can be re-imported, but every",
                          "dependency above breaks for as long as it is gone — and a dependency whose",
                          "configuration is recreated meanwhile may not reattach cleanly on re-import.",
                        ]),
                    ...(cascade
                      ? [
                          "cascade: true will stop the services the middleware knows about. It does not",
                          "tell anyone which ones those were; that is what the list above is for.",
                        ]
                      : [
                          "cascade: false means the export will FAIL or leave things broken while those",
                          "services still hold the pool.",
                        ]),
                  ],
                }),
              },
            ],
          };
        }
      }

      const result = describeAsyncJob(await client.call("pool.export", [id, { cascade, destroy }]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "pool_attachments",
    "Get services and resources attached to a pool",
    { id: z.number().describe("Pool ID") },
    async ({ id }) => {
      const result = await client.call("pool.attachments", [id]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "pool_get_disks",
    "Get list of disks in a pool",
    { id: z.number().describe("Pool ID") },
    async ({ id }) => {
      const result = await client.call("pool.get_disks", [id]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "pool_replace_disk",
    "Replace a disk in a pool (destructive — requires confirm). " + ASYNC_JOB_HINT,
    {
      id: z.number().describe("Pool ID"),
      label: z.string().describe("Label of the disk to replace (VDEV GUID or device name)"),
      disk: z.string().describe("Replacement disk identifier"),
      force: z.boolean().optional().describe("Force replacement"),
      preserve_settings: z.boolean().optional().describe("Preserve disk settings"),
      confirm: z.boolean().describe("Must be true to confirm this destructive operation"),
    },
    async ({ id, label, disk, force, preserve_settings, confirm }) => {
      if (!confirm) {
        return {
          content: [{ type: "text", text: "Operation not confirmed. Set confirm to true to proceed." }],
        };
      }
      const body: Record<string, unknown> = { label, disk };
      if (force !== undefined) body.force = force;
      if (preserve_settings !== undefined) body.preserve_settings = preserve_settings;
      const result = describeAsyncJob(await client.call("pool.replace", [id, body]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  // ---------------------------------------------------------------------------
  // DATASETS
  // ---------------------------------------------------------------------------

  server.tool(
    "dataset_list",
    "List all datasets, optionally filtered by pool name",
    {
      pool: z.string().optional().describe("Filter by pool name (e.g. 'tank')"),
    },
    async ({ pool }) => {
      const result = await client.call("pool.dataset.query");
      let datasets = Array.isArray(result) ? result : [result];
      if (pool) {
        datasets = datasets.filter(
          (ds: any) => ds.pool_name === pool || ds.name?.startsWith(`${pool}/`) || ds.name === pool,
        );
      }
      return { content: [{ type: "text", text: JSON.stringify(datasets, null, 2) }] };
    },
  );

  server.tool(
    "dataset_get",
    "Get dataset details by name (e.g. 'tank/data'). Use 'fields' or 'include_children' to avoid very large responses on a parent with many children.",
    {
      id: z.string().describe("Dataset name/path (e.g. 'tank/data')"),
      fields: z
        .array(z.string())
        .optional()
        .describe(
          "Return only these top-level fields (e.g. ['id','used','available','mountpoint']). " +
            "Omit for the full record — which for a parent with many children can exceed 500,000 characters.",
        ),
      include_children: z
        .enum(["full", "names", "none"])
        .optional()
        .default("full")
        .describe(
          "How to render the 'children' array. 'full' (default) is the complete record per child and is what makes large parents enormous; 'names' lists child ids only; 'none' omits them.",
        ),
    },
    async ({ id, fields, include_children }) => {
      validateDatasetName(id);
      // Deliberately NO fallback to the ZFS namespace on ENOENT.
      //
      // Internal datasets (the apps/Docker root and its children) are omitted
      // from `pool.dataset.query` by TrueNAS itself, and they stay omitted
      // here: hidden by default is the operator's stated preference, and
      // `dataset_zfs_query` is the explicit way to ask for them by name.
      //
      // There is a second reason not to soften this, which is easy to lose:
      // ENOENT from this action means ABSENT, and callers rely on it. One
      // verifying that `pool.dataset.delete` actually destroyed something
      // needs an absence proof that does not depend on pool-space deltas,
      // which are pure noise below about 1 GB. If this ever returned a record
      // for something the dataset namespace says is gone, such a caller would
      // report a destroyed dataset as still present and the operator would
      // conclude a destroy had failed.
      const result = (await client.call("pool.dataset.get_instance", [id])) as Record<string, unknown>;
      return {
        content: [{ type: "text", text: JSON.stringify(shapeDataset(result, fields, include_children), null, 2) }],
      };
    },
  );

  server.tool(
    "dataset_zfs_query",
    "Query ZFS resources directly, including datasets the pool.dataset API hides (e.g. the apps/Docker root). Returns authoritative on-disk space accounting. Prefer this for 'where did the space go' questions. RESPONSE SHAPE — values are NOT top-level. Each node is {name, pool, properties:{<key>:{value, raw, source}}, children:[]}, so the figure you want is properties.used.value, NOT node.used (which is undefined — a parser reading it gets 0 for every row). And get_children:true returns a FLAT array of every matching resource with children:[] on each node, not a nested tree; iterate the array, do not recurse. DATASETS AND ZVOLS ONLY — snapshot ('pool/ds@snap') and bookmark ('pool/ds#mark') paths are not addressable here and the middleware refuses them; use snapshot_list or snapshot_get for per-snapshot space accounting.",
    {
      paths: z
        .array(z.string())
        .describe("ZFS paths to query, e.g. ['data-pool/ix-apps']. Must not overlap when get_children is true."),
      get_children: z.boolean().optional().default(false).describe("Include the full child hierarchy"),
      properties: z
        .array(z.string())
        .optional()
        .describe("ZFS properties to return. Omit for a useful default set."),
    },
    async ({ paths, get_children, properties }) => {
      for (const path of paths) {
        // A snapshot or bookmark path fails here, and the charset message is
        // true but useless: it names characters when the caller's actual
        // mistake is the ADDRESS SPACE. `zfs.resource.query` refuses these
        // itself — measured against the live middleware 2026-12-12:
        //
        //   dataset@snap -> [EINVAL] zfs.resource.query: Use
        //                   `zfs.resource.snapshot.query` to query snapshot
        //                   information.
        //   dataset#mark -> [EINVAL] [EZFS_INVALIDNAME] bookmark delimiter
        //                   '#' is not expected here
        //
        // So loosening `validateDatasetName` would NOT make snapshots
        // reachable through this action; it would only move the refusal
        // downstream and lose the one thing a caller can act on — the name of
        // the action that does answer the question. Say that here instead.
        // `validateDatasetName` is deliberately left as it is: its rule is
        // the middleware's own, and it is the shared control for every handler
        // that takes a dataset name.
        if (path.includes("@")) {
          throw new Error(
            `"${path}" is a snapshot, and ZFS resource queries do not address snapshots — ` +
              `the middleware refuses them here regardless of this server's validation. ` +
              `Use snapshot_list (filter with dataset: "${path.split("@")[0]}") or ` +
              `snapshot_get for per-snapshot space accounting; both return used/referenced/written. ` +
              `To query the dataset itself, drop the "@${path.split("@").slice(1).join("@")}" suffix.`,
          );
        }
        if (path.includes("#")) {
          throw new Error(
            `"${path}" is a bookmark, and ZFS resource queries do not address bookmarks. ` +
              `Query the dataset instead by dropping the "#" suffix.`,
          );
        }
        validateDatasetName(path);
      }
      const body: Record<string, unknown> = {
        paths,
        get_children,
        properties: properties ?? [
          "used", "usedbydataset", "usedbychildren", "usedbysnapshots",
          "available", "referenced", "quota", "mountpoint",
        ],
      };
      const result = await client.call("zfs.resource.query", [body]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "dataset_create",
    "Create a new dataset or zvol",
    {
      name: z.string().describe("Full dataset path (e.g. 'tank/data')"),
      type: z.enum(["FILESYSTEM", "VOLUME"]).optional().describe("Dataset type (default: FILESYSTEM)"),
      volsize: z.number().optional().describe("Volume size in bytes (required for VOLUME type)"),
      compression: z.string().optional().describe("Compression algorithm (e.g. LZ4, GZIP, ZLE, ZSTD, OFF)"),
      atime: z.enum(["ON", "OFF"]).optional().describe("Access time tracking"),
      dedup: z.enum(["ON", "OFF", "VERIFY"]).optional().describe("Deduplication"),
      quota: z.number().optional().describe("Total space limit in bytes, INCLUDING snapshots and child datasets — this is the one that bounds what the dataset can consume from the pool (0 to remove)."),
      refquota: z.number().optional().describe("Limit in bytes on REFERENCED data only — it does NOT count snapshots or child datasets, so it does not bound what this dataset can consume from the pool. Use quota for that. On a busy dataset a refquota can also return ENOSPC to the application while the pool still has free space."),
      reservation: z.number().optional().describe("Reservation in bytes"),
      refreservation: z.number().optional().describe("Reference reservation in bytes"),
      copies: z.number().optional().describe("Number of data copies (1-3)"),
      readonly: z.enum(["ON", "OFF"]).optional().describe("Read-only mode"),
      recordsize: z.string().optional().describe("Record size (e.g. '128K')"),
      casesensitivity: z.enum(["SENSITIVE", "INSENSITIVE"]).optional().describe("Case sensitivity"),
      aclmode: z.enum(["PASSTHROUGH", "RESTRICTED", "DISCARD"]).optional().describe("ACL mode"),
      acltype: z.enum(["OFF", "NFSV4", "POSIX", "INHERIT"]).optional().describe("ACL type"),
      share_type: z.enum(["GENERIC", "SMB"]).optional().describe("Share type"),
      encryption: z.boolean().optional().describe("Enable encryption"),
      encryption_options: z
        .object({
          generate_key: z.boolean().optional(),
          key: z.string().optional(),
          passphrase: z.string().optional(),
          algorithm: z.string().optional(),
        })
        .optional()
        .describe("Encryption options"),
      inherit_encryption: z.boolean().optional().describe("Inherit encryption from parent"),
    },
    async (params) => {
      // Defense in depth: an LLM may pass a /mnt/-prefixed path by mistake.
      // Route those through the strict path validator; everything else is a
      // bare ZFS dataset name (e.g. "tank/data").
      if (params.name.startsWith("/mnt/")) {
        validateTrueNASPath(params.name);
      } else {
        validateDatasetName(params.name);
      }
      const body: Record<string, unknown> = { name: params.name };
      const optionalFields = [
        "type", "volsize", "compression", "atime", "dedup", "quota", "refquota",
        "reservation", "refreservation", "copies", "readonly", "recordsize",
        "casesensitivity", "aclmode", "acltype", "share_type", "encryption",
        "encryption_options", "inherit_encryption",
      ] as const;
      for (const field of optionalFields) {
        if (params[field] !== undefined) body[field] = params[field];
      }
      const result = await client.call("pool.dataset.create", [body]);
      // Post-create verification: a dataset can be created but left unmounted
      // (observed live on 26.0.0-BETA.1) — stat the mountpoint and warn rather
      // than report a clean success the caller can't write to.
      let warning = "";
      const ds = result as { mountpoint?: unknown } | null;
      if (ds && typeof ds.mountpoint === "string" && ds.mountpoint.startsWith("/mnt/")) {
        try {
          await client.call("filesystem.stat", [ds.mountpoint]);
        } catch {
          warning =
            `\n\nWARNING: dataset was created but its mountpoint ${ds.mountpoint} is not present on disk — ` +
            `the dataset is likely unmounted. Verify with dataset_get before writing to it.`;
        }
      }
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) + warning }] };
    },
  );

  server.tool(
    "dataset_update",
    "Update dataset properties",
    {
      id: z.string().describe("Dataset name/path (e.g. 'tank/data')"),
      compression: z.string().optional().describe("Compression algorithm"),
      atime: z.enum(["ON", "OFF"]).optional().describe("Access time tracking"),
      dedup: z.enum(["ON", "OFF", "VERIFY"]).optional().describe("Deduplication"),
      quota: z.number().optional().describe("Total space limit in bytes, INCLUDING snapshots and child datasets — this is the one that bounds what the dataset can consume from the pool (0 to remove)."),
      refquota: z.number().optional().describe("Limit in bytes on REFERENCED data only — it does NOT count snapshots or child datasets, so it does not bound what this dataset can consume from the pool. Use quota for that. On a busy dataset a refquota can also return ENOSPC to the application while the pool still has free space."),
      reservation: z.number().optional().describe("Reservation in bytes"),
      refreservation: z.number().optional().describe("Reference reservation in bytes"),
      copies: z.number().optional().describe("Number of data copies (1-3)"),
      readonly: z.enum(["ON", "OFF"]).optional().describe("Read-only mode"),
      recordsize: z.string().optional().describe("Record size (e.g. '128K')"),
      aclmode: z.enum(["PASSTHROUGH", "RESTRICTED", "DISCARD"]).optional().describe("ACL mode"),
      acltype: z.enum(["OFF", "NFSV4", "POSIX", "INHERIT"]).optional().describe("ACL type"),
      exec: z.enum(["ON", "OFF"]).optional().describe("Allow executing programs"),
      sync: z.enum(["STANDARD", "ALWAYS", "DISABLED"]).optional().describe("Sync writes"),
    },
    async ({ id, ...props }) => {
      validateDatasetName(id);
      const body: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(props)) {
        if (value !== undefined) body[key] = value;
      }
      const result = await client.call("pool.dataset.update", [id, body]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "dataset_delete",
    [
      "Delete a dataset (destructive — requires confirm).",
      "`recursive` does NOT mean \"delete child datasets\" here. Measured on TrueNAS 26.0-BETA.1:",
      "on an ordinary NESTED dataset (a name containing '/'), recursive: true destroys EVERY SNAPSHOT",
      "of the target, unmounts the filesystem, LEAVES the dataset and all of its bytes in place, and",
      "returns true — so the call reads as a successful delete while the data is still there. The",
      "documented \"destroy children, leave the root intact\" meaning applies to a POOL ROOT (a name with",
      "no '/'). On a nested dataset that has snapshots this action REFUSES, reports the snapshot count,",
      "and requires acknowledge_snapshot_destruction: true to proceed. To remove such a dataset without",
      "destroying anything implicitly: delete its snapshots explicitly with snapshot_delete, then call",
      "this with recursive omitted. The middleware's own non-recursive error recommends the",
      "destructive flag by name; do not follow it.",
    ].join(" "),
    {
      id: z.string().describe("Dataset name/path (e.g. 'tank/data')"),
      // Kept under the discovery truncation limit on purpose: a parameter
      // description longer than that is cut mid-sentence in listActions, which
      // is the only channel by which a model learns this dispatcher's
      // per-action params. The full measured behaviour is in the action
      // description above, which is NOT truncated.
      recursive: z
        .boolean()
        .optional()
        .describe("NOT \"delete child datasets\" on a nested dataset — see this action's description first"),
      force: z.boolean().optional().describe("Force deletion"),
      acknowledge_snapshot_destruction: z
        .boolean()
        .optional()
        .describe("Affirms that destroying the target's snapshots is intended; the refusal reports the count"),
      acknowledge_consumers: z
        .boolean()
        .optional()
        .describe("Affirms that the dependencies named in the in-use refusal are known and accepted"),
      confirm: z.boolean().describe("Must be true to confirm this destructive operation"),
    },
    async ({ id, recursive, force, confirm, acknowledge_snapshot_destruction, acknowledge_consumers }) => {
      if (!confirm) {
        return {
          content: [{ type: "text", text: "Operation not confirmed. Set confirm to true to proceed." }],
        };
      }
      // Validated before the name reaches a query filter below, and because
      // this is a ZFS-side destructive handler. CLAUDE.md claims dataset-name
      // validation on every ZFS-side handler; until this call site existed,
      // that claim was false here.
      const dataset = validateDatasetName(id);

      // A pool root has no '/'. On a root, `recursive` carries its documented
      // meaning (destroy children, leave the root), so it is not gated. On a
      // nested dataset the flag's real effect is to destroy the target's
      // snapshots and leave the dataset standing — see the parameter
      // description. Deriving "is a root" from the name means there is no list
      // to maintain.
      const isPoolRoot = !dataset.includes("/");

      // ── In-use check, BEFORE the recursive-snapshot trap below ───────────
      //
      // Order matters and is deliberate. The snapshot check is about what this
      // flag does to the target; this one is about what the target's
      // disappearance does to everything else. A caller who has not yet been
      // told an SMB share is exporting this dataset should not be reasoning
      // about snapshot semantics first.
      if (acknowledge_consumers !== true) {
        const report = await datasetConsumers(client, dataset);
        // Second, independent probe for iSCSI — see zvolIscsiConsumers.
        const iscsi = await zvolIscsiConsumers(client, dataset);
        report.attachments.push(...iscsi.attachments);
        report.unavailable.push(...iscsi.unavailable);

        if (isInUse(report)) {
          return {
            content: [
              {
                type: "text",
                text: consumerRefusal({
                  action: "deletion",
                  target: dataset,
                  what: "dataset",
                  report,
                  ackParam: "acknowledge_consumers",
                  consequence: [
                    "Deleting this dataset does not ask any of those dependants first. A share keeps",
                    "exporting a path that no longer resolves, a VM loses its backing store while",
                    "running, and a periodic task keeps firing against a dataset that is gone.",
                    "",
                    "⚠ The dependency list covers this dataset AND its descendants — measured: asking",
                    "about a parent reported a child's periodic task. That is intended here, since",
                    "deleting a parent takes the children with it.",
                  ],
                }),
              },
            ],
          };
        }
      }

      if (recursive === true && !isPoolRoot && acknowledge_snapshot_destruction !== true) {
        // Server-side filter: the dataset filter MUST go to the server (see
        // snapshot_list). Scoped to the target's OWN snapshots, which is what
        // the 26.0 measurement covers. Snapshots belonging to child datasets
        // are not counted here and are not claimed to be.
        const queried = await client.call("pool.snapshot.query", [
          [["dataset", "=", dataset]],
          {},
        ]);
        const snapshots = Array.isArray(queried) ? queried : queried == null ? [] : [queried];
        if (snapshots.length > 0) {
          const names = snapshots
            .map((s) => (s && typeof s === "object" ? (s as Record<string, unknown>).name : undefined))
            .filter((n): n is string => typeof n === "string");
          return {
            content: [
              {
                type: "text",
                text: [
                  `REFUSED: recursive deletion of "${dataset}", which has ${snapshots.length} snapshot(s).`,
                  "",
                  `"${dataset}" is a nested dataset, not a pool root. Measured on TrueNAS 26.0-BETA.1, recursive: true here would:`,
                  `  - destroy all ${snapshots.length} of its snapshots,`,
                  "  - unmount the filesystem,",
                  "  - leave the dataset and every byte it holds in place,",
                  "  - and return true, so the call reads as a successful delete.",
                  "",
                  "That is not what the flag's name describes, and it is almost certainly not what was intended.",
                  "",
                  "The correct procedure, which destroys nothing implicitly:",
                  "  1. Confirm this dataset is the sole owner of those snapshots — a snapshot held by a",
                  "     recursive periodic task may be regenerated, and a sibling dataset under the same",
                  "     task is not evidence about this one.",
                  "  2. Delete the snapshots explicitly with snapshot_delete, one by one, so each",
                  "     destruction is a decision someone made.",
                  "  3. Call dataset_delete again with recursive omitted or set to false.",
                  "  4. Verify absence three independent ways: dataset_get returns ENOENT,",
                  "     filesystem_stat returns ENOENT, and the parent's child listing no longer",
                  "     mentions it. Do NOT verify by pool free space: ZFS frees asynchronously",
                  "     (a ~56 GiB destroy settled roughly two minutes later), and below ~1 GB the",
                  "     figure drifts between reads from other activity, so it is not a gate.",
                  "     pool.dataset.delete is not a job, so there is no job id to poll.",
                  "",
                  "If destroying those snapshots IS the intent, pass acknowledge_snapshot_destruction: true",
                  "alongside the flag you already set. Do not set it on the strength of this message alone:",
                  "the snapshot count above belongs in front of the person who owns the data.",
                  "",
                  "Snapshots that would be destroyed:",
                  ...(names.length > 0
                    ? names.map((n) => `  ${n}`)
                    : ["  (names unavailable; the count above is from the server)"]),
                ].join("\n"),
              },
            ],
          };
        }
      }

      const body: Record<string, unknown> = {};
      if (recursive !== undefined) body.recursive = recursive;
      if (force !== undefined) body.force = force;
      const result = await client.call("pool.dataset.delete", [dataset, body]);
      return {
        content: [
          {
            type: "text",
            text: [
              JSON.stringify(result, null, 2),
              "",
              `Verify that "${dataset}" is gone rather than trusting this return value: dataset_get`,
              "ENOENT, filesystem_stat ENOENT, and absence from the parent's child listing. Pool free",
              "space is not a gate — ZFS frees asynchronously, and small deltas drift between reads.",
            ].join("\n"),
          },
        ],
      };
    },
  );

  server.tool(
    "dataset_set_permissions",
    "Set UNIX permissions/ownership on a dataset (routes through filesystem.setperm against the dataset's mountpoint)",
    {
      id: z.string().describe("Dataset name (e.g. 'tank/data') or its /mnt/ path"),
      mode: z.string().optional().describe("UNIX permission mode (e.g. '755')"),
      uid: z.number().optional().describe("Owner user ID"),
      gid: z.number().optional().describe("Owner group ID"),
      options: z
        .object({
          recursive: z.boolean().optional().describe("Apply recursively"),
          traverse: z.boolean().optional().describe("Traverse filesystems"),
          stripacl: z.boolean().optional().describe("Strip existing ACLs"),
        })
        .optional()
        .describe("Permission options"),
    },
    async ({ id, mode, uid, gid, options }) => {
      // filesystem.setperm operates on an on-disk path, not a ZFS dataset name,
      // and is an @job method. Resolve the dataset to its default mountpoint
      // (/mnt/<dataset>), validate, send only setperm-accepted fields, and wait
      // for the job so a failure isn't reported as success. Ownership by name
      // and ACLs are not setperm inputs — use uid/gid and filesystem_set_acl.
      // A dataset name and a /mnt/ path are both accepted here, so each is
      // checked by its own validator: validateTrueNASPath does not check the
      // ZFS charset, and `/mnt/` + "tank/ds@snap" satisfies it unchanged.
      if (!id.startsWith("/mnt/")) validateDatasetName(id);
      const path = id.startsWith("/mnt/") ? id : `/mnt/${id}`;
      const validPath = validateTrueNASPath(path);
      const body: Record<string, unknown> = { path: validPath };
      if (mode !== undefined) body.mode = mode;
      if (uid !== undefined) body.uid = uid;
      if (gid !== undefined) body.gid = gid;
      if (options !== undefined) body.options = options;
      const result = await awaitJobResult(client, await client.call("filesystem.setperm", [body]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "dataset_get_quota",
    "Get dataset quotas (user, group, dataset, or project)",
    {
      id: z.string().describe("Dataset name/path"),
      quota_type: z
        .enum(["USER", "GROUP", "DATASET", "PROJECT"])
        .describe("Type of quota to retrieve"),
    },
    async ({ id, quota_type }) => {
      validateDatasetName(id);
      const result = await client.call("pool.dataset.get_quota", [id, quota_type]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "dataset_set_quota",
    "Set dataset quotas",
    {
      id: z.string().describe("Dataset name/path"),
      quotas: z
        .array(
          z.object({
            quota_type: z.enum(["USER", "GROUP", "DATASET", "PROJECT"]),
            id: z.string().describe("User/group ID or name"),
            quota_value: z.number().describe("Quota value in bytes (0 to remove)"),
          }),
        )
        .describe("Array of quota entries to set"),
    },
    async ({ id, quotas }) => {
      validateDatasetName(id);
      const result = await client.call("pool.dataset.set_quota", [id, quotas]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "dataset_promote",
    "Promote a cloned dataset to no longer depend on its origin snapshot",
    { id: z.string().describe("Dataset name/path of the clone") },
    async ({ id }) => {
      validateDatasetName(id);
      const result = await client.call("pool.dataset.promote", [id]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "dataset_encryption_summary",
    "Get encryption summary for a dataset and its children",
    { id: z.string().describe("Dataset name/path") },
    async ({ id }) => {
      validateDatasetName(id);
      const result = await awaitJobResult(client, await client.call("pool.dataset.encryption_summary", [id]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "dataset_lock",
    "Lock an encrypted dataset",
    { id: z.string().describe("Dataset name/path") },
    async ({ id }) => {
      validateDatasetName(id);
      const result = await awaitJobResult(client, await client.call("pool.dataset.lock", [id]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "dataset_unlock",
    "Unlock an encrypted dataset",
    {
      id: z.string().describe("Dataset name/path"),
      unlock_options: z
        .object({
          key: z.string().optional().describe("Encryption key"),
          passphrase: z.string().optional().describe("Encryption passphrase"),
          recursive: z.boolean().optional().describe("Unlock child datasets"),
          datasets: z
            .array(
              z.object({
                name: z.string().describe("Dataset name to unlock"),
                key: z.string().optional(),
                passphrase: z.string().optional(),
              }),
            )
            .optional()
            .describe("Per-dataset unlock credentials"),
        })
        .optional()
        .describe("Unlock options"),
    },
    async ({ id, unlock_options }) => {
      validateDatasetName(id);
      // Each entry of `datasets` names a dataset too: the middleware documents
      // it as "The dataset name to unlock"
      // (api/pool_dataset.py, PoolDatasetEncryptionSummaryOptionsDataset).
      for (const entry of unlock_options?.datasets ?? []) {
        validateDatasetName(entry.name);
      }
      const result = await awaitJobResult(client, await client.call("pool.dataset.unlock", [id, unlock_options ?? {}]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  // ---------------------------------------------------------------------------
  // SNAPSHOTS
  // ---------------------------------------------------------------------------

  server.tool(
    "snapshot_list",
    "List all ZFS snapshots, optionally limited by count. Returns space accounting per snapshot (used/referenced/written/creation) — `used` is what destroying THAT snapshot alone would reclaim. RESPONSE SHAPE — values are NOT top-level: each is {value, rawvalue, source, parsed} under `properties`, so the figure you want is properties.used.parsed (or .value, a STRING). This differs from dataset_zfs_query, whose nodes use `raw` rather than `rawvalue` and carry no `parsed`. SIZE: properties cost ~910 bytes/row against ~346 without, so roughly 280 snapshots fill the 256 KiB response cap. For a wide sweep, either page with limit/offset or pass properties: [] to get identity only.",
    {
      dataset: z.string().optional().describe("Filter by dataset name"),
      limit: z.number().optional().describe("Maximum number of snapshots to return"),
      offset: z.number().optional().describe("Offset for pagination"),
      properties: z
        .array(z.string())
        .optional()
        .describe("ZFS properties to return per snapshot. Omit for used/referenced/written/creation; pass [] for none (a bare existence check, ~346 vs ~910 bytes per row)."),
    },
    async ({ dataset, limit, offset, properties }) => {
      // The dataset filter MUST go to the server. It used to be applied
      // client-side while `limit`/`offset` were applied server-side, so the
      // page was selected from ALL snapshots and only then narrowed to the
      // dataset — `limit: 50` against a pool holding thousands of snapshots
      // returned `[]` for a dataset that demonstrably had 21. It "worked"
      // only when the dataset happened to fall inside the fetched page,
      // which made an existence check look like a clean negative.
      const queryFilters: unknown[] = [];
      if (dataset !== undefined) {
        queryFilters.push(["dataset", "=", validateDatasetName(dataset)]);
      }
      const queryOptions: Record<string, unknown> = {};
      if (limit !== undefined) queryOptions.limit = limit;
      if (offset !== undefined) queryOptions.offset = offset;
      // `properties` is populated ONLY when the query asks for it. Without
      // this the middleware returns the key present and EMPTY, which reads as
      // "this snapshot has no properties" rather than "they were not
      // requested" — so every snapshot looked like it had no size, and
      // per-snapshot space accounting had no route through this server at
      // all. Measured against the live middleware 2026-12-12: the option is
      // `extra.properties`; a top-level `options.properties` is refused
      // ([EINVAL] Extra inputs are not permitted).
      const wanted = properties ?? DEFAULT_SNAPSHOT_PROPERTIES;
      if (wanted.length > 0) queryOptions.extra = { properties: wanted };
      const result = await client.call("pool.snapshot.query", [queryFilters, queryOptions]);
      const snapshots = Array.isArray(result) ? result : [result];
      return { content: [{ type: "text", text: JSON.stringify(snapshots, null, 2) }] };
    },
  );

  server.tool(
    "snapshot_get",
    "Get snapshot details by ID (e.g. 'tank/data@snap1'), including space accounting (used/referenced/written/creation). `used` is what destroying THAT snapshot alone would reclaim. RESPONSE SHAPE — values are NOT top-level: each is {value, rawvalue, source, parsed} under `properties`, so read properties.used.parsed (or .value, a STRING), never node.used.",
    {
      id: z.string().describe("Snapshot ID (e.g. 'tank/data@snap1')"),
      properties: z
        .array(z.string())
        .optional()
        .describe("ZFS properties to return. Omit for used/referenced/written/creation; pass [] for none (a bare existence check)."),
    },
    async ({ id, properties }) => {
      // Same omission as snapshot_list, same remedy — see the note there.
      const wanted = properties ?? DEFAULT_SNAPSHOT_PROPERTIES;
      const options = wanted.length > 0 ? [id, { extra: { properties: wanted } }] : [id];
      const result = await client.call("pool.snapshot.get_instance", options);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "snapshot_create",
    "Create a ZFS snapshot",
    {
      dataset: z.string().describe("Dataset to snapshot (e.g. 'tank/data')"),
      name: z.string().describe("Snapshot name"),
      recursive: z.boolean().optional().describe("Recursively snapshot child datasets"),
      suspend_vms: z.boolean().optional().describe("Suspend VMs before snapshot"),
      vmware_sync: z.boolean().optional().describe("VMware quiesced snapshot"),
    },
    async ({ dataset, name, recursive, suspend_vms, vmware_sync }) => {
      validateDatasetName(dataset);
      const body: Record<string, unknown> = { dataset, name };
      if (recursive !== undefined) body.recursive = recursive;
      if (suspend_vms !== undefined) body.suspend_vms = suspend_vms;
      if (vmware_sync !== undefined) body.vmware_sync = vmware_sync;
      const result = await client.call("pool.snapshot.create", [body]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "snapshot_delete",
    "Delete a ZFS snapshot (destructive — requires confirm)",
    {
      id: z.string().describe("Snapshot ID (e.g. 'tank/data@snap1')"),
      defer: z.boolean().optional().describe("Defer deletion if snapshot is in use"),
      confirm: z.boolean().describe("Must be true to confirm this destructive operation"),
    },
    async ({ id, defer, confirm }) => {
      if (!confirm) {
        return {
          content: [{ type: "text", text: "Operation not confirmed. Set confirm to true to proceed." }],
        };
      }
      const options: Record<string, unknown> = {};
      if (defer !== undefined) options.defer = defer;
      const result = await client.call("pool.snapshot.delete", [id, options]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "snapshot_clone",
    "Clone a snapshot into a new dataset",
    {
      id: z.string().describe("Snapshot ID (e.g. 'tank/data@snap1')"),
      dataset_dst: z.string().describe("Destination dataset path (e.g. 'tank/data-clone')"),
    },
    async ({ id, dataset_dst }) => {
      // `id` is a SNAPSHOT id — "tank/ds@snap" — so validateDatasetName would
      // refuse every real value. Verified against live ids. Only the
      // destination is a dataset name.
      validateDatasetName(dataset_dst);
      const result = await client.call("pool.snapshot.clone", [{ snapshot: id, dataset_dst }]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "snapshot_rollback",
    "Rollback a dataset to a snapshot (destructive — requires confirm)",
    {
      id: z.string().describe("Snapshot ID (e.g. 'tank/data@snap1')"),
      recursive: z.boolean().optional().describe("Destroy later snapshots and clones"),
      recursive_clones: z.boolean().optional().describe("Destroy clones of later snapshots"),
      force: z.boolean().optional().describe("Force unmount of clones"),
      acknowledge_consumers: z
        .boolean()
        .optional()
        .describe("Affirms that the dependencies named in the in-use refusal are known and accepted"),
      confirm: z.boolean().describe("Must be true to confirm this destructive operation"),
    },
    async ({ id, recursive, recursive_clones, force, confirm, acknowledge_consumers }) => {
      if (!confirm) {
        return {
          content: [{ type: "text", text: "Operation not confirmed. Set confirm to true to proceed." }],
        };
      }

      // A rollback discards every write made since the snapshot. Nothing is
      // deleted by name, which is exactly why it is worth a live check: the
      // dataset stays, the share stays, the VM stays — and the bytes
      // underneath them all move backwards in time while they are open.
      // Derive the dataset from the snapshot id rather than asking for it
      // twice: `pool/dataset@snapshot`.
      const datasetPart = id.split("@")[0];
      if (acknowledge_consumers !== true && datasetPart.length > 0) {
        const dataset = validateDatasetName(datasetPart);
        const report = await datasetConsumers(client, dataset);
        if (isInUse(report)) {
          return {
            content: [
              {
                type: "text",
                text: consumerRefusal({
                  action: "rollback",
                  target: id,
                  what: "snapshot of dataset",
                  report,
                  ackParam: "acknowledge_consumers",
                  consequence: [
                    `Rolling back to "${id}" discards EVERY write to "${dataset}" made since that`,
                    "snapshot was taken. The dependants above are not asked and are not stopped:",
                    "a running VM or an open share sees its filesystem replaced underneath it, which",
                    "is a different and worse failure than losing access to it.",
                    ...(recursive === true || recursive_clones === true
                      ? [
                          "",
                          "⚠ This call also sets recursive/recursive_clones, which destroys snapshots",
                          "taken AFTER this one — so the state being discarded cannot be recovered by",
                          "rolling forward again.",
                        ]
                      : []),
                  ],
                }),
              },
            ],
          };
        }
      }

      const options: Record<string, unknown> = {};
      if (recursive !== undefined) options.recursive = recursive;
      if (recursive_clones !== undefined) options.recursive_clones = recursive_clones;
      if (force !== undefined) options.force = force;
      const result = await client.call("pool.snapshot.rollback", [id, options]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  // ---------------------------------------------------------------------------
  // SNAPSHOT TASKS
  // ---------------------------------------------------------------------------

  server.tool(
    "snapshot_task_list",
    "List periodic snapshot tasks",
    {},
    async () => {
      const result = await client.call("pool.snapshottask.query");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "snapshot_task_create",
    "Create a periodic snapshot task",
    {
      dataset: z.string().describe("Dataset path to snapshot"),
      recursive: z.boolean().optional().describe("Include child datasets"),
      lifetime_value: z.number().optional().describe("Snapshot retention value"),
      lifetime_unit: z.enum(["HOUR", "DAY", "WEEK", "MONTH", "YEAR"]).optional().describe("Retention unit"),
      naming_schema: z.string().optional().describe("Naming schema (e.g. 'auto-%Y-%m-%d_%H-%M')"),
      schedule: z
        .object({
          minute: z.string().optional(),
          hour: z.string().optional(),
          dom: z.string().optional(),
          month: z.string().optional(),
          dow: z.string().optional(),
        })
        .optional()
        .describe("Cron-style schedule"),
      enabled: z.boolean().optional().describe("Enable the task"),
      allow_empty: z.boolean().optional().describe("Create snapshot even if no changes"),
      exclude: z.array(z.string()).optional().describe("Datasets to exclude"),
    },
    async (params) => {
      validateDatasetName(params.dataset);
      const body: Record<string, unknown> = { dataset: params.dataset };
      const optionalFields = [
        "recursive", "lifetime_value", "lifetime_unit", "naming_schema",
        "schedule", "enabled", "allow_empty", "exclude",
      ] as const;
      for (const field of optionalFields) {
        if (params[field] !== undefined) body[field] = params[field];
      }
      const result = await client.call("pool.snapshottask.create", [body]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "snapshot_task_update",
    "Edit an existing periodic snapshot task in place. Send ONLY the fields you want to change — everything omitted is preserved. Use this instead of delete+create: recreating a task leaves the dataset tree with no snapshot task at all in between, changes its id, and silently drops any field you forget to re-type.",
    {
      confirm: z.boolean().describe("Must be true — this changes snapshot retention"),
      id: z.number().describe("Snapshot task ID (from snapshot_task_list)"),
      dataset: z.string().optional().describe("Dataset to snapshot"),
      recursive: z.boolean().optional().describe("Include child datasets"),
      exclude: z
        .array(z.string())
        .optional()
        .describe(
          "Child datasets to exclude from a recursive task. Replaces the whole list — send the full set you want, not just additions.",
        ),
      lifetime_value: z.number().optional().describe("Retention value. Lowering this deletes existing snapshots that fall outside the new window."),
      lifetime_unit: z.enum(["HOUR", "DAY", "WEEK", "MONTH", "YEAR"]).optional().describe("Retention unit"),
      naming_schema: z.string().optional().describe("Naming schema, e.g. 'auto-%Y-%m-%d_%H-%M'. Changing this orphans existing snapshots: retention matches by name, so snapshots under the old schema stop being pruned by this task."),
      schedule: z
        .object({
          minute: z.string().optional(),
          hour: z.string().optional(),
          dom: z.string().optional(),
          month: z.string().optional(),
          dow: z.string().optional(),
          begin: z.string().optional(),
          end: z.string().optional(),
        })
        .optional()
        .describe("Cron-style schedule"),
      enabled: z.boolean().optional().describe("Enable or disable the task. Disabling stops all future snapshots for this dataset tree."),
      allow_empty: z.boolean().optional().describe("Create a snapshot even when nothing changed"),
    },
    async (params) => {
      // `dataset` is optional on an update, so it is checked only when sent.
      if (params.dataset !== undefined) validateDatasetName(params.dataset);
      // Send ONLY what the caller supplied.
      //
      // `pool.snapshottask.update` is a genuine partial update — every field
      // in its schema is optional, and the 26.0 handler does
      // `new = old.updated(data)`, i.e. it merges the delta onto the stored
      // record. So an omitted field is preserved, not nulled.
      //
      // That is a property of the upstream method, not of this handler, and
      // it is exactly the property Portainer's `git/redeploy` does NOT have —
      // there, omitting `Env` wipes it. Building a full object here and
      // filling the gaps with nulls would convert a safe partial edit into
      // that same defect one system over, so we deliberately forward a sparse
      // body and gate it with a test.
      const { confirm: _c, id, ...rest } = params as Record<string, unknown> & { id: number };
      const body: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rest)) {
        if (v !== undefined) body[k] = v;
      }
      if (Object.keys(body).length === 0) {
        throw new Error(
          "snapshot_task_update requires at least one field to change. Sending an empty update would be a no-op that reads as a successful edit.",
        );
      }
      const result = await client.call("pool.snapshottask.update", [id, body]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "snapshot_task_delete",
    "Delete a periodic snapshot task",
    { id: z.number().describe("Snapshot task ID") },
    async ({ id }) => {
      const result = await client.call("pool.snapshottask.delete", [id]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "snapshot_task_run",
    "Run a periodic snapshot task immediately. Works on TrueNAS 27.0 — verified against 27.0.0-RC.1 on 2026-10-27; a success returns null, and the snapshot is named from the task's naming_schema. Broken by an upstream middleware bug on 26.0, where the error text explains the cause and the workaround.",
    { id: z.number().describe("Snapshot task ID") },
    async ({ id }) => {
      try {
        const result = await client.call("pool.snapshottask.run", [id]);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!isNotSubscriptableError(message)) throw err;
        throw new Error(await describeSnapshotTaskRunBug(client, id, message));
      }
    },
  );
}

/**
 * Recognise the upstream TrueNAS 26.0 `pool.snapshottask.run` failure.
 *
 * middlewared surfaces the Python `TypeError` as `[EINVAL] ... object is not
 * subscriptable`, which reads like a caller mistake. It is not — no argument
 * makes the call succeed on an affected release. Matching on the phrase rather
 * than the model name keeps this working if the model is renamed.
 */
function isNotSubscriptableError(message: string): boolean {
  return message.includes("not subscriptable");
}

/**
 * Turn the opaque EINVAL into an actionable diagnosis.
 *
 * The upstream defect, read from `plugins/snapshot.py` on the
 * `release/26.0.0-BETA.1` branch:
 *
 *     task = await self.get_instance(id_)
 *     if not task["enabled"]:      # a pydantic model, not a dict
 *
 * `pool.snapshottask` is declared `CRUDService[PeriodicSnapshotTaskEntry]`, so
 * `get_instance` returns a model; subscripting it raises `TypeError`. Fixed
 * upstream in commit b237df99 (NAS-140147, 27.0.0-BETA.1), which rewrote the
 * body to `task.enabled` / `task.id`.
 *
 * The manual workaround carries a trap, so it is spelled out rather than
 * merely named. zettarepl decides which snapshots a task's retention owns via
 * `PeriodicSnapshotTaskSnapshotOwner.owns_snapshot`, which requires
 * `schedule.should_run()` to accept the timestamp parsed out of the snapshot
 * NAME. A snapshot created with `snapshot_create` at an arbitrary moment is
 * therefore owned by no task and is never pruned by the lifetime — it
 * accumulates silently. The name must both match `naming_schema` and encode a
 * moment the schedule would have fired.
 *
 * The task's own configuration is fetched best-effort so the caller does not
 * have to go and look it up; failure to fetch it degrades the message, not the
 * diagnosis.
 */
async function describeSnapshotTaskRunBug(
  client: TrueNASClient,
  id: number,
  original: string,
): Promise<string> {
  const lines = [
    `snapshot_task_run is unavailable on this TrueNAS release — this is an upstream middleware bug, not a bad request.`,
    ``,
    `Server error: ${original}`,
    ``,
    `Cause: pool.snapshottask.run does \`task["enabled"]\` on a value that is now a`,
    `pydantic model rather than a dict, so it raises TypeError before doing any work.`,
    `No combination of arguments makes it succeed. Fixed upstream in TrueNAS`,
    `27.0.0-BETA.1 (middleware commit b237df99, NAS-140147), and the fix is`,
    `confirmed working — a run on 27.0.0-RC.1 (2026-10-27) produced its snapshot`,
    `and returned null. So on 26.0 the remedies are to upgrade, which is known to`,
    `resolve this, or to take the snapshot by hand.`,
    ``,
    `The task itself is unaffected — its schedule keeps running normally. Only`,
    `run-it-now is broken.`,
  ];

  let task: Record<string, unknown> | undefined;
  try {
    const rows = await client.call("pool.snapshottask.query", [[["id", "=", id]]]);
    if (Array.isArray(rows) && rows.length > 0 && typeof rows[0] === "object") {
      task = rows[0] as Record<string, unknown>;
    }
  } catch {
    // Best-effort enrichment only.
  }

  lines.push(``, `Manual workaround — use snapshot_create, but read this first:`);
  if (task) {
    lines.push(
      `  dataset:       ${JSON.stringify(task.dataset)}`,
      `  recursive:     ${JSON.stringify(task.recursive)}`,
      `  naming_schema: ${JSON.stringify(task.naming_schema)}`,
      `  schedule:      ${JSON.stringify(task.schedule)}`,
    );
  } else {
    lines.push(`  (call snapshot_task_list for this task's dataset, naming_schema and schedule)`);
  }
  lines.push(
    ``,
    `⚠ Retention is name-derived, not creator-derived. This task's lifetime only`,
    `prunes a snapshot whose name matches naming_schema AND whose encoded timestamp`,
    `falls on a slot the schedule would have fired. A snapshot named for "now" is`,
    `owned by no task and will never be pruned — it accumulates until someone`,
    `notices the pool. Expand naming_schema at a scheduled time, or delete the`,
    `snapshot yourself when you are done with it.`,
  );

  return lines.join("\n");
}

/**
 * Trim a dataset record before it crosses the context window.
 *
 * `dataset_get` on a parent with many children was measured at 571,342
 * characters (2026-09-24) — roughly 4,000x what a caller wanting `used` and
 * `available` needs. The `children` array is what dominates, so it is the knob
 * that matters; `fields` narrows the rest.
 */
function shapeDataset(
  record: Record<string, unknown>,
  fields: string[] | undefined,
  includeChildren: "full" | "names" | "none",
): Record<string, unknown> {
  let shaped: Record<string, unknown> = record;

  if (includeChildren !== "full" && Array.isArray(record.children)) {
    shaped = { ...record };
    if (includeChildren === "none") {
      delete shaped.children;
      shaped.children_count = (record.children as unknown[]).length;
    } else {
      shaped.children = (record.children as Array<Record<string, unknown>>).map((c) => c.id ?? c.name);
    }
  }

  if (fields && fields.length > 0) {
    const picked: Record<string, unknown> = {};
    for (const key of fields) {
      if (key in shaped) picked[key] = shaped[key];
    }
    return picked;
  }
  return shaped;
}
