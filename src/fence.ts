/**
 * The dataset fence — an optional limit on which datasets this process may
 * touch at all.
 *
 * 🔑 WHY IT EXISTS. The gateway cannot do this. Its RBAC pattern matcher
 * (`arg_patterns`) matches TOP-LEVEL string and integer arguments only and
 * refuses an object; this server is a dispatcher, so the dataset sits inside
 * `params` (`params.id`, `params.dataset_dst`). A grant can therefore fence
 * `category` and `action` and can never fence the dataset. A fenced backend
 * instance is the only place the dataset itself can be bounded, which is why
 * the fence is here rather than in the caller.
 *
 * ⚠ WITH NO FENCE CONFIGURED, NOTHING HERE RUNS. `fenceFromEnv` returns
 * `undefined` when `TRUENAS_DATASET_FENCE` is absent, the registry holds no
 * fence, and every path through `execute()` is byte-for-byte what it was. The
 * fence is for a SEPARATE backend instance registered beside the ordinary one,
 * not a change to the ordinary one.
 *
 * Two modes, one implementation:
 *   - `prefix`: rehearsals. A throwaway clone lives at `<prefix>/<app>`.
 *   - `exact`:  production restores. Rollback of a named list, nothing else.
 *
 * The whole design is DEFAULT-DENY, in three independent dimensions, so that
 * something added to this server later is refused without anyone remembering
 * this file:
 *   1. ACTIONS — anything not in `ALLOWED` is refused, reads included.
 *   2. PARAMETERS — per action, anything not in its `params` is refused by
 *      name. This is not belt-and-braces over the flag list: `pool.snapshot.
 *      clone` and `pool.snapshot.create` can carry dataset PROPERTIES, and a
 *      `mountpoint` among them would lay the clone over a production path.
 *      A parameter added to a handler later is refused until listed here.
 *   3. FLAGS — the five escape hatches are refused uniformly across every
 *      action, by name, whether or not that action declares one today.
 */

/**
 * The character set a dataset path component may use.
 *
 * ⚠ Deliberately narrower than "anything without a slash". `components()`
 * previously accepted `@`, `#`, `%`, `,`, spaces and `*`, which meant
 * `dataset_delete` could be handed `<prefix>/x@snap` — a snapshot id reaching
 * a dataset action, through a check that was only ever looking for traversal.
 * ZFS itself reserves `@` (snapshot), `#` (bookmark) and `%` (internal), so
 * none of them belongs in a dataset name at all.
 */
const DATASET_COMPONENT = /^[A-Za-z0-9_][A-Za-z0-9._:-]*$/;
// ⚠ A LEADING UNDERSCORE IS PERMITTED and a leading "-", "." or ":" is not.
// An underscore-led component is ordinary in ZFS and is what a set-aside
// parent is usually called; a leading "-" could be read as a flag by anything
// downstream that builds a command line, and "." leads toward the traversal
// forms rejected above. Found by a test: the first version of this pattern
// required an alphanumeric and refused the very prefix it was written for.

/**
 * The character set a snapshot name may use — the same shape, and the same
 * reason: `%` is a RANGE separator and `,` a list separator in ZFS destroy
 * syntax, so either lets one name stand for several snapshots.
 */
const SNAPSHOT_NAME = /^[A-Za-z0-9_][A-Za-z0-9._:-]*$/;

/** The two fence modes. */
export type FenceMode = "prefix" | "exact";

/**
 * Flags refused on EVERY action, whoever declares them.
 *
 * Each one either widens a destroy past the named target or overrides a
 * refusal the server raised on purpose. Listed uniformly rather than per
 * action so that an action that gains one of them later is covered with no
 * edit here.
 */
export const REFUSED_FLAGS = [
  "recursive",
  "recursive_clones",
  "force",
  "acknowledge_consumers",
  "acknowledge_snapshot_destruction",
] as const;

/**
 * How an action's dataset target is found, and what it must satisfy.
 *
 * - `inside`:   the named parameter is a dataset path, and it must be strictly
 *               under the prefix (prefix mode) or equal a listed dataset
 *               (exact mode).
 * - `snapshot`: the named parameter is a `dataset@snapshot` id; its dataset
 *               part is checked as `inside`.
 * - `clone`:    the special pair — destination exactly `<prefix>/<app>`, source
 *               exactly that app's paired dataset.
 * - `listing`:  no target to check going in; the RESULT is filtered instead.
 */
export type TargetRule =
  | { kind: "inside"; param: string }
  | { kind: "snapshot"; param: string }
  | { kind: "clone" }
  | { kind: "listing"; rows: "dataset" | "snapshot"; pin?: string };

export interface ActionRule {
  /** Every parameter this action may carry. Anything else is refused by name. */
  params: readonly string[];
  /**
   * Parameters this action may not be called WITHOUT, on a fenced backend.
   *
   * ⚠ Distinct from the handler's own schema, which makes them optional
   * because unfenced they are. See `snapshot_list` for the only case, and why
   * an optional filter is unsafe once the answer has to be bounded.
   */
  required?: readonly string[];
  /**
   * A parameter carrying a SNAPSHOT NAME, to be held to the same pattern as
   * the snapshot half of an id.
   *
   * ⚠ `snapshot_create`'s `name` was unchecked while the identical string
   * arriving inside an id was validated strictly — so `a%z` was refused on the
   * way in and permitted on the way out, and the fence would have created the
   * very name shape it refuses to act on.
   */
  snapshotName?: string;
  target: TargetRule;
}

/**
 * The allowed actions, per mode.
 *
 * ⚠ `confirm` and `reason` are permitted where the tier requires them —
 * without them a tier 1 action is unsatisfiable. `confirm_token` is permitted
 * only on the two actions that have a fingerprint hook, because those are the
 * ones whose warning text OFFERS a token; permitting it elsewhere would admit
 * a parameter no path can use, and refusing it on those two would refuse the
 * documented handshake.
 *
 * ⚠ Deliberately absent, and therefore refused: `defer` (`snapshot_delete`),
 * `suspend_vms` and `vmware_sync` (`snapshot_create`). None is needed by a
 * rehearsal, and each is a parameter whose behaviour nothing here bounds.
 */
export const ALLOWED: Record<FenceMode, Record<string, ActionRule>> = {
  prefix: {
    // Clone a production snapshot into the app's one rehearsal slot.
    snapshot_clone: {
      params: ["id", "dataset_dst"],
      target: { kind: "clone" },
    },
    // Snapshot the clone and roll it back, so a caller can exercise its own
    // restore path against a copy rather than against production.
    snapshot_create: {
      params: ["dataset", "name"],
      snapshotName: "name",
      target: { kind: "inside", param: "dataset" },
    },
    snapshot_rollback: {
      params: ["id", "confirm", "reason", "confirm_token"],
      target: { kind: "snapshot", param: "id" },
    },
    // Clean up, in the only order the server permits: the clone's own
    // snapshots first (a non-recursive dataset delete refuses a dataset that
    // has one, and `acknowledge_snapshot_destruction` is refused above).
    snapshot_delete: {
      params: ["id", "confirm"],
      target: { kind: "snapshot", param: "id" },
    },
    dataset_delete: {
      // ⚠ `reason` is required: `dataset_delete` is tier 1, so without it the
      // action is unsatisfiable — the gate asks for a reason and the fence
      // refuses the parameter that carries it. Caught by the test that walks
      // the handshake rather than by reading the table.
      params: ["id", "confirm", "reason", "confirm_token"],
      target: { kind: "inside", param: "id" },
    },
    // The sweeper's view, for finding leftover clones. CHILDREN of the
    // prefix only.
    dataset_list: {
      params: ["pool"],
      target: { kind: "listing", rows: "dataset" },
    },
    snapshot_list: {
      params: ["dataset", "limit", "offset", "properties"],
      // ⚠ `dataset` IS REQUIRED HERE, though the handler treats it as
      // optional. Without it the handler sends `limit`/`offset` to the server
      // and the page that comes back is the first N snapshots OF THE WHOLE
      // BOX; the outbound filter then narrows that page to nothing and the
      // caller reads an empty list as "this dataset has no snapshots". A
      // reaper believing that leaves clones behind, and a clone holds its
      // origin snapshot against retention.
      //
      // 🔑 Exactly the class of defect this handler's own comment records:
      // the dataset filter applied client-side while the page was selected
      // server-side, which "worked" only when the dataset happened to fall
      // inside the fetched page. Requiring the parameter pushes the filter to
      // the server, where paging and filtering agree.
      required: ["dataset"],
      target: { kind: "listing", rows: "snapshot", pin: "dataset" },
    },
  },
  exact: {
    // Rollback of a listed dataset, and nothing else at all — no reads: a
    // caller that needs to enumerate snapshots does so through some other
    // route, so this mode need not offer one.
    snapshot_rollback: {
      params: ["id", "confirm", "reason", "confirm_token"],
      target: { kind: "snapshot", param: "id" },
    },
  },
};

/** A validated fence. Only ever built by `parseFence`. */
export interface Fence {
  mode: FenceMode;
  /** Prefix mode: the normalised prefix components. */
  prefix?: string;
  /** Prefix mode: app name → the exact production dataset it may be cloned from. */
  apps?: Map<string, string>;
  /** Exact mode: the datasets that may be rolled back. */
  allowlist?: Set<string>;
}

/** A coded refusal, in the shape `mcp-adapter` already promotes to an error result. */
export interface FenceRefusal {
  error: string;
  code: string;
}

// ── Path handling ────────────────────────────────────────────────────────────

/**
 * Split a dataset path into components, or fail.
 *
 * 🔑 MATCHING IS BY COMPONENT, which is the whole reason this function exists
 * rather than a `startsWith`. `pool/apps/_fenced-x` shares a string
 * prefix with `pool/apps/_fenced` and is a DIFFERENT dataset, one
 * level up from the fence and beside it; a string compare admits it.
 *
 * Rejects what cannot be compared safely: an empty component (`a//b`, a
 * leading or trailing slash), `.` or `..` (traversal), a null byte, and
 * whitespace at either end of a component.
 */
export function components(path: unknown): string[] | undefined {
  if (typeof path !== "string" || path.length === 0) return undefined;
  if (path.includes("\0")) return undefined;
  const parts = path.split("/");
  for (const p of parts) {
    // Each clause is implied by the charset below; kept because each names a
    // distinct thing being refused, and a reader should not have to derive
    // "no traversal" from a regex.
    if (p.length === 0) return undefined;
    if (p === "." || p === "..") return undefined;
    if (!DATASET_COMPONENT.test(p)) return undefined;
  }
  return parts;
}

/** Is `path` strictly BELOW `prefix` — a child, never the prefix itself? */
export function strictlyUnder(path: string, prefix: string): boolean {
  const p = components(path);
  const base = components(prefix);
  if (!p || !base) return false;
  // Strictly: the prefix itself and its parents are outside the fence. A
  // rehearsal writes to `<prefix>/<app>`, never to `<prefix>` itself, and a
  // delete of the prefix would take every app's slot at once.
  if (p.length <= base.length) return false;
  return base.every((c, i) => p[i] === c);
}

/**
 * Split a snapshot id into `[dataset, snapshot]`, or fail.
 *
 * ⚠ STRICT ON PURPOSE, because one id can name more than one snapshot. ZFS
 * destroy syntax accepts a RANGE (`a%b`) and a COMMA LIST, so `tank/x@a%z`
 * can mean every snapshot from `a` to `z`. Whether this middleware passes
 * those through has NOT been established here, and the cost of being wrong is
 * a delete far wider than the id appears to name — so the character set is a
 * strict allowlist and `%` and `,` are simply not in it.
 *
 * Exactly one `@`: `a@b@c` is rejected rather than parsed to a longest or
 * shortest match, since the two readings differ in which dataset is checked.
 */
export function splitSnapshotId(id: unknown): { dataset: string; snapshot: string } | undefined {
  if (typeof id !== "string") return undefined;
  const at = id.indexOf("@");
  if (at < 0 || at !== id.lastIndexOf("@")) return undefined;
  const dataset = id.slice(0, at);
  const snapshot = id.slice(at + 1);
  if (!components(dataset)) return undefined;
  if (!SNAPSHOT_NAME.test(snapshot)) return undefined;
  return { dataset, snapshot };
}

// ── Configuration, and the boot refusal ──────────────────────────────────────

/**
 * Build a fence from raw environment values.
 *
 * Pure, so every boot-refusal case is a unit test rather than a subprocess.
 * Returns a `Fence`, or a message for the operator — the caller exits.
 *
 * ⚠ FAILS CLOSED, and the case that matters most is the HALF-configured one:
 * a prefix set with the mode forgotten. That reads as "the fence is on" to
 * whoever set it, and without this check it would run with no fence at all —
 * which is the one outcome worse than refusing to start.
 */
export function parseFence(
  env: Record<string, string | undefined>,
): { fence?: Fence; error?: string } {
  // ⚠ PRESENT-BUT-BLANK IS REFUSED, for all four, and it is not pedantry:
  // `TRUENAS_DATASET_FENCE=""` is exactly what a failed variable substitution
  // leaves behind on the fenced registration, and `?.trim()` renders it
  // identical to "unset" — so the one registration that must be fenced would
  // come up unfenced, looking configured. The distinction is between "the
  // operator said nothing" and "the operator said nothing SUCCESSFULLY", and
  // only the first is safe to read as "no fence".
  const blank = [
    "TRUENAS_DATASET_FENCE",
    "TRUENAS_DATASET_PREFIX",
    "TRUENAS_DATASET_APPS",
    "TRUENAS_DATASET_ALLOWLIST",
  ].filter((k) => env[k] !== undefined && env[k]!.trim() === "");
  if (blank.length > 0) {
    return {
      error:
        `${blank.join(", ")} ${blank.length > 1 ? "are" : "is"} set but empty. Refusing to start: an ` +
        `empty value is what a failed substitution looks like, and it is indistinguishable from the ` +
        `variable being unset — which would run this process with no fence. Give it a value, or ` +
        `remove it from the environment entirely.`,
    };
  }

  const rawMode = env.TRUENAS_DATASET_FENCE?.trim();
  const rawPrefix = env.TRUENAS_DATASET_PREFIX?.trim();
  const rawApps = env.TRUENAS_DATASET_APPS?.trim();
  const rawAllow = env.TRUENAS_DATASET_ALLOWLIST?.trim();

  if (!rawMode) {
    // No mode. Any fence DATA present means someone intended a fence and
    // mistyped or forgot the switch; running unfenced would honour the typo.
    const stray = [
      rawPrefix ? "TRUENAS_DATASET_PREFIX" : undefined,
      rawApps ? "TRUENAS_DATASET_APPS" : undefined,
      rawAllow ? "TRUENAS_DATASET_ALLOWLIST" : undefined,
    ].filter(Boolean);
    if (stray.length > 0) {
      return {
        error:
          `${stray.join(", ")} ${stray.length > 1 ? "are" : "is"} set but TRUENAS_DATASET_FENCE is not. ` +
          `Refusing to start: a fence that is configured but not switched on would run with NO fence, ` +
          `which is the outcome the setting exists to prevent. Set TRUENAS_DATASET_FENCE to "prefix" ` +
          `or "exact", or unset ${stray.join(", ")}.`,
      };
    }
    return {}; // No fence. Today's behaviour, unchanged.
  }

  if (rawMode !== "prefix" && rawMode !== "exact") {
    return {
      error: `TRUENAS_DATASET_FENCE="${rawMode}" is not a known mode. Use "prefix" or "exact".`,
    };
  }

  if (rawMode === "prefix") {
    if (rawAllow) {
      return {
        error:
          `TRUENAS_DATASET_ALLOWLIST belongs to exact mode and TRUENAS_DATASET_FENCE is "prefix". ` +
          `Refusing to start rather than silently ignoring a list the operator meant to enforce.`,
      };
    }
    if (!rawPrefix) {
      return { error: `TRUENAS_DATASET_FENCE="prefix" requires TRUENAS_DATASET_PREFIX. Refusing to start.` };
    }
    const base = components(rawPrefix);
    if (!base) {
      return {
        error:
          `TRUENAS_DATASET_PREFIX="${rawPrefix}" is not a usable dataset path. Each component must ` +
          `be letters, digits, "_", ".", ":" or "-", beginning with a letter, digit or "_"; empty ` +
          `components, a leading or trailing "/", "." and ".." are refused. Refusing to start.`,
      };
    }
    if (base.length < 2) {
      // A one-component prefix is a POOL ROOT, which fences nothing worth
      // fencing: every dataset on that pool is "inside" it.
      return {
        error:
          `TRUENAS_DATASET_PREFIX="${rawPrefix}" is a pool root. A fence at the pool root admits every ` +
          `dataset on the pool, so it is not a fence. Refusing to start.`,
      };
    }
    if (!rawApps) {
      return { error: `TRUENAS_DATASET_FENCE="prefix" requires TRUENAS_DATASET_APPS. Refusing to start.` };
    }
    const apps = new Map<string, string>();
    const sources = new Set<string>();
    for (const entry of rawApps.split(",")) {
      const item = entry.trim();
      if (item.length === 0) continue;
      const eq = item.indexOf("=");
      if (eq < 0) {
        return {
          error:
            `TRUENAS_DATASET_APPS entry "${item}" is not "<app>=<source dataset>". Each app is paired ` +
            `with the one production dataset it may be cloned from. Refusing to start.`,
        };
      }
      const app = item.slice(0, eq).trim();
      const source = item.slice(eq + 1).trim();
      if (app.length === 0 || source.length === 0) {
        return { error: `TRUENAS_DATASET_APPS entry "${item}" has an empty app or source. Refusing to start.` };
      }
      // The app is ONE path component: it is appended to the prefix, so a
      // value containing "/" would reach a level the fence never checked.
      if (app.includes("/") || !components(app)) {
        return {
          error: `TRUENAS_DATASET_APPS app "${app}" must be a single path component. Refusing to start.`,
        };
      }
      if (!components(source)) {
        return { error: `TRUENAS_DATASET_APPS source "${source}" is not a usable dataset path. Refusing to start.` };
      }
      // ⚠ Duplicates are refused BOTH ways round. A duplicate app would make
      // one slot resolve to two sources, with last-wins deciding which — and a
      // duplicate source would let two apps clone the same production dataset,
      // which defeats the pairing the entry exists to express.
      if (apps.has(app)) {
        return { error: `TRUENAS_DATASET_APPS names app "${app}" twice. Refusing to start.` };
      }
      if (sources.has(source)) {
        return { error: `TRUENAS_DATASET_APPS names source "${source}" twice. Refusing to start.` };
      }
      apps.set(app, source);
      sources.add(source);
    }
    if (apps.size === 0) {
      return { error: `TRUENAS_DATASET_APPS parsed to an empty app list. Refusing to start.` };
    }
    return { fence: { mode: "prefix", prefix: base.join("/"), apps } };
  }

  // exact mode
  if (rawPrefix || rawApps) {
    return {
      error:
        `${rawPrefix ? "TRUENAS_DATASET_PREFIX" : "TRUENAS_DATASET_APPS"} belongs to prefix mode and ` +
        `TRUENAS_DATASET_FENCE is "exact". Refusing to start.`,
    };
  }
  if (!rawAllow) {
    return { error: `TRUENAS_DATASET_FENCE="exact" requires TRUENAS_DATASET_ALLOWLIST. Refusing to start.` };
  }
  const allowlist = new Set<string>();
  for (const entry of rawAllow.split(",")) {
    const item = entry.trim();
    if (item.length === 0) continue;
    const parts = components(item);
    if (!parts) {
      return { error: `TRUENAS_DATASET_ALLOWLIST entry "${item}" is not a usable dataset path. Refusing to start.` };
    }
    if (parts.length < 2) {
      return {
        error:
          `TRUENAS_DATASET_ALLOWLIST entry "${item}" is a pool root. Rolling back a pool root is not a ` +
          `dataset restore. Refusing to start.`,
      };
    }
    allowlist.add(parts.join("/"));
  }
  if (allowlist.size === 0) {
    return { error: `TRUENAS_DATASET_ALLOWLIST parsed to an empty list. Refusing to start.` };
  }
  return { fence: { mode: "exact", allowlist } };
}

/**
 * Read a fence from `process.env`, and describe it for stderr.
 *
 * ⚠ The operator's evidence that the fence took effect must not be the
 * absence of something, so an active fence announces itself exactly as
 * read-only mode does.
 */
export function fenceFromEnv(env: Record<string, string | undefined> = process.env): {
  fence?: Fence;
  error?: string;
} {
  return parseFence(env);
}

export function describeFence(fence: Fence): string {
  if (fence.mode === "prefix") {
    const apps = [...(fence.apps ?? new Map())].map(([a, s]) => `${a}<-${s}`).join(", ");
    return (
      `Dataset fence ACTIVE (prefix mode): only datasets strictly under "${fence.prefix}" may be ` +
      `touched; clone sources are pinned per app [${apps}]. ${REFUSED_FLAGS.length} flags and every ` +
      `unlisted action and parameter are refused. No MCP resources are registered.`
    );
  }
  return (
    `Dataset fence ACTIVE (exact mode): snapshot_rollback only, restricted to ` +
    `[${[...(fence.allowlist ?? [])].join(", ")}]. Every other action, every unlisted parameter and ` +
    `${REFUSED_FLAGS.length} flags are refused. No MCP resources are registered.`
  );
}

// ── The gate ─────────────────────────────────────────────────────────────────

/** Is this dataset inside the fence, by the mode's own rule? */
function insideFence(fence: Fence, dataset: string): boolean {
  if (fence.mode === "prefix") return strictlyUnder(dataset, fence.prefix!);
  const parts = components(dataset);
  return parts ? fence.allowlist!.has(parts.join("/")) : false;
}

function describeInside(fence: Fence): string {
  return fence.mode === "prefix"
    ? `strictly under "${fence.prefix}"`
    : `one of the datasets on this backend's allowlist`;
}

/**
 * The admission check. Called as the FIRST thing `execute()` does.
 *
 * Returns a refusal, or `undefined` to let the call proceed.
 *
 * ⚠ It must run before `readState()`, because the fingerprint probes read
 * live state USING THE CALLER'S DATASET — so a dataset outside the fence must
 * not even be probed, let alone acted on.
 */
export function checkCall(
  fence: Fence,
  action: string,
  params: Record<string, unknown>,
): FenceRefusal | undefined {
  // ⚠ `Object.hasOwn`, not a bare lookup: `ALLOWED[mode]["constructor"]` and
  // `["toString"]` resolve to functions on Object's prototype, so a plain
  // truthiness test treats them as rules. It threw rather than admitting
  // anything — `rule.params` is undefined on a function — but a refusal that
  // arrives as a crash is not the refusal this is supposed to give.
  const rule = Object.hasOwn(ALLOWED[fence.mode], action) ? ALLOWED[fence.mode][action] : undefined;
  if (!rule) {
    const allowed = Object.keys(ALLOWED[fence.mode]).join(", ");
    return {
      error:
        `REFUSED: "${action}" is not available on this backend. It runs with a dataset fence in ` +
        `${fence.mode} mode, which permits only: ${allowed}. This is not a missing feature and no ` +
        `confirmation or retry reaches it — the unfenced backend is a different registration.`,
      code: "fence_action_not_allowed",
    };
  }

  // Flags first, and uniformly, so the message names the flag rather than
  // "unknown parameter" — the two call for different responses.
  for (const flag of REFUSED_FLAGS) {
    if (Object.prototype.hasOwnProperty.call(params, flag)) {
      return {
        error:
          `REFUSED: "${flag}" is refused on every action of a fenced backend, whatever its value. ` +
          `Each of ${REFUSED_FLAGS.join(", ")} either widens a destroy past the dataset named or ` +
          `overrides a refusal this server raised deliberately, and neither is bounded by the fence. ` +
          `Re-send without it.`,
        code: "fence_flag_refused",
      };
    }
  }

  // Then the per-action allowlist. Default-deny: a parameter this handler
  // gains later is refused until it is listed in ALLOWED.
  for (const key of Object.keys(params)) {
    if (!rule.params.includes(key)) {
      return {
        error:
          `REFUSED: "${key}" is not a permitted parameter for "${action}" on a fenced backend. ` +
          `Permitted: ${rule.params.join(", ")}. Parameters are allow-listed rather than screened, ` +
          `because a clone or create call can carry dataset properties — a mountpoint among them ` +
          `would place the copy over a production path, which no dataset check would catch.`,
        code: "fence_parameter_not_allowed",
      };
    }
  }

  if (rule.snapshotName !== undefined) {
    const name = params[rule.snapshotName];
    if (typeof name !== "string" || !SNAPSHOT_NAME.test(name)) {
      return {
        error:
          `REFUSED: "${rule.snapshotName}" must be a plain snapshot name — letters, digits, ".", "_", ` +
          `":" or "-", beginning with a letter, digit or "_". The same pattern is applied to the ` +
          `snapshot half of an id, for the same reason: "%" is a range separator and "," a list ` +
          `separator in ZFS, so a name carrying either can later stand for several snapshots.`,
        code: "fence_snapshot_name_invalid",
      };
    }
  }

  for (const needed of rule.required ?? []) {
    if (params[needed] === undefined) {
      return {
        error:
          `REFUSED: "${action}" requires "${needed}" on a fenced backend, though the action itself ` +
          `treats it as optional. Omitting it asks the server for a page of the WHOLE pool, which this ` +
          `backend would then narrow to nothing — and an empty list is indistinguishable from "there ` +
          `is nothing here", which is the more dangerous of the two answers. Name the dataset.`,
        code: "fence_required_parameter_missing",
      };
    }
  }

  switch (rule.target.kind) {
    case "inside": {
      const value = params[rule.target.param];
      const parts = components(value);
      if (!parts) {
        return {
          error:
            `REFUSED: "${rule.target.param}" is not a usable dataset path. A fenced backend compares ` +
            `by path component, so an empty component, a leading or trailing "/", "." or ".." is ` +
            `refused rather than normalised.`,
          code: "fence_dataset_outside",
        };
      }
      if (!insideFence(fence, parts.join("/"))) {
        return {
          error:
            `REFUSED: "${parts.join("/")}" is outside this backend's dataset fence. ` +
            `"${rule.target.param}" must name a dataset ${describeInside(fence)}.`,
          code: "fence_dataset_outside",
        };
      }
      return undefined;
    }

    case "snapshot": {
      const split = splitSnapshotId(params[rule.target.param]);
      if (!split) {
        return {
          error:
            `REFUSED: "${rule.target.param}" is not a single, plainly-named snapshot id. It must be ` +
            `"<dataset>@<snapshot>" with exactly one "@" and a snapshot name of letters, digits, ` +
            `".", "_", ":" or "-". ZFS accepts ranges ("a%b") and comma lists, either of which lets ` +
            `one id name several snapshots, so they are refused here rather than passed on.`,
          code: "fence_snapshot_id_invalid",
        };
      }
      if (!insideFence(fence, split.dataset)) {
        return {
          error:
            `REFUSED: snapshot "${params[rule.target.param]}" belongs to "${split.dataset}", which is ` +
            `outside this backend's dataset fence. Its dataset must be ${describeInside(fence)}.`,
          code: "fence_dataset_outside",
        };
      }
      return undefined;
    }

    case "clone": {
      // The destination decides which app's slot this is, and therefore which
      // source is permitted. Checked destination-first for that reason.
      const dst = components(params.dataset_dst);
      const base = components(fence.prefix!)!;
      if (!dst || dst.length !== base.length + 1 || !base.every((c, i) => dst[i] === c)) {
        return {
          error:
            `REFUSED: "dataset_dst" must be exactly "${fence.prefix}/<app>" — one component below the ` +
            `prefix, for a listed app. A deeper path, the prefix itself, or anything beside it is ` +
            `refused. Listed apps: ${[...(fence.apps ?? new Map()).keys()].join(", ")}.`,
          code: "fence_dataset_outside",
        };
      }
      const app = dst[dst.length - 1];
      const source = fence.apps!.get(app);
      if (!source) {
        return {
          error:
            `REFUSED: "${app}" is not a listed app on this backend. Listed: ` +
            `${[...fence.apps!.keys()].join(", ")}.`,
          code: "fence_dataset_outside",
        };
      }
      const split = splitSnapshotId(params.id);
      if (!split) {
        return {
          error:
            `REFUSED: "id" is not a single, plainly-named snapshot id. It must be ` +
            `"<dataset>@<snapshot>" with exactly one "@" and a snapshot name of letters, digits, ` +
            `".", "_", ":" or "-"; ranges and comma lists are refused.`,
          code: "fence_snapshot_id_invalid",
        };
      }
      // ⚠ EQUALS, never starts-with, and this is the one place the source may
      // legitimately sit outside the fence: a rehearsal clones FROM production.
      // `pool/apps/app-a-old@s` shares a string prefix with the paired source
      // and is a different dataset, so the comparison is over the whole
      // component list.
      if (split.dataset !== source) {
        return {
          error:
            // ⚠ Phrased to avoid the literal `from "<expr>"`: the gate in
            // `declared-dependencies.test.ts` scans source TEXT for import
            // forms, and a refusal message reading `from "${source}"` parses
            // as an import of an undeclared package. Fix the message, not the
            // gate — it is doing its job, and the one it exists to catch looks
            // the same from where it sits.
            `REFUSED: a clone into "${fence.prefix}/${app}" may only be taken out of the dataset ` +
            `"${source}", and ` +
            `this snapshot belongs to "${split.dataset}". The source is the one dataset a fenced ` +
            `clone may read from outside the fence, so it must match exactly: each app is paired with ` +
            `exactly one source dataset.`,
          code: "fence_dataset_outside",
        };
      }
      return undefined;
    }

    case "listing": {
      // Nothing to admit or refuse going in: both list filters are OPTIONAL,
      // so an absent one means "everything" and a params check cannot bound
      // the answer. `filterResult` below is what actually bounds it.
      const pin = rule.target.pin;
      if (pin && params[pin] !== undefined) {
        const parts = components(params[pin]);
        if (!parts || !insideFence(fence, parts.join("/"))) {
          return {
            error:
              `REFUSED: "${pin}" must name a dataset ${describeInside(fence)}. A fenced backend ` +
              `returns nothing from outside the fence, so a query aimed outside it is refused rather ` +
              `than answered with an empty list — an empty list reads as "nothing there".`,
            code: "fence_dataset_outside",
          };
        }
      }
      return undefined;
    }
  }
}

/** Which dataset does a returned row belong to? */
function rowDataset(row: unknown, rows: "dataset" | "snapshot"): string | undefined {
  if (!row || typeof row !== "object") return undefined;
  const r = row as Record<string, unknown>;
  if (rows === "dataset") {
    return typeof r.name === "string" ? r.name : undefined;
  }
  // A snapshot record carries `dataset` directly; fall back to the part of
  // `id` before "@" when it does not.
  if (typeof r.dataset === "string") return r.dataset;
  if (typeof r.id === "string") {
    const split = splitSnapshotId(r.id);
    if (split) return split.dataset;
    const at = r.id.indexOf("@");
    if (at > 0) return r.id.slice(0, at);
  }
  return undefined;
}

/**
 * Filter a list action's result down to the fence.
 *
 * 🔑 THIS, NOT THE PARAMS CHECK, IS WHAT MAKES LISTS SAFE. `dataset_list`
 * fetches `pool.dataset.query` unfiltered and narrows client-side; its `pool`
 * parameter is optional and names a pool, not a dataset. `snapshot_list`'s
 * server-side filter is an EQUALITY (`["dataset","=",x]`) and cannot express
 * "under the prefix". So both can return the whole box, and only an outbound
 * filter bounds them.
 *
 * ⚠ FAILS CLOSED ON A SHAPE IT DOES NOT RECOGNISE. If the payload is not a
 * JSON array of rows, or a row's dataset cannot be determined, the result is
 * refused rather than passed through: passing it through would hand over
 * exactly the inventory the fence exists to withhold, and it would do so on
 * the one occasion nobody is watching — an upstream shape change.
 */
export function filterResult(fence: Fence, action: string, result: unknown): unknown {
  const rule = Object.hasOwn(ALLOWED[fence.mode], action)
    ? ALLOWED[fence.mode][action]
    : undefined;
  if (!rule || rule.target.kind !== "listing") return result;

  const unfilterable = (detail: string): FenceRefusal => ({
    error:
      `REFUSED: "${action}" returned a response this fenced backend cannot bound (${detail}), so it ` +
      `was withheld rather than returned. A fenced list must return nothing from outside the fence, ` +
      `and a payload whose rows cannot be attributed to a dataset cannot be shown to satisfy that. ` +
      `This is a defect in this server or a change upstream, not a limit of the fence.`,
    code: "fence_result_unfilterable",
  });

  const envelope = result as { content?: unknown[] } | null;
  if (!envelope || !Array.isArray(envelope.content) || envelope.content.length !== 1) {
    return unfilterable("the result envelope is not a single content block");
  }
  const block = envelope.content[0] as { type?: unknown; text?: unknown };
  if (block?.type !== "text" || typeof block.text !== "string") {
    return unfilterable("the content block is not text");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(block.text);
  } catch {
    return unfilterable("the payload is not JSON");
  }
  if (!Array.isArray(parsed)) {
    return unfilterable("the payload is not an array of rows");
  }
  const kept: unknown[] = [];
  for (const row of parsed) {
    const dataset = rowDataset(row, rule.target.rows);
    if (dataset === undefined) {
      return unfilterable("a row carries no dataset this fence can read");
    }
    // Children of the prefix only — the prefix node itself is not inside, by
    // the same `strictlyUnder` rule the write paths use.
    if (insideFence(fence, dataset)) kept.push(row);
  }
  return { ...envelope, content: [{ type: "text", text: JSON.stringify(kept, null, 2) }] };
}

/**
 * Every action the fence permits, in either mode, must have a rule — and the
 * rule's target parameter must be one of its own permitted parameters.
 *
 * Asserted AT BOOT rather than in a test alone, so that an action added to
 * `ALLOWED` without a usable rule cannot start. A test checks the same thing
 * against the built registry (that each name still exists), which is the half
 * this cannot see.
 */
export function assertRulesCoherent(): void {
  for (const mode of Object.keys(ALLOWED) as FenceMode[]) {
    for (const [action, rule] of Object.entries(ALLOWED[mode])) {
      if (rule.params.length === 0) {
        throw new Error(`fence: ${mode}/${action} permits no parameters`);
      }
      for (const flag of REFUSED_FLAGS) {
        if (rule.params.includes(flag)) {
          throw new Error(
            `fence: ${mode}/${action} lists "${flag}" as permitted, but it is refused uniformly`,
          );
        }
      }
      if (rule.snapshotName !== undefined && !rule.params.includes(rule.snapshotName)) {
        throw new Error(
          `fence: ${mode}/${action} validates "${rule.snapshotName}" as a snapshot name, but does not permit it`,
        );
      }
      for (const r of rule.required ?? []) {
        if (!rule.params.includes(r)) {
          throw new Error(`fence: ${mode}/${action} requires "${r}", which it does not permit`);
        }
      }
      const t = rule.target;
      const named =
        t.kind === "clone" ? ["id", "dataset_dst"] : t.kind === "listing" ? (t.pin ? [t.pin] : []) : [t.param];
      for (const p of named) {
        if (!rule.params.includes(p)) {
          throw new Error(`fence: ${mode}/${action} checks "${p}", which is not among its permitted parameters`);
        }
      }
    }
  }
}
