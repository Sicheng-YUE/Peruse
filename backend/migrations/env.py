from alembic import context

from peruse.db import Base
from peruse import egress_log  # Register M8 metadata table.
from peruse import ask_store, guide_store  # Register feature tables in migration metadata.
from peruse.cards import store as cards_store  # noqa: F401 - register f5_* tables

context.configure(connection=context.config.attributes["connection"], target_metadata=Base.metadata)
with context.begin_transaction():
    context.run_migrations()
