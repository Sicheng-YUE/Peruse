"""Local server lifecycle. Control is private stdin, never an HTTP shutdown URL."""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import threading
import time
from uuid import uuid4

from .config import Settings
from .platform_support import child_command, fcntl, own_process_tree, wait_for_owner


def event(stage, **fields):
    print('PERUSE ' + json.dumps(dict(stage=stage, **fields)), flush=True)


def bind(port, fallback):
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    if os.name == 'nt':
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
    else:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        sock.bind(('127.0.0.1', port))
        sock.listen(128)
    except OSError:
        sock.close()
        if not fallback or not port:
            raise
        return bind(0, False)
    return sock


class WorkerSupervisor:
    def __init__(self):
        self.proc = None
        self.stopping = threading.Event()
        self.launched = threading.Event()
        self.thread = threading.Thread(target=self.watch, daemon=True)
        self.state = 'starting'
        self.beat = 0.0

    def status(self):
        if self.state == 'ready' and (self.proc is None or self.proc.poll() is not None
                                      or time.monotonic() - self.beat > 20):
            return 'unresponsive'
        return self.state

    def read(self, proc):
        with proc.stdout:
            for line in proc.stdout:
                if proc is self.proc and line.strip() in (b'PERUSE_WORKER ready', b'PERUSE_WORKER blocked'):
                    self.beat = time.monotonic()
                    self.state = line.split()[1].decode()

    def watch(self):
        from .db import now
        failures = 0
        while not self.stopping.is_set():
            self.state = 'starting'
            start = self.beat = time.monotonic()
            try:
                proc = subprocess.Popen(child_command('peruse.worker'),
                    env={**os.environ, 'PERUSE_WORKER_STARTUP_CUTOFF': now(), 'PERUSE_SUPERVISED': '1'},
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE)
                job = None
                try:
                    job = own_process_tree(proc)
                    self.proc = proc
                    self.launched.set()
                    threading.Thread(target=self.read, args=(proc,), daemon=True).start()
                    while proc.poll() is None and not self.stopping.wait(.25):
                        if time.monotonic() - self.beat > 60:
                            event('worker-timeout')
                            break
                finally:
                    proc.stdin.close()
                    try:
                        proc.wait(timeout=7)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait()
                    if job is not None:
                        job.Close()
                    self.proc = None
            except OSError as exc:
                event('worker-spawn', code=exc.errno)
            if self.stopping.is_set():
                return
            failures = 1 if time.monotonic() - start > 90 else failures + 1
            self.state = 'restarting' if failures <= 4 else 'failed'
            event('worker-' + self.state, attempt=failures)
            if failures > 4 or self.stopping.wait(2 ** (failures - 1)):
                return

    def close(self):
        self.stopping.set()
        self.thread.join(timeout=10)


def serve(port, instance):
    import uvicorn
    from .migrate import migrate
    from .api import create_app

    desktop = os.getenv('PERUSE_DESKTOP') == '1'
    os.environ['PERUSE_INSTANCE_ID'] = instance or uuid4().hex
    with bind(port, desktop) as sock:
        port = sock.getsockname()[1]
        os.environ['PERUSE_PORT'] = str(port)
        settings = Settings.from_env()
        event('bound', port=port)
        if desktop and not (settings.frontend / 'index.html').is_file():
            event('missing-frontend')
            raise SystemExit(2)
        if (desktop and os.getenv("PERUSE_COPY_LEGACY") == "1"
                and settings.data_dir == Path.home() / ".local/share/peruse"
                and not settings.data_dir.exists()):
            from .legacy import copy_library
            event("copy-library")
            copy_library(Path.home() / ".local/share/xunwen", settings.data_dir)
        settings.data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        with (settings.data_dir / 'server.lock').open('a+b') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                event('library-busy')
                raise SystemExit(3)
            event('database')
            migrate(settings)
            workers = WorkerSupervisor()
            app = create_app(settings)
            app.state.worker_status = workers.status
            server = uvicorn.Server(uvicorn.Config(app, host='127.0.0.1', port=port,
                proxy_headers=False, log_level='warning', timeout_graceful_shutdown=4))
            if desktop:
                def parent():
                    # EOF also covers crashes of the owning Electron process.
                    try:
                        wait_for_owner()
                    except OSError:
                        pass
                    server.should_exit = True
                    if not done.wait(16):
                        os._exit(4)
                done = threading.Event()
                threading.Thread(target=parent, daemon=True).start()
            event('worker')
            workers.thread.start()
            try:
                if not workers.launched.wait(10):
                    raise RuntimeError("Worker did not start")
                server.run(sockets=[sock])
            finally:
                workers.close()
                if desktop:
                    done.set()
