#!/usr/bin/env -S python3 -I
"""Synthetic bw process; never connects to Bitwarden or the desktop clipboard."""

import base64
import json
import os
from pathlib import Path
import sys
import time

SESSION = base64.b64encode(b"S" * 64).decode("ascii")
MASTER_PASSWORD = "synthetic master \u00e7 password"
ITEM_PASSWORD = " synthetic item \u00e7\npassword\n "
ITEM_ID = "11111111-2222-4333-8444-555555555555"
args = sys.argv[1:]
mode = os.environ.get("FAKE_BW_MODE", "locked")
profile = Path(os.environ["BITWARDENCLI_APPDATA_DIR"])
assert profile.name == "bitwarden-cli" and profile.parent.name == "shade-shell"
assert os.environ.get("BW_PASSWORD") is None
assert os.environ.get("BW_PASSWORDENV") is None
assert os.environ.get("NODE_OPTIONS") is None
assert not any(MASTER_PASSWORD in arg or SESSION in arg for arg in args)
if args == ["login", "--quiet"]:
    assert sys.stdin.isatty() and sys.stdout.isatty()
    assert "BW_SESSION" not in os.environ
    assert "BW_NOINTERACTION" not in os.environ
    print("Synthetic login complete.")
    sys.exit(0)
assert os.environ.get("BW_NOINTERACTION") == "true"
if mode == "hang":
    (profile / "child.pid").write_text(str(os.getpid()))
    time.sleep(30)
if mode == "error":
    print("PRIVATE STDERR MUST NOT ESCAPE", file=sys.stderr)
    print("PRIVATE STDOUT MUST NOT ESCAPE")
    sys.exit(1)
if mode == "overflow":
    sys.stdout.write("x" * (5 * 1024 * 1024))
    sys.exit(0)
if args == ["status", "--raw"]:
    if mode == "malformed":
        print("not json")
    else:
        state = "unauthenticated" if mode == "unauthenticated" else "locked"
        if os.environ.get("BW_SESSION") == SESSION or mode == "ambient-unlocked":
            state = "unlocked"
        print(json.dumps({"status": state, "userEmail": "private@example.invalid", "userId": ITEM_ID}))
elif args == ["unlock", "--raw", "--passwordfile", "/dev/stdin"]:
    # Match official NodeUtils.readFirstLine: the first CR/LF-terminated line.
    password = sys.stdin.buffer.readline().rstrip(b"\r\n").decode("utf-8")
    if password != MASTER_PASSWORD or mode == "wrong-password":
        print("PRIVATE PASSWORD ERROR", file=sys.stderr)
        sys.exit(1)
    assert "BW_SESSION" not in os.environ
    print(SESSION, end="")
elif len(args) == 4 and args[:2] == ["list", "items"] and args[2].startswith("--search=") and args[3] == "--raw":
    assert os.environ.get("BW_SESSION") == SESSION
    query = args[2][len("--search="):]
    assert query.strip()
    rows = [{"id": ITEM_ID, "type": 1, "name": "Example", "login": {"username": "alice", "password": ITEM_PASSWORD}, "notes": "PRIVATE NOTES"}]
    for number in range(24):
        rows.append({"id": f"00000000-0000-4000-8000-{number:012d}", "type": 1, "name": "Example " + str(number), "login": {"username": "user" + str(number), "password": ITEM_PASSWORD}})
    rows.insert(0, {"id": "--session=bad", "type": 1, "name": "invalid", "login": {"password": ITEM_PASSWORD}})
    rows.insert(0, {"id": ITEM_ID, "type": 2, "name": "secure note", "notes": "PRIVATE NOTES"})
    rows.insert(0, {"id": ITEM_ID, "type": 1, "name": "deleted", "deletedDate": "today", "login": {"password": ITEM_PASSWORD}})
    print(json.dumps(rows))
elif args == ["get", "password", ITEM_ID, "--raw"]:
    assert os.environ.get("BW_SESSION") == SESSION
    sys.stdout.buffer.write(ITEM_PASSWORD.encode("utf-8"))
else:
    sys.exit(2)
