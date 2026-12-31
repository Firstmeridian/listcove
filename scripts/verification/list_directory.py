"""Measure the local desktop read path on synthetic macOS workspaces.

python3 scripts/verification/list_directory.py NEW_DRIVER [--baseline OLD_DRIVER]
Use the same Cargo profile. By default --baseline denotes a pre-qualifier driver.
For 73d7229 use --decision-matrix --baseline OLD_DRIVER. Both then supply
qualified labels. For f03e54d use --row-matrix --baseline OLD_DRIVER. This also
varies how many of the displayed tasks share a title in the same list.
"""
import argparse
import json
import resource
import platform
import tempfile
import time
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

from detail_projection import digest, host


def fixture(driver, root, size, count, namesakes, tag_count, tied=False):
    with host(driver, root) as call:
        groups = [call("create_group", {"name": name}) for name in ("Home", "Work")]
        lists, expected = [], {}
        for i in range(size):
            group = groups[i % 2]
            # Preserve the original 12/40/100-list workloads exactly. In
            # larger samples only add unique lists, unless varying collisions.
            paired = i % 4 < 2 and i // 4 < namesakes // 2
            if namesakes == size:
                paired = True
            name = f"Pair {i // (2 if namesakes == size else 4)}" if paired else f"Solo {i}"
            row = call("create_list", {"name": name, "group_id": group["id"]})
            lists.append(row["id"])
            if paired:
                expected[row["id"]] = {"group_id": group["id"], "label": f"{group['name']} / {name}"}
        tags = [call("create_tag", {"name": f"Label {i // 2}"}) for i in range(tag_count)]
        assert len(expected) == namesakes
        tasks = [{"title": "Review" if tied else f"Review {i // size}", "list_id": lists[i % size],
                  **({"tag_ids": [tags[i % tag_count]["id"]]} if tags else {})} for i in range(count)]
        for i in range(0, len(tasks), 50):
            call("create_tasks", {"tasks": tasks[i:i + 50]})
        meta = call("workspace_meta", {})
        for row in meta["lists"]:
            row.pop("qualifiers", None)
        overrides = {tag["id"]: f'{tag["name"]} · {tag["id"][:8]}' for tag in tags}
        if len(set(overrides.values())) != len(tags):
            raise ValueError("Fixture needs distinct short IDs per tag name")
        meta.pop("category_labels", None)
        return meta, expected, overrides


def sample(driver, root, version, original, expected, overrides, count, selected, matrix, row_matrix, tied):
    # Only one native child in this fresh worker, including startup and teardown.
    qualified = matrix or version == "new"
    query = {"view": "all", "timezone": "UTC", "today": "2026-12-01"}
    owner = {"expected_" + k: original[k] for k in ("workspace_id", "writer_id")}
    samples = []
    started = time.perf_counter_ns()
    with host(driver, root) as invoke:
        def call(op, args):
            return invoke(op, args, desktop=matrix)
        for _ in range(4):
            start = time.perf_counter_ns()
            meta = call("workspace_meta", {})
            catalog = {row["id"]: row for row in meta["lists"]}
            for key, row in catalog.items():
                info = row.pop("qualifiers", {})
                wanted = expected.get(key) if qualified else None
                assert info == ({"zh-CN": wanted, "en": wanted} if wanted else {})
            choices = meta.pop("category_labels", {})
            assert choices.get("tags", {}) == (overrides if row_matrix or version == "new" else {})
            assert meta == original
            read = {**owner, **query}
            if row_matrix:
                read["expected_revision"] = original["revision"]
            rows = call("search_tasks", read)["tasks"]
            assert len(rows) == len({r["id"] for r in rows}) == count
            if tied:
                # All five tasks per list share a title and an empty schedule.
                assert len({(r["list_id"], r["id"][-8:]) for r in rows}) == count
            projected = time.perf_counter_ns()
            for row in rows[:selected]:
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
                if matrix and version == "new":
                    args["expected_row"] = {"code": "#" + row["id"][-8:]} if tied else None
                assert call("check_task_selection", {
                    **args, "expected_version": row["version"], "expected_query": query,
                    "expected_list_name": current["name"],
                }) is None
            end = time.perf_counter_ns()
            samples.append([round((projected-start)/1e6, 3), round((end-projected)/1e6, 3)])
        assert call("workspace_meta", {})["revision"] == original["revision"]
    elapsed = (time.perf_counter_ns() - started) / 1e6
    usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    return {"version": version, "lists_excluding_inbox": len(catalog)-1, "tasks": len(rows),
            "tag_count": len(overrides), "tied_titles": tied, "selected": selected, "calls_per_round": 2+2*selected,
            "total_wall_ms": round(elapsed, 3),
            "qualified": len(expected) if qualified else 0, "rounds_ms": samples,
            "cpu_ms": round((usage.ru_utime+usage.ru_stime)*1000, 3), "maxrss": usage.ru_maxrss}


def main():
    if not __debug__:
        raise RuntimeError("Assertions must be enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("new", type=Path)
    parser.add_argument("--baseline", type=Path, dest="old")
    profiles = parser.add_mutually_exclusive_group()
    profiles.add_argument("--decision-matrix", action="store_true")
    profiles.add_argument("--row-matrix", action="store_true")
    args = vars(parser.parse_args())
    row_matrix = args.pop("row_matrix")
    matrix = args.pop("decision_matrix") or row_matrix
    drivers = {k: p.resolve(strict=True) for k, p in args.items() if p}
    hashes = {k: digest(p) for k, p in drivers.items()}
    if len(set(hashes.values())) != len(drivers):
        parser.error("Expected distinct baseline and candidate drivers")
    results = []
    samples = [(size, size*5, size//2, size*5, 0) for size in (12, 40, 100)]
    if matrix and not row_matrix:
        # list count, total tasks, namesakes, opened + checked tasks, duplicate tags
        samples += [(200, 500, 50, 500, 0), (100, 500, 100, 500, 0),
                    (100, 500, 50, 10, 0), (100, 500, 50, 500, 100)]
    samples = [(*case, False) for case in samples]
    if row_matrix:
        samples += [(100, 500, 50, 10, 0, False), (100, 500, 50, 500, 0, True)]
    for size, count, namesakes, selected, tags, tied in samples:
        with tempfile.TemporaryDirectory(prefix="listcove-labels-") as root:
            data = fixture(drivers.get("old", drivers["new"]), root, size, count, namesakes, tags, tied)
            for version in ("old", "new", "new", "old"):
                if version in drivers:
                    with ProcessPoolExecutor(1) as worker:
                        results.append(worker.submit(sample, drivers[version], root, version, *data,
                                                     count, selected, matrix, row_matrix, tied).result())
    assert hashes == {k: digest(p) for k, p in drivers.items()}
    print(json.dumps({"driver_sha256": hashes, "rounds_ms": ["catalog_search", "detail_selection"],
                      "samples": results, "maxrss_units": "bytes" if platform.system() == "Darwin" else "KiB",
                      "profile": "rows" if row_matrix else "decisions" if matrix else "pre-qualifier"}, indent=2))


if __name__ == "__main__":
    main()
