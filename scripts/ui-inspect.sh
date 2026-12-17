#!/usr/bin/env bash
# Launch a shade shell instance with the GTK Inspector attached.
#
# GTK_DEBUG=interactive opens the GtkInspector window next to the app, giving
# live access to: the widget tree, CSS node styles (resolved values + which
# provider set them), CSS classes, and a live CSS editor. This is the fastest
# way to answer "why is this widget styled wrong" — no guessing.
#
# Usage:
#   scripts/ui-inspect.sh [app-entry]     # default: apps/shell/src/main.ts
#
# Notes:
# - Never stops or restarts the installed shade-shell.service. It refuses to run
#   unless started inside a disposable, isolated session (e.g. the one created by
#   scripts/ui-headless): SHADE_UI_INSPECT_ISOLATED=1, a private runtime under
#   /tmp with its own Wayland and Hyprland sockets. Uses a fresh session bus.
# - The inspector opens on the app; interact with it via mouse/keyboard.
set -uo pipefail
cd "$(dirname "$0")/.."

refuse() { echo "[ui-inspect] refusing: $1" >&2; exit 2; }

[ "${SHADE_UI_INSPECT_ISOLATED:-}" = "1" ] || refuse "set SHADE_UI_INSPECT_ISOLATED=1 inside a disposable isolated session"
runtime=$(realpath -e -- "${XDG_RUNTIME_DIR:-/}" 2>/dev/null) || refuse "missing private runtime"
[[ "$runtime" == /tmp/?* && "$runtime" == "$XDG_RUNTIME_DIR" && -O "$runtime" ]] || refuse "expected private runtime under /tmp"
[[ "${WAYLAND_DISPLAY:-}" =~ ^wayland-[0-9]+$ && -S "$runtime/$WAYLAND_DISPLAY" && ! -L "$runtime/$WAYLAND_DISPLAY" ]] || refuse "missing private Wayland socket"
[[ "${HYPRLAND_INSTANCE_SIGNATURE:-}" =~ ^[[:alnum:]_-]+$ && -S "$runtime/hypr/$HYPRLAND_INSTANCE_SIGNATURE/.socket2.sock" ]] || refuse "missing private Hyprland socket"
unset WAYLAND_SOCKET DISPLAY
export GDK_BACKEND=wayland GSETTINGS_BACKEND=memory
export XDG_CONFIG_HOME="$runtime/config" XDG_STATE_HOME="$runtime/state" XDG_CACHE_HOME="$runtime/cache" XDG_DATA_HOME="$runtime/data"
if [[ -z "${IN_NIX_SHELL:-}" ]]; then
  exec nix develop --impure -c bash scripts/ui-inspect.sh "$@"
fi
export GTK_DEBUG=interactive
ENTRY="${1:-apps/shell/src/main.ts}"
if [[ "$ENTRY" == apps/shell/src/main.ts ]]; then
  exec dbus-run-session -- bash scripts/dev.sh
fi
VERSION="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' package.json | head -n 1)"
[ -n "$VERSION" ] || { echo "[ui-inspect] cannot read the version from package.json" >&2; exit 1; }

echo "[ui-inspect] launching $ENTRY with GTK_DEBUG=interactive"
echo "[ui-inspect] Ctrl+C in this terminal closes the app."
exec dbus-run-session -- node node_modules/gnim/dist/bin/gnim.js dev "$ENTRY" \
    -d "import.meta.domain=\"com.caioasmuniz.shade_shell\"" \
    -d "import.meta.name=\"shade-shell\"" \
    -d "import.meta.version=\"$VERSION\"" \
    -d "import.meta.datadir=\"$PWD/data\"" \
    -d "import.meta.bindir=\"/usr/local/bin\""
