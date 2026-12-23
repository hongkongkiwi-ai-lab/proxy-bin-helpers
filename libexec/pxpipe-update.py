#!/usr/bin/env python3
"""Safely update pxpipe-proxy when all managed LaunchAgent instances are idle.

Environment variables:
  PXPIPE_NODE_ROOT   Node installation prefix containing bin/node and lib/node_modules/pxpipe-proxy.
                     Auto-detected from `pxpipe` or `node` on PATH if unset.
  PXPIPE_SERVICES    Comma-separated list of port:launchd_label pairs.
                     Default: "47822:dev.pxpipe.proxy,47823:dev.pxpipe.codex-proxy"
  PXPIPE_STATE_DIR   Directory for lock and stamp files (default: ~/.pxpipe)
"""

import datetime
import fcntl
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

HOME = pathlib.Path.home()
PACKAGE = "pxpipe-proxy"
REGISTRY = "--registry=https://registry.npmjs.org"
EXPECTED_REPO = "git+https://github.com/teamchong/pxpipe.git"


def detect_node_root() -> pathlib.Path:
    if env_root := os.environ.get("PXPIPE_NODE_ROOT"):
        return pathlib.Path(env_root).expanduser().resolve()
    for candidate in ("pxpipe", "node"):
        found = shutil.which(candidate)
        if found:
            resolved = pathlib.Path(found).resolve()
            # .../lib/node_modules/pxpipe-proxy/bin/cli.js -> go up 5 levels
            if resolved.name == "cli.js" and "node_modules" in resolved.parts:
                idx = resolved.parts.index("lib")
                return pathlib.Path(*resolved.parts[:idx])
            if resolved.parent.name == "bin":
                return resolved.parent.parent
    raise RuntimeError("Could not detect Node root; set PXPIPE_NODE_ROOT")


def parse_services() -> dict[int, str]:
    raw = os.environ.get(
        "PXPIPE_SERVICES", "47822:dev.pxpipe.proxy,47823:dev.pxpipe.codex-proxy"
    )
    services: dict[int, str] = {}
    for item in raw.split(","):
        item = item.strip()
        if not item:
            continue
        port_str, label = item.split(":", 1)
        services[int(port_str)] = label.strip()
    return services


ROOT = detect_node_root()
SERVICES = parse_services()
STATE = pathlib.Path(os.environ.get("PXPIPE_STATE_DIR", str(HOME / ".pxpipe"))).expanduser()
LIVE = ROOT / "lib/node_modules" / PACKAGE

# Run with a clean environment (no ambient proxy/API keys)
os.environ.clear()
os.environ["HOME"] = str(HOME)
os.environ["PATH"] = f"{ROOT / 'bin'}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

LOCAL_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def run(*args: object) -> str:
    return subprocess.check_output([str(a) for a in args], text=True, timeout=180).strip()


def version(path: pathlib.Path) -> str:
    return run(ROOT / "bin/node", path / "bin/cli.js", "--version")


def healthy(port: int) -> bool:
    try:
        with LOCAL_OPENER.open(f"http://127.0.0.1:{port}/", timeout=3) as response:
            return response.status == 200
    except OSError:
        return False


def idle() -> bool:
    for port in SERVICES:
        if not healthy(port):
            raise RuntimeError(f"Unhealthy service on {port}")
        sockets = run("lsof", "-nP", f"-iTCP:{port}", "-FnT")
        if "TST=LISTEN" not in sockets or "TST=ESTABLISHED" in sockets:
            return False
    return True


def restart(port: int) -> None:
    run("launchctl", "kickstart", "-k", f"gui/{os.getuid()}/{SERVICES[port]}")
    for _ in range(30):
        if healthy(port):
            return
        time.sleep(1)
    raise RuntimeError(f"Failed health check on {port}")


def update() -> None:
    now = datetime.datetime.now()
    day = (now - datetime.timedelta(hours=5)).date().isoformat()
    stamp = STATE / "update-day"
    test = "--test-stage" in sys.argv
    if not test and stamp.exists() and stamp.read_text().strip() == day:
        return

    current = version(LIVE)
    meta = json.loads(
        run("npm", "view", f"{PACKAGE}@latest", "version", "repository.url", "--json", REGISTRY)
    )
    latest = meta["version"]
    if meta.get("repository.url") != EXPECTED_REPO or not re.fullmatch(r"\d+\.\d+\.\d+", latest):
        raise RuntimeError("Unexpected package metadata")

    print(now.isoformat(), "installed", current, "latest", latest, flush=True)
    if not test and tuple(map(int, latest.split("."))) <= tuple(map(int, current.split("."))):
        stamp.write_text(day)
        return

    if not test and not idle():
        print("Busy, deferring update")
        return

    with tempfile.TemporaryDirectory(dir=LIVE.parent) as tmp:
        run(
            "npm",
            "install",
            "--global",
            "--prefix",
            tmp,
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            "--engine-strict",
            REGISTRY,
            f"{PACKAGE}@{latest}",
        )
        staged = pathlib.Path(tmp) / "lib/node_modules" / PACKAGE
        if version(staged) != latest or not (staged / "dist/node.js").is_file():
            raise RuntimeError("Staged version failed validation")
        if test:
            print("Staging passed. Idle:", idle())
            return
        if not idle():
            print("Busy after staging, deferring update")
            return

        backup = LIVE.with_name(f".pxpipe-backup-{time.time_ns()}")
        LIVE.rename(backup)
        started: list[int] = []
        try:
            staged.rename(LIVE)
            for port in SERVICES:
                started.append(port)
                restart(port)
        except BaseException:
            if LIVE.exists():
                LIVE.rename(staged)
            backup.rename(LIVE)
            for port in started:
                restart(port)
            raise

        print("Updated services to", latest, "backup", backup)
        stamp.write_text(day)


def main() -> None:
    STATE.mkdir(parents=True, exist_ok=True)
    with (STATE / "update.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        update()


if __name__ == "__main__":
    main()
