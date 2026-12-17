#!/usr/bin/env -S python3 -I
"""Bitwarden's official CLI behind private JSON-lines stdin/stdout, never a socket.

The independent encrypted CLI profile is $XDG_DATA_HOME/shade-shell/bitwarden-cli
($HOME/.local/share/shade-shell/bitwarden-cli by default). Only explicit `login` on a
terminal runs `bw login --quiet`; normal requests never log in or prompt.

The master password goes to `bw unlock --passwordfile /dev/stdin` on a private
pipe. Official CliUtils.getPassword delegates to NodeUtils.readFirstLine
(fs.createReadStream + readline), so a terminating LF is required and CR/LF in
master passwords is rejected rather than silently truncating it. Sources:
https://github.com/bitwarden/clients/blob/main/apps/cli/src/utils.ts
https://github.com/bitwarden/clients/blob/main/libs/node/src/node-utils.ts
Raw get-password output has no CLI-added newline; preserve its bytes exactly.

Only this process retains the session. BW_SESSION is set in a scoped CLI child
only, never this process's environment, argv, a file, or a protocol response.
Python/JS immutable strings and official CLI memory cannot be reliably erased;
mutable transport/session buffers are erased and processes are destroyed on lock.
"""

import base64
import binascii
import ctypes
import json
import os
from pathlib import Path
import re
import resource
import selectors
import shutil
import signal
import subprocess
import sys
import time

CLI_TIMEOUT = 30
IDLE_TIMEOUT = 300
MAX_REQUEST = 16 * 1024
MAX_CLI_OUTPUT = 4 * 1024 * 1024
MAX_PASSWORD = 64 * 1024
MAX_RESULTS = 20
UUID = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\Z")
LIBC = ctypes.CDLL(None, use_errno=True)


class VaultError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def arm_parent_death(parent, death_signal):
    # Linux-only service: kill a CLI if its helper is killed before cleanup runs.
    if LIBC.prctl(1, death_signal, 0, 0, 0) != 0 or os.getppid() != parent:
        os._exit(1)


def prepare_profile():
    data = os.environ.get("XDG_DATA_HOME", "")
    root = Path(os.path.normpath(data)) if os.path.isabs(data) else Path.home() / ".local" / "share"
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    directory = os.open("/", flags)
    try:
        # Walk the explicit path without following symlinks, including XDG ancestors.
        names = (*root.parts[1:], "shade-shell", "bitwarden-cli")
        for index, name in enumerate(names):
            try:
                os.mkdir(name, 0o700, dir_fd=directory)
            except FileExistsError:
                pass
            child = os.open(name, flags, dir_fd=directory)
            os.close(directory)
            directory = child
            if index >= len(names) - 3:
                info = os.fstat(directory)
                if info.st_uid != os.getuid():
                    raise VaultError("failed")
            if index == len(names) - 1:
                os.fchmod(directory, 0o700)
    finally:
        os.close(directory)
    return str(root / "shade-shell" / "bitwarden-cli")


def cli_environment(profile, session=None, interactive=False):
    environment = {
        key: value for key, value in os.environ.items()
        if not key.startswith(("BW_", "BITWARDENCLI_")) and key not in (
            "NODE_OPTIONS", "NODE_V8_COVERAGE", "NODE_DEBUG", "NODE_DEBUG_NATIVE",
        )
    }
    environment["BITWARDENCLI_APPDATA_DIR"] = profile
    if not interactive:
        environment["BW_NOINTERACTION"] = "true"
    if session:
        environment["BW_SESSION"] = session.decode("ascii")
    return environment


def stop_child(child):
    # A CLI wrapper/SDK child must not keep inherited pipes alive after lock.
    try:
        os.killpg(child.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    child.wait()
    if child.stdin:
        child.stdin.close()
    if child.stdout:
        child.stdout.close()


class Vault:
    def __init__(self):
        self.cli = shutil.which("bw")
        self.profile = None
        self.session = bytearray()

    def lock(self):
        self.session[:] = bytes(len(self.session))
        self.session.clear()

    def run_cli(self, arguments, *, password=None, maximum=MAX_CLI_OUTPUT, failure="failed"):
        if not self.cli:
            raise VaultError("unavailable")
        if self.profile is None:
            self.profile = prepare_profile()
        parent = os.getpid()
        output = bytearray()
        child = None
        try:
            child = subprocess.Popen(
                [self.cli, *arguments],
                stdin=subprocess.PIPE if password is not None else subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                env=cli_environment(self.profile, self.session),
                start_new_session=True,
                preexec_fn=lambda: arm_parent_death(parent, signal.SIGKILL),
            )
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdout, selectors.EVENT_READ)
                if password is not None:
                    os.set_blocking(child.stdin.fileno(), False)
                    selector.register(child.stdin, selectors.EVENT_WRITE)
                deadline = time.monotonic() + CLI_TIMEOUT
                offset = 0
                stdout_open = True
                while stdout_open or child.poll() is None:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise VaultError("timeout")
                    for key, _ in selector.select(min(remaining, 0.1)):
                        if key.fileobj is child.stdin:
                            try:
                                offset += os.write(child.stdin.fileno(), memoryview(password)[offset:])
                            except BrokenPipeError:
                                offset = len(password)
                            if offset == len(password):
                                selector.unregister(child.stdin)
                                child.stdin.close()
                        else:
                            block = os.read(child.stdout.fileno(), min(65536, maximum - len(output) + 1))
                            if not block:
                                selector.unregister(child.stdout)
                                stdout_open = False
                            else:
                                output.extend(block)
                                if len(output) > maximum:
                                    raise VaultError("failed")
                if child.returncode != 0:
                    raise VaultError(failure)
            return output
        except (OSError, subprocess.SubprocessError):
            output[:] = bytes(len(output))
            raise VaultError("failed") from None
        except BaseException:
            output[:] = bytes(len(output))
            raise
        finally:
            if child is not None:
                stop_child(child)
            if password is not None:
                password[:] = bytes(len(password))

    def status(self):
        if not self.cli:
            return "unavailable"
        output = self.run_cli(["status", "--raw"], maximum=16 * 1024)
        try:
            data = json.loads(output)
            state = data.get("status") if isinstance(data, dict) else None
            if state not in ("unauthenticated", "locked", "unlocked"):
                raise VaultError("failed")
            if state != "unlocked":
                self.lock()
            # An externally persisted/ambient unlock never authorizes this helper.
            return "locked" if state == "unlocked" and not self.session else state
        finally:
            output[:] = bytes(len(output))

    def unlock(self, password):
        if not isinstance(password, str) or not password or any(c in password for c in "\r\n\0"):
            raise VaultError("invalid-request")
        encoded = bytearray(password, "utf-8")
        if len(encoded) > 4096:
            encoded[:] = bytes(len(encoded))
            raise VaultError("invalid-request")
        encoded.append(10)
        password = None
        self.lock()
        try:
            state = self.status()
            if state in ("unavailable", "unauthenticated"):
                raise VaultError(state)
            output = self.run_cli(
                ["unlock", "--raw", "--passwordfile", "/dev/stdin"],
                password=encoded, maximum=512, failure="unlock-failed",
            )
            try:
                token = output.rstrip(b"\r\n")
                try:
                    decoded = bytearray(base64.b64decode(token, validate=True))
                except (ValueError, binascii.Error):
                    raise VaultError("unlock-failed") from None
                try:
                    if len(decoded) != 64:
                        raise VaultError("unlock-failed")
                    self.session.extend(token)
                finally:
                    decoded[:] = bytes(len(decoded))
                    token[:] = bytes(len(token))
            finally:
                output[:] = bytes(len(output))
        finally:
            encoded[:] = bytes(len(encoded))

    def search(self, query):
        if not isinstance(query, str) or len(query) > 256 or any(c in query for c in "\r\n\0"):
            raise VaultError("invalid-request")
        query = query.strip()
        if not query:
            return []
        if not self.session:
            raise VaultError("locked")
        output = self.run_cli(["list", "items", "--search=" + query, "--raw"])
        try:
            items = json.loads(output)
            if not isinstance(items, list):
                raise VaultError("failed")
            results = []
            seen = set()
            for item in items:
                if not isinstance(item, dict) or item.get("type") != 1 or item.get("deletedDate"):
                    continue
                item_id = item.get("id")
                login = item.get("login")
                if not isinstance(item_id, str) or not UUID.fullmatch(item_id) or not isinstance(login, dict):
                    continue
                item_id = item_id.lower()
                if item_id in seen:
                    continue
                name, username = item.get("name"), login.get("username")
                results.append({
                    "id": item_id,
                    "name": name[:256] if isinstance(name, str) else "",
                    "username": username[:256] if isinstance(username, str) else "",
                })
                seen.add(item_id)
                if len(results) == MAX_RESULTS:
                    break
            return results
        finally:
            output[:] = bytes(len(output))

    def password(self, item_id):
        if not isinstance(item_id, str) or not UUID.fullmatch(item_id):
            raise VaultError("invalid-request")
        if not self.session:
            raise VaultError("locked")
        output = self.run_cli(["get", "password", item_id.lower(), "--raw"], maximum=MAX_PASSWORD, failure="not-found")
        try:
            return base64.b64encode(output).decode("ascii")
        finally:
            output[:] = bytes(len(output))

    def handle(self, request):
        operation = request.get("operation")
        try:
            if operation == "status":
                return self.status()
            if operation == "unlock":
                return self.unlock(request.pop("password", None))
            if operation == "search":
                return self.search(request.get("query"))
            if operation == "password":
                return self.password(request.get("itemId"))
            raise VaultError("invalid-request")
        except VaultError as error:
            if error.code in ("failed", "timeout", "unlock-failed"):
                self.lock()
            raise
        except (ValueError, TypeError, UnicodeError, OSError):
            self.lock()
            raise VaultError("failed") from None


def write_reply(fd, payload):
    # A live but stalled client must not retain an unlocked helper forever.
    os.set_blocking(fd, False)
    with selectors.DefaultSelector() as selector:
        selector.register(fd, selectors.EVENT_WRITE)
        deadline = time.monotonic() + CLI_TIMEOUT
        offset = 0
        while offset < len(payload):
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not selector.select(remaining):
                raise VaultError("timeout")
            offset += os.write(fd, memoryview(payload)[offset:])


def serve():
    vault = Vault()
    buffer = bytearray()
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(sys.stdin, selectors.EVENT_READ)
            while selector.select(IDLE_TIMEOUT):
                block = os.read(sys.stdin.fileno(), 4096)
                if not block:
                    return
                buffer.extend(block)
                block = None
                while b"\n" in buffer:
                    boundary = buffer.index(10)
                    if boundary > MAX_REQUEST:
                        return
                    line = buffer[:boundary]
                    buffer[:boundary + 1] = bytes(boundary + 1)
                    del buffer[:boundary + 1]
                    request_id = None
                    try:
                        request = json.loads(line)
                        if not isinstance(request, dict):
                            raise VaultError("invalid-request")
                        request_id = request.get("id")
                        if type(request_id) is not int or not 0 < request_id <= 9007199254740991:
                            request_id = None
                            raise VaultError("invalid-request")
                        reply = {"id": request_id, "result": vault.handle(request)}
                        request.clear()
                    except VaultError as error:
                        reply = {"id": request_id, "error": error.code}
                    except (ValueError, TypeError, UnicodeError):
                        reply = {"id": request_id, "error": "invalid-request"}
                    finally:
                        line[:] = bytes(len(line))
                    payload = bytearray(json.dumps(reply, separators=(",", ":"), ensure_ascii=True), "ascii")
                    reply.clear()
                    payload.append(10)
                    try:
                        write_reply(sys.stdout.fileno(), payload)
                    finally:
                        payload[:] = bytes(len(payload))
                if len(buffer) > MAX_REQUEST:
                    return
    finally:
        buffer[:] = bytes(len(buffer))
        vault.lock()


def main():
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    os.umask(0o077)
    if sys.argv[1:] == ["login"]:
        if not sys.stdin.isatty() or not sys.stdout.isatty():
            os.write(2, b"Bitwarden login requires a terminal.\n")
            return 1
        cli = shutil.which("bw")
        if not cli:
            os.write(2, b"Bitwarden CLI is unavailable.\n")
            return 1
        profile = prepare_profile()
        os.execve(cli, [cli, "login", "--quiet"], cli_environment(profile, interactive=True))
    if sys.argv[1:] or sys.stdin.isatty() or sys.stdout.isatty():
        return 1
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    signal.signal(signal.SIGINT, lambda *_: sys.exit(0))
    arm_parent_death(os.getppid(), signal.SIGTERM)
    serve()
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        # No raw CLI stderr, request, metadata, password, or traceback escapes.
        sys.exit(1)
