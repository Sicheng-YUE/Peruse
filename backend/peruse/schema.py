from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_serializer
from pydantic.json_schema import SkipJsonSchema

Source = Literal["pdf", "docx", "arxiv"]
Status = Literal["queued", "running", "succeeded", "failed"]
Phase = Literal["queued", "fetch_metadata", "download_pdf", "convert_preview", "publish_viewer", "parse", "formula_enrichment", "save"]
BlockType = Literal["heading", "paragraph", "equation", "table", "figure", "caption"]


class ApiError(BaseModel):
    code: str
    message: str
    retryable: bool = False


class Problem(Exception):
    def __init__(self, status: int, code: str, message: str, retryable: bool = False):
        super().__init__(code)
        self.status = status
        self.error = ApiError(code=code, message=message, retryable=retryable)


class ImportAccepted(BaseModel):
    paper_id: str
    task_id: str


class ArxivRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    identifier: str


class Metadata(BaseModel):
    title: str
    authors: list[str] = []
    year: int | None = None
    abstract: str | None = None
    original_filename: str | None = None
    source_url: str | None = None
    arxiv_id: str | None = None
    page_count: int | None = None


class PaperMetadataPatch(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    title: str | None = Field(default=None, min_length=1, max_length=500)
    authors: list[str] | None = None
    year: int | None = Field(default=None, ge=1800, le=2200)


class Paper(BaseModel):
    id: str
    source_type: Source
    metadata: Metadata
    status: Status
    task_id: str
    created_at: str
    updated_at: str
    viewer_ready: bool = False
    shelf: dict = Field(default_factory=dict)


class PaperList(BaseModel):
    items: list[Paper]


class ViewerAsset(BaseModel):
    url: str
    media_type: Literal["application/pdf"] = "application/pdf"


class PaperBlock(BaseModel):
    block_id: str
    type: BlockType
    section_path: list[str]
    heading_level: int | None
    markdown_latex: str
    page: int | None = None
    bbox: tuple[float, float, float, float] | None = None
    role: Literal["body", "figure_label", "page_furniture"] | None = Field(default=None, exclude_if=lambda value: value is None)
    figure_id: str | None = Field(default=None, exclude_if=lambda value: value is None)
    table_id: str | None = Field(default=None, exclude_if=lambda value: value is None)
    table_data: dict | None = Field(default=None, exclude_if=lambda value: value is None)
    page_end: int | SkipJsonSchema[None] = Field(default=None, exclude_if=lambda value: value is None)


class NormalizedPaperDoc(BaseModel):
    schema_version: Literal[1, 2] = 1
    paper_id: str
    source_type: Source
    metadata: Metadata
    viewer_asset: ViewerAsset
    blocks: list[PaperBlock]

    @model_serializer(mode="wrap")
    def serialize_v2(self, handler):
        value = handler(self)
        if self.schema_version == 2:
            for block in value['blocks']:
                block.setdefault('role', 'body')
                block.setdefault('figure_id', None)
                block.setdefault('table_id', None)
        return value


class Progress(BaseModel):
    phase: Phase
    message: str


class Task(BaseModel):
    id: str
    paper_id: str
    status: Status
    progress: Progress
    error: ApiError | None
    last_event_id: int
    created_at: str
    updated_at: str


class GuideProgress(Progress):
    phase: Literal["queued", "classify", "generate", "translate", "validate", "save"]


class GuideTask(Task):
    kind: Literal["guide"] = "guide"
    progress: GuideProgress


class AskProgress(Progress):
    phase: Literal["queued", "map", "generate", "save"]


class AskTask(Task):
    kind: Literal["ask"] = "ask"
    progress: AskProgress


class CardsProgress(Progress):
    phase: Literal["queued", "prefix", "generate", "validate", "save"]


class CardsTask(Task):
    kind: Literal["cards"] = "cards"
    progress: CardsProgress
