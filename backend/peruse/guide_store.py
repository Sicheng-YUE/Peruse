import hashlib
import json
from contextlib import contextmanager
from uuid import uuid4

from sqlalchemy import ForeignKey, Index, JSON, String, select
from sqlalchemy.orm import Mapped, Session, mapped_column

from .db import Base, Store, TERMINAL, TaskRow, now
from .guide_schema import Template
from .schema import ApiError, ImportAccepted, NormalizedPaperDoc, Problem

CANCELLED = ApiError(code="GUIDE_CANCELLED", message="导览生成已取消")
INTERRUPTED = ApiError(code="GUIDE_INTERRUPTED", message="生成进程中断，可手动重试", retryable=True)


class SettingRow(Base):
    __tablename__ = "f2_settings"

    id: Mapped[int] = mapped_column(primary_key=True)
    value: Mapped[dict] = mapped_column(JSON)


class TemplateRow(Base):
    __tablename__ = "f2_templates"

    paper_id: Mapped[str] = mapped_column(ForeignKey("papers.id"), primary_key=True)
    override: Mapped[Template | None] = mapped_column(String, nullable=True)
    epoch: Mapped[int]
    classified_version: Mapped[str | None]
    auto: Mapped[Template | None] = mapped_column(String, nullable=True)
    confidence: Mapped[float | None]


class GuideJob(Base):
    __tablename__ = "f2_jobs"

    task_id: Mapped[str] = mapped_column(ForeignKey("tasks.id"), primary_key=True)
    fingerprint: Mapped[str] = mapped_column(index=True)
    request: Mapped[dict] = mapped_column(JSON)
    internal: Mapped[bool]


class GuideRow(Base):
    __tablename__ = "f2_guides"
    __table_args__ = (Index("ix_f2_guides_lookup", "paper_id", "selector", "created_at"),)

    key: Mapped[str] = mapped_column(primary_key=True)
    paper_id: Mapped[str] = mapped_column(ForeignKey("papers.id"))
    doc_version: Mapped[str]
    selector: Mapped[str]
    epoch: Mapped[int]
    dependency_key: Mapped[str | None]
    dependency_stamp: Mapped[str | None]
    result: Mapped[dict] = mapped_column(JSON)
    created_at: Mapped[str]


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False,
                                    separators=(",", ":")).encode()).hexdigest()


def guide_selector(pass_number, lang, choice, profile=None):
    return digest([pass_number, lang, choice.provider, choice.model, profile, choice.variant, choice.thinking])


def guide_key(doc, template, selector, epoch):
    return digest([doc.paper_id, doc.version, template, selector, epoch])


class DocSnapshot:
    def __init__(self, doc):
        self.doc = doc
        self.paper_id = doc.paper_id
        self.version = digest(doc.model_dump(mode="json"))


def template_state(row, version):
    auto = row.auto if row and row.classified_version == version else None
    override = row.override if row else None
    return dict(template=override or auto, override=override, auto=auto,
                confidence=row.confidence if auto else None)


class GuideStore:
    def __init__(self, store: Store):
        self.store = store

    def document(self, paper_id):
        paper = self.store.paper(paper_id)
        path = self.store.paper_dir(paper_id) / "doc.json"
        if not path.is_file():
            raise Problem(409, "DOC_NOT_READY", "解析结果尚未就绪", paper.status not in TERMINAL)
        raw = path.read_bytes()
        return DocSnapshot(NormalizedPaperDoc.model_validate_json(raw))

    def read(self):
        return Session(self.store.engine)

    def template(self, session, doc):
        row = session.get(TemplateRow, doc.paper_id)
        return template_state(row, doc.version), row.epoch if row else 0

    def set_override(self, doc, value):
        with self.store.write() as session:
            row = session.get(TemplateRow, doc.paper_id)
            if row is None:
                row = TemplateRow(paper_id=doc.paper_id, epoch=0)
                session.add(row)
            old = template_state(row, doc.version)["template"]
            row.override = value
            result = template_state(row, doc.version)
            if old != result["template"]:
                row.epoch += 1
            return result

    def save_classification(self, task_id, doc, classified):
        with self.active_write(task_id) as (session, _task):
            row = session.get(TemplateRow, doc.paper_id)
            if not row:
                row = TemplateRow(paper_id=doc.paper_id, epoch=0)
                session.add(row)
            current = self.document(doc.paper_id)
            if current.version == doc.version:
                row.classified_version = doc.version
                row.auto = classified.template
                row.confidence = classified.confidence

    @staticmethod
    def entry(session, doc, template, epoch, pass_number, lang, choice, profile=None):
        if template is None:
            return None
        selector = guide_selector(pass_number, lang, choice, profile)
        row = session.get(GuideRow, guide_key(doc, template, selector, epoch))
        if row and row.dependency_key:
            source = session.get(GuideRow, row.dependency_key)
            if not source or row.dependency_stamp != source.created_at:
                return None
            if source.dependency_key:
                base = session.get(GuideRow, source.dependency_key)
                if not base or source.dependency_stamp != base.created_at:
                    return None
        return row

    def lookup(self, doc, pass_number, lang, choice, profile=None):
        with self.read() as session:
            state, epoch = self.template(session, doc)
            row = self.entry(session, doc, state["template"], epoch, pass_number, lang, choice, profile)
            if row:
                return dict(state="ready", result=row.result)
            fallback = session.scalar(select(GuideRow).where(
                GuideRow.paper_id == doc.paper_id, GuideRow.selector == guide_selector(pass_number, lang, choice, profile),
            ).order_by(GuideRow.created_at.desc(), GuideRow.key).limit(1))
            return dict(state="stale" if fallback else "missing", result=fallback.result if fallback else None)

    def save_result(self, task_id, doc, epoch, choice, result, dependency, profile=None):
        selector = guide_selector(result["pass"], result["lang"], choice, profile)
        key = guide_key(doc, result["template"], selector, epoch)
        with self.active_write(task_id) as (session, _task):
            session.merge(GuideRow(
                key=key, paper_id=doc.paper_id, doc_version=doc.version, epoch=epoch, selector=selector,
                dependency_key=dependency[0] if dependency else None,
                dependency_stamp=dependency[1] if dependency else None,
                result=result, created_at=result["created_at"],
            ))

    def enqueue(self, session, doc, request, *, internal=False, previous=None):
        fingerprint = digest([doc.paper_id, request, internal])
        existing = session.scalar(select(GuideJob).join(TaskRow).where(
            GuideJob.fingerprint == fingerprint, TaskRow.status.in_(("queued", "running")),
        ))
        if existing and previous is None:
            return existing.task_id
        stamp = now()
        task = TaskRow(id=uuid4().hex, paper_id=doc.paper_id, previous_id=previous, kind="guide",
                       status="queued", progress={"phase": "queued", "message": "等待生成"},
                       error=None, last_event_id=0, created_at=stamp, updated_at=stamp)
        session.add(task)
        session.flush()
        session.add(GuideJob(task_id=task.id, fingerprint=fingerprint, request=request, internal=internal))
        self.store._event(session, task, "progress", progress=task.progress)
        return task.id

    def claim(self):
        with self.store.write() as session:
            row = session.execute(select(TaskRow, GuideJob).join(GuideJob).where(
                TaskRow.status == "queued",
            ).order_by(GuideJob.internal, TaskRow.created_at, TaskRow.id).limit(1)).one_or_none()
            if row is None:
                return None
            task, job = row
            task.status = "running"
            self.store._event(session, task, "progress", progress=task.progress)
            return task.id, task.paper_id, job.request, job.internal

    def retry(self, session, task):
        job = session.get(GuideJob, task.id)
        if job.internal:
            raise Problem(409, "TASK_NOT_RETRYABLE", "当前任务无法重试")
        doc = self.document(task.paper_id)
        if doc.version != job.request["version"]:
            raise Problem(409, "TASK_NOT_RETRYABLE", "文档版本已更新，请重新提交导览")
        task_id = self.enqueue(session, doc, job.request, previous=task.id)
        return ImportAccepted(paper_id=doc.paper_id, task_id=task_id)

    def cancel(self, task_id):
        with self.store.write() as session:
            task = self.store._get_task(session, task_id)
            job = session.get(GuideJob, task_id)
            if job is None or job.internal or (
                task.status in TERMINAL and (task.error or {}).get("code") != CANCELLED.code
            ):
                raise Problem(409, "TASK_NOT_CANCELLABLE", "当前任务无法取消")
            if task.status not in TERMINAL:
                self._finish(session, task, CANCELLED)
            return ImportAccepted(paper_id=task.paper_id, task_id=task_id)

    def is_active(self, task_id):
        with self.read() as session:
            return self.store._get_task(session, task_id).status == "running"

    @contextmanager
    def active_write(self, task_id):
        with self.store.write() as session:
            task = self.store._get_task(session, task_id)
            if task.status != "running":
                raise Problem(409, CANCELLED.code, CANCELLED.message)
            yield session, task

    def event(self, task_id, name, **payload):
        with self.active_write(task_id) as (session, task):
            if name == "progress":
                task.progress = payload["progress"]
            self.store._event(session, task, name, **payload)

    def finish(self, task_id, error=None):
        with self.store.write() as session:
            task = self.store._get_task(session, task_id)
            if task.status not in TERMINAL:
                self._finish(session, task, error)

    def interrupt_running(self):
        with self.store.write() as session:
            for task in session.scalars(select(TaskRow).where(TaskRow.kind == "guide", TaskRow.status == "running")):
                self._finish(session, task, INTERRUPTED)

    def _finish(self, session, task, error):
        if error:
            task.status = "failed"
            task.error = error.model_dump()
            self.store._event(session, task, "error", error=task.error)
        else:
            task.status = "succeeded"
            self.store._event(session, task, "done")
