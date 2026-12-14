from alembic import context

from xunwen.db import Base
from xunwen import egress_log  # Register M8 metadata table.
from xunwen import ask_store, guide_store  # Register feature tables in migration metadata.
from xunwen.cards import store as cards_store  # noqa: F401 - register f5_* tables

context.configure(connection=context.config.attributes["connection"], target_metadata=Base.metadata)
with context.begin_transaction():
    context.run_migrations()
