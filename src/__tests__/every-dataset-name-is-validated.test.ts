import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Every parameter that holds a ZFS dataset name is checked by
 * `validateDatasetName`, and this finds the ones that are not.
 *
 * Why this exists: on 2026-12-31 seven handlers ran the validator and
 * fourteen more took a dataset name without it. Nothing reported that,
 * because the only thing counting the validator was a documentation gate
 * counting CALL SITES — it asserts the documented number matches the source,
 * so it is satisfied by any number at all as long as the docs agree. A count
 * cannot see an absence it was never told to expect.
 *
 * This reads the other direction: from the registered PARAMETERS to the
 * check, so a handler added later with a `dataset` parameter and no
 * validation fails here without anyone remembering to raise a count.
 */
describe("every parameter naming a dataset is validated", () => {
  const TOOLS_DIR = join(__dirname, "..", "tools");

  /** Parameter names that always hold a dataset name. */
  const BY_NAME = new Set([
    "dataset",
    "dataset_dst",
    "dataset_src",
    "target_dataset",
    "source_datasets",
    // dataset_zfs_query takes an array of them.
    "paths",
  ]);

  /**
   * A parameter whose description says it holds a dataset, for the handlers
   * that call it `id` or `name`. Deliberately matched on the description
   * rather than a list of actions: a new handler gets covered by describing
   * its own parameter honestly, which it has to do anyway.
   */
  const BY_DESCRIPTION = /describe\(\s*"[^"]*\bdatasets?\b[^"]*"/i;

  /**
   * Parameters that look like a dataset name and are NOT one. Each carries
   * the reason, because a bare exception list is how a gate gets widened
   * until it stops gating.
   */
  const NOT_A_DATASET_NAME: Record<string, string> = {
    // Measured against live snapshot ids on 2026-12-31: every one contains
    // '@', which this charset refuses. Validating it would refuse every real
    // call. The destination parameter IS a dataset name and is validated.
    "snapshot_clone.id": "a snapshot id, which carries '@'",
    // The component after the '@', not a dataset name: it must not contain
    // '/', which this validator permits, so the validator is both too narrow
    // and too wide for it.
    "snapshot_create.name": "the snapshot component, not a dataset",
    // The middleware takes a filesystem path here and the handler runs
    // validateTrueNASPath on it.
    "cloud_backup_create.path": "a filesystem path, checked by the path validator",
    "cloud_backup_update.path": "a filesystem path, checked by the path validator",
    // PATTERNS, not names. The middleware documents both as "Array of dataset
    // patterns to exclude" (api/replication.py and api/pool_snapshottask.py),
    // so a value here may hold glob characters that a dataset name may not,
    // and validating one as a name would refuse a valid task.
    "replication_create.exclude": "dataset patterns, which a name may not contain",
    "snapshot_task_create.exclude": "dataset patterns, which a name may not contain",
    "snapshot_task_update.exclude": "dataset patterns, which a name may not contain",
  };

  /**
   * Dataset names nested inside an object parameter, which the parameter scan
   * does not reach: it reads the top level of each schema, and widening it to
   * any depth would match every `name` in the registry.
   *
   * Listed explicitly, with the call that has to validate each one. The point
   * is that a nested name is still a dataset name — `unlock_options.datasets`
   * entries are documented as "The dataset name to unlock" — and a scan of
   * top-level parameters alone would report this file as complete.
   */
  const NESTED_DATASET_NAMES: Record<string, string> = {
    dataset_unlock: "unlock_options.datasets[].name",
  };

  /** One entry per registered action: its name, its schema text, its body. */
  function registrations(): Array<{
    action: string;
    file: string;
    schema: string;
    body: string;
  }> {
    const out: Array<{ action: string; file: string; schema: string; body: string }> = [];
    for (const file of readdirSync(TOOLS_DIR).filter((f) => f.endsWith(".ts"))) {
      const src = readFileSync(join(TOOLS_DIR, file), "utf8");
      // The newline is optional: a single-line `server.tool("pool_list", ...)`
    // would otherwise be swallowed into the previous registration's body,
    // taking its parameters with it.
    const calls = [...src.matchAll(/server\.tool\(\s*"([a-z0-9_]+)"/g)];
      for (let i = 0; i < calls.length; i++) {
        const start = calls[i].index! + calls[i][0].length;
        const end = i + 1 < calls.length ? calls[i + 1].index! : src.length;
        const block = src.slice(start, end);
        // The schema is everything up to the handler; the body is the rest.
        const handler = block.search(/\n\s*async \(/);
        out.push({
          action: calls[i][1],
          file,
          schema: handler === -1 ? block : block.slice(0, handler),
          body: handler === -1 ? "" : block.slice(handler),
        });
      }
    }
    return out;
  }

  /** Parameters of one registration that hold a dataset name. */
  function datasetParams(r: { action: string; schema: string }): string[] {
    const found: string[] = [];
    // Three formatting variants had to be accommodated, and each one was
    // found by measuring which handlers went undetected, never by reading:
    //   1. `  dataset: z.string().describe(...)` — the common form.
    //   2. `  { id: z.string().describe(...) },` — the whole schema inline,
    //      which an anchor at the start of the line missed (3 handlers).
    //   3. `  paths: z\n    .array(...)` — wrapped before the dot, which a
    //      `z\.` pattern missed (1 handler).
    // So this matches `z` as a word and then reads the FOLLOWING text rather
    // than the rest of that line, which makes the description test
    // independent of where the formatter happened to break the line.
    // Each variant failed the same quiet way: a smaller population and no
    // other symptom, which is how a handler becomes permanently exempt.
    const PARAM = /^[ \t]{2,8}(?:\{\s*)?([a-z_][a-z0-9_]*):\s*z\b/gim;
    const hits = [...r.schema.matchAll(PARAM)];
    for (let i = 0; i < hits.length; i++) {
      const m = hits[i];
      const param = m[1];
      // Bounded at the NEXT parameter, not by a character count. Reading a
      // fixed window ahead reaches into the following parameter's
      // description and attributes it to this one — the same per-line versus
      // per-document attribution error that made an earlier gate in this
      // repo pass while its subject was broken. `recursive` sits beside
      // `dataset` in four schemas and would be claimed by every such window.
      const rest = r.schema.slice(
        m.index!,
        i + 1 < hits.length ? hits[i + 1].index! : m.index! + 400,
      );
      const key = `${r.action}.${param}`;
      if (key in NOT_A_DATASET_NAME) continue;
      if (BY_NAME.has(param) || BY_DESCRIPTION.test(rest)) found.push(param);
    }
    return found;
  }

  it("finds the parameters to check at all", () => {
    const all = registrations();
    expect(all.length).toBeGreaterThan(250);
    const withDataset = all.filter((r) => datasetParams(r).length > 0);
    // A floor, because every assertion below is satisfied by an empty set.
    // 20 was the count the day this was written; it is a floor, not a pin.
    expect(withDataset.length).toBeGreaterThanOrEqual(19);
  });

  it("validates every parameter that names a dataset", () => {
    const missing = registrations()
      .filter((r) => datasetParams(r).length > 0)
      .filter((r) => !r.body.includes("validateDatasetName"))
      .map((r) => `${r.action} (${r.file}): ${datasetParams(r).join(", ")}`);
    expect(missing).toEqual([]);
  });

  /**
   * The test above is satisfied by a handler that takes two dataset names and
   * validates one of them, because it only asks whether the body mentions the
   * validator at all. For the parameters named unambiguously — the ones
   * matched by name rather than by their prose — the call can be tied to the
   * parameter, so it is.
   *
   * It is not done for `id` and `name`: those are destructured and renamed
   * (`const dataset = validateDatasetName(id)`), and a handler may resolve one
   * through the path validator instead, so a textual tie would report
   * correct code as broken.
   */
  it("ties the call to the parameter, for the unambiguously named ones", () => {
    const unnamed: string[] = [];
    for (const r of registrations()) {
      for (const param of datasetParams(r)) {
        if (!BY_NAME.has(param)) continue;
        const tied = new RegExp(
          // Passed directly: validateDatasetName(dataset), or
          // validateDatasetName(params.dataset).
          `validateDatasetName\\([^)]*\\b${param}\\b[^)]*\\)` +
            // Or iterated. The loop body is allowed to be a block, because
            // dataset_zfs_query's runs to about 50 lines — it refuses
            // snapshot and bookmark paths by hand before validating. The
            // window is why this is a TIE and not a proof: a long enough
            // loop body could reach a validator call for something else.
            `|for \\([^)]*\\bof\\b[^)]*\\b${param}\\b\\)` +
            `[\\s\\S]{0,2000}?validateDatasetName`,
        ).test(r.body);
        if (!tied) unnamed.push(`${r.action}.${param} (${r.file})`);
      }
    }
    expect(unnamed).toEqual([]);
  });

  it("validates the dataset names nested inside an object parameter", () => {
    const all = registrations();
    expect(Object.keys(NESTED_DATASET_NAMES).length).toBeGreaterThan(0);
    for (const [action, where] of Object.entries(NESTED_DATASET_NAMES)) {
      const r = all.find((x) => x.action === action);
      expect(r, `${action} is no longer registered`).toBeDefined();
      // The nested field still exists...
      const field = where.split(".").pop()!.replace("[]", "");
      expect(r!.schema, `${action}: ${where} no longer exists`).toMatch(
        new RegExp(`\\b${field}:\\s*z\\b`),
      );
      // ...and the handler iterates it into the validator.
      expect(
        /for \([^)]*\bof\b[^)]*\bdatasets\b[^)]*\)[\s\S]{0,400}?validateDatasetName/.test(
          r!.body,
        ),
        `${action} does not validate ${where}`,
      ).toBe(true);
    }
  });

  it("states a reason for each parameter it excludes", () => {
    for (const [key, reason] of Object.entries(NOT_A_DATASET_NAME)) {
      expect(reason.length).toBeGreaterThan(20);
    }
    // And each excluded parameter still exists, so the list cannot rot into
    // an exemption for something that was renamed or removed.
    const all = registrations();
    for (const key of Object.keys(NOT_A_DATASET_NAME)) {
      const [action, param] = key.split(".");
      const r = all.find((x) => x.action === action);
      expect(r, `excluded action ${action} no longer exists`).toBeDefined();
      expect(r!.schema, `${key} no longer exists`).toMatch(
        new RegExp(`\\b${param}:\\s*z\\b`),
      );
    }
  });
});
