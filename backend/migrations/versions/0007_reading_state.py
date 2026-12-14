"""Persist reading position independently of the parsed document."""
from alembic import op
import sqlalchemy as sa

revision = '0007_reading_state'
down_revision = '0006_v02_cards'

def upgrade():
    op.create_table('reading_states',
        sa.Column('paper_id', sa.String(), sa.ForeignKey('papers.id'), primary_key=True),
        sa.Column('data', sa.JSON(), nullable=False),
        sa.Column('client_ts', sa.BigInteger(), nullable=False))

def downgrade():
    op.drop_table('reading_states')
