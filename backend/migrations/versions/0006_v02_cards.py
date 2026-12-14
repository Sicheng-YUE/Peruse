"""Persist v0.2 card results, card runs, prefix plans and batch jobs."""

from alembic import op
import sqlalchemy as sa

revision = "0006_v02_cards"
down_revision = "0005_v02_structure"


def upgrade():
    op.create_table(
        "f5_prefix_plans",
        sa.Column("key", sa.String(), primary_key=True),
        sa.Column("doc_version", sa.String(), nullable=False),
        sa.Column("provider", sa.String(), nullable=False),
        sa.Column("variant", sa.String(), nullable=False),
        sa.Column("model", sa.String(), nullable=False),
        sa.Column("thinking", sa.Boolean(), nullable=False),
        sa.Column("prefix", sa.Text(), nullable=False),
        sa.Column("plan", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.String(), nullable=False),
    )
    op.create_table(
        "f5_card_jobs",
        sa.Column("task_id", sa.String(), sa.ForeignKey("tasks.id"), primary_key=True),
        sa.Column("request", sa.JSON(), nullable=False),
    )
    op.create_table(
        "f5_card_runs",
        sa.Column("task_id", sa.String(), sa.ForeignKey("tasks.id"), primary_key=True),
        sa.Column("card_key", sa.String(), primary_key=True),
        sa.Column("paper_id", sa.String(), sa.ForeignKey("papers.id"), nullable=False),
        sa.Column("doc_version", sa.String(), nullable=False),
        sa.Column("selector", sa.String(), nullable=False),
        sa.Column("status", sa.String(), nullable=False),
        sa.Column("error", sa.JSON(), nullable=True),
        sa.Column("created_at", sa.String(), nullable=False),
        sa.Column("started_at", sa.String(), nullable=True),
        sa.Column("finished_at", sa.String(), nullable=True),
    )
    op.create_index("ix_f5_card_runs_lookup", "f5_card_runs", ["paper_id", "selector", "status"])
    op.create_index("ix_f5_card_runs_status", "f5_card_runs", ["status"])
    op.create_table(
        "f5_card_usage",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column("task_id", sa.String(), sa.ForeignKey("tasks.id"), nullable=False),
        sa.Column("card_key", sa.String(), nullable=False),
        sa.Column("attempt", sa.Integer(), nullable=False),
        sa.Column("provider", sa.String(), nullable=False),
        sa.Column("variant", sa.String(), nullable=False),
        sa.Column("model", sa.String(), nullable=False),
        sa.Column("thinking", sa.Boolean(), nullable=False),
        sa.Column("input_tokens", sa.Integer(), nullable=True),
        sa.Column("cache_hit_tokens", sa.Integer(), nullable=True),
        sa.Column("cache_miss_tokens", sa.Integer(), nullable=True),
        sa.Column("output_tokens", sa.Integer(), nullable=True),
        sa.Column("created_at", sa.String(), nullable=False),
    )
    op.create_index("ix_f5_card_usage_task", "f5_card_usage", ["task_id", "card_key"])
    op.create_table(
        "f5_card_results",
        sa.Column("key", sa.String(), primary_key=True),
        sa.Column("paper_id", sa.String(), sa.ForeignKey("papers.id"), nullable=False),
        sa.Column("doc_version", sa.String(), nullable=False),
        sa.Column("card_key", sa.String(), nullable=False),
        sa.Column("card_schema", sa.Integer(), nullable=False),
        sa.Column("structure_schema", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("structure_version", sa.String(), nullable=True),
        sa.Column("prompt_version", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("template", sa.String(), nullable=False),
        sa.Column("lang", sa.String(), nullable=False),
        sa.Column("provider", sa.String(), nullable=False),
        sa.Column("variant", sa.String(), nullable=False),
        sa.Column("model", sa.String(), nullable=False),
        sa.Column("thinking", sa.Boolean(), nullable=False),
        sa.Column("profile_key", sa.String(), nullable=True),
        sa.Column("selector", sa.String(), nullable=False),
        sa.Column("result", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.String(), nullable=False),
    )
    op.create_index("ix_f5_card_results_lookup", "f5_card_results",
                    ["paper_id", "card_key", "doc_version"])


def downgrade():
    for name in ("f5_card_results", "f5_card_usage", "f5_card_runs", "f5_card_jobs",
                 "f5_prefix_plans"):
        op.drop_table(name)
