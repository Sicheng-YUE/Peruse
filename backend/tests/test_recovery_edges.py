import logging
from pathlib import Path
from unittest.mock import Mock

import pytest

from peruse import parse_process, parse_recovery, worker as worker_module
from peruse.arxiv import Arxiv
from peruse.config import Settings
from peruse.migrate import migrate
from peruse.parse_process import WatchedDoclingParser
from peruse.parse_recovery import RecoveryError, process_info, warn_unrecorded_work
from peruse.schema import Metadata, Problem
from peruse.worker import Worker


@pytest.mark.parametrize('contents', ['', '123 (partial)', '123 (x) R 1 2'])
def test_partial_proc_stat_is_safe(monkeypatch, contents):
    monkeypatch.setattr(Path, 'read_text', lambda *args, **kwargs: contents)
    assert process_info(123) is None


def test_unrecorded_temporary_directories_warn_and_remain(tmp_path, caplog):
    work = tmp_path / 'papers' / ('a' * 32) / 'tmp-parse-orphan'
    work.mkdir(parents=True)
    (work / 'data').write_text('preserve')
    with caplog.at_level(logging.WARNING):
        warn_unrecorded_work(tmp_path)
    assert 'tmp-parse-orphan' in caplog.text
    assert (work / 'data').read_text() == 'preserve'


def test_original_error_survives_failed_cleanup(tmp_path, monkeypatch):
    paper = tmp_path / 'papers' / ('a' * 32)
    paper.mkdir(parents=True)
    viewer = paper / 'viewer.pdf'
    calls = 0
    def recover(_):
        nonlocal calls
        calls += 1
        if calls > 1:
            raise RecoveryError('cleanup failure')
    monkeypatch.setattr(parse_process, 'recover_parse', recover)
    monkeypatch.setattr(parse_process, 'boot_id', lambda: 'boot')
    monkeypatch.setattr(parse_process.subprocess, 'Popen', Mock(side_effect=ValueError('original failure')))
    with pytest.raises(ValueError, match='original failure'):
        WatchedDoclingParser(1).parse('a' * 32, 'pdf', viewer, viewer, Metadata(title='Test'))


def test_recovery_failure_is_bounded_and_fails_claimed_tasks(tmp_path, monkeypatch, caplog):
    settings = Settings(data_dir=tmp_path)
    migrate(settings)
    worker = Worker(settings, Mock(), Arxiv(tmp_path))
    recover = Mock(side_effect=RecoveryError('unrecoverable'))
    monkeypatch.setattr(worker_module, 'recover_parse', recover)
    monkeypatch.setattr(worker_module.time, 'sleep', lambda _: None)
    with caplog.at_level(logging.ERROR):
        assert not worker.recover()
    assert recover.call_count == 3
    assert 'imports blocked' in caplog.text
    worker.store.claim = Mock(return_value=('task', Mock()))
    worker.store.finish = Mock()
    assert worker.run_one()
    assert worker.store.finish.call_args.kwargs['error'].code == 'PARSE_RECOVERY_FAILED'
