"""Persist research profiles and reviewed import candidates."""

import sqlalchemy as sa
from alembic import op

revision = "0003_profiles"
down_revision = "0003_f2_guides"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "research_profiles",
        sa.Column("id", sa.String(), primary_key=True),
        sa.Column("name", sa.String(), nullable=False),
        sa.Column("details", sa.JSON(), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.String(), nullable=False),
        sa.Column("updated_at", sa.String(), nullable=False),
    )
    op.create_table(
        "active_research_profile",
        sa.Column("slot", sa.Integer(), primary_key=True),
        sa.Column("profile_id", sa.String(), sa.ForeignKey("research_profiles.id", ondelete="CASCADE"),
                  nullable=False),
        sa.CheckConstraint("slot = 1"),
    )
    op.create_table(
        "profile_candidate_batches",
        sa.Column("id", sa.String(), primary_key=True),
        sa.Column("profile_id", sa.String(), sa.ForeignKey("research_profiles.id", ondelete="CASCADE"),
                  nullable=False),
        sa.Column("expires_at", sa.String(), nullable=False),
        sa.Column("result", sa.JSON(none_as_null=True), nullable=True),
    )
    op.create_index("ix_profile_candidate_batches_profile_id", "profile_candidate_batches", ["profile_id"])
    op.create_index("ix_profile_candidate_batches_expires_at", "profile_candidate_batches", ["expires_at"])


def downgrade():
    op.drop_table("profile_candidate_batches")
    op.drop_table("active_research_profile")
    op.drop_table("research_profiles")
