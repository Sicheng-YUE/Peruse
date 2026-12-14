"""Persist F2 settings, templates, jobs and guide results."""

from alembic import op
import sqlalchemy as sa

revision = "0003_f2_guides"
down_revision = "0002_arxiv_versions"


def upgrade():
    op.add_column("tasks", sa.Column("kind", sa.String(), server_default="import", nullable=False))
    op.create_table(
        "f2_settings",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("value", sa.JSON(), nullable=False),
    )
    op.create_table(
        "f2_templates",
        sa.Column("paper_id", sa.String(), sa.ForeignKey("papers.id"), primary_key=True),
        sa.Column("override", sa.String(), nullable=True),
        sa.Column("epoch", sa.Integer(), nullable=False),
        sa.Column("classified_version", sa.String(), nullable=True),
        sa.Column("auto", sa.String(), nullable=True),
        sa.Column("confidence", sa.Float(), nullable=True),
    )
    op.create_table(
        "f2_jobs",
        sa.Column("task_id", sa.String(), sa.ForeignKey("tasks.id"), primary_key=True),
        sa.Column("fingerprint", sa.String(), nullable=False),
        sa.Column("request", sa.JSON(), nullable=False),
        sa.Column("internal", sa.Boolean(), nullable=False),
    )
    op.create_index("ix_f2_jobs_fingerprint", "f2_jobs", ["fingerprint"])
    op.create_table(
        "f2_guides",
        sa.Column("key", sa.String(), primary_key=True),
        sa.Column("paper_id", sa.String(), sa.ForeignKey("papers.id"), nullable=False),
        sa.Column("doc_version", sa.String(), nullable=False),
        sa.Column("selector", sa.String(), nullable=False),
        sa.Column("epoch", sa.Integer(), nullable=False),
        sa.Column("dependency_key", sa.String(), nullable=True),
        sa.Column("dependency_stamp", sa.String(), nullable=True),
        sa.Column("result", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.String(), nullable=False),
    )
    op.create_index("ix_f2_guides_lookup", "f2_guides", ["paper_id", "selector", "created_at"])


def downgrade():
    for name in ("f2_guides", "f2_jobs", "f2_templates", "f2_settings"):
        op.drop_table(name)
    op.drop_column("tasks", "kind")
