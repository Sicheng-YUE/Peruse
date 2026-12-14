"""SQLite persistence for the v0.2 card engine."""

import hashlib
import json
from contextlib import contextmanager
from uuid import uuid4

from sqlalchemy import Boolean, ForeignKey, Index, Integer, JSON, String, Text, select
from sqlalchemy.orm import Mapped, Session, mapped_column

from ..db import Base, Store, TERMINAL, TaskRow, now
from ..guide_store import CANCELLED as GUIDE_CANCELLED
from ..providers import Choice
from ..schema import ApiError, ImportAccepted, Problem
from .contract import PaperContext, load_context
from .prompts import PROMPT_VERSION
from .schema import CARD_SCHEMA, STRUCTURE_CARDS, is_source_key, split_card_key
from .validate import apply_emphasis_quota

CARD_CANCELLED = ApiError(code="CARD_CANCELLED", message="卡片生成已取消", retryable=True)
INTERRUPTED = ApiError(code="GUIDE_INTERRUPTED", message="生成进程中断，可手动重试", retryable=True)


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False,
                                     separators=(",", ":")).encode()).hexdigest()


def selector_for(choice: Choice) -> str:
    return digest([choice.provider, choice.variant, choice.model, choice.thinking])


def cache_key(*, paper_id, doc_version, structure_schema, structure_version, prompt_version,
              card_key, template, lang, choice, profile_key):
    base, _figure = split_card_key(card_key)
    structure = structure_version if base in STRUCTURE_CARDS else None
    return digest([
        paper_id, doc_version, structure_schema, structure, prompt_version, card_key,
        CARD_SCHEMA, template, lang, choice.provider, choice.variant, choice.model,
        choice.thinking, profile_key,
    ])


class PrefixPlanRow(Base):
    __tablename__ = "f5_prefix_plans"

    key: Mapped[str] = mapped_column(String, primary_key=True)
    doc_version: Mapped[str]
    provider: Mapped[str]
    variant: Mapped[str]
    model: Mapped[str]
    thinking: Mapped[bool] = mapped_column(Boolean)
    prefix: Mapped[str] = mapped_column(Text)
    plan: Mapped[dict] = mapped_column(JSON)
    created_at: Mapped[str]


class CardJobRow(Base):
    __tablename__ = "f5_card_jobs"

    task_id: Mapped[str] = mapped_column(ForeignKey("tasks.id"), primary_key=True)
    request: Mapped[dict] = mapped_column(JSON)


class CardRunRow(Base):
    __tablename__ = "f5_card_runs"
    __table_args__ = (Index("ix_f5_card_runs_lookup", "paper_id", "selector", "status"),)

    task_id: Mapped[str] = mapped_column(ForeignKey("tasks.id"), primary_key=True)
    card_key: Mapped[str] = mapped_column(String, primary_key=True)
    paper_id: Mapped[str] = mapped_column(ForeignKey("papers.id"))
    doc_version: Mapped[str]
    selector: Mapped[str]
    status: Mapped[str] = mapped_column(index=True)
    error: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    created_at: Mapped[str]
    started_at: Mapped[str | None]
    finished_at: Mapped[str | None]


class CardUsageRow(Base):
    __tablename__ = "f5_card_usage"
    __table_args__ = (Index("ix_f5_card_usage_task", "task_id", "card_key"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    task_id: Mapped[str] = mapped_column(ForeignKey("tasks.id"))
    card_key: Mapped[str]
    attempt: Mapped[int]
    provider: Mapped[str]
    variant: Mapped[str]
    model: Mapped[str]
    thinking: Mapped[bool] = mapped_column(Boolean)
    input_tokens: Mapped[int | None]
    cache_hit_tokens: Mapped[int | None]
    cache_miss_tokens: Mapped[int | None]
    output_tokens: Mapped[int | None]
    created_at: Mapped[str]


class CardResultRow(Base):
    __tablename__ = "f5_card_results"
    __table_args__ = (Index("ix_f5_card_results_lookup", "paper_id", "card_key", "doc_version"),)

    key: Mapped[str] = mapped_column(String, primary_key=True)
    paper_id: Mapped[str] = mapped_column(ForeignKey("papers.id"))
    doc_version: Mapped[str]
    card_key: Mapped[str]
    card_schema: Mapped[int]
    structure_schema: Mapped[int] = mapped_column(default=1, server_default="1")
    structure_version: Mapped[str | None]
    prompt_version: Mapped[int] = mapped_column(default=1, server_default="1")
    template: Mapped[str]
    lang: Mapped[str]
    provider: Mapped[str]
    variant: Mapped[str]
    model: Mapped[str]
    thinking: Mapped[bool] = mapped_column(Boolean)
    profile_key: Mapped[str | None]
    selector: Mapped[str]
    result: Mapped[dict] = mapped_column(JSON)
    created_at: Mapped[str]


class CardStore:
    def __init__(self, store: Store):
        self.store = store

    def read(self):
        return Session(self.store.engine)

    def context(self, paper_id: str) -> PaperContext:
        return load_context(self.store, paper_id)

    # -- cache -------------------------------------------------------------

    def entry(self, session, *, paper_id, doc_version, structure_schema, structure_version,
              prompt_version, card_key, template, lang, choice, profile_key):
        key = cache_key(
            paper_id=paper_id, doc_version=doc_version, structure_schema=structure_schema,
            structure_version=structure_version, prompt_version=prompt_version,
            card_key=card_key, template=template, lang=lang, choice=choice,
            profile_key=profile_key,
        )
        if "shelf_results" in session.info:
            return session.info["shelf_results"].get(key)
        return session.get(CardResultRow, key)

    def fallback(self, session, *, paper_id, doc_version, card_key, lang, template=None,
                 same_template=True):
        if "shelf_grouped_results" in session.info:
            rows = session.info["shelf_grouped_results"].get((paper_id, card_key, lang), ())
            return next((row for row in rows if not same_template or template is None or card_key == "relevance" or row.template == template), None)
        # Not filtered by doc_version: a newer document keeps the last result
        # around as `stale`. Language must match, otherwise an English
        # translation can hide the Chinese card that is still valid.
        query = select(CardResultRow).where(
            CardResultRow.paper_id == paper_id,
            CardResultRow.card_key == card_key,
            CardResultRow.lang == lang,
        )
        if same_template and template is not None and card_key != "relevance":
            query = query.where(CardResultRow.template == template)
        return session.scalar(
            query.order_by(CardResultRow.created_at.desc(), CardResultRow.key).limit(1)
        )

    def history(self, session, *, paper_id, card_key, lang):
        return session.scalar(
            select(CardResultRow).where(
                CardResultRow.paper_id == paper_id,
                CardResultRow.card_key == card_key,
                CardResultRow.lang == lang,
            ).order_by(CardResultRow.created_at.desc(), CardResultRow.key).limit(1)
        )

    def save_result(self, session, result: dict):
        paper_id = result["paper_id"]
        doc_version = result["doc_version"]
        card_key = result["key"]
        template = result["template"]
        lang = result["lang"]
        model = result["model"]
        profile_key = result.get("profile_key")
        choice = Choice(provider=model["provider"], variant=model["variant"],
                        model=model["model"], thinking=model["thinking"])
        structure_schema = int(result.pop("_structure_schema", 1))
        structure_version = result.pop("_structure_version", None)
        prompt_version = int(result.pop("_prompt_version", PROMPT_VERSION))
        key = cache_key(
            paper_id=paper_id, doc_version=doc_version, structure_schema=structure_schema,
            structure_version=structure_version, prompt_version=prompt_version,
            card_key=card_key, template=template, lang=lang, choice=choice,
            profile_key=profile_key,
        )
        session.merge(CardResultRow(
            key=key, paper_id=paper_id, doc_version=doc_version, card_key=card_key,
            card_schema=CARD_SCHEMA, structure_schema=structure_schema,
            structure_version=structure_version, prompt_version=prompt_version,
            template=template, lang=lang,
            provider=choice.provider, variant=choice.variant, model=choice.model,
            thinking=choice.thinking, profile_key=profile_key,
            selector=selector_for(choice), result=result, created_at=result["created_at"],
        ))
        if is_source_key(card_key):
            self.apply_quota(session, paper_id=paper_id, doc_version=doc_version,
                             template=template, lang=lang, selector=selector_for(choice))
        return key

    def apply_quota(self, session, *, paper_id, doc_version, template, lang, selector):
        # Per-batch quota.  A view can mix selectors (models) and languages, so
        # ``CardsService._build_view`` re-applies the paper-wide quota to the
        # cards actually displayed; this write-time pass keeps each batch sane.
        rows = session.scalars(
            select(CardResultRow).where(
                CardResultRow.paper_id == paper_id,
                CardResultRow.doc_version == doc_version,
                CardResultRow.template == template,
                CardResultRow.lang == lang,
                CardResultRow.selector == selector,
            )
        ).all()
        contents = {}
        for row in rows:
            if not is_source_key(row.card_key):
                continue
            contents[row.result["key"]] = row.result["content"]
        if not contents:
            return
        adjusted = apply_emphasis_quota(contents)
        for row in rows:
            if row.card_key not in adjusted:
                continue
            if adjusted[row.card_key] != row.result["content"]:
                result = dict(row.result)
                result["content"] = adjusted[row.card_key]
                row.result = result

    def record_usage(self, *, task_id, card_key, attempt, choice, usage):
        def number(*names):
            for name in names:
                value = usage.get(name)
                if isinstance(value, (int, float)) and not isinstance(value, bool):
                    return int(value)
            return None

        details = usage.get("prompt_tokens_details")
        details = details if isinstance(details, dict) else {}
        hit = number("prompt_cache_hit_tokens")
        if hit is None:
            cached = details.get("cached_tokens")
            hit = int(cached) if isinstance(cached, (int, float)) and not isinstance(cached, bool) else None
        with self.store.write() as session:
            session.add(CardUsageRow(
                task_id=task_id, card_key=card_key, attempt=attempt,
                provider=choice.provider, variant=choice.variant, model=choice.model,
                thinking=choice.thinking,
                input_tokens=number("prompt_tokens", "input_tokens"),
                cache_hit_tokens=hit,
                cache_miss_tokens=number("prompt_cache_miss_tokens"),
                output_tokens=number("completion_tokens", "output_tokens"),
                created_at=now(),
            ))

    def usage_rows(self, task_id):
        with self.read() as session:
            return session.scalars(
                select(CardUsageRow).where(CardUsageRow.task_id == task_id)
                .order_by(CardUsageRow.id)
            ).all()

    # -- batch task --------------------------------------------------------

    def create_task(self, paper_id, request, cards):
        with self.store.write() as session:
            stamp = now()
            task = TaskRow(
                id=uuid4().hex, paper_id=paper_id, previous_id=None, kind="cards",
                status="queued", progress={"phase": "queued", "message": "等待生成卡片"},
                error=None, last_event_id=0, created_at=stamp, updated_at=stamp,
            )
            session.add(task)
            session.flush()
            session.add(CardJobRow(task_id=task.id, request=request))
            for card, selector in cards:
                session.add(CardRunRow(
                    task_id=task.id, card_key=card, paper_id=paper_id,
                    doc_version=request["version"], selector=selector,
                    status="queued", error=None, created_at=stamp,
                    started_at=None, finished_at=None,
                ))
            self.store._event(session, task, "progress", progress=task.progress)
            return task.id

    def claim(self):
        with self.store.write() as session:
            task = session.scalar(
                select(TaskRow).where(TaskRow.kind == "cards", TaskRow.status == "queued")
                .order_by(TaskRow.created_at, TaskRow.id).limit(1)
            )
            if task is None:
                return None
            job = session.get(CardJobRow, task.id)
            task.status = "running"
            task.updated_at = now()
            self.store._event(session, task, "progress", progress=task.progress)
            return task.id, task.paper_id, dict(job.request)

    def request(self, task_id):
        with self.read() as session:
            job = session.get(CardJobRow, task_id)
            if job is None:
                raise Problem(404, "NOT_FOUND", "卡片任务不存在")
            return dict(job.request)

    def runs(self, task_id):
        with self.read() as session:
            return session.scalars(
                select(CardRunRow).where(CardRunRow.task_id == task_id).order_by(CardRunRow.card_key)
            ).all()

    def run(self, task_id, card_key):
        with self.read() as session:
            return session.get(CardRunRow, (task_id, card_key))

    def latest_run(self, session, *, paper_id, card_key, selector):
        if "shelf_runs" in session.info:
            return session.info["shelf_runs"].get((paper_id, card_key, selector))
        return session.scalar(
            select(CardRunRow).where(
                CardRunRow.paper_id == paper_id, CardRunRow.card_key == card_key,
                CardRunRow.selector == selector,
            ).order_by(CardRunRow.created_at.desc(),
                       CardRunRow.task_id.desc()).limit(1)
        )

    def active_runs(self, session, *, paper_id, doc_version, selector, cards):
        if not cards:
            return {}
        rows = session.scalars(
            select(CardRunRow).where(
                CardRunRow.paper_id == paper_id, CardRunRow.doc_version == doc_version,
                CardRunRow.selector == selector, CardRunRow.card_key.in_(cards),
                CardRunRow.status.in_(("queued", "running")),
            ).order_by(CardRunRow.created_at, CardRunRow.task_id)
        ).all()
        return {row.card_key: row for row in rows}

    def start_run(self, task_id, card_key):
        with self.store.write() as session:
            run = session.get(CardRunRow, (task_id, card_key))
            if run is None or run.status != "queued":
                return False
            run.status = "running"
            run.started_at = now()
            return True

    def is_task_active(self, task_id):
        with self.read() as session:
            return self.store._get_task(session, task_id).status == "running"

    def is_card_active(self, task_id, card_key):
        with self.read() as session:
            task = self.store._get_task(session, task_id)
            run = session.get(CardRunRow, (task_id, card_key))
            return task.status == "running" and run is not None and run.status not in {
                "cancelled", "failed", "ready",
            }

    @contextmanager
    def active_write(self, task_id):
        with self.store.write() as session:
            task = self.store._get_task(session, task_id)
            if task.status != "running":
                raise Problem(409, CARD_CANCELLED.code, CARD_CANCELLED.message, True)
            yield session, task

    def event(self, task_id, name, **payload):
        with self.active_write(task_id) as (session, task):
            if name == "progress":
                task.progress = payload["progress"]
            self.store._event(session, task, name, **payload)

    def progress(self, task_id, phase, message, card=None):
        payload = dict(progress={"phase": phase, "message": message})
        if card is not None:
            payload["card"] = card
        self.event(task_id, "progress", **payload)

    def finish_card(self, task_id, card_key, *, result=None, error=None):
        with self.store.write() as session:
            task = self.store._get_task(session, task_id)
            run = session.get(CardRunRow, (task_id, card_key))
            if run is None:
                return
            stamp = now()
            if error is not None:
                run.status = ("cancelled" if error.code in {CARD_CANCELLED.code, "GUIDE_CANCELLED"}
                              else "failed")
                run.error = error.model_dump(mode="json")
                if task.status == "running":
                    self.store._event(session, task, "card_error", card=card_key, error=run.error)
            else:
                run.status = "ready"
                run.error = None
                if task.status == "running":
                    self.store._event(session, task, "card_done", card=card_key)
            run.finished_at = stamp

    def commit_card(self, task_id, card_key, result):
        with self.store.write() as session:
            run = session.get(CardRunRow, (task_id, card_key))
            task = self.store._get_task(session, task_id)
            # A cancellation can race with the final stream chunk: never
            # resurrect a cancelled run or write a card after the batch died.
            if (run is None or task.status != "running"
                    or run.status in {"cancelled", "failed", "ready"}):
                return False
            self.save_result(session, result)
            run.status = "ready"
            run.error = None
            run.finished_at = now()
            self.store._event(session, task, "card_done", card=card_key)
            return True

    def translation_source(self, session, *, paper_id, doc_version, structure_schema,
                           structure_version, card_key, template, source_lang, profile_key=None):
        query = select(CardResultRow).where(
            CardResultRow.paper_id == paper_id,
            CardResultRow.doc_version == doc_version,
            CardResultRow.structure_schema == structure_schema,
            CardResultRow.card_key == card_key,
            CardResultRow.template == template,
            CardResultRow.lang == source_lang,
        )
        if card_key in STRUCTURE_CARDS:
            query = query.where(CardResultRow.structure_version == structure_version)
        if card_key == "relevance":
            query = query.where(CardResultRow.profile_key == profile_key)
        return session.scalar(
            query.order_by(CardResultRow.created_at.desc(), CardResultRow.key).limit(1)
        )

    def finish_task(self, task_id, error=None):
        with self.store.write() as session:
            task = self.store._get_task(session, task_id)
            if task.status in TERMINAL:
                return
            if error is not None:
                task.status = "failed"
                task.error = error.model_dump(mode="json")
                self.store._event(session, task, "error", error=task.error)
                for run in session.scalars(
                    select(CardRunRow).where(CardRunRow.task_id == task_id,
                                             CardRunRow.status.in_(("queued", "running")))
                ):
                    run.status = "cancelled"
                    run.error = error.model_dump(mode="json")
                    run.finished_at = now()
            else:
                task.status = "succeeded"
                self.store._event(session, task, "done")

    def cancel(self, task_id, card=None):
        with self.store.write() as session:
            task = self.store._get_task(session, task_id)
            if task.kind != "cards":
                raise Problem(409, "TASK_NOT_CANCELLABLE", "当前任务无法取消")
            if card is None:
                if task.status not in TERMINAL:
                    task.status = "failed"
                    task.error = GUIDE_CANCELLED.model_dump(mode="json")
                    self.store._event(session, task, "error", error=task.error)
                for run in session.scalars(
                    select(CardRunRow).where(CardRunRow.task_id == task_id,
                                             CardRunRow.status.in_(("queued", "running")))
                ):
                    run.status = "cancelled"
                    run.error = CARD_CANCELLED.model_dump(mode="json")
                    run.finished_at = now()
                return ImportAccepted(paper_id=task.paper_id, task_id=task_id)
            run = session.get(CardRunRow, (task_id, card))
            if run is None:
                raise Problem(404, "NOT_FOUND", "卡片不存在")
            if run.status in ("queued", "running"):
                run.status = "cancelled"
                run.error = CARD_CANCELLED.model_dump(mode="json")
                run.finished_at = now()
            return ImportAccepted(paper_id=task.paper_id, task_id=task_id)

    def interrupt_running(self, cutoff=None):
        with self.store.write() as session:
            query = select(TaskRow).where(TaskRow.kind == "cards", TaskRow.status.in_(("queued", "running")))
            if cutoff is not None:
                query = query.where(TaskRow.created_at < cutoff)
            tasks = session.scalars(query).all()
            for task in tasks:
                task.status = "failed"
                task.error = INTERRUPTED.model_dump(mode="json")
                self.store._event(session, task, "error", error=task.error)
                for run in session.scalars(
                    select(CardRunRow).where(CardRunRow.task_id == task.id,
                                             CardRunRow.status.in_(("queued", "running")))
                ):
                    run.status = "failed"
                    run.error = INTERRUPTED.model_dump(mode="json")
                    run.finished_at = now()
