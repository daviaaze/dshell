#!/usr/bin/env python3
"""Use the packaged shell the way a person does, in disposable Hyprland sessions.

    python3 scripts/ui-headless/flows.py               # every flow
    python3 scripts/ui-headless/flows.py desk edges    # only these
    python3 scripts/ui-headless/flows.py --list

Every flow presses the shortcuts of the NixOS module, plugs screens in and out, and compares what the
shell shows with what Hyprland reports. The exit status is 0 only when every check of every flow passed.
"""
import argparse
import array
from concurrent.futures import ThreadPoolExecutor
import json
import math
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace

from drive import REPO, Shell
from session import atspi_launcher, parse_variant

HERE = Path(__file__).resolve().parent
SESSION_LIMIT = 165  # seconds; Session's own watchdog ends it there
TOOLS = ("Hyprland", "hyprctl", "grim", "gdbus", "wtype", "unshare", "dbus-run-session", "gjs", "ffmpeg", "kitty", "pw-cat")

BAR, WALLPAPER, SWITCHER, LAUNCHER = "shade-bar", "shade-wallpaper", "shade-switcher", "shade-launcher"
QUICK_SETTINGS, RECORDING = "shade-quicksettings", "shade-recording"
# AT-SPI: coordinates relative to the window, the role of an application, and the states of a pressed button.
WINDOW_COORDINATES, APPLICATION, CHECKED, PRESSED = 1, 75, 1 << 4, 1 << 20
SPEAKERS, MICROPHONE = 1000, 440  # Hz: what `recording` plays, and what the microphone in flows/start.sh hears

FLOWS = {}


def flow(size=(1920, 1200), settings=None, layouts=None):
    def register(run):
        FLOWS[run.__name__] = SimpleNamespace(run=run, size=size, settings=settings or {}, layouts=layouts)
        return run
    return register


class Flow:
    """One session: the packaged shell, the keys pressed in it, and what Hyprland says happened."""

    def __init__(self, shell, program, out, settings):
        self.shell, self.session, self.program, self.out, self.settings = shell, shell.session, program, out, settings
        self.sleep = shell.sleep
        self.checks, self.windows = [], []

    # checks --------------------------------------------------------------
    def check(self, what, ok, detail=""):
        self.checks.append({"what": what, "ok": bool(ok), "detail": str(detail)[:400]})
        print("ok  " if ok else "FAIL", what, "" if ok else f"[{detail}]", flush=True)

    def until(self, read, wanted=True, seconds=5, steady=0):
        """Poll `read` until it gives `wanted`, a value or a test of one, and still does `steady` seconds later.

        Returns the last value and whether it was the wanted one."""
        passes = wanted if callable(wanted) else lambda value: value == wanted
        end = time.monotonic() + seconds
        while True:
            value = read()
            if passes(value) and steady:
                self.sleep(steady)
                value = read()
            if passes(value) or time.monotonic() >= end:
                return value, bool(passes(value))
            self.sleep(.05)

    def expect(self, what, read, wanted=True, seconds=5, steady=0):
        value, ok = self.until(read, wanted, seconds, steady)
        self.check(what, ok, value)
        return value

    # what Hyprland says ---------------------------------------------------
    def hypr(self, *query):
        return json.loads(self.session.command("hyprctl", *query, "-j"))

    def dispatch(self, lua):
        self.session.command("hyprctl", "dispatch", lua)

    def focused(self):
        return self.hypr("activewindow").get("title")

    def place(self):
        """Title and workspace of the focused window."""
        window = self.hypr("activewindow")
        return window.get("title"), (window.get("workspace") or {}).get("name")

    def screen(self):
        """The output showing the focused window."""
        shown = self.hypr("activewindow").get("monitor")
        return next((monitor["name"] for monitor in self.hypr("monitors") if monitor["id"] == shown), None)

    def workspace(self):
        return self.hypr("activeworkspace")["name"]

    def locked(self):
        return self.hypr("locked")["locked"]

    def namespaces(self, screen):
        levels = self.hypr("layers").get(screen, {}).get("levels", {})
        return [layer["namespace"] for level in levels.values() for layer in level]

    def shows(self, namespace):
        return any(namespace in self.namespaces(screen) for screen in self.hypr("layers"))

    # keys and windows -----------------------------------------------------
    def tap(self, key, *modifiers):
        """Press a key together with Super and any other modifiers."""
        held = ("logo", *modifiers)
        self.session.command("wtype", *(part for name in held for part in ("-M", name)), "-k", key,
                             *(part for name in reversed(held) for part in ("-m", name)))

    def hold(self, *steps):
        """Keep Super down over several steps: a key, `S-key` with Shift, or a pause in milliseconds."""
        keys = []
        for step in steps:
            if isinstance(step, int):
                keys += ["-s", str(step)]
            elif step.startswith("S-"):
                keys += ["-M", "shift", "-k", step[2:], "-m", "shift"]
            else:
                keys += ["-k", step]
        return subprocess.Popen(["wtype", "-M", "logo", "-P", "Super_L", *keys, "-p", "Super_L", "-m", "logo"],
                                env=self.session.env)

    def open(self, *titles):
        for title in titles:
            self.windows.append(subprocess.Popen(["kitty", "--config", "NONE", "--title", title, "cat"],
                                                 env=self.session.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
            focused, ok = self.until(self.focused, title, 10)
            if not ok:
                raise RuntimeError(f"window {title!r} did not open and take the focus; {focused!r} has it")

    def close_windows(self):
        for window in self.windows:
            window.terminate()
        for window in self.windows:
            window.wait()
        self.windows.clear()

    # screens --------------------------------------------------------------
    def plug(self, *screens):
        for screen in screens:
            self.session.command("hyprctl", "output", "create", "headless", screen)

    def unplug(self, *screens):
        for screen in screens:
            self.session.command("hyprctl", "output", "remove", screen)

    def arrange(self, screen, mode, x, y, scale=1, transform=0):
        self.session.command("hyprctl", "eval", f'hl.monitor({{ output = "{screen}", mode = "{mode}", '
                             f'position = "{x}x{y}", scale = {scale}, transform = {transform} }})')
        wanted = {"x": x, "y": y, "scale": scale, "transform": transform}
        there = lambda: next({key: monitor[key] for key in wanted} for monitor in self.hypr("monitors") if monitor["name"] == screen)
        now, ok = self.until(there, wanted)
        if not ok:
            raise RuntimeError(f"{screen} should be {wanted} but is {now}")

    def visit(self, screen, workspace, *titles):
        self.dispatch(f'hl.dsp.focus({{ monitor = "{screen}" }})')
        self.tap(str(workspace))
        self.until(self.workspace, str(workspace))
        self.open(*titles)

    # what the shell shows ---------------------------------------------------
    def nodes(self):
        """Every accessible object of the shell. The tree changes while it is read, so a miss is retried."""
        for attempt in range(8):
            try:
                snapshot = self.session.accessibility_snapshot()
                return [{**node, "bus": app["bus"]} for app in snapshot["applications"] for node in app["nodes"]]
            except (RuntimeError, subprocess.TimeoutExpired):
                if attempt == 7:
                    raise
                self.sleep(.3)

    def texts(self):
        return {text for node in self.nodes() for text in (node["name"], node.get("text")) if text}

    def ask(self, node, method, *arguments):
        return self.session.bus_call(self.session.a11y_address, node["bus"], node["path"], f"org.a11y.atspi.{method}", *arguments)

    def width(self, node):
        try:
            answer = self.ask(node, "Component.GetExtents", f"uint32 {WINDOW_COORDINATES}")
        except (RuntimeError, subprocess.TimeoutExpired):
            return 0  # gone since the snapshot
        return parse_variant(answer)[0][2]

    def bars(self):
        """What each bar shows, by the width of the bar: {workspace: is it the one on screen}."""
        nodes, bars = self.nodes(), {}
        by_path = {node["path"]: node for node in nodes}
        for node in nodes:
            name = re.fullmatch(r"Área de trabalho (\d+)|(\w+) \(área de trabalho especial\)", node["name"] or "")
            if not name or self.width(node) < 4:
                continue
            window = node
            while window["parent"] in by_path and by_path[window["parent"]]["role"] != APPLICATION:
                window = by_path[window["parent"]]
            states = parse_variant(self.ask(node, "Accessible.GetState"))[0][0]
            bars.setdefault(self.width(window), {})[name[1] or name[2].lower()] = bool(states & (CHECKED | PRESSED))
        return bars

    def bar_errors(self):
        """Where the bars disagree with Hyprland, and screens without exactly one bar and one wallpaper."""
        screens, workspaces, bars, errors = self.hypr("monitors"), self.hypr("workspaces"), self.bars(), []
        for screen in screens:
            name, wanted = screen["name"], {}
            for workspace in workspaces:
                if workspace["monitor"] != name:
                    continue
                if "id" in workspace:
                    wanted[str(workspace["id"])] = workspace["id"] == screen["activeWorkspace"].get("id")
                elif workspace["windows"]:  # Hyprland gives no number to a special workspace
                    wanted[workspace["name"].removeprefix("special:")] = workspace["name"] == screen["specialWorkspace"]["name"]
            # Accessible windows do not say which screen they are on; the screens of a flow differ in width.
            width = (screen["height"] if screen["transform"] % 2 else screen["width"]) / screen["scale"]
            mine = next((shown for shown in bars if abs(shown - width) < 60), None)
            shown = bars.pop(mine, None)
            if shown != wanted:
                errors.append(f"{name}: Hyprland has {wanted}, the bar shows {shown}")
            layers = self.namespaces(name)
            errors += [f"{name}: {layers.count(layer)} of {layer}" for layer in (BAR, WALLPAPER) if layers.count(layer) != 1]
        return errors + [f"a bar of no screen, {width} wide: {shown}" for width, shown in bars.items()]

    def configure(self, schema, values):
        """Change settings while the shell runs, as another program would."""
        self.settings = {**self.settings, schema: {**self.settings.get(schema, {}), **values}}
        path = Path(self.session.env["XDG_CONFIG_HOME"], "glib-2.0/settings/keyfile")
        path.write_text(keyfile(self.settings))


def keyfile(settings):
    literal = lambda value: f"'{value}'" if isinstance(value, str) else json.dumps(value)
    return "".join(f"[com/caioasmuniz/shade_shell/{schema}]\n" + "".join(f"{key}={literal(value)}\n" for key, value in values.items())
                   for schema, values in settings.items())


def layout_screen(name, mode="1920x1080@60", position="0x0", transform=0, disabled=False):
    return {"name": name, "resolution": mode, "position": position, "scale": 1, "transform": transform,
            "vrr": None, "mirror": None, "disabled": disabled}


def shell_process():
    """The shell of this flow. The flow has a process namespace of its own, so there is no other to find."""
    for entry in Path("/proc").glob("[0-9]*"):
        try:
            command = (entry / "cmdline").read_bytes().split(b"\0")
        except OSError:
            continue
        if any(part.endswith(b".shade-shell-wrapped") for part in command):
            return int(entry.name)
    return None


# flows ---------------------------------------------------------------------
@flow()
def shortcuts(f):
    """Everyday shortcuts: panels, window list, launcher, workspaces, scratchpad, log out and lock."""
    f.shell.move(1300, 500)  # over a window from now on: panels and launcher have to cope with that
    f.open("A", "B", "C")
    # Panels come first: after the window list was used, one that closed itself on losing focus stayed open.
    for key, panel, name in (("a", QUICK_SETTINGS, "quick settings"), ("n", "shade-notification-center", "notifications"),
                             ("v", "shade-clipboard", "the clipboard"), ("m", QUICK_SETTINGS, "display modes")):
        f.tap(key)
        f.expect(f"Super+{key.upper()} opens {name}, which stays", lambda: f.shows(panel), steady=.5)
        f.shell.action("close-all")
        f.expect(f"and {name} can be closed", lambda: f.shows(panel), False)

    held = f.hold("Tab", 900, "Tab", 900)
    f.expect("holding Super after Tab shows the window list", lambda: f.shows(SWITCHER))
    f.sleep(1.1)
    f.check("the list stays open while Tab walks it", f.shows(SWITCHER))
    held.wait()
    f.expect("releasing Super opens the window two steps back", f.focused, "A")
    f.hold("S-Tab", 500).wait()
    f.expect("Super+Shift+Tab starts at the end of the list", f.focused, "B")
    held = f.hold("Tab", 700, "Escape", 1500)
    f.expect("the list opens again", lambda: f.shows(SWITCHER))
    f.expect("Esc closes it with Super still down", lambda: (f.shows(SWITCHER), held.poll()), (False, None))
    held.wait()
    f.sleep(.5)
    f.check("without locking or changing window", (f.locked(), f.focused()) == (False, "B"), (f.locked(), f.focused()))

    f.tap("space")
    f.expect("Super+Space opens the launcher", lambda: f.shows(LAUNCHER))
    f.sleep(.4)
    f.shell.type("zen")
    f.expect("it takes the text although the pointer is over a window", f.texts, lambda texts: "zen" in texts)
    f.shell.key("Escape")
    f.expect("Esc closes the launcher", lambda: f.shows(LAUNCHER), False)

    for number in ("2", "1"):
        f.tap(number)
        f.expect(f"Super+{number} goes to workspace {number}", f.workspace, number)
    window = f.focused()
    for keys, what, wanted in ((("3", "shift"), "Super+Shift+3 takes the window to workspace 3", "3"),
                               (("Left", "alt", "shift"), "Super+Alt+Shift+Left takes it to the previous one", "2"),
                               (("Right", "alt", "shift"), "Super+Alt+Shift+Right takes it to the next one", "3"),
                               (("Up", "alt", "shift"), "Super+Alt+Shift+Up takes it to the last one used", "2")):
        f.tap(*keys)
        f.expect(what, f.place, (window, wanted))
    f.tap("Down", "alt", "shift")
    f.expect("Super+Alt+Shift+Down takes it to an empty one", f.place, lambda now: now[0] == window and now[1] not in ("1", "2"))

    f.tap("apostrophe", "shift")
    f.expect("Super+Shift+' puts the window in the scratchpad", lambda: [space["name"] for space in f.hypr("workspaces")],
             lambda names: "special:scratchpad" in names)
    scratchpad = lambda: f.hypr("monitors")[0]["specialWorkspace"]["name"]
    for _ in range(2):
        before = scratchpad()
        f.tap("apostrophe")
        f.expect("Super+' shows or hides the scratchpad", scratchpad, lambda now: now != before)

    f.tap("1")
    f.tap("q", "shift")
    question = lambda: [client["title"] for client in f.hypr("clients") if client["class"] == "shade-shell"]
    f.expect("Super+Shift+Q asks before ending the session", question, bool)
    f.sleep(.5)
    f.shell.key("Escape")
    f.expect("Esc keeps the session", question, [])
    f.check("with every window still there", len(f.hypr("clients")) == 3, f.hypr("clients"))
    f.tap("l")
    f.expect("Super+L locks", f.locked)


@flow()
def switcher(f):
    """Quick taps of Super+Tab over several sets of windows, then Esc while the shell does not answer."""
    for turn in range(1, 5):
        f.open("A", "B", "C")
        for wanted in ("B", "C"):
            f.hold(40, "Tab", 40).wait()
            f.expect(f"set {turn}: a quick tap goes to the window used before", f.focused, wanted, 3, steady=.3)
        f.close_windows()
    f.open("A", "B", "C")
    process = shell_process()
    for freeze in (0, .05, .3, 1, 3.6, .3):
        before = f.focused()
        held = f.hold("Tab", 600, "Escape", 120)
        opened = f.until(lambda: f.shows(SWITCHER), seconds=2)[1]
        os.kill(process, signal.SIGSTOP)
        held.wait()
        f.sleep(freeze)
        os.kill(process, signal.SIGCONT)
        f.sleep(1.5)
        after = f.locked(), f.shows(SWITCHER), f.focused()
        f.check(f"Esc cancels when the shell stops until {freeze} s after the keys", opened and after == (False, False, before),
                f"opened {opened}; locked, list open, window: {after}, was {before}")
        if f.locked():
            break


@flow(size=(3440, 1440))
def edges(f):
    """Super+Shift+arrows take a window past the edge of a screen, where Hyprland alone leaves it behind too."""
    wide, other = "TEST-1", "TEST-2"
    f.plug(other)

    def push(key, times=1):
        seen = [f.screen()]
        for _ in range(times):
            f.tap(key, "shift")
            f.sleep(.3)
            seen.append(f.screen())
        return seen

    def cross(key, target):
        for _ in range(5):
            if f.screen() == target:
                break
            push(key)
        return f.screen() == target

    f.arrange(other, "1920x1080", 3440, 0, scale=2)
    f.open("window 1")
    for what, key, wanted in (("a full-height window reaches a shorter screen", "Right", [wide, other]),
                              ("and comes back", "Left", [other, wide]),
                              ("it stays where no screen follows", "Left", [wide, wide])):
        seen = push(key)
        f.check(what, seen == wanted, seen)
    f.dispatch('hl.dsp.window.float({ action = "on" })')
    f.sleep(.4)
    seen = push("Right", 2)
    f.check("a floating window stops at the edge, then crosses", seen == [wide, wide, other], seen)
    f.dispatch('hl.dsp.window.float({ action = "off" })')
    f.sleep(.4)
    cross("Left", wide)
    f.tap("2")
    f.until(f.workspace, "2")
    push("Right")
    f.check("nothing happens without a focused window", (f.workspace(), f.focused()) == ("2", None), (f.workspace(), f.focused()))
    f.tap("1")

    f.arrange(other, "1920x1080", -1080, -240, transform=3)
    for count in range(1, 5):
        if count > 1:
            f.open(f"window {count}")
        for window in [client for client in f.hypr("clients") if client["workspace"]["name"] == "1"]:
            address, title = window["address"], window["title"]
            f.dispatch(f'hl.dsp.focus({{ window = "address:{address}" }})')
            f.until(f.focused, title)
            there, back = cross("Left", other), cross("Right", wide)
            f.check(f"beside a vertical screen, {title} of {count} goes there and back", there and back and f.focused() == title,
                    f"went {there}, came back {back}, focus on {f.focused()}")
    f.expect("the configuration has no errors", lambda: f.session.command("hyprctl", "configerrors").strip() in ("", "no errors"))


@flow(layouts={"current": "desk", "layouts": {"desk": {"workspaces": {}, "monitors": [
    layout_screen("DP-2", position="-1080x-240", transform=3), layout_screen("DP-3", "3440x1440@60")]}}})
def desk(f):
    """A vertical and an ultrawide screen come and go: every bar follows Hyprland, also with a scratchpad."""
    right = lambda what: f.expect(what, f.bar_errors, [], 20, steady=2)
    f.plug("DP-2", "DP-3")
    f.unplug("TEST-1")
    f.sleep(2.5)
    f.visit("DP-2", 1, "window 1")
    f.visit("DP-3", 2, "window 2")
    f.visit("DP-3", 3, "window 3")
    right("both screens")
    for screen in ("DP-2", "DP-3"):
        f.unplug(screen)
        right(f"without {screen}")
        f.plug(screen)
        right(f"{screen} is back")
    f.unplug("DP-2", "DP-3")
    f.sleep(2.5)
    f.plug("DP-2", "DP-3")
    right("both left and came back")
    f.unplug("DP-3", "DP-2")
    f.sleep(1)
    f.plug("DP-3")
    f.sleep(.3)
    f.plug("DP-2")
    right("both came back in another order")
    f.visit("DP-3", 2, "window 4")
    f.tap("apostrophe", "shift")
    right("a window went to the scratchpad")
    f.tap("apostrophe")
    right("the scratchpad was shown or hidden")
    f.unplug("DP-2", "DP-3")
    f.sleep(1)
    f.plug("DP-2", "DP-3")
    right("both left and came back with a scratchpad")


@flow(layouts={"current": "docked", "layouts": {
    "docked": {"auto": True, "workspaces": {"1": "DP-1", "2": "HDMI-A-1"}, "monitors": [
        layout_screen("DP-1", position="0x-240", transform=3), layout_screen("HDMI-A-1", "3440x1440@60", "1080x0"),
        layout_screen("TEST-1", disabled=True)]},
    "undocked": {"auto": True, "workspaces": {}, "monitors": [layout_screen("TEST-1", "1920x1200@60", "auto")]}}})
def laptop(f):
    """Two screens replace the internal panel of a laptop and leave again, with the saved layout of each case."""
    right = lambda what, *screens: f.expect(
        what, lambda: (sorted(screen["name"] for screen in f.hypr("monitors")), f.bar_errors()), (sorted(screens), []), 25, steady=3)
    for number in (1, 2, 3):
        f.visit("TEST-1", number, f"window {number}")
    right("the laptop alone", "TEST-1")
    for turn in (1, 2):
        f.plug("DP-1", "HDMI-A-1")
        right(f"docked, time {turn}", "DP-1", "HDMI-A-1")
        f.unplug("DP-1", "HDMI-A-1")
        right(f"undocked, time {turn}", "TEST-1")
    f.plug("HDMI-A-1")
    f.sleep(1.2)
    f.plug("DP-1")
    right("docked, one screen at a time", "DP-1", "HDMI-A-1")
    f.unplug("HDMI-A-1")
    f.sleep(1.2)
    f.unplug("DP-1")
    right("undocked, one screen at a time", "TEST-1")


@flow()
def storm(f):
    """Both screens leave and come back for a minute: the same shell is alive after it, and its bars are right."""
    process = shell_process()
    alive = lambda: shell_process() == process
    f.plug("DP-2", "DP-3")
    f.unplug("TEST-1")
    f.arrange("DP-2", "1920x1080", -1080, -240, transform=3)
    end, turns = time.monotonic() + 60, 0
    while time.monotonic() < end and alive():
        f.unplug("DP-2", "DP-3")
        f.sleep(.3)
        f.plug("DP-2", "DP-3")
        f.sleep(.55)
        turns += 1
    f.check("the shell survives", alive(), f"gone after {turns} times")
    if alive():
        f.expect("and its bars end up right", f.bar_errors, [], 60, steady=1)


@flow(settings={"general": {"auto-lock-enabled": False}})
def suspend(f):
    """Suspending with automatic locking off: locked before the machine sleeps, and still locked after."""
    log = lambda: (f.out / "login1.log").read_text()
    f.expect("the shell asks logind to wait for the lock", log, lambda text: 'inhibit "Lock' in text)
    f.check("the session starts unlocked", not f.locked())
    (f.out / "sleep").write_text("true")
    end, released, locked = time.monotonic() + 6, False, False
    while time.monotonic() < end and not released:
        released = 'released "Lock' in log()  # read first: a lock seen after it may have come too late
        locked = f.locked()
    f.check("the machine may sleep", released, log())
    f.check("only once the session is locked", locked, log())
    (f.out / "sleep").write_text("false")
    f.expect("after waking, the shell is ready for the next time", log, lambda text: text.count('inhibit "Lock') == 2)
    f.check("and the session is still locked", f.locked())


def loudness(recording):
    """How strongly each tone sounds in a recording, out of 32767, or None without sound."""
    decoded = subprocess.run(["ffmpeg", "-v", "error", "-i", str(recording), "-vn", "-ac", "1", "-ar", "48000", "-f", "s16le", "-"],
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout
    second = array.array("h", decoded)[48000:96000]
    if not second:
        return None

    def level(frequency):
        turn = 2 * math.pi * frequency / 48000
        return round(2 * math.hypot(sum(value * math.cos(turn * index) for index, value in enumerate(second)),
                                    sum(value * math.sin(turn * index) for index, value in enumerate(second))) / len(second))
    return {"speakers": level(SPEAKERS), "microphone": level(MICROPHONE)}


@flow()
def recording(f):
    """Record the screen with each audio choice and listen to the files, then kill the recorder halfway."""
    tone = f.out / "tone.raw"
    turn = 2 * math.pi * SPEAKERS / 48000
    tone.write_bytes(array.array("h", (int(9000 * math.sin(turn * index)) for index in range(48000) for _ in range(2))).tobytes() * 150)
    player = subprocess.Popen(["pw-cat", "--playback", "--raw", "--format", "s16", "--rate", "48000", "--channels", "2",
                               "--target", "flow-speakers", str(tone)], env=f.session.env)
    toggle = lambda: f.session.action("record", allowed=("record",))
    recorder = lambda tool, *options: not subprocess.run([tool, *options, "-x", "wl-screenrec|wf-recorder"], stdout=subprocess.DEVNULL).returncode
    files = lambda: {path for path in (f.session.root / "home").rglob("*") if path.suffix in (".mp4", ".webm", ".mkv")}
    for choice, values, heard in (("no audio", {"record-audio": False}, None),
                                  ("system audio", {"record-audio": True, "record-audio-source": "system"}, "speakers"),
                                  ("microphone", {"record-audio": True, "record-audio-source": "microphone"}, "microphone")):
        f.configure("screen-capture", values)
        f.sleep(.5)
        before = files()
        toggle()
        f.expect(f"{choice}: the recording starts", lambda: (recorder("pgrep"), f.shows(RECORDING)), (True, True))
        f.sleep(4)
        toggle()
        f.expect(f"{choice}: the end is announced with its file", f.texts, lambda texts: "Gravação concluída" in texts and any(
            str(path) in text for path in files() - before for text in texts), 10)
        new = files() - before
        f.check(f"{choice}: one file is saved", len(new) == 1, new)
        levels = loudness(new.pop()) if new else "no file"
        right = levels is None if heard is None else isinstance(levels, dict) and all(
            (level > 300) == (name == heard) for name, level in levels.items())
        f.check(f"{choice}: the file has {heard or 'no sound'}{' and nothing else' if heard else ''}", right, levels)
    toggle()
    f.expect("one more recording starts", lambda: recorder("pgrep"))
    f.sleep(2)
    recorder("pkill", "-KILL")
    f.expect("a recorder that dies is announced as interrupted", f.texts, lambda texts: any("Gravação interrompida" in text for text in texts))
    player.terminate()


@flow()
def commands(f):
    """The shade-shell command line, which scripts and older sessions still call."""
    def run(*arguments):
        done = subprocess.run([f.program, *arguments], env=f.session.env, capture_output=True, text=True, timeout=20)
        return (done.stdout + done.stderr).strip()
    run("display-mode-chooser")
    f.expect("display-mode-chooser opens its panel", lambda: f.shows(QUICK_SETTINGS))
    f.expect("a command explains itself", lambda: run("clipboard", "--help"), lambda text: "clipboard" in text.lower())
    f.expect("an unknown command is refused with a message", lambda: run("no-such-command"), bool)
    f.check("the shell is still running", shell_process())


# running them ----------------------------------------------------------------
def work(name, package, seed, base_config, out):
    """Run one flow, alone in a process namespace, and leave its checks in checks.json."""
    chosen, checks = FLOWS[name], []
    settings = {"bar": {"position": 2}, **chosen.settings}  # 2: the top edge
    (out / "keyfile").write_text(keyfile(settings))
    if chosen.layouts:
        (out / "compositor.json").write_text(json.dumps({"version": 1, "layouts": chosen.layouts}))
    program = package / "bin/shade-shell"
    with Shell(out, chosen.size, env={"FLOW_OUT": str(out), "FLOW_SHELL": str(program), "FLOW_SEED": str(seed)},
               timeout=SESSION_LIMIT, ready_timeout=70, start_script=HERE / "flows/start.sh",
               base_config=base_config.read_text()) as shell:
        running = Flow(shell, program, out, settings)
        try:
            chosen.run(running)
        finally:
            (out / "checks.json").write_text(json.dumps(running.checks, ensure_ascii=False, indent=1))
            running.close_windows()


def failures(status, checks):
    """Why a flow failed, one line each; empty when it passed. `status` is None when it ran out of time."""
    reasons = [f"{check['what']}  [{check['detail']}]" for check in checks if not check["ok"]]
    if status != 0:
        reasons.append("ran out of time" if status is None else f"stopped before its end, status {status}")
    elif not checks:
        reasons.append("checked nothing")
    return reasons


def run_flow(name, package, seed, base_config, root):
    out, started = root / name, time.monotonic()
    out.mkdir()
    # Its own process namespace: the flow cannot see, stop or kill anything of the desktop it runs on.
    command = ["unshare", "--user", "--map-current-user", "--pid", "--fork", "--mount-proc", "--kill-child",
               sys.executable, "-B", str(HERE / "flows.py"), name, "--worker", str(package), str(seed), str(base_config), str(out)]
    with (out / "flow.log").open("w") as log:
        try:
            status = subprocess.run(command, stdout=log, stderr=subprocess.STDOUT, timeout=SESSION_LIMIT + 30).returncode
        except subprocess.TimeoutExpired:
            status = None
    results = out / "checks.json"
    checks = json.loads(results.read_text()) if results.exists() else []
    reasons = failures(status, checks)
    print(f"{'FAIL' if reasons else 'ok  '} {name}: {len(checks)} checks in {time.monotonic() - started:.0f} s", flush=True)
    for reason in reasons:
        print(f"       {reason}", flush=True)
    return not reasons


def nix_build(*arguments):
    done = subprocess.run(["nix", "build", "--no-link", "--print-out-paths", *arguments], cwd=REPO, text=True, capture_output=True)
    if done.returncode:
        raise SystemExit(done.stderr)
    return Path(done.stdout.split()[-1])


def build_seed():
    """The compositor configuration of the NixOS module with nothing changed, as data for the shell."""
    return nix_build("--impure", "--expr", f'''
      let
        flake = builtins.getFlake "git+file://{REPO}";
        machine = flake.inputs.nixpkgs.lib.nixosSystem {{
          system = "x86_64-linux";
          modules = [ flake.nixosModules.default {{
            programs.shade = {{ enable = true; desktop = {{ enable = true; hyprland.enable = true; }}; }};
            system.stateVersion = "27.05";
          }} ];
        }};
      in machine.config.environment.etc."xdg/shade/compositor-seed.json".source''')


def render(package, seed, root):
    """The Lua the session launcher would write from that seed, ready for a session that types with wtype."""
    home = root / "render"
    (home / "run").mkdir(mode=0o700, parents=True)
    environment = {"HOME": str(home), "XDG_RUNTIME_DIR": str(home / "run"), "SHADE_COMPOSITOR_SEED": str(seed),
                   "PATH": "/run/current-system/sw/bin"}
    try:
        done = subprocess.run([str(package / "bin/shade-shell"), "compositor", "render"], env=environment, text=True,
                              capture_output=True, check=True)
    except FileNotFoundError:
        raise SystemExit(f"{package} is not a shade-shell package") from None
    except subprocess.CalledProcessError as error:
        raise SystemExit(f"{package.name} does not understand the shortcuts of this checkout:\n{error.stderr[-600:]}") from None
    config = root / "shortcuts.lua"
    # wtype brings a keymap of its own, where the codes of a real keyboard mean other keys.
    config.write_text(Path(done.stdout.split()[-1]).read_text() + "\nhl.config({input = {resolve_binds_by_sym = true}})\n")
    return config


def parser():
    command = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    command.add_argument("flows", nargs="*", metavar="flow", help="flows to run (default: all)")
    command.add_argument("--list", action="store_true", help="say what each flow does")
    command.add_argument("--package", type=Path, help="a built shade-shell package (default: build this checkout)")
    command.add_argument("--jobs", type=int, default=2, help="flows at a time (default: 2); more makes slow answers look like failures")
    command.add_argument("--out", type=Path, help="new directory for logs and captures (default: under /tmp)")
    command.add_argument("--worker", nargs=4, type=Path, help=argparse.SUPPRESS)
    return command


def main(argv=None):
    args = parser().parse_args(argv)
    unknown = [name for name in args.flows if name not in FLOWS]
    if unknown:
        parser().error(f"no such flow: {', '.join(unknown)}; there are {', '.join(FLOWS)}")
    if args.list:
        for name, chosen in FLOWS.items():
            print(f"{name:10} {chosen.run.__doc__}")
        return 0
    if args.worker:
        if os.getpid() != 1:
            parser().error("--worker is for flows.py itself: it needs a process namespace of its own")
        work(args.flows[0], *args.worker)
        return 0
    missing = [tool for tool in TOOLS if not shutil.which(tool)] + ([] if atspi_launcher() else ["at-spi-bus-launcher"])
    if missing:
        if os.environ.get("IN_NIX_SHELL"):
            parser().error(f"missing {', '.join(missing)}")
        os.execvp("nix", ["nix", "develop", "--impure", "-c", "python3", str(HERE / "flows.py"), *(sys.argv[1:] if argv is None else argv)])
    if args.out:
        args.out.mkdir(parents=True)
    root = (args.out or Path(tempfile.mkdtemp(prefix="shade-flows-", dir="/tmp"))).resolve()
    package, seed = args.package.resolve() if args.package else nix_build(), build_seed()
    base_config = render(package, seed, root)
    print(f"{package.name}, logs in {root}", flush=True)
    with ThreadPoolExecutor(args.jobs) as pool:
        passed = list(pool.map(lambda name: run_flow(name, package, seed, base_config, root), args.flows or FLOWS))
    print(f"{sum(passed)} of {len(passed)} flows passed")
    return 0 if all(passed) else 1


if __name__ == "__main__":
    raise SystemExit(main())
