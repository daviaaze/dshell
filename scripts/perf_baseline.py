#!/usr/bin/env python3
"""Performance baseline for the real shell in a disposable headless Hyprland session.

    nix develop --impure -c python3 scripts/perf_baseline.py            # compare with scripts/perf-baseline.json
    nix develop --impure -c python3 scripts/perf_baseline.py --update   # record a new baseline

The shell runs with SHADE_PROFILE=1 (main-loop stalls, idle CPU/RSS: packages/core/src/loopMonitor.ts)
and GTK/GDK/GSK debug output on, so every run also counts toolkit warnings and render fallbacks.
The baseline is machine-specific: record it on the machine you compare on. Exit status 1 on regression.

`parse_log` and `compare` are pure and unit tested offline (scripts/test_perf_baseline.py).
"""
import argparse
import collections
import json
import os
import re
import statistics
import sys
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
BASELINE = HERE / "perf-baseline.json"

# Debug output that explains slowness without changing behaviour. Unknown values only warn.
DEBUG_ENV = {
    "SHADE_PROFILE": "1",
    "GTK_DEBUG": "geometry:size-request:css:icontheme:iconfallback:accessibility",
    "GDK_DEBUG": "frames",
    "GSK_DEBUG": "fallback",
}

# Known harmless headless noise: never counted as toolkit warnings.
NOISE = (
    "portal",
    "set_a11y_properties",
    "pipewire",
    "json_object_get_int_member",
    "json_node_get_string",
    "astal_hyprland_hyprland_get_client",
    "The connection is closed",
    "StatusNotifierWatcher",
    "tray.vala",
    "proxy.vala",
)

STALL = re.compile(r"\[loop\] \S+ - stall (\d+)ms")
CPU = re.compile(r"\[loop\] \S+ - cpu ([\d.]+)% rss (\d+) MiB worst-stall (\d+)ms")
MOUNT_TOTAL = re.compile(r"widgets-mount = ([\d.]+)ms")
MOUNTED = re.compile(r" - (\S+) mounted in ([\d.]+)ms")
TOOLKIT_WARNING = re.compile(r"(Gtk|Gdk|Gsk|GLib-GObject|Adwaita|Adw)-(WARNING|CRITICAL)")
GSK_FALLBACK = re.compile(r"(?i)\bfall(?:ing)? ?back\b")
# GTK_DEBUG=css: one line per use of a deprecated CSS feature (@define-color, named colors).
CSS_DEPRECATION = re.compile(r"Theme parser warning:.*deprecated")
# Our own CSS is loaded from a string, so its parser warnings are located at `<data>:`; the rest is libadwaita's gtk.css.
CSS_OWN = re.compile(r"Theme parser warning:\s*<data>:")
ICON_CACHE_LOOK = re.compile(r"look for icon cache in \S*/Adwaita\s*$")
ICON_CACHE_FOUND = re.compile(r"found icon cache for ")
ICON_LOOKUP = re.compile(r"looking up icon (\S+)")
LAYOUT_WARNING = re.compile(r"Negative content width|Trying to snapshot|gtk_widget_\w+.*(?:WARNING|CRITICAL|assertion|allocat)|(?:WARNING|CRITICAL).*gtk_widget_\w+")
# GDK_DEBUG=frames: one frame-timing line per frame.
GDK_FRAME = re.compile(r"Gdk-Message:.*\blayout_start=")


def normalize(line):
    """Collapse timestamps, numbers and store hashes so repeated noise groups together."""
    line = re.sub(r"/nix/store/[a-z0-9]{32}-", "/nix/store/", line)
    line = re.sub(r"-?\d+(?::\d+)*(?:\.\d+)?", "N", line)
    return line.strip()


def noise_summary(text, top=5):
    """Most frequent normalized warning/layout/icon-lookup lines in a log slice. Pure."""
    counts = collections.Counter()
    for line in text.splitlines():
        if LAYOUT_WARNING.search(line) or (
            TOOLKIT_WARNING.search(line) and not CSS_DEPRECATION.search(line) and not any(n in line for n in NOISE)
        ):
            counts[normalize(line)] += 1
    return counts.most_common(top)


def parse_log(text, seconds=None):
    """Metrics from one log slice. Pure. `seconds` (slice duration) enables frames_per_s."""
    lines = text.splitlines()
    stalls = [int(m.group(1)) for line in lines if (m := STALL.search(line))]
    cpus = [(float(m.group(1)), int(m.group(2))) for line in lines if (m := CPU.search(line))]
    mount_total = next((float(m.group(1)) for line in lines if (m := MOUNT_TOTAL.search(line))), None)
    widgets = {m.group(1): float(m.group(2)) for line in lines if (m := MOUNTED.search(line))}
    css_deprecations = sum(1 for line in lines if CSS_DEPRECATION.search(line))
    warnings = [
        line
        for line in lines
        if TOOLKIT_WARNING.search(line)
        and not CSS_DEPRECATION.search(line)
        and not any(noise in line for noise in NOISE)
    ]
    css_own = sum(1 for line in lines if CSS_OWN.search(line))
    icon_loads, in_burst = 0, False
    lookups = collections.Counter()
    for line in lines:
        if ICON_CACHE_FOUND.search(line):
            continue
        looking = bool(ICON_CACHE_LOOK.search(line))
        if looking and not in_burst:
            icon_loads += 1
        in_burst = looking
        if m := ICON_LOOKUP.search(line):
            lookups[m.group(1)] += 1
    layout = sum(1 for line in lines if LAYOUT_WARNING.search(line))
    frames = sum(1 for line in lines if GDK_FRAME.search(line))
    fallbacks = [line for line in lines if "gsk" in line.lower() and GSK_FALLBACK.search(line)]
    return {
        "stall_count": len(stalls),
        "stall_worst_ms": max(stalls, default=0),
        "stall_total_ms": sum(stalls),
        "cpu_percent": statistics.median([c for c, _ in cpus]) if cpus else None,
        "rss_mib": cpus[-1][1] if cpus else None,
        "mount_critical_ms": mount_total,
        "widget_mount_ms": widgets,
        "toolkit_warnings": len(warnings),
        "css_deprecations": css_deprecations,
        "css_own_deprecations": css_own,
        "icon_theme_loads": icon_loads,
        "icon_lookups": sum(lookups.values()),
        "icon_repeated_top": [(n, c) for n, c in lookups.most_common(5) if c > 1],
        "layout_warnings": layout,
        "frames": frames,
        "frames_per_s": round(frames / seconds, 2) if seconds else None,
        "render_fallbacks": len(fallbacks),
    }


# (metric path, absolute slack, relative slack): a metric regresses when it exceeds
# baseline + max(absolute, baseline * relative). Absolute slack absorbs scheduler noise on small values.
TOLERANCE = {
    "boot.mount_critical_ms": (60, 0.5),
    "boot.stall_count": (3, 0.5),
    "boot.stall_worst_ms": (60, 0.5),
    "boot.stall_total_ms": (150, 0.5),
    "idle.cpu_percent": (1.5, 1.0),
    "idle.rss_mib": (40, 0.25),
    "idle.stall_count": (1, 0.5),
    "settings_open.stall_total_ms": (80, 0.5),
    "settings_open.stall_worst_ms": (60, 0.5),
    "quicksettings_open.stall_total_ms": (80, 0.5),
    "quicksettings_open.stall_worst_ms": (60, 0.5),
    "all.toolkit_warnings": (2, 0.5),
    "idle.frames_per_s": (1.5, 0),
    "all.icon_theme_loads": (1, 0),
    "all.layout_warnings": (2, 0.5),
    "all.css_own_deprecations": (3, 1.0),
    "all.render_fallbacks": (5, 0.5),
}


def flatten(metrics):
    flat = {}
    for scenario, values in metrics.items():
        for key, value in values.items():
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                flat[f"{scenario}.{key}"] = value
    return flat


def compare(current, baseline, tolerance=TOLERANCE):
    """Regressions of `current` against `baseline` (both nested scenario dicts). Pure."""
    now, before = flatten(current), flatten(baseline)
    problems = []
    for name, (absolute, relative) in tolerance.items():
        if name not in now or name not in before:
            continue
        limit = before[name] + max(absolute, before[name] * relative)
        if now[name] > limit:
            problems.append(f"{name}: {now[name]:g} > {limit:g} (baseline {before[name]:g})")
    return problems

def observe(read, seconds, action=None, *, wait=time.sleep):
    """Include synchronous work performed before an action returns."""
    start = len(read())
    if action is not None:
        action()
    wait(seconds)
    return read()[start:]


def measure(args, out):
    sys.path.insert(0, str(HERE / "ui-headless"))
    from core import parse_sizes
    from session import DOMAIN, OBJECT, Session

    os.environ.update(DEBUG_ENV)
    if args.debug:
        os.environ["GTK_DEBUG"] += ":layout"
    out.mkdir(parents=True, exist_ok=True)
    root = Path(tempfile.mkdtemp(prefix="shu-", dir="/tmp"))
    session = Session(root / "0", out, parse_sizes("1920x1080")[0], 1.0, threading.Event(), 165, 90, False)
    log = out / "shell.log"

    def activate(action):
        session.command("gdbus", "call", "--session", "--dest", DOMAIN, "--object-path", OBJECT,
                        "--method", "org.gtk.Actions.Activate", action, "[]", "{}")

    def read():
        return log.read_text(errors="replace") if log.exists() else ""

    noise = {}

    def window(seconds, action=None):
        return observe(read, seconds, action)

    try:
        session.start(REPO)
        # Boot: everything up to the last deferred widget being mounted.
        deadline = time.monotonic() + 60
        while "notification-center mounted in" not in read() and time.monotonic() < deadline:
            time.sleep(0.5)
        boot_text = read()
        boot = parse_log(boot_text)
        noise["boot"] = noise_summary(boot_text)
        time.sleep(2)
        idle = parse_log(window(args.idle_seconds), args.idle_seconds)
        settings_text = window(4, lambda: activate("toggle-settings"))
        noise["settings_open"] = noise_summary(settings_text)
        settings = parse_log(settings_text)
        activate("toggle-settings")
        activate("toggle-settings")  # present-existing path
        window(1)
        activate("close-all")
        window(1)
        qs_text = window(3, lambda: activate("toggle-quicksettings"))
        noise["quicksettings_open"] = noise_summary(qs_text)
        quicksettings = parse_log(qs_text)
        activate("toggle-quicksettings")
        window(1)
        everything_text = read()
        everything = parse_log(everything_text)
        noise["all"] = noise_summary(everything_text)
        info = {"css_deprecations": everything["css_deprecations"], "icon_lookups": everything["icon_lookups"],
                "icon_repeated_top": everything["icon_repeated_top"]}
    finally:
        session.cleanup()
    return {
        "boot": {k: boot[k] for k in ("mount_critical_ms", "stall_count", "stall_worst_ms", "stall_total_ms")},
        "idle": {k: idle[k] for k in ("cpu_percent", "rss_mib", "stall_count", "frames_per_s")},
        "settings_open": {k: settings[k] for k in ("stall_count", "stall_worst_ms", "stall_total_ms")},
        "quicksettings_open": {k: quicksettings[k] for k in ("stall_count", "stall_worst_ms", "stall_total_ms")},
        "all": {
            k: everything[k]
            for k in ("toolkit_warnings", "css_own_deprecations", "render_fallbacks", "icon_theme_loads", "layout_warnings")
        },
    }, noise, info


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--update", action="store_true", help="write the measured values as the new baseline")
    parser.add_argument("--out", help="keep shell.log and screenshots here (default: temp dir)")
    parser.add_argument("--debug", action="store_true", help="extra GTK debug flags and a per-scenario noise summary")
    parser.add_argument("--idle-seconds", type=int, default=20)
    parser.add_argument("--runs", type=int, default=2, help="repeat and keep the median of each metric")
    args = parser.parse_args(argv)

    if args.runs < 1 or args.idle_seconds < 5:
        parser.error("--runs must be positive and --idle-seconds must be at least 5")
    out = Path(args.out or tempfile.mkdtemp(prefix="perf-baseline-"))
    print(f"logs: {out.resolve()}", file=sys.stderr)
    results = [measure(args, out / f"run-{n + 1}") for n in range(args.runs)]
    runs = [r[0] for r in results]
    metrics = {
        scenario: {
            key: statistics.median([run[scenario][key] for run in runs if run[scenario][key] is not None])
            for key in runs[0][scenario]
        }
        for scenario in runs[0]
    }
    print(json.dumps(metrics, indent=2))
    # Informational only (not gated): libadwaita's own deprecations dominate css_deprecations.
    print("info (last run):", json.dumps(results[-1][2]))
    if args.debug:
        for scenario, top in results[-1][1].items():
            print(f"noise[{scenario}]:")
            for line, count in top:
                print(f"  {count:5d}  {line[:160]}")
    if args.update or not BASELINE.exists():
        BASELINE.write_text(json.dumps(metrics, indent=2) + "\n")
        print(f"baseline written to {BASELINE}")
        return 0
    problems = compare(metrics, json.loads(BASELINE.read_text()))
    for problem in problems:
        print(f"REGRESSION {problem}", file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
