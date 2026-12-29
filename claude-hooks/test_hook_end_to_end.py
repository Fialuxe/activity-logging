# Copyright 2026 Fialuxe
# SPDX-License-Identifier: Apache-2.0

"""Runs the hook the way Claude Code does, up to a server on this machine."""

import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

import install_windows

HERE = Path(__file__).resolve().parent
PROMPT = "\u56f3\u9451\u306e\u30da\u30fc\u30b8\u3092\u4e94\u5341\u97f3\u9806\u306b\u4e26\u3079\u3066"


def commands(script: Path) -> list[list[str]]:
    """What starts the hook here; on Windows, both shells it may meet."""
    if os.name != "nt":
        return [[sys.executable, str(script)]]
    return [
        [r"C:\Program Files\Git\bin\bash.exe", "-c", install_windows.COMMAND],
        ["powershell.exe", "-NoProfile", "-Command", install_windows.COMMAND]]


class EndToEndTest(unittest.TestCase):

    def test_a_japanese_prompt_arrives(self):
        got = []

        class Server(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                size = int(self.headers["Content-Length"])
                got.extend(json.loads(self.rfile.read(size))["records"])
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"{}")

            def log_message(self, *args):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Server)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        home = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, home, ignore_errors=True)
        folder = home / ".activity-log"
        folder.mkdir()
        script = folder / install_windows.HOOK
        shutil.copy(HERE / install_windows.HOOK, script)
        (folder / "claude-hooks.json").write_text(json.dumps({
            "device": "win-home", "token": "t",
            "endpoint": "http://127.0.0.1:%d/ingest" % server.server_port}))
        env = dict(os.environ, HOME=str(home), USERPROFILE=str(home),
                   PYTHONIOENCODING="cp1252")  # As on an English Windows.
        env.pop("ACTIVITY_LOG_CLAUDE_CONFIG", None)
        for number, command in enumerate(commands(script)):
            with self.subTest(command[0]):
                payload = {"hook_event_name": "UserPromptSubmit",
                           "session_id": "s%d" % number,
                           "cwd": str(home / "zukan"), "prompt": PROMPT}
                done = subprocess.run(
                    command, env=env, capture_output=True, timeout=60,
                    input=json.dumps(payload, ensure_ascii=False).encode())
                self.assertEqual((done.returncode, done.stdout), (0, b""),
                                 done.stderr)
                until = time.monotonic() + 20
                while len(got) <= number and time.monotonic() < until:
                    time.sleep(0.1)
                self.assertEqual(len(got), number + 1)
                self.assertIn(PROMPT, json.dumps(got, ensure_ascii=False))
        check = subprocess.run([sys.executable, str(script), "--check"],
                               env=env, capture_output=True, text=True)
        self.assertRegex(check.stdout, r"last run by Claude Code: \S+ \S+ ok")
        self.assertIn("waiting to be sent: 0", check.stdout)


if __name__ == "__main__":
    unittest.main()
