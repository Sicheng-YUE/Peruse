import io
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread

import httpx
import pytest

from xunwen.arxiv import Arxiv, sanitized_proxy
from xunwen.schema import Problem


def configure_proxy(monkeypatch, proxy):
    for name in ("NO_PROXY", "no_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY",
                 "all_proxy", "HTTP_PROXY", "http_proxy"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("NO_PROXY", "localhost,[::1],127.0.0.1")
    monkeypatch.setenv("HTTPS_PROXY", proxy)


def test_bracketed_ipv6_no_proxy_preserves_effective_proxy(tmp_path, monkeypatch):
    connects = []

    class ProxyHandler(BaseHTTPRequestHandler):
        def do_CONNECT(self):
            connects.append(self.path)
            self.send_error(502)

        def log_message(self, *_args):
            pass

    with HTTPServer(("127.0.0.1", 0), ProxyHandler) as server:
        configure_proxy(monkeypatch, f"http://127.0.0.1:{server.server_port}")
        server.timeout = 5
        thread = Thread(target=server.handle_request, daemon=True)
        thread.start()
        with pytest.raises(Problem) as raised:
            Arxiv(tmp_path)._get("https://export.arxiv.org/api/query", io.BytesIO(), 1024)
        thread.join(timeout=6)
    assert connects == ["export.arxiv.org:443"]
    assert raised.value.error.code == "ARXIV_FETCH_FAILED"
    assert raised.value.error.retryable is True


def test_invalid_explicit_proxy_fails_without_bypass(tmp_path, monkeypatch):
    configure_proxy(monkeypatch, "http://[bad")
    with pytest.raises(Problem) as raised:
        Arxiv(tmp_path)._get("https://export.arxiv.org/api/query", io.BytesIO(), 1024)
    assert raised.value.error.code == "ARXIV_FETCH_FAILED"
    assert raised.value.error.retryable is False
    assert not (tmp_path / "arxiv" / "last-request").exists()


def test_arxiv_trust_env_can_be_disabled(tmp_path, monkeypatch):
    configure_proxy(monkeypatch, "http://[bad")
    client = Arxiv(tmp_path, trust_env=False)._client("https://arxiv.org/pdf/1706.03762v7.pdf")
    with client:
        assert client.trust_env is False


def test_proxy_configuration_is_reapplied_after_official_redirect(tmp_path, monkeypatch):
    configure_proxy(monkeypatch, "http://proxy.example:3128")
    request_urls = []

    def upstream(request):
        request_urls.append(str(request.url))
        if request.url.path.endswith(".pdf"):
            return httpx.Response(301, headers={"Location": "/pdf/1706.03762v7"})
        return httpx.Response(200, content=b"response")

    client_type = httpx.Client
    monkeypatch.setattr("xunwen.arxiv.httpx.Client", lambda **options: client_type(
        **(options | {"transport": httpx.MockTransport(upstream)})
    ))
    arxiv = Arxiv(tmp_path)
    monkeypatch.setattr(arxiv, "_wait", lambda: None)
    with io.BytesIO() as result:
        arxiv._get("https://arxiv.org/pdf/1706.03762v7.pdf", result, 1024)
        assert result.getvalue() == b"response"
    assert request_urls == [
        "https://arxiv.org/pdf/1706.03762v7.pdf",
        "https://arxiv.org/pdf/1706.03762v7",
    ]



def test_sanitized_proxy_keeps_apex_proxy_and_qualified_bypass(monkeypatch):
    configure_proxy(monkeypatch, "http://proxy.example:3128")
    monkeypatch.setenv("NO_PROXY", "[::1],.arxiv.org,https://www.arxiv.org")
    assert sanitized_proxy("https://arxiv.org/pdf/1706.03762v7").url.host == "proxy.example"
    assert sanitized_proxy("https://export.arxiv.org/api/query") is None
    assert sanitized_proxy("https://www.arxiv.org/pdf/1706.03762v7") is None
