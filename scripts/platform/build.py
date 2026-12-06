"""Build the schema-1 upgrade fixture and the current checkout's native installer."""
import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import tempfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
FIXTURE_REVISION = "d341568e4ee1dff15c1cd4537c5b523bbd1991ac"
BUNDLES = {"Darwin": ("dmg", "*.dmg"), "Windows": ("nsis", "*-setup.exe"), "Linux": ("deb", "*.deb")}


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def build(source, destination, phase, version, env):
    system = platform.system()
    bundle, pattern = BUNDLES[system]
    destination.mkdir(parents=True, exist_ok=True)
    config = {"version": version}
    if system == "Darwin":
        config["bundle"] = {"macOS": {"signingIdentity": "-"}}
    bundle_dir = Path(env["CARGO_TARGET_DIR"]) / "release" / "bundle" / bundle
    existing = {p: p.stat().st_mtime_ns for p in bundle_dir.glob(pattern)}
    # Use this checkout's locked Node CLI. On Windows, a raw JSON node
    # argument also avoids cmd.exe changing the merged configuration.
    subprocess.run(["node", "node_modules/@tauri-apps/cli/tauri.js", "build", "--ci",
                    "--bundles", bundle, "--config", json.dumps(config), "--", "--locked"],
                   cwd=source, env=env, check=True)
    matches = [p for p in bundle_dir.glob(pattern)
               if version in p.name and existing.get(p) != p.stat().st_mtime_ns]
    if len(matches) != 1:
        raise RuntimeError(f"Expected one newly produced {bundle} installer for {version}, got {matches}")
    package = destination / matches[0].name
    shutil.copy2(matches[0], package)
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True).strip()
    dirty = bool(subprocess.check_output(["git", "status", "--porcelain"], cwd=source))
    metadata = {"phase": phase, "version": version, "package": package.name, "sha256": sha256(package),
                "platform": platform.platform(), "architecture": platform.machine(),
                "git_head": revision, "working_tree_changed": dirty,
                "upgrade_scope": "pinned schema-1 fixture to current candidate; check database migration and preservation"}
    if phase == "fixture":
        if revision != FIXTURE_REVISION or dirty:
            raise RuntimeError("Fixture did not build from the clean pinned revision")
        # Use release/examples so the fixture build cannot replace the candidate's debug driver.
        subprocess.run(["cargo", "build", "--locked", "--release", "-p", "listcove-host", "--example", "form_driver"],
                       cwd=source, env=env, check=True)
        driver_name = "form_driver.exe" if system == "Windows" else "form_driver"
        driver = destination / driver_name
        shutil.copy2(Path(env["CARGO_TARGET_DIR"]) / "release" / "examples" / driver_name, driver)
        metadata.update(driver=driver_name, driver_sha256=sha256(driver))
    (destination / "build.json").write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
    print(f"{phase}: {package}  SHA-256 {metadata['sha256']}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--candidate-only", action="store_true")
    args = parser.parse_args()
    output = args.out.resolve()
    env = os.environ.copy()
    target = Path(env.get("CARGO_TARGET_DIR", "target"))
    env["CARGO_TARGET_DIR"] = str((ROOT / target).resolve())
    if platform.system() == "Darwin":
        # The noninteractive DMG recipe skips only the optional Finder layout.
        env["CI"] = "true"
        env.pop("TAURI_BUNDLER_DMG_IGNORE_CI", None)
        for key in ("APPLE_ID", "APPLE_PASSWORD", "APPLE_TEAM_ID", "APPLE_API_ISSUER",
                    "APPLE_API_KEY", "APPLE_API_KEY_PATH", "APPLE_SIGNING_IDENTITY",
                    "APPLE_CERTIFICATE", "APPLE_CERTIFICATE_PASSWORD"):
            env.pop(key, None)

    if not args.candidate_only:
        # Share only local Git objects and target artifacts. Each checkout
        # resolves its own npm lock, notices, frontend assets and build scripts.
        with tempfile.TemporaryDirectory(prefix="listcove-schema1-") as tmp:
            source = Path(tmp) / "source"
            subprocess.run(["git", "clone", "--quiet", "--shared", "--no-checkout", "--", str(ROOT), str(source)],
                           check=True)
            subprocess.run(["git", "checkout", "--quiet", "--detach", FIXTURE_REVISION], cwd=source, check=True)
            npm = shutil.which("npm")
            if not npm:
                raise RuntimeError("The project's npm installation is required")
            subprocess.run([npm, "ci", "--prefer-offline", "--no-audit"], cwd=source, env=env, check=True)
            build(source, output / "fixture", "fixture", "0.0.9", env)
    version = json.loads((ROOT / "src-tauri/tauri.conf.json").read_text(encoding="utf-8"))["version"]
    build(ROOT, output / "candidate", "candidate", version, env)


if __name__ == "__main__":
    main()
