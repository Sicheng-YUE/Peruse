"""In-memory inputs for card, consent and cancellation tests. No network or fixtures."""
import io
import json
import threading

import httpx
import pytest
from fastapi.testclient import TestClient
from pypdf import PdfWriter

from peruse.api import create_app
from peruse.arxiv import Arxiv
from peruse.config import Settings
from peruse.migrate import migrate
from peruse.providers import ProviderAdapter
from peruse.schema import NormalizedPaperDoc, PaperBlock, ViewerAsset
from peruse.worker import Worker
from test_guides import enable
from test_providers import sse, choice_delta


def pdf_bytes(pages):
    pdf = PdfWriter()
    for _ in range(pages):
        pdf.add_blank_page(600, 800)
    data = io.BytesIO()
    pdf.write(data)
    return data.getvalue()


class Parser:
    def parse(self, paper_id, source, original, viewer, metadata):
        def block(key, kind, text, **fields):
            return PaperBlock(block_id=key, type=kind, markdown_latex=text, role="body", page=1,
                              section_path=[] if key == "h" else ["h"],
                              heading_level=1 if key == "h" else None, **fields)
        return NormalizedPaperDoc(schema_version=2, paper_id=paper_id, source_type=source, metadata=metadata,
            viewer_asset=ViewerAsset(url="/viewer"), blocks=[
                block("h", "heading", "Methods"), block("b", "paragraph", "Input and output"),
                block("f", "figure", "Figure 1: Input and output", bbox=(.1, .2, .9, .6))])


def activate_profile(client, name):
    profile = client.post("/api/profiles", json={"name": name, "interest_topics": [{"value": name}]})
    assert client.put("/api/profiles/active", json={"profile_id": profile.json()["id"]}).is_success


def post_cards(client, paper, body):
    return client.post(paper + "/cards", json=body)


def ack(client, scopes=("paper",), provider="deepseek", variant="default"):
    assert client.put("/api/settings/egress-ack", json=dict(provider=provider, variant=variant, scopes=scopes)).is_success


class CardsUpstream:
    def __init__(self):
        self.calls = []
        self.block_cards = set()
        self.block_state = threading.Event(), threading.Event()

    def __call__(self, request):
        body = json.loads(request.content)
        self.calls.append(body)
        key = body["messages"][-1]["content"].split("Card task: ")[-1].splitlines()[0]
        if key in self.block_cards:
            started, release = self.block_state

            class Stream(httpx.SyncByteStream):
                def __iter__(self):
                    started.set()
                    release.wait(8)
                    yield b"data: [DONE]\n\n"

                def close(self):
                    release.set()

            return httpx.Response(200, stream=Stream())
        item = dict(text="输入与输出", anchors=["b"])
        result = {
            "claims": dict(claims=[dict(claim=item)] * 3),
            "hotspots": dict(modules=[dict(title=x, summary=item) for x in ("Input", "Output")]),
            "modules": dict(nodes=[dict(id=x, title=x, mechanism=item) for x in ("Input", "Output")],
                            edges=[{"from": "Input", "to": "Output"}]),
            "symbols": dict(symbols=[]),
            "relevance": dict(summary=item, units=[dict(section_id="h", level="must", reason=item)]),
            "blueprint": dict(tldr=item, **{k: dict(sentence=item) for k in ("problem", "method", "result", "limitation")}),
        }[key]
        return sse(choice_delta(json.dumps(result)), choice_delta(finish="stop"))


@pytest.fixture
def service(tmp_path):
    settings = Settings(data_dir=tmp_path / "isolated")
    migrate(settings)
    upstream = CardsUpstream()
    adapter = ProviderAdapter(transport=httpx.MockTransport(upstream))
    worker = Worker(settings, Parser(), Arxiv(settings.data_dir), adapter)
    with TestClient(create_app(settings, adapter), base_url="http://127.0.0.1:8000") as client:
        data = client.post("/api/papers", files={"file": ("test.pdf", pdf_bytes(1))}).json()
        assert worker.run_one()
        paper = "/api/papers/" + data["paper_id"]
        yield client, worker, upstream, paper, adapter, client.get(paper + "/cards").json()["doc_version"]
