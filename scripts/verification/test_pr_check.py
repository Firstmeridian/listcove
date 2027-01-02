"""Exercise the gate with zero-exit commands, without running a second full suite."""
from copy import deepcopy
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from scripts.verification import pr_check


def run(status="passed", retry=0):
    return dict(status=status, errors=[], retry=retry)


def spec(title, identifier, *tags):
    return dict(file=title.split(" › ")[0], line=27, id=identifier,
                title=title.split(" › ")[-1], tags=list(tags),
                tests=[dict(status="expected", expectedStatus="passed", results=[run()])])


def document():
    # Retain the actual historical titles and IDs. Synthetic additions exercise
    # the marker contract independently of the original file and line numbers.
    suites = []
    for title, identifier in pr_check.ui_baseline().items():
        *parents, leaf, _ = title.split(" › ")
        item = dict(title=leaf, specs=[spec(title, identifier)])
        for name in reversed(parents):
            item = dict(title=name, specs=[], suites=[item])
        suites.append(item)
    additions = [spec("moved.spec.mjs › renamed " + tag, tag, tag) for tag in pr_check.REQUIRED_UI]
    additions.append(spec("moved.spec.mjs › ordinary", "ordinary"))
    return dict(suites=[dict(title="moved.spec.mjs", specs=additions), *suites], errors=[])


def collect(browser):
    result = deepcopy(browser)

    def clear(suites):
        for suite in suites:
            clear(suite.get("suites", []))
            for item in suite["specs"]:
                for test in item["tests"]:
                    test.update(status="skipped", results=[])
    clear(result["suites"])
    return result


class ReportTests(unittest.TestCase):
    def gate(self, data, listed, expected):
        with tempfile.TemporaryDirectory() as out:
            summary = Path(out) / "summary.md"
            if listed is not None:
                (Path(out) / "list.json").write_text(json.dumps(listed), encoding="utf-8")
            result = subprocess.run(
                [sys.executable, str(Path(__file__).with_name("pr_check.py")), "ui",
                 sys.executable, "-c",
                 "import os, sys, pathlib; "
                 "pathlib.Path(os.environ['PLAYWRIGHT_JSON_OUTPUT_FILE']).write_bytes(sys.stdin.buffer.read())"],
                env=dict(os.environ, CHECK_DIR=out, PR_HEAD="probe", GITHUB_STEP_SUMMARY=str(summary)),
                input=json.dumps(data), capture_output=True, text=True,
            )
            self.assertEqual(result.returncode, expected, result.stderr)
            record = json.loads((Path(out) / "ui.json").read_text(encoding="utf-8"))
            self.assertEqual(record["exit_code"], 0)
            self.assertEqual(record["gate_exit_code"], expected)
            return record, summary.read_text(encoding="utf-8")

    def test_ordinary_results_cannot_turn_nonpasses_into_first_passes(self):
        data = document()
        listed = collect(data)
        case = data["suites"][0]["specs"][-1]["tests"][0]
        count = len(pr_check.ui_baseline()) + len(pr_check.REQUIRED_UI)
        for name, expectation, outcome, attempts in (
            ("pass", "passed", "expected", [run()]),
            ("xfail", "failed", "expected", [run("failed")]),
            ("xpass", "failed", "unexpected", [run()]),
            ("skip", "skipped", "skipped", [run("skipped")]),
            ("flaky", "passed", "flaky", [run("failed"), run(retry=1)]),
            ("retry only", "passed", "expected", [run(retry=1)]),
            ("no result", "passed", "expected", []),
            ("not run", "passed", "skipped", []),
            ("interrupted", "passed", "unexpected", [run("interrupted")]),
            ("timeout", "passed", "unexpected", [run("timedOut")]),
            ("error despite pass", "passed", "expected", [dict(run(), errors=[{}])]),
        ):
            with self.subTest(name=name):
                case.update(expectedStatus=expectation, status=outcome, results=attempts)
                record, _ = self.gate(data, listed, int(name != "pass"))
                self.assertEqual(record["passed"], count + int(name == "pass"))
                self.assertEqual(record["skipped"], int(name == "skip"))
                self.assertEqual(record["failed"], int(name not in ("pass", "skip")))
                self.assertEqual(record["retries"], int(name in ("flaky", "retry only")))
                self.assertEqual(record["expectations"][expectation], 1 + count * (expectation == "passed"))
                self.assertEqual(sum(record["attempts"].values()), count + len(attempts))
                final = attempts[-1]["status"] if attempts else "missing"
                self.assertEqual(record["final"][final], 1 + count * (final == "passed"))
                if name == "flaky":
                    self.assertEqual(record["attempts"], {"passed": count + 1, "failed": 1})
                    self.assertEqual(record["initial"], {"passed": count, "failed": 1})

    def test_required_cases_need_one_real_pass_each(self):
        tag = pr_check.REQUIRED_UI[0]
        for change, reason in (
            ("rename", None), ("missing", "missing"), ("duplicate", "collected 2 times"),
            ("combined", "separate test"), ("skip", "skipped"), ("xfail", "not expected"),
            ("retry", "without retries"), ("retry_only", "without retries"),
            ("wrong_result", "did not pass"),
        ):
            with self.subTest(change=change):
                data = document()
                specs = data["suites"][0]["specs"]
                case = specs[0]["tests"][0]
                if change == "missing":
                    specs.pop(0)
                elif change == "duplicate":
                    specs.append(spec("moved.spec.mjs › duplicate", "second", tag))
                elif change == "combined":
                    specs[0]["tags"].extend(specs.pop(1)["tags"])
                elif change == "skip":
                    case.update(status="skipped", expectedStatus="skipped", results=[run("skipped")])
                elif change == "xfail":
                    case.update(expectedStatus="failed", results=[run("failed")])
                elif change == "retry":
                    case.update(status="flaky", results=[run("failed"), run(retry=1)])
                elif change == "retry_only":
                    case["results"][0]["retry"] = 1
                elif change == "wrong_result":
                    case["results"][0]["status"] = "failed"
                record, summary = self.gate(data, collect(data), int(reason is not None))
                if reason is None:
                    self.assertEqual(record["required_errors"], {})
                    self.assertEqual(record["required"][tag], [f"moved.spec.mjs:27 renamed {tag}"])
                else:
                    self.assertIn(reason, record["required_errors"][tag])
                    self.assertIn(f"@{tag}", summary)
                    if change in ("missing", "duplicate", "skip"):
                        self.assertEqual(record["failed"], 0)
                    if change == "xfail":
                        self.assertEqual(record["failed"], 1)

    def test_collection_must_cover_the_baseline_and_equal_the_execution(self):
        self.assertEqual(len(pr_check.ui_baseline()), 759)
        for change in ("order", "missing list", "lost", "added", "replaced", "renamed", "tags",
                       "duplicate id", "duplicate title", "list errors", "run errors", "lost in both"):
            with self.subTest(change=change):
                data = document()
                if change == "lost in both":
                    data["suites"].pop()
                    data["suites"][0]["specs"].append(spec("moved.spec.mjs › replacement", "replacement"))
                listed = collect(data)
                specs = data["suites"][0]["specs"]
                if change == "order":
                    data["suites"].reverse()
                elif change == "missing list":
                    listed = None
                elif change == "lost":
                    specs.pop()
                elif change == "added":
                    specs.append(spec("moved.spec.mjs › extra", "extra"))
                elif change == "replaced":
                    specs[-1]["id"] = "other"
                elif change == "renamed":
                    specs[-1]["title"] = "other"
                elif change == "tags":
                    specs[0]["tags"], specs[1]["tags"] = specs[1]["tags"], specs[0]["tags"]
                elif change == "duplicate id":
                    specs.append(spec("moved.spec.mjs › extra", "ordinary"))
                elif change == "duplicate title":
                    specs.append(spec("moved.spec.mjs › ordinary", "extra"))
                elif change == "list errors":
                    listed["errors"] = [{}]
                elif change == "run errors":
                    data["errors"] = [{}]
                record, _ = self.gate(data, listed, int(change != "order"))
                if change == "order":
                    self.assertEqual(record["collection"]["historical"], 759)
                    self.assertEqual(record["collection"]["listed"], record["collected"])
                else:
                    self.assertIn("report_error", record)

    def test_malformed_attempt_cannot_pass(self):
        for results in (None, [None], [dict(run(), status="invalid")], [{"status": "passed"}]):
            with self.subTest(results=results):
                data = document()
                data["suites"][0]["specs"][-1]["tests"][0]["results"] = results
                with self.assertRaises(ValueError):
                    pr_check.report("ui", "", data)

    def test_rust_allows_ignored_cases_without_calling_them_passes(self):
        result = pr_check.report("rust", "test result: ok. 3 passed; 0 failed; 2 ignored;", None)
        self.assertEqual((result["passed"], result["skipped"]), (3, 2))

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
