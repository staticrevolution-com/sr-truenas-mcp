# Design decisions

Why this server is built the way it is. These are my decisions and the
reasoning behind each one: what I chose, why, what I chose it against,
and where to read the code that implements it.

The tier, action and in-handler confirmation counts here were re-derived
from the source on 2026-12-31 with `npm run audit:counts`; the others were
read out of the file that defines them. Where a number came from a
measurement against a running system rather than from the code, the entry
says so and dates it.

---

## 1. Keeping one tool with categories, rather than splitting it up

The server registers a single MCP tool, `truenas`, and reaches 279
actions across 17 categories through a `category` / `action` / `params`
shape. Discovery is a runtime call: omit `action` to list a category's
actions, omit everything to list the categories.

This layout was inherited from the upstream project this one is forked
from, so the decision here is to keep it. I put the question properly on
the table in 2026-05-18's tool-surface evaluation, when planning how the
server would be federated behind a gateway, and the answer was to keep
the dispatcher.

**Reason.** A client pays for every tool definition in its prompt on
every turn, whether or not the session uses any of them, and one
definition is cheaper than 279. The argument is structural: the
difference is visible in a `tools/list` response.

**Chosen against** splitting the surface into one flat tool per action,
which is what the first-party iXsystems server did with its 52 tools at
the time, and what its successor still does.
The flat form is easier for a client to introspect and removes a
discovery round trip. The trade is real: a session that uses exactly one
action pays an extra call under this design and nothing under the flat
one.

**In the code.** `src/mcp-adapter.ts` registers the tool and holds the
parameter schema; `src/registry.ts` resolves a category and action to a
handler. The 2026-05-18 evaluation is in
`docs/TOOL-SURFACE-EVALUATION.md`, kept as a dated document.

---

## 2. WebSocket JSON-RPC, not the REST API

Every control call speaks JSON-RPC 2.0 over a WebSocket to
`wss://<host>/websocket`, and no handler calls `/api/v2.0/*`. File
content is the one exception: `filesystem_get` and `filesystem_put` use
pipe-based methods, so they also speak HTTPS to `/_download` and
`/_upload` on the same host and port.

**Reason.** The WebSocket interface is the middleware's own interface.
It is what the TrueNAS UI uses, it carries job records, and it publishes
the whole method surface — 837 methods, enumerated with
`core.get_methods` against TrueNAS 27.0 on 2026-11-27.

**Chosen against** keeping the REST client it inherited, which was
simpler. Migrating cost a full pass over every handler.

TrueNAS 26.0 subsequently removed REST v2 entirely — `/api/v2.0/*`
returns 404 — so the REST path no longer exists on a current release.

**In the code.** `src/client.ts` (handshake, authentication,
multiplexing, reconnect). Migrated in `42be8ff`, 2026-04-15.

---

## 3. Safety enforcement in one place

Every action carries a tier in `src/safety.ts`, which is a pure data
file: 8 blocked, 20 requiring confirmation and a reason, 95 requiring
confirmation, 164 open, 287 entries in total. The registry checks the
tier before it dispatches. An action with no entry does not register.

**Reason.** A gate that lives in each handler is a gate that a new
handler can be written without. Putting the decision in one data file
and one dispatcher means a new action is refused by default rather than
admitted by default.

**Chosen against** per-handler checks, which read more directly at the
point of use and need no central table to stay in step. 32 handlers do
keep their own confirmation check in their code as well; the registry's
check is the one that cannot be skipped.

**In the code.** `src/safety.ts`, and the single dispatch path in
`src/registry.ts`.

---

## 4. Read-only mode is judged by effect, not by tier or by name

`--read-only` registers only actions that both sit in tier 3 and are
classified `read` in `src/access.ts`. Everything else is dropped at
startup rather than refused at call time, so it is absent from discovery
entirely.

**Reason.** The tier says how much ceremony an action needs; it does not
say whether the action changes anything. Those are different questions,
and 48 tier-3 actions change something. Each action is classified by what
the upstream method does, and the table is written out by hand rather
than derived from the names, because the names mislead in both
directions: `disk_smart_test_run` starts no test, `network_checkin`
writes, `bootenv_keep` sets a flag, and `alertservice_test` sends a
notification off the system.

**Chosen against** gating read-only mode on the tier alone, which needs
no second table and no second gate to keep it honest.

An action absent from the classification table is treated as a write, so
an action added later is withheld until someone classifies it.

**In the code.** `src/access.ts`; the registration filter in
`src/registry.ts`; `src/__tests__/action-access.test.ts`, which asserts
that the classification table and the tier map hold exactly the same
actions, and that an unclassified name is treated as a write. Added in
`0141915`, 2026-12-27.

---

## 5. A withheld action is reported as withheld, never as unknown

A call to an action that read-only mode dropped is refused with a
message saying it was withheld. It is never reported as an unknown
action.

**Reason.** "Unknown action" and "this process will not run that" lead a
caller to opposite conclusions. A caller told the action is unknown
concludes the server lacks the capability and stops asking; a caller
told it was withheld knows the capability exists and that the limit is
this deployment's.

**Chosen against** reusing the unknown-action path, which is one branch
rather than two.

**In the code.** `src/registry.ts`, in the same refusal family as the
other coded refusals.

---

## 6. Credential matching is by format, not by entropy

Values are scrubbed on the way out when they match a known credential
format. There is no entropy threshold, and the TrueNAS API key has no
fixed prefix, so it is matched by its format: a short number, a dash
and a long key.

**Reason.** Measured against the read output of 83 tier-3 actions on a
running TrueNAS 27.0, before 2026-12-05: a `[0-9a-f]{32,}` rule fires 51
times, almost entirely on container image digests and internal
identifiers, and a `[A-Za-z0-9+/]{40,}` rule fires 500 times. A filter
that redacts an image digest 51 times across 83 ordinary reads is a
filter whose output nobody trusts, and the next step after that is turning it off.

**Chosen against** a generic high-entropy rule, which would catch
credential formats nobody has enumerated yet. This design does not catch
an arbitrary high-entropy secret, and nothing here should be read as
claiming otherwise.

**In the code.** `src/filters.ts`, with the measurement recorded beside
the patterns.

---

## 7. A job result that is a bare string is withheld

`job_get` and `job_list` return job metadata by allowlist. A job result
that is a bare string is replaced by a descriptor, and so is any array
with at least one bare string in it. Objects, and arrays of objects, pass
through filtered.

**Reason.** The response filter matches field names. A scalar has no
field name, so the filter is structurally incapable of touching one — and
of the 105 job methods enumerated on TrueNAS 27.0 on 2026-11-27, three
return a bare string, one of which returns a dataset encryption key as
hex.

**Chosen against** a denylist of the three methods that are known to do
this. A three-method list is wrong the first time TrueNAS adds a fourth,
and one of the methods proxies another job's result, so no method name
predicts what a record holds. The rule is about shape instead: return
what can be filtered.

**In the code.** `src/tools/jobs.ts`. Added in `e8a7e1b`, PR #63.

---

## 8. An over-size response is withheld, not truncated

A single response larger than `TRUENAS_MAX_RESPONSE_BYTES` (256 KiB by
default) is withheld, except for `filesystem_get`, which has its own
`max_bytes` limit. The refusal names the size, names the cap, and asks
for a narrower question. It is returned as an error result, not as a
successful one.

**Reason.** Truncated JSON either fails to parse or parses as something
smaller that looks complete, and the second outcome is worse than no
answer. Returning it as a success would mean a caller that branches on
success acts on data it never received.

**Chosen against** truncating with a marker, which always returns
something and never makes a caller handle a refusal.

I set the default against measured sizes rather than picking a round
number. Across 83 tier-3 read responses from a running system, measured
before 2026-12-05, three were very large — `dataset_list`, `app_available`
and `snapshot_list`, all between roughly 1 MiB and 3.5 MiB — and the
fourth largest was 76 KiB. 256 KiB sits well above that fourth-largest
read and well below the three outliers, so it stops those three and
leaves the other 80 alone. Scrubbing runs before the cap, because
cutting first can leave a credential straddling the cut.

**In the code.** `src/filters.ts` and `src/registry.ts`. Capped in
`62513a5`, PR #78; reported as an error in `fd68cb1`, PR #99.

---

## 9. Dependency probes fail closed

`dataset_delete`, `pool_export`, `snapshot_rollback` and `disk_wipe` ask
the middleware what depends on the target before acting, name every
dependant, and require a named acknowledgement on top of confirmation. A
probe that errors counts as in use.

**Reason.** An empty dependant list and an unanswered question look
identical in the result. Treating the second as the first turns a failed
check into permission to proceed on the four actions with the widest
blast radius.

**Chosen against** treating a probe failure as advisory and continuing,
which never blocks a legitimate delete because a read happened to fail.

Process command lines are deliberately not reported: free text can carry
a credential, a field-name filter cannot touch one, and the value-level
scrubber only matches known credential formats, so an unformatted secret
on a command line would pass both.

**In the code.** `src/consumers.ts`. Added in `fa7a55d`, PR #73,
2026-12-04.

---

## 10. A person is asked directly, with a time limit, and a refusal is remembered

Where the client says it can collect input from a person, a destructive
call that arrives without confirmation prompts that person with the same
warning text the two-call handshake would have returned. The prompt times
out after two minutes and falls back to the handshake. A decline does not
fall back: it refuses, and the refusal is remembered against the question
that was asked, so re-sending the same call with `confirm: true` is
reported as a remembered decline rather than treated as approval. The
memory is bound to that question and to a ten-minute window: once the
window passes, or the live state the question described has moved, the
decline no longer applies.

**Reason.** The prompt is an addition to the handshake, not a
precondition for it, so a client that cannot ask anyone is never worse
off than before. The time limit is what makes that true in an unattended
deployment: without it, a prompt nobody will ever answer holds the call
open indefinitely. And a decline that falls back to the handshake is not
a decline — it is a delay, because the next call carries the
confirmation.

**Chosen against** treating the prompt as the only approval path, which
is simpler and removes the handshake entirely, and against letting a
timeout and a decline share one outcome.

**In the code.** `src/approval.ts` (the approval shape and the two-minute
limit), `src/mcp-adapter.ts` (the elicitation request),
`src/confirmation.ts` (what a decline is remembered against, and the
ten-minute window), `src/registry.ts` (the refusal). Added in `c975e52`,
PR #75, and `ffad3fc`, PR #95.
