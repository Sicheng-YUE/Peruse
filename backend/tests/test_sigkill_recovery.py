import json
import os
import signal
import socket
import subprocess
import sys
from contextlib import suppress
from pathlib import Path

import httpx
import pytest

from test_imports import pdf_bytes
from test_worker_process import wait_for
from xunwen.parse_recovery import (
    RECORD_NAME, TOKEN_ENV, ParseAttempt, ParseGroup, RecoveryError, boot_id, process_info, recover_parse,
)


def process_exited(pid):
    process = process_info(pid)
    return process is None or process.state in {"Z", "X"}


@pytest.mark.parametrize("kill_before_release", [False, True], ids=["in-flight", "launch-gate"])
def test_sigkill_worker_recovers_only_after_old_parse_exits(tmp_path, kill_before_release):
    backend = Path(__file__).resolve().parents[1]
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
        assert port not in {8000, 18767}
    data = tmp_path / "isolated data"
    trace = tmp_path / "trace"
    instrumentation = tmp_path / "sitecustomize.py"
    instrumentation.write_text(r"""
import json
import os
import signal
import subprocess
import sys
from pathlib import Path

from xunwen import db
from xunwen.parsing import DoclingParser
from xunwen.parse_recovery import RECORD_NAME, ParseAttempt, process_info
from xunwen.schema import NormalizedPaperDoc, ViewerAsset

root = Path(os.environ["XUNWEN_DATA_DIR"])
trace = Path(os.environ["RECOVERY_TEST_TRACE"])


def emit(name, **fields):
    with trace.open("a") as out:
        out.write(json.dumps({"name": name, **fields}) + "\n")


original_publish = db.publish


def publish(temporary, target):
    original_publish(temporary, target)
    if target.name == "doc.json":
        emit("publish")


db.publish = publish
save_attempt = ParseAttempt.save


def save(self, data_root):
    marker = trace.with_suffix(".gate")
    if self.group and os.environ["RECOVERY_TEST_GATE"] == "yes" and not marker.exists():
        marker.touch()
        emit("gate", worker=os.getpid(), parser=self.group.pid, work=str(self.work_dir(root)))
        os.kill(os.getpid(), signal.SIGSTOP)
    save_attempt(self, data_root)


ParseAttempt.save = save


def exited(pid):
    info = process_info(pid)
    return info is None or info.state in {"Z", "X"}


def parse(self, paper_id, source, original, viewer, metadata):
    record = ParseAttempt.model_validate_json((root / RECORD_NAME).read_bytes())
    staged = record.work_dir(root)
    first = trace.with_suffix(".first")
    if os.environ["RECOVERY_TEST_GATE"] == "no" and not first.exists():
        (staged / "partial-result").write_bytes(b"x" * 158_000)
        descendant = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        previous = {
            "worker": os.getppid(), "parser": os.getpid(), "descendant": descendant.pid, "work": str(staged),
        }
        first.write_text(json.dumps(previous))
        emit("first", **previous)
        os.kill(os.getpid(), signal.SIGSTOP)
        raise AssertionError("first parser was resumed")
    else:
        entries = [json.loads(line) for line in trace.read_text().splitlines()]
        previous = next(entry for entry in entries if entry["name"] in {"first", "gate"})
        emit("recovery",
             old_parser_exited=exited(previous["parser"]),
             old_descendant_exited="descendant" not in previous or exited(previous["descendant"]),
             old_work_removed=not Path(previous["work"]).exists())
        return NormalizedPaperDoc(
            paper_id=paper_id, source_type=source, blocks=[], metadata=metadata,
            viewer_asset=ViewerAsset(url=f"/api/papers/{paper_id}/viewer.pdf"),
        )


DoclingParser.parse = parse
""", encoding="utf-8")
    env = {
        **os.environ,
        "PYTHONPATH": os.pathsep.join((str(instrumentation.parent), str(backend))),
        "XUNWEN_PYTHON": sys.executable,
        "XUNWEN_DATA_DIR": str(data),
        "XUNWEN_PORT": str(port),
        "RECOVERY_TEST_TRACE": str(trace),
        "RECOVERY_TEST_GATE": "yes" if kill_before_release else "no",
    }

    def entries():
        return [json.loads(line) for line in trace.read_text().splitlines()] if trace.exists() else []

    with (tmp_path / "backend.log").open("w") as log, httpx.Client(
        base_url=f"http://127.0.0.1:{port}", trust_env=False,
    ) as client:
        launcher = subprocess.Popen(["bash", str(backend / "start.sh")], env=env,
                                    stdout=log, stderr=subprocess.STDOUT)
        killed_worker = False
        first = None
        try:
            def ready():
                try:
                    return client.get("/api/papers").status_code == 200
                except httpx.ConnectError:
                    return False

            wait_for(ready)
            response = client.post("/api/papers", files={"file": ("recovery.pdf", pdf_bytes())})
            assert response.status_code == 202
            ids = response.json()
            task_url = f"/api/tasks/{ids['task_id']}"
            paper_url = f"/api/papers/{ids['paper_id']}"
            paper = data / "papers" / ids["paper_id"]
            original = (paper / "original.pdf").read_bytes()
            unrelated = paper / "tmp-unrelated"
            unrelated.mkdir()
            (unrelated / "keep").write_text("user file")
            first = wait_for(lambda: next(
                (entry for entry in entries() if entry["name"] in {"first", "gate"}), None,
            ))
            wait_for(lambda: (proc := process_info(first["worker" if kill_before_release else "parser"]))
                     and proc.state == "T")
            work = Path(first["work"])
            assert work.is_dir()
            record = ParseAttempt.model_validate_json((data / RECORD_NAME).read_bytes())
            assert record.work_dir(data) == work
            if kill_before_release:
                assert record.group is None
            else:
                assert record.group.pid == record.group.pgid == first["parser"]
                assert not process_exited(first["descendant"])
                assert (work / "partial-result").stat().st_size == 158_000
            assert client.get(task_url).json()["status"] == "running"
            assert not (paper / "doc.json").exists()

            os.kill(first["worker"], signal.SIGKILL)
            killed_worker = True

            def terminal():
                task = client.get(task_url).json()
                return task if task["status"] in {"succeeded", "failed"} else None

            assert wait_for(terminal)["status"] == "succeeded"
            records = entries()
            assert [record["name"] for record in records] == [
                "gate" if kill_before_release else "first", "recovery", "publish",
            ]
            assert [record for record in records if record["name"] == "recovery"] == [{
                "name": "recovery",
                "old_parser_exited": True,
                "old_descendant_exited": True,
                "old_work_removed": True,
            }]
            assert process_exited(first["parser"])
            assert kill_before_release or process_exited(first["descendant"])
            assert not list(paper.glob("tmp-parse-*"))
            assert not (data / RECORD_NAME).exists()
            assert (unrelated / "keep").read_text() == "user file"
            assert (paper / "original.pdf").read_bytes() == original
            assert client.get(f"{paper_url}/doc").json()["paper_id"] == ids["paper_id"]
            events = client.get(f"{task_url}/events").text
            assert events.count("event: done") == 1
            assert "event: error" not in events
        finally:
            if first and not killed_worker:
                stopped = first["worker" if kill_before_release else "parser"]
                if not process_exited(stopped):
                    os.kill(stopped, signal.SIGCONT)
            launcher.terminate()
            launcher.wait(timeout=12)
            with suppress(RecoveryError):
                recover_parse(data)


def test_recovery_does_not_signal_reused_process_group(tmp_path):
    paper_id = "f" * 32
    attempt = ParseAttempt(paper_id=paper_id, token="a" * 32, boot_id=boot_id())
    work = attempt.work_dir(tmp_path)
    work.mkdir(parents=True)
    attempt.remember_work(work)
    with subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(60)"],
        env={**os.environ, TOKEN_ENV: attempt.token}, start_new_session=True,
    ) as unrelated:
        try:
            child = process_info(unrelated.pid)
            attempt.group = ParseGroup(pid=child.pid, pgid=child.group, started=child.started - 1)
            attempt.save(tmp_path)

            recover_parse(tmp_path)

            assert unrelated.poll() is None
            assert not work.exists()
            assert not (tmp_path / RECORD_NAME).exists()
        finally:
            unrelated.terminate()


def test_recovery_preserves_replacement_directory(tmp_path):
    attempt = ParseAttempt(paper_id="f" * 32, token="a" * 32, boot_id=boot_id())
    work = attempt.work_dir(tmp_path)
    work.mkdir(parents=True)
    attempt.remember_work(work)
    attempt.save(tmp_path)
    work.rename(work.with_suffix(".original"))
    work.mkdir()
    keep = work / "user-file"
    keep.write_text("preserve this")

    with pytest.raises(RecoveryError, match="has been replaced"):
        recover_parse(tmp_path)

    assert keep.read_text() == "preserve this"
    assert (tmp_path / RECORD_NAME).exists()
