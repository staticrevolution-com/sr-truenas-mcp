# Configuration

All configuration is via environment variables. The server has no
config file — secrets and connection details belong in your MCP client
configuration, your shell environment, or a secrets manager.

## Required

### `TRUENAS_URL`

The TrueNAS WebSocket endpoint.

```
TRUENAS_URL=wss://truenas.local:444
```

The port is whatever the TrueNAS web UI listens on — 443 unless you have
changed it. Every example here uses 444 because that is the port on the
system this was developed against.

Accepted forms:

| Form | Behavior |
|---|---|
| `wss://host:444` | WebSocket over TLS — preferred |
| `https://host` | Treated as `wss://host`, default port |
| `ws://host:444` | Plaintext WebSocket — accepted with a stderr warning |
| `http://host` | Treated as `ws://host` — accepted with a stderr warning |

The server always connects to `/websocket` on the host — do not
include the path in `TRUENAS_URL`.

Plaintext schemes (`ws://`, `http://`) emit a stderr warning at
startup:

```
Warning: Connecting over plaintext (no TLS). API key will be transmitted unencrypted.
```

The TrueNAS middleware itself revokes API keys used over unencrypted
connections, so plaintext does not work in practice — the warning is
defensive belt-and-suspenders.

The legacy variable `TRUENAS_HOST` is accepted as an alias for backward
compatibility with the upstream `spranab/truenas-mcp` configuration.
Prefer `TRUENAS_URL` for new deployments.

### `TRUENAS_API_KEY`

The API key generated in the TrueNAS UI under `My API Keys`.

```
TRUENAS_API_KEY=1-aBc...
```

The key inherits whatever permissions the user it's tied to has. For a
home admin this is typically full root scope; in a more locked-down
deployment, the API key user should have the minimum scope needed for
the actions you intend to call.

The key is never logged, never written to MCP responses, and never
transmitted via the MCP transport — only over the TrueNAS WebSocket
connection during initial authentication.

## Optional

### `TRUENAS_VERIFY_SSL`

Default: `true` (verify TLS certificates).

```
TRUENAS_VERIFY_SSL=false
```

Set to `false` for self-signed certificates. The server warns on
startup when verification is disabled. Per-connection setting only —
the server does not mutate
`process.env.NODE_TLS_REJECT_UNAUTHORIZED` (which would affect every
TLS connection in the process).

### `TRUENAS_LOG_LEVEL`

Default: `error`.

```
TRUENAS_LOG_LEVEL=info
```

Accepted values: `error`, `warn`, `info`, `debug`. Logs are JSON-line
formatted to stderr (stdout is reserved for MCP JSON-RPC traffic).

| Level | What's logged |
|---|---|
| `error` | Authentication failures, fatal connection errors only |
| `warn` | The above + reconnect attempts, send errors, timeouts |
| `info` | The above + per-call start/end with method name and duration |
| `debug` | The above + WebSocket lifecycle events (connect, auth, close) |

The logger never logs **method parameters** or **response bodies** —
both could contain secrets. If you need to inspect parameter values,
do so with the TrueNAS audit log on the server side, not here.

Sample output at `info`:

```json
{"ts":"2026-04-29T10:23:11.481Z","level":"info","reqId":"7a4d-...","method":"pool.query","durMs":42}
{"ts":"2026-04-29T10:23:12.103Z","level":"info","event":"ws.connect","url":"truenas.local:444"}
```

### `TRUENAS_KEEPALIVE_INTERVAL_MS`

Default: `0` (disabled).

```
TRUENAS_KEEPALIVE_INTERVAL_MS=30000
```

Milliseconds between idle `system.info` pings to the TrueNAS
WebSocket. Useful only for **persistent-mode deploys** where the
WebSocket lives across many MCP requests.

Whether it helps depends on how your gateway runs the backend. A
**stateless, per-request** gateway spawns a fresh backend (and a fresh
WebSocket) for each call and tears it down after, so keepalive is
pointless — hence the `0` default. A **persistent / supervised**
backend — one the gateway keeps running as a long-lived process or
container — holds the WebSocket open across calls, so a positive value
(typically 30000–60000) can prevent idle disconnects. Set it only with
evidence of idle-disconnect issues in your topology.

The keepalive timer is `unref`'d so it never holds the process open
on its own.

### `TRUENAS_SKIP_PREFLIGHT`

Default: unset (preflight runs).

```
TRUENAS_SKIP_PREFLIGHT=1
```

Set to `1` to bypass the startup health check. The server normally
verifies that it can connect, authenticate, and execute a trivial
read against TrueNAS before announcing MCP capabilities — this
catches misconfigurations at startup rather than at the first MCP
call. Set this only when TrueNAS may legitimately be unreachable at
MCP startup (lab environments, intermittent VPN, etc.).

**What the check costs.** It connects and logs in, and TrueNAS counts
logins against a rate limit — 20 calls per 60 seconds, keyed per method
and per source address, applied to the methods it accepts before a
session is authenticated. Every process starting against one server
therefore draws on a single shared budget, whoever started it.

The check hands its connection to the server rather than closing it, so
a start costs one login whether or not a tool is ever called.

Skipping the check therefore saves a login only for a process that never
calls anything. A process that serves at least one call spends one login
either way — with the check, at start-up; without it, on that first
call, which is also where the same faults are then reported.

If many short-lived processes start against one server, the limit is the
thing that will bite first, and it reports itself as
`[EBUSY] Rate Limit Exceeded`. Prefer fewer, longer-lived processes over
one per request; see TROUBLESHOOTING.md.

### `TRUENAS_READ_ONLY` / `--read-only`

Default: unset (the full surface is registered).

```
TRUENAS_READ_ONLY=1
# or
sr-truenas-mcp --read-only
```

Registers **only actions that read**. An action qualifies when it is tier 3
*and* classified as a read in `src/access.ts` — both tests, so neither a new
tier nor an unclassified action can widen what this mode allows.

Before 2.0.0 the mode registered all of tier 3, and tier 3 is not a read-only
surface: many of its actions call a method that changes something — stopping
and upgrading an app, updating a dataset, creating a snapshot or a virtual
machine, starting a scrub, sending mail, and deleting a static route or an NTP
server are all among them. If you relied on this mode to make a server incapable of changing
the system, it did not do that before 2.0.0.

An action is classified by what the method it calls actually does, never by its
name — `disk_smart_test_run` starts no test, while `network_checkin`,
`app_redeploy` and `bootenv_keep` all write. Two actions that change nothing
locally are also withheld, because they make this server connect outward to a
host the caller names: `cloudsync_credentials_verify` and
`keychaincredential_remote_ssh_scan`.

Every withheld action is dropped at startup, the same way tier 0 actions
always are, and is therefore not merely refused but **absent**: it does
not appear in `list_categories`, in a category listing, or in detail
mode, and no `confirm`, `reason` or retry reaches it.

Dropping at registration rather than checking at dispatch is the whole
design. A dispatch-time check still advertises the action, so a model
discovers `dataset_delete`, plans a sequence around it, and finds out on
the attempt that it was never available. Removing it at startup means the
model never plans the write in the first place.

**What it is not:** a per-caller policy engine. The flag is a property of
the process, chosen by whoever started it, and every client of that
process sees the identical surface. Giving *one* agent a narrower surface
than another is the gateway's job, through per-token RBAC — which can
fence a single dispatcher action by argument, and is enforced identically
on `tools/list` and `tools/call`.

There is deliberately **no way to turn it off** from the other side: no
`--read-write` flag, and no env value that overrides the flag. A safety
switch with an off switch beside it is one that an argument-order mistake
can disable, and the recovery from "I meant to start read-only" should be
a restart rather than a surprise write.

#### Pair it with a READONLY_ADMIN API key

**Read-only mode constrains this server. It does not constrain the
credential the server holds.** A read-only process still carries an API
key that can wipe a pool, and anything else on the host that can read
that key — another process, a stray config dump, a different MCP server
sharing the environment — is unaffected by the flag.

For a deployment that should be unable to write at all, use both:

1. In TrueNAS, create a **local user whose role is `READONLY_ADMIN`**
   (Credentials → Users, or an existing account with that role), then
   generate the API key under that user: Credentials → API Keys → Add,
   owned by the read-only account.
2. Start this server with `--read-only` (or `TRUENAS_READ_ONLY=1`) using
   that key.

The two controls fail in opposite directions, which is the point. The
flag removes the actions, so nothing is offered that cannot be done; the
key removes the authority, so a mistake in the flag's wiring still cannot
change anything. Either alone leaves one half of the hole open.

A `READONLY_ADMIN` key will make some **tier 3** actions fail too, with
a middleware permission error rather than a gate message — reads that
TrueNAS itself treats as privileged, the audit log among them. That is
the key's doing, not this server's, and the error text comes from
middlewared. Expect it, and do not read it as a bug here.

#### Verifying it took effect

The server announces read-only mode on stderr at startup, and the
category listing states it, including how many actions were withheld:

```
READ-ONLY MODE is active. <N> state-changing actions were withheld at
startup and cannot be executed by this process …
```

The MCP tool annotations change too: `readOnlyHint: true` and
`destructiveHint: false`, with the title `TrueNAS SCALE Manager
(read-only)`. A gateway that filters a backend's tools by annotation can
use that directly — a read-only deployment that kept announcing itself
destructive would be invisible to the policy meant to admit it.

### Dataset fence — `TRUENAS_DATASET_FENCE` and its data

Off unless `TRUENAS_DATASET_FENCE` is set. Unset, none of these variables
changes anything.

The fence limits one process to a named set of datasets. It exists for a
backend registered narrowly — a restore rehearsal, for example — alongside the
ordinary one, so that process cannot reach the rest of the pool even with a
credential that could.

| Variable | Mode | Meaning |
|---|---|---|
| `TRUENAS_DATASET_FENCE` | both | `prefix` or `exact`. Any other value refuses to start |
| `TRUENAS_DATASET_PREFIX` | `prefix` | The dataset the fence sits under, e.g. `tank/apps/_rehearsal`. A pool root is refused |
| `TRUENAS_DATASET_APPS` | `prefix` | `<app>=<source dataset>` pairs, comma separated: the production dataset each app may be cloned from |
| `TRUENAS_DATASET_ALLOWLIST` | `exact` | Comma-separated datasets that may be rolled back. A pool root is refused |

```
TRUENAS_DATASET_FENCE=prefix
TRUENAS_DATASET_PREFIX=tank/apps/_rehearsal
TRUENAS_DATASET_APPS=web=tank/apps/web,db=tank/apps/db
```

```
TRUENAS_DATASET_FENCE=exact
TRUENAS_DATASET_ALLOWLIST=tank/apps/web,tank/apps/db
```

It is default-deny in three dimensions: the actions a mode permits,
the parameters each of those actions permits, and five flags refused in
every mode (`recursive`, `recursive_clones`, `force`,
`acknowledge_consumers`, `acknowledge_snapshot_destruction`). An action or a
parameter added to the server later is refused by a fenced process until it is
listed in `src/fence.ts`.

`prefix` mode permits `snapshot_clone`, `snapshot_create`,
`snapshot_rollback`, `snapshot_delete`, `dataset_delete`, `dataset_list` and
`snapshot_list`. `exact` mode permits `snapshot_rollback` and nothing else,
reads included.

Two things to know before deploying one:

- It **fails closed at boot**, including when fence data is set and the mode is
  not. Setting `TRUENAS_DATASET_PREFIX` while forgetting
  `TRUENAS_DATASET_FENCE` reads as "the fence is on" and would otherwise be a
  process with no fence at all, so the server refuses to start instead.
- A fenced process registers **no MCP resources**. They hold their own client
  calls and bypass the registry, and one of them lists every dataset on the
  system.

### `TRUENAS_MAX_RESPONSE_BYTES`

Default: `262144` (256 KiB). `0` disables the cap.

```
TRUENAS_MAX_RESPONSE_BYTES=524288
```

A single response larger than this is **withheld**, not truncated — the message
names the size, names the cap and points at the action's own `limit` / `offset`
/ filter parameters. Truncated JSON either fails to parse or parses as
something smaller that looks complete, which is worse than no answer.

The default was chosen against measured sizes on a real system: of 83 tier-3
read responses, three were very large — `dataset_list`, `app_available` and
`snapshot_list`, all between roughly 1 MiB and 3.5 MiB — and the fourth
largest was 76 KiB. Any cap between those figures refuses the same three reads
and passes the other 80; 256 KiB is chosen for room above the 76 KiB
fourth-largest rather than just above it.

`filesystem_get` is exempt: it exists to return bytes and its caller already
sets a budget with `max_bytes` (1 MiB default, 16 MiB ceiling).

A value that is not a non-negative number is **ignored with a warning on
stderr**, rather than treated as `0` — because `0` disables the cap, and a typo
must not silently remove a limit the operator was trying to set.

### Human approval (elicitation)

Nothing to configure here — this section exists because the behaviour depends
on the **client**, and an operator debugging "why wasn't I asked?" needs to
know where to look.

When a destructive action is called without a confirmation, and the connected
client has advertised that it can collect input from a person, this server
sends an MCP `elicitation/create` request carrying the **same warning text** the
two-call handshake would have returned, plus a form: approve yes/no, and for a
tier 1 action a reason. Three outcomes:

| Outcome | What happens |
|---|---|
| A person approves | The action runs. The result records that the approval came from an elicitation prompt rather than a tool argument, with the reason given |
| A person declines, or dismisses the prompt | **DECLINED.** The action does not run, and the message says explicitly not to retry it with `confirm: true` |
| No person reachable — not advertised, client errors, or no answer within two minutes | The warning text comes back and the existing two-call handshake applies, unchanged |

**Elicitation is an addition, never a precondition.** The third row is the
pre-existing behaviour, and it is what a client with nobody reading gets —
scripted, scheduled, or relaying through a gateway. Nothing in this path can
block on a human who is not there: the request carries a
**two-minute timeout**, because a gateway can advertise elicitation on behalf
of a session nobody is watching, and a hung destructive call is worse than a
refused one — the caller cannot tell it apart from a slow one.

#### When you will and will not be asked

- **You will not be asked if the call already carried `confirm: true`.** An
  agent that supplies a confirmation has been through whatever approval its own
  operator requires; prompting a second person would be a new gate, not a
  fallback.
- **You will not be asked for a tier 3 action.** There is no gate to satisfy.
- **The client must advertise `elicitation.form`.** That is the capability flag
  the MCP SDK itself requires; a client advertising the older bare
  `elicitation: {}` does not satisfy it and gets the handshake. This server
  makes the same check the SDK makes rather than guessing at spec revisions,
  and any error from the attempt falls through to the handshake as well.
- **Through a federating gateway, the gateway has to relay it.** A gateway that
  does not forward server→client requests cannot carry an elicitation, and this
  server will see no capability and use the handshake. A gateway that does
  relay them usually has a switch for it, and it is commonly off by default.
  The switch being on means the channel exists, not that a person is at the
  other end of it, which is why the timeout above is not optional.

#### Why a declined prompt is phrased so firmly

The refusal says, in those words, not to retry and not to re-send with
`confirm: true`. The failure it guards against is specific and plausible: a
model reads a refusal, notices that `confirm: true` is what the tier gate asks
for, supplies it, and so substitutes its own judgement for the answer a person
just gave. A decline is a decision; an unavailable approver is not.

## Configuration via MCP client

The recommended pattern is to put environment variables into the MCP
client's server config rather than the shell environment. Example
Claude Code settings:

```json
{
  "mcpServers": {
    "truenas": {
      "command": "sr-truenas-mcp",
      "env": {
        "TRUENAS_URL": "wss://truenas.local:444",
        "TRUENAS_API_KEY": "1-your-key-here",
        "TRUENAS_VERIFY_SSL": "false",
        "TRUENAS_LOG_LEVEL": "info"
      }
    }
  }
}
```

The MCP client passes the `env` block to the spawned server process.
This keeps the API key out of your global shell environment and out
of any history files.

## Secret handling

The API key is the most sensitive value here. Some patterns that work
well:

- **Bitwarden / Vaultwarden**: store the key, retrieve at MCP-client
  start via a wrapper script that writes the env var.
- **macOS Keychain / Linux Secret Service**: use `secret-tool` or
  `security` to fetch at runtime.
- **A dedicated `.env` file with restrictive permissions** (`chmod 600`),
  loaded by a wrapper script. Less ideal, easy to leak via backups.
- **Direct in MCP client config**, accepting that the config file
  itself is now sensitive. Restrict the file's read permissions.

The MCP server itself does not read `.env` files — keep that handling
on the client side.

## API key rotation

When you rotate the TrueNAS API key:

1. Generate a new key in TrueNAS UI (`My API Keys` → `Add`).
2. Update the `TRUENAS_API_KEY` env value in your MCP client config.
3. Restart the MCP client (so it respawns the server with the new
   env).
4. After confirming the new key works, delete the old key in TrueNAS
   UI (`My API Keys` → `Delete`).

Keys do not have an expiration mechanism in the TrueNAS UI as of
SCALE 26.0 / 27.0 — rotation is operator-driven. (Those are the two
releases this project has been run against; see
[Tested versions](../README.md#tested-versions).)

## Troubleshooting

If the preflight check fails at startup, the stderr output names the
exact failure mode (cannot connect, authentication rejected, trivial
call rejected). See [`TROUBLESHOOTING.md`](TROUBLESHOOTING.md) for
common cases and remediation.

## Unknown parameters

An action declares the parameters it accepts. A parameter it does not declare is
handled by what the action does:

- **An action that changes something refuses the call.** Nothing is sent to the
  middleware. Before 2.0.0 the parameter was discarded and the action ran
  without it, which is indistinguishable from the parameter having taken
  effect — a misspelled `append` on a file write overwrote the file and
  reported success.
- **An action that only reads proceeds, and says so.** The result carries a note
  naming the ignored parameters and the ones the action accepts, in a block of
  its own so the payload stays parseable. A stray parameter cannot damage a
  read, and refusing one would break callers that explore the surface — but a
  misspelled filter on a list action returns everything and looks exactly like
  the filtered answer, so the caller is told rather than left to assume.

A write is refused **before the confirmation step**, so nobody is asked to
approve a call that would be refused anyway, and no live state is read to
compose a warning for one.

A refusal names the parameters it rejected and the ones the action accepts, and
is returned as an error result with `structuredContent.code` set to
`unknown_parameter`, so a caller can branch on it without parsing prose.

Refused writes are logged at `warn`. Set `TRUENAS_LOG_LEVEL=warn` (or lower) to
see them; the default is `error`, which hides them. The log line carries the
action and the parameter **names** only; values are never logged. The names are
the caller's own text, so they are bounded before being echoed or logged:
control characters stripped, each name capped, the list capped and the overflow
counted.

The server's own control fields — `confirm`, `reason`, `confirm_token` and
`detail` — are never treated as unknown parameters, so a confirmation is not
refused as a typo. Where an action declares a parameter of the same name, as
`reporting_get_data` declares `detail`, the action's own parameter wins.
