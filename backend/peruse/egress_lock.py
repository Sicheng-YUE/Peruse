"""Bounded, writer-preferring cross-process consent control for local clients."""
from .platform_support import fcntl, safe_open
import hashlib
import os
import socket
import sys
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

from .schema import Problem

LOCK_TIMEOUT = 5.0
CLOSE_TIMEOUT = 0.2


def _key(provider, variant):
    return hashlib.sha256(f'{provider}:{variant}'.encode()).hexdigest()


def _timeout():
    return Problem(503, 'EGRESS_LOCK_TIMEOUT', '发送确认锁繁忙，请重试', True)


def _revoked():
    return Problem(409, 'EGRESS_NOT_ACKNOWLEDGED', '发送确认正在撤销或已撤销', True)


def _acquire(fd, operation, deadline, deny=None):
    while True:
        if deny is not None and deny():
            raise _revoked()
        try:
            fcntl.flock(fd, operation | fcntl.LOCK_NB)
            return
        except BlockingIOError:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise _timeout()
            threading.Event().wait(min(.01, remaining))


class ActiveStream:
    def __init__(self, directory, client, generation=None):
        self.client = client
        self.directory = directory
        self.generation = generation if generation is not None else EgressLocks.generation(directory)
        self.response = None
        self.network_socket = None
        self.socket_lock = threading.Lock()
        self.cancelled = threading.Event()
        self.address = 'peruse-egress-' + uuid4().hex
        self.registry = directory / self.address
        self.invalid = directory / ('invalid-' + self.address)
        self.done = threading.Event()
        self.listener = None
        if sys.platform == 'linux':
            self.listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            self.listener.bind('\0' + self.address)
            self.listener.listen(4)
        try:
            fd = safe_open(self.registry, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            os.close(fd)
            self.thread = threading.Thread(target=self._listen, daemon=True)
            self.thread.start()
        except BaseException:
            if self.listener is not None:
                self.listener.close()
            self.registry.unlink(missing_ok=True)
            raise

    def is_cancelled(self):
        return (self.cancelled.is_set() or self.invalid.exists()
                or EgressLocks.generation(self.directory) != self.generation)

    def set_network_stream(self, stream):
        network_socket = stream.get_extra_info('socket')
        if network_socket is None:
            return
        with self.socket_lock:
            self.network_socket = network_socket
            if self.is_cancelled():
                try:
                    network_socket.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

    def _listen(self):
        if self.listener is None:
            # The invalidation marker also works across processes on macOS/Windows.
            while not self.done.wait(.05):
                if self.is_cancelled():
                    self.cancelled.set()
                    with self.socket_lock:
                        if self.network_socket is not None:
                            try:
                                self.network_socket.shutdown(socket.SHUT_RDWR)
                            except OSError:
                                pass
                    try:
                        if self.response is not None:
                            self.response.close()
                    finally:
                        self.client.close()
                    return
            return
        try:
            while True:
                connection, _ = self.listener.accept()
                with connection:
                    connection.settimeout(CLOSE_TIMEOUT)
                    try:
                        command = connection.recv(1)
                    except OSError:
                        continue
                    if command == b'Q':
                        return
                    if command != b'R':
                        continue
                    self.cancelled.set()
                    with self.socket_lock:
                        if self.network_socket is not None:
                            try:
                                self.network_socket.shutdown(socket.SHUT_RDWR)
                            except OSError:
                                pass
                    try:
                        if self.response is not None:
                            self.response.close()
                    finally:
                        try:
                            self.client.close()
                        finally:
                            connection.sendall(b'1')
                    return
        except OSError:
            pass
        finally:
            if self.listener is not None:
                self.listener.close()

    def close(self):
        self.registry.unlink(missing_ok=True)
        self.done.set()
        if self.listener is not None and self.thread.is_alive():
            try:
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
                    sock.settimeout(CLOSE_TIMEOUT)
                    sock.connect('\0' + self.address)
                    sock.sendall(b'Q')
            except OSError:
                pass
        self.thread.join(timeout=CLOSE_TIMEOUT)
        self.invalid.unlink(missing_ok=True)


class EgressLocks:
    def __init__(self, root):
        self.root = Path(root) / 'egress-locks'

    def cleanup_stale_pending(self):
        """Remove crashed revocation markers, leaving locked live writers alone."""
        if not self.root.is_dir():
            return
        for directory in self.root.iterdir():
            if directory.is_dir() and not directory.is_symlink():
                self.pending(directory)

    def _directory(self, provider, variant):
        path = self.root / _key(provider, variant)
        path.mkdir(parents=True, exist_ok=True, mode=0o700)
        return path

    @staticmethod
    def generation(directory):
        try:
            return (directory / 'generation').read_text(encoding='ascii')
        except FileNotFoundError:
            return ''

    @staticmethod
    def invalidate_generation(directory):
        ident = uuid4().hex
        temporary = directory / ('generation-' + ident)
        fd = safe_open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        try:
            os.write(fd, ident.encode('ascii'))
        finally:
            os.close(fd)
        os.replace(temporary, directory / 'generation')

    @staticmethod
    def pending(directory):
        active = False
        for path in directory.glob('pending-*'):
            try:
                fd = safe_open(path, os.O_RDONLY)
            except FileNotFoundError:
                continue
            try:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    active = True
                else:
                    path.unlink(missing_ok=True)  # crashed writer
                    fcntl.flock(fd, fcntl.LOCK_UN)
            finally:
                os.close(fd)
        return active

    @contextmanager
    def pending_revoke(self, provider, variant):
        directory = self._directory(provider, variant)
        ident = uuid4().hex
        temporary = directory / ('prepare-' + ident)
        target = directory / ('pending-' + ident)
        fd = safe_open(temporary, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            os.rename(temporary, target)
            yield directory
        finally:
            target.unlink(missing_ok=True)
            temporary.unlink(missing_ok=True)
            fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)

    @contextmanager
    def lock(self, provider, variant, *, exclusive, deadline=None):
        directory = self._directory(provider, variant)
        fd = safe_open(directory / 'lock', os.O_CREAT | os.O_RDWR, 0o600)
        acquired = False
        try:
            _acquire(fd, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH,
                     deadline if deadline is not None else time.monotonic() + LOCK_TIMEOUT)
            acquired = True
            yield directory
        finally:
            if acquired:
                fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)

    @contextmanager
    def start_lock(self, provider, variant):
        directory = self._directory(provider, variant)
        if self.pending(directory):
            raise _revoked()
        fd = safe_open(directory / 'lock', os.O_CREAT | os.O_RDWR, 0o600)
        held = False
        try:
            _acquire(fd, fcntl.LOCK_SH, time.monotonic() + LOCK_TIMEOUT, lambda: self.pending(directory))
            held = True
            if self.pending(directory):
                raise _revoked()
            def release():
                nonlocal held
                if held:
                    fcntl.flock(fd, fcntl.LOCK_UN)
                    held = False
            yield directory, release
        finally:
            if held:
                fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)

    @staticmethod
    def interrupt(directory, deadline=None):
        deadline = deadline if deadline is not None else time.monotonic() + LOCK_TIMEOUT
        entries = [entry for entry in directory.iterdir() if entry.name.startswith('peruse-egress-')]
        # Mark every stream first, so timeouts or paused processes cannot publish results.
        for entry in entries:
            if time.monotonic() >= deadline:
                break
            invalid = directory / ('invalid-' + entry.name)
            fd = safe_open(invalid, os.O_CREAT | os.O_WRONLY, 0o600)
            os.close(fd)
        if sys.platform != 'linux':
            while any(entry.exists() for entry in entries) and time.monotonic() < deadline:
                time.sleep(.02)
            return
        for entry in entries:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            try:
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
                    sock.settimeout(remaining)
                    sock.connect('\0' + entry.name)
                    sock.sendall(b'R')
                    sock.recv(1)
            except (ConnectionRefusedError, FileNotFoundError):
                entry.unlink(missing_ok=True)
                (directory / ('invalid-' + entry.name)).unlink(missing_ok=True)
            except (TimeoutError, OSError):
                # Keep the invalid marker until the paused stream exits.
                pass
