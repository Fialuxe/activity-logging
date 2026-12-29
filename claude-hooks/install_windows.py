# Copyright 2026 Fialuxe
# SPDX-License-Identifier: Apache-2.0

"""Installs or updates the Claude Code hook on Windows in one step.

make_windows_setup.py turns this file into one that also carries the
activity-agent and this PC's config, for a PC that has neither.

Otherwise it takes device, token and endpoint from the activity-agent already on this
PC, adds the hook to ~/.claude/settings.json next to whatever is there,
and asks the Worker whether it accepts the token. Safe to run again.
"""

from __future__ import annotations

import base64
import json
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable

HOOK_URL = ("https://raw.githubusercontent.com/Fialuxe/activity-logging/"
            "main/claude-hooks/claude_activity_hook.py")
HOOK = "claude_activity_hook.py"
COMMAND = 'py -3 "$HOME/.activity-log/%s"' % HOOK
EVENTS = ("UserPromptSubmit", "SessionStart", "SessionEnd", "Stop")
KEEP_DAYS = 3650
RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
# Filled in by make_windows_setup.py: {"exe": base64, "config": {...}}.
BUNDLE: dict[str, Any] | None = None


class Stop(Exception):
    """A reason to stop, worded for the owner."""


def read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8-sig"))


def agent_folder() -> Path | None:
    """Folder of activity-agent.exe, from its autostart entry."""
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as key:
            command = winreg.QueryValueEx(key, "ActivityAgent")[0]
    except (ImportError, OSError):
        return None
    found = re.match(r'\s*(?:"([^"]+)"|(.+?\.exe))', command, re.I)
    return Path(found.group(1) or found.group(2)).parent if found else None


def find_agent_config(home: Path, folder: Path | None) -> Path | None:
    """The agent's config.json, also when autostart is not registered."""
    places = [folder] if folder else []
    for base in (home, home / "Desktop", home / "Downloads",
                 home / "Documents", home / "OneDrive" / "Desktop"):
        places.append(base)
        for pattern in ("*/activity-agent.exe", "*/*/activity-agent.exe"):
            try:
                places += [exe.parent for exe in base.glob(pattern)]
            except OSError:
                pass
    for place in places:
        if (place / "activity-agent.exe").is_file() and \
                (place / "config.json").is_file():
            return place / "config.json"
    return None


def hook_config(agent: dict[str, Any]) -> dict[str, Any]:
    return {
        "device": agent["device"],
        "token": agent["token"],
        "endpoint": agent["endpoint"].rstrip("/") + "/ingest",
        # What the owner keeps out of the PC record stays out here too.
        "exclude_patterns": [p for p in agent.get("exclude") or [] if p],
    }


def with_hook(settings: dict[str, Any]) -> dict[str, Any]:
    """The settings plus this hook; everything else is kept."""
    settings = json.loads(json.dumps(settings))
    hooks = settings.setdefault("hooks", {})
    for event in EVENTS:
        entries = hooks.setdefault(event, [])
        if HOOK not in json.dumps(entries):
            entries.append({"hooks": [
                {"type": "command", "command": COMMAND, "timeout": 5}]})
    settings["cleanupPeriodDays"] = max(
        KEEP_DAYS, settings.get("cleanupPeriodDays") or 0)
    return settings


def install_agent(home: Path, bundle: dict[str, Any]) -> Path:
    """Puts the agent in place, starts it now and at every logon."""
    import winreg
    subprocess.run(["taskkill", "/F", "/IM", "activity-agent.exe"],
                   capture_output=True, check=False)
    time.sleep(1)
    folder = home / "activity-log"
    folder.mkdir(exist_ok=True)
    exe = folder / "activity-agent.exe"
    exe.write_bytes(base64.b64decode(bundle["exe"]))
    (folder / "config.json").write_text(
        json.dumps(bundle["config"], ensure_ascii=False, indent=2),
        encoding="utf-8")
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as key:
        winreg.SetValueEx(key, "ActivityAgent", 0, winreg.REG_SZ,
                          '"%s"' % exe)
    subprocess.Popen(
        [str(exe)], cwd=folder, close_fds=True,
        creationflags=subprocess.DETACHED_PROCESS
        | subprocess.CREATE_NEW_PROCESS_GROUP)
    return folder


def install(home: Path, script: bytes, folder: Path | None,
            agent: dict[str, Any] | None = None) -> dict[str, Any]:
    """Writes the three files. Reads everything first, so that a problem
    leaves the PC as it was."""
    target = home / ".activity-log"
    config_path = target / "claude-hooks.json"
    if agent is not None:
        config = hook_config(agent)
    elif config_path.is_file():
        config = read_json(config_path)
    else:
        found = find_agent_config(home, folder)
        if found is None:
            raise Stop("常駐アプリ（activity-agent.exe と config.json）が"
                       "見つかりません。このPCの設定を作る必要があります。")
        config = hook_config(read_json(found))
    settings_path = home / ".claude" / "settings.json"
    old = {}
    if settings_path.is_file():
        try:
            old = read_json(settings_path)
        except ValueError:
            old = None
        if not isinstance(old, dict):
            raise Stop("%s が読めない形なので、何も変えずに止めました。"
                       % settings_path)
    new = with_hook(old)
    target.mkdir(exist_ok=True)
    (target / HOOK).write_bytes(script)
    config_path.write_text(json.dumps(config, ensure_ascii=False, indent=2),
                           encoding="utf-8")
    if new != old:
        settings_path.parent.mkdir(exist_ok=True)
        if settings_path.is_file():
            shutil.copy2(settings_path, settings_path.with_name(
                "settings.json.%d.bak" % time.time()))
        settings_path.write_text(
            json.dumps(new, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8")
    return config


def server_accepts(config: dict[str, Any]) -> str:
    """Sends one heartbeat, the smallest call that needs the token."""
    request = urllib.request.Request(
        config["endpoint"].rsplit("/", 1)[0] + "/heartbeat",
        data=json.dumps({"device": config["device"]}).encode(),
        headers={"Authorization": "Bearer " + config["token"],
                 "Content-Type": "application/json",
                 "User-Agent": "activity-log-claude-hook/1.0"})
    try:
        with urllib.request.urlopen(request, timeout=15):
            return "OK"
    except urllib.error.HTTPError as error:
        return "拒否されました（HTTP %d）" % error.code
    except OSError as error:
        return "つながりません（%s）" % error


def has_battery() -> bool:
    import ctypes
    status = (ctypes.c_ubyte * 12)()
    ctypes.WinDLL("kernel32").GetSystemPowerStatus(ctypes.byref(status))
    return status[1] not in (128, 255)  # no battery, unknown


def config_for(config: dict[str, Any], home: Path,
               battery: Callable[[], bool]) -> dict[str, Any]:
    """The bundled config, or the one of {"laptop": ..., "desktop": ...} that
    fits. Stops on a PC that was set up under another name."""
    if "laptop" not in config:
        return config
    config = config["laptop" if battery() else "desktop"]
    path = home / ".activity-log" / "claude-hooks.json"
    if path.is_file():
        device = read_json(path).get("device")
        if device != config["device"]:
            raise Stop("このPCには %s としてもう入っています。何も変えていません。"
                       "もう1台のPCで実行してください。" % device)
    return config


def agent_running(wait_seconds: float = 0) -> bool:
    """Whether the agent holds its single-instance mutex. tasklist once
    missed an agent that was running and sending."""
    import ctypes
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenMutexW.restype = ctypes.c_void_p
    kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
    until = time.monotonic() + wait_seconds
    while True:
        handle = kernel32.OpenMutexW(
            0x00100000, False, "Local\\ActivityLoggingAgent")
        if handle:
            kernel32.CloseHandle(handle)
            return True
        if time.monotonic() >= until:
            return False
        time.sleep(0.5)


def main() -> int:
    # A redirected output may not know Japanese; that must not stop us.
    sys.stdout.reconfigure(errors="replace")
    if sys.platform != "win32":
        print("Windows用です。Macは README.md の手順で入れてください。")
        return 1
    folder = agent_folder()
    try:
        with urllib.request.urlopen(HOOK_URL, timeout=30) as response:
            script = response.read()
        own = BUNDLE and config_for(BUNDLE["config"], Path.home(), has_battery)
        config = install(Path.home(), script, folder, own)
        if BUNDLE:
            folder = install_agent(
                Path.home(), {"exe": BUNDLE["exe"], "config": own})
    except Stop as reason:
        print("中止:", reason)
        return 1
    print("Claude Codeの記録: 入りました（%s）" % config["device"])
    print("サーバー:", server_accepts(config))
    print("常駐アプリ:", "動いています" if agent_running(15) else "止まっています",
          "/ 自動起動:", folder or "登録なし")
    return 0


if __name__ == "__main__":
    sys.exit(main())
