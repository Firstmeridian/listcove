"""Check how installation receipts distinguish known from ambiguous versions."""
import io
import os
import plistlib
import subprocess
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from scripts.platform import webview_runtime as runtime


class RuntimeEvidence(unittest.TestCase):
    def check(self, system, version="unknown", evidence="unknown", pid=412):
        with patch.object(runtime.platform, "system", return_value=system), redirect_stdout(io.StringIO()) as log:
            result = runtime.webview_receipt(pid)
        self.assertEqual((result["version"], result["evidence"]), (version, evidence))
        self.assertNotIn("private", log.getvalue() + str(result))

    def test_no_window_or_failed_probe(self):
        for system in ("Darwin", "Linux", "Windows"):
            self.check(system, pid=None)
        for error in (FileNotFoundError("private"), subprocess.TimeoutExpired("private", 8)):
            with patch.object(runtime, "_capture", side_effect=error):
                self.check("Windows")
                self.check("Linux")

    def test_direct_child_only(self):
        with patch.object(runtime, "_capture", return_value="132.0.6825.32") as capture:
            self.check("Windows", "132.0.6825.32", "child-process")
            query = capture.call_args.args[-1]
            self.assertIn("ParentProcessId=412", query)
            self.assertIn("Name='msedgewebview2.exe'", query)
        for invalid in ("", "132.0.0.1\n133.0.0.2", "private/Edge.exe"):
            with patch.object(runtime, "_capture", return_value=invalid):
                self.check("Windows")

    def test_webkit_framework_identity(self):
        info = {"CFBundleIdentifier": "com.apple.WebKit", "CFBundleVersion": "21622.2.11.11.9"}
        with patch.object(Path, "read_bytes", return_value=plistlib.dumps(info)):
            self.check("Darwin", info["CFBundleVersion"], "installed")
        info["CFBundleIdentifier"] = "private"
        for invalid in (plistlib.dumps(info), b"<plist>"):
            with patch.object(Path, "read_bytes", return_value=invalid):
                self.check("Darwin")

    @unittest.skipUnless(hasattr(os, "makedev"), "Requires Unix device numbers")
    def test_loaded_library_must_match_the_installed_package(self):
        library = "/usr/lib/x86_64-linux-gnu/libwebkit2gtk-4.1.so.0.19.9"
        version = "2.52.0-0ubuntu0.24.04.1"
        package = f"installed\t{version}\n /usr/share/doc/\n {library}\n"
        same_file = SimpleNamespace(st_ino=428, st_dev=os.makedev(8, 28))
        with patch.object(runtime, "_capture", return_value=package), patch.object(Path, "stat", return_value=same_file):
            for entry, matches in (
                (f"08:1c 428 {library}", True),
                (f"08:1c 429 {library}", False),
                (f"08:1d 428 {library}", False),
                (f"08:1c 428 {library} (deleted)", False),
                ("08:1c 428 /private/other.so", False),
            ):
                with patch.object(Path, "open", return_value=io.StringIO(f"71f-71ff r-xp 0000 {entry}\n")):
                    if matches:
                        self.check("Linux", version, "mapped-package")
                    else:
                        self.check("Linux")
