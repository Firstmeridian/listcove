"""Check that a wrong delivery is rejected even when it has the same app version."""
import hashlib
import json
import plistlib
import tempfile
import unittest
from pathlib import Path

from scripts.platform.candidate import verify_candidate


class CandidateTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "候选 1"
        self.evidence = self.root / "evidence"
        self.evidence.mkdir(parents=True)
        self.revision = "1" * 40
        self.app = self.root / "ListCove.app"
        self.exe = self.app / "Contents/MacOS/listcove"
        self.exe.parent.mkdir(parents=True)
        self.exe.write_bytes(b"installed")
        self.plist = self.app / "Contents/Info.plist"
        self.plist.write_bytes(plistlib.dumps(dict(CFBundleIdentifier="org.listcove.desktop",
                                                   CFBundleShortVersionString="0.1.0", CFBundleExecutable="listcove")))
        (self.root / "candidate.dmg").write_bytes(b"installer")
        installer = hashlib.sha256(b"installer").hexdigest()
        installed = hashlib.sha256(b"installed").hexdigest()
        self.build = dict(phase="candidate", package="candidate.dmg", version="0.1.0",
                          git_head=self.revision, working_tree_changed=False, sha256=installer)
        self.receipt = dict(result="passed", stages=[
            dict(phase=phase, source_revision=self.revision, version="0.1.0",
                 installed_product_version="0.1.0", sha256=installer, installed_sha256=installed)
            for phase in ("candidate", "candidate-clean-install-restore")])

    def check_delivery(self):
        (self.evidence / "macos-build.json").write_text(json.dumps(self.build))
        (self.evidence / "macos-install.json").write_text(json.dumps(self.receipt))
        return verify_candidate(self.root, self.revision, "macos", self.app)

    def test_same_version_wrong_install(self):
        self.assertTrue(self.check_delivery()["app_checked"])
        self.exe.write_bytes(b"old copy of the same version")
        with self.assertRaisesRegex(ValueError, "Installed executable"):
            self.check_delivery()

    def test_wrong_commit_dirty_source_or_fixture(self):
        for key, value in [("phase", "fixture"), ("git_head", "2" * 40), ("working_tree_changed", True)]:
            original = self.build[key]
            self.build[key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.check_delivery()
            self.build[key] = original

    def test_wrong_package_or_stage(self):
        for stage in self.receipt["stages"]:
            for key, value in [("phase", "fixture"), ("source_revision", "3" * 40), ("sha256", "4" * 64),
                               ("installed_sha256", "5" * 64), ("installed_product_version", "0.0.9")]:
                original = stage[key]
                stage[key] = value
                with self.subTest(phase=stage["phase"], key=key), self.assertRaises(ValueError):
                    self.check_delivery()
                stage[key] = original
        (self.root / "candidate.dmg").write_bytes(b"wrong installer")
        with self.assertRaisesRegex(ValueError, "Installer SHA-256"):
            self.check_delivery()

    def test_windows_ci_archive_layout(self):
        packages = self.root / "packages/candidate"
        packages.mkdir(parents=True)
        self.evidence.rmdir()
        self.build["package"] = "candidate-setup.exe"
        self.receipt["stages"][0]["installed_product_version"] = "0.1.0.0"
        (self.root / "candidate.dmg").rename(packages / self.build["package"])
        (packages / "build.json").write_text(json.dumps(self.build))
        (self.root / "install.json").write_text(json.dumps(self.receipt))
        exe = self.exe.rename(self.root / "listcove.exe")
        self.assertFalse(verify_candidate(self.root, self.revision, "windows")["app_checked"])
        self.assertTrue(verify_candidate(self.root, self.revision, "windows", exe)["app_checked"])
