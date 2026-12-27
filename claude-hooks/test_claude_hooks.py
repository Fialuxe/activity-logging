#!/usr/bin/env python3
# Copyright 2026 Fialuxe
# SPDX-License-Identifier: Apache-2.0

"""Unit tests for claude_activity_hook.py and harvest_claude_logs.py.

Run: python3 -m unittest test_claude_hooks -v   (from this directory)
No network: post_records is stubbed where flush behaviour is tested.
"""

import datetime
import json
import pathlib
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import claude_activity_hook as hook
import harvest_claude_logs as harvest

CONFIG = {
    "device": "win-home",
    "token": "test-token",
    "endpoint": "https://example.invalid/ingest",
    "timeout_seconds": 1.0,
    "sync": True,
    "capture_prompt_head": True,
    "exclude_patterns": [],
    "exclude_projects": [],
}
NOW = datetime.datetime(2026, 12, 18, 9, 0, 0,
                        tzinfo=datetime.timezone(datetime.timedelta(hours=9)))


class ProjectNameTest(unittest.TestCase):
    def test_posix_and_windows_paths(self):
        self.assertEqual(
            hook.project_name("/home/u/example-project"), "example-project")
        self.assertEqual(
            hook.project_name(r"C:\Users\u\activity-logging"),
            "activity-logging")
        self.assertEqual(
            hook.project_name("/home/u/example-project/"), "example-project")

    def test_missing(self):
        self.assertIsNone(hook.project_name(None))
        self.assertIsNone(hook.project_name(""))
        self.assertIsNone(hook.project_name(42))


class BuildRecordTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state_path = Path(self.tmp.name) / "state.json"

    def tearDown(self):
        self.tmp.cleanup()

    def build(self, payload, now=NOW):
        return hook.build_record_for_event(
            CONFIG, payload, now, self.state_path)

    def test_prompt_point_event_carries_head_only(self):
        record = self.build({
            "hook_event_name": "UserPromptSubmit",
            "session_id": "s1",
            "cwd": "/home/u/example-project",
            "prompt": "\n  fix the login bug  \nsecret second line",
            "transcript_path": "/home/u/.claude/projects/x/s1.jsonl",
        })
        self.assertEqual(record["title"], "fix the login bug")
        self.assertEqual(record["kind"], "prompt")
        self.assertEqual(record["source"], "claude-hook")
        self.assertEqual(record["app"], "Claude Code")
        self.assertEqual(record["project"], "example-project")
        self.assertEqual(record["start"], record["end"])
        self.assertFalse(record["passive"])
        self.assertTrue(record["input_active"])
        self.assertEqual(record["meta"]["context"], {
            "cwd": "/home/u/example-project",
            "prompts": ["fix the login bug"], "prompt_count": 1})
        self.assertNotIn("secret", json.dumps(record))
        self.assertIn("win-home:claude-hook:s1:UserPromptSubmit:",
                      record["idempotency_key"])

    def test_stop_pairs_with_prompt_as_passive_interval(self):
        self.build({"hook_event_name": "UserPromptSubmit",
                    "session_id": "s1", "cwd": "/home/u/example-project",
                    "prompt": "implement title capture"})
        later = NOW + datetime.timedelta(minutes=7)
        record = self.build(
            {"hook_event_name": "Stop", "session_id": "s1",
             "cwd": "/home/u/example-project",
             "last_assistant_message":
                 "## Done\n\n**Titles are kept.** secret"},
            now=later)
        self.assertEqual(record["kind"], "session")
        self.assertTrue(record["passive"])
        self.assertFalse(record["input_active"])
        self.assertEqual(hook.parse_iso(record["start"]), NOW)
        self.assertEqual(hook.parse_iso(record["end"]), later)
        self.assertEqual(record["title"], "implement title capture")
        self.assertEqual(record["meta"]["context"]["result"],
                         "Titles are kept.")
        self.assertNotIn("secret", json.dumps(record))
        # Pending prompt consumed: a second Stop emits nothing
        # (no point record -> no standalone 0-minute block).
        again = self.build(
            {"hook_event_name": "Stop", "session_id": "s1"}, now=later)
        self.assertIsNone(again)

    def test_result_is_the_first_sentence_that_states_something(self):
        def head(text, **config):
            return hook.result_head(text, config)
        self.assertEqual(
            head("## 結果\n\n- **矢印の向きを[直しました](https://x.test)。** 次は色です。"),
            "矢印の向きを直しました")
        self.assertEqual(
            head("```\nrm -rf x\n```\n| a | b |\nはい\n進めますか？\n地図が動く"),
            "地図が動く")
        self.assertEqual(head("token: abc123 を使った"),
                         "token: [redacted] を使った")
        self.assertEqual(len(head("あ" * 200)), 60)
        self.assertIsNone(head("どうしますか？"))
        self.assertIsNone(head(None))
        self.assertIsNone(head("直した", capture_result=False))
        self.assertIsNone(head("直した", capture_prompt_head=False))
        self.assertIsNone(head("合言葉を直した", exclude_patterns=["合言葉"]))

    def test_concurrent_sessions_pair_independently(self):
        self.build({"hook_event_name": "UserPromptSubmit",
                    "session_id": "a", "cwd": "/p/alpha"})
        self.build({"hook_event_name": "UserPromptSubmit",
                    "session_id": "b", "cwd": "/p/beta"},
                   now=NOW + datetime.timedelta(minutes=1))
        stop_b = self.build(
            {"hook_event_name": "Stop", "session_id": "b"},
            now=NOW + datetime.timedelta(minutes=3))
        stop_a = self.build(
            {"hook_event_name": "Stop", "session_id": "a"},
            now=NOW + datetime.timedelta(minutes=10))
        self.assertEqual(stop_b["project"], "beta")
        self.assertEqual(hook.parse_iso(stop_b["start"]),
                         NOW + datetime.timedelta(minutes=1))
        self.assertEqual(stop_a["project"], "alpha")
        self.assertEqual(hook.parse_iso(stop_a["start"]), NOW)

    def test_session_start_end_emit_no_record_but_manage_state(self):
        # Session points formed standalone 0-minute blocks; start
        # only seeds first-seen identity, end only drops state.
        start = self.build({"hook_event_name": "SessionStart",
                            "session_id": "s1", "cwd": "/p/x",
                            "source": "startup"})
        self.assertIsNone(start)
        self.assertEqual(
            hook.read_state(self.state_path)["s1"]["project"], "x")
        self.build({"hook_event_name": "UserPromptSubmit",
                    "session_id": "s1", "cwd": "/p/x"})
        end = self.build({"hook_event_name": "SessionEnd",
                          "session_id": "s1", "cwd": "/p/x"},
                         now=NOW + datetime.timedelta(minutes=5))
        self.assertIsNone(end)
        self.assertEqual(hook.read_state(self.state_path), {})

    def test_unknown_event_and_missing_fields(self):
        self.assertIsNone(self.build({"hook_event_name": "PreToolUse"}))
        self.assertIsNone(self.build({}))
        # Stop with no remembered prompt emits no record at all.
        self.assertIsNone(self.build({"hook_event_name": "Stop"}))
        self.assertIsNone(self.build(
            {"hook_event_name": "Stop", "session_id": "never-seen",
             "cwd": "/p/x"}))


class PromptHeadTest(unittest.TestCase):
    def test_first_nonempty_line_truncated(self):
        head = hook.prompt_head("\n\n" + "x" * 100 + "\nrest", CONFIG)
        self.assertEqual(head, "x" * 60)

    def test_opt_out_and_exclude_patterns(self):
        off = dict(CONFIG, capture_prompt_head=False)
        self.assertIsNone(hook.prompt_head("hello", off))
        excl = dict(CONFIG, exclude_patterns=["Password"])
        self.assertIsNone(hook.prompt_head("my password is x", excl))
        self.assertEqual(hook.prompt_head("hello", excl), "hello")

    def test_markup_and_missing(self):
        self.assertIsNone(hook.prompt_head("<system-reminder>hi", CONFIG))
        self.assertIsNone(hook.prompt_head(None, CONFIG))
        self.assertIsNone(hook.prompt_head("  \n ", CONFIG))

    def test_trivial_prompts_get_no_title(self):
        for text in ("/exit", "/model opus", "!build.sh",
                     "/Users/u/Downloads/config.json", "~/notes.md",
                     "https://example.com/page", "config.json",
                     "ok", "はい", "ありがとうございます"):
            self.assertIsNone(hook.prompt_head(text, CONFIG), text)

    def test_first_substantive_line_wins(self):
        self.assertEqual(
            hook.prompt_head("/exit\nfix the login bug", CONFIG),
            "fix the login bug")
        self.assertEqual(
            hook.prompt_head("!build.sh\n\nビルドを直して", CONFIG),
            "ビルドを直して")
        self.assertEqual(
            hook.prompt_head("/Users/u/config.json を読んで直して", CONFIG),
            "/Users/u/config.json を読んで直して")


class SessionRetentionTest(unittest.TestCase):
    """2026-12-20 regressions: title/project overwritten per prompt."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state_path = Path(self.tmp.name) / "state.json"

    def tearDown(self):
        self.tmp.cleanup()

    def build(self, payload, now=NOW, config=CONFIG):
        return hook.build_record_for_event(
            config, payload, now, self.state_path)

    def test_trivial_followup_keeps_title_and_first_project(self):
        self.build({"hook_event_name": "SessionStart",
                    "session_id": "s1", "cwd": "/p/proj"})
        self.build({"hook_event_name": "UserPromptSubmit",
                    "session_id": "s1", "cwd": "/p/proj",
                    "prompt": "ブロック表示を直して"})
        stop1 = self.build(
            {"hook_event_name": "Stop", "session_id": "s1",
             "cwd": "/p/proj/src"},
            now=NOW + datetime.timedelta(minutes=5))
        self.assertEqual(stop1["title"], "ブロック表示を直して")
        self.assertEqual(stop1["project"], "proj")
        # Trailing trivial/image prompt in a subdirectory must not
        # erase the title or fragment the project.
        point = self.build(
            {"hook_event_name": "UserPromptSubmit",
             "session_id": "s1", "cwd": "/p/proj/src",
             "prompt": "continue"},
            now=NOW + datetime.timedelta(minutes=6))
        self.assertNotIn("title", point)
        self.assertEqual(point["project"], "proj")
        stop2 = self.build(
            {"hook_event_name": "Stop", "session_id": "s1",
             "cwd": "/p/proj/docs"},
            now=NOW + datetime.timedelta(minutes=9))
        self.assertEqual(stop2["title"], "ブロック表示を直して")
        self.assertEqual(stop2["project"], "proj")
        self.assertEqual(
            stop2["meta"]["context"]["cwd"], "/p/proj")
        self.assertEqual(
            stop2["meta"]["context"]["prompts"],
            ["ブロック表示を直して"])

    def test_new_substantive_prompt_replaces_retained_title(self):
        self.build({"hook_event_name": "UserPromptSubmit",
                    "session_id": "s1", "cwd": "/p/proj",
                    "prompt": "first task"})
        self.build({"hook_event_name": "Stop", "session_id": "s1"},
                   now=NOW + datetime.timedelta(minutes=2))
        self.build({"hook_event_name": "UserPromptSubmit",
                    "session_id": "s1", "cwd": "/p/proj/hw",
                    "prompt": "second task"},
                   now=NOW + datetime.timedelta(minutes=3))
        stop = self.build({"hook_event_name": "Stop",
                           "session_id": "s1", "cwd": "/p/proj/hw"},
                          now=NOW + datetime.timedelta(minutes=8))
        self.assertEqual(stop["title"], "second task")
        self.assertEqual(stop["project"], "proj")

    def test_exclude_projects_records_nothing(self):
        config = dict(CONFIG, exclude_projects=["Judge-Batch"])
        self.assertIsNone(self.build(
            {"hook_event_name": "SessionStart", "session_id": "j1",
             "cwd": "/work/judge-batch"}, config=config))
        self.assertIsNone(self.build(
            {"hook_event_name": "UserPromptSubmit",
             "session_id": "j1", "cwd": "/work/judge-batch",
             "prompt": "score this answer"}, config=config))
        self.assertIsNone(self.build(
            {"hook_event_name": "Stop", "session_id": "j1",
             "cwd": "/work/judge-batch"},
            now=NOW + datetime.timedelta(minutes=1), config=config))
        # Other projects in the same config still record.
        record = self.build(
            {"hook_event_name": "UserPromptSubmit",
             "session_id": "s1", "cwd": "/work/real-project",
             "prompt": "fix the bug"}, config=config)
        self.assertEqual(record["project"], "real-project")
        # Default config excludes nothing.
        self.assertFalse(hook.is_excluded_project(
            CONFIG, "judge-batch", "/work/judge-batch"))


class InjectedTitleTest(unittest.TestCase):
    def test_injected_prompts_get_no_title(self):
        for text in (
                "[Subagent hand-back] the subagent finished\n"
                "result body that must not title the session",
                "[Request interrupted by user]",
                "[Image #1]",
                "Your claude.ai usage limit has reset. "
                "You can now continue.",
                "continue", "Continue."):
            self.assertIsNone(hook.prompt_head(text, CONFIG), text)

    def test_real_prompts_kept(self):
        self.assertEqual(
            hook.prompt_head("[bug] ログインを直して", CONFIG),
            "[bug] ログインを直して")
        self.assertEqual(
            hook.prompt_head("[Image #1]\nこの画像の表示を直して",
                             CONFIG),
            "この画像の表示を直して")
        self.assertEqual(
            hook.prompt_head(
                "[Request interrupted by user]\n代わりにテストを書いて",
                CONFIG),
            "代わりにテストを書いて")
        self.assertEqual(
            hook.prompt_head("usage limit の表示を直して", CONFIG),
            "usage limit の表示を直して")


class QueueFlushTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.queue = Path(self.tmp.name) / "queue.jsonl"

    def tearDown(self):
        self.tmp.cleanup()

    def test_failed_post_keeps_queue_then_success_clears(self):
        hook.append_to_queue(self.queue, {"idempotency_key": "k1"})
        hook.append_to_queue(self.queue, {"idempotency_key": "k2"})
        with mock.patch.object(hook, "post_records", return_value=False):
            self.assertFalse(hook.flush_queue(CONFIG, self.queue))
        self.assertEqual(len(hook.read_queue(self.queue)), 2)
        with mock.patch.object(hook, "post_records", return_value=True):
            self.assertTrue(hook.flush_queue(CONFIG, self.queue))
        self.assertEqual(hook.read_queue(self.queue), [])

    def test_record_appended_during_post_survives(self):
        hook.append_to_queue(self.queue, {"idempotency_key": "k1"})

        def slow_post(config, records):
            hook.append_to_queue(self.queue, {"idempotency_key": "k2"})
            return True

        with mock.patch.object(hook, "post_records", side_effect=slow_post):
            self.assertFalse(hook.flush_queue(CONFIG, self.queue))
        remaining = hook.read_queue(self.queue)
        self.assertEqual([r["idempotency_key"] for r in remaining], ["k2"])

    def test_corrupt_queue_lines_skipped(self):
        self.queue.write_text('not json\n{"idempotency_key": "k1"}\n\n')
        self.assertEqual(len(hook.read_queue(self.queue)), 1)


class ConfigTest(unittest.TestCase):
    def test_missing_config_is_none_and_hook_exits_zero(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = str(Path(tmp) / "nope.json")
            with mock.patch.dict(
                    "os.environ",
                    {"ACTIVITY_LOG_CLAUDE_CONFIG": missing}):
                with mock.patch.object(
                        hook, "state_dir", return_value=Path(tmp)):
                    # Script-dir candidate may exist in a real install;
                    # point __file__ away by patching candidates.
                    with mock.patch.object(
                            hook, "config_candidates",
                            return_value=[Path(missing)]):
                        self.assertIsNone(hook.load_config())

    def test_endpoint_defaults(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "claude-hooks.json"
            path.write_text(json.dumps(
                {"device": "mac-home", "token": "t"}))
            with mock.patch.object(
                    hook, "config_candidates", return_value=[path]):
                config = hook.load_config()
        self.assertEqual(config["endpoint"], hook.DEFAULT_ENDPOINT)
        self.assertEqual(config["device"], "mac-home")
        # exclude_projects defaults to empty (record everything).
        self.assertEqual(config["exclude_projects"], [])


def write_jsonl(path, entries):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        for entry in entries:
            f.write(entry if isinstance(entry, str)
                    else json.dumps(entry))
            f.write("\n")


class HarvestTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "projects"
        # Session s1: two bursts 2h apart -> two segments at 30min gap.
        write_jsonl(self.root / "-home-u-example-project" / "s1.jsonl", [
            {"type": "user", "sessionId": "s1",
             "cwd": "/home/u/example-project",
             "timestamp": "2026-12-10T09:00:00.000Z",
             "message": {"content": "secret prompt"}},
            {"type": "assistant", "sessionId": "s1",
             "cwd": "/home/u/example-project",
             "timestamp": "2026-12-10T09:05:00.000Z",
             "message": {"content": "secret reply"}},
            "corrupt line",
            {"type": "user", "sessionId": "s1",
             "cwd": "/home/u/example-project",
             "timestamp": "2026-12-10T11:00:00.000Z"},
            {"type": "assistant", "sessionId": "s1",
             "timestamp": "2026-12-10T11:02:00.000Z"},
            {"type": "system", "sessionId": "s1"},  # no timestamp
        ])
        # Subagent transcript must be ignored.
        write_jsonl(
            self.root / "-home-u-example-project" / "s1" / "subagents"
            / "a.jsonl",
            [{"type": "assistant", "sessionId": "s1",
              "timestamp": "2026-12-10T23:00:00.000Z"}])
        # Session s2 on another day/project.
        write_jsonl(self.root / "-home-u-other" / "s2.jsonl", [
            {"type": "user", "sessionId": "s2", "cwd": "/home/u/other",
             "timestamp": "2026-12-12T10:00:00.000Z"},
        ])

    def tearDown(self):
        self.tmp.cleanup()

    def test_segments_and_fields(self):
        sessions = harvest.scan_transcripts(self.root)
        self.assertEqual(set(sessions), {"s1", "s2"})
        records = harvest.session_records("win-home", sessions, 30, None)
        self.assertEqual(len(records), 3)
        first = records[0]
        self.assertEqual(first["source"], "log-harvest")
        self.assertEqual(first["kind"], "session")
        self.assertTrue(first["passive"])
        self.assertEqual(first["project"], "example-project")
        self.assertTrue(first["meta"]["harvest"])
        self.assertEqual(first["meta"]["segment_entry_count"], 2)
        self.assertEqual(
            hook.parse_iso(first["end"]) - hook.parse_iso(first["start"]),
            datetime.timedelta(minutes=5))
        self.assertEqual(first["title"], "secret prompt")
        self.assertNotIn("secret reply", json.dumps(records))
        # Deterministic keys: re-harvest yields identical records.
        again = harvest.session_records(
            "win-home", harvest.scan_transcripts(self.root), 30, None)
        self.assertEqual(records, again)

    def test_segment_title_skips_trivial_first_prompt(self):
        write_jsonl(self.root / "-home-u-example-project" / "s3.jsonl", [
            {"type": "user", "sessionId": "s3",
             "cwd": "/home/u/example-project",
             "timestamp": "2026-12-13T09:00:00.000Z",
             "message": {"content": "!build.sh"}},
            {"type": "user", "sessionId": "s3",
             "cwd": "/home/u/example-project",
             "timestamp": "2026-12-13T09:01:00.000Z",
             "message": {"content": "ビルドエラーを直して"}},
            {"type": "assistant", "sessionId": "s3",
             "timestamp": "2026-12-13T09:05:00.000Z",
             "message": {"content": "done"}},
        ])
        records = harvest.session_records(
            "win-home", harvest.scan_transcripts(self.root), 30, None)
        s3 = [r for r in records if r["start"].startswith("2026-12-13")]
        self.assertEqual(len(s3), 1)
        self.assertEqual(s3[0]["title"], "ビルドエラーを直して")

    def test_exclude_projects_skips_harvest_and_history(self):
        config = dict(CONFIG, exclude_projects=["EXAMPLE-project"])
        sessions = harvest.scan_transcripts(self.root, config)
        records = harvest.session_records(
            "win-home", sessions, 30, None, config)
        self.assertEqual([r["project"] for r in records], ["other"])
        history = Path(self.tmp.name) / "history.jsonl"
        write_jsonl(history, [
            {"display": "prompt", "timestamp": 1765357200000,
             "project": "/home/u/example-project", "sessionId": "s9"},
        ])
        self.assertEqual(harvest.history_records(
            "win-home", history, None, config), [])

    def test_since_filters_old_segments(self):
        sessions = harvest.scan_transcripts(self.root)
        since = harvest.parse_since("2026-12-11")
        records = harvest.session_records("win-home", sessions, 30, since)
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["project"], "other")

    def test_history_records_skip_text(self):
        history = Path(self.tmp.name) / "history.jsonl"
        write_jsonl(history, [
            {"display": "secret prompt", "pastedContents": {},
             "timestamp": 1765357200000,  # 2025-12-10T09:00:00Z
             "project": "/home/u/example-project", "sessionId": "s9"},
            "corrupt",
        ])
        records = harvest.history_records("win-home", history, None)
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["kind"], "prompt")
        self.assertEqual(records[0]["project"], "example-project")
        self.assertEqual(records[0]["title"], "secret prompt")


if __name__ == "__main__":
    unittest.main()


class ContextTest(unittest.TestCase):
    def test_clean_context_redacts_secrets(self):
        cleaned = hook.clean_context_text(
            "curl -H 'Authorization: Bearer abc123' token=xyz", CONFIG)
        self.assertNotIn("abc123", cleaned)
        self.assertNotIn("xyz", cleaned)

    def test_harvest_context_prompts_files_no_tools_commands(self):
        import harvest_claude_logs as harvest
        import tempfile
        entry = {
            "type": "assistant", "timestamp": "2026-12-18T10:00:00Z",
            "sessionId": "s9", "cwd": "/home/u/proj",
            "message": {"content": [{
                "type": "tool_use", "name": "Edit",
                "input": {"file_path": "/home/u/proj/worker/blocks.js"}}]},
        }
        bash = {
            "type": "assistant", "timestamp": "2026-12-18T10:01:00Z",
            "sessionId": "s9", "cwd": "/home/u/proj",
            "message": {"content": [{
                "type": "tool_use", "name": "Bash",
                "input": {"command": "node --test"}}]},
        }
        user = {
            "type": "user", "timestamp": "2026-12-18T09:59:00Z",
            "sessionId": "s9", "cwd": "/home/u/proj",
            "message": {"content": "ブロック表示を直して"},
        }
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "s9.jsonl"
            path.write_text("\n".join(
                json.dumps(e) for e in (user, entry, bash)), encoding="utf-8")
            sessions = harvest.scan_transcripts(pathlib.Path(tmp), CONFIG)
            records = harvest.session_records(
                "mac-home", sessions, 30, None, CONFIG)
        context = records[0]["meta"]["context"]
        self.assertEqual(context["cwd"], "/home/u/proj")
        self.assertEqual(context["prompts"], ["ブロック表示を直して"])
        self.assertEqual(context["files"], ["blocks.js"])
        self.assertNotIn("tools", context)
        self.assertNotIn("commands", context)
