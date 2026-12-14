import os
import socket
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

import httpx

from test_imports import pdf_bytes


def wait_for(probe):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        result = probe()
        if result:
            return result
        time.sleep(0.05)
    raise AssertionError("Timed out waiting for isolated backend")


def test_finish_write_failure_restarts_worker_without_stopping_api(tmp_path):
    backend = Path(__file__).resolve().parents[1]
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        assert port not in {8000, 18767}
    data = tmp_path / "isolated data"
    log = tmp_path / "backend.log"
    env = {
        **os.environ,
        "PERUSE_PYTHON": sys.executable,
        "PERUSE_DATA_DIR": str(data),
        "PERUSE_PORT": str(port),
    }
    with log.open("w") as output, httpx.Client(base_url=f"http://127.0.0.1:{port}", trust_env=False) as client:
        launcher = subprocess.Popen(["bash", str(backend / "start.sh")], env=env,
                                    stdout=output, stderr=subprocess.STDOUT)
        try:
            def ready():
                try:
                    return client.get("/api/papers").status_code == 200
                except httpx.ConnectError:
                    return False

            wait_for(ready)
            with sqlite3.connect(data / "peruse.sqlite3") as db:
                db.execute("""
                    CREATE TRIGGER fail_finish BEFORE UPDATE OF status ON tasks
                    WHEN NEW.status = 'failed'
                    BEGIN SELECT RAISE(ABORT, 'injected finish failure'); END
                """)
                imported = client.post("/api/papers", files={"file": ("encrypted.pdf", pdf_bytes("secret"))})
                assert imported.status_code == 202
                task = f"/api/tasks/{imported.json()['task_id']}"
                wait_for(lambda: "Import worker exited" in log.read_text())
                assert launcher.poll() is None
                assert client.get(task).json()["status"] == "running"
                db.execute("DROP TRIGGER fail_finish")

            def recovered():
                response = client.get(task)
                assert response.status_code == 200
                return response.json() if response.json()["status"] == "failed" else None

            assert wait_for(recovered)["error"]["code"] == "PDF_ENCRYPTED"
            assert client.get(f"{task}/events").text.count("event: error") == 1
            assert log.read_text().count("Started server process") == 1
        finally:
            launcher.terminate()
            launcher.wait(timeout=10)


def test_docling_timeout_reaps_process_and_following_task_succeeds(tmp_path, monkeypatch):
    import pytest
    from fastapi.testclient import TestClient

    from peruse.api import create_app
    from peruse.arxiv import Arxiv
    from peruse.config import Settings
    from peruse.migrate import migrate
    from peruse.parse_process import WatchedDoclingParser
    from peruse.worker import Worker

    # sitecustomize is imported by the child interpreter before the real
    # parser entry point, so the test exercises process termination itself.
    fake = tmp_path / "child"
    fake.mkdir()
    marker = fake / "parser.pid"
    (fake / "sitecustomize.py").write_text(
        f"""
import os
import time
from pathlib import Path
from peruse.parsing import DoclingParser
from peruse.schema import NormalizedPaperDoc, ViewerAsset

def parse(self, paper_id, source, original, viewer, metadata):
    if metadata.title == "hang":
        Path({str(marker)!r}).write_text(str(os.getpid()))
        time.sleep(60)
    return NormalizedPaperDoc(
        paper_id=paper_id, source_type=source, metadata=metadata,
        viewer_asset=ViewerAsset(url=f"/api/papers/{{paper_id}}/viewer.pdf"), blocks=[],
    )

DoclingParser.parse = parse
""", encoding="utf-8",
    )
    backend = Path(__file__).resolve().parents[1]
    monkeypatch.setenv("PYTHONPATH", os.pathsep.join((str(fake), str(backend))))
    settings = Settings(data_dir=tmp_path / "data", parse_timeout=4)
    migrate(settings)
    worker = Worker(settings, WatchedDoclingParser(settings.parse_timeout), Arxiv(settings.data_dir))
    with TestClient(create_app(settings), base_url="http://127.0.0.1:8000") as client:
        hanging = client.post("/api/papers", files={"file": ("hang.pdf", pdf_bytes())}).json()
        following = client.post("/api/papers", files={"file": ("ok.pdf", pdf_bytes() + b"\n")}).json()
        assert worker.run_one()
        task = client.get(f"/api/tasks/{hanging['task_id']}").json()
        assert task["status"] == "failed"
        assert task["error"] == {
            "code": "PARSE_FAILED", "message": "Docling 文档解析超时", "retryable": True,
        }
        with pytest.raises(ProcessLookupError):
            os.kill(int(marker.read_text()), 0)
        assert not (worker.store.paper_dir(hanging["paper_id"]) / "doc.json").exists()
        assert worker.run_one()
        assert client.get(f"/api/tasks/{following['task_id']}").json()["status"] == "succeeded"
