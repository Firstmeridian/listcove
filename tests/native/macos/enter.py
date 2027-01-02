"""Verify native keyboard and pointer handling in the production ListCove UI under WKWebView."""
import argparse
import contextlib
import json
import platform
import subprocess
import sys
import tempfile
import threading
from http.server import HTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
import invitations

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(ROOT))
from scripts.platform.install_smoke import driver_input, file_sha256

CASES = {"title": "text", "search": "text", "checkbox": "checkbox", "radio": "radio", "important": "checkbox"}
SPACE = ("step-control", "step-merge", "generate-control", "generate-merge")
REVOKE = ("revoke-once", "revoke-held", "revoke-twice")
FIXED = ("fixed-filter", "fixed-selection", "fixed-selection-expanded", "fixed-selection-review")
HANDOFF = ("held-draft", "held-selection")
EDIT = ("interval-1e02", "interval-1e03", "until-partial", "ime-collapse")
ABOUT = ("about-click", "about-escape")
DRAG = ("drag-reorder", "drag-note", "drag-pending")
DETAIL = ("decision-space", "decision-mouse", "decision-unrelated", "draft-rename", "retry-name",
          "row-rename", "row-unrelated", "row-qualified", "row-unique", "label-list", "label-tag")
CHOICES = ("choice-list-other", "choice-list-swap", "choice-list-back",
           "choice-tag-other", "choice-tag-swap", "choice-tag-back", "choice-tag-remove", "choice-tag-retain")
COMMANDS = {"window_checkpoint", "acknowledge_action", "begin_window", "reserve_action", "retire_action", "desktop_clock", "list_timezones", "search_tasks", "workspace_meta",
            "get_task", "history", "resolve_editor_time", "save_task"}


def build(tmp):
    # Select the driver reported by this build, including non-default Cargo targets.
    output = subprocess.check_output(
        ["cargo", "build", "--locked", "-p", "listcove-host", "--example", "form_driver", "--message-format=json"],
        cwd=ROOT, encoding="utf-8")
    driver, = [Path(item["executable"]) for item in map(json.loads, output.splitlines())
               if item.get("executable") and item["target"]["name"] == "form_driver"]
    subprocess.run(["npm", "run", "build", "--", "--outDir", tmp / "dist"], cwd=ROOT, check=True)
    subprocess.run(["swiftc", "-module-cache-path", tmp / "modules", HERE / "enter.swift",
                    "-o", tmp / "enter"], check=True)
    return driver


def prepare_peer(driver, workspace, mode):
    def seed(op, **fields):
        return driver_input(driver, workspace, {"op": op, "input": fields})

    task = seed("save_task", task={"title": "WK-Intent"})
    if mode.startswith("generate"):
        rule = dict(id=task["id"], start="2026-12-01", timezone="UTC")
        seed("set_recurrence", **rule, frequency="weekly")
        return dict(op="set_recurrence", input=dict(**rule, frequency="daily"))
    step = seed("add_step", id=task["id"], title="Check")["steps"][0]
    return dict(op="set_step", input=dict(id=task["id"], step_id=step["id"], completed=True))


def run_case(tmp, driver, mode):
    workspace = tmp / mode
    commands = COMMANDS.copy()
    context = {}
    invitation = mode in invitations.MODES

    def seed(op, **fields):
        return driver_input(driver, workspace, {"op": op, "input": fields})

    if mode in SPACE:
        peer = prepare_peer(driver, workspace, mode)
        commands.update({"set_step", "generate_occurrences", "test_merge_peer"})
    elif invitation:
        commands.update({"sync_status", "sync_confirm", "sync_invite"})
    elif mode in DRAG:
        list_id = seed("create_list", name="WK order")["id"]
        context = {"list": list_id}
        ids = [seed("save_task", task={"title": title, "list_id": list_id})["id"] for title in "ABC"]
        seed("reorder", list_id=list_id, order=ids)
        peer = (dict(op="reorder", input=dict(list_id=list_id, order=[ids[1], ids[0], ids[2]]))
                if mode == "drag-reorder" else dict(op="update_task", input=dict(id=ids[0], notes="later")))
        commands.update({"test_merge_peer", "reorder"})
    elif mode in CHOICES:
        _, kind, change = mode.split("-")
        first = seed("create_" + kind, name="工作")["id"]
        second = seed("create_" + kind, name="私人")["id"]
        witness = seed("create_list", name="WK-zero")["id"]
        initial = {"remove": [first, second], "retain": [first]}.get(change, [])
        task = seed("save_task", task={"title": "WK-选择", "add_tags": initial})
        context = dict(kind=kind, change=change, first=first, second=second, witness=witness,
                       id=task["id"], version=task["version"])
        commands.update({"rename_tag", "rename_list"})
    elif mode in DETAIL:
        if mode in ("row-qualified", "row-unique"):
            group = seed("create_group", name="Work")
            seed("create_list", name="Before" if mode == "row-qualified" else "Other")
            catalog = seed("create_list", name="Before", group_id=group["id"])
            commands.add("rename_group")
        else:
            catalog = seed("create_list", name="Before")
        task = seed("save_task", task={"title": "WK", "list_id": catalog["id"]})
        if mode == "label-tag":
            tag = seed("create_tag", name="WK-tag")
        context = {"list": catalog["id"], "task": task["id"]}
        if mode in ("row-qualified", "row-unique"):
            context["parent"] = group["id"]
        if mode.startswith("decision"):
            step = seed("add_step", id=task["id"], title="Check")["steps"][0]
            item = dict(id=task["id"], step_id=step["id"])
            peer = dict(op="set_step", input=dict(**item, completed=True))
        commands.update({"resolve_step", "rename_list", "add_step", "update_task", "set_task_completed"})
    elif mode in EDIT and mode != "ime-collapse":
        task = driver_input(driver, workspace, {"op": "save_task", "input": {"task": {"title": "WK"}}})
        rule = dict(id=task["id"], start="2027-01-01", until="2027-01-02", timezone="UTC", frequency="daily")
        driver_input(driver, workspace, {"op": "set_recurrence", "input": rule})
        commands.add("set_recurrence")
    elif mode == "held-draft":
        original = seed("create_tag", name="WK-A")
        other = seed("create_tag", name="WK-B")
        commands.add("rename_tag")
    elif mode == "calendar-save":
        pass
    elif mode == "calendar-toggle":
        seed("save_task", task={"title": "WK-Day"})
        commands.add("set_task_completed")
    elif mode == "held-selection" or mode in FIXED:
        for label in "ABC":
            seed("save_task", task={"title": "WK-" + label})
        commands.update({"check_task_selection", "preview_export", "update_task", "set_task_completed"})
    elif mode in REVOKE:
        driver_input(driver, workspace, {"op": "ai_create", "input": {"name": "WK-client"}})
        commands.update({"ai_state", "ai_revoke"})
    else:
        driver_input(driver, workspace, {"op": "create_tag", "input": {"name": "WK-tag"}})
    script = tmp / "case.js"
    script.write_text(f"const mode = {json.dumps(mode)}, context = {json.dumps(context)};\n"
                      + ((HERE / "invitations.js").read_text(encoding="utf-8") if invitation else "")
                      + (HERE / "enter.js").read_text(encoding="utf-8"),
                      encoding="utf-8")
    writes, selections = [], []
    progress = {}

    # Serialize requests to the same Rust host. Only the isolated test page
    # may call the small subset of commands needed to exercise this form.
    class FormServer(HTTPServer):
        failed = False

        def handle_error(self, request, client_address):
            # A worker exception otherwise prints to stderr but leaves the
            # acceptance process green even for truncated form requests.
            self.failed = True
            super().handle_error(request, client_address)

    class Page(SimpleHTTPRequestHandler):
        timeout = 10

        def __init__(self, *args):
            super().__init__(*args, directory=tmp / "dist")

        def log_message(self, *args):
            pass

        def do_POST(self):
            if (self.path != "/form" or self.headers.get("Origin") != origin
                    or self.headers.get_content_type() != "application/json"):
                self.send_error(403)
                return
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if request["op"] not in commands:
                self.send_error(400)
                return
            if mode in FIXED and request["op"] == "check_task_selection":
                selections.append(request["input"]["id"])
            if ((mode in FIXED and request["op"] == "update_task") or (mode == "held-draft" and request["op"] == "rename_tag")
                    or request["op"] in ("save_task", "generate_occurrences", "set_step", "ai_revoke",
                                         "set_recurrence", "add_step", "resolve_step", "set_task_completed", "reorder")):
                writes.append(request["op"])
            progress.update(command=request["op"], response="pending")
            if (mode in CHOICES or mode == "calendar-save") and request["op"] == "save_task":
                selections.append(request["input"])
            if invitation:
                body = pairing.dispatch(request)
            else:
                host.stdin.write(json.dumps(request).encode() + b"\n")
                host.stdin.flush()
                body = host.stdout.readline()
            progress["response"] = "error" if "error" in json.loads(body) else "ok"
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with contextlib.ExitStack() as stack:
        host = stack.enter_context(subprocess.Popen(
            [driver, workspace], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL if invitation else None))
        if invitation:
            pairing = invitations.Pairing(stack, host, driver, workspace)

        def prepare(op, fields):
            host.stdin.write(json.dumps(dict(op=op, input=fields)).encode() + b"\n")
            host.stdin.flush()
            if "ok" not in json.loads(host.stdout.readline()):
                raise RuntimeError(f"Could not prepare {op}")

        if mode in SPACE or mode in DRAG or mode.startswith("decision"):
            prepare("test_prepare_peer", [peer])
        if mode.startswith("decision"):
            prepare("remove_step", item)
            prepare("test_merge_peer", {})
        with FormServer(("127.0.0.1", 0), Page) as server:
            origin = f"http://127.0.0.1:{server.server_port}"
            worker = threading.Thread(target=server.serve_forever, args=(0.05,))
            worker.start()
            try:
                focus = ["--focus"] if mode.startswith("row-") or mode in FIXED or mode.startswith("calendar-") else []
                process = subprocess.run([tmp / "enter", script, origin, *focus], stdout=subprocess.PIPE, timeout=35)
                if process.returncode == 3 and process.stdout:
                    trace = dict(json.loads(process.stdout), timeout=True, progress=progress, writes=writes)
                else:
                    process.check_returncode()
                    trace = json.loads(process.stdout)
            finally:
                server.shutdown()
                worker.join()
            if server.failed:
                raise RuntimeError(f"Native test HTTP transport failed during {mode}")
    if host.returncode:
        raise RuntimeError(f"Rust host exited with code {host.returncode}")
    if trace.get("timeout"):
        return trace
    if invitation:
        # Only structural evidence leaves the isolated WebView.
        return {**pairing.facts, **{k: v for k, v in trace.items() if isinstance(v, (int, bool))},
                "errors": len(trace["errors"]), "webkit": trace["webkit"], "events": trace["events"]}
    if mode in REVOKE:
        clients = driver_input(driver, workspace, {"op": "ai_state", "input": {}})["clients"]
        trace.update(remaining=len(clients), writes=writes)
        return trace
    # Reopen the workspace after closing the writer to check persisted tasks.
    tasks = driver_input(driver, workspace, {"op": "snapshot", "input": {}})["tasks"]
    if mode == "held-draft":
        tags = {t["id"]: t["name"] for t in seed("workspace_meta")["tags"]}
        trace.update(writes=writes, persisted=tags == {original["id"]: "WK-X", other["id"]: "WK-B"})
    elif mode == "calendar-save":
        trace.update(writes=writes, same_request=(len(selections) == 2 and selections[0] == selections[1]
                     and bool(selections[0].get("idempotency_key"))),
                     persisted=len(tasks) == 1 and tasks[0]["title"] == "x" and bool(tasks[0]["planned_date"])
                     and len(seed("history", id=tasks[0]["id"])["events"]) == 1)
    elif mode == "calendar-toggle":
        trace.update(writes=writes, persisted=[(t["title"], t["state"]) for t in tasks] == [("WK-Day", "open")])
    elif mode in FIXED:
        trace.update(writes=writes, selections=selections, persisted=(
            sorted(t["title"] for t in tasks) == ["WK-A", "WK-B", "WK-C"]
            and all(t["state"] == "open" and t["priority"] == "normal" for t in tasks)))
    elif mode == "held-selection":
        trace.update(writes=writes, persisted=sorted(t["title"] for t in tasks) == ["WK-A", "WK-B", "WK-C"])
    elif mode in DRAG:
        view, = seed("workspace_meta")["views"]
        trace.update(writes=writes, order="".join("ABC"[ids.index(i)] for i in view["order"]),
                     notes=next(t["notes"] for t in tasks if t["id"] == ids[0]))
    elif mode in CHOICES:
        root, = tasks
        current = second if change in ("swap", "remove") else first
        tag = kind == "tag"
        added = [current] if tag and change not in ("remove", "retain") else []
        removed = [second] if change == "remove" else []
        final_tags = added or ([first] if initial else [])
        final_list = "inbox" if tag else current
        events = seed("history", id=root["id"])["events"]
        trace.update(writes=writes, updates=sum(event["op"] == "update_task" for event in events),
                     original_target=(first in root["tag_ids"] if tag else root["list_id"] == first),
                     recipient=all(item["id"] == task["id"] and item["task"]["add_tags"] == added
                                   and item["task"]["remove_tags"] == removed
                                   and item["task"].get("list_id", "inbox") == final_list for item in selections),
                     persisted=(root["id"] == task["id"] and root["notes"] == "WK-note"
                                and root["tag_ids"] == final_tags and root["list_id"] == final_list))
    elif mode in DETAIL:
        root, = tasks
        if mode.startswith("label-"):
            expected = ("inbox", []) if mode == "label-list" else (catalog["id"], [tag["id"]])
            trace.update(persisted=(root["id"] == task["id"] and (root["list_id"], root["tag_ids"]) == expected))
        events = seed("history", id=root["id"])["events"]
        trace.update(writes=writes, notes=root["notes"], steps=[[s["title"], s["completed"]] for s in root["steps"]],
                     state=root["state"],
                     candidates=sorted(len(v) for v in root["conflicts"].values()),
                     history=[ev["op"] for ev in events if ev["op"] in {"resolve_step", "save_task", "update_task"}],
                     tags=len(seed("workspace_meta")["tags"]))
    elif mode in EDIT:
        trace.update(writes=writes, saved=[(t["title"], t["notes"], t.get("recurrence")) for t in tasks])
    elif mode in SPACE:
        root, = [task for task in tasks if not task.get("series_id")]
        trace.update(writes=writes, steps=[s["completed"] for s in root["steps"]],
                     dates=sorted(t["original_date"] for t in tasks if t.get("series_id") == root["id"]))
    else:
        trace.update(save_requests=len(writes), saved_titles=[task["title"] for task in tasks])
    return trace


def verify_space(mode, trace):
    generate = mode.startswith("generate")
    merge = mode.endswith("merge")
    kind = "button" if generate else "checkbox"
    original = "weekly" if generate else False
    changed = "daily" if generate else True
    action = "generate_occurrences" if generate else "set_step"
    weekly = ["2026-12-01", "2026-12-08", "2026-12-15"]
    if (trace["errors"] or trace["submits"]
            or trace["keys"] != [[event, True, kind, True] for event in (" ", "keyup", "click")]
            or trace["initial"] != original or trace["beforeRelease"] != (changed if merge else original)
            or trace["writes"] != ([] if merge else [action])
            or trace["steps"] != ([] if generate else [True])
            or trace["dates"] != (weekly if generate and not merge else [])):
        raise RuntimeError(f"Unexpected Space behavior at {mode}")


def verify_detail(mode, trace):
    if mode.startswith("label-"):
        if (trace["errors"] or trace["submits"] != 1 or trace["writes"] != ["save_task"]
                or trace.get("hit") != "LABEL" or not trace.get("down")
                or not trace.get("forwarded") or not trace["persisted"]):
            raise RuntimeError(f"Clicking the label failed at {mode}")
        return
    if (trace["errors"] or trace["submits"] != int(mode == "retry-name") or not trace.get("focusKept") or trace["tags"]
            or any(not same or not trusted for _, same, _, trusted in trace["keys"])):
        raise RuntimeError(f"Unexpected focus, input or write at {mode}")
    if mode.startswith("row-"):
        apply = mode in ("row-unrelated", "row-unique")
        if mode in ("row-qualified", "row-unique") and not trace.get("pathChecked"):
            raise RuntimeError(f"Failed to review the visible list at {mode}")
        if (not trace["inert"] or not trace["blurred"] or trace["keys"] != [[" ", True, "submit", True]]
                or trace["writes"] != (["set_task_completed"] if apply else [])
                or trace["state"] != ("completed" if apply else "open")
                or trace["notes"] != ("later" if mode == "row-unrelated" else "")):
            raise RuntimeError(f"Unexpected result after a list read at {mode}")
    elif mode.startswith("decision"):
        keep = mode == "decision-unrelated"
        mouse = mode == "decision-mouse"
        if (trace["keys"] != ([] if mouse else [[" ", True, "button", True]])
                or trace["gesture"] != (["mousedown", "mouseup", "click"] if mouse else ["keyup", "click"])
                or trace["writes"] != (["resolve_step"] if keep else [])
                or trace["history"].count("resolve_step") != int(keep)
                or trace["candidates"] != ([] if keep else [2])
                or (keep and (trace["notes"] != "later" or trace["steps"] != [["Check", True]]))):
            raise RuntimeError(f"Unexpected conflict decision at {mode}")
    elif mode == "draft-rename":
        if (trace["keys"] != [["x", True, "text", True]] or trace["writes"] != ["add_step"]
                or trace["steps"] != [["x", False]] or not trace.get("blocked")):
            raise RuntimeError("Draft bypassed task review")
    elif ([e[0] for e in trace["keys"]] != ["x", "x"] or trace["writes"] != ["save_task", "save_task"]
          or trace["notes"] != "x" or trace["pendingName"] != "x" or len(trace["history"]) != 1):
        raise RuntimeError("Replaying the save lost the unconfirmed name or duplicated the write")


def verify_drag(mode, trace):
    stale = mode == "drag-reorder"
    if mode == "drag-pending" and not trace.get("gripOnly"):
        raise RuntimeError("Only the pressed handle may stay interactive during a pending read")
    if (trace["errors"] or trace["submits"] or trace["writes"] != ["reorder"]
            or trace["down"] != (["A", "B"] if stale else ["A"]) or trace["up"] != len(trace["down"])
            or trace["accepted"] != ([False, True] if stale else [True])
            or trace["order"] != ("ACB" if stale else "BCA") or trace["notes"] != ("" if stale else "later")):
        raise RuntimeError(f"Unexpected pointer origin or persisted order at {mode}")


def verify_choice(mode, trace):
    _, kind, change = mode.split("-")
    cancel = change not in ("other", "retain")
    expected = ["私人" if change == "remove" else "工作",
                "工作" if change in ("other", "remove") else "私人"]
    if change == "back":
        expected.append("工作")
    if cancel:
        expected.append(expected[0])
    if (trace["errors"] or trace["keys"] or trace["cancelled"] != cancel
            or trace["labels"] != expected or trace["firstSubmits"] != int(not cancel)
            or trace["firstCalls"] != int(not cancel) or (cancel and not trace["unchanged"])
            or trace["submits"] != 1 or trace["writes"] != ["save_task"]
            or trace["gesture"] != ["mousedown", "mouseup", "click"] * (1 + int(cancel))
            or not trace["persisted"] or not trace["recipient"] or trace["updates"] != 1
            or (cancel and (not trace.get("noteKept") or (kind == "tag" and not trace.get("changed"))))):
        raise RuntimeError(f"Unexpected selection or save after a directory change at {mode}")


def verify(mode, trace):
    if trace.get("timeout"):
        raise TimeoutError(f"WKWebView timed out at {mode}")
    if mode == "calendar-save":
        if (trace["errors"] or trace["submits"] != 1 or not trace["persisted"] or not trace["same_request"]
                or trace["writes"] != ["save_task"] * 2 or len(trace["keys"]) != 4
                or [key[0] for key in trace["keys"]] != ["x", "Enter", "Escape", "Enter"]
                or any(not same or not trusted for _, same, _, trusted in trace["keys"])):
            raise AssertionError(trace)
    elif mode == "calendar-toggle":
        if (trace["errors"] or trace["submits"] or not trace.get("focusKept") or not trace["persisted"]
                or trace["keys"] != [[" ", True, "submit", True], ["Enter", True, "submit", True]]
                or trace["writes"] != ["set_task_completed"] * 2
                or trace["states"] != ["完成 WK-Day", "重新打开 WK-Day", "完成 WK-Day"]):
            raise AssertionError(trace)
    elif mode in CASES:
        kind = CASES[mode]
        expected = int(mode == "title")
        if (trace["errors"] or trace["keys"] != [["Enter", True, kind, True]]
                or trace["submits"] != expected or trace["save_requests"] != expected
                or trace["saved_titles"] != (["WK-Enter-title"] if expected else [])):
            raise RuntimeError(f"Unexpected Enter behavior at {mode}")
    elif mode in SPACE:
        verify_space(mode, trace)
    elif mode in DETAIL:
        verify_detail(mode, trace)
    elif mode in DRAG:
        verify_drag(mode, trace)
    elif mode in CHOICES:
        verify_choice(mode, trace)
    elif mode in invitations.MODES:
        invitations.verify(mode, trace)
    elif mode in FIXED:
        ids = trace.get("expected", [])
        expected = ["filters"] if mode == "fixed-filter" else ids
        if mode == "fixed-selection-review":
            ids = [trace["seed"], *ids]
            if len(set(ids)) != 3:
                raise RuntimeError("Expected three distinct selection targets")
        if (trace["errors"] or trace["submits"] or trace["writes"] or not trace["persisted"]
                or trace["selections"] != ids or trace.get("checked", []) != ids
                or (mode.startswith("fixed-selection") and len(set(expected)) != 2)
                or (mode == "fixed-filter" and not trace["expanded"])
                or trace["hits"] != [[kind, target] for target in expected for kind in ("mousedown", "mouseup", "click")]):
            raise RuntimeError(f"Unexpected fixed gesture at {mode}")
    elif mode in HANDOFF:
        draft = mode == "held-draft"
        if (trace["errors"] or len(trace["keys"]) != 3 or trace["repeats"] != [False, True, False]
                or not all(key == "Enter" and same and trusted for key, same, _, trusted in trace["keys"])
                or not trace["held"] or not trace["continued"] or not trace["persisted"]
                or trace["submits"] != int(draft) or trace["writes"] != (["rename_tag"] if draft else [])):
            raise RuntimeError(f"Unexpected repeated Enter at {mode}")
    elif mode in (*REVOKE, *ABOUT):
        if trace["errors"] or trace["submits"]:
            raise RuntimeError(f"Unexpected error or submit at {mode}")
        if mode in REVOKE:
            twice = mode == "revoke-twice"
            repeats = [False] if mode == "revoke-once" else [False, mode == "revoke-held"]
            if (trace["repeats"] != repeats
                    or any(key != "Enter" or not same or not trusted for key, same, _, trusted in trace["keys"])
                    or trace["writes"] != (["ai_revoke"] if twice else [])
                    or trace["remaining"] != int(not twice)):
                raise RuntimeError(f"Unexpected revocation at {mode}")
        elif (trace["draft"] != ["Draft", "Unconfirmed"] or trace["save_requests"] or trace["saved_titles"]
              or (mode == "about-click" and not trace.get("trustedClick"))
              or (mode == "about-escape" and trace["keys"] != [["Escape", True, "button", True]])):
            raise RuntimeError(f"Unexpected draft or focus at {mode}")
    elif mode in EDIT:
        if trace["errors"] or any(not same or not trusted for _, same, _, trusted in trace["keys"]):
            raise RuntimeError(f"Unexpected input events at {mode}")
        if mode == "ime-collapse":
            if (not trace.get("marked") or trace["submits"] != 1 or trace["writes"] != ["save_task"]
                    or trace["saved"] != [("x", "候選", None)]):
                raise RuntimeError("Interrupted composition changed the submitted task")
            return
        valid = mode == "interval-1e02"
        partial = mode == "until-partial"
        (_, _, saved), = trace["saved"]
        keys = ["Backspace"] if partial else list(mode.split("-")[1])
        if (trace["submits"] or [event[0] for event in trace["keys"]] != keys
                or trace["partial"] != partial or trace["writes"] != (["set_recurrence"] if valid else [])
                or saved["interval"] != (100 if valid else 1) or saved["until"] != "2027-01-02"):
            raise RuntimeError(f"Unexpected recurrence edit at {mode}")
    else:
        raise ValueError(f"Unknown native case {mode}")


def main():
    modes = (*CASES, *SPACE, *DETAIL, *DRAG, *invitations.MODES, *REVOKE, *ABOUT, *EDIT, *CHOICES, *HANDOFF, *FIXED, "calendar-toggle", "calendar-save")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--receipt", type=Path, help="New JSON evidence file, also on failure")
    parser.add_argument("--case", choices=modes, help="Isolate a single case for diagnosis")
    args = parser.parse_args()
    if platform.system() != "Darwin":
        parser.error("Requires a macOS desktop session and Xcode Command Line Tools")
    if args.receipt and args.receipt.exists():
        parser.error("Choose a new receipt path")
    selected = (args.case,) if args.case else modes
    with tempfile.TemporaryDirectory(prefix="listcove-enter-") as directory:
        tmp = Path(directory).resolve()
        driver = build(tmp)
        result = {"platform": platform.platform(), "driver_sha256": file_sha256(driver),
                  "assets": {p.name: file_sha256(p) for p in sorted((tmp / "dist/assets").iterdir()) if p.is_file()},
                  "selected": selected, "cases": {}}
        try:
            for mode in selected:
                trace = {}
                trace = run_case(tmp, driver, mode)
                verify(mode, trace)
                # The assertion consumes the exact scripted keys. Retain only
                # structural evidence, even for a successful run.
                trace.pop("keys", None)
                result["cases"][mode] = trace
                print(mode, "passed", flush=True)
        except BaseException as error:
            keys = ("events", "webkit", "writes", "submits", "progress", "points", "hits", "expected", "checked", "expanded", "selections")
            failure = {key: trace[key] for key in keys if key in trace}
            failure.update(mode=mode, error=type(error).__name__,
                           stage="verify" if trace and not trace.get("timeout") else "run")
            result["failure"] = failure
            print(json.dumps(failure), file=sys.stderr, flush=True)
            raise
        finally:
            if args.receipt:
                args.receipt.parent.mkdir(parents=True, exist_ok=True)
                with args.receipt.open("x", encoding="utf-8") as fp:
                    json.dump(result, fp, indent=2)
                    fp.write("\n")


if __name__ == "__main__":
    main()
