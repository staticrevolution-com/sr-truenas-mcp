/**
 * State-bound confirmation: bind an approval to the state it was given against.
 *
 * 🔑 **The hole this closes.** The confirm gate is a bare boolean. A warning is
 * issued describing a specific dataset, with a specific snapshot count and a
 * specific set of dependants; a human (or an agent relaying to one) approves
 * *that*; and the second call arrives carrying `confirm: true` — a value that
 * says nothing about which state it was approving. Anything can have happened
 * in between, including the dataset being destroyed and recreated under the
 * same name. The approval is for a description, and the execution is against
 * whatever is there now. Classic time-of-check to time-of-use, with ZFS
 * datasets on the other end of it.
 *
 * **What this does about it, in the mode that is switched on.** The warning
 * now carries a `confirm_token` that is a fingerprint of the state the warning
 * *showed*. When the confirming call presents it, the state is taken again and
 * compared. On a mismatch the action **still runs** and the result is
 * annotated with exactly what changed.
 *
 * ⚠ **Warn-only is a deliberate first step, not the end state.** It is here so
 * the drift signal can be observed on real traffic before anything starts
 * refusing on it: a gate that begins life fail-closed on an unmeasured signal
 * is a gate that gets a flag passed past it the first week. Flipping to
 * fail-closed is one constant — `FAIL_CLOSED_ON_DRIFT` below — and that flip
 * is a separate decision for the maintainer, not something to slip in.
 *
 * ⚠ **This is not a security boundary and must not be described as one.** A
 * caller that does not want its approval bound to state simply omits the
 * token, which is exactly the "default for actions without a fingerprint" path
 * and cannot be distinguished from it. The token is signed only so that a
 * tampered or foreign one is *reported* rather than silently believed. The
 * value here is correctness — catching the case where the world moved — not
 * authorization.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * How long an approval stays bound to the state it was issued against.
 *
 * Ten minutes: long enough for a human approval relayed out of band through a
 * chat client or a gateway's approval channel, short enough that the state
 * behind it is still plausibly the state that was described. An expired token
 * does not block anything in warn-only mode — it annotates, because "this
 * approval is old" is a weaker statement than "this approval was for something
 * else" and the two should not read the same.
 */
export const CONFIRM_TOKEN_TTL_MS = 10 * 60 * 1000;

/**
 * 🔑 **THE FLIP.** `true` makes a drifted, expired, foreign or tampered token
 * REFUSE instead of annotating. One line, one boolean, no other change
 * required: `registry.execute()` reads this through `driftShouldRefuse()` and
 * already has the refusal text assembled for the annotation.
 *
 * Before flipping it, two things are worth having: a count of how often drift
 * actually fires in normal operation (annotations are greppable in a client
 * transcript), and a decision about what an unattended agent should do when it
 * is refused — because with this `true`, an agent that cannot re-read the
 * warning and re-approve has no way forward except a second approval round
 * trip, which for a gateway-relayed agent means a human.
 */
export const FAIL_CLOSED_ON_DRIFT = false;

export function driftShouldRefuse(): boolean {
  return FAIL_CLOSED_ON_DRIFT;
}

/**
 * The live state a warning showed, as facts that can be compared one by one.
 *
 * `summary` is what goes in front of the approver; `facts` is what the token
 * commits to. They are separate because the summary is prose that may be
 * reworded without meaning the state changed, and a fingerprint over prose
 * would report a drift every time the wording improved.
 */
export interface FingerprintState {
  summary: string[];
  facts: Record<string, string | number | boolean | null>;
}

/**
 * Reads the live state an approval should be bound to.
 *
 * `covers()` is separate from `read()` so the registry can tell "this action
 * has a hook" from "this action's state has been read". It matters on the
 * execution path: with no token presented there is nothing to compare against,
 * so reading the state would be work done to produce no answer — but the
 * registry still needs to know a token WAS offered, in order to say that the
 * approval it got was unbound.
 */
/**
 * What a state read produced.
 *
 * ⚠ This used to be `FingerprintState | undefined`, and the `undefined` was
 * the defect (#86). Three different situations collapsed into it — the action
 * has no hook, the hook has one but the caller did not name the target, and
 * the read itself failed — and all three rendered identically: a complete
 * approval invitation with no state block and no token.
 *
 * That is the worst possible place for an ambiguity. ~274 of this server's
 * actions have no hook, so "no state block" IS the normal path, and the one
 * signal that would have told a caller it had misnamed the target looked
 * exactly like business as usual. A caller cannot act on a distinction it
 * cannot see, so the distinction is now in the type.
 */
export type StateReadResult =
  /** The live state, read successfully. An approval can be bound to it. */
  | { kind: "state"; state: FingerprintState }
  /**
   * The action has a hook, but the parameter it binds to is not usable, so
   * there is nothing to bind an approval to.
   *
   * ⚠ `reason` is prose per case rather than a shared sentence, because the
   * tempting generalisation is FALSE. For three of the four hooks the binding
   * parameter is required and wrongly-typed input fails Zod, so the call
   * cannot succeed as written. But `snapshot_rollback` binds on an id
   * CONTAINING "@", and `{id: "tank/data"}` is a perfectly valid
   * `z.string()` — it validates, dispatches, and fails later at the
   * middleware. So this gate is the only thing that can tell that caller
   * anything, and a blanket "this call cannot validate" would be a lie in
   * exactly the case where the warning matters most.
   */
  | { kind: "unbindable"; parameter: string; reason: string }
  /** No fingerprint hook for this action. The common case; not a problem. */
  | { kind: "no-hook" }
  /**
   * The hook ran and threw.
   *
   * ⚠ Unreachable through all four current hooks — every middleware call in
   * them is individually wrapped, and the consumer probes catch internally
   * and return an `unavailable` list rather than throwing. It is kept as a
   * distinct kind anyway, because the alternative is mapping a future hook's
   * bug onto "no hook" and silently reproducing the ambiguity this type
   * exists to remove. Tested with a stub binder, since no real hook can
   * produce it.
   */
  | { kind: "unreadable"; detail: string };

export interface StateBinder {
  /** Does this action have a fingerprint hook at all? */
  covers(action: string): boolean;
  /** The state now, or why it could not be bound. */
  read(action: string, params: Record<string, unknown>): Promise<StateReadResult>;
}

/**
 * The warning block for an action whose approval cannot be bound.
 *
 * Deliberately says what is MISSING and what the consequence is, and stops
 * there. It does not tell the caller the call will fail validation — see the
 * `unbindable` note above for why that would be false for one of the four.
 */
export function describeUnbindable(action: string, parameter: string, reason: string): string[] {
  return [
    `⚠ THE LIVE STATE FOR ${action} COULD NOT BE READ: ${reason}`,
    "",
    `  This action normally binds an approval to the live state of its target — the`,
    `  serial, the guid, the snapshot count — so that approving it approves a`,
    `  specific thing rather than a name. That did not happen here, because`,
    `  "${parameter}" is not usable as given.`,
    "",
    `  So no confirm_token is offered, and confirming this call would approve an`,
    `  operation whose target was never identified. Fix "${parameter}" and call`,
    `  again to get a bound approval.`,
  ];
}

/** The block for a hook that ran and threw. */
export function describeUnreadableState(action: string, detail: string): string[] {
  return [
    `⚠ THE LIVE STATE FOR ${action} COULD NOT BE READ: the state probe failed.`,
    `  (${detail})`,
    "",
    `  This is a fault in reading the state, NOT a problem with your parameters.`,
    `  No confirm_token is offered, so an approval given now would not be bound`,
    `  to anything. Retrying may succeed.`,
  ];
}

/**
 * Per-process signing key.
 *
 * Random at startup and never persisted, which has a useful consequence: a
 * token minted before a restart does not verify afterwards and is reported as
 * foreign. That is the honest answer — the server cannot know what state that
 * token described, and in-memory state is exactly what a restart loses.
 */
const SIGNING_KEY = randomBytes(32);

const b64 = (buf: Buffer | string): string =>
  Buffer.from(buf as never).toString("base64url");

function sign(payload: string): string {
  return createHmac("sha256", SIGNING_KEY).update(payload).digest("base64url");
}

/**
 * The params that identify the target, with the gate's own controls removed.
 *
 * Why the controls come out: `confirm`, `reason` and `confirm_token` differ
 * between the warning call and the confirming call by construction, so
 * including them would make every token mismatch. Everything else — the
 * dataset id, the recursive flag, the pool id — is part of what was approved,
 * so changing any of it invalidates the approval rather than carrying it over.
 */
export function bindableParams(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (k === "confirm" || k === "reason" || k === "confirm_token") continue;
    out[k] = v;
  }
  return out;
}

/** Stable JSON: object keys sorted, so key order cannot forge a difference. */
function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
}

interface TokenPayload {
  /** Action name. */
  a: string;
  /** Fingerprint of the bindable params. */
  p: string;
  /** The facts themselves, so a drift can be DESCRIBED and not merely detected. */
  f: Record<string, string | number | boolean | null>;
  /** Issued-at, ms since epoch. */
  t: number;
}

/** Mint the token that goes into a warning. */
export function issueConfirmToken(
  action: string,
  params: Record<string, unknown>,
  state: FingerprintState,
): string {
  const payload: TokenPayload = {
    a: action,
    p: sign(stable(bindableParams(params))),
    f: state.facts,
    t: Date.now(),
  };
  const body = b64(stable(payload));
  return `${body}.${sign(body)}`;
}

export type VerdictKind = "match" | "drift" | "expired" | "mismatched" | "unreadable";

export interface Verdict {
  kind: VerdictKind;
  /** One line per fact that moved, in `name: approved → now` form. */
  changes: string[];
  /** Age of the token in ms, where it could be read. */
  ageMs?: number;
}

/**
 * Compare a presented token against the state as it is now.
 *
 * ⚠ **Every failure mode is distinguished rather than collapsed into "bad
 * token".** `drift` means the world moved; `mismatched` means this approval was
 * for a different action or different parameters; `expired` means it is simply
 * old; `unreadable` means it did not verify at all, which includes a token from
 * before a restart. They call for different responses from a caller, and a
 * single "invalid" would have made the useful one — drift, with the fields
 * named — indistinguishable from a typo.
 */
export function verifyConfirmToken(
  token: string,
  action: string,
  params: Record<string, unknown>,
  state: FingerprintState,
): Verdict {
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return { kind: "unreadable", changes: [] };

  const body = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  const expected = sign(body);
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { kind: "unreadable", changes: [] };
  }

  let payload: TokenPayload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as TokenPayload;
  } catch {
    return { kind: "unreadable", changes: [] };
  }
  if (!payload || typeof payload.a !== "string" || typeof payload.t !== "number") {
    return { kind: "unreadable", changes: [] };
  }

  const ageMs = Date.now() - payload.t;

  if (payload.a !== action || payload.p !== sign(stable(bindableParams(params)))) {
    return { kind: "mismatched", changes: [], ageMs };
  }
  if (ageMs > CONFIRM_TOKEN_TTL_MS) return { kind: "expired", changes: [], ageMs };

  const changes: string[] = [];
  const approved = payload.f ?? {};
  for (const key of [...new Set([...Object.keys(approved), ...Object.keys(state.facts)])].sort()) {
    const was = approved[key];
    const now = state.facts[key];
    if (was === now) continue;
    changes.push(
      `  ${key}: approved against ${JSON.stringify(was ?? null)}, now ${JSON.stringify(now ?? null)}`,
    );
  }

  return { kind: changes.length > 0 ? "drift" : "match", changes, ageMs };
}

/**
 * The lines appended to a result (warn-only) or returned as a refusal
 * (fail-closed). One function for both, so the two modes can never describe the
 * same verdict differently.
 */
export function describeVerdict(
  action: string,
  verdict: Verdict,
  refusing: boolean,
): string[] {
  const head = refusing ? `REFUSED: ${action}` : `⚠ ${action} RAN, and`;

  switch (verdict.kind) {
    case "match":
      return [];
    case "drift":
      return [
        `${head} the system state changed between the approval and this call:`,
        ...verdict.changes,
        refusing
          ? "The approval described state that no longer exists. Re-read the warning and approve again."
          : "The action was already approved, so it ran — but it ran against state nobody approved. Verify the outcome against what was intended rather than against the warning text.",
      ];
    case "mismatched":
      return [
        `${head} the confirmation token does not belong to this call.`,
        "  It was issued for a different action or different parameters.",
        refusing
          ? "Nothing ran. Request a fresh warning for the call you intend to make."
          : "The action was approved by the confirm flag and ran. ⚠ The approval evidence, however, is for something else — treat this as unapproved and check what was actually changed.",
      ];
    case "expired":
      return [
        `${head} the confirmation token is older than the ${Math.round(CONFIRM_TOKEN_TTL_MS / 60000)}-minute binding window` +
          (verdict.ageMs ? ` (${Math.round(verdict.ageMs / 1000)}s old)` : "") +
          ".",
        "  The state it described was not re-checked, so no claim is made about drift.",
        refusing
          ? "Nothing ran. Request a fresh warning."
          : "The action ran on the confirm flag alone, as it would have without a token at all.",
      ];
    case "unreadable":
      return [
        `${head} the confirmation token could not be verified.`,
        "  It is malformed, tampered with, or was issued by a different process — a token does",
        "  not survive a restart of this server, deliberately, because the state it described",
        "  cannot be vouched for afterwards.",
        refusing
          ? "Nothing ran. Request a fresh warning."
          : "The action ran on the confirm flag alone. No state binding was verified.",
      ];
  }
}

/** The line a warning adds when the action HAS a hook and state was read. */
export function tokenInstructions(token: string): string[] {
  return [
    "State at the time of this warning:",
    "",
    `  confirm_token: "${token}"`,
    "",
    "Pass that token back alongside the confirmation. It commits this approval to the state",
    `shown above for ${Math.round(CONFIRM_TOKEN_TTL_MS / 60000)} minutes; if the system has moved on by the time the`,
    "confirmation arrives, the result says so and names what changed. Omitting it is",
    "permitted and changes nothing about whether the action runs — it only means nobody will",
    "be told if the approval and the execution were about different states.",
  ];
}

/** The line appended when an action with a hook was confirmed with no token. */
export const UNBOUND_APPROVAL_NOTE =
  "⚠ This approval was not state-bound: no confirm_token was presented, so nothing checked " +
  "whether the system still matched the state the warning described.";
