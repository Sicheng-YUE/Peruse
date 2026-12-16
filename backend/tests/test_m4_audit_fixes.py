import io
import json
import os
from pathlib import Path
import socket
import sys
import time
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from fastapi.testclient import TestClient
from pypdf import PdfWriter
from peruse.api import create_app
from peruse.arxiv import Arxiv
from peruse.cards.prompts import PROMPT_VERSION
from peruse.cards.schema import CARD_SCHEMA
from peruse.cards.store import CardResultRow, CardRunRow
from peruse.config import Settings
from peruse.db import TaskRow, now
from peruse.migrate import migrate, make_engine
from peruse.schema import NormalizedPaperDoc, PaperBlock, ViewerAsset
from peruse.worker import Worker


def test_single_migration_head_and_upgrade_from_m2(tmp_path):
    config = Config()
    config.set_main_option('script_location', str(Path(__file__).resolve().parents[1] / 'migrations'))
    assert ScriptDirectory.from_config(config).get_heads() == ['0009_egress_log']
    engine = make_engine(tmp_path)
    with engine.begin() as conn:
        config.attributes['connection'] = conn
        command.upgrade(config, '0006_v02_cards')
        assert conn.exec_driver_sql('SELECT version_num FROM alembic_version').scalar_one() == '0006_v02_cards'
        command.upgrade(config, 'head')
        assert conn.exec_driver_sql('SELECT version_num FROM alembic_version').scalar_one() == '0009_egress_log'
        assert conn.exec_driver_sql("SELECT name FROM sqlite_master WHERE name='reading_states'").scalar_one() == 'reading_states'
    engine.dispose()


def test_reading_bounds_and_source_card_counts(tmp_path):
    settings = Settings(data_dir=tmp_path)
    migrate(settings)
    class Parser:
        def parse(self, paper_id, source, original, viewer, metadata):
            return NormalizedPaperDoc(schema_version=2, paper_id=paper_id, source_type=source,
                metadata=metadata, viewer_asset=ViewerAsset(url='/viewer'), blocks=[
                    PaperBlock(block_id=str(i), type='paragraph', section_path=[], heading_level=None,
                               markdown_latex='body', page=1, role='body') for i in range(3)])
    writer = PdfWriter(); writer.add_blank_page(width=612, height=792)
    payload = io.BytesIO(); writer.write(payload)
    worker = Worker(settings, Parser(), Arxiv(tmp_path))
    with TestClient(create_app(settings), base_url='http://127.0.0.1:8000') as client:
        paper = client.post('/api/papers', files={'file': ('test.pdf', payload.getvalue())}).json()['paper_id']
        assert worker.run_one()
        url = f'/api/papers/{paper}/reading-state'
        state = client.put(url, json={'client_ts': 10, 'max_block_index': 2}).json()
        assert state['progress'] == 2 / 3
        for bad in (4, 10**9):
            assert client.put(url, json={'client_ts': 11, 'max_block_index': bad}).status_code == 422
        for bad in (int(time.time() * 1000) + 600_000, 2**63, 10**30):
            assert client.put(url, json={'client_ts': bad, 'view': 'deepread'}).status_code == 422
        assert client.put(url, json={'client_ts': 9, 'view': 'deepread'}).json() == state
        equal = client.put(url, json={'client_ts': 10, 'view': 'deepread', 'left_mode': 'pdf', 'pdf': {'page': 7, 'zoom': 1.5}}).json()
        assert equal['view'] == 'deepread'
        assert client.put(url, json={'client_ts': 11, 'max_block_index': 3}).json()['progress'] == 1
        assert client.get(f'/api/papers/{paper}').json()['shelf']['resume']['page'] == 7
        from test_shelf_cards_view_v02 import add_run
        version = state['doc_version']
        add_run(worker, worker.guides.adapter, paper, version, key='blueprint', lang='zh', status='ready', task_id='card-a', stamp='2025-01-01')
        add_run(worker, worker.guides.adapter, paper, version, key='blueprint', lang='zh', status='failed', task_id='card-b', stamp='2025-01-02', selector='other-selector')
        assert client.get(f'/api/papers/{paper}').json()['shelf']['cards_ready'] == 1
        add_run(worker, worker.guides.adapter, paper, version, key='blueprint', lang='zh', status='failed', task_id='card-c', stamp='2025-01-03')
        assert client.get(f'/api/papers/{paper}').json()['shelf']['cards_ready'] == 0
        structure_dir = tmp_path / 'papers' / paper / 'structures' / version / '1'
        (structure_dir / 'structure.json').write_text('{"figures":null}', encoding='utf-8')
        assert client.get('/api/papers').status_code == 200


def test_launcher_with_broken_proxy_and_instance_reuse(tmp_path, monkeypatch):
    from peruse import launcher
    monkeypatch.setenv('XDG_STATE_HOME', str(tmp_path / 'state'))
    monkeypatch.setenv('PERUSE_DATA_DIR', str(tmp_path / 'data'))
    monkeypatch.setenv('PERUSE_SECRETS_FILE', str(tmp_path / 'no-secrets'))
    for name in ('http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY'):
        monkeypatch.setenv(name, 'http://127.0.0.1:1')
    monkeypatch.delenv('no_proxy', raising=False)
    monkeypatch.delenv('NO_PROXY', raising=False)
    frontend = tmp_path / 'frontend'; frontend.mkdir(); (frontend / 'index.html').write_text('test')
    settings = Settings(data_dir=tmp_path / 'data', frontend=frontend)
    monkeypatch.setattr(launcher.Settings, 'from_env', lambda: settings)
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0)); port = sock.getsockname()[1]
    assert port not in launcher.SKIP
    path = tmp_path / 'state' / 'peruse' / 'instance.json'
    try:
        monkeypatch.setattr(sys, 'argv', ['peruse', '--port', str(port), '--no-browser'])
        launcher.main()
        first = json.loads(path.read_text())
        assert launcher.health(first['port'])['instance_id'] == first['instance_id']
        launcher.main()
        assert json.loads(path.read_text()) == first
        assert path.stat().st_mode & 0o777 == 0o600
        monkeypatch.setattr(sys, 'argv', ['peruse', 'stop'])
        launcher.main()
        assert not path.exists()
    finally:
        if path.exists():
            try:
                os.kill(json.loads(path.read_text())['pid'], 15)
            except ProcessLookupError:
                pass


def test_launcher_sets_worker_cutoff_before_api_start(tmp_path, monkeypatch):
    from unittest.mock import Mock
    import uvicorn
    import peruse.db as db
    import peruse.launcher as launcher
    import peruse.migrate as migrations

    monkeypatch.setenv('PERUSE_DATA_DIR', str(tmp_path))
    monkeypatch.setattr(migrations, 'migrate', lambda _settings: None)
    marker = '2026-12-12T00:00:00.123456Z'
    monkeypatch.setattr(db, 'now', lambda: marker)
    child = Mock()
    child.stdout = io.BytesIO()
    child.poll.return_value = None
    spawn = Mock(return_value=child)
    def running(**kwargs):
        assert spawn.called
        assert kwargs["sockets"][0].getsockname()[1] > 0

    run_server = Mock(side_effect=running)
    monkeypatch.setattr(launcher.subprocess, 'Popen', spawn)
    monkeypatch.setattr(uvicorn.Server, 'run', run_server)
    launcher.serve(0, 'isolated-fixture-instance')
    assert spawn.call_args.kwargs['env']['PERUSE_WORKER_STARTUP_CUTOFF'] == marker
    assert spawn.call_args.args[0][-1] == 'peruse.worker'
    assert run_server.call_count == 1
    child.stdin.close.assert_called_once()
    child.wait.assert_called_once()
