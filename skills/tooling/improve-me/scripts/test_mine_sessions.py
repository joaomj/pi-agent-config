#!/usr/bin/env python3
"""Fixture test for mine_sessions.permission_decisions.

Run: python3 -m unittest discover -s skills/tooling/improve-me/scripts -p 'test_*.py'
(or directly: python3 skills/tooling/improve-me/scripts/test_mine_sessions.py)
"""

import importlib.util
import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("mine_sessions", HERE / "mine_sessions.py")
mine = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mine)


class PermissionDecisionsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.pi_home = Path(self.tmp.name)
        log = self.pi_home / "extensions/pi-permission-system/logs"
        log.mkdir(parents=True)
        self.now = datetime.now(timezone.utc)
        self.cutoff = self.now - timedelta(days=1)

        def row(days_ago, event, pattern, command):
            stamp = (self.now - timedelta(days=days_ago)).isoformat()
            return {"timestamp": stamp, "event": event, "matchedPattern": pattern,
                    "surface": "bash", "command": command}

        rows = [
            row(0, "permission_request.blocked", "gh auth token*", "gh auth token"),
            row(0, "permission_request.blocked", "gh auth token*", "gh auth token"),
            row(0, "permission_request.session_approved", "git push*", "git push origin main"),
            row(0, "permission_request.infrastructure_auto_allowed", "read /tmp/x", "cat /tmp/x"),
            # A waiting prompt is permission_prompts' input, not a decision.
            row(0, "permission_request.waiting", "git push*", "git push origin main"),
            # Outside the window: the cutoff must drop it.
            row(30, "permission_request.blocked", "gh auth token*", "gh auth token"),
        ]
        (log / "pi-permission-system-permission-review.jsonl").write_text(
            "".join(json.dumps(r) + "\n" for r in rows))

    def tearDown(self):
        self.tmp.cleanup()

    def test_counts_grouped_by_event_and_rule_within_window(self):
        decisions = mine.permission_decisions(self.pi_home, self.cutoff)
        got = {(d["event"], d["key"]): d["count"] for d in decisions}
        self.assertEqual(got, {
            ("permission_request.blocked", "gh auth token*"): 2,
            ("permission_request.session_approved", "git push*"): 1,
            ("permission_request.infrastructure_auto_allowed", "read /tmp/x"): 1,
        })
        blocked = [d for d in decisions if d["event"] == "permission_request.blocked"][0]
        self.assertEqual(blocked["examples"], ["gh auth token", "gh auth token"])


if __name__ == "__main__":
    unittest.main()
