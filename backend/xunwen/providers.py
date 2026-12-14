"""OpenAI-compatible transport shared by guide generation and other local features."""

import fcntl
import hashlib
import json
import logging
import math
import os
import re
import stat
import tempfile
import time
import tomllib
from contextlib import closing, contextmanager
from dataclasses import dataclass
from codecs import getincrementaldecoder
from pathlib import Path
from urllib.parse import urlsplit

import httpx

from .budget import output_token_budget
from .egress_lock import ActiveStream
from .schema import Problem

LOGGER = logging.getLogger(__name__)
CAPABILITIES = Path(__file__).with_name("provider_capabilities.toml")
TOKEN = re.compile(r"[!-~]{1,4096}\Z")
MODEL = re.compile(r"[A-Za-z0-9_.:/-]{1,160}\Z")


def invalid():
    return Problem(422, "INVALID_REQUEST", "请求字段或模型组合无效")


def not_configured():
    return Problem(409, "PROVIDER_NOT_CONFIGURED", "请先配置该模型端点和密钥")


def env_flag(name, default):
    value = os.getenv(name, "true" if default else "false").lower()
    if value not in {"true", "false"}:
        raise ValueError(f"{name} must be true or false")
    return value == "true"


def timeout_setting(name, default):
    value = float(os.getenv(name, str(default)))
    if not math.isfinite(value) or value <= 0:
        raise ValueError(f"{name} must be a positive finite number")
    return value


def endpoint(value):
    """Accept deployment URLs only, including local cleartext development endpoints."""
    if not value:
        return None
    parsed = urlsplit(value)
    if (parsed.scheme not in {"https", "http"} or not parsed.hostname
            or parsed.username is not None or parsed.query or parsed.fragment
            or "\\" in value or any(char.isspace() for char in value)
            or (parsed.scheme == "http" and parsed.hostname not in {"127.0.0.1", "::1"})):
        raise ValueError("Invalid provider deployment endpoint")
    return value.rstrip("/")


class Secrets:
    def __init__(self, path: Path):
        if not path.is_absolute():
            raise ValueError("XUNWEN_SECRETS_FILE must be absolute")
        self.path = path

    def read(self):
        try:
            fd = os.open(self.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return {}
        with os.fdopen(fd, encoding="utf-8") as stream:
            mode = os.fstat(stream.fileno())
            if not stat.S_ISREG(mode.st_mode) or stat.S_IMODE(mode.st_mode) != 0o600:
                raise Problem(500, "INTERNAL_ERROR", "模型密钥文件需为权限 0600 的普通文件")
            if mode.st_size > 131072:
                raise Problem(500, "INTERNAL_ERROR", "模型密钥文件过大")
            try:
                return {
                    key.strip(): value.strip().strip('"').strip("'")
                    for line in stream if line.strip() and not line.lstrip().startswith("#")
                    for key, separator, value in [line.partition("=")] if separator
                }
            except UnicodeError:
                raise Problem(500, "INTERNAL_ERROR", "模型密钥文件格式无效") from None

    def set(self, key, value):
        if not TOKEN.fullmatch(value) or any(char in value for char in ('"', "'")):
            raise invalid()
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        lock = self.path.with_name(self.path.name + ".lock")
        fd = os.open(lock, os.O_CREAT | os.O_NOFOLLOW | os.O_RDWR, 0o600)
        with os.fdopen(fd, "r+b") as stream:
            fcntl.flock(stream, fcntl.LOCK_EX)
            values = self.read()
            values[key] = value
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", dir=self.path.parent, delete=False,
            ) as temporary:
                path = Path(temporary.name)
                try:
                    for name, secret in sorted(values.items()):
                        temporary.write(f"{name}={secret}\n")
                    temporary.flush()
                    os.fsync(temporary.fileno())
                    os.replace(path, self.path)
                    directory = os.open(self.path.parent, os.O_RDONLY | os.O_DIRECTORY)
                    try:
                        os.fsync(directory)
                    finally:
                        os.close(directory)
                finally:
                    path.unlink(missing_ok=True)


class NoSecrets:
    path = None

    def read(self):
        return {}

    def set(self, key, value):
        raise Problem(403, "SECRET_WRITE_DISABLED", "请先明确配置密钥文件路径")


def secret_source(data_dir=None):
    explicit = os.environ.get("XUNWEN_SECRETS_FILE")
    config_dir = os.environ.get("XUNWEN_CONFIG_DIR")
    if explicit:
        return Secrets(Path(explicit))
    if config_dir:
        root = Path(config_dir)
        if not root.is_absolute():
            raise ValueError("XUNWEN_CONFIG_DIR must be absolute")
        return Secrets(root / "secrets.env")
    from .config import Settings
    selected = Path(data_dir) if data_dir is not None else Settings.from_env().data_dir
    dev = os.environ.get("XUNWEN_DEV", "").strip().lower() in {"1", "true", "yes", "on"}
    if dev or selected.resolve() != (Path.home() / ".local/share/xunwen").resolve():
        return NoSecrets()
    return Secrets(Path.home() / ".config/xunwen/secrets.env")


@dataclass(frozen=True)
class Choice:
    provider: str
    variant: str
    model: str
    thinking: bool


REDACTED = "[redacted]"


def redact_secrets(text, values):
    """Replace every configured credential in a string without exposing it."""
    for secret in sorted({value for value in values if value}, key=len, reverse=True):
        text = text.replace(secret, REDACTED)
    return text


def public_model(model_id, model):
    return dict(id=model_id, name=model["name"], reasoning=model.get("reasoning", False),
                thinking_toggle=model.get("thinking_toggle", False),
                json_object=model.get("json_object", False), context_window=model.get("context_window"))


class ProviderAdapter:
    def __init__(self, *, secrets=None, transport=None, data_dir=None):
        if secrets is None:
            secrets = secret_source(data_dir)
        LOGGER.warning("密钥来源：%s", secrets.path if getattr(secrets, "path", None) else "无")
        self.egress_guard = None
        self.egress_locks = None
        self.secrets = secrets
        self.transport = transport
        self.idle_timeout = timeout_setting("XUNWEN_STREAM_IDLE_TIMEOUT", 60)
        self.standard_timeout = timeout_setting("XUNWEN_STREAM_TOTAL_TIMEOUT", 300)
        self.thinking_timeout = timeout_setting("XUNWEN_THINKING_TOTAL_TIMEOUT", 600)
        self.trust_env = env_flag("XUNWEN_PROVIDER_TRUST_ENV", False)
        self.secret_write = env_flag("XUNWEN_SECRET_WRITE", True) and not isinstance(secrets, NoSecrets)
        self.table = tomllib.loads(CAPABILITIES.read_text(encoding="utf-8"))
        for provider in ("custom", "ollama"):
            prefix = f"XUNWEN_{provider.upper()}"
            config = self.table[provider]
            variant = config["variants"]["default"]
            variant["url"] = endpoint(os.getenv(f"{prefix}_BASE_URL", variant.get("url")))
            config["requires_secret"] = env_flag(f"{prefix}_REQUIRES_SECRET", provider == "custom")
            if provider == "ollama" and config["requires_secret"]:
                raise ValueError("Ollama credentials are unsupported")
            models = os.getenv(f"{prefix}_MODELS", "qwen3:8b" if provider == "ollama" else "")
            configured = {}
            for model in models.split(","):
                model = model.strip()
                if not model:
                    continue
                if not MODEL.fullmatch(model):
                    raise ValueError(f"Invalid model in {prefix}_MODELS")
                context = int(os.getenv(f"{prefix}_CONTEXT_WINDOW", "8192"))
                if context < 1024:
                    raise ValueError(f"{prefix}_CONTEXT_WINDOW must be at least 1024")
                configured[model] = dict(name=model, context_window=context,
                                         json_object=env_flag(f"{prefix}_JSON_OBJECT", provider == "ollama"))
            config["models"] = configured
        # Read on startup and on use so atomically replaced files are hot-reloaded.
        self.secrets.read()

    def provider(self, provider):
        if provider not in self.table:
            raise Problem(404, "NOT_FOUND", "模型提供方不存在")
        return self.table[provider]

    def choose(self, provider, variant=None, model=None, thinking=None):
        config = self.provider(provider)
        variants = config["variants"]
        models = config["models"]
        variant = next(iter(variants)) if variant is None else variant
        if variant not in variants:
            raise invalid()
        if not models:
            raise not_configured()
        model = next(iter(models)) if model is None else model
        alias = config.get("aliases", {}).get(model)
        if alias is not None:
            model = alias["model"]
            thinking = alias["thinking"] if thinking is None else thinking
        if model not in models:
            raise invalid()
        capabilities = models[model]
        default_thinking = capabilities.get("reasoning", False)
        thinking = default_thinking if thinking is None else thinking
        if thinking != default_thinking and not capabilities.get("thinking_toggle"):
            raise invalid()
        return Choice(provider, variant, model, thinking)

    def model(self, choice):
        return public_model(choice.model, self.provider(choice.provider)["models"][choice.model])

    def output_budget(self, choice, limit, reserve=None):
        """Reserve reasoning tokens only for models known to share the output cap.

        ``reserve=None`` keeps the F2 default (a quarter of the context, at most
        8192).  An explicit value comes from the v0.2 ``thinking_budget`` setting.
        """
        model = self.provider(choice.provider)["models"][choice.model]
        context = model.get("context_window") or 8192
        visible = output_token_budget(context, limit)
        shares_cap = choice.thinking and model.get("max_tokens_includes_reasoning")
        if reserve is None:
            reserve = min(8192, context // 4) if shares_cap else 0
        else:
            reserve = max(0, int(reserve)) if shares_cap else 0
        return visible + reserve

    @staticmethod
    def secret_name(provider, variant, url):
        label = f"XUNWEN_{provider.upper()}_{variant.upper()}_API_KEY"
        if provider == "custom":
            # Custom URLs are operator-defined and may change across restarts.
            label += "_" + hashlib.sha256(url.encode()).hexdigest()[:24].upper()
        return label

    def secret_values(self):
        return tuple(self.secrets.read().values())

    def redact(self, text):
        return redact_secrets(text, self.secret_values())

    def credential(self, choice):
        config = self.provider(choice.provider)
        url = config["variants"][choice.variant].get("url")
        if not url:
            raise not_configured()
        secret = None
        if config.get("requires_secret", True):
            key = self.secret_name(choice.provider, choice.variant, url)
            secret = self.secrets.read().get(key)
            if not secret or not TOKEN.fullmatch(secret):
                raise not_configured()
        return url, secret

    def list(self):
        values = self.secrets.read()
        items = []
        for provider, config in self.table.items():
            required = config.get("requires_secret", True)
            variants = []
            for name, variant in config["variants"].items():
                url = variant.get("url")
                key = values.get(self.secret_name(provider, name, url), "") if required and url else ""
                secret_set = bool(TOKEN.fullmatch(key))
                variants.append(dict(id=name, name=variant["name"], secret_set=secret_set,
                                     enabled=bool(url and config["models"] and (secret_set or not required)),
                                     secret_write_enabled=bool(url and required and self.secret_write)))
            items.append(dict(id=provider, name=config["name"], requires_secret=required, variants=variants,
                              enabled=any(item["enabled"] for item in variants),
                              models=[public_model(name, model) for name, model in config["models"].items()]))
        return items

    def write_secret(self, provider, variant, secret):
        config = self.provider(provider)
        variants = config["variants"]
        variant = next(iter(variants)) if variant is None else variant
        if variant not in variants:
            raise invalid()
        url = variants[variant].get("url")
        if not self.secret_write or not config.get("requires_secret", True) or not url:
            raise Problem(403, "SECRET_WRITE_DISABLED", "此模型端点未启用密钥录入")
        self.secrets.set(self.secret_name(provider, variant, url), secret)

    def require_egress(self, choice, scopes=("paper",)):
        if self.egress_guard is None:
            raise Problem(409, "EGRESS_NOT_ACKNOWLEDGED", "发送前需要先确认目的地")
        self.egress_guard(choice, scopes)

    @contextmanager
    def open_deltas(self, choice, messages, *, json_object=True, max_tokens=5000, deadline_seconds=None,
                    usage=None, on_stream=None, scopes=("paper",), _connectivity_test=False, log_context=None):
        if not _connectivity_test:
            self.require_egress(choice, scopes)
        if deadline_seconds is None:
            deadline_seconds = self.thinking_timeout if choice.thinking else self.standard_timeout
        url, secret = self.credential(choice)
        redaction = tuple(dict.fromkeys((*self.secret_values(), secret)))

        def redact(text):
            text = text.encode("utf-8", errors="replace").decode("utf-8")
            return redact_secrets(text, redaction)

        with closing(self._deltas(choice, url, secret, redaction, messages, json_object, max_tokens,
                                  deadline_seconds, usage, on_stream, scopes, _connectivity_test, log_context)) as deltas:
            yield deltas, redact

    def _deltas(self, choice, url, secret, redaction, messages, json_object, max_tokens,
                deadline_seconds, usage=None, on_stream=None, scopes=("paper",), _connectivity_test=False, log_context=None):
        """Yield (content, reasoning) deltas. Never forward upstream exceptions or raw errors."""
        config = self.provider(choice.provider)
        model = config["models"][choice.model]
        options = {"max_tokens": max_tokens}
        if json_object and model.get("json_object") and (
            not choice.thinking or model.get("json_object_with_thinking", True)
        ):
            options["response_format"] = {"type": "json_object"}
        if model.get("thinking_toggle"):
            field = config["thinking_field"]
            options[field] = {"type": "enabled" if choice.thinking else "disabled"} if field == "thinking" else choice.thinking
        payload = dict(model=choice.model, messages=messages, stream=True)
        payload.update({key: value for key, value in options.items() if key in config["parameters"]})
        headers = {"Authorization": f"Bearer {secret}"} if secret else {}
        deadline = time.monotonic() + deadline_seconds
        completed = False
        succeeded = False
        attempted = False
        attempt_started = None
        usage_data = {}
        active = None
        content_filter = SecretFilter(redaction)
        thinking_filter = SecretFilter(redaction)
        try:
            with httpx.Client(transport=self.transport, trust_env=self.trust_env, follow_redirects=False,
                              timeout=httpx.Timeout(self.idle_timeout, connect=min(8, deadline_seconds))) as client:
                if on_stream is not None:
                    # Register before the request is sent so cancellation can
                    # abort a long prefill/connection phase (first byte not yet
                    # received); a response closer replaces it afterwards.
                    try:
                        on_stream(client.close)
                    except Exception:
                        LOGGER.warning("Stream registration callback failed")
                @contextmanager
                def send():
                    nonlocal attempted, attempt_started
                    if _connectivity_test:
                        attempted = True
                        attempt_started = time.monotonic()
                        with client.stream("POST", url + "/chat/completions", headers=headers, json=payload) as response:
                            yield response, None
                        return
                    if self.egress_locks is None:
                        raise Problem(409, "EGRESS_NOT_ACKNOWLEDGED", "发送前需要先确认目的地")
                    with self.egress_locks.start_lock(choice.provider, choice.variant) as (directory, release):
                        generation = self.egress_locks.generation(directory)
                        if self.egress_locks.pending(directory):
                            raise Problem(409, "EGRESS_NOT_ACKNOWLEDGED", "发送确认正在撤销", True)
                        self.require_egress(choice, scopes)
                        tracked = ActiveStream(directory, client, generation)
                        def trace(name, details):
                            if tracked.is_cancelled():
                                raise Problem(409, "EGRESS_NOT_ACKNOWLEDGED", "发送确认已撤销", True)
                            if name in {"connection.connect_tcp.complete", "connection.start_tls.complete"}:
                                tracked.set_network_stream(details["return_value"])
                            if name in {"http11.send_request_body.complete", "http2.send_request_body.complete"}:
                                release()
                        request = client.stream("POST", url + "/chat/completions", headers=headers,
                                                json=payload, extensions={"trace": trace})
                        try:
                            if tracked.is_cancelled():
                                raise Problem(409, "EGRESS_NOT_ACKNOWLEDGED", "发送确认已撤销", True)
                            attempted = True
                            attempt_started = time.monotonic()
                            response = request.__enter__()
                            tracked.response = response
                            if tracked.is_cancelled():
                                response.close()
                                raise Problem(409, "EGRESS_NOT_ACKNOWLEDGED", "发送确认已撤销", True)
                        except BaseException:
                            tracked.close()
                            if tracked.is_cancelled():
                                raise Problem(409, "EGRESS_NOT_ACKNOWLEDGED", "发送确认已撤销", True) from None
                            raise
                    try:
                        yield response, tracked
                    finally:
                        try:
                            request.__exit__(None, None, None)
                        finally:
                            tracked.close()

                with send() as (response, active):
                    if response.status_code == 200 and on_stream is not None:
                        # Let a cancellation watcher close a stalled HTTP stream
                        # instead of waiting for the F2 idle/total timeout.
                        try:
                            on_stream(response.close)
                        except Exception:
                            LOGGER.warning("Stream registration callback failed")
                    if response.status_code != 200:
                        # Read a bounded error body solely to recognize vendor error codes.
                        body = ""
                        if response.status_code in {400, 401, 403, 429}:
                            body = next(response.iter_bytes(chunk_size=4096), b"").decode(errors="replace")
                        raise upstream_error(choice.provider, response.status_code, body)
                    for raw in stream_data(response, deadline, self.idle_timeout):
                        if active is not None and active.is_cancelled():
                            raise Problem(409, "EGRESS_NOT_ACKNOWLEDGED", "发送确认已撤销", True)
                        if raw == "[DONE]":
                            completed = True
                            break
                        frame = json.loads(raw)
                        if isinstance(frame.get("usage"), dict):
                            usage_data.update(frame["usage"])
                        if usage is not None and isinstance(frame.get("usage"), dict):
                            try:
                                usage(dict(frame["usage"]))
                            except Exception:  # usage must never break generation
                                LOGGER.warning("Usage callback failed (%s)", type(usage).__name__)
                        if "error" in frame:
                            error = frame["error"]
                            code = int(error.get("status", 502)) if isinstance(error, dict) else 502
                            raise upstream_error(choice.provider, code, json.dumps(error))
                        choices = frame.get("choices", [])
                        if choices:
                            selected = choices[0]
                            delta = selected.get("delta", {})
                            content = content_filter.add(delta.get("content") or "")
                            thinking = ""
                            if choice.thinking:
                                thinking = thinking_filter.add(delta.get("reasoning_content") or delta.get("reasoning") or "")
                            if content or thinking:
                                yield content, thinking
                            if selected.get("finish_reason") == "length":
                                LOGGER.warning("Provider %s output truncated by length", choice.provider)
                                raise Problem(502, "PROVIDER_OUTPUT_TRUNCATED", "模型输出被截断，请重试或调整模型", True)
                            if selected.get("finish_reason"):
                                completed = True
                    if active is not None and active.is_cancelled():
                        raise Problem(409, "EGRESS_NOT_ACKNOWLEDGED", "发送确认已撤销", True)
                    if not completed:
                        raise upstream_error(choice.provider, 502)
                    succeeded = True
                    yield content_filter.add("", final=True), thinking_filter.add("", final=True)
        except httpx.TimeoutException:
            if active is not None and active.is_cancelled():
                raise Problem(409, "EGRESS_NOT_ACKNOWLEDGED", "发送确认已撤销", True) from None
            raise Problem(504, "PROVIDER_TIMEOUT", "模型请求超时，可手动重试", True) from None
        except (httpx.HTTPError, ValueError, TypeError, AttributeError, IndexError):
            if active is not None and active.is_cancelled():
                raise Problem(409, "EGRESS_NOT_ACKNOWLEDGED", "发送确认已撤销", True) from None
            raise upstream_error(choice.provider, 502) from None
        finally:
            recorder = getattr(self, "egress_recorder", None)
            if attempted and recorder is not None:
                try:
                    from dataclasses import replace
                    safe_choice = replace(choice, provider=redact_secrets(choice.provider, redaction),
                                          variant=redact_secrets(choice.variant, redaction),
                                          model=redact_secrets(choice.model, redaction))
                    metadata = dict(log_context or {"use": "connectivity_test"})
                    metadata["elapsed_ms"] = round((time.monotonic() - attempt_started) * 1000)
                    recorder(safe_choice, metadata, usage_data,
                             "succeeded" if succeeded else "failed")
                except Exception:
                    LOGGER.warning("Could not record egress metadata")


def stream_data(response, deadline, idle_timeout):
    decoder = getincrementaldecoder("utf-8")()
    buffer = ""
    data = []
    length = 0
    last_chunk = time.monotonic()
    for chunk in response.iter_bytes():
        now = time.monotonic()
        if now - last_chunk >= idle_timeout:
            raise httpx.ReadTimeout("Stream idle timeout exceeded")
        last_chunk = now
        if now >= deadline:
            raise httpx.ReadTimeout("Completion deadline exceeded")
        length += len(chunk)
        if length > 4 * 1024 * 1024:
            raise ValueError("Upstream response exceeds limit")
        buffer += decoder.decode(chunk)
        while "\n" in buffer:
            line, buffer = buffer.split("\n", 1)
            line = line.rstrip("\r")
            if line.startswith("data:"):
                data.append(line[5:].lstrip())
            elif not line and data:
                yield "\n".join(data)
                data.clear()
    if data:
        yield "\n".join(data)


class SecretFilter:
    """Keep a possible split credential in memory until the next delta."""

    def __init__(self, secrets):
        if isinstance(secrets, str) or secrets is None:
            secrets = (secrets,)
        self.secrets = tuple(dict.fromkeys(secret for secret in secrets if secret))
        self.max_length = max((len(secret) for secret in self.secrets), default=0)
        self.pending = ""

    def add(self, text, *, final=False):
        if not self.secrets:
            return text
        text = redact_secrets(self.pending + text, self.secrets)
        self.pending = ""
        if not final:
            for length in range(min(self.max_length - 1, len(text)), 0, -1):
                suffix = text[-length:]
                if any(secret.startswith(suffix) for secret in self.secrets):
                    text, self.pending = text[:-length], suffix
                    break
        return text


def upstream_error(provider, status, body=""):
    clue = body.lower()
    if provider == "kimi" and any(word in clue for word in (
        "region_mismatch", "invalid_region", "region mismatch", "wrong region",
        "api.moonshot.cn", "api.moonshot.ai",
    )):
        return Problem(409, "PROVIDER_REGION_MISMATCH", "密钥与 Moonshot 端点地区不匹配")
    if status == 402 or (status in {400, 403, 429} and any(
        word in clue for word in ("insufficient_quota", "insufficient_balance", "insufficient balance",
                                  "insufficient_user_quota", "arrearage", "quota_exceeded")
    )):
        return Problem(402, "PROVIDER_QUOTA", "模型账户余额或配额不足")
    if status in {401, 403}:
        return Problem(401, "PROVIDER_AUTH", "密钥无效或没有模型访问权限")
    if status in {400, 404, 422}:
        return Problem(400, "PROVIDER_PARAMETERS", "上游不支持该模型或参数")
    if status == 429:
        return Problem(429, "PROVIDER_RATE_LIMITED", "模型暂时限流，可稍后重试", True)
    return Problem(502, "PROVIDER_UNAVAILABLE", "模型服务暂时无法完成请求", True)
