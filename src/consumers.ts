/**
 * Live in-use refusals: ask the system what is using a thing before destroying it.
 *
 * 🔑 **The idea, stated once.** A confirmation gate asks the caller whether it
 * means to do something. It never asks the *system* whether anything else
 * depends on the target. Those are different questions, and the second one is
 * the one that catches "yes, delete it" issued against a dataset an SMB share
 * is still exporting, or a zvol a running VM still boots from. This module
 * answers the second question, and the destructive handlers that matter refuse
 * until somebody has read the answer.
 *
 * ⚠ **It deliberately maintains no list of consumer kinds.** Every consumer
 * reported here comes from `pool.dataset.attachments` / `pool.attachments`,
 * which is the middleware's own dependency registry — the same one the TrueNAS
 * UI warns from. A hand-kept list of "things that might use a dataset" is a
 * recorded fact with nothing checking it: it is correct the day it is written
 * and silently incomplete the first time TrueNAS grows a new consumer type.
 * Measured 2026-12-02 on TrueNAS 27.0, those calls returned `SMB Share`,
 * `Snapshot Task`, `VM`, `LXC`, `Docker` and `Apps` across 476 datasets
 * without this file knowing any of those names.
 *
 * ⚠ **Scope of that measurement, carried with the claim.** One system, 476
 * datasets, 55 of which had at least one attachment. The test system has **no
 * iSCSI extents**, so whether an extent appears as an attachment is
 * **unverified** — which is why `zvolIscsiConsumers()` exists below as a
 * second, independent probe rather than trusting one answer.
 */

import type { TrueNASClient } from "./client.js";

/**
 * One dependency as the middleware reports it. Field names and nullability are
 * taken from the `PoolAttachment` schema that `core.get_methods` publishes for
 * `pool.attachments` and `pool.dataset.attachments`, not guessed.
 */
export interface PoolAttachment {
  type: string;
  service: string | null;
  attachments: string[];
}

/** One process holding the target open, per the middleware's own schema. */
export interface ConsumerProcess {
  pid: number;
  name: string;
  service: string | null;
}

/** A probe that could not be run, and why. */
export interface FailedProbe {
  probe: string;
  error: string;
}

export interface ConsumerReport {
  /** The thing asked about, as it was named in the call. */
  target: string;
  attachments: PoolAttachment[];
  processes: ConsumerProcess[];
  /**
   * The middleware answered that the target does not exist.
   *
   * Distinguished from an unavailable probe on purpose. Nothing can depend on
   * a dataset the middleware does not know about, so refusing with "a probe
   * failed" turns every mistyped name into a confusing in-use refusal instead
   * of the honest `[ENOENT]` the call would have produced — and a gate that
   * fires on typos is a gate people route around. Letting it through cannot
   * destroy anything: the destructive call goes to the same namespace that
   * just said the target is not there.
   *
   * ⚠ This includes the datasets `pool.dataset.query` hides (`<pool>/ix-apps`,
   * `<pool>/.system`), which exist in ZFS but not in that namespace —
   * consistent with `dataset_get`, where ENOENT already means ABSENT by
   * documented contract, and safe for the same reason: a method that cannot
   * see the dataset cannot delete it either.
   */
  targetAbsent?: boolean;
  /**
   * ⚠ A probe that failed makes this report INCOMPLETE, and an incomplete
   * report is treated as "in use" rather than "not in use" — see
   * `isInUse()`. An empty list of consumers and an unanswered question look
   * identical in a result and mean opposite things.
   */
  unavailable: FailedProbe[];
}

/**
 * Attachment types that are reported but do NOT by themselves cause a refusal.
 *
 * **Empty by design.** Every attachment refuses, which is the decision this
 * module implements: the caller is told what depends on the target and has to
 * acknowledge it. This set is the one-line narrowing if that proves too noisy
 * in practice — adding `"Snapshot Task"` here would turn the most common
 * attachment into an advisory mention.
 *
 * The measurement that would inform that decision, taken 2026-12-02 on one
 * system of 476 datasets: 421 had no attachment at all, 55 had at least one,
 * and only 25 had an attachment that was *not* a snapshot task. So the strict
 * setting refuses on 11.6% of datasets and the narrowed one on 5.3%. The
 * difference is 30 datasets whose only dependant is a periodic task — which
 * would be left pointing at something that no longer exists, so naming it is
 * not noise even if it need not block.
 */
export const ADVISORY_ATTACHMENT_TYPES: ReadonlySet<string> = new Set<string>();

/** Coerce a middleware array response that may be a single object or null. */
function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined) return [];
  return [value];
}

function toAttachment(raw: unknown): PoolAttachment | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.type !== "string") return undefined;
  return {
    type: r.type,
    service: typeof r.service === "string" ? r.service : null,
    attachments: asArray(r.attachments).filter((a): a is string => typeof a === "string"),
  };
}

/**
 * Project a process record onto pid/name/service.
 *
 * ⚠ **`cmdline` is deliberately dropped, and this is a security decision, not
 * tidiness.** A full command line is free text that can carry a credential
 * passed as an argument, and this server's response filter matches field
 * *names* — it is structurally incapable of redacting a secret embedded in a
 * string. Naming the process is enough to identify what to stop; reproducing
 * its arguments would push unredactable text through a new channel.
 */
function toProcess(raw: unknown): ConsumerProcess | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.pid !== "number") return undefined;
  return {
    pid: r.pid,
    name: typeof r.name === "string" ? r.name : "(unnamed)",
    service: typeof r.service === "string" ? r.service : null,
  };
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Does this error say the target does not exist, as opposed to the probe
 * having failed?
 *
 * Both conditions are required. `[ENOENT]` alone is used by the middleware for
 * several things, so the match also wants the "does not exist" wording that
 * accompanies an unknown dataset — measured verbatim on TrueNAS 27.0:
 * `[ENOENT] None: PoolDataset data-pool/.system does not exist (code 2)`.
 *
 * ⚠ A wording change upstream makes this return false, which routes the error
 * back to the fail-closed path. That is the right direction to be wrong in:
 * the failure mode is a refusal nobody wanted, not a deletion nobody approved.
 */
function saysTargetAbsent(err: unknown): boolean {
  const m = message(err);
  return m.includes("[ENOENT]") && /does not exist/i.test(m);
}

/**
 * What depends on a dataset or zvol.
 *
 * Measured: attachments for a dataset include the dependencies of its
 * DESCENDANTS — asking about `data-pool/apps/litellm` reported the snapshot
 * task belonging to `data-pool/apps/litellm/postgres`. That is the behaviour
 * wanted here, since destroying a parent takes the children with it.
 */
export async function datasetConsumers(
  client: TrueNASClient,
  dataset: string,
): Promise<ConsumerReport> {
  const report: ConsumerReport = { target: dataset, attachments: [], processes: [], unavailable: [] };

  try {
    for (const raw of asArray(await client.call("pool.dataset.attachments", [dataset]))) {
      const a = toAttachment(raw);
      if (a) report.attachments.push(a);
    }
  } catch (err) {
    if (saysTargetAbsent(err)) report.targetAbsent = true;
    else report.unavailable.push({ probe: "pool.dataset.attachments", error: message(err) });
  }

  try {
    for (const raw of asArray(await client.call("pool.dataset.processes", [dataset]))) {
      const p = toProcess(raw);
      if (p) report.processes.push(p);
    }
  } catch (err) {
    if (saysTargetAbsent(err)) report.targetAbsent = true;
    else report.unavailable.push({ probe: "pool.dataset.processes", error: message(err) });
  }

  return report;
}

/**
 * iSCSI extents backed by a zvol — a second, independent probe.
 *
 * ⚠ **Why this exists when `pool.dataset.attachments` is supposed to be the
 * registry.** The attachment probe was verified against live SMB, VM, LXC,
 * Docker and Apps consumers. It was **not** verified against an iSCSI extent,
 * because the test system has none, and "the registry probably covers it" is
 * an assumption with an exported zvol on the other side of it. So extents are
 * also asked about directly, and the two answers are merged.
 *
 * The extent's own fields are matched in both documented forms — `disk`, which
 * carries a `zvol/<pool>/<name>` reference for a device extent, and `path`,
 * which carries a filesystem path for a file extent.
 *
 * ⚠ Scope: this probe's *necessity* is unverified (no extent existed to test
 * against), while its *mechanism* is covered by unit tests with recorded
 * shapes. If it turns out attachments already reports extents, this becomes a
 * duplicate mention rather than a wrong one.
 */
export async function zvolIscsiConsumers(
  client: TrueNASClient,
  dataset: string,
): Promise<{ attachments: PoolAttachment[]; unavailable: FailedProbe[] }> {
  try {
    const extents = asArray(await client.call("iscsi.extent.query", []));
    const names: string[] = [];
    for (const raw of extents) {
      if (!raw || typeof raw !== "object") continue;
      const e = raw as Record<string, unknown>;
      const disk = typeof e.disk === "string" ? e.disk : "";
      const path = typeof e.path === "string" ? e.path : "";
      const refersToTarget =
        disk === `zvol/${dataset}` ||
        disk === dataset ||
        path === `/dev/zvol/${dataset}` ||
        path === `/mnt/${dataset}` ||
        disk.startsWith(`zvol/${dataset}/`) ||
        path.startsWith(`/mnt/${dataset}/`);
      if (!refersToTarget) continue;
      const label = typeof e.name === "string" ? e.name : `extent ${String(e.id ?? "?")}`;
      names.push(label);
    }
    if (names.length === 0) return { attachments: [], unavailable: [] };
    return {
      attachments: [{ type: "iSCSI Extent", service: "iscsitarget", attachments: names }],
      unavailable: [],
    };
  } catch (err) {
    return { attachments: [], unavailable: [{ probe: "iscsi.extent.query", error: message(err) }] };
  }
}

/** What depends on a whole pool. */
export async function poolConsumers(
  client: TrueNASClient,
  poolId: number,
  poolLabel: string,
): Promise<ConsumerReport> {
  const report: ConsumerReport = { target: poolLabel, attachments: [], processes: [], unavailable: [] };

  try {
    for (const raw of asArray(await client.call("pool.attachments", [poolId]))) {
      const a = toAttachment(raw);
      if (a) report.attachments.push(a);
    }
  } catch (err) {
    if (saysTargetAbsent(err)) report.targetAbsent = true;
    else report.unavailable.push({ probe: "pool.attachments", error: message(err) });
  }

  try {
    for (const raw of asArray(await client.call("pool.processes", [poolId]))) {
      const p = toProcess(raw);
      if (p) report.processes.push(p);
    }
  } catch (err) {
    if (saysTargetAbsent(err)) report.targetAbsent = true;
    else report.unavailable.push({ probe: "pool.processes", error: message(err) });
  }

  return report;
}

/** Attachments that cause a refusal rather than just a mention. */
export function blockingAttachments(report: ConsumerReport): PoolAttachment[] {
  return report.attachments.filter((a) => !ADVISORY_ATTACHMENT_TYPES.has(a.type));
}

/**
 * Whether the target should be treated as in use.
 *
 * ⚠ **An unanswered probe counts as in use.** This is the fail-closed half,
 * and it is the opposite of what reads naturally: a middleware error leaves
 * `attachments` empty, which looks exactly like "nothing depends on this".
 * Emptiness is not evidence of absence when the question was never answered.
 */
export function isInUse(report: ConsumerReport): boolean {
  // A target the middleware does not know about cannot be in use, and the
  // destructive call will say so in its own words. Still ORed against the
  // positive findings below rather than returned early: if a probe somehow
  // reported both an absence and a dependant, the dependant wins.
  if (
    report.targetAbsent === true &&
    report.attachments.length === 0 &&
    report.processes.length === 0
  ) {
    return false;
  }
  return (
    blockingAttachments(report).length > 0 ||
    report.processes.length > 0 ||
    report.unavailable.length > 0
  );
}

/** Human-readable lines naming every consumer found. */
export function describeConsumers(report: ConsumerReport): string[] {
  const lines: string[] = [];

  if (report.attachments.length > 0) {
    lines.push("Dependencies the TrueNAS middleware reports for this target:");
    for (const a of report.attachments) {
      const svc = a.service ? ` (service: ${a.service})` : "";
      const advisory = ADVISORY_ATTACHMENT_TYPES.has(a.type) ? " [advisory]" : "";
      const items = a.attachments.length > 0 ? a.attachments.join(", ") : "(no identifiers reported)";
      lines.push(`  ${a.type}${svc}${advisory} — ${items}`);
    }
    lines.push("");
  }

  if (report.processes.length > 0) {
    lines.push(`Processes currently holding it open (${report.processes.length}):`);
    for (const p of report.processes) {
      lines.push(`  pid ${p.pid}  ${p.name}${p.service ? `  (service: ${p.service})` : ""}`);
    }
    lines.push(
      "  (command lines are deliberately not reported: they are free text that can carry a",
      "   credential, and this server's response filter matches field names, not values.)",
      "",
    );
  }

  if (report.unavailable.length > 0) {
    lines.push("⚠ This report is INCOMPLETE — a dependency probe failed:");
    for (const u of report.unavailable) lines.push(`  ${u.probe}: ${u.error}`);
    lines.push(
      "  A failed probe is treated as 'in use'. An empty consumer list and an unanswered",
      "  question look identical here and mean opposite things, so this refuses rather than",
      "  guessing the reassuring answer.",
      "",
    );
  }

  if (lines.length === 0) lines.push("(no consumers reported)");
  return lines;
}

/**
 * The refusal text for an in-use target.
 *
 * `ackParam` is the per-action parameter that overrides it. The override is
 * always a *named* parameter rather than a generic force flag, so a caller
 * cannot acknowledge a class of hazard it never read about.
 */
export function consumerRefusal(opts: {
  action: string;
  target: string;
  what: string;
  report: ConsumerReport;
  ackParam: string;
  consequence: string[];
}): string {
  const { action, target, what, report, ackParam, consequence } = opts;
  const blocking = blockingAttachments(report);
  const count = blocking.length + report.processes.length;

  return [
    `REFUSED: ${action} on ${what} "${target}", which ${count > 0 ? `${count} other thing(s) depend on` : "could not be shown to be unused"}.`,
    "",
    ...describeConsumers(report),
    ...(consequence.length > 0 ? [...consequence, ""] : []),
    "What to do instead, in order:",
    "  1. Read the list above. Each entry is something that will break, keep a stale",
    "     reference, or lose its backing store when this completes.",
    "  2. Remove or repoint each dependency through its own action — delete the share,",
    "     detach the device from the VM, delete the periodic task — so that every",
    "     teardown is a decision somebody made and can be seen in an audit log.",
    "  3. Re-run this action. With the dependencies gone the refusal does not fire,",
    "     which is the evidence that nothing was left behind.",
    "",
    `If proceeding WITH those dependencies in place is genuinely the intent, pass`,
    `${ackParam}: true alongside the confirmation you already supplied.`,
    "",
    "⚠ Do not set that flag on the strength of this message. It is an acknowledgement",
    "that somebody read the list above and accepted every item on it — which is a",
    "decision for whoever owns the data, not for the agent relaying the request.",
  ].join("\n");
}

/**
 * Disk membership: which pool (or the boot pool) claims a device.
 *
 * ⚠ **`disk.query` has a `pool` field and it cannot be trusted for this.**
 * Measured 2026-12-02 on a system with two imported pools and 12 disks: every
 * single record reported `pool: null`, including the ten disks that are pool
 * members. A guard built on that field would have been green, trivial, and
 * wrong on every disk it was supposed to protect — the exact shape of a check
 * that passes by not working.
 *
 * `pool.get_disks` with a null id returns the device names of every pool's
 * members in one call, and `boot.get_disks` returns the boot devices. Both are
 * derived from the pools themselves, which is the thing the question is about.
 */
export async function diskMembership(
  client: TrueNASClient,
): Promise<{ poolMembers: Set<string>; bootMembers: Set<string>; unavailable: FailedProbe[] }> {
  const poolMembers = new Set<string>();
  const bootMembers = new Set<string>();
  const unavailable: FailedProbe[] = [];

  try {
    for (const d of asArray(await client.call("pool.get_disks", [null]))) {
      if (typeof d === "string") poolMembers.add(d);
    }
  } catch (err) {
    unavailable.push({ probe: "pool.get_disks", error: message(err) });
  }

  try {
    for (const d of asArray(await client.call("boot.get_disks", []))) {
      if (typeof d === "string") bootMembers.add(d);
    }
  } catch (err) {
    unavailable.push({ probe: "boot.get_disks", error: message(err) });
  }

  return { poolMembers, bootMembers, unavailable };
}

/**
 * Which pool a specific member device belongs to, for naming it in a refusal.
 * Returns undefined when the device is not a member of any pool.
 */
export async function owningPool(
  client: TrueNASClient,
  device: string,
): Promise<string | undefined> {
  try {
    const pools = asArray(await client.call("pool.query", []));
    for (const raw of pools) {
      if (!raw || typeof raw !== "object") continue;
      const p = raw as Record<string, unknown>;
      if (typeof p.id !== "number") continue;
      const disks = asArray(await client.call("pool.get_disks", [p.id]));
      if (disks.some((d) => d === device)) {
        return typeof p.name === "string" ? p.name : `pool ${p.id}`;
      }
    }
  } catch {
    // Naming the pool is a courtesy on top of the refusal, which has already
    // been decided by `diskMembership`. A failure here must not turn a refusal
    // into an execution, so it is swallowed and the refusal says "a pool".
    return undefined;
  }
  return undefined;
}
