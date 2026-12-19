"""Verify native keyboard and pointer handling in the production ListCove UI under WKWebView."""
import argparse
import json
import platform
import subprocess
import sys
import tempfile
import threading
from http.server import HTTPServer, SimpleHTTPRequestHandler
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(ROOT))
from scripts.platform.install_smoke import driver_input, file_sha256

CASES = {"title": "text", "search": "text", "checkbox": "checkbox", "radio": "radio", "important": "checkbox"}
SPACE = ("step-control", "step-merge", "generate-control", "generate-merge")
REVOKE = ("revoke-once", "revoke-held", "revoke-twice")
EDIT = ("interval-1e02", "interval-1e03", "until-partial", "ime-collapse")
ABOUT = ("about-click", "about-escape")
COMMANDS = {"desktop_clock", "list_timezones", "search_tasks", "workspace_meta",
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
    if mode in SPACE:
        peer = prepare_peer(driver, workspace, mode)
        commands.update({"set_step", "generate_occurrences", "test_merge_peer"})
    elif mode in EDIT and mode != "ime-collapse":
        task = driver_input(driver, workspace, {"op": "save_task", "input": {"task": {"title": "WK"}}})
        rule = dict(id=task["id"], start="2027-01-01", until="2027-01-02", timezone="UTC", frequency="daily")
        driver_input(driver, workspace, {"op": "set_recurrence", "input": rule})
        commands.add("set_recurrence")
    elif mode in REVOKE:
        driver_input(driver, workspace, {"op": "ai_create", "input": {"name": "WK-client"}})
        commands.update({"ai_state", "ai_revoke"})
    else:
        driver_input(driver, workspace, {"op": "create_tag", "input": {"name": "WK-tag"}})
    script = tmp / "case.js"
    script.write_text(f"const mode = {json.dumps(mode)};\n" + (HERE / "enter.js").read_text(encoding="utf-8"),
                      encoding="utf-8")
    writes = []

    # Serialize requests to the same Rust host. Only the isolated test page
    # may call the small subset of commands needed to exercise this form.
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
            if request["op"] in ("save_task", "generate_occurrences", "set_step", "ai_revoke", "set_recurrence"):
                writes.append(request["op"])
            host.stdin.write(json.dumps(request).encode() + b"\n")
            host.stdin.flush()
            body = host.stdout.readline()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with subprocess.Popen([driver, workspace], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as host:
        if mode in SPACE:
            host.stdin.write(json.dumps(dict(op="test_prepare_peer", input=[peer])).encode() + b"\n")
            host.stdin.flush()
            if "ok" not in json.loads(host.stdout.readline()):
                raise RuntimeError("Could not create the offline test peer")
        with HTTPServer(("127.0.0.1", 0), Page) as server:
            origin = f"http://127.0.0.1:{server.server_port}"
            worker = threading.Thread(target=server.serve_forever, args=(0.05,))
            worker.start()
            try:
                trace = json.loads(subprocess.check_output([tmp / "enter", script, origin], timeout=35))
            finally:
                server.shutdown()
                worker.join()
    if host.returncode:
        raise RuntimeError(f"Rust host exited with code {host.returncode}")
    if mode in REVOKE:
        clients = driver_input(driver, workspace, {"op": "ai_state", "input": {}})["clients"]
        trace.update(remaining=len(clients), writes=writes)
        return trace
    # Reopen the workspace after closing the writer to check persisted tasks.
    tasks = driver_input(driver, workspace, {"op": "snapshot", "input": {}})["tasks"]
    if mode in EDIT:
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--receipt", type=Path, help="New JSON evidence file")
    args = parser.parse_args()
    if platform.system() != "Darwin":
        parser.error("Requires a macOS desktop session and Xcode Command Line Tools")
    if args.receipt and args.receipt.exists():
        parser.error("Choose a new receipt path")
    with tempfile.TemporaryDirectory(prefix="listcove-enter-") as directory:
        tmp = Path(directory).resolve()
        driver = build(tmp)
        result = {"platform": platform.platform(), "driver_sha256": file_sha256(driver),
                  "assets": {p.name: file_sha256(p) for p in sorted((tmp / "dist/assets").iterdir()) if p.is_file()},
                  "cases": {}}
        for mode, kind in CASES.items():
            trace = run_case(tmp, driver, mode)
            result["cases"][mode] = trace
            print(mode, trace, flush=True)
            expected = int(mode == "title")
            if (trace["errors"] or trace["keys"] != [["Enter", True, kind, True]]
                    or trace["submits"] != expected or trace["save_requests"] != expected
                    or trace["saved_titles"] != (["WK-Enter-title"] if expected else [])):
                raise RuntimeError(f"Unexpected Enter behavior at {mode}")
        for mode in SPACE:
            trace = run_case(tmp, driver, mode)
            result["cases"][mode] = trace
            print(mode, trace, flush=True)
            verify_space(mode, trace)
        for mode in (*REVOKE, *ABOUT):
            trace = run_case(tmp, driver, mode)
            result["cases"][mode] = trace
            print(mode, trace, flush=True)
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
        for mode in EDIT:
            trace = run_case(tmp, driver, mode)
            result["cases"][mode] = trace
            print(mode, trace, flush=True)
            if trace["errors"] or any(not same or not trusted for _, same, _, trusted in trace["keys"]):
                raise RuntimeError(f"Unexpected input events at {mode}")
            if mode == "ime-collapse":
                if (not trace.get("marked") or trace["submits"] != 1 or trace["writes"] != ["save_task"]
                        or trace["saved"] != [("x", "候選", None)]):
                    raise RuntimeError("Interrupted composition changed the submitted task")
                continue
            valid = mode == "interval-1e02"
            partial = mode == "until-partial"
            (_, _, saved), = trace["saved"]
            keys = ["Backspace"] if partial else list(mode.split("-")[1])
            if (trace["submits"] or [event[0] for event in trace["keys"]] != keys
                    or trace["partial"] != partial or trace["writes"] != (["set_recurrence"] if valid else [])
                    or saved["interval"] != (100 if valid else 1) or saved["until"] != "2027-01-02"):
                raise RuntimeError(f"Unexpected recurrence edit at {mode}")
        if args.receipt:
            args.receipt.parent.mkdir(parents=True, exist_ok=True)
            with args.receipt.open("x", encoding="utf-8") as fp:
                json.dump(result, fp, indent=2)
                fp.write("\n")


if __name__ == "__main__":
    main()
