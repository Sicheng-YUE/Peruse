"""Privacy-limited metadata for actual model requests."""
import re

from sqlalchemy import Boolean, Integer, String, select
from sqlalchemy.orm import Mapped, Session, mapped_column
from .db import Base, TaskRow, now


class EgressLogRow(Base):
    __tablename__ = 'egress_log'
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    at: Mapped[str] = mapped_column(String)
    paper_id: Mapped[str | None] = mapped_column(String, nullable=True)
    use: Mapped[str] = mapped_column(String)
    card: Mapped[str | None] = mapped_column(String, nullable=True)
    provider: Mapped[str] = mapped_column(String)
    variant: Mapped[str] = mapped_column(String)
    model: Mapped[str] = mapped_column(String)
    thinking: Mapped[bool] = mapped_column(Boolean)
    input_tokens: Mapped[int | None] = mapped_column(Integer, nullable=True)
    cache_hit_tokens: Mapped[int | None] = mapped_column(Integer, nullable=True)
    output_tokens: Mapped[int | None] = mapped_column(Integer, nullable=True)
    outcome: Mapped[str] = mapped_column(String)


FIELDS = ('at', 'paper_id', 'use', 'card', 'provider', 'variant', 'model', 'thinking',
          'input_tokens', 'cache_hit_tokens', 'output_tokens', 'outcome')


def record(store, choice, metadata, usage, outcome):
    def number(*keys):
        for key in keys:
            value = usage.get(key)
            if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 2**63 - 1:
                return value
        return None
    details = usage.get('prompt_tokens_details')
    details = details if isinstance(details, dict) else {}
    hit = number('prompt_cache_hit_tokens')
    cached = details.get('cached_tokens')
    if hit is None and isinstance(cached, int) and not isinstance(cached, bool) and 0 <= cached <= 2**63 - 1:
        hit = cached
    def safe_model(value):
        # Model identifiers may contain org/model, but never persist local absolute paths.
        return "[redacted]" if re.search(r"(?:^|\s)(?:/|~[/\\]|[A-Za-z]:[/\\]|file:)", value) else value

    with store.write() as session:
        session.add(EgressLogRow(at=now(), paper_id=metadata.get('paper_id'), use=metadata['use'],
                                 card=metadata.get('card'), provider=choice.provider, variant=choice.variant,
                                 model=safe_model(choice.model), thinking=choice.thinking,
                                 input_tokens=number('prompt_tokens', 'input_tokens'), cache_hit_tokens=hit,
                                 output_tokens=number('completion_tokens', 'output_tokens'), outcome=outcome))
        task_id = metadata.get('task_id')
        task = session.get(TaskRow, task_id) if task_id else None
        if task is not None and task.status == 'running':
            store._event(session, task, 'performance', phase='provider', card=metadata.get('card'),
                         elapsed_ms=metadata['elapsed_ms'], outcome=outcome,
                         usage={'input_tokens': number('prompt_tokens', 'input_tokens'),
                                'prompt_cache_hit_tokens': hit,
                                'output_tokens': number('completion_tokens', 'output_tokens')})


def recent(store, limit):
    with Session(store.engine) as session:
        rows = session.scalars(select(EgressLogRow).order_by(EgressLogRow.id.desc()).limit(limit)).all()
        return [{field: getattr(row, field) for field in FIELDS} for row in rows]
