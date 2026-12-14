import hashlib
import ipaddress
import logging
import re
import shutil
import tempfile
import time
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import getproxies_environment

import httpx
from defusedxml import ElementTree
from defusedxml.common import DefusedXmlException

from .config import UPLOAD_LIMIT
from .db import publish
from .schema import Metadata, Problem

LOGGER = logging.getLogger(__name__)
HOSTS = {"arxiv.org", "www.arxiv.org", "export.arxiv.org"}
ARXIV_ID = re.compile(r"(?P<base>\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*/\d{7})(?P<version>v[1-9]\d*)?", re.I | re.ASCII)
REQUEST_INTERVAL = 3
RATE_LIMIT_BACKOFF = (3, 6)
MAX_RETRY_AFTER = 30
ATOM = "{http://www.w3.org/2005/Atom}"
USER_AGENT = "Peruse/0.3 (local academic paper reader; arXiv import)"


def normalize_identifier(value: str) -> str:
    identifier = value.strip()
    if re.match(r"(?i)^(?:www\.|export\.)?arxiv\.org/", identifier):
        identifier = f"https://{identifier}"
    if "://" in identifier:
        try:
            url = urlsplit(identifier)
            if (url.scheme in {"http", "https"} and url.hostname in HOSTS
                    and url.port is None and url.username is None):
                if url.path.startswith(("/abs/", "/pdf/", "/html/")):
                    prefix, identifier = url.path.strip("/").split("/", 1)
                    if prefix == "pdf":
                        identifier = identifier.removesuffix(".pdf")
                    elif prefix == "html":
                        identifier = identifier.split("/", 1)[0]
        except ValueError:
            pass
    elif identifier[:6].lower() == "arxiv:":
        identifier = identifier[6:].strip()
    if len(identifier) > 80 or not ARXIV_ID.fullmatch(identifier):
        raise Problem(422, "INVALID_ARXIV_ID", "请输入有效的 arXiv 链接或 ID")
    return identifier.lower()


def arxiv_failure():
    return Problem(502, "ARXIV_FETCH_FAILED", "暂时无法获取 arXiv 数据", True)


def retry_after_delay(value, fallback):
    if value is None:
        return fallback
    value = value.strip()
    if re.fullmatch(r"[0-9]+", value):
        seconds = value.lstrip("0") or "0"
        # An oversized delay is a request to wait, even if it exceeds
        # Python's integer conversion limit.
        if len(seconds) > len(str(MAX_RETRY_AFTER)):
            return None
        delay = int(seconds)
    else:
        try:
            date = parsedate_to_datetime(value)
            if date.tzinfo is None:
                return fallback
            delay = date.timestamp() - time.time()
        except (TypeError, ValueError, OverflowError):
            return fallback
    return max(REQUEST_INTERVAL, delay) if delay <= MAX_RETRY_AFTER else None


class Arxiv:
    def __init__(self, root: Path, transport=None, *, trust_env=True):
        self.root = root / "arxiv"
        self.transport = transport
        self.trust_env = trust_env
        self._sleep = time.sleep

    def _file(self, identifier, suffix):
        key = hashlib.sha256(identifier.encode("ascii")).hexdigest()
        return self.root / f"{key}.{suffix}"

    def _wait(self):
        self.root.mkdir(parents=True, exist_ok=True)
        stamp = self.root / "last-request"
        if stamp.is_file():
            self._sleep(max(0.0, min(REQUEST_INTERVAL, float(stamp.read_text()) + REQUEST_INTERVAL - time.time())))
        with tempfile.TemporaryDirectory(dir=self.root) as work:
            path = Path(work) / "timestamp"
            path.write_text(str(time.time()))
            publish(path, stamp)

    def _client(self, url):
        options = {
            "headers": {"User-Agent": USER_AGENT},
            "timeout": httpx.Timeout(45.0, connect=15.0),
            "transport": self.transport,
            "trust_env": self.trust_env,
        }
        use_environment_proxy = self.trust_env and self.transport is None
        try:
            proxy = sanitized_proxy(url) if use_environment_proxy else None
        except (httpx.InvalidURL, ValueError) as exc:
            raise proxy_error() from exc
        try:
            return httpx.Client(**options)
        except (httpx.InvalidURL, ValueError) as exc:
            if not use_environment_proxy:
                raise proxy_error() from exc
            # Rebuild once, with validated settings for this request. Do not
            # switch to a direct connection just because making the proxy failed.
            try:
                transport = None if proxy else httpx.HTTPTransport(trust_env=True)
                return httpx.Client(**(options | {"proxy": proxy, "transport": transport}))
            except (httpx.InvalidURL, ValueError, ImportError) as fallback:
                raise proxy_error() from fallback
        except ImportError as exc:
            raise proxy_error() from exc

    def _get(self, url, output, limit):
        redirects = 0
        retries = 0
        try:
            while redirects < 5:
                with self._client(url) as client:
                    self._wait()
                    with client.stream("GET", url) as response:
                        if response.is_redirect and response.next_request:
                            location = response.next_request.url
                            if (location.scheme != "https" or location.host not in HOSTS
                                    or location.port is not None or location.userinfo):
                                raise arxiv_failure()
                            url = str(location)
                            redirects += 1
                            continue
                        if response.status_code != 429:
                            return self._write_response(response, output, limit)
                        if retries >= len(RATE_LIMIT_BACKOFF):
                            break
                        delay = retry_after_delay(response.headers.get("Retry-After"),
                                                  RATE_LIMIT_BACKOFF[retries])
                        if delay is None:
                            break
                self._sleep(delay)
                retries += 1
            else:
                raise arxiv_failure()
            raise Problem(429, "ARXIV_RATE_LIMITED", "arXiv 请求受限，请稍后重试", True)
        except httpx.InvalidURL as exc:
            raise Problem(502, "ARXIV_FETCH_FAILED", "arXiv 请求地址无效") from exc
        except httpx.HTTPError as exc:
            raise arxiv_failure() from exc

    @staticmethod
    def _write_response(response, output, limit):
        if response.status_code in {404, 410}:
            raise Problem(404, "ARXIV_NOT_FOUND", "找不到该 arXiv 论文")
        if response.status_code != 200:
            raise arxiv_failure()
        total = 0
        for chunk in response.iter_bytes():
            total += len(chunk)
            if total > limit:
                raise Problem(413, "ARXIV_FETCH_FAILED", "arXiv 响应超过大小上限")
            output.write(chunk)

    def metadata(self, identifier):
        target = self._file(identifier, "json")
        if target.is_file():
            return Metadata.model_validate_json(target.read_bytes())

        # A failed bare-ID import can resume without pinning the successful snapshot.
        pending = self._pending_metadata(identifier)
        self.root.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=self.root) as work:
            temp = Path(work) / "metadata"
            if pending is not None:
                details = Metadata.model_validate_json(pending.read_bytes())
            else:
                params = httpx.QueryParams({"id_list": identifier})
                with temp.open("wb") as output:
                    self._get(f"https://export.arxiv.org/api/query?{params}", output, 2 * 1024 * 1024)
                details = read_atom(temp, identifier)
            resolved = self._file(details.arxiv_id, "json")
            if not resolved.is_file():
                temp.write_text(details.model_dump_json(), encoding="utf-8")
                publish(temp, resolved)
        return details

    def _pending_metadata(self, identifier):
        if not ARXIV_ID.fullmatch(identifier)["version"]:
            for suffix in ("pending", "pending.json"):
                path = self._file(identifier, suffix)
                if path.is_file():
                    return path
        return None

    def remember_failed_metadata(self, identifier, details):
        base = ARXIV_ID.fullmatch(identifier)["base"]
        if (identifier != base or self._file(base, "json").is_file()
                or self._pending_metadata(base) is not None):
            return
        with tempfile.TemporaryDirectory(dir=self.root) as work:
            temp = Path(work) / "metadata"
            temp.write_text(details.model_dump_json(), encoding="utf-8")
            publish(temp, self._file(base, "pending"))

    def pdf(self, identifier):
        target = self._file(identifier, "pdf")
        if not target.is_file():
            self.root.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=self.root) as work:
                temp = Path(work) / "viewer.pdf"
                with temp.open("wb") as output:
                    self._get(f"https://arxiv.org/pdf/{identifier}.pdf", output, UPLOAD_LIMIT)
                with temp.open("rb") as stream:
                    if not stream.read(5) == b"%PDF-":
                        raise arxiv_failure()
                from .parsing import check_pdf
                try:
                    check_pdf(temp)
                except Problem as exc:
                    raise arxiv_failure() from exc
                publish(temp, target)
        base = ARXIV_ID.fullmatch(identifier)["base"]
        snapshot = self._file(base, "json")
        version_metadata = self._file(identifier, "json")
        if not snapshot.is_file() and version_metadata.is_file():
            with tempfile.TemporaryDirectory(dir=self.root) as work:
                temp = Path(work) / "metadata.json"
                shutil.copyfile(version_metadata, temp)
                publish(temp, snapshot)
        if snapshot.is_file():
            try:
                self._file(base, "pending").unlink(missing_ok=True)
            except OSError as exc:
                LOGGER.warning("Could not remove obsolete pending arXiv metadata (%s)", type(exc).__name__)
        return target



def proxy_error():
    return Problem(502, "ARXIV_FETCH_FAILED", "arXiv 代理配置无效，请检查本机设置")


def sanitized_proxy(url):
    parsed = urlsplit(url)
    settings = getproxies_environment()
    if any(proxy_bypass(parsed, token.strip()) for token in settings.get("no", "").split(",")):
        return None
    value = settings.get(parsed.scheme) or settings.get("all")
    if not value:
        return None
    proxy_url = value if "://" in value else f"http://{value}"
    parsed_proxy = urlsplit(proxy_url)
    if (not parsed_proxy.hostname or parsed_proxy.port == 0
            or any(char.isspace() for char in parsed_proxy.netloc)):
        raise ValueError("proxy address is invalid")
    return httpx.Proxy(proxy_url)


def proxy_bypass(destination, token):
    if token == "*":
        return True
    if not token or any(char.isspace() for char in token):
        return False
    qualified = "://" in token
    try:
        if token.count(":") >= 2 and not qualified and not token.startswith("["):
            return str(ipaddress.IPv6Address(token)) == destination.hostname
        rule = urlsplit(token if qualified else f"//{token}")
        if rule.scheme not in {"", "all", destination.scheme} or not rule.hostname:
            return False
        if rule.port is not None and rule.port != (destination.port or 443):
            return False
    except ValueError:
        return False
    host = rule.hostname
    hostname = destination.hostname
    if host.startswith((".", "*.")):
        return hostname.endswith("." + host.lstrip("*."))
    if host.startswith("*") or not qualified:
        domain = host.removeprefix("*")
        return hostname == domain or hostname.endswith("." + domain)
    return host == hostname


def read_atom(path, identifier):
    try:
        feed = ElementTree.parse(path).getroot()
    except (ElementTree.ParseError, DefusedXmlException) as exc:
        raise arxiv_failure() from exc
    if feed.tag != f"{ATOM}feed":
        raise arxiv_failure()
    entry = feed.find(f"{ATOM}entry")
    if entry is None:
        raise Problem(404, "ARXIV_NOT_FOUND", "找不到该 arXiv 论文")

    def field(name):
        return " ".join(entry.findtext(f"{ATOM}{name}", "").split())

    try:
        resolved = normalize_identifier(field("id"))
    except Problem as exc:
        if urlsplit(field("id")).path == "/api/errors":
            raise Problem(404, "ARXIV_NOT_FOUND", "找不到该 arXiv 论文") from exc
        raise arxiv_failure() from exc
    actual = ARXIV_ID.fullmatch(resolved)
    requested = ARXIV_ID.fullmatch(identifier)
    if (actual["base"] != requested["base"] or not actual["version"]
            or (requested["version"] and actual["version"] != requested["version"])):
        raise arxiv_failure()
    year = field("published")[:4]
    return Metadata(
        title=field("title") or resolved,
        authors=[a.text.strip() for a in entry.findall(f"{ATOM}author/{ATOM}name") if a.text],
        year=int(year) if year.isdecimal() else None,
        abstract=field("summary") or None,
        source_url=f"https://arxiv.org/abs/{resolved}",
        arxiv_id=resolved,
    )
