"""Verify native Enter handling in a production ListCove UI running under WKWebView."""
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


def run_case(tmp, driver, mode):
    workspace = tmp / mode
    driver_input(driver, workspace, {"op": "create_tag", "input": {"name": "WK-tag"}})
    script = tmp / "case.js"
    script.write_text(f"const mode = {json.dumps(mode)};\n" + (HERE / "enter.js").read_text(encoding="utf-8"),
                      encoding="utf-8")
    saves = 0

    # Serialize requests to the same Rust host. Only the isolated test page
    # may call the small subset of commands needed to exercise this form.
    class Page(SimpleHTTPRequestHandler):
        timeout = 10

        def __init__(self, *args):
            super().__init__(*args, directory=tmp / "dist")

        def log_message(self, *args):
            pass

        def do_POST(self):
            nonlocal saves
            if (self.path != "/form" or self.headers.get("Origin") != origin
                    or self.headers.get_content_type() != "application/json"):
                self.send_error(403)
                return
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if request["op"] not in COMMANDS:
                self.send_error(400)
                return
            saves += request["op"] == "save_task"
            host.stdin.write(json.dumps(request).encode() + b"\n")
            host.stdin.flush()
            body = host.stdout.readline()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with subprocess.Popen([driver, workspace], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as host:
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
    # Reopen the workspace after closing the writer to check persisted tasks.
    tasks = driver_input(driver, workspace, {"op": "snapshot", "input": {}})["tasks"]
    trace.update(save_requests=saves, saved_titles=[task["title"] for task in tasks])
    return trace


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
        if args.receipt:
            args.receipt.parent.mkdir(parents=True, exist_ok=True)
            with args.receipt.open("x", encoding="utf-8") as fp:
                json.dump(result, fp, indent=2)
                fp.write("\n")


if __name__ == "__main__":
    main()
