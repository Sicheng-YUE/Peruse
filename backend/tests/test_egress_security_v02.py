from test_cards import service
import io
from pathlib import Path
import httpx
from fastapi.testclient import TestClient
from pypdf import PdfWriter
from peruse.api import create_app
from peruse.arxiv import Arxiv
from peruse.config import Settings
from peruse.migrate import migrate
from peruse.providers import NoSecrets, ProviderAdapter, Secrets
from peruse.schema import NormalizedPaperDoc, PaperBlock, ViewerAsset
from peruse.worker import Worker


class Parser:
    def parse(self, paper_id, source, original, viewer, metadata):
        return NormalizedPaperDoc(schema_version=2, paper_id=paper_id, source_type=source, metadata=metadata,
            viewer_asset=ViewerAsset(url='/viewer'), blocks=[PaperBlock(block_id='b', type='paragraph', section_path=[], heading_level=None, markdown_latex='Test', page=1, role='body')])


def make_pdf(pages):
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=612, height=792)
    data = io.BytesIO(); writer.write(data)
    return data.getvalue()


def test_nondefault_data_never_reads_global_credentials_and_imports_do_not_send(tmp_path, monkeypatch):
    monkeypatch.delenv('PERUSE_SECRETS_FILE', raising=False)
    monkeypatch.delenv('PERUSE_CONFIG_DIR', raising=False)
    home = tmp_path / 'fake-home'; home.mkdir()
    monkeypatch.setattr(Path, 'home', lambda: home)
    global_path = home / '.config/peruse/secrets.env'
    calls = []
    def network(request):
        calls.append(request)
        raise AssertionError('model request was not authorized')
    settings = Settings(data_dir=tmp_path / 'isolated')
    migrate(settings)
    adapter = ProviderAdapter(data_dir=settings.data_dir, transport=httpx.MockTransport(network))
    assert isinstance(adapter.secrets, NoSecrets)
    original_open = __import__('os').open
    def check_open(path, *args, **kwargs):
        assert Path(path) != global_path
        return original_open(path, *args, **kwargs)
    monkeypatch.setattr('os.open', check_open)
    worker = Worker(settings, Parser(), Arxiv(settings.data_dir), adapter)
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:8000') as client:
        for pages in (1, 2):
            assert client.post('/api/papers', files={'file': ('test.pdf', make_pdf(pages))}).status_code == 202
            assert worker.run_one()
        assert worker.run_one() is False
        assert calls == []


def test_explicit_credentials_still_require_data_directory_consent(tmp_path, monkeypatch):
    path = tmp_path / 'explicit.env'
    path.write_text('PERUSE_DEEPSEEK_DEFAULT_API_KEY=fake-test-token\n'); path.chmod(0o600)
    monkeypatch.setenv('PERUSE_SECRETS_FILE', str(path))
    calls = []
    def network(request):
        calls.append(request)
        return httpx.Response(200, text='data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n')
    settings = Settings(data_dir=tmp_path / 'isolated')
    migrate(settings)
    adapter = ProviderAdapter(data_dir=settings.data_dir, transport=httpx.MockTransport(network))
    worker = Worker(settings, Parser(), Arxiv(settings.data_dir), adapter)
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:8000') as client:
        for pages in (1, 2):
            assert client.post('/api/papers', files={'file': ('test.pdf', make_pdf(pages))}).status_code == 202
            assert worker.run_one()
        assert worker.run_one() is False
        assert calls == []
        choice = adapter.choose('deepseek')
        try:
            with adapter.open_deltas(choice, [{'role': 'user', 'content': 'paper'}]):
                raise AssertionError('gate should reject before yielding')
        except Exception as exc:
            assert getattr(getattr(exc, 'error', None), 'code', None) == 'EGRESS_NOT_ACKNOWLEDGED'
        assert calls == []
        assert client.put('/api/settings/egress-ack', json={'provider':'deepseek','variant':'default','scopes':['paper']}).status_code == 200
        with adapter.open_deltas(choice, [{'role': 'user', 'content': 'paper'}]) as (stream, _):
            assert ''.join(piece for piece, _ in stream) == 'OK'
        assert len(calls) == 1
        with adapter.open_deltas(choice, [{'role': 'user', 'content': 'paper'}]) as (stream, _):
            assert client.request('DELETE', '/api/settings/egress-ack', json={'provider':'deepseek','variant':'default','scopes':['paper']}).status_code == 200
            try:
                list(stream)
                raise AssertionError('revocation before first byte must block the request')
            except Exception as exc:
                assert getattr(getattr(exc, 'error', None), 'code', None) == 'EGRESS_NOT_ACKNOWLEDGED'
        assert len(calls) == 1
        try:
            with adapter.open_deltas(choice, [{'role': 'user', 'content': 'paper'}]):
                raise AssertionError('revocation should block')
        except Exception as exc:
            assert getattr(getattr(exc, 'error', None), 'code', None) == 'EGRESS_NOT_ACKNOWLEDGED'
        assert len(calls) == 1


def test_all_content_paths_block_before_network_and_classification_degrades(tmp_path, monkeypatch):
    path = tmp_path / 'explicit.env'
    path.write_text('PERUSE_DEEPSEEK_DEFAULT_API_KEY=fake-test-token\n'); path.chmod(0o600)
    monkeypatch.setenv('PERUSE_SECRETS_FILE', str(path))
    calls = []
    def network(request):
        calls.append(request)
        raise AssertionError('network must not be reached')
    settings = Settings(data_dir=tmp_path / 'data')
    migrate(settings)
    adapter = ProviderAdapter(transport=httpx.MockTransport(network))
    worker = Worker(settings, Parser(), Arxiv(settings.data_dir), adapter)
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:8000') as client:
        paper = client.post('/api/papers', files={'file': ('test.pdf', make_pdf(1))}).json()['paper_id']
        assert worker.run_one()
        assert worker.run_one() is False
        template = client.get(f'/api/papers/{paper}/template')
        assert template.status_code == 200 and template.json()['template'] is None
        assert client.put(f'/api/papers/{paper}/template', json={'template': 'cs_ai'}).status_code == 200
        view = client.get(f'/api/papers/{paper}/cards').json()
        assert view['auto_generate'] is False
        card = client.post(f'/api/papers/{paper}/cards', json={'cards': ['blueprint']})
        assert card.status_code == 409 and card.json()['error']['code'] == 'EGRESS_NOT_ACKNOWLEDGED'
        ask = client.post(f'/api/papers/{paper}/ask', json={'action': 'explain_zh', 'selection': {'page': 1, 'text': 'Test', 'rects': []}})
        assert ask.status_code == 409 and ask.json()['error']['code'] == 'EGRESS_NOT_ACKNOWLEDGED'
        guide = client.post(f'/api/papers/{paper}/guides', json={'pass': 1})
        assert guide.status_code == 409 and guide.json()['error']['code'] == 'EGRESS_NOT_ACKNOWLEDGED'
        profile = client.post('/api/profiles', json={'name': 'test'}).json()['id']
        text = '我正在研究合成传感器信号的时序分类，希望了解用小样本评估不同特征提取方法的稳健性，并比较其计算成本与泛化表现。'
        extract = client.post(f'/api/profiles/{profile}/import/text', json={'text': text})
        assert extract.status_code == 409 and extract.json()['error']['code'] == 'EGRESS_NOT_ACKNOWLEDGED'
        assert calls == []


def test_dev_requires_explicit_secrets_source(tmp_path, monkeypatch):
    monkeypatch.delenv('PERUSE_SECRETS_FILE', raising=False)
    monkeypatch.delenv('PERUSE_CONFIG_DIR', raising=False)
    monkeypatch.setenv('PERUSE_DEV', '1')
    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    default_data = tmp_path / '.local/share/peruse'
    adapter = ProviderAdapter(data_dir=default_data)
    assert isinstance(adapter.secrets, NoSecrets)
    assert adapter.secret_write is False
    config = tmp_path / 'explicit-config'
    monkeypatch.setenv('PERUSE_CONFIG_DIR', str(config))
    configured = ProviderAdapter(data_dir=default_data)
    assert isinstance(configured.secrets, Secrets)
    assert configured.secrets.path == config / 'secrets.env'


def test_connectivity_check_is_explicit_and_sends_only_fixed_prompt(tmp_path, monkeypatch):
    path = tmp_path / 'explicit.env'
    path.write_text('PERUSE_DEEPSEEK_DEFAULT_API_KEY=fake-test-token\n'); path.chmod(0o600)
    monkeypatch.setenv('PERUSE_SECRETS_FILE', str(path))
    requests = []
    def network(request):
        import json
        requests.append(json.loads(request.content))
        return httpx.Response(200, text='data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n')
    settings = Settings(data_dir=tmp_path / 'data')
    migrate(settings)
    adapter = ProviderAdapter(transport=httpx.MockTransport(network))
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:8000') as client:
        assert requests == []
        assert client.post('/api/providers/deepseek/test', json={}).status_code == 200
        assert requests[0]['messages'] == [{'role': 'user', 'content': 'Reply with the single word OK.'}]


def test_successful_connectivity_check_is_logged_succeeded_with_usage(tmp_path, monkeypatch):
    """测通读完整个流：成功记为 succeeded 并带 usage；不能因提前关闭 generator 记成 failed / null。"""
    path = tmp_path / 'explicit.env'
    path.write_text('PERUSE_DEEPSEEK_DEFAULT_API_KEY=fake-test-token\n'); path.chmod(0o600)
    monkeypatch.setenv('PERUSE_SECRETS_FILE', str(path))
    body = (
        'data: {"choices":[{"delta":{"content":"OK"}}]}\n\n'
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],'
        '"usage":{"prompt_tokens":12,"completion_tokens":2,"prompt_tokens_details":{"cached_tokens":4}}}\n\n'
        'data: [DONE]\n\n'
    )
    settings = Settings(data_dir=tmp_path / 'data'); migrate(settings)
    adapter = ProviderAdapter(transport=httpx.MockTransport(lambda request: httpx.Response(200, text=body)))
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:8000') as client:
        assert client.post('/api/providers/deepseek/test', json={}).status_code == 200
        row = client.get('/api/egress-log').json()['items'][0]
        assert row['use'] == 'connectivity_test' and row['paper_id'] is None
        assert row['outcome'] == 'succeeded'
        assert row['input_tokens'] == 12 and row['output_tokens'] == 2 and row['cache_hit_tokens'] == 4


def test_revoke_waits_for_check_to_request_start(tmp_path, monkeypatch):
    import threading
    from contextlib import contextmanager
    from concurrent.futures import ThreadPoolExecutor
    path = tmp_path / 'explicit.env'
    path.write_text('PERUSE_DEEPSEEK_DEFAULT_API_KEY=fake-test-token\n'); path.chmod(0o600)
    monkeypatch.setenv('PERUSE_SECRETS_FILE', str(path))
    settings = Settings(data_dir=tmp_path / 'data'); migrate(settings)
    calls = []
    import threading as _t; body_gate = _t.Event()
    def transport(request):
        import json
        calls.append(json.loads(request.content)['messages'][0]['content'])
        class Body(httpx.SyncByteStream):
            def __iter__(self):
                assert body_gate.wait(5)  # keep the stream open until the consent write finished
                yield b'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n'
        return httpx.Response(200, stream=Body())
    adapter = ProviderAdapter(transport=httpx.MockTransport(transport))
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:8000') as client:
        ack = {'provider': 'deepseek', 'variant': 'default', 'scopes': ['paper']}
        assert client.put('/api/settings/egress-ack', json=ack).status_code == 200
        at_send = threading.Event(); allow_send = threading.Event(); delete_waiting = threading.Event()
        original_stream = httpx.Client.stream
        @contextmanager
        def delayed_stream(self, *args, **kwargs):
            at_send.set()
            assert allow_send.wait(5)
            with original_stream(self, *args, **kwargs) as response:
                yield response
        monkeypatch.setattr(httpx.Client, 'stream', delayed_stream)
        original_lock = adapter.egress_locks.lock
        @contextmanager
        def observed_lock(provider, variant, *, exclusive, deadline=None):
            if exclusive:
                delete_waiting.set()
            with original_lock(provider, variant, exclusive=exclusive, deadline=deadline) as directory:
                yield directory
        monkeypatch.setattr(adapter.egress_locks, 'lock', observed_lock)
        choice = adapter.choose('deepseek')
        def run_request():
            try:
                with adapter.open_deltas(choice, [{'role': 'user', 'content': 'before-revoke'}]) as (stream, _):
                    list(stream)
            except Exception as exc:
                assert getattr(getattr(exc, 'error', None), 'code', None) == 'EGRESS_NOT_ACKNOWLEDGED'
                return 'revoked'
            return 'unexpected-success'
        with ThreadPoolExecutor(max_workers=2) as executor:
            request = executor.submit(run_request)
            assert at_send.wait(5)
            revoked = executor.submit(client.request, 'DELETE', '/api/settings/egress-ack', json=ack)
            assert delete_waiting.wait(5)
            assert not revoked.done()
            assert calls == []
            try:
                with adapter.open_deltas(choice, [{'role': 'user', 'content': 'after-revoke'}]) as (stream, _):
                    list(stream)
                raise AssertionError('new gate must reject a pending revocation')
            except Exception as exc:
                assert getattr(getattr(exc, 'error', None), 'code', None) == 'EGRESS_NOT_ACKNOWLEDGED'
            assert 'after-revoke' not in calls
            allow_send.set()
            assert revoked.result(timeout=5).status_code == 200
            body_gate.set()
            assert request.result(timeout=5) == 'revoked'
        assert 'after-revoke' not in calls
        try:
            with adapter.open_deltas(choice, [{'role': 'user', 'content': 'late'}]):
                raise AssertionError('revoked request unexpectedly accepted')
        except Exception as exc:
            assert getattr(getattr(exc, 'error', None), 'code', None) == 'EGRESS_NOT_ACKNOWLEDGED'
        assert 'after-revoke' not in calls


def test_revoke_interrupts_active_stream(tmp_path, monkeypatch):
    import threading
    from concurrent.futures import ThreadPoolExecutor
    path = tmp_path / 'explicit.env'
    path.write_text('PERUSE_DEEPSEEK_DEFAULT_API_KEY=fake-test-token\n'); path.chmod(0o600)
    monkeypatch.setenv('PERUSE_SECRETS_FILE', str(path))
    settings = Settings(data_dir=tmp_path / 'data'); migrate(settings)
    receiving = threading.Event(); closed = threading.Event(); release = threading.Event()
    class PausedStream(httpx.SyncByteStream):
        def __iter__(self):
            yield b'data: {"choices":[{"delta":{"content":"first"}}]}\n\n'
            receiving.set()
            assert release.wait(5)
            yield b'data: [DONE]\n\n'
        def close(self):
            closed.set(); release.set()
    adapter = ProviderAdapter(transport=httpx.MockTransport(lambda _: httpx.Response(200, stream=PausedStream())))
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:8000') as client:
        ack = {'provider': 'deepseek', 'variant': 'default', 'scopes': ['paper']}
        assert client.put('/api/settings/egress-ack', json=ack).status_code == 200
        def run_request():
            try:
                with adapter.open_deltas(adapter.choose('deepseek'), [{'role': 'user', 'content': 'test'}]) as (stream, _):
                    return list(stream)
            except Exception as exc:
                assert getattr(getattr(exc, 'error', None), 'code', None) == 'EGRESS_NOT_ACKNOWLEDGED'
                return 'revoked'
        with ThreadPoolExecutor(max_workers=1) as executor:
            request = executor.submit(run_request)
            assert receiving.wait(5)
            assert client.request('DELETE', '/api/settings/egress-ack', json=ack).status_code == 200
            assert closed.is_set()
            assert request.result(timeout=5) == 'revoked'


def _cross_process_sender(data_dir, secret_file, receiving, closed, results):
    from peruse.db import Store
    from peruse.guides import GuideService
    class PausedStream(httpx.SyncByteStream):
        def __iter__(self):
            yield b'data: {"choices":[{"delta":{"content":"first"}}]}\n\n'
            receiving.set()
            if not closed.wait(5):
                raise RuntimeError('revocation did not interrupt stream')
            yield b'data: [DONE]\n\n'
        def close(self):
            closed.set()
    own_adapter = ProviderAdapter(secrets=Secrets(secret_file), transport=httpx.MockTransport(lambda _: httpx.Response(200, stream=PausedStream())))
    GuideService(Store(data_dir), own_adapter)
    try:
        with own_adapter.open_deltas(own_adapter.choose('deepseek'), [{'role': 'user', 'content': 'test'}]) as (stream, _):
            list(stream)
        results.put('unexpected-success')
    except Exception as exc:
        results.put(getattr(getattr(exc, 'error', None), 'code', type(exc).__name__))


def test_revoke_interrupts_stream_in_another_process(tmp_path, monkeypatch):
    import multiprocessing
    path = tmp_path / 'explicit.env'
    path.write_text('PERUSE_DEEPSEEK_DEFAULT_API_KEY=fake-test-token\n'); path.chmod(0o600)
    monkeypatch.setenv('PERUSE_SECRETS_FILE', str(path))
    settings = Settings(data_dir=tmp_path / 'data'); migrate(settings)
    adapter = ProviderAdapter(transport=httpx.MockTransport(lambda _: None))
    context = multiprocessing.get_context('spawn')
    receiving, closed = context.Event(), context.Event()
    results = context.Queue()
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:8000') as client:
        ack = {'provider': 'deepseek', 'variant': 'default', 'scopes': ['paper']}
        assert client.put('/api/settings/egress-ack', json=ack).status_code == 200
        process = context.Process(target=_cross_process_sender, args=(settings.data_dir, path, receiving, closed, results))
        process.start()
        try:
            assert receiving.wait(5)
            assert client.request('DELETE', '/api/settings/egress-ack', json=ack).status_code == 200
            assert closed.is_set()
            assert results.get(timeout=5) == 'EGRESS_NOT_ACKNOWLEDGED'
            process.join(timeout=5)
            assert process.exitcode == 0
        finally:
            if process.is_alive():
                process.terminate(); process.join(timeout=5)


def test_revoke_after_request_body_before_response_headers(tmp_path, monkeypatch):
    import threading
    from concurrent.futures import ThreadPoolExecutor
    path = tmp_path / 'explicit.env'
    path.write_text('PERUSE_DEEPSEEK_DEFAULT_API_KEY=fake-test-token\n'); path.chmod(0o600)
    monkeypatch.setenv('PERUSE_SECRETS_FILE', str(path))
    settings = Settings(data_dir=tmp_path / 'data'); migrate(settings)
    sent, closed = threading.Event(), threading.Event()
    class BeforeHeadersTransport(httpx.BaseTransport):
        def handle_request(self, request):
            request.extensions['trace']('http11.send_request_body.complete', {})
            sent.set()
            assert closed.wait(5)
            return httpx.Response(200, text='data: [DONE]\n\n')
        def close(self):
            closed.set()
    adapter = ProviderAdapter(transport=BeforeHeadersTransport())
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:8000') as client:
        ack = {'provider': 'deepseek', 'variant': 'default', 'scopes': ['paper']}
        assert client.put('/api/settings/egress-ack', json=ack).status_code == 200
        def run_request():
            try:
                with adapter.open_deltas(adapter.choose('deepseek'), [{'role': 'user', 'content': 'test'}]) as (stream, _):
                    list(stream)
            except Exception as exc:
                return getattr(getattr(exc, 'error', None), 'code', type(exc).__name__)
            return 'unexpected-success'
        with ThreadPoolExecutor(max_workers=1) as executor:
            request = executor.submit(run_request)
            assert sent.wait(5)
            assert client.request('DELETE', '/api/settings/egress-ack', json=ack).status_code == 200
            assert closed.is_set()
            assert request.result(timeout=5) == 'EGRESS_NOT_ACKNOWLEDGED'


def test_revoke_closes_real_local_connection_before_response_headers(tmp_path, monkeypatch):
    import socket
    import threading
    from concurrent.futures import ThreadPoolExecutor
    listener = socket.socket()
    listener.bind(('127.0.0.1', 0)); listener.listen(1)
    port = listener.getsockname()[1]
    sent, disconnected = threading.Event(), threading.Event()
    def server():
        conn, _ = listener.accept()
        with conn:
            conn.settimeout(5)
            data = b''
            while b'\r\n\r\n' not in data:
                data += conn.recv(4096)
            header, body = data.split(b'\r\n\r\n', 1)
            length = int(next(line.split(b':', 1)[1] for line in header.split(b'\r\n') if line.lower().startswith(b'content-length:')))
            while len(body) < length:
                body += conn.recv(4096)
            sent.set()
            try:
                if conn.recv(1) == b'':
                    disconnected.set()
            except (TimeoutError, ConnectionResetError):
                pass
        listener.close()
    server_thread = threading.Thread(target=server, daemon=True); server_thread.start()
    monkeypatch.setenv('PERUSE_CUSTOM_BASE_URL', f'http://127.0.0.1:{port}/v1')
    monkeypatch.setenv('PERUSE_CUSTOM_MODELS', 'test-model')
    monkeypatch.setenv('PERUSE_CUSTOM_REQUIRES_SECRET', 'false')
    settings = Settings(data_dir=tmp_path / 'data'); migrate(settings)
    adapter = ProviderAdapter(data_dir=settings.data_dir)
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:8000') as client:
        ack = {'provider': 'custom', 'variant': 'default', 'scopes': ['paper']}
        assert client.put('/api/settings/egress-ack', json=ack).status_code == 200
        def sender():
            try:
                with adapter.open_deltas(adapter.choose('custom'), [{'role': 'user', 'content': 'test'}]) as (stream, _):
                    list(stream)
            except Exception as exc:
                return getattr(getattr(exc, 'error', None), 'code', type(exc).__name__)
            return 'unexpected-success'
        with ThreadPoolExecutor(max_workers=2) as executor:
            request = executor.submit(sender)
            assert sent.wait(5)
            revoked = executor.submit(client.request, 'DELETE', '/api/settings/egress-ack', json=ack)
            assert revoked.result(timeout=5).status_code == 200
            assert disconnected.wait(5)
            assert request.result(timeout=5) == 'EGRESS_NOT_ACKNOWLEDGED'
    server_thread.join(timeout=5)


def _hold_consent_lock(root, ready, release, exclusive=False):
    from peruse.egress_lock import EgressLocks
    with EgressLocks(root).lock('deepseek', 'default', exclusive=exclusive):
        ready.set()
        release.wait(10)


def _hold_pending_marker(root, ready):
    import threading
    from peruse.egress_lock import EgressLocks
    with EgressLocks(root).pending_revoke('deepseek', 'default'):
        ready.set()
        threading.Event().wait(10)


def test_stuck_lock_revocation_is_bounded_and_crash_markers_are_cleaned(tmp_path, monkeypatch):
    import multiprocessing
    import time
    import peruse.egress_lock as egress_lock
    from peruse.egress_lock import EgressLocks
    monkeypatch.setattr(egress_lock, 'LOCK_TIMEOUT', .2)
    settings = Settings(data_dir=tmp_path / 'data'); migrate(settings)
    adapter = ProviderAdapter(transport=httpx.MockTransport(lambda _: None))
    context = multiprocessing.get_context('spawn')
    ready, release = context.Event(), context.Event()
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:8000') as client:
        ack = {'provider': 'deepseek', 'variant': 'default', 'scopes': ['paper']}
        assert client.put('/api/settings/egress-ack', json=ack).status_code == 200
        process = context.Process(target=_hold_consent_lock, args=(settings.data_dir, ready, release))
        process.start()
        try:
            assert ready.wait(5)
            started = time.monotonic()
            assert client.request('DELETE', '/api/settings/egress-ack', json=ack).status_code == 200
            assert time.monotonic() - started < 2
            assert process.is_alive()
            choice = adapter.choose('deepseek')
            try:
                with adapter.open_deltas(choice, [{'role': 'user', 'content': 'test'}]):
                    raise AssertionError('revoked request accepted')
            except Exception as exc:
                assert getattr(getattr(exc, 'error', None), 'code', None) == 'EGRESS_NOT_ACKNOWLEDGED'
            # Every consent write uses the bounded path, so a stuck holder cannot wedge it.
            assert client.put('/api/settings/egress-ack', json=ack).status_code == 200
        finally:
            release.set(); process.join(timeout=5)
            if process.is_alive():
                process.terminate(); process.join(timeout=5)
        assert client.put('/api/settings/egress-ack', json=ack).status_code == 200
        crashed_ready = context.Event()
        crashed = context.Process(target=_hold_pending_marker, args=(settings.data_dir, crashed_ready))
        crashed.start()
        try:
            assert crashed_ready.wait(5)
            crashed.terminate(); crashed.join(timeout=5)
            locks = EgressLocks(settings.data_dir)
            directory = locks._directory('deepseek', 'default')
            assert locks.pending(directory) is False
            assert not list(directory.glob('pending-*'))
        finally:
            if crashed.is_alive():
                crashed.terminate(); crashed.join(timeout=5)


def test_stuck_stream_close_has_bounded_revoke_and_invalid_marker(tmp_path, monkeypatch):
    import threading
    import time
    from concurrent.futures import ThreadPoolExecutor
    import peruse.egress_lock as egress_lock
    from peruse.egress_lock import ActiveStream
    monkeypatch.setattr(egress_lock, 'LOCK_TIMEOUT', .2)
    settings = Settings(data_dir=tmp_path / 'data'); migrate(settings)
    adapter = ProviderAdapter(transport=httpx.MockTransport(lambda _: None))
    close_started, release = threading.Event(), threading.Event()
    class StuckClient:
        def close(self):
            close_started.set()
            release.wait(5)
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:8000') as client:
        ack = {'provider': 'deepseek', 'variant': 'default', 'scopes': ['paper']}
        assert client.put('/api/settings/egress-ack', json=ack).status_code == 200
        directory = adapter.egress_locks._directory('deepseek', 'default')
        active = ActiveStream(directory, StuckClient())
        try:
            with ThreadPoolExecutor(max_workers=1) as executor:
                started = time.monotonic()
                future = executor.submit(client.request, 'DELETE', '/api/settings/egress-ack', json=ack)
                assert close_started.wait(5)
                assert future.result(timeout=2).status_code == 200
                assert time.monotonic() - started < 2
                assert active.is_cancelled() and active.invalid.is_file()
        finally:
            release.set(); active.close()


def test_card_revocation_during_stream_never_commits_partial_result(service, monkeypatch):
    import threading
    from concurrent.futures import ThreadPoolExecutor
    from sqlalchemy import select
    from test_cards import CardsUpstream, ack, enable
    from peruse.cards.store import CardResultRow, CardRunRow
    client, worker, upstream, paper, _, _ = service
    enable(client); ack(client)
    upstream.block_cards = {'blueprint'}
    created = threading.Event()
    original = CardsUpstream.__call__
    def observed(self, request):
        response = original(self, request)
        created.set()
        return response
    monkeypatch.setattr(CardsUpstream, '__call__', observed)
    accepted = client.post(paper + '/cards', json={'cards': ['blueprint']})
    assert accepted.status_code == 202, accepted.text
    task_id = accepted.json()['task_id']
    with ThreadPoolExecutor(max_workers=1) as executor:
        task = executor.submit(worker.run_one)
        assert created.wait(5)
        started, _ = upstream.block_state
        assert started.wait(5)
        assert client.request('DELETE', '/api/settings/egress-ack', json={'provider':'deepseek','variant':'default','scopes':['paper']}).status_code == 200
        assert task.result(timeout=5)
    with worker.cards.store.read() as session:
        run = session.get(CardRunRow, (task_id, 'blueprint'))
        assert run.status in {'failed', 'cancelled'}
        assert run.error['retryable'] is True
        assert session.scalars(select(CardResultRow).where(CardResultRow.paper_id == paper.rsplit('/', 1)[1], CardResultRow.card_key == 'blueprint')).all() == []


def test_sender_shared_lock_timeout_is_retryable_and_recovers(tmp_path, monkeypatch):
    import multiprocessing
    import time
    import peruse.egress_lock as egress_lock
    monkeypatch.setattr(egress_lock, 'LOCK_TIMEOUT', .2)
    path = tmp_path / 'explicit.env'
    path.write_text('PERUSE_DEEPSEEK_DEFAULT_API_KEY=fake-test-token\n'); path.chmod(0o600)
    monkeypatch.setenv('PERUSE_SECRETS_FILE', str(path))
    settings = Settings(data_dir=tmp_path / 'data'); migrate(settings)
    calls = []
    def transport(request):
        calls.append(request)
        return httpx.Response(200, text='data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n')
    adapter = ProviderAdapter(transport=httpx.MockTransport(transport))
    ctx = multiprocessing.get_context('spawn')
    ready, release = ctx.Event(), ctx.Event()
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:8000') as client:
        ack = {'provider': 'deepseek', 'variant': 'default', 'scopes': ['paper']}
        assert client.put('/api/settings/egress-ack', json=ack).status_code == 200
        process = ctx.Process(target=_hold_consent_lock, args=(settings.data_dir, ready, release, True))
        process.start()
        try:
            assert ready.wait(5)
            started = time.monotonic()
            try:
                with adapter.open_deltas(adapter.choose('deepseek'), [{'role': 'user', 'content': 'test'}]) as (stream, _):
                    list(stream)
                raise AssertionError('locked gate unexpectedly accepted')
            except Exception as exc:
                assert getattr(getattr(exc, 'error', None), 'code', None) == 'EGRESS_LOCK_TIMEOUT'
                assert exc.error.retryable is True
            assert time.monotonic() - started < 2 and calls == []
        finally:
            release.set(); process.join(timeout=5)
            if process.is_alive():
                process.terminate(); process.join(timeout=5)
        with adapter.open_deltas(adapter.choose('deepseek'), [{'role': 'user', 'content': 'test'}]) as (stream, _):
            assert ''.join(part for part, _ in stream) == 'OK'
        assert len(calls) == 1


def test_revoke_invalidates_preapproved_sender_stalled_before_registration(tmp_path, monkeypatch):
    import threading
    from concurrent.futures import ThreadPoolExecutor
    import peruse.egress_lock as egress_lock
    import peruse.providers as providers
    monkeypatch.setattr(egress_lock, 'LOCK_TIMEOUT', .2)
    path = tmp_path / 'explicit.env'
    path.write_text('PERUSE_DEEPSEEK_DEFAULT_API_KEY=fake-test-token\n'); path.chmod(0o600)
    monkeypatch.setenv('PERUSE_SECRETS_FILE', str(path))
    settings = Settings(data_dir=tmp_path / 'data'); migrate(settings)
    calls = []
    adapter = ProviderAdapter(transport=httpx.MockTransport(lambda request: calls.append(request)))
    at_registration, resume = threading.Event(), threading.Event()
    original = providers.ActiveStream
    class StalledActive(original):
        def __init__(self, *args, **kwargs):
            at_registration.set()
            assert resume.wait(5)
            super().__init__(*args, **kwargs)
    monkeypatch.setattr(providers, 'ActiveStream', StalledActive)
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:8000') as client:
        ack = {'provider': 'deepseek', 'variant': 'default', 'scopes': ['paper']}
        assert client.put('/api/settings/egress-ack', json=ack).status_code == 200
        def send():
            try:
                with adapter.open_deltas(adapter.choose('deepseek'), [{'role': 'user', 'content': 'test'}]) as (stream, _):
                    list(stream)
            except Exception as exc:
                return getattr(getattr(exc, 'error', None), 'code', type(exc).__name__)
            return 'unexpected-success'
        with ThreadPoolExecutor(max_workers=1) as executor:
            pending = executor.submit(send)
            try:
                assert at_registration.wait(5)
                assert client.request('DELETE', '/api/settings/egress-ack', json=ack).status_code == 200
            finally:
                resume.set()
            assert pending.result(timeout=5) == 'EGRESS_NOT_ACKNOWLEDGED'
        assert calls == []


def test_scope_reduction_is_revocation_with_writer_priority(tmp_path, monkeypatch):
    import threading
    from contextlib import contextmanager
    from concurrent.futures import ThreadPoolExecutor
    path = tmp_path / 'explicit.env'
    path.write_text('PERUSE_DEEPSEEK_DEFAULT_API_KEY=fake-test-token\n'); path.chmod(0o600)
    monkeypatch.setenv('PERUSE_SECRETS_FILE', str(path))
    settings = Settings(data_dir=tmp_path / 'data'); migrate(settings)
    calls = []
    import threading as _t; body_gate = _t.Event()
    def transport(request):
        import json
        calls.append(json.loads(request.content)['messages'][0]['content'])
        class Body(httpx.SyncByteStream):
            def __iter__(self):
                assert body_gate.wait(5)  # keep the stream open until the consent write finished
                yield b'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n'
        return httpx.Response(200, stream=Body())
    adapter = ProviderAdapter(transport=httpx.MockTransport(transport))
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:8000') as client:
        base = {'provider': 'deepseek', 'variant': 'default'}
        assert client.put('/api/settings/egress-ack', json={**base, 'scopes': ['paper', 'profile']}).status_code == 200
        at_send = threading.Event(); allow_send = threading.Event(); writer_waiting = threading.Event()
        original_stream = httpx.Client.stream
        @contextmanager
        def delayed_stream(self, *args, **kwargs):
            at_send.set()
            assert allow_send.wait(5)
            with original_stream(self, *args, **kwargs) as response:
                yield response
        monkeypatch.setattr(httpx.Client, 'stream', delayed_stream)
        original_lock = adapter.egress_locks.lock
        @contextmanager
        def observed_lock(provider, variant, *, exclusive, deadline=None):
            if exclusive:
                writer_waiting.set()
            with original_lock(provider, variant, exclusive=exclusive, deadline=deadline) as directory:
                yield directory
        monkeypatch.setattr(adapter.egress_locks, 'lock', observed_lock)
        choice = adapter.choose('deepseek')
        def run_request():
            try:
                with adapter.open_deltas(choice, [{'role': 'user', 'content': 'before'}]) as (stream, _):
                    list(stream)
            except Exception as exc:
                assert getattr(getattr(exc, 'error', None), 'code', None) == 'EGRESS_NOT_ACKNOWLEDGED'
                return 'revoked'
            return 'unexpected-success'
        with ThreadPoolExecutor(max_workers=2) as executor:
            request = executor.submit(run_request)
            assert at_send.wait(5)
            reduced = executor.submit(client.put, '/api/settings/egress-ack', json={**base, 'scopes': ['profile']})
            assert writer_waiting.wait(5)
            assert not reduced.done()
            try:
                with adapter.open_deltas(choice, [{'role': 'user', 'content': 'after'}]) as (stream, _):
                    list(stream)
                raise AssertionError('new paper request passed a pending reduction')
            except Exception as exc:
                assert getattr(getattr(exc, 'error', None), 'code', None) == 'EGRESS_NOT_ACKNOWLEDGED'
            assert 'after' not in calls
            allow_send.set()
            assert reduced.result(timeout=5).status_code == 200
            body_gate.set()
            assert request.result(timeout=5) == 'revoked'
        assert 'after' not in calls
        # Widening keeps the ordinary path and is still accepted.
        assert client.put('/api/settings/egress-ack', json={**base, 'scopes': ['profile', 'paper']}).status_code == 200


def test_scope_reduction_is_bounded_when_lock_holder_is_stuck(tmp_path, monkeypatch):
    import multiprocessing
    import time
    import peruse.egress_lock as egress_lock
    monkeypatch.setattr(egress_lock, 'LOCK_TIMEOUT', .2)
    settings = Settings(data_dir=tmp_path / 'data'); migrate(settings)
    adapter = ProviderAdapter(transport=httpx.MockTransport(lambda _: None))
    context = multiprocessing.get_context('spawn')
    ready, release = context.Event(), context.Event()
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:8000') as client:
        base = {'provider': 'deepseek', 'variant': 'default'}
        assert client.put('/api/settings/egress-ack', json={**base, 'scopes': ['paper', 'profile']}).status_code == 200
        process = context.Process(target=_hold_consent_lock, args=(settings.data_dir, ready, release))
        process.start()
        try:
            assert ready.wait(5)
            started = time.monotonic()
            response = client.put('/api/settings/egress-ack', json={**base, 'scopes': ['profile']})
            assert response.status_code == 200
            assert time.monotonic() - started < 2
            assert response.json()['egress_ack']['deepseek:default']['scopes'] == ['profile']
            choice = adapter.choose('deepseek')
            try:
                with adapter.open_deltas(choice, [{'role': 'user', 'content': 'test'}]) as (stream, _):
                    list(stream)
                raise AssertionError('reduced scope still authorizes paper')
            except Exception as exc:
                assert getattr(getattr(exc, 'error', None), 'code', None) == 'EGRESS_NOT_ACKNOWLEDGED'
        finally:
            release.set(); process.join(timeout=5)
            if process.is_alive():
                process.terminate(); process.join(timeout=5)


def test_stale_read_cannot_turn_reduction_into_unrevoked_write(tmp_path, monkeypatch):
    import threading
    from contextlib import contextmanager
    from concurrent.futures import ThreadPoolExecutor
    path = tmp_path / 'explicit.env'
    path.write_text('PERUSE_DEEPSEEK_DEFAULT_API_KEY=fake-test-token\n'); path.chmod(0o600)
    monkeypatch.setenv('PERUSE_SECRETS_FILE', str(path))
    settings = Settings(data_dir=tmp_path / 'data'); migrate(settings)
    calls = []
    def transport(request):
        import json
        calls.append(json.loads(request.content)['messages'][0]['content'])
        return httpx.Response(200, text='data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n')
    adapter = ProviderAdapter(transport=httpx.MockTransport(transport))
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:8000') as client:
        base = {'provider': 'deepseek', 'variant': 'default'}
        assert client.put('/api/settings/egress-ack', json={**base, 'scopes': ['profile']}).status_code == 200
        a_waiting = threading.Event(); release_a = threading.Event(); first = []
        original_lock = adapter.egress_locks.lock
        @contextmanager
        def gated_lock(provider, variant, *, exclusive, deadline=None):
            if exclusive and not first:
                first.append(1)  # writer A: stalled between its (stale) view and its write
                a_waiting.set()
                assert release_a.wait(5)
            with original_lock(provider, variant, exclusive=exclusive, deadline=deadline) as directory:
                yield directory
        monkeypatch.setattr(adapter.egress_locks, 'lock', gated_lock)
        choice = adapter.choose('deepseek')
        with ThreadPoolExecutor(max_workers=2) as executor:
            writer_a = executor.submit(client.put, '/api/settings/egress-ack', json={**base, 'scopes': ['profile']})
            assert a_waiting.wait(5)
            # B widens while A is stalled; afterwards A's write is a real reduction.
            assert client.put('/api/settings/egress-ack', json={**base, 'scopes': ['paper', 'profile']}).status_code == 200
            # A's pending marker is already published, so the gate must refuse paper sends.
            try:
                with adapter.open_deltas(choice, [{'role': 'user', 'content': 'during'}]) as (stream, _):
                    list(stream)
                raise AssertionError('paper request passed while reduction pending')
            except Exception as exc:
                assert getattr(getattr(exc, 'error', None), 'code', None) == 'EGRESS_NOT_ACKNOWLEDGED'
            release_a.set()
            assert writer_a.result(timeout=5).status_code == 200
        assert calls == []
        try:
            with adapter.open_deltas(choice, [{'role': 'user', 'content': 'after'}]) as (stream, _):
                list(stream)
            raise AssertionError('reduced scope still authorizes paper')
        except Exception as exc:
            assert getattr(getattr(exc, 'error', None), 'code', None) == 'EGRESS_NOT_ACKNOWLEDGED'
        assert calls == []


def test_widening_or_reconfirming_does_not_interrupt_active_stream(tmp_path, monkeypatch):
    import threading
    from concurrent.futures import ThreadPoolExecutor
    path = tmp_path / 'explicit.env'
    path.write_text('PERUSE_DEEPSEEK_DEFAULT_API_KEY=fake-test-token\n'); path.chmod(0o600)
    monkeypatch.setenv('PERUSE_SECRETS_FILE', str(path))
    settings = Settings(data_dir=tmp_path / 'data'); migrate(settings)
    calls = []; opened = threading.Event(); body_gate = threading.Event()
    def transport(request):
        import json
        calls.append(json.loads(request.content)['messages'][0]['content'])
        class Body(httpx.SyncByteStream):
            def __iter__(self):
                opened.set()
                assert body_gate.wait(5)
                yield b'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n'
        return httpx.Response(200, stream=Body())
    adapter = ProviderAdapter(transport=httpx.MockTransport(transport))
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:8000') as client:
        base = {'provider': 'deepseek', 'variant': 'default'}
        assert client.put('/api/settings/egress-ack', json={**base, 'scopes': ['paper']}).status_code == 200
        choice = adapter.choose('deepseek')
        def run_request(text):
            with adapter.open_deltas(choice, [{'role': 'user', 'content': text}]) as (stream, _):
                return ''.join(content for content, _ in stream)
        with ThreadPoolExecutor(max_workers=1) as executor:
            request = executor.submit(run_request, 'active')
            assert opened.wait(5)
            assert client.put('/api/settings/egress-ack', json={**base, 'scopes': ['paper', 'profile']}).status_code == 200
            assert client.put('/api/settings/egress-ack', json={**base, 'scopes': ['paper', 'profile']}).status_code == 200
            body_gate.set()
            assert request.result(timeout=5) == 'OK'
        assert run_request('after-widen') == 'OK'
        assert calls == ['active', 'after-widen']


def test_crash_between_invalidation_and_commit_fails_closed(tmp_path, monkeypatch):
    import threading
    from types import SimpleNamespace
    from concurrent.futures import ThreadPoolExecutor
    from peruse.api import Store
    from peruse.guides import GuideService
    from peruse.egress_lock import EgressLocks
    path = tmp_path / 'explicit.env'
    path.write_text('PERUSE_DEEPSEEK_DEFAULT_API_KEY=fake-test-token\n'); path.chmod(0o600)
    monkeypatch.setenv('PERUSE_SECRETS_FILE', str(path))
    settings = Settings(data_dir=tmp_path / 'data'); migrate(settings)
    opened = threading.Event(); body_gate = threading.Event(); finished = []
    def transport(request):
        class Body(httpx.SyncByteStream):
            def __iter__(self):
                opened.set()
                assert body_gate.wait(5)
                yield b'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n'
        return httpx.Response(200, stream=Body())
    adapter = ProviderAdapter(transport=httpx.MockTransport(transport))
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:8000') as client:
        base = {'provider': 'deepseek', 'variant': 'default'}
        assert client.put('/api/settings/egress-ack', json={**base, 'scopes': ['paper']}).status_code == 200
        service = GuideService(Store(settings.data_dir), adapter)
        choice = adapter.choose('deepseek')
        def run_request():
            try:
                with adapter.open_deltas(choice, [{'role': 'user', 'content': 'old'}]) as (stream, _):
                    for _ in stream:
                        pass
                    finished.append('completed')
            except Exception as exc:
                return getattr(getattr(exc, 'error', None), 'code', None)
            return 'completed'
        original_interrupt = EgressLocks.interrupt
        def crash_after_invalidation(directory, deadline=None):
            original_interrupt(directory, deadline=deadline)
            raise SystemExit('injected crash before the reduced confirmation is committed')
        with ThreadPoolExecutor(max_workers=1) as executor:
            request = executor.submit(run_request)
            assert opened.wait(5)
            monkeypatch.setattr(EgressLocks, 'interrupt', staticmethod(crash_after_invalidation))
            try:
                service.egress_ack(SimpleNamespace(provider='deepseek', variant='default', scopes=[]))
                raise AssertionError('crash was not injected')
            except SystemExit:
                pass
            monkeypatch.setattr(EgressLocks, 'interrupt', staticmethod(original_interrupt))
            body_gate.set()
            assert request.result(timeout=5) == 'EGRESS_NOT_ACKNOWLEDGED'
        assert finished == []
        # Safe direction: leases are invalid while the confirmation still has the old value.
        assert service.settings().egress_ack['deepseek:default'].scopes == ['paper']
        assert not list((tmp_path / 'data').rglob('pending-*'))


def test_startup_cleans_sigkill_pending_and_preserves_live_marker(tmp_path):
    import multiprocessing
    from peruse.egress_lock import EgressLocks
    settings = Settings(data_dir=tmp_path / 'data', port=18347)
    migrate(settings)
    context = multiprocessing.get_context('spawn')
    dead_ready, live_ready = context.Event(), context.Event()
    dead = context.Process(target=_hold_pending_marker, args=(settings.data_dir, dead_ready))
    live = context.Process(target=_hold_pending_marker, args=(settings.data_dir, live_ready))
    dead.start()
    try:
        assert dead_ready.wait(5)
        dead.kill()
        dead.join(5)
        assert not dead.is_alive()
        live.start()
        assert live_ready.wait(5)
        locks = EgressLocks(settings.data_dir)
        directory = locks._directory('deepseek', 'default')
        assert len(list(directory.glob('pending-*'))) == 2
        adapter = ProviderAdapter(transport=httpx.MockTransport(lambda _: None), data_dir=settings.data_dir)
        create_app(settings, adapter)
        assert len(list(directory.glob('pending-*'))) == 1
        assert locks.pending(directory) is True
    finally:
        if dead.is_alive():
            dead.kill()
            dead.join(5)
        if live.is_alive():
            live.terminate()
            live.join(5)
