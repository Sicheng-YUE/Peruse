import os
import re
import stat
from collections import Counter, defaultdict
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

import yaml

from ..config import paperlibrary_enabled
from ..schema import Problem
from .extract import ProposedItem
from .schema import Evidence, EvidenceSource, ResearchProfile, text_key

if os.name != "nt":
    DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
TAG_LINE = re.compile(r"^\s*-\s+`([a-z0-9][a-z0-9-]*)`")
HEADING = re.compile(r"^#{1,6}\s+(.+)")
NOTE_TOPIC = re.compile(
    r"^\s*-\s+\*{0,2}(?:核心问题与方法|研究问题|核心方法|关键词|research question|keywords|method)"
    r"\*{0,2}\s*[:：]\*{0,2}\s*(.+)", re.IGNORECASE,
)
MAX_INDEX_BYTES = 64 * 1024
MAX_NOTES_BYTES = 16 * 1024
MAX_NOTE_PAPERS = 3
MAX_EVIDENCE_SOURCES = 10


@dataclass(frozen=True)
class LibraryPaper:
    folder: str
    title: str
    domains: frozenset[str]
    topics: frozenset[str]


@dataclass(frozen=True)
class LibraryScan:
    proposed: list
    notice: str | None


@contextmanager
def open_directory(path, parent=None):
    if not paperlibrary_enabled():  # last line of defence: a disabled channel opens nothing
        raise Problem(409, "PAPERLIBRARY_DISABLED", "PaperLibrary 渠道默认关闭（计划在 v0.3 开放）")
    if os.name == "nt":
        directory = Path(path) if parent is None else parent / path
        if not directory.is_dir() or directory.is_junction() or directory.is_symlink():
            raise OSError("Invalid library directory")
        yield directory
        return
    descriptor = os.open(path, DIR_FLAGS, dir_fd=parent)
    try:
        yield descriptor
    finally:
        os.close(descriptor)


def read_text(parent, name, limit=MAX_INDEX_BYTES, *, prefix=False):
    try:
        if os.name == "nt":
            from ..platform_support import safe_open
            descriptor = safe_open(parent / name, os.O_RDONLY)
        else:
            descriptor = os.open(name, FILE_FLAGS, dir_fd=parent)
    except OSError:
        return None
    with os.fdopen(descriptor, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            return None
        content = stream.read(limit + 1)
    if len(content) > limit:
        if not prefix:
            return None
        return content[:limit].decode("utf-8-sig", errors="ignore")
    try:
        return content.decode("utf-8-sig")
    except UnicodeDecodeError:
        return None


def parse_tags(index):
    domains, topics = set(), set()
    section = None
    for line in index.splitlines():
        if heading := HEADING.match(line):
            label = heading[1].casefold()
            if "领域" in label or "domain" in label:
                section = domains
            elif "任务" in label or "方法" in label or "topic" in label or "method" in label:
                section = topics
            else:
                section = None
        elif section is not None and (tag := TAG_LINE.match(line)):
            section.add(tag[1])
    return domains, topics


def parse_paper(folder, metadata, domains, topics):
    if not metadata:
        return None
    try:
        data = yaml.safe_load(metadata)
    except (yaml.YAMLError, ValueError, OverflowError, RecursionError):
        return None
    if not isinstance(data, dict) or data.get("kind") not in (None, "paper"):
        return None
    title, tags = data.get("title"), data.get("tags", [])
    if not isinstance(title, str) or not isinstance(tags, list) or not title.strip():
        return None
    clean_tags = {text_key(tag) for tag in tags if isinstance(tag, str)}
    return LibraryPaper(folder, title.strip()[:500], frozenset(clean_tags & domains),
                        frozenset(clean_tags & topics))


def read_papers(directory, domains, topics):
    papers = []
    for folder in sorted(os.listdir(directory)):
        if folder.startswith((".", "_")):
            continue
        try:
            with open_directory(folder, directory) as paper_dir:
                metadata = read_text(paper_dir, "meta.yaml")
        except OSError:
            continue
        if paper := parse_paper(folder, metadata, domains, topics):
            papers.append(paper)
    return papers


def ranked_tags(counts):
    return sorted(counts, key=lambda tag: (-counts[tag], tag))


def note_topics(directory, papers):
    result = []
    notes_read = 0
    for paper in papers:
        if notes_read >= MAX_NOTE_PAPERS:
            break
        try:
            with open_directory(paper.folder, directory) as paper_dir:
                notes = read_text(paper_dir, "notes.md", MAX_NOTES_BYTES, prefix=True)
        except OSError:
            continue
        if not notes:
            continue
        notes_read += 1
        for line in notes.splitlines():
            if (topic := NOTE_TOPIC.match(line)) and topic[1].strip():
                result.append((topic[1].strip()[:500], paper.title))
                break
    return result, notes_read


def tag_evidence(count, papers):
    return Evidence(
        label=f"TAGS · {count} 篇", page=None, count=count,
        sources=[
            EvidenceSource(kind="paper", label=paper.title)
            for paper in papers[:MAX_EVIDENCE_SOURCES]
        ],
    )


def anchor_evidence(paper):
    tags = sorted(paper.domains | paper.topics)
    summary = "、".join(tags) if tags else "无标签"
    return Evidence(
        label=f"meta.yaml · {summary}"[:100], page=None, count=1,
        sources=[
            EvidenceSource(kind="tag", label=tag[:500])
            for tag in tags[:MAX_EVIDENCE_SOURCES]
        ],
    )


def focus_evidence(titles):
    titles = list(dict.fromkeys(titles))
    return Evidence(
        label=f"notes.md · {len(titles)} 篇", page=None, count=len(titles),
        sources=[
            EvidenceSource(kind="paper", label=title)
            for title in titles[:MAX_EVIDENCE_SOURCES]
        ],
    )


def proposals(directory, deep, domains, topics, profile):
    papers = read_papers(directory, domains, topics)
    domain_weights = Counter(tag for paper in papers for tag in paper.domains)
    topic_weights = Counter(tag for paper in papers for tag in paper.topics)
    domain_papers, topic_papers = defaultdict(list), defaultdict(list)
    for paper in papers:
        for tag in paper.domains:
            domain_papers[tag].append(paper)
        for tag in paper.topics:
            topic_papers[tag].append(paper)
    terms = {
        text_key(item.value).replace(" ", "-")
        for item in profile.primary_domains + profile.interest_topics
        if not item.hidden and item.source not in profile.hidden_sources
    }

    def rank(paper):
        overlap = len((paper.domains | paper.topics) & terms)
        weight = sum(domain_weights[tag] for tag in paper.domains) + sum(
            topic_weights[tag] for tag in paper.topics
        )
        return -overlap, -weight, paper.folder

    representative = sorted(papers, key=rank)
    proposed = []
    for tag in ranked_tags(domain_weights)[:12]:
        proposed.append((
            ProposedItem(field="primary_domains", value=tag),
            tag_evidence(domain_weights[tag], domain_papers[tag]),
        ))
    for tag in ranked_tags(topic_weights)[:16]:
        proposed.append((
            ProposedItem(field="interest_topics", value=tag),
            tag_evidence(topic_weights[tag], topic_papers[tag]),
        ))
    for paper in representative[:8]:
        proposed.append((
            ProposedItem(field="reference_anchors", value=paper.title),
            anchor_evidence(paper),
        ))
    notice = None
    if deep:
        entries, notes_read = note_topics(directory, representative)
        focus = {}
        for value, title in entries:
            entry = focus.setdefault(text_key(value), [value, []])
            if title not in entry[1]:
                entry[1].append(title)
        for value, titles in focus.values():
            proposed.append((
                ProposedItem(field="focus_dimensions", value=value),
                focus_evidence(titles),
            ))
        if not focus:
            notice = (
                "深度提炼未找到可读取的 notes.md，未生成关注方向候选。"
                if notes_read == 0
                else f"深度提炼读取了 {notes_read} 份 notes.md，但未提取到关注方向。"
            )
    return proposed, notice


def require_enabled():
    if not paperlibrary_enabled():
        raise Problem(409, "PAPERLIBRARY_DISABLED", "PaperLibrary 渠道默认关闭（计划在 v0.3 开放）")


def scan_library(profile: ResearchProfile, deep: bool) -> LibraryScan:
    require_enabled()
    root = Path(os.environ.get("PERUSE_PAPERLIBRARY_DIR", "~/PaperLibrary")).expanduser()
    opened = False
    try:
        with open_directory(root) as library:
            opened = True
            if deep and not read_text(library, "START_HERE.md"):
                raise Problem(
                    409, "PAPERLIBRARY_UNAVAILABLE", "深度提炼需要可读取的 START_HERE.md",
                )
            index = read_text(library, "TAGS.md")
            if index is None:
                raise Problem(409, "PAPERLIBRARY_UNAVAILABLE", "PaperLibrary 缺少可读取的 TAGS.md")
            domains, topics = parse_tags(index)
            try:
                with open_directory("papers", library) as directory:
                    proposed, notice = proposals(directory, deep, domains, topics, profile)
                    return LibraryScan(proposed, notice)
            except OSError:
                raise Problem(409, "PAPERLIBRARY_UNAVAILABLE", "PaperLibrary 的 papers 目录不可读") from None
    except OSError:
        if not opened:
            raise Problem(
                409, "PAPERLIBRARY_DIR_MISSING", "配置的 PaperLibrary 目录不存在或不可读",
            ) from None
        raise Problem(409, "PAPERLIBRARY_UNAVAILABLE", "PaperLibrary 目录不可读") from None


def scan(profile: ResearchProfile, deep: bool):
    return scan_library(profile, deep).proposed
