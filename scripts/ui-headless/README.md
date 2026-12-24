# Headless Shade UI scenes

Run the **real** `scripts/dev.sh` shell in independent Hyprland 0.57 sessions:

```sh
python3 scripts/ui-headless/run.py \
  --sizes 1280x720,1920x1080,2560x1440 --scales 1,1.5 \
  --scenes launcher,launcher-query,quicksettings,notifications \
  --jobs 2 --out /tmp/shade-ui-captures
```

The runner enters `nix develop --impure` once if its tools are missing. Python
uses only the standard library. This is a native Linux/Hyprland test, not a VM
and not a browser or a mock shell. It needs a graphics card in `/dev/dri`,
working user/mount namespaces, and the devshell dependencies already available.
It does not install a NixOS generation or build a shell package.

Use `--gtk-debug css:geometry:accessibility --diagnostics` for an instrumented
run. Inspect `shell.log` and each worker's `diagnostics` in `report.json`.
The run fails without a successful bootstrap and a valid RSS sample. The maximum
is over samples, not an OS high-water mark. Run timings separately without GTK
debug output. Keep screenshots and accessibility snapshots private.

## Flows

`flows.py` uses the **packaged** shell the way a person does: it presses the
shortcuts of the NixOS module, plugs screens in and out, suspends, records, and
compares what the shell shows with what Hyprland reports. Run it after changing
shortcuts, panels, bars, displays, the lock or recording, and after updating
nixpkgs, Astal or Hyprland:

```sh
python3 scripts/ui-headless/flows.py            # all of them, about 3 minutes
python3 scripts/ui-headless/flows.py desk edges # only these
python3 scripts/ui-headless/flows.py --list     # what each one does
```

Each flow prints one line, followed by every check that failed. The exit status
is `0` only when all checks of all flows passed; a flow that stops early or
checks nothing has failed. Logs stay in the directory it names. `--package`
takes another build, to see whether an older version had the same problem. It
has to understand the shortcuts of this checkout, so 0.3.0 is about the oldest.

A flow runs in a process namespace of its own, with a private system bus, a
stand-in for logind (`flows/login1.js`) and a PipeWire without hardware, so it
may lock, suspend, record and kill a recorder without reaching the desktop. It
needs a NixOS desktop with PipeWire, kitty and a screen recorder installed, so
CI does not run it. Real suspend, real cables, sign-in and fingerprint readers
are not covered.

## Safety and lifetime

- Each worker uses `unshare -Urm` and **mounts tmpfs over `/dev/input` before
  starting Hyprland**. Real input devices are never passed to the compositor.
- The only DRM device requested is a card that drives no screen, or the last
  card where they all do, using `LIBSEAT_BACKEND=noop`; `eDP-1` is disabled in
  the private configuration.
- Runtime/config/cache/state/data directories are private. `GSETTINGS_BACKEND`
  is `memory`, so the real dconf database is not changed. System services such
  as NetworkManager and UPower are still real: scenes are deliberately limited
  to panel toggles, typing and pointer input. Do not add power/lock actions;
  those belong in a flow, which has no real system service within reach.
- The session bus address is read from the private Hyprland process's
  `/proc/<pid>/environ`, never from the invoking desktop's bus.
- Keyboard and pointer injection use Wayland virtual devices, not `/dev/input`.
- A watchdog kills each session after 165 seconds (maximum configurable value:
  170). Failure, SIGINT and SIGTERM all run cleanup. Only processes whose
  `XDG_RUNTIME_DIR` belongs to this invocation's temporary root are signalled;
  process names and process groups are never kill targets.
- Temporary runtime directories are removed after cleanup. The report includes
  survivor PIDs and whether the real session still has an enabled `eDP-1`.
  The only IPC sent to the real session is read-only `hyprctl monitors -j`
  before and after the run, with its original environment.

Runtime paths intentionally use the short `/tmp/shu-XXXXXXXX/<n>/r` form.
Longer paths exceed Linux's 108-byte Unix socket limit once Hyprland appends
its instance signature: Wayland may work while IPC sockets never appear.

## Output and assertions

Choose a fresh output directory. For every size/scale pair:

```text
1280x720@1.5/
  launcher.png
  launcher-query.png
  quicksettings.png
  notifications.png
  <scene>.layers.json
  <scene>.a11y.json
  baselines/<scene>.png
  hypr.lua
  hyprland.log
  compositor.log
  shell.log
  a11y.log
  a11y-registry.log
  report.json
report.json
```

A failed input step also saves `<scene>-failure.png` and its layer geometry.
Logs and captured images are preserved; disposable runtime files are not.
Exit status is `0` only when all workers/scenes pass, `1` for failure and `130`
for interruption.

Every capture checks the expected namespace, positive layer geometry, bounds
and horizontal overflow in **logical pixels**, PNG dimensions in **physical
pixels**, a nonuniform panel region, and drawn pixels against a settled closed
baseline. Panels are required to be opaque: at least 80% of the inset region
must differ from the baseline. A small unrelated toast cannot stand in for an
invisible panel. RGB differences up to 3 are ignored when comparing pixels,
because compositor dithering can change an otherwise static frame by 1–2.

Captures use `grim -l 0`: PNGs are uncompressed and larger, but grim also
disables PNG filtering at this level. This avoids expensive per-byte Python
Paeth reconstruction in parallel workers. Baseline settling uses 1/8-sized
private thumbnails; the baseline and every assertion/capture still use the
original full-resolution frame.
This behavior is explicit in grim's
[PNG writer](https://github.com/emersion/grim/blob/master/write_png.c).

Private compositor animations are disabled for deterministic captures. The
baseline must stay stable for half a second; this avoids treating wallpaper
startup/fade as a panel. GTK's normal rendering backend is unchanged; renderer
experiments can explicitly prefix the command with `GSK_RENDERER=cairo` or
`GSK_RENDERER=gl`. `--wayland-debug` records configure/buffer/commit traffic in
`shell.log`.

Fractional scales are applied in `hl.monitor`, not by resizing screenshots.
`debug.disable_scale_checks` is enabled **only in the test compositor**, since
Hyprland otherwise silently changes 1280×720@1.5 to 1.6. The report requires the
actual physical size and scale to equal the request. At 1280×720@1.5 the logical
bounds are approximately 853.33×480.

Wayland reports integer logical extents, so grim's implicit width-derived
capture scale is not always the monitor scale: 2560×1440@1.5 initially produced
a 2560×1439 PNG. The driver passes an explicit `capture_scale` compensating for
those rounded logical extents (reported separately from the unchanged monitor
`scale`). There is no padding or post-capture image resizing; the physical PNG
dimension assertion remains strict.

## Scenes and input

JSON scenes are lists of `steps`, where `run` is a **GActions name**, never an
arbitrary shell command. Example:

```json
{
  "namespace": "shade-launcher",
  "steps": [
    {"run": "toggle-applauncher"},
    {"wait_layer": "shade-launcher"},
    {"type": "shade-headless-no-match"},
    {"expect_text": "shade-headless-no-match"},
    {"shot": "query"},
    {"key": "Escape"},
    {"wait_closed": "shade-launcher"}
  ]
}
```

Use `--scene-dir` to load another directory. Allowed `run` actions are only
`toggle-applauncher`, `toggle-quicksettings` and `toggle-notifications`.
Other steps are `click: [x,y]`, `key`, `type`, `expect_text`, `wait_layer`,
`wait_closed` and `shot`. Names and capture paths are validated before starting
any compositor.

`Session.key("Ctrl+a")`, `Session.type("query")` and `Session.click(x,y)` are
also callable from Python. Click coordinates are logical monitor coordinates;
the driver checks the resulting cursor position (see *Mouse input*). Typing uses
a 30 ms key delay:
a zero-delay wtype burst lost characters while GTK processed search updates.
No Enter key is sent by the query scene, so it cannot launch an application.

## Accessibility and offline tests

Each instance starts its own `at-spi-bus-launcher` and `at-spi2-registryd` on
its private bus. GTK uses `GTK_A11Y=atspi`. The runner traverses accessible
children before reading the AT-SPI cache, since GTK populates that cache lazily.
`expect_text` checks the actual exported Text interface, not pixels or injected
application state. An unavailable registry is reported with the exact error;
it never silently makes a text assertion pass.

```sh
python3 -m unittest discover -s scripts -p test_ui_headless.py
nix-instantiate --parse nix/devshell.nix >/dev/null
```

The tests are offline and never start a compositor, contact D-Bus, grab input or
modify the user's environment. Native compositor proof is a separate explicit
runner invocation.

## Private launcher capture

The patched Hyprland (`nix/patches/hyprland-clean-capture.patch`) omits the
`shade-launcher` and `shade-recording-boundary` layers from every capture,
because the launcher owns clipboard history. grim therefore never shows the
launcher, in headless or real sessions. Scenes with `"private_capture": true`
replace the painting checks with `excluded_from_capture`: the layer's region
must equal the pre-open baseline. Mapping, geometry and the AT-SPI query text
are still asserted, so a launcher that fails to open or accept input fails.

The input driver keeps a virtual keyboard (`wtype`) and a virtual pointer
(`wlpointer.py`) alive for the session, so the otherwise device-free Wayland
seat has keyboard and pointer capability for GTK. Its device dump is in
`devices.txt`. AT-SPI
snapshots expose a `truncated` flag if traversal reaches 2,000 nodes; an exact
text assertion still needs the requested text in the exported tree.

## Mouse input

Clicks reach shell windows. `wlrctl pointer` creates a virtual pointer per
command and destroys it on exit, so the seat never kept pointer capability long
enough for GTK to bind `wl_pointer`. `wlpointer.py` is a stdlib-only Wayland
client (raw socket protocol, no ydotool/pywayland) that binds
`zwlr_virtual_pointer_manager_v1`, holds one pointer for the whole session and
drives it with absolute motion. `Session.click(x, y, button="left")`,
`Session.move(x, y)` and `Session.scroll(x, y, vertical, horizontal)` take logical
monitor coordinates; the cursor is read back with `hyprctl cursorpos` before a
press, and a miss raises instead of clicking elsewhere. Proven in the real shell:
a Quick Settings "Telas" tile opens its subpage, and a Settings sidebar row
switches the page.

## Driver library and CLI (`drive.py`)

Replace throwaway drivers with one reusable module. Run inside `nix develop
--impure` (the CLI re-enters it by itself):

```python
from drive import Shell
with Shell(env={"GTK_DEBUG": "geometry"}, debug=False) as shell:   # SHADE_PROFILE=1 always
    shell.action("toggle-settings")
    shell.sleep(3)
    print(shell.stalls())                 # stalls (ms) since the previous log call
    shell.click(168, 555)                 # logical pixels
    shell.wait_log(r"some marker", timeout=10)
    print(shell.metrics())                # perf_baseline.parse_log of the new slice
    shell.capture("after-click")          # <out>/after-click.png, physical pixels
```

`Shell(out, size, scale, env, debug, ready=True)` boots the real `scripts/dev.sh`
shell, waits for the boot-complete marker (`notification-center mounted in`, the
one `perf_baseline.py` waits for) and discards boot output, so the first
`stalls()` covers only what you do. `debug=True` adds perf_baseline's
`GTK_DEBUG/GDK_DEBUG/GSK_DEBUG` set; an `env` value of `None` removes a
variable. The process environment is restored on exit.

- `action(name, parameter=None)`: panel toggles (`toggle-settings`,
  `toggle-quicksettings`, `toggle-applauncher`, `toggle-notifications`,
  `close-all`) and profiling `debug-*` actions (e.g. `debug-style-dump` with an
  output directory string). Recording, screenshot and lockscreen are refused.
- `key("Ctrl+a")`, `type(text)`, `click(x, y)`, `move`, `scroll`, `sleep(s)`.
- `capture(name)`, `layers()`, `wait_layer(ns)`.
- `log_window()`: log text since the previous `log_window/stalls/metrics` call
  (whole lines only). `log_text()` is the whole log.
- `wait_log(regex, timeout)`: waits on the not-yet-consumed log and does not
  consume it, so a following `stalls()` still contains the marker. Prefer it to
  fixed sleeps.
- `stalls()` / `metrics()`: `[loop] stall Nms` values and
  `perf_baseline.parse_log` metrics (the parser is imported, not copied).

Scenario CLI, for simple runs:

```sh
nix develop --impure -c python3 scripts/ui-headless/drive.py --script steps.json --out /tmp/run1
```

```json
{"size": [1920, 1080], "scale": 1, "env": {"GTK_DEBUG": "css"},
 "steps": [{"action": "toggle-settings"}, {"sleep": 3}, {"log": "open"},
           {"click": [168, 555]}, {"sleep": 1.5},
           {"log": "after_click"}, {"capture": "notifications"}]}
```

Verbs (exactly one per step): `action` (+`parameter`), `key`, `type`, `click`
(+`button`), `move`, `scroll` (+`vertical`, `horizontal`), `sleep`, `wait_log`
(+`timeout`), `wait_layer`, `wait_closed`, `capture`, `log` (label: records the
stalls and key `parse_log` metrics of the slice since the previous `log`), and
`ready`. Scripts are validated before any compositor starts. Flags `--size`,
`--scale`, `--env NAME=VALUE`, `--debug`, `--no-ready` override the script. The
result is printed and written to `<out>/drive-report.json`.

## Where run time goes

Measured at 1920x1080: `nix develop` ~11 s (once per process; run several
scenarios in one `Shell` or script), Hyprland + sockets 0.4 s, `scripts/dev.sh`
~6.3 s before GJS starts (gnim schemas, auth-worker bundle, dev bundle), shell
mount ~0.7 s, input/accessibility setup under 0.1 s. Session start therefore
waits on the `bar mounted in` log marker instead of polling `hyprctl layers`
while that build runs (the poll only competes for CPU); the marker is optional
and falls back to layer polling at half the ready timeout. A previous ~45 s
driver run was mostly this build plus fixed sleeps; replace sleeps with
`wait_log` markers.

Headless runs share a Mesa shader cache at `~/.cache/shade-ui-headless-mesa`
by default. For a cold-cache experiment, set `SHADE_HEADLESS_MESA_CACHE` to
a fresh directory. Use the same cache policy for both sides of a comparison.
The performance baseline saves each run's `shell.log` under `run-N/`.
