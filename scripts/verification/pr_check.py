"""Run one PR suite and retain its real command, case counts, timing and failures."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time


# The JSON reporter strips the leading '@'. Keep these six obligations
# independent of collection, filenames, titles and the total suite size.
REQUIRED_UI = (
    "required-review-pending", "required-unassigned-write",
    "required-client-retry", "required-client-namesake",
    "required-workspace-reject", "required-workspace-allow",
)


def parse_text(suite, log):
    if suite == "python":
        total = int(re.search(r"^Ran (\d+) tests? in ", log, re.M)[1])
        counts = dict(re.findall(r"(unexpected successes|\w+)=(\d+)", log.splitlines()[-1]))
        failures = sum(int(counts.get(key, 0)) for key in ("failures", "errors", "unexpected successes"))
        skipped = int(counts.get("skipped", 0))
        names = re.findall(r"^(?:FAIL|ERROR): (.+)$", log, re.M)
        return total, total - failures - skipped, failures, skipped, names
    if suite == "rust":
        runs = re.findall(r"^test result: \S+ (\d+) passed; (\d+) failed; (\d+) ignored;", log, re.M)
        passed, failed, skipped = (sum(map(int, column)) for column in zip(*runs))
        names = re.findall(r"^test (.+) \.\.\. FAILED$", log, re.M)
        return passed + failed + skipped, passed, failed, skipped, names
    if suite == "detail":
        counts = {k: int(n) for k, n in re.findall(r"^[ℹ#] (\w+) (\d+)$", log, re.M)}
        failed = counts["fail"] + counts["cancelled"]
        skipped = counts["skipped"] + counts["todo"]
        names = re.findall(r"^(?:✖ |not ok \d+ - )(?!failing tests:)(.+?)(?: \([\d.]+ms\))?$", log, re.M)
        return counts["tests"], counts["pass"], failed, skipped, list(dict.fromkeys(names))
    raise ValueError(suite)


def browser_cases(groups):
    for group in groups:
        yield from browser_cases(group.get("suites", []))
        for spec in group["specs"]:
            for test in spec["tests"]:
                yield f"{spec['file']}:{spec['line']} {spec['title']}", spec.get("tags", []), test


def check_required(cases):
    found = {tag: [] for tag in REQUIRED_UI}
    errors = {}
    for name, tags, test in cases:
        required = [tag for tag in tags if tag in found]
        for tag in required:
            found[tag].append(name)
            attempts = test["results"]
            if len(required) != 1:
                errors[tag] = "each required scenario needs a separate test"
            elif test["status"] == "skipped":
                errors[tag] = "skipped"
            elif test.get("expectedStatus") != "passed":
                errors[tag] = "not expected to pass"
            elif len(attempts) != 1 or attempts[0].get("retry") != 0:
                errors[tag] = "expected one initial attempt without retries"
            elif test["status"] != "expected" or attempts[0].get("status") != "passed":
                errors[tag] = "did not pass"
    for tag, names in found.items():
        if not names:
            errors[tag] = "missing"
        elif len(names) > 1:
            errors[tag] = f"collected {len(names)} times"
    return dict(required=found, required_errors=errors)


def report(suite, log, browser):
    retries = 0
    checks = {}
    if suite == "ui":
        cases = list(browser_cases(browser["suites"]))
        total = len(cases)
        for name, _, test in cases:
            status = test["status"]
            if status not in ("expected", "unexpected", "flaky", "skipped"):
                raise ValueError(f"Unrecognized Playwright status for {name}")
            if not isinstance(test["results"], list) or (status != "skipped" and not test["results"]):
                raise ValueError(f"Missing Playwright results for {name}")
            if not all(isinstance(attempt, dict) for attempt in test["results"]):
                raise ValueError(f"Malformed Playwright attempt for {name}")
        checks = check_required(cases)
        retries = sum(max(0, len(test["results"]) - 1) for _, _, test in cases)
        skipped = sum(test["status"] == "skipped" for _, _, test in cases)
        # A missing or duplicate tag fails the gate separately; do not
        # report clean executions as failed assertions. A required xfail
        # with an actual failure must not inflate the pass count either.
        names = [
            name for name, tags, test in cases
            if test["status"] in ("unexpected", "flaky")
            or (test["status"] == "expected"
                and any(tag in checks["required_errors"] for tag in tags)
                and test["results"][-1].get("status") != "passed")
        ]
        failed = len(names)
        passed = total - failed - skipped
    else:
        total, passed, failed, skipped, names = parse_text(suite, log)
    if total < 1 or min(passed, failed, skipped) < 0 or total != passed + failed + skipped:
        raise ValueError(f"Incomplete {suite} test counts")
    return dict(collected=total, passed=passed, failed=failed, skipped=skipped,
                retries=retries, failures=names, **checks)


def main(suite, *command):
    out = Path(os.environ["CHECK_DIR"]).resolve()
    out.mkdir(parents=True, exist_ok=True)
    head = os.environ["PR_HEAD"]
    checkout = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    raw = out / "playwright.json"
    env = dict(os.environ)
    if suite == "ui":
        if raw.exists():
            raise FileExistsError(f"Use a fresh report directory: {raw}")
        env["PLAYWRIGHT_JSON_OUTPUT_FILE"] = str(raw)
    print(suite, head, checkout, *command, flush=True)
    start = time.monotonic()
    # Pass through stdout and stderr together so the console and retained
    # log show the same failure, including build or browser launch errors.
    path = out / f"{suite}.log"
    with path.open("x", encoding="utf-8") as output, subprocess.Popen(
        command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, text=True
    ) as process:
        for line in process.stdout:
            print(line, end="", flush=True)
            output.write(line)
    elapsed = round(time.monotonic() - start, 3)
    result = dict(suite=suite, head=head, checkout=checkout, command=command,
                  seconds=elapsed, exit_code=process.returncode)
    log = path.read_text(encoding="utf-8")
    try:
        browser = json.loads(raw.read_text(encoding="utf-8")) if suite == "ui" else None
        result.update(report(suite, log, browser))
        if result["skipped"] == result["collected"]:
            result["report_error"] = "All tests were skipped"
    except (ValueError, KeyError, TypeError, OSError, IndexError) as exc:
        result["report_error"] = str(exc)
    (out / f"{suite}.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n",
                                      encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False))
    if summary := os.getenv("GITHUB_STEP_SUMMARY"):
        with open(summary, "a", encoding="utf-8") as file:
            print(f"### {suite} · {elapsed}s\n\nHead `{head}` · tested `{checkout}`\n", file=file)
            if "collected" in result:
                print("| Collected | Passed | Failed | Skipped | Retries |", file=file)
                print("|---:|---:|---:|---:|---:|", file=file)
                print("| {collected} | {passed} | {failed} | {skipped} | {retries} |".format(**result), file=file)
                for name in result["failures"][:20]:
                    print(f"\n- `{name}`", file=file)
                for tag, reason in result.get("required_errors", {}).items():
                    print(f"\n- `@{tag}` {reason}", file=file)
            if "report_error" in result:
                print(f"\nIncomplete run. See `{suite}.json` and `{suite}.log`.", file=file)
    # Never turn a failing process or an empty suite into a green check.
    if process.returncode or "report_error" in result or result.get("failed") or result.get("required_errors"):
        sys.exit(1)


if __name__ == "__main__":
    main(*sys.argv[1:])
