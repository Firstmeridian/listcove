"""Build the candidate and an explicitly labeled, same-source upgrade fixture."""
import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
BUNDLES = {"Darwin": ("dmg", "*.dmg"), "Windows": ("nsis", "*-setup.exe"), "Linux": ("deb", "*.deb")}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--candidate-only", action="store_true")
    args = parser.parse_args()
    output = args.out.resolve()
    output.mkdir(parents=True, exist_ok=True)
    os.chdir(ROOT)
    system = platform.system()
    bundle, pattern = BUNDLES[system]
    pkg_version = json.loads(Path("src-tauri/tauri.conf.json").read_text())["version"]
    target = Path(os.environ.get("CARGO_TARGET_DIR", "target")).resolve()
    phases = [("candidate", pkg_version)] if args.candidate_only else [("fixture", "0.0.9"), ("candidate", pkg_version)]
    for phase, version in phases:
        phase_dir = output / phase
        phase_dir.mkdir(exist_ok=True)
        config = {"version": version}
        if system == "Darwin":
            config["bundle"] = {"macOS": {"signingIdentity": "-"}}
        # Use the locked local CLI directly. This also avoids cmd.exe quote
        # interpretation changing a merged JSON config on Windows.
        cmd = ["node", "node_modules/@tauri-apps/cli/tauri.js", "build", "--ci", "--bundles",
               bundle, "--config", json.dumps(config), "--", "--locked"]
        existing = {p: p.stat().st_mtime_ns for p in (target/"release"/"bundle"/bundle).glob(pattern)}
        env = os.environ.copy()
        if system == "Darwin":
            # Tauri's noninteractive DMG path skips the optional Finder layout
            # AppleScript. Attaching, signing and creating the image still run.
            env["CI"] = "true"
            env.pop("TAURI_BUNDLER_DMG_IGNORE_CI", None)
            # This build recipe produces explicitly ad-hoc local candidates.
            for key in ("APPLE_ID", "APPLE_PASSWORD", "APPLE_TEAM_ID", "APPLE_API_ISSUER",
                        "APPLE_API_KEY", "APPLE_API_KEY_PATH", "APPLE_SIGNING_IDENTITY",
                        "APPLE_CERTIFICATE", "APPLE_CERTIFICATE_PASSWORD"):
                env.pop(key, None)
        subprocess.run(cmd, check=True, env=env)
        matches = [p for p in (target/"release"/"bundle"/bundle).glob(pattern)
                   if version in p.name and existing.get(p) != p.stat().st_mtime_ns]
        if len(matches) != 1:
            raise RuntimeError(f"Expected one newly produced {bundle} installer for {version}, got {matches}")
        pkg = phase_dir / matches[0].name
        shutil.copy2(matches[0], pkg)
        with pkg.open("rb") as stream:
            checksum = hashlib.file_digest(stream, "sha256").hexdigest()
        metadata = {"phase": phase, "version": version, "package": pkg.name, "sha256": checksum,
                    "platform": platform.platform(), "architecture": platform.machine(),
                    "git_head": subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip(),
                    "working_tree_changed": bool(subprocess.check_output(["git", "status", "--porcelain"])),
                    "upgrade_scope": "same source, same on-disk schema; package replacement and preservation"}
        (phase_dir / "build.json").write_text(json.dumps(metadata, indent=2)+"\n")
        print(f"{phase}: {pkg}  SHA-256 {checksum}", flush=True)


if __name__ == "__main__":
    main()
