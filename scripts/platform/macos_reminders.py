"""Verify the running installed macOS app's reminder lifecycle after real notification approval."""
import argparse
import datetime
import json
import os
import platform
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid
from contextlib import closing
from pathlib import Path

from candidate import candidate_args, verify_candidate
from install_smoke import command, driver_input, installed_window, mcp

ALLOWED = {"authorized", "provisional"}


def utcnow():
    return datetime.datetime.now(datetime.timezone.utc)


def permission(exe):
    value = command(exe, "--notification-status", capture_output=True, text=True, timeout=12).stdout.strip()
    if value not in ALLOWED | {"not-determined", "denied"}:
        raise RuntimeError(f"The installed app reported an unreadable notification permission: {value}")
    return value


def until(check, seconds, description):
    deadline = time.monotonic() + seconds
    while True:
        result = check()
        if result:
            return result
        if time.monotonic() >= deadline:
            raise TimeoutError(description)
        time.sleep(.25)


def counts(db, ids):
    # A read-only observer can coexist with the desktop's exclusive write host.
    result = dict.fromkeys(ids, 0)
    placeholders = ",".join("?" for _ in ids)
    for key, count in db.execute(
        f"SELECT task, count(*) FROM reminder_sent WHERE task IN ({placeholders}) GROUP BY task", ids
    ):
        result[key] = count
    return result


def add_due(exe, env, phase, labels, delay):
    due = utcnow() + datetime.timedelta(seconds=delay)
    test_id = uuid.uuid4().hex[:8]
    titles = [f"ListCove {label} {test_id}" for label in labels]
    tasks = [{"title": title, "list_id": "inbox", "reminder": {"at": due.isoformat(), "timezone": "UTC"}}
             for title in titles]
    ids = mcp(exe, env, "create_tasks", {"tasks": tasks, "idempotency_key": str(uuid.uuid4())})["object_ids"]
    if len(set(ids)) != len(titles):
        raise RuntimeError("Installed MCP adapter did not return one distinct ID per reminder")
    phase.update(titles=titles, task_ids=ids, due_utc=due.isoformat())
    return ids, due


def wait_issued(db, phase, ids):
    due = datetime.datetime.fromisoformat(phase["due_utc"])

    def issued():
        values = counts(db, ids)
        if not any(values.values()):
            return None
        if set(values.values()) != {1}:
            raise RuntimeError(f"Partial or duplicate reminder receipt observed: {values}")
        if utcnow() < due:
            raise RuntimeError("The app recorded a submission before the configured deadline")
        return values

    phase["accepted_intents"] = until(issued, 45, "No matching native notification submission receipt")
    phase["first_observed_utc"] = utcnow().isoformat()


def run(args, tmp, result):
    candidate = verify_candidate(args.release, args.revision, "macos", args.app)
    exe = args.app / "Contents/MacOS/listcove"
    command("codesign", "--verify", "--deep", "--strict", args.app)
    signature = command("codesign", "-dv", "--verbose=4", args.app, capture_output=True, text=True).stderr
    result.update(app=str(args.app), version=candidate["version"], candidate=candidate,
                  executable_sha256=candidate["installed_sha256"],
                  codesign=[s for s in signature.splitlines() if s.startswith(("Signature=", "TeamIdentifier=", "CDHash="))])
    state = result["initial_permission"] = permission(exe)
    if state not in ALLOWED and not args.wait_for_permission:
        result.update(result="awaiting-permission", effective_permission=state)
        return

    workspace = tmp / "workspace"
    env = dict(os.environ, LISTCOVE_WORKSPACE=str(workspace))
    helper = tmp / "window-state"
    command("swiftc", "-module-cache-path", tmp / "swift-cache",
            Path(__file__).with_suffix(".swift"), "-o", helper)
    if state not in ALLOWED:
        phase = result["permission_window"] = {}
        # Open an empty disposable workspace. Only the user's explicit Settings
        # action can request a permission change. The poll itself is read-only.
        with installed_window(exe, env, workspace, helper, phase):
            phase["window"] = json.loads(phase["window"])
            print("在 ListCove 设置中勾选“启用此设备提醒”，然后在 macOS 提示中点“允许”。", flush=True)
            if state == "denied":
                print("macOS 已拒绝过。请在“系统设置 → 通知 → ListCove”允许通知。", flush=True)
            deadline = time.monotonic() + args.wait_for_permission
            while state not in ALLOWED and time.monotonic() < deadline:
                time.sleep(1)
                state = permission(exe)
        if state not in ALLOWED:
            result.update(result="awaiting-permission", effective_permission=state)
            return
    result["effective_permission"] = state

    def fixture(op, **params):
        return driver_input(args.driver, workspace, {"op": op, "input": params})

    def stage(name):
        phase = {"phase": name}
        result["stages"].append(phase)
        return phase

    def quit_window(pid):
        command(helper, str(pid), "quit", timeout=5)
        until(lambda: subprocess.run([helper, str(pid), "state"], capture_output=True).returncode == 1,
              6, "The installed app did not exit after AppKit's quit request")

    client = fixture("ai_create", name="macOS reminder acceptance")
    fixture("ai_grant", id=client["id"], tools=["create_tasks", "get_task"], list_ids=["inbox"])
    env["LISTCOVE_TOKEN"] = client["token"]
    fixture("test_enable_local_reminders")
    if not fixture("reminder_state")["enabled"]:
        raise RuntimeError("Local reminder fixture did not enable the timer")
    uri = (workspace / "workspace.sqlite3").as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, isolation_level=None, timeout=5)) as observer:
        opened = stage("open-window")
        with installed_window(exe, env, workspace, helper, opened):
            window = opened["window"] = json.loads(opened["window"])
            ids, _ = add_due(exe, env, opened, ["打开状态"], 2)
            wait_issued(observer, opened, ids)
            opened["window_after_delivery"] = json.loads(command(
                helper, str(window["pid"]), capture_output=True, text=True).stdout)

            background = stage("background-window")
            pid = str(window["pid"])
            with subprocess.Popen([helper, pid, "foreground-helper"]) as focus:
                try:
                    def in_background():
                        current = json.loads(command(helper, pid, "state", capture_output=True, text=True).stdout)
                        return current if not current["active"] and current["frontmost_pid"] == focus.pid else None

                    background["window"] = until(in_background, 8, "AppKit did not report ListCove in the background")
                    ids, _ = add_due(exe, env, background, ["后台状态"], 2)
                    wait_issued(observer, background, ids)
                    if not in_background():
                        raise RuntimeError("ListCove left the background before the reminder was observed")
                finally:
                    focus.terminate()
            resumed = stage("quit-before-deadline-and-relaunch")
            ids, due = add_due(exe, env, resumed, ["错过 A", "错过 B"], 12)
            quit_window(window["pid"])
        resumed["process_exited_utc"] = utcnow().isoformat()
        if utcnow() >= due:
            raise RuntimeError("ListCove was still running at the configured reminder deadline")
        time.sleep(max(0, (due - utcnow()).total_seconds()) + 1)
        resumed["while_quit"] = counts(observer, ids)
        if any(resumed["while_quit"].values()):
            raise RuntimeError("ListCove recorded a delivery while quit")
        with installed_window(exe, env, workspace, helper, resumed):
            resumed["window"] = json.loads(resumed["window"])
            wait_issued(observer, resumed, ids)
            disabled = stage("local-reminders-off")
            missed = disabled["scheduled_before_quit"] = {}
            missed_ids, missed_due = add_due(exe, env, missed, ["关闭时错过"], 12)
            quit_window(resumed["window"]["pid"])

        fixture("test_enable_local_reminders", enabled=False)
        if fixture("reminder_state")["enabled"]:
            raise RuntimeError("Local setting remained enabled")
        if utcnow() >= missed_due:
            raise RuntimeError("Local reminders were disabled after the intended deadline")
        time.sleep(max(0, (missed_due - utcnow()).total_seconds()) + 1)
        with installed_window(exe, env, workspace, helper, disabled):
            disabled["window"] = json.loads(disabled["window"])
            ids, due = add_due(exe, env, disabled, ["已关闭提醒"], 2)
            time.sleep(max(0, (due - utcnow()).total_seconds()) + 6)
            for task_id in ids + missed_ids:
                task = mcp(exe, env, "get_task", {"id": task_id})
                if task["id"] != task_id or not task.get("reminder"):
                    raise RuntimeError("Disabling local delivery lost the shared reminder")
            disabled["accepted_intents"] = counts(observer, ids + missed_ids)
            disabled["observed_until_utc"] = utcnow().isoformat()
            if any(disabled["accepted_intents"].values()):
                raise RuntimeError("Installed desktop submitted a reminder while disabled")
    result.update(result="passed-submission-checks", visible_banners="not observed by the external runner")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    candidate_args(parser)
    parser.add_argument("--app", required=True, type=Path, help="Existing installed ListCove.app")
    parser.add_argument("--driver", required=True, type=Path)
    parser.add_argument("--receipt", required=True, type=Path)
    parser.add_argument("--wait-for-permission", metavar="SECONDS", type=int, default=0,
                        help="Open a disposable workspace and wait for the user to grant permission in Settings")
    args = parser.parse_args()
    if platform.system() != "Darwin" or args.wait_for_permission < 0:
        parser.error("macOS and a nonnegative wait are required")
    if args.receipt.exists():
        parser.error("Choose a new receipt path")
    args.app, args.driver = args.app.resolve(strict=True), args.driver.resolve(strict=True)
    result = {"platform": platform.platform(), "started_utc": utcnow().isoformat(), "stages": []}
    args.receipt.parent.mkdir(parents=True, exist_ok=True)
    with args.receipt.open("x", encoding="utf-8") as output:
        try:
            with tempfile.TemporaryDirectory(prefix="listcove-mac-reminders-") as name:
                run(args, Path(name).resolve(), result)
        except Exception as error:
            result.update(result="failed", error=str(error))
            raise
        finally:
            result["finished_utc"] = utcnow().isoformat()
            output.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(f"{result['result']} · {args.receipt}")
    return 3 if result["result"] == "awaiting-permission" else 0


if __name__ == "__main__":
    sys.exit(main())
