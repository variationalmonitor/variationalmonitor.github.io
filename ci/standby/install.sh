#!/bin/bash
# The standby on the owner's Mac (ci/standby.py): install, uninstall, or show the agent it would load.
#
#   bash ci/standby/install.sh              folders and clones in ~/variational-monitor-standby, the launchd agent
#                                           written from ci/standby/agent.plist and loaded in SHADOW mode
#   bash ci/standby/install.sh uninstall    unload and remove the agent; the folders stay (store/ may hold readings
#                                           not yet on the data branch: `ci/standby.py status` says so)
#   bash ci/standby/install.sh --dry-run    print the agent for this Mac and lint it; nothing is cloned or loaded
#
# Run it from a checkout of main that carries ci/standby.py (the agent runs code/ci/standby.py, the standby's own
# clone of main). VM_STANDBY_HOME moves the folders. Arm it afterwards with ci/standby.py arm.
set -euo pipefail
LABEL="local.variational-monitor.standby"
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
HOME_DIR="${VM_STANDBY_HOME:-$HOME/variational-monitor-standby}"
AGENT="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"

if [ "${1:-}" = "uninstall" ]; then
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  rm -f "$AGENT"
  echo "agent unloaded and removed; folders kept in $HOME_DIR"
  if [ -f "$HOME_DIR/code/ci/standby.py" ]; then
    VM_STANDBY_HOME="$HOME_DIR" /usr/bin/python3 "$HOME_DIR/code/ci/standby.py" status | grep '^store:' || true
  fi
  exit 0
fi

# the tools a launchd run needs, found here once: launchd starts jobs with a bare PATH
PY=/usr/bin/python3
[ -x "$PY" ] || PY="$(command -v python3)"
dirs=""
for tool in node npm gh git; do
  found="$(command -v "$tool" || true)"
  if [ -z "$found" ]; then echo "missing: $tool (install it first)"; exit 1; fi
  case ":$dirs:" in *":$(dirname "$found"):"*) ;; *) dirs="${dirs:+$dirs:}$(dirname "$found")" ;; esac
done
PATH_LINE="$dirs:/usr/bin:/bin:/usr/sbin:/sbin"
if [ ! -d "/Applications/Google Chrome.app" ]; then
  echo "missing: Google Chrome in /Applications (the gate's page checks launch it)"; exit 1
fi

render() {
  VM_STANDBY_HOME="$HOME_DIR" "$PY" "$REPO/ci/standby.py" plist --python "$PY" --path "$PATH_LINE"
}

if [ "${1:-}" = "--dry-run" ]; then
  tmp="$(mktemp -t standby-plist)"
  render > "$tmp"
  plutil -lint "$tmp" >/dev/null && echo "<!-- plutil -lint: OK -->"
  cat "$tmp"
  rm -f "$tmp"
  exit 0
fi

VM_STANDBY_HOME="$HOME_DIR" "$PY" "$REPO/ci/standby.py" prepare
mkdir -p "$(dirname "$AGENT")"
render > "$AGENT.tmp"
plutil -lint "$AGENT.tmp" >/dev/null
mv "$AGENT.tmp" "$AGENT"
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
launchctl bootstrap "$DOMAIN" "$AGENT"
echo "agent loaded: $LABEL (minutes 8, 27, 38, 57)"
VM_STANDBY_HOME="$HOME_DIR" "$PY" "$HOME_DIR/code/ci/standby.py" status
