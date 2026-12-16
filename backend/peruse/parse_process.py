import json
import logging
import threading
from .platform_support import child_command, wait_for_owner
import math
import os
import subprocess
import sys
from pathlib import Path
from uuid import uuid4

from .parse_recovery import (
    TOKEN_ENV, ParseAttempt, ParseGroup, RecoveryError, boot_id, process_info, recover_parse,
)
from .parsing import DoclingParser
from .schema import ApiError, Metadata, NormalizedPaperDoc, Problem

LOGGER = logging.getLogger(__name__)


class WatchedDoclingParser:
    def __init__(self, timeout):
        self.timeout = timeout
        self.process = None

    def parse(self, paper_id, source, original, viewer, metadata):
        return self.parse_stage(paper_id, source, original, viewer, metadata, formula_enrichment=False)

    def parse_stage(self, paper_id, source, original, viewer, metadata, *, formula_enrichment):
        root = viewer.parents[2]
        recover_parse(root)
        attempt = ParseAttempt(paper_id=paper_id, token=uuid4().hex, boot_id=boot_id())
        work = attempt.work_dir(root)
        attempt.save(root)
        group_recorded = False
        try:
            work.mkdir(mode=0o700)
            attempt.remember_work(work)
            attempt.save(root)
            request = work / "request.json"
            result = work / "result.json"
            request.write_text(json.dumps({
                "paper_id": paper_id,
                "source": source,
                "original": str(original),
                "viewer": str(viewer),
                "metadata": metadata.model_dump(mode="json"),
                "formula_enrichment": formula_enrichment,
            }), encoding="utf-8")
            self.process = subprocess.Popen(
                child_command("peruse.parse_process", str(request), str(result)),
                stdin=subprocess.PIPE,
                env={**os.environ, TOKEN_ENV: attempt.token},
                start_new_session=os.name != "nt",
            )
            child = process_info(self.process.pid)
            if child is None or child.state == "Z":
                raise Problem(422, "PARSE_FAILED", "Docling 解析进程异常退出", True)
            attempt.group = ParseGroup(pid=child.pid, pgid=child.group, started=child.started)
            attempt.save(root)
            group_recorded = True
            # EOF before this release is an aborted launch. A SIGKILL can
            # leave a live parser only after its identity is recoverable.
            self.process.stdin.write(b"1")
            self.process.stdin.flush()
            try:
                timeout = float(os.environ.get("PERUSE_FORMULA_TIMEOUT_SECONDS", "300")) if formula_enrichment else self.timeout
                if not math.isfinite(timeout) or timeout <= 0:
                    raise ValueError("PERUSE_FORMULA_TIMEOUT_SECONDS must be a positive finite number")
                status = self.process.wait(timeout=timeout)
            except subprocess.TimeoutExpired as exc:
                LOGGER.warning("Docling timed out after %s seconds", timeout)
                raise Problem(422, "PARSE_FAILED", "Docling 文档解析超时", True) from exc
            if status != 0:
                raise Problem(422, "PARSE_FAILED", "Docling 解析进程异常退出", True)
            payload = json.loads(result.read_bytes())
            if "error" in payload:
                error = ApiError.model_validate(payload["error"])
                raise Problem(payload["status"], error.code, error.message, error.retryable)
            return NormalizedPaperDoc.model_validate(payload["doc"])
        finally:
            process = self.process
            original_error = sys.exception()
            try:
                if process is not None:
                    process.stdin.close()
                if process is not None and not group_recorded:
                    process.kill()
                    process.stdin.close()
                    process.wait()
                recover_parse(root)
                if process is not None:
                    process.wait(timeout=2)
            except (RecoveryError, subprocess.TimeoutExpired) as exc:
                if original_error is None:
                    raise RecoveryError("Could not verify Docling cleanup") from exc
                LOGGER.error("Docling cleanup failed after %s; check parse-in-flight.json",
                             type(original_error).__name__)
            finally:
                self.process = None


def main(request, result):
    payload = json.loads(Path(request).read_bytes())
    try:
        doc = DoclingParser(formula_enrichment=payload.get("formula_enrichment", False)).parse(
            payload["paper_id"], payload["source"], Path(payload["original"]),
            Path(payload["viewer"]), Metadata.model_validate(payload["metadata"]),
        )
    except Problem as exc:
        response = {"status": exc.status, "error": exc.error.model_dump(mode="json")}
    else:
        response = {"doc": doc.model_dump(mode="json")}
    Path(result).write_text(json.dumps(response), encoding="utf-8")


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s %(message)s")
    if os.getenv("PERUSE_PARSE_TRACE") == "1":
        import faulthandler
        faulthandler.dump_traceback_later(75)
    if os.read(0, 1) == b"1":
        if os.getenv("PERUSE_SUPERVISED") == "1" or not sys.platform.startswith("linux"):
            def watch_owner():
                try:
                    wait_for_owner()
                finally:
                    os._exit(6)
            threading.Thread(target=watch_owner, daemon=True).start()
        main(*sys.argv[1:])
