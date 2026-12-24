#!/usr/bin/env python3
"""Reusable driver for the real shell in one disposable headless Hyprland session.

Library:

    from drive import Shell
    with Shell(env={"GTK_DEBUG": "geometry"}) as shell:      # boots, waits for the shell to be mounted
        shell.log_window()                                   # discard boot output
        shell.action("toggle-settings")
        shell.wait_log(r"settings.*mounted")
        print(shell.stalls())                                # main-loop stalls (ms) since the last log call
        shell.click(150, 200)                                # held virtual pointer, logical pixels
        shell.capture("settings")

CLI: `python3 drive.py --script steps.json --out DIR` (see README.md for the step vocabulary).
"""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import threading
import time

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
sys.path.insert(0, str(HERE.parent))  # scripts/perf_baseline.py: reuse its log parser, do not fork it

from core import DRIVE_ACTIONS, SAFE_NAME, parse_scales, parse_sizes  # noqa: E402
from perf_baseline import DEBUG_ENV, STALL, parse_log  # noqa: E402
from session import Session, atspi_launcher  # noqa: E402

BOOT_DONE = r"notification-center mounted in"  # last deferred widget: the same marker perf_baseline waits for
REPORT_KEYS = ("stall_count", "stall_worst_ms", "stall_total_ms", "toolkit_warnings", "layout_warnings",
               "render_fallbacks", "frames", "frames_per_s", "cpu_percent", "rss_mib")


class LogCursor:
    """Incremental reader of a growing log. Only whole lines are returned, so a regex or a
    parser never sees a line split across two reads."""

    def __init__(self, path):
        self.path, self.offset = Path(path), 0

    def raw(self):
        """Bytes after the cursor up to and including the last newline."""
        try:
            with self.path.open("rb") as handle:
                handle.seek(self.offset)
                data = handle.read()
        except FileNotFoundError:
            return b""
        return data[:data.rfind(b"\n") + 1]

    def peek(self):
        """Complete lines after the cursor; the cursor does not move."""
        return self.raw().decode(errors="replace")

    def consume(self):
        data = self.raw()
        self.offset += len(data)
        return data.decode(errors="replace")

    def whole(self):
        try:
            return self.path.read_text(errors="replace")
        except FileNotFoundError:
            return ""


def stall_list(text):
    """Main-loop stalls (ms) in a log slice, in order."""
    return [int(value) for value in STALL.findall(text)]


def merged_env(env=None, debug=False):
    """SHADE_PROFILE is always on (stalls need it); `debug` adds perf_baseline's GTK/GDK/GSK debug set.
    A None value removes a variable."""
    result = {"SHADE_PROFILE": "1"}
    if debug:
        result.update(DEBUG_ENV)
    result.update(env or {})
    return result


class Shell:
    def __init__(self, out=None, size=(1920, 1080), scale=1.0, env=None, debug=False,
                 timeout=165, ready_timeout=90, ready=True, repo=REPO, start_script="scripts/dev.sh", base_config=""):
        self.size, self.scale, self.repo = size, scale, Path(repo)
        self.start_script, self.base_config = start_script, base_config
        self.env = merged_env(env, debug)
        self.timeout, self.ready_timeout, self.wait_ready_on_enter = timeout, ready_timeout, ready
        self.out = Path(out) if out else Path(tempfile.mkdtemp(prefix="drive-"))
        self.cancel = threading.Event()
        self.session = self.root = self.log = None
        self.saved_env = {}
        self.window_started = None
        self.window_seconds = None

    def __enter__(self):
        for key, value in self.env.items():
            self.saved_env[key] = os.environ.get(key)
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = str(value)
        try:
            # Short path: Hyprland's IPC socket path must fit in sockaddr_un (see README).
            self.root = Path(tempfile.mkdtemp(prefix="shu-", dir="/tmp"))
            self.out.mkdir(parents=True, exist_ok=True)
            self.session = Session(self.root / "0", self.out, self.size, self.scale, self.cancel,
                                   self.timeout, self.ready_timeout, False, self.start_script, self.base_config)
            self.log = LogCursor(self.out / "shell.log")
            self.session.start(self.repo)
            self.window_started = time.monotonic()
            if self.wait_ready_on_enter:
                self.wait_log(BOOT_DONE, timeout=self.ready_timeout)
                self.log_window()
        except BaseException:
            self.__exit__(None, None, None)
            raise
        return self

    def __exit__(self, *_exc):
        self.cancel.set()
        if self.session is not None:
            survivors = self.session.cleanup()
            if self.root is not None and not survivors:
                shutil.rmtree(self.root, ignore_errors=True)
        for key, value in self.saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self.saved_env = {}
        self.session = None
        return False

    # input -------------------------------------------------------------
    def action(self, name, parameter=None):
        """Activate a shell GAction (panel toggles, `debug-*`); `parameter` is one optional string."""
        return self.session.action(name, parameter, allowed=DRIVE_ACTIONS)

    def key(self, name):
        return self.session.key(name)

    def type(self, text):
        return self.session.type(text)

    def click(self, x, y, button="left"):
        return self.session.click(x, y, button)

    def move(self, x, y):
        return self.session.move(x, y)

    def scroll(self, x, y, vertical=0.0, horizontal=0.0):
        return self.session.scroll(x, y, vertical, horizontal)

    def sleep(self, seconds):
        self.cancel.wait(seconds)
        self.session.check_deadline()

    # observation -------------------------------------------------------
    def capture(self, name):
        if not SAFE_NAME.fullmatch(name):
            raise ValueError(f"capture name must be a simple file name: {name!r}")
        return self.session.grab(name)

    def layers(self):
        return self.session.layers()

    def wait_layer(self, namespace, present=True):
        return self.session.wait_layer(namespace, present)

    def log_window(self):
        """Log text written since the previous call (whole lines). Moves the window forward."""
        now = time.monotonic()
        self.window_seconds = now - self.window_started
        self.window_started = now
        return self.log.consume()

    def log_text(self):
        return self.log.whole()

    def wait_log(self, pattern, timeout=30):
        """Wait until the not-yet-consumed log matches `pattern`; returns the match. The window is
        NOT consumed, so a following `log_window()` / `stalls()` still contains the marker."""
        regex = re.compile(pattern, re.MULTILINE)
        return self.session.wait(lambda: regex.search(self.log.peek()), f"log /{pattern}/", timeout=timeout)

    def stalls(self, text=None):
        """Main-loop stalls (ms) in `text`, or in the log written since the last window call."""
        return stall_list(self.log_window() if text is None else text)

    def metrics(self, text=None, seconds=None):
        """perf_baseline.parse_log over `text`, or over the log since the last window call."""
        if text is None:
            text = self.log_window()
            seconds = seconds or self.window_seconds
        return parse_log(text, seconds)


# scripts -----------------------------------------------------------------
VERBS = ("action", "key", "type", "click", "move", "scroll", "sleep", "wait_log", "wait_layer", "wait_closed",
         "capture", "log", "ready")


def step_verb(step):
    verbs = [verb for verb in VERBS if verb in step]
    if len(verbs) != 1:
        raise ValueError(f"step needs exactly one of {', '.join(VERBS)}: {step!r}")
    return verbs[0]


def point(value, name):
    if (not isinstance(value, list) or len(value) != 2
            or any(isinstance(item, bool) or not isinstance(item, (int, float)) for item in value)):
        raise ValueError(f"{name} expects [x, y]: {value!r}")
    return value


def validate_steps(steps):
    """Reject a bad scenario before any compositor starts. Pure."""
    if not isinstance(steps, list) or not steps:
        raise ValueError("steps must be a non-empty list")
    for step in steps:
        if not isinstance(step, dict):
            raise ValueError(f"step must be an object: {step!r}")
        verb, value = step_verb(step), step.get(step_verb(step))
        if verb == "action":
            if not isinstance(value, str) or value not in DRIVE_ACTIONS:
                raise ValueError(f"refusing action: {value!r}")
            if "parameter" in step and not isinstance(step["parameter"], str):
                raise ValueError("action parameter must be a string")
        elif verb in ("key", "type", "wait_layer", "wait_closed"):
            if not isinstance(value, str) or not value:
                raise ValueError(f"{verb} expects a non-empty string")
        elif verb in ("click", "move", "scroll"):
            point(value, verb)
        elif verb == "sleep":
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 <= value <= 120:
                raise ValueError("sleep expects 0..120 seconds")
        elif verb == "wait_log":
            if not isinstance(value, str):
                raise ValueError("wait_log expects a regex string")
            re.compile(value)
        elif verb in ("capture", "log"):
            if not isinstance(value, str) or not SAFE_NAME.fullmatch(value):
                raise ValueError(f"{verb} expects a simple name: {value!r}")
        elif verb == "ready" and value is not True:
            raise ValueError("ready must be true")
        if "timeout" in step and (isinstance(step["timeout"], bool) or not isinstance(step["timeout"], (int, float))
                                  or step["timeout"] <= 0):
            raise ValueError("timeout must be positive seconds")
    return steps


def load_script(source):
    """Parse a scenario (path or dict): {steps, size?, scale?, env?, debug?}. Pure apart from reading `source`."""
    data = json.loads(Path(source).read_text()) if not isinstance(source, dict) else source
    if not isinstance(data, dict):
        raise ValueError("script must be an object with a `steps` list")
    unknown = set(data) - {"steps", "size", "scale", "env", "debug"}
    if unknown:
        raise ValueError(f"unknown script keys: {sorted(unknown)}")
    validate_steps(data.get("steps"))
    env = data.get("env", {})
    if not isinstance(env, dict) or any(value is not None and not isinstance(value, (str, int, float)) for value in env.values()):
        raise ValueError("env must map names to strings")
    return data


def run_steps(shell, steps):
    """Execute validated steps against `shell` (a Shell or a test double); returns one result per step."""
    results = []
    for index, step in enumerate(steps):
        verb = step_verb(step)
        value = step[verb]
        entry = {"step": index, "op": verb}
        timeout = step.get("timeout", 30)
        if verb == "action":
            shell.action(value, step.get("parameter"))
        elif verb == "key":
            shell.key(value)
        elif verb == "type":
            shell.type(value)
        elif verb == "click":
            shell.click(*value, step.get("button", "left"))
        elif verb == "move":
            shell.move(*value)
        elif verb == "scroll":
            shell.scroll(*value, vertical=step.get("vertical", 0.0), horizontal=step.get("horizontal", 0.0))
        elif verb == "sleep":
            shell.sleep(value)
        elif verb == "wait_log":
            entry["match"] = shell.wait_log(value, timeout).group(0)
        elif verb == "wait_layer":
            shell.wait_layer(value)
        elif verb == "wait_closed":
            shell.wait_layer(value, present=False)
        elif verb == "capture":
            entry["path"] = str(shell.capture(value))
        elif verb == "ready":
            shell.wait_log(BOOT_DONE, timeout=step.get("timeout", 60))
        elif verb == "log":
            text = shell.log_window()
            metrics = parse_log(text, shell.window_seconds)
            entry.update(label=value, seconds=round(shell.window_seconds, 2), stalls=stall_list(text),
                         metrics={key: metrics[key] for key in REPORT_KEYS})
        results.append(entry)
    return results


def parse_env_items(items):
    env = {}
    for item in items or ():
        name, separator, value = item.partition("=")
        if not separator or not name:
            raise ValueError(f"--env expects NAME=VALUE: {item!r}")
        env[name] = value
    return env


def parser():
    command = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    command.add_argument("--script", type=Path, required=True, help="scenario JSON: {steps: [...], size?, scale?, env?, debug?}")
    command.add_argument("--out", type=Path, help="output directory (default: a fresh /tmp/drive-*)")
    command.add_argument("--size", help="WxH, default script or 1920x1080")
    command.add_argument("--scale", help="monitor scale, default script or 1")
    command.add_argument("--env", action="append", metavar="NAME=VALUE", help="extra shell environment (repeatable)")
    command.add_argument("--debug", action="store_true", help="add perf_baseline's GTK/GDK/GSK debug environment")
    command.add_argument("--no-ready", action="store_true", help="do not wait for the boot-complete log marker")
    command.add_argument("--timeout", type=int, default=165, help="session safety deadline, seconds")
    return command


def main(argv=None):
    args = parser().parse_args(argv)
    try:
        script = load_script(args.script)
        size = parse_sizes(args.size)[0] if args.size else tuple(script["size"]) if "size" in script else (1920, 1080)
        scale = parse_scales(args.scale)[0] if args.scale else script.get("scale", 1.0)
        env = {**script.get("env", {}), **parse_env_items(args.env)}
    except (ValueError, OSError) as error:
        parser().error(str(error))
    if not all(shutil.which(name) for name in ("Hyprland", "hyprctl", "grim", "gdbus", "wtype", "unshare", "dbus-run-session")) \
            or not atspi_launcher():
        if not os.environ.get("IN_NIX_SHELL"):
            os.execvp("nix", ["nix", "develop", "--impure", "-c", "python3", str(HERE / "drive.py"),
                              *(sys.argv[1:] if argv is None else argv)])
        parser().error("missing devshell tools")
    out = (args.out or Path(tempfile.mkdtemp(prefix="drive-"))).resolve()
    results, status = [], "fail"
    try:
        with Shell(out, size, scale, env, args.debug or bool(script.get("debug")), args.timeout,
                   ready=not args.no_ready) as shell:
            results = run_steps(shell, script["steps"])
            status = "pass"
    except (RuntimeError, TimeoutError, ValueError, InterruptedError, OSError) as error:
        results.append({"error": str(error)})
    report = {"status": status, "output": str(out), "steps": results}
    (out / "drive-report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if status == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())
