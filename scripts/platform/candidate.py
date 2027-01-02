"""Check a desktop candidate against its build and installation evidence before a device test."""
import argparse
import hashlib
import json
import plistlib
import re
from pathlib import Path


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify_candidate(release, revision, target, app=None):
    """Accept a delivery directory or one extracted platform archive."""
    if not re.fullmatch("[0-9a-f]{40}", revision):
        raise ValueError("Use the full candidate commit from the delivery record")
    if (release / "evidence").is_dir():
        directory = release
        manifest = release / "evidence" / f"{target}-build.json"
        receipt = release / "evidence" / f"{target}-install.json"
    else:
        directory = release / "packages/candidate"
        manifest = directory / "build.json"
        receipt = release / "install.json"
    build = json.loads(manifest.read_bytes())
    install = json.loads(receipt.read_bytes())
    if (build["phase"] != "candidate" or build["git_head"] != revision
            or build["working_tree_changed"] is not False or install["result"] != "passed"):
        raise ValueError("Expected a clean candidate build and passing installation from the requested commit")

    name = build["package"]
    extension = {"macos": ".dmg", "windows": "-setup.exe"}[target]
    if Path(name).name != name or not name.endswith(extension):
        raise ValueError(f"Expected the {target} candidate installer")
    package_hash = digest(directory / name)
    if package_hash != build["sha256"]:
        raise ValueError("Installer SHA-256 differs from the build manifest")

    # Code signing or bundling can change the release binary. Compare the
    # installed file against the installer tests, never the Cargo output.
    versions = {build["version"]}
    if target == "windows":
        versions.add(build["version"] + ".0")  # Same ProductVersion rule as install_smoke.py.
    installed_hashes = set()
    for phase in ("candidate", "candidate-clean-install-restore"):
        rows = [s for s in install["stages"] if s["phase"] == phase]
        if len(rows) != 1:
            raise ValueError(f"Expected exactly one {phase} stage")
        stage = rows[0]
        if (stage["source_revision"] != revision or stage["sha256"] != package_hash
                or stage["version"] != build["version"] or stage["installed_product_version"] not in versions):
            raise ValueError(f"The {phase} stage does not match this build")
        if not re.fullmatch("[0-9a-f]{64}", stage["installed_sha256"]):
            raise ValueError(f"Invalid installed executable digest at {phase}")
        installed_hashes.add(stage["installed_sha256"])
    if len(installed_hashes) != 1:
        raise ValueError("Inconsistent installed executable digests")
    expected = installed_hashes.pop()

    if app is not None:
        exe = app
        if target == "macos":
            info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
            if (info["CFBundleIdentifier"] != "org.listcove.desktop"
                    or info["CFBundleShortVersionString"] != build["version"]
                    or info["CFBundleExecutable"] != "listcove"):
                raise ValueError("Unexpected installed ListCove bundle or version")
            exe = app / "Contents/MacOS/listcove"
        if digest(exe) != expected:
            raise ValueError(f"Installed executable SHA-256 mismatch: {exe}")
    return {"source_revision": revision, "version": build["version"], "package": name,
            "sha256": package_hash, "installed_sha256": expected, "app_checked": app is not None}


def candidate_args(parser):
    parser.add_argument("--release", required=True, type=Path,
                        help="Delivery directory with evidence/ or extracted CI archive with install.json")
    parser.add_argument("--revision", required=True, help="Full expected installer commit (40 hex characters)")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    candidate_args(parser)
    parser.add_argument("--platform", required=True, choices=("macos", "windows"))
    parser.add_argument("--app", type=Path, help="Also check the installed ListCove.app or listcove.exe")
    args = parser.parse_args()
    try:
        verified = verify_candidate(args.release, args.revision, args.platform, args.app)
    except (KeyError, OSError, TypeError, ValueError) as error:
        parser.error(str(error))
    print(json.dumps(verified))


if __name__ == "__main__":
    main()
