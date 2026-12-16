"""Audit the unpacked resources, including packaged Python and compiled web assets."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
DENIED = {".pdf", ".doc", ".docx", ".db", ".db-wal", ".sqlite", ".sqlite3", ".sqlite3-wal",
          ".env", ".key", ".p12", ".pfx", ".log", ".pyc"}
TOKEN = re.compile(rb"(?:sk-(?:proj-)?[A-Za-z0-9_-]{32,}|gh[pousr]_[A-Za-z0-9]{36,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)")


def audit(root):
    root = root.resolve()
    required = ["backend/peruse/provider_capabilities.toml", "backend/migrations/env.py",
                "frontend/dist/index.html", "frontend/dist/assets/pdfjs/cmaps", "models/models.json",
                "runtime/python.exe" if os.name == "nt" else "runtime/bin/python3.12"]
    for entry in required:
        if not (root / entry).exists():
            raise ValueError(f"Missing runtime resource {entry}")
    manifest = json.loads((ROOT / "scripts/models.json").read_text())
    for repo, info in manifest.items():
        for key, sha in info["files"].items():
            with (root / "models" / ("docling-project--" + repo) / key).open("rb") as src:
                if hashlib.file_digest(src, "sha256").hexdigest() != sha:
                    raise ValueError(f"Model mismatch: {key}")
    paths = [str(ROOT), str(Path.home() / "Desktop"), str(Path.home() / ".local/share/peruse"),
             str(Path.home() / ".config/peruse"), str(Path.home() / ".cache/huggingface")]
    if os.getenv("PERUSE_STAGE"):
        paths.append(os.environ["PERUSE_STAGE"])
    needles = [s.encode() for path in paths for s in (path, path.replace("\\", "/"), path.replace("\\", "\\\\"))]
    count = 0
    for f in root.rglob("*"):
        rel = f.relative_to(root)
        if not f.resolve().is_relative_to(root) or (f.is_symlink() and os.path.isabs(os.readlink(f))):
            raise ValueError(f"External link: {rel}")
        if f.is_dir():
            continue
        if f.suffix.lower() in DENIED or f.name.startswith(".env") or "papers" in rel.parts:
            raise ValueError(f"Unexpected data file: {rel}")
        count += 1
        with f.open("rb") as src:
            prev = b""
            while data := src.read(2**20):
                block = prev + data
                if block.startswith(b"SQLite format 3\0") or any(x in block for x in needles):
                    raise ValueError(f"Database or local path: {rel}")
                if rel.parts[0] != "runtime" and TOKEN.search(block):
                    raise ValueError(f"Potential credential: {rel}")
                prev = block[-512:]
    print(f"Audited {count} files")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("resources", type=Path)
    parser.add_argument("--installer", type=Path)
    args = parser.parse_args()
    audit(args.resources)
    if args.installer:
        if not 0 < args.installer.stat().st_size < 2**31:
            sys.exit("Release asset outside GitHub size limits")
        with args.installer.open("rb") as src:
            print(hashlib.file_digest(src, "sha256").hexdigest(), args.installer.name)
