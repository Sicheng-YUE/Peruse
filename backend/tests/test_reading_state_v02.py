import io
from fastapi.testclient import TestClient
from pypdf import PdfWriter
from peruse.api import create_app
from peruse.arxiv import Arxiv
from peruse.config import Settings
from peruse.migrate import migrate
from peruse.schema import NormalizedPaperDoc, PaperBlock, ViewerAsset
from peruse.worker import Worker


def test_reading_shelf_conflicts_and_beacon(tmp_path):
    settings = Settings(data_dir=tmp_path)
    migrate(settings)
    class Parser:
        def parse(self, paper_id, source, original, viewer, metadata):
            return NormalizedPaperDoc(schema_version=2, paper_id=paper_id, source_type=source, metadata=metadata,
                viewer_asset=ViewerAsset(url='/viewer'), blocks=[
                    PaperBlock(block_id='a', type='figure', section_path=[], heading_level=None, markdown_latex='Figure 1 architecture', page=1, bbox=(.2,.2,.8,.8), role='body'),
                    PaperBlock(block_id='b', type='paragraph', section_path=[], heading_level=None, markdown_latex='body', page=1, role='body')])
    writer = PdfWriter(); writer.add_blank_page(width=612, height=792)
    content = io.BytesIO(); writer.write(content)
    worker = Worker(settings, Parser(), Arxiv(tmp_path))
    with TestClient(create_app(settings), base_url='http://127.0.0.1:8000') as client:
        paper = client.post('/api/papers', files={'file': ('test.pdf', content.getvalue())}).json()['paper_id']
        assert worker.run_one()
        path = f'/api/papers/{paper}/reading-state'
        assert client.get(path).json()['anchor'] is None
        patch = {'client_ts': 100, 'view': 'deepread', 'max_block_index': 1, 'anchor': {'block_id': 'b', 'page': 1, 'offset': .5}}
        result = client.put(path, json=patch).json()
        assert result['progress'] == .5 and result['doc_version']
        assert client.put(path, json={'client_ts': 99, 'view': 'panorama', 'max_block_index': 2}).json() == result
        assert client.post(path, content='{"client_ts":101,"max_block_index":2}', headers={'Content-Type': 'text/plain', 'Origin': 'http://127.0.0.1:8000'}).status_code == 204
        assert client.post(path, content='{"client_ts":102}', headers={'Content-Type': 'text/plain', 'Origin': 'http://evil.test'}).status_code == 403
        result = client.put(path, json={'client_ts': 103, 'max_block_index': 0}).json()
        assert result['progress'] == 1 and result['max_block_index'] == 2
        shelf = client.get(f'/api/papers/{paper}').json()['shelf']
        assert shelf['progress'] == 1 and shelf['resume']['block_id'] == 'b'
        assert shelf['cover_url'] and client.get(shelf['cover_url']).status_code == 200
        assert client.get('/api/health').json()['app'] == 'peruse'
