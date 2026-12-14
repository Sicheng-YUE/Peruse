import time
from typing import Literal
from urllib.parse import urlencode

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import BigInteger, ForeignKey, JSON, String
from sqlalchemy.orm import Mapped, Session, mapped_column

from .db import Base, PaperRow, now
from .schema import Problem
from .shelf_cache import load_shelf_meta


class Anchor(BaseModel):
    model_config = ConfigDict(extra='forbid')
    block_id: str | None
    page: int | None = Field(ge=1)
    offset: float = Field(ge=0, le=1)


class PdfPosition(BaseModel):
    model_config = ConfigDict(extra='forbid')
    page: int = Field(ge=1)
    zoom: float = Field(gt=0, allow_inf_nan=False)


class ReadingStatePatch(BaseModel):
    model_config = ConfigDict(extra='forbid')
    view: Literal['panorama', 'deepread'] = None
    left_mode: Literal['text', 'pdf'] = None
    anchor: Anchor | None = None
    pdf: PdfPosition | None = None
    max_block_index: int = Field(default=None, ge=0)
    client_ts: int = Field(ge=0, le=2**63 - 1)


class ReadingRow(Base):
    __tablename__ = 'reading_states'
    paper_id: Mapped[str] = mapped_column(String, ForeignKey('papers.id'), primary_key=True)
    data: Mapped[dict] = mapped_column(JSON)
    client_ts: Mapped[int] = mapped_column(BigInteger)


def structure_meta(store, paper):
    return load_shelf_meta(store.paper_dir(paper.id), paper.structure_version)


def default(paper):
    return dict(paper_id=paper.id, doc_version=None, view='panorama', left_mode='text', anchor=None,
                pdf=None, progress=0.0, max_block_index=0, last_opened_at=paper.last_opened_at, updated_at=paper.created_at)


def get(store, paper_id):
    with Session(store.engine) as session:
        paper = session.get(PaperRow, paper_id)
        if paper is None:
            raise Problem(404, 'NOT_FOUND', '论文不存在')
        row = session.get(ReadingRow, paper_id)
        state = dict(row.data) if row else default(paper)
        state['last_opened_at'] = paper.last_opened_at
        return state


def put(store, paper_id, patch):
    if patch.client_ts > int(time.time() * 1000) + 5 * 60 * 1000:
        raise Problem(422, 'INVALID_REQUEST', '客户端时间超出允许范围')
    # Read cached/disk doc metadata OUTSIDE the SQLite write lock to avoid blocking writers.
    with Session(store.engine) as read_session:
        paper_ro = read_session.get(PaperRow, paper_id)
        if paper_ro is None:
            raise Problem(404, 'NOT_FOUND', '论文不存在')
        meta = structure_meta(store, paper_ro)
    version, count = meta.doc_version, meta.readable_block_count
    if patch.max_block_index is not None and patch.max_block_index > count:
        raise Problem(422, 'INVALID_REQUEST', '阅读位置超出文档范围')
    with store.write() as session:
        paper = session.get(PaperRow, paper_id)
        if paper is None:
            raise Problem(404, 'NOT_FOUND', '论文不存在')
        row = session.get(ReadingRow, paper_id)
        state = dict(row.data) if row else default(paper)
        if row and patch.client_ts < row.client_ts:
            state['last_opened_at'] = paper.last_opened_at
            return state
        values = patch.model_dump(exclude_unset=True)
        values.pop('client_ts')
        index = values.pop('max_block_index', None)
        state.update(values)
        if index is not None:
            state['max_block_index'] = max(state['max_block_index'], index)
        state['doc_version'] = version
        if count:
            state['progress'] = max(state['progress'], min(1.0, state['max_block_index'] / count))
        state['updated_at'] = paper.last_opened_at = now()
        state['last_opened_at'] = paper.last_opened_at
        if row:
            row.data, row.client_ts = state, patch.client_ts
        else:
            session.add(ReadingRow(paper_id=paper_id, data=state, client_ts=patch.client_ts))
        return state


_NOT_LOADED = object()


def shelf(store, paper, session, row=_NOT_LOADED):
    if row is _NOT_LOADED:
        row = session.get(ReadingRow, paper.id)
    state = row.data if row else default(paper)
    meta = structure_meta(store, paper)
    version = meta.doc_version
    crop_id = meta.hero_crop_id
    cover = f"/api/papers/{paper.id}/crops/{crop_id}.png?" + urlencode({'v': version, 'w': 480}) if isinstance(crop_id, str) and version else None
    anchor = state.get('anchor') or {}
    pdf = state.get('pdf') or {}
    page = anchor.get('page') if anchor.get('page') is not None else pdf.get('page')
    resume = dict(view=state['view'], block_id=anchor.get('block_id'), page=page) if row else None
    return dict(cover_url=cover, progress=state['progress'], last_opened_at=paper.last_opened_at,
                resume=resume, cards_ready=0, cards_total=0)
