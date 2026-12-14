import unicodedata
from typing import Annotated, Literal, get_args

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator
from pydantic.json_schema import SkipJsonSchema

ProfileSource = Literal["manual", "cv", "own_paper", "paperlibrary"]
ProfileField = Literal[
    "persona_level", "primary_domains", "interest_topics", "current_project_brief",
    "familiar_background", "reference_anchors", "focus_dimensions",
]
Channel = Literal["text", "document", "paperlibrary"]
PROFILE_FIELDS = get_args(ProfileField)
SINGLE_FIELDS = {"persona_level", "current_project_brief"}
MAX_LIST_ITEMS = 100
MAX_CANDIDATES = 100

ShortText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]
LongText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
Identifier = Annotated[str, StringConstraints(min_length=1, max_length=100)]
Revision = Annotated[int, Field(ge=1)]


def text_key(value: str) -> str:
    normalized = unicodedata.normalize("NFKC", value).casefold()
    return " ".join(normalized.split())


class ProfileModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class EditableItem(ProfileModel):
    id: Identifier | None = None
    value: ShortText
    pinned: bool | None = None
    hidden: bool | None = None

    @field_validator("id", "pinned", "hidden")
    @classmethod
    def supplied_values_are_not_null(cls, value):
        if value is None:
            raise ValueError("Field may be omitted but cannot be null")
        return value


class EditableBrief(EditableItem):
    value: LongText


EditableList = Annotated[list[EditableItem], Field(max_length=MAX_LIST_ITEMS)]


class EditableFields(ProfileModel):
    persona_level: EditableItem | None = None
    primary_domains: EditableList = Field(default_factory=list)
    interest_topics: EditableList = Field(default_factory=list)
    current_project_brief: EditableBrief | None = None
    familiar_background: EditableList = Field(default_factory=list)
    reference_anchors: EditableList = Field(default_factory=list)
    focus_dimensions: EditableList = Field(default_factory=list)


class CreateProfile(EditableFields):
    name: Name


class UpdateProfile(EditableFields):
    revision: Revision
    name: Name | None = None
    hidden_sources: Annotated[list[ProfileSource], Field(max_length=4)] = Field(default_factory=list)

    @field_validator("name")
    @classmethod
    def supplied_name_is_not_null(cls, value):
        if value is None:
            raise ValueError("name cannot be null")
        return value


class ProfileItem(ProfileModel):
    id: str
    value: str
    source: ProfileSource
    pinned: bool
    hidden: bool


class ResearchProfile(ProfileModel):
    id: str
    name: Name
    persona_level: ProfileItem | None
    primary_domains: list[ProfileItem]
    interest_topics: list[ProfileItem]
    current_project_brief: ProfileItem | None
    familiar_background: list[ProfileItem]
    reference_anchors: list[ProfileItem]
    focus_dimensions: list[ProfileItem]
    hidden_sources: list[ProfileSource]
    revision: Revision
    created_at: str
    updated_at: str


class ProfileList(ProfileModel):
    items: list[ResearchProfile]
    active_profile_id: str | None


class SetActive(ProfileModel):
    profile_id: Identifier


class ActiveProfile(ProfileModel):
    active_profile_id: str


class TextImport(ProfileModel):
    text: Annotated[str, StringConstraints(strip_whitespace=True, min_length=50, max_length=300)]


class LibraryImport(ProfileModel):
    deep: bool = False


class EvidenceSource(ProfileModel):
    kind: Literal["paper", "tag"]
    label: ShortText


class Evidence(ProfileModel):
    label: Name
    page: Annotated[int, Field(ge=1)] | None
    count: Annotated[int, Field(ge=1)] | SkipJsonSchema[None] = Field(
        default=None, exclude_if=lambda value: value is None,
    )
    sources: Annotated[list[EvidenceSource], Field(max_length=10)] | SkipJsonSchema[None] = Field(
        default=None, exclude_if=lambda value: value is None,
    )


class Candidate(ProfileModel):
    id: str
    field: ProfileField
    value: str
    source: ProfileSource
    action: Literal["add", "replace", "skip"]
    existing_item_id: str | None
    reason: Literal["duplicate", "protected"] | None
    evidence: Evidence | None


class CandidateBatch(ProfileModel):
    id: str
    profile_id: str
    profile_revision: Revision
    channel: Channel
    created_at: str
    expires_at: str
    candidates: list[Candidate]
    notice: str | None = None


class MergeRequest(ProfileModel):
    batch_id: Identifier
    revision: Revision
    candidate_ids: Annotated[list[Identifier], Field(min_length=1, max_length=MAX_CANDIDATES)]
