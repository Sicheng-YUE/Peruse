import hashlib
import io
import json
import os
import sqlite3
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from docx import Document
from fastapi.testclient import TestClient
from pypdf import PdfWriter
from sqlalchemy import inspect

from peruse.api import create_app
from peruse.config import Settings
from peruse.db import make_engine
from peruse.migrate import migrate
from peruse.profiles import document, paperlibrary
from peruse.profiles.extract import ModelCallFailed, ModelUnavailable
from peruse.profiles.schema import ResearchProfile
from peruse.schema import NormalizedPaperDoc, PaperBlock, Problem, ViewerAsset

PORT = 18841
BASE_URL = f"http://127.0.0.1:{PORT}"
TEXT = "我正在研究合成传感器信号的时序分类，希望了解用小样本评估不同特征提取方法的稳健性，并比较其计算成本与泛化表现。"
PROFILES = "/api/profiles"


class ExtractorStub:
    def __init__(self):
        self.requests = []
        self.response = {"items": []}
        self.error = None

    def extract(self, *, instructions, input_json, schema):
        self.requests.append((instructions, json.loads(input_json), schema))
        if self.error:
            raise self.error
        return self.response


@pytest.fixture
def system(tmp_path):
    settings = Settings(data_dir=tmp_path / "data", port=PORT)
    migrate(settings)
    extractor = ExtractorStub()
    with TestClient(create_app(settings, profile_extractor=extractor), base_url=BASE_URL) as client:
        yield settings, client, extractor


def create(client, name="传感器", **fields):
    response = client.post(PROFILES, json={"name": name, **fields})
    assert response.status_code == 201, response.text
    result = response.json()
    assert response.headers["location"] == f"{PROFILES}/{result['id']}"
    assert response.headers["cache-control"] == "no-store"
    return result


def profile_url(profile):
    return f"{PROFILES}/{profile['id']}"


def post_merge(client, url, batch, ids=None, revision=None):
    return client.post(f"{url}/merge", json={
        "batch_id": batch["id"],
        "revision": batch["profile_revision"] if revision is None else revision,
        "candidate_ids": [item["id"] for item in batch["candidates"]] if ids is None else ids,
    })


def error(response, status, code):
    assert response.status_code == status, response.text
    assert response.json()["error"]["code"] == code


def test_crud_current_revision_and_permissions(system):
    settings, client, _ = system
    assert client.get(PROFILES).json() == {"items": [], "active_profile_id": None}
    error(client.post(PROFILES, headers={"Origin": "https://other.example"}, json={"name": "blocked"}),
          403, "FORBIDDEN_ORIGIN")
    error(client.get(PROFILES, headers={"Host": "other.example"}), 403, "FORBIDDEN_ORIGIN")
    error(client.post(PROFILES, content="{}", headers={"Content-Type": "text/plain"}),
          415, "UNSUPPORTED_FORMAT")
    old = create(client, persona_level={"value": " 博士在读 "}, primary_domains=[{"value": "信号分类"}])
    new = create(client, "备选")
    latest = create(client, "最近")
    assert [item["id"] for item in client.get(PROFILES).json()["items"]] == [
        latest["id"], new["id"], old["id"],
    ]
    assert client.get(PROFILES).json()["active_profile_id"] == old["id"]
    url = profile_url(old)
    assert old["persona_level"]["value"] == "博士在读"
    item = old["primary_domains"][0]
    assert item == {"id": item["id"], "value": "信号分类", "source": "manual", "pinned": True, "hidden": False}
    error(client.patch(url, json={"revision": 1, "interest_topics": [
        {"value": "Ａ B"}, {"value": "a  b"},
    ]}), 422, "INVALID_REQUEST")
    error(client.patch(url, json={"revision": 1, "interest_topics": [
        {"id": item["id"], "value": "信号分类"},
    ]}), 422, "INVALID_REQUEST")
    error(client.patch(url, json={"revision": 1, "persona_level": {"value": "invalid", "pinned": None}}),
          422, "INVALID_REQUEST")
    response = client.patch(url, json={
        "revision": 1, "name": " 更名 ", "persona_level": None, "hidden_sources": ["manual"],
        "primary_domains": [{"id": item["id"], "value": item["value"], "pinned": False}],
    })
    assert response.status_code == 200, response.text
    data = response.json()
    assert data["revision"] == 2 and data["name"] == "更名" and data["persona_level"] is None
    assert data["hidden_sources"] == ["manual"] and data["primary_domains"][0]["pinned"] is False
    error(client.patch(url, json={"revision": 1, "name": "冲突"}), 409, "PROFILE_REVISION_CONFLICT")
    assert client.put(f"{PROFILES}/active", json={"profile_id": old["id"]}).json() == {
        "active_profile_id": old["id"],
    }
    assert client.get(url).json() == data
    with TestClient(create_app(settings), base_url=BASE_URL) as restarted:
        assert restarted.get(url).json() == data
        assert restarted.delete(url).status_code == 204
        assert restarted.get(PROFILES).json()["active_profile_id"] == latest["id"]
        assert restarted.delete(profile_url(latest)).status_code == 204
        assert restarted.get(PROFILES).json()["active_profile_id"] == new["id"]
        assert restarted.delete(profile_url(new)).status_code == 204
        assert restarted.get(PROFILES).json() == {"items": [], "active_profile_id": None}
        error(restarted.get(url), 404, "NOT_FOUND")


def test_text_candidates_are_reviewed_once_and_concurrently(system):
    _, client, extractor = system
    profile = create(client, persona_level={"value": "博士在读", "pinned": False},
                     interest_topics=[{"value": "样本效率"}])
    url = profile_url(profile)
    extractor.response = {"items": [
        {"field": "persona_level", "value": "研究员"},
        {"field": "interest_topics", "value": "样本效率"},
        {"field": "primary_domains", "value": "信号分类"},
        {"field": "primary_domains", "value": " 信号分类 "},
        {"field": "current_project_brief", "value": "基准评估"},
    ]}
    assert len(TEXT) >= 50
    response = client.post(f"{url}/import/text", json={"text": f"  {TEXT}  "})
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    batch = response.json()
    candidates = batch["candidates"]
    assert [item["action"] for item in candidates] == ["skip", "skip", "add", "add"]
    assert [item["reason"] for item in candidates] == ["protected", "duplicate", None, None]
    assert all(item["source"] == "manual" for item in candidates)
    assert extractor.requests[0][1] == {"kind": "text", "blocks": [{"id": "b1", "text": TEXT}]}
    assert extractor.requests[0][2]["properties"]["items"]["maxItems"] == 100
    assert client.get(url).json() == profile
    error(post_merge(client, url, batch, [candidates[0]["id"], candidates[2]["id"]]),
          422, "INVALID_REQUEST")
    assert client.get(url).json() == profile
    other = create(client, "其他")
    error(post_merge(client, profile_url(other), batch), 404, "NOT_FOUND")
    with ThreadPoolExecutor(max_workers=2) as pool:
        replies = list(pool.map(lambda _: post_merge(client, url, batch, [candidates[2]["id"]]), range(2)))
    assert sorted(reply.status_code for reply in replies) == [200, 409]
    error(next(reply for reply in replies if reply.status_code == 409), 409, "CANDIDATE_BATCH_UNAVAILABLE")
    merged = client.get(url).json()
    assert merged["revision"] == 2 and merged["current_project_brief"] is None
    assert merged["primary_domains"][0]["pinned"] and merged["primary_domains"][0]["source"] == "manual"


def test_stale_expired_and_empty_batches(system):
    settings, client, extractor = system
    profile = create(client)
    url = profile_url(profile)
    extractor.response = {"items": [{"field": "interest_topics", "value": "稳健性"}]}
    batch = client.post(f"{url}/import/text", json={"text": TEXT}).json()
    assert client.patch(url, json={"revision": 1, "name": "新名"}).status_code == 200
    error(post_merge(client, url, batch, revision=2), 409, "PROFILE_REVISION_CONFLICT")
    with sqlite3.connect(settings.data_dir / "peruse.sqlite3") as connection:
        connection.execute("UPDATE profile_candidate_batches SET expires_at = ? WHERE id = ?",
                           ("2000-01-01T00:00:00.000000Z", batch["id"]))
    error(post_merge(client, url, batch, revision=2), 409, "CANDIDATE_BATCH_UNAVAILABLE")
    extractor.response = {"items": []}
    empty = client.post(f"{url}/import/text", json={"text": TEXT})
    assert empty.status_code == 200 and empty.json()["candidates"] == []
    error(post_merge(client, url, empty.json()), 422, "INVALID_REQUEST")
    with sqlite3.connect(settings.data_dir / "peruse.sqlite3") as connection:
        assert connection.execute("SELECT result FROM profile_candidate_batches WHERE id = ?",
                                  (batch["id"],)).fetchone() == (None,)


@pytest.mark.parametrize(("failure", "status", "code"), [
    (ModelUnavailable("PRIVATE"), 503, "PROFILE_MODEL_UNAVAILABLE"),
    (ModelCallFailed("PRIVATE"), 502, "PROFILE_MODEL_FAILED"),
    (TimeoutError("PRIVATE"), 504, "PROFILE_MODEL_TIMEOUT"),
])
def test_safe_model_errors(system, failure, status, code):
    _, client, extractor = system
    url = profile_url(create(client))
    extractor.error = failure
    response = client.post(f"{url}/import/text", json={"text": TEXT})
    error(response, status, code)
    assert "PRIVATE" not in response.text


@pytest.mark.parametrize("output", [
    {"items": [{"field": "unknown", "value": "一"}]},
    {"items": [{"field": "persona_level", "value": "一" * 501}]},
    {"items": [{"field": "persona_level", "value": "一", "evidence_id": "made-up"}]},
])
def test_invalid_model_output(system, output):
    settings, client, extractor = system
    profile = create(client)
    url = profile_url(profile)
    extractor.response = output
    error(client.post(f"{url}/import/text", json={"text": TEXT}), 502, "PROFILE_MODEL_INVALID_OUTPUT")
    assert client.get(url).json() == profile
    with TestClient(create_app(settings), base_url=BASE_URL) as unconfigured:
        error(unconfigured.post(f"{url}/import/text", json={"text": TEXT}), 409, "EGRESS_NOT_ACKNOWLEDGED")
        error(unconfigured.post(f"{url}/import/text", json={"text": "过短"}), 422, "INVALID_REQUEST")


def test_markdown_document_candidate_provenance_and_single_value_replacement(system):
    settings, client, extractor = system
    url = profile_url(create(client))
    endpoint = f"{url}/import/document"
    extractor.response = {"items": [
        {"field": "current_project_brief", "value": "项目甲", "evidence_id": "b1"},
        {"field": "focus_dimensions", "value": "运行时间"},
    ]}
    files = {"file": ("project.MD", "# 模拟开题报告\n比较两个合成信号基准。".encode())}
    batch_response = client.post(endpoint, files=files, data={"kind": "proposal"})
    assert batch_response.status_code == 200, batch_response.text
    batch = batch_response.json()
    assert extractor.requests[-1][1]["kind"] == "proposal"
    assert batch["candidates"][0]["evidence"] == {"label": "片段 1", "page": None}
    merged = post_merge(client, url, batch).json()
    assert merged["current_project_brief"]["source"] == "own_paper"
    assert merged["current_project_brief"]["pinned"] is False
    assert client.get("/api/papers").json() == {"items": []}
    assert not list(settings.data_dir.glob("profile-import-*"))

    extractor.response = {"items": [
        {"field": "current_project_brief", "value": "项目乙"},
        {"field": "current_project_brief", "value": "项目丙"},
    ]}
    batch = client.post(endpoint, files=files, data={"kind": "cv"}).json()
    assert batch["candidates"][0]["existing_item_id"] == merged["current_project_brief"]["id"]
    assert batch["candidates"][0]["action"] == "replace"
    error(post_merge(client, url, batch), 422, "INVALID_REQUEST")
    data = post_merge(client, url, batch, [batch["candidates"][0]["id"]]).json()
    assert data["current_project_brief"]["source"] == "cv"
    response = client.patch(url, json={"revision": 3, "current_project_brief": {
        "id": data["current_project_brief"]["id"], "value": "自行补充",
    }})
    assert response.json()["current_project_brief"]["source"] == "manual"
    assert response.json()["current_project_brief"]["pinned"] is True


def upload_bytes(extension, encrypted=False):
    result = io.BytesIO()
    if extension == "docx":
        word = Document()
        word.add_paragraph("Synthetic project")
        word.save(result)
    else:
        writer = PdfWriter()
        writer.add_blank_page(width=612, height=792)
        if encrypted:
            writer.encrypt("test-password")
        writer.write(result)
    return result.getvalue()


@pytest.mark.parametrize("extension", ["pdf", "docx"])
def test_document_reuses_f1_parse_entry(system, monkeypatch, extension):
    settings, client, extractor = system
    url = profile_url(create(client))
    calls = []

    def preview(soffice, original, viewer):
        assert soffice == settings.soffice and original.suffix == ".docx"
        viewer.write_bytes(upload_bytes("pdf"))

    def parse(parser, paper_id, source, original, viewer, metadata):
        calls.append(source)
        assert parser.timeout == settings.parse_timeout
        assert original.parent == viewer.parent and viewer.read_bytes().startswith(b"%PDF-")
        assert original.parent.name == paper_id and original.parents[2].name.startswith("profile-import-")
        return NormalizedPaperDoc(
            paper_id=paper_id, source_type=source, metadata=metadata.model_copy(update={"page_count": 2}),
            viewer_asset=ViewerAsset(url="/unused"),
            blocks=[PaperBlock(block_id="b9", type="paragraph", section_path=[], heading_level=None,
                               markdown_latex="Synthetic project", page=2, bbox=None)],
        )

    monkeypatch.setattr(document, "convert_word", preview)
    monkeypatch.setattr(document.WatchedDoclingParser, "parse", parse)
    extractor.response = {"items": [{"field": "reference_anchors", "value": "Synthetic", "evidence_id": "b9"}]}
    response = client.post(f"{url}/import/document", data={"kind": "own_paper"},
                           files={"file": (f"synthetic.{extension}", upload_bytes(extension))})
    assert response.status_code == 200, response.text
    assert response.json()["candidates"][0]["evidence"]["page"] == 2
    assert calls == [extension]
    assert not list(settings.data_dir.glob("profile-import-*"))


def test_document_validation(system, monkeypatch):
    _, client, extractor = system
    endpoint = f"{profile_url(create(client))}/import/document"
    error(client.post(endpoint, files={"file": ("test.md", b"text")}), 422, "INVALID_REQUEST")
    error(client.post(endpoint, files={"file": ("test.md", b"")}, data={"kind": "cv"}),
          422, "INVALID_REQUEST")
    for filename, contents in [("test.md", b"\xff"), ("fake.pdf", b"text"), ("test.txt", b"text")]:
        error(client.post(endpoint, files={"file": (filename, contents)}, data={"kind": "cv"}),
              415, "UNSUPPORTED_FORMAT")
    error(client.post(endpoint, files={"file": ("encrypted.pdf", upload_bytes("pdf", encrypted=True))},
                      data={"kind": "cv"}), 422, "PDF_ENCRYPTED")
    assert not extractor.requests
    monkeypatch.setattr("peruse.api.UPLOAD_LIMIT", 4)
    error(client.post(endpoint, files={"file": ("test.md", b"12345")}, data={"kind": "cv"}),
          413, "FILE_TOO_LARGE")


def test_synthetic_docx_with_real_f1_parser_and_stub_model(system):
    settings, client, extractor = system
    if not settings.soffice.is_file():
        pytest.skip("LibreOffice is required for the DOCX profile import integration test")
    endpoint = f"{profile_url(create(client))}/import/document"
    extractor.response = {"items": [{"field": "current_project_brief", "value": "Synthetic project"}]}
    response = client.post(endpoint, files={"file": ("synthetic.docx", upload_bytes("docx"))},
                           data={"kind": "proposal"})
    assert response.status_code == 200, response.text
    assert response.json()["candidates"][0]["value"] == "Synthetic project"
    assert "Synthetic project" in extractor.requests[0][1]["blocks"][0]["text"]
    assert not list(settings.data_dir.glob("profile-import-*"))
    assert client.get("/api/papers").json() == {"items": []}


def library_fixture(tmp_path):
    library = tmp_path / "library"
    library.mkdir()
    (library / "TAGS.md").write_text(
        "## 领域（Domain）\n- `sensors` — 传感器\n- `signals` — 信号\n"
        "## 任务与方法（Task / Method）\n- `classification` — 分类\n"
        "## 写作亮点\n- `abstract` — 摘要\n",
        encoding="utf-8",
    )
    (library / "START_HERE.md").write_text("渐进读取，先筛选最多三个相关条目。", encoding="utf-8")
    papers = library / "papers"
    papers.mkdir()
    for index in range(5):
        paper = papers / f"paper-{index}"
        paper.mkdir()
        domain = "signals" if index == 4 else "sensors"
        (paper / "meta.yaml").write_text(
            f"title: Synthetic {index}\ntags: [{domain}, classification, abstract]\n", encoding="utf-8",
        )
        (paper / "notes.md").write_text(
            f"## 一句话总结\n- **核心问题与方法**：合成研究主题 {index}\n", encoding="utf-8",
        )
    for area in ("writing", "figures"):
        (library / area).mkdir()
        (library / area / "TASTE.md").write_text("do not read", encoding="utf-8")
    return library


def file_snapshot(root):
    return {
        path.relative_to(root): (hashlib.sha256(path.read_bytes()).hexdigest(), path.stat().st_mtime_ns)
        for path in root.rglob("*") if path.is_file() and not path.is_symlink()
    }


def test_paperlibrary_read_only_opens_hashes_and_progressive_scan(system, tmp_path, monkeypatch):
    _, client, extractor = system
    library = library_fixture(tmp_path)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "meta.yaml").write_text("title: outside target\ntags: [sensors]", encoding="utf-8")
    (library / "papers" / "00-outside").symlink_to(outside, target_is_directory=True)
    (library / "papers" / "00-linked").mkdir()
    (library / "papers" / "00-linked" / "meta.yaml").symlink_to(outside / "meta.yaml")
    note = library / "papers" / "paper-0" / "notes.md"
    note.unlink()
    note.symlink_to(outside / "meta.yaml")
    monkeypatch.setenv("PERUSE_PAPERLIBRARY_DIR", str(library))
    monkeypatch.setenv('PERUSE_PAPERLIBRARY_ENABLED', 'true')
    before = file_snapshot(library)
    actual_open = os.open
    reads = []

    def track_open(path, flags, *args, **kwargs):
        reads.append((Path(path).name, flags))
        assert flags & os.O_ACCMODE == os.O_RDONLY
        assert flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND) == 0
        assert flags & os.O_NOFOLLOW
        return actual_open(path, flags, *args, **kwargs)

    profile = create(client, interest_topics=[{"value": "signals"}])
    url = profile_url(profile)
    with monkeypatch.context() as tracked:
        tracked.setattr(paperlibrary.os, "open", track_open)
        raw = paperlibrary.scan(ResearchProfile.model_validate(profile), deep=False)
        shallow_names = [name for name, _ in reads]
        assert "START_HERE.md" not in shallow_names and "notes.md" not in shallow_names
        assert [item.value for item, _ in raw][:2] == ["sensors", "signals"]
        reads.clear()
        reply = client.post(f"{url}/import/paperlibrary", json={"deep": True})
        assert reply.status_code == 200, reply.text
    names = [name for name, _ in reads]
    assert names.index("START_HERE.md") < names.index("TAGS.md")
    # paper-0 的 notes 是符号链接，读取失败后继续按 rank 补足 3 份 notes。
    assert names.count("notes.md") == 4
    assert not {"TASTE.md", "writing", "figures"} & set(names)
    candidates = reply.json()["candidates"]
    assert all(item["source"] == "paperlibrary" for item in candidates)
    assert not any("outside target" in item["value"] or "abstract" == item["value"] for item in candidates)
    assert [item["value"] for item in candidates if item["field"] == "focus_dimensions"] == [
        "合成研究主题 4", "合成研究主题 1", "合成研究主题 2",
    ]
    assert reply.json()["notice"] is None
    assert file_snapshot(library) == before
    assert not extractor.requests
    assert client.get(url).json() == profile
    (library / "START_HERE.md").unlink()
    error(client.post(f"{url}/import/paperlibrary", json={"deep": True}), 409, "PAPERLIBRARY_UNAVAILABLE")
    assert client.post(f"{url}/import/paperlibrary", json={}).status_code == 200


def test_upgrade_from_arxiv_revision_has_one_head(tmp_path):
    settings = Settings(data_dir=tmp_path, port=PORT)
    engine = make_engine(tmp_path)
    config = Config()
    migration_root = Path(__file__).resolve().parents[1] / "migrations"
    config.set_main_option("script_location", str(migration_root))
    try:
        with engine.begin() as connection:
            config.attributes["connection"] = connection
            command.upgrade(config, "0002_arxiv_versions")
            assert "research_profiles" not in inspect(connection).get_table_names()
        migrate(settings)
        migrate(settings)
        with engine.connect() as connection:
            from alembic.script import ScriptDirectory
            heads = ScriptDirectory.from_config(config).get_heads()
            assert len(heads) == 1
            assert connection.exec_driver_sql("SELECT version_num FROM alembic_version").scalars().all() == heads
            assert {"papers", "research_profiles", "active_research_profile",
                    "profile_candidate_batches"} <= set(inspect(connection).get_table_names())
    finally:
        engine.dispose()


def test_paperlibrary_missing_directory_and_entry_point_are_distinct(system, tmp_path, monkeypatch):
    _, client, _ = system
    url = profile_url(create(client))
    monkeypatch.setenv("PERUSE_PAPERLIBRARY_DIR", str(tmp_path / "missing-library"))
    monkeypatch.setenv('PERUSE_PAPERLIBRARY_ENABLED', 'true')
    for payload in ({}, {"deep": True}):
        response = client.post(f"{url}/import/paperlibrary", json=payload)
        error(response, 409, "PAPERLIBRARY_DIR_MISSING")
        assert "目录不存在" in response.json()["error"]["message"]

    library = library_fixture(tmp_path)
    (library / "START_HERE.md").unlink()
    monkeypatch.setenv("PERUSE_PAPERLIBRARY_DIR", str(library))
    monkeypatch.setenv('PERUSE_PAPERLIBRARY_ENABLED', 'true')
    response = client.post(f"{url}/import/paperlibrary", json={"deep": True})
    error(response, 409, "PAPERLIBRARY_UNAVAILABLE")
    assert "START_HERE.md" in response.json()["error"]["message"]
    assert client.post(f"{url}/import/paperlibrary", json={}).status_code == 200


def test_paperlibrary_evidence_has_counts_and_sources(system, tmp_path, monkeypatch):
    _, client, _ = system
    library = library_fixture(tmp_path)
    monkeypatch.setenv("PERUSE_PAPERLIBRARY_DIR", str(library))
    monkeypatch.setenv('PERUSE_PAPERLIBRARY_ENABLED', 'true')
    url = profile_url(create(client, interest_topics=[{"value": "signals"}]))
    response = client.post(f"{url}/import/paperlibrary", json={"deep": True})
    assert response.status_code == 200, response.text
    candidates = {(item["field"], item["value"]): item for item in response.json()["candidates"]}

    sensors = candidates[("primary_domains", "sensors")]["evidence"]
    assert sensors == {
        "label": "TAGS · 4 篇",
        "page": None,
        "count": 4,
        "sources": [{"kind": "paper", "label": f"Synthetic {index}"} for index in range(4)],
    }
    signals = candidates[("primary_domains", "signals")]["evidence"]
    assert signals["count"] == 1
    assert signals["sources"] == [{"kind": "paper", "label": "Synthetic 4"}]
    classification = candidates[("interest_topics", "classification")]["evidence"]
    assert classification["count"] == 5 and len(classification["sources"]) == 5

    anchor = candidates[("reference_anchors", "Synthetic 0")]["evidence"]
    assert anchor == {
        "label": "meta.yaml · classification、sensors",
        "page": None,
        "count": 1,
        "sources": [{"kind": "tag", "label": "classification"}, {"kind": "tag", "label": "sensors"}],
    }
    focus = candidates[("focus_dimensions", "合成研究主题 4")]["evidence"]
    assert focus == {
        "label": "notes.md · 1 篇",
        "page": None,
        "count": 1,
        "sources": [{"kind": "paper", "label": "Synthetic 4"}],
    }


def test_docx_conversion_timeout_is_classified_and_cleans_temp(system, monkeypatch):
    settings, client, extractor = system
    endpoint = f"{profile_url(create(client))}/import/document"

    def timeout(*_args, **_kwargs):
        raise subprocess.TimeoutExpired("soffice", 120)

    monkeypatch.setattr("peruse.parsing.subprocess.run", timeout)
    response = client.post(
        endpoint, files={"file": ("synthetic.docx", upload_bytes("docx"))}, data={"kind": "cv"},
    )
    error(response, 422, "WORD_CONVERSION_FAILED")
    assert "超时" in response.json()["error"]["message"]
    assert not extractor.requests
    assert not list(settings.data_dir.glob("profile-import-*"))


def test_real_word_converter_timeout_is_classified(system, monkeypatch):
    settings, client, _ = system
    endpoint = f"{profile_url(create(client))}/import/document"

    def timeout(args, **_kwargs):
        raise subprocess.TimeoutExpired(args, 120)

    monkeypatch.setattr("peruse.parsing.subprocess.run", timeout)
    response = client.post(
        endpoint, files={"file": ("synthetic.docx", upload_bytes("docx"))}, data={"kind": "cv"},
    )
    error(response, 422, "WORD_CONVERSION_FAILED")
    assert "超时" in response.json()["error"]["message"]
    assert not list(settings.data_dir.glob("profile-import-*"))


def test_markdown_read_stops_at_input_budget(tmp_path, monkeypatch):
    path = tmp_path / "long.md"
    path.write_bytes(
        ("a" * (document.MAX_INPUT_CHARACTERS + 4096)).encode("utf-8") + b"\xff",
    )
    original_open = Path.open
    reads = []

    class TrackingStream:
        def __init__(self, stream):
            self.stream = stream

        def read(self, size=-1):
            data = self.stream.read(size)
            reads.append((size, len(data)))
            return data

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            self.stream.close()

    def tracking_open(self, *args, **kwargs):
        return TrackingStream(original_open(self, *args, **kwargs))

    monkeypatch.setattr(Path, "open", tracking_open)
    blocks = document.markdown_blocks(path)
    assert reads == [(document.MAX_INPUT_CHARACTERS + 1, document.MAX_INPUT_CHARACTERS + 1)]
    assert sum(len(block.text) for block in blocks) == document.MAX_INPUT_CHARACTERS


def test_markdown_truncation_ignores_invalid_utf8_after_budget(tmp_path):
    path = tmp_path / "boundary.md"
    path.write_bytes(b"a" * document.MAX_INPUT_CHARACTERS + b"\xff" * 4096)
    blocks = document.markdown_blocks(path)
    assert "".join(block.text for block in blocks) == "a" * document.MAX_INPUT_CHARACTERS


def test_markdown_keeps_multibyte_character_at_budget_boundary(tmp_path):
    path = tmp_path / "boundary.md"
    content = "a" * (document.MAX_INPUT_CHARACTERS - 1) + "中"
    path.write_bytes(content.encode("utf-8") + b"\xff")
    blocks = document.markdown_blocks(path)
    text = "".join(block.text for block in blocks)
    assert text == content
    assert len(text) == document.MAX_INPUT_CHARACTERS


@pytest.mark.parametrize("tail", [b"\xff", "中".encode("utf-8")[:-1]])
def test_markdown_rejects_invalid_utf8_within_budget(tmp_path, tail):
    path = tmp_path / "invalid.md"
    path.write_bytes(b"a" * (document.MAX_INPUT_CHARACTERS - 1) + tail)
    with pytest.raises(Problem) as caught:
        document.markdown_blocks(path)
    assert caught.value.status == 415
    assert caught.value.error.code == "UNSUPPORTED_FORMAT"


def test_deep_scan_skips_missing_notes_until_three_read(system, tmp_path, monkeypatch):
    _, client, _ = system
    library = tmp_path / "library"
    library.mkdir()
    (library / "TAGS.md").write_text(
        "## 领域（Domain）\n- `sensors` — 传感器\n", encoding="utf-8",
    )
    (library / "START_HERE.md").write_text("渐进读取，先筛选相关条目。", encoding="utf-8")
    papers = library / "papers"
    papers.mkdir()
    for index in range(5):
        paper = papers / f"paper-{index}"
        paper.mkdir()
        (paper / "meta.yaml").write_text(
            f"title: Synthetic {index}\ntags: [sensors]\n", encoding="utf-8",
        )
        if index >= 3:
            (paper / "notes.md").write_text(
                f"- **核心问题与方法**：深层主题 {index}\n", encoding="utf-8",
            )
    template = papers / "_template"
    template.mkdir()
    (template / "meta.yaml").write_text("title: Template\ntags: [sensors]\n", encoding="utf-8")
    (template / "notes.md").write_text("- **核心问题与方法**：模板主题\n", encoding="utf-8")

    monkeypatch.setenv("PERUSE_PAPERLIBRARY_DIR", str(library))

    monkeypatch.setenv('PERUSE_PAPERLIBRARY_ENABLED', 'true')
    response = client.post(f"{profile_url(create(client))}/import/paperlibrary", json={"deep": True})
    assert response.status_code == 200, response.text
    data = response.json()
    focus = [item["value"] for item in data["candidates"] if item["field"] == "focus_dimensions"]
    assert focus == ["深层主题 3", "深层主题 4"]
    assert "模板主题" not in focus
    assert data["notice"] is None


def test_deep_scan_without_notes_reports_notice(system, tmp_path, monkeypatch):
    _, client, _ = system
    library = library_fixture(tmp_path)
    for note in library.glob("papers/*/notes.md"):
        note.unlink()
    monkeypatch.setenv("PERUSE_PAPERLIBRARY_DIR", str(library))
    monkeypatch.setenv('PERUSE_PAPERLIBRARY_ENABLED', 'true')
    response = client.post(f"{profile_url(create(client))}/import/paperlibrary", json={"deep": True})
    assert response.status_code == 200, response.text
    data = response.json()
    assert [item for item in data["candidates"] if item["field"] == "focus_dimensions"] == []
    assert data["notice"] and "notes.md" in data["notice"]


def test_deep_scan_with_notes_but_no_topic_reports_notice(system, tmp_path, monkeypatch):
    _, client, _ = system
    library = library_fixture(tmp_path)
    for note in library.glob("papers/*/notes.md"):
        note.write_text("## 一句话总结\n- 这里没有可识别的关注维度\n", encoding="utf-8")
    monkeypatch.setenv("PERUSE_PAPERLIBRARY_DIR", str(library))
    monkeypatch.setenv('PERUSE_PAPERLIBRARY_ENABLED', 'true')
    response = client.post(f"{profile_url(create(client))}/import/paperlibrary", json={"deep": True})
    assert response.status_code == 200, response.text
    data = response.json()
    assert [item for item in data["candidates"] if item["field"] == "focus_dimensions"] == []
    assert data["notice"] and "未提取到关注方向" in data["notice"]


def test_upgrade_from_0004_to_structure_migration(tmp_path):
    settings = Settings(data_dir=tmp_path, port=PORT)
    engine = make_engine(tmp_path)
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "migrations"))
    try:
        with engine.begin() as connection:
            config.attributes["connection"] = connection
            command.upgrade(config, "0004_f3_qa")
            assert "last_opened_at" not in {c["name"] for c in inspect(connection).get_columns("papers")}
        migrate(settings)
        with engine.connect() as connection:
            assert {"last_opened_at", "reparse_needed"} <= {c["name"] for c in inspect(connection).get_columns("papers")}
    finally:
        engine.dispose()
