import logging
import hashlib
import os
import re
import subprocess
import tempfile
import unicodedata
from collections import Counter
from contextlib import closing
from pathlib import Path
from typing import Protocol

import pypdfium2 as pdfium
from pypdf import PdfReader
from pypdf.errors import PyPdfError

from .db import publish
from .outline import NUMBERED, Outline, artwork_headings, infer_pdf_title, is_usable_pdf_title, title_key
from .schema import NormalizedPaperDoc, PaperBlock, Problem, ViewerAsset

LOGGER = logging.getLogger(__name__)
LABELS = {
    "title": "heading", "section_header": "heading", "text": "paragraph",
    "paragraph": "paragraph", "list_item": "paragraph", "code": "paragraph",
    "footnote": "paragraph", "reference": "paragraph", "formula": "equation",
    "table": "table", "picture": "figure", "chart": "figure", "caption": "caption",
}


FORMULA_REPOSITORY = "docling-project/CodeFormulaV2"
FORMULA_REVISION = "ecedbe111d15c2dc60bfd4a823cbe80127b58af4"
FORMULA_SHA256 = "4b04e77af34c4e682a7ab1617628340d658f3c3dcd12456dd2a7fff805cf79d2"


class FormulaModelUnavailable(Exception):
    pass


def pinned_formula_snapshot(*_args, **_kwargs):
    from huggingface_hub import snapshot_download
    from huggingface_hub.errors import LocalEntryNotFoundError
    try:
        directory = Path(snapshot_download(FORMULA_REPOSITORY, revision=FORMULA_REVISION, local_files_only=True))
        checksum = hashlib.sha256()
        with (directory / "model.safetensors").open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                checksum.update(chunk)
        if checksum.hexdigest() != FORMULA_SHA256:
            raise FormulaModelUnavailable("Pinned formula model checksum mismatch")
        return directory
    except (LocalEntryNotFoundError, OSError) as exc:
        raise FormulaModelUnavailable("Pinned formula model is unavailable locally") from exc


def install_formula_pin():
    from docling.models.inference_engines.vlm.transformers_engine import TransformersVlmEngine
    if hasattr(TransformersVlmEngine, "_peruse_original_download_models"):
        return
    original = TransformersVlmEngine.download_models
    def download(repo_id, *args, **kwargs):
        if repo_id == FORMULA_REPOSITORY:
            if kwargs.get("revision") != FORMULA_REVISION:
                raise FormulaModelUnavailable("Unexpected formula model revision")
            return pinned_formula_snapshot()
        return original(repo_id, *args, **kwargs)
    TransformersVlmEngine._peruse_original_download_models = original
    TransformersVlmEngine.download_models = staticmethod(download)
    # Only the Transformers download path above verifies the pinned weights, so
    # the formula model must never be routed to MLX or vLLM by auto-selection.
    from docling.datamodel.vlm_engine_options import VlmEngineType
    from docling.models.inference_engines.vlm.auto_inline_engine import AutoInlineVlmEngine
    AutoInlineVlmEngine._peruse_original_select_engine = AutoInlineVlmEngine._select_engine
    def select_engine(self):
        engine = type(self)._peruse_original_select_engine(self)
        spec = self.model_spec
        if spec is not None and spec.default_repo_id == FORMULA_REPOSITORY and engine != VlmEngineType.TRANSFORMERS:
            raise FormulaModelUnavailable("Formula model must use the verified Transformers engine")
        return engine
    AutoInlineVlmEngine._select_engine = select_engine


class Parser(Protocol):
    def parse(self, paper_id, source, original, viewer, metadata) -> NormalizedPaperDoc: ...


def inspect_pdf(path: Path, *, read_metadata=False):
    try:
        with path.open("rb") as stream:
            pdf = PdfReader(stream)
            if pdf.is_encrypted:
                raise Problem(422, "PDF_ENCRYPTED", "PDF 已加密，请上传解密后的文件")
            count = len(pdf.pages)
            if count:
                info = pdf.metadata if read_metadata else None
                return count, (info.title, info.author) if info is not None else (None, None)
    except (PyPdfError, ValueError, RecursionError) as exc:
        raise Problem(422, "PARSE_FAILED", "无法读取 PDF") from exc
    raise Problem(422, "PARSE_FAILED", "PDF 没有可读取的页面")


def check_pdf(path: Path) -> None:
    inspect_pdf(path)


def convert_word(soffice: Path, original: Path, target: Path):
    if target.is_file():
        return
    try:
        with tempfile.TemporaryDirectory(dir=target.parent) as work:
            scratch = Path(work)
            subprocess.run(
                [str(soffice), f"-env:UserInstallation={(scratch / 'profile').as_uri()}",
                 "--headless", "--convert-to", "pdf:writer_pdf_Export", "--outdir", str(scratch),
                 str(original)],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                check=False, timeout=120,
            )
            result = scratch / f"{original.stem}.pdf"
            if not result.is_file():
                raise Problem(422, "WORD_CONVERSION_FAILED", "LibreOffice 未生成预览 PDF", True)
            try:
                check_pdf(result)
            except Problem as exc:
                raise Problem(422, "WORD_CONVERSION_FAILED", "LibreOffice 生成的 PDF 无法读取", True) from exc
            publish(result, target)
    except subprocess.TimeoutExpired as exc:
        LOGGER.warning("LibreOffice timed out after 120 seconds")
        raise Problem(422, "WORD_CONVERSION_FAILED", "LibreOffice Word 转换超时，请重试", True) from exc
    except OSError as exc:
        LOGGER.warning("LibreOffice failed (%s)", type(exc).__name__)
        raise Problem(422, "WORD_CONVERSION_FAILED", "LibreOffice 无法完成 Word 预览转换", True) from exc


def _pdf_has_text_layer(path: Path) -> bool:
    """Return True when the PDF already contains embedded digital text on sampled pages."""
    try:
        with path.open("rb") as stream:
            pdf = PdfReader(stream)
            total = len(pdf.pages)
            if total == 0:
                return False
            sample_indices = sorted({0, min(1, total - 1), total // 2, total - 1})
            chars = 0
            for idx in sample_indices:
                chars += len((pdf.pages[idx].extract_text() or "").strip())
            return chars >= 120
    except Exception:
        return False


class DoclingParser:
    def __init__(self, *, formula_enrichment=None):
        self.converter = None
        self._use_ocr = True
        self._converter_ocr = None
        self.formula_enrichment = (os.environ.get("PERUSE_FORMULA_ENRICHMENT", "true").lower() == "true"
                                   if formula_enrichment is None else formula_enrichment)

    def parse(self, paper_id, source, original, viewer, metadata):
        from docling.datamodel.base_models import ConversionStatus
        from docling_core.transforms.serializer.markdown import MarkdownDocSerializer

        page_count, (pdf_title, pdf_author) = inspect_pdf(viewer, read_metadata=(source == "pdf"))
        force_ocr = os.environ.get("PERUSE_FORCE_OCR", "").strip().lower() == "true"
        self._use_ocr = True if (force_ocr or source == "docx") else not _pdf_has_text_layer(viewer)
        try:
            result = self._converter().convert(original, raises_on_error=False)
        except Exception as exc:
            from huggingface_hub.errors import LocalEntryNotFoundError, HfHubHTTPError
            from requests.exceptions import ConnectionError as RequestsConnectionError
            if not self.formula_enrichment or not isinstance(exc, (FormulaModelUnavailable, LocalEntryNotFoundError, HfHubHTTPError, RequestsConnectionError)):
                raise
            LOGGER.warning("Formula model unavailable; falling back to PDF text (%s)", type(exc).__name__)
            self.formula_enrichment = False
            self.converter = None
            result = self._converter().convert(original, raises_on_error=False)
        if result.status != ConversionStatus.SUCCESS:
            LOGGER.warning("Docling conversion returned %s (%s)", result.status,
                           ", ".join(str(error.component_type) for error in result.errors))
            raise Problem(422, "PARSE_FAILED", "Docling 未能完成文档解析", True)

        document = result.document
        serializer = MarkdownDocSerializer(doc=document)
        outline = Outline()
        blocks = []
        title = None
        items = [item for item, _ in document.iterate_items(traverse_pictures=True)]
        excluded, trimmed = artwork_headings(document, items)
        usable_pdf_title = pdf_title.strip() if is_usable_pdf_title(pdf_title) else None
        known_title = title_key(usable_pdf_title or (metadata.title if source == "arxiv" else ""))
        inferred_title = (
            infer_pdf_title(document, items, excluded) if source == "pdf" and not known_title else None
        )
        with pdfium.PdfDocument(viewer) as pdf:
            word_index = WordAnchors(pdf, items) if source == "docx" else None
            geometry = {} if word_index else pdf_geometry(pdf)
            for item in items:
                label = str(getattr(item, "label", ""))
                kind = LABELS.get(label)
                if kind is None:
                    continue

                trimmed_text = trimmed.get(item.self_ref)
                plain_text = trimmed_text or getattr(item, "text", "").strip()
                is_title = kind == "heading" and item.self_ref not in excluded and (
                    label == "title" or item.self_ref == inferred_title
                    or (not title and known_title and title_key(plain_text) == known_title
                                         and any(prov.page_no == 1 for prov in item.prov))
                )
                if is_title:
                    title = title or plain_text
                demoted = kind == "heading" and (is_title or item.self_ref in excluded)
                if demoted:
                    kind = "paragraph"
                    markdown = serializer.serialize(item=item).text.strip().lstrip("#").lstrip()
                elif trimmed_text:
                    markdown = serializer.serialize(item=item.model_copy(update={"text": trimmed_text})).text.strip()
                else:
                    markdown = (f"$$\n{plain_text}\n$$" if kind == "equation" and plain_text
                                else serializer.serialize(item=item).text.strip())
                if kind == "equation" and (not self.formula_enrichment or "formula-not-decoded" in markdown):
                    markdown = "<!-- formula-not-decoded -->"

                if not markdown and kind not in {"figure", "table"}:
                    continue

                block_id = f"b{len(blocks) + 1}"
                level = None
                if kind == "heading":
                    number = NUMBERED.match(plain_text) if source != "docx" else None
                    level = outline.add(block_id, max(1, getattr(item, "level", 1)),
                                        number[1] if number else None)

                page_end = None
                if word_index is None:
                    page, box, page_end = pdf_anchor(geometry, document, item)
                    if trimmed_text and box:
                        try:
                            box = pdf_heading_box(pdf, page, box, trimmed_text)
                        except pdfium.PdfiumError:
                            box = None
                else:
                    page, box = word_index.locate(plain_text, kind)
                if kind == "equation" and markdown == "<!-- formula-not-decoded -->" and page and box:
                    with closing(pdf[page - 1]) as pdf_page:
                        width, height = pdf_page.get_size()
                        with closing(pdf_page.get_textpage()) as text_page:
                            fallback = text_page.get_text_bounded(box[0] * width, (1 - box[3]) * height,
                                                                  box[2] * width, (1 - box[1]) * height).strip()
                        if fallback:
                            markdown += "\n\n" + fallback
                table_data = None
                if kind == "table" and getattr(item, "data", None) and page and source != "docx":
                    dimensions = geometry.get(page)
                    if dimensions:
                        width, height, rotation = dimensions
                        parsed_page = document.pages.get(page)
                        geometry_matches = bool(parsed_page and not rotation and abs(width - parsed_page.size.width) <= 1 and abs(height - parsed_page.size.height) <= 1)
                        cells = []
                        for cell in item.data.table_cells:
                            cbox = cell.bbox.to_top_left_origin(height) if cell.bbox and geometry_matches else None
                            cb = normalized_box((cbox.l, cbox.t, cbox.r, cbox.b), width, height) if cbox else None
                            cells.append(dict(row=cell.start_row_offset_idx, col=cell.start_col_offset_idx,
                                row_span=cell.row_span, col_span=cell.col_span, text=cell.text,
                                column_header=cell.column_header, row_header=cell.row_header, bbox=cb))
                        table_data = dict(n_rows=item.data.num_rows, n_cols=item.data.num_cols, cells=cells)
                blocks.append(PaperBlock(
                    block_id=block_id, type=kind, section_path=outline.path(),
                    heading_level=level, markdown_latex=markdown, page=page, bbox=box, page_end=page_end, table_data=table_data,
                ))

        if not blocks:
            raise Problem(422, "PARSE_FAILED", "未提取到可读的文档结构")
        details = metadata.model_copy(update={"page_count": page_count})
        if source != "arxiv" and title:
            details.title = title
        elif usable_pdf_title:
            details.title = usable_pdf_title
        elif pdf_title and pdf_title.strip() and not title:
            details.title = pdf_title.strip()
        if pdf_author:
            details.authors = [name.strip() for name in pdf_author.split(";") if name.strip()]
        from .structure import annotate_blocks
        annotate_blocks(blocks)
        return NormalizedPaperDoc(
            schema_version=2, paper_id=paper_id, source_type=source, metadata=details, blocks=blocks,
            viewer_asset=ViewerAsset(url=f"/api/papers/{paper_id}/viewer.pdf"),
        )

    def _converter(self):
        from docling.datamodel.accelerator_options import AcceleratorDevice, AcceleratorOptions
        from docling.datamodel.base_models import InputFormat
        from docling.datamodel.pipeline_options import PdfPipelineOptions
        from docling.document_converter import DocumentConverter, PdfFormatOption

        if self.converter is None or self._converter_ocr != self._use_ocr:
            if self.formula_enrichment:
                install_formula_pin()
            options = PdfPipelineOptions(
                accelerator_options=AcceleratorOptions(device=AcceleratorDevice.CPU),
                enable_remote_services=False,
                do_ocr=self._use_ocr,
                do_formula_enrichment=self.formula_enrichment,
            )
            if os.environ.get("PERUSE_MODEL_DIR"):
                from docling.datamodel.pipeline_options import RapidOcrOptions
                import rapidocr
                options.artifacts_path = Path(os.environ["PERUSE_MODEL_DIR"])
                if self._use_ocr:
                    models = Path(rapidocr.__file__).parent / "models"
                    options.ocr_options = RapidOcrOptions(
                        det_model_path=str(models / "PP-OCRv6_det_small.onnx"),
                        rec_model_path=str(models / "PP-OCRv6_rec_small.onnx"),
                        cls_model_path=str(models / "ch_ppocr_mobile_v2.0_cls_mobile.onnx"),
                    )
            if self.formula_enrichment:
                spec = options.code_formula_options.model_spec
                options.code_formula_options.model_spec = spec.model_copy(update={"revision": FORMULA_REVISION}, deep=True)
            self.converter = DocumentConverter(
                allowed_formats=[InputFormat.PDF, InputFormat.DOCX],
                format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=options)},
            )
            self._converter_ocr = self._use_ocr
        return self.converter


def normalized_box(coords, width, height):
    if width <= 0 or height <= 0:
        return None
    left, top, right, bottom = coords
    if not (0 <= left < right <= width and 0 <= top < bottom <= height):
        return None
    return left / width, top / height, right / width, bottom / height


def pdf_geometry(pdf):
    dimensions = {}
    for number in range(len(pdf)):
        with closing(pdf[number]) as page:
            dimensions[number + 1] = (*page.get_size(), page.get_rotation())
    return dimensions


def pdf_anchor(geometry, document, item):
    anchors = [region for region in item.prov if region.page_no in geometry]
    if not anchors:
        return None, None, None
    first = min(region.page_no for region in anchors)
    last = max(region.page_no for region in anchors)
    if first != last:
        return first, None, last
    parsed = document.pages.get(first)
    if parsed is None:
        return first, None, None
    width, height, rotation = geometry[first]
    if rotation or abs(width - parsed.size.width) > 1 or abs(height - parsed.size.height) > 1:
        return first, None, None
    width, height = parsed.size.width, parsed.size.height
    regions = [region.bbox.to_top_left_origin(height) for region in anchors]
    box = normalized_box(
        (min(box.l for box in regions), min(box.t for box in regions),
         max(box.r for box in regions), max(box.b for box in regions)), width, height,
    )
    return first, box, None


def pdf_heading_box(pdf, number, region, value):
    with closing(pdf[number - 1]) as page:
        left, bottom, right, top = page.get_bbox()
        with closing(page.get_textpage()) as text:
            with closing(text.search(value, match_case=True)) as search:
                while match := search.get_next():
                    start, length = match
                    boxes = [text.get_charbox(index) for index in range(start, start + length)]
                    box = normalized_box(
                        (min(b[0] for b in boxes) - left, top - max(b[3] for b in boxes),
                         max(b[2] for b in boxes) - left, top - min(b[1] for b in boxes)),
                        right - left, top - bottom,
                    )
                    if box and (region[0] <= box[0] < box[2] <= region[2]
                                and region[1] <= box[1] < box[3] <= region[3]):
                        return box
    return None


class WordAnchors:
    """Map unique visible text spans from DOCX blocks to glyphs in the preview."""

    def __init__(self, pdf, items):
        self.pdf = pdf
        self.text_counts = Counter(
            compact_text(enumerate(getattr(item, "text", "").strip()))[0] for item in items
        )
        self.pages = []
        for number in range(len(pdf)):
            with closing(pdf[number]) as page:
                with closing(page.get_textpage()) as text:
                    def characters():
                        for index in range(text.count_chars()):
                            code = pdfium.raw.FPDFText_GetUnicode(text, index)
                            if 0 < code <= 0x10FFFF:
                                yield index, chr(code)

                    self.pages.append(compact_text(characters()))

    def locate(self, text, kind):
        if kind not in {"heading", "paragraph", "caption", "equation"}:
            return None, None
        # Literal equations are searchable. Typeset fractions, powers, and commands
        # need a separate verifier because extraction can reorder their glyphs.
        if kind == "equation" and not re.fullmatch(r"[A-Za-z0-9 +\-=().]+", text):
            return None, None
        needle, _ = compact_text(enumerate(text))
        if len(needle) < 3 or self.text_counts[needle] != 1:
            return None, None
        matches = []
        if kind == "equation":
            core = re.escape(needle).replace(r"\ ", r"\s*")
        else:
            core = re.escape(needle)
        pattern = re.compile(rf"(?<!\w){core}(?!\w)")
        for number, (content, indices) in enumerate(self.pages, start=1):
            for match in pattern.finditer(content):
                matches.append((number, set(indices[match.start():match.end()]) - {-1}))
                if len(matches) > 1:
                    return None, None
        if not matches:
            return None, None

        number, glyphs = matches[0]
        with closing(self.pdf[number - 1]) as page:
            if page.get_rotation():
                return number, None
            left, bottom, right, top = page.get_bbox()
            with closing(page.get_textpage()) as text_page:
                boxes = [text_page.get_charbox(index) for index in glyphs]
        return number, normalized_box(
            (min(box[0] for box in boxes) - left, top - max(box[3] for box in boxes),
             max(box[2] for box in boxes) - left, top - min(box[1] for box in boxes)),
            right - left, top - bottom,
        )


def compact_text(characters):
    output = []
    indices = []
    for index, character in characters:
        for symbol in unicodedata.normalize("NFKC", character):
            if symbol.isspace():
                if output and output[-1] != " ":
                    output.append(" ")
                    indices.append(-1)
            else:
                output.append(symbol)
                indices.append(index)
    return "".join(output).rstrip(), indices
