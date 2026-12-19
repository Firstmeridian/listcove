"""Record the runtime observed at a ListCove window, without inspecting other apps."""
import os
import platform
import plistlib
import re
import subprocess
from pathlib import Path
from xml.parsers.expat import ExpatError


def _capture(*args):
    return subprocess.run(args, capture_output=True, text=True, check=True, timeout=8).stdout.strip()


def _webkitgtk_version(pid):
    # The ABI name (4.1) is not the release number. Match the file mapped
    # by this process to the installed package, including device and inode.
    package = _capture("dpkg-query", "-W", "-f=${db:Status-Status}\t${Version}\n${db-fsys:Files}",
                       "libwebkit2gtk-4.1-0")
    header, _, files = package.partition("\n")
    status, _, version = header.partition("\t")
    if status != "installed":
        return None
    libraries = {p.strip() for p in files.splitlines() if "/libwebkit2gtk-4.1.so." in p}
    with Path(f"/proc/{pid}/maps").open(errors="replace") as mappings:
        for line in mappings:
            fields = line.rstrip().split(maxsplit=5)
            if len(fields) != 6 or fields[5] not in libraries:
                continue
            info = Path(fields[5]).stat()
            major, minor = fields[3].split(":")
            if info.st_ino == int(fields[4]) and info.st_dev == os.makedev(int(major, 16), int(minor, 16)):
                return version
    return None


def _webview2_version(pid):
    # A shared browser process may have a different parent. Never fall
    # back to a global Edge installation or another app's child.
    query = f"""
    $ErrorActionPreference = 'Stop'
    Get-CimInstance Win32_Process -Property ExecutablePath -Filter "ParentProcessId={int(pid)} AND Name='msedgewebview2.exe'" |
        ForEach-Object {{ (Get-Item -LiteralPath $_.ExecutablePath).VersionInfo.ProductVersion }} |
        Sort-Object -Unique
    """
    return _capture("powershell", "-NoProfile", "-NonInteractive", "-Command", query)


def _webkit_version(_pid):
    path = Path("/System/Library/Frameworks/WebKit.framework/Resources/Info.plist")
    info = plistlib.loads(path.read_bytes())
    if isinstance(info, dict) and info.get("CFBundleIdentifier") == "com.apple.WebKit":
        return info.get("CFBundleVersion")
    return None


def webview_receipt(pid=None):
    engine, source, evidence, probe = {
        "Darwin": ("WKWebView", "WebKit.framework CFBundleVersion", "installed", _webkit_version),
        "Windows": ("WebView2", "msedgewebview2.exe ProductVersion", "child-process", _webview2_version),
        "Linux": ("WebKitGTK 4.1", "libwebkit2gtk-4.1-0 dpkg Version", "mapped-package", _webkitgtk_version),
    }[platform.system()]
    if pid is None:
        return dict(engine=engine, version="unknown", source=source, evidence="unknown")
    try:
        version = probe(pid)
    except (OSError, ValueError, ExpatError, plistlib.InvalidFileException, subprocess.SubprocessError):
        version = None
    # Never log process paths, an error transcript, or ambiguous results.
    if not isinstance(version, str) or not re.fullmatch(r"[0-9]+(?:[.:][0-9]+)+(?:[+~-][A-Za-z0-9+.~:-]+)?", version):
        version = evidence = "unknown"
    print(f"WebView: {engine} {version} ({evidence}, {source})", flush=True)
    return dict(engine=engine, version=version, source=source, evidence=evidence)
