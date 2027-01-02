"""Measure desktop export and statistics over the same synthetic revisions.

From a macOS checkout with the locked Cargo dependencies available, run
    python3 scripts/verification/export_cost.py --candidate-ref HEAD
Use --worktree to freeze tracked and nonignored files instead.
Use --temp-root to choose a parent for automatic cleanup and --target-dir
for a dedicated caller-managed Cargo cache. JSON Lines go to stdout.
"""
import argparse
import base64
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path

from backup_cost import BASE, fingerprint, freeze, git, report, scratch
from detail_projection import digest, host
from export_meter import MARKS, instrument

ORDER = ("old", "new", "new", "old", "old-metered", "new-metered")
DAY = "2026-12-31"


def build(tmp, cache, ref):
    env = dict(os.environ, CARGO_TARGET_DIR=str(cache), TMPDIR=str(tmp))
    binaries = {}
    sources = {v: freeze(tmp / (v + "-src"), source) for v, source in (("old", BASE), ("new", ref))}
    if "fn selected_tasks(" not in (tmp / "new-src/crates/core/src/exchange.rs").read_text():
        raise RuntimeError("Choose a candidate that supports export review members")
    for version, commit in sources.items():
        tree = tmp / (version + "-src")
        report(source=version, revision=commit, tree_sha256=fingerprint(tree),
               lock_sha256=digest(tree / "Cargo.lock"))
        # Archived mtimes can predate cached products with the same package version.
        for crate in ("core", "host", "lan"):
            (tree / "crates" / crate / "src/lib.rs").touch()
        for name in (version, version + "-metered"):
            if name != version:
                instrument(tree, version == "new")
            subprocess.run(["cargo", "build", "--locked", "--release", "--jobs", "2",
                            "-p", "listcove-host", "--example", "form_driver"],
                           cwd=tree, env=env, check=True)
            binaries[name] = tmp / name
            shutil.copy2(cache / "release/examples/form_driver", binaries[name])
            start = time.perf_counter_ns()
            subprocess.run([binaries[name], tmp / (name + "-first")], input=b"", check=True)
            report(driver=name, first_open_ns=time.perf_counter_ns() - start,
                   sha256=digest(binaries[name]), compiled_tree_sha256=fingerprint(tree))
    # Historical candidates (including 5083137) predate file reservations.
    # Decide from the frozen source, never by retrying a refused write.
    rules = tmp / "new-src/crates/host/src/decisions.rs"
    commands = rules.read_text() if rules.is_file() else ""
    output_steps = []
    if '"output_checkpoint"' in commands:
        output_steps.append("output_checkpoint")
    if '"file_export"' in commands:
        output_steps.append("reserve_action")
    return binaries, output_steps


@contextmanager
def session(driver, root, result, output_steps):
    opened = time.perf_counter_ns()
    with subprocess.Popen([driver, root], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
        def call(op, args, error=None):
            # Only the competing edit uses the candidate's direct local API.
            desktop = driver.name.startswith("new") and op != "update_task"
            ticket = None
            if desktop and output_steps and op == "file_export":
                reservation = {
                    "expected_workspace_id": args["expected_workspace_id"],
                    "expected_writer_id": args["expected_writer_id"],
                    "action": op, "id": args["path"],
                }
                if "output_checkpoint" in output_steps:
                    reservation["since"] = call("output_checkpoint", {})["since"]
                ticket = call("reserve_action", reservation)["ticket"]
            start = time.perf_counter_ns()
            request = dict(op=op, input=args, desktop=desktop)
            if ticket:
                request["ticket"] = ticket
            child.stdin.write(json.dumps(request).encode() + b"\n")
            child.stdin.flush()
            raw = child.stdout.readline()
            end = time.perf_counter_ns()
            step = dict(op=op, elapsed_ns=end - start, reply_bytes=len(raw))
            if not result["steps"]:
                step["first_with_open_ns"] = end - opened
            reply = json.loads(raw)
            if driver.name.endswith("-metered"):
                meter = json.loads(child.stdout.readline())
                assert meter["op"] == op
                meter["counts"] = dict(zip(MARKS, meter["counts"], strict=True))
                expected = 0
                if op == "preview_export" and "member_count" in reply["ok"]:
                    rows = reply["ok"]["members"]
                    assert len(rows) == reply["ok"]["member_count"]
                    expected = len(rows) + sum(row["series_rule"] for row in rows)
                assert meter["counts"]["preview_digests"] == expected
                step.update(meter)
            result["steps"].append(step)
            assert reply.get("error") == error, reply
            if error is not None:
                step["error"] = error
            else:
                return reply["ok"]

        yield call
        child.stdin.close()
        _, status, usage = os.wait4(child.pid, 0)
        child.returncode = os.waitstatus_to_exitcode(status)
        assert child.returncode == 0, child.returncode
        result.update(cpu_ms=1000 * (usage.ru_utime + usage.ru_stime), maxrss_bytes=usage.ru_maxrss)


def seed(driver, root, count, lists, repeated):
    with host(driver, root) as call:
        keys = [call("create_list", {"name": "Same" if repeated else f"List {i}"})["id"]
                for i in range(lists)]
        tag = call("create_tag", {"name": "Tag"})["id"]
        rows = [dict(title=f"Task {i}", notes=f"Body {i}", list_id=keys[i % lists],
                     tag_ids=[tag], planned_date=DAY) for i in range(count)]
        ids = []
        for i in range(0, count, 50):
            batch = call("create_tasks", {"tasks": rows[i:i + 50]})
            ids.extend(t["id"] for t in batch["tasks"])
        call("set_task_completed", {"id": ids[-1], "completed": True})
        call("delete_task", {"id": ids[-2]})
        meta = call("workspace_meta", {})
        assert len(meta["lists"]) == lists + 1 and len(set(ids)) == count
        return ids, tag, meta


def attach(driver, root, ids, size):
    source = root.parent / "shared.bin"
    source.write_bytes(b"x" * size)
    with host(driver, root) as call:
        for key in ids[:2]:
            for old in call("get_task", {"id": key})["attachments"]:
                call("remove_attachment", {"id": key, "attachment_id": old["id"]})
            call("add_attachment", {"id": key, "path": str(source)})
        return call("workspace_meta", {})


def check_counts(step, count, selected, scoped, refs, size, candidate):
    c = step["counts"]
    if step["op"] in ("output_checkpoint", "reserve_action"):
        assert candidate and not any(c.values())
        return
    stats = step["op"] == "stats"
    seek = candidate and bool(selected)
    read = size if step["op"] == "file_export" else 0
    assert c["list_reads"] == c["tag_reads"] == 1 and c["group_reads"] == int(not stats)
    assert c["directory_builds"] == 0
    assert c["selected_queries"] == int(seek) and c["task_reads"] == int(not seek)
    assert c["task_rows"] == (selected if seek else count)
    assert c["queries"] == int(not selected) and c["query_rows"] == (0 if selected else count)
    assert c["scopes"] == int(not stats)
    assert c["members"] == c["decisions"] == (0 if stats else len(scoped))
    assert c["attachment_refs"] == (0 if stats else refs)
    assert c["blob_bytes"] == read and c["blob_reads"] == int(bool(read))


def verify_file(path, report, options, scoped, keep, ids, refs, size, candidate):
    doc = json.loads(path.read_bytes())
    assert doc["scope"] == options and {t["id"] for t in doc["tasks"]} == keep
    assert report["tasks"] == len(doc["tasks"]) == len(keep)
    assert report["files"] == len(doc["files"]) == int(bool(size))
    if size:
        data = b"x" * size
        assert base64.b64decode(doc["files"][hashlib.sha256(data).hexdigest()], validate=True) == data
    if candidate:
        assert report["attachments"] == refs
        members = {r["id"]: r for r in report["members"]}
        assert members.keys() == scoped and len(members) == len(report["members"])
        for key, row in members.items():
            reason = ["completed"] if key == ids[-1] else ["deleted"] if key == ids[-2] else []
            assert "notes" not in row and row["excluded"] == reason
        for task in doc["tasks"]:
            row = members[task["id"]]
            for key in ("title", "list_id", "planned_date", "due", "state", "deleted", "attachments"):
                assert row[key] == task[key]
    assert all(t["notes"] == t["title"].replace("Task", "Body") for t in doc["tasks"])
    assert doc.pop("exported_at")
    return hashlib.sha256(json.dumps(doc, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def owner(meta):
    return {"expected_" + key: meta[key] for key in ("workspace_id", "writer_id")}


def compare(drivers, root, ids, tag, meta, selected, size, output_steps):
    path = root.parent / "output.json"
    query = {"view": "all", "timezone": "UTC", "tag_ids": [tag], "dimension": "planned",
             "today": DAY, "from": DAY, "to": DAY}
    options = dict(include_completed=False, include_deleted=False, include_attachments=True)
    if selected:
        options.update(scope="selected", ids=ids[:selected][::-1])
        scoped = set(ids[:selected])
    else:
        options.update(scope="filter", query=query)
        scoped = set(ids) - {ids[-2]}
    keep = scoped - set(ids[-2:])
    refs = len(keep.intersection(ids[:2])) if size else 0
    normalized = set()
    report(scope=options["scope"], selected=selected, revision=meta["revision"], members=len(scoped),
           exported=len(keep), references=refs, bytes_per_blob=size)
    for mode in (["export"] if selected else ["export", "stats"]):
        for name in ORDER:
            candidate = name.startswith("new")
            result = dict(driver=name, mode=mode, steps=[])
            args = {**owner(meta), **options}
            if candidate and not selected:
                args["automatic_day"] = False
            with session(drivers[name], root, result, output_steps) as call:
                for _ in range(2 if name.endswith("-metered") else 3):
                    if mode == "stats":
                        stats = call("stats", {**owner(meta), **query,
                                               "expected_revision": meta["revision"]})
                        assert stats == dict(total=len(ids) - 1, open=len(ids) - 2, completed=1,
                                             completion_actions=1, important=0, timezone="UTC",
                                             by_tag=[dict(id=tag, count=len(ids) - 1)])
                        continue
                    preview = call("preview_export", args)
                    assert preview["revision"] == meta["revision"]
                    previous_file = path.stat()
                    saved = call("file_export", {**args, "expected_revision": preview["revision"],
                                                  "path": str(path)})
                    assert saved["tasks"] == len(keep)
                    exported = path.stat()
                    assert not os.path.samestat(previous_file, exported), "Expected an atomic replacement"
                    result["steps"][-1]["output_bytes"] = exported.st_size
                    normalized.add(verify_file(path, preview, options, scoped, keep, ids,
                                               refs, size, candidate))
                    assert len(normalized) == 1, "Different exports at one revision"
            if name.endswith("-metered"):
                for step in result["steps"]:
                    check_counts(step, len(ids), selected, scoped, refs, size, candidate)
            report(**result)
    report(content_sha256=normalized.pop())


def rejection(driver, root, ids, meta, size, output_steps):
    path = root.parent / "output.json"
    path.write_bytes(b"keep")
    args = dict(**owner(meta), scope="selected", ids=ids[:2], include_attachments=True)
    result = dict(driver=driver.name, mode="recovery", steps=[])
    steps = result["steps"]
    with session(driver, root, result, output_steps) as call:
        preview = call("preview_export", args)
        assert preview["revision"] == meta["revision"]
        save = dict(**args, path=str(path), expected_revision=preview["revision"])
        call("update_task", {"id": ids[1], "notes": "changed"})
        call("file_export", save, "workspace changed since preview")
        assert path.read_bytes() == b"keep" and not any(steps[-1]["counts"].values())
        save["expected_revision"] = call("preview_export", args)["revision"]
        assert save["expected_revision"] != meta["revision"]
        data = b"x" * size
        blob = root / "attachments" / hashlib.sha256(data).hexdigest()
        blob.write_bytes(b"?" * size)
        call("file_export", save, "attachment_digest_mismatch: " + blob.name)
        assert path.read_bytes() == b"keep"
        blob.write_bytes(data)
        assert call("file_export", save)["tasks"] == 2
        doc = json.loads(path.read_bytes())
        assert {t["notes"] for t in doc["tasks"]} == {"Body 0", "changed"}
        assert base64.b64decode(doc["files"][blob.name], validate=True) == data
    assert [s["op"] for s in steps if s["op"] in output_steps] == output_steps * 3
    for step in steps:
        if step["op"] == "update_task" or step.get("error") == "workspace changed since preview":
            continue
        check_counts(step, len(ids), 2, ids[:2], 2, size, True)
    assert sorted(p.name for p in path.parent.iterdir()) == ["output.json", "shared.bin", "workspace"]
    report(**result, preserved_on_failure=True, retry_verified=True)


def run(drivers, tmp, output_steps):
    for count, lists, repeated, cases in [
        (12, 3, False, [(1, 0), (12, 0), (0, 0)]),
        (500, 12, False, [(50, 0)]),
        (500, 100, True, [(50, 0)]),
        (500, 100, False, [(1, 0), (50, 0), (500, 0), (0, 0), (50, 32768), (50, 8388608)]),
    ]:
        with scratch(tmp, "listcove-export-") as work:
            root = work / "workspace"
            ids, tag, meta = seed(drivers["old"], root, count, lists, repeated)
            report(tasks=count, lists_ex_inbox=lists, repeated=repeated)
            for selected, size in cases:
                if size:
                    previous = meta["revision"]
                    meta = attach(drivers["old"], root, ids, size)
                    assert previous != meta["revision"]
                (work / "output.json").write_bytes(b"previous")
                compare(drivers, root, ids, tag, meta, selected, size, output_steps)
            if size:
                rejection(drivers["new-metered"], root, ids, meta, size, output_steps)


def main():
    if not __debug__ or sys.platform != "darwin":
        raise RuntimeError("Requires macOS (wait4 RSS in bytes) and enabled assertions")
    if Path(git("rev-parse", "--show-toplevel").decode().strip()) != Path.cwd():
        raise RuntimeError("Run from the project root")
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--candidate-ref", default="HEAD")
    source.add_argument("--worktree", action="store_true")
    parser.add_argument("--temp-root", type=Path)
    parser.add_argument("--target-dir", type=Path)
    args = parser.parse_args()
    for key in ("LISTCOVE_WORKSPACE", "LISTCOVE_TOKEN"):
        os.environ.pop(key, None)
    report(platform=platform.platform(), profile="release", external_cache=bool(args.target_dir),
           rustc=subprocess.check_output(["rustc", "-V"], text=True).strip(),
           timing="first_with_open_ns includes process startup. Two warm timing rounds. "
                  "OS page cache left enabled. Counting drivers separately record one cold "
                  "and one warm round, including mutex time through reply flush.")
    with scratch(args.temp_root, "listcove-export-") as tmp:
        os.environ["TMPDIR"] = str(tmp)
        cache = args.target_dir.resolve() if args.target_dir else tmp / "target"
        drivers, output_steps = build(tmp, cache, None if args.worktree else args.candidate_ref)
        hashes = {name: digest(p) for name, p in drivers.items()}
        assert len(set(hashes.values())) == len(drivers)
        run(drivers, tmp, output_steps)
        assert hashes == {name: digest(p) for name, p in drivers.items()}


if __name__ == "__main__":
    main()
