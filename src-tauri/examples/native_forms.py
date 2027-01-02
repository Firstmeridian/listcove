"""Observe the real macOS window and run the native form/MCP round trip."""
import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def capture(receipt):
    target = Path(os.getenv("CARGO_TARGET_DIR", ROOT / "target")).resolve()
    with tempfile.TemporaryDirectory(prefix="listcove-native-window-") as directory:
        private = Path(directory)
        for src, name in [(target/"debug/examples/native_forms","native_forms"),
                          (target/"debug/listcove","listcove"),
                          (target/"debug/examples/form_driver","form_driver")]:
            dest = private/name
            shutil.copy2(src, dest)
            receipt[name+"_sha256"] = sha(dest)
        workspace = private/"workspace"
        env = dict(os.environ, LISTCOVE_WORKSPACE=str(workspace),
                   LISTCOVE_APP_BINARY=str(private/"listcove"))
        probe = private/"window-probe"
        subprocess.run(["swiftc","-module-cache-path",str(ROOT/".verify/swift-cache"),
                        ROOT/"scripts/platform/window.swift","-o",probe],check=True)
        with subprocess.Popen([private/"native_forms"],env=env,stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT,text=True) as app:
            receipt["pid"] = app.pid
            start = time.monotonic()
            try:
                while time.monotonic()-start<55 and app.poll() is None:
                    observed=subprocess.run([probe,str(app.pid)],capture_output=True,text=True)
                    if observed.returncode==0 and observed.stdout.strip():
                        receipt["window_server"]=observed.stdout.strip()
                        receipt["time_to_observed_window_seconds"]=round(time.monotonic()-start,3)
                        break
                    time.sleep(.1)
                output,_ = app.communicate(timeout=80)
            finally:
                if app.poll() is None:
                    app.terminate()
                    try:
                        app.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        app.kill()
                        app.wait()
            print(output,flush=True)
            records = [json.loads(line.removeprefix("native_forms ")) for line in output.splitlines()
                       if line.startswith("native_forms ")]
            if records:
                receipt["roundtrip"] = records[-1]
            if not receipt.get("window_server") or app.returncode!=0 or not records or not records[-1].get("passed"):
                raise RuntimeError(f"Window/form/MCP acceptance failed, exit={app.returncode}")
        evidence=receipt["roundtrip"]
        version, revision, system = evidence["webview"]["aboutSettings"]
        cli = subprocess.check_output([private/"listcove", "--version"], text=True, timeout=10).strip()
        head = (subprocess.check_output(["git","rev-parse","HEAD"],cwd=ROOT,text=True).strip()[:12]
                if (ROOT/".git").exists() else None)
        if (cli != f"ListCove {version} ({head or 'unknown'})" or not system.startswith("macOS ")
                or (head and revision != head) or (not head and revision not in ("不可用", "Unavailable"))):
            raise RuntimeError("About and the app executable report different build information")
        receipt["version_line"] = cli
        url=evidence["webview"]["page_url"]
        if not url.startswith("tauri://localhost/"):
            raise RuntimeError(f"Expected bundled resources, observed {url}")
        reopened=subprocess.run([private/"form_driver",workspace],input='{"op":"snapshot","input":{}}\n',
                                text=True,capture_output=True,check=True)
        snap=json.loads(reopened.stdout)["ok"]
        actual={item["id"]:item["title"] for item in snap["tasks"]}
        expected={evidence["mcp"]["read_id"]:"ListCove from native window",
                  evidence["mcp"]["created_id"]:"ListCove MCP to window"}
        if actual!=expected:
            raise RuntimeError("Closed workspace did not reopen with the same two IDs and titles")
        receipt["reopened"]=actual
        row=next(t for t in snap["tasks"] if t["id"]==evidence["mcp"]["created_id"])
        leap={"at":"2016-12-31T23:59:60Z","timezone":"UTC"}
        if row["notes"]!="Only the notes changed" or row["due"]!=leap or row["reminder"]!=leap:
            raise RuntimeError("Native notes edit changed a stored time or failed to persist")
        receipt["reopened_edit"]={k:row[k] for k in ("notes","due","reminder")}


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--receipt",type=Path)
    args=parser.parse_args()
    if platform.system()!="Darwin":
        parser.error("WindowServer evidence requires macOS")
    receipt={"platform":platform.platform(),"architecture":platform.machine(),
             "cargo_lock_sha256":sha(ROOT/"Cargo.lock")}
    try:
        capture(receipt)
        receipt["result"]="passed"
    except Exception as error:
        receipt.update(result="failed",error=str(error))
        raise
    finally:
        output=json.dumps(receipt,ensure_ascii=False,indent=2)+"\n"
        if args.receipt:
            args.receipt.parent.mkdir(parents=True,exist_ok=True)
            args.receipt.write_text(output)
        print(output,flush=True)


if __name__=="__main__":
    main()
