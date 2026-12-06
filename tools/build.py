"""Build a release: dist/module.zip and dist/module.json with URLs for the given version.

Usage:
    python tools/build.py [--repo OWNER/NAME] [--tag vX.Y.Z]

--repo defaults to the repository named in module.json's "url".
--tag, if given, must equal "v" + module.json's version (used by the release workflow).
"""
import argparse
import json
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
INCLUDE = ["module.json", "scripts", "styles", "lang", "README.md", "LICENSE", "docs"]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", help="GitHub OWNER/NAME")
    parser.add_argument("--tag", help="release tag, must be v<version>")
    args = parser.parse_args()

    manifest = json.loads((ROOT / "module.json").read_text(encoding="utf-8"))
    version = manifest["version"]
    if args.tag and args.tag != f"v{version}":
        print(f"tag {args.tag} does not match module.json version {version}", file=sys.stderr)
        return 1

    repo = args.repo or manifest["url"].rstrip("/").split("github.com/")[-1]
    base = f"https://github.com/{repo}"
    manifest["url"] = base
    manifest["manifest"] = f"{base}/releases/latest/download/module.json"
    manifest["download"] = f"{base}/releases/download/v{version}/module.zip"
    manifest["readme"] = f"{base}/blob/main/README.md"
    manifest["bugs"] = f"{base}/issues"
    manifest["license"] = f"{base}/blob/main/LICENSE"

    DIST.mkdir(exist_ok=True)
    manifest_text = json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"
    (DIST / "module.json").write_text(manifest_text, encoding="utf-8")

    zip_path = DIST / "module.zip"
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
        for name in INCLUDE:
            path = ROOT / name
            if not path.exists():
                continue
            files = [path] if path.is_file() else sorted(p for p in path.rglob("*") if p.is_file())
            for file in files:
                arcname = file.relative_to(ROOT).as_posix()
                if arcname == "module.json":
                    zf.writestr(arcname, manifest_text)
                else:
                    zf.write(file, arcname)

    notes = DIST / "RELEASE_NOTES.md"
    notes.write_text(
        f"TRPG Action Logger v{version}\n\n"
        f"Manifest URL: {manifest['manifest']}\n\n"
        f"Compatibility: Foundry VTT {manifest['compatibility']['minimum']} - "
        f"{manifest['compatibility'].get('maximum', '')} "
        f"(verified {manifest['compatibility']['verified']})\n",
        encoding="utf-8",
    )
    with zipfile.ZipFile(zip_path) as zf:
        names = zf.namelist()
    print(f"built {zip_path} ({zip_path.stat().st_size} bytes, {len(names)} files) for {repo} v{version}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
