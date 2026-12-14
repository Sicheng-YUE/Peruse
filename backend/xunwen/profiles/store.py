from datetime import UTC, datetime, timedelta
from uuid import uuid4

from sqlalchemy import ForeignKey, JSON, select, update
from sqlalchemy.orm import Mapped, Session, mapped_column

from ..db import Base, Store, now
from ..schema import Problem
from .schema import (
    MAX_LIST_ITEMS, PROFILE_FIELDS, SINGLE_FIELDS, Candidate, CandidateBatch, ProfileItem,
    ProfileList, ResearchProfile, text_key,
)


class ProfileRow(Base):
    __tablename__ = "research_profiles"

    id: Mapped[str] = mapped_column(primary_key=True)
    name: Mapped[str]
    details: Mapped[dict] = mapped_column(JSON)
    revision: Mapped[int]
    created_at: Mapped[str]
    updated_at: Mapped[str]


class ActiveRow(Base):
    __tablename__ = "active_research_profile"

    slot: Mapped[int] = mapped_column(primary_key=True)
    profile_id: Mapped[str] = mapped_column(ForeignKey("research_profiles.id", ondelete="CASCADE"))


class BatchRow(Base):
    __tablename__ = "profile_candidate_batches"

    id: Mapped[str] = mapped_column(primary_key=True)
    profile_id: Mapped[str] = mapped_column(ForeignKey("research_profiles.id", ondelete="CASCADE"), index=True)
    expires_at: Mapped[str] = mapped_column(index=True)
    result: Mapped[dict | None] = mapped_column(JSON(none_as_null=True), nullable=True)


def invalid(message):
    return Problem(422, "INVALID_REQUEST", message)


def serialize(row):
    return ResearchProfile(
        id=row.id, name=row.name, revision=row.revision, created_at=row.created_at,
        updated_at=row.updated_at, **row.details,
    )


def get_row(session, profile_id):
    row = session.get(ProfileRow, profile_id)
    if row is None:
        raise Problem(404, "NOT_FOUND", "研究画像不存在")
    return row


def check_revision(row, revision):
    if row.revision != revision:
        raise Problem(409, "PROFILE_REVISION_CONFLICT", "档案已更新，请刷新后重试")


def edit_item(item, previous):
    old = previous.get(item.id)
    if item.id is not None and old is None:
        raise invalid("条目 ID 必须属于该字段")
    manual = old is None or item.value != old.value
    return ProfileItem(
        id=item.id or uuid4().hex,
        value=item.value,
        source="manual" if manual else old.source,
        pinned=item.pinned if item.pinned is not None else manual or old.pinned,
        hidden=item.hidden if item.hidden is not None else old is not None and old.hidden,
    )


def items_in(details, field):
    value = details.get(field)
    if field in SINGLE_FIELDS:
        return [value] if value is not None else []
    return value or []


def adjust_details(payload, details):
    updated = dict(details)
    for field in PROFILE_FIELDS:
        if field not in payload.model_fields_set and field in updated:
            continue
        previous = {item["id"]: ProfileItem.model_validate(item) for item in items_in(details, field)}
        edit = getattr(payload, field)
        if field in SINGLE_FIELDS:
            updated[field] = edit_item(edit, previous).model_dump() if edit else None
            continue
        items = [edit_item(item, previous) for item in edit]
        if len({item.id for item in items}) != len(items):
            raise invalid("条目 ID 不能重复")
        if len({text_key(item.value) for item in items}) != len(items):
            raise invalid("同一字段中存在重复条目")
        updated[field] = [item.model_dump() for item in items]
    if "hidden_sources" in payload.model_fields_set:
        if len(set(payload.hidden_sources)) != len(payload.hidden_sources):
            raise invalid("隐藏来源不能重复")
        updated["hidden_sources"] = payload.hidden_sources
    return updated


def candidate_action(details, field, value):
    items = items_in(details, field)
    for item in items:
        if text_key(item["value"]) == text_key(value):
            return "skip", item["id"], "duplicate"
    if field in SINGLE_FIELDS and items:
        existing = items[0]
        if existing["source"] == "manual" or existing["pinned"]:
            return "skip", existing["id"], "protected"
        return "replace", existing["id"], None
    return "add", None, None


class ProfileStore:
    def __init__(self, store: Store):
        self.store = store

    def list(self):
        current = select(ActiveRow.profile_id).where(ActiveRow.slot == 1).scalar_subquery()
        with Session(self.store.engine) as session:
            results = session.execute(
                select(ProfileRow, current).order_by(ProfileRow.created_at.desc(), ProfileRow.id),
            ).all()
            return ProfileList(
                items=[serialize(row) for row, _ in results],
                active_profile_id=results[0][1] if results else None,
            )

    def get(self, profile_id):
        with Session(self.store.engine) as session:
            return serialize(get_row(session, profile_id))

    def create(self, payload):
        with self.store.write() as session:
            stamp = now()
            row = ProfileRow(id=uuid4().hex, name=payload.name, revision=1, created_at=stamp,
                             updated_at=stamp, details=adjust_details(payload, {"hidden_sources": []}))
            session.add(row)
            session.flush()
            if session.get(ActiveRow, 1) is None:
                session.add(ActiveRow(slot=1, profile_id=row.id))
            return serialize(row)

    def patch(self, profile_id, payload):
        with self.store.write() as session:
            row = get_row(session, profile_id)
            check_revision(row, payload.revision)
            row.details = adjust_details(payload, row.details)
            if payload.name is not None:
                row.name = payload.name
            row.revision += 1
            row.updated_at = now()
            return serialize(row)

    def delete(self, profile_id):
        with self.store.write() as session:
            row = get_row(session, profile_id)
            active = session.get(ActiveRow, 1)
            if active and active.profile_id == row.id:
                fallback = session.scalar(
                    select(ProfileRow.id).where(ProfileRow.id != row.id)
                    .order_by(ProfileRow.created_at.desc(), ProfileRow.id).limit(1),
                )
                if fallback is None:
                    session.delete(active)
                else:
                    active.profile_id = fallback
                session.flush()
            session.delete(row)

    def activate(self, profile_id):
        with self.store.write() as session:
            get_row(session, profile_id)
            active = session.get(ActiveRow, 1)
            if active is None:
                session.add(ActiveRow(slot=1, profile_id=profile_id))
            else:
                active.profile_id = profile_id

    def add_batch(self, profile, channel, source, proposed, notice=None):
        details = profile.model_dump()
        candidates = []
        seen = set()
        for item, evidence in proposed:
            key = item.field, text_key(item.value)
            if key in seen:
                continue
            seen.add(key)
            action, existing_id, reason = candidate_action(details, item.field, item.value)
            candidates.append(Candidate(
                id=uuid4().hex, field=item.field, value=item.value, source=source, action=action,
                existing_item_id=existing_id, reason=reason, evidence=evidence,
            ))
        stamp = now()
        expires_at = (
            (datetime.fromisoformat(stamp).astimezone(UTC) + timedelta(days=1))
            .isoformat(timespec="microseconds").replace("+00:00", "Z")
        )
        result = CandidateBatch(
            id=uuid4().hex, profile_id=profile.id, profile_revision=profile.revision, channel=channel,
            created_at=stamp, expires_at=expires_at, candidates=candidates, notice=notice,
        )
        with self.store.write() as session:
            get_row(session, profile.id)
            session.execute(
                update(BatchRow).where(BatchRow.expires_at <= stamp, BatchRow.result.is_not(None))
                .values(result=None),
            )
            session.add(BatchRow(id=result.id, profile_id=profile.id, expires_at=expires_at,
                                 result=result.model_dump()))
        return result

    def merge(self, profile_id, payload):
        with self.store.write() as session:
            row = get_row(session, profile_id)
            batch = session.get(BatchRow, payload.batch_id)
            if batch is None or batch.profile_id != profile_id:
                raise Problem(404, "NOT_FOUND", "候选批次不存在")
            stamp = now()
            if batch.result is None or batch.expires_at <= stamp:
                raise Problem(409, "CANDIDATE_BATCH_UNAVAILABLE", "候选批次已合入或已过期")
            result = CandidateBatch.model_validate(batch.result)
            check_revision(row, payload.revision)
            check_revision(row, result.profile_revision)
            by_id = {candidate.id: candidate for candidate in result.candidates}
            if len(set(payload.candidate_ids)) != len(payload.candidate_ids):
                raise invalid("候选 ID 不能重复")

            details = dict(row.details)
            singles = set()
            for candidate_id in payload.candidate_ids:
                candidate = by_id.get(candidate_id)
                if candidate is None or candidate.action == "skip":
                    raise invalid("请选择该批次中可合入的候选条目")
                field = candidate.field
                if field in singles:
                    raise invalid("每个单值字段只能选择一个候选条目")
                action, existing_id, _ = candidate_action(details, field, candidate.value)
                if action != candidate.action or existing_id != candidate.existing_item_id:
                    raise invalid("所选候选条目存在冲突")
                item = ProfileItem(
                    id=uuid4().hex, value=candidate.value, source=candidate.source,
                    pinned=candidate.source == "manual", hidden=False,
                ).model_dump()
                if field in SINGLE_FIELDS:
                    singles.add(field)
                    details[field] = item
                else:
                    items = items_in(details, field)
                    if len(items) >= MAX_LIST_ITEMS:
                        raise invalid("合入将超过条目数量上限")
                    details[field] = [*items, item]
            row.details = details
            row.revision += 1
            row.updated_at = stamp
            batch.result = None
            return serialize(row)
