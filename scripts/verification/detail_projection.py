"""Compare get_task over stdio on the same isolated workspace.

Build form_driver at a42c59a and at the candidate using the same Cargo profile.
Keep the two binaries separate, then run
    python3 scripts/verification/detail_projection.py OLD_DRIVER NEW_DRIVER
"""
import argparse
import hashlib
import json
import platform
import subprocess
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from statistics import median


def digest(path):
    result = hashlib.sha256()
    with path.open("rb") as binary:
        for chunk in iter(lambda: binary.read(1024 * 1024), b""):
            result.update(chunk)
    return result.hexdigest()


@contextmanager
def host(driver, workspace):
    process = subprocess.Popen([driver, workspace], encoding="utf-8",
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def call(op, args, *, desktop=False):
        process.stdin.write(json.dumps({"op": op, "input": args, "desktop": desktop}) + "\n")
        process.stdin.flush()
        reply = json.loads(process.stdout.readline())
        if "ok" not in reply:
            raise RuntimeError(f"{driver.name} {op} failed: {reply}")
        return reply["ok"]

    timeout = threading.Timer(120, process.kill)
    timeout.start()
    try:
        with process:
            yield call
    finally:
        timeout.cancel()
    if process.returncode:
        raise RuntimeError(f"{driver.name} exited with {process.returncode}")


def compare(drivers, workspace, size):
    with host(drivers["old"], workspace) as call:
        full = call("save_task", {"task": {"title": "All"},
                                  "new_tags": [{"name": str(i)} for i in range(size)]})
        one = call("save_task", {"task": {"title": "One", "tag_ids": full["tag_ids"][:1]}})
        empty = call("save_task", {"task": {"title": "None"}})
        meta = call("workspace_meta", {})
    inbox, = meta["lists"]
    active = {key: inbox[key] for key in ("id", "name", "version")}
    tasks = {0: empty, 1: one, size: full}
    if (len(meta["tags"]) != size or full["tag_ids"] != [tag["id"] for tag in meta["tags"]]
            or any(len(row["tag_ids"]) != k for k, row in tasks.items())):
        raise RuntimeError("Unexpected fixture size")

    samples = {k: {"old": [], "new": []} for k in tasks}
    for version in ("old", "new", "new", "old"):
        with host(drivers[version], workspace) as call:
            for count, task in tasks.items():
                args = {"id": task["id"], "timezone": "Asia/Hong_Kong", "include_list": True}
                # All fixture categories are live. Check every field and tag order
                # against the original writes, including during the warmup.
                expected = dict(task, editor_times={"timezone": args["timezone"]})
                if version == "new":
                    expected["active_list"] = active
                for run in range(4):
                    start = time.perf_counter_ns()
                    detail = call("get_task", args)
                    elapsed = time.perf_counter_ns() - start
                    if detail != expected:
                        raise RuntimeError(f"{version} detail mismatch for {count}/{size} tags")
                    if run:
                        samples[count][version].append(elapsed)
            if call("workspace_meta", {}) != meta:
                raise RuntimeError(f"{version} changed workspace metadata or revision")
    rows = []
    for count, pair in samples.items():
        row = {"catalog_tags": size, "task_tags": count}
        for version, times in pair.items():
            row[version] = {"median_us": round(median(times) / 1000, 2),
                            "samples_us": [t / 1000 for t in times]}
        rows.append(row)
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("old", type=Path)
    parser.add_argument("new", type=Path)
    args = parser.parse_args()
    drivers = {k: path.resolve(strict=True) for k, path in vars(args).items()}
    hashes = {k: digest(path) for k, path in drivers.items()}
    if hashes["old"] == hashes["new"]:
        parser.error("Expected distinct baseline and candidate drivers")
    rows = []
    for size in (8, 128, 512, 1024):
        with tempfile.TemporaryDirectory(prefix="listcove-detail-") as directory:
            rows.extend(compare(drivers, Path(directory), size))
    if hashes != {k: digest(path) for k, path in drivers.items()}:
        raise RuntimeError("A driver changed during the comparison")
    print(json.dumps({"platform": platform.platform(), "driver_sha256": hashes,
                      "order": "old, new, new, old", "warmups_per_task_per_process": 1,
                      "rows": rows}, indent=2))


if __name__ == "__main__":
    main()
