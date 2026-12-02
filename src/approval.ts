/**
 * Human approval, where a human is reachable.
 *
 * The tier gate's two-call handshake assumes the *caller* can approve, or can
 * relay a warning to somebody who will. That assumption is load-bearing and
 * was never stated: an LLM is handed the warning text and the design simply
 * trusts that it is shown to a person before `confirm: true` comes back. For an
 * unattended agent that is the only honest option. For a client with a user in
 * front of it, MCP has a channel built for exactly this — `elicitation/create`,
 * a server→client request that puts a form in front of the person.
 *
 * 🔑 **The rule this module exists to keep: elicitation is an ADDITION, never a
 * precondition.** A client that cannot elicit, a client that says it can and
 * then errors, and a client that never answers all end up on the existing
 * handshake with the same warning text they would have received before. That is
 * what makes this safe to ship to a server whose primary consumer is an
 * unattended agent behind a gateway: nothing new can block.
 *
 * The SDK boundary stays in `mcp-adapter.ts` — this file defines the shape and
 * knows nothing about `@modelcontextprotocol/sdk`.
 */

/**
 * How long to wait for a person.
 *
 * ⚠ The timeout is the whole safety argument for an unattended deployment. A
 * gateway can advertise elicitation on behalf of a session that no human is
 * watching — `MCP_INTERACTIVE_SESSIONS` is a per-deployment switch, not a
 * promise that somebody is at the keyboard — so an unbounded wait would turn a
 * tool call into a hang, and a hung destructive call is worse than a refused
 * one: the caller cannot tell it apart from a slow one.
 *
 * Two minutes is enough for a person to read a dataset's dependency list and
 * decide, and short enough that an agent which asked by mistake gets its
 * warning back and can proceed through the normal handshake.
 */
export const ELICITATION_TIMEOUT_MS = 120_000;

export type ApprovalOutcome =
  /** A person approved it. `reason` is their words, where one was required. */
  | { kind: "approved"; reason?: string }
  /** A person saw it and said no. This is a decision and must not be retried. */
  | { kind: "declined"; detail: string }
  /**
   * No person was reachable — not advertised, errored, or timed out. The
   * caller falls back to the two-call handshake, which is the pre-existing
   * behaviour and is NOT a refusal.
   */
  | { kind: "unavailable"; detail: string };

export interface ApprovalRequest {
  action: string;
  /** The full warning text, including the live state summary. */
  message: string;
  /** Tier 1 requires a reason, so the form asks for one. */
  requireReason: boolean;
}

export interface Approver {
  /**
   * Whether the connected client has advertised that it can put a form in
   * front of a person. Checked separately from `request()` so the warning path
   * can avoid building an elicitation it has no way to send.
   */
  canElicit(): boolean;
  request(req: ApprovalRequest): Promise<ApprovalOutcome>;
}

/** The note added to a result that a person approved interactively. */
export function elicitedApprovalNote(action: string, reason?: string): string[] {
  return [
    `Approved interactively: a person approved ${action} through the client's elicitation`,
    `prompt, against the state shown in the warning. The approval did not arrive as a tool`,
    `argument, so it is recorded here instead.`,
    ...(reason ? [`Reason given: ${reason}`] : []),
  ];
}

/** The refusal returned when a person declined. */
export function declinedText(action: string, detail: string): string {
  return [
    `DECLINED: a person was asked to approve ${action} and said no.`,
    "",
    detail ? `  ${detail}` : "",
    "",
    "⚠ This is a decision, not a transient failure, and not a missing parameter.",
    "Do NOT retry it, and do NOT re-send it with confirm: true — that would be",
    "substituting the caller's judgement for the answer it just received. Report the",
    "refusal to whoever asked for the operation.",
  ]
    .filter((line, i, all) => !(line === "" && all[i - 1] === ""))
    .join("\n");
}
