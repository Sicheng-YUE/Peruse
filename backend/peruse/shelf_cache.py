"""Bounded mtime-keyed cache for per-paper bookshelf & reading metadata.

Avoids re-parsing and SHA-256 hashing every paper's full doc.json / structure.json
on every GET /api/papers or PUT /reading-state request while staying automatically
consistent with on-disk atomic replacements.
"""
from collections import OrderedDict
from dataclasses import dataclass
import json
from pathlib import Path
import threading

from .guide_store import digest
from .schema import NormalizedPaperDoc

MAX_ENTRIES = 256


@dataclass(frozen=True)
class ShelfMeta:
    doc_version: str | None
    readable_block_count: int
    structure_schema: int | None
    hero_crop_id: str | None
    figure_ids: tuple[str, ...]
    has_structure: bool
    hero_figure_id: str | None = None


_LOCK = threading.Lock()
_CACHE: OrderedDict[tuple[str, int], tuple[tuple[int, int, int, int], ShelfMeta]] = OrderedDict()


def _stat_sig(path: Path) -> tuple[int, int]:
    try:
        st = path.stat()
        return st.st_mtime_ns, st.st_size
    except OSError:
        return -1, -1


def invalidate(paper_dir: Path) -> None:
    prefix = str(paper_dir)
    with _LOCK:
        for key in [k for k in _CACHE if k[0] == prefix]:
            _CACHE.pop(key, None)


def load_shelf_meta(paper_dir: Path, structure_revision: int) -> ShelfMeta:
    doc_path = paper_dir / "doc.json"
    doc_sig = _stat_sig(doc_path)
    if doc_sig[0] < 0:
        return ShelfMeta(None, 0, None, None, (), False)

    cache_key = (str(paper_dir), int(structure_revision))
    with _LOCK:
        cached = _CACHE.get(cache_key)
        if cached is not None:
            (d_mtime, d_size, s_mtime, s_size), meta = cached
            if (d_mtime, d_size) == doc_sig:
                if meta.doc_version is None:
                    _CACHE.move_to_end(cache_key)
                    return meta
                struct_path = (
                    paper_dir / "structures" / meta.doc_version / str(structure_revision) / "structure.json"
                )
                if _stat_sig(struct_path) == (s_mtime, s_size):
                    _CACHE.move_to_end(cache_key)
                    return meta

    try:
        doc = NormalizedPaperDoc.model_validate_json(doc_path.read_bytes())
        version = digest(doc.model_dump(mode="json"))
    except (OSError, ValueError):
        return ShelfMeta(None, 0, None, None, (), False)

    if doc.schema_version == 2:
        from .structure import _mark_line_number_gutters, mark_decorative_figures
        _mark_line_number_gutters(doc.blocks)
        mark_decorative_figures(doc.blocks)
    count = sum(b.role in (None, "body") for b in doc.blocks)
    struct_sig = (-1, -1)
    structure_schema = None
    hero_crop_id = None
    hero_figure_id = None
    figure_ids: tuple[str, ...] = ()
    has_structure = False

    if doc.schema_version == 2:
        struct_path = paper_dir / "structures" / version / str(structure_revision) / "structure.json"
        struct_sig = _stat_sig(struct_path)
        if struct_sig[0] >= 0:
            try:
                data = json.loads(struct_path.read_bytes())
                if isinstance(data, dict):
                    from .structure import filter_decorative_structure_figures
                    data = filter_decorative_structure_figures(data)
                    has_structure = True
                    structure_schema = int(data.get("structure_schema", 1))
                    figures = data.get("figures")
                    if isinstance(figures, list):
                        valid_figs = [f for f in figures if isinstance(f, dict) and isinstance(f.get("figure_id"), str)]
                        figure_ids = tuple(f["figure_id"] for f in valid_figs)
                        hero_id = data.get("hero_figure_id")
                        if isinstance(hero_id, str) and any(f.get("figure_id") == hero_id for f in valid_figs):
                            hero_figure_id = hero_id
                        elif valid_figs:
                            hero_figure_id = valid_figs[0]["figure_id"]
                        hero = next((f for f in valid_figs if f.get("figure_id") == hero_figure_id), None)
                        crop = hero.get("crop") if hero else None
                        if isinstance(crop, dict) and isinstance(crop.get("crop_id"), str):
                            hero_crop_id = crop["crop_id"]
            except (OSError, ValueError, TypeError):
                pass

    meta = ShelfMeta(
        doc_version=version,
        readable_block_count=count,
        structure_schema=structure_schema,
        hero_crop_id=hero_crop_id,
        figure_ids=figure_ids,
        has_structure=has_structure,
        hero_figure_id=hero_figure_id,
    )
    with _LOCK:
        _CACHE[cache_key] = ((*doc_sig, *struct_sig), meta)
        _CACHE.move_to_end(cache_key)
        while len(_CACHE) > MAX_ENTRIES:
            _CACHE.popitem(last=False)
    return meta
