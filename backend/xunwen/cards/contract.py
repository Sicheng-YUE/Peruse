"""Read the v0.2 ``Structure`` contract published by the parser (M1).

Structure production belongs to M1 (``xunwen.structure`` / ``Store.publish_structure``).
This module only reads ``doc.json`` (v2) and the current published
``structures/<doc_version>/<structure_version>/structure.json``, validates the
shape, and builds the lookup maps used by validation and geometry.
"""

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from ..schema import NormalizedPaperDoc, PaperBlock, Problem

BBox = tuple[float, float, float, float]
STRUCTURE_SCHEMA = 1


def digest(value) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False,
                                     separators=(",", ":")).encode()).hexdigest()


# Compatibility alias: the canonical v2 block model now lives in xunwen.schema.
PaperBlockV2 = PaperBlock


class Crop(BaseModel):
    model_config = ConfigDict(extra="ignore")
    crop_id: str
    url: str
    page: int
    region: BBox
    width_px: int = 0
    height_px: int = 0


class Figure(BaseModel):
    model_config = ConfigDict(extra="ignore")
    figure_id: str
    number: str | None = None
    label: str | None = None
    caption: str | None = None
    caption_block_id: str | None = None
    block_ids: list[str] = Field(default_factory=list)
    page: int | None = None
    bbox: BBox | None = None
    label_block_ids: list[str] = Field(default_factory=list)
    mention_block_ids: list[str] = Field(default_factory=list)
    crop: Crop | None = None
    hero_score: float = 0


class TableGridCell(BaseModel):
    model_config = ConfigDict(extra="ignore")
    cell_id: str
    row: int
    col: int
    row_span: int = 1
    col_span: int = 1
    is_header: bool = False
    text: str = ""
    bold: bool = False
    value: float | None = None
    value_kind: str = "text"
    pm: float | None = None
    exponent_flattened: bool = False
    recovered_text: str | None = None
    row_header: str = ""
    col_header: str = ""
    bbox: BBox | None = None


class TableGrid(BaseModel):
    model_config = ConfigDict(extra="ignore")
    n_rows: int
    n_cols: int
    header_rows: int = 0
    header_cols: int = 0
    confidence: Literal["high", "low"] = "high"
    cells: list[TableGridCell] = Field(default_factory=list)


class Table(BaseModel):
    model_config = ConfigDict(extra="ignore")
    table_id: str
    number: str | None = None
    label: str | None = None
    caption: str | None = None
    block_id: str
    page: int | None = None
    bbox: BBox | None = None
    crop: Crop | None = None
    grid: TableGrid | None = None


class Equation(BaseModel):
    model_config = ConfigDict(extra="ignore")
    equation_id: str
    number: str | None = None
    latex: str | None = None
    page: int | None = None
    bbox: BBox | None = None
    crop: Crop | None = None


class SymbolCandidate(BaseModel):
    model_config = ConfigDict(extra="ignore")
    symbol_id: str
    latex: str
    flat: str
    occurrences: list[dict] = Field(default_factory=list)


class SectionUnit(BaseModel):
    model_config = ConfigDict(extra="ignore")
    section_id: str
    number: str | None = None
    title: str = ""
    level: int = 1
    page: int | None = None
    block_count: int = 0
    word_count: int = 0
    heat_unit: bool = True
    in_appendix: bool = False


class Structure(BaseModel):
    model_config = ConfigDict(extra="ignore")
    paper_id: str
    doc_version: str
    structure_version: int | None = None
    structure_schema: int = STRUCTURE_SCHEMA
    figures: list[Figure] = Field(default_factory=list)
    tables: list[Table] = Field(default_factory=list)
    equations: list[Equation] = Field(default_factory=list)
    symbol_candidates: list[SymbolCandidate] = Field(default_factory=list)
    sections: list[SectionUnit] = Field(default_factory=list)
    hero_figure_id: str | None = None
    readable_block_count: int = 0


def load_paper_doc(raw: bytes | str):
    """Parse a v1 or v2 normalized document with the canonical M1 model."""
    return NormalizedPaperDoc.model_validate_json(raw)


@dataclass
class PaperContext:
    doc: object
    version: str
    structure: Structure | None = None
    structure_version: str | None = None
    structure_schema: int = STRUCTURE_SCHEMA

    @property
    def paper_id(self):
        return self.doc.paper_id


def structure_path(paper_dir: Path, version: str, revision: int) -> Path:
    """M1 publication layout (api-v02 §1.5): structures/<doc_version>/<revision>/."""
    return paper_dir / "structures" / version / str(revision) / "structure.json"


def load_structure(paper_dir: Path, version: str, revision: int) -> Structure:
    """Load the published Structure, requiring the same document version."""
    path = structure_path(paper_dir, version, revision)
    if revision <= 0 or not path.is_file():
        raise Problem(409, "STRUCTURE_NOT_READY", "结构解析结果尚未发布", True)
    try:
        structure = Structure.model_validate_json(path.read_bytes())
    except ValueError:
        raise Problem(409, "STRUCTURE_NOT_READY", "结构解析结果尚未发布", True) from None
    if structure.doc_version != version:
        raise Problem(409, "STRUCTURE_NOT_READY", "结构解析结果与文档版本不一致", True)
    return structure


def document_version(doc) -> str:
    return digest(doc.model_dump(mode="json"))


def load_context(store, paper_id: str) -> PaperContext:
    """Read the parsed document and its published Structure."""
    paper = store.paper(paper_id)
    if paper.status != "succeeded":
        from ..db import TERMINAL
        raise Problem(409, "DOC_NOT_READY", "解析结果尚未就绪", paper.status not in TERMINAL)
    directory = store.paper_dir(paper_id)
    try:
        raw = (directory / "doc.json").read_bytes()
        doc = load_paper_doc(raw)
    except (OSError, ValueError):
        raise Problem(409, "DOC_NOT_READY", "解析结果尚未就绪", True) from None
    version = document_version(doc)
    # papers.structure_version is the current M1 revision; every publish
    # (first stage, formula enrichment, reparse) increments it.
    revision = store.structure_revision(paper_id)
    structure = load_structure(directory, version, revision)
    return PaperContext(doc=doc, version=version, structure=structure,
                        structure_version=str(revision),
                        structure_schema=structure.structure_schema)


def build_maps(ctx: PaperContext):
    """Lookup tables shared by prompts and validation."""
    doc = ctx.doc
    structure = ctx.structure
    blocks = list(doc.blocks)
    block_by_id = {block.block_id: block for block in blocks}
    order = {block.block_id: index for index, block in enumerate(blocks)}
    section_by_id = {section.section_id: section for section in (structure.sections if structure else [])}
    figure_by_id = {figure.figure_id: figure for figure in (structure.figures if structure else [])}
    table_by_id = {table.table_id: table for table in (structure.tables if structure else [])}
    cell_by_id = {}
    for table in (structure.tables if structure else []):
        if table.grid is None:
            continue
        for cell in table.grid.cells:
            cell_by_id[cell.cell_id] = (table, cell)
    equation_by_id = {equation.equation_id: equation for equation in (structure.equations if structure else [])}
    symbol_by_id = {
        candidate.symbol_id: candidate for candidate in (structure.symbol_candidates if structure else [])
    }
    return dict(
        blocks=blocks, block_by_id=block_by_id, order=order, section_by_id=section_by_id,
        figure_by_id=figure_by_id, table_by_id=table_by_id, cell_by_id=cell_by_id,
        equation_by_id=equation_by_id, symbol_by_id=symbol_by_id,
    )
