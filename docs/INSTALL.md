# Installation

This guide assumes the reader is a TrueNAS administrator. Familiarity
with shell, environment variables, and the TrueNAS web UI is expected;
Node.js development experience is not.

If you're already familiar with MCP servers, the
[Quick install](../README.md#quick-install) section in the README is
the fastest path. This document covers the longer details.

## Before you start

You will need:

1. **A TrueNAS SCALE installation** with the WebSocket middleware
   reachable. The middleware answers on the same TCP port as the TrueNAS
   web UI, over TLS (`wss://`) — port 443 unless you have changed it.
   Every example in this guide uses 444 because that is the port on the
   system this was developed against; substitute your own.
   Verify with `curl -kIL https://your-truenas:<port>/api/docs` — it
   redirects to `/api/docs/current/`, so follow redirects (`-L`) and
   expect a final `200`. Without `-L` the first response is a `302`,
   which also means the middleware is reachable.

   Tested against **TrueNAS SCALE 26.0 and 27.0, on one system**. Other
   releases are untested — see
   [Tested versions](../README.md#tested-versions) for what that does and
   does not mean.
2. **A TrueNAS API key.** In the TrueNAS UI: top-right user menu →
   `My API Keys` → `Add` → name it (e.g., `sr-truenas-mcp`) → choose
   the username it inherits permissions from (typically the admin
   user) → `Save`. **Copy the key immediately** — TrueNAS will not
   show it again.
3. **One of**: the prebuilt Linux binary, Docker, or Node.js 18+ to
   build from source. This package is not published to a package
   registry; every install path below starts from a release asset or
   from this repository.

## Installation paths

### 1. Standalone Linux binary (recommended for most users)

Run this in an empty directory. The checksum file names the archive, so
the archive has to be on disk under that name before it can be checked —
download, verify, then extract, in that order.

```bash
BASE=https://github.com/staticrevolution-com/sr-truenas-mcp/releases/latest/download
curl -LsS -O "$BASE/sr-truenas-mcp-linux-x64.tar.gz"
curl -LsS -O "$BASE/sr-truenas-mcp-linux-x64.tar.gz.sha256"

sha256sum --check sr-truenas-mcp-linux-x64.tar.gz.sha256
# Expected: sr-truenas-mcp-linux-x64.tar.gz: OK

tar xzf sr-truenas-mcp-linux-x64.tar.gz
chmod +x sr-truenas-mcp
./sr-truenas-mcp --version
# Expected: <the release you downloaded>+<git-sha>

# Move into PATH (optional)
sudo mv sr-truenas-mcp /usr/local/bin/
```

The binary embeds Node.js 26 and is self-contained. Linux x64 only.

### 2. Docker

> **The container image is not public.** The registry rejects an unauthenticated
> pull, so these commands work only for accounts with access to the package.
> Use the binary above, or build the image from this repository with
> `docker build -t sr-truenas-mcp .`. The releases are public; the image is not.

```bash
docker pull ghcr.io/staticrevolution-com/sr-truenas-mcp:latest

docker run -i --rm \
  -e TRUENAS_URL=wss://truenas.local:444 \
  -e TRUENAS_API_KEY=$(cat ~/.truenas-key) \
  -e TRUENAS_VERIFY_SSL=false \
  ghcr.io/staticrevolution-com/sr-truenas-mcp:latest
```

Pin to a specific version with `:v<version>` — or better, to the image
digest — instead of `:latest`, for reproducible deploys. Take the version
from the [releases page](https://github.com/staticrevolution-com/sr-truenas-mcp/releases);
this page deliberately names none, because a version written into a guide
is right only on the day it is written.

### 3. From source

```bash
git clone https://github.com/staticrevolution-com/sr-truenas-mcp.git
cd sr-truenas-mcp
npm install
npm run build
node dist/cli.js --version
# Expected: dev — the build stamp is injected by the bundle step, which a
# plain `npm run build` does not run
```

Run the test suite to confirm a clean build:

```bash
npm test
```

Every test should pass. The count grows with each release, so it is not quoted
here — a number in a document is only ever right on the day it is written.

## MCP client integration

### Claude Code

Edit your Claude Code settings — typically at `~/.claude/settings.json`
or `~/.config/claude/settings.json`. Add an entry to `mcpServers`:

```json
{
  "mcpServers": {
    "truenas": {
      "command": "sr-truenas-mcp",
      "env": {
        "TRUENAS_URL": "wss://truenas.local:444",
        "TRUENAS_API_KEY": "1-your-key-here",
        "TRUENAS_VERIFY_SSL": "false"
      }
    }
  }
}
```

Restart Claude Code. The `truenas` tool should appear in `/mcp`. If
the binary is not on `PATH`, replace `"command": "sr-truenas-mcp"`
with the absolute path:

```json
"command": "/usr/local/bin/sr-truenas-mcp"
```

For the from-source path:

```json
{
  "mcpServers": {
    "truenas": {
      "command": "node",
      "args": ["/path/to/sr-truenas-mcp/dist/cli.js"],
      "env": { "TRUENAS_URL": "wss://...", "TRUENAS_API_KEY": "...", "TRUENAS_VERIFY_SSL": "false" }
    }
  }
}
```

### Claude Desktop

Edit `claude_desktop_config.json`:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`
- Linux: `~/.config/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "truenas": {
      "command": "sr-truenas-mcp",
      "env": {
        "TRUENAS_URL": "wss://truenas.local:444",
        "TRUENAS_API_KEY": "1-your-key-here",
        "TRUENAS_VERIFY_SSL": "false"
      }
    }
  }
}
```

Restart Claude Desktop. Look for the connection icon (bottom-right
of the message input) — clicking it should list `truenas` among the
connected MCP servers.

### VS Code (with MCP extension)

Add to `.vscode/mcp.json` (per-project) or your user MCP config:

```json
{
  "servers": {
    "truenas": {
      "command": "sr-truenas-mcp",
      "env": {
        "TRUENAS_URL": "wss://truenas.local:444",
        "TRUENAS_API_KEY": "1-your-key-here",
        "TRUENAS_VERIFY_SSL": "false"
      }
    }
  }
}
```

### Behind an MCP gateway

Run the standalone binary (or the Docker image) as a stdio backend of
your MCP gateway, supplying the three environment variables to the
backend's environment.

Some gateways register backends at runtime through an admin API rather
than from a static config file, as either a supervised process or a
container; if yours does, follow its own documentation for where the
environment goes. Either artifact works — the binary for a process
backend, the image for a container one.

Gateways that take a static stdio target instead use roughly:

```yaml
# generic stdio-target example (exact schema is gateway-specific)
- name: truenas
  stdio:
    cmd: /usr/local/bin/sr-truenas-mcp
    env:
      TRUENAS_URL: "${TRUENAS_URL}"
      TRUENAS_API_KEY: "${TRUENAS_API_KEY}"
      TRUENAS_VERIFY_SSL: "${TRUENAS_VERIFY_SSL}"
```

## TLS and certificate handling

If your TrueNAS uses a properly issued certificate (Let's Encrypt or
similar), leave `TRUENAS_VERIFY_SSL` unset or `true`.

If your TrueNAS uses a self-signed cert (the default for most home
installs), set `TRUENAS_VERIFY_SSL=false`. The server emits a stderr
warning every startup so the security trade-off is visible:

```
Warning: TLS certificate verification is disabled (TRUENAS_VERIFY_SSL=false)
```

This is acceptable on a trusted LAN. Avoid it across an untrusted
network — use a real cert or tunnel through Tailscale / Wireguard.

## Smoke test

After installation, with the env vars set, run:

```bash
TRUENAS_LOG_LEVEL=info timeout 20 sr-truenas-mcp < /dev/null
```

The server runs the preflight check — connect, authenticate, one read —
and then waits for an MCP client, so give it a time limit as above
rather than expecting it to return. A successful preflight writes one
JSON line to stderr:

```
{"ts":"...","level":"info","msg":"preflight ok","durMs":284}
```

At the default log level (`error`) a successful preflight prints nothing
at all, which is why `TRUENAS_LOG_LEVEL=info` is set here.

A failed preflight prints the connection details and the underlying
error, at any log level, and the process exits non-zero. See
[`TROUBLESHOOTING.md`](TROUBLESHOOTING.md) for common cases.

## Updating

Binary: re-run the curl install. The `--version` output will reflect
the new build.

Docker (image not public — see above): `docker pull ghcr.io/staticrevolution-com/sr-truenas-mcp:latest`,
then restart your MCP client (or the gateway hosting it).

Source: `git pull && npm install && npm run build`.

## Uninstalling

Remove the entry from your MCP client's config, then:

```bash
sudo rm /usr/local/bin/sr-truenas-mcp        # binary path
docker rmi ghcr.io/staticrevolution-com/sr-truenas-mcp  # image
```

Revoke the TrueNAS API key via the TrueNAS UI (`My API Keys` →
`Delete`) when you're done with it. Even if the binary is gone, the
key remains active until revoked.
