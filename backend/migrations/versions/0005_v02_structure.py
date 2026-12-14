"""Record the last time a paper was opened for reparse priority."""
from alembic import op
import sqlalchemy as sa

revision = '0005_v02_structure'
down_revision = '0004_f3_qa'


def upgrade():
    op.add_column('papers', sa.Column('last_opened_at', sa.String(), nullable=True))
    op.add_column('papers', sa.Column('reparse_needed', sa.Boolean(), nullable=False, server_default=sa.false()))
    op.add_column('papers', sa.Column('structure_version', sa.Integer(), nullable=False, server_default='0'))
    op.execute('UPDATE papers SET reparse_needed = 1')


def downgrade():
    op.drop_column('papers', 'structure_version')
    op.drop_column('papers', 'reparse_needed')
    op.drop_column('papers', 'last_opened_at')
