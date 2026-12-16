"""File and process primitives used by both desktop and CLI children."""
import os
from pathlib import Path
import stat
import sys


def sync_directory(path):
    if os.name == 'nt':
        return  # Windows has no fsync on directory descriptors.
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def child_command(module, *args):
    # Isolated packaged Python loads only its own site-packages and bundled source.
    options = ['-I', '-B', '-X', 'utf8', '-u'] if os.getenv('PERUSE_BUNDLED') == '1' else []
    return [sys.executable, *options, '-m', module, *args]


def wait_for_owner():
    """Wait for EOF on the owner pipe without locking the Windows CRT stdin fd."""
    if os.name != "nt":
        os.read(0, 1)
        return
    # A pending synchronous read on stdin can block DLL initialisation
    # when a native library inspects the same handle. Peek only, so that
    # the handle is idle between checks. EOF is reported as a pipe error.
    import time
    import win32pipe
    handle = msvcrt.get_osfhandle(0)
    try:
        while not win32pipe.PeekNamedPipe(handle, 1)[1]:
            time.sleep(0.25)
    except pywintypes.error as exc:
        if exc.winerror not in (109, 232, 233):  # broken / closing / disconnected pipe
            raise OSError(exc.winerror, "Owner pipe failed") from exc


def own_process_tree(proc):
    """A non-inheritable job handle closes on a backend crash, killing descendants."""
    if os.name != 'nt':
        return None
    from uuid import uuid4
    import win32job
    job = win32job.CreateJobObject(None, "Peruse-worker-" + uuid4().hex)
    kind = win32job.JobObjectExtendedLimitInformation
    info = win32job.QueryInformationJobObject(job, kind)
    info['BasicLimitInformation']['LimitFlags'] |= win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    win32job.SetInformationJobObject(job, kind, info)
    # Use the handle from Popen, avoiding PID reuse. The supervisor must
    # remain outside the job so closing it cannot terminate the API itself.
    win32job.AssignProcessToJobObject(job, int(proc._handle))
    return job


if sys.platform != 'win32':
    import fcntl as fcntl

    def safe_open(path, flags, mode=0o600):
        return os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, mode)
else:
    import msvcrt
    import pywintypes
    import win32con as wc
    import win32file as wf

    def safe_open(path, flags, mode=0o600):
        # Permit renaming locked pending markers, as on POSIX. Never follow
        # the final reparse point. LockFileEx works beyond EOF on empty files.
        access = wc.GENERIC_READ
        if flags & (os.O_RDWR | os.O_WRONLY):
            access |= wc.GENERIC_WRITE
        disposition = (wc.CREATE_NEW if flags & os.O_EXCL else
                       wc.OPEN_ALWAYS if flags & os.O_CREAT else wc.OPEN_EXISTING)
        try:
            handle = wf.CreateFile(str(Path(path)), access,
                                   wc.FILE_SHARE_READ | wc.FILE_SHARE_WRITE | wc.FILE_SHARE_DELETE,
                                   None, disposition, wf.FILE_FLAG_OPEN_REPARSE_POINT, None)
        except pywintypes.error as exc:
            if exc.winerror in (2, 3):
                raise FileNotFoundError(path) from exc
            raise OSError(exc.winerror, 'Cannot open local file') from exc
        if wf.GetFileInformationByHandle(handle)[0] & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            handle.Close()
            raise PermissionError('Reparse point rejected')
        return msvcrt.open_osfhandle(handle.Detach(), (flags & (os.O_RDWR | os.O_WRONLY)) | os.O_BINARY)

    class fcntl:
        LOCK_SH, LOCK_EX, LOCK_NB, LOCK_UN = 1, 2, 4, 8

        @staticmethod
        def flock(file, operation):
            handle = msvcrt.get_osfhandle(file if isinstance(file, int) else file.fileno())
            offset = pywintypes.OVERLAPPED()
            if operation == fcntl.LOCK_UN:
                wf.UnlockFileEx(handle, 1, 0, offset)
                return
            flags = (2 if operation & fcntl.LOCK_EX else 0) | (1 if operation & fcntl.LOCK_NB else 0)
            try:
                wf.LockFileEx(handle, flags, 1, 0, offset)
            except pywintypes.error as exc:
                if exc.winerror == 33:
                    raise BlockingIOError('File is locked') from exc
                raise
