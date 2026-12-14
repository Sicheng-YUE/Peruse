"""Index arXiv papers by base and version, preserving prior snapshots."""

import re

from alembic import op
import sqlalchemy as sa

revision = "0002_arxiv_versions"
down_revision = "0001_imports"
VERSION = re.compile(r"(.+?)(?:v([1-9][0-9]*))?$")


def upgrade():
    for name in ("arxiv_base", "arxiv_requested_version", "arxiv_resolved_version"):
        op.add_column("papers", sa.Column(name, sa.String(), nullable=True))
    connection = op.get_bind()
    records = connection.execute(sa.text("""
        SELECT id, arxiv_input, arxiv_resolved FROM papers WHERE source = 'arxiv'
    """)).mappings().all()
    for record in records:
        requested = VERSION.fullmatch(record["arxiv_input"] or "")
        resolved = VERSION.fullmatch(record["arxiv_resolved"] or "")
        connection.execute(sa.text("""
            UPDATE papers SET arxiv_base = :base, arxiv_requested_version = :requested,
                arxiv_resolved_version = :resolved
            WHERE id = :id
        """), {
            "id": record["id"],
            "base": requested[1] if requested else resolved[1] if resolved else None,
            "requested": requested[2] if requested else None,
            "resolved": resolved[2] if resolved else None,
        })
    op.create_index("ix_papers_arxiv_base", "papers", ["arxiv_base"])


def downgrade():
    op.drop_index("ix_papers_arxiv_base", table_name="papers")
    for name in ("arxiv_resolved_version", "arxiv_requested_version", "arxiv_base"):
        op.drop_column("papers", name)
