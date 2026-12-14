from conftest import acknowledge_mock_destinations
import json
import sqlite3

import httpx
import pytest
from fastapi.testclient import TestClient

from xunwen.api import create_app
from xunwen.config import Settings
from xunwen.migrate import migrate
from xunwen.providers import ProviderAdapter


def test_profile_import_uses_current_default_provider(tmp_path, monkeypatch):
    monkeypatch.setenv('XUNWEN_DEFAULT_PROVIDER', 'ollama')
    calls = []

    def upstream(request):
        calls.append(json.loads(request.content))
        result = json.dumps({'items': [{'field': 'interest_topics', 'value': '信号分类'}]}, ensure_ascii=False)
        frame = json.dumps({'choices': [{'delta': {'content': result}, 'finish_reason': 'stop'}]}, ensure_ascii=False)
        return httpx.Response(200, text=f'data: {frame}\n\ndata: [DONE]\n\n', headers={'content-type': 'text/event-stream'})

    settings = Settings(data_dir=tmp_path / 'data', port=18842)
    migrate(settings)
    adapter = ProviderAdapter(transport=httpx.MockTransport(upstream))
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:18842') as client:
        acknowledge_mock_destinations(client)
        profile = client.post('/api/profiles', json={'name': '测试'}).json()
        url = '/api/profiles/' + profile['id']
        text = '我正在研究合成传感器信号的时序分类，希望了解用小样本评估不同特征提取方法的稳健性，并比较其计算成本与泛化表现。'
        response = client.post(url + '/import/text', json={'text': text})
        assert response.status_code == 200
        batch = response.json()
        merged = client.post(url + '/merge', json={'batch_id': batch['id'], 'revision': batch['profile_revision'], 'candidate_ids': [batch['candidates'][0]['id']]})
        assert merged.status_code == 200
        assert merged.json()['interest_topics'][0]['value'] == '信号分类'
        assert calls[0]['model'] == 'qwen3:8b'
        rows = client.get('/api/egress-log').json()['items']
        assert len(rows) == 1 and rows[0]['use'] == 'profile_extract' and rows[0]['paper_id'] is None


def test_profile_document_import_fits_the_selected_model_context(tmp_path, monkeypatch):
    monkeypatch.setenv('XUNWEN_DEFAULT_PROVIDER', 'ollama')
    calls = []

    def upstream(request):
        payload = json.loads(request.content)
        calls.append(payload)
        document = json.loads(payload['messages'][-1]['content'])
        characters = sum(len(block['text']) for block in document['blocks'])
        if characters > 12_000:
            return httpx.Response(400, json={'error': 'prompt is too long'})
        result = json.dumps({'items': [{'field': 'interest_topics', 'value': '长文主题'}]}, ensure_ascii=False)
        frame = json.dumps({'choices': [{'delta': {'content': result}, 'finish_reason': 'stop'}]}, ensure_ascii=False)
        return httpx.Response(200, text=f'data: {frame}\n\ndata: [DONE]\n\n', headers={'content-type': 'text/event-stream'})

    settings = Settings(data_dir=tmp_path / 'data', port=18842)
    migrate(settings)
    adapter = ProviderAdapter(transport=httpx.MockTransport(upstream))
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:18842') as client:
        acknowledge_mock_destinations(client)
        profile = client.post('/api/profiles', json={'name': '测试'}).json()
        endpoint = '/api/profiles/' + profile['id'] + '/import/document'
        response = client.post(endpoint, files={'file': ('long.md', ('a' * 24_000).encode())},
                               data={'kind': 'cv'})
        assert response.status_code == 200, response.text
        assert response.json()['candidates'][0]['value'] == '长文主题'
    assert calls
    document = json.loads(calls[0]['messages'][-1]['content'])
    assert 0 < sum(len(block['text']) for block in document['blocks']) < 24_000
    assert calls[0]['max_tokens'] < 5_000


def test_profile_extract_uses_own_model_and_can_inherit(tmp_path, monkeypatch):
    monkeypatch.setenv('XUNWEN_DEFAULT_PROVIDER', 'ollama')
    calls = []

    def upstream(request):
        calls.append(json.loads(request.content)['model'])
        frame = json.dumps({'choices': [{'delta': {'content': '{"items": []}'}, 'finish_reason': 'stop'}]})
        return httpx.Response(200, text=f'data: {frame}\n\ndata: [DONE]\n\n', headers={'content-type': 'text/event-stream'})

    settings = Settings(data_dir=tmp_path / 'data', port=18842)
    migrate(settings)
    adapter = ProviderAdapter(transport=httpx.MockTransport(upstream))
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:18842') as client:
        acknowledge_mock_destinations(client)
        profile = client.post('/api/profiles', json={'name': '测试'}).json()
        url = '/api/profiles/' + profile['id'] + '/import/text'
        payload = {'text': '我正在研究合成传感器信号的时序分类，希望了解用小样本评估不同特征提取方法的稳健性，并比较其计算成本与泛化表现。'}
        assert client.post(url, json=payload).status_code == 200
        choice = {'provider': 'deepseek', 'variant': 'default', 'model': 'deepseek-flash'}
        assert client.put('/api/settings', json={'models_by_use': {'profile_extract': choice}}).status_code == 200
        assert client.put('/api/providers/deepseek/secret', json={'secret': 'test-only'}).status_code == 204
        assert client.post(url, json=payload).status_code == 200
        assert client.put('/api/settings', json={'models_by_use': {'profile_extract': None}}).status_code == 200
        assert client.post(url, json=payload).status_code == 200
        assert calls == ['qwen3:8b', 'deepseek-flash', 'qwen3:8b']


@pytest.mark.parametrize(('upstream_status', 'expected_status', 'code', 'retryable'), [
    (400, 400, 'PROVIDER_PARAMETERS', False),
    (404, 400, 'PROVIDER_PARAMETERS', False),
    (422, 400, 'PROVIDER_PARAMETERS', False),
    (401, 401, 'PROVIDER_AUTH', False),
    (403, 401, 'PROVIDER_AUTH', False),
    (402, 402, 'PROVIDER_QUOTA', False),
    (429, 429, 'PROVIDER_RATE_LIMITED', True),
    (500, 502, 'PROVIDER_UNAVAILABLE', True),
])
def test_profile_extraction_preserves_provider_classification_and_redacts(
    tmp_path, upstream_status, expected_status, code, retryable, caplog,
):
    token = 'synthetic-only-profile-token'
    def upstream(request):
        return httpx.Response(upstream_status, json={'error': f'private {token}'})

    settings = Settings(data_dir=tmp_path / 'data', port=18842)
    migrate(settings)
    adapter = ProviderAdapter(transport=httpx.MockTransport(upstream))
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:18842') as client:
        acknowledge_mock_destinations(client)
        assert client.put('/api/providers/deepseek/secret', json={'secret': token}).status_code == 204
        profile = client.post('/api/profiles', json={'name': '测试'}).json()
        text = '我正在研究合成传感器信号的时序分类，希望了解用小样本评估不同特征提取方法的稳健性，并比较其计算成本与泛化表现。'
        response = client.post('/api/profiles/' + profile['id'] + '/import/text', json={'text': text})
        assert response.status_code == expected_status
        assert response.json()['error']['code'] == code
        assert response.json()['error']['retryable'] is retryable
        assert token not in response.text + caplog.text
        assert 'private' not in response.text + caplog.text


def test_profile_extraction_redacts_secret_from_model_content(tmp_path, caplog):
    token = 'synthetic-profile-redaction-token'
    def upstream(request):
        content = json.dumps({'items': [{'field': 'interest_topics', 'value': 'topic ' + token}]})
        frame = json.dumps({'choices': [{'delta': {'content': content}, 'finish_reason': 'stop'}]})
        return httpx.Response(200, text=f'data: {frame}\n\ndata: [DONE]\n\n', headers={'content-type': 'text/event-stream'})

    settings = Settings(data_dir=tmp_path / 'data', port=18842)
    migrate(settings)
    adapter = ProviderAdapter(transport=httpx.MockTransport(upstream))
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:18842') as client:
        acknowledge_mock_destinations(client)
        assert client.put('/api/providers/deepseek/secret', json={'secret': token}).status_code == 204
        profile = client.post('/api/profiles', json={'name': '测试'}).json()
        text = '我正在研究合成传感器信号的时序分类，希望了解用小样本评估不同特征提取方法的稳健性，并比较其计算成本与泛化表现。'
        response = client.post('/api/profiles/' + profile['id'] + '/import/text', json={'text': text})
        assert response.status_code == 200
        assert '[redacted]' in response.text
        assert token not in response.text + caplog.text
        assert token.encode() not in (settings.data_dir / 'xunwen.sqlite3').read_bytes()


def test_profile_extraction_redacts_escaped_secret_after_decoding(tmp_path, caplog):
    token = 'synthetic-profile-escaped-token'
    escaped = '\\u%04x' % ord(token[0]) + token[1:]

    def upstream(request):
        content = json.dumps({'items': [{'field': 'interest_topics', 'value': token}]})
        content = content.replace(token, escaped)
        frame = json.dumps({'choices': [{'delta': {'content': content}, 'finish_reason': 'stop'}]})
        return httpx.Response(200, text=f'data: {frame}\n\ndata: [DONE]\n\n', headers={'content-type': 'text/event-stream'})

    settings = Settings(data_dir=tmp_path / 'data', port=18842)
    migrate(settings)
    adapter = ProviderAdapter(transport=httpx.MockTransport(upstream))
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:18842') as client:
        acknowledge_mock_destinations(client)
        assert client.put('/api/providers/deepseek/secret', json={'secret': token}).status_code == 204
        profile = client.post('/api/profiles', json={'name': '测试'}).json()
        text = '我正在研究合成传感器信号的时序分类，希望了解用小样本评估不同特征提取方法的稳健性，并比较其计算成本与泛化表现。'
        response = client.post('/api/profiles/' + profile['id'] + '/import/text', json={'text': text})
        assert response.status_code == 200
        assert '[redacted]' in response.text
        assert token not in response.text + caplog.text
        database = settings.data_dir / 'xunwen.sqlite3'
        assert token.encode() not in database.read_bytes()
        with sqlite3.connect(database) as connection:
            stored = connection.execute('select result from profile_candidate_batches').fetchall()
        assert token not in json.dumps(stored)


def test_profile_extraction_timeout_is_classified_and_redacted(tmp_path, caplog):
    token = 'synthetic-profile-timeout-token'

    def upstream(request):
        raise httpx.ReadTimeout(f'private {token}', request=request)

    settings = Settings(data_dir=tmp_path / 'data', port=18842)
    migrate(settings)
    adapter = ProviderAdapter(transport=httpx.MockTransport(upstream))
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:18842') as client:
        acknowledge_mock_destinations(client)
        assert client.put('/api/providers/deepseek/secret', json={'secret': token}).status_code == 204
        profile = client.post('/api/profiles', json={'name': '测试'}).json()
        text = '我正在研究合成传感器信号的时序分类，希望了解用小样本评估不同特征提取方法的稳健性，并比较其计算成本与泛化表现。'
        response = client.post('/api/profiles/' + profile['id'] + '/import/text', json={'text': text})
        assert response.status_code == 504
        assert response.json()['error']['code'] == 'PROVIDER_TIMEOUT'
        assert response.json()['error']['retryable'] is True
        assert token not in response.text + caplog.text
        assert 'private' not in response.text + caplog.text


def test_profile_document_import_preserves_provider_errors_and_redacts(tmp_path, caplog):
    token = 'synthetic-profile-document-token'

    def upstream(request):
        return httpx.Response(400, json={'error': f'private {token}'})

    settings = Settings(data_dir=tmp_path / 'data', port=18842)
    migrate(settings)
    adapter = ProviderAdapter(transport=httpx.MockTransport(upstream))
    with TestClient(create_app(settings, adapter), base_url='http://127.0.0.1:18842') as client:
        acknowledge_mock_destinations(client)
        assert client.put('/api/providers/deepseek/secret', json={'secret': token}).status_code == 204
        profile = client.post('/api/profiles', json={'name': '测试'}).json()
        endpoint = '/api/profiles/' + profile['id'] + '/import/document'
        response = client.post(endpoint, files={'file': ('cv.md', ('研究经历。' * 100).encode())},
                               data={'kind': 'cv'})
        assert response.status_code == 400
        assert response.json()['error']['code'] == 'PROVIDER_PARAMETERS'
        assert response.json()['error']['retryable'] is False
        assert token not in response.text + caplog.text
        assert 'private' not in response.text + caplog.text


def test_thinking_profile_budget_accounts_for_reasoning(tmp_path):
    from types import SimpleNamespace
    from xunwen.profiles.extract import ProviderProfileExtractor
    captured = []
    def upstream(request):
        captured.append(json.loads(request.content))
        frame = json.dumps({'choices': [{'delta': {'content': '{"items": []}'}, 'finish_reason': 'stop'}]})
        return httpx.Response(200, text=f'data: {frame}\n\ndata: [DONE]\n\n')
    adapter = ProviderAdapter(transport=httpx.MockTransport(upstream))
    adapter.write_secret('deepseek', None, 'profile-test-key')
    choice = adapter.choose('deepseek', model='deepseek-flash', thinking=True)
    from xunwen.cards.schema import EgressAckBody
    from xunwen.db import Store
    from xunwen.guides import GuideService
    settings = Settings(data_dir=tmp_path / 'data')
    migrate(settings)
    consent = GuideService(Store(settings.data_dir), adapter)
    consent.egress_ack(EgressAckBody(provider='deepseek', variant='default', scopes=['profile']))
    guides = SimpleNamespace(settings=lambda: None, choose=lambda *args, **kwargs: choice)
    extractor = ProviderProfileExtractor(guides, adapter)
    assert extractor.input_token_budget() == 1048576 - 13192 - extractor._overhead()
    assert extractor.extract(instructions='test', input_json='{}', schema={}) == {'items': []}
    assert captured[0]['max_tokens'] == 13192
