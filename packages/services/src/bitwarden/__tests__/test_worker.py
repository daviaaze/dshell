"""Synthetic only: python3 -m unittest discover -s packages/services/src/bitwarden/__tests__."""

import base64
import importlib.util
import json
import os
from pathlib import Path
import selectors
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

DIRECTORY = Path(__file__).parent
WORKER = DIRECTORY.parent / "worker.py"
SPEC = importlib.util.spec_from_file_location("shade_bitwarden_worker", WORKER)
MASTER_PASSWORD = "synthetic master \u00e7 password"
ITEM_PASSWORD = " synthetic item \u00e7\npassword\n "
ITEM_ID = "11111111-2222-4333-8444-555555555555"


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="shade-vault-test-")
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        (self.root / "bin").mkdir()
        (self.root / "bin" / "bw").symlink_to(DIRECTORY.resolve() / "fake_bw.py")
        self.environment = {
            **os.environ,
            "PATH": str(self.root / "bin") + os.pathsep + os.environ["PATH"],
            "XDG_DATA_HOME": str(self.root / "data"),
            "BITWARDENCLI_APPDATA_DIR": str(self.root / "never-use-normal-profile"),
            "BW_SESSION": "inherited-session-must-not-be-used",
            "BW_PASSWORD": "inherited-password-must-not-be-used",
            "NODE_OPTIONS": "--inspect=127.0.0.1:0",
            "FAKE_BW_MODE": "locked",
        }

    def start(self, mode="locked"):
        process = subprocess.Popen(
            [sys.executable, str(WORKER)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, env={**self.environment, "FAKE_BW_MODE": mode},
        )
        self.addCleanup(self.stop, process)
        return process

    def stop(self, process):
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=2)
        for stream in (process.stdin, process.stdout, process.stderr):
            if stream:
                stream.close()

    def request(self, process, operation, **payload):
        process.stdin.write(json.dumps({"id": 1, "operation": operation, **payload}).encode() + b"\n")
        process.stdin.flush()
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            self.assertTrue(selector.select(3), "worker did not reply")
        reply = process.stdout.readline()
        self.assertTrue(reply, "worker closed its private pipe")
        return json.loads(reply)

    def unlock(self, process):
        self.assertEqual(self.request(process, "unlock", password=MASTER_PASSWORD), {"id": 1, "result": None})

    def test_process_projects_metadata_and_preserves_exact_password_bytes(self):
        process = self.start()
        self.assertEqual(self.request(process, "status"), {"id": 1, "result": "locked"})
        self.unlock(process)
        self.assertEqual(self.request(process, "status"), {"id": 1, "result": "unlocked"})
        reply = self.request(process, "search", query="Example")
        self.assertEqual(reply["result"][0], {"id": ITEM_ID, "name": "Example", "username": "alice"})
        self.assertEqual(len(reply["result"]), 20)
        self.assertTrue(all(set(item) == {"id", "name", "username"} for item in reply["result"]))
        self.assertNotIn("PRIVATE", json.dumps(reply))
        self.assertNotIn(ITEM_PASSWORD, json.dumps(reply))
        password = self.request(process, "password", itemId=ITEM_ID)
        self.assertEqual(base64.b64decode(password["result"], validate=True), ITEM_PASSWORD.encode())
        process.stdin.close()
        process.wait(timeout=2)
        self.assertEqual(process.stderr.read(), b"")
        profile = self.root / "data" / "shade-shell" / "bitwarden-cli"
        self.assertEqual(profile.stat().st_mode & 0o777, 0o700)
        self.assertFalse((self.root / "never-use-normal-profile").exists())

    def test_empty_queries_never_launch_cli_and_option_like_queries_are_values(self):
        process = self.start("error")
        self.assertEqual(self.request(process, "search", query="  \t ")["result"], [])
        process = self.start()
        self.unlock(process)
        self.assertEqual(self.request(process, "search", query="--session=not-an-option")["result"][0]["id"], ITEM_ID)

    def test_requires_local_unlock_and_does_not_trust_ambient_unlocked_state(self):
        process = self.start("ambient-unlocked")
        self.assertEqual(self.request(process, "status")["result"], "locked")
        self.assertEqual(self.request(process, "search", query="Example")["error"], "locked")
        self.assertEqual(self.request(process, "password", itemId=ITEM_ID)["error"], "locked")
        process = self.start("unauthenticated")
        self.assertEqual(self.request(process, "status")["result"], "unauthenticated")
        self.assertEqual(self.request(process, "unlock", password=MASTER_PASSWORD)["error"], "unauthenticated")

    def test_rejects_non_uuid_ids_and_multiline_passwords_without_cli_execution(self):
        process = self.start("error")
        for item_id in ("--session=bad", "google.com", "../data.json", ITEM_ID + " --raw"):
            with self.subTest(item_id=item_id):
                self.assertEqual(self.request(process, "password", itemId=item_id)["error"], "invalid-request")
        for password in ("", "before\nafter", "before\rafter", "nul\0byte"):
            with self.subTest(password=repr(password)):
                self.assertEqual(self.request(process, "unlock", password=password)["error"], "invalid-request")

    def test_failure_does_not_expose_cli_output_or_the_session(self):
        process = self.start("wrong-password")
        reply = self.request(process, "unlock", password=MASTER_PASSWORD)
        self.assertEqual(reply, {"id": 1, "error": "unlock-failed"})
        self.assertEqual(self.request(process, "status")["result"], "locked")
        for mode in ("error", "overflow", "malformed"):
            with self.subTest(mode=mode):
                process = self.start(mode)
                self.assertEqual(self.request(process, "status"), {"id": 1, "error": "failed"})
                process.stdin.close()
                process.wait(timeout=2)
                self.assertEqual(process.stderr.read(), b"")

    def test_missing_cli_reports_unavailable_without_using_normal_profile(self):
        environment = {**self.environment, "PATH": str(self.root / "empty-bin")}
        result = subprocess.run(
            [sys.executable, str(WORKER)], input=b'{"id":1,"operation":"status"}\n',
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=environment, timeout=3,
        )
        self.assertEqual(json.loads(result.stdout), {"id": 1, "result": "unavailable"})
        self.assertEqual(result.stderr, b"")

    def test_manual_login_refuses_non_terminal_before_launching_cli(self):
        result = subprocess.run(
            [sys.executable, str(WORKER), "login"], input=b"",
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=self.environment, timeout=3,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, b"")
        self.assertEqual(result.stderr, b"Bitwarden login requires a terminal.\n")
        self.assertFalse((self.root / "data").exists())

    def test_explicit_terminal_login_executes_quiet_cli_in_isolated_profile(self):
        import pty

        master, terminal = pty.openpty()
        try:
            process = subprocess.Popen(
                [sys.executable, "-I", str(WORKER), "login"],
                stdin=terminal, stdout=terminal, stderr=terminal, env=self.environment,
            )
            self.addCleanup(self.stop, process)
            os.close(terminal)
            terminal = None
            self.assertEqual(process.wait(timeout=3), 0)
            self.assertEqual(os.read(master, 256), b"Synthetic login complete.\r\n")
            self.assertEqual(
                (self.root / "data" / "shade-shell" / "bitwarden-cli").stat().st_mode & 0o777,
                0o700,
            )
            self.assertFalse((self.root / "never-use-normal-profile").exists())
        finally:
            os.close(master)
            if terminal is not None:
                os.close(terminal)

    def test_existing_shared_parent_permissions_are_not_changed(self):
        shared = self.root / "data" / "shade-shell"
        leaf = shared / "bitwarden-cli"
        leaf.mkdir(parents=True)
        shared.chmod(0o755)
        leaf.chmod(0o755)
        process = self.start()
        self.assertEqual(self.request(process, "status")["result"], "locked")
        self.assertEqual(shared.stat().st_mode & 0o777, 0o755)
        self.assertEqual(leaf.stat().st_mode & 0o777, 0o700)

    def test_symlink_ancestor_is_refused_before_creating_data_in_target(self):
        target = self.root / "do-not-use"
        target.mkdir()
        (self.root / "alias").symlink_to(target, target_is_directory=True)
        self.environment["XDG_DATA_HOME"] = str(self.root / "alias" / "data")
        process = self.start()
        self.assertEqual(self.request(process, "status"), {"id": 1, "error": "failed"})
        self.assertEqual(list(target.iterdir()), [])

    def test_symlink_profile_is_refused_without_touching_target(self):
        target = self.root / "do-not-use"
        target.mkdir()
        shade = self.root / "data" / "shade-shell"
        shade.mkdir(parents=True)
        (shade / "bitwarden-cli").symlink_to(target, target_is_directory=True)
        process = self.start()
        self.assertEqual(self.request(process, "status"), {"id": 1, "error": "failed"})
        self.assertEqual(list(target.iterdir()), [])

    def test_termination_cancels_running_cli_and_discards_session(self):
        process = self.start("hang")
        process.stdin.write(b'{"id":1,"operation":"status"}\n')
        process.stdin.flush()
        marker = self.root / "data" / "shade-shell" / "bitwarden-cli" / "child.pid"
        deadline = time.monotonic() + 2
        while not marker.exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertTrue(marker.exists(), "synthetic CLI did not start")
        pid = int(marker.read_text())
        process.terminate()
        process.wait(timeout=2)
        deadline = time.monotonic() + 1
        while Path(f"/proc/{pid}").exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertFalse(Path(f"/proc/{pid}").exists(), "CLI survived helper cancellation")
        fresh = self.start()
        self.assertEqual(self.request(fresh, "status")["result"], "locked")

    def test_cli_timeout_kills_child_and_sanitizes_error(self):
        module = importlib.util.module_from_spec(SPEC)
        SPEC.loader.exec_module(module)
        children = []
        popen = subprocess.Popen

        def launch(*args, **kwargs):
            child = popen(*args, **kwargs)
            children.append(child)
            return child

        with patch.dict(os.environ, {**self.environment, "FAKE_BW_MODE": "hang"}), patch.object(module, "CLI_TIMEOUT", 0.1), patch.object(module.subprocess, "Popen", side_effect=launch):
            vault = module.Vault()
            with self.assertRaises(module.VaultError) as error:
                vault.handle({"operation": "status"})
            self.assertEqual(error.exception.code, "timeout")
            self.assertIsNotNone(children[0].poll())
            self.assertFalse(Path(f"/proc/{children[0].pid}").exists())
            vault.lock()

    def test_unread_response_pipe_cannot_keep_helper_alive_indefinitely(self):
        import fcntl

        module = importlib.util.module_from_spec(SPEC)
        SPEC.loader.exec_module(module)
        reader, writer = os.pipe()
        try:
            capacity = fcntl.fcntl(writer, fcntl.F_GETPIPE_SZ)
            with patch.object(module, "CLI_TIMEOUT", 0.05):
                with self.assertRaises(module.VaultError) as error:
                    module.write_reply(writer, bytearray(capacity + 1))
                self.assertEqual(error.exception.code, "timeout")
        finally:
            os.close(reader)
            os.close(writer)

    @unittest.skipUnless(shutil.which("node"), "Node is needed to exercise official readFirstLine semantics")
    def test_official_node_firstline_reader_accepts_private_stdin_pipe(self):
        # Exact implementation shape from bitwarden/clients libs/node/src/node-utils.ts:
        # createReadStream(path) + readline's first 'line', not a whole-file read.
        source = """
const fs = require('fs'); const readline = require('readline');
const readStream = fs.createReadStream('/dev/stdin', {encoding:'utf8'});
const readInterface = readline.createInterface(readStream);
readInterface.on('line', line => { readStream.close();
  process.stdout.write(String(Buffer.byteLength(line, 'utf8')));
}).on('error', () => process.exit(1));
"""
        environment = {key: value for key, value in self.environment.items() if key != "NODE_OPTIONS"}
        result = subprocess.run([shutil.which("node"), "-e", source], input=MASTER_PASSWORD.encode() + b"\n", stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=environment, timeout=3)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, str(len(MASTER_PASSWORD.encode())).encode())
        self.assertEqual(result.stderr, b"")


if __name__ == "__main__":
    unittest.main()
