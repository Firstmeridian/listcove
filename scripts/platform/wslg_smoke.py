"""Verify an installed Linux ListCove window on the inherited WSLg XWayland display."""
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

if __package__:
    from .webview_runtime import webview_receipt
else:
    from webview_runtime import webview_receipt


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary",type=Path,required=True)
    parser.add_argument("--receipt",type=Path,required=True)
    parser.add_argument("--observe-host",action="store_true",help="Allow the CI parent to observe the Windows projection")
    args=parser.parse_args()
    if (platform.system()!="Linux" or "microsoft" not in platform.release().lower()
            or not Path("/mnt/wslg/versions.txt").is_file() or not os.environ.get("DISPLAY")):
        parser.error("Run this command in a WSL distribution with WSLg and its exported DISPLAY")
    display_socket=Path("/tmp/.X11-unix/X0")
    wslg_socket=Path("/mnt/wslg/.X11-unix/X0")
    if (os.environ["DISPLAY"] not in (":0",":0.0") or not display_socket.is_socket()
            or not wslg_socket.is_socket() or not display_socket.samefile(wslg_socket)):
        parser.error("The inherited DISPLAY must use the socket exported by WSLg")
    xdotool=shutil.which("xdotool")
    if not xdotool:
        parser.error("Install xdotool in the test distribution to verify the process window")
    exe=args.binary.resolve(strict=True)
    digest=hashlib.sha256()
    with exe.open("rb") as source:
        for block in iter(lambda: source.read(1024*1024),b""):
            digest.update(block)
    checksum=digest.hexdigest()
    receipt={"platform":platform.platform(),"machine":platform.machine(),"distribution":os.environ.get("WSL_DISTRO_NAME"),
             "display":os.environ["DISPLAY"],"wslg_socket":str(wslg_socket),
             "wslg":Path("/mnt/wslg/versions.txt").read_text(),
             "binary":str(exe),"sha256":checksum,"webview":webview_receipt()}
    try:
        with tempfile.TemporaryDirectory(prefix="listcove-wslg-") as root:
            env=dict(os.environ,LISTCOVE_WORKSPACE=root,GDK_BACKEND="x11")
            with subprocess.Popen([str(exe)],env=env) as app:
                try:
                    deadline=time.monotonic()+60
                    while time.monotonic()<deadline and app.poll() is None:
                        result=subprocess.run([xdotool,"search","--onlyvisible","--pid",str(app.pid)],
                                              capture_output=True,text=True)
                        windows = {}
                        for handle in result.stdout.split():
                            geometry=subprocess.run([xdotool,"getwindowgeometry","--shell",handle],
                                                    capture_output=True,text=True)
                            values=dict(line.split("=",1) for line in geometry.stdout.splitlines() if "=" in line)
                            if geometry.returncode or int(values.get("WIDTH",0))<300 or int(values.get("HEIGHT",0))<300:
                                continue
                            title=subprocess.run([xdotool,"getwindowname",handle],capture_output=True,text=True).stdout.strip()
                            windows[handle]={"title":title,"width":int(values["WIDTH"]),"height":int(values["HEIGHT"])}
                        if windows:
                            receipt["webview"] = webview_receipt(app.pid)
                            receipt.update(pid=app.pid,visible_windows=list(windows),geometry=windows,result="passed")
                            if args.observe_host:
                                time.sleep(3)
                            break
                        time.sleep(.3)
                    else:
                        raise RuntimeError(f"No visible WSLg window; process exit code {app.poll()}")
                finally:
                    app.terminate()
                    try:
                        app.wait(15)
                    except subprocess.TimeoutExpired:
                        app.kill()
                        app.wait()
    except Exception as error:
        receipt.update(result="failed",error=str(error))
        raise
    finally:
        args.receipt.parent.mkdir(parents=True,exist_ok=True)
        args.receipt.write_text(json.dumps(receipt,indent=2)+"\n")


if __name__=="__main__":
    main()
