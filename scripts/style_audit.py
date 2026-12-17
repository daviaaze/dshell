#!/usr/bin/env python3
"""Style audit: drives the real shell in a disposable headless Hyprland session, asks it to dump
widget geometry/CSS metrics and GSK render nodes per window (the `debug-style-dump` GAction,
registered when SHADE_PROFILE is set), and applies layout/style rules to the dumps.

Rules (severity):
  shadow    blurred outset-shadow (blur > 2) in a layer-shell surface (error); blurred shadow whose
            extent leaves the window and is clipped (error). Flat 1px edges (blur <= 2) are expected.
  spacing   padding/margin off the 4px grid and not a STYLEGUIDE exception value (warning).
  overflow  allocation beyond the window (error: clipped) or a non-scrolling parent's border box (warning);
            visible+mapped zero-size widgets (warning). Scrolled/clamped/revealed subtrees are skipped.
  label     label natural size larger than its allocation: truncation risk (warning).
  siblings  sibling `.card`s with the same css classes but different padding (warning).

Waivers live in scripts/style-audit-allow.json. Output: a table plus a JSON report.
Exit status 1 when there are errors (or any finding with --strict).

  python3 scripts/style_audit.py --out /tmp/style-audit
  python3 scripts/style_audit.py --from-dir /tmp/dumps   # audit existing dumps, no session
"""
import argparse
import fnmatch
import json
import os
import re
import sys
import tempfile
import threading
import time
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
ALLOWLIST = HERE / "style-audit-allow.json"
STYLEGUIDE = REPO / "docs" / "STYLEGUIDE.md"

GRID = 4
# Values accepted besides multiples of GRID: hairlines and the STYLEGUIDE exceptions (6px toolbar, 18px).
BASE_EXCEPTIONS = frozenset({1, 2, 6, 18})
BLUR_FLAT_MAX = 2  # a blur radius up to this still reads as a flat edge
TOLERANCE = 1  # px of allocation slop (fractional scaling rounding)
SHADOW_KINDS = ("outset-shadow", "inset-shadow", "shadow")
# Native controls own their padding through the theme; only their margins are audited.
NATIVE_PADDING_CSS_NAMES = frozenset({
    "button", "entry", "text", "switch", "scale", "check", "radio", "spinbutton", "tab", "tabbox",
    "row", "listview", "dropdown", "popover", "menuitem", "modelbutton", "headerbar", "searchbar",
    "scrollbar", "slider", "trough", "highlight", "progressbar", "levelbar", "treeview", "calendar",
})
# Parents whose children legitimately exceed their allocation.
OVERFLOW_PARENT_TYPES = frozenset({
    "GtkViewport", "GtkScrolledWindow", "GtkOverlay", "GtkFixed", "GtkPopover", "GtkScrollbar",
})
# Ancestors under which geometry beyond the visible area is expected (scrolling, clamping, collapsed reveal).
SCROLLING_TYPES = frozenset({"GtkScrolledWindow", "GtkViewport", "AdwClamp", "AdwClampScrollable", "GtkRevealer"})


# ---------------------------------------------------------------- render nodes

# `name {` (optionally `child: name {`), `}`, or `key: value;` (values may hold quoted strings).
_TOKEN = re.compile(
    r'(?P<open>(?:[\w-]+\s*:\s*)?(?P<name>[\w-]+)\s*\{)'
    r'|(?P<close>\})'
    r'|(?P<prop>(?P<key>[\w-]+)\s*:\s*(?P<value>(?:"(?:[^"\\]|\\.)*"|[^;{}"])*);)'
)
_NUM = re.compile(r"-?\d+(?:\.\d+)?(?:e-?\d+)?")
_TRANSLATE = re.compile(r"translate\(\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*(?:,\s*-?[\d.]+\s*)?\)")


def _numbers(text):
    return [float(n) for n in _NUM.findall(text)]


def parse_render_nodes(text):
    """Shadow nodes of a serialized GSK render tree, in window coordinates. Pure.

    Handles both the multi-line GTK format and one-line nodes; the blur key is `blur` (GTK 4.22) or
    `blur-radius`. Ancestor `translate(...)` transforms are accumulated into the outline; any other
    transform marks the shadow `approx`. Returns dicts: kind, blur, spread, dx, dy, x, y, w, h
    (outline in window space, shadow offset not applied), approx.
    """
    if not text or not any(kind in text for kind in SHADOW_KINDS):
        return []  # texture-only trees (wallpaper) run to megabytes: skip the tokenizer
    shadows, stack = [], []
    for m in _TOKEN.finditer(text):
        if m.group("open"):
            stack.append({"name": m.group("name"), "props": {}})
        elif m.group("close"):
            if not stack:
                continue
            frame = stack.pop()
            if frame["name"] not in SHADOW_KINDS:
                continue
            ox = oy = 0.0
            approx = False
            clips = []
            for ancestor in stack:
                transform = ancestor["props"].get("transform")
                if ancestor["name"] == "transform" and transform is not None:
                    t = _TRANSLATE.search(transform)
                    if t:
                        ox += float(t.group(1))
                        oy += float(t.group(2))
                    else:
                        approx = True
                if ancestor["name"] in ("clip", "rounded-clip"):
                    clip = _numbers(ancestor["props"].get("clip", "").split("/")[0])
                    if len(clip) >= 4:
                        x, y, w, h = clip[:4]
                        clips.append((x + ox, y + oy, x + ox + w, y + oy + h))
            shadow = _shadow_from(frame, ox, oy, approx)
            if shadow:
                shadow["clips"] = clips
                shadows.append(shadow)
        elif stack:
            stack[-1]["props"][m.group("key")] = m.group("value").strip()
    return shadows


def _shadow_from(frame, ox, oy, approx):
    props = frame["props"]
    if frame["name"] == "shadow":
        # generic shadow node: `shadows: <color> dx dy blur[, ...]`; take the largest blur.
        blur, dx, dy = 0.0, 0.0, 0.0
        for entry in props.get("shadows", "").split(","):
            nums = _numbers(re.sub(r"rgba?\([^)]*\)", "", entry))
            if len(nums) >= 3 and nums[2] >= blur:
                dx, dy, blur = nums[0], nums[1], nums[2]
        return {"kind": "shadow", "blur": blur, "spread": 0.0, "dx": dx, "dy": dy,
                "x": ox, "y": oy, "w": 0.0, "h": 0.0, "approx": True, "bounds": False}
    outline = _numbers(props.get("outline", "").split("/")[0])
    if len(outline) < 4:
        return None
    blur = _numbers(props.get("blur", props.get("blur-radius", "0")) or "0")
    spread = _numbers(props.get("spread", "0") or "0")
    dx = _numbers(props.get("dx", "0") or "0")
    dy = _numbers(props.get("dy", "0") or "0")
    return {
        "kind": frame["name"],
        "blur": blur[0] if blur else 0.0,
        "spread": spread[0] if spread else 0.0,
        "dx": dx[0] if dx else 0.0,
        "dy": dy[0] if dy else 0.0,
        "x": outline[0] + ox, "y": outline[1] + oy, "w": outline[2], "h": outline[3],
        "approx": approx, "bounds": True,
    }


# ---------------------------------------------------------------------- rules


def finding(rule, severity, window, path, message):
    return {"rule": rule, "severity": severity, "window": window, "path": path, "message": message}


def window_name(meta, fallback=""):
    return meta.get("namespace") or meta.get("title") or fallback or "window"


def check_shadows(meta, shadows, name=None, *, widgets=()):
    """Layer-shell cards stay flat; native controls may cast shadows inside a surface."""
    name = name or window_name(meta)
    out = []
    width, height = meta.get("width", 0), meta.get("height", 0)
    by_path = {w["path"]: w for w in widgets}
    cards = [
        w for w in widgets
        if _shown(w) and (
            {"card", "boxed-list"}.intersection(w.get("css_classes", ()))
            or w.get("css_name") == "row"
            and "boxed-list-separate" in by_path.get(parent_path(w["path"]), {}).get("css_classes", ())
        )
    ] if meta.get("layer_shell") else []
    for i, s in enumerate(shadows):
        if s["kind"] != "outset-shadow" or s["blur"] <= BLUR_FLAT_MAX or s["approx"]:
            continue
        where = f"render_nodes#{s['kind']}[{i}]"
        detail = f"blur {s['blur']:g} spread {s['spread']:g} offset {s['dx']:g},{s['dy']:g}"
        reach = s["blur"] + max(s["spread"], 0)
        left, top = s["x"] + s["dx"] - reach, s["y"] + s["dy"] - reach
        right, bottom = s["x"] + s["dx"] + s["w"] + reach, s["y"] + s["dy"] + s["h"] + reach
        for x1, y1, x2, y2 in s["clips"]:
            # A viewport enclosing part of the window is intentional. The window's own clip
            # is the boundary we're auditing, so don't use it to hide a clipped shadow.
            if x2 - x1 < width - TOLERANCE or y2 - y1 < height - TOLERANCE:
                left, top, right, bottom = max(left, x1), max(top, y1), min(right, x2), min(bottom, y2)
        if left >= right or top >= bottom:
            continue
        card = next(
            (w for w in cards if all(abs(s[k] - w[k]) <= TOLERANCE for k in ("x", "y", "w", "h"))),
            None,
        )
        if card:
            where = card["path"]
            out.append(finding("shadow", "error", name, where,
                               f"blurred card shadow in a layer-shell surface ({detail}); use a flat 1px edge"))
        if width and height and (left < -0.5 or top < -0.5 or right > width + 0.5 or bottom > height + 0.5):
            out.append(finding("shadow", "error", name, where,
                               f"shadow extent {left:g},{top:g}..{right:g},{bottom:g} exceeds window "
                               f"{width}x{height} and is clipped ({detail})"))
    return out


def parse_scale(styleguide_text):
    """Spacing exception values (px) the STYLEGUIDE names for insets/spacing/margins. Pure."""
    values = set(BASE_EXCEPTIONS)
    for line in styleguide_text.splitlines():
        if re.search(r"(?i)\b(inset|spacing|margin|padding|gap|offset)", line):
            values.update(int(v) for v in re.findall(r"(?<![\w.])(\d+)px", line))
    return frozenset(values)


def on_scale(value, scale):
    return value % GRID == 0 or value in scale


def check_spacing(w, scale, name):
    """Report off-scale widget spacing separately from margins and CSS padding."""
    if not _shown(w):
        return []
    sides = ("top", "right", "bottom", "left")
    kinds = [("margin", w.get("margin")), ("layout-margin", w.get("layout_margin"))]
    if w.get("css_name") not in NATIVE_PADDING_CSS_NAMES:
        kinds.append(("padding", w.get("padding")))
    out = []
    for kind, box in kinds:
        for side, value in zip(sides, box or ()):
            if not on_scale(value, scale):
                out.append(finding("spacing", "warning", name, w["path"],
                                   f"{kind}-{side} {value}px is off the {GRID}px grid and not a STYLEGUIDE value"))
    spacing = w.get("spacing")
    if spacing is not None and not on_scale(spacing, scale):
        out.append(finding("spacing", "warning", name, w["path"],
                           f"spacing {spacing}px is off the {GRID}px grid and not a STYLEGUIDE value"))
    return out


def parent_path(path):
    return path.rsplit(">", 1)[0] if ">" in path else None


def _live(w):
    return w.get("visible") and w.get("mapped")


def _shown(w):
    return _live(w) and w.get("opacity", 1) > 0


def _scrolled_paths(widgets):
    """Paths of widgets under (or being) a scrolling/clamping/revealing ancestor. Paths are depth-first,
    so a widget is under X exactly when X's path is a prefix of its own."""
    prefixes = [w["path"] for w in widgets if w.get("type") in SCROLLING_TYPES]
    return {w["path"] for w in widgets if any(w["path"] == p or w["path"].startswith(p + ">") for p in prefixes)}


def check_overflow(widgets, name, window=None):
    """Rule 3: allocation beyond a non-scrolling parent or the window (clipping); zero-size visible widgets.
    Everything is window-relative. Widgets under scrolled/clamped/revealed ancestors are skipped."""
    by_path = {w["path"]: w for w in widgets}
    scrolled = _scrolled_paths(widgets)
    out = []
    for w in widgets:
        if not _shown(w) or w["path"] in scrolled:
            continue
        if w["w"] == 0 or w["h"] == 0:
            out.append(finding("overflow", "warning", name, w["path"],
                               f"visible widget has zero size ({w['w']}x{w['h']})"))
            continue
        if window and window.get("width") and window.get("height"):
            over = (max(-w["x"], 0), max(-w["y"], 0),
                    max(w["x"] + w["w"] - window["width"], 0), max(w["y"] + w["h"] - window["height"], 0))
            if max(over) > TOLERANCE:
                out.append(finding("overflow", "error", name, w["path"],
                                   f"{w['w']}x{w['h']} at {w['x']},{w['y']} exceeds window "
                                   f"{window['width']}x{window['height']} by t{over[1]:g} r{over[2]:g} b{over[3]:g} l{over[0]:g}"))
                continue
        parent = by_path.get(parent_path(w["path"]))
        if not parent or not _shown(parent) or parent["w"] == 0 or parent["h"] == 0:
            continue
        if parent.get("type") in OVERFLOW_PARENT_TYPES:
            continue
        # GTK widgets overflow their parent unclipped by default, so a child past its parent's border box
        # is only a warning (the window edge above is the definitive clip); padding intrusion is normal.
        left, top, right, bottom = parent["x"], parent["y"], parent["x"] + parent["w"], parent["y"] + parent["h"]
        over = (max(left - w["x"], 0), max(top - w["y"], 0),
                max(w["x"] + w["w"] - right, 0), max(w["y"] + w["h"] - bottom, 0))
        if max(over) > TOLERANCE:
            out.append(finding("overflow", "warning", name, w["path"],
                               f"{w['w']}x{w['h']} at {w['x']},{w['y']} overflows parent border box "
                               f"{parent['path']} by t{over[1]:g} r{over[2]:g} b{over[3]:g} l{over[0]:g}"))
    return out


def check_label_truncation(widgets, name):
    """Rule 4: a label whose natural width/height exceeds its allocation may be truncated."""
    out = []
    for w in widgets:
        if not _live(w) or w.get("type") not in ("GtkLabel", "GtkInscription") or w["w"] == 0:
            continue
        if w["nat_w"] > w["w"] + TOLERANCE or w["nat_h"] > w["h"] + TOLERANCE:
            out.append(finding("label", "warning", name, w["path"],
                               f"natural size {w['nat_w']}x{w['nat_h']} exceeds allocation {w['w']}x{w['h']}"
                               " (truncation risk)"))
    return out


def check_sibling_cards(widgets, name):
    """Rule 5: sibling cards sharing css classes must share padding."""
    groups = defaultdict(list)
    for w in widgets:
        classes = w.get("css_classes") or []
        if "card" in classes and _live(w):
            groups[(parent_path(w["path"]), frozenset(classes))].append(w)
    out = []
    for (_, classes), cards in groups.items():
        if len(cards) < 2:
            continue
        paddings = {tuple(c.get("padding", ())) for c in cards}
        if len(paddings) > 1:
            minority = defaultdict(list)
            for c in cards:
                minority[tuple(c.get("padding", ()))].append(c)
            majority = max(minority.values(), key=len)
            for c in cards:
                if c not in majority:
                    out.append(finding("siblings", "warning", name, c["path"],
                                       f"padding {list(c.get('padding', ()))} differs from sibling "
                                       f".{'.'.join(sorted(classes))} cards {list(majority[0].get('padding', ()))}"))
    return out


def audit_dump(dump, scale, fallback_name=""):
    """All findings for one window dump (the parsed `<namespace>.json`). Pure."""
    meta = dump.get("window", {})
    name = window_name(meta, fallback_name)
    widgets = dump.get("widgets", [])
    findings = check_shadows(meta, parse_render_nodes(dump.get("render_nodes") or ""), name, widgets=widgets)
    for w in widgets:
        findings += check_spacing(w, scale, name)
    findings += check_overflow(widgets, name, meta)
    findings += check_label_truncation(widgets, name)
    findings += check_sibling_cards(widgets, name)
    return findings


# ---------------------------------------------------------- allowlist / report


def load_allowlist(path=ALLOWLIST):
    if not Path(path).exists():
        return []
    return json.loads(Path(path).read_text()).get("allow", [])


def apply_allowlist(findings, allow):
    """Split findings into (kept, waived). An entry matches on rule/window/path/message globs (default *)."""
    kept, waived = [], []
    for f in findings:
        hit = any(
            fnmatch.fnmatchcase(f["rule"], a.get("rule", "*"))
            and fnmatch.fnmatchcase(f["window"], a.get("window", "*"))
            and fnmatch.fnmatchcase(f["path"], a.get("path", "*"))
            and fnmatch.fnmatchcase(f["message"], a.get("message", "*"))
            for a in allow
        )
        (waived if hit else kept).append(f)
    return kept, waived


def dedupe(findings):
    """The same widget shows up in every scene dump (bar, dock...): keep its first finding."""
    seen, out = set(), []
    for f in findings:
        key = (f["rule"], f["window"], f["path"], f["message"])
        if key not in seen:
            seen.add(key)
            out.append(f)
    return out


def exit_code(findings, strict=False):
    return 1 if any(f["severity"] == "error" or strict for f in findings) else 0


def format_table(findings):
    if not findings:
        return "style audit: no findings"
    rows = [("SEV", "RULE", "SCENE", "WINDOW", "PATH", "MESSAGE")]
    rows += [(f["severity"], f["rule"], f.get("scene", "-"), f["window"], f["path"], f["message"]) for f in findings]
    widths = [min(max(len(r[i]) for r in rows), 48) for i in range(5)]
    lines = []
    for r in rows:
        cells = [r[i][:widths[i]].ljust(widths[i]) for i in range(5)]
        lines.append("  ".join(cells + [r[5]]))
    return "\n".join(lines)


# ----------------------------------------------------------------- collection


def audit_dir(directory, scale, scene=None):
    """Findings for every `*.json` dump directly inside `directory`."""
    out = []
    for file in sorted(Path(directory).glob("*.json")):
        if file.name == "style-audit.json":
            continue
        findings = audit_dump(json.loads(file.read_text()), scale, file.stem)
        for f in findings:
            f["scene"] = scene or Path(directory).name
            f["file"] = str(file)
        out += findings
    return out


def audit_tree(root, scale):
    """Dump dirs: `root` and every directory below it holding `*.json` (one per scene)."""
    root = Path(root)
    out = []
    for directory in [root] + sorted(p for p in root.rglob("*") if p.is_dir()):
        out += audit_dir(directory, scale, directory.name)
    return out


def scenes(settings_pages):
    """(name, steps): steps are ("action", name) | ("key", chord) | ("sleep", seconds) | ("notify",)."""
    base = [
        ("boot", []),
        ("quicksettings", [("action", "toggle-quicksettings"), ("sleep", 1.5)]),
        ("notifications", [("action", "close-all"), ("action", "toggle-notifications"), ("sleep", 1.5)]),
        ("launcher", [("action", "close-all"), ("action", "toggle-applauncher"), ("sleep", 2)]),
        ("toast", [("action", "close-all"), ("notify",), ("sleep", 1.5)]),
        ("settings-0", [("action", "close-all"), ("action", "toggle-settings"), ("sleep", 3)]),
    ]
    for page in range(1, settings_pages):
        base.append((f"settings-{page}", [("key", "Down"), ("key", "Return"), ("sleep", 1.5)]))
    return base


def collect(args):
    sys.path.insert(0, str(HERE / "ui-headless"))
    from core import parse_sizes
    from session import DOMAIN, OBJECT, Session

    os.environ["SHADE_PROFILE"] = "1"
    out = Path(args.out or tempfile.mkdtemp(prefix="style-audit-"))
    out.mkdir(parents=True, exist_ok=True)
    root = Path(tempfile.mkdtemp(prefix="shu-", dir="/tmp"))
    session = Session(root / "0", out, parse_sizes(args.size)[0], 1.0, threading.Event(), 165, 90, False)

    def activate(action, parameter="[]"):
        return session.command("gdbus", "call", "--session", "--dest", DOMAIN, "--object-path", OBJECT,
                               "--method", "org.gtk.Actions.Activate", action, parameter, "{}")

    log = out / "shell.log"
    try:
        session.start(REPO)
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline and not (log.exists() and "notification-center mounted in" in log.read_text(errors="replace")):
            time.sleep(0.5)
        time.sleep(2)
        for name, steps in scenes(args.settings_pages):
            for step in steps:
                try:
                    if step[0] == "action":
                        activate(step[1])
                    elif step[0] == "key":
                        session.key(step[1])
                    elif step[0] == "notify":
                        session.command("notify-send", "Style audit", "Toast body for the style audit")
                    elif step[0] == "sleep":
                        time.sleep(step[1])
                except Exception as error:  # a scene that cannot be driven must not hide the others
                    print(f"style-audit: {name}: {step} failed: {error}", file=sys.stderr)
            target = out / "dumps" / name
            target.mkdir(parents=True, exist_ok=True)
            output_dir = target.resolve()
            parameter = json.dumps(str(output_dir), ensure_ascii=False)
            log_start = len(log.read_text(errors="replace"))
            activate("debug-style-dump", f"[<{parameter}>]")
            session.wait(
                lambda: f"window dumps to {output_dir}" in log.read_text(errors="replace")[log_start:],
                f"style dump for {name}",
            )
            if not any(target.glob("*.json")):
                raise RuntimeError(f"style-audit: {name}: the shell wrote no window dumps")
            session.capture(f"audit-{name}")
        activate("close-all")
    finally:
        session.cleanup()
    return out / "dumps"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", help="keep dumps, shell.log and the JSON report here (default: temp dir)")
    parser.add_argument("--from-dir", action="append", help="audit existing dump dir(s) instead of running a session")
    parser.add_argument("--settings-pages", type=int, default=6, help="settings pages to visit by keyboard")
    parser.add_argument("--size", default="1920x1080")
    parser.add_argument("--allowlist", default=str(ALLOWLIST))
    parser.add_argument("--strict", action="store_true", help="fail on warnings too")
    args = parser.parse_args(argv)

    scale = parse_scale(STYLEGUIDE.read_text()) if STYLEGUIDE.exists() else BASE_EXCEPTIONS
    findings = []
    if args.from_dir:
        for directory in args.from_dir:
            findings += audit_tree(directory, scale)
        report_dir = Path(args.out) if args.out else Path(args.from_dir[0])
    else:
        dumps = collect(args)
        findings = audit_tree(dumps, scale)
        report_dir = dumps.parent
    kept, waived = apply_allowlist(dedupe(findings), load_allowlist(args.allowlist))
    print(format_table(kept))
    errors = sum(f["severity"] == "error" for f in kept)
    print(f"\n{errors} errors, {len(kept) - errors} warnings, {len(waived)} waived")
    report_dir.mkdir(parents=True, exist_ok=True)
    report = report_dir / "style-audit.json"
    report.write_text(json.dumps({"findings": kept, "waived": waived, "errors": errors}, indent=2))
    print(f"report: {report}")
    return exit_code(kept, args.strict)


if __name__ == "__main__":
    sys.exit(main())
