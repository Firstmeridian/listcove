"""Exercise package installation and upgrade with a private disposable workspace."""
import argparse
import base64
from contextlib import closing, contextmanager
import datetime
import ctypes
import hashlib
import json
import os
import platform
import plistlib
import shutil
import sqlite3
import subprocess
import tempfile
import time
import uuid
from pathlib import Path

if __package__:
    from .webview_runtime import webview_receipt
else:
    from webview_runtime import webview_receipt


ROOT = Path(__file__).resolve().parents[2]
SYSTEM = platform.system()


def command(*args, **kwargs):
    return subprocess.run([str(arg) for arg in args], check=True, **kwargs)


def file_sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream,"sha256").hexdigest()


def metadata(directory):
    info = json.loads((directory / "build.json").read_text())
    package = directory / info["package"]
    if file_sha256(package) != info["sha256"]:
        raise ValueError(f"Installer digest mismatch for {package}")
    return package, info


def check_storage_version(workspace, phase, label, expected):
    uri = (workspace / "workspace.sqlite3").resolve().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as reader:
        actual = reader.execute("PRAGMA user_version").fetchone()[0]
    phase[label] = actual
    if actual != expected:
        raise RuntimeError(f"{label}: expected SQLite user_version {expected}, found {actual}")


def check_build_identity(exe, info, phase):
    actual = command(exe, "--version", capture_output=True, text=True, timeout=12).stdout.strip()
    expected = f"ListCove {info['version']} ({info['git_head'][:12]})"
    if actual != expected:
        raise RuntimeError(f"Expected installed build {expected}, found {actual}")
    phase["version_line"] = actual
    print(f"Installed build: {actual}", flush=True)


def verify_licenses(directory, phase):
    license_bytes = (directory / "ListCove-LICENSE.txt").read_bytes()
    if license_bytes != (ROOT / "LICENSE").read_bytes():
        raise RuntimeError("Installed MIT license differs from the project license")
    notice_bytes = (directory / "Third-party.txt").read_bytes()
    content = notice_bytes.decode("utf-8")
    for required in ("Rust: rusqlite ", "Rust: automerge ", "npm: react ", "License and notice texts"):
        if required not in content:
            raise RuntimeError(f"Missing installed third-party declaration: {required}")
    phase["installed_licenses_directory"] = str(directory)
    phase["installed_license_sha256"] = hashlib.sha256(license_bytes).hexdigest()
    phase["installed_notices_sha256"] = hashlib.sha256(notice_bytes).hexdigest()


def install(package, info, tmp, phase):
    target = tmp / "Applications"
    target.mkdir(exist_ok=True)
    if SYSTEM == "Darwin":
        mount = tmp / "image"
        mount.mkdir(exist_ok=True)
        command("hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mount, package)
        try:
            app = target / "ListCove.app"
            staged = tmp / "staged.app"
            command("ditto", mount / "ListCove.app", staged)
            if app.exists():
                app.rename(tmp / "previous.app")
            staged.rename(app)
        finally:
            command("hdiutil", "detach", mount)
        pl = plistlib.loads((app / "Contents/Info.plist").read_bytes())
        if pl["CFBundleShortVersionString"] != info["version"]:
            raise RuntimeError("Installed application bundle version mismatch")
        phase["installed_product_version"] = pl["CFBundleShortVersionString"]
        phase["installation"] = "Read-only DMG mounted and bundle copied to the test Applications directory"
        command("codesign", "--verify", "--deep", "--strict", app)
        desc = command("codesign", "-dv", "--verbose=4", app, capture_output=True, text=True).stderr
        phase["codesign"] = [line for line in desc.splitlines() if line.startswith(("Signature=", "TeamIdentifier=", "Authority="))]
        phase["notarization"] = "No notarization request; locally ad-hoc signed candidate"
        verify_licenses(app / "Contents/Resources/licenses", phase)
        return app / "Contents" / "MacOS" / pl["CFBundleExecutable"]
    if SYSTEM == "Linux":
        pkg = command("dpkg-deb", "-f", package, "Package", capture_output=True, text=True).stdout.strip()
        command("sudo", "apt-get", "install", "-y", "--allow-downgrades", package.resolve())
        actual = command("dpkg-query", "-W", "-f=${Version}", pkg, capture_output=True, text=True).stdout
        if actual != info["version"]:
            raise RuntimeError(f"Installed DEB version {actual}")
        phase["installed_product_version"] = actual
        phase["installation"] = f"DEB installed and {pkg} version verified in dpkg"
        paths = command("dpkg", "-L", pkg, capture_output=True, text=True).stdout.splitlines()
        installed_licenses = [Path(p).parent for p in paths if p.endswith("/licenses/ListCove-LICENSE.txt")]
        if len(installed_licenses) != 1 or str(installed_licenses[0] / "Third-party.txt") not in paths:
            raise RuntimeError("Installed DEB does not own both license files")
        verify_licenses(installed_licenses[0], phase)
        return Path(next(p for p in paths if p == "/usr/bin/listcove"))
    install_dir = target / "ListCove"
    # NSIS /D must be the last argument. A raw Windows command line keeps it
    # unquoted as NSIS requires even if the parent directory contains spaces.
    command_line = f'"{package.resolve()}" /S /D={install_dir}'
    subprocess.run(command_line, timeout=240, check=True)
    executable = next(p for p in install_dir.glob("*.exe") if p.stem.lower()=="listcove")
    ps = "(Get-Item -LiteralPath $env:LISTCOVE_TEST_BINARY).VersionInfo.ProductVersion"
    version = command("powershell", "-NoProfile", "-Command", ps, capture_output=True, text=True,
                      env=dict(os.environ, LISTCOVE_TEST_BINARY=str(executable))).stdout.strip()
    if version.removesuffix(".0") != info["version"] and version != info["version"]:
        raise RuntimeError(f"Installed Windows product version {version}, expected {info['version']}")
    phase["installed_product_version"] = version
    phase["installation"] = "NSIS silent install to the test path; product version read from installed executable"
    verify_licenses(executable.parent / "licenses", phase)
    return executable


def uninstall_windows(directory):
    uninstaller = directory/"Applications"/"ListCove"/"uninstall.exe"
    if uninstaller.is_file() and (uninstaller.parent/"listcove.exe").is_file():
        # _?= makes NSIS run in place so we can wait for registry cleanup.
        subprocess.run(f'"{uninstaller}" /S _?={uninstaller.parent}',check=True,timeout=180)


def fresh_install(package,info,tmp,phase):
    if SYSTEM=="Linux":
        pkg = command("dpkg-deb","-f",package,"Package",capture_output=True,text=True).stdout.strip()
        command("sudo","apt-get","remove","-y",pkg)
        if Path("/usr/bin/listcove").exists():
            raise RuntimeError("Prior Linux executable remained after package removal")
    elif SYSTEM=="Windows":
        uninstall_windows(tmp)
        if (tmp/"Applications"/"ListCove"/"listcove.exe").is_file():
            raise RuntimeError("Prior Windows executable remained after uninstall")
    fresh_prefix=tmp/"fresh-install"
    fresh_prefix.mkdir()
    return install(package,info,fresh_prefix,phase)


def visible_window(pid, helper):
    if SYSTEM == "Darwin":
        p = subprocess.run([str(helper), str(pid)], capture_output=True, text=True)
        return p.stdout.strip() if p.returncode == 0 else ""
    if SYSTEM == "Linux":
        p = subprocess.run(["xdotool", "search", "--onlyvisible", "--pid", str(pid)], capture_output=True, text=True)
        return f"X11 windows {p.stdout.split()}" if p.returncode == 0 and p.stdout.strip() else ""
    from ctypes import wintypes
    ids = []
    user = ctypes.windll.user32
    prototype = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user.GetWindowThreadProcessId.argtypes = (wintypes.HWND, ctypes.POINTER(wintypes.DWORD))
    user.IsWindowVisible.argtypes = (wintypes.HWND,)
    user.GetWindowRect.argtypes = (wintypes.HWND, ctypes.POINTER(wintypes.RECT))

    @prototype
    def check(hwnd, unused):
        owner, rect = wintypes.DWORD(), wintypes.RECT()
        user.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid and user.IsWindowVisible(hwnd) and user.GetWindowRect(hwnd, ctypes.byref(rect)):
            if rect.right-rect.left >= 300 and rect.bottom-rect.top >= 300:
                ids.append(hex(hwnd))
        return True

    user.EnumWindows(check, 0)
    return f"Win32 windows {ids}" if ids else ""


def driver_input(driver, workspace, request):
    response = command(driver, workspace, input=json.dumps(request)+"\n",
                       encoding="utf-8", capture_output=True, timeout=30)
    result = json.loads(response.stdout)
    if "error" in result:
        raise RuntimeError("Workspace fixture setup failed: "+result["error"])
    return result["ok"]


def mcp(exe, env, name, arguments, *, expect_denied=False):
    messages = [
        {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18",
         "capabilities":{},"clientInfo":{"name":"install acceptance","version":"1"}}},
        {"jsonrpc":"2.0","method":"notifications/initialized"},
        {"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":name,"arguments":arguments}},
    ]
    result = command(exe, "--mcp", env=env, input="".join(json.dumps(m)+"\n" for m in messages),
                     encoding="utf-8", capture_output=True, timeout=30)
    replies = [json.loads(row) for row in result.stdout.splitlines() if row]
    if [v.get("id") for v in replies] != [1,2] or replies[0]["result"]["serverInfo"]["name"] != "ListCove":
        raise RuntimeError("Installed adapter did not initialize")
    reply = replies[-1]
    if expect_denied:
        if (reply.get("error",{}).get("code") == -32000
                and "credential" in reply["error"].get("message","").lower()):
            return
        raise RuntimeError("The restored host did not reject the prior installation's credential")
    if "error" in reply or reply["result"].get("isError"):
        raise RuntimeError(f"Installed host rejected {name}: {reply}")
    return reply["result"]["structuredContent"]


def verify_notification(exe, env, phase):
    if SYSTEM == "Windows":
        phase["permission_before_first_reminder"] = command(exe, "--notification-status", env=env,
                                      capture_output=True, encoding="utf-8", timeout=15).stdout.strip()
    marker = f"ListCove notification {uuid.uuid4()}"
    when = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(seconds=1)).isoformat()
    saved = mcp(exe,env,"create_tasks",{"tasks":[{"title":marker,"list_id":"inbox",
                "reminder":{"at":when,"timezone":"UTC"}}],"idempotency_key":str(uuid.uuid4())})
    task_id = saved["object_ids"][0]
    if SYSTEM == "Linux":
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            # This check runs in the disposable CI D-Bus session. Dunst moves
            # displayed items into its observable history when closed.
            command("dunstctl","close-all",timeout=5)
            history = command("dunstctl","history",capture_output=True,text=True,timeout=5).stdout
            if marker in history:
                phase["native_notification"] = "Unique task title observed in dunst notification history on the test display"
                return task_id
            time.sleep(.5)
        raise RuntimeError("Runtime reminder did not reach the notification daemon")
    probe = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
             str(ROOT/"scripts/platform/windows_notification.ps1")]
    phase["native_notification_permission"] = command(exe, "--notification-status", env=env,
                                   capture_output=True, encoding="utf-8", timeout=15).stdout.strip()
    diagnostics = subprocess.run(probe, capture_output=True, encoding="utf-8", errors="replace", timeout=30)
    if diagnostics.returncode:
        phase["windows_notification_environment_error"] = diagnostics.stderr.strip()[:2000]
    else:
        phase["windows_notification_environment"] = json.loads(diagnostics.stdout)
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        check = subprocess.run([*probe,"-History"],capture_output=True,
                               env=dict(env, LISTCOVE_TEST_TOAST=marker),timeout=10)
        if check.returncode==0:
            phase["native_notification"] = "Unique task title observed in Windows toast history"
            phase["toast_observed"] = True
            return task_id
        if check.returncode == 2:
            phase["toast_history_error"] = check.stderr.decode("utf-8", errors="replace").strip()[:2000]
        time.sleep(1)
    phase["native_notification"] = "Windows toast history unavailable or no matching toast observed"
    phase["toast_observed"] = False
    return task_id


@contextmanager
def installed_window(exe, env, workspace, helper, phase):
    discovery = workspace/"mcp-endpoint.json"
    previous_endpoint = discovery.read_bytes() if discovery.is_file() else None
    started = time.monotonic()
    with tempfile.TemporaryFile() as stderr, subprocess.Popen([str(exe)], env=env,
            stdin=subprocess.DEVNULL, stderr=stderr if SYSTEM=="Windows" else None) as app:
        try:
            while time.monotonic()-started < 60:
                if app.poll() is not None:
                    raise RuntimeError(f"Installed desktop exited early: {app.returncode}")
                window = visible_window(app.pid, helper)
                if window and discovery.is_file() and discovery.read_bytes() != previous_endpoint:
                    break
                time.sleep(.3)
            else:
                raise TimeoutError("Installed app window or local host unavailable")
            phase["window"] = window
            phase["startup_seconds"] = round(time.monotonic()-started,3)
            phase["webview"] = webview_receipt(app.pid)
            yield
        finally:
            app.terminate()
            try:
                app.wait(15)
            except subprocess.TimeoutExpired:
                app.kill()
                app.wait()
            if SYSTEM=="Windows":
                stderr.seek(0)
                phase["runtime_reminder_errors"] = [line[:2000] for line in
                    stderr.read().decode("utf-8", errors="replace").splitlines()
                    if line.startswith("ListCove reminder:")][-5:]


def run_smoke(args, tmp, receipt):
    workspace = tmp / "workspace"
    driver = args.driver.resolve()
    helper = tmp / "window-probe"
    if SYSTEM == "Darwin":
        command("swiftc", "-module-cache-path", tmp/"swift-cache", ROOT/"scripts/platform/window.swift", "-o", helper)
    fixture_dir = args.packages.resolve() / "fixture"
    fixture_pkg, fixture_info = metadata(fixture_dir)
    fixture_driver = fixture_dir / ("form_driver.exe" if SYSTEM=="Windows" else "form_driver")
    if fixture_driver.name != fixture_info["driver"] or file_sha256(fixture_driver) != fixture_info["driver_sha256"]:
        raise ValueError("Fixture driver digest differs from its build receipt")
    client = driver_input(fixture_driver, workspace, {"op":"ai_create","input":{"name":"package acceptance"}})
    driver_input(fixture_driver, workspace, {"op":"ai_grant","input":{"id":client["id"],"tools":["create_tasks","get_task"],"list_ids":["inbox"]}})
    if args.native_notification:
        driver_input(fixture_driver,workspace,{"op":"test_enable_local_reminders","input":{}})
    env = dict(os.environ, LISTCOVE_WORKSPACE=str(workspace), LISTCOVE_TOKEN=client["token"])
    task_id, marker = None, f"Upgrade 验收 {uuid.uuid4()}"
    windows_notification_issue = None
    for stage in ("fixture","candidate"):
        notification_id = None
        pkg, info = (fixture_pkg, fixture_info) if stage=="fixture" else metadata(args.packages.resolve()/stage)
        phase = {"phase":stage,"package":str(pkg),"version":info["version"],"webview":webview_receipt(),
                 "sha256":info["sha256"],"source_revision":info["git_head"]}
        receipt["stages"].append(phase)
        if stage == "fixture":
            phase["setup_driver_sha256"] = fixture_info["driver_sha256"]
        exe = install(pkg, info, tmp, phase)
        phase["installed_executable"] = str(exe)
        phase["installed_sha256"] = file_sha256(exe)
        if SYSTEM == "Darwin":
            permission = command(exe, "--notification-status", capture_output=True, text=True, timeout=12).stdout.strip()
            if permission not in ("authorized", "provisional", "not-determined", "denied"):
                raise RuntimeError(f"Installed bundle could not read macOS notification permission: {permission}")
            phase["native_notification_permission"] = permission
        if stage == "candidate":
            check_build_identity(exe, info, phase)
            check_storage_version(workspace, phase, "user_version_before_launch", 1)
        with installed_window(exe,env,workspace,helper,phase):
            if stage == "fixture":
                saved = mcp(exe,env,"create_tasks",{"tasks":[{"title":marker,"list_id":"inbox"}],"idempotency_key":str(uuid.uuid4())})
                task_id = saved["object_ids"][0]
            row = mcp(exe,env,"get_task",{"id":task_id})
            if row.get("id") != task_id or row.get("title") != marker:
                raise RuntimeError("Installed host returned incorrect task after restart or upgrade")
            check_storage_version(workspace, phase, "user_version_after_mcp", 1 if stage=="fixture" else 2)
            phase["task_id"] = task_id
            phase["mcp"] = "initialized; read back original id and title"
            if stage=="fixture":
                phase["mcp"] += "; created via installed adapter"
            elif args.native_notification:
                if SYSTEM == "Windows":
                    try:
                        notification_id = verify_notification(exe,env,phase)
                    except (RuntimeError, subprocess.SubprocessError, ValueError) as error:
                        windows_notification_issue = f"Windows notification probe failed: {error}"
                else:
                    notification_id = verify_notification(exe,env,phase)
        if notification_id is not None:
            issued = driver_input(driver,workspace,{"op":"test_delivery_receipt","input":{"id":notification_id}})["issued"]
            phase["native_notification_accepted_calls"] = issued
            if SYSTEM == "Windows":
                phase["native_notification_permission"] = command(exe, "--notification-status", env=env,
                                     capture_output=True, encoding="utf-8", timeout=15).stdout.strip()
                print("Windows notification verification", json.dumps({key:value for key,value in
                    phase.items() if key in ("permission_before_first_reminder","native_notification_permission","native_notification_accepted_calls",
                    "windows_notification_environment","windows_notification_environment_error","runtime_reminder_errors",
                    "toast_history_error","toast_observed")}), flush=True)
            if SYSTEM == "Windows" and (issued != 1 or not phase.get("toast_observed")):
                windows_notification_issue = (f"Windows notification: {issued} confirmed submissions, "
                                               f"history observed={phase.get('toast_observed')}")
            elif issued != 1:
                raise RuntimeError("Desktop did not record exactly one successful native notification submission")

    verify_restore(pkg,info,env,driver,workspace,tmp,helper,task_id,marker,receipt)
    receipt["package_lifecycle"] = "passed"
    if windows_notification_issue:
        raise RuntimeError(windows_notification_issue)


def verify_restore(pkg, info, old_env, driver, workspace, tmp, helper, task_id, title, receipt):
    fresh = tmp/"restore-new-install"
    attachment = tmp/"reading-notes.bin"
    payload = bytes(range(256)) + b"\x00offline notes\xff"
    attachment.write_bytes(payload)
    backup = tmp/"listcove-backup"
    def invoke(root,op,**fields):
        return driver_input(driver,root,{"op":op,"input":fields})

    row = invoke(workspace,"add_step",id=task_id,title="Review restored file")
    step = next(s for s in row["steps"] if s["title"]=="Review restored file")
    row = invoke(workspace,"add_attachment",id=task_id,path=str(attachment))
    link = next(a for a in row["attachments"] if a["name"]==attachment.name)
    original = invoke(workspace,"snapshot")
    original_history = invoke(workspace,"history",id=task_id)
    before_sha = hashlib.sha256(payload).hexdigest()
    if link["sha256"] != before_sha:
        raise RuntimeError("Original attachment digest mismatch")
    result = invoke(workspace,"backup",path=str(backup))
    # Remove the input file, then exercise restore into an unused application data root.
    attachment.unlink()
    phase={"phase":"candidate-clean-install-restore","package":str(pkg),"version":info["version"],"webview":webview_receipt(),
           "sha256":info["sha256"],"source_revision":info["git_head"]}
    receipt["stages"].append(phase)
    exe=fresh_install(pkg,info,tmp,phase)
    phase["installed_executable"]=str(exe)
    phase["installed_sha256"]=file_sha256(exe)
    check_build_identity(exe, info, phase)
    invoke(fresh,"restore_backup",path=str(backup))
    restored = invoke(fresh,"snapshot")
    if restored["workspace_id"]!=original["workspace_id"] or restored["writer_id"]==original["writer_id"]:
        raise RuntimeError("Incorrect workspace or duplicated writer after restore")
    if invoke(fresh,"history",id=task_id)!=original_history:
        raise RuntimeError("Restored history differs")
    row = invoke(fresh,"get_task",id=task_id)
    if step not in row["steps"] or link not in row["attachments"]:
        raise RuntimeError("Restored step or attachment lost its parent task")
    contents = invoke(fresh,"read_attachment",id=task_id,attachment_id=link["id"])
    after_sha = hashlib.sha256(base64.b64decode(contents["bytes_base64"], validate=True)).hexdigest()
    if after_sha!=before_sha:
        raise RuntimeError("Recovered attachment bytes differ")
    client = invoke(fresh,"ai_create",name="restored installation")
    invoke(fresh,"ai_grant",id=client["id"],tools=["get_task"],list_ids=["inbox"])
    env=dict(old_env,LISTCOVE_TOKEN=client["token"],LISTCOVE_WORKSPACE=str(fresh))
    phase.update({"task_id":task_id,
           "attachment_id":link["id"],"step_id":step["id"],"original_sha256":before_sha,
           "restored_sha256":after_sha,"backup_sha256":result["sha256"],"history_events":len(original_history["events"]),
           "fresh_writer":True,"backup_restore_entry":"Production host commands invoked by form_driver while desktop closed"})
    with installed_window(exe,env,fresh,helper,phase):
        recovered=mcp(exe,env,"get_task",{"id":task_id})
        if recovered["id"]!=task_id or recovered["title"]!=title or step not in recovered["steps"]:
            raise RuntimeError("Installed candidate could not read restored task and step")
        check_storage_version(fresh, phase, "user_version_after_restore", 2)
        mcp(exe,dict(env,LISTCOVE_TOKEN=old_env["LISTCOVE_TOKEN"]),"get_task",{"id":task_id},expect_denied=True)
        phase["mcp"]="Recovered task and step read through installed stdio; prior credential rejected"
        def device_cert(root):
            return json.loads((root/"device/device-key.json").read_bytes())["cert"]
        if device_cert(workspace)==device_cert(fresh):
            raise RuntimeError("Device certificate was reused")
        phase["fresh_device"]=True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--packages",required=True,type=Path)
    parser.add_argument("--driver",required=True,type=Path)
    parser.add_argument("--receipt",required=True,type=Path)
    parser.add_argument("--allow-system-install",action="store_true",
                        help="Allow DEB/NSIS to register/replace ListCove on this test device")
    parser.add_argument("--native-notification",action="store_true",
                        help="Check notification delivery in an isolated Linux D-Bus or Windows desktop session")
    args=parser.parse_args()
    if args.native_notification and SYSTEM not in ("Linux","Windows"):
        parser.error("The automated native notification probe supports Windows and Linux")
    if SYSTEM!="Darwin" and not args.allow_system_install:
        parser.error("DEB/NSIS install and upgrade the system-registered ListCove package; pass --allow-system-install on a test machine")
    receipt = {"platform":platform.platform(),"machine":platform.machine(),"stages":[],
               "upgrade_scope":"lower package version replaced by the candidate, reusing the same workspace"}
    try:
        with tempfile.TemporaryDirectory(prefix="listcove-install-") as work:
            root=Path(work).resolve()
            try:
                run_smoke(args,root,receipt)
            finally:
                if SYSTEM=="Windows":
                    for directory in [root,root/"fresh-install"]:
                        uninstall_windows(directory)
        receipt["result"]="passed"
    except Exception as exc:
        receipt.update(result="failed",error=str(exc))
        raise
    finally:
        args.receipt.parent.mkdir(parents=True,exist_ok=True)
        args.receipt.write_text(json.dumps(receipt,indent=2)+"\n")


if __name__ == "__main__":
    main()
