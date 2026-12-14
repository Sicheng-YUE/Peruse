"""Profile snapshots and read-only metadata used by personalized guides."""
import os
import re
from pathlib import Path

import yaml

from .config import paperlibrary_enabled

from .profiles.paperlibrary import open_directory, read_text
from .profiles.schema import PROFILE_FIELDS, SINGLE_FIELDS
from .profiles.store import ActiveRow, ProfileRow
from .schema import Problem

# Bump when the snapshot content or the personal prompt derived from it changes.
# Stored personal guides are cached by profile id and revision, so without this
# version an edited summary would keep hitting results generated from old text.
PROFILE_PROMPT_VERSION = 2


def active_snapshot(session):
    active = session.get(ActiveRow, 1)
    row = session.get(ProfileRow, active.profile_id) if active else None
    if row is None:
        raise Problem(409, "PROFILE_NOT_ACTIVE", "请先设置当前研究画像")
    hidden = set(row.details.get("hidden_sources", []))
    fields = {}
    remaining = 8000
    for field in ("current_project_brief", *(field for field in PROFILE_FIELDS if field != "current_project_brief")):
        values = row.details.get(field)
        values = [values] if field in SINGLE_FIELDS and values else (values or [])
        selected = []
        for item in values:
            if item.get("hidden") or item.get("source") in hidden or remaining <= 0:
                continue
            limit = 2000 if field == "current_project_brief" else 500
            value = item["value"][:min(limit, remaining)]
            remaining -= len(value)
            selected.append(value)
        if selected:
            fields[field] = selected
    return {"id": row.id, "revision": row.revision, "name": row.name, "summary": fields,
            "hidden_sources": sorted(hidden)}


def profile_key(profile):
    return [profile["id"], profile["revision"], PROFILE_PROMPT_VERSION] if profile else None


def require_summary(profile):
    """Treat an active profile with no usable items as no active profile."""
    if not profile["summary"]:
        raise Problem(409, "PROFILE_NOT_ACTIVE", "请先设置当前研究画像")
    return profile


def tokens(text):
    return set(re.findall(r"[a-z0-9]+|[\u4e00-\u9fff]{2,}", text.casefold()))


def similar_papers(doc, profile):
    """Use only regular meta.yaml files; never follow symlinks or mutate the library."""
    if not paperlibrary_enabled() or "paperlibrary" in profile.get("hidden_sources", []):
        return []
    query = tokens(" ".join([doc.metadata.title or "", doc.metadata.abstract or ""] +
                            [v for values in profile["summary"].values() for v in values]))
    root = Path(os.environ.get("PERUSE_PAPERLIBRARY_DIR", "~/PaperLibrary")).expanduser()
    matches = []
    try:
        with open_directory(root) as root_fd, open_directory("papers", root_fd) as papers_fd:
            for folder in sorted(os.listdir(papers_fd)):
                if folder.startswith((".", "_")):
                    continue
                try:
                    with open_directory(folder, papers_fd) as paper_fd:
                        raw = read_text(paper_fd, "meta.yaml")
                    data = yaml.safe_load(raw) if raw else None
                except (OSError, yaml.YAMLError, ValueError, RecursionError):
                    continue
                if not isinstance(data, dict) or data.get("kind") not in (None, "paper"):
                    continue
                title, tags = data.get("title"), data.get("tags", [])
                if not isinstance(title, str) or not title.strip() or not isinstance(tags, list):
                    continue
                tags = [tag[:200] for tag in tags if isinstance(tag, str)][:30]
                score = len(query & tokens(" ".join([title] + tags)))
                if score and title.casefold() != (doc.metadata.title or "").casefold():
                    matches.append((score, title.strip()[:500], tags))
    except OSError:
        return []
    matches.sort(key=lambda item: (-item[0], item[1].casefold()))
    return [{"title": title, "tags": tags} for _, title, tags in matches[:5]]
