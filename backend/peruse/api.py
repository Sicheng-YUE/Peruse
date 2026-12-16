import hashlib
import json
import logging
import tempfile
import zipfile
import os
from uuid import uuid4
from importlib.metadata import version as package_version, PackageNotFoundError
from pydantic import ValidationError
from contextlib import closing

import pypdfium2 as pdfium
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import FastAPI, Request, Response, Query
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import Headers, UploadFile
from starlette.exceptions import HTTPException
from starlette.formparsers import MultiPartException, MultiPartParser

from .adaptive import AdaptiveService
from .arxiv import ARXIV_ID, normalize_identifier
from .ask_api import router_for as ask_router_for
from .ask_service import AskService
from .cards.api import router_for as cards_router_for
from .cards.egress import router_for as egress_router_for
from .cards.service import CardsService
from .config import Settings, UPLOAD_LIMIT
from .db import Store, TERMINAL
from .guide_api import router_for
from .guides import GuideService
from .providers import ProviderAdapter
from .profiles.api import create_router as create_profiles_router
from .profiles.extract import ProfileExtractor, ProviderProfileExtractor
from .streaming import events_response
from .schema import (
    ArxivRequest, AskTask, CardsTask, GuideTask, ImportAccepted, Metadata, NormalizedPaperDoc,
    Paper, PaperList, PaperMetadataPatch, Problem, Task,
)

LOGGER = logging.getLogger(__name__)
UPLOAD_BODY_SCHEMA = {
    "requestBody": {
        "required": True,
        "content": {
            "multipart/form-data": {
                "schema": {
                    "type": "object",
                    "required": ["file"],
                    "properties": {"file": {"type": "string", "format": "binary"}},
                }
            }
        },
    }
}


def error_response(problem):
    return JSONResponse({"error": problem.error.model_dump()}, status_code=problem.status)


class ViewerResponse(FileResponse):
    async def __call__(self, scope, receive, send):
        range_error = False

        async def send_viewer(message):
            nonlocal range_error
            if message["type"] == "http.response.start" and message["status"] == 416:
                range_error = True
                headers = Headers(raw=message["headers"])
                response = error_response(Problem(
                    416, "VIEWER_RANGE_NOT_SATISFIABLE", "无法按指定字节范围读取预览 PDF",
                ))
                response.headers["Accept-Ranges"] = "bytes"
                response.headers["Content-Range"] = headers["content-range"]
                await response(scope, receive, send)
            elif not range_error:
                await send(message)

        await super().__call__(scope, receive, send_viewer)


def accepted(response, result):
    response.headers["Location"] = f"/api/tasks/{result.task_id}"
    return result


class UploadParser(MultiPartParser):
    file_size = 0
    complete = False

    def on_part_begin(self):
        super().on_part_begin()
        self.file_size = 0

    def on_part_data(self, data, start, end):
        # Starlette defers writes until after callbacks, so UploadFile.size
        # does not yet capture bytes delivered in this parser step.
        if self._current_part.file is not None:
            self.file_size += end - start
            if self.file_size > UPLOAD_LIMIT:
                raise Problem(413, "FILE_TOO_LARGE", "文件超过 100 MiB")
        super().on_part_data(data, start, end)

    def on_end(self):
        self.complete = True


async def upload_chunks(request):
    async for chunk in request.stream():
        for offset in range(0, len(chunk), 64 * 1024):
            yield chunk[offset:offset + 64 * 1024]


def import_upload(store, upload):
    filename = (upload.filename or "").replace("\\", "/").rsplit("/", 1)[-1]
    ext = Path(filename).suffix.lower()
    if ext not in {".pdf", ".docx"}:
        raise Problem(415, "UNSUPPORTED_FORMAT", "仅支持 PDF 和 DOCX 文件")
    if not upload.size:
        raise Problem(422, "INVALID_REQUEST", "文件为空")
    if upload.size > UPLOAD_LIMIT:
        raise Problem(413, "FILE_TOO_LARGE", "文件超过 100 MiB")

    with tempfile.TemporaryDirectory(dir=store.root) as work:
        path = Path(work) / "upload"
        digest = hashlib.sha256()
        with path.open("wb") as output:
            while chunk := upload.file.read(1024 * 1024):
                digest.update(chunk)
                output.write(chunk)
        if ext == ".pdf":
            with path.open("rb") as stream:
                valid = b"%PDF-" in stream.read(1024)
        else:
            try:
                with zipfile.ZipFile(path) as archive:
                    valid = {"[Content_Types].xml", "word/document.xml"} <= set(archive.namelist())
            except zipfile.BadZipFile:
                valid = False
        if not valid:
            raise Problem(415, "UNSUPPORTED_FORMAT", "文件内容与扩展名不符")

        source = ext[1:]
        return store.submit(
            source, f"{source}:{digest.hexdigest()}",
            Metadata(title=Path(filename).stem, original_filename=filename), upload=path,
        )


def create_app(settings: Settings, provider_adapter: ProviderAdapter | None = None, *, profile_extractor: ProfileExtractor | None = None):
    store = Store(settings.data_dir)
    adapter = provider_adapter if provider_adapter is not None else ProviderAdapter(data_dir=settings.data_dir)
    guides = GuideService(store, adapter)
    cards = CardsService(store, adapter, guides)
    adaptive = AdaptiveService(store, adapter, guides, cards)
    asks = AskService(store, adapter, guides, cards.planner)
    api_origin = f"http://127.0.0.1:{settings.port}"
    origins = {api_origin, settings.dev_origin}
    hosts = {urlsplit(origin).netloc.lower() for origin in origins}

    @asynccontextmanager
    async def lifespan(_app):
        yield
        store.engine.dispose()

    app = FastAPI(lifespan=lifespan, docs_url="/api/docs", openapi_url="/api/openapi.json",
                  redoc_url=None, swagger_ui_oauth2_redirect_url=None, redirect_slashes=False)
    app.state.provider_adapter = adapter
    instance_id = os.environ.get("PERUSE_INSTANCE_ID", uuid4().hex)
    from .db import now
    started_at = now()
    try:
        app_version = package_version("peruse-backend")
    except PackageNotFoundError:
        app_version = "2.3.1"

    @app.get("/api/egress-log")
    def egress_log(limit: int = Query(default=100, ge=1, le=100)):
        from .egress_log import recent
        return {"items": recent(store, limit)}

    @app.get("/api/health")
    def health():
        return {"app": "peruse", "version": app_version, "instance_id": instance_id, "started_at": started_at}

    @app.get("/api/ready")
    @app.get("/api/runtime/status")
    def readiness():
        worker = getattr(app.state, "worker_status", lambda: "unmanaged")()
        frontend_ok = (settings.frontend / "index.html").is_file()
        ready = worker == "ready" and frontend_ok
        return JSONResponse({**health(), "ready": ready, "worker": worker,
                             "frontend": frontend_ok}, status_code=200 if ready else 503,
                            headers={"Cache-Control": "no-store"})

    from .reading import ReadingStatePatch, get as get_reading, put as put_reading

    @app.get("/api/papers/{paper_id}/reading-state")
    def reading_state(paper_id: str):
        return get_reading(store, paper_id)

    @app.put("/api/papers/{paper_id}/reading-state")
    def update_reading(paper_id: str, patch: ReadingStatePatch):
        return put_reading(store, paper_id, patch)

    @app.post("/api/papers/{paper_id}/reading-state", status_code=204)
    async def beacon_reading(paper_id: str, request: Request):
        try:
            patch = ReadingStatePatch.model_validate_json(await request.body())
        except (ValidationError, ValueError):
            raise Problem(422, "INVALID_REQUEST", "请求字段无效或缺失")
        await run_in_threadpool(put_reading, store, paper_id, patch)
        return Response(status_code=204)

    @app.middleware("http")
    async def restrict_browser_access(request, call_next):
        if request.headers.get("host", "").lower() not in hosts:
            return error_response(Problem(403, "FORBIDDEN_ORIGIN", "仅允许本机访问"))
        origin = request.headers.get("origin")
        if request.method not in {"GET", "HEAD", "OPTIONS"} and origin and origin not in origins:
            return error_response(Problem(403, "FORBIDDEN_ORIGIN", "禁止来自该来源的写请求"))
        return await call_next(request)

    @app.exception_handler(Problem)
    async def handle_problem(_request, exc):
        return error_response(exc)

    @app.exception_handler(RequestValidationError)
    async def handle_validation(_request, _exc):
        return error_response(Problem(422, "INVALID_REQUEST", "请求字段无效或缺失"))

    @app.exception_handler(HTTPException)
    async def handle_http(_request, exc):
        code, message = {
            404: ("NOT_FOUND", "资源不存在"),
            405: ("INVALID_REQUEST", "请求方法不受支持"),
        }.get(exc.status_code, ("INVALID_REQUEST", "请求无效"))
        response = error_response(Problem(exc.status_code, code, message))
        if exc.headers:
            response.headers.update(exc.headers)
        return response

    @app.exception_handler(Exception)
    async def handle_error(_request, exc):
        LOGGER.error("API request failed (%s)", type(exc).__name__)
        return error_response(Problem(500, "INTERNAL_ERROR", "服务内部错误", True))

    @app.post("/api/papers", status_code=202, response_model=ImportAccepted,
              openapi_extra=UPLOAD_BODY_SCHEMA)
    async def submit_upload(request: Request, response: Response):
        if request.headers.get("content-type", "").split(";")[0].strip().lower() != "multipart/form-data":
            raise Problem(415, "UNSUPPORTED_FORMAT", "需要 multipart/form-data")
        parser = UploadParser(request.headers, upload_chunks(request), max_files=1, max_fields=0)
        try:
            form = await parser.parse()
        except MultiPartException as exc:
            raise Problem(422, "INVALID_REQUEST", "需要一个有效的 multipart 文件") from exc
        try:
            if not parser.complete:
                raise Problem(422, "INVALID_REQUEST", "需要一个有效的 multipart 文件")
            upload = form.get("file")
            if not isinstance(upload, UploadFile):
                raise Problem(422, "INVALID_REQUEST", "需要一个名为 file 的文件")
            result = await run_in_threadpool(import_upload, store, upload)
        finally:
            await form.close()
        return accepted(response, result)

    @app.post(
        "/api/papers/arxiv", status_code=202, response_model=ImportAccepted,
        openapi_extra={"requestBody": {"required": True, "content": {
            "application/json": {"schema": ArxivRequest.model_json_schema()},
        }}},
    )
    async def submit_arxiv(request: Request, response: Response):
        if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
            raise Problem(415, "UNSUPPORTED_FORMAT", "需要 application/json")
        try:
            payload = ArxivRequest.model_validate(await request.json())
        except ValueError as exc:
            raise Problem(422, "INVALID_REQUEST", "请求字段无效或缺失") from exc
        identifier = normalize_identifier(payload.identifier)
        matched = ARXIV_ID.fullmatch(identifier)
        result = await run_in_threadpool(
            store.submit, "arxiv", f"arxiv:{identifier}", Metadata(title=identifier),
            arxiv=(identifier, matched["base"], matched["version"][1:] if matched["version"] else None),
        )
        return accepted(response, result)

    def add_cards_ready(paper):
        try:
            view = cards.view(paper.id)
        except Problem as exc:
            if exc.error.code not in {"DOC_NOT_READY", "STRUCTURE_NOT_READY"}:
                raise
            return paper
        from .shelf_cache import load_shelf_meta
        meta = load_shelf_meta(store.paper_dir(paper.id), store.structure_revision(paper.id))
        hero_fig_id = meta.hero_figure_id
        core_keys = {"blueprint", "claims", "modules", "symbols"}
        if hero_fig_id:
            core_keys.add(f"hotspots:{hero_fig_id}")
        items = [card for key, card in view.cards.items() if key in core_keys]
        paper.shelf["cards_ready"] = sum(card.state == "ready" for card in items)
        paper.shelf["cards_total"] = len(items)
        bp = view.cards.get("blueprint")
        bp_content = bp.result.content if bp and bp.result and isinstance(bp.result.content, dict) else None
        tldr_obj = bp_content.get("tldr") if isinstance(bp_content, dict) else None
        tldr_text = tldr_obj.get("text") if isinstance(tldr_obj, dict) else None
        if isinstance(tldr_text, str) and tldr_text.strip():
            paper.shelf["tldr"] = tldr_text.strip()
        return paper

    @app.get("/api/papers", response_model=PaperList)
    def papers():
        items, revisions = store.papers(with_revisions=True)
        cards.shelf_counts(items, revisions)
        return PaperList(items=items)

    @app.get("/api/papers/{paper_id}", response_model=Paper)
    def paper(paper_id: str):
        return add_cards_ready(store.paper(paper_id))

    @app.patch("/api/papers/{paper_id}", response_model=Paper)
    def patch_paper(paper_id: str, body: PaperMetadataPatch):
        return add_cards_ready(store.update_metadata(paper_id, body))

    @app.delete("/api/papers/{paper_id}", status_code=204, response_class=Response)
    def remove_paper(paper_id: str):
        store.delete_paper(paper_id)
        return Response(status_code=204)

    @app.get("/api/papers/{paper_id}/export")
    def export_notes(paper_id: str, format: str = Query(default="markdown")):
        from .export import export_paper
        return export_paper(store, cards, asks, paper_id, fmt=format)

    @app.get("/api/papers/{paper_id}/doc", response_model=NormalizedPaperDoc)
    def document(paper_id: str):
        from .structure import _mark_line_number_gutters, mark_decorative_figures
        paper = store.paper(paper_id)
        store.mark_opened(paper_id)
        path = store.paper_dir(paper_id) / "doc.json"
        if not path.is_file():
            raise Problem(409, "DOC_NOT_READY", "解析结果尚未就绪", paper.status not in TERMINAL)
        doc = NormalizedPaperDoc.model_validate_json(path.read_bytes())
        if doc.schema_version == 2:
            _mark_line_number_gutters(doc.blocks)
            mark_decorative_figures(doc.blocks)
        return doc

    @app.get("/api/papers/{paper_id}/viewer.pdf", response_class=FileResponse,
             responses={416: {"description": "VIEWER_RANGE_NOT_SATISFIABLE"}})
    def viewer(paper_id: str):
        paper = store.paper(paper_id)
        if not paper.viewer_ready:
            raise Problem(409, "VIEWER_NOT_READY", "预览尚未就绪", paper.status not in TERMINAL)
        directory = store.paper_dir(paper_id)
        path = directory / ("original.pdf" if paper.source_type == "pdf" else "viewer.pdf")
        return ViewerResponse(path, media_type="application/pdf")

    def structure_for(paper_id):
        from .guide_store import digest
        paper = store.paper(paper_id)
        directory = store.paper_dir(paper_id)
        path = directory / "doc.json"
        if not path.is_file():
            raise Problem(409, "DOC_NOT_READY", "解析结果尚未就绪", True)
        doc = NormalizedPaperDoc.model_validate_json(path.read_bytes())
        if doc.schema_version != 2:
            raise Problem(409, "STRUCTURE_NOT_READY", "文档需要重新解析", True)
        viewer_path = directory / ("original.pdf" if paper.source_type == "pdf" else "viewer.pdf")
        doc_version = digest(doc.model_dump(mode="json"))
        revision = store.structure_revision(paper_id)
        structure_path = directory / "structures" / doc_version / str(revision) / "structure.json"
        if not structure_path.is_file():
            raise Problem(409, "STRUCTURE_NOT_READY", "结构尚未就绪", True)
        return json.loads(structure_path.read_bytes()), viewer_path

    @app.get("/api/papers/{paper_id}/structure")
    def structure(paper_id: str):
        from .structure import filter_decorative_structure_figures
        store.paper(paper_id)
        store.mark_opened(paper_id)
        return filter_decorative_structure_figures(structure_for(paper_id)[0])

    @app.get("/api/papers/{paper_id}/adaptive")
    def adaptive_plan(paper_id: str):
        return adaptive.get_plan(paper_id)

    @app.post("/api/papers/{paper_id}/adaptive/enhance")
    async def enhance_adaptive_plan(paper_id: str):
        return await run_in_threadpool(adaptive.enhance_with_ai, paper_id)

    @app.post("/api/papers/{paper_id}/adaptive/explain-block")
    async def explain_adaptive_block(paper_id: str, request: Request):
        try:
            body = await request.json()
            block_id = str((body or {}).get("block_id") or "").strip()
        except Exception:
            block_id = ""
        if not block_id:
            raise Problem(422, "INVALID_REQUEST", "缺少 block_id")
        return await run_in_threadpool(adaptive.explain_block, paper_id, block_id)

    @app.get("/api/papers/{paper_id}/crops/{crop_id}.png")
    def crop(paper_id: str, crop_id: str, v: str, w: int = 1600):
        if w not in (480, 1600):
            raise Problem(422, "INVALID_REQUEST", "裁图宽度无效")
        data, viewer_path = structure_for(paper_id)
        if v != data['doc_version']:
            raise Problem(404, "NOT_FOUND", "裁图版本不存在")
        items = data['figures'] + data['tables'] + data['equations']
        crop_data = next((item['crop'] for item in items if item.get('crop') and item['crop']['crop_id'] == crop_id), None)
        if crop_data is None:
            raise Problem(404, "NOT_FOUND", "裁图不存在")
        directory = store.paper_dir(paper_id) / 'crops' / v
        directory.mkdir(parents=True, exist_ok=True)
        target = directory / f'{crop_id}-{w}.png'
        if not target.is_file():
            with pdfium.PdfDocument(viewer_path) as pdf:
                with closing(pdf[crop_data['page']-1]) as page:
                    pw, ph = page.get_size()
                    x0, y0, x1, y1 = crop_data['region']
                    scale = min(4.0, w / ((x1-x0)*pw))
                    bitmap = page.render(scale=scale, crop=(x0*pw, (1-y1)*ph, (1-x1)*pw, y0*ph))
                    try:
                        with tempfile.TemporaryDirectory(dir=directory) as tmp:
                            staged = Path(tmp) / 'crop.png'
                            bitmap.to_pil().save(staged, format='PNG')
                            staged.replace(target)
                    finally:
                        bitmap.close()
        return FileResponse(target, media_type='image/png', headers={'Cache-Control': 'private, max-age=31536000, immutable'})

    @app.get("/api/tasks/{task_id}", response_model=GuideTask | AskTask | CardsTask | Task)
    def task(task_id: str):
        return store.task(task_id)

    @app.post("/api/tasks/{task_id}/retry", status_code=202, response_model=ImportAccepted)
    def retry(task_id: str, response: Response):
        return accepted(response, store.retry(task_id))

    @app.get("/api/tasks/{task_id}/events", response_class=StreamingResponse)
    def events(task_id: str, request: Request):
        return events_response(store, task_id, request)

    app.include_router(router_for(guides, cards))
    app.include_router(cards_router_for(cards))
    app.include_router(egress_router_for(cards))
    app.include_router(create_profiles_router(
        store, settings, profile_extractor if profile_extractor is not None else ProviderProfileExtractor(guides, adapter), upload_parser=UploadParser, upload_chunks=upload_chunks,
    ))
    app.include_router(ask_router_for(asks))

    @app.get("/{path:path}", include_in_schema=False)
    def frontend(path: str):
        if path == "api" or path.startswith("api/"):
            raise Problem(404, "NOT_FOUND", "API 不存在")
        root = settings.frontend.resolve()
        asset = (root / path).resolve()
        if not asset.is_relative_to(root):
            raise Problem(404, "NOT_FOUND", "资源不存在")
        if asset.is_file():
            return FileResponse(asset)
        if (root / "index.html").is_file() and not path.startswith("assets/"):
            return FileResponse(root / "index.html", media_type="text/html")
        raise Problem(404, "NOT_FOUND", "页面不存在")

    return app



def application():
    from .migrate import migrate
    settings = Settings.from_env()
    migrate(settings)
    return create_app(settings)
