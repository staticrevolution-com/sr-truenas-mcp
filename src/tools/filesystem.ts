import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { TrueNASClient } from "../client.js";
import { validateTrueNASPath, parseFileMode } from "../validation.js";

/**
 * Where a JSON parse failed, WITHOUT any of what failed to parse.
 *
 * ⚠ `JSON.parse`'s own message quotes the input. Current V8 emits
 * `Unexpected token 'S', "…30 characters of the document…" is not valid JSON`
 * for a document that is not JSON at all, and the shorter forms still name the
 * offending character. A config file is exactly the kind of file that holds a
 * password, so passing that message through would put file content — possibly a
 * credential — into a refusal, a log and a transcript.
 *
 * So nothing from the message is reused. The offset is extracted if V8 reported
 * one — as a count of UTF-16 code units, which is what V8 counts — and the line
 * and column are counted here; when it reported none,
 * the refusal says only that the document does not parse. A position is enough
 * to find the mistake in a file the caller already has.
 */
function jsonErrorLocation(err: unknown, text: string): string {
  const message = err instanceof Error ? err.message : "";
  const at = /at position (\d+)/.exec(message);
  if (!at) return "the content is not valid JSON";

  const offset = Math.min(Number(at[1]), text.length);
  const before = text.slice(0, offset);
  const line = before.split("\n").length;
  const column = offset - (before.lastIndexOf("\n") + 1) + 1;
  // ⚠ "character", not "byte": the position V8 reports counts UTF-16 code
  // units, so it diverges from the byte offset in any file with accents or
  // emoji. Measured: a document of five accented characters reports position 12
  // where its UTF-8 length is 18.
  return `the content is not valid JSON (line ${line}, column ${column}, character offset ${offset})`;
}
import {
  parseEpochSeconds,
  shapeReportingResult,
  missingGraphs,
  missingGraphsError,
  needsIdentifierResolution,
  resolveRequestedGraphs,
  ambiguousIdentifierError,
  type GraphCatalogEntry,
  type ReportingGraph,
  type RequestedGraph,
} from "../reporting.js";
import { ASYNC_JOB_HINT, awaitJobResult, describeAsyncJob } from "../job-utils.js";
import { DEFAULT_DOWNLOAD_BYTES, MAX_TRANSFER_BYTES } from "../file-transfer.js";
import { LISTDIR_MAX_LIMIT, SPARSE_FILE_NOTE, measureDiskUsage } from "../disk-usage.js";

/**
 * `reporting.get_data` requires integer epoch seconds. The tool schema used to
 * declare `start`/`end` as plain strings and forward them verbatim, so neither a
 * string (rejected by middlewared) nor a number (rejected by the schema) worked.
 * Accept both plus ISO 8601, and coerce — see docs/FIELD-REPORT-2026-08-21.
 */
const epochParam = z.union([z.string(), z.number()]).transform((value, ctx) => {
  const seconds = parseEpochSeconds(value);
  if (seconds === null) {
    ctx.addIssue({
      code: "custom",
      message: `Expected epoch seconds or an ISO 8601 timestamp, got ${JSON.stringify(value)}`,
    });
    return z.NEVER;
  }
  return seconds;
});

export function register(server: McpServer, client: TrueNASClient): void {
  // ---------------------------------------------------------------------------
  // Filesystem
  // ---------------------------------------------------------------------------

  server.tool(
    "filesystem_stat",
    `Get file or directory info including permissions, size, owner, and timestamps. Provide the full path on the TrueNAS system. NOTE: on a DIRECTORY this reports the directory entry itself, not its contents — use filesystem_disk_usage to measure a tree. ${SPARSE_FILE_NOTE}`,
    {
      path: z.string().describe("Full filesystem path, e.g. '/mnt/tank/data'"),
    },
    async ({ path }) => {
      const validPath = validateTrueNASPath(path);
      const result = await client.call("filesystem.stat", [validPath]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "filesystem_listdir",
    `List contents of a directory. Returns an envelope: { path, entries, count, truncated, next_offset }. ALWAYS check 'truncated' — a truncated listing is a partial answer, and absence from it does not mean a file is missing. Supply query_filters to filter server-side. ${SPARSE_FILE_NOTE}`,
    {
      path: z.string().describe("Full directory path to list"),
      query_filters: z
        .array(z.unknown())
        .optional()
        .describe(
          "Server-side filters, e.g. [[\"name\",\"~\",\"runner-data\"]] or [[\"type\",\"=\",\"DIRECTORY\"]]. " +
            "Applied by middlewared before limit, so filtering is not defeated by truncation.",
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(LISTDIR_MAX_LIMIT)
        .optional()
        .default(100)
        .describe(
          `Maximum entries to return (default: 100, server maximum: ${LISTDIR_MAX_LIMIT}). If more exist, the response says so.`,
        ),
      offset: z.number().int().min(0).optional().default(0).describe("Entries to skip (default: 0)"),
    },
    async ({ path, query_filters, limit, offset }) => {
      const validPath = validateTrueNASPath(path);

      // Ask for one more than the caller wants. If it comes back, more exist —
      // which is how truncation becomes a fact in the response instead of an
      // invisible property of it.
      //
      // This action used to apply a silent `limit: 100` and hardcode the
      // filter slot to `[]`. Measured 2026-09-26 on a 231-entry directory: it
      // returned exactly 100 entries, in readdir order rather than sorted, with
      // no indication anything was withheld — and any filter the caller passed
      // was dropped by the registry's `.strip()` before it reached here.
      //
      // That is the `snapshot_list` defect again in a different organ: correct
      // iff what you wanted happened to fall inside the first 100 entries. It
      // is worse here, because the natural next step after a listing is to
      // conclude something is NOT THERE. A short answer reads as an answer.
      // The over-fetch must never exceed the server's own cap. An earlier
      // revision used `Math.min(limit + 1, LISTDIR_MAX_LIMIT + 1)`, which asks
      // for 10001 at `limit: 10000` — and middlewared rejects that outright
      // with `[EINVAL] Options limit must be between 1 and 10000`. The action
      // therefore failed at exactly the value its own truncation warning tells
      // callers to use. Caught in review; the test mock had not modelled the
      // server cap, so nothing failed.
      const overfetch = Math.min(limit + 1, LISTDIR_MAX_LIMIT);
      const rows = (await client.call("filesystem.listdir", [
        validPath,
        query_filters ?? [],
        { limit: overfetch, offset },
      ])) as unknown[];

      const count = Array.isArray(rows) ? rows.length : 0;

      // Two distinct reasons the listing may be partial:
      //   - we got more than the caller asked for  -> there are definitely more
      //   - we got exactly the SERVER cap          -> we cannot prove otherwise
      // The second is conservative by design: at `limit: 10000` the over-fetch
      // has nowhere to go, so completeness is unprovable and we decline to
      // claim it rather than reporting a possibly-partial listing as whole.
      const atServerCap = count === LISTDIR_MAX_LIMIT;
      const truncated = count > limit || atServerCap;
      const entries = Array.isArray(rows) ? rows.slice(0, limit) : [];

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            path: validPath,
            count: entries.length,
            truncated,
            next_offset: truncated ? offset + entries.length : null,
            ...(truncated
              ? {
                  warning:
                    (atServerCap && count <= limit
                      ? `AT THE SERVER CAP (${LISTDIR_MAX_LIMIT}) — completeness cannot be proven. `
                      : `TRUNCATED — more than ${limit} entries match. `) +
                    `This listing may be PARTIAL: ` +
                    `absence of a name from it does NOT mean the name is absent from the directory. ` +
                    `Re-request with offset ${offset + limit}, raise limit (max ${LISTDIR_MAX_LIMIT}), ` +
                    `or narrow with query_filters.`,
                }
              : {}),
            entries,
          }, null, 2),
        }],
      };
    }
  );

  server.tool(
    "filesystem_mkdir",
    "Create a new directory at the specified path. Optionally set the UNIX mode (permissions).",
    {
      path: z.string().describe("Full path of the directory to create"),
      mode: z.string().optional().default("755").describe("UNIX permission mode, e.g. '755' (default: '755')"),
    },
    async ({ path, mode }) => {
      const validPath = validateTrueNASPath(path);
      // Validated even though it is forwarded as a string: an unchecked mode
      // reached the middleware verbatim, and this action has a DEFAULT, so a
      // caller who passes a malformed one gets neither their mode nor the
      // default.
      if (mode !== undefined) parseFileMode(mode);
      const result = await client.call("filesystem.mkdir", [{ path: validPath, options: { mode } }]);
      // mkdir can report success while the parent dataset is unmounted,
      // leaving nothing on disk (observed live on 26.0.0-BETA.1) — stat back.
      try {
        await client.call("filesystem.stat", [validPath]);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `filesystem.mkdir reported success but post-write verification failed — '${validPath}' does not exist (is the parent dataset mounted?): ${detail}`
        );
      }
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "filesystem_disk_usage",
    "Measure where space is going under a directory. Sums allocation_size (bytes on disk) per child subtree within an entry budget and a time limit. A subtree too large to finish is reported with recursive_allocation: null plus its entry count — it localises usage rather than returning a wrong total or hanging. For an authoritative dataset total use dataset_zfs_query instead.",
    {
      path: z.string().describe("Full directory path to measure, e.g. '/mnt/tank/apps'"),
      depth: z
        .number()
        .int()
        .min(1)
        .max(64)
        .optional()
        .default(64)
        .describe(
          "Maximum recursion depth below each child (default: 64, i.e. effectively unlimited — the entry/time budget is the intended limiter). Lower it only to deliberately cap work.",
        ),
      max_entries: z
        .number()
        .int()
        .min(100)
        .max(500_000)
        .optional()
        .default(50_000)
        .describe("Stop after scanning this many directory entries (default: 50000)"),
      timeout_ms: z
        .number()
        .int()
        .min(1_000)
        .max(600_000)
        .optional()
        .default(30_000)
        .describe("Stop after this long (default: 30000ms)"),
    },
    async ({ path, depth, max_entries, timeout_ms }) => {
      const validPath = validateTrueNASPath(path);
      const result = await measureDiskUsage(client, validPath, {
        depth,
        maxEntries: max_entries,
        timeoutMs: timeout_ms,
      });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "filesystem_get",
    "Read the CONTENT of a file. Returns UTF-8 text when the file is text, base64 otherwise. Use filesystem_stat first to check the size — large files are refused, not truncated silently.",
    {
      path: z.string().describe("Full path of the file to read, e.g. '/mnt/tank/data/notes.txt'"),
      max_bytes: z
        .number()
        .int()
        .positive()
        .max(MAX_TRANSFER_BYTES)
        .optional()
        .describe(
          `Refuse to read more than this many bytes (default ${DEFAULT_DOWNLOAD_BYTES}, hard ceiling ${MAX_TRANSFER_BYTES})`,
        ),
      encoding: z
        .enum(["auto", "utf8", "base64"])
        .optional()
        .default("auto")
        .describe("'auto' returns text when the bytes decode cleanly as UTF-8, else base64"),
    },
    async ({ path, max_bytes, encoding }) => {
      const validPath = validateTrueNASPath(path);
      const limit = max_bytes ?? DEFAULT_DOWNLOAD_BYTES;
      const bytes = await client.getFileContent(validPath, limit);

      // `auto` decides by round-tripping rather than by sniffing: if the bytes
      // survive a UTF-8 decode/encode unchanged they are text, and if they do
      // not, Buffer's lossy decode would have silently replaced them with
      // U+FFFD and handed back a corrupted "success".
      let asText: string | undefined;
      if (encoding !== "base64") {
        const decoded = bytes.toString("utf8");
        if (encoding === "utf8" || Buffer.from(decoded, "utf8").equals(bytes)) {
          asText = decoded;
        }
      }

      const result =
        asText !== undefined
          ? { path: validPath, size: bytes.length, encoding: "utf8", content: asText }
          : {
              path: validPath,
              size: bytes.length,
              encoding: "base64",
              content: bytes.toString("base64"),
            };
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "filesystem_put",
    "Write CONTENT to a file, creating it or overwriting it. Provide exactly one of 'content' (UTF-8 text) or 'content_base64' (binary). Overwrites by default — set append to add to the end instead.",
    {
      path: z.string().describe("Full path of the file to write"),
      content: z.string().optional().describe("UTF-8 text to write"),
      content_base64: z.string().optional().describe("Base64-encoded bytes to write (for binary files)"),
      append: z
        .boolean()
        .optional()
        .default(false)
        .describe("Append to the file instead of replacing its contents (default: false)"),
      mode: z
        .string()
        .optional()
        .describe("UNIX permission mode for the file, e.g. '644'. Omit to use the system default."),
      force: z
        .boolean()
        .optional()
        .describe(
          "Skip the check that a '.json' path receives parseable JSON. Only needed to write a deliberately partial or non-JSON file to a .json path.",
        ),
    },
    async ({ path, content, content_base64, append, mode, force }) => {
      const validPath = validateTrueNASPath(path);

      // Requiring exactly one avoids the ambiguity of a caller that sets both
      // and gets whichever the implementation happened to prefer.
      if ((content === undefined) === (content_base64 === undefined)) {
        throw new Error("Provide exactly one of 'content' or 'content_base64'.");
      }

      let bytes: Buffer;
      if (content !== undefined) {
        bytes = Buffer.from(content, "utf8");
      } else {
        bytes = Buffer.from(content_base64 as string, "base64");
        // Buffer.from(..., "base64") ignores invalid characters rather than
        // throwing, so a mangled payload would be written as a short file.
        // Re-encoding and comparing lengths catches that before the write.
        if (bytes.toString("base64").replace(/=+$/, "") !==
            (content_base64 as string).replace(/[\r\n\s]/g, "").replace(/=+$/, "")) {
          throw new Error("'content_base64' is not valid base64 — refusing to write a truncated file.");
        }
      }

      // A '.json' path gets its content parsed before the write.
      //
      // There is NO WAY TO DELETE A FILE through this server — the middleware
      // has no unlink-equivalent at all — so the unit of cleanup for a botched
      // write is the whole dataset. A config file written as unparseable JSON
      // is therefore not a mistake a caller can take back, and the service
      // reading it fails at its next start rather than at write time.
      //
      // ⚠ CHECKED ON THE DECODED BYTES, not only on `content`. A caller writing
      // JSON as base64 is exactly the caller whose payload cannot be eyeballed,
      // so skipping that path would leave the check off where it is needed
      // most.
      //
      // Skipped on `append`, where the fragment is not expected to parse on its
      // own, and on `force`, for a deliberately partial file.
      if (/\.json$/i.test(validPath) && !append && !force) {
        const text = bytes.toString("utf8");
        try {
          JSON.parse(text);
        } catch (err) {
          throw new Error(
            `Refusing to write unparseable JSON to ${validPath}: ${jsonErrorLocation(err, text)}. ` +
              `There is no way to delete a file through this server, so a broken config file cannot be taken back — ` +
              `the unit of cleanup is the whole dataset. Fix the content, or pass force: true to write it anyway.`,
          );
        }
      }

      if (bytes.length > MAX_TRANSFER_BYTES) {
        throw new Error(
          `Refusing to write ${bytes.length} bytes: the limit is ${MAX_TRANSFER_BYTES} (16 MiB).`
        );
      }

      const modeValue = mode === undefined ? null : parseFileMode(mode);

      const job = await client.putFileContent(validPath, bytes, { append, mode: modeValue });

      // Stat back so an enqueued-but-ineffective write is not reported as a
      // write, and so the caller gets the resulting size/mode/mount_id.
      //
      // Scope of this check, measured on 26.0.0-BETA.1: `filesystem.put`
      // calls `os.makedirs()` for a missing parent, so a missing DIRECTORY is
      // created rather than refused — this does not catch that, because there
      // is nothing to catch. It also does NOT catch a write beneath an
      // UNMOUNTED dataset: the bytes land on the underlying filesystem at the
      // same path, so `stat` succeeds and the file disappears when the dataset
      // mounts. Detecting that needs the written file's `mount_id` compared
      // against the dataset's own — not done here.
      let verified: unknown;
      try {
        verified = await client.call("filesystem.stat", [validPath]);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `filesystem.put reported success but post-write verification failed — '${validPath}' does not exist (is the parent dataset mounted?): ${detail}`
        );
      }

      const result = {
        path: validPath,
        bytes_written: bytes.length,
        append,
        job_state: job.state,
        stat: verified,
      };
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "filesystem_set_permissions",
    "Set UNIX permissions on a file or directory. Can optionally apply recursively and strip existing ACLs.",
    {
      path: z.string().describe("Full filesystem path"),
      mode: z.string().optional().describe("UNIX permission mode, e.g. '755'"),
      uid: z.number().optional().describe("Owner user ID"),
      gid: z.number().optional().describe("Owner group ID"),
      recursive: z.boolean().optional().default(false).describe("Apply recursively to contents"),
      traverse: z.boolean().optional().default(false).describe("Traverse filesystem boundaries"),
      stripacl: z.boolean().optional().default(false).describe("Strip existing ACLs when setting permissions"),
    },
    async ({ path, mode, uid, gid, recursive, traverse, stripacl }) => {
      const validPath = validateTrueNASPath(path);
      const body: Record<string, unknown> = { path: validPath };
      // Same check as the other two: this one SETS permissions, so a silently
      // altered mode is the whole of what the action does.
      if (mode !== undefined) parseFileMode(mode);
      if (mode !== undefined) body.mode = mode;
      if (uid !== undefined) body.uid = uid;
      if (gid !== undefined) body.gid = gid;
      body.options = { recursive, traverse, stripacl };
      const result = await awaitJobResult(client, await client.call("filesystem.setperm", [body]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "filesystem_get_acl",
    "Get the Access Control List (ACL) for a file or directory path. Optionally return a simplified representation.",
    {
      path: z.string().describe("Full filesystem path"),
      simplified: z.boolean().optional().default(false).describe("Return simplified ACL representation"),
    },
    async ({ path, simplified }) => {
      const validPath = validateTrueNASPath(path);
      const result = await client.call("filesystem.getacl", [validPath, simplified]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "filesystem_set_acl",
    "Set the Access Control List (ACL) for a file or directory. This is a powerful operation — the 'confirm' parameter must be true to proceed.",
    {
      confirm: z.boolean().describe("Must be true to confirm ACL change"),
      path: z.string().describe("Full filesystem path"),
      dacl: z.array(z.record(z.string(), z.unknown())).describe("Array of ACL entry objects"),
      nfs41_flags: z.record(z.string(), z.unknown()).optional().describe("NFS 4.1 ACL flags"),
      acltype: z.string().optional().describe("ACL type: NFS4 or POSIX1E"),
      uid: z.number().optional().describe("Owner user ID"),
      gid: z.number().optional().describe("Owner group ID"),
      options: z.record(z.string(), z.unknown()).optional().describe("Additional options (e.g. recursive, traverse, stripacl)"),
    },
    async ({ confirm, path, dacl, nfs41_flags, acltype, uid, gid, options }) => {
      if (!confirm) {
        return {
          content: [{ type: "text", text: "ACL change aborted: 'confirm' must be set to true." }],
        };
      }
      const validPath = validateTrueNASPath(path);
      const body: Record<string, unknown> = { path: validPath, dacl };
      if (nfs41_flags !== undefined) body.nfs41_flags = nfs41_flags;
      if (acltype !== undefined) body.acltype = acltype;
      if (uid !== undefined) body.uid = uid;
      if (gid !== undefined) body.gid = gid;
      if (options !== undefined) body.options = options;
      const result = await awaitJobResult(client, await client.call("filesystem.setacl", [body]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "filesystem_chown",
    "Change ownership of a file or directory. Can optionally apply recursively.",
    {
      path: z.string().describe("Full filesystem path"),
      uid: z.number().optional().describe("New owner user ID"),
      gid: z.number().optional().describe("New owner group ID"),
      recursive: z.boolean().optional().default(false).describe("Apply recursively to contents"),
      traverse: z.boolean().optional().default(false).describe("Traverse filesystem boundaries"),
    },
    async ({ path, uid, gid, recursive, traverse }) => {
      const validPath = validateTrueNASPath(path);
      const body: Record<string, unknown> = { path: validPath };
      if (uid !== undefined) body.uid = uid;
      if (gid !== undefined) body.gid = gid;
      body.options = { recursive, traverse };
      const result = await awaitJobResult(client, await client.call("filesystem.chown", [body]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  // ---------------------------------------------------------------------------
  // Reporting / Monitoring
  // ---------------------------------------------------------------------------

  server.tool(
    "reporting_config",
    "Get the current reporting/metrics configuration.",
    {},
    async () => {
      const result = await client.call("reporting.config");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "reporting_graphs",
    "List all available reporting graphs (CPU, memory, disk, network, etc.). Use the graph names with reporting_get_data to fetch time-series data.",
    {},
    async () => {
      const result = await client.call("reporting.netdata_graphs");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "reporting_get_data",
    "Get time-series reporting data for one or more graphs (CPU, memory, disk, network, etc.). Use reporting_graphs first to discover available graph names and identifiers.",
    {
      graphs: z
        .array(
          z.object({
            name: z.string().describe("Graph name, e.g. 'cpu', 'memory', 'disk', 'interface'"),
            identifier: z
              .string()
              .optional()
              .describe(
                "Graph identifier. A bare device name ('sda') is accepted and resolved to the full composite string reporting_graphs publishes ('sda | Type: HDD | Model: <model> | Serial: <serial>'); passing the composite form directly avoids one extra ~230ms lookup. A bare name matching more than one series is refused, not guessed. Only disk, interface, disktemp and upsvoltage take an identifier; omit it for every other graph.",
              ),
          })
        )
        .describe("Array of graphs to query"),
      start: epochParam
        .optional()
        .describe("Start time — epoch seconds (number or string) or an ISO 8601 timestamp. Coerced to integer epoch seconds, which is what the API requires."),
      end: epochParam
        .optional()
        .describe("End time — epoch seconds (number or string) or an ISO 8601 timestamp. Coerced to integer epoch seconds, which is what the API requires."),
      aggregate: z
        .boolean()
        .optional()
        .default(true)
        .describe("Ask the API for the min/mean/max `aggregations` block. This does NOT reduce the size of `data` — use `detail` for that."),
      detail: z
        .enum(["summary", "downsampled", "raw"])
        .optional()
        .default("summary")
        .describe("How much of the series to return. 'summary' (default) keeps aggregations/legend/start/end and omits the raw points; 'downsampled' returns ~max_points rows preserving per-bucket minima and maxima; 'raw' returns every point (thousands per graph — can exceed a client's response budget)."),
      max_points: z
        .number()
        .int()
        .positive()
        .optional()
        .default(120)
        .describe("Target row count per graph when detail='downsampled'."),
      unit: z
        .enum(["HOUR", "DAY", "WEEK", "MONTH", "YEAR"])
        .optional()
        .describe("Relative-window unit, as an alternative to start/end. Mutually exclusive with them — the API rejects both together."),
      page: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("How many `unit` periods back from now to include. NOT an index: unit='HOUR', page=3 returns the last THREE HOURS, not the third hour back. Requires `unit`."),
    },
    async ({ graphs, start, end, aggregate, detail, max_points, unit, page }) => {
      const query: Record<string, unknown> = { aggregate };
      if (start !== undefined) query.start = start;
      if (end !== undefined) query.end = end;
      if (unit !== undefined) query.unit = unit;
      if (page !== undefined) query.page = page;
      if (unit !== undefined && (start !== undefined || end !== undefined)) {
        throw new Error(
          "reporting_get_data: 'unit' and 'start'/'end' are mutually exclusive — " +
            "use one windowing style or the other."
        );
      }
      if (page !== undefined && unit === undefined) {
        throw new Error("reporting_get_data: 'page' requires 'unit'.");
      }
      if (start !== undefined && end !== undefined && end <= start) {
        throw new Error(
          `reporting_get_data: 'end' (${end}) must be after 'start' (${start}); both are epoch seconds.`
        );
      }
      // ── Lazy identifier resolution ────────────────────────────────────
      //
      // A bare device name ("sda") is the obvious thing to pass: it is what
      // disk_query and the SMART actions accept, and what this parameter's
      // own description used to promise. The middleware wants the full
      // composite string and answers a bare one with an empty list.
      //
      // The catalog read costs ~230ms warm (measured 2026-12-12), so it is
      // taken ONLY when an identifier actually looks bare. A caller passing
      // the composite string makes no extra call — the cost falls solely on
      // requests that today get a wrong answer.
      let requested = graphs as RequestedGraph[];
      let resolutionNote: string | undefined;
      if (needsIdentifierResolution(requested)) {
        try {
          const catalog = (await client.call("reporting.netdata_graphs")) as GraphCatalogEntry[];
          const outcome = resolveRequestedGraphs(requested, catalog);
          if (outcome.kind === "ambiguous") {
            throw new Error(
              ambiguousIdentifierError(outcome.name, outcome.wanted, outcome.candidates),
            );
          }
          requested = outcome.graphs;
          if (outcome.notes.length > 0) {
            // If a substitution happened and the result is STILL empty, the
            // refusal below would otherwise name an identifier the caller
            // never typed. Say where it came from.
            resolutionNote = [
              "Note: a bare identifier was resolved against reporting_graphs before this call:",
              ...outcome.notes,
            ].join("\n");
          }
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("reporting_get_data:")) throw err;
          // The resolver failed, not the query. Carry on with what the caller
          // gave us so the ORIGINAL outcome surfaces, rather than replacing a
          // real finding with a resolver error — but say the resolution never
          // happened, so a subsequent empty result is not mistaken for a
          // resolved-and-still-missing one.
          resolutionNote =
            "⚠ Identifier resolution was attempted and failed (reporting_graphs could not be " +
            "read), so the identifier above was sent exactly as supplied. If it was a bare " +
            "device name, that alone explains the empty result.";
        }
      }

      const result = await client.call("reporting.get_data", [requested, query]);

      // A requested graph that came back with NOTHING is a defect report, not
      // a reading. The middleware answers an unmatched identifier with an
      // empty list rather than an error, so `[]` used to propagate as though
      // the device had simply been idle — and a caller correlating disk
      // throughput against a memory event read it exactly that way.
      //
      // Asserting a domain-specific impossibility is the only thing that
      // catches this: the call SUCCEEDED, so no error handling would ever
      // have fired. A disk that exists has reporting data.
      const returned = (Array.isArray(result) ? result : [result]) as ReportingGraph[];
      const absent = missingGraphs(requested, returned);
      if (absent.length > 0) {
        // Name the valid identifiers, not just the invalid one. This read is
        // on the failure path only, so a well-formed query never pays for it.
        const available = new Map<string, string[]>();
        try {
          const catalog = (await client.call("reporting.netdata_graphs")) as Array<{
            name?: string;
            identifiers?: string[] | null;
          }>;
          for (const req of absent) {
            const entry = catalog.find((g) => g.name === req.name);
            if (entry) available.set(req.name, entry.identifiers ?? []);
          }
        } catch {
          // Leave `available` empty rather than replacing a precise finding
          // with a resolver error. The refusal below is still correct and
          // still actionable; it simply cannot list the valid values.
        }
        throw new Error(missingGraphsError(absent, available, resolutionNote));
      }

      const shaped = shapeReportingResult(result, detail, max_points);
      return { content: [{ type: "text", text: JSON.stringify(shaped, null, 2) }] };
    }
  );

  // ---------------------------------------------------------------------------
  // Directory Services
  // ---------------------------------------------------------------------------

  server.tool(
    "directory_services_config",
    "Get directory services configuration (Active Directory / LDAP).",
    {},
    async () => {
      const result = await client.call("directoryservices.config");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "directory_services_update",
    "Update directory services configuration. Fields depend on whether Active Directory or LDAP is configured. Pass only the fields you want to change.",
    {
      config: z.record(z.string(), z.unknown()).describe("Directory services configuration fields to update"),
    },
    async ({ config }) => {
      const result = await awaitJobResult(client, await client.call("directoryservices.update", [config]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "directory_services_status",
    "Get current directory services status including connection state and health.",
    {},
    async () => {
      const result = await client.call("directoryservices.status");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "directory_services_leave",
    "Leave the current Active Directory or LDAP domain. This is a DESTRUCTIVE operation — 'confirm' must be true to proceed. Requires domain credentials.",
    {
      confirm: z.boolean().describe("Must be true to confirm leaving the domain"),
      username: z.string().describe("Domain username with permission to leave"),
      password: z.string().describe("Domain password"),
    },
    async ({ confirm, username, password }) => {
      if (!confirm) {
        return {
          content: [{ type: "text", text: "Leave domain aborted: 'confirm' must be set to true." }],
        };
      }
      const result = await awaitJobResult(client, await client.call("directoryservices.leave", [{ credential: { credential_type: "KERBEROS_USER", username, password } }]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "directory_services_cache_refresh",
    "Refresh the directory services cache. Forces re-read of users and groups from the directory server. " + ASYNC_JOB_HINT,
    {},
    async () => {
      const result = describeAsyncJob(await client.call("directoryservices.cache_refresh"));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "kerberos_config",
    "Get Kerberos configuration settings.",
    {},
    async () => {
      const result = await client.call("kerberos.config");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "kerberos_realm_list",
    "List all configured Kerberos realms.",
    {},
    async () => {
      const result = await client.call("kerberos.realm.query");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "kerberos_keytab_list",
    "List all configured Kerberos keytabs.",
    {},
    async () => {
      const result = await client.call("kerberos.keytab.query");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  // ---------------------------------------------------------------------------
  // Tunable (sysctl / loader / rc)
  // ---------------------------------------------------------------------------

  server.tool(
    "tunable_list",
    "List all system tunables (sysctl, loader, and rc variables).",
    {},
    async () => {
      const result = await client.call("tunable.query");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "tunable_create",
    "Create a new system tunable. Tunables allow setting sysctl, loader, or rc variables.",
    {
      type: z.enum(["SYSCTL", "LOADER", "RC"]).describe("Tunable type"),
      var: z.string().describe("Variable name, e.g. 'net.inet.tcp.recvspace'"),
      value: z.string().describe("Variable value"),
      comment: z.string().optional().default("").describe("Optional comment describing the tunable"),
      enabled: z.boolean().optional().default(true).describe("Whether the tunable is active"),
    },
    async ({ type, var: varName, value, comment, enabled }) => {
      const result = await awaitJobResult(client, await client.call("tunable.create", [{
        type,
        var: varName,
        value,
        comment,
        enabled,
      }]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "tunable_update",
    "Update an existing tunable by its ID. Use tunable_list to find the ID. All fields are optional — only provide the ones to change.",
    {
      id: z.number().describe("Tunable ID"),
      type: z.enum(["SYSCTL", "LOADER", "RC"]).optional().describe("Tunable type"),
      var: z.string().optional().describe("Variable name"),
      value: z.string().optional().describe("Variable value"),
      comment: z.string().optional().describe("Comment"),
      enabled: z.boolean().optional().describe("Whether the tunable is active"),
    },
    async ({ id, type, var: varName, value, comment, enabled }) => {
      const body: Record<string, unknown> = {};
      if (type !== undefined) body.type = type;
      if (varName !== undefined) body.var = varName;
      if (value !== undefined) body.value = value;
      if (comment !== undefined) body.comment = comment;
      if (enabled !== undefined) body.enabled = enabled;
      const result = await awaitJobResult(client, await client.call("tunable.update", [id, body]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "tunable_delete",
    "Delete a tunable by its ID. Use tunable_list to find the ID.",
    {
      id: z.number().describe("Tunable ID to delete"),
    },
    async ({ id }) => {
      const result = await awaitJobResult(client, await client.call("tunable.delete", [id]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  // ---------------------------------------------------------------------------
  // Service Configs — SSH
  // ---------------------------------------------------------------------------

  server.tool(
    "ssh_config",
    "Get the current SSH service configuration.",
    {},
    async () => {
      const result = await client.call("ssh.config");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "ssh_config_update",
    "Update SSH service configuration. All fields are optional — only provide the ones you want to change. Restart the SSH service after changes.",
    {
      tcpport: z.number().optional().describe("SSH listening port (default: 22)"),
      rootlogin: z.boolean().optional().describe("Allow root login via SSH"),
      passwordauth: z.boolean().optional().describe("Allow password authentication"),
      kerberosauth: z.boolean().optional().describe("Allow Kerberos authentication"),
      tcpfwd: z.boolean().optional().describe("Allow TCP forwarding"),
      bindiface: z.array(z.string()).optional().describe("Interfaces to bind SSH to"),
      compression: z.boolean().optional().describe("Enable compression"),
      sftp_log_level: z.string().optional().describe("SFTP log level"),
      sftp_log_facility: z.string().optional().describe("SFTP log facility"),
      weak_ciphers: z.array(z.string()).optional().describe("List of weak ciphers to allow"),
      options: z.string().optional().describe("Additional sshd_config options"),
    },
    async (params) => {
      const body: Record<string, unknown> = {};
      if (params.tcpport !== undefined) body.tcpport = params.tcpport;
      if (params.rootlogin !== undefined) body.rootlogin = params.rootlogin;
      if (params.passwordauth !== undefined) body.passwordauth = params.passwordauth;
      if (params.kerberosauth !== undefined) body.kerberosauth = params.kerberosauth;
      if (params.tcpfwd !== undefined) body.tcpfwd = params.tcpfwd;
      if (params.bindiface !== undefined) body.bindiface = params.bindiface;
      if (params.compression !== undefined) body.compression = params.compression;
      if (params.sftp_log_level !== undefined) body.sftp_log_level = params.sftp_log_level;
      if (params.sftp_log_facility !== undefined) body.sftp_log_facility = params.sftp_log_facility;
      if (params.weak_ciphers !== undefined) body.weak_ciphers = params.weak_ciphers;
      if (params.options !== undefined) body.options = params.options;
      const result = await client.call("ssh.update", [body]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  // ---------------------------------------------------------------------------
  // Service Configs — FTP
  // ---------------------------------------------------------------------------

  server.tool(
    "ftp_config",
    "Get the current FTP service configuration.",
    {},
    async () => {
      const result = await client.call("ftp.config");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "ftp_config_update",
    "Update FTP service configuration. All fields are optional — only provide the ones you want to change. Restart the FTP service after changes.",
    {
      port: z.number().optional().describe("FTP listening port"),
      clients: z.number().optional().describe("Maximum number of simultaneous clients"),
      ipconnections: z.number().optional().describe("Maximum connections per IP"),
      loginattempt: z.number().optional().describe("Maximum login attempts before disconnect"),
      timeout: z.number().optional().describe("Idle timeout in seconds"),
      rootlogin: z.boolean().optional().describe("Allow root login"),
      onlyanonymous: z.boolean().optional().describe("Allow only anonymous access"),
      anonpath: z.string().optional().describe("Path for anonymous FTP root"),
      onlylocal: z.boolean().optional().describe("Allow only local user access"),
      banner: z.string().optional().describe("FTP banner message"),
      filemask: z.string().optional().describe("File creation umask"),
      dirmask: z.string().optional().describe("Directory creation umask"),
      localuserbw: z.number().optional().describe("Local user upload bandwidth limit (KB/s, 0=unlimited)"),
      localuserdlbw: z.number().optional().describe("Local user download bandwidth limit (KB/s, 0=unlimited)"),
      anonuserbw: z.number().optional().describe("Anonymous user upload bandwidth limit (KB/s, 0=unlimited)"),
      anonuserdlbw: z.number().optional().describe("Anonymous user download bandwidth limit (KB/s, 0=unlimited)"),
      tls: z.boolean().optional().describe("Enable TLS"),
      tls_policy: z.string().optional().describe("TLS policy: on, off, data, !data, auth, ctrl, ctrl+data, ctrl+!data, auth+data, auth+!data"),
      tls_opt_allow_client_renegotiations: z.boolean().optional().describe("Allow client renegotiations"),
      tls_opt_allow_dot_login: z.boolean().optional().describe("Allow dot-login"),
      tls_opt_allow_per_user: z.boolean().optional().describe("Allow per-user TLS"),
      tls_opt_common_name_required: z.boolean().optional().describe("Require common name"),
      tls_opt_enable_diags: z.boolean().optional().describe("Enable TLS diagnostics"),
      tls_opt_export_cert_data: z.boolean().optional().describe("Export certificate data"),
      tls_opt_no_cert_request: z.boolean().optional().describe("Do not request client certificate"),
      tls_opt_no_empty_fragments: z.boolean().optional().describe("No empty fragments"),
      tls_opt_no_session_reuse_required: z.boolean().optional().describe("Do not require session reuse"),
      tls_opt_stdenvvars: z.boolean().optional().describe("Set standard environment variables"),
      tls_opt_dns_name_required: z.boolean().optional().describe("Require DNS name"),
      tls_opt_ip_address_required: z.boolean().optional().describe("Require IP address"),
      ssltls_certificate: z.number().optional().describe("SSL/TLS certificate ID"),
      options: z.string().optional().describe("Additional proftpd options"),
      resume: z.boolean().optional().describe("Allow resume of transfers"),
      defaultroot: z.boolean().optional().describe("Chroot users to home directory"),
      reversedns: z.boolean().optional().describe("Enable reverse DNS lookups"),
      masqaddress: z.string().optional().describe("Masquerade address for NAT"),
      passiveportsmin: z.number().optional().describe("Minimum passive port"),
      passiveportsmax: z.number().optional().describe("Maximum passive port"),
    },
    async (params) => {
      const body: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) body[key] = value;
      }
      const result = await client.call("ftp.update", [body]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  // ---------------------------------------------------------------------------
  // Service Configs — SNMP
  // ---------------------------------------------------------------------------

  server.tool(
    "snmp_config",
    "Get the current SNMP service configuration.",
    {},
    async () => {
      const result = await client.call("snmp.config");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "snmp_config_update",
    "Update SNMP service configuration. All fields are optional — only provide the ones you want to change.",
    {
      community: z.string().optional().describe("SNMP community string (v1/v2c)"),
      contact: z.string().optional().describe("System contact information"),
      location: z.string().optional().describe("System location"),
      traps: z.boolean().optional().describe("Enable SNMP traps"),
      v3: z.boolean().optional().describe("Enable SNMPv3"),
      v3_username: z.string().optional().describe("SNMPv3 username"),
      v3_authtype: z.string().optional().describe("SNMPv3 auth type: MD5 or SHA"),
      v3_password: z.string().optional().describe("SNMPv3 auth password"),
      v3_privproto: z.string().optional().describe("SNMPv3 privacy protocol: AES or DES"),
      v3_privpassphrase: z.string().optional().describe("SNMPv3 privacy passphrase"),
      loglevel: z.number().optional().describe("Log level (0-7)"),
      options: z.string().optional().describe("Additional SNMP options"),
    },
    async (params) => {
      const body: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) body[key] = value;
      }
      const result = await client.call("snmp.update", [body]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  // ---------------------------------------------------------------------------
  // Service Configs — UPS
  // ---------------------------------------------------------------------------

  server.tool(
    "ups_config",
    "Get the current UPS service configuration.",
    {},
    async () => {
      const result = await client.call("ups.config");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "ups_config_update",
    "Update UPS service configuration. All fields are optional — only provide the ones you want to change.",
    {
      mode: z.enum(["MASTER", "SLAVE"]).optional().describe("UPS mode: MASTER or SLAVE"),
      identifier: z.string().optional().describe("UPS identifier name"),
      remotehost: z.string().optional().describe("Remote UPS host (for SLAVE mode)"),
      remoteport: z.number().optional().describe("Remote UPS port (for SLAVE mode)"),
      driver: z.string().optional().describe("UPS driver name"),
      port: z.string().optional().describe("UPS device port/path"),
      monuser: z.string().optional().describe("Monitor username"),
      monpwd: z.string().optional().describe("Monitor password"),
      extrausers: z.string().optional().describe("Extra users configuration"),
      rmonitor: z.boolean().optional().describe("Enable remote monitoring"),
      shutdown: z.enum(["LOWBATT", "BATT"]).optional().describe("Shutdown mode: LOWBATT or BATT"),
      shutdowntimer: z.number().optional().describe("Shutdown timer in seconds"),
      shutdowncmd: z.string().optional().describe("Custom shutdown command"),
      powerdown: z.boolean().optional().describe("Power down UPS after shutdown"),
      nocommwarntime: z.number().optional().describe("No-communication warning time in seconds"),
      hostsync: z.number().optional().describe("Host synchronization timeout in seconds"),
      description: z.string().optional().describe("UPS description"),
      options: z.string().optional().describe("Additional UPS options"),
      complete_identifier: z.string().optional().describe("Complete UPS identifier string"),
    },
    async (params) => {
      const body: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) body[key] = value;
      }
      const result = await client.call("ups.update", [body]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  // ---------------------------------------------------------------------------
  // Privilege & Audit
  // ---------------------------------------------------------------------------

  server.tool(
    "privilege_list",
    "List all privileges/roles configured on the system.",
    {},
    async () => {
      const result = await client.call("privilege.query");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "privilege_create",
    "Create a new privilege/role with specific permissions and group bindings.",
    {
      name: z.string().describe("Privilege name"),
      local_groups: z.array(z.number()).optional().default([]).describe("Array of local group IDs"),
      ds_groups: z.array(z.number()).optional().default([]).describe("Array of directory service group IDs"),
      allowlist: z
        .array(
          z.object({
            method: z.string().describe("HTTP method: GET, POST, PUT, DELETE, or *"),
            resource: z.string().describe("API resource path or * for all"),
          })
        )
        .optional()
        .default([])
        .describe("API allowlist entries"),
      web_shell: z.boolean().optional().default(false).describe("Allow web shell access"),
      roles: z.array(z.string()).optional().default([]).describe("Array of role names to assign"),
    },
    async ({ name, local_groups, ds_groups, allowlist, web_shell, roles }) => {
      const result = await client.call("privilege.create", [{
        name,
        local_groups,
        ds_groups,
        allowlist,
        web_shell,
        roles,
      }]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "privilege_update",
    "Update an existing privilege/role by its ID. Use privilege_list to find the ID. All fields are optional.",
    {
      id: z.number().describe("Privilege ID"),
      name: z.string().optional().describe("Privilege name"),
      local_groups: z.array(z.number()).optional().describe("Array of local group IDs"),
      ds_groups: z.array(z.number()).optional().describe("Array of directory service group IDs"),
      allowlist: z
        .array(
          z.object({
            method: z.string().describe("HTTP method"),
            resource: z.string().describe("API resource path"),
          })
        )
        .optional()
        .describe("API allowlist entries"),
      web_shell: z.boolean().optional().describe("Allow web shell access"),
      roles: z.array(z.string()).optional().describe("Array of role names"),
    },
    async ({ id, ...rest }) => {
      const body: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(rest)) {
        if (value !== undefined) body[key] = value;
      }
      const result = await client.call("privilege.update", [id, body]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "privilege_delete",
    "Delete a privilege/role by its ID. Use privilege_list to find the ID.",
    {
      id: z.number().describe("Privilege ID to delete"),
    },
    async ({ id }) => {
      const result = await client.call("privilege.delete", [id]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "audit_query",
    "Query the TrueNAS audit log. Supports filtering by services and applying query filters and options.",
    {
      services: z.array(z.string()).optional().describe("Services to query, e.g. ['SMB', 'MIDDLEWARE']"),
      query_filters: z.array(z.array(z.unknown())).optional().default([]).describe("Query filter conditions as arrays, e.g. [['service', '=', 'SMB']]"),
      query_options: z.record(z.string(), z.unknown()).optional().default({}).describe("Query options like { limit: 50, offset: 0, order_by: ['-id'] }"),
    },
    async ({ services, query_filters, query_options }) => {
      const body: Record<string, unknown> = {};
      if (services !== undefined) body.services = services;
      body["query-filters"] = query_filters;
      body["query-options"] = query_options;
      const result = await client.call("audit.query", [body]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "audit_config",
    "Get the current audit configuration including retention and quota settings.",
    {},
    async () => {
      const result = await client.call("audit.config");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "audit_config_update",
    "Update audit configuration. All fields are optional — only provide the ones you want to change.",
    {
      retention: z.number().optional().describe("Retention period in days"),
      reservation: z.number().optional().describe("Space reservation in GiB"),
      quota: z.number().optional().describe("Maximum quota in GiB"),
      quota_fill_warning: z.number().optional().describe("Percentage at which to warn about quota usage"),
      quota_fill_critical: z.number().optional().describe("Percentage at which quota usage is critical"),
    },
    async (params) => {
      const body: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) body[key] = value;
      }
      const result = await client.call("audit.update", [body]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

}
