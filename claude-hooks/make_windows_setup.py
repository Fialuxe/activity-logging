# Copyright 2026 Fialuxe
# SPDX-License-Identifier: Apache-2.0

"""Makes one file that sets up a Windows PC: agent, config and hook.

    python3 make_windows_setup.py activity-agent.exe config.json out.py

config.json may also be {"laptop": {...}, "desktop": {...}}: the PC then
takes the one that fits.

The result holds the PC's token: hand it over privately, never publish it.
"""

import base64
import json
import sys
from pathlib import Path


def make_setup(exe: bytes, config: dict) -> str:
    source = (Path(__file__).parent / "install_windows.py").read_text(
        encoding="utf-8")
    empty = "BUNDLE: dict[str, Any] | None = None\n"
    assert source.count(empty) == 1
    bundle = {"exe": base64.b64encode(exe).decode(), "config": config}
    return source.replace(empty, "BUNDLE = %r\n" % bundle)


if __name__ == "__main__":
    exe_path, config_path, out = map(Path, sys.argv[1:])
    out.write_text(make_setup(
        exe_path.read_bytes(),
        json.loads(config_path.read_text(encoding="utf-8"))),
        encoding="utf-8")
