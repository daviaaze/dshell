#!/usr/bin/env bash
# Starts a packaged shade-shell the way its systemd unit does, cut off from the machine: a private
# system bus with a stand-in for logind, and a PipeWire that has no hardware. flows.py sets FLOW_*.
set -eu
unset LD_PRELOAD
here=$(dirname "$(readlink -f "$0")")
system=/run/current-system/sw/bin

mount -t tmpfs tmpfs /dev/snd  # the real sound card stays out of reach
mount -t tmpfs tmpfs /run/dbus # and so does the real system bus: logind, PAM helpers, everything
dbus-daemon --config-file="$here/system-bus.conf" --fork
gjs -m "$here/login1.js" "$FLOW_OUT" >"$FLOW_OUT/login1.err" 2>&1 &
until grep -q ready "$FLOW_OUT/login1.log" 2>/dev/null; do sleep .05; done

mkdir -p "$TMPDIR/home" "$XDG_CONFIG_HOME/wireplumber/wireplumber.conf.d" \
    "$XDG_CONFIG_HOME/glib-2.0/settings" "$XDG_CONFIG_HOME/shade"
cat >"$XDG_CONFIG_HOME/wireplumber/wireplumber.conf.d/50-no-hardware.conf" <<'EOF'
wireplumber.profiles = {
  main = {
    hardware.audio = disabled
    hardware.bluetooth = disabled
    hardware.video-capture = disabled
  }
}
EOF
cp "$FLOW_OUT/keyfile" "$XDG_CONFIG_HOME/glib-2.0/settings/keyfile"
if [ -f "$FLOW_OUT/compositor.json" ]; then cp "$FLOW_OUT/compositor.json" "$XDG_CONFIG_HOME/shade/"; fi

clean=(
    HOME="$TMPDIR/home" USER="$USER" LOGNAME="$USER" LANG="${LANG:-C.UTF-8}"
    LOCALE_ARCHIVE="${LOCALE_ARCHIVE:-/run/current-system/sw/lib/locale/locale-archive}"
    PATH="$system" TMPDIR="$TMPDIR" XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR"
    XDG_CONFIG_HOME="$XDG_CONFIG_HOME" XDG_STATE_HOME="$XDG_STATE_HOME"
    XDG_CACHE_HOME="$XDG_CACHE_HOME" XDG_DATA_HOME="$XDG_DATA_HOME"
    DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS"
)
env -i "${clean[@]}" pipewire >"$FLOW_OUT/pipewire.log" 2>&1 &
until [ -S "$XDG_RUNTIME_DIR/pipewire-0" ]; do sleep .05; done
env -i "${clean[@]}" wireplumber >"$FLOW_OUT/wireplumber.log" 2>&1 &
env -i "${clean[@]}" pipewire-pulse >"$FLOW_OUT/pipewire-pulse.log" 2>&1 &
until env -i "${clean[@]}" wpctl status >/dev/null 2>&1; do sleep .05; done
# Silent speakers, and a microphone that hears a steady 440 Hz tone.
for node in \
    'factory.name=support.null-audio-sink node.name=flow-speakers node.description="Flow speakers" media.class=Audio/Sink audio.position=[FL FR]' \
    'factory.name=audiotestsrc library.name=audiotestsrc/libspa-audiotestsrc node.name=flow-microphone node.description="Flow microphone" media.class=Audio/Source audio.position=[MONO]'; do
    env -i "${clean[@]}" pw-cli create-node adapter "{ $node object.linger=true }"
done >"$FLOW_OUT/audio-nodes.log" 2>&1

# As the unit does: the session variables first, then the package's own wrapper.
exec env -i "${clean[@]}" WAYLAND_DISPLAY="$WAYLAND_DISPLAY" \
    HYPRLAND_INSTANCE_SIGNATURE="$HYPRLAND_INSTANCE_SIGNATURE" \
    XDG_CURRENT_DESKTOP=Hyprland XDG_SESSION_TYPE=wayland GSETTINGS_BACKEND=keyfile \
    GTK_A11Y=atspi SHADE_PROFILE=1 SHADE_COMPOSITOR_SEED="$FLOW_SEED" \
    MESA_SHADER_CACHE_DIR="$MESA_SHADER_CACHE_DIR" \
    "$BASH" -c 'if [ -f /etc/set-environment ]; then . /etc/set-environment; fi; exec "$0"' "$FLOW_SHELL"
