"""Run the device and task controls of two independent native hosts on one Mac."""
import argparse
import contextlib
import hashlib
import json
import os
import platform
import queue
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BASE = "Pairing field test"
RENAMED = "Title edited offline on A"
NOTES = "Notes edited offline on B"


@contextlib.contextmanager
def host(binary, workspace, probe, sessions):
    env = dict(os.environ, LISTCOVE_WORKSPACE=str(workspace))
    messages = queue.Queue()
    app = subprocess.Popen([binary], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                           env=env, text=True, bufsize=1)

    def drain():
        for line in app.stdout:
            if line.startswith("pair "):
                messages.put(json.loads(line[5:]))
        messages.put({"error": "desktop process exited before acknowledgement"})

    reader = threading.Thread(target=drain, daemon=True)
    reader.start()

    def step(action, **fields):
        print(f"{workspace.name} · {action}", flush=True)
        app.stdin.write(json.dumps(dict(action=action, **fields)) + "\n")
        app.stdin.flush()
        reply = messages.get(timeout=35)
        if reply.get("action") != action or "error" in reply:
            raise RuntimeError(f"{workspace.name}.{action}: {reply.get('error', 'unexpected reply')}")
        return reply["result"]

    try:
        ready = messages.get(timeout=40)
        assert ready.get("ready") and ready["url"].startswith("tauri://localhost/"), ready
        end = time.monotonic() + 15
        while True:
            seen = subprocess.run([probe, str(app.pid)], capture_output=True, text=True)
            if seen.returncode == 0:
                break
            if time.monotonic() >= end:
                raise RuntimeError("native window not visible")
            time.sleep(.1)
        sessions.append({"workspace": workspace.name, "pid": app.pid,
                         "window": seen.stdout.strip(), "url": ready["url"]})
        yield step
    finally:
        app.stdin.close()
        try:
            app.wait(timeout=10)
        except subprocess.TimeoutExpired:
            app.terminate()
            try:
                app.wait(timeout=10)
            except subprocess.TimeoutExpired:
                app.kill()
                app.wait()
        reader.join(timeout=3)
        app.stdout.close()
        if app.returncode != 0:
            raise RuntimeError(f"desktop exited with status {app.returncode}")


def read_closed(driver, workspace):
    requests = [{"op":"snapshot", "input":{}}, {"op":"workspace_meta", "input":{}}]
    out = subprocess.run([driver, workspace], capture_output=True, text=True, check=True,
                         input="".join(json.dumps(r) + "\n" for r in requests))
    snap, meta = [json.loads(line)["ok"] for line in out.stdout.splitlines()]
    task, = snap["tasks"]
    return {"id":task["id"], "title":task["title"], "notes":task["notes"],
            "version":task["version"], "conflicts":task["conflicts"],
            "workspace":meta["workspace_id"], "writer":meta["writer_id"],
            "revision":meta["revision"]}


def run(automatic_routes):
    target = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "target")).resolve()
    receipt = {"platform":platform.platform(), "automatic_routes":automatic_routes, "sessions":[]}
    with tempfile.TemporaryDirectory(prefix="listcove-desktop-pair-") as folder:
        tmp = Path(folder)
        (tmp/"pair-test").touch()
        binary = tmp/"desktop_pair"
        shutil.copy2(target/"debug/examples/desktop_pair", binary)
        driver = tmp/"form_driver"
        shutil.copy2(target/"debug/examples/form_driver", driver)
        with binary.open("rb") as data:
            digest = hashlib.sha256()
            for block in iter(lambda: data.read(1024 * 1024), b""):
                digest.update(block)
        receipt["example_sha256"] = digest.hexdigest()
        probe = tmp/"window"
        subprocess.run(["swiftc", "-module-cache-path", ROOT/".verify/swift-cache",
                        ROOT/"scripts/platform/window.swift","-o",probe],check=True)
        def open_host(name):
            return host(binary,tmp/name,probe,receipt["sessions"])

        def local_endpoint(device):
            return None if automatic_routes else "127.0.0.1:" + device["endpoint"].rsplit(":", 1)[1]

        with open_host("A") as a, open_host("B") as b:
            a("create",title=BASE)
            first, second = a("device"), b("device")
            assert first["id"] != second["id"] and not first["auto"] and not second["auto"]
            invite = a("invite")
            assert invite["ticket"] and invite["qr"]
            b("request",ticket=invite["ticket"],endpoint=local_endpoint(first))
            a("confirm",id=second["id"])
            b("finish",id=first["id"])
            receipt["paired"] = [a("peerStatus", expected="synced", id=second["id"]),b("peerStatus", expected="synced", id=first["id"])]
            assert b("read",title=BASE)=={"title":BASE,"notes":"","count":1}

        trust = json.loads((tmp/"B"/"device"/"peers.json").read_text())
        receipt["invitation_route"] = first["endpoint"]
        receipt["authenticated_route"] = trust["peers"][first["id"]]["endpoint"]
        # A and B never overlap during the two edits. Each restarts from its own workspace.
        with open_host("A") as a:
            a("edit",title=BASE,notes="",fieldName="title",value=RENAMED)
            receipt["offline_a"] = a("read",title=RENAMED)
        with open_host("B") as b:
            receipt["b_before_offline_edit"] = b("read",title=BASE)
            b("edit",title=BASE,notes="",fieldName="notes",value=NOTES)
            receipt["offline_b"] = b("read",title=BASE)
        assert receipt["offline_a"]=={"title":RENAMED,"notes":"","count":1},receipt["offline_a"]
        assert receipt["b_before_offline_edit"]=={"title":BASE,"notes":"","count":1},receipt["b_before_offline_edit"]
        if receipt["offline_b"] != {"title":BASE,"notes":NOTES,"count":1}:
            stored = read_closed(driver,tmp/"B")
            raise RuntimeError(f"One-host change was not visible on reopen, form={receipt['offline_b']}, stored notes={stored['notes']!r}")

        with open_host("A") as a, open_host("B") as b:
            left, right = a("device"), b("device")
            assert left["id"]==first["id"] and right["id"]==second["id"]
            receipt["before_reconnect"] = [
                a("peerStatus", expected="waiting", id=right["id"]),
                b("peerStatus", expected="waiting", id=left["id"]),
            ]
            # Both hosts run on this Mac. Use B's bound port shown in its device page.
            a("reconnect",id=right["id"],endpoint=local_endpoint(right))
            receipt["reconnected"] = [a("peerStatus", expected="synced", id=right["id"]),b("peerStatus", expected="synced", id=left["id"])]
            receipt["ui_after_reconnect"] = [a("read",title=RENAMED), b("read",title=RENAMED)]
            assert receipt["ui_after_reconnect"]==[{"title":RENAMED,"notes":NOTES,"count":1}]*2

        left,right = [read_closed(driver,tmp/name) for name in ("A","B")]
        assert left["writer"] != right["writer"]
        assert left["title"] == RENAMED and left["notes"] == NOTES and not left["conflicts"]
        assert {k:v for k,v in left.items() if k!="writer"} == {k:v for k,v in right.items() if k!="writer"}
        receipt["reopened"] = [left,right]
    return receipt


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--receipt",type=Path)
    parser.add_argument("--automatic-routes",action="store_true",
                        help="Use the ticket and live mDNS routes. Leave the manual endpoint field blank.")
    args = parser.parse_args()
    if platform.system() != "Darwin":
        parser.error("WindowServer observation requires macOS")
    result = json.dumps(run(args.automatic_routes),ensure_ascii=False,indent=2)+"\n"
    if args.receipt:
        args.receipt.write_text(result)
    print(result,end="")
