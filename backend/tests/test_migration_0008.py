"""M7 audit M-2: 0008 must upgrade and roll back on a library that already has Q&A history."""
import json
from pathlib import Path

from alembic import command
from alembic.config import Config

from peruse.db import make_engine


def _insert(conn, table, **values):
    """Insert one row, filling any other NOT NULL column without a default."""
    columns = {row[1]: row for row in conn.exec_driver_sql(f"PRAGMA table_info({table})")}
    for name, (_cid, _n, kind, notnull, default, pk) in columns.items():
        if name in values or not notnull or default is not None:
            continue
        values[name] = ({"JSON": "{}", "INTEGER": 0}.get(kind.upper(), "x"))
    names = list(values)
    conn.exec_driver_sql(
        f"INSERT INTO {table} ({','.join(names)}) VALUES ({','.join('?' * len(names))})",
        tuple(json.dumps(v) if isinstance(v, (dict, list)) else v for v in values.values()))


def test_0008_upgrades_and_rolls_back_with_existing_history(tmp_path):
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "migrations"))
    engine = make_engine(tmp_path)  # foreign_keys=ON, as in the app
    with engine.begin() as conn:
        config.attributes["connection"] = conn
        command.upgrade(config, "0007_reading_state")
        _insert(conn, "papers", id="p1", source="upload", identity="i1", task_id="t0")
        _insert(conn, "tasks", id="t1", paper_id="p1", status="succeeded", progress={},
                last_event_id=0, kind="ask")
        _insert(conn, "f3_threads", id="th1", paper_id="p1", title="t")
        _insert(conn, "f3_messages", id="m1", thread_id="th1", seq=1, role="assistant",
                status="succeeded", action="explain_zh", lang="zh", content="old answer",
                anchors=["b1"], discarded_anchor_count=0, task_id="t1")
        _insert(conn, "f3_jobs", task_id="t1", thread_id="th1", message_id="m1", request={})

        command.upgrade(config, "head")
        assert conn.exec_driver_sql("SELECT cell_anchors FROM f3_messages").scalar_one() is None

        command.downgrade(config, "0007_reading_state")
        columns = [row[1] for row in conn.exec_driver_sql("PRAGMA table_info(f3_messages)")]
        assert "cell_anchors" not in columns
        row = conn.exec_driver_sql("SELECT content, anchors FROM f3_messages WHERE id='m1'").one()
        assert row[0] == "old answer" and json.loads(row[1]) == ["b1"]
        assert conn.exec_driver_sql("SELECT message_id FROM f3_jobs").scalar_one() == "m1"
        assert conn.exec_driver_sql("PRAGMA foreign_key_check").fetchall() == []

        command.upgrade(config, "head")  # and forward again
        assert "cell_anchors" in [row[1] for row in conn.exec_driver_sql("PRAGMA table_info(f3_messages)")]
    engine.dispose()
