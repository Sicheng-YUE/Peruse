"""Explicit, copy-only upgrade of the original Xunwen bookshelf."""
from contextlib import closing, nullcontext
from pathlib import Path
import os
import shutil
import sqlite3
import tempfile

from .platform_support import fcntl


def copy_library(source: Path, target: Path):
    # Never select either library implicitly when both exist.
    if target.exists() or target.is_symlink():
        raise FileExistsError("Destination already exists")
    db = source / "xunwen.sqlite3"
    if source.is_symlink() or source.is_junction() or db.is_symlink() or not db.is_file():
        raise ValueError("Invalid old bookshelf")
    if (source / "parse-in-flight.json").exists():
        raise RuntimeError("Old import still in progress")
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock = source / "worker.lock"
    with lock.open("rb") if lock.exists() else nullcontext() as handle:
        if handle is not None:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with tempfile.TemporaryDirectory(dir=target.parent, prefix=".peruse-copy-") as temp:
            stage = Path(temp) / "library"
            stage.mkdir(mode=0o700)
            with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as old, \
                 closing(sqlite3.connect(stage / "peruse.sqlite3")) as new:
                old.backup(new)
                if new.execute("PRAGMA quick_check").fetchone() != ("ok",):
                    raise ValueError("Invalid database")
            papers = source / "papers"
            if papers.exists():
                if papers.is_symlink() or papers.is_junction():
                    raise ValueError("Unexpected library link")
                for directory, dirs, files in os.walk(papers, onerror=_raise):
                    parent = Path(directory)
                    dest = stage / parent.relative_to(source)
                    dest.mkdir(mode=0o700, parents=True, exist_ok=True)
                    for name in dirs + files:
                        item = parent / name
                        if item.is_symlink() or item.is_junction():
                            raise ValueError("Unexpected library link")
                        if name in files:
                            if not item.is_file():
                                raise ValueError("Unexpected special file")
                            shutil.copy2(item, dest / name)
            if target.exists() or target.is_symlink():
                raise FileExistsError("Destination already exists")
            stage.rename(target)


def _raise(error):
    raise error
