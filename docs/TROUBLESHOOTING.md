# Troubleshooting

If something is broken, start by running the preflight check:

```bash
TRUENAS_LOG_LEVEL=info timeout 20 sr-truenas-mcp < /dev/null
```

A failure is printed to stderr and the process exits non-zero, at any
log level. The message names the elapsed time and the underlying error,
and the URL except when the key is rate limited. A success is silent
unless the log level is `info` or lower, and the server then waits for
an MCP client rather than exiting, which is what the time limit is for.
Closing stdin does not end it.

If preflight passes but actual MCP calls fail, set
`TRUENAS_LOG_LEVEL=debug` and inspect the structured logs.

## Connection failures

### `Error: connect ECONNREFUSED <ip>:444`

TrueNAS WebSocket port is not reachable. Check:

1. **Is TrueNAS up?** `ping <truenas-host>` or load the web UI.
2. **Is the port right?** TrueNAS serves the WebSocket middleware on
   the web UI's HTTPS port — 443 unless you have changed it. The
   examples here use 444 because that is the port on the system this
   was developed against. Check `System Settings → General → GUI` for
   `HTTPS Port` and append yours to `TRUENAS_URL`:
   `wss://truenas.local:<port>`.
3. **Is there a firewall in the way?** `nc -vz truenas.local 444`
   should succeed.
4. **Did you put the path on the URL?** `TRUENAS_URL` should be just
   the host (and port). The server appends `/websocket` itself. A
   value like `wss://truenas.local:444/api` will not work.

### `Error: unable to verify the first certificate`

TrueNAS is using a self-signed certificate (default for most home
installs) and `TRUENAS_VERIFY_SSL` is true (the default).

Set `TRUENAS_VERIFY_SSL=false` to skip verification. Acceptable on a
trusted LAN; avoid on untrusted networks. The startup warning is the
visible signal that this is happening.

For a proper fix, install a real cert in TrueNAS (`Credentials →
Certificates`) or front the TrueNAS UI with a reverse proxy that
terminates TLS with a real cert.

### `WebSocket was closed before the connection was established`

The TLS handshake failed before the WebSocket upgrade. Common causes:

- **TLS version mismatch.** Current TrueNAS SCALE releases enforce
  TLS 1.2+. Older Node.js versions or middleboxes that downgrade may
  fail here.
- **Proxy / VPN interference.** Some corporate proxies inspect TLS
  traffic and break WebSocket upgrades. Bypass the proxy or terminate
  the upgrade outside the proxy.
- **Hostname mismatch.** Connecting via IP to a cert that requires a
  hostname (Subject Alternative Name) → this fails verification.
  Either use the hostname or set `TRUENAS_VERIFY_SSL=false`.

## Authentication failures

### `Authentication failed`

The TrueNAS API key was rejected. Check:

1. **Is the key still valid?** TrueNAS UI → `My API Keys`. If the key
   isn't listed, it was deleted; create a new one.
2. **Was the key created over a plaintext connection?** TrueNAS revokes
   API keys used over `ws://` or `http://`. If you recently tried a
   plaintext connection, the key may have been auto-revoked.
3. **Does the key have permissions?** Keys inherit the user's
   permissions. If the key is tied to a non-admin user, it will work
   for whatever that user can do, but actions outside that scope will
   fail later (not at auth).
4. **Is the key being read correctly?** If you set
   `TRUENAS_API_KEY=$(cat ~/.truenas-key)` and the file has trailing
   whitespace, the key won't match. Try
   `TRUENAS_API_KEY=$(cat ~/.truenas-key | tr -d '[:space:]')`.

### `Method ... access denied`

Authentication succeeded but the user the API key inherits from
doesn't have permission for this method. Either grant the user the
needed permission in TrueNAS UI, or rotate to a key tied to an admin
user.

This often shows up on `service.*`, `pool.*` write operations, and
audit log queries — actions that require higher privilege than basic
NAS operation.

## Rate limit on login — `[EBUSY] Rate Limit Exceeded`

TrueNAS rate-limits the methods it accepts before a session is
authenticated, the login among them. Measured against the middleware's
own source: **20 calls per 60 seconds**, keyed **per method and per
source address**, so every process logging in from one address shares a
single budget regardless of which client started it or which API key it
holds.

A start-up check costs one login. If a deployment starts one process per
request, it will reach the limit at about 20 starts a minute and no
individual caller will look at fault.

### It can arrive disguised as a timeout

Over the limit, the server does **not** refuse at once: it sleeps a
random delay of up to 10 seconds and sends the refusal afterwards. Any
caller that gives up inside that delay sees a timeout instead of the
refusal — which reads as an unreachable host and sends you to the
network, where there is nothing wrong.

So a mixture of `pre-flight timed out` and `[EBUSY] Rate Limit Exceeded`
in one log is the expected signature of **one** fault, not two. This
server waits longer than the maximum delay so the refusal is reported as
itself; a timeout alongside refusals from the same period should be read
as the same cause until something rules it out.

### What to do

The limit clears on its own within the window, so the fix is to spend
fewer logins rather than to wait:

- **Reduce the number of process starts.** This is the dominant factor;
  nothing else comes close. Prefer one long-lived process over one per
  request.
- **Let callers share a session** where the client supports it, so one
  process serves many calls.
- **`TRUENAS_SKIP_PREFLIGHT=1` saves a login only for a process that
  never calls anything.** The check hands its connection to the server,
  so a process that serves at least one call spends one login either
  way. Skipping it is worth doing where processes are started to be
  probed rather than used; it is not a fix for a busy deployment.
- **Stagger simultaneous starts.** Processes started together retry
  together and collide again.

Retrying immediately makes it worse: a refused attempt still counts
against the window, though it does not postpone the window's reset.

## Action errors

### `Error: missing 'confirm: true'`

The action is tier 1 or tier 2 — destructive. The first call returns
a warning describing what will happen; the second call must include
`confirm: true` (and `reason` for tier 1):

```js
// First call — returns warning
truenas({ category: "system", action: "service_stop",
          params: { service: "ssh" } })

// Second call — actually runs
truenas({ category: "system", action: "service_stop",
          params: { service: "ssh" }, confirm: true })
```

This is by design — see README → Architecture → Why a 4-tier safety
classification.

### `Error: missing 'reason' (tier 1)`

Tier 1 actions require both `confirm: true` and a `reason` string.
Reason is logged by your MCP client and helps post-incident review:

```js
truenas({ category: "storage", action: "dataset_delete",
          params: { id: "tank/old" }, confirm: true,
          reason: "Cleanup of dataset that was migrated to tank/new in 2026-04" })
```

### `Error: action 'X' not found`

The action name is wrong, or the action is tier 0 (never registered).
Discovery flow:

```js
truenas({})
truenas({ category: "storage" })
```

Tier 0 actions (8 of them: `system_reboot`, `system_shutdown`,
`truenas_api_call`, `cronjob_create`, `cronjob_update`,
`initshutdown_create`, `initshutdown_update`, `system_config_upload`)
are never exposed. Use the TrueNAS UI directly for these.

### `Error: path validation failed`

A handler that accepts a filesystem path got a value that does not
start with `/mnt/`, contains `..`, or contains a null byte. This
is a guardrail to prevent the LLM from being tricked into accessing
arbitrary host paths. Use a path under `/mnt/<pool>/...`.

### `Error: invalid dataset name`

A handler that accepts a ZFS dataset name got a value with an
invalid character or pattern. Dataset names match
`[a-zA-Z0-9._:/-]+`, max 255 characters, no `..`, no null bytes.

## Connection lifecycle issues

### Repeated `Streamable HTTP error: invalid session ID header`

You are running behind an MCP gateway that tracks sessions in a
**stateful mode** whose session garbage collection is missing or buggy.
One gateway was observed returning HTTP 400 rather than 404 on a stale
session, which the MCP client could not recover from gracefully.

Fix: run the gateway's MCP backend in a per-call / stateless session
mode if it offers one, so each call gets a fresh session and the
stale-session class disappears. This is a deployment-side fix, not a
sr-truenas-mcp issue.

### Long latency on first call after idle

If the gateway runs the backend **per request** (fresh spawn per
call), every MCP call opens a new WebSocket and authenticates;
cold-start overhead is typically 100–300ms. That's the expected
trade-off of a stateless backend.

If the backend is **persistent / supervised** — kept running between
calls rather than spawned per request — the WebSocket lives across calls — set `TRUENAS_KEEPALIVE_INTERVAL_MS=30000`
to keep it warm. Note this only helps when the connection actually
persists; with a per-request spawn it has no effect.

## Diagnostic commands

```bash
# Version + build SHA
sr-truenas-mcp --version

# Help / env var reference
sr-truenas-mcp --help

# Preflight only: silent at the default log level, and waits, so bound it
TRUENAS_LOG_LEVEL=info timeout 20 sr-truenas-mcp < /dev/null

# Full debug logging
TRUENAS_LOG_LEVEL=debug timeout 20 sr-truenas-mcp < /dev/null 2>&1 | tee preflight.log

# Verify SHA256 of installed binary
sha256sum $(which sr-truenas-mcp)
```

## Known limitations

These are documented in the README but worth restating:

- **SMART test initiation** is not exposed — the TrueNAS WebSocket
  API doesn't expose it directly. Read SMART results via
  `disk_smart_test_list` (or `disk_list`, whose `disk.query` rows
  carry `tests_results`), kick off tests via the TrueNAS UI.
- **`config.save`** (system config download) returns an informational
  message rather than the binary blob — the WebSocket API uses a
  pipe-based mechanism that doesn't fit the JSON-RPC response shape.
  Use the TrueNAS UI for system-config exports.
- **`dataset_set_permissions`** uses `filesystem.setperm` under the
  hood — `pool.dataset.permission` doesn't exist in the WebSocket
  API. Pass the dataset name (e.g., `tank/data`) and the handler
  resolves it to the on-disk path.

- **Kernel log / `dmesg` is not available, and cannot be.** Enumerated
  against 26.0.0-BETA.1: of **781** middleware methods, none expose the
  kernel ring buffer (no `dmesg`, `kmsg`, `klog` or journal method — the
  only near-matches are syslog *certificate* choices). Containers on the
  host cannot substitute either: without `CAP_SYSLOG` and `/dev/kmsg`,
  `dmesg` returns *"read kernel buffer failed: Operation not permitted"*.

  This matters most for OOM triage, where the kernel log is what separates
  `Out of memory: Killed process …` (host-wide exhaustion) from
  `Memory cgroup out of memory: Killed process …` (a container hitting its
  own limit) — different root causes, different fixes. **Substitute:** read
  the container's cgroup `memory.events` (`oom_kill` counter) and
  `memory.peak`, and check `State.OOMKilled` on the container itself.
  `false` on a container whose *inner* processes died means the kernel
  killed inside the cgroup, not the host reaping the container.

- **No host memory / swap / ARC summary action — use `reporting_get_data`.**
  There is no middleware method for host memory or swap (the only `mem`
  methods are VM-scoped: `vm.get_available_memory` and peers). A dedicated
  action was considered and deliberately not added, because memory and ARC
  are already one call away and a new action would be redundant surface:

  ```
  reporting_get_data graphs=[{name:"memory"},{name:"arcsize"}]
  ```

  With `detail: "summary"` (the default) that returns min/mean/max per graph
  in a few hundred bytes. `arcrate` and `arcresult` cover hit rates.

  **Swap has no source at all** — not via this API. Read `/proc/swaps` or
  `/proc/meminfo` from any container with a shell if you need it; those
  values are not namespaced.

## Capturing a transient event — `scripts/arc-capture.mjs`

Some symptoms are gone before anyone can look at them. The one this
script was written for is an **ARC fill-and-dump**: the ZFS ARC grows
to fill free memory, `MemAvailable` falls because it is not ARC-aware,
a monitoring system pages, and then the ARC is evicted wholesale and
the box looks healthy again. The "recovery" *is* the eviction.

The two halves live on different timescales, which is what makes it
hard to catch. The fill is tens of minutes and survives in netdata
afterwards. The eviction is a couple of seconds — at a per-minute
series it is one point — and whatever *drove* the fill leaves no trace
at all once the application logs holding it have rotated.

```sh
npm run build                       # the script imports dist/client.js
TRUENAS_URL=wss://host:444 TRUENAS_API_KEY=... \
  npm run capture:arc -- --out ./arc-captures
```

It watches slowly (default every 15 s), and the moment ARC size or
available memory crosses a threshold it switches to a fast sample
(default every 2 s) for five minutes, then writes one JSON bundle
holding the slow trail, the fast samples, the hour's reporting series,
the interface counters, the recent job list, and a field-selected slice
of the audit log. `--dry-run` arms immediately and captures once, which
is how you prove the plumbing works without waiting for an event.

Three properties worth knowing before you run it:

- **It is read-only by construction, not by intention.** Every
  middleware call goes through one wrapper that refuses any method
  outside a five-entry allowlist (`system.info`,
  `reporting.netdata_graphs`, `reporting.get_data`, `core.get_jobs`,
  `audit.query`). Adding a sixth has to be deliberate.
- **The audit read is field-selected, and that is a control.** An
  unrestricted `audit.query` returns `AUTHENTICATION` rows carrying
  **API keys in plaintext**, so a bundle built from unselected rows
  would be a credential file. A `READONLY_ADMIN` key is refused this
  read entirely; the bundle records the refusal rather than dropping
  the section, because "unreadable" and "empty" are different findings.
  Neither the key nor `TRUENAS_URL` is ever written to a bundle.
- **Run it by hand.** It runs in the foreground and stops on Ctrl-C
  or after `--max-captures`. Making it a timer, a service or a cron job
  is an operator's decision; the script does not install anything and
  must not be changed to.

**What it cannot do:** name the process that read the data. Nothing on
the box exposes per-process read accounting through the middleware, so
a capture can establish that tens of gigabytes came off the disks
rather than the network, and cannot say what asked for them. It also
cannot read `arcstats` — there is no middleware method and
`filesystem_get` is fenced to `/mnt/` — so what it has is netdata's ARC
*size*, not the MFU/MRU breakdown. Both gaps are in
[`plans/ROADMAP.md`](../plans/ROADMAP.md); this script does not close
them.

## When to file a bug

If preflight passes, your auth works against the TrueNAS UI, and an
action still fails in a way that doesn't match anything above —
that's likely a bug. File at
[github.com/staticrevolution-com/sr-truenas-mcp/issues](https://github.com/staticrevolution-com/sr-truenas-mcp/issues)
with debug logs (`TRUENAS_LOG_LEVEL=debug`) attached. The bug-report
template asks for the right context.
