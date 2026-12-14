from contextlib import contextmanager
from dataclasses import asdict
from uuid import uuid4

from sqlalchemy import ForeignKey, Index, JSON, String, func, select
from sqlalchemy.orm import Mapped, Session, mapped_column

from .ask_schema import (
    AskAccepted, AskMessage, AskRequest, AskThread, AskThreadList, Lang, StoredSelection,
)
from .ask_selection import thread_title
from .db import Base, Store, TERMINAL, TaskRow, now
from .guide_personal import active_snapshot, require_summary
from .providers import Choice
from .schema import ApiError, ImportAccepted, Problem

INTERRUPTED = ApiError(code="ASK_INTERRUPTED", message="回答生成中断，可手动重试", retryable=True)


class ThreadRow(Base):
    __tablename__ = "f3_threads"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    paper_id: Mapped[str] = mapped_column(ForeignKey("papers.id"))
    title: Mapped[str]
    created_at: Mapped[str]
    updated_at: Mapped[str]


class MessageRow(Base):
    __tablename__ = "f3_messages"
    __table_args__ = (Index("ix_f3_messages_thread", "thread_id", "seq"),)

    id: Mapped[str] = mapped_column(String, primary_key=True)
    thread_id: Mapped[str] = mapped_column(ForeignKey("f3_threads.id"))
    seq: Mapped[int]
    role: Mapped[str]
    status: Mapped[str]
    action: Mapped[str]
    lang: Mapped[str]
    question: Mapped[str | None]
    selection: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    mapped_block_ids: Mapped[list | None] = mapped_column(JSON, nullable=True)
    mapping: Mapped[str | None]
    content: Mapped[str | None]
    anchors: Mapped[list | None] = mapped_column(JSON, nullable=True)
    cell_anchors: Mapped[list | None] = mapped_column(JSON, nullable=True)
    discarded_anchor_count: Mapped[int]
    error: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    task_id: Mapped[str | None]
    created_at: Mapped[str]
    updated_at: Mapped[str]


class AskJob(Base):
    __tablename__ = "f3_jobs"

    task_id: Mapped[str] = mapped_column(ForeignKey("tasks.id"), primary_key=True)
    thread_id: Mapped[str] = mapped_column(ForeignKey("f3_threads.id"))
    message_id: Mapped[str] = mapped_column(ForeignKey("f3_messages.id"))
    request: Mapped[dict] = mapped_column(JSON)


class AskStore:
    def __init__(self, store: Store):
        self.store = store

    def read(self):
        return Session(self.store.engine)

    def create(self, paper_id, body: AskRequest, choice: Choice, lang: Lang, redact=None):
        redact = redact or _identity
        selection_text = redact(body.selection.text)
        question = redact(body.question) if body.question is not None else None
        selection = body.selection.model_copy(update={"text": selection_text})
        with self.store.write() as session:
            profile_summary = None
            if body.action == "my_direction":
                try:
                    snapshot = require_summary(active_snapshot(session))
                except Problem as exc:
                    if exc.error.code == "PROFILE_NOT_ACTIVE":
                        raise Problem(409, "PROFILE_REQUIRED", "结合我的方向需要研究画像（F4）") from exc
                    raise
                profile_summary = {key: [redact(value) for value in values]
                                   for key, values in snapshot["summary"].items()}
            stamp = now()
            if body.thread_id is None:
                thread = ThreadRow(
                    id=uuid4().hex, paper_id=paper_id, title=thread_title(selection_text),
                    created_at=stamp, updated_at=stamp,
                )
                session.add(thread)
                session.flush()
                seq = 0
            else:
                thread = session.get(ThreadRow, body.thread_id)
                if thread is None or thread.paper_id != paper_id:
                    raise Problem(404, "NOT_FOUND", "问答线程不存在")
                seq = session.scalar(
                    select(func.max(MessageRow.seq)).where(MessageRow.thread_id == thread.id)
                ) or 0
                thread.updated_at = stamp

            task_id = uuid4().hex
            user = MessageRow(
                id=uuid4().hex, thread_id=thread.id, seq=seq + 1, role="user", status="complete",
                action=body.action, lang=lang, question=question,
                selection=selection.model_dump(mode="json"), mapped_block_ids=[],
                mapping="text", content=None, anchors=[], discarded_anchor_count=0,
                error=None, task_id=None, created_at=now(), updated_at=stamp,
            )
            assistant = MessageRow(
                id=uuid4().hex, thread_id=thread.id, seq=seq + 2, role="assistant", status="pending",
                action=body.action, lang=lang, question=None, selection=None,
                mapped_block_ids=None, mapping=None, content=None, anchors=[],
                discarded_anchor_count=0, error=None, task_id=task_id,
                created_at=now(), updated_at=stamp,
            )
            task = TaskRow(
                id=task_id, paper_id=paper_id, previous_id=None, kind="ask", status="queued",
                progress={"phase": "queued", "message": "等待回答"}, error=None,
                last_event_id=0, created_at=now(), updated_at=stamp,
            )
            session.add_all([user, assistant, task])
            session.flush()
            session.add(AskJob(
                task_id=task_id, thread_id=thread.id, message_id=assistant.id,
                request=dict(
                    paper_id=paper_id, thread_id=thread.id, user_message_id=user.id,
                    message_id=assistant.id, action=body.action,
                    selection=selection.model_dump(mode="json"), question=question,
                    lang=lang, choice=asdict(choice), profile_summary=profile_summary,
                ),
            ))
            self.store._event(
                session, task, "progress", progress=task.progress, action=body.action,
                thread_id=thread.id, message_id=assistant.id,
            )
            return AskAccepted(
                paper_id=paper_id, task_id=task_id, thread_id=thread.id,
                user_message_id=user.id, assistant_message_id=assistant.id,
            )

    def validate_thread(self, paper_id, thread_id):
        with self.read() as session:
            thread = session.get(ThreadRow, thread_id)
            if thread is None or thread.paper_id != paper_id:
                raise Problem(404, "NOT_FOUND", "问答线程不存在")

    def threads(self, paper_id, redact=None):
        redact = redact or _identity
        self.store.paper(paper_id)
        with self.read() as session:
            threads = session.scalars(
                select(ThreadRow).where(ThreadRow.paper_id == paper_id)
                .order_by(ThreadRow.updated_at.desc(), ThreadRow.id)
            ).all()
            return AskThreadList(paper_id=paper_id, items=[
                AskThread(
                    id=thread.id, paper_id=thread.paper_id, title=redact(thread.title),
                    created_at=thread.created_at, updated_at=thread.updated_at,
                    messages=[
                        _message(row, redact) for row in session.scalars(
                            select(MessageRow).where(MessageRow.thread_id == thread.id)
                            .order_by(MessageRow.created_at, MessageRow.id)
                        )
                    ],
                )
                for thread in threads
            ])

    def history(self, thread_id, current_message_id, limit=6):
        with self.read() as session:
            rows = session.scalars(
                select(MessageRow).where(
                    MessageRow.thread_id == thread_id,
                    MessageRow.id != current_message_id,
                    MessageRow.status.in_(("complete", "succeeded")),
                ).order_by(MessageRow.seq.desc()).limit(limit)
            ).all()
            return [_message(row) for row in reversed(rows)]

    def claim(self):
        with self.store.write() as session:
            row = session.execute(
                select(TaskRow, AskJob).join(AskJob).where(
                    TaskRow.status == "queued", TaskRow.kind == "ask",
                )
                .order_by(TaskRow.created_at, TaskRow.id).limit(1)
            ).one_or_none()
            if row is None:
                return None
            task, job = row
            task.status = "running"
            task.updated_at = now()
            message = session.get(MessageRow, job.message_id)
            message.status = "running"
            message.updated_at = now()
            self.store._event(
                session, task, "progress", progress=task.progress, action=job.request["action"],
                thread_id=job.thread_id, message_id=job.message_id,
            )
            return task.id, job.request, job.thread_id, job.message_id

    def set_mapping(self, task_id, user_message_id, mapped_ids):
        with self.store.write() as session:
            task = self.store._get_task(session, task_id)
            if task.status != "running":
                return
            message = session.get(MessageRow, user_message_id)
            if message is None:
                return
            message.mapped_block_ids = list(mapped_ids)
            message.mapping = "blocks" if mapped_ids else "text"
            message.updated_at = now()

    @contextmanager
    def active_write(self, task_id):
        with self.store.write() as session:
            task = self.store._get_task(session, task_id)
            if task.status != "running":
                raise Problem(503, INTERRUPTED.code, INTERRUPTED.message, True)
            yield session, task

    def event(self, task_id, name, **payload):
        with self.active_write(task_id) as (session, task):
            job = session.get(AskJob, task_id)
            if job is not None:
                payload.setdefault("thread_id", job.thread_id)
                payload.setdefault("message_id", job.message_id)
            if name == "progress":
                task.progress = payload["progress"]
            self.store._event(session, task, name, **payload)

    def is_active(self, task_id):
        with self.read() as session:
            return self.store._get_task(session, task_id).status == "running"

    def finish(self, task_id, *, content=None, anchors=None, cell_anchors=None, discarded=0, error=None):
        with self.store.write() as session:
            task = self.store._get_task(session, task_id)
            if task.status in TERMINAL:
                return
            job = session.get(AskJob, task_id)
            self._finish(session, task, job, error, content=content, anchors=anchors,
                         cell_anchors=cell_anchors, discarded=discarded)

    def interrupt_running(self):
        with self.store.write() as session:
            tasks = session.scalars(
                select(TaskRow).where(TaskRow.kind == "ask", TaskRow.status == "running")
            ).all()
            for task in tasks:
                self._finish(session, task, session.get(AskJob, task.id), INTERRUPTED)

    def retry(self, session, task):
        job = session.get(AskJob, task.id)
        if job is None:
            raise Problem(409, "TASK_NOT_RETRYABLE", "当前任务无法重试")
        stamp = now()
        successor = TaskRow(
            id=uuid4().hex, paper_id=task.paper_id, previous_id=task.id, kind="ask",
            status="queued", progress={"phase": "queued", "message": "等待回答"}, error=None,
            last_event_id=0, created_at=stamp, updated_at=stamp,
        )
        session.add(successor)
        session.flush()
        session.add(AskJob(
            task_id=successor.id, thread_id=job.thread_id, message_id=job.message_id,
            request=job.request,
        ))
        message = session.get(MessageRow, job.message_id)
        message.status = "pending"
        message.error = None
        message.task_id = successor.id
        message.updated_at = stamp
        self.store._event(
            session, successor, "progress", progress=successor.progress,
            action=job.request["action"], thread_id=job.thread_id, message_id=job.message_id,
        )
        return ImportAccepted(paper_id=task.paper_id, task_id=successor.id)

    def _finish(self, session, task, job, error, *, content=None, anchors=None, cell_anchors=None,
                discarded=0):
        stamp = now()
        message = session.get(MessageRow, job.message_id) if job else None
        thread = session.get(ThreadRow, job.thread_id) if job else None
        if error is not None:
            task.status = "failed"
            task.error = error.model_dump(mode="json")
            self.store._event(
                session, task, "error", error=task.error,
                thread_id=job.thread_id if job else None, message_id=job.message_id if job else None,
            )
            if message is not None:
                message.status = "failed"
                message.error = task.error
                message.updated_at = stamp
        else:
            task.status = "succeeded"
            self.store._event(
                session, task, "done",
                thread_id=job.thread_id if job else None, message_id=job.message_id if job else None,
            )
            if message is not None:
                message.status = "succeeded"
                message.content = content
                message.anchors = list(anchors or [])
                message.cell_anchors = list(cell_anchors or [])
                message.discarded_anchor_count = discarded
                message.error = None
                message.updated_at = stamp
        if thread is not None:
            thread.updated_at = stamp
        task.updated_at = stamp


def _identity(text):
    return text


def _message(row: MessageRow, redact=None) -> AskMessage:
    redact = redact or _identity
    selection = None
    if row.selection is not None:
        selection = StoredSelection(
            source=row.selection.get("source", "pdf"), page=row.selection.get("page"),
            block_ids=row.selection.get("block_ids"), text=redact(row.selection["text"]),
            rects=row.selection["rects"], mapped_block_ids=list(row.mapped_block_ids or []),
            mapping=row.mapping if row.mapping in {"blocks", "text"} else "text",
        )
    return AskMessage(
        id=row.id, thread_id=row.thread_id, role=row.role, status=row.status,
        action=row.action, lang=row.lang,
        question=redact(row.question) if row.question is not None else None,
        selection=selection,
        content=redact(row.content) if row.content is not None else None,
        anchors=[redact(anchor) if isinstance(anchor, str) else anchor
                 for anchor in (row.anchors or [])],
        cell_anchors=list(row.cell_anchors or []),
        discarded_anchor_count=row.discarded_anchor_count,
        error=ApiError.model_validate(row.error) if row.error else None,
        task_id=row.task_id, created_at=row.created_at, updated_at=row.updated_at,
    )
