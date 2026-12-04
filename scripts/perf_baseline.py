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


def parse_log(text):
    """Metrics from one log slice. Pure."""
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
    "all.css_deprecations": (50, 0.1),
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


def measure(args):
    sys.path.insert(0, str(HERE / "ui-headless"))
    from core import parse_sizes
    from session import DOMAIN, OBJECT, Session

    os.environ.update(DEBUG_ENV)
    out = Path(args.out or tempfile.mkdtemp(prefix="perf-baseline-"))
    out.mkdir(parents=True, exist_ok=True)
    root = Path(tempfile.mkdtemp(prefix="shu-", dir="/tmp"))
    session = Session(root / "0", out, parse_sizes("1920x1080")[0], 1.0, threading.Event(), 165, 90, False)
    log = out / "shell.log"

    def activate(action):
        session.command("gdbus", "call", "--session", "--dest", DOMAIN, "--object-path", OBJECT,
                        "--method", "org.gtk.Actions.Activate", action, "[]", "{}")

    def read():
        return log.read_text(errors="replace") if log.exists() else ""

    def window(seconds):
        start = len(read())
        time.sleep(seconds)
        return read()[start:]

    try:
        session.start(REPO)
        # Boot: everything up to the last deferred widget being mounted.
        deadline = time.monotonic() + 60
        while "notification-center mounted in" not in read() and time.monotonic() < deadline:
            time.sleep(0.5)
        boot = parse_log(read())
        time.sleep(2)
        idle = parse_log(window(args.idle_seconds))
        activate("toggle-settings")
        settings = parse_log(window(4))
        activate("toggle-settings")
        activate("toggle-settings")  # present-existing path
        window(1)
        activate("close-all")
        window(1)
        activate("toggle-quicksettings")
        quicksettings = parse_log(window(3))
        activate("toggle-quicksettings")
        window(1)
        everything = parse_log(read())
    finally:
        session.cleanup()
    return {
        "boot": {k: boot[k] for k in ("mount_critical_ms", "stall_count", "stall_worst_ms", "stall_total_ms")},
        "idle": {k: idle[k] for k in ("cpu_percent", "rss_mib", "stall_count")},
        "settings_open": {k: settings[k] for k in ("stall_count", "stall_worst_ms", "stall_total_ms")},
        "quicksettings_open": {k: quicksettings[k] for k in ("stall_count", "stall_worst_ms", "stall_total_ms")},
        "all": {
            k: everything[k] for k in ("toolkit_warnings", "css_deprecations", "render_fallbacks")
        },
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--update", action="store_true", help="write the measured values as the new baseline")
    parser.add_argument("--out", help="keep shell.log and screenshots here (default: temp dir)")
    parser.add_argument("--idle-seconds", type=int, default=20)
    parser.add_argument("--runs", type=int, default=2, help="repeat and keep the median of each metric")
    args = parser.parse_args(argv)

    runs = [measure(args) for _ in range(args.runs)]
    metrics = {
        scenario: {
            key: statistics.median([run[scenario][key] for run in runs if run[scenario][key] is not None])
            for key in runs[0][scenario]
        }
        for scenario in runs[0]
    }
    print(json.dumps(metrics, indent=2))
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
