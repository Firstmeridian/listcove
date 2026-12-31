"""Run one PR suite and retain its real command, case counts, timing and failures."""
from collections import Counter
import hashlib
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


def browser_cases(groups, parents=()):
    for group in groups:
        scope = (*parents, group["title"])
        yield from browser_cases(group.get("suites", []), scope)
        for spec in group["specs"]:
            title = " › ".join((*scope, spec["title"]))
            name = f"{spec['file']}:{spec['line']} {spec['title']}"
            if not spec["tests"]:
                raise ValueError(f"Missing Playwright test for {name}")
            for test in spec["tests"]:
                yield name, title, spec["id"], tuple(sorted(spec.get("tags", []))), test


def signature(rows):
    text = "".join(f"{title}\t{rows[title]}\n" for title in sorted(rows))
    return hashlib.sha256(text.encode()).hexdigest()


def ui_baseline():
    # Reuse the committed evidence for 722 + 36 tests. Only the final
    # long-step case from 73d7229 was added after those receipts.
    root = Path(__file__).resolve().parents[2] / "docs/verification/receipts"
    rows = json.loads((root / "list-targets-macos.json").read_text(encoding="utf-8"))["collection"]["passed_once"]
    added = json.loads((root / "target-audit-macos.json").read_text(encoding="utf-8"))["ui"]["controls"]
    rows.update({title: item["id"] for title, item in added.items()})
    rows["row-identity.spec.mjs › 同名步骤含长编号时复选框和移除按钮仍在同一行"] = "45ac86ffeb431aea8301-17b21074aebcce95e41d"
    if signature(rows) != "858454c2b286cdace2880c13406f95cad12a3f58bd081863d8f514b852d5a101":
        raise ValueError("Historical UI manifest differs from 73d7229")
    return rows


def collection(listed, browser):
    def index(doc, listing):
        if doc["errors"] != []:
            raise ValueError("Playwright reported a collection or execution error")
        result = {}
        ids = set()
        for name, title, identifier, tags, test in browser_cases(doc["suites"]):
            if not identifier or identifier in ids or title in result:
                raise ValueError(f"Missing or duplicate UI identity for {name}")
            if listing and (test["results"] or test["expectedStatus"] != "passed"):
                raise ValueError(f"Expected an unexecuted pass obligation in --list for {name}")
            result[title] = (identifier, tags)
            ids.add(identifier)
        return result

    expected = index(listed, True)
    actual = index(browser, False)
    if actual != expected:
        changed = sorted(title for title in actual.keys() | expected.keys()
                         if actual.get(title) != expected.get(title))
        raise ValueError(f"{len(changed)} discrepancies between --list and execution: {changed[:3]}")
    baseline = ui_baseline()
    rows = {title: value[0] for title, value in expected.items()}
    lost = sorted(title for title, identifier in baseline.items() if rows.get(title) != identifier)
    if lost:
        raise ValueError(f"{len(lost)} historical UI cases lost or changed: {lost[:3]}")
    return dict(listed=len(rows), historical=len(baseline), titles_and_ids_sha256=signature(rows))


def nonpass(test):
    attempts = test["results"]
    if test["status"] == "skipped" and len(attempts) == 1 and attempts[0]["status"] == "skipped":
        return "skipped"
    if test["expectedStatus"] != "passed":
        return "not expected to pass"
    if len(attempts) != 1 or attempts[0]["retry"] != 0:
        return "expected one initial attempt without retries"
    attempt = attempts[0]
    if (test["status"] != "expected" or attempt["status"] != "passed"
            or attempt.get("error") or attempt.get("errors") != []):
        return "did not pass"
    return None


def ui_report(browser):
    # Playwright's "expected" outcome includes test.fail() with a real
    # failure. Account from individual attempts, including unfinished cases.
    found = {tag: [] for tag in REQUIRED_UI}
    errors, failures = {}, []
    expectations, attempts, initial, final = Counter(), Counter(), Counter(), Counter()
    skipped = retries = passed = 0
    for name, _, _, tags, test in browser_cases(browser["suites"]):
        runs = test["results"]
        if (test["status"] not in ("expected", "unexpected", "flaky", "skipped")
                or test["expectedStatus"] not in ("passed", "skipped", "failed")
                or not isinstance(runs, list)):
            raise ValueError(f"Unrecognized Playwright outcome for {name}")
        expectations[test["expectedStatus"]] += 1
        for run in runs:
            if (not isinstance(run, dict) or type(run.get("retry")) is not int or run["retry"] < 0
                    or run.get("status") not in ("passed", "failed", "timedOut", "skipped", "interrupted")):
                raise ValueError(f"Malformed Playwright attempt for {name}")
            retries += int(run["retry"] > 0)
            attempts[run["status"]] += 1
        initial[runs[0]["status"] if runs and runs[0]["retry"] == 0 else "missing"] += 1
        final[runs[-1]["status"] if runs else "missing"] += 1

        reason = nonpass(test)
        if reason == "skipped":
            skipped += 1
        elif reason:
            failures.append(name)
        else:
            passed += 1
        required = [tag for tag in tags if tag.startswith("required-")]
        for tag in required:
            if tag not in found:
                errors[tag] = "unrecognized required marker"
                continue
            found[tag].append(name)
            if len(required) != 1:
                errors[tag] = "each required scenario needs a separate test"
            elif reason:
                errors[tag] = reason
    for tag, names in found.items():
        if not names:
            errors[tag] = "missing"
        elif len(names) > 1:
            errors[tag] = f"collected {len(names)} times"
    return dict(collected=sum(expectations.values()), passed=passed, failed=len(failures), skipped=skipped,
                retries=retries, failures=failures, required=found, required_errors=errors,
                expectations=expectations, attempts=attempts, initial=initial, final=final)


def report(suite, log, browser):
    if suite == "ui":
        result = ui_report(browser)
    else:
        total, passed, failed, skipped, names = parse_text(suite, log)
        result = dict(collected=total, passed=passed, failed=failed, skipped=skipped,
                      retries=0, failures=names)
    counts = [result[key] for key in ("passed", "failed", "skipped")]
    if result["collected"] < 1 or min(counts) < 0 or result["collected"] != sum(counts):
        raise ValueError(f"Incomplete {suite} test counts")
    return result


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
        if suite == "ui":
            listed = json.loads((out / "list.json").read_text(encoding="utf-8"))
            result["collection"] = collection(listed, browser)
        if result["skipped"] == result["collected"]:
            result["report_error"] = "All tests were skipped"
    except (ValueError, KeyError, TypeError, OSError, IndexError) as exc:
        result["report_error"] = str(exc)
    # A failing command always fails. Only the UI requires the full list and
    # zero skips (the ordinary Rust job intentionally leaves ignored tests).
    result["gate_exit_code"] = int(bool(
        process.returncode or "report_error" in result or result.get("failed") or result.get("required_errors")
        or (suite == "ui" and (result.get("skipped") or result.get("retries")))
    ))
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
                if suite == "ui":
                    print("\nUI passes require one initial successful attempt with a pass expectation.", file=file)
                    for key in ("expectations", "attempts", "initial", "final"):
                        print(f"\n{key.title()} `{json.dumps(result[key])}`", file=file)
                    if info := result.get("collection"):
                        print(f"\nMatched {info['listed']} listed tests, including {info['historical']} historical.", file=file)
                for name in result["failures"][:20]:
                    print(f"\n- `{name}`", file=file)
                for tag, reason in result.get("required_errors", {}).items():
                    print(f"\n- `@{tag}` {reason}", file=file)
            if "report_error" in result:
                print(f"\nIncomplete run. See `{suite}.json` and `{suite}.log`.", file=file)
    sys.exit(result["gate_exit_code"])


if __name__ == "__main__":
    main(*sys.argv[1:])
