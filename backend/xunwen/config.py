import math
import os
import shutil
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
UPLOAD_LIMIT = 100 * 1024 * 1024
DEFAULT_SOFFICE = shutil.which("soffice") or shutil.which("libreoffice") or "soffice"


def _default_soffice() -> Path:
    preferred = Path(DEFAULT_SOFFICE)
    if preferred.is_file():
        return preferred
    discovered = shutil.which("soffice") or shutil.which("libreoffice")
    return Path(discovered) if discovered else preferred


@dataclass(frozen=True)
class Settings:
    data_dir: Path
    soffice: Path = Path(DEFAULT_SOFFICE)
    port: int = 8000
    dev_origin: str = "http://127.0.0.1:5173"
    arxiv_trust_env: bool = True
    frontend: Path = ROOT / "frontend" / "dist"
    parse_timeout: float = 300

    @classmethod
    def from_env(cls):
        trust_env = os.environ.get("XUNWEN_ARXIV_TRUST_ENV", "true").strip().lower()
        if trust_env not in {"true", "false"}:
            raise ValueError("XUNWEN_ARXIV_TRUST_ENV must be true or false")
        return cls(
            arxiv_trust_env=trust_env == "true",
            data_dir=Path(os.environ.get("XUNWEN_DATA_DIR", Path.home() / ".local/share/xunwen")),
            soffice=Path(os.environ.get("XUNWEN_SOFFICE_PATH") or _default_soffice()),
            port=int(os.environ.get("XUNWEN_PORT", "8000")),
            parse_timeout=float(os.environ.get("XUNWEN_PARSE_TIMEOUT_SECONDS", "300")),
            dev_origin=os.environ.get("XUNWEN_DEV_ORIGIN", "http://127.0.0.1:5173"),
        )

    def __post_init__(self):
        if not math.isfinite(self.parse_timeout) or self.parse_timeout <= 0:
            raise ValueError("XUNWEN_PARSE_TIMEOUT_SECONDS must be a positive finite number")
        if not self.data_dir.is_absolute():
            raise ValueError("XUNWEN_DATA_DIR must be absolute")
        if os.environ.get("XUNWEN_SOFFICE_PATH") and not self.soffice.is_absolute():
            raise ValueError("XUNWEN_SOFFICE_PATH must be absolute")


def paperlibrary_enabled() -> bool:
    """PaperLibrary channel switch (v0.2 spec §8): off unless explicitly enabled, read per call.

    Every code path that opens the library directory checks this first, so a
    disabled channel never touches the filesystem. Linkage is planned for v0.3.
    """
    return os.environ.get("XUNWEN_PAPERLIBRARY_ENABLED", "false").strip().lower() in {"1", "true", "yes", "on"}
