"""Measure the local desktop read path on synthetic macOS workspaces.

python3 scripts/verification/list_directory.py NEW_DRIVER [--baseline OLD_DRIVER]
Use the same Cargo profile. The optional baseline is the pre-qualifier driver.
"""
import argparse
import json
import resource
import tempfile
import time
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

from detail_projection import digest, host


def fixture(driver, root, size):
    with host(driver, root) as call:
        groups = [call("create_group", {"name": name}) for name in ("Home", "Work")]
        lists, expected = [], {}
        for i in range(size):
            group = groups[i % 2]
            name = f"Pair {i // 4}" if i % 4 < 2 else f"Solo {i}"
            row = call("create_list", {"name": name, "group_id": group["id"]})
            lists.append(row["id"])
            if i % 4 < 2:
                expected[row["id"]] = {"group_id": group["id"], "label": f"{group['name']} / {name}"}
        tasks = [{"title": f"Review {i}", "list_id": key} for i in range(5) for key in lists]
        for i in range(0, len(tasks), 50):
            call("create_tasks", {"tasks": tasks[i:i + 50]})
        meta = call("workspace_meta", {})
        for row in meta["lists"]:
            row.pop("qualifiers", None)
        return meta, expected


def sample(driver, root, version, original, expected):
    # Only one native child in this fresh worker, including startup and teardown.
    qualified = version == "new"
    query = {"view": "all", "timezone": "UTC", "today": "2026-12-01"}
    owner = {"expected_" + k: original[k] for k in ("workspace_id", "writer_id")}
    samples = []
    with host(driver, root) as call:
        for _ in range(4):
            start = time.perf_counter_ns()
            meta = call("workspace_meta", {})
            catalog = {row["id"]: row for row in meta["lists"]}
            for key, row in catalog.items():
                info = row.pop("qualifiers", {})
                wanted = expected.get(key) if qualified else None
                assert info == ({"zh-CN": wanted, "en": wanted} if wanted else {})
            assert meta == original
            rows = call("search_tasks", {**owner, **query})["tasks"]
            assert len(rows) == len({r["id"] for r in rows}) == 5 * (len(catalog) - 1)
            projected = time.perf_counter_ns()
            for row in rows:
                key = row["list_id"]
                current = catalog[key]
                args = {**owner, "id": row["id"]}
                detail = {**args, "include_list": True, "timezone": "UTC"}
                if qualified:
                    detail["include_list_revision"] = True
                task = call("get_task", detail)
                assert task["id"] == row["id"] and task["version"] == row["version"]
                label = {k: current[k] for k in ("id", "name", "version")}
                if qualified:
                    label["observed_at"] = original["revision"]
                item = {"name": current["name"]}
                if qualified and key in expected:
                    label["qualifiers"] = {"zh-CN": expected[key], "en": expected[key]}
                    item["qualifier"] = expected[key]
                assert task["active_list"] == label
                if qualified:
                    args["expected_lists"] = {"lang": "en", "items": {key: item}}
                assert call("check_task_selection", {
                    **args, "expected_version": row["version"], "expected_query": query,
                    "expected_list_name": current["name"],
                }) is None
            end = time.perf_counter_ns()
            samples.append([round((projected-start)/1e6, 3), round((end-projected)/1e6, 3)])
        assert call("workspace_meta", {})["revision"] == original["revision"]
    usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    return {"version": version, "lists_excluding_inbox": len(catalog)-1, "tasks": len(rows),
            "qualified": len(expected) if qualified else 0, "rounds_ms": samples,
            "cpu_ms": round((usage.ru_utime+usage.ru_stime)*1000, 3), "maxrss": usage.ru_maxrss}


def main():
    if not __debug__:
        raise RuntimeError("Assertions must be enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("new", type=Path)
    parser.add_argument("--baseline", type=Path, dest="old")
    drivers = {k: p.resolve(strict=True) for k, p in vars(parser.parse_args()).items() if p}
    hashes = {k: digest(p) for k, p in drivers.items()}
    if len(set(hashes.values())) != len(drivers):
        parser.error("Expected distinct baseline and candidate drivers")
    results = []
    for size in (12, 40, 100):
        with tempfile.TemporaryDirectory(prefix="listcove-labels-") as root:
            data = fixture(drivers.get("old", drivers["new"]), root, size)
            for version in ("old", "new", "new", "old"):
                if version in drivers:
                    with ProcessPoolExecutor(1) as worker:
                        results.append(worker.submit(sample, drivers[version], root, version, *data).result())
    assert hashes == {k: digest(p) for k, p in drivers.items()}
    print(json.dumps({"driver_sha256": hashes, "rounds_ms": ["catalog_search", "detail_selection"],
                      "samples": results}, indent=2))


if __name__ == "__main__":
    main()
