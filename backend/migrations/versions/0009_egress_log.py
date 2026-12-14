"""Store metadata for model calls without request or response content."""
from alembic import op
import sqlalchemy as sa

revision = '0009_egress_log'
down_revision = '0008_ask_v02'


def upgrade():
    op.create_table('egress_log',
        sa.Column('id', sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column('at', sa.String(), nullable=False),
        sa.Column('paper_id', sa.String(), nullable=True),
        sa.Column('use', sa.String(), nullable=False),
        sa.Column('card', sa.String(), nullable=True),
        sa.Column('provider', sa.String(), nullable=False),
        sa.Column('variant', sa.String(), nullable=False),
        sa.Column('model', sa.String(), nullable=False),
        sa.Column('thinking', sa.Boolean(), nullable=False),
        sa.Column('input_tokens', sa.Integer(), nullable=True),
        sa.Column('cache_hit_tokens', sa.Integer(), nullable=True),
        sa.Column('output_tokens', sa.Integer(), nullable=True),
        sa.Column('outcome', sa.String(), nullable=False))


def downgrade():
    op.drop_table('egress_log')
