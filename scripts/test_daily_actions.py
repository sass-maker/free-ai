"""Synthetic fixtures only. Never load the production binding or credentials."""
import runpy
import sqlite3
import unittest
from datetime import datetime
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

module = runpy.run_path(str(Path(__file__).with_name("daily_actions.py")))
report = module["report"]
endpoint = "https://health.sassmaker.com/v1/fleet/daily-actions"
clock = datetime.fromisoformat("2026-12-28T00:00:00Z")


class DailyActionsTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.executescript(Path('migrations/0005_project_analytics.sql').read_text())
        self.env = {
            "CLOUDFLARE_ACCOUNT_ID": "a" * 32,
            "CLOUDFLARE_API_TOKEN": "query-only",
            "ACTIONS_ID_TOKEN_REQUEST_URL": "https://pipelines.actions.githubusercontent.com/token?v=2",
            "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "id-only",
        }
        self.bindings = [{"binding": "GATEWAY_DB", "database_id": "b" * 32}]
        self.calls = []

    def send(self, url, token, body=None):
        self.calls.append((url, token, body))
        if len(self.calls) == 1:
            self.assertEqual(urlsplit(url).hostname, "api.cloudflare.com")
            self.assertEqual(token, "query-only")
            rows = self.db.execute(body["sql"], body["params"]).fetchall()
            self.assertEqual(len(rows), 1)
            return {"success": True, "result": [
                {"success": True, "results": [{"total": rows[0][0]}]}
            ]}
        if len(self.calls) == 2:
            self.assertEqual(token, "id-only")
            self.assertEqual(parse_qs(urlsplit(url).query), {"v": ["2"], "audience": [endpoint]})
            self.assertIsNone(body)
            return {"value": "receiver-only"}
        self.assertEqual(url, endpoint)
        self.assertEqual(token, "receiver-only")

    def run_report(self):
        report(clock, self.env, self.bindings, self.send)

    def test_utc_day_sums_only_successes_across_projects(self):
        self.db.executescript("""
          INSERT INTO project_analytics VALUES
          ('one','2026-12-26','','',10,10,0),
          ('one','2026-12-27','','',5,2,3),
          ('two','2026-12-27','','',3,3,0),
          ('two','2026-12-28','','',4,4,0);
        """)
        self.run_report()
        self.assertEqual(len(self.calls), 3)
        self.assertEqual(self.calls[-1][2], {"date": "2026-12-27", "count": 5})

    def test_overflow_never_reports_partial_or_zero(self):
        self.db.executemany("INSERT INTO project_analytics VALUES (?,'2026-12-27','','',1,0,1)",
                            [(str(i),) for i in range(10000)])
        self.run_report()
        self.assertEqual(self.calls[-1][2]["count"], 0)
        self.calls.clear()
        self.db.execute("INSERT INTO project_analytics VALUES ('extra','2026-12-27','','',1,1,0)")
        with self.assertRaises(module["ReadLimitExceeded"]):
            self.run_report()
        self.assertEqual(len(self.calls), 1)

    def test_absent_or_inconsistent_day_is_unknown(self):
        with self.assertRaises(ValueError):
            self.run_report()
        self.assertEqual(len(self.calls), 1)
        self.calls.clear()
        self.db.execute("INSERT INTO project_analytics VALUES ('one','2026-12-27','','',1,2,0)")
        with self.assertRaises(ValueError):
            self.run_report()
        self.assertEqual(len(self.calls), 1)

    def test_wrong_identity_host_is_rejected(self):
        self.db.execute("INSERT INTO project_analytics VALUES ('one','2026-12-27','','',1,1,0)")
        self.env["ACTIONS_ID_TOKEN_REQUEST_URL"] = "https://actions.githubusercontent.com.invalid"
        with self.assertRaises(ValueError):
            self.run_report()
        self.assertEqual(len(self.calls), 1)


if __name__ == "__main__":
    unittest.main()
