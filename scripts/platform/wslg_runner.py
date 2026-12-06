"""Inventory an existing CI runner's WSLg session and test the same-run DEB."""
import argparse
import json
import os
import platform
import shutil
import subprocess
from pathlib import Path

from install_smoke import metadata


def run(*args, timeout=60, check=True):
    return subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True,
                          timeout=timeout, check=check)


def wsl_text(data):
    # Legacy wsl.exe prints its own messages as UTF-16LE. Guest commands use UTF-8.
    encoding = "utf-16-le" if b"\0" in data or data.startswith(b"\xff\xfe") else "utf-8"
    return data.decode(encoding, errors="replace").strip("\ufeff\r\n ")


def inventory():
    receipt = {"result":"unavailable", "windows":platform.platform(),
               "commit":os.environ.get("GITHUB_SHA"), "distributions":[]}
    wsl = shutil.which("wsl.exe")
    if not wsl:
        return dict(receipt, reason="wsl.exe missing")
    try:
        version = run(wsl, "--version", timeout=20, check=False)
        receipt["wsl_version_command"] = wsl_text(version.stdout + version.stderr)
    except subprocess.TimeoutExpired:
        receipt["wsl_version_command"] = "timed out"
    try:
        listing = run(wsl, "--list", "--quiet", timeout=30, check=False)
    except subprocess.TimeoutExpired:
        return dict(receipt, reason="WSL distribution enumeration timed out")
    receipt["distribution_list_output"] = wsl_text(listing.stdout + listing.stderr)
    if listing.returncode:
        return dict(receipt, reason=f"WSL distribution enumeration exited {listing.returncode}")
    # Check the socket serving the inherited DISPLAY, not merely that a WSLg
    # mount exists on a host that could also be running an unrelated X server.
    script = """printf '%s\\n' "$(uname -r)" "$DISPLAY" "$(command -v apt-get)"
case "$DISPLAY" in
  :0|:0.0) if test -S /tmp/.X11-unix/X0 && test /tmp/.X11-unix/X0 -ef /mnt/wslg/.X11-unix/X0; then echo yes; else echo no; fi ;;
  *) echo no ;;
esac
test ! -r /mnt/wslg/versions.txt || cat /mnt/wslg/versions.txt"""
    for name in wsl_text(listing.stdout).splitlines():
        if not name.strip():
            continue
        name = name.strip()
        result = run(wsl, "-d", name, "--exec", "sh", "-c", script, check=False)
        lines = result.stdout.decode("utf-8", errors="replace").splitlines()
        distro = {"name":name}
        receipt["distributions"].append(distro)
        if result.returncode or len(lines) < 4:
            distro["missing"] = ["usable distribution"]
            distro["details"] = wsl_text(result.stderr or result.stdout)
            continue
        kernel, display, apt, socket = lines[:4]
        versions = "\n".join(lines[4:]).strip()
        distro.update(kernel=kernel, display=display, wslg_versions=versions,
                      wslg_x11_socket=socket == "yes")
        distro["missing"] = [label for label, available in (
            ("WSL kernel", "microsoft" in kernel.lower()), ("WSLg version", versions),
            ("inherited DISPLAY", display), ("WSLg X11 socket for DISPLAY", socket == "yes"),
            ("DEB installer", apt)) if not available]
        if not distro["missing"] and "selected" not in receipt:
            receipt.update(result="available", selected=name)
    if "selected" not in receipt:
        receipt["reason"] = ("No registered WSL distributions" if not receipt["distributions"]
                             else "No registered distribution provided the required WSLg display and DEB installer")
    return receipt


def install_and_launch(record, packages, receipt_path):
    name = record["selected"]
    package, info = metadata(packages)
    if info["git_head"] != os.environ["GITHUB_SHA"]:
        raise ValueError("Ubuntu package belongs to another workflow commit")
    def linux_path(path):
        return run("wsl.exe", "-d", name, "--exec", "wslpath", "-a", "-u",
                   str(path.resolve())).stdout.decode("utf-8").strip()
    root = ["wsl.exe", "-d", name, "--user", "root", "--exec",
            "env", "DEBIAN_FRONTEND=noninteractive", "apt-get"]
    subprocess.run([*root, "update"], check=True, timeout=300)
    subprocess.run([*root, "install", "-y", "python3", "xdotool", linux_path(package)],
                   check=True, timeout=600)
    inside = receipt_path.with_suffix(".guest.json")
    subprocess.run(["wsl.exe", "-d", name, "--exec", "python3",
                    linux_path(Path(__file__).with_name("wslg_smoke.py")), "--binary",
                    "/usr/bin/listcove", "--receipt", linux_path(inside)], check=True, timeout=120)
    guest = json.loads(inside.read_text(encoding="utf-8"))
    if guest["result"] != "passed" or not guest["visible_windows"]:
        raise ValueError("The WSLg guest did not observe the native window")
    record.update(result="passed", guest=guest, package=package.name, package_sha256=info["sha256"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--receipt", type=Path, required=True)
    parser.add_argument("--packages", type=Path, help="Ubuntu candidate directory; omit for inventory")
    args = parser.parse_args()
    if os.name != "nt" or os.environ.get("GITHUB_ACTIONS") != "true":
        parser.error("Use this installer inside the disposable Windows Actions runner")
    record = {"result":"failed", "commit":os.environ.get("GITHUB_SHA")}
    try:
        if args.packages:
            record = json.loads(args.receipt.read_text(encoding="utf-8"))
            install_and_launch(record, args.packages, args.receipt)
        else:
            record = inventory()
            with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
                print("available=" + str(record["result"] == "available").lower(), file=out)
    except Exception as exc:
        record.update(result="failed", error=str(exc))
        raise
    finally:
        args.receipt.parent.mkdir(parents=True, exist_ok=True)
        args.receipt.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as out:
            print(f"WSLg: **{record['result']}**  {record.get('reason', record.get('error', ''))}", file=out)


if __name__ == "__main__":
    main()
