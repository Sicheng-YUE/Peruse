import os
import json
import shutil
import tempfile
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

from sqlalchemy import Boolean, ForeignKey, JSON, String, URL, create_engine, delete, event, select, text, update
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column

from .schema import AskTask, GuideTask, ImportAccepted, Paper, Problem, Task

TERMINAL = {"succeeded", "failed"}


class Base(DeclarativeBase):
    pass


class PaperRow(Base):
    __tablename__ = "papers"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    source: Mapped[str]
    identity: Mapped[str] = mapped_column(unique=True)
    arxiv_input: Mapped[str | None]
    arxiv_resolved: Mapped[str | None] = mapped_column(index=True)
    arxiv_base: Mapped[str | None] = mapped_column(index=True)
    arxiv_requested_version: Mapped[str | None]
    arxiv_resolved_version: Mapped[str | None]
    details: Mapped[dict] = mapped_column(JSON)
    task_id: Mapped[str]
    created_at: Mapped[str]
    updated_at: Mapped[str]
    last_opened_at: Mapped[str | None]
    reparse_needed: Mapped[bool] = mapped_column(Boolean, server_default="0")
    structure_version: Mapped[int] = mapped_column(server_default="0")


class TaskRow(Base):
    __tablename__ = "tasks"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    paper_id: Mapped[str] = mapped_column(ForeignKey("papers.id"), index=True)
    previous_id: Mapped[str | None] = mapped_column(ForeignKey("tasks.id"), unique=True)
    status: Mapped[str] = mapped_column(index=True)
    kind: Mapped[str] = mapped_column(server_default="import")
    progress: Mapped[dict] = mapped_column(JSON)
    error: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    last_event_id: Mapped[int]
    created_at: Mapped[str]
    updated_at: Mapped[str]


class EventRow(Base):
    __tablename__ = "task_events"

    task_id: Mapped[str] = mapped_column(ForeignKey("tasks.id"), primary_key=True)
    number: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str]
    data: Mapped[dict] = mapped_column(JSON)


def now() -> str:
    return datetime.now(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def make_engine(root: Path):
    root.mkdir(parents=True, exist_ok=True)
    engine = create_engine(
        URL.create("sqlite", database=str(root / "xunwen.sqlite3")),
        connect_args={"timeout": 10},
    )

    @event.listens_for(engine, "connect")
    def enable_foreign_keys(connection, _record):
        connection.execute("PRAGMA foreign_keys=ON")

    return engine


class Store:
    def __init__(self, root: Path):
        self.engine = make_engine(root)
        self.root = root

    def paper_dir(self, paper_id: str) -> Path:
        return self.root / "papers" / paper_id

    @contextmanager
    def write(self):
        with Session(self.engine) as session:
            session.connection().exec_driver_sql("BEGIN IMMEDIATE")
            yield session
            session.commit()

    def submit(self, source, identity, metadata, *, arxiv=None, upload=None):
        with self.write() as session:
            paper = self._find_arxiv(session, *arxiv) if arxiv else None
            if paper is None:
                paper = session.scalar(select(PaperRow).where(PaperRow.identity == identity))
            if paper:
                return ImportAccepted(paper_id=paper.id, task_id=paper.task_id)

            stamp = now()
            identifier, base, version = arxiv or (None, None, None)
            paper = PaperRow(
                id=uuid4().hex, source=source, identity=identity, arxiv_input=identifier,
                arxiv_base=base, arxiv_requested_version=version,
                details=metadata.model_dump(mode="json"), task_id=uuid4().hex,
                created_at=stamp, updated_at=stamp,
            )
            if upload is not None:
                publish(upload, self.paper_dir(paper.id) / f"original.{source}")
            session.add(paper)
            session.flush()
            self._enqueue(session, paper, None, stamp)
            return ImportAccepted(paper_id=paper.id, task_id=paper.task_id)

    @staticmethod
    def _find_arxiv(session, _identifier, base, version):
        query = (
            select(PaperRow).join(TaskRow, PaperRow.task_id == TaskRow.id)
            .where(PaperRow.arxiv_base == base)
        )
        if version is not None:
            query = query.where(
                (PaperRow.arxiv_requested_version == version)
                | (PaperRow.arxiv_resolved_version == version)
            )
        # A successful task's timestamp is immutable. This keeps the first
        # successful snapshot stable even if a different explicit version is added.
        successful = session.scalar(
            query.where(TaskRow.status == "succeeded").order_by(TaskRow.updated_at, PaperRow.id).limit(1)
        )
        if successful is not None:
            return successful
        if version is None:
            query = query.where(TaskRow.status.in_(("queued", "running")))
        return session.scalar(query.order_by(PaperRow.created_at, PaperRow.id).limit(1))

    def _enqueue(self, session, paper, previous_id, stamp):
        task = TaskRow(
            id=paper.task_id, paper_id=paper.id, previous_id=previous_id,
            status="queued", progress={"phase": "queued", "message": "等待处理"},
            error=None, last_event_id=0, created_at=stamp, updated_at=stamp,
        )
        session.add(task)
        session.flush()
        self._event(session, task, "progress", progress=task.progress)

    def retry(self, task_id: str) -> ImportAccepted:
        with self.write() as session:
            task = self._get_task(session, task_id)
            successor = session.scalar(select(TaskRow).where(TaskRow.previous_id == task.id))
            if successor:
                return ImportAccepted(paper_id=successor.paper_id, task_id=successor.id)
            if task.status != "failed" or not task.error or not task.error["retryable"]:
                raise Problem(409, "TASK_NOT_RETRYABLE", "当前任务无法重试")
            if task.kind == "guide":
                from .guide_store import GuideStore
                return GuideStore(self).retry(session, task)
            if task.kind == "ask":
                from .ask_store import AskStore
                return AskStore(self).retry(session, task)
            if task.kind == "cards":
                raise Problem(409, "TASK_NOT_RETRYABLE",
                              "请用 POST /api/papers/{id}/cards 重新提交该卡")
            paper = session.get(PaperRow, task.paper_id)
            paper.task_id = uuid4().hex
            paper.updated_at = now()
            self._enqueue(session, paper, task.id, paper.updated_at)
            return ImportAccepted(paper_id=paper.id, task_id=paper.task_id)

    def claim(self):
        with self.write() as session:
            # The process lock excludes live workers. A running row here was interrupted.
            task = session.scalar(
                select(TaskRow).where(TaskRow.kind == "import", TaskRow.status.in_(("running", "queued")))
                .order_by((TaskRow.status == "running").desc(), TaskRow.created_at, TaskRow.id)
                .limit(1)
            )
            if task is None:
                return None
            paper = session.get(PaperRow, task.paper_id)
            if task.status == "queued":
                task.status = "running"
                self._event(session, task, "progress", progress=task.progress)
                paper.updated_at = task.updated_at
            session.expunge(paper)
            return task.id, paper

    def structure_revision(self, paper_id):
        with Session(self.engine) as session:
            paper = session.get(PaperRow, paper_id)
            if paper is None:
                raise Problem(404, "NOT_FOUND", "论文不存在")
            return paper.structure_version

    def publish_structure(self, paper_id, task_id, structure):
        with self.write() as session:
            paper = session.get(PaperRow, paper_id)
            version = paper.structure_version + 1
            structure['structure_version'] = version
            target = self.paper_dir(paper_id) / 'structures' / structure['doc_version'] / str(version) / 'structure.json'
            target.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=target.parent) as work:
                staged = Path(work) / 'structure.json'
                staged.write_text(json.dumps(structure, ensure_ascii=False), encoding='utf-8')
                publish(staged, target)
            paper.structure_version = version
            task = session.get(TaskRow, task_id)
            self._event(session, task, 'structure_updated', doc_version=structure['doc_version'], structure_version=version)
            return version

    def mark_opened(self, paper_id):
        with self.write() as session:
            paper = session.get(PaperRow, paper_id)
            if paper:
                paper.last_opened_at = now()

    def task_previous(self, task_id):
        with Session(self.engine) as session:
            return self._get_task(session, task_id).previous_id

    def schedule_reparse(self):
        with self.write() as session:
            papers = session.scalars(select(PaperRow).join(TaskRow, PaperRow.task_id == TaskRow.id)
                .where(TaskRow.status.in_(['succeeded', 'failed']), PaperRow.reparse_needed.is_(True))
                .order_by(PaperRow.last_opened_at.desc(), PaperRow.updated_at.desc())).all()
            for paper in papers:
                path = self.paper_dir(paper.id) / 'doc.json'
                try:
                    version = json.loads(path.read_bytes()).get('schema_version')
                except (OSError, ValueError):
                    continue
                if version != 1:
                    paper.reparse_needed = False
                    continue
                current = session.get(TaskRow, paper.task_id)
                if current.status == 'failed':
                    if not current.error or not current.error.get('retryable'):
                        continue
                    failures = 0
                    cursor = current
                    while cursor and cursor.status == 'failed':
                        failures += 1
                        cursor = session.get(TaskRow, cursor.previous_id) if cursor.previous_id else None
                    if failures > 3:
                        continue
                    updated = datetime.fromisoformat(current.updated_at.replace('Z', '+00:00'))
                    if (datetime.now(UTC) - updated).total_seconds() < 5 * (2 ** (failures - 1)):
                        continue
                if session.scalar(select(TaskRow.id).where(TaskRow.previous_id == current.id)):
                    continue
                stamp = now()
                task = TaskRow(id=uuid4().hex, paper_id=paper.id, previous_id=current.id,
                    status='queued', kind='import', progress={'phase': 'parse', 'message': '等待重新解析'},
                    error=None, last_event_id=0, created_at=stamp, updated_at=stamp)
                paper.task_id = task.id
                paper.updated_at = stamp
                session.add(task)
                session.flush()
                self._event(session, task, 'progress', progress=task.progress)
                return True
        return False

    def progress(self, task_id, phase, message):
        with self.write() as session:
            task = session.get(TaskRow, task_id)
            progress = {"phase": phase, "message": message}
            if task.progress != progress:
                task.progress = progress
                self._event(session, task, "progress", progress=progress)
                session.get(PaperRow, task.paper_id).updated_at = task.updated_at

    def set_metadata(self, paper_id, metadata):
        with self.write() as session:
            paper = session.get(PaperRow, paper_id)
            paper.details = metadata.model_dump(mode="json")
            paper.arxiv_resolved = metadata.arxiv_id
            paper.arxiv_resolved_version = metadata.arxiv_id.rsplit("v", 1)[1]
            paper.updated_at = now()

    def finish(self, task_id, *, metadata=None, error=None):
        with self.write() as session:
            task = session.get(TaskRow, task_id)
            paper = session.get(PaperRow, task.paper_id)
            if error is None:
                task.status = "succeeded"
                paper.details = metadata.model_dump(mode="json")
                if paper.reparse_needed:
                    try:
                        if json.loads((self.paper_dir(paper.id) / 'doc.json').read_bytes()).get('schema_version') == 2:
                            paper.reparse_needed = False
                    except (OSError, ValueError):
                        pass
                self._event(session, task, "done")
            else:
                task.status = "failed"
                task.error = error.model_dump(mode="json")
                self._event(session, task, "error", error=task.error)
            paper.updated_at = task.updated_at

    @staticmethod
    def _event(session, task, name, **payload):
        stamp = now()
        if name in {"progress", "done", "error"}:
            previous = session.scalar(
                select(EventRow).where(EventRow.task_id == task.id, EventRow.name == "progress")
                .order_by(EventRow.number.desc()).limit(1)
            )
            started = previous.data.get("at", task.created_at) if previous else task.created_at
            try:
                elapsed = (datetime.fromisoformat(stamp.replace("Z", "+00:00")) -
                           datetime.fromisoformat(started.replace("Z", "+00:00"))).total_seconds()
                payload["previous_phase_elapsed_ms"] = max(0, round(elapsed * 1000))
                if previous:
                    payload["previous_phase"] = previous.data.get("progress", {}).get("phase")
            except (ValueError, TypeError):
                pass
        task.last_event_id += 1
        task.updated_at = stamp
        payload["at"] = stamp
        if "pass_" in payload:
            payload["pass"] = payload.pop("pass_")
        if name in {"progress", "done", "error"}:
            payload["status"] = task.status
        session.add(EventRow(
            task_id=task.id, number=task.last_event_id, name=name,
            data={"task_id": task.id, "paper_id": task.paper_id, **payload},
        ))

    @staticmethod
    def _get_task(session, task_id):
        task = session.get(TaskRow, task_id)
        if task is None:
            raise Problem(404, "NOT_FOUND", "任务不存在")
        return task

    def task_kind(self, task_id):
        with Session(self.engine) as session:
            return self._get_task(session, task_id).kind

    def task(self, task_id):
        with Session(self.engine) as session:
            row = self._get_task(session, task_id)
            if row.kind == "cards":
                from .schema import CardsTask
                model = CardsTask
            else:
                model = (GuideTask if row.kind == "guide"
                         else AskTask if row.kind == "ask" else Task)
            return model(
                id=row.id, paper_id=row.paper_id, status=row.status, progress=row.progress,
                error=row.error, last_event_id=row.last_event_id,
                created_at=row.created_at, updated_at=row.updated_at,
            )

    def events(self, task_id, after):
        with Session(self.engine) as session:
            rows = session.scalars(
                select(EventRow).where(EventRow.task_id == task_id, EventRow.number > after)
                .order_by(EventRow.number).limit(128)
            )
            return [(row.number, row.name, row.data) for row in rows]

    def _paper(self, paper, task, session, reading_row=...):
        from .reading import shelf
        return Paper(
            id=paper.id, source_type=paper.source, metadata=paper.details,
            status=task.status, task_id=task.id, created_at=paper.created_at,
            updated_at=paper.updated_at,
            shelf=(shelf(self, paper, session) if reading_row is ... else shelf(self, paper, session, reading_row)),
            viewer_ready=(task.status == "succeeded" or (self.paper_dir(paper.id) / ".viewer-ready").is_file() or (paper.reparse_needed and (self.paper_dir(paper.id) / "doc.json").is_file())),
        )

    def paper(self, paper_id):
        with Session(self.engine) as session:
            result = session.execute(
                select(PaperRow, TaskRow).join(TaskRow, PaperRow.task_id == TaskRow.id)
                .where(PaperRow.id == paper_id)
            ).one_or_none()
            if result is None:
                raise Problem(404, "NOT_FOUND", "论文不存在")
            return self._paper(*result, session)

    def papers(self, *, with_revisions=False):
        from .reading import ReadingRow
        with Session(self.engine) as session:
            rows = session.execute(
                select(PaperRow, TaskRow, ReadingRow).join(TaskRow, PaperRow.task_id == TaskRow.id)
                .outerjoin(ReadingRow, ReadingRow.paper_id == PaperRow.id)
                .order_by(PaperRow.last_opened_at.is_(None), PaperRow.last_opened_at.desc(), PaperRow.created_at.desc(), PaperRow.id)
            ).all()
            papers = [self._paper(paper, task, session, reading) for paper, task, reading in rows]
            if with_revisions:
                return papers, {paper.id: paper.structure_version for paper, _task, _reading in rows}
            return papers

    def update_metadata(self, paper_id: str, patch) -> Paper:
        changes = patch.model_dump(exclude_unset=True)
        if not changes:
            raise Problem(422, "INVALID_REQUEST", "请至少提供一个要修改的字段")
        if "title" in changes:
            title = (changes["title"] or "").strip()
            if not title:
                raise Problem(422, "INVALID_REQUEST", "标题不能为空")
            changes["title"] = title
        if "authors" in changes and changes["authors"] is not None:
            changes["authors"] = [a.strip() for a in changes["authors"] if isinstance(a, str) and a.strip()]
        with self.write() as session:
            row = session.execute(
                select(PaperRow, TaskRow).join(TaskRow, PaperRow.task_id == TaskRow.id)
                .where(PaperRow.id == paper_id)
            ).one_or_none()
            if row is None:
                raise Problem(404, "NOT_FOUND", "论文不存在")
            paper, task = row
            details = dict(paper.details)
            details.update(changes)
            paper.details = details
            paper.updated_at = now()
            session.flush()
            return self._paper(paper, task, session)

    def delete_paper(self, paper_id: str) -> None:
        from .shelf_cache import invalidate as invalidate_shelf
        with self.write() as session:
            paper = session.get(PaperRow, paper_id)
            if paper is None:
                raise Problem(404, "NOT_FOUND", "论文不存在")
            task_ids = list(session.scalars(select(TaskRow.id).where(TaskRow.paper_id == paper_id)).all())
            # Clear dependent tables in FK-safe order (PRAGMA foreign_keys=ON).
            if task_ids:
                for tbl in ("f3_jobs", "f5_card_usage", "f5_card_runs", "f5_card_jobs", "f2_jobs", "task_events"):
                    session.execute(
                        text(f"DELETE FROM {tbl} WHERE task_id IN (SELECT id FROM tasks WHERE paper_id = :pid)"),
                        {"pid": paper_id},
                    )
            session.execute(
                text("DELETE FROM f3_messages WHERE thread_id IN (SELECT id FROM f3_threads WHERE paper_id = :pid)"),
                {"pid": paper_id},
            )
            for tbl in ("f3_threads", "f5_card_runs", "f5_card_results", "f2_guides", "f2_templates", "reading_states"):
                session.execute(text(f"DELETE FROM {tbl} WHERE paper_id = :pid"), {"pid": paper_id})
            session.execute(
                update(TaskRow).where(TaskRow.paper_id == paper_id).values(previous_id=None)
            )
            session.execute(delete(TaskRow).where(TaskRow.paper_id == paper_id))
            session.delete(paper)
        directory = self.paper_dir(paper_id)
        invalidate_shelf(directory)
        shutil.rmtree(directory, ignore_errors=True)


def publish(temporary: Path, target: Path):
    target.parent.mkdir(parents=True, exist_ok=True)
    with temporary.open("rb") as stream:
        os.fsync(stream.fileno())
    temporary.replace(target)
    descriptor = os.open(target.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)
