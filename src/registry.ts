/**
 * Tool Registry — captures tool definitions from modules and organizes them
 * into categories for hierarchical discovery via a single MCP tool.
 *
 * Safety enforcement is centralized here:
 * - Tier 0 actions are silently dropped at registration time
 * - Tier 1/2 confirm gates are checked before handler dispatch
 * - Runtime Zod validation wraps every handler
 */

import { z } from "zod";
import { ACTION_TIERS, SafetyTier, BLOCKED_ACTIONS, getActionTier } from "./safety.js";
import { isReadAction } from "./access.js";
import type { Logger } from "./logger.js";
import { checkCall as fenceCheckCall, filterResult as fenceFilterResult, type Fence } from "./fence.js";
import {
  capResponseText,
  DEFAULT_MAX_RESPONSE_BYTES,
  filterSensitiveFields,
  RESPONSE_CAP_EXEMPT,
  scrubSecretValues,
} from "./filters.js";
import {
  describeVerdict,
  driftShouldRefuse,
  issueConfirmToken,
  tokenInstructions,
  UNBOUND_APPROVAL_NOTE,
  verifyConfirmToken,
  type FingerprintState,
  type StateBinder,
  type StateReadResult,
  describeUnbindable,
  describeUnreadableState,
  hasDeclineFor,
  lookupDecline,
  recordDecline,
  declinedAgainText,
} from "./confirmation.js";
import { declinedText, elicitedApprovalNote, type Approver } from "./approval.js";

/**
 * Filter an MCP tool result before returning it to the client.
 *
 * Handlers serialize their payload into `content[].text` via `JSON.stringify`
 * BEFORE the registry sees it, so running `filterSensitiveFields` over the
 * envelope object is a no-op for the payload — the sensitive keys live inside
 * an opaque text string, not as object keys. (Resource reads avoid this because
 * they filter the raw data before stringifying.) Re-parse each JSON text block,
 * filter the parsed data, and re-serialize with the same 2-space formatting.
 * Non-JSON text (e.g. confirm-gate warnings) and non-envelope returns are left
 * to a direct filter pass.
 */
function filterToolResult(result: unknown, action: string, maxBytes: number): unknown {
  if (
    result &&
    typeof result === "object" &&
    Array.isArray((result as { content?: unknown }).content)
  ) {
    const envelope = result as { content: unknown[]; [key: string]: unknown };
    // Set when any block trips the cap, so the envelope below can say so on
    // `isError` instead of leaving a machine caller to recognise prose.
    let withheld: { bytes: number; limit: number } | undefined;
    const content = envelope.content.map((item) => {
      if (
        item &&
        typeof item === "object" &&
        (item as { type?: unknown }).type === "text" &&
        typeof (item as { text?: unknown }).text === "string"
      ) {
        const textItem = item as { type: "text"; text: string; [key: string]: unknown };
        const filtered = filterJsonText(textItem.text);
        // The cap is applied per text block, after filtering and scrubbing.
        // Exempt actions keep their own budget — see RESPONSE_CAP_EXEMPT.
        if (RESPONSE_CAP_EXEMPT.has(action)) {
          return { ...textItem, text: filtered };
        }
        const capped = capResponseText(filtered, maxBytes);
        if (capped.withheld) {
          // First withhold wins. A result with several over-cap blocks is one
          // failed call, not several, and the first block's numbers are the
          // ones a caller reading top-down will act on.
          withheld ??= { bytes: capped.bytes, limit: capped.limit };
        }
        return { ...textItem, text: capped.text };
      }
      return item;
    });
    if (withheld) {
      // `isError: true` because THE CALLER GOT NO DATA. The refusal is
      // deliberate and the server is healthy, which is why this read as a
      // success for six days — but "the server is fine" and "your call
      // returned what you asked for" are different claims, and only the
      // second one is what an absent `isError` asserts. A non-interactive
      // caller has no other way to tell refusal text from data: one such
      // caller JSON-decoded this response, failed on the `R` of
      // `RESPONSE WITHHELD`, and could only report its check NOT ASSESSED.
      //
      // `structuredContent` mirrors the gateway's own shape for exactly this
      // problem (`backend_unavailable`), so a client that already branches on
      // `code` needs no new parsing to branch on this.
      return {
        ...envelope,
        content,
        isError: true,
        structuredContent: {
          code: "response_withheld",
          action,
          bytes: withheld.bytes,
          limit: withheld.limit,
        },
      };
    }
    return { ...envelope, content };
  }
  // Non-envelope return (defensive — current handlers always wrap in content).
  return filterSensitiveFields(result);
}

/**
 * Parse `text` as JSON, filter sensitive fields from the parsed structure, and
 * re-serialize with the same 2-space indentation handlers use. Plain text
 * (warnings, messages) and non-object JSON (bare strings/numbers — nothing to
 * redact) are returned unchanged.
 */
function filterJsonText(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // NOT a pass-through any more. Plain text is where a middleware error
    // message lands — including one quoting the arguments that caused it — and
    // the field-name filter can never reach inside a string. This is the one
    // place that text can be scrubbed at all.
    return scrubSecretValues(text).text;
  }
  if (parsed === null || typeof parsed !== "object") {
    // A bare JSON string or number. `filterSensitiveFields` scrubs a string
    // leaf, so route it through rather than returning it untouched.
    const filtered = filterSensitiveFields(parsed);
    return typeof filtered === "string" && filtered !== parsed
      ? JSON.stringify(filtered)
      : text;
  }
  return JSON.stringify(filterSensitiveFields(parsed), null, 2);
}

export interface CapturedTool {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  handler: (params: Record<string, unknown>) => Promise<unknown>;
  category: string;
  tier: SafetyTier;
}

export interface ParamInfo {
  name: string;
  required: boolean;
  description: string;
  /**
   * True when `description` was cut by the listing budget, so the summary
   * listing can mark it and point the caller at detail mode. Always false
   * when extracted with `{ truncate: false }`.
   */
  truncated: boolean;
}

/**
 * Appended in place of the elided tail of a cut parameter description.
 *
 * Deliberately the same length as the `...` it replaced, so the summary
 * listing's token cost is unchanged — the signal that more text exists is
 * carried by this marker plus ONE header line per listing, never by a
 * per-parameter sentence.
 */
export const TRUNCATION_MARKER = "[+]";

/**
 * Character budget for a parameter description in the SUMMARY listing.
 *
 * This limit is the reason detail mode exists: 15 descriptions registry-wide
 * are longer than it, including live safety caveats, and the summary listing
 * is the only channel a single-dispatcher server has for per-action
 * parameters. The budget stays — it is what keeps discovery cheap — and
 * `describeActions()` is the uncapped channel beside it.
 */
export const DESCRIPTION_BUDGET = 100;

const CATEGORIES: Record<string, string> = {
  system: "System info, configuration, services, mail, API keys, NTP, and job lookup",
  storage: "Storage pools, datasets, snapshots, and periodic snapshot tasks",
  sharing: "File sharing — SMB/CIFS, NFS exports, and iSCSI (targets, extents, portals, initiators)",
  network: "Network interfaces, global config, static routes, IPMI, and staged change management",
  account: "User accounts, groups, and privilege/role management",
  disk: "Physical disks, SMART tests, and temperature monitoring",
  vm: "Virtual machines and VM devices (disk, NIC, display, PCI, etc.)",
  app: "Applications (Docker containers) and container runtime configuration",
  update: "System updates, boot environments, and boot pool management",
  certificate: "TLS certificates, ACME/Let's Encrypt, and DNS authenticators",
  alert: "System alerts and alert notification services (Slack, email, PagerDuty, etc.)",
  data_protection: "Replication, cloud sync, cloud backup, cron jobs, rsync, init/shutdown scripts, and SSH credentials",
  filesystem: "Filesystem operations — read/write file content, stat, listdir, mkdir, permissions, ACLs, and ownership",
  reporting: "System metrics — reporting config, available graphs, and time-series data",
  directory: "Directory services (Active Directory, LDAP) and Kerberos",
  service_config: "Service-specific configs — SSH, FTP, SNMP, UPS, and system tunables",
  audit: "Audit logs, audit configuration, and system security",
};

export interface ToolRegistryOptions {
  /**
   * Register ONLY actions that read — tier 3 AND classified read in
   * `access.ts`. Everything else is dropped at registration, exactly as tier 0
   * already is — see `readOnly` below.
   */
  readOnly?: boolean;
  /**
   * Structured logger. Supplied so a refused write can be reported with the
   * parameter NAMES the caller sent, which is the only way to find out who is
   * sending them without asking every caller.
   */
  logger?: Logger;
  /**
   * Reads the live state a warning should be bound to, for the few actions
   * that have a hook. Injected rather than built here so this file stays free
   * of any TrueNAS client or middleware method name — the whole point of
   * `safety.ts` being pure data and this being pure enforcement.
   */
  stateBinder?: StateBinder;
  /**
   * Asks a person for approval when the client can reach one. Normally
   * attached by `createMcpServer` via `setApprover`; accepted here so a test
   * can supply a fake.
   */
  approver?: Approver;
  /**
   * Ceiling on a single response's text, in bytes. `0` disables the cap.
   * Defaults to `DEFAULT_MAX_RESPONSE_BYTES`.
   */
  maxResponseBytes?: number;
  /**
   * Limit this process to a set of datasets. Absent means NO fence, and every
   * path through `execute` behaves exactly as it did before the fence existed
   * — see `src/fence.ts`. Only ever set on a separately-registered backend.
   */
  fence?: Fence;
}

/**
 * A refusal from `execute` that never reached a handler.
 *
 * **`code` exists so a caller can tell them apart without reading the
 * sentence**, because the fix differs per case: a wrong action name is fixed by
 * discovery, an unknown or invalid parameter by re-reading the schema, and a
 * read-only refusal
 * is not fixable by the caller at all — only by the operator restarting the
 * server. `mcp-adapter` promotes this shape to `isError: true` plus
 * `structuredContent`, and the code is carried in BOTH the text payload and
 * the marker, from this one object, so the two cannot disagree.
 *
 * The adapter keys on the CODE, not on the presence of `error`. `job_list`
 * legitimately returns an `error` field per job, and this repo has already
 * shipped one bug from treating `error`-anywhere as a failure.
 */
export interface ActionRefusal {
  error: string;
  code:
    | "read_only_withheld"
    | "unknown_category"
    | "unknown_action"
    | "wrong_category"
    | "validation_failed"
    | "unknown_parameter";
  /**
   * Parameter names the caller sent that the action does not declare, and the
   * ones it does. Present only on `unknown_parameter`.
   *
   * ⚠ `rejected` is CALLER-CONTROLLED TEXT. It is bounded and scrubbed by
   * `summariseKeys()` before it reaches a reply or a log line, because it
   * travels into both.
   */
  rejected?: string[];
  accepted?: string[];
}

/**
 * The parameters a recorded decline is keyed on.
 *
 * A decline is remembered against the question a person was actually asked. The
 * wrapper's own control fields are not part of that question, and neither is a
 * key the action does not declare — either would make two identical questions
 * hash differently and lose the record.
 */
export function declineKeyParams(
  schema: Record<string, unknown>,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (k === "reason" || k === "confirm" || k === "confirm_token" || k === "detail") continue;
    if (!Object.prototype.hasOwnProperty.call(schema, k)) continue;
    out[k] = v;
  }
  return out;
}

/** Most rejected names reported back, and the longest any one of them may be. */
const MAX_REPORTED_KEYS = 10;
const MAX_KEY_LENGTH = 64;

/**
 * Bound and scrub caller-supplied parameter names before they are echoed.
 *
 * ⚠ These names come from the CALLER and travel into two places that are not
 * the caller's: a refusal message a person reads, and a structured log line.
 * Unbounded, a caller could push an arbitrary volume of arbitrary bytes into
 * both — including newlines and terminal escapes, which in a log line can forge
 * a second entry. So: control characters stripped, each name capped, the list
 * capped, and the overflow counted rather than listed.
 */
export function summariseKeys(keys: string[]): string[] {
  const scrubbed = keys.map((k) => {
    // eslint-disable-next-line no-control-regex
    const clean = k.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
    return clean.length > MAX_KEY_LENGTH ? `${clean.slice(0, MAX_KEY_LENGTH)}…` : clean;
  });
  if (scrubbed.length <= MAX_REPORTED_KEYS) return scrubbed;
  const shown = scrubbed.slice(0, MAX_REPORTED_KEYS);
  return [...shown, `(and ${scrubbed.length - MAX_REPORTED_KEYS} more)`];
}

/**
 * An envelope refusal: no data, deliberately, and not answerable by re-calling.
 *
 * The `{ error }` family is promoted to an error result at the SDK boundary
 * (`ActionRefusal`). These refusals already carry MCP content, so they are
 * built as error results HERE instead — one helper rather than three literals,
 * so the flag, the code and the text are set together or not at all.
 *
 * Same discriminator as the rest: *does re-calling as instructed yield the
 * data?* A decline says explicitly not to re-send with `confirm: true`, so it
 * does not. The confirm-gate warning and REASON REQUIRED say exactly the
 * opposite — re-call as told and you get your answer — and that is why they
 * are still successes and are not built with this.
 */
function envelopeRefusal(
  code: "approval_declined" | "approval_declined_remembered",
  action: string,
  text: string,
  extra: Record<string, unknown> = {},
): { content: Array<{ type: "text"; text: string }>; isError: true; structuredContent: Record<string, unknown> } {
  return {
    content: [{ type: "text", text }],
    isError: true,
    structuredContent: { code, action, ...extra },
  };
}

export class ToolRegistry {
  tools = new Map<string, CapturedTool>();

  /**
   * Read-only mode: the whole write surface is removed at registration rather
   * than refused at dispatch.
   *
   * **Why registration and not a dispatch check.** A gate that refuses at
   * call time still advertises the action, so a model discovers
   * `dataset_delete`, plans around it, and learns only on the attempt that it
   * was never available — and a dispatch check is one `if` away from being
   * bypassed by the next handler that forgets it. Dropping at registration is
   * the same mechanism tier 0 already uses, for the same reason: the strongest
   * statement about an action is that it does not exist in this process.
   *
   * This is NOT the per-caller policy engine the architecture deliberately
   * refuses to be. It varies nothing per caller: the flag is a property of the
   * whole process, chosen by whoever started it, and every client of that
   * process sees the identical surface. Narrowing what one agent may do
   * remains the gateway's job, via per-token RBAC.
   */
  readonly readOnly: boolean;

  /**
   * Actions withheld BECAUSE read-only mode is on — tiers 1 and 2 only.
   *
   * Kept so `execute()` can say "withheld by read-only mode" instead of
   * "unknown action". The distinction is the whole point: an agent told an
   * action does not exist will conclude this server cannot do it and stop
   * asking, which is a false conclusion about the server and a confusing one
   * for the operator who turned the flag on.
   *
   * Tier 0 actions are deliberately NOT recorded here. They are not
   * discoverable in any mode and never have been; naming them in a refusal
   * would make them discoverable through the refusal.
   */
  readonly withheldByReadOnly = new Set<string>();

  /** See `ToolRegistryOptions.stateBinder`. */
  private readonly stateBinder?: StateBinder;

  /** See `ToolRegistryOptions.logger`. */
  private readonly logger?: Logger;

  /**
   * Asks a person, when one is reachable. Absent in every unit test and in any
   * embedding that does not build an MCP server, and absence means "no human",
   * which is the pre-elicitation behaviour exactly.
   */
  private approver?: Approver;

  /** See `ToolRegistryOptions.maxResponseBytes`. */
  readonly maxResponseBytes: number;

  /** See `ToolRegistryOptions.fence`. Absent on every ordinary deployment. */
  readonly fence?: Fence;

  constructor(options: ToolRegistryOptions = {}) {
    this.maxResponseBytes =
      options.maxResponseBytes === undefined
        ? DEFAULT_MAX_RESPONSE_BYTES
        : options.maxResponseBytes;
    this.readOnly = options.readOnly === true;
    this.logger = options.logger;
    this.stateBinder = options.stateBinder;
    this.approver = options.approver;
    this.fence = options.fence;
  }

  /**
   * Attach the approver after construction.
   *
   * Needed because the approver requires the MCP server and the registry is
   * built before it — the registry needs the TrueNAS client, which the server
   * knows nothing about. A setter rather than a rebuild so there is exactly one
   * registry and one tier map in the process.
   */
  setApprover(approver: Approver): void {
    this.approver = approver;
  }

  /**
   * Read the live state for an action, or undefined when it has no hook or the
   * read failed.
   *
   * A failure here must NOT stop the action. The warning is the primary
   * product of this path, and a dependency probe that errors is not a reason
   * to withhold the warning text an approver needs — the in-use refusals in
   * the handlers are what fail closed on unreadable state, and they do it
   * before anything executes. Here, the consequence of a failed read is only
   * that the approval is not state-bound, which is the pre-existing behaviour.
   */
  private async readState(
    action: string,
    params: Record<string, unknown>,
  ): Promise<StateReadResult> {
    if (!this.stateBinder?.covers(action)) return { kind: "no-hook" };
    try {
      return await this.stateBinder.read(action, params);
    } catch (err) {
      // Reported as `unreadable`, NOT as `no-hook`. Mapping a hook's own
      // failure onto "this action has no hook" is how the #86 ambiguity would
      // come straight back one layer up: the caller would again be unable to
      // tell a fault from the normal path.
      return { kind: "unreadable", detail: (err as Error).message };
    }
  }

  /** Called by existing register() functions in place of McpServer.tool() */
  tool(
    name: string,
    description: string,
    schema: Record<string, unknown>,
    handler: (params: Record<string, unknown>) => Promise<unknown>
  ): void {
    // Tier 0: silently drop blocked actions — they are never registered
    if (BLOCKED_ACTIONS.has(name)) return;

    // Fail-closed: refuse to register unclassified actions
    const tier = getActionTier(name);
    if (tier === undefined) return;

    // Read-only: withhold everything that changes anything, at ANY tier.
    //
    // This used to withhold tiers 1 and 2 and register all of tier 3, which is
    // not a read-only surface: tier 3 carries actions that stop an app, update a
    // dataset, create a snapshot or a VM, start a scrub and send mail. The test
    // is now what the action DOES, read from `ACTION_ACCESS`, and an action
    // absent from that table counts as a write — so an action added later is
    // withheld until somebody classifies it, rather than registered until
    // somebody notices.
    // Both tests, deliberately: tier 3 AND classified read. The intersection is
    // strictly narrower than either, so neither a new tier nor an unclassified
    // action can widen what read-only registers.
    if (this.readOnly && (tier !== SafetyTier.Open || !isReadAction(name))) {
      this.withheldByReadOnly.add(name);
      return;
    }

    const category = categorize(name);
    this.tools.set(name, { name, description, schema, handler, category, tier });
  }

  /** Names of the actions this process actually registered. */
  registeredActionNames(): string[] {
    return [...this.tools.keys()];
  }

  /** List all categories with descriptions and tool counts */
  listCategories(): string {
    const counts = new Map<string, number>();
    for (const tool of this.tools.values()) {
      counts.set(tool.category, (counts.get(tool.category) || 0) + 1);
    }

    const lines: string[] = [
      `TrueNAS MCP — ${this.tools.size} tools across ${counts.size} categories\n`,
      "Call with a category to see available actions, or with category + action + params to execute.",
      "Not sure what release the target system runs? system_version (category system) reports it — API behavior differs across TrueNAS major versions.\n",
    ];

    // Stated up front, because the alternative is a caller reasoning about a
    // surface it cannot see the shape of. Without this line the only evidence
    // of read-only mode is an absence, and an absence reads as "this server
    // cannot do that" rather than "this server was started without it".
    if (this.readOnly) {
      lines.push(
        `READ-ONLY MODE is active. ${this.withheldByReadOnly.size} actions that change something were withheld at startup and cannot be executed by this process — no confirmation, reason or retry will reach them. Only actions that read are registered. To use the full surface, the operator must restart this server without --read-only (TRUENAS_READ_ONLY).\n`,
      );
    }

    lines.push("Categories:");

    for (const [cat, desc] of Object.entries(CATEGORIES)) {
      const count = counts.get(cat);
      if (count) {
        lines.push(`  ${cat} (${count} actions) — ${desc}`);
      }
    }

    return lines.join("\n");
  }

  /** List all actions in a category with their params */
  listActions(category: string): string {
    const catDesc = CATEGORIES[category];
    if (!catDesc) {
      const available = Object.keys(CATEGORIES).join(", ");
      return `Unknown category "${category}". Available categories: ${available}`;
    }

    const actions = [...this.tools.values()].filter((t) => t.category === category);
    if (actions.length === 0) {
      // A real category with nothing in it is almost always read-only mode
      // having taken all of it (e.g. every `update` action changes state).
      // Reporting a bare "no actions" would be true and misleading.
      if (this.readOnly) {
        return (
          `No actions available in category "${category}" — READ-ONLY MODE is active and every action in ` +
          `this category changes something, so none were registered. Read-only withheld ` +
          `${this.withheldByReadOnly.size} actions in total at startup. This is a startup choice, not a ` +
          `limitation of the category: restart without --read-only (TRUENAS_READ_ONLY) to use them.`
        );
      }
      return `No actions found in category "${category}".`;
    }

    // Rendered first so the header can state whether anything was cut. One
    // line per listing, only when it is true — never a per-parameter note.
    const body: string[] = [];
    let anyTruncated = false;

    for (const action of actions) {
      // Tier tag now makes the destructive marker explicit — mirrors the
      // tool-level destructiveHint annotation. Tier 3 (no tag) is implicitly
      // non-destructive.
      const tierTag =
        action.tier === SafetyTier.ConfirmWithReason ? " [destructive: requires confirm + reason]" :
        action.tier === SafetyTier.Confirm ? " [destructive: requires confirm]" : "";
      body.push(`  ${action.name}${tierTag} — ${action.description}`);
      const params = extractParams(action.schema);
      if (params.some((p) => p.truncated)) anyTruncated = true;
      if (params.length > 0) {
        const required = params.filter((p) => p.required);
        const optional = params.filter((p) => !p.required);
        if (required.length > 0) {
          body.push(
            `    Required: ${required.map((p) => `${p.name}${p.description ? ` (${p.description})` : ""}`).join(", ")}`
          );
        }
        if (optional.length > 0) {
          body.push(
            `    Optional: ${optional.map((p) => `${p.name}${p.description ? ` (${p.description})` : ""}`).join(", ")}`
          );
        }
      }
    }

    const lines: string[] = [
      `Category: ${category} — ${catDesc}\n`,
      `${actions.length} available actions:\n`,
    ];
    if (anyTruncated) {
      lines.push(
        `A parameter description ending ${TRUNCATION_MARKER} is cut short here. For the full text, call again with detail: true (add action: "<name>" for one action).\n`,
      );
    }
    lines.push(...body);

    return lines.join("\n");
  }

  /**
   * Detail mode — the uncapped companion to `listActions()`.
   *
   * Returns every parameter description verbatim from the registered Zod
   * schema, with no character budget. Opt-in precisely because it is not
   * cheap: the summary listing stays the default so discovery cost is
   * unchanged for callers that do not ask for this.
   *
   * With `action` omitted, covers the whole category — which is what makes
   * this agnostic rather than a hand-maintained list of "actions worth
   * describing". Every action is reachable; none is special-cased.
   */
  describeActions(category: string, action?: string): string {
    const catDesc = CATEGORIES[category];
    if (!catDesc) {
      const available = Object.keys(CATEGORIES).join(", ");
      return `Unknown category "${category}". Available categories: ${available}`;
    }

    const inCategory = [...this.tools.values()].filter((t) => t.category === category);
    if (inCategory.length === 0) {
      if (this.readOnly) {
        return (
          `No actions available in category "${category}" — READ-ONLY MODE is active and every action in ` +
          `this category changes system state, so none were registered.`
        );
      }
      return `No actions found in category "${category}".`;
    }

    let actions = inCategory;
    if (action) {
      actions = inCategory.filter((t) => t.name === action);
      if (actions.length === 0) {
        const tool = this.tools.get(action);
        if (tool) {
          return `Action "${action}" belongs to category "${tool.category}", not "${category}". Use category "${tool.category}" instead.`;
        }
        const names = inCategory.map((t) => t.name).join(", ");
        return `Unknown action "${action}" in category "${category}". Available: ${names}`;
      }
    }

    const lines: string[] = [
      `Category: ${category} — ${catDesc}`,
      `Detail mode — full parameter descriptions, nothing truncated.`,
      `${actions.length} action${actions.length === 1 ? "" : "s"}:\n`,
    ];

    for (const t of actions) {
      const tierTag =
        t.tier === SafetyTier.ConfirmWithReason ? " [destructive: requires confirm + reason]" :
        t.tier === SafetyTier.Confirm ? " [destructive: requires confirm]" : "";
      lines.push(`  ${t.name}${tierTag}`);
      lines.push(`    ${t.description}`);
      const params = extractParams(t.schema, { truncate: false });
      if (params.length === 0) {
        lines.push(`    (no parameters)`);
      } else {
        lines.push(`    Parameters:`);
        for (const p of params) {
          lines.push(`      ${p.name} (${p.required ? "required" : "optional"})`);
          if (p.description) lines.push(`        ${p.description}`);
        }
      }
      lines.push("");
    }

    return lines.join("\n").trimEnd();
  }

  /**
   * The warning text for an unconfirmed destructive action.
   *
   * Extracted so that the text put in front of a person and the text
   * returned to a caller are **the same string**, not two renderings that can
   * drift. The thing a human approves must be the thing the handshake would
   * have described.
   */
  private buildWarning(
    tool: CapturedTool,
    action: string,
    params: Record<string, unknown>,
    read: StateReadResult,
    requireReason: boolean,
  ): string {
    const paramSummary = Object.entries(params)
      .filter(([k]) => k !== "confirm" && k !== "reason" && k !== "confirm_token")
      .map(([k, v]) => `  ${k}: ${JSON.stringify(v)}`)
      .join("\n");

    return [
      requireReason ? `⚠ HIGH-RISK OPERATION: ${action}` : `⚠ DESTRUCTIVE OPERATION: ${action}`,
      "",
      tool.description,
      "",
      `Parameters:\n${paramSummary || "  (none)"}`,
      "",
      // Three distinct renderings where there used to be two (#86). The one
      // that was missing is the middle one: an action that HAS a hook whose
      // target was not named. It previously rendered as the `no-hook` case,
      // which is the normal path for ~274 actions — so the signal and the
      // silence were the same string.
      ...(read.kind === "state" ? [...read.state.summary, ""] : []),
      ...(read.kind === "unbindable"
        ? [...describeUnbindable(action, read.parameter, read.reason), ""]
        : []),
      ...(read.kind === "unreadable"
        ? [...describeUnreadableState(action, read.detail), ""]
        : []),
      requireReason
        ? `This is a tier 1 action — it may be irreversible or have high blast radius.`
        : `This action modifies system state and may not be easily reversible.`,
      `To proceed, the user must explicitly approve. Then call again with:`,
      `  confirm: true`,
      ...(requireReason ? [`  reason: "explanation of why this operation is needed"`] : []),
      ...(read.kind === "state"
        ? ["", ...tokenInstructions(issueConfirmToken(action, params, read.state))]
        : []),
    ].join("\n");
  }

  /**
   * Narrow a list action's rows to the fence, if there is one.
   *
   * Separate from `checkCall` because the params check CANNOT bound a list:
   * `dataset_list`'s filter is a pool name applied client-side over an
   * unfiltered `pool.dataset.query`, and `snapshot_list`'s server filter is an
   * equality that cannot express "under the prefix". Both are optional, and
   * absent means everything. This is the half that makes "lists return nothing
   * from outside" true.
   *
   * Runs BEFORE `filterToolResult`, so the rows dropped here are never
   * measured against the response cap and never scrubbed — there is no point
   * spending either on rows that are not going to be returned, and a fenced
   * list that over-ran the cap because of rows it was about to discard would
   * be withheld for the wrong reason.
   */
  private applyFence(action: string, result: unknown): unknown {
    if (!this.fence) return result;
    return fenceFilterResult(this.fence, action, result);
  }

  /** Execute an action with safety tier enforcement and parameter validation */
  async execute(
    category: string,
    action: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    // ── THE DATASET FENCE ──────────────────────────────────────────────────
    //
    // FIRST, before everything: before the read-only check, before the
    // decline lookup, before the tier gates, and — the load-bearing one —
    // before `readState()`. The fingerprint probes read LIVE STATE USING THE
    // CALLER'S DATASET, so a dataset outside the fence must not even be
    // probed, never mind acted on. A gate placed after any of those would
    // leak the existence and shape of production datasets through a refusal.
    //
    // It is also placed above the unknown-action and wrong-category paths
    // on purpose. Those replies ENUMERATE the registered actions of a
    // category, which on a fenced backend would describe a surface the caller
    // cannot reach; the fence refuses first and names only what it permits.
    //
    // With no fence configured this is one undefined check and nothing else.
    if (this.fence) {
      const refusal = fenceCheckCall(this.fence, action, params);
      if (refusal) return refusal;
    }

    const tool = this.tools.get(action);

    // Checked BEFORE the unknown-action path. A withheld action is not an
    // unknown one, and saying so is the difference between "this server cannot
    // do that" (false, and a caller stops asking) and "this process was
    // started read-only" (true, and actionable by the operator).
    if (!tool && this.withheldByReadOnly.has(action)) {
      return {
        error:
          `REFUSED: "${action}" is withheld because this server is running in READ-ONLY MODE. ` +
          `It is a state-changing action and was not registered at startup, so it cannot be executed ` +
          `by this process — confirm, reason and retries all make no difference. The action exists and ` +
          `is supported; it is this deployment that is read-only. Only the operator can change that, ` +
          `by restarting without --read-only (TRUENAS_READ_ONLY). Do not report this as an unsupported ` +
          `or missing feature.`,
        code: "read_only_withheld",
      };
    }

    if (!tool) {
      // Unknown category first — otherwise the "Available:" list below is
      // built from a category filter that matches nothing and renders empty.
      if (!CATEGORIES[category]) {
        const available = Object.keys(CATEGORIES).join(", ");
        return {
          error: `Unknown category "${category}". Available categories: ${available}`,
          code: "unknown_category",
        };
      }
      const catTools = [...this.tools.values()].filter((t) => t.category === category);
      if (catTools.length === 0) {
        return {
          error: `Unknown action "${action}". Category "${category}" has no registered actions — call with just the category to discover others.`,
          code: "unknown_action",
        };
      }
      const names = catTools.map((t) => t.name).join(", ");
      return {
        error: `Unknown action "${action}" in category "${category}". Available: ${names}`,
        code: "unknown_action",
      };
    }
    if (tool.category !== category) {
      return {
        error: `Action "${action}" belongs to category "${tool.category}", not "${category}". Use category "${tool.category}" instead.`,
        code: "wrong_category",
      };
    }

    let ignoredNote: string[] = [];
    // UNKNOWN PARAMETERS.
    //
    // Zod's default `.strip()` drops any key the handler does not declare. That
    // keeps a stray key out of the upstream call, whose pydantic model forbids
    // extra keys — but until 2.0.0 it did so in SILENCE whenever the rest of the
    // call was valid, and a hint was only produced when validation FAILED.
    //
    // The silence is the defect. A caller that misspells a parameter has the
    // misspelling discarded and the action runs as though it had never been
    // passed: `filesystem_put` with `apend: true` overwrote a file instead of
    // appending to it, and reported success.
    //
    // So: an action that CHANGES something refuses, because a note arrives after
    // the file is already overwritten. An action that only READS notes and
    // proceeds — the note travels with the result, since a stray key cannot
    // damage a read but a caller still has to learn that its filter did not
    // apply. The wrapper's own control fields are never "unknown": a tier 1 call
    // carrying confirm, reason and confirm_token must still go through.
    //
    // ⚠ THIS SITS BEFORE THE CONFIRMATION GATES, deliberately. It used to come
    // after them, so an unconfirmed tier 1 call with a typo got the ordinary
    // warning and — where a person was reachable — somebody was asked to approve
    // a call the next step was going to refuse anyway. Nothing should ask for
    // approval of a doomed call, and nothing should read live state to compose a
    // warning for one.
    // Built here rather than reusing `handlerParams`, which is computed later,
    // after the confirmation gates this check now precedes.
    const unknownKeys = Object.keys(params).filter((k) => {
      if (k === "reason" || k === "confirm" || k === "confirm_token") return false;
      // `detail` is the action's own only where the action declares it.
      if (k === "detail" && !Object.prototype.hasOwnProperty.call(tool.schema, "detail")) {
        return false;
      }
      return !Object.prototype.hasOwnProperty.call(tool.schema, k);
    });
    if (unknownKeys.length > 0) {
      const accepted = Object.keys(tool.schema);
      if (!isReadAction(action)) {
        // Logged at WARN, not info: the default level is `error`, so an info
        // line is invisible on a normally-configured deployment — which would
        // make this unanswerable exactly where the answer is wanted. Names only,
        // never values: a name is safe to log, a value may be a credential.
        this.logger?.warn("refused a write carrying unknown parameter(s)", {
          action,
          keys: summariseKeys(unknownKeys),
        });
        return {
          error:
            `Refused "${action}": unknown parameter(s) ${summariseKeys(unknownKeys).join(", ")}. ` +
            `This action changes state, so it is refused rather than run with the parameter ignored — ` +
            `a parameter dropped in silence is indistinguishable from one that took effect. ` +
            `Accepted parameter(s): ${accepted.join(", ") || "(none)"}.`,
          code: "unknown_parameter",
          rejected: summariseKeys(unknownKeys),
          accepted,
        };
      }
      // A read is not refused, but the caller is TOLD. Dropping a key in
      // silence is the same failure in a quieter form: a misspelled filter on a
      // list action returns everything and looks exactly like the filtered
      // answer it was asked for.
      this.logger?.debug("ignored unknown parameter(s) on a read", {
        action,
        keys: summariseKeys(unknownKeys),
      });
      ignoredNote = [
        `⚠ IGNORED PARAMETER(S): ${summariseKeys(unknownKeys).join(", ")}. ` +
          `"${action}" does not declare ${unknownKeys.length === 1 ? "it" : "them"}, so ${unknownKeys.length === 1 ? "it was" : "they were"} dropped and this result is NOT narrowed by ${unknownKeys.length === 1 ? "it" : "them"}. ` +
          `Accepted parameter(s): ${Object.keys(tool.schema).join(", ") || "(none)"}.`,
      ];
    }


    // ── Safety tier enforcement ────────────────────────────────────────────
    //
    // An unconfirmed tier 1/2 call takes one of three exits:
    //   1. a person is reachable and approves  → fall through and execute
    //   2. a person is reachable and declines  → DECLINED, and do not retry
    //   3. no person is reachable             → the warning text, exactly as
    //      before, for the caller to approve by argument on a second call
    //
    // Exit 3 is the pre-existing behaviour and is what every unattended agent
    // gets, because `this.approver` is absent or reports no capability. Nothing
    // here can block on a human who is not there: see ELICITATION_TIMEOUT_MS.
    let elicitedNote: string[] = [];
    const needsConfirm =
      tool.tier === SafetyTier.ConfirmWithReason || tool.tier === SafetyTier.Confirm;

    // ── Has a person already said no to exactly this? (#87) ────────────────
    //
    // CHECKED BEFORE THE `confirm !== true` GATE, because `confirm: true` IS
    // the bypass. The elicitation block below is reached only when confirm is
    // absent, so a re-send carrying it skipped the approver entirely and
    // executed — a plain success, indistinguishable from a real approval. A
    // check that lived inside that block would be a check on the one path the
    // problem does not take.
    //
    // Tier 3 never reaches here: `needsConfirm` gates it, so a read cannot
    // be refused by a decline recorded against something else.
    // ⚠ The decline key is built from the parameters the HANDLER would see, not
    // the raw ones. A stray or wrapper key in the raw object made two
    // otherwise-identical calls hash differently, so a caller could re-send a
    // declined action with one extra key and the recorded decline would not be
    // found. All three decline sites — the pre-check, the lookup and the record
    // — use the same normalised object, so they cannot disagree.
    const declineParams = declineKeyParams(tool.schema, params);
    if (needsConfirm && hasDeclineFor(action, declineParams)) {
      // The cheap pre-check said a decline exists for this exact call, so now
      // it is worth reading the live facts to find out whether it is still the
      // same question. A caller that was never refused never gets here, and
      // so never pays this read.
      const read = await this.readState(action, params);
      const facts = read.kind === "state" ? read.state.facts : undefined;
      const prior = lookupDecline(action, declineParams, facts);
      if (prior.kind === "declined") {
        // `age_ms` is carried because it is the one fact the caller cannot
        // work out: the decline is replayed from memory, so without it a
        // caller cannot tell a refusal it just earned from one it inherited
        // from a previous call minutes ago.
        return envelopeRefusal(
          "approval_declined_remembered",
          action,
          declinedAgainText(action, prior.detail, prior.ageMs),
          { age_ms: prior.ageMs },
        );
      }
      if (prior.kind === "stale-state") {
        // A NEW QUESTION MUST BE ASKED, NOT ASSUMED ANSWERED.
        //
        // Falling through here was a real hole in the first version of this
        // change: with `confirm: true` present, the elicitation block below is
        // skipped and the action simply executed — so moving a bound fact
        // became a way to launder a decline into an approval, which is worse
        // than the defect being fixed. The issue says it outright: a caller
        // still cannot skip the person by supplying `confirm: true`.
        //
        // Dropping `confirm` routes this back through elicitation (or, where
        // no person is reachable, through the ordinary handshake — which is
        // correct, because a changed state IS a new question and the
        // handshake is the documented answer to "nobody is there").
        const { confirm: _dropped, ...rest } = params;
        params = rest;
      }
      // "none" falls through: the window closed, so this is a new question
      // and nothing about it is refused.
    }

    if (needsConfirm && params.confirm !== true) {
      const requireReason = tool.tier === SafetyTier.ConfirmWithReason;
      const state = await this.readState(action, params);
      const warning = this.buildWarning(tool, action, params, state, requireReason);

      if (this.approver?.canElicit()) {
        const outcome = await this.approver.request({ action, message: warning, requireReason });

        if (outcome.kind === "approved") {
          // Treated as confirmation. The state the person saw was read a
          // moment ago in this same call, so this approval is bound to it by
          // construction — there is no second round trip for drift to happen
          // in, which is why no token is involved on this path.
          params = { ...params, confirm: true };
          if (requireReason) {
            const given = outcome.reason?.trim();
            // A tier 1 action requires a reason and the form required one, but
            // a client is free to return content that does not match. Rather
            // than fail the approval a person just gave, record what happened.
            params.reason =
              given && given.length > 0 ? given : "approved interactively; no reason supplied";
          }
          elicitedNote = elicitedApprovalNote(action, outcome.reason?.trim() || undefined);
        } else if (outcome.kind === "declined") {
          // Recorded against the state the person was actually shown — which
          // was read a moment ago in this same call, so there is no window
          // for it to have moved between the question and the record.
          recordDecline(
            action,
            declineParams,
            state.kind === "state" ? state.state.facts : undefined,
            outcome.detail,
          );
          return envelopeRefusal(
            "approval_declined",
            action,
            declinedText(action, outcome.detail),
          );
        }
        // "unavailable" falls through to the warning below — not a refusal.
      }

      if (params.confirm !== true) {
        return { content: [{ type: "text", text: warning }] };
      }
    }

    if (
      tool.tier === SafetyTier.ConfirmWithReason &&
      (typeof params.reason !== "string" || params.reason.trim().length === 0)
    ) {
      return {
        content: [{
          type: "text",
          text: `⚠ REASON REQUIRED: ${action}\n\n` +
            `This tier 1 action requires a reason explaining why it is being performed.\n` +
            `Call again with reason: "your explanation"`,
        }],
      };
    }

    // ── The approval is now in hand. Was it given against THIS state? ──────
    //
    // Checked here, before dispatch, because the comparison needs the state as
    // it is immediately prior to execution. The verdict is carried past the
    // handler and annotated onto its result, so a caller sees the outcome and
    // the drift together rather than having to correlate two messages.
    let verdictNote: string[] = [];
    if (tool.tier !== SafetyTier.Open && this.stateBinder?.covers(action)) {
      const presented = params.confirm_token;
      // Read the state ONLY when there is a token to compare it against.
      // Without one there is nothing to answer, and the read would be calls
      // made to produce no result on the most common path through this gate.
      const read =
        typeof presented === "string" && presented.length > 0
          ? await this.readState(action, params)
          : undefined;

      if (typeof presented === "string" && presented.length > 0) {
        if (!read || read.kind !== "state") {
          // A token was presented for an action whose state could not be read.
          // Saying nothing would let a caller believe its binding was honoured.
          //
          // Now says WHY (#86). "Not readable" covered a misnamed parameter
          // and a failed probe alike, and those call for opposite responses:
          // fix your call, versus retry.
          const why =
            read?.kind === "unbindable"
              ? `"${read.parameter}" is not usable as given — ${read.reason}`
              : read?.kind === "unreadable"
                ? `the state probe failed (${read.detail})`
                : "this action has no state to bind to";
          verdictNote = [
            `⚠ ${action} RAN, and the confirmation token could not be checked: ${why}.`,
            "  No comparison was made, so the approval was not bound to any live state.",
          ];
        } else {
          const verdict = verifyConfirmToken(presented, action, params, read.state);
          const refusing = verdict.kind !== "match" && driftShouldRefuse();
          const lines = describeVerdict(action, verdict, refusing);
          if (refusing && lines.length > 0) {
            // THE FLIP (FAIL_CLOSED_ON_DRIFT) lands here and nowhere else.
            //
            // DELIBERATELY NOT an error result, and only because this is
            // unreachable: the predicate on the line above reads
            // `FAIL_CLOSED_ON_DRIFT`, which is false, so no call has ever
            // taken this branch. (Naming that predicate here would break the
            // gate in `state-bound-confirmation.test.ts` asserting it appears
            // exactly ONCE in this file — the invariant being that the flip is
            // acted on in a single place. It matches source text, so a mention
            // in a comment counts. It failed loudly, which is the right way
            // round, and it is why this sentence is phrased like this.) It is a
            // no-data refusal by the same test as the declines above — a
            // re-call with the same stale token yields nothing — so WHEN THE
            // FLIP HAPPENS THIS NEEDS A CODE (`state_drift_refused`) in the
            // same change that flips it. Adding one now would mean shipping an
            // untestable path and a marker no caller can ever observe, which
            // is how a marker becomes a claim.
            return { content: [{ type: "text", text: lines.join("\n") }] };
          }
          verdictNote = lines;
        }
      } else if (elicitedNote.length === 0) {
        // The action HAS a hook, so a token was offered in the warning and was
        // not used. Stated rather than silent: an unbound approval and a bound
        // one must not look the same in a transcript.
        //
        // Not said for an interactively approved call. There the state was
        // read inside this same call and shown to the person who approved it,
        // so the approval IS bound — by construction rather than by token —
        // and calling it unbound would be false.
        verdictNote = [UNBOUND_APPROVAL_NOTE];
      }
    }

    // Strip safety-control fields before dispatching to the handler.
    //
    // `reason` is always stripped — it is tier-1 gate metadata and no upstream
    // TrueNAS method accepts it.
    //
    // `confirm` is stripped UNLESS the handler declares it in its own schema.
    // Two handler shapes coexist:
    //   - delete/teardown handlers declare `confirm` as a required schema field
    //     and consume it as in-handler defense-in-depth — they must keep
    //     receiving it (and Zod would reject the call without it).
    //   - create/update/config handlers do NOT declare `confirm`; for them it
    //     is wrapper-only gate metadata. These handlers forward the whole
    //     params object to the upstream call, whose pydantic model forbids
    //     extra keys — a leaked `confirm` fails with
    //     "[EINVAL] data.confirm: Extra inputs are not permitted", making the
    //     gate unsatisfiable. Strip it so the create/update family stays usable.
    const declaresConfirm = Object.prototype.hasOwnProperty.call(tool.schema, "confirm");
    // `confirm_token` is stripped for the same reason `reason` is: it is gate
    // metadata, no TrueNAS method accepts it, and the upstream pydantic models
    // forbid extra keys, so a leaked one makes the call unsatisfiable.
    const { reason: _r, confirm_token: _ct, ...rest } = params;
    let handlerParams: Record<string, unknown> = rest;
    if (!declaresConfirm) {
      const { confirm: _c, ...withoutConfirm } = rest;
      handlerParams = withoutConfirm;
    }
    // `detail` selects discovery mode and is normally consumed before dispatch,
    // but `execute()` is reachable directly, so an unstripped `detail` would be
    // reported to the caller as a parameter the action rejected.
    //
    // ⚠ STRIPPED ONLY WHERE THE HANDLER DOES NOT DECLARE IT, exactly as
    // `confirm` is. `reporting_get_data` declares a real `detail` parameter
    // (raw / downsampled), and removing it unconditionally silently discarded a
    // legitimate argument — the very failure this release exists to stop. A
    // wrapper field and an action's own parameter can share a name.
    if (!Object.prototype.hasOwnProperty.call(tool.schema, "detail")) {
      const { detail: _d, ...withoutDetail } = handlerParams;
      handlerParams = withoutDetail;
    }

    // Runtime Zod validation.
    if (Object.keys(tool.schema).length > 0) {
      const zodShape = tool.schema as z.ZodRawShape;
      const result = z.object(zodShape).strip().safeParse(handlerParams);
      if (!result.success) {
        const issues = result.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; ");

        // `.strip()` silently discards unknown keys, so a caller who guessed a
        // plausible-but-wrong parameter name saw only "id: expected string,
        // received undefined" — the message named the field it wanted and never
        // the one it threw away, leaving the actual mistake invisible. Report
        // the rejected keys alongside the accepted ones.
        const known = Object.keys(tool.schema);
        const unknown = Object.keys(handlerParams).filter((k) => !known.includes(k));
        const hint = unknown.length
          ? ` Ignored unknown parameter(s): ${summariseKeys(unknown).join(", ")}.` +
            ` Accepted parameter(s) for "${action}": ${known.join(", ")}.`
          : "";
        return {
          error: `Validation failed for "${action}": ${issues}.${hint}`,
          code: "validation_failed",
        };
      }
      const handlerResult = this.applyFence(action, await tool.handler(result.data as Record<string, unknown>));
      return annotate(filterToolResult(handlerResult, action, this.maxResponseBytes), [
        ...elicitedNote,
        ...verdictNote,
        ...ignoredNote,
      ]);
    }

    const handlerResult = this.applyFence(action, await tool.handler(handlerParams));
    return annotate(filterToolResult(handlerResult, action, this.maxResponseBytes), [
      ...elicitedNote,
      ...verdictNote,
      ...ignoredNote,
    ]);
  }
}

/**
 * Append the state-binding verdict as a SEPARATE content block.
 *
 * Separate, rather than spliced into the handler's own text, because the
 * handler's block is usually JSON and a note inside it would either corrupt
 * the JSON or be mistaken for part of the response. A second block is also
 * what makes the annotation legible to a caller that parses the first one.
 *
 * Applied AFTER filtering, deliberately. The note is text this server wrote
 * about its own gate: it contains no middleware payload, and running it
 * through the field-name filter could only mangle a fact name that happened to
 * look sensitive.
 */
function annotate(result: unknown, note: string[]): unknown {
  if (note.length === 0) return result;
  if (
    result &&
    typeof result === "object" &&
    Array.isArray((result as { content?: unknown }).content)
  ) {
    const envelope = result as { content: unknown[]; [key: string]: unknown };
    return { ...envelope, content: [...envelope.content, { type: "text", text: note.join("\n") }] };
  }
  return result;
}

function categorize(name: string): string {
  // System & Services
  if (
    name.startsWith("system_") ||
    name.startsWith("service_") ||
    name.startsWith("mail_") ||
    name.startsWith("api_key_")
  )
    return "system";

  // Storage
  if (
    name.startsWith("pool_") ||
    name.startsWith("dataset_") ||
    name.startsWith("snapshot_")
  )
    return "storage";

  // Sharing
  if (
    name.startsWith("smb_") ||
    name.startsWith("nfs_") ||
    name.startsWith("iscsi_")
  )
    return "sharing";

  // Network
  if (name.startsWith("network_")) return "network";

  // Account
  if (
    name.startsWith("user_") ||
    name.startsWith("group_") ||
    name.startsWith("privilege_")
  )
    return "account";

  // Disk
  if (name.startsWith("disk_")) return "disk";

  // VM
  if (name.startsWith("vm_")) return "vm";

  // Apps
  if (name.startsWith("app_") || name.startsWith("docker_")) return "app";

  // Update & Boot
  if (
    name.startsWith("update_") ||
    name.startsWith("bootenv_") ||
    name.startsWith("boot_")
  )
    return "update";

  // Certificates
  if (name.startsWith("certificate_") || name.startsWith("acme_"))
    return "certificate";

  // Alerts
  if (name.startsWith("alert")) return "alert";

  // Data Protection
  if (
    name.startsWith("replication_") ||
    name.startsWith("cloudsync_") ||
    name.startsWith("cloud_backup_") ||
    name.startsWith("cronjob_") ||
    name.startsWith("rsync_task_") ||
    name.startsWith("initshutdown_") ||
    name.startsWith("keychaincredential_")
  )
    return "data_protection";

  // Filesystem
  if (name.startsWith("filesystem_")) return "filesystem";

  // Reporting
  if (name.startsWith("reporting_")) return "reporting";

  // Directory Services
  if (name.startsWith("directory_") || name.startsWith("kerberos_"))
    return "directory";

  // Service Configs
  if (
    name.startsWith("ssh_config") ||
    name.startsWith("ftp_config") ||
    name.startsWith("snmp_config") ||
    name.startsWith("ups_config") ||
    name.startsWith("tunable_")
  )
    return "service_config";

  // Audit
  if (name.startsWith("audit_")) return "audit";

  return "system";
}

function extractParams(
  schema: Record<string, unknown>,
  opts: { truncate?: boolean } = {},
): ParamInfo[] {
  const truncate = opts.truncate !== false;
  const params: ParamInfo[] = [];
  for (const [name, field] of Object.entries(schema)) {
    if (!field || typeof field !== "object") continue;
    const f = field as Record<string, unknown>;

    let description = "";
    let required = true;

    // Zod 4: description is a property
    if (typeof f.description === "string") {
      description = f.description;
    }
    // Check nested _zod or _def for description
    if (!description) {
      const def = (f as any)?._zod?.def || (f as any)?._def;
      if (def?.description) description = def.description;
    }

    // Check if optional — Zod 4 optional types
    try {
      if (typeof (f as any).isOptional === "function" && (f as any).isOptional()) {
        required = false;
      }
    } catch {
      // fallback: check type name
      const typeName = (f as any)?._zod?.def?.typeName || (f as any)?._def?.typeName;
      if (typeName === "ZodOptional" || typeName === "optional") {
        required = false;
      }
    }

    // Truncate long descriptions for the summary listing. Detail mode passes
    // `{ truncate: false }` and gets the source text verbatim.
    let truncated = false;
    if (truncate && description.length > DESCRIPTION_BUDGET) {
      description =
        description.slice(0, DESCRIPTION_BUDGET - TRUNCATION_MARKER.length) + TRUNCATION_MARKER;
      truncated = true;
    }

    params.push({ name, required, description, truncated });
  }
  return params;
}
