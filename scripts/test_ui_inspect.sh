#!/usr/bin/env bash
# Safety refusals of ui-inspect.sh; never launches anything.
cd "$(dirname "$0")/.."
fail=0
expect_refuse() {
  local name=$1; shift
  out=$(env -i PATH="$PATH" "$@" bash scripts/ui-inspect.sh 2>&1); rc=$?
  if [ $rc -ne 2 ] || ! grep -q refusing <<<"$out"; then echo "FAIL $name (rc=$rc): $out"; fail=1; else echo "ok $name"; fi
}
root=$(mktemp -d /tmp/inspect-test.XXXXXXXX) || exit 1
trap 'rmdir "$root"' EXIT
G=("XDG_RUNTIME_DIR=$root" WAYLAND_DISPLAY=wayland-1 SHADE_UI_INSPECT_ISOLATED=1)
expect_refuse no-opt-in
expect_refuse missing-socket "${G[@]}" HYPRLAND_INSTANCE_SIGNATURE=abc
expect_refuse real-runtime "${G[@]}" XDG_RUNTIME_DIR=/run/user/1000
expect_refuse absolute-display "${G[@]}" WAYLAND_DISPLAY=/run/user/1000/wayland-1
expect_refuse no-wayland "${G[@]}" WAYLAND_DISPLAY=
exit $fail
