#!/usr/bin/env python3
"""Open each bar popover in a disposable headless session and prove it has content and the
shell still answers. Guards the lazy popover mount (an empty or wedged popover fails).

Default layout only: vertical bar on the left of a 1280x800 output.
    nix develop --impure -c python3 scripts/ui-headless/check_bar_popovers.py [--out DIR]
"""
import argparse
import re
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from drive import Shell  # noqa: E402

# (name, point on the bar button, accessible name only present once the content is mounted)
POPOVERS = [
    ("system-usage", (33, 190), r"^Personalizar$"),
    ("clock", (33, 535), r"^Relógio mundial$"),
]
MOUNT_FAILURE = re.compile(r"content failed to build|is not a subclass of GObject_Object")


def has_node(session, pattern):
    return any(
        re.search(pattern, node["name"])
        for app in session.accessibility_snapshot()["applications"]
        for node in app["nodes"]
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default=None)
    out = Path(parser.parse_args().out or tempfile.mkdtemp(prefix="bar-popovers-"))
    failures = []
    with Shell(out, size=(1280, 800)) as shell:
        session = shell.session
        for name, (x, y), content in POPOVERS:
            shell.click(x, y)
            try:
                session.wait(lambda: has_node(session, content), f"{name} content", timeout=6)
            except TimeoutError:
                failures.append(f"{name}: popover opened without its content")
            shell.capture(f"{name}-open")
            shell.key("Escape")
            started = time.monotonic()
            try:
                shell.action("toggle-applauncher")
                shell.wait_layer("shade-launcher")
                shell.action("toggle-applauncher")
                shell.wait_layer("shade-launcher", present=False)
                print(f"{name}: shell answered in {time.monotonic() - started:.1f}s", flush=True)
            except Exception as error:  # noqa: BLE001 - any failure here means a wedged shell
                failures.append(f"{name}: shell stopped answering ({type(error).__name__})")
                break
        if MOUNT_FAILURE.search(shell.log_text()):
            failures.append("popover mount error logged; see shell.log")
    for failure in failures:
        print(f"FAIL {failure}", file=sys.stderr)
    print(f"evidence: {out}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
