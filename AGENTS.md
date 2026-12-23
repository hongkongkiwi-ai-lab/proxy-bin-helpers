# AI Agent Guidance: Setting Up Proxied AI CLI Helpers

This document gives AI coding agents (Claude, Codex, etc.) exact rules and recipes for configuring local AI CLI wrappers, `pxpipe` daemons, and upstream `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` chaining.

## 1. Core Architecture & Why Naive Proxy Chaining Fails

When chaining a local intercepting proxy (`pxpipe` / `pxpipe warp`) with an upstream corporate or residential `HTTP_PROXY` / `HTTPS_PROXY`, naive `HTTP_PROXY=... pxpipe warp -- <agent>` fails for three distinct reasons:

1. **`pxpipe warp` overwrites child proxy env vars**: `pxpipe warp` replaces `HTTP_PROXY`, `http_proxy`, `HTTPS_PROXY`, and `https_proxy` in the child process with its own loopback listener (`http://127.0.0.1:<ephemeral>`).
2. **Node.js 24 `NODE_USE_ENV_PROXY=1` does not cover custom agents**: Setting `NODE_USE_ENV_PROXY=1` makes `fetch()` and the global `http.globalAgent` / `https.globalAgent` honor `HTTP_PROXY` / `HTTPS_PROXY`, but **not** custom `new http.Agent({ keepAlive: true })` / `new https.Agent({ keepAlive: true })` instances (which `pxpipe warp` uses for matched non-diverted routes).
3. **Raw `CONNECT` / WebSocket passthrough ignores HTTP proxy env vars**: For unmatched hosts and WebSocket upgrades, `pxpipe warp` dials upstream directly with `net.connect()` / `tls.connect()`, bypassing `NODE_USE_ENV_PROXY=1` completely.

### How `proxy-bin-helpers` solves all three

- **`bin/pxpipe-env-proxy.cjs`** (loaded via `node --require`):
  - Patches `http.Agent` and `https.Agent` constructors so custom agent instances inherit `proxyEnv: process.env` (using Node 24's built-in `proxyEnv` support).
  - Patches `net.connect` and `tls.connect` so raw passthrough sockets open an HTTP `CONNECT` tunnel through `HTTPS_PROXY` / `HTTP_PROXY` (with optional `Basic` auth) while honoring `NO_PROXY` and always bypassing loopback (`127.0.0.1`, `localhost`, `::1`).
- **`bin/pxpipe-wrap`**:
  - When `HTTP_PROXY` / `HTTPS_PROXY` (or lowercase) is set in the caller's environment:
    1. Syncs uppercase and lowercase proxy vars (Node prefers lowercase when both exist).
    2. Prepends `127.0.0.1,localhost,::1` to `NO_PROXY` / `no_proxy` while preserving caller entries.
    3. Spawns an ephemeral per-invocation `pxpipe` server on a free loopback port with `--require bin/pxpipe-env-proxy.cjs` and `NODE_USE_ENV_PROXY=1`.
    4. Runs `pxpipe warp -- <target>` with the same `--require` preload against that ephemeral port, then kills the ephemeral server on exit.
  - When no proxy env var is set: falls back directly to `PORT=$PXPIPE_PORT exec pxpipe warp -- <target> "$@"`.

## 2. Per-Tool Setup Recipes

### Codex CLI (`codex`)

- **Wrapper**: `bin/codex-pxpipe` (defaults to `PXPIPE_PORT=47823`, separate session state `~/.pxpipe/session-state-codex.json`, event log `~/.pxpipe/events-codex.jsonl`).
- **Important**: Always unset `OPENAI_API_KEY` inside the `pxpipe` server process if the user authenticates Codex via ChatGPT/Codex OAuth (otherwise `pxpipe` may misclassify credentials).
- **Direct / LaunchAgent mode**: Run `dev.pxpipe.codex-proxy` on `127.0.0.1:47823` (either direct or pinned to an upstream proxy via `launchd/dev.pxpipe.upstream-proxy.plist.template`).
- **Per-invocation upstream proxy override**:
  ```sh
  HTTP_PROXY=http://proxy.example:8080 \
  HTTPS_PROXY=http://proxy.example:8080 \
  NO_PROXY=internal.example \
  codex-pxpipe
  ```

### Claude Code (`claude`)

- **Wrapper**: `bin/claude-pxpipe` (defaults to `PXPIPE_PORT=47822`, separate session state `~/.pxpipe/session-state-claude.json`, event log `~/.pxpipe/events-claude.jsonl`).
- **Important**:
  - Do **not** set `ANTHROPIC_BASE_URL` when using `pxpipe warp`: `pxpipe warp` deliberately deletes `ANTHROPIC_BASE_URL` and `ANTHROPIC_UNIX_SOCKET` so Claude's first-party checks, OAuth, and remote control keep working while only `/v1/messages*` is diverted to `pxpipe`.
  - `pxpipe warp` injects `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, and `REQUESTS_CA_BUNDLE` pointing to its generated CA bundle (`~/.pxpipe/warp-ca-bundle.pem`). Do not override those in wrapper scripts.
  - If Claude needs a dedicated upstream proxy daemon, install a second LaunchAgent on a distinct port (e.g., `--upstream-instance claude --upstream-port 47824`) and set `PXPIPE_PORT=47824` for `claude-pxpipe`, or pass `HTTP_PROXY` / `HTTPS_PROXY` per invocation.

### ACP / Shell-Shimmed Agents (`agy`, `opencode`, `commandcode`, T3 Code)

- **Direct-by-default CLI**: Use `bin/agy-pxpipe` (sets `PXPIPE_DIRECT=1` by default to strip ambient proxy vars; override with `PXPIPE_DIRECT=0` if you want it to honor `HTTP_PROXY` / `HTTPS_PROXY`).
- **Keeping prompts out of startup logs**: Use `libexec/pxpipe-launch` as a symlink target (e.g. `opencode -> pxpipe-launch`, `commandcode -> pxpipe-launch`). It passes arguments via `PX_ARG_*` env vars to a `--px-child` re-exec, checks `http://127.0.0.1:$PXPIPE_PORT/proxy-stats` before wrapping (failing open if `pxpipe` is down), and sets `PX_AGENT_WRAPPED=1` to prevent double-wrapping.

## 3. Adding a New AI CLI Helper

When a user asks to set up a new AI CLI (e.g. `gemini`, `aider`, `goose`, `qwen`):

1. **Check whether it needs a dedicated port**:
   - Share `47822` if it uses the default direct `pxpipe` daemon.
   - Assign a new loopback port (`47824`, `47825`, ...) and separate `PXPIPE_SESSION_STATE` / `PXPIPE_LOG` if it needs a dedicated upstream proxy LaunchAgent or isolated session logs.
2. **Create a thin wrapper** in `bin/<tool>-pxpipe` calling `bin/pxpipe-wrap`:
   ```sh
   #!/bin/sh
   set -eu
   script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
   tool_bin="${TOOL_BIN:-$(command -v <tool> 2>/dev/null || echo "$HOME/.local/bin/<tool>")}"
   export PXPIPE_PORT="${PXPIPE_PORT:-47822}"
   exec "$script_dir/pxpipe-wrap" "$tool_bin" "$@"
   ```
3. **Verify proxy env var handling**:
   - Confirm the tool respects `HTTPS_PROXY` / `HTTP_PROXY` and `SSL_CERT_FILE` or `NODE_EXTRA_CA_CERTS`.
   - If the tool is a Go, Python, or Rust binary, `pxpipe warp` already exports `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, and `REQUESTS_CA_BUNDLE`.
   - If the tool is a Node.js binary, ensure `NODE_USE_ENV_PROXY=1` is active (already handled by `pxpipe-wrap` and `pxpipe-launch`).
4. **Never modify `pxpipe-proxy`'s installed files directly**: Keep all customization in wrappers, `--require` preloads, and LaunchAgents so `libexec/pxpipe-update.py` / `npm` upgrades stay clean.

## 4. Security & Hygiene Rules

- **Never commit secrets**: Never put real proxy credentials (`http://user:pass@host:port`), API keys, or personal home paths (`/Users/<name>`) into git. Always use placeholders (`__UPSTREAM_PROXY_URL__`, `__HOME__`) in templates.
- **Lock down rendered plists**: Any LaunchAgent plist containing an authenticated proxy URL must be `chmod 600`.
- **Always preserve loopback in `NO_PROXY`**: `127.0.0.1,localhost,::1` must stay in `NO_PROXY` / `no_proxy` so `pxpipe warp -> 127.0.0.1:<port>` never loops back into the upstream proxy.
- **Avoid SOCKS5 assumptions**: `pxpipe-env-proxy.cjs` and Node 24's `NODE_USE_ENV_PROXY` support `http://` and `https://` upstream proxies (including Basic auth), not `socks5://`.

## 5. Verification Checklist

Before declaring a proxied AI helper ready, test all four traffic paths against a local mock upstream proxy:

1. **Diverted inference route** (e.g. `POST https://api.openai.com/v1/responses` or `POST https://api.anthropic.com/v1/messages`): reaches `pxpipe` and exits through the upstream proxy.
2. **Matched non-diverted route** (e.g. `GET https://api.openai.com/v1/models`): reaches `pxpipe warp`'s custom `https.Agent` and exits through the upstream proxy.
3. **Unmatched passthrough `CONNECT`** (e.g. `CONNECT example.test:80`): reaches `pxpipe warp`'s raw `net.connect` / `tls.connect` and tunnels through the upstream proxy.
4. **`NO_PROXY` bypass** (e.g. host listed in `NO_PROXY`): bypasses the upstream proxy completely.
5. **Process cleanup**: Confirm no stray ephemeral `pxpipe` processes remain after the wrapped command exits (`ps -eo pid,ppid,command | grep pxpipe`).
