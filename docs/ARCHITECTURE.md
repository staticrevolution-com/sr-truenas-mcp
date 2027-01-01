# Architecture

This document is the long-form companion to the [Architecture
section](../README.md#architecture) of the README. The README's
version is what most readers need; this one covers the implementation
in enough detail to navigate the codebase or evaluate the design.

A note before the technical content: the requirements that drive this
architecture (classify destructive actions by remediation cost, fail
closed, no escape hatch the LLM can route around, redact secrets
without over-redacting benign identifiers) were set by the project
author from a sysadmin's perspective, and predate the implementation.
The "why X and not Y" subsections that follow describe the reasoning
that resolved each pattern; the requirements that motivated the
exercise are upstream of those resolutions. See the README's
[Development approach](../README.md#development-approach) section
for the full framing.

## Topology

```mermaid
flowchart TD
    LLM["LLM client<br/>(Claude Code, Claude Desktop, etc.)"]
    MCP["MCP transport<br/>(stdio JSON-RPC 2.0)"]
    Tool["Single tool: <code>truenas</code><br/>4 modes, selected by which args are present"]
    Reg["ToolRegistry<br/>(src/registry.ts)"]
    Safety["Safety tier check<br/>(src/safety.ts)"]
    Schema["Zod schema validation"]
    Handler["Handler dispatch<br/>(src/tools/*.ts)"]
    Filter["filterSensitiveFields<br/>(src/filters.ts)"]
    Client["TrueNASClient<br/>(src/client.ts)"]
    WS["WebSocket DDP / JSON-RPC 2.0"]
    TN["TrueNAS middleware<br/>(wss://host/websocket)"]

    LLM --> MCP --> Tool --> Reg
    Reg --> Safety
    Safety --> Schema
    Schema --> Handler
    Handler --> Client
    Client --> WS --> TN
    TN -. response .-> Client
    Client -. response .-> Handler
    Handler -. response .-> Filter
    Filter -. filtered response .-> Reg
    Reg -. response .-> Tool
    Tool -. response .-> MCP
    MCP -. response .-> LLM
```

The model interacts with **one** MCP tool. The first time it asks
"what's available," it gets a list of 17 categories. Drilling into a
category returns the actions in that category (with tier markers).
Executing an action runs through the registry → safety → schema →
handler → filter pipeline.

## File layout

```
src/
├── index.ts          MCP server setup; registers the truenas tool;
│                     declares destructiveHint + per-action annotations
├── cli.ts            CLI entry: env var parsing, preflight, startStdio
├── mcp-adapter.ts    Sole runtime importer of @modelcontextprotocol/sdk
├── client.ts         WebSocket DDP client — connect, auth, multiplex,
│                     reconnect, job polling
├── registry.ts       ToolRegistry — registration with tier check;
│                     execute() with tier + Zod + filter
├── safety.ts         Pure data: every action name → tier (0/1/2/3)
├── validation.ts     validateTrueNASPath, validateDatasetName
├── consumers.ts      Live in-use probes: what depends on a dataset,
│                     a pool or a disk, asked of the system itself
├── approval.ts       Human approval: the Approver shape, the timeout,
│                     the decline/unavailable distinction. SDK-free
├── confirmation.ts   State-bound approval tokens — issue, verify,
│                     describe a drift. Knows nothing about TrueNAS
├── fingerprints.ts   Which live TrueNAS facts an approval binds to.
│                     Knows nothing about tokens
├── filters.ts        filterSensitiveFields — 3-layer matcher
├── resources.ts      12 read-only MCP Resources (filtered)
├── logger.ts         JSON-line stderr logger, gated by env
├── preflight.ts      Startup health check
├── version.ts        Build version (injected via esbuild --define)
├── types.ts          Shared types
├── tools/
│   ├── alert.ts          32 actions
│   ├── filesystem.ts     40 actions
│   ├── jobs.ts            2 actions
│   ├── network.ts        34 actions
│   ├── replication.ts    49 actions
│   ├── sharing.ts        36 actions
│   ├── storage.ts        34 actions
│   ├── system.ts         26 actions
│   ├── vm.ts             33 actions
│   └── index.ts          buildRegistry — wires all 9 modules
└── __tests__/            the suite; a few of the load-bearing files
    ├── safety.test.ts
    ├── registry.test.ts
    ├── client.test.ts
    ├── validation.test.ts
    ├── filters.test.ts
    ├── resources.test.ts
    ├── preflight.test.ts
    ├── logger.test.ts
    ├── doc-sync.test.ts
    └── integration.test.ts
```

The registry, safety classification, validation, and filter modules
are the pieces that make the action surface manageable. Everything
else is implementation detail.

## Transport: WebSocket JSON-RPC 2.0 (DDP)

TrueNAS SCALE's middleware exposes a WebSocket endpoint at
`wss://<host>/websocket`. The protocol on that endpoint is **DDP**
(Distributed Data Protocol — originally from Meteor.js), with method
calls modeled as JSON-RPC 2.0.

### Connection sequence

```
client → ws(s)://host/websocket
client → {"msg":"connect","version":"1","support":["1"]}
server → {"msg":"connected","session":"<uuid>"}

client → {"id":"<uuid>","msg":"method","method":"auth.login_with_api_key","params":["<api-key>"]}
server → {"id":"<uuid>","msg":"result","result":true}
```

After auth, calls follow the same `msg: "method"` shape:

```
client → {"id":"<uuid>","msg":"method","method":"pool.query","params":[]}
server → {"id":"<uuid>","msg":"result","result":[...]}
```

Filter syntax for `*.query` methods: `[[field, op, value]]` —
operators include `=`, `!=`, `>`, `>=`, `<`, `<=`, `~`, `in`, `nin`,
`OR`. Job-returning methods (`pool.scrub.scrub`, `pool.create`,
`update.run`, etc.) return a job ID; poll via `core.get_jobs` with
`[["id","=",jobId]]`.

### Why WebSocket and not REST

The TrueNAS REST API v2.0 isn't documented in the current TrueNAS
manual — the canonical surface in the published docs is 100%
WebSocket JSON-RPC 2.0. The official `truenas/truenas-mcp` from
iXsystems was wss-only and explicitly refused unencrypted `ws://`
(the middleware revokes API keys used over plaintext). That was the
direction signal, and TrueNAS 26.0 settled it by removing
`/api/v2.0/*` entirely.

The migration also eliminated a class of bugs: the REST API passed
dataset and pool IDs as URL path segments, which require URL
encoding. WebSocket passes them as method parameters. The encoding
class disappeared entirely.

### Client implementation notes

`src/client.ts` is the WebSocket implementation. Highlights:

- **Request multiplexing.** Pending requests are tracked in a
  `Map<string, PendingRequest>`. Each entry carries a `settled` flag
  to prevent double-resolution on the late-response race.
- **Single state-transition function.** `settlePending(id, mode,
  payload)` is the only place where a pending request is removed
  and resolved/rejected. Both the message handler and the timeout
  timer go through it. This was the fix for a subtle bug where
  timer-fire and message-arrival on the same id produced unhandled
  rejections.
- **Send-error handling.** `pending.set(id, req)` runs before
  `ws.send(...)`. Synchronous send errors (try/catch) and async send
  callback errors both route through `settlePending`.
- **Reconnect with idempotency.** On disconnect, in-flight requests
  are inspected. Read methods (`*.query`, `*.get_instance`,
  `*.config`, `core.get_jobs`) auto-retry post-reconnect. Everything
  else throws a typed `ReconnectAborted` error so callers can decide
  what to do.
- **Job polling backoff.** `waitForJob` uses exponential backoff
  (1s × 1.5, capped at 15s) and skips polls while the WebSocket is
  disconnected. The pure backoff function is exported as
  `nextPollDelay` for tests.
- **Per-connection TLS.** The `verifySsl` flag is passed to the `ws`
  library's `rejectUnauthorized` option. The server does not mutate
  `process.env.NODE_TLS_REJECT_UNAUTHORIZED`.

## The MCP tool surface

Only one tool is registered: `truenas`. Its four modes are **not** a
`mode` parameter — there is no such field in the schema. The mode is
implied by which of `category`, `action` and `detail` the caller
supplies:

```mermaid
stateDiagram-v2
    [*] --> ListCategories: no args, or category = "help"
    [*] --> ListActions: category only
    [*] --> Describe: detail = true + category (+ action)
    [*] --> Execute: category + action (+ params)

    ListCategories --> [*]: returns 17 category names + descriptions
    ListActions --> [*]: returns actions in category + tier markers
    Describe --> [*]: returns the same actions, descriptions untruncated
    Execute --> Tier0: tier check
    Tier0 --> [*]: error — not registered
    Execute --> Tier1: tier check
    Tier1 --> [*]: warning if no confirm/reason; execute if both
    Execute --> Tier2: tier check
    Tier2 --> [*]: warning if no confirm; execute if confirm
    Execute --> Tier3: tier check
    Tier3 --> [*]: execute
```

The hierarchy means the model's prompt budget pays for one tool
definition (the `truenas` tool) regardless of how many actions it ends
up using in a session. The size of that saving has not been measured;
see [`COMPARISON.md`](../COMPARISON.md). Discovery is a runtime call,
not a tools/list cost.

### Why detail mode is a separate mode and not a wider budget

`listActions` caps each parameter description at
`DESCRIPTION_BUDGET` (100 characters) and marks what it cut with
`[+]`. The cap is what keeps discovery cheap, and raising it would
raise the cost of **every** listing to pay for the few descriptions
that need the room, several of which carry safety caveats. (The gate
in `detail-mode-untruncated.test.ts` asserts that population is
non-empty — a count stated here would be a recorded fact with nothing
re-deriving it.)

So the budget stays and `detail: true` sits beside it as the uncapped
channel, priced only when a caller asks. Detail mode is **not** a
curated list of "actions worth describing": it covers every registered
action, with no per-action opt-in, because a hand-maintained list would
decay exactly where it mattered and nothing would say so.

`detail: true` is checked **before** the execute path — and before the
tier gates — so a request carrying it can never dispatch a handler.

A call that asks for detail **and** carries execution intent
(`params`, `confirm` or `reason`) is **refused**, not reinterpreted.
An earlier revision returned the description, which is fail-safe in
that nothing runs; but it presents a description as the outcome of the
action, so a caller that meant to execute reads success and never
learns the action did not run. Refusal is the only answer that cannot
be misread, and because the check precedes the tier gates the error is
about `detail` rather than about a missing confirmation.

The discriminator is execution **intent**, not the presence of
`action`: `detail: true` with a bare `action` is the documented way to
describe one action and must keep working, while `params`, `confirm`
and `reason` exist only to execute something. An empty `params: {}` is
not intent — that is what a client sends when it has nothing to pass.

The whole tool behaviour lives in an exported `dispatch()` that
`createMcpServer` registers as the tool's only callback, so the gate
is testable on the live path rather than through the SDK's private
registered-tool map.

## Safety architecture

### Why four tiers and not two

A binary destructive/non-destructive gate doesn't fit the surface:
`service_stop` is recoverable in 30 seconds; `disk_wipe` is not
recoverable at all. `dataset_delete` has consequences that demand an
explicit human reason. Most reads need no gate. The four tiers map
to four meaningfully different remediation costs:

```mermaid
flowchart LR
    A[Action being executed] --> B{Tier?}
    B -->|0| C["Never registered<br/>Use TrueNAS UI directly<br/>(8 actions)"]
    B -->|1| D{"confirm + reason?"}
    D -->|yes| E[Execute]
    D -->|no| F[Return warning]
    B -->|2| G{"confirm?"}
    G -->|yes| E
    G -->|no| F
    B -->|3| E
```

### Why tier 0 actions never register

These actions cannot be made safe within an MCP session. `system_reboot`
on a NAS that's serving SMB shares is not a recoverable mistake.
`truenas_api_call` (the upstream's raw-API escape hatch) makes every
other safety gate cosmetic — the LLM can route around the entire
classification by going to the raw API. The right answer for these
isn't "be more careful," it's "do this somewhere else."

The eight tier-0 actions:

- `system_reboot`, `system_shutdown` — recovery cost is "go reboot
  it manually if it doesn't come back."
- `truenas_api_call` — escape hatch.
- `cronjob_create`, `cronjob_update` — arbitrary shell command
  execution at root scope on the TrueNAS host.
- `initshutdown_create`, `initshutdown_update` — same, at boot or
  shutdown time.
- `system_config_upload` — replaces system config wholesale; one
  bad call removes admin access.

These aren't even discoverable. The model can't ask the registry to
list them.

### Why centralized enforcement, not per-handler

The upstream `spranab/truenas-mcp` puts `if (!confirm) return error`
checks inside individual handlers. That works until someone adds a
new handler and forgets the check. There's no compile-time signal,
no test signal, no fail-closed property.

The registry approach is fail-closed:

```ts
// src/registry.ts (sketch)
register(action) {
  const tier = ACTION_TIERS[action.name];
  if (tier === undefined) return;  // unclassified: not registered
  if (tier === 0) return;          // blocked: never registered
  this.actions.set(action.name, { ...action, tier });
}

execute(name, params) {
  const action = this.actions.get(name);
  if (!action) throw new Error(`Action not found: ${name}`);
  if (action.tier === 1) {
    if (!params.confirm || !params.reason) return warning(action);
  } else if (action.tier === 2) {
    if (!params.confirm) return warning(action);
  }
  const validated = action.schema.parse(params);
  const result = await action.handler(validated);
  return filterSensitiveFields(result);
}
```

A new action shipped without a tier classification is not registered,
so it is not callable. `src/__tests__/safety.test.ts` verifies the tier
map matches the registered set on every CI run, which is what keeps the
two from drifting apart.

The 32 in-handler `confirm` checks that survived from upstream remain
as defense in depth; they are not the primary gate.

### Why the server asks a person when it can, and never waits for one

The handshake's unexamined assumption, now stated: the design trusts that the
warning text reaches a human before `confirm: true` comes back. For a call that
arrives with nobody reading — a scripted client, a scheduled job, a gateway
relaying on behalf of a token — that is the only option available. For a client
with a user in front of it, MCP has a channel built for the job, and not using
it meant the most careful part of the safety story was the part this server had
no control over.

An unconfirmed tier 1/2 call now takes one of three exits:

1. a person is reachable and approves → execute, and record on the result that
   the approval came from a prompt rather than an argument;
2. a person is reachable and declines → **DECLINED**, with wording that tells
   the caller not to re-send it with `confirm: true`;
3. no person is reachable → the warning text, and the existing two-call
   handshake, byte for byte as before.

**Exit 3 is the pre-existing behaviour, and it is the one that makes this
safe to add at all.** A client that cannot elicit, one that claims it can and
errors, and one that never answers all arrive there — so adding a human
approval path cannot take away the one that works without a human. The
elicitation carries a **two-minute timeout** for the case that matters: a
gateway can advertise the capability for a session nobody is watching, so an
unbounded wait would convert a tool call into a hang — and a hung destructive
call is worse than a refused one, because the caller cannot distinguish it from
a slow one.

Three details that are easy to get wrong:

- **The prompt and the fallback are the same string**, built once by
  `buildWarning()`. Two renderings would drift, and the one a human reads is
  the one that matters.
- **A cancelled prompt counts as declined, not as unavailable.** Falling back to
  the handshake there would let the caller approve on the person's behalf
  moments after they chose not to.
- **An already-confirmed call never prompts.** An agent supplying `confirm` has
  been through whatever approval its operator requires; asking a second person
  would be a new gate rather than a fallback.

An elicited approval needs no `confirm_token`: the state was read inside the
same call and shown to the person who approved it, so there is no second round
trip for drift to happen in. The result therefore does **not** carry the
"approval was not state-bound" note, which would be false.

### Why an approval is bound to the state it was given against

`confirm: true` is a boolean. It carries no information about *which* state was
approved — and between the warning and the confirmation, the world moves. The
warning describes a dataset with three snapshots and one SMB share; the
approval comes back as a bare `true`; and in the meantime that dataset can have
been destroyed and recreated under the same name. The approval is for a
description and the execution is against whatever is there now. That is
time-of-check to time-of-use, with ZFS datasets on the other end of it.

A warning for one of the four fingerprinted actions now prints **the live state
it was issued against** and a `confirm_token` that commits to those facts. When
the confirming call presents the token, the state is read again and compared.

**Warn-only, deliberately.** On a mismatch the action still runs, and the
result is annotated with the facts that moved — `created: approved against
"1780675968", now "1780999999"`. Starting fail-closed on a signal nobody has
measured is how a gate gets a flag passed past it in its first week.
`FAIL_CLOSED_ON_DRIFT` in `confirmation.ts` is the single constant that changes
it, `driftShouldRefuse()` is read in exactly one place, and `describeVerdict()`
already renders the refusal wording, so the fail-closed behaviour is reviewable
before it is switched on. A test pins the constant to `false` so a flip is a
visible change with a failing test attached.

**Choosing the facts is the design.** The test applied to each one was "would a
change here mean the approval was for something else?":

- **A dataset's `creation` timestamp.** The fact most worth having, and the one
  no boolean can see: same name, different dataset.
- **A disk's `serial`.** Device names are assigned in discovery order, so the
  `sdb` someone approved wiping is not necessarily the `sdb` that is there
  after a reboot or a hot-swap.
- **A pool's `guid`**, not its name or id — a pool can be exported and a
  different one imported under the same name and id.
- **The newest snapshot's `createtxg`**, so a periodic task firing between
  approval and rollback is visible rather than silently rolled past.
- Plus the dependant set and process count from `consumers.ts`, so the
  approval is bound to the same dependency list the refusal would have shown.

Four smaller decisions, each of which could have gone the other way:

- **Every failure mode is distinguished.** `drift` (the world moved),
  `mismatched` (this approval was for another action or other parameters),
  `expired` (merely old), `unreadable` (malformed, tampered, or minted before a
  restart). Collapsing them into "invalid token" would make the useful one —
  drift, with the fields named — indistinguishable from a typo.
- **An unreadable fact is recorded as `"unreadable"`, not omitted.** Omitting
  it would make the token silently narrower than it looks, and a narrower token
  reports fewer drifts without saying so.
- **The annotation is a separate content block**, appended after filtering. The
  handler's own block is usually JSON; a note spliced into it would corrupt the
  JSON or be read as part of the response.
- **An approval with no token is annotated as not state-bound** — but only for
  an action that *has* a hook, where a token was offered and declined.
  Everything else behaves exactly as before.

**This is not a security boundary and must not be described as one.** A
caller that does not want its approval bound to state simply omits the token,
which is indistinguishable from the unhooked path. Signing exists so a tampered
or foreign token is *reported* rather than believed; the signing key is random
per process and never persisted, so a token does not survive a restart — which
is the honest answer, since the state it described cannot be vouched for
afterwards. The value here is correctness, not authorization.

The state read happens **only** when a token is presented, so the common path
pays nothing for a comparison nobody asked for. Layering is kept strict:
`registry.ts` receives a `StateBinder` and still contains no TrueNAS client and
no middleware method name.

### Why destructive actions ask the system what is using the target

A confirmation gate asks the **caller** whether it means to do something. It
never asks the **system** whether anything else depends on the target. Those
are different questions, and the tier system only ever answered the first.

`src/consumers.ts` answers the second, and four actions refuse until it has
been read: `dataset_delete`, `pool_export`, `snapshot_rollback` and
`disk_wipe`. Each refusal names every dependant it found and is overridden by
a **named** parameter (`acknowledge_consumers`, `acknowledge_pool_member`) —
never by a general force flag, so a caller cannot acknowledge a class of
hazard it was never shown.

**The source of truth is the middleware's own dependency registry**, not a
list kept here. `pool.dataset.attachments` and `pool.attachments` are what
the TrueNAS UI warns from; asking them means a consumer type TrueNAS adds
after this code was written still produces a refusal. A hand-maintained list
of "things that might use a dataset" would be correct on the day it was
written and silently incomplete afterwards, which is the decay pattern this
codebase gates against everywhere else. Measured on 2026-12-02 against
TrueNAS 27.0, those calls reported `SMB Share`, `Snapshot Task`, `VM`, `LXC`,
`Docker` and `Apps` without `consumers.ts` knowing any of those names.

Four decisions inside it are less obvious than the idea:

- **A failed probe counts as in use.** A middleware error leaves the
  attachment list empty, which is indistinguishable from "nothing depends on
  this" and means the opposite. The refusal says the report is incomplete and
  names the probe that failed.
- **Process command lines are reported as pid, name and service — never
  verbatim.** A command line is free text that can carry a credential passed
  as an argument, and this server's response filter matches field *names*, so
  it is structurally incapable of redacting a secret inside a string. Naming
  the process identifies what to stop; reproducing its arguments would open a
  new unredactable channel.
- **iSCSI extents are probed a second time, directly.** The attachment
  registry was verified against live SMB, VM, LXC, Docker and Apps consumers;
  it was **not** verified against an iSCSI extent, because the measured system
  has none. "The registry probably covers it" is an assumption with an
  exported zvol behind it, so extents are also asked about by name and the
  answers merged. If it turns out the registry does report them, this is a
  duplicate mention rather than a wrong one.
- **`disk.query`'s `pool` field is not used, because it does not work for
  this.** Measured on a system with two imported pools and 12 disks: every
  record reported `pool: null`, the ten pool members included. A guard on that
  field would have been green and wrong on every disk it existed to protect.
  `pool.get_disks` and `boot.get_disks` are asked instead, because they derive
  from the pools themselves.

**Scope, carried with the claim.** The dependency behaviour was measured on
one system, on TrueNAS 27.0, across 476 datasets: 421 had no attachment at
all, 55 had at least one, and 25 had an attachment that was not a periodic
snapshot task. So refusing on every attachment fires on roughly 12% of
datasets on that system. `ADVISORY_ATTACHMENT_TYPES` in `consumers.ts` is the
one-line narrowing if that proves too noisy in practice; it is deliberately
empty, and a test asserts it is, so narrowing it is a visible change rather
than a quiet edit.

This is **not** a policy engine and does not contradict the non-goal below. It
varies nothing per caller: every caller gets the same refusal for the same
live state, and what changes the answer is the state of the system rather than
who is asking.

## Response filtering

Every handler return value passes through `filterSensitiveFields`
before reaching the MCP transport. The function is recursive (handles
nested objects and arrays) and deterministic.

### Three-layer matcher

```mermaid
flowchart TD
    Field["Field name encountered<br/>(e.g. 'pool_key')"] --> Allow{"In NEVER_REDACT?"}
    Allow -->|yes| Pass["Pass through unredacted"]
    Allow -->|no| Exact{"In SENSITIVE_KEYS?"}
    Exact -->|yes| Redact["Replace value with [REDACTED]"]
    Exact -->|no| Suffix{"Matches a suffix pattern?"}
    Suffix -->|yes| Redact
    Suffix -->|no| Pass
```

**Layer 1 — exact key matches** (57 entries, case-insensitive). Direct
hits on names like `password`, `privatekey`, `unixhash`, `salt`,
`bindpw`, `recovery_codes`, `auth_token`, `host_key`, etc.

**Layer 2 — suffix patterns** (9 entries). Catches flat-named fields
that don't match an exact rule:

```ts
/_password$/i, /_passwd$/i, /_passphrase$/i,
/_token$/i, /_secret$/i, /_seed$/i,
/_private_key$/i, /_credentials$/i, /_pin$/i
```

**Layer 3 — `NEVER_REDACT` allowlist** (15 entries). Wins over both
layers above. This protects:

- TrueNAS internal identifiers that happen to end in `_key`:
  `id_key`, `pool_key`, `vdev_key`, `device_key`.
- Password-policy descriptors: `password_disabled`,
  `password_history`, `min_password_length`, `max_password_age`,
  `last_password_change`, `ssh_password_enabled`.
- Public-key material that's access-control-relevant but not secret:
  `public_key`, `sshpubkey`, `authorized_keys`.

The allowlist is the reason a generic `_key$` rule isn't safe — it
would over-redact half the TrueNAS schema.

### Why values are scrubbed, and not just field names

The three-layer matcher above matches **field names**. A secret with no field
name — a bare string result, a line inside a middleware error message, a
traceback frame quoting the arguments that caused the failure — has nothing to
match, so the filter is structurally incapable of touching it.
`src/tools/jobs.ts` recorded that as a known residual, deliberately not fixed
at the time.

`scrubSecretValues()` closes it for the shapes that can be recognised honestly:
private key blocks, a TrueNAS API key, and the published token formats of
GitHub, Slack, GitLab, AWS, Hugging Face, Anthropic and OpenAI, plus a JWT and
a password inside a `scheme://user:pass@host` connection string. It runs on
every string leaf regardless of field name, and — this is the part that was
missing entirely — on **non-JSON text**, which is the branch that previously
returned its input unchanged.

**There is no entropy or bare-length heuristic, and that is a measurement
rather than a preference.** Against the real responses of 83 tier-3 read
actions on a live system, these patterns match **nothing**, while the
generic candidates tried alongside them matched:

| Candidate rule | Hits on real read output |
|---|---|
| `[0-9a-f]{32,}` | 51 — container image digests, internal ids |
| `[A-Za-z0-9+/]{40,}` | 500 |
| `[A-Za-z0-9]{24,}` | 159 — app ids, dataset path components |

A filter that redacts an image digest 51 times across those reads is a filter
somebody switches off, and the field-name layer goes with it. The floor to
protect is "never mangles a normal read". One pattern is length-shaped rather
than format-anchored — the TrueNAS API key, `<id>-<40+ alnum>`, which TrueNAS
gives no prefix — and a test names it as the single exception so a second one
cannot be added quietly.

Two honest limits: the patterns are word-boundary anchored, so a credential
concatenated into a longer word is not matched; and the deal this makes is
"secrets that look like credentials from a service that publishes a format",
never "any high-entropy string".

**A redactor can be a denial of service, and this one was.** The first
version of the URL-credential pattern was `[a-z][a-z0-9+.-]*:\/\/…`, which
backtracks catastrophically: a long run of letters matches the star, fails to
find `://`, and the engine retries from the next offset — quadratic in the
length of the text. Scrubbing a 256 KiB response never finished, and responses
far larger than that are routine here. Every quantifier is now bounded, and a
test scrubs a megabyte of deliberately hostile text with a time limit. The
real corpus scrubs in 75 ms.

### Why an over-large response is refused rather than truncated

There was no cap at all. `capResponseText()` adds one, defaulting to **256 KiB**
and overridable with `TRUENAS_MAX_RESPONSE_BYTES` (`0` disables it).

**The number came from measuring, not from the obvious choice.** Of those same
83 real read responses:

Three stood out — `dataset_list`, `app_available` and `snapshot_list`, all
between roughly 1 MiB and 3.5 MiB — and the fourth largest was 76 KiB.

Those three are routine, correct reads, and `dataset_list` is about as routine
as this server gets — so the cap has to sit above the long tail rather than
below them. Any cap between 76 KiB and roughly 1 MiB refuses
exactly those three and passes the other 80, so the measurement does not by
itself pick a figure in that range; 256 KiB is chosen for room above the
76 KiB fourth-largest, so ordinary growth in a response does not start
refusing reads that are fine today.

**Scrub first, cap second.** Cutting first and scrubbing the remainder would
let a credential that straddles the cut survive as an unmatched fragment: the
pattern no longer matches because half of it is gone, so the scrubber reports
clean on text that still carries most of a key. A test asserts both orders and
shows the hazard the wrong one creates.

**An over-cap response is refused, not truncated.** Truncated JSON either
fails to parse or — the dangerous case — parses as something smaller that looks
complete. The refusal names the size, names the cap, points at the action's own
`limit`/`offset`/filter parameters, and includes a 1.5 KiB fragment labelled as
a fragment so a caller can see the shape of what it asked for without being
able to mistake it for the answer. This is the same choice already made for
`filesystem_get` ("large files are refused, not truncated silently") and for
`listdir`. `filesystem_get` itself is **exempt**: it exists to return bytes and
its caller already named a budget in `max_bytes`, and two limits disagreeing
about one transfer is worse than one.

### Why post-call, not pre-call

The redaction is about what reaches the LLM context, not what reaches
TrueNAS. A pre-call filter would need to know every method's parameter
shape — a much larger surface than knowing field names in returns.
The TrueNAS API itself decides what fields show up in a response;
all we can do is sanitize on the way out.

`npm run audit:counts` prints the current layer sizes. The
`doc-sync.test.ts` test asserts that those numbers match what
CLAUDE.md claims, so drift is a CI failure.

## Path validation

`validateTrueNASPath(path)` runs at the boundary of every
filesystem-touching handler. The rules:

- Must start with `/mnt/`. TrueNAS pools live under `/mnt/<pool>/`;
  any other prefix is either a host path (`/etc/`, `/root/`,
  `/var/`) or an unsafe construction.
- No `..` path COMPONENT. Traversal is blocked at the entry point
  rather than trusted to the OS, but only a whole component traverses:
  `backup..2026` is an ordinary directory name, and every consumer of
  these paths resolves them on the TrueNAS host, where that is all it
  can mean. The split is on `\` as well as `/` because an SMB share
  path is read by software whose client protocol treats a backslash as
  a separator: matching components on `/` alone would start accepting
  `/mnt/tank/..\etc`, which the old substring rule refused. Everything
  this rule refuses, the substring rule refused too, so it is a strict
  subset and no path that worked before stops working.
- Encoded forms (`%2e%2e`) are deliberately not decoded. A path
  travels inside a JSON-RPC parameter list, and the two file-transfer
  actions send it in a multipart body rather than a URL, so no layer
  below this one percent-decodes it.
- No null bytes. Defense against truncation tricks.

`validateTrueNASPath` runs at 25 call sites across `filesystem.ts`,
`sharing.ts` (SMB / NFS share `path`, iSCSI extent file `path`),
`replication.ts` (cloudsync / cloud_backup / rsync `path`),
`network.ts` (user `home`) and `storage.ts`
(`dataset_set_permissions`).

`validateDatasetName(name)` is the lighter validator for ZFS dataset
names (e.g., `tank/data`):

- The character set TrueNAS accepts: letters, digits, `_`, `-`, `.`, `:`
  and space
- Max length 255
- No component that is exactly `.` or `..`, which is not the same as
  refusing those characters anywhere — `tank/backup..2026` is a valid name
- No empty component, and no leading or trailing `/`
- No trailing space; an interior space is accepted
- No `@`, `#` or `%` — the first two delimit a snapshot and a bookmark, and
  ZFS reserves the third for internal clones
- No null bytes

The rule is taken from `truenas_pylibzfs.name_is_valid(type=ZFS_TYPE_FILESYSTEM)`
and OpenZFS `entity_namecheck()`, so that a name the pool itself accepts is
not refused before the call.

It runs at 24 call sites, in 21 handlers, among them `dataset_zfs_query`,
`dataset_create`, `dataset_delete`, `snapshot_list` and
`snapshot_rollback` in `storage.ts`, and `replication_create`
(`source_datasets[]` and `target_dataset`) and `replication_restore`
in `replication.ts`. `dataset_create` also routes `/mnt/`-prefixed
input through `validateTrueNASPath` for defense in depth.

## Schema validation

Every handler has a Zod schema for its parameters. The registry runs
`schema.parse(params)` before dispatching to the handler. Schema
violations reject before any TrueNAS call is made.

A few high-risk methods have particularly tight schemas:

- **`pool.create`** — pool name regex, vdev `type` enum
  (`STRIPE`/`MIRROR`/`RAIDZ1`/`RAIDZ2`/`RAIDZ3`/`DRAID*`), encryption
  algorithm enum, passphrase length.
- **`pool.dataset.create`** — `type` enum (`FILESYSTEM`/`VOLUME`); the
  dataset name is checked by `validateDatasetName` in the handler rather
  than by a schema pattern.
- **`replication.create`** — `direction`, `transport`, `lifetime_unit`
  enums; name length bounded.
- **`sharing.smb.create`** — `purpose` enum from the documented set;
  share name regex.
- **`vm.create`** — `bootloader` enum; vcpu and memory bounds.
- **`vm.device.create`** — `dtype` enum.
- **`interface.create`** — `type` enum and name pattern.
- **`disk.wipe`** — `mode` enum (`QUICK`/`FULL`/`SECURE`).
- **`system.general.update`** — object schema covering only the
  documented fields. Unknown keys are refused by the registry before
  dispatch, not by the schema: parameters are parsed with Zod's default
  `.strip()`, so an unknown key is dropped rather than rejected, and the
  registry compares what was sent against what the action declares.

The motivation: TrueNAS occasionally adds undocumented fields between
releases. Better for the schema to fail visibly and update than to
silently accept whatever the LLM produced.

## MCP Resources

`src/resources.ts` exposes 12 read-only MCP Resources for at-a-glance
state — pools, datasets, snapshots, shares, alerts, system info,
network configuration, etc. Resources go through the same
`filterSensitiveFields` pipeline as tool returns.

`src/resources.ts` uses `Promise.allSettled` for fan-out queries (e.g.,
the `shares` resource queries SMB, NFS, and iSCSI in parallel). A
single failed source surfaces in a `_errors` field on the response
rather than blackholing the entire read.

## Build pipeline

```mermaid
flowchart LR
    Src["src/*.ts"] --> Tsc["npm run build<br/>(tsc)"]
    Tsc --> Dist["dist/*.js"]
    Dist --> Bundle["npm run bundle<br/>(esbuild)"]
    Bundle --> CJS["dist/bundle.cjs"]
    CJS --> Pkg["@yao-pkg/pkg"]
    Pkg --> Bin["dist/sr-truenas-mcp<br/>(Linux x64 binary, ~78MB)"]
```

The bundle step injects `__BUILD_VERSION__` (`<pkg.version>+<git-short-sha>[.dirty]`)
via esbuild `--define`. `--version` / `-v` print this stamp at runtime,
so the deployed binary identifies itself without sha256 detective work.

CI publishes:

- `sr-truenas-mcp-linux-x64.tar.gz` — the binary in a tarball.
- `sr-truenas-mcp-linux-x64.tar.gz.sha256` — checksum.
- `sr-truenas-mcp-linux-x64.spdx.json` — SBOM (Anchore's
  `sbom-action`).
- `sr-truenas-mcp-<version>.tgz` — the packed release tarball. It is not
  published to a package registry.

A Docker image is published to
`ghcr.io/staticrevolution-com/sr-truenas-mcp:<tag>` and `:latest`. The package is
**not public**: an unauthenticated pull is rejected, so the published binary is
the route for anyone without access to it.

## CI doc-sync gate

`src/__tests__/doc-sync.test.ts` reads the numerical claims in
`CLAUDE.md` (filter pattern counts, per-tier action counts, validation
call sites) and asserts they match what's actually in the source. CI
fails if anyone edits `src/filters.ts` without updating the docs to
match.

`npm run audit:counts` (`scripts/audit-counts.mjs`) produces the same
numbers manually. The two share counting logic; the doc-sync test
loads the script's count function and compares against `CLAUDE.md`'s
declared values.

This is one of those discipline-over-tooling moments — the test
exists because stale documentation is one of the most common failure
modes in homelab tooling, and a CI gate is more reliable than memory.

## What the architecture is not

A few non-goals worth being explicit about:

- **Not a multi-tenant control plane.** Single TrueNAS, single API
  key, single MCP session. Multi-tenant orchestration belongs at a
  higher layer (an agent that manages multiple instances of this
  server, each scoped to one TrueNAS).
- **Not an audit-logging system.** TrueNAS has its own audit log;
  duplicating it here would invite drift. The MCP server logs
  per-call timing and lifecycle events to stderr; what was *done* is
  on the TrueNAS side.
- **Not a policy engine.** The four-tier classification is fixed in
  `src/safety.ts`. There's no runtime mechanism to make tier 1
  actions tier 2 for "trusted" callers, and that's deliberate — a
  policy mechanism would introduce a new bypass surface and
  shouldn't exist without a real use case.
- **Not a DSL.** The tool surface is what TrueNAS exposes, named the
  way TrueNAS names it. There's no semantic translation layer
  ("create-shared-folder" → SMB share + permissions + ACL). That
  level of abstraction is a different project.

If you want one of those things, build it on top of this. This is the
plumbing.
