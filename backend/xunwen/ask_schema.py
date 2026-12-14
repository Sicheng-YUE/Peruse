import math
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .schema import ApiError

Lang = Literal["zh", "en"]
AskAction = Literal["explain", "translate", "followup", "my_direction", "explain_zh", "explain_en"]
SelectionSource = Literal["pdf", "text"]
MAX_BLOCK_IDS = 8
MAX_SELECTION_CHARS = 4000
MAX_QUESTION_CHARS = 2000
MAX_RECTS = 64


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class AskSelection(Strict):
    """Selection from the original PDF (page + rects) or from the typeset text (block_ids)."""

    source: SelectionSource = "pdf"
    page: Annotated[int, Field(ge=1, le=100000)] | None = None
    text: Annotated[str, Field(min_length=1, max_length=MAX_SELECTION_CHARS)]
    rects: Annotated[list[list[float]], Field(max_length=MAX_RECTS)] = Field(default_factory=list)
    block_ids: Annotated[list[Annotated[str, Field(min_length=1, max_length=128)]],
                         Field(min_length=1, max_length=MAX_BLOCK_IDS)] | None = None

    @model_validator(mode="before")
    @classmethod
    def ignore_text_rects(cls, value):
        if isinstance(value, dict) and value.get("source") == "text":
            return {**value, "rects": []}
        return value

    @field_validator("text")
    @classmethod
    def text_must_have_content(cls, value):
        value = value.strip()
        if not value:
            raise ValueError("Selection text is empty")
        return value

    @field_validator("rects")
    @classmethod
    def rects_must_be_normalized(cls, rects):
        for rect in rects:
            if len(rect) != 4:
                raise ValueError("Selection rectangle needs four coordinates")
            x0, y0, x1, y1 = rect
            if not all(math.isfinite(value) for value in rect):
                raise ValueError("Selection rectangle needs finite coordinates")
            if not (0 <= x0 < x1 <= 1 and 0 <= y0 < y1 <= 1):
                raise ValueError("Selection rectangle is outside the page")
        return rects

    @model_validator(mode="after")
    def source_matches_fields(self):
        if self.source == "pdf":
            if self.page is None:
                raise ValueError("A PDF selection requires a page")
            if self.block_ids is not None:
                raise ValueError("block_ids belong to a text selection")
        else:
            if self.block_ids is None:
                raise ValueError("A text selection requires block_ids")
            if len(set(self.block_ids)) != len(self.block_ids):
                raise ValueError("block_ids must not repeat")
            self.rects = []  # typeset-text selections carry no page geometry
        return self


class AskRequest(Strict):
    action: AskAction
    selection: AskSelection
    question: Annotated[str, Field(max_length=MAX_QUESTION_CHARS)] | None = None
    lang: Lang | None = None
    thread_id: Annotated[str, Field(min_length=1, max_length=64)] | None = None

    @model_validator(mode="after")
    def question_matches_action(self):
        question = self.question.strip() if self.question is not None else ""
        self.question = question or None
        if self.action == "followup" and self.question is None:
            raise ValueError("A followup requires a question")
        if self.action != "followup" and self.question is not None:
            raise ValueError("Only a followup accepts a question")
        return self


class AskAccepted(BaseModel):
    paper_id: str
    task_id: str
    thread_id: str
    user_message_id: str
    assistant_message_id: str


class StoredSelection(BaseModel):
    source: SelectionSource = "pdf"
    page: int | None
    block_ids: list[str] | None = Field(default=None, exclude_if=lambda value: value is None)
    text: str
    rects: list[list[float]]
    mapped_block_ids: list[str]
    mapping: Literal["blocks", "text"]


class AskMessage(BaseModel):
    id: str
    thread_id: str
    role: Literal["user", "assistant"]
    status: Literal["complete", "pending", "running", "succeeded", "failed"]
    action: AskAction
    lang: Lang
    question: str | None
    selection: StoredSelection | None
    content: str | None
    anchors: list[str]
    cell_anchors: list[str] = Field(default_factory=list)
    discarded_anchor_count: int
    error: ApiError | None
    task_id: str | None
    created_at: str
    updated_at: str


class AskThread(BaseModel):
    id: str
    paper_id: str
    title: str
    created_at: str
    updated_at: str
    messages: list[AskMessage]


class AskThreadList(BaseModel):
    paper_id: str
    items: list[AskThread]


class AskAnswer(Strict):
    """Streamed upstream answer. Anchors are validated by the service."""

    answer: Annotated[str, Field(min_length=1, max_length=16000)]
    anchors: list[object] = Field(default_factory=list)
