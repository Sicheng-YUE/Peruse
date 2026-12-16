import ctypes
import sys
import psutil
import logging
import os
from .platform_support import sync_directory
import shutil
import signal
import stat
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated

from pydantic import BaseModel, Field

from .db import publish

LOGGER = logging.getLogger(__name__)
TOKEN_ENV = "PERUSE_PARSE_TOKEN"
RECORD_NAME = "parse-in-flight.json"
STAGING_NAME = ".parse-in-flight.next"
BOOT_ID = Path("/proc/sys/kernel/random/boot_id")

Identifier = Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")]


class RecoveryError(RuntimeError):
    """The interrupted attempt could not be safely recovered."""


class ParseGroup(BaseModel):
    pid: int = Field(gt=1)
    pgid: int = Field(gt=1)
    started: int = Field(gt=0)


class ParseAttempt(BaseModel):
    paper_id: Identifier
    token: Identifier
    boot_id: str
    work_identity: tuple[int, int] | None = None
    group: ParseGroup | None = None

    def work_dir(self, root):
        papers = root / "papers"
        paper = papers / self.paper_id
        if papers.is_symlink() or paper.is_symlink():
            raise RecoveryError("Parse work directory has a symbolic-link parent")
        return paper / f"tmp-parse-{self.token}"

    def remember_work(self, work):
        identity = work.stat(follow_symlinks=False)
        self.work_identity = (identity.st_dev, identity.st_ino)

    def remove_work(self, root):
        work = self.work_dir(root)
        try:
            identity = work.stat(follow_symlinks=False)
        except FileNotFoundError:
            return
        if not stat.S_ISDIR(identity.st_mode):
            raise RecoveryError("Recorded Docling work path is not a directory")
        if self.work_identity is None:
            # A crash before recording the inode can leave an empty directory.
            # Its contents have not been initialized, so never recurse here.
            work.rmdir()
        elif (identity.st_dev, identity.st_ino) == self.work_identity:
            shutil.rmtree(work)
        else:
            raise RecoveryError("Recorded Docling work directory has been replaced")

    def save(self, root):
        staging = root / STAGING_NAME
        staging.unlink(missing_ok=True)
        with staging.open("x", encoding="utf-8") as stream:
            stream.write(self.model_dump_json())
        publish(staging, root / RECORD_NAME)


@dataclass(frozen=True)
class Process:
    pid: int
    state: str
    group: int
    session: int
    started: int


def boot_id():
    if not sys.platform.startswith("linux"):
        return str(int(psutil.boot_time()))
    return BOOT_ID.read_text().strip()


def process_info(pid):
    if not sys.platform.startswith("linux"):
        try:
            proc = psutil.Process(pid)
            state = "Z" if proc.status() == psutil.STATUS_ZOMBIE else "R"
            return Process(pid, state, pid, pid, int(proc.create_time() * 1_000_000))
        except psutil.NoSuchProcess:
            return None
    try:
        stat = (Path("/proc") / str(pid) / "stat").read_text(errors="replace")
    except (FileNotFoundError, ProcessLookupError, PermissionError):
        return None
    prefix, separator, suffix = stat.rpartition(")")
    fields = suffix.split()
    if not separator or not prefix.startswith(f"{pid} (") or len(fields) < 20:
        return None
    try:
        return Process(pid, fields[0], int(fields[2]), int(fields[3]), int(fields[19]))
    except ValueError:
        return None


def warn_unrecorded_work(root):
    papers = root / "papers"
    if papers.is_symlink() or not papers.is_dir():
        return
    for paper in sorted(papers.iterdir()):
        if paper.is_symlink() or not paper.is_dir():
            continue
        for work in sorted(paper.glob("tmp*")):
            if work.is_symlink() or work.is_dir():
                LOGGER.warning("Preserved unverified temporary path %s", ascii(str(work.relative_to(root))))


def group_processes(pgid):
    members = []
    for entry in Path("/proc").iterdir():
        if entry.name.isdecimal():
            process = process_info(int(entry.name))
            if process and process.group == pgid and process.session == pgid:
                members.append(process)
    return members


def has_token(pid, token):
    try:
        environment = (Path("/proc") / str(pid) / "environ").read_bytes().split(b"\0")
    except (FileNotFoundError, ProcessLookupError, PermissionError):
        return False
    return f"{TOKEN_ENV}={token}".encode() in environment


def open_pidfd(pid):
    if hasattr(os, "pidfd_open"):
        return os.pidfd_open(pid)
    # Some CPython builds omit os.pidfd_open although the host libc supports it.
    libc = ctypes.CDLL(None, use_errno=True)
    try:
        pidfd_open = libc.pidfd_open
    except AttributeError as exc:
        raise RecoveryError("This runtime cannot open Linux process descriptors") from exc
    pidfd_open.argtypes = (ctypes.c_int, ctypes.c_uint)
    pidfd_open.restype = ctypes.c_int
    descriptor = pidfd_open(pid, 0)
    if descriptor == -1:
        errno = ctypes.get_errno()
        raise OSError(errno, os.strerror(errno))
    return descriptor


def signal_member(process):
    try:
        descriptor = open_pidfd(process.pid)
    except ProcessLookupError:
        return
    try:
        # Recheck after opening the pidfd. A reused numeric PID cannot
        # redirect the signal once the descriptor is open.
        current = process_info(process.pid)
        if current and (current.group, current.session, current.started) == (
            process.group, process.session, process.started,
        ):
            signal.pidfd_send_signal(descriptor, signal.SIGKILL)
    except ProcessLookupError:
        pass
    finally:
        os.close(descriptor)


def stop_group(attempt):
    group = attempt.group
    if group is None or attempt.boot_id != boot_id():
        return
    if group.pid != group.pgid:
        raise RecoveryError("Invalid Docling process-group record")

    deadline = time.monotonic() + 10
    if not sys.platform.startswith("linux"):
        # Owner pipe closure terminates the parser. Never signal a PID taken
        # from a disk record on systems without pidfd.
        while time.monotonic() < deadline:
            proc = process_info(group.pid)
            if proc is None or proc.state == "Z" or proc.started != group.started:
                return
            time.sleep(.05)
        raise RecoveryError("Parser has not confirmed exit")
    quiet = False
    while True:
        members = group_processes(group.pgid)
        leader = next((member for member in members if member.pid == group.pid), None)
        if leader and leader.started != group.started:
            # A different session leader now owns this numeric group ID.
            return
        live = [member for member in members if member.state not in {"Z", "X"}]
        if not live:
            if quiet:
                return
            # A descendant could fork while /proc is being scanned. Take
            # another sample after the leader and known members have stopped.
            quiet = True
        else:
            quiet = False
            # A matching zombie leader still reserves its process/session ID.
            # With no leader, a surviving descendant must attest the attempt.
            trusted = (leader is not None and leader.state == "Z") or any(
                has_token(member.pid, attempt.token) for member in live
            )
            if trusted:
                for member in live:
                    signal_member(member)
        if time.monotonic() >= deadline:
            raise RecoveryError("Could not confirm exit of the recorded Docling process group")
        time.sleep(0.02)


def recover_parse(root):
    record = root / RECORD_NAME
    try:
        if record.is_symlink():
            raise RecoveryError("Docling parse record is a symbolic link")
        attempt = ParseAttempt.model_validate_json(record.read_bytes())
    except FileNotFoundError:
        attempt = None
    except (OSError, ValueError) as exc:
        raise RecoveryError("Could not read the interrupted Docling parse record") from exc
    try:
        (root / STAGING_NAME).unlink(missing_ok=True)
        if attempt is None:
            return
        stop_group(attempt)
        # The recorded token and inode authorize one attempt directory.
        attempt.remove_work(root)
        record.unlink()
        sync_directory(root)
    except OSError as exc:
        raise RecoveryError("Could not clean up the interrupted Docling parse") from exc
    LOGGER.debug("Cleared Docling parse record for paper %s", attempt.paper_id)
