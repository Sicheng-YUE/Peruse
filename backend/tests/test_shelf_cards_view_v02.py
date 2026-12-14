from test_cards import service
from xunwen.cards.prompts import PROMPT_VERSION
from xunwen.cards.schema import CARD_SCHEMA
from xunwen.cards.store import CardResultRow, CardRunRow, selector_for
from xunwen.db import TaskRow


def add_run(worker, adapter, paper, version, *, key, lang, status, task_id, stamp, selector=None):
    choice = adapter.choose('deepseek')
    selector = selector or selector_for(choice)
    model = {'provider': choice.provider, 'variant': choice.variant, 'model': choice.model, 'thinking': choice.thinking}
    result = {'key': key, 'paper_id': paper, 'doc_version': version, 'template': 'cs_ai', 'lang': lang,
              'model': model, 'profile_key': None, 'created_at': stamp,
              'prefix': {'applied': False, 'headings_only': []}, 'discarded_anchor_count': 0,
              'dropped_evidence_count': 0, 'content': {}}
    with worker.store.write() as session:
        session.add(TaskRow(id=task_id, paper_id=paper, previous_id=None, status='succeeded', kind='cards', progress={}, error=None, last_event_id=0, created_at=stamp, updated_at=stamp))
        session.flush()
        session.add(CardRunRow(task_id=task_id, card_key=key, paper_id=paper, doc_version=version, selector=selector, status=status, error={} if status == 'failed' else None, created_at=stamp, started_at=stamp, finished_at=stamp))
        if status == 'ready':
            session.add(CardResultRow(key='result-'+task_id, paper_id=paper, doc_version=version, card_key=key, card_schema=CARD_SCHEMA, structure_schema=1, structure_version='2', prompt_version=PROMPT_VERSION, template='cs_ai', lang=lang, provider=choice.provider, variant=choice.variant, model=choice.model, thinking=choice.thinking, profile_key=None, selector=selector, result=result, created_at=stamp))


def assert_matches_view(client, paper):
    view = client.get(paper + '/cards')
    assert view.status_code == 200, view.text
    states = view.json()['cards']
    source = {key: card for key, card in states.items() if key != 'relevance'}
    ready = sum(card['state'] == 'ready' for card in source.values())
    assert client.get(paper).json()['shelf']['cards_ready'] == ready
    assert client.get(paper).json()['shelf']['cards_total'] == len(source)
    assert next(p for p in client.get('/api/papers').json()['items'] if p['id'] == paper.rsplit('/', 1)[1])['shelf']['cards_ready'] == ready
    return states


def test_other_selector_failed_does_not_hide_default_ready(service):
    client, worker, _, paper, adapter, version = service
    paper_id = paper.rsplit('/', 1)[1]
    add_run(worker, adapter, paper_id, version, key='blueprint', lang='zh', status='ready', task_id='ready-a', stamp='2025-01-01')
    add_run(worker, adapter, paper_id, version, key='blueprint', lang='zh', status='failed', task_id='failed-b', stamp='2025-01-02', selector='other-selector')
    states = assert_matches_view(client, paper)
    assert states['blueprint']['state'] == 'ready'
    plan = client.get(paper + '/egress', params={'card': 'blueprint'}).json()
    assert plan['will_hit_cache'] is True and plan['sends'] == []
    assert sum(v['state'] == 'ready' for k, v in states.items() if k != 'relevance') == 1


def test_english_result_does_not_count_for_default_chinese(service):
    client, worker, _, paper, adapter, version = service
    add_run(worker, adapter, paper.rsplit('/', 1)[1], version, key='claims', lang='en', status='ready', task_id='ready-en', stamp='2025-01-01')
    states = assert_matches_view(client, paper)
    assert states['claims']['state'] in {'missing', 'unavailable'}
    assert client.get(paper + '/egress', params={'card': 'claims'}).json()['will_hit_cache'] is False
    assert sum(v['state'] == 'ready' for k, v in states.items() if k != 'relevance') == 0


def test_egress_preview_destinations_and_confirmation(service):
    client, _, upstream, paper, _, _ = service
    for provider, variant, model in [('deepseek', 'default', 'deepseek-flash'), ('qwen', 'cn', 'qwen-plus'), ('kimi', 'ai', 'kimi-k2.5')]:
        params = {'use': 'cards', 'card': 'blueprint', 'provider': provider, 'variant': variant, 'model': model}
        response = client.get(paper + '/egress', params=params)
        assert response.status_code == 200, response.text
        plan = response.json()
        assert plan['destination']['provider'] == provider and plan['destination']['variant'] == variant
        assert plan['model'] == model and plan['acknowledged'] is False
        assert plan['sends'] and all('text' not in item for item in plan['sends'])
        assert 'api.deepseek.com' not in response.text and 'A randomized study' not in response.text
        assert client.post('/api/settings/egress-ack', json={'provider': provider, 'variant': variant, 'scopes': ['paper']}).status_code == 200
        assert client.get(paper + '/egress', params=params).json()['acknowledged'] is True
    batch = client.get(paper + '/egress', params={'use': 'cards'}).json()
    assert {'cell_index', 'figure_labels'} <= {item['what'] for item in batch['sends']}
    assert client.get(paper + '/egress', params={'card': 'hotspots:missing'}).status_code == 422
    assert upstream.calls == []


def test_shelf_queries_do_not_grow_per_paper(service):
    from sqlalchemy import event
    from sqlalchemy.engine import Engine
    from test_cards import pdf_bytes

    client, worker, _upstream, _paper, _adapter, _version = service
    statements = []
    def count(_conn, _cursor, statement, _parameters, _context, _executemany):
        if statement.lstrip().upper().startswith('SELECT'):
            statements.append(statement)
    def read_count():
        statements.clear()
        response = client.get('/api/papers')
        assert response.status_code == 200, response.text
        return len(statements), response.json()['items']
    event.listen(Engine, 'before_cursor_execute', count)
    try:
        first_count, first = read_count()
        for index in range(5):
            response = client.post('/api/papers', files={'file': (f'p{index}.pdf', pdf_bytes(3) + f'\n%{index}'.encode())})
            assert response.status_code == 202
            assert worker.run_one()
        many_count, many = read_count()
        assert len(first) == 1 and len(many) == 6
        assert many_count == first_count
        assert many_count <= 6
    finally:
        event.remove(Engine, 'before_cursor_execute', count)
