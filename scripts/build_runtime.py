"""Materialize a relocatable production tree on the target OS, never copy a user venv."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
VERSION = "3.12.16"
WIN = os.name == "nt"


def run(*args, **kw):
    subprocess.run(args, check=True, **kw)


def models(dest):
    manifest = Path(__file__).with_name("models.json")
    for repo, info in json.loads(manifest.read_text()).items():
        revision = info["revision"]
        name = "docling-project--" + repo
        for key, expected in info["files"].items():
            target = dest / name / key
            target.parent.mkdir(parents=True, exist_ok=True)
            cached = Path.home() / ".cache/huggingface/hub" / ("models--" + name) / "snapshots" / revision / key
            if cached.is_file():
                shutil.copyfile(cached, target)
            else:
                url = f"https://huggingface.co/docling-project/{repo}/resolve/{revision}/{key}"
                with urlopen(url, timeout=180) as src, target.open("wb") as dst:
                    shutil.copyfileobj(src, dst)
            with target.open("rb") as f:
                if hashlib.file_digest(f, "sha256").hexdigest() != expected:
                    raise RuntimeError(f"Model checksum mismatch: {key}")
    shutil.copy(manifest, dest)
    shutil.copytree(manifest.with_name("licenses"), dest / "licenses")


def build(out):
    out.mkdir(parents=True, exist_ok=False)
    runtime = out / "runtime"
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        base = tmp / "python"
        run("uv", "python", "install", VERSION, "--install-dir", base, "--no-bin")
        source = next(base.glob(f"cpython-{VERSION}-*"))
        exe = source / ("python.exe" if WIN else "bin/python3.12")
        env = {**os.environ, "UV_PROJECT_ENVIRONMENT": str(tmp / "prod")}
        run("uv", "sync", "--locked", "--no-dev", "--no-install-project", "--python", exe,
            cwd=ROOT / "backend", env=env)
        site = Path("Lib/site-packages" if WIN else "lib/python3.12/site-packages")
        ignore = shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo", "tests", "test",
                                        "*.pdf", "*.docx", "*.db", "*.sqlite*", "*.env", "*.key", "terminfo",
                                        "direct_url.json", "pip", "pip-*.dist-info", "_virtualenv.*")
        shutil.copytree(source, runtime, symlinks=True, ignore=ignore)
        if not WIN:
            for config in (runtime / "lib/python3.12").glob("_sysconfigdata*.py"):
                data = config.read_text().replace(str(source), "{PERUSE_PREFIX}")
                data += ("\nimport sys\nbuild_time_vars = {k: v.replace('{PERUSE_PREFIX}', sys.prefix) "
                         "if isinstance(v, str) else v for k, v in build_time_vars.items()}\n")
                config.write_text(data)
            for f in (runtime / "bin").iterdir():
                if f.name != "python3.12":
                    f.unlink()
        shutil.copytree(tmp / "prod" / site, runtime / site, dirs_exist_ok=True, ignore=ignore)
        (runtime / site / "peruse.pth").write_text(os.path.relpath(out / "backend", runtime / site) + "\n")
    models(out / "models")
    refresh(out)


def refresh(out):
    for name in ["peruse", "migrations"]:
        source = ROOT / "backend" / name
        dest = out / "backend" / name
        for pattern in ("*.py", "*.toml"):
            for f in source.rglob(pattern):
                if f.is_symlink():
                    raise ValueError("Unexpected symlink")
                target = dest / f.relative_to(source)
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(f, target)
    shutil.copytree(ROOT / "frontend/dist", out / "frontend/dist", dirs_exist_ok=True)
    exe = out / "runtime" / ("python.exe" if WIN else "bin/python3.12")
    run(exe, "-I", "-B", "-c", "import peruse.api, peruse.worker, torch, docling, onnxruntime, rapidocr")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("out", type=Path)
    parser.add_argument("--refresh", action="store_true", help="Development only. Releases always start empty.")
    args = parser.parse_args()
    (refresh if args.refresh else build)(args.out.resolve())
