"""Verify the pull request gate without invoking a second browser or Rust suite."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from scripts.verification.pr_check import REQUIRED_UI, report


def browser(*cases):
    spec = {"file": "detail.spec.mjs", "line": 27, "title": "Retry", "tests": [
        {"status": status, "results": [{}] * attempts} for status, attempts in cases
    ]}
    return {"suites": [{"specs": [], "suites": [{"specs": [spec]}]}]}


def required_spec(tag):
    return {"file": "moved.spec.mjs", "line": 99, "title": f"renamed {tag}", "tags": [tag],
            "tests": [{"status": "expected", "expectedStatus": "passed",
                       "results": [{"status": "passed", "retry": 0}]}]}


class ReportTests(unittest.TestCase):
    def test_playwright_case_counts_include_retries_and_name_failures(self):
        run = browser(("expected", 1), ("skipped", 0), ("flaky", 2), ("unexpected", 1))
        self.assertEqual(report("ui", "", run), dict(
            collected=4, passed=1, skipped=1, failed=2, retries=1,
            failures=["detail.spec.mjs:27 Retry"] * 2,
            required={tag: [] for tag in REQUIRED_UI},
            required_errors={tag: "missing" for tag in REQUIRED_UI},
        ))

    def test_required_cases_need_one_real_pass_each(self):
        # The child process always exits successfully. Only the report
        # distinguishes these runs, including an omitted or skipped case.
        tag = REQUIRED_UI[0]
        for change, reason in (
            ("rename", None), ("missing", "missing"), ("duplicate", "collected 2 times"),
            ("combined", "separate test"), ("skip", "skipped"), ("xfail", "not expected"),
            ("retry", "without retries"), ("retry_only", "without retries"),
            ("wrong_result", "did not pass"),
        ):
            with self.subTest(change=change), tempfile.TemporaryDirectory() as out:
                data = browser(("skipped", 0))
                specs = data["suites"][0]["specs"]
                specs.extend(map(required_spec, REQUIRED_UI))
                case = specs[0]["tests"][0]
                if change == "missing":
                    specs.pop(0)
                elif change == "duplicate":
                    specs.append(required_spec(tag))
                elif change == "combined":
                    specs[0]["tags"].extend(specs.pop(1)["tags"])
                elif change == "skip":
                    case.update(status="skipped", expectedStatus="skipped", results=[])
                elif change == "xfail":
                    case.update(expectedStatus="failed")
                    case["results"][0]["status"] = "failed"
                elif change == "retry":
                    case.update(status="flaky", results=[
                        {"status": "failed", "retry": 0}, {"status": "passed", "retry": 1}])
                elif change == "retry_only":
                    case["results"][0]["retry"] = 1
                elif change == "wrong_result":
                    case["results"][0]["status"] = "failed"
                summary = Path(out) / "summary.md"
                result = subprocess.run(
                    [sys.executable, str(Path(__file__).with_name("pr_check.py")), "ui",
                     sys.executable, "-c",
                     "import os, sys, pathlib; "
                     "pathlib.Path(os.environ['PLAYWRIGHT_JSON_OUTPUT_FILE']).write_text(sys.stdin.read())"],
                    env=dict(os.environ, CHECK_DIR=out, PR_HEAD="probe", GITHUB_STEP_SUMMARY=str(summary)),
                    input=json.dumps(data), capture_output=True, text=True,
                )
                self.assertEqual(result.returncode, int(reason is not None), result.stderr)
                record = json.loads((Path(out) / "ui.json").read_text(encoding="utf-8"))
                self.assertEqual(record["exit_code"], 0)
                if reason is None:
                    self.assertEqual(record["required_errors"], {})
                    self.assertEqual(record["skipped"], 1)
                    self.assertEqual(record["required"][tag], [f"moved.spec.mjs:99 renamed {tag}"])
                else:
                    self.assertIn(reason, record["required_errors"][tag])
                    self.assertIn(f"@{tag}", summary.read_text(encoding="utf-8"))
                    if change in ("missing", "duplicate", "skip"):
                        self.assertEqual(record["failed"], 0)
                    if change == "xfail":
                        self.assertEqual(record["failed"], 1)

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
