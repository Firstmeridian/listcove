"""Measure backup preview and restore on macOS using synthetic archives.

From a ListCove Git checkout with the locked Cargo dependencies available:
    python3 scripts/verification/backup_cost.py --candidate-ref HEAD
Use --worktree to freeze tracked and nonignored files instead. --target-dir
may name a private, caller-managed Cargo cache. Other files are temporary.
The JSON Lines report goes to stdout. Timings are observations, not thresholds.
"""
import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

from detail_projection import digest, host
from list_directory import fixture

BASE = "73d72299ff3bb7915646e533b812749749f8b588"
HERE = Path(__file__).resolve().parent


def report(**fields):
    print(json.dumps(fields), flush=True)


def git(*args):
    return subprocess.check_output(["git", *args])


def freeze(tree, ref):
    tree.mkdir()
    if ref is not None:
        commit = git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").decode().strip()
        with subprocess.Popen(["git", "archive", commit], stdout=subprocess.PIPE) as archive:
            subprocess.run(["tar", "-x", "-C", tree], stdin=archive.stdout, check=True)
            assert archive.wait() == 0
        return commit
    # Verify the snapshot before building. No builds read from the live tree.
    files = ("ls-files", "-co", "--exclude-standard", "-z")
    listing = git(*files)
    hashes = {}
    for name in listing.split(b"\0")[:-1]:
        path = Path(os.fsdecode(name))
        if path.resolve() != Path.cwd() / path or not path.is_file():
            raise ValueError(f"Expected a regular file in the checkout: {path}")
        dest = tree / path
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, dest)
        hashes[path] = digest(dest)
    if git(*files) != listing or any(digest(p) != h for p, h in hashes.items()):
        raise RuntimeError("Checkout changed during the snapshot")
    return "working files at " + git("rev-parse", "HEAD").decode().strip()


def fingerprint(tree):
    contents = [(str(p.relative_to(tree)), digest(p)) for p in sorted(tree.rglob("*")) if p.is_file()]
    return hashlib.sha256(json.dumps(contents).encode()).hexdigest()


def replace_once(path, old, new):
    text = path.read_text()
    if text.count(old) != 1:
        raise ValueError(f"Review probe placement in {path.name}: {old}")
    path.write_text(text.replace(old, new))


def instrument(tree, reviewed):
    core = tree / "crates/core/src"
    with (core / "lib.rs").open("a") as dst:
        dst.write("\npub mod backup_meter;\n")
    shutil.copyfile(HERE / "backup_meter.rs", core / "backup_meter.rs")
    if not reviewed:
        replace_once(core / "transfer.rs", "let mut source = File::open(string(v,",
                     "let source = File::open(string(v,")
        point = 'let doc = self.read_archive(&mut source, None, &mut batch)?;'
        replace_once(core / "transfer.rs", point,
                     'let mut source = crate::backup_meter::Reader::new(source);\n' + point)
        return
    archive = core / "transfer/archive.rs"
    replace_once(archive, "fn open_backup(path: &Path) -> Result<File>",
                 "fn open_backup(path: &Path) -> Result<crate::backup_meter::Reader>")
    replace_once(archive, "    Ok(source)", "    Ok(crate::backup_meter::Reader::new(source))")
    # The app releases this guard during file I/O, then obtains another.
    point = 'ensure!(\n                workspace == ws.workspace_id()?'
    replace_once(tree / "crates/host/src/backup.rs", point,
                 'let ws = listcove_core::backup_meter::Held(ws, std::time::Instant::now());\n' + point)


def compile_hosts(tmp, cache, ref):
    env = dict(os.environ, CARGO_TARGET_DIR=str(cache), TMPDIR=str(tmp))
    binaries = {}
    sources = {name: freeze(tmp / name, source) for name, source in [("old", BASE), ("new", ref)]}
    if not (tmp / "new/crates/host/src/backup.rs").is_file():
        raise RuntimeError("Choose a candidate with desktop backup preview")
    for version, revision in sources.items():
        tree = tmp / version
        report(source=version, revision=revision, tree_sha256=fingerprint(tree),
               lock_sha256=digest(tree / "Cargo.lock"))
        # Archives carry commit mtimes. A reused Cargo target may have newer
        # artifacts for a different checkout of the same package version.
        for crate in ("core", "host", "lan"):
            (tree / "crates" / crate / "src/lib.rs").touch()
        flags = ["--release", "--locked", "--jobs", "2", "-p", "listcove-host", "--example"]
        if version == "old":
            subprocess.run(["cargo", "build", *flags, "form_driver"], cwd=tree, env=env, check=True)
            shutil.copy2(cache / "release/examples/form_driver", tmp / "seed")
        probe = tree / "crates/host/examples/backup_probe.rs"
        assert not probe.exists()
        shutil.copyfile(HERE / probe.name, probe)
        cfg = ["--check-cfg=cfg(reviewed)", "--check-cfg=cfg(metered)"]
        if version == "new":
            cfg.extend(["--cfg", "reviewed"])
        for kind in ("plain", "metered"):
            if kind == "metered":
                instrument(tree, version == "new")
                cfg.extend(["--cfg", "metered"])
            subprocess.run(["cargo", "rustc", *flags, "backup_probe", "--", *cfg],
                           cwd=tree, env=env, check=True)
            name = f"{version}-{kind}"
            binaries[name] = tmp / name
            shutil.copy2(cache / "release/examples/backup_probe", binaries[name])
            # Measure first executable launch separately from workspace opens.
            start = time.perf_counter_ns()
            subprocess.run([binaries[name], "--ready"], check=True)
            report(probe=name, first_launch_ns=time.perf_counter_ns() - start,
                   compiled_tree_sha256=fingerprint(tree), sha256=digest(binaries[name]))
    return binaries


def sample(binary, mode, work, a, b):
    with tempfile.TemporaryDirectory(dir=work) as path:
        session = Path(path)
        os.link(a, session / "selected.lcb")
        if mode == "changed":
            os.link(b, session / "other.lcb")
            os.link(a, session / "original.lcb")
        with tempfile.TemporaryFile(dir=work) as output:
            start = time.perf_counter_ns()
            with subprocess.Popen([binary, session, mode], stdout=output) as child:
                _, status, usage = os.wait4(child.pid, 0)
                child.returncode = os.waitstatus_to_exitcode(status)
            elapsed = time.perf_counter_ns() - start
            assert child.returncode == 0, (binary.name, mode, child.returncode)
            output.seek(0)
            result = json.load(output)
        result.update(total_ns=elapsed, cpu_ms=(usage.ru_utime + usage.ru_stime) * 1000,
                      maxrss_bytes=usage.ru_maxrss)
        blobs = session / "workspace/attachments"
        result["blobs"] = sorted(p.name for p in blobs.glob("*"))
        assert all(digest(blobs / name) == name for name in result["blobs"])
    assert not session.exists()
    return result


def verify(phases, probe, mode, sizes, selected):
    reviewed = probe.startswith("new")
    rejected = mode == "changed" and reviewed
    sequence = ["preview", "restore"] if reviewed else ["restore"]
    if rejected:
        sequence *= 2
    if mode == "cancel":
        sequence.insert(0, "cancel")
    assert [p["op"] for p in phases] == sequence
    for i, step in enumerate(phases):
        op = step["op"]
        replaced = op == "restore" and mode == "changed" and i < 2
        expected = sizes[1] if replaced else sizes[0]
        if op == "preview":
            assert step["sha256"] == selected and step["bytes"] == expected
        if op == "restore":
            assert step["error"] == ("backup_changed" if replaced and reviewed else None)
        if op == "cancel" or (replaced and reviewed):
            assert step["fresh_without_attachments"]
        if probe.endswith("metered"):
            counter = step["meter"]
            assert counter["handles"] == 1
            assert len(counter["preview_locks_ns"]) == {"preview": 2, "cancel": 3, "restore": 0}[op]
            if op == "cancel":
                assert 0 < step["bytes_at_request"] <= step["bytes_at_ack"] <= counter["bytes"] < expected
            else:
                assert counter["bytes"] == expected
        else:
            assert "meter" not in step


def compare(work, binaries, lists, files):
    root = work / "source"
    tasks = 5 * lists
    driver = work.parent / "seed"
    meta, _, _ = fixture(driver, root, lists, tasks, max(2, lists // 2), 0)
    a, b = work / "a.lcb", work / "b.lcb"
    blobs = []
    with host(driver, root) as call:
        task = call("snapshot", {})["tasks"][0]["id"]
        for i in range(files):
            path = work / f"block-{i}.bin"
            with path.open("wb") as out:
                chunk = bytes([i + 1]) * 1048576
                for _ in range(16):
                    out.write(chunk)
            blobs.append(digest(path))
            call("add_attachment", {"path": str(path), "id": task})
            path.unlink()
        rev_a = call("workspace_meta", {})["revision"]
        save_a = call("backup", {"path": str(a)})
        call("update_task", {"id": task, "title": "Changed before confirmation"})
        rev_b = call("workspace_meta", {})["revision"]
        save_b = call("backup", {"path": str(b)})
    assert rev_a != rev_b
    sizes = [a.stat().st_size, b.stat().st_size]
    for path, receipt in ((a, save_a), (b, save_b)):
        assert digest(path) == receipt["sha256"]
        with path.open("rb") as src:
            magic = b"ListCove\0\x02" if files else b'{"format":"listcove-native","version":1,'
            assert src.read(len(magic)) == magic
    report(lists=lists, tasks=tasks, attachments=files, input_bytes=sizes,
           selected=save_a["sha256"], replacement=save_b["sha256"], revisions=[rev_a, rev_b])

    # Equal outputs for timings. Collect handle counts separately, including
    # the unequal refusal and recovery paths and in-progress cancellation.
    cases = [(f"{version}-plain", mode) for mode in ("cold", "warm")
             for version in ("old", "new", "new", "old")]
    cases += [(f"{version}-metered", mode) for mode in ("cold", "changed")
              for version in ("old", "new")]
    if files:
        cases.append(("new-metered", "cancel"))
    for probe, mode in cases:
        data = sample(binaries[probe], mode, work, a, b)
        verify(data["phases"], probe, mode, sizes, save_a["sha256"])
        adopted_b = probe.startswith("old") and mode == "changed"
        assert data["revision"] == (rev_b if adopted_b else rev_a)
        assert data["workspace_id"] == meta["workspace_id"] and data["writer_id"] != meta["writer_id"]
        assert data["tasks"] == tasks and data["lists"] == lists + 1
        assert data["blobs"] == sorted(blobs)
        report(probe=probe, mode=mode, attachments=files, adopted="B" if adopted_b else "A", **data)
    assert digest(a) == save_a["sha256"] and digest(b) == save_b["sha256"]


@contextmanager
def scratch(parent=None, prefix="listcove-backup-"):
    directory = tempfile.TemporaryDirectory(prefix=prefix, dir=parent)
    root = Path(directory.name).resolve()
    before = shutil.disk_usage(root).free
    try:
        yield root
    finally:
        try:
            remaining = [p for p in root.rglob("*") if p.is_file()]
            allocated = sum(p.stat().st_blocks * 512 for p in remaining)
        finally:
            directory.cleanup()
        report(temporary=root.name, files_at_cleanup=len(remaining), allocated_bytes=allocated,
               removed=not root.exists(), free_before=before, free_after=shutil.disk_usage(root.parent).free)
        assert not root.exists()


def main():
    if not __debug__ or sys.platform != "darwin":
        raise RuntimeError("Requires macOS (wait4 RSS in bytes) and enabled assertions")
    if Path(git("rev-parse", "--show-toplevel").decode().strip()) != Path.cwd():
        raise RuntimeError("Run from the project root")
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--candidate-ref", default="HEAD")
    source.add_argument("--worktree", action="store_true")
    parser.add_argument("--target-dir", type=Path)
    args = parser.parse_args()
    for key in ("LISTCOVE_WORKSPACE", "LISTCOVE_TOKEN"):
        os.environ.pop(key, None)
    report(platform=platform.platform(), profile="release", external_cache=bool(args.target_dir),
           rustc=subprocess.check_output(["rustc", "-V"], text=True).strip(),
           timing="Fresh process including reopen and snapshot. Warm also reads metadata before restore. "
                  "OS page cache unchanged. Metered probes are separate from paired timings.")
    with scratch() as tmp:
        cache = args.target_dir.resolve() if args.target_dir else tmp / "target"
        probes = compile_hosts(tmp, cache, None if args.worktree else args.candidate_ref)
        binaries = [tmp / "seed", *probes.values()]
        hashes = [digest(p) for p in binaries]
        report(seed=hashes[0])
        for lists, files in [(2, 0), (100, 0), (100, 6)]:
            with scratch(tmp) as work:
                compare(work, probes, lists, files)
        assert [digest(p) for p in binaries] == hashes


if __name__ == "__main__":
    main()
