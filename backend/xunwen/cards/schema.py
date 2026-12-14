"""Wire types and upstream output schemas for v0.2 cards."""

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from ..guide_schema import Lang, Perspective, Template

CardKind = Literal["blueprint", "claims", "modules", "symbols", "relevance"]
Emphasis = Literal["none", "innovation", "caution"]
Track = Literal["source", "personal"]
Verification = Literal["verified", "anchored", "unverified"]
CardStateName = Literal["missing", "queued", "running", "ready", "stale", "failed", "unavailable"]
CARD_SCHEMA = 1
SOURCE_CARDS: tuple[str, ...] = ("blueprint", "claims", "modules", "symbols")
SOURCE_BASES = {"blueprint", "claims", "hotspots", "modules", "symbols"}
# Only these cards consume formula/symbol structure; a formula-enrichment
# round bumps structure_version without touching doc_version.
STRUCTURE_CARDS = {"modules", "symbols"}
QUOTA_ORDER = ("blueprint", "claims", "hotspots", "modules", "symbols")


def split_card_key(value: str) -> tuple[str, str | None]:
    """Return (base key, figure id) and reject unknown card keys."""
    if value in SOURCE_CARDS or value == "relevance":
        return value, None
    if value.startswith("hotspots:") and len(value) > len("hotspots:"):
        return "hotspots", value.split(":", 1)[1]
    raise ValueError("Unknown card key")


def is_source_key(value: str) -> bool:
    return split_card_key(value)[0] in SOURCE_BASES


def quota_order(value: str) -> tuple[int, str]:
    base, figure = split_card_key(value)
    return QUOTA_ORDER.index(base), figure or ""


# ---------------------------------------------------------------------------
# API wire types (api-v02 §2–§3.4)


class CreateCards(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    cards: list[str] | None = None
    lang: Lang | None = None
    perspective: Perspective | None = None
    regenerate: bool = False
    provider: str | None = None
    variant: str | None = None
    model: str | None = None
    thinking: bool | None = None


class CardsAccepted(BaseModel):
    paper_id: str
    task_id: str
    cards: list[str]


class PrefixSummary(BaseModel):
    applied: bool
    headings_only: list[str]


class ModelInfo(BaseModel):
    provider: str
    variant: str
    model: str
    thinking: bool


class CardResult(BaseModel):
    key: str
    paper_id: str
    doc_version: str
    template: Template
    lang: Lang
    model: ModelInfo | None = None
    profile_key: str | None
    created_at: str
    prefix: PrefixSummary
    discarded_anchor_count: int
    dropped_evidence_count: int
    content: dict[str, Any]


class CardState(BaseModel):
    key: str
    state: CardStateName
    task_id: str | None = None
    error: dict | None = None
    result: CardResult | None = None


class CardsView(BaseModel):
    paper_id: str
    doc_version: str
    perspective: Perspective
    auto_generate: bool
    cards: dict[str, CardState]


class CancelCardBody(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    card: str | None = None


class EgressAckBody(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    provider: str
    variant: str
    scopes: list[Literal["paper", "profile"]] = Field(min_length=1, max_length=2)


# ---------------------------------------------------------------------------
# Upstream JSON schemas.  The server owns track/verification/ids; the model is
# asked only for the fields it can actually ground, so `extra="ignore"` keeps
# stray x/y/w/h coordinates harmless (api-v02 §2 rule 5).


class Output(BaseModel):
    model_config = ConfigDict(extra="ignore")


class CardItemOut(Output):
    id: str | None = Field(default=None, max_length=120)
    text: Annotated[str, Field(min_length=1, max_length=16000)]
    anchors: list[str] = Field(default_factory=list, max_length=64)
    emphasis: Emphasis = "none"
    emphasis_reason: str | None = Field(default=None, max_length=500)


class EvidenceOut(Output):
    kind: Literal["cell", "text"]
    cell_id: str | None = Field(default=None, max_length=120)
    quoted: str | None = Field(default=None, max_length=500)
    block_id: str | None = Field(default=None, max_length=120)
    quote: str | None = Field(default=None, max_length=300)


class KeyMetricOut(Output):
    label: Annotated[str, Field(min_length=1, max_length=200)]
    evidence: EvidenceOut


class StageOut(Output):
    sentence: CardItemOut
    key_metric: KeyMetricOut | None = None


class LimitationItemOut(CardItemOut):
    basis: Literal["acknowledged", "inferred"] = "acknowledged"


class LimitationOut(StageOut):
    items: list[LimitationItemOut] = Field(default_factory=list)


class BlueprintOut(Output):
    tldr: CardItemOut
    hero_figure_id: str | None = Field(default=None, max_length=120)
    problem: StageOut
    method: StageOut
    result: StageOut
    limitation: LimitationOut


class ComparisonOut(Output):
    role: Literal["ours", "baseline", "ablation"]
    label: Annotated[str, Field(min_length=1, max_length=300)]
    evidence: EvidenceOut


class MetricOut(Output):
    name: Annotated[str, Field(min_length=1, max_length=200)]
    higher_is_better: bool | None = None


class ClaimOut(Output):
    id: str | None = Field(default=None, max_length=120)
    claim: CardItemOut
    metric: MetricOut | None = None
    comparisons: list[ComparisonOut] = Field(default_factory=list, max_length=12)


class ClaimsOut(Output):
    claims: list[ClaimOut] = Field(min_length=3, max_length=6)


class HotspotModuleOut(Output):
    id: str | None = Field(default=None, max_length=120)
    title: Annotated[str, Field(min_length=1, max_length=200)]
    label_block_ids: list[str] = Field(default_factory=list, max_length=64)
    summary: CardItemOut
    inputs: str | None = Field(default=None, max_length=2000)
    outputs: str | None = Field(default=None, max_length=2000)
    equation_ids: list[str] = Field(default_factory=list, max_length=32)
    module_node_id: str | None = Field(default=None, max_length=120)


class HotspotsOut(Output):
    # Over-long lists are truncated by validation, not rejected (api-v02 §4.5).
    modules: list[HotspotModuleOut] = Field(min_length=2)


class ModuleNodeOut(Output):
    id: Annotated[str, Field(min_length=1, max_length=120)]
    title: Annotated[str, Field(min_length=1, max_length=200)]
    title_en: str | None = Field(default=None, max_length=200)
    inputs: str | None = Field(default=None, max_length=2000)
    outputs: str | None = Field(default=None, max_length=2000)
    mechanism: CardItemOut
    equation_ids: list[str] = Field(default_factory=list, max_length=32)
    repeat: str | None = Field(default=None, max_length=60)


class ModuleEdgeOut(Output):
    from_: Annotated[str, Field(min_length=1, max_length=120, alias="from")]
    to: Annotated[str, Field(min_length=1, max_length=120)]
    label: str | None = Field(default=None, max_length=200)

    model_config = ConfigDict(extra="ignore", populate_by_name=True)


class ModulesOut(Output):
    nodes: list[ModuleNodeOut] = Field(min_length=2)
    edges: list[ModuleEdgeOut] = Field(default_factory=list, max_length=32)


class SymbolOut(Output):
    id: str | None = Field(default=None, max_length=120)
    latex: Annotated[str, Field(min_length=1, max_length=200)]
    name: Annotated[str, Field(min_length=1, max_length=200)]
    meaning: CardItemOut
    shape: str | None = Field(default=None, max_length=200)
    defined_in: Annotated[str, Field(min_length=1, max_length=120)]


class SymbolsOut(Output):
    symbols: list[SymbolOut] = Field(default_factory=list, max_length=80)


class RelevanceUnitOut(Output):
    section_id: Annotated[str, Field(min_length=1, max_length=120)]
    level: Literal["must", "skim", "skip", "unrated"]
    reason: CardItemOut | None = None


class RelevanceOut(Output):
    summary: CardItemOut | None = None
    units: list[RelevanceUnitOut] = Field(default_factory=list, max_length=256)


OUTPUT_SCHEMAS = {
    "blueprint": BlueprintOut,
    "claims": ClaimsOut,
    "hotspots": HotspotsOut,
    "modules": ModulesOut,
    "symbols": SymbolsOut,
    "relevance": RelevanceOut,
}


def output_schema(card_key: str):
    base, _ = split_card_key(card_key)
    return OUTPUT_SCHEMAS[base]
