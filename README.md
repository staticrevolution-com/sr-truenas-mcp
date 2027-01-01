# sr-truenas-mcp

A hardened [Model Context Protocol](https://modelcontextprotocol.io/) server
for [TrueNAS SCALE](https://www.truenas.com/truenas-scale/). 279
safety-tiered actions across 17 categories of TrueNAS surface, exposed
through a single hierarchical MCP tool over WebSocket JSON-RPC 2.0.

[![CI](https://github.com/staticrevolution-com/sr-truenas-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/staticrevolution-com/sr-truenas-mcp/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/staticrevolution-com/sr-truenas-mcp?display_name=tag&sort=semver)](https://github.com/staticrevolution-com/sr-truenas-mcp/releases)
[![License: PolyForm-NC 1.0](https://img.shields.io/badge/license-PolyForm--NC--1.0.0-blue)](LICENSE)

> **Free for non-commercial use.** Personal, hobbyist, educational,
> charitable, governmental, and research use is covered by the included
> PolyForm Noncommercial 1.0.0 license. Commercial use requires a separate
> paid license — contact `admin@staticrevolution.com`.

---

## Disclaimer

This software is provided as-is, with no warranty. By design it performs
destructive operations on a TrueNAS system — deleting datasets, modifying
shares, wiping disks, applying updates — and it does so on behalf of an
LLM acting as a privileged operator. Warren Kelly and Static Revolution
LLC accept no liability for data loss, downtime, or other damages
resulting from its use. Read the safety-tier system in
[Architecture](#architecture) and test against a non-production TrueNAS
before pointing it at anything you care about.

---

## Why this exists

I built this so AI agents could actually manage my TrueNAS server, not
just read its status: reorganize ZFS datasets, manage shares, configure
replication, and the rest of the surface a NAS admin uses day to day. The
two existing options at the time didn't fit:

- The **upstream `spranab/truenas-mcp`** project covered most of the API but
  ran on TrueNAS's REST API v2.0 (which doesn't appear in the current
  TrueNAS docs at all — the canonical transport is WebSocket JSON-RPC 2.0)
  and had no safety surface beyond per-handler `confirm: true` checks. When I
  forked it in April 2026 it was two commits, with no tests and no CI.
  Treating an LLM as a privileged operator on this kind of surface needed
  more than that.
- The **official `truenas/truenas-mcp`** from iXsystems was well built but, at
  that point, intentionally narrow — 52 tools, with ZFS dataset management
  limited to `create_dataset` and `query_datasets`. No delete, no update, no
  snapshot CRUD, no replication, no iSCSI, no certificates. It was marked
  "Research Preview, not for production use." For my use case that wasn't
  workable.

Both have moved on since. [`COMPARISON.md`](COMPARISON.md) records where the
three stand, with the date each figure was measured.

So I forked spranab's project, migrated the transport to WebSocket, added
a four-tier safety classification with centralized enforcement at the
registry layer, added response filtering for sensitive fields, added path
and dataset-name validation, and wrote a test suite. See
[COMPARISON.md](COMPARISON.md) for the full breakdown.

---

## What it does

279 actions across 17 categories. The full surface (with safety tiers)
is documented at runtime via the `truenas` tool's discovery modes; the
short version:

| Category (count) | Coverage |
|---|---|
| `storage` (34) | Pools — create, export, update, status, scrub, replace a disk, attachments, member disks. Datasets — CRUD, promote, quotas, permissions, lock/unlock plus encryption summary, and a raw `zfs_query` for the subtrees `pool.dataset.query` hides. Snapshots — create, delete, get, list, clone, rollback. Periodic snapshot tasks — CRUD plus run-on-demand |
| `data_protection` (45) | Replication tasks (CRUD, run, restore), cloud sync (CRUD, run, abort, restore, credentials, bucket and directory listing, providers), cloud backup (CRUD, run, abort, snapshots), rsync tasks (CRUD, run), SSH keychain credentials, and list/delete/run for the cron and init/shutdown scripts whose *creation* is tier 0 |
| `sharing` (36) | SMB, NFS and iSCSI — share CRUD and per-protocol config, plus iSCSI targets, extents, portals, initiators, target-extent mappings and live sessions |
| `filesystem` (10) | File **content** read and write (`filesystem_get` / `filesystem_put`, over HTTPS rather than the WebSocket), `stat`, `listdir`, `mkdir`, `chown`, bounded recursive `disk_usage`, POSIX permissions, and NFSv4 ACL get/set |
| `system` (25) | `system_info`, version (and this server's own build version), the authenticated credential's own roles (`system_whoami`), general and advanced config, services (start/stop/restart/update), NTP servers, mail config and send, API keys, config **download** (config *upload* is tier 0), and job lookup (`job_get`, `job_list`) for the asynchronous actions that return a job id |
| `update` (14) | Update check, download, apply, config — and **boot environments** (create, activate, delete, keep, list) plus boot-pool state, attach, detach and scrub |
| `network` (15) | Interface CRUD, global config, static routes, IPMI info, a summary view, and the staged-change lifecycle: commit, check-in, rollback |
| `account` (16) | User CRUD, set-password, shell choices; group CRUD; privilege/role CRUD |
| `app` (17) | App CRUD, start/stop, upgrade, rollback, redeploy, image pull and outdated-image check, the available-app catalog and categories, and Docker runtime config/status |
| `vm` (16) | VM CRUD, clone, start/stop/restart, status, available memory, display URI, and device CRUD |
| `disk` (7) | Query, get, update, wipe, temperatures, SMART **results**. `disk_smart_test_run` is registered but cannot start a test: the WebSocket API has no method for it, and the action says so rather than failing silently |
| `certificate` (8) | Certificate create/delete/get/list, ACME server list, ACME DNS-authenticator create/delete/list |
| `directory` (8) | Directory-services status, config, update, leave, cache refresh; Kerberos config, realms, keytabs |
| `service_config` (12) | Per-service config read/update for SSH, FTP, SNMP and UPS, plus system tunable CRUD |
| `reporting` (3) | Reporting config, the available graph list, and time-series data |
| `alert` (10) | Alert list, dismiss, restore, categories, policies; alert-service CRUD and test |
| `audit` (3) | Audit log query, audit config read and update |

Category names are the ones the dispatcher accepts, and the counts are what
it registers — both are asserted against `src/` by the test suite, so this
table cannot drift from the code without CI failing.

The official server's own tool list is in
[`truenas/mcp`](https://github.com/truenas/mcp), which replaced
`truenas/truenas-mcp` in December 2026.

---

## What makes it different

Three things, in roughly the order they matter:

**Single hierarchical tool.** The MCP server registers one tool — `truenas` —
not 279. The model spends prompt budget on one tool definition instead
of 279 separate JSON Schemas; the size of that saving has not been
measured. Action discovery is a runtime call (`truenas({})` →
`truenas({ category: "storage" })` → `truenas({ category: "storage",
action: "dataset_create", params: { ... } })`). For a session that uses ten different
TrueNAS actions, the prompt cost is roughly the same as one. This is
inherited from spranab's design and is the single biggest reason
hierarchical works as a pattern at this surface size.

**Centralized safety at the registry layer, not per-handler.** Every
action has a tier in `src/safety.ts` — a pure data file. The registry
checks the tier before dispatching to the handler. Tier 0 actions never
register, so they're not even discoverable. Tier 1 requires `confirm:
true` AND a `reason` string. Tier 2 requires `confirm: true`. Tier 3 is
open. New actions ship unable to register if they're not in the tier
map — which is the property I wanted: a contributor cannot add an
action without making a classification decision.

**Centralized response filtering.** Every handler return value passes
through `filterSensitiveFields` in `src/filters.ts` before reaching the
MCP transport. Three layers: 58 exact key matches (`password`,
`privatekey`, `unixhash`, `salt`, …), 10 suffix patterns (`_password$`,
`_token$`, `_secret$`, …), and a 15-entry allowlist that protects
benign `*_key` identifiers (`id_key`, `pool_key`, `vdev_key`),
password-policy descriptors, and public-key material. The allowlist
matters — without it, suffix matching would redact things like
`pool_key` (a TrueNAS internal identifier) and break legitimate reads.

Everything else — path validation, dataset-name validation, schema
tightening on high-risk methods, structured logging, the standalone
binary build, CI — falls out of those three decisions.

---

## Who this is built for

**A TrueNAS administrator, working through an AI client.** This is an MCP
server: the operator is a person who already runs a TrueNAS and who wants
to drive it by asking — in Claude, in another MCP client, or through an MCP
gateway that several clients share. The agent is the interface, not the
customer.

That matters for what follows, because "unattended" is a **calling
pattern**, not this product and not its buyer. Some calls arrive with the
admin reading every line; some arrive from a scripted or scheduled client
with nobody watching; the same server has to be correct in both cases. So
the design target is not "built for robots" — it is that **no safety
property here depends on which of those is true**, and three choices follow
that would be different in a server that assumed a person is always
present:

- **Tier 0 actions are not registered at all.** A design that assumes a
  human is watching can afford to show a dangerous action and rely on
  someone refusing it. These eight are removed from discovery instead,
  because the answer for them is "do this somewhere else", not "be more
  careful" — and that holds whether or not anyone is reading.
- **The confirmation handshake needs no interactive client.** Tier 1 and
  tier 2 gates are satisfied by arguments on a second call, so they work
  identically for a chat client, a scripted one, and a gateway relaying on
  behalf of a token. Nothing in the gate blocks waiting for a person who
  may not be there. For the four widest-blast-radius actions the warning
  also carries the live state it was issued against and a `confirm_token`
  bound to it, so an approval that went past a human — and took minutes
  doing it — can be checked against the state it was actually given for.
  And where the client *can* reach a person, the server asks them directly
  through MCP elicitation rather than hoping the warning was relayed — see
  [`docs/CONFIGURATION.md`](docs/CONFIGURATION.md#human-approval-elicitation).
- **Authorization is expected to live outside this server.** There is no
  per-caller policy engine here, deliberately — a tier is a property of the
  action, not of who asked. Narrowing *which* client may run *what* belongs
  to a gateway's per-token RBAC, whose default-deny grants can fence a
  single dispatcher action by argument. Where a whole deployment should hold
  no write surface at all, [`--read-only`](#read-only-mode) removes it at
  startup.

**A human in the loop is the normal case, and tier 1 is where the server
says so.** An action inside the caller's tiers needs nobody. An action at
tier 1 is asking for a decision somebody should own, and this server's job
is to make that decision presentable — a named action, its real parameters,
and the live state it was approved against — whether the approver is
reached through MCP elicitation, a gateway's approval channel, or a chat
transcript the admin is reading.

---

## Quick install

The fastest path:

```bash
# Download the binary from the latest release
curl -L https://github.com/staticrevolution-com/sr-truenas-mcp/releases/latest/download/sr-truenas-mcp-linux-x64.tar.gz | tar xz
chmod +x sr-truenas-mcp

# Verify
./sr-truenas-mcp --version

# Run
TRUENAS_URL=wss://truenas.local:444 \
TRUENAS_API_KEY=$(cat ~/.truenas-key) \
TRUENAS_VERIFY_SSL=false \
./sr-truenas-mcp
```

Linux x64 only for the binary distribution. Other platforms clone this
repository and build it: `npm install && npm run build && node dist/cli.js`.
There is no package-registry install.

For Docker, Claude Code / Claude Desktop / VS Code MCP integration,
see [`docs/INSTALL.md`](docs/INSTALL.md).

---

## Configuration

Two required environment variables, and one most installs will need:

| Variable | Example | Notes |
|---|---|---|
| `TRUENAS_URL` | `wss://truenas.local:444` | Must be `wss://`. The port is the TrueNAS web UI's HTTPS port — 443 unless changed; 444 here is the development system's. The TrueNAS middleware revokes API keys used over `ws://` |
| `TRUENAS_API_KEY` | `1-...` | Generated in TrueNAS UI: User → API Keys → Add. Key needs admin scope for the actions you intend to run |
| `TRUENAS_VERIFY_SSL` | `false` | Optional. Set `false` for self-signed certs (most home installs); leave unset or `true` for properly issued certs |

Optional: `TRUENAS_READ_ONLY`, `TRUENAS_LOG_LEVEL`,
`TRUENAS_KEEPALIVE_INTERVAL_MS`, `TRUENAS_SKIP_PREFLIGHT`,
`TRUENAS_DATASET_FENCE`. Full reference
at [`docs/CONFIGURATION.md`](docs/CONFIGURATION.md).

### Read-only mode

`--read-only` (or `TRUENAS_READ_ONLY=1`) registers **only actions that read**.
Every action that changes anything is dropped at startup rather than refused at
dispatch, so it is absent from discovery entirely — a model never plans a
write it will not be allowed to make. A call to a withheld action is refused
as *withheld*, never as *unknown*, so a caller cannot conclude the server
lacks the capability. The flag is a property of the process, not of the
caller, and it cannot be turned off from the other side.

It constrains this server, not the API key the server holds. For a
deployment that genuinely cannot write, pair it with a TrueNAS API key owned
by a `READONLY_ADMIN` account — details in
[`docs/CONFIGURATION.md`](docs/CONFIGURATION.md#truenas_read_only----read-only).

### Dataset fence

`TRUENAS_DATASET_FENCE` limits a process to a set of datasets, so a narrowly
scoped instance can be handed to an automated caller. **It is off unless set,
and when it is unset nothing about this server changes.** It is meant for a
second instance registered beside an ordinary one, not for the ordinary one.

Two modes:

| | |
|---|---|
| `prefix` | `TRUENAS_DATASET_PREFIX=pool/apps/_fenced` plus `TRUENAS_DATASET_APPS=app-a=pool/apps/app-a,...`, each app paired with the one dataset it may be cloned from. For throwaway clones |
| `exact` | `TRUENAS_DATASET_ALLOWLIST=pool/apps/app-a,...`. Permits `snapshot_rollback` and nothing else |

What it does, in prefix mode:

- **Actions are allow-listed** — seven of them, reads included. Everything else
  is refused, so an action added to this server later is refused by default.
- **Parameters are allow-listed per action**, not merely screened for known
  flags. A clone or create call can carry dataset properties, and a
  `mountpoint` among them would place the copy over a production path — which
  no dataset check would catch, because the dataset named is legitimate.
- **`recursive`, `recursive_clones`, `force`, `acknowledge_consumers` and
  `acknowledge_snapshot_destruction` are refused on every action**, whatever
  their value. Each widens a destroy past the dataset named, or overrides a
  refusal this server raised deliberately.
- **A clone's destination must be exactly `<prefix>/<app>`**; its source must
  **equal** that app's paired dataset. That is the one place a fenced call may
  read from outside the fence, since a clone has to come from somewhere, and
  the pairing is what stops the source being chosen freely. Every other action
  must target something strictly
  under the prefix.
- **Lists return nothing from outside**, enforced on the result rather than on
  the query, because both list filters are optional and absent means
  everything. A list whose rows cannot be attributed to a dataset is withheld
  rather than returned.
- **Snapshot ids and names must name exactly one snapshot** — one `@`, and a
  strict character set on both halves. ZFS accepts ranges (`a%b`) and comma
  lists, either of which lets one id name several snapshots; `@`, `#` and `%`
  are refused inside a dataset path for the same reason, so a snapshot id
  cannot be handed to an action that expects a dataset.
- **`snapshot_list` requires a dataset.** The action treats it as optional, but
  `limit`/`offset` are applied by the server while the fence filters the page
  that comes back — so an unscoped query returns a page of the whole pool,
  narrowed to nothing, and an empty list reads as "there is nothing here".
- **A fenced process registers no MCP resources.** They hold their own
  middleware calls and so are not reached by the fence; one of them lists
  every dataset on the box.
- **It fails closed at boot.** A mode set without its data, an empty or
  malformed list, a duplicate app or source, a pool-root prefix, or fence data
  present with the mode *unset*, all refuse to start rather than run unfenced.

As with read-only mode, it constrains this server and not the API key it
holds.

### Tested versions

Tested against **TrueNAS SCALE 26.0 and 27.0, on one system** — 26.0.0-BETA.1
and 27.0.0-RC.1, the same host in both cases. Every other release is
**untested**: there is no compatibility matrix, no multi-host test pass, and
no CI leg that touches a real TrueNAS (the suite is mocked end to end).

That is a statement about what has been *run*, not a statement that other
releases fail. The middleware API is stable across majors — one method was
removed between the oldest release surveyed and 27.0 — so an untested
release will very likely work. It has simply not been checked here, and a
version-support range this project cannot verify is not one it will claim.

`system_version` (category `system`) reports what the target system is
actually running; the TrueNAS major matters, because API behaviour differs
across them.

`.github/workflows/integration-readonly.yml` is how that range gets widened: a
**manually dispatched** read-only check that runs the server against a real
TrueNAS on a self-hosted runner, exercises 18 tier-3 reads, and asserts that the
destructive surface is absent. It is manual by design, logs no response bodies, and passes when no
credential is configured — so it is evidence an operator can gather on their
own hardware, not a merge gate. Running it against a release this project has
not touched is exactly what it would take to add that release above.

---

## Architecture

The server is a single MCP tool exposed over stdio, backed by a
WebSocket JSON-RPC 2.0 client to TrueNAS's middleware. The registry
between them enforces safety, schema validation, and response
filtering.

The decisions behind this design, and what each was chosen against, are
in [`docs/DECISIONS.md`](docs/DECISIONS.md).

```
                ┌────────────────────────────────────────┐
LLM client ───► │  MCP tool: truenas                     │
(stdio)         │                                        │
                │  modes:                                │
                │    "list_categories" → 17 categories   │
                │    "list_actions"    → tier-tagged     │
                │    detail: true      → uncapped descr. │
                │    "execute"         → handler         │
                └─────────────┬──────────────────────────┘
                              │
                ┌─────────────▼──────────────────────────┐
                │  ToolRegistry (src/registry.ts)        │
                │   1. Tier check (0=blocked,            │
                │                  1=confirm+reason,     │
                │                  2=confirm,            │
                │                  3=open)               │
                │   2. Zod schema validation             │
                │   3. Handler dispatch                  │
                │   4. filterSensitiveFields()           │
                └─────────────┬──────────────────────────┘
                              │
                ┌─────────────▼──────────────────────────┐
                │  TrueNASClient (src/client.ts)         │
                │  WebSocket DDP / JSON-RPC 2.0          │
                │  request multiplexing, reconnect,      │
                │  job polling with exponential backoff  │
                └─────────────┬──────────────────────────┘
                              │
                              ▼
                       wss://truenas/websocket
```

### Why parameter descriptions are capped, with an opt-in way past it

In a single-dispatcher server the action listing is the only channel
for per-action parameters — a client never sees the underlying Zod
schemas. That listing caps each parameter description at 100
characters so discovery stays cheap, which means a long description
arrives cut.

Raising the cap would charge every listing for the few descriptions
that need the room, and several of those carry safety caveats. So the
cap stays, a cut description ends `[+]`, the listing says once that
more text exists, and `detail: true` returns every description
verbatim for a category or a single action:

```
truenas({ category: "storage" })                      # capped listing, marks cuts with [+]
truenas({ category: "storage", detail: true })        # full text, whole category
truenas({ category: "storage", action: "dataset_delete", detail: true })
```

Detail mode covers every registered action — it is not a curated set
of actions deemed worth describing, because such a list would decay
precisely where it mattered.

**Asking for detail and execution in the same call is refused, not
reinterpreted.** `detail: true` alongside `params`, `confirm` or
`reason` returns an error naming both ways forward; nothing is
dispatched. Returning the description instead would be safe in that
nothing runs, but it reports a description as though it were the
outcome of the action, so a caller that meant to execute reads success
and never learns the action did not run. The check sits ahead of the
execute path and ahead of the tier gates, so the refusal cannot be
confused with a missing confirmation.

### Why WebSocket and not REST

Modern TrueNAS docs are 100% WebSocket JSON-RPC 2.0 — the REST API v2.0
that spranab's project used isn't documented in the current TrueNAS
manual. The archived `truenas/truenas-mcp` from iXsystems was also
WebSocket-only and explicitly refused unencrypted `ws://`. That was the
direction signal. REST v2 is now gone: TrueNAS 26.0 removed `/api/v2.0/*`
entirely, so a REST client does not degrade there — it 404s.

The migration also eliminated a class of bugs: REST passed dataset and
pool IDs as URL path segments, which require URL-encoding. WebSocket
passes them as method parameters. The encoding-bug class disappeared
entirely on the transport switch.

### Why a 4-tier safety classification

A binary "destructive: yes/no" gate doesn't fit TrueNAS's surface.
`service_stop` is recoverable; `disk_wipe` is not. `dataset_delete`
needs an explicit human reason because mistakes are not recoverable
within the session. Most reads need no gate at all. The four tiers
map cleanly:

- **Tier 0 — never register.** 8 actions: `system_reboot`,
  `system_shutdown`, `system_config_upload` (restores a whole
  configuration database, including credentials), `truenas_api_call`
  (the raw-API escape hatch), and both the create *and* update halves
  of cron and init/shutdown scripts — `cronjob_create`,
  `cronjob_update`, `initshutdown_create`, `initshutdown_update`,
  because editing an existing script is arbitrary code execution by
  the same route as adding one. These cannot be made safe within an
  MCP session, and the only correct answer is to do this through TrueNAS
  directly.
- **Tier 1 — confirm + reason.** 20 actions. `pool_export`,
  `disk_wipe`, `dataset_delete`, `snapshot_rollback`, `update_apply`,
  `bootenv_activate`, `system_config_download` (returns secret seed +
  encryption keys), `network_commit_changes` (could lock you out of
  the box). Two-call confirmation: first call returns a structured
  warning describing exactly what's about to happen; second call with
  `confirm: true` and a `reason` string actually runs it.
- **Tier 2 — confirm.** 95 actions. Service stop/restart, snapshot
  delete, share create/delete, user/group CRUD, certificate CRUD,
  cloud sync delete, etc. Recoverable but should not happen by
  accident.
- **Tier 3 — open.** 164 actions. All reads and queries, plus 48 that
  change something but are cheap to undo — a snapshot created, an app
  started, a scrub begun. The tier says how much ceremony an action
  needs, not whether it writes; `src/access.ts` answers that separately,
  and read-only mode uses it rather than the tier.

The data lives in `src/safety.ts` and is enforced at registration. An
action with no tier assignment fails to register; the test suite
verifies the tier map matches the registered set on every CI run.

### Why centralized enforcement, not per-handler

Spranab's design puts `if (!confirm) return error` checks inside each
handler that wants confirmation. That works until someone adds a new
handler and forgets the check. There's no compile-time or test-time
signal that something was missed.

The registry approach is fail-closed: a new action ships in the
codebase, but if it's not in `ACTION_TIERS`, it doesn't register. What
`src/__tests__/safety.test.ts` asserts is that the tier map and the
registered set match each other, so the two cannot drift apart. The 32
in-handler `confirm` checks that survived from upstream remain as
defense in depth, but they are not the primary gate.

### Why the API escape hatch was removed

Spranab's upstream had a `truenas_api_call` action that let the LLM
call any TrueNAS REST endpoint with arbitrary parameters. With that
present, every other safety gate becomes cosmetic — the LLM can route
around them by going to the raw API. The handler is gone, and the name
is kept as a tier 0 entry in `src/safety.ts`, so a handler re-added
under it would still not register. If you need to call a method this
server doesn't expose, add it deliberately and classify it.

### Why response filtering is post-call, not pre-call

The redaction is about what reaches the LLM context, not what reaches
TrueNAS. A pre-call filter would need to know every method's
parameter shape; a post-call filter only needs to know field names,
which is a much smaller surface. The filter is recursive (handles
nested objects and arrays), and the layered matcher (exact + suffix +
allowlist) emerged because exact-only matching missed flat names like
`certificate_private_key`, while pure suffix matching over-redacted
benign identifiers like `pool_key`.

For full architecture detail, see [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

---

## Security posture

The threat model assumes the LLM operator is not malicious but **is** a
privileged operator who will execute whatever the model decides to
execute, and the model is fallible. Guardrails are sized to that
assumption, not to "the model is adversarial" (which is a different and
much harder problem).

Concretely:

- **Destructive actions are gated** at the registry layer — see safety
  tiers above. The two-call confirmation flow forces an explicit
  acknowledgment from the calling agent before tier 1 or tier 2
  actions execute.
- **Path validation** runs at the handler boundary on every
  filesystem-touching action (25 call sites): paths must start with
  `/mnt/`, no `..` path component, no null bytes. 21 handlers run a
  separate validator on the ZFS dataset name they take (24 call sites):
  the character set TrueNAS accepts, no `.` or `..` component, no trailing
  space, no null bytes, max length 255.
- **Schema validation** wraps every handler. Zod schemas reject
  malformed parameters before any TrueNAS call is made. High-risk
  methods (`pool.create`, `system.general.update`, `replication.create`,
  `vm.create`, `interface.create`, `disk.wipe`) have tightened enums
  and patterns instead of permissive `Record<string, unknown>`.
- **Response filtering** strips passwords, private keys, tokens,
  recovery codes, salts, and similar fields from every handler return
  before it reaches the LLM. The allowlist preserves public-key
  material (which is access-control-relevant but not secret) so
  `user.query` reads still surface SSH public keys.
- **Per-connection TLS settings.** No `process.env.NODE_TLS_REJECT_UNAUTHORIZED`
  mutation. The `verifySsl` flag is a per-connection option on the
  WebSocket library, scoped to this server's connections only.
- **No raw-API escape hatch.** Removed from the upstream surface.

For full threat model, supported versions, and vulnerability disclosure
process, see [`SECURITY.md`](SECURITY.md).

---

## Comparison to alternatives

Short version (full detail in [`COMPARISON.md`](COMPARISON.md)). The two
other projects' figures were read from their repositories on **2026-12-31**;
ours are derived from this source tree by the test suite.

| | sr-truenas-mcp | spranab/truenas-mcp | truenas/mcp (official) |
|---|---|---|---|
| **Transport** | WebSocket JSON-RPC | REST v2.0 | Middleware API |
| **Action coverage** | 279 actions (17 categories) | 278 actions | Over 100 tools |
| **ZFS dataset ops** | Create, delete, update, snapshot CRUD, rollback | The same | Datasets, snapshots, and much else |
| **Safety model** | 4-tier classification, two-call confirm, fail-closed registration | Per-handler `confirm` check | Plan/confirm, elicitation required by default |
| **Secret redaction** | Centralized, no way to switch off | Centralized, with an opt-out | Per-tool lists of named fields |
| **Tests / CI** | Vitest, **54 test files** / on every push and pull request | 1 test file / on a release tag | Yes / yes |
| **License** | PolyForm-NC 1.0.0 | MIT | AGPL-3.0 |
| **Status** | v2.1.0 | v1.0.3, active | v0.3.0, early access |

The third column was `truenas/truenas-mcp` until 2026-12-01, when iXsystems
archived that repository and replaced it with `truenas/mcp`. The archived one
had grown well past the 52 tools mentioned above by the time it was retired.

Each project optimizes for different things. The official server is the one
to start with if you want a first-party tool from the vendor, or more than
one system from one server; sr-truenas-mcp trades those for breadth of
action coverage and a small, centralized safety surface. Its prebuilt binary
is Linux x64; other platforms build from source.

---

## Development approach

### Requirements I set, and the patterns that satisfied them

Two kinds of decisions shaped this codebase: the requirements I
brought to the project as a sysadmin, and the architectural patterns
that satisfy them. The requirements came first and are listed here with
the pattern each one settled on, because a pattern is only worth
reading next to the problem it was chosen for.

**Strategic: fork rather than upstream contribution.** When I forked it,
spranab's repo was two commits on a single day in March 2026, with no tests,
no CI and no sign of ongoing maintenance. The changes the project
needed (transport rewrite, safety classification, validation, response
filtering, test suite) were too large to land as a series of PRs into a
project that small. A fork preserves the inherited architecture (which
is good) while letting the safety surface evolve at the pace of an
active development cycle.

**Strategic: WebSocket transport over REST.** REST API v2.0 isn't in
the current TrueNAS docs; at the time of the migration the
iXsystems-published server, since archived, was wss-only with active
rejection of unencrypted `ws://`. That was the
direction signal; staying on REST would have been swimming against
it. The migration also eliminated a whole class of URL-encoding bugs.

**Requirement: destructive actions must be classified by remediation
cost, not by a binary destructive/non-destructive flag.** `service_stop`
(recoverable in 30 seconds) and `disk_wipe` (no recovery) should not
trigger the same confirmation. Most reads need no gate at all. The
**four-tier scheme** (`src/safety.ts`) satisfies it. I chose four tiers;
three or five were also viable.

**Requirement: the safety gate must fail closed.** A new action
shipping without a classification must not silently become callable.
Per-handler `if (!confirm)` checks (the upstream pattern) don't have
this property — a handler can be added without the check and nothing
catches it. The **registry-layer enforcement pattern** that satisfies
this — the gate sits at registration, and an unclassified action is
skipped rather than registered — is the one I chose. Middleware,
decorator and configuration-driven approaches were also considered.

**Requirement: no escape hatch the LLM can route around.** The
upstream `truenas_api_call` action let the model call any TrueNAS
endpoint with arbitrary params. With it present, every other safety
gate becomes cosmetic. Non-negotiable: the handler had to go, not be
gated and not be env-flagged. The name stays classified tier 0, which
is what keeps a later handler under it from registering. The
implementation is straightforward (delete the action and its
namespace); the requirement is the load-bearing piece.

**Requirement: secrets must not reach the LLM context, and the
filter must not over-redact benign identifiers.** Pre-call parameter
filtering doesn't address response-side leakage, which is the
dominant concern. Per-handler hand-crafted masking (the approach the
archived iXsystems server took) has the same fail-closed problem as per-handler
`confirm` — a new handler ships with no masking. The
**post-call layered matcher** (exact keys + suffix patterns +
`NEVER_REDACT` allowlist) in `src/filters.ts` is the pattern that
satisfies it. The layering specifically resolves two real bugs: pure
exact matching missed `certificate_private_key` (and similar flat
names), and pure suffix matching like `_key$`
over-redacted benign identifiers like `pool_key`, `id_key`,
`vdev_key`. The allowlist won't be obvious until you hit the
over-redaction; it took an audit pass to discover.

### Things that came out of the audit pass

A few specific issues caught during a pre-release audit. They were
found and fixed during the implementation work:

- **Late-response race in the WebSocket client.** A request times out;
  the caller's promise rejects via the timer. Then the server response
  arrives. The message handler called `resolve()` on a settled promise,
  which produced an unhandled rejection. Fixed by adding a `settled`
  flag on each pending request and routing both timer and message
  paths through a single `settlePending()` state-transition function.
- **Send-error orphan.** `ws.send` runs the error callback async; the
  pending Map entry was being added after the send call, so an
  immediate send error fired the callback before the pending entry
  existed. Fixed by adding to the Map first, sending second, with
  `try/catch` around synchronous send errors.
- **Reconnect dropped idempotent callers needlessly.** Original
  reconnect logic rejected every in-flight request on disconnect. Read
  methods (`*.query`, `*.get_instance`, `*.config`, `core.get_jobs`)
  are idempotent and could safely retry post-reconnect; only writes
  needed to fail. Now that's an explicit policy with a typed
  `ReconnectAborted` error for the non-retryable cases.
- **`system.general.update` schema was `Record<string, unknown>`.**
  The action now has a typed schema covering the documented fields, and
  the registry refuses an unknown parameter on any action that changes
  something, before the confirmation gate — a dropped parameter is
  indistinguishable from one that took effect. The handler then copies
  only the documented fields into the outgoing request. TrueNAS
  occasionally adds undocumented fields between releases; better to fail
  visibly and update the list than to silently accept.
- **Filter audit found 12+ missing sensitive field names** —
  `auth_token`, `reconnect_token`, `host_key`, `bind_password`,
  `recovery_codes`, plus the suffix matcher catch-all for the
  `*_private_key` family.

### Doc-source-of-truth gate

`src/__tests__/doc-sync.test.ts` reads the numerical claims in the
project's CLAUDE.md (filter pattern counts, per-tier action counts,
validate-call-site counts) and asserts they match what's actually in
the source. CI fails if anyone edits `src/filters.ts` without updating
the docs. `npm run audit:counts` produces the same numbers manually
when developing. The requirement was "stale documentation is one of
the most common failure modes in homelab tooling and I want a forcing
function rather than discipline"; this test is that forcing function.

### How the work was done

I set the requirements and safety rules: destructive actions are to be
classified and gated, the system is to fail closed, nothing is to route
around the gates, and secrets are not to reach the model. I made the
architectural decisions and set the rules the implementation had to
satisfy.

Verification goes beyond a passing test suite. Code changes now go
through AI review against the rules I set, which has caught issues the
tests missed, and recent fixes are mutation-tested — break the fix on
purpose, confirm a named test fails. CI runs on every pull request into
the default branch, an unclassified action cannot register, and a test
gate fails if the documented action, tier and filter counts drift from
the code.

You can inspect the code behind this directly: the test suite is in
`src/__tests__/` (**54 test files**), the safety classification is a
pure data file at `src/safety.ts`, the response filter is a pure
function at `src/filters.ts`, and the CI gates are in
`.github/workflows/`.

---

## Contributing

Issues and bug reports welcome via [GitHub Issues](https://github.com/staticrevolution-com/sr-truenas-mcp/issues).
For feature work, please open an issue first to discuss scope before
sending a PR — the action surface and safety classifications are
opinionated and I want to make sure proposed changes fit.

Contributors agree to license their contributions under the project's
PolyForm Noncommercial 1.0.0 license. By submitting a PR you confirm
you have the right to do so. See [`CONTRIBUTING.md`](CONTRIBUTING.md)
for details.

---

## License

[**PolyForm Noncommercial 1.0.0**](LICENSE) — a source-available license
that permits free use for personal, hobbyist, educational, charitable,
governmental, and research purposes. It is not OSI-approved open source;
that is intentional.

Commercial use — including use in for-profit business operations, in a
commercial product or service, or use that produces revenue — requires a
separate paid commercial license. Email **admin@staticrevolution.com**.

`NOTICES` preserves the upstream MIT attribution from
[spranab/truenas-mcp](https://github.com/spranab/truenas-mcp), which is
required for distributions of this project.

---

## About the author

[Warren Kelly](https://www.linkedin.com/in/warren-kelly-18258479/) /
[Static Revolution](https://staticrevolution.com) — senior systems
administrator with a background in MDM, SSO, IAM, infrastructure, and
automation. This project came out of needing a tool good enough to let
agents I trust manage a NAS I rely on, and not finding one that fit.

GitHub: [whasamatau](https://github.com/whasamatau) ·
Email: `admin@staticrevolution.com`

---

## Acknowledgments

Forked from [spranab/truenas-mcp](https://github.com/spranab/truenas-mcp).
Hardening, the WebSocket JSON-RPC migration, and ongoing development were
done with assistance from Anthropic's Claude.
