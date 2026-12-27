/**
 * MCP SDK boundary.
 *
 * This file is the **only** runtime importer of `@modelcontextprotocol/sdk`
 * symbols (`McpServer`, `StdioServerTransport`). Other modules import
 * `McpServer` strictly as a TypeScript type. The purpose is to shrink the
 * eventual SDK-2.0 migration to a one-file change.
 *
 * Behavior here is identical to the original inline registration in
 * `src/index.ts` — pure refactor.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { ActionRefusal, ToolRegistry } from "./registry.js";
import {
  ELICITATION_TIMEOUT_MS,
  type ApprovalOutcome,
  type ApprovalRequest,
  type Approver,
} from "./approval.js";

/**
 * MCP ToolAnnotations on the single `truenas` tool. Per spec these are
 * coarse-grained hints at the tool level; per-action destructiveness lives in
 * the tier system surfaced via `listActions()`. A client honouring the spec
 * should treat `destructiveHint: true` here as "this tool may modify state"
 * and check the discovery output for which specific actions are destructive.
 */
export const TRUENAS_TOOL_ANNOTATIONS = {
  title: "TrueNAS SCALE Manager",
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: true,
} as const;

/**
 * Annotations for a READ-ONLY process.
 *
 * In read-only mode the write surface does not exist in this process — every
 * action that changes anything is dropped at registration, at every tier, by
 * `ACTION_ACCESS` — so `destructiveHint: true` would be
 * a false statement about the tool, not a cautious one. It matters beyond
 * cosmetics: an MCP gateway can filter a backend's tools BY these annotations,
 * so a read-only deployment that keeps announcing itself destructive is
 * invisible to exactly the policy that should be letting it through.
 */
export const TRUENAS_TOOL_ANNOTATIONS_READ_ONLY = {
  title: "TrueNAS SCALE Manager (read-only)",
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: true,
} as const;

/** The annotation set that describes a registry as it was actually built. */
export function annotationsFor(readOnly: boolean) {
  return readOnly ? TRUENAS_TOOL_ANNOTATIONS_READ_ONLY : TRUENAS_TOOL_ANNOTATIONS;
}

const TRUENAS_TOOL_DESCRIPTION = `Manage your TrueNAS SCALE system. Safety-tiered actions organized in categories.

Usage:
  - No args or category="help" → list all categories
  - category only → list available actions in that category with parameters
  - category + action → execute (pass action-specific params in 'params')
  - detail: true + category (optionally + action) → full, untruncated parameter descriptions; executes nothing, and is REFUSED if combined with params/confirm/reason

Safety tiers: some actions require confirm: true (tier 2) or confirm + reason (tier 1). Discovery output marks destructive actions with [destructive: ...] tags.

A warning for one of the widest-blast-radius actions also prints the live state it was issued against and a confirm_token. Passing that token back with the confirmation binds the approval to that state: if the system changed in between, the result names what changed. It never blocks execution; omitting it only means nobody is told.

Parameter descriptions in the default listing are capped; one ending [+] is cut short. Re-read it with detail: true before relying on it — several carry safety caveats that do not fit the cap.

Tool-level annotation: destructiveHint: true. The annotation is coarse — most actions are read-only — but at least one action in this tool can modify or destroy data. Per-action destructiveness is shown in the discovery output.

Categories: system, storage, sharing, network, account, disk, vm, app, update, certificate, alert, data_protection, filesystem, reporting, directory, service_config, audit`;

const TRUENAS_TOOL_SCHEMA = {
  category: z
    .string()
    .optional()
    .describe(
      'Category name: system, storage, sharing, network, account, disk, vm, app, update, certificate, alert, data_protection, filesystem, reporting, directory, service_config, audit',
    ),
  action: z
    .string()
    .optional()
    .describe(
      "Action name within the category (e.g. 'pool_list', 'dataset_create'). Omit to discover available actions.",
    ),
  params: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "Action-specific parameters as key-value pairs. Discover required params by calling with just category.",
    ),
  reason: z
    .string()
    .optional()
    .describe(
      "Required for tier 1 (high-risk) actions. Explains why the operation is being performed.",
    ),
  detail: z
    .boolean()
    .optional()
    .describe(
      "Discovery only: return full, untruncated parameter descriptions instead of the capped listing. Executes nothing — and combining it with params, confirm or reason is REFUSED rather than quietly treated as either one. Use it whenever a description you are about to rely on ends [+], then call again without detail to execute.",
    ),
  confirm: z
    .boolean()
    .optional()
    .describe(
      "Required for destructive actions: set true to approve execution (tier 2), or true alongside 'reason' (tier 1). May also be supplied inside 'params'; this top-level field is the preferred channel.",
    ),
  confirm_token: z
    .string()
    .optional()
    .describe(
      "Optional: the confirm_token printed in this action's warning. It binds the approval to the state the warning showed, so if the system moved on in between, the result says what changed. Omitting it never prevents execution.",
    ),
};

/**
 * An `Approver` backed by the MCP `elicitation/create` request.
 *
 * Lives here because this file is the only runtime importer of SDK symbols,
 * and asking a client for input is unavoidably an SDK operation.
 *
 * **Capability check mirrors the SDK's own.** `elicitInput` throws unless the
 * client advertised `elicitation.form` specifically — a client advertising the
 * older bare `elicitation: {}` does NOT satisfy it. Rather than guess which
 * spec revision a client speaks, the check here is the same one the SDK makes,
 * and any throw falls through to the handshake anyway. So a client that
 * advertises something this code did not anticipate degrades instead of
 * failing.
 */
export function makeElicitationApprover(server: McpServer): Approver {
  return {
    canElicit(): boolean {
      try {
        const caps = server.server.getClientCapabilities();
        return Boolean((caps?.elicitation as { form?: unknown } | undefined)?.form);
      } catch {
        // Before `initialize` completes there are no capabilities to read.
        return false;
      }
    },

    async request(req: ApprovalRequest): Promise<ApprovalOutcome> {
      const properties: Record<string, unknown> = {
        approve: {
          type: "boolean",
          title: `Approve ${req.action}?`,
          description:
            "Yes runs the operation exactly as described above. No refuses it, and the refusal is reported back as your decision.",
        },
      };
      const required = ["approve"];
      if (req.requireReason) {
        properties.reason = {
          type: "string",
          title: "Reason",
          description:
            "Why this operation is needed. Recorded with the approval; this is a tier 1 action, which requires one.",
        };
        required.push("reason");
      }

      let result;
      try {
        result = await server.server.elicitInput(
          {
            mode: "form",
            message: req.message,
            requestedSchema: { type: "object", properties, required } as never,
          },
          { timeout: ELICITATION_TIMEOUT_MS },
        );
      } catch (err) {
        // Includes the timeout, a client that advertised a capability it does
        // not have, and a transport that went away. All of them mean "no
        // person was reachable", which is not a refusal.
        return {
          kind: "unavailable",
          detail: err instanceof Error ? err.message : String(err),
        };
      }

      if (result.action === "accept") {
        const content = (result.content ?? {}) as Record<string, unknown>;
        if (content.approve === true) {
          const reason = typeof content.reason === "string" ? content.reason : undefined;
          return { kind: "approved", reason };
        }
        // Submitted the form with approve: false — an explicit no, not an
        // absence of an answer.
        return { kind: "declined", detail: "The approval form was submitted with approve: false." };
      }

      if (result.action === "decline") {
        return { kind: "declined", detail: "The client reported that the user declined the request." };
      }

      // "cancel" is the user dismissing the prompt without answering. Treated
      // as declined rather than unavailable: a person saw it and chose not to
      // approve, and falling back to the handshake would let the caller
      // approve on their behalf moments later.
      return {
        kind: "declined",
        detail: "The approval prompt was cancelled without an answer.",
      };
    },
  };
}

/**
 * Replace exactly once, or throw.
 *
 * ⚠ A plain `String.replace` whose pattern stops matching returns the input
 * UNCHANGED and reports nothing, which here would mean a read-only server
 * quietly going back to advertising a confirm tier and a destructive hint it
 * does not have. Reword the base description and this throws at startup rather
 * than shipping a false one.
 */
function replaceOnce(text: string, pattern: RegExp, replacement: string, what: string): string {
  const matches = text.match(pattern);
  if (!matches) {
    throw new Error(
      `read-only tool description: the ${what} paragraph no longer matches its pattern. ` +
        `TRUENAS_TOOL_DESCRIPTION was reworded without updating mcp-adapter.ts, and a read-only ` +
        `server would otherwise keep describing a write surface it does not have.`,
    );
  }
  return text.replace(pattern, replacement);
}

/**
 * The tool description this process actually serves.
 *
 * In read-only mode the base text is REWRITTEN, not appended to: two of its
 * paragraphs — the confirm-tier sentence and the destructiveHint annotation —
 * describe a write surface a read-only process does not have, and a
 * contradiction further down the same text does not unsay them.
 */
export function toolDescriptionFor(readOnly: boolean): string {
  if (!readOnly) return TRUENAS_TOOL_DESCRIPTION;
  let text = replaceOnce(
    TRUENAS_TOOL_DESCRIPTION,
    /\nSafety tiers: [^\n]*\n/,
    "\nSafety tiers: every action that changes anything was withheld at startup, so no action here takes confirm or reason.\n",
    "safety-tiers",
  );
  text = replaceOnce(
    text,
    /\nTool-level annotation: destructiveHint: true\.[^\n]*\n/,
    "\nTool-level annotation: readOnlyHint: true. Only actions that read are registered in this process.\n",
    "tool-level-annotation",
  );
  return (
    text +
    "\n\nREAD-ONLY MODE: this server was started read-only. Every action that changes anything — at any tier, including actions that only connect outward to a host you name — was withheld at startup and is not callable through this process. Only actions that read are registered. Nothing a caller supplies changes that. This constrains the server, not the API key it uses: pair it with a read-only TrueNAS credential."
  );
}

export interface McpServerInit {
  /** Server name. Surfaces in MCP `initialize` response. */
  name: string;
  /** Server version. Should match `package.json`. */
  version: string;
  /** Free-text description. */
  description: string;
  /** The tool registry the single `truenas` tool dispatches into. */
  registry: ToolRegistry;
  /**
   * Callback that registers MCP Resources on the server. Decoupled so this
   * adapter doesn't need to know about `TrueNASClient` or any project-side
   * resource shape.
   *
   * OPTIONAL, and omitting it registers NO resources — which is what a
   * dataset-fenced backend does. The resources hold their own client calls and
   * so are not reached by the fence in `execute()`; one of them lists every
   * dataset on the box. See the comment at the call site in `index.ts`.
   */
  registerResources?: (server: McpServer) => void;
}

/** Arguments the single `truenas` tool accepts, as the schema above declares them. */
export interface TrueNASToolArgs {
  category?: string;
  action?: string;
  params?: Record<string, unknown>;
  reason?: string;
  confirm?: boolean;
  confirm_token?: string;
  detail?: boolean;
}

export interface McpToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  /**
   * The SDK's tool-result type carries an index signature, so this must too
   * for `dispatch` to satisfy the callback signature. It is not a licence to
   * put anything here — the two declared fields are what this server returns.
   */
  [key: string]: unknown;
}

/**
 * Is this an `ActionRefusal` — a coded refusal that never reached a handler?
 *
 * Checks for the CODE, not merely for an `error` key. `job_list` legitimately
 * returns an `error` field per job (it is where a failed job's message lives),
 * and this repo has already shipped one bug from treating `error`-anywhere as a
 * failure. A shape that was deliberately marked by `execute` is the only thing
 * promoted here; anything else keeps its existing success rendering.
 */
function isActionRefusal(result: unknown): result is ActionRefusal {
  return (
    result !== null &&
    typeof result === "object" &&
    !Array.isArray(result) &&
    typeof (result as ActionRefusal).error === "string" &&
    typeof (result as ActionRefusal).code === "string"
  );
}

function textResult(
  text: string,
  isError?: boolean,
  structuredContent?: Record<string, unknown>,
): McpToolResult {
  if (!isError) return { content: [{ type: "text" as const, text }] };
  const result: McpToolResult = { content: [{ type: "text" as const, text }], isError: true };
  // Attached only when given, so the thrown-error path keeps its exact current
  // shape: a middleware failure has no code this server can vouch for, and
  // inventing one would claim a classification nobody made.
  if (structuredContent) result.structuredContent = structuredContent;
  return result;
}

/**
 * The tool's whole behaviour, extracted from the SDK registration so it can
 * be driven directly by tests. `createMcpServer` registers this and nothing
 * else, so a gate on this function is a gate on the live dispatch path —
 * reaching into the SDK's private `_registeredTools` to get at the callback
 * would have made the gate depend on SDK internals instead.
 */
export async function dispatch(
  registry: ToolRegistry,
  args: TrueNASToolArgs,
): Promise<McpToolResult> {
  const { category, action, params, reason, confirm, confirm_token, detail } = args;

  // ── The detail/execute gate ───────────────────────────────────────────────
  //
  // Checked FIRST, before any execute path, so a request carrying
  // `detail: true` cannot dispatch a handler under any circumstance.
  //
  // A call that asks for detail AND carries execution intent is REFUSED,
  // not silently reinterpreted. An earlier revision returned the description
  // instead, which is fail-safe in that nothing runs — but it reports a
  // description as though it were the outcome of the action, so a caller that
  // meant to execute reads success and never learns the action did not run.
  // Refusing is the only answer that cannot be misread.
  //
  // The discriminator is execution intent, not the mere presence of `action`:
  // `detail: true` with a bare `action` is the documented way to describe one
  // action, so it must keep working. `params`, `confirm` and `reason` are the
  // three fields that exist only to execute something.
  if (detail === true) {
    const intent: string[] = [];
    if (params && Object.keys(params).length > 0) intent.push("params");
    if (confirm !== undefined) intent.push("confirm");
    if (reason !== undefined) intent.push("reason");
    // A confirmation token exists only to execute something, so it is
    // execution intent for the same reason confirm and reason are.
    if (confirm_token !== undefined) intent.push("confirm_token");

    if (intent.length > 0) {
      return textResult(
        [
          `REFUSED: detail cannot be combined with execution.`,
          ``,
          `This call set detail: true and also carried ${intent.join(", ")}, which only an execution uses.`,
          `Nothing was executed, and this is NOT a description of ${action ? `"${action}"` : "an action"}.`,
          ``,
          `To run it, call again WITHOUT detail.`,
          `To read its full parameter descriptions first, call again with detail: true and no ${intent.join("/")}.`,
        ].join("\n"),
        true,
        // This path ALREADY returned isError: true — it is the one refusal in
        // the server that always did, which is why it is not in the list of
        // paths this change fixes. What it lacked was a CODE: a caller could
        // tell that something failed, but not that the cause was the shape of
        // its own request, which is the one cause it can fix by itself.
        { code: "detail_with_execution_intent", action: action ?? null },
      );
    }

    if (category && category !== "help") {
      return textResult(registry.describeActions(category, action));
    }
  }

  // Mode 1: List categories
  if (!category || category === "help") {
    return textResult(registry.listCategories());
  }

  // Mode 2: List actions in category
  if (!action) {
    return textResult(registry.listActions(category));
  }

  // Mode 3: Execute action
  try {
    const actionParams = { ...(params || {}) };
    if (reason) actionParams.reason = reason;
    // Top-level `confirm` is the preferred channel and overrides any value
    // nested in `params`. The registry's gate reads `actionParams.confirm`;
    // it then strips the flag before dispatch for handlers that don't
    // declare it, so it never leaks into the upstream payload.
    if (confirm !== undefined) actionParams.confirm = confirm;
    if (confirm_token !== undefined) actionParams.confirm_token = confirm_token;
    const result = await registry.execute(category, action, actionParams);

    // If the handler returned an MCP-shaped response, pass it through
    if (result && typeof result === "object" && "content" in (result as Record<string, unknown>)) {
      return result as McpToolResult;
    }

    // RENDER-PATH CHANGE. A coded refusal from `execute` is returned as an
    // ERROR result, where it used to be JSON.stringify'd into an ordinary
    // success. So an unknown action, a wrong category, a failed validation and
    // a read-only refusal now render as failed tool calls in a client, and a
    // machine caller can branch on `structuredContent.code` instead of
    // inspecting the payload.
    //
    // The discriminator for the whole family is NOT "is this a refusal" but
    // "does re-calling as instructed yield the data". It does not here: no
    // retry fixes a misspelled action, and nothing the CALLER does fixes a
    // read-only refusal at all. The confirm-gate warning and REASON REQUIRED
    // are the opposite case — re-call as told and you get your answer — which
    // is why they stay successes and are not in this branch.
    //
    // The code is carried in both the text and the marker, from one object, so
    // they cannot drift.
    if (isActionRefusal(result)) {
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        isError: true,
        structuredContent: {
          code: result.code,
          action: action ?? null,
          // Carried through for `unknown_parameter`, where the names ARE the
          // finding: a caller that cannot read prose still needs to know which
          // parameter was rejected and what the action accepts. Both lists are
          // bounded and scrubbed by `summariseKeys` before they get here.
          ...(result.rejected ? { rejected: result.rejected } : {}),
          ...(result.accepted ? { accepted: result.accepted } : {}),
        },
      };
    }

    return textResult(typeof result === "string" ? result : JSON.stringify(result, null, 2));
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return textResult(`Error: ${message}`, true);
  }
}

/**
 * Build an `McpServer` with the single hierarchical `truenas` tool and the
 * caller's resources registered. Returns the server unconnected — call
 * `connectStdio()` to attach a transport.
 */
export function createMcpServer(init: McpServerInit): McpServer {
  const server = new McpServer({
    name: init.name,
    version: init.version,
    description: init.description,
  });

  // The description and the annotations both have to describe the registry
  // that was actually built, not the one the source assumes: a read-only
  // process whose tool still says "some actions require confirm" is inviting
  // a caller to plan a write it will never be allowed to make.
  const readOnly = init.registry.readOnly;
  const description = toolDescriptionFor(readOnly);

  // Attached after construction because the approver needs the server, and the
  // registry is built before it (it needs the TrueNAS client, which the server
  // knows nothing about). The registry treats an absent approver as "no human
  // reachable", so a registry built without ever being given one — every unit
  // test, and any embedding that skips createMcpServer — behaves exactly as it
  // did before elicitation existed.
  init.registry.setApprover(makeElicitationApprover(server));

  server.tool(
    "truenas",
    description,
    TRUENAS_TOOL_SCHEMA,
    annotationsFor(readOnly),
    async (args) => dispatch(init.registry, args as TrueNASToolArgs),
  );

  init.registerResources?.(server);

  return server;
}

/**
 * Attach a stdio transport and start serving. Returns once the transport is
 * connected (the SDK keeps it open until the process exits or the parent
 * closes stdin).
 */
export async function connectStdio(server: McpServer): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
