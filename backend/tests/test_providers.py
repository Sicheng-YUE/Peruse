import json
import os
from pathlib import Path

import httpx
import pytest

from peruse.providers import ProviderAdapter, Secrets
from peruse.schema import Problem


@pytest.fixture(autouse=True)
def authorize_mock_transport(monkeypatch, tmp_path):
    """Low-level wire tests use real per-directory records for simulated endpoints."""
    from peruse.cards.schema import EgressAckBody
    from peruse.config import Settings
    from peruse.db import Store
    from peruse.guides import GuideService
    from peruse.migrate import migrate
    data_dir = tmp_path / 'consent-store'
    migrate(Settings(data_dir=data_dir))
    original = ProviderAdapter.__init__
    def init(adapter, *args, **kwargs):
        original(adapter, *args, **kwargs)
        if isinstance(kwargs.get('transport'), httpx.MockTransport):
            guides = GuideService(Store(data_dir), adapter)
            for provider, config in adapter.table.items():
                for variant in config['variants']:
                    guides.egress_ack(EgressAckBody(provider=provider, variant=variant, scopes=['paper', 'profile']))
    monkeypatch.setattr(ProviderAdapter, '__init__', init)

TEST_TOKEN = "sample-f2-test-token"
PROMPT = [{"role": "user", "content": "Return JSON."}]


def sse(*frames):
    lines = "".join("data: " + json.dumps(frame) + "\n\n" for frame in frames)
    return httpx.Response(200, content=lines + "data: [DONE]\n\n",
                          headers={"Content-Type": "text/event-stream"})


def choice_delta(content="", reasoning="", finish=None):
    return {"choices": [{"delta": {"content": content, "reasoning_content": reasoning},
                         "finish_reason": finish}]}


def provision(adapter, provider, variant=None, secret=TEST_TOKEN):
    adapter.write_secret(provider, variant, secret)


@pytest.mark.parametrize(
    ("provider", "variant", "model", "thinking", "host", "fields", "json_mode"),
    [
        ("deepseek", "default", "deepseek-chat", None, "api.deepseek.com", {"thinking": {"type": "disabled"}}, True),
        ("deepseek", "default", "deepseek-reasoner", None, "api.deepseek.com", {"thinking": {"type": "enabled"}}, True),
        ("deepseek", "default", "deepseek-v4-pro", True, "api.deepseek.com", {"thinking": {"type": "enabled"}}, True),
        ("qwen", "cn", "qwen-plus", False, "dashscope.aliyuncs.com", {"enable_thinking": False}, True),
        ("qwen", "sg", "qwen-plus", True, "dashscope-intl.aliyuncs.com", {"enable_thinking": True}, False),
        ("qwen", "us", "qwen-plus", False, "dashscope-us.aliyuncs.com", {"enable_thinking": False}, True),
        ("kimi", "cn", "kimi-k2.5", False, "api.moonshot.cn", {"thinking": {"type": "disabled"}}, True),
        ("kimi", "ai", "kimi-k2.5", True, "api.moonshot.ai", {"thinking": {"type": "enabled"}}, True),
        ("custom", "default", "local-test-model", False, "example.invalid", {}, False),
        ("ollama", "default", "qwen3:8b", False, "127.0.0.1", {}, True),
    ],
)
def test_provider_wire_parameters(monkeypatch, provider, variant, model, thinking, host, fields, json_mode):
    monkeypatch.setenv("PERUSE_CUSTOM_BASE_URL", "https://example.invalid/v1")
    monkeypatch.setenv("PERUSE_CUSTOM_MODELS", "local-test-model")
    captured = []

    def upstream(request):
        captured.append(request)
        return sse(choice_delta("{}", "reasoning"), choice_delta(finish="stop"))

    adapter = ProviderAdapter(transport=httpx.MockTransport(upstream))
    choice = adapter.choose(provider, variant, model, thinking)
    if provider != "ollama":
        provision(adapter, provider, variant)
    with adapter.open_deltas(choice, PROMPT) as (deltas, _):
        result = list(deltas)
    request, = captured
    assert request.url.host == host
    assert request.url.path.endswith("/v1/chat/completions")
    assert request.headers.get("authorization") == (None if provider == "ollama" else f"Bearer {TEST_TOKEN}")
    expected = {"model": choice.model, "messages": PROMPT, "stream": True, "max_tokens": 5000, **fields}
    if json_mode:
        expected["response_format"] = {"type": "json_object"}
    assert json.loads(request.content) == expected
    assert choice.model != model if model in {"deepseek-chat", "deepseek-reasoner"} else choice.model == model
    assert "".join(content for content, _ in result) == "{}"
    assert "".join(reasoning for _, reasoning in result) == ("reasoning" if choice.thinking else "")


@pytest.mark.parametrize(
    ("provider", "status", "message", "expected"),
    [
        ("deepseek", 401, "invalid auth", "PROVIDER_AUTH"),
        ("deepseek", 402, "payment required", "PROVIDER_QUOTA"),
        ("qwen", 400, "unknown parameter", "PROVIDER_PARAMETERS"),
        ("qwen", 429, "insufficient_quota", "PROVIDER_QUOTA"),
        ("qwen", 429, "rate limit", "PROVIDER_RATE_LIMITED"),
        ("kimi", 401, "region_mismatch", "PROVIDER_REGION_MISMATCH"),
        ("kimi", 502, "unexpected body", "PROVIDER_UNAVAILABLE"),
        ("deepseek", None, "late", "PROVIDER_TIMEOUT"),
    ],
)
def test_upstream_errors_are_safe(provider, status, message, expected):
    def upstream(request):
        if status is None:
            raise httpx.ReadTimeout(TEST_TOKEN, request=request)
        return httpx.Response(status, json={"error": f"{message} {TEST_TOKEN}"})

    adapter = ProviderAdapter(transport=httpx.MockTransport(upstream))
    choice = adapter.choose(provider)
    provision(adapter, provider)
    with pytest.raises(Problem) as caught, adapter.open_deltas(choice, PROMPT) as (deltas, _):
        list(deltas)
    assert caught.value.error.code == expected
    assert TEST_TOKEN not in caught.value.error.model_dump_json()


def test_redirect_region_and_custom_endpoint_binding(monkeypatch):
    captured = []

    def upstream(request):
        captured.append((request.url.host, request.headers.get("authorization")))
        return httpx.Response(307, headers={"location": "https://wrong.invalid/v1/chat/completions"})

    transport = httpx.MockTransport(upstream)
    monkeypatch.setenv("PERUSE_CUSTOM_BASE_URL", "https://first.invalid/v1")
    monkeypatch.setenv("PERUSE_CUSTOM_MODELS", "mock")
    adapter = ProviderAdapter(transport=transport)
    provision(adapter, "custom")
    provision(adapter, "kimi", "cn", "sample-cn-key")
    first = adapter.choose("custom")
    with pytest.raises(Problem, match="PROVIDER_UNAVAILABLE"), adapter.open_deltas(first, PROMPT) as (deltas, _):
        list(deltas)
    monkeypatch.setenv("PERUSE_CUSTOM_BASE_URL", "https://second.invalid/v1")
    replacement = ProviderAdapter(transport=transport)
    for choice in (replacement.choose("custom"), replacement.choose("kimi", "ai")):
        with pytest.raises(Problem, match="PROVIDER_NOT_CONFIGURED"), replacement.open_deltas(choice, PROMPT):
            pytest.fail("Unbound credential received upstream")
    assert captured == [("first.invalid", f"Bearer {TEST_TOKEN}")]


def test_secret_file_hot_reload_and_write_switch(monkeypatch):
    adapter = ProviderAdapter()
    path = adapter.secrets.path
    choice = adapter.choose("deepseek")
    provision(adapter, "deepseek")
    assert path.stat().st_mode & 0o777 == 0o600
    assert adapter.credential(choice)[1] == TEST_TOKEN
    provision(adapter, "deepseek", secret="rotated-test-token")
    assert adapter.credential(choice)[1] == "rotated-test-token"
    assert "rotated" not in json.dumps(adapter.list())
    monkeypatch.setenv("PERUSE_SECRET_WRITE", "false")
    readonly = ProviderAdapter()
    with pytest.raises(Problem, match="SECRET_WRITE_DISABLED"):
        provision(readonly, "deepseek")
    assert readonly.credential(choice)[1] == "rotated-test-token"
    path.chmod(0o644)
    with pytest.raises(Problem, match="INTERNAL_ERROR"):
        readonly.credential(choice)


@pytest.mark.parametrize(("model", "thinking"), [("deepseek-flash", False), ("deepseek-v4-pro", True)])
def test_live_deepseek_only_when_explicitly_authorized(model, thinking):
    if os.getenv("PERUSE_LIVE_LLM") != "1":
        pytest.skip("Live Provider calls disabled")
    filename = os.getenv("PERUSE_LIVE_SECRETS_FILE")
    if not filename:
        pytest.skip("No separate authorized test credential file")
    path = Path(filename).expanduser().resolve()
    if path == (Path.home() / ".config/peruse/secrets.env").resolve():
        pytest.fail("Use a separate file containing an authorized test credential")
    adapter = ProviderAdapter(secrets=Secrets(path))
    choice = adapter.choose("deepseek", model=model, thinking=thinking)
    with adapter.open_deltas(choice, PROMPT, max_tokens=1024, deadline_seconds=45) as (deltas, _):
        result = "".join(content for content, _ in deltas)
    assert json.loads(result)

@pytest.mark.parametrize(("thinking", "interval", "count", "error"), [
    (True, 40, 5, None),       # More than the former 150-second limit.
    (False, 61, 1, "PROVIDER_TIMEOUT"),
    (False, 40, 8, "PROVIDER_TIMEOUT"),  # Total limit still applies to an active stream.
])
def test_stream_timeout_policy(monkeypatch, thinking, interval, count, error):
    from types import SimpleNamespace
    import peruse.providers as providers

    clock = [0.0]
    monkeypatch.setattr(providers, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    calls = []

    class SlowStream(httpx.SyncByteStream):
        def __iter__(self):
            for _ in range(count):
                clock[0] += interval
                yield ("data: " + json.dumps(choice_delta("x", "r")) + "\n\n").encode()
            yield b"data: [DONE]\n\n"

    def upstream(request):
        calls.append(request)
        assert request.extensions["timeout"]["read"] == 60
        return httpx.Response(200, stream=SlowStream())

    adapter = ProviderAdapter(transport=httpx.MockTransport(upstream))
    provision(adapter, "deepseek")
    choice = adapter.choose("deepseek", model="deepseek-flash", thinking=thinking)
    if error:
        with pytest.raises(Problem, match=error), adapter.open_deltas(choice, PROMPT) as (deltas, _):
            list(deltas)
    else:
        with adapter.open_deltas(choice, PROMPT) as (deltas, _):
            assert sum(len(content) for content, _ in deltas) == count
    assert len(calls) == 1


def test_stream_timeout_settings(monkeypatch):
    monkeypatch.setenv("PERUSE_STREAM_IDLE_TIMEOUT", "12")
    monkeypatch.setenv("PERUSE_STREAM_TOTAL_TIMEOUT", "33")
    monkeypatch.setenv("PERUSE_THINKING_TOTAL_TIMEOUT", "77")
    adapter = ProviderAdapter()
    assert (adapter.idle_timeout, adapter.standard_timeout, adapter.thinking_timeout) == (12, 33, 77)
    monkeypatch.setenv("PERUSE_STREAM_IDLE_TIMEOUT", "nan")
    with pytest.raises(ValueError, match="PERUSE_STREAM_IDLE_TIMEOUT"):
        ProviderAdapter()


def test_reasoning_budget_and_truncated_output():
    calls = []
    def upstream(request):
        calls.append(request)
        return sse(choice_delta(reasoning='thinking'), choice_delta(finish='length'))
    adapter = ProviderAdapter(transport=httpx.MockTransport(upstream))
    provision(adapter, 'deepseek')
    for model in ('deepseek-flash', 'deepseek-v4-pro'):
        choice = adapter.choose('deepseek', model=model, thinking=True)
        assert adapter.output_budget(choice, 6500) == 14692
        with pytest.raises(Problem, match='PROVIDER_OUTPUT_TRUNCATED'), adapter.open_deltas(choice, PROMPT) as (deltas, _):
            list(deltas)
    assert len(calls) == 2
    choice = adapter.choose('deepseek', model='deepseek-flash', thinking=False)
    assert adapter.output_budget(choice, 6500) == 6500
    adapter.table['deepseek']['models']['deepseek-flash']['context_window'] = 8192
    choice = adapter.choose('deepseek', model='deepseek-flash', thinking=True)
    assert adapter.output_budget(choice, 6500) == 4096


def test_thinking_total_deadline_with_continuous_stream(monkeypatch):
    from types import SimpleNamespace
    import peruse.providers as providers
    clock = [0.0]
    monkeypatch.setattr(providers, 'time', SimpleNamespace(monotonic=lambda: clock[0]))
    class SlowStream(httpx.SyncByteStream):
        def __iter__(self):
            for _ in range(16):
                clock[0] += 40
                yield b'data: {"choices":[{"delta":{"reasoning_content":"x"}}]}\n\n'
    adapter = ProviderAdapter(transport=httpx.MockTransport(lambda request: httpx.Response(200, stream=SlowStream())))
    provision(adapter, 'deepseek')
    choice = adapter.choose('deepseek', model='deepseek-flash', thinking=True)
    with pytest.raises(Problem, match='PROVIDER_TIMEOUT'), adapter.open_deltas(choice, PROMPT) as (deltas, _):
        list(deltas)
    assert clock[0] == 600
