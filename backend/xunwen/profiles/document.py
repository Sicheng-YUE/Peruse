import codecs
import shutil
import tempfile
import zipfile
from pathlib import Path
from uuid import uuid4

from ..config import Settings, UPLOAD_LIMIT
from ..parse_process import WatchedDoclingParser
from ..parsing import check_pdf, convert_word
from ..schema import Metadata, Problem
from .extract import SourceBlock

MAX_INPUT_CHARACTERS = 24_000
MAX_INPUT_BLOCKS = 120
MAX_BLOCK_CHARACTERS = 2_000
MARKDOWN_READ_BYTES = 8 * 1024


def parse_failed():
    return Problem(422, "PARSE_FAILED", "未提取到可读的文档正文")


def validate_format(original, ext):
    if ext == ".pdf":
        with original.open("rb") as stream:
            valid = b"%PDF-" in stream.read(1024)
    else:
        try:
            with zipfile.ZipFile(original) as archive:
                valid = {"[Content_Types].xml", "word/document.xml"} <= set(archive.namelist())
        except zipfile.BadZipFile:
            valid = False
    if not valid:
        raise Problem(415, "UNSUPPORTED_FORMAT", "文件内容与扩展名不符")


def markdown_blocks(original, max_characters=MAX_INPUT_CHARACTERS):
    # Decode incrementally so the model input budget is applied without
    # decoding (and rejecting) bytes that follow the retained prefix. The first
    # read covers the budget in bytes; multibyte input pulls 8 KiB chunks until
    # the budget is exceeded. surrogateescape marks undecodable bytes inside
    # the prefix as lone surrogates, which are rejected below.
    decoder = codecs.getincrementaldecoder("utf-8-sig")(errors="surrogateescape")
    pieces = []
    length = 0
    with original.open("rb") as stream:
        chunk = stream.read(max_characters + 1)
        while True:
            piece = decoder.decode(chunk, final=not chunk)
            pieces.append(piece)
            length += len(piece)
            if length > max_characters or not chunk:
                break
            chunk = stream.read(MARKDOWN_READ_BYTES)
    text = "".join(pieces)[:max_characters]
    if any(0xDC80 <= ord(character) <= 0xDCFF for character in text):
        raise Problem(415, "UNSUPPORTED_FORMAT", "Markdown 必须使用 UTF-8 编码")
    text = text.strip()
    if not text:
        raise parse_failed()
    return [
        SourceBlock(f"b{number}", text[start:start + MAX_BLOCK_CHARACTERS])
        for number, start in enumerate(range(0, len(text), MAX_BLOCK_CHARACTERS), 1)
    ]


def paper_blocks(document, max_characters=MAX_INPUT_CHARACTERS):
    blocks = []
    remaining = max_characters
    for item in document.blocks:
        if not remaining or len(blocks) >= MAX_INPUT_BLOCKS:
            break
        text = item.markdown_latex.strip()[:min(remaining, MAX_BLOCK_CHARACTERS)]
        if not text:
            continue
        page = item.page if item.page and item.page <= (document.metadata.page_count or 0) else None
        blocks.append(SourceBlock(item.block_id, text, page))
        remaining -= len(text)
    if not blocks:
        raise parse_failed()
    return blocks


def read_upload(settings: Settings, upload, max_characters=MAX_INPUT_CHARACTERS):
    extension = Path(upload.filename or "").suffix.lower()
    if extension not in {".pdf", ".docx", ".md"}:
        raise Problem(415, "UNSUPPORTED_FORMAT", "仅支持 PDF、DOCX 和 Markdown 文件")
    if not upload.size:
        raise Problem(422, "INVALID_REQUEST", "文件为空")
    if upload.size > UPLOAD_LIMIT:
        raise Problem(413, "FILE_TOO_LARGE", "文件超过 100 MiB")

    with tempfile.TemporaryDirectory(prefix="profile-import-", dir=settings.data_dir) as temporary:
        paper_id = uuid4().hex
        workspace = Path(temporary) / "papers" / paper_id
        workspace.mkdir(parents=True)
        original = workspace / f"original{extension}"
        with original.open("wb") as stream:
            shutil.copyfileobj(upload.file, stream, length=1024 * 1024)
        if extension == ".md":
            return markdown_blocks(original, max_characters)

        validate_format(original, extension)
        viewer = original
        if extension == ".docx":
            viewer = workspace / "viewer.pdf"
            # convert_word classifies its own timeout and conversion failures.
            convert_word(settings.soffice, original, viewer)
        else:
            check_pdf(original)
        parser = WatchedDoclingParser(timeout=settings.parse_timeout)
        document = parser.parse(
            paper_id, extension[1:], original, viewer, Metadata(title="画像导入文档"),
        )
        return paper_blocks(document, max_characters)
