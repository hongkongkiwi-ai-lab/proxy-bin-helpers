# proxy-bin-helpers

Small wrapper scripts and Node.js preload helpers for chaining local intercepting proxies like `pxpipe` with upstream `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` environment variables.

## Contents

- `bin/codex-pxpipe` — Wrapper for running Codex CLI through `pxpipe warp` while honoring caller-supplied `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY`.
- `bin/pxpipe-env-proxy.cjs` — Node.js `--require` preload that makes `pxpipe` and `pxpipe warp` send all outbound HTTP, HTTPS, and raw passthrough `CONNECT` / WebSocket upgrade traffic through the configured upstream proxy while honoring `NO_PROXY` and bypassing loopback.

## How it works

By default, `pxpipe warp` overwrites the child process's `HTTP_PROXY` / `HTTPS_PROXY` to point at its own loopback listener, and Node.js 24's `NODE_USE_ENV_PROXY=1` does not apply to custom `http.Agent` / `https.Agent` instances or raw `net.connect` / `tls.connect` tunnels used by `pxpipe warp`.

When `HTTP_PROXY` or `HTTPS_PROXY` is set in the caller's environment, `codex-pxpipe`:

1. Syncs uppercase/lowercase `HTTP_PROXY`/`http_proxy` and `HTTPS_PROXY`/`https_proxy`, prepends `127.0.0.1,localhost,::1` to `NO_PROXY`/`no_proxy` (preserving your entries), and exports `NODE_USE_ENV_PROXY=1`.
2. Starts an ephemeral per-invocation `pxpipe` server on a free loopback port with `--require bin/pxpipe-env-proxy.cjs`.
3. Runs `pxpipe warp -- codex ...` against that ephemeral port with the same preload so both diverted inference requests and non-diverted/passthrough traffic exit through your upstream proxy.
4. Terminates the ephemeral `pxpipe` server when `codex` exits.

When no proxy environment variable is set, `codex-pxpipe` falls back directly to `PORT=${PXPIPE_PORT:-47823} exec pxpipe warp -- codex "$@"`.

## Requirements

- Node.js 24+ (for `NODE_USE_ENV_PROXY=1` and `http.Agent` `proxyEnv` support)
- `pxpipe` (`pxpipe-proxy`)
- `codex`

## Installation

Copy or symlink both files into a directory on your `PATH` (for example `~/.local/bin`):

```sh
chmod +x bin/codex-pxpipe
ln -sf "$PWD/bin/codex-pxpipe" ~/.local/bin/codex-pxpipe
ln -sf "$PWD/bin/pxpipe-env-proxy.cjs" ~/.local/bin/pxpipe-env-proxy.cjs
```

## Usage

```sh
HTTP_PROXY=http://proxy.example:8080 \
HTTPS_PROXY=http://proxy.example:8080 \
NO_PROXY=internal.example \
codex-pxpipe
```

### Environment overrides

| Variable | Default | Description |
| --- | --- | --- |
| `PXPIPE_BIN` | `command -v pxpipe` | Path to the `pxpipe` binary |
| `CODEX_BIN` | `command -v codex` | Path to the `codex` binary |
| `NODE_BIN` | `command -v node` | Path to the Node.js 24+ binary |
| `PXPIPE_PORT` | `47823` | Port used when no upstream proxy env var is set |
| `PXPIPE_ENV_PROXY_PRELOAD` | `<script_dir>/pxpipe-env-proxy.cjs` | Path to the preload script |
| `PXPIPE_SESSION_STATE` | `~/.pxpipe/session-state-codex.json` | Session state file for ephemeral `pxpipe` |
| `PXPIPE_LOG` | `~/.pxpipe/events-codex.jsonl` | Event log file for ephemeral `pxpipe` |

## Limitations

- Supports `http://` and `https://` upstream proxy URLs (including `user:pass@` basic auth).
- `socks5://` proxies are not supported by Node's `NODE_USE_ENV_PROXY` or the `CONNECT` tunnel helper.
