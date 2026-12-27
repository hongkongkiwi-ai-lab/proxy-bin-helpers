![Networking  /  CLI · Proxy routing](.github/readme.svg)

# Proxy CLI Helpers

**Run coding CLIs through a local pxpipe listener and choose an upstream HTTP proxy for each invocation.**

[Requirements](#requirements) · [Setup](#quick-start) · [Agent guide](AGENTS.md) · [Limitations](#limitations)

| Command | Default listener | Routing choice |
| --- | --- | --- |
| `codex-pxpipe` | 47823 | Separate session state for Codex |
| `claude-pxpipe` | 47822 | Uses the Claude listener |
| `agy-pxpipe` | 47822 | Ignores ambient proxies unless `PXPIPE_DIRECT=0` |

Keep loopback addresses in `NO_PROXY` so local traffic stays on the machine.

## Repository layout

```text
bin/
  pxpipe-env-proxy.cjs      Node 24 --require preload for full HTTP/HTTPS/CONNECT proxy chaining
  pxpipe-wrap               Generic wrapper (supports per-invocation upstream proxy env vars)
  codex-pxpipe              Codex CLI wrapper (default port 47823)
  claude-pxpipe             Claude Code wrapper (default port 47822)
  agy-pxpipe                Agy CLI wrapper (default port 47822, direct by default)
libexec/
  pxpipe-launch             Zsh shim for ACP / shell-wrapped agents (keeps args out of logs)
  pxpipe-update.py          Idle-safe daily auto-updater for pxpipe-proxy with rollback
launchd/
  dev.pxpipe.proxy.plist.template           Direct pxpipe LaunchAgent (port 47822)
  dev.pxpipe.upstream-proxy.plist.template  Upstream-proxied pxpipe LaunchAgent (e.g. port 47823)
  dev.pxpipe.daily-update.plist.template    Daily update LaunchAgent
  install-launchagents.sh                   Renders & loads LaunchAgents for your machine
AGENTS.md                   Guidance for AI agents setting up proxied CLI helpers
```

## Quick start

### 1. Install wrapper scripts

Symlink or copy `bin/` scripts into a directory on your `PATH` (for example `~/.local/bin`):

```sh
mkdir -p ~/.local/bin
for f in pxpipe-env-proxy.cjs pxpipe-wrap codex-pxpipe claude-pxpipe agy-pxpipe; do
  ln -sf "$PWD/bin/$f" "$HOME/.local/bin/$f"
done
```

### 2. Install macOS LaunchAgents (optional)

Direct `pxpipe` on port `47822` + daily updater:

```sh
./launchd/install-launchagents.sh
```

Direct `pxpipe` (`47822`) + upstream-proxied Codex `pxpipe` (`47823`) + daily updater:

```sh
UPSTREAM_PROXY_URL="http://user:pass@proxy.example:8080" \
  ./launchd/install-launchagents.sh \
  --upstream-instance codex \
  --upstream-port 47823
```

Pass `--no-load` to render plists into `~/Library/LaunchAgents/` without running `launchctl`.

### 3. Run with per-invocation upstream proxy

Any wrapper backed by `bin/pxpipe-wrap` (`codex-pxpipe`, `claude-pxpipe`, or `pxpipe-wrap <tool>`) automatically spawns an ephemeral `pxpipe` server + `pxpipe-env-proxy.cjs` preload whenever `HTTP_PROXY` or `HTTPS_PROXY` is set:

```sh
HTTP_PROXY=http://proxy.example:8080 \
HTTPS_PROXY=http://proxy.example:8080 \
NO_PROXY=internal.example \
codex-pxpipe
```

```sh
HTTP_PROXY=http://proxy.example:8080 \
HTTPS_PROXY=http://proxy.example:8080 \
claude-pxpipe
```

When no proxy env var is set, wrappers connect directly to the long-running `pxpipe` daemon on `PXPIPE_PORT`.

### 4. ACP / shell-shimmed agents (`opencode`, `commandcode`, etc.)

Symlink `libexec/pxpipe-launch` under the target CLI's name in a shim directory ahead of it in `PATH` to keep prompt arguments out of `pxpipe`'s startup logs and fail open if `pxpipe` is down:

```sh
mkdir -p ~/.local/libexec/pxpipe-shims
ln -sf "$PWD/libexec/pxpipe-launch" ~/.local/libexec/pxpipe-shims/opencode
ln -sf "$PWD/libexec/pxpipe-launch" ~/.local/libexec/pxpipe-shims/commandcode
```

## Requirements

- Node.js 24+ (for `NODE_USE_ENV_PROXY=1` and `http.Agent` `proxyEnv`)
- `pxpipe` (`pxpipe-proxy`)
- Python 3 (for `libexec/pxpipe-update.py` and `launchd/install-launchagents.sh`)
- `zsh` (for `libexec/pxpipe-launch`)

## AI agent setup guidance

See [AGENTS.md](./AGENTS.md) for architecture notes, per-tool gotchas (`claude`, `codex`, `agy`, `opencode`), security rules, and verification steps.

## Limitations

- Supports `http://` and `https://` upstream proxy URLs (including `user:pass@` Basic auth).
- `socks5://` proxies are not supported by Node's `NODE_USE_ENV_PROXY` or the `CONNECT` tunnel preload.
