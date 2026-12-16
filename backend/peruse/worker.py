# Capture the fallback cutoff before importing the worker's heavy dependencies.
from datetime import UTC, datetime
_STARTUP_CUTOFF = datetime.now(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")

from .platform_support import fcntl, wait_for_owner
import logging
import os
import shutil
import signal
import sys
import _thread
import tempfile
import threading
import time
from pathlib import Path

from .arxiv import Arxiv
from .ask_service import AskService
from .cards.service import CardsService
from .config import Settings
from .db import Store, publish
from .guides import GuideService
from .parse_process import WatchedDoclingParser
from .parse_recovery import RecoveryError, recover_parse, warn_unrecorded_work
from .parsing import Parser, check_pdf, convert_word
from .providers import ProviderAdapter
from .schema import ApiError, Metadata, NormalizedPaperDoc, Problem

LOGGER = logging.getLogger(__name__)


class Worker:
    def __init__(self, settings: Settings, parser: Parser, arxiv: Arxiv,
                 provider_adapter: ProviderAdapter | None = None):
        self.settings = settings
        self.store = Store(settings.data_dir)
        self.parser = parser
        self.arxiv = arxiv
        adapter = provider_adapter if provider_adapter is not None else ProviderAdapter(data_dir=settings.data_dir)
        self.guides = GuideService(self.store, adapter)
        self.cards = CardsService(self.store, adapter, self.guides)
        self.asks = AskService(self.store, adapter, self.guides, self.cards.planner)
        self.guide_active = False
        self.ask_active = False
        self.cards_active = False
        self.recovery_blocked = False

    def recover(self):
        for attempt in range(1, 4):
            try:
                recover_parse(self.settings.data_dir)
            except RecoveryError as exc:
                LOGGER.error("Docling recovery attempt %d/3 failed: %s", attempt, exc)
                if attempt < 3:
                    time.sleep(0.25)
            else:
                return True
        LOGGER.error("Docling imports blocked; check parse-in-flight.json and follow backend README")
        self.recovery_blocked = True
        return False

    def run_ai_one(self):
        """Run one IO-bound AI task (ask prioritized over cards and legacy guides)."""
        self.ask_active = True
        try:
            if self.asks.run_one():
                return True
        finally:
            self.ask_active = False
        self.cards_active = True
        try:
            if self.cards.run_one():
                return True
        finally:
            self.cards_active = False
        self.guide_active = True
        try:
            if self.guides.run_one():
                return True
        finally:
            self.guide_active = False
        return False

    def run_import_one(self):
        """Run one CPU-bound import/reparse job without blocking AI tasks."""
        job = self.store.claim()
        if job is None:
            return self.store.schedule_reparse()
        return self._execute_import_job(job)

    def run_one(self):
        job = self.store.claim()
        if job is None:
            if self.run_ai_one():
                return True
            return self.store.schedule_reparse()
        return self._execute_import_job(job)

    def _execute_import_job(self, job):
        task_id, paper = job
        try:
            if self.recovery_blocked:
                raise self.recovery_problem()
            doc = self._import(task_id, paper)
        except Problem as exc:
            LOGGER.warning("Task %s failed (%s)", task_id, exc.error.code)
            self.store.finish(task_id, error=exc.error)
        except RecoveryError:
            self.recover()
            self.store.finish(task_id, error=self.recovery_problem().error)
        except Exception as exc:
            LOGGER.error("Task %s interrupted by %s", task_id, type(exc).__name__)
            self.store.finish(
                task_id, error=ApiError(code="PARSE_FAILED", message="文档处理失败", retryable=True),
            )
        else:
            self.store.finish(task_id, metadata=doc.metadata)
            try:
                self.guides.schedule_classification(doc)
            except Problem as exc:
                if exc.error.code != "PROVIDER_NOT_CONFIGURED":
                    LOGGER.warning("Classification deferred (%s)", exc.error.code)
            except Exception as exc:
                LOGGER.warning("Classification deferred (%s)", type(exc).__name__)
            try:
                if doc.schema_version == 2:
                    self.cards.auto_prewarm(paper.id)
            except Exception as exc:
                LOGGER.debug("Card auto-prewarm skipped (%s)", type(exc).__name__)
            LOGGER.info("Task %s completed", task_id)
        return True

    @staticmethod
    def recovery_problem():
        return Problem(503, "PARSE_RECOVERY_FAILED",
                       "解析恢复失败，请按后端 README 检查暂存记录后重启并重试", True)

    def _import(self, task_id, paper):
        directory = self.store.paper_dir(paper.id)
        directory.mkdir(parents=True, exist_ok=True)
        output = directory / "doc.json"

        # A worker can stop after publishing the JSON and before committing the terminal event.
        pending = directory / ".formula-pending"
        existing = None
        if output.is_file():
            existing = NormalizedPaperDoc.model_validate_json(output.read_bytes())
            if existing.schema_version == 1 and not paper.reparse_needed and self.store.task_previous(task_id) is None:
                return existing
            if existing.schema_version == 2 and not pending.exists():
                from .guide_store import digest
                version = digest(existing.model_dump(mode="json"))
                revision = self.store.structure_revision(paper.id)
                if (directory / "structures" / version / str(revision) / "structure.json").is_file():
                    return existing

        metadata = Metadata.model_validate(paper.details)
        original = directory / f"original.{paper.source}"
        viewer = directory / "viewer.pdf"
        if paper.source == "arxiv":
            fetch_metadata = metadata.arxiv_id is None
            if fetch_metadata:
                self.store.progress(task_id, "fetch_metadata", "正在获取 arXiv 元数据")
                metadata = self.arxiv.metadata(paper.arxiv_input)
            try:
                if fetch_metadata:
                    self.store.set_metadata(paper.id, metadata)
                if not viewer.is_file():
                    self._download_arxiv(task_id, metadata.arxiv_id, viewer)
            except Exception:
                try:
                    self.arxiv.remember_failed_metadata(paper.arxiv_input, metadata)
                except OSError as exc:
                    LOGGER.warning("Could not save pending arXiv metadata (%s)", type(exc).__name__)
                raise
            original = viewer
        elif paper.source == "docx":
            if not viewer.is_file():
                self.store.progress(task_id, "convert_preview", "正在生成 Word 预览")
                convert_word(self.settings.soffice, original, viewer)
        else:
            viewer = original

        check_pdf(viewer)
        self.store.progress(task_id, "publish_viewer", "原件已可阅读")
        (directory / ".viewer-ready").touch()
        from .structure import annotate_blocks, build_structure
        from .guide_store import digest
        staged = hasattr(self.parser, "parse_stage")
        # Docling's CPU VLM formula enrichment takes ~35s/formula and hits the 300s timeout
        # on real papers. Keep it off by default for WatchedDoclingParser unless explicitly
        # opted in via PERUSE_FORMULA_ENRICHMENT=true; equations still render crisp PDF crops.
        default_formula = "false" if isinstance(self.parser, WatchedDoclingParser) else "true"
        enabled = os.environ.get("PERUSE_FORMULA_ENRICHMENT", default_formula).strip().lower() == "true"
        def save(doc):
            with tempfile.TemporaryDirectory(dir=directory) as work:
                temp = Path(work) / "doc.json"
                temp.write_text(doc.model_dump_json(), encoding="utf-8")
                publish(temp, output)

        if existing is not None and existing.schema_version == 2:
            doc = existing
            version = digest(doc.model_dump(mode="json"))
            revision = self.store.structure_revision(paper.id)
            if not (directory / "structures" / version / str(revision) / "structure.json").is_file():
                self.store.publish_structure(paper.id, task_id, build_structure(doc, viewer))
        else:
            self.store.progress(task_id, "parse", "正在解析文档")
            if staged:
                doc = self.parser.parse_stage(paper.id, paper.source, original, viewer, metadata, formula_enrichment=False)
            else:
                doc = self.parser.parse(paper.id, paper.source, original, viewer, metadata)
            if doc.schema_version == 2:
                annotate_blocks(doc.blocks)
            if staged and enabled and any(b.type == "equation" for b in doc.blocks):
                pending.touch()
            structure = build_structure(doc, viewer) if doc.schema_version == 2 else None
            # doc.json must be on disk before structure_updated is emitted; if the
            # process dies in between, the existing-v2 branch republishes it.
            save(doc)
            if structure is not None:
                self.store.publish_structure(paper.id, task_id, structure)
        if not enabled:
            pending.unlink(missing_ok=True)
        if staged and enabled and pending.exists():
            self.store.progress(task_id, "formula_enrichment", "结构已就绪，正在本地增强公式")
            try:
                enhanced = self.parser.parse_stage(paper.id, paper.source, original, viewer, metadata, formula_enrichment=True)
                structure_doc = doc.model_copy(deep=True)
                candidates = {b.block_id: b for b in enhanced.blocks if b.type == "equation" and "formula-not-decoded" not in b.markdown_latex and b.markdown_latex.startswith("$$")}
                updated = 0
                for block in structure_doc.blocks:
                    other = candidates.get(block.block_id)
                    if block.type == "equation" and other and block.page == other.page and block.bbox == other.bbox:
                        block.markdown_latex = other.markdown_latex
                        updated += 1
                if updated:
                    doc_version = digest(doc.model_dump(mode="json"))
                    structure = build_structure(structure_doc, viewer, doc_version=doc_version)
                    self.store.publish_structure(paper.id, task_id, structure)
                else:
                    self.store.progress(task_id, "formula_enrichment", "公式增强无结果，保留原文与裁图")
            except Exception as exc:
                LOGGER.warning("Formula enrichment unavailable (%s)", type(exc).__name__)
                self.store.progress(task_id, "formula_enrichment", "公式增强不可用，保留原文与裁图")
            finally:
                try:
                    pending.unlink(missing_ok=True)
                except OSError as exc:
                    LOGGER.warning("Could not clear formula pending marker (%s)", type(exc).__name__)
        self.store.progress(task_id, "save", "正在保存解析结果")
        return doc


    def _download_arxiv(self, task_id, identifier, viewer):
        self.store.progress(task_id, "download_pdf", "正在下载官方 PDF")
        cached = self.arxiv.pdf(identifier)
        with tempfile.TemporaryDirectory(dir=viewer.parent) as work:
            temp = Path(work) / "viewer.pdf"
            try:
                os.link(cached, temp)
            except OSError:
                shutil.copyfile(cached, temp)
            publish(temp, viewer)


_DEFAULT_RUN_ONE = Worker.run_one


def main():
    startup_cutoff = os.environ.get("PERUSE_WORKER_STARTUP_CUTOFF", _STARTUP_CUTOFF)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s %(message)s")
    settings = Settings.from_env()
    parser = WatchedDoclingParser(settings.parse_timeout)
    worker = Worker(settings, parser, Arxiv(settings.data_dir, trust_env=settings.arxiv_trust_env))
    stopping = False

    def stop(_signum, _frame):
        nonlocal stopping
        stopping = True
        if parser.process is not None:
            # Unwind the active parser and leave the task available for restart.
            raise SystemExit(0)
        if worker.guide_active or worker.ask_active or worker.cards_active:
            raise SystemExit(0)

    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    with (settings.data_dir / "worker.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit("Another worker is already using the Peruse data directory")
        worker.recover()
        warn_unrecorded_work(settings.data_dir)
        worker.guides.store.interrupt_running()
        worker.asks.store.interrupt_running()
        worker.cards.store.interrupt_running(cutoff=startup_cutoff)
        LOGGER.info("Import + AI dual-lane worker ready")
        if os.getenv("PERUSE_SUPERVISED") == "1":
            def parent():
                try:
                    wait_for_owner()
                except OSError:
                    pass
                _thread.interrupt_main()
                time.sleep(6)
                os._exit(5)

            def heartbeat():
                while not stopping:
                    print("PERUSE_WORKER", "blocked" if worker.recovery_blocked else "ready", flush=True)
                    time.sleep(3)

            threading.Thread(target=parent, daemon=True).start()
            threading.Thread(target=heartbeat, daemon=True).start()
        if type(worker).run_one is _DEFAULT_RUN_ONE:
            stop_event = threading.Event()

            def ai_loop():
                while not stopping and not stop_event.is_set():
                    try:
                        if not worker.run_ai_one():
                            stop_event.wait(0.25)
                    except Exception as exc:
                        LOGGER.error("AI lane error (%s)", type(exc).__name__)
                        stop_event.wait(0.5)

            ai_thread = threading.Thread(target=ai_loop, name="peruse-ai-lane", daemon=True)
            ai_thread.start()
            try:
                while not stopping:
                    if not worker.run_import_one():
                        time.sleep(0.4)
            finally:
                stop_event.set()
                ai_thread.join(timeout=3)
        else:
            while not stopping:
                if not worker.run_one():
                    time.sleep(0.4)


if __name__ == "__main__":
    main()
