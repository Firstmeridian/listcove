"""Exercise the Ubuntu DEB in an isolated WSL2 distribution on a hosted Windows VM."""
import argparse
import ctypes
from ctypes import wintypes
import hashlib
import json
import os
import platform
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import urlopen

from install_smoke import metadata

MANIFEST = "https://raw.githubusercontent.com/microsoft/WSL/main/distributions/DistributionInfo.json"


def output(data):
    encoding = "utf-16-le" if b"\0" in data or data.startswith(b"\xff\xfe") else "utf-8"
    return data.decode(encoding, errors="replace").strip("\ufeff\r\n ")


def capture(*args, timeout=90):
    job = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
    if job.returncode:
        message = output(job.stderr) or output(job.stdout)
        raise RuntimeError(f"{args[0]} {args[1]} exited {job.returncode}: {message[-3500:]}")
    return output(job.stdout)


def ubuntu_image(directory, record):
    with urlopen(MANIFEST, timeout=45) as stream:
        manifest = json.load(stream)
    ubuntu = next(item for item in manifest["ModernDistributions"]["Ubuntu"] if item["Name"] == "Ubuntu-24.04")
    image = ubuntu["Amd64Url"]
    url = urlsplit(image["Url"])
    if url.scheme != "https" or url.hostname != "releases.ubuntu.com":
        raise ValueError("Expected Canonical's HTTPS Ubuntu amd64 release image")
    path = directory / "ubuntu.wsl"
    record["distribution_image"] = {"manifest": MANIFEST, "url":image["Url"], "expected_sha256":image["Sha256"]}
    with urlopen(image["Url"], timeout=90) as stream, path.open("wb") as dest:
        shutil.copyfileobj(stream, dest, length=1024 * 1024)
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    record["distribution_image"]["sha256"] = digest
    if digest.lower() != image["Sha256"].lower():
        raise ValueError("Ubuntu distribution digest differs from Microsoft WSL's manifest")
    return path


def workflow_package(directory):
    sha = os.environ["GITHUB_SHA"]
    run_id = os.environ["GITHUB_RUN_ID"]
    repo = os.environ["GITHUB_REPOSITORY"]
    artifact = "ListCove-ubuntu-24.04-" + sha
    until = time.monotonic() + 45 * 60
    while time.monotonic() < until:
        entries = json.loads(capture("gh", "api", f"repos/{repo}/actions/runs/{run_id}/artifacts"))
        if any(item["name"] == artifact and not item["expired"] for item in entries["artifacts"]):
            capture("gh", "run", "download", run_id, "--repo", repo, "--name", artifact,
                    "--dir", str(directory), timeout=240)
            return directory / "packages" / "candidate"
        jobs = json.loads(capture("gh", "api", f"repos/{repo}/actions/runs/{run_id}/jobs"))
        linux = next((j for j in jobs["jobs"] if j["name"] == "Install and upgrade on ubuntu-24.04"), {})
        if linux.get("status") == "completed" and linux.get("conclusion") != "success":
            raise RuntimeError(f"Ubuntu package job concluded {linux.get('conclusion')} without the candidate")
        time.sleep(30)
    raise TimeoutError("No same-run Ubuntu package artifact appeared within 45 minutes")


def windows_visible_titles():
    user32 = ctypes.windll.user32
    found = {}
    callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user32.GetWindowTextW.argtypes = (wintypes.HWND, wintypes.LPWSTR, ctypes.c_int)
    user32.GetWindowRect.argtypes = (wintypes.HWND, ctypes.POINTER(wintypes.RECT))
    user32.IsWindowVisible.argtypes = (wintypes.HWND,)

    @callback
    def observe(hwnd, _):
        rect = wintypes.RECT()
        if user32.IsWindowVisible(hwnd) and user32.GetWindowRect(hwnd, ctypes.byref(rect)):
            title = ctypes.create_unicode_buffer(256)
            user32.GetWindowTextW(hwnd, title, len(title))
            if "listcove" in title.value.lower() and rect.right - rect.left >= 300 and rect.bottom - rect.top >= 300:
                found[hex(hwnd)] = {"title":title.value, "width":rect.right-rect.left, "height":rect.bottom-rect.top}
        return True

    user32.EnumWindows(observe, 0)
    return found


def exercise(name, path, record, image, local_packages):
    command = ["wsl.exe", "-d", name]
    # wsl.exe --exec starts without a login shell; dpkg and useradd need sbin.
    root = [*command, "-u", "root", "--exec", "/usr/bin/env",
            "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"]

    registered = False
    try:
        record["stage"] = "register and boot WSL2 distribution"
        (path / "vhd").mkdir()
        capture("wsl.exe", "--import", name, str(path / "vhd"), str(image), "--version", "2", timeout=260)
        registered = True
        image.unlink()
        record["distributions"] = capture("wsl.exe", "--list", "--verbose")
        record["kernel"] = capture(*root, "uname", "-r", timeout=180)
        if "microsoft" not in record["kernel"].lower():
            raise RuntimeError("Guest did not report a Microsoft WSL kernel")
        record["stage"] = "install guest dependencies"
        apt = [*root, "env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "-o", "Acquire::Retries=3"]
        capture(*apt, "update", timeout=300)
        capture(*apt, "install", "-y", "passwd", "python3", "xdotool", "dbus-x11", timeout=400)
        capture(*root, "/usr/sbin/useradd", "-m", "-s", "/bin/bash", "lcprobe")
        record["stage"] = "WSLg compositor and display"
        guest = [*command, "-u", "lcprobe", "--exec"]
        record["wslg_versions"] = capture(*guest, "cat", "/mnt/wslg/versions.txt")
        if not record["wslg_versions"]:
            raise RuntimeError("No WSLg system distribution version")
        record["display"] = capture(*guest, "printenv", "DISPLAY")
        probe = """test -S /tmp/.X11-unix/X0 && test /tmp/.X11-unix/X0 -ef /mnt/wslg/.X11-unix/X0"""
        for _ in range(30):
            if subprocess.run([*guest, "sh", "-c", probe], capture_output=True).returncode == 0:
                break
            time.sleep(1)
        else:
            raise RuntimeError("No XWayland socket projected by WSLg after 30 seconds")
        if record["display"] not in (":0", ":0.0"):
            raise RuntimeError(f"WSLg did not supply DISPLAY :0 ({record['display']!r})")
        record["wslg_x11_socket"] = True

        record["stage"] = "download same-run Ubuntu DEB"
        packages = local_packages or workflow_package(path / "package")
        deb, info = metadata(packages)
        if info["git_head"] != record["commit"] or deb.suffix != ".deb":
            raise ValueError("Ubuntu package belongs to another source commit or has an unexpected format")

        def linux_path(item):
            return capture(*root, "wslpath", "-a", "-u", str(item.resolve()))

        record.update(package=deb.name, version=info["version"], package_sha256=info["sha256"])
        record["stage"] = "install candidate DEB"
        capture(*apt, "install", "-y", linux_path(deb), timeout=650)
        record["stage"] = "observe candidate window"
        script = linux_path(Path(__file__).with_name("wslg_smoke.py"))
        receipt = "/tmp/listcove-window.json"
        before = windows_visible_titles()
        visible = {}
        with subprocess.Popen([*guest, "dbus-run-session", "--", "python3", script, "--binary", "/usr/bin/listcove",
                               "--receipt",receipt, "--observe-host"], stdin=subprocess.DEVNULL) as smoke:
            deadline = time.monotonic() + 120
            while smoke.poll() is None and time.monotonic() < deadline:
                visible.update({k:v for k,v in windows_visible_titles().items() if k not in before})
                time.sleep(.25)
            if smoke.poll() is None:
                smoke.kill()
                raise TimeoutError("WSLg guest window check timed out")
            record["host_windows"] = visible
            record["guest"] = json.loads(capture(*guest, "cat", receipt))
            if smoke.returncode or record["guest"].get("result") != "passed":
                raise RuntimeError(f"WSLg native window check failed: {record['guest'].get('error')}")
        record["result"] = "passed"
    finally:
        # --import refuses an existing name. Only remove a guest this job created.
        try:
            if registered:
                capture("wsl.exe", "--unregister", name, timeout=90)
                record["unregistered"] = name
        except Exception as cleanup:
            record["cleanup_error"] = str(cleanup)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--receipt", type=Path, required=True)
    parser.add_argument("--packages", type=Path, help="Use an already downloaded same-commit candidate")
    args = parser.parse_args()
    if os.name != "nt" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted" or os.environ.get("GITHUB_ACTIONS") != "true":
        parser.error("Run on a disposable GitHub-hosted Windows runner")
    record = {"result":"failed", "windows":platform.platform(), "image":os.environ.get("ImageVersion"),
              "commit":os.environ["GITHUB_SHA"], "run":os.environ["GITHUB_RUN_ID"], "stage":"WSL runtime"}
    try:
        host_info = """
        $features = foreach ($name in @('VirtualMachinePlatform','Microsoft-Windows-Subsystem-Linux')) {
            $feature = Get-WindowsOptionalFeature -Online -FeatureName $name
            [pscustomobject]@{name=$name;state=[string]$feature.State}
        }
        [pscustomobject]@{features=$features;session=(Get-Process -Id $PID).SessionId;
          interactive=[Environment]::UserInteractive;
          hypervisor=(Get-CimInstance Win32_ComputerSystem).HypervisorPresent} | ConvertTo-Json -Compress
        """
        record["host"] = json.loads(capture("powershell", "-NoProfile", "-Command", host_info))
        record["wsl_version_command"] = capture("wsl.exe", "--version")
        with tempfile.TemporaryDirectory(prefix="listcove-wslg-", dir=os.environ["RUNNER_TEMP"], ignore_cleanup_errors=True) as tmp:
            path = Path(tmp)
            record["stage"] = "verified Ubuntu 24.04 image"
            image = ubuntu_image(path, record)
            exercise(path.name, path, record, image, args.packages)
    except Exception as exc:
        record.update(result="failed", error=str(exc))
        raise
    finally:
        args.receipt.parent.mkdir(parents=True, exist_ok=True)
        args.receipt.write_text(json.dumps(record, indent=2)+"\n", encoding="utf-8")
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as out:
            print(f"WSLg **{record['result']}** — {record['stage']} {record.get('error','')}", file=out)


if __name__ == "__main__":
    main()
