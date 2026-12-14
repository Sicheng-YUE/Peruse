"""Local single-instance launcher for the production application."""
import argparse
import ctypes
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
from urllib.request import ProxyHandler, build_opener
from uuid import uuid4
import webbrowser

from .config import ROOT, Settings

SKIP = {8000, 18767, 18790, 18791}


def state_dir():
    root = Path(os.environ.get('XDG_STATE_HOME', Path.home() / '.local/state'))
    if not root.is_absolute():
        raise ValueError('XDG_STATE_HOME 必须是绝对路径')
    return root / 'peruse'


def health(port):
    try:
        with build_opener(ProxyHandler({})).open(f'http://127.0.0.1:{port}/api/health', timeout=.5) as response:
            return json.load(response)
    except (OSError, ValueError):
        return None


def current(path):
    try:
        data = json.loads(path.read_text())
        pid = int(data['pid'])
        if pid <= 1 or Path(f'/proc/{pid}').stat().st_uid != os.getuid():
            return None
        command = Path(f'/proc/{pid}/cmdline').read_bytes().split(b'\0')
        if b'peruse.launcher' not in command or b'_serve' not in command:
            return None
        os.kill(pid, 0)
        result = health(int(data['port']))
        return (data, result) if result and result.get('app') == 'peruse' and result.get('instance_id') == data['instance_id'] else None
    except (OSError, ValueError, KeyError, TypeError):
        return None


def open_browser(url):
    try:
        if not webbrowser.open(url, new=2):
            print(f'无法自动打开浏览器，请手动访问 {url}', flush=True)
    except Exception:
        print(f'无法自动打开浏览器，请手动访问 {url}', flush=True)


def parent_death():
    if sys.platform != 'linux':
        return
    parent = os.getppid()
    libc = ctypes.CDLL(None)
    if hasattr(libc, 'prctl'):
        libc.prctl(1, signal.SIGTERM)
    if os.getppid() != parent:
        os.kill(os.getpid(), signal.SIGTERM)


def serve(port, instance):
    import uvicorn
    from .migrate import migrate
    from .db import now
    os.environ['PERUSE_PORT'] = str(port)
    os.environ['PERUSE_INSTANCE_ID'] = instance
    migrate(Settings.from_env())
    stop_event = threading.Event()
    worker_lock = threading.Lock()
    state = {'worker': None}

    def spawn_worker():
        worker_env = {**os.environ, 'PERUSE_WORKER_STARTUP_CUTOFF': now()}
        kwargs = {'env': worker_env}
        if sys.platform == 'linux':
            kwargs['preexec_fn'] = parent_death
        return subprocess.Popen([sys.executable, '-m', 'peruse.worker'], **kwargs)

    def supervise_worker():
        backoff = 1.0
        while not stop_event.is_set():
            with worker_lock:
                proc = state['worker']
            if proc is None:
                break
            code = proc.poll()
            if code is not None:
                if stop_event.is_set():
                    break
                if stop_event.wait(backoff):
                    break
                backoff = min(10.0, backoff * 1.5)
                with worker_lock:
                    if not stop_event.is_set():
                        state['worker'] = spawn_worker()
            else:
                backoff = 1.0
                stop_event.wait(1.0)

    state['worker'] = spawn_worker()
    watcher = threading.Thread(target=supervise_worker, daemon=True)
    watcher.start()
    try:
        uvicorn.run('peruse.api:application', factory=True, host='127.0.0.1', port=port, proxy_headers=False, log_level='warning')
    finally:
        stop_event.set()
        with worker_lock:
            worker = state['worker']
            state['worker'] = None
        if worker is not None:
            worker.terminate()
            try:
                worker.wait(timeout=10)
            except subprocess.TimeoutExpired:
                worker.kill()
                worker.wait()


def install_desktop():
    executable = shutil.which('peruse') or str(Path(sys.executable).parent / 'peruse')
    if not Path(executable).is_file():
        raise RuntimeError('找不到 peruse 命令，请先在 backend 目录执行 uv sync --locked')
    target = Path.home() / '.local/share/applications/peruse.desktop'
    icon = Path.home() / '.local/share/icons/hicolor/256x256/apps/peruse.png'
    converter = shutil.which('rsvg-convert') or shutil.which('convert')
    if not converter:
        raise RuntimeError('需要 rsvg-convert 或 ImageMagick convert 生成桌面图标')
    icon.parent.mkdir(parents=True, exist_ok=True)
    source = ROOT / 'frontend/public/favicon.svg'
    args = [converter, '-w', '256', '-h', '256', '-o', str(icon), str(source)] if Path(converter).name == 'rsvg-convert' else [converter, '-background', 'none', '-resize', '256x256', str(source), str(icon)]
    subprocess.run(args, check=True)
    target.parent.mkdir(parents=True, exist_ok=True)
    if not icon.is_file():
        raise RuntimeError('桌面图标生成失败')
    escaped = executable.replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%')
    target.write_text(f'[Desktop Entry]\nType=Application\nName=Peruse\nExec="{escaped}"\nIcon={icon}\nTerminal=false\nCategories=Office;Education;\n', encoding='utf-8')
    print(f'已安装 {target}')


def main():
    parser = argparse.ArgumentParser(prog='peruse')
    parser.add_argument('command', nargs='?', choices=['start', 'stop', 'status', 'install-desktop', '_serve'], default='start')
    parser.add_argument('--port', type=int, default=int(os.environ.get('PERUSE_PORT', '18780')))
    parser.add_argument('--no-browser', action='store_true')
    parser.add_argument('--instance')
    args = parser.parse_args()
    if args.command == '_serve':
        serve(args.port, args.instance)
        return
    if args.command == 'install-desktop':
        install_desktop()
        return
    directory = state_dir()
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    directory.chmod(0o700)
    path = directory / 'instance.json'
    with (directory / 'instance.lock').open('a') as lock:
        os.fchmod(lock.fileno(), 0o600)
        fcntl.flock(lock, fcntl.LOCK_EX)
        active = current(path)
        if args.command == 'status':
            if active:
                print(f"http://127.0.0.1:{active[0]['port']}/ (version {active[1].get('version', 'unknown')})")
            else:
                print('Peruse 未运行')
            return
        if args.command == 'stop':
            if active:
                os.kill(active[0]['pid'], signal.SIGTERM)
                for _ in range(100):
                    if not current(path):
                        break
                    time.sleep(.1)
                else:
                    raise RuntimeError('等待 Peruse 停止超时')
            path.unlink(missing_ok=True)
            print('Peruse 已停止')
            return
        if active:
            url = f"http://127.0.0.1:{active[0]['port']}/"
            print(url, flush=True)
            if not args.no_browser:
                open_browser(url)
            return
        path.unlink(missing_ok=True)
        if not (Settings.from_env().frontend / 'index.html').is_file():
            raise RuntimeError('前端产物缺失，请先运行: cd frontend && pnpm install && pnpm build')
        if not 1 <= args.port <= 65535:
            raise RuntimeError('端口必须在 1–65535 范围内')
        selected = None
        for port in range(args.port, min(args.port + 20, 65536)):
            if port in SKIP:
                continue
            with socket.socket() as sock:
                try:
                    sock.bind(('127.0.0.1', port))
                except OSError:
                    continue
                selected = port
                break
        if selected is None:
            raise RuntimeError('附近端口均被占用，请使用 --port 指定其他端口')
        instance = uuid4().hex
        with (directory / 'server.log').open('ab') as log:
            os.fchmod(log.fileno(), 0o600)
            process = subprocess.Popen([sys.executable, '-m', 'peruse.launcher', '_serve', '--port', str(selected), '--instance', instance], start_new_session=True, stdin=subprocess.DEVNULL, stdout=log, stderr=log)
        info = {'pid': process.pid, 'port': selected, 'instance_id': instance}
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, 'w', encoding='utf-8') as instance_file:
            json.dump(info, instance_file)
        for _ in range(300):
            result = health(selected)
            if result and result.get('instance_id') == instance:
                break
            if process.poll() is not None:
                path.unlink(missing_ok=True)
                raise RuntimeError('Peruse 启动失败')
            time.sleep(.1)
        else:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            path.unlink(missing_ok=True)
            raise RuntimeError('Peruse 健康检查超时')
        url = f'http://127.0.0.1:{selected}/'
        print(f'Peruse 地址: {url}', flush=True)
        if not args.no_browser:
            open_browser(url)


def cli():
    try:
        main()
    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)


if __name__ == '__main__':
    cli()
