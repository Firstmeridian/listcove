"""Verify the pull request gate without invoking a second browser or Rust suite."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from scripts.verification.pr_check import report


def browser(*cases):
    spec = {"file": "detail.spec.mjs", "line": 27, "title": "Retry", "tests": [
        {"status": status, "results": [{}] * attempts} for status, attempts in cases
    ]}
    return {"suites": [{"specs": [], "suites": [{"specs": [spec]}]}]}


class ReportTests(unittest.TestCase):
    def test_playwright_case_counts_include_retries_and_name_failures(self):
        run = browser(("expected", 1), ("skipped", 0), ("flaky", 2), ("unexpected", 1))
        self.assertEqual(report("ui", "", run), dict(
            collected=4, passed=1, skipped=1, failed=2, retries=1,
            failures=["detail.spec.mjs:27 Retry"] * 2,
        ))

    def test_missing_execution_is_not_a_pass(self):
        for run in (browser(), browser(("invalid", 1)), browser(("expected", 0))):
            with self.subTest(run=run), self.assertRaises(ValueError):
                report("ui", "", run)

    def test_empty_and_failed_commands_cannot_pass_with_plausible_output(self):
        for count, status in ((0, 0), (1, 1), (1, 0)):
            with self.subTest(count=count, status=status), tempfile.TemporaryDirectory() as out:
                command = f"print('Ran 1 test in 0.01s\\nOK (skipped={1-count})'); exit({status})"
                result = subprocess.run(
                    [sys.executable, str(Path(__file__).with_name("pr_check.py")), "python",
                     sys.executable, "-c", command],
                    env=dict(os.environ, CHECK_DIR=out, PR_HEAD="probe", GITHUB_STEP_SUMMARY=""),
                    capture_output=True, text=True,
                )
                self.assertEqual(result.returncode, int(not count or status), result.stderr)
                record = json.loads((Path(out) / "python.json").read_text(encoding="utf-8"))
                self.assertEqual((record["passed"], record["exit_code"]), (count, status))
                self.assertEqual("report_error" in record, not count)
