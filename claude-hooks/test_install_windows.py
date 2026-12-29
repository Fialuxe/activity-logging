# Copyright 2026 Fialuxe
# SPDX-License-Identifier: Apache-2.0

"""Tests for install_windows.py on a made-up home folder."""

import json
import tempfile
import unittest
from pathlib import Path

import install_windows as installer
import make_windows_setup


class InstallTest(unittest.TestCase):

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.settings = self.home / ".claude" / "settings.json"

    def add_agent(self, folder="Desktop/agent"):
        place = self.home / folder
        place.mkdir(parents=True)
        (place / "activity-agent.exe").write_bytes(b"")
        # PowerShell writes a byte order mark.
        (place / "config.json").write_text(json.dumps({
            "device": "win-home", "token": "t",
            "endpoint": "https://a.example/", "exclude": ["合言葉"],
        }), encoding="utf-8-sig")
        return place

    def test_new_pc_takes_the_agents_config(self):
        self.add_agent()
        config = installer.install(self.home, b"script", None)
        self.assertEqual(config, {
            "device": "win-home", "token": "t",
            "endpoint": "https://a.example/ingest",
            "exclude_patterns": ["合言葉"]})
        folder = self.home / ".activity-log"
        self.assertEqual(
            (folder / "claude_activity_hook.py").read_bytes(), b"script")
        self.assertEqual(
            installer.read_json(folder / "claude-hooks.json"), config)
        snippet = json.loads((Path(__file__).parent /
                              "settings-snippet.windows.json").read_text())
        self.assertEqual(installer.read_json(self.settings), snippet)

    def test_existing_settings_stay_and_a_second_run_changes_nothing(self):
        place = self.add_agent("elsewhere/deep/down")
        self.settings.parent.mkdir()
        mine = {"hooks": [{"type": "command", "command": "mine"}]}
        self.settings.write_text(json.dumps(
            {"model": "x", "hooks": {"Stop": [mine]},
             "cleanupPeriodDays": 9999}))
        installer.install(self.home, b"1", place)
        first = self.settings.read_text(encoding="utf-8")
        settings = json.loads(first)
        self.assertEqual(settings["model"], "x")
        self.assertEqual(settings["cleanupPeriodDays"], 9999)
        self.assertEqual(settings["hooks"]["Stop"][0], mine)
        self.assertEqual(len(settings["hooks"]["Stop"]), 2)
        installer.install(self.home, b"2", None)
        self.assertEqual(self.settings.read_text(encoding="utf-8"), first)
        self.assertEqual(
            len(list(self.settings.parent.glob("*.bak"))), 1)

    def test_the_setup_file_brings_its_own_config(self):
        config = {"device": "win-home", "token": "new",
                  "endpoint": "https://a.example", "exclude": []}
        made = {}
        exec(make_windows_setup.make_setup(b"exe", config), made)
        self.assertEqual(made["BUNDLE"], {"exe": "ZXhl", "config": config})
        self.add_agent()
        installer.install(self.home, b"1", None)
        self.assertEqual(
            installer.install(self.home, b"1", None, config)["token"], "new")

    def test_the_second_pc_knows_which_one_it_is(self):
        both = {kind: {"device": "win-" + kind, "token": kind,
                       "endpoint": "https://a.example"}
                for kind in ("laptop", "desktop")}
        pick = lambda battery: installer.config_for(
            both, self.home, lambda: battery)
        self.assertEqual(pick(True)["device"], "win-laptop")
        self.assertEqual(pick(False)["device"], "win-desktop")
        installer.install(self.home, b"1", None, both["laptop"])
        self.assertEqual(pick(True)["token"], "laptop")  # Safe to run again.
        with self.assertRaises(installer.Stop):
            pick(False)
        self.assertIs(installer.config_for(
            both["desktop"], self.home, None), both["desktop"])

    def test_a_problem_leaves_the_pc_as_it_was(self):
        with self.assertRaises(installer.Stop):
            installer.install(self.home, b"1", None)
        self.add_agent()
        self.settings.parent.mkdir()
        self.settings.write_text("{broken")
        with self.assertRaises(installer.Stop):
            installer.install(self.home, b"1", None)
        self.assertEqual(self.settings.read_text(), "{broken")
        self.assertFalse((self.home / ".activity-log").exists())


if __name__ == "__main__":
    unittest.main()
