"""Run using *packaged* Python. No user data, fixtures, credentials or network models."""
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time

import httpx
import psutil
from PIL import Image, ImageDraw, ImageFont
from pypdf import PdfWriter
from pypdf.generic import DictionaryObject, NameObject, DecodedStreamObject


def document(scan=False):
    output = io.BytesIO()
    line = "Example text for the offline document parser. "
    if scan:
        img = Image.new("RGB", (1200, 1500), "white")
        for y in range(90, 750, 60):
            ImageDraw.Draw(img).text((60, y), line, font=ImageFont.load_default(size=36), fill="black")
        img.save(output, format="PDF", resolution=144)
    else:
        pdf = PdfWriter()
        page = pdf.add_blank_page(610, 820)
        font = DictionaryObject({NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type1"),
                                 NameObject("/BaseFont"): NameObject("/Helvetica")})
        page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})})
        stream = DecodedStreamObject()
        stream.set_data(("BT /F1 14 Tf 60 720 Td " + f"({line}) Tj 0 -24 Td " * 10 + "ET").encode())
        page[NameObject("/Contents")] = pdf._add_object(stream)
        pdf.write(output)
    return output.getvalue()


def wait(check, seconds=60):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if check():
            return
        time.sleep(.25)
    raise TimeoutError("Runtime check failed")


def check_locks(tmp):
    from peruse.egress_lock import EgressLocks
    from peruse.providers import Secrets
    from peruse.platform_support import fcntl
    lock_path = Path(tmp) / "single.lock"
    with lock_path.open("a+b") as first, lock_path.open("a+b") as other:
        fcntl.flock(first, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            pass
        else:
            raise AssertionError("Second write lock acquired")
        fcntl.flock(first, fcntl.LOCK_UN)
        fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
    locks = EgressLocks(tmp)
    with locks.pending_revoke("test", "local") as directory:
        assert locks.pending(directory)
    assert not locks.pending(directory)
    secrets = Secrets(Path(tmp) / "test.env")
    secrets.set("TEST_ONLY", "synthetic-value")
    assert secrets.read() == {"TEST_ONLY": "synthetic-value"}


def smoke(root):
    with tempfile.TemporaryDirectory(prefix="Peruse 测试 ") as tmp, socket.socket() as busy:
        check_locks(tmp)
        busy.bind(("127.0.0.1", 0))
        busy.listen()
        port = busy.getsockname()[1]
        env = {k: v for k, v in os.environ.items() if not k.startswith(("PERUSE_", "PYTHON", "HF_"))}
        env.update(PERUSE_DATA_DIR=tmp, PERUSE_CONFIG_DIR=tmp, PERUSE_BUNDLED="1", PERUSE_DESKTOP="1",
                   PERUSE_PARSE_TRACE="1", PERUSE_MODEL_DIR=str(root / "models"), HF_HOME=tmp, HF_HUB_OFFLINE="1", HOME=tmp,
                   USERPROFILE=tmp, XDG_CACHE_HOME=tmp, PATH=os.environ.get("SystemRoot", "") + "/System32")
        started = time.monotonic()
        p = subprocess.Popen([sys.executable, "-IBu", "-X", "utf8", "-m", "peruse.launcher", "_serve",
                              "--port", str(port), "--instance", "smoke"], stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, env=env, cwd=tmp)
        try:
            line = p.stdout.readline()
            assert line.startswith(b"PERUSE "), line
            selected = json.loads(line[7:])["port"]
            assert selected != port
            with httpx.Client(base_url=f"http://127.0.0.1:{selected}", trust_env=False, timeout=10) as c:
                def ready():
                    if p.poll() is not None:
                        raise RuntimeError("Server exited")
                    try:
                        r = c.get("/api/ready")
                        return r.status_code == 200 and r.json()["instance_id"] == "smoke"
                    except httpx.TransportError:
                        return False
                wait(ready)
                print("Ready in", round(time.monotonic() - started, 2), "s", flush=True)
                assert c.get("/").status_code == 200
                assert c.get("/api/papers").json()["items"] == []
                server = psutil.Process(p.pid)
                worker = next(w for w in server.children() if "peruse.worker" in w.cmdline())
                worker.kill()
                wait(lambda: any(w.pid != worker.pid for w in server.children()) and ready())
                print("Worker recovered", flush=True)
                for scan in [False, True]:
                    start = time.monotonic()
                    r = c.post("/api/papers", files={"file": ("临时测试.pdf", document(scan), "application/pdf")})
                    assert r.status_code == 202, r.text
                    url = r.headers["location"]
                    wait(lambda: c.get(url).json()["status"] in ("succeeded", "failed"), 330)
                    result = c.get(url).json()
                    assert result["status"] == "succeeded", result
                    doc = c.get("/api/papers/" + r.json()["paper_id"] + "/doc").json()
                    assert "offline" in str(doc["blocks"]).lower(), str(doc)[:500]
                    print("Scan" if scan else "Text", round(time.monotonic() - start, 2), "s", flush=True)
                children = server.children(recursive=True)
        finally:
            p.stdin.close()
            try:
                p.wait(timeout=20)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
                raise
        assert p.returncode == 0, p.returncode
        wait(lambda: not any(child.is_running() for child in children), 5)
        print("Clean exit")


def desktop(root):
    """Use the packaged GUI and its own supervisor, with disposable user state."""
    if sys.platform == "darwin":
        app = root.parent / "MacOS/Peruse"
    else:
        app = root.parent / ("Peruse.exe" if os.name == "nt" else "peruse")
    assert app.is_file(), app
    with tempfile.TemporaryDirectory(prefix="peruse-gui-") as tmp:
        profile = Path(tmp) / "profile"
        env = {k: v for k, v in os.environ.items() if not k.startswith(("PERUSE_", "PYTHON", "HF_"))}
        env.update(PERUSE_DATA_DIR=str(Path(tmp) / "library"), PERUSE_CONFIG_DIR=tmp,
                   HOME=tmp, XDG_CONFIG_HOME=tmp, XDG_CACHE_HOME=tmp, HF_HOME=tmp)
        log = profile / "runtime.log"
        proc = subprocess.Popen([str(app), f"--user-data-dir={profile}"], cwd=tmp, env=env)
        try:
            def loaded():
                if proc.poll() is not None:
                    raise RuntimeError(f"Desktop exited: {proc.returncode}")
                return log.exists() and "window-loaded" in log.read_text(encoding="utf8")
            wait(loaded, 100)
            port = json.loads((profile / "port.json").read_text())["port"]
            address = f"http://127.0.0.1:{port}"
            with httpx.Client(base_url=address, trust_env=False) as client:
                assert client.get("/api/ready").json()["ready"]
                assert client.get("/api/papers").json()["items"] == []
                print("Electron window loaded, empty library and worker ready", flush=True)
        except Exception:
            if log.exists():
                print(log.read_text(encoding="utf8")[-1500:])
            raise
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=25)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
                    raise
        def released():
            with socket.socket() as check:
                return check.connect_ex(("127.0.0.1", port)) != 0
        wait(released, 25)
        print("Desktop backend port released", flush=True)


if __name__ == "__main__":
    root = Path(sys.argv[1]).resolve()
    if "--desktop-only" in sys.argv:
        desktop(root)
    else:
        smoke(root)
        if (root / "app.asar").is_file():
            if sys.platform == "linux" and not os.environ.get("DISPLAY"):
                subprocess.run(["xvfb-run", "-a", sys.executable, "-IBu", sys.argv[0],
                                str(root), "--desktop-only"], check=True)
            else:
                desktop(root)
