"""Persist F3 question-answer threads, messages and jobs."""

from alembic import op
import sqlalchemy as sa

revision = "0004_f3_qa"
down_revision = "0003_profiles"


def upgrade():
    op.create_table(
        "f3_threads",
        sa.Column("id", sa.String(), primary_key=True),
        sa.Column("paper_id", sa.String(), sa.ForeignKey("papers.id"), nullable=False),
        sa.Column("title", sa.String(), nullable=False),
        sa.Column("created_at", sa.String(), nullable=False),
        sa.Column("updated_at", sa.String(), nullable=False),
    )
    op.create_index("ix_f3_threads_paper", "f3_threads", ["paper_id", "updated_at"])
    op.create_table(
        "f3_messages",
        sa.Column("id", sa.String(), primary_key=True),
        sa.Column("thread_id", sa.String(), sa.ForeignKey("f3_threads.id"), nullable=False),
        sa.Column("seq", sa.Integer(), nullable=False),
        sa.Column("role", sa.String(), nullable=False),
        sa.Column("status", sa.String(), nullable=False),
        sa.Column("action", sa.String(), nullable=False),
        sa.Column("lang", sa.String(), nullable=False),
        sa.Column("question", sa.String(), nullable=True),
        sa.Column("selection", sa.JSON(), nullable=True),
        sa.Column("mapped_block_ids", sa.JSON(), nullable=True),
        sa.Column("mapping", sa.String(), nullable=True),
        sa.Column("content", sa.String(), nullable=True),
        sa.Column("anchors", sa.JSON(), nullable=True),
        sa.Column("discarded_anchor_count", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("error", sa.JSON(), nullable=True),
        sa.Column("task_id", sa.String(), nullable=True),
        sa.Column("created_at", sa.String(), nullable=False),
        sa.Column("updated_at", sa.String(), nullable=False),
    )
    op.create_index("ix_f3_messages_thread", "f3_messages", ["thread_id", "seq"])
    op.create_table(
        "f3_jobs",
        sa.Column("task_id", sa.String(), sa.ForeignKey("tasks.id"), primary_key=True),
        sa.Column("thread_id", sa.String(), sa.ForeignKey("f3_threads.id"), nullable=False),
        sa.Column("message_id", sa.String(), sa.ForeignKey("f3_messages.id"), nullable=False),
        sa.Column("request", sa.JSON(), nullable=False),
    )


def downgrade():
    for name in ("f3_jobs", "f3_messages", "f3_threads"):
        op.drop_table(name)
