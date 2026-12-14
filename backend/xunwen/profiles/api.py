from fastapi import APIRouter, Depends, Request, Response
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException

from ..schema import Problem
from .document import MAX_INPUT_CHARACTERS, read_upload
from .extract import SourceBlock, propose, require_extractor
from .paperlibrary import require_enabled, scan_library
from .schema import (
    ActiveProfile, CandidateBatch, CreateProfile, LibraryImport, MergeRequest, ProfileList,
    ResearchProfile, SetActive, TextImport, UpdateProfile,
)
from .store import ProfileStore, invalid

DOCUMENT_SOURCES = {"cv": "cv", "own_paper": "own_paper", "proposal": "own_paper"}


def check_media_type(request, expected):
    actual = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if actual != expected:
        raise Problem(415, "UNSUPPORTED_FORMAT", f"需要 {expected}")


def json_body(request: Request):
    check_media_type(request, "application/json")


def no_store(response: Response):
    response.headers["Cache-Control"] = "no-store"


def create_router(store, settings, extractor, *, upload_parser, upload_chunks):
    profiles = ProfileStore(store)
    router = APIRouter(prefix="/api/profiles", tags=["research profiles"], dependencies=[Depends(no_store)])
    json_only = [Depends(json_body)]

    @router.get("", response_model=ProfileList)
    def list_profiles():
        return profiles.list()

    @router.post("", status_code=201, response_model=ResearchProfile, dependencies=json_only)
    def create_profile(payload: CreateProfile, response: Response):
        profile = profiles.create(payload)
        response.headers["Location"] = f"/api/profiles/{profile.id}"
        return profile

    @router.put("/active", response_model=ActiveProfile, dependencies=json_only)
    def activate(payload: SetActive):
        profiles.activate(payload.profile_id)
        return ActiveProfile(active_profile_id=payload.profile_id)

    @router.get("/{profile_id}", response_model=ResearchProfile)
    def get_profile(profile_id: str):
        return profiles.get(profile_id)

    @router.patch("/{profile_id}", response_model=ResearchProfile, dependencies=json_only)
    def patch_profile(profile_id: str, payload: UpdateProfile):
        return profiles.patch(profile_id, payload)

    @router.delete("/{profile_id}", status_code=204, response_class=Response)
    def delete_profile(profile_id: str):
        profiles.delete(profile_id)

    @router.post("/{profile_id}/import/text", response_model=CandidateBatch, dependencies=json_only)
    def import_text(profile_id: str, payload: TextImport):
        profile = profiles.get(profile_id)
        proposed = propose(require_extractor(extractor), "text", [SourceBlock("b1", payload.text)])
        return profiles.add_batch(profile, "text", "manual", proposed)

    @router.post(
        "/{profile_id}/import/document", response_model=CandidateBatch,
        openapi_extra={"requestBody": {"required": True, "content": {"multipart/form-data": {"schema": {
            "type": "object", "required": ["file", "kind"], "properties": {
                "file": {"type": "string", "format": "binary"},
                "kind": {"type": "string", "enum": list(DOCUMENT_SOURCES)},
            },
        }}}}},
    )
    async def import_document(profile_id: str, request: Request):
        check_media_type(request, "multipart/form-data")
        profile = await run_in_threadpool(profiles.get, profile_id)
        parser = upload_parser(request.headers, upload_chunks(request), max_files=1, max_fields=1,
                               max_part_size=128)
        try:
            form = await parser.parse()
        except MultiPartException:
            raise invalid("需要有效的文件和材料类型") from None
        except BaseException:
            # Streaming size checks and disconnects can bypass the parser's multipart cleanup.
            for stream in parser._files_to_close_on_error:
                stream.close()
            raise
        try:
            upload, kind = form.get("file"), form.get("kind")
            if (
                not parser.complete or not isinstance(upload, UploadFile)
                or not isinstance(kind, str) or kind not in DOCUMENT_SOURCES
            ):
                raise invalid("需要一个 file 和一个有效的 kind")
            model = require_extractor(extractor)
            budget = getattr(model, "input_character_budget", None)
            characters = budget(MAX_INPUT_CHARACTERS) if budget is not None else MAX_INPUT_CHARACTERS
            blocks = await run_in_threadpool(read_upload, settings, upload, characters)
        finally:
            await form.close()
        proposed = await run_in_threadpool(propose, model, kind, blocks)
        return await run_in_threadpool(profiles.add_batch, profile, "document", DOCUMENT_SOURCES[kind], proposed)

    @router.post("/{profile_id}/import/paperlibrary", response_model=CandidateBatch, dependencies=json_only)
    def import_paperlibrary(profile_id: str, payload: LibraryImport):
        require_enabled()  # before anything is expanded or opened
        profile = profiles.get(profile_id)
        result = scan_library(profile, payload.deep)
        return profiles.add_batch(
            profile, "paperlibrary", "paperlibrary", result.proposed, result.notice,
        )

    @router.post("/{profile_id}/merge", response_model=ResearchProfile, dependencies=json_only)
    def merge(profile_id: str, payload: MergeRequest):
        return profiles.merge(profile_id, payload)

    return router
