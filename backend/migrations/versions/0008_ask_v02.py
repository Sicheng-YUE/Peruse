"""v0.2 M7: validated table-cell anchors on selection-QA answers."""
from alembic import op
import sqlalchemy as sa

revision = '0008_ask_v02'
down_revision = '0007_reading_state'


def upgrade():
    op.add_column('f3_messages', sa.Column('cell_anchors', sa.JSON(), nullable=True))


def downgrade():
    # Native DROP COLUMN: a batch rebuild would DROP TABLE f3_messages while
    # f3_jobs rows still reference it (foreign_keys=ON) and fail on a real library.
    op.drop_column('f3_messages', 'cell_anchors')
