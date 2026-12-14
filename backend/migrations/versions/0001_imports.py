"""Create the F1 library, durable task queue and SSE event log."""

from alembic import op
import sqlalchemy as sa

revision = "0001_imports"
down_revision = None


def upgrade():
    op.create_table(
        "papers",
        sa.Column("id", sa.String(), primary_key=True),
        sa.Column("source", sa.String(), nullable=False),
        sa.Column("identity", sa.String(), nullable=False, unique=True),
        sa.Column("arxiv_input", sa.String()),
        sa.Column("arxiv_resolved", sa.String()),
        sa.Column("details", sa.JSON(), nullable=False),
        sa.Column("task_id", sa.String(), nullable=False),
        sa.Column("created_at", sa.String(), nullable=False),
        sa.Column("updated_at", sa.String(), nullable=False),
    )
    op.create_index("ix_papers_arxiv_resolved", "papers", ["arxiv_resolved"])
    op.create_table(
        "tasks",
        sa.Column("id", sa.String(), primary_key=True),
        sa.Column("paper_id", sa.String(), sa.ForeignKey("papers.id"), nullable=False),
        sa.Column("previous_id", sa.String(), sa.ForeignKey("tasks.id"), unique=True),
        sa.Column("status", sa.String(), nullable=False),
        sa.Column("progress", sa.JSON(), nullable=False),
        sa.Column("error", sa.JSON()),
        sa.Column("last_event_id", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.String(), nullable=False),
        sa.Column("updated_at", sa.String(), nullable=False),
    )
    op.create_index("ix_tasks_paper_id", "tasks", ["paper_id"])
    op.create_index("ix_tasks_status", "tasks", ["status"])
    op.create_table(
        "task_events",
        sa.Column("task_id", sa.String(), sa.ForeignKey("tasks.id"), primary_key=True),
        sa.Column("number", sa.Integer(), primary_key=True),
        sa.Column("name", sa.String(), nullable=False),
        sa.Column("data", sa.JSON(), nullable=False),
    )


def downgrade():
    op.drop_table("task_events")
    op.drop_table("tasks")
    op.drop_table("papers")
