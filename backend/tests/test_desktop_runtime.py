import sqlite3
import socket
from contextlib import closing

import pytest

from peruse.desktop_server import bind
from peruse.legacy import copy_library


def test_port_conflict_and_retained_socket():
    with bind(0, False) as first, bind(first.getsockname()[1], True) as second:
        assert first.getsockname()[1] != second.getsockname()[1]
        with socket.create_connection(first.getsockname()), socket.create_connection(second.getsockname()):
            pass


def test_old_library_is_copied_without_credentials_or_overwrite(tmp_path):
    source, dest = tmp_path / "旧书库", tmp_path / "new"
    (source / "papers").mkdir(parents=True)
    with closing(sqlite3.connect(source / "xunwen.sqlite3")) as db:
        db.execute("CREATE TABLE check_copy(id INTEGER)")
    (source / "papers" / "marker").write_text("unchanged")
    (source / "secrets.env").touch()
    copy_library(source, dest)
    assert (dest / "peruse.sqlite3").is_file()
    assert not (dest / "secrets.env").exists()
    (dest / "papers" / "marker").write_text("second")
    with pytest.raises(FileExistsError):
        copy_library(source, dest)
    assert (source / "papers" / "marker").read_text() == "unchanged"
    assert (dest / "papers" / "marker").read_text() == "second"
