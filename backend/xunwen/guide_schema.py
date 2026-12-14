from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, PrivateAttr, SecretStr, field_validator, model_validator

Lang = Literal["zh", "en"]
Template = Literal["cs_ai", "empirical_med_bio", "theory"]
Pass = Literal[1, 2, 3]
Perspective = Literal["profile", "generic"]
ProviderID = Literal["deepseek", "qwen", "kimi", "custom", "ollama"]


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Selection(Strict):
    provider: ProviderID | None = None
    variant: str | None = None
    model: str | None = None
    thinking: bool | None = None


class TestRequest(Strict):
    variant: str | None = None
    model: str | None = None
    thinking: bool | None = None


class SecretRequest(Strict):
    secret: SecretStr = Field(min_length=1, max_length=4096)
    variant: str | None = None


class ModelChoice(Strict):
    provider: ProviderID
    variant: str
    model: str


class ModelsByUse(Strict):
    cards: ModelChoice | None = None
    relevance: ModelChoice | None = None
    selection_qa: ModelChoice | None = None
    profile_extract: ModelChoice | None = None

    @model_validator(mode="before")
    @classmethod
    def accept_legacy_passes(cls, value):
        """pass1|pass2|pass3 are compatibility input mapped to cards (pass1 wins)."""
        if isinstance(value, dict) and "cards" not in value:
            value = dict(value)
            if "pass1" in value:
                value["cards"] = value["pass1"]
            for legacy in ("pass1", "pass2", "pass3"):
                value.pop(legacy, None)
        return value


class EgressAck(Strict):
    acknowledged_at: str
    scopes: list[Literal["paper", "profile"]]


class GuideSettings(Strict):
    provider: ProviderID = "deepseek"
    variant: str = "default"
    model: str
    thinking: bool | None = None
    lang: Lang = "zh"
    bilingual: Literal["on_demand", "pre_generate"] = "on_demand"
    collapse_math: bool = True
    models_by_use: ModelsByUse = Field(default_factory=ModelsByUse)
    auto_generate: bool = True
    thinking_budget: Annotated[int, Field(ge=256, le=100000)] | None = None
    egress_ack: dict[str, EgressAck] = Field(default_factory=dict)
    _thinking_defaults: dict[str, bool] = PrivateAttr(default_factory=dict)


class SettingsPatch(Strict):
    provider: ProviderID | None = None
    variant: str | None = None
    model: str | None = None
    thinking: bool | None = None
    lang: Lang | None = None
    # Deprecated v0.1 field: accepted as input but ignored, never stored.
    generate_mode: Literal["first", "all"] | None = None
    bilingual: Literal["on_demand", "pre_generate"] | None = None
    collapse_math: bool | None = None
    models_by_use: ModelsByUse | None = None
    auto_generate: bool | None = None
    thinking_budget: Annotated[int, Field(ge=256, le=100000)] | None = None


class TemplateRequest(Strict):
    template: Template | None


class Classification(Strict):
    template: Template
    confidence: Annotated[float, Field(ge=0, le=1, allow_inf_nan=False)]


class RegenerateSection(Strict):
    section: str


class GuideRequest(Selection):
    perspective: Perspective = "generic"
    lang: Lang | None = None
    pass_number: Pass | Literal["all"] | None = Field(default=None, alias="pass")
    regenerate: Literal[True] | RegenerateSection | None = None

    @field_validator("pass_number", "regenerate", mode="before")
    @classmethod
    def reject_literal_coercion(cls, value, info):
        if info.field_name == "pass_number" and isinstance(value, bool):
            raise ValueError("Expected a pass number")
        if info.field_name == "regenerate" and isinstance(value, int) and value is not True:
            raise ValueError("Expected true or a section")
        return value


class SourceItem(Strict):
    id: Annotated[str, Field(min_length=1, max_length=120)]
    text: Annotated[str, Field(min_length=1, max_length=16000)]
    track: Literal["source"]
    anchors: list[str]


class FiveCs(Strict):
    category: SourceItem
    context: SourceItem
    contributions: SourceItem
    correctness: SourceItem
    clarity: SourceItem


class Personal1(Strict):
    relevance: None
    route: list[None] = Field(max_length=0)


class Pass1(Strict):
    tldr: SourceItem
    five_cs: FiveCs
    problem_framing: SourceItem
    hero_figures: list[SourceItem]
    personal: Personal1
    stop_gate: SourceItem


class CsAi(Strict):
    dataflow: list[SourceItem]
    math_derivations: list[SourceItem]
    figures: list[SourceItem]
    ablations: list[SourceItem]


class Qalmri(Strict):
    question: SourceItem
    alternatives: SourceItem
    logic: SourceItem
    method: SourceItem
    results: SourceItem
    inferences: SourceItem


class CitationTriage(Strict):
    prereq: list[SourceItem]
    baselines: list[SourceItem]
    followups: list[SourceItem]


class Personal2(Strict):
    adaptive_explanations: list[None] = Field(max_length=0)


class Pass2(Strict):
    cs_ai: CsAi | None
    qalmri: Qalmri | None
    claim_evidence: list[SourceItem]
    citation_triage: CitationTriage
    personal: Personal2


class Assumptions(Strict):
    explicit: list[SourceItem]
    implicit: list[SourceItem]


class Critique(Strict):
    acknowledged: list[SourceItem]
    hidden: list[SourceItem]
    abstract_vs_evidence: list[SourceItem]


class Personal3(Strict):
    transfer: list[None] = Field(max_length=0)


class Pass3(Strict):
    assumptions: Assumptions
    counterfactuals: list[SourceItem]
    critique: Critique
    personal: Personal3
    blind_spot: SourceItem
    discussion_questions: list[SourceItem] = Field(min_length=3, max_length=5)


PASS_SCHEMAS = {1: Pass1, 2: Pass2, 3: Pass3}


class PersonalItem(Strict):
    id: Annotated[str, Field(min_length=1, max_length=120)]
    text: Annotated[str, Field(min_length=1, max_length=16000)]
    track: Literal["personal"]
    anchors: list[str]


class RouteItem(PersonalItem):
    section: Annotated[str, Field(min_length=1, max_length=500)]
    action: Literal["deep", "skim", "skip"]


class ProfilePersonal1(Strict):
    relevance: PersonalItem | None
    route: list[RouteItem]
    similar_papers: list[PersonalItem]


class ProfilePersonal2(Strict):
    adaptive_explanations: list[PersonalItem]


class ProfilePersonal3(Strict):
    transfer: list[PersonalItem]


PERSONAL_SCHEMAS = {1: ProfilePersonal1, 2: ProfilePersonal2, 3: ProfilePersonal3}
