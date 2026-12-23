#!/bin/sh
set -eu

# Render and install macOS LaunchAgents for pxpipe from templates in launchd/.
#
# Usage:
#   ./launchd/install-launchagents.sh [options]
#
# Options:
#   --direct-port PORT          Port for direct pxpipe daemon (default: 47822)
#   --upstream-instance NAME    Instance name for upstream-proxied daemon (default: codex)
#   --upstream-port PORT        Port for upstream-proxied daemon (default: 47823)
#   --upstream-proxy URL        Upstream HTTP/HTTPS proxy URL (or set UPSTREAM_PROXY_URL)
#   --no-proxy LIST             NO_PROXY value (default: 127.0.0.1,localhost,::1)
#   --skip-direct               Do not install dev.pxpipe.proxy
#   --skip-update               Do not install dev.pxpipe.daily-update
#   --no-load                   Render plists only; do not run launchctl
#   -h, --help                  Show this help

script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
repo_root="$(CDPATH= cd -- "$script_dir/.." && pwd)"

direct_port=47822
upstream_instance=codex
upstream_port=47823
upstream_proxy="${UPSTREAM_PROXY_URL:-}"
no_proxy_val="127.0.0.1,localhost,::1"
install_direct=1
install_update=1
load_agents=1

while [ $# -gt 0 ]; do
  case "$1" in
    --direct-port) direct_port="$2"; shift 2 ;;
    --upstream-instance) upstream_instance="$2"; shift 2 ;;
    --upstream-port) upstream_port="$2"; shift 2 ;;
    --upstream-proxy) upstream_proxy="$2"; shift 2 ;;
    --no-proxy) no_proxy_val="$2"; shift 2 ;;
    --skip-direct) install_direct=0; shift ;;
    --skip-update) install_update=0; shift ;;
    --no-load) load_agents=0; shift ;;
    -h|--help)
      sed -n '3,19p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

node_bin="${NODE_BIN:-$(command -v node)}"
pxpipe_bin="${PXPIPE_BIN:-$(command -v pxpipe 2>/dev/null || echo /opt/homebrew/bin/pxpipe)}"
pxpipe_entry="$(realpath "$pxpipe_bin")"
node_root="$(CDPATH= cd -- "$(dirname -- "$node_bin")/.." && pwd)"
path_env="$(dirname -- "$node_bin"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
preload_path="$HOME/.local/bin/pxpipe-env-proxy.cjs"
update_script="$HOME/.local/libexec/pxpipe-update.py"
agents_dir="$HOME/Library/LaunchAgents"

mkdir -p "$HOME/.pxpipe" "$HOME/.local/bin" "$HOME/.local/libexec" "$agents_dir"

if [ ! -e "$preload_path" ]; then
  cp "$repo_root/bin/pxpipe-env-proxy.cjs" "$preload_path"
fi

render_template() {
  template="$1"
  out="$2"
  label="$3"
  port="$4"
  instance="$5"
  services="$6"

  python3 - "$template" "$out" "$HOME" "$node_bin" "$pxpipe_entry" "$path_env" "$preload_path" "$update_script" "$node_root" "$label" "$port" "$instance" "$upstream_proxy" "$no_proxy_val" "$services" <<'PY'
import pathlib, sys

(
    template, out, home, node_bin, pxpipe_entry, path_env, preload_path,
    update_script, node_root, label, port, instance, upstream_proxy,
    no_proxy_val, services
) = sys.argv[1:]

text = pathlib.Path(template).read_text()
replacements = {
    "__HOME__": home,
    "__NODE_BIN__": node_bin,
    "__PXPIPE_ENTRY__": pxpipe_entry,
    "__PATH__": path_env,
    "__PRELOAD_PATH__": preload_path,
    "__UPDATE_SCRIPT__": update_script,
    "__NODE_ROOT__": node_root,
    "__LABEL__": label,
    "__PORT__": port,
    "__INSTANCE__": instance,
    "__UPSTREAM_PROXY_URL__": upstream_proxy,
    "__NO_PROXY__": no_proxy_val,
    "__PXPIPE_SERVICES__": services,
}
for k, v in replacements.items():
    text = text.replace(k, v)

out_path = pathlib.Path(out)
out_path.write_text(text)
out_path.chmod(0o600)
PY
}

load_plist() {
  plist="$1"
  label="$2"
  uid="$(id -u)"
  launchctl bootout "gui/$uid/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$uid" "$plist"
  launchctl kickstart -k "gui/$uid/$label"
}

services_list=""

if [ "$install_direct" = "1" ]; then
  direct_plist="$agents_dir/dev.pxpipe.proxy.plist"
  render_template \
    "$script_dir/dev.pxpipe.proxy.plist.template" \
    "$direct_plist" \
    "dev.pxpipe.proxy" \
    "$direct_port" \
    "direct" \
    ""
  services_list="${direct_port}:dev.pxpipe.proxy"
  echo "Wrote $direct_plist"
  if [ "$load_agents" = "1" ]; then
    load_plist "$direct_plist" "dev.pxpipe.proxy"
  fi
fi

if [ -n "$upstream_proxy" ]; then
  upstream_label="dev.pxpipe.${upstream_instance}-proxy"
  upstream_plist="$agents_dir/${upstream_label}.plist"
  render_template \
    "$script_dir/dev.pxpipe.upstream-proxy.plist.template" \
    "$upstream_plist" \
    "$upstream_label" \
    "$upstream_port" \
    "$upstream_instance" \
    ""
  if [ -n "$services_list" ]; then
    services_list="${services_list},${upstream_port}:${upstream_label}"
  else
    services_list="${upstream_port}:${upstream_label}"
  fi
  echo "Wrote $upstream_plist (chmod 600)"
  if [ "$load_agents" = "1" ]; then
    load_plist "$upstream_plist" "$upstream_label"
  fi
fi

if [ "$install_update" = "1" ] && [ -n "$services_list" ]; then
  cp "$repo_root/libexec/pxpipe-update.py" "$update_script"
  chmod 700 "$update_script"
  update_plist="$agents_dir/dev.pxpipe.daily-update.plist"
  render_template \
    "$script_dir/dev.pxpipe.daily-update.plist.template" \
    "$update_plist" \
    "dev.pxpipe.daily-update" \
    "" \
    "" \
    "$services_list"
  echo "Wrote $update_plist"
  if [ "$load_agents" = "1" ]; then
    load_plist "$update_plist" "dev.pxpipe.daily-update"
  fi
fi
