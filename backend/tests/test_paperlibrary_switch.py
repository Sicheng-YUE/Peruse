"""M7 audit M-3 (v0.2 spec §8): the PaperLibrary channel is off by default and then reads nothing."""
import builtins
import os
from pathlib import Path
from types import SimpleNamespace

from test_profiles import create, library_fixture, profile_url, system  # noqa: F401
from xunwen.config import paperlibrary_enabled
from xunwen.guide_personal import similar_papers


def watch_filesystem(monkeypatch, library):
    """Record every filesystem access that touches the library directory."""
    touched = []
    real_open, real_listdir, real_builtin_open = os.open, os.listdir, builtins.open

    def spy(real):
        def wrapper(path, *args, **kwargs):
            if isinstance(path, (str, bytes, os.PathLike)) and str(library) in os.fsdecode(path):
                touched.append(os.fsdecode(path))
            return real(path, *args, **kwargs)
        return wrapper

    monkeypatch.setattr(os, "open", spy(real_open))
    monkeypatch.setattr(os, "listdir", spy(real_listdir))
    monkeypatch.setattr(builtins, "open", spy(real_builtin_open))
    monkeypatch.setattr(Path, "expanduser", lambda self: (touched.append("expanduser:" + str(self)), self)[1])
    return touched


def test_switch_defaults_to_off(monkeypatch):
    monkeypatch.delenv("XUNWEN_PAPERLIBRARY_ENABLED", raising=False)
    assert paperlibrary_enabled() is False
    for value in ("", "false", "0", "no", "garbage"):
        monkeypatch.setenv("XUNWEN_PAPERLIBRARY_ENABLED", value)
        assert paperlibrary_enabled() is False
    monkeypatch.setenv("XUNWEN_PAPERLIBRARY_ENABLED", "true")
    assert paperlibrary_enabled() is True


def test_import_paperlibrary_is_refused_and_reads_nothing_when_disabled(system, tmp_path, monkeypatch):
    _, client, _ = system
    library = library_fixture(tmp_path)
    monkeypatch.setenv("XUNWEN_PAPERLIBRARY_DIR", str(library))
    monkeypatch.delenv("XUNWEN_PAPERLIBRARY_ENABLED", raising=False)
    profile = create(client, interest_topics=[{"value": "signals"}])
    touched = watch_filesystem(monkeypatch, library)
    for deep in (False, True):
        response = client.post(profile_url(profile) + "/import/paperlibrary", json={"deep": deep})
        assert response.status_code == 409, response.text
        assert response.json()["error"]["code"] == "PAPERLIBRARY_DISABLED"
    assert touched == []
    assert client.get(profile_url(profile)).json()["id"] == profile["id"]


def test_similar_papers_reads_nothing_when_disabled(tmp_path, monkeypatch):
    library = library_fixture(tmp_path)
    monkeypatch.setenv("XUNWEN_PAPERLIBRARY_DIR", str(library))
    monkeypatch.delenv("XUNWEN_PAPERLIBRARY_ENABLED", raising=False)
    doc = SimpleNamespace(metadata=SimpleNamespace(title="sensors signals", abstract=""))
    profile = {"hidden_sources": [], "summary": {"interest_topics": ["signals"]}}
    touched = watch_filesystem(monkeypatch, library)
    assert similar_papers(doc, profile) == []
    assert touched == []
    monkeypatch.setenv("XUNWEN_PAPERLIBRARY_ENABLED", "true")
    assert similar_papers(doc, profile) != []  # same inputs do read once the owner opts in
    assert touched
