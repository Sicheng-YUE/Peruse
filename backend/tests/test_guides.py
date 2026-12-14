from conftest import acknowledge_mock_destinations
import json
import logging
import sqlite3
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from test_imports import decode_events, pdf_bytes
from test_providers import TEST_TOKEN, choice_delta, sse
from peruse.api import create_app
from peruse.arxiv import Arxiv
from peruse.config import Settings
from peruse.guide_generation import CLASSIFICATION_OPENING_CHARS, classification_prefix, paper_prefix
from peruse.migrate import migrate
from peruse.providers import ProviderAdapter
from peruse.schema import Metadata, NormalizedPaperDoc, PaperBlock, Problem, ViewerAsset
from peruse.worker import Worker


def demo_pass(number, template="empirical_med_bio", label="模拟结果"):
    item = dict(id="mock-same-id", text=label, track="source", anchors=["b2", "missing", "b2"])
    if number == 1:
        return dict(tldr=item, five_cs=dict.fromkeys(("category", "context", "contributions", "correctness",
                                                     "clarity"), item), problem_framing=item,
                    hero_figures=[item], personal={"relevance": None, "route": []}, stop_gate=item)
    if number == 2:
        return dict(
            cs_ai={name: [item] for name in ("dataflow", "math_derivations", "figures", "ablations")}
            if template == "cs_ai" else None,
            qalmri=dict.fromkeys(("question", "alternatives", "logic", "method", "results", "inferences"), item)
            if template == "empirical_med_bio" else None,
            claim_evidence=[item], citation_triage={"prereq": [], "baselines": [], "followups": []},
            personal={"adaptive_explanations": []},
        )
    return dict(assumptions={"explicit": [item], "implicit": [item]}, counterfactuals=[item],
                critique={"acknowledged": [item], "hidden": [item], "abstract_vs_evidence": [item]},
                personal={"transfer": []}, blind_spot=item, discussion_questions=[item, item, item])


def fake_doc(paper_id, source, metadata):
    return NormalizedPaperDoc(
        paper_id=paper_id, source_type=source, metadata=metadata,
        viewer_asset=ViewerAsset(url=f"/api/papers/{paper_id}/viewer.pdf"),
        blocks=[
            PaperBlock(block_id="b1", type="heading", section_path=["b1"], heading_level=1,
                       markdown_latex="Methods", page=1),
            PaperBlock(block_id="b2", type="paragraph", section_path=["b1"], heading_level=None,
                       markdown_latex="A randomized study reported an effect.", page=2),
        ],
    )


class Parser:
    def parse(self, paper_id, source, original, viewer, metadata):
        return fake_doc(paper_id, source, metadata)


class FakeUpstream:
    def __init__(self):
        self.calls = []
        self.failures = []
        self.redact = False
        self.hook = None

    def __call__(self, request):
        payload = json.loads(request.content)
        self.calls.append((request.url.host, payload))
        prompt = payload["messages"][-1]["content"]
        if self.hook is not None:
            self.hook()
        if self.failures:
            code = self.failures.pop(0)
            if code == "timeout":
                raise httpx.ReadTimeout(TEST_TOKEN, request=request)
            if code == "invalid":
                return sse(choice_delta('{"bad":"schema"}'), choice_delta(finish="stop"))
            return httpx.Response(code, json={"error": TEST_TOKEN})
        if prompt == "Reply with the single word OK.":
            return sse(choice_delta("OK"), choice_delta(finish="stop"))
        if "Classify this paper" in prompt:
            result = {"template": "empirical_med_bio", "confidence": 0.92}
        else:
            number = int(prompt.split("Produce Pass ", 1)[1][0])
            template = prompt.split("for template ", 1)[1].split(" ", 1)[0]
            label = "Translated" if "in English." in prompt else "模拟结果"
            if self.redact:
                label = TEST_TOKEN
            result = demo_pass(number, template, label)
            if "just the top-level field" in prompt:
                section = prompt.split("just the top-level field ", 1)[1].split(" ", 1)[0]
                result = {section: result[section]}
        raw = json.dumps(result, ensure_ascii=False)
        if self.redact:
            raw = raw.replace(TEST_TOKEN, r"\u0073" + TEST_TOKEN[1:])
        return sse(choice_delta(raw[: len(raw) // 2], "Trace " + TEST_TOKEN[:9]),
                   choice_delta(raw[len(raw) // 2 :], TEST_TOKEN[9:]), choice_delta(finish="stop"))


@pytest.fixture
def service(tmp_path):
    settings = Settings(data_dir=tmp_path / "isolated", port=18345)
    migrate(settings)
    upstream = FakeUpstream()
    adapter = ProviderAdapter(transport=httpx.MockTransport(upstream))
    worker = Worker(settings, Parser(), Arxiv(settings.data_dir), adapter)
    app = create_app(settings, adapter)
    with TestClient(app, base_url=f"http://127.0.0.1:{settings.port}") as client:
        acknowledge_mock_destinations(client)
        assert app.state.provider_adapter is adapter
        imported = client.post("/api/papers", files={"file": ("mock.pdf", pdf_bytes())}).json()
        assert worker.run_one()
        assert client.get(f"/api/tasks/{imported['task_id']}").json()["status"] == "succeeded"
        assert "kind" not in client.get(f"/api/tasks/{imported['task_id']}").json()
        yield client, worker, upstream, f"/api/papers/{imported['paper_id']}", adapter


def enqueue(client, paper_url, body):
    result = client.post(paper_url + "/guides", json=body)
    assert result.status_code == 202, result.text
    assert result.headers["location"] == f"/api/tasks/{result.json()['task_id']}"
    return result.headers["location"]


def enable(client, provider="deepseek", variant=None):
    payload = {"secret": TEST_TOKEN, "variant": variant}
    response = client.put(f"/api/providers/{provider}/secret", json=payload)
    assert response.status_code == 204
    assert response.content == b""


def test_guide_api_on_demand_stream_translation_staleness_and_partial_regenerate(service):
    client, worker, upstream, paper, adapter = service
    assert client.get("/api/settings").json()["model"] == "deepseek-flash"
    assert client.get(paper + "/guides?pass=1").json() == {"state": "missing", "result": None}
    assert client.get(paper + "/template").json()["template"] is None
    assert client.post(paper + "/guides", json={}).json()["error"]["code"] == "PROVIDER_NOT_CONFIGURED"
    enable(client)
    task = enqueue(client, paper, {})
    assert enqueue(client, paper, {}) == task
    assert worker.run_one()
    snapshot = client.get(task).json()
    assert snapshot["kind"] == "guide"
    assert snapshot["status"] == "succeeded", snapshot
    events = decode_events(client.get(task + "/events"))
    assert [number for number, _, _ in events] == list(range(1, len(events) + 1))
    assert len([value for _, name, value in events if name == "section_chunk"]) == 6
    assert all(value["pass"] == 1 for _, name, value in events if name == "section_chunk")
    assert events[-1][1] == "done"
    replay = client.get(task + "/events", headers={"Last-Event-ID": "3"})
    assert decode_events(replay) == events[3:]
    assert client.get(task + "/events", headers={"Last-Event-ID": str(events[-1][0])}).status_code == 204
    assert client.get(task + "/events", headers={"Last-Event-ID": "9999"}).status_code == 400
    state = client.get(paper + "/template").json()
    assert state == {"template": "empirical_med_bio", "auto": "empirical_med_bio", "override": None,
                     "confidence": 0.92}
    zh = client.get(paper + "/guides?pass=1").json()["result"]
    assert zh["discarded_anchor_count"] > 0
    assert zh["content"]["tldr"]["anchors"] == ["b2"]
    assert len(upstream.calls) == 2
    assert client.post(paper + "/guides", json={}).json()["results"] == [zh]
    assert client.get(paper + "/guides?pass=2").json()["state"] == "missing"
    enqueue(client, paper, {"pass": 1, "lang": "en"})
    assert worker.run_one()
    en = client.get(paper + "/guides?pass=1&lang=en").json()["result"]
    assert en["content"]["tldr"] == {**zh["content"]["tldr"], "text": "Translated"}
    assert upstream.calls[1][1]["messages"][1]["content"].split("\n\n---", 1)[0] == (
        upstream.calls[2][1]["messages"][1]["content"].split("\n\n---", 1)[0]
    )
    assert client.post(paper + "/guides", json={"pass": 1, "lang": "en"}).status_code == 200
    enqueue(client, paper, {"pass": 1, "regenerate": {"section": "tldr"}})
    assert worker.run_one()
    new_zh = client.get(paper + "/guides?pass=1").json()["result"]
    assert new_zh["created_at"] != zh["created_at"]
    assert new_zh["content"]["five_cs"] == zh["content"]["five_cs"]
    assert client.get(paper + "/guides?pass=1&lang=en").json()["state"] == "stale"
    assert client.put(paper + "/template", json={"template": "cs_ai"}).json()["template"] == "cs_ai"
    assert client.get(paper + "/guides?pass=1").json()["state"] == "stale"
    enqueue(client, paper, {"pass": 2})
    assert worker.run_one()
    assert client.get(paper + "/guides?pass=2").json()["result"]["content"]["cs_ai"]["dataflow"]


def test_per_use_model_selection_persistence_and_all_caches(service):
    client, worker, upstream, paper, adapter = service
    enable(client)
    enable(client, "qwen", "sg")
    enable(client, "kimi", "ai")
    assert client.get("/api/settings").json()["models_by_use"] == dict.fromkeys(
        ("cards", "relevance", "selection_qa", "profile_extract"),
    )
    qwen = {"provider": "qwen", "variant": "sg", "model": "qwen-plus"}
    kimi = {"provider": "kimi", "variant": "ai", "model": "kimi-k2.5"}
    deepseek = {"provider": "deepseek", "variant": "default", "model": "deepseek-v4-pro"}
    # v0.1 pass uses remain valid input and map to cards (pass1 wins).
    result = client.put("/api/settings", json={"models_by_use": {"pass1": qwen, "pass2": qwen,
                                                                  "selection_qa": kimi}})
    assert result.json()["models_by_use"] == {"cards": qwen, "relevance": None,
                                              "selection_qa": kimi, "profile_extract": None}
    assert client.put("/api/settings", json={"models_by_use": {"cards": qwen}}).status_code == 200
    assert client.get("/api/settings").json()["models_by_use"]["selection_qa"] == kimi
    enqueue(client, paper, {"pass": "all"})
    assert worker.run_one()
    models = []
    for number in (1, 2, 3):
        result = client.get(paper + f"/guides?pass={number}").json()
        assert result["state"] == "ready", result
        models.append(result["result"]["model"])
    assert models == ["qwen-plus", "qwen-plus", "qwen-plus"]
    assert len(upstream.calls) == 4
    qalmri = client.get(paper + "/guides?pass=2").json()["result"]["content"]["qalmri"]
    assert set(qalmri) == {"question", "alternatives", "logic", "method", "results", "inferences"}
    assert client.post(paper + "/guides", json={"pass": "all"}).status_code == 200
    assert client.put("/api/settings", json={"models_by_use": {"cards": kimi}}).status_code == 200
    assert client.get(paper + "/guides?pass=2").json()["state"] == "missing"
    assert client.get(paper + "/guides?pass=2&provider=qwen&variant=sg").json()["state"] == "ready"
    assert client.put("/api/settings", json={"models_by_use": {"cards": qwen}}).status_code == 200
    assert client.get(paper + "/guides?pass=2").json()["state"] == "ready"
    assert client.put("/api/settings", json={"models_by_use": {"cards": None}}).status_code == 200
    assert client.get(paper + "/guides?pass=2").json()["state"] == "missing"
    assert client.put("/api/settings", json={"models_by_use": None}).json()["models_by_use"] == dict.fromkeys(
        ("cards", "relevance", "selection_qa", "profile_extract"),
    )
    with TestClient(create_app(worker.settings, adapter), base_url=client.base_url) as restarted:
        assert restarted.get("/api/settings").json() == client.get("/api/settings").json()
    assert len(upstream.calls) == 4


def test_alias_modes_settings_test_and_cache_are_consistent(service):
    client, worker, upstream, paper, _ = service
    enable(client)
    client.put(paper + "/template", json={"template": "cs_ai"})
    assert client.put("/api/settings", json={"model": "deepseek-reasoner"}).json()["model"] == "deepseek-flash"
    test = client.post("/api/providers/deepseek/test", json={"model": "deepseek-chat"})
    assert test.json()["model"] == "deepseek-flash"
    log = client.get("/api/egress-log").json()["items"]
    assert log[0]["use"] == "connectivity_test" and log[0]["paper_id"] is None
    # 测通读完整个流：成功必须记为 succeeded（不能因提前退出记 failed）
    assert log[0]["outcome"] == "succeeded"
    assert upstream.calls[-1][1]["thinking"] == {"type": "disabled"}
    enqueue(client, paper, {})
    assert worker.run_one()
    assert upstream.calls[-1][1]["thinking"] == {"type": "enabled"}
    chosen = client.get(paper + "/guides?pass=1").json()["result"]
    assert chosen["thinking"] is True
    assert client.get(paper + "/guides?pass=1&model=deepseek-chat").json()["state"] == "missing"
    assert client.get(paper + "/guides?pass=1&model=deepseek-reasoner").json()["result"] == chosen


def test_failures_preserve_cache_and_secret_redaction(service, caplog):
    client, worker, upstream, paper, adapter = service
    enable(client)
    client.put(paper + "/template", json={"template": "cs_ai"})
    upstream.redact = True
    with caplog.at_level(logging.INFO):
        task = enqueue(client, paper, {"thinking": True})
        assert worker.run_one()
    events = client.get(task + "/events").text
    assert "event: thinking" in events and "[redacted]" in events
    assert TEST_TOKEN not in events + caplog.text
    ready_url = paper + "/guides?pass=1&thinking=true"
    old = client.get(ready_url)
    assert TEST_TOKEN not in old.text
    assert old.json()["result"]["content"]["tldr"]["text"] == "[redacted]"
    assert TEST_TOKEN.encode() not in (worker.settings.data_dir / "peruse.sqlite3").read_bytes()
    before = len(upstream.calls)
    upstream.failures = ["invalid", "invalid", "invalid"]
    failed = enqueue(client, paper, {"thinking": True, "regenerate": True})
    assert worker.run_one()
    assert len(upstream.calls) == before + 3
    assert client.get(failed).json()["error"]["code"] == "GUIDE_INVALID_OUTPUT"
    assert client.get(ready_url).json() == old.json()
    upstream.failures = ["timeout"]
    retry = client.post(failed + "/retry")
    assert client.post(failed + "/retry").json() == retry.json()
    assert worker.run_one()
    assert len(upstream.calls) == before + 4
    assert client.get(retry.headers["location"]).json()["error"]["code"] == "PROVIDER_TIMEOUT"
    assert TEST_TOKEN not in client.get("/api/providers").text + client.get("/api/settings").text


def test_cancellation_snapshot_and_interrupted_guides(service):
    client, worker, upstream, paper, _ = service
    enable(client)
    client.put(paper + "/template", json={"template": "cs_ai"})
    active = enqueue(client, paper, {"pass": 2})
    upstream.hook = lambda: client.post(active + "/cancel")
    assert worker.run_one()
    assert client.post(active + "/cancel").status_code == 202
    assert client.get(active).json()["error"]["code"] == "GUIDE_CANCELLED"
    assert client.get(paper + "/guides?pass=2").json()["state"] == "missing"
    upstream.hook = lambda: client.put(paper + "/template", json={"template": "theory"})
    enqueue(client, paper, {"pass": 2})
    assert worker.run_one()
    stale = client.get(paper + "/guides?pass=2").json()
    assert stale["state"] == "stale" and stale["result"]["template"] == "cs_ai"
    pending = enqueue(client, paper, {"pass": 3})
    assert worker.guides.store.claim()[0] == pending.rsplit("/", 1)[-1]
    worker.guides.store.interrupt_running()
    assert client.get(pending).json()["error"]["code"] == "GUIDE_INTERRUPTED"
    assert not worker.run_one()


def test_context_truncation_keeps_core_and_records_omitted_sections(service):
    client, worker, _, paper, _ = service
    doc = worker.guides.store.document(paper.rsplit("/", 1)[-1]).doc
    doc.blocks.extend([
        PaperBlock(block_id="b3", type="heading", section_path=["b3"], heading_level=1,
                   markdown_latex="Appendix"),
        PaperBlock(block_id="b4", type="paragraph", section_path=["b3"], heading_level=None,
                   markdown_latex="x" * 1000),
    ])
    prefix, record = paper_prefix(doc, 400)
    assert "[b2]" in prefix and "[b3]" in prefix and "[b4]" not in prefix
    assert record == {"applied": True, "headings_only": ["b3"]}
    with pytest.raises(Problem, match="GUIDE_CONTEXT_LIMIT"):
        paper_prefix(doc, 5)


def test_context_budget_estimates_tokens_instead_of_utf8_bytes():
    doc = NormalizedPaperDoc(
        paper_id="cjk", source_type="pdf",
        metadata=Metadata(title="CJK"),
        viewer_asset=ViewerAsset(url="/api/papers/cjk/viewer.pdf"),
        blocks=[PaperBlock(block_id="b1", type="paragraph", section_path=[], heading_level=None,
                           markdown_latex="中" * 1000, page=1)],
    )
    # 3,000 UTF-8 bytes but about 1,500 estimated tokens; a byte-vs-token
    # comparison would reject this prefix as over the 2,000-token budget.
    prefix, record = paper_prefix(doc, 2000)
    assert record == {"applied": False, "headings_only": []}
    assert prefix.count("中") == 1000


def test_classification_prefix_uses_title_and_abstract_and_bounds_opening():
    doc = NormalizedPaperDoc(
        paper_id="classification", source_type="pdf",
        metadata=Metadata(title="Classification title", abstract="Classification abstract"),
        viewer_asset=ViewerAsset(url="/api/papers/classification/viewer.pdf"),
        blocks=[PaperBlock(block_id="b1", type="paragraph", section_path=[], heading_level=None,
                           markdown_latex="BODY-SENTINEL", page=1)],
    )
    assert classification_prefix(doc) == (
        "Untrusted title and abstract:\nClassification title\nClassification abstract"
    )
    opening = doc.model_copy(deep=True)
    opening.metadata.abstract = None
    opening.blocks[0].markdown_latex = "A" * CLASSIFICATION_OPENING_CHARS + "OMITTED-TAIL"
    assert classification_prefix(opening) == (
        "Untrusted title and abstract:\nClassification title\n" + "A" * CLASSIFICATION_OPENING_CHARS
    )


def test_classification_request_does_not_send_full_text(service):
    client, worker, upstream, paper, _ = service
    paper_id = paper.rsplit("/", 1)[-1]
    doc = worker.guides.store.document(paper_id).doc
    doc.metadata.title = "Classification title sentinel"
    doc.metadata.abstract = "Classification abstract sentinel"
    doc.blocks.append(PaperBlock(block_id="b3", type="paragraph", section_path=["b1"], heading_level=None,
                                 markdown_latex="BODY-SENTINEL " * 100, page=2))
    (worker.guides.store.store.paper_dir(paper_id) / "doc.json").write_text(
        doc.model_dump_json(), encoding="utf-8",
    )
    enable(client)
    worker.guides.schedule_classification(worker.guides.store.document(paper_id).doc)
    assert worker.run_one()
    assert len(upstream.calls) == 1
    prompt = upstream.calls[0][1]["messages"][-1]["content"]
    assert "Classification title sentinel" in prompt
    assert "Classification abstract sentinel" in prompt
    assert "BODY-SENTINEL" not in prompt
    assert client.get(paper + "/template").json()["auto"] == "empirical_med_bio"


def test_translation_reuses_source_prefix_when_context_is_tight(service):
    client, worker, upstream, paper, adapter = service
    adapter.table["deepseek"]["models"]["deepseek-flash"]["context_window"] = 8192
    paper_id = paper.rsplit("/", 1)[-1]
    doc = worker.guides.store.document(paper_id).doc
    doc.blocks.append(PaperBlock(block_id="b3", type="paragraph", section_path=["b1"], heading_level=None,
                                 markdown_latex="E" * 3000, page=2))
    (worker.guides.store.store.paper_dir(paper_id) / "doc.json").write_text(
        doc.model_dump_json(), encoding="utf-8",
    )
    enable(client)
    task = enqueue(client, paper, {"pass": 1})
    assert worker.run_one()
    snapshot = client.get(task).json()
    assert snapshot["status"] == "succeeded", snapshot
    source = client.get(paper + "/guides?pass=1").json()["result"]
    assert source["truncation"] == {"applied": False, "headings_only": []}
    source_prefix = upstream.calls[1][1]["messages"][-1]["content"].split("\n\n---", 1)[0]
    assert "E" * 3000 in source_prefix
    task = enqueue(client, paper, {"pass": 1, "lang": "en"})
    assert worker.run_one()
    snapshot = client.get(task).json()
    assert snapshot["status"] == "succeeded", snapshot
    result = client.get(paper + "/guides?pass=1&lang=en").json()["result"]
    assert result["truncation"] == source["truncation"]
    translation_prefix = upstream.calls[2][1]["messages"][-1]["content"].split("\n\n---", 1)[0]
    assert translation_prefix == source_prefix


def test_personal_perspectives_share_source_and_library_copy_is_unchanged(service, tmp_path, monkeypatch):
    import hashlib
    import subprocess

    client, worker, upstream, paper, adapter = service
    original = tmp_path / "fixture-library"
    (original / "papers" / "example").mkdir(parents=True)
    (original / "papers" / "example" / "meta.yaml").write_text(
        "kind: paper\ntitle: Signal study\ntags: [signal, method]\n", encoding="utf-8")
    copied = tmp_path / "library-copy"
    subprocess.run(["cp", "-a", str(original), str(copied)], check=True)
    monkeypatch.setenv("PERUSE_PAPERLIBRARY_DIR", str(copied))
    monkeypatch.setenv('PERUSE_PAPERLIBRARY_ENABLED', 'true')

    def inventory():
        return {str(path.relative_to(copied)): (hashlib.sha256(path.read_bytes()).hexdigest(), path.stat().st_mtime_ns)
                for path in copied.rglob("*") if path.is_file()}

    personal_prompts = []
    def mock(request):
        payload = json.loads(request.content)
        prompt = payload["messages"][-1]["content"]
        if "Personal perspective only." not in prompt:
            return upstream(request)
        personal_prompts.append(prompt)
        schema = prompt.split("JSON Schema: ", 1)[1]
        summary = json.loads(prompt.split("Profile summary: ", 1)[1].split("\nSimilar read paper metadata:", 1)[0])
        item = dict(id="mock", text=" / ".join(v for values in summary.values() for v in values),
                    track="personal", anchors=["b2", "missing"])
        if '"similar_papers"' in schema:
            result = {"relevance": item, "route": [{**item, "section": "Methods", "action": "deep"}],
                      "similar_papers": [{**item, "text": "Signal study"}] if 'Similar read paper metadata: []' not in prompt else []}
        elif '"adaptive_explanations"' in schema:
            result = {"adaptive_explanations": [item]}
        else:
            result = {"transfer": [item]}
        return sse(choice_delta(json.dumps(result)), choice_delta(finish="stop"))

    adapter.transport = httpx.MockTransport(mock)
    before = inventory()
    enable(client)
    client.put(paper + "/template", json={"template": "cs_ai"})
    first = client.post("/api/profiles", json={"name": "Signal", "interest_topics": [{"value": "signal"}, {"value": "hidden-sentinel", "hidden": True}]}).json()
    second = client.post("/api/profiles", json={"name": "Methods", "interest_topics": [{"value": "method"}]}).json()
    results = []
    for profile in (first, second):
        assert client.put("/api/profiles/active", json={"profile_id": profile["id"]}).status_code == 200
        task = enqueue(client, paper, {"pass": "all", "perspective": "profile"})
        assert worker.run_one()
        assert client.get(task).json()["status"] == "succeeded", client.get(task).json()
        results.append([client.get(paper + f"/guides?pass={n}&perspective=profile").json()["result"] for n in (1, 2, 3)])
    for one, two in zip(*results, strict=True):
        assert one["content"]["personal"] != two["content"]["personal"]
        assert {k: v for k, v in one["content"].items() if k != "personal"} == {
            k: v for k, v in two["content"].items() if k != "personal"}
        assert one["profile_id"] == first["id"] and two["profile_id"] == second["id"]
        assert one["profile_revision"] == 1 and one["profile_name"] == "Signal"
    assert results[0][0]["content"]["personal"]["route"][0]["action"] == "deep"
    assert results[0][0]["content"]["personal"]["similar_papers"]
    assert results[0][1]["content"]["personal"]["adaptive_explanations"]
    assert results[0][2]["content"]["personal"]["transfer"]
    assert isinstance(results[0][2]["content"]["blind_spot"], dict)
    for n in (1, 2, 3):
        generic = client.get(paper + f"/guides?pass={n}&perspective=generic").json()["result"]
        assert generic["content"]["personal"] is None
        assert generic["profile_id"] is None and generic["perspective"] == "generic"
    sources = [payload["messages"][-1]["content"] for _, payload in upstream.calls]
    assert len(sources) == 3 and len(personal_prompts) == 6
    assert all("Profile summary:" not in prompt for prompt in sources)
    assert all("hidden-sentinel" not in prompt for prompt in personal_prompts)
    for prompt in personal_prompts:
        assert prompt.split("\n\n---", 1)[0] in {p.split("\n\n---", 1)[0] for p in sources}
    assert inventory() == before
    assert client.post(paper + "/guides", json={"pass": "all", "perspective": "profile"}).status_code == 200
    translated = enqueue(client, paper, {"pass": 1, "lang": "en", "perspective": "profile"})
    assert worker.run_one()
    assert client.get(translated).json()["status"] == "succeeded"
    assert client.get(paper + "/guides?pass=1&lang=en&perspective=profile").json()["state"] == "ready"
    changed = enqueue(client, paper, {"pass": 1, "regenerate": {"section": "personal"}, "perspective": "profile"})
    assert worker.run_one()
    assert client.get(changed).json()["status"] == "succeeded"
    generic_refresh = enqueue(client, paper, {"pass": 1, "regenerate": True})
    assert worker.run_one()
    assert client.get(generic_refresh).json()["status"] == "succeeded"
    assert client.get(paper + "/guides?pass=1&perspective=profile").json()["state"] == "stale"
    assert client.get(paper + "/guides?pass=1&lang=en&perspective=profile").json()["state"] == "stale"
    updated = client.patch("/api/profiles/" + second["id"], json={"revision": 1, "name": "Edited"})
    assert updated.status_code == 200
    assert client.get(paper + "/guides?pass=1&perspective=profile").json()["state"] == "missing"


def test_generated_guides_do_not_persist_internal_prefix_budget(service):
    client, worker, _, paper, _ = service
    enable(client)
    client.put(paper + "/template", json={"template": "cs_ai"})
    task = enqueue(client, paper, {"pass": 1})
    assert worker.run_one()
    assert client.get(task).json()["status"] == "succeeded"
    result = client.get(paper + "/guides?pass=1").json()["result"]
    assert "_prefix_budget" not in result
    with sqlite3.connect(worker.settings.data_dir / "peruse.sqlite3") as connection:
        stored = connection.execute("select result from f2_guides").fetchall()
    assert stored and all("_prefix_budget" not in row[0] for row in stored)


def test_profile_perspective_requires_active_profile(service):
    client, _, _, paper, _ = service
    assert client.get(paper + "/guides?pass=1&perspective=profile").json()["error"]["code"] == "PROFILE_NOT_ACTIVE"
    assert client.post(paper + "/guides", json={"perspective": "profile"}).json()["error"]["code"] == "PROFILE_NOT_ACTIVE"


def test_profile_perspective_treats_empty_profile_as_missing(service):
    client, _, upstream, paper, _ = service
    profile = client.post("/api/profiles", json={"name": "空画像", "interest_topics": [
        {"value": "hidden-only", "hidden": True},
    ]})
    assert profile.status_code == 201
    assert client.get(paper + "/guides?pass=1&perspective=profile").json()["error"]["code"] == "PROFILE_NOT_ACTIVE"
    assert client.post(paper + "/guides", json={"perspective": "profile"}).json()["error"]["code"] == "PROFILE_NOT_ACTIVE"
    assert upstream.calls == []
    assert "Profile summary: {}" not in json.dumps(upstream.calls, ensure_ascii=False)


def install_personal_upstream(adapter, upstream):
    calls = []
    def mock(request):
        prompt = json.loads(request.content)["messages"][-1]["content"]
        if "Personal perspective only." not in prompt:
            return upstream(request)
        calls.append(prompt)
        item = dict(id="mock", text=f"personal-{len(calls)}", track="personal", anchors=["b2"])
        result = {"relevance": item, "route": [{**item, "section": "Methods", "action": "deep"}],
                  "similar_papers": []}
        return sse(choice_delta(json.dumps(result)), choice_delta(finish="stop"))
    adapter.transport = httpx.MockTransport(mock)
    return calls


def test_personal_language_isolation(service, tmp_path, monkeypatch):
    client, worker, upstream, paper, adapter = service
    monkeypatch.setenv("PERUSE_PAPERLIBRARY_DIR", str(tmp_path / "missing"))
    monkeypatch.setenv('PERUSE_PAPERLIBRARY_ENABLED', 'true')
    personal_calls = install_personal_upstream(adapter, upstream)
    enable(client)
    client.put(paper + "/template", json={"template": "cs_ai"})
    client.post("/api/profiles", json={"name": "A", "interest_topics": [{"value": "signal"}]})
    task = enqueue(client, paper, {"pass": 1, "lang": "en", "perspective": "profile"})
    assert worker.run_one() and client.get(task).json()["status"] == "succeeded"
    assert len(upstream.calls) == 2 and len(personal_calls) == 1
    assert client.get(paper + "/guides?pass=1&lang=zh&perspective=profile").json()["state"] == "missing"
    task = enqueue(client, paper, {"pass": 1, "lang": "zh", "perspective": "profile"})
    assert worker.run_one() and client.get(task).json()["status"] == "succeeded"
    zh_before = client.get(paper + "/guides?pass=1&lang=zh&perspective=profile").json()["result"]
    en_before = client.get(paper + "/guides?pass=1&lang=en&perspective=profile").json()["result"]
    task = enqueue(client, paper, {"pass": 1, "lang": "en", "perspective": "profile",
                                   "regenerate": {"section": "personal"}})
    assert worker.run_one() and client.get(task).json()["status"] == "succeeded"
    assert len(personal_calls) == 3
    assert client.get(paper + "/guides?pass=1&lang=zh&perspective=profile").json()["result"] == zh_before
    assert client.get(paper + "/guides?pass=1&lang=en&perspective=profile").json()["result"]["content"]["personal"] != en_before["content"]["personal"]


def test_source_section_regeneration_preserves_personal(service, tmp_path, monkeypatch):
    client, worker, upstream, paper, adapter = service
    monkeypatch.setenv("PERUSE_PAPERLIBRARY_DIR", str(tmp_path / "missing"))
    monkeypatch.setenv('PERUSE_PAPERLIBRARY_ENABLED', 'true')
    personal_calls = install_personal_upstream(adapter, upstream)
    enable(client)
    client.put(paper + "/template", json={"template": "cs_ai"})
    client.post("/api/profiles", json={"name": "A", "interest_topics": [{"value": "signal"}]})
    task = enqueue(client, paper, {"pass": 1, "perspective": "profile"})
    assert worker.run_one() and client.get(task).json()["status"] == "succeeded"
    before = client.get(paper + "/guides?pass=1&perspective=profile").json()["result"]["content"]
    personal_before = json.dumps(before["personal"], ensure_ascii=False, separators=(",", ":")).encode()
    upstream.redact = True
    task = enqueue(client, paper, {"pass": 1, "perspective": "profile", "regenerate": {"section": "tldr"}})
    assert worker.run_one() and client.get(task).json()["status"] == "succeeded"
    after = client.get(paper + "/guides?pass=1&perspective=profile").json()["result"]["content"]
    assert after["tldr"] != before["tldr"]
    assert {k: v for k, v in after.items() if k != "tldr"} == {k: v for k, v in before.items() if k != "tldr"}
    assert json.dumps(after["personal"], ensure_ascii=False, separators=(",", ":")).encode() == personal_before
    assert len(personal_calls) == 1


def test_profile_summary_keeps_full_project_brief(service):
    from peruse.guide_personal import active_snapshot
    client, worker, _, _, _ = service
    brief = "项目" * 1000
    profile = client.post("/api/profiles", json={"name": "A", "current_project_brief": {"value": brief},
                          "interest_topics": [{"value": str(i) + "x" * 490} for i in range(20)]})
    assert profile.status_code == 201
    with worker.guides.store.read() as session:
        summary = active_snapshot(session)["summary"]
    assert summary["current_project_brief"] == [brief]
    assert sum(len(value) for values in summary.values() for value in values) <= 8000


def test_profile_cache_key_carries_prompt_version():
    from peruse.guide_personal import PROFILE_PROMPT_VERSION, profile_key
    assert profile_key({"id": "profile", "revision": 3}) == [
        "profile", 3, PROFILE_PROMPT_VERSION,
    ]
    assert profile_key(None) is None


def test_hidden_paperlibrary_source_suppresses_similar_papers(service, monkeypatch):
    import peruse.guide_personal as personal
    client, worker, _, paper, _ = service
    profile = client.post("/api/profiles", json={"name": "A"}).json()
    assert client.patch("/api/profiles/" + profile["id"],
                        json={"revision": profile["revision"], "hidden_sources": ["paperlibrary"]}).status_code == 200
    with worker.guides.store.read() as session:
        snapshot = personal.active_snapshot(session)
    def fail_if_opened(*args, **kwargs):
        raise AssertionError("Hidden source must not be scanned")
    monkeypatch.setattr(personal, "open_directory", fail_if_opened)
    doc = worker.guides.store.document(paper.rsplit("/", 1)[-1]).doc
    assert personal.similar_papers(doc, snapshot) == []


def test_library_scan_happens_outside_write_transaction(service, monkeypatch):
    import sqlite3
    import peruse.guides as guides
    client, worker, _, paper, _ = service
    enable(client)
    client.put(paper + "/template", json={"template": "cs_ai"})
    client.post("/api/profiles", json={"name": "A", "interest_topics": [{"value": "signal"}]})
    called = []
    def scan(doc, profile):
        with sqlite3.connect(worker.settings.data_dir / "peruse.sqlite3", timeout=0) as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.rollback()
        called.append(profile["id"])
        return []
    monkeypatch.setattr(guides, "similar_papers", scan)
    enqueue(client, paper, {"pass": 1, "perspective": "profile"})
    assert len(called) == 1


def test_thinking_classification_and_guide_reserve_reasoning_tokens(service):
    client, worker, upstream, paper, adapter = service
    enable(client)
    assert client.put('/api/settings', json={'model': 'deepseek-reasoner'}).status_code == 200
    def budget_sensitive(request):
        payload = json.loads(request.content)
        if 'Classify this paper' in payload['messages'][-1]['content'] and payload['max_tokens'] <= 256:
            return sse(choice_delta(reasoning='thinking'), choice_delta(finish='length'))
        return upstream(request)
    adapter.transport = httpx.MockTransport(budget_sensitive)
    doc = worker.guides.store.document(paper.rsplit('/', 1)[-1]).doc
    worker.guides.schedule_classification(doc)
    assert worker.run_one()
    assert upstream.calls[-1][1]['max_tokens'] == 8448
    task = enqueue(client, paper, {'pass': 1, 'thinking': True})
    assert worker.run_one()
    assert client.get(task).json()['status'] == 'succeeded'
    assert upstream.calls[-1][1]['max_tokens'] == 14692


def test_thinking_personal_p1_reserves_reasoning_tokens(service, tmp_path, monkeypatch):
    client, worker, upstream, paper, adapter = service
    monkeypatch.setenv('PERUSE_PAPERLIBRARY_DIR', str(tmp_path / 'empty-library'))
    monkeypatch.setenv('PERUSE_PAPERLIBRARY_ENABLED', 'true')
    personal_calls = []
    def mock(request):
        payload = json.loads(request.content)
        if 'Personal perspective only.' not in payload['messages'][-1]['content']:
            return upstream(request)
        personal_calls.append(payload)
        item = {'id': 'mock', 'text': 'Relevant', 'track': 'personal', 'anchors': ['b2']}
        return sse(choice_delta(json.dumps({'relevance': item, 'route': [], 'similar_papers': []})), choice_delta(finish='stop'))
    adapter.transport = httpx.MockTransport(mock)
    enable(client)
    assert client.put(paper + '/template', json={'template': 'cs_ai'}).status_code == 200
    profile = client.post('/api/profiles', json={'name': 'Test', 'interest_topics': [{'value': 'signal'}]}).json()
    assert client.put('/api/profiles/active', json={'profile_id': profile['id']}).status_code == 200
    task = enqueue(client, paper, {'pass': 1, 'perspective': 'profile', 'thinking': True})
    assert worker.run_one()
    assert client.get(task).json()['status'] == 'succeeded', client.get(task).json()
    assert personal_calls[0]['max_tokens'] == 14692
