from typing import Annotated

from fastapi import APIRouter, Depends, Query, Request, Response
from fastapi.responses import JSONResponse

from .cards.schema import CancelCardBody, EgressAckBody
from .guide_schema import (
    GuideRequest, GuideSettings, Lang, Perspective, ProviderID, SecretRequest, Selection, SettingsPatch, TemplateRequest,
    TestRequest,
)
from .schema import ImportAccepted, Problem


def require_json(request: Request):
    if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
        raise Problem(415, "UNSUPPORTED_FORMAT", "需要 application/json")


def router_for(guides, cards=None):
    router = APIRouter(prefix="/api")

    @router.get("/providers")
    def providers():
        return {"items": guides.adapter.list()}

    @router.post("/providers/{provider}/test", dependencies=[Depends(require_json)])
    def test(provider: str, body: TestRequest):
        return guides.test(provider, body)

    @router.put("/providers/{provider}/secret", status_code=204, dependencies=[Depends(require_json)])
    def secret(provider: str, body: SecretRequest):
        choice = guides.settings()
        variant = body.variant
        if variant is None and provider == choice.provider:
            variant = choice.variant
        guides.adapter.write_secret(provider, variant, body.secret.get_secret_value())
        return Response(status_code=204)

    @router.get("/settings", response_model=GuideSettings)
    def settings():
        return guides.settings()

    @router.put("/settings", response_model=GuideSettings, dependencies=[Depends(require_json)])
    def update_settings(body: SettingsPatch):
        return guides.save_settings(body)

    @router.get("/papers/{paper_id}/template")
    def template(paper_id: str):
        return guides.template(paper_id)

    @router.put("/papers/{paper_id}/template", dependencies=[Depends(require_json)])
    def update_template(paper_id: str, body: TemplateRequest):
        return guides.template(paper_id, update=True, value=body.template)

    @router.post("/papers/{paper_id}/guides", dependencies=[Depends(require_json)])
    def submit(paper_id: str, body: GuideRequest):
        data, queued = guides.submit(paper_id, body)
        if queued:
            return JSONResponse(data, status_code=202, headers={"Location": f"/api/tasks/{data['task_id']}"})
        return data

    @router.get("/papers/{paper_id}/guides")
    def lookup(
        paper_id: str, pass_number: Annotated[int, Query(alias="pass", ge=1, le=3)],
        lang: Lang | None = None, provider: ProviderID | None = None, variant: str | None = None,
        model: str | None = None, thinking: bool | None = None, perspective: Perspective = "generic",
    ):
        return guides.lookup(paper_id, pass_number, lang,
                             Selection(provider=provider, variant=variant, model=model, thinking=thinking), perspective)

    @router.post("/settings/egress-ack", response_model=GuideSettings,
                 dependencies=[Depends(require_json)])
    @router.put("/settings/egress-ack", response_model=GuideSettings,
                dependencies=[Depends(require_json)])
    def acknowledge_egress(body: EgressAckBody):
        return guides.egress_ack(body)

    @router.delete("/settings/egress-ack", response_model=GuideSettings,
                   dependencies=[Depends(require_json)])
    def revoke_egress(body: EgressAckBody):
        return guides.egress_ack(body, delete=True)

    @router.post("/tasks/{task_id}/cancel", status_code=202, response_model=ImportAccepted)
    async def cancel(task_id: str, request: Request, response: Response):
        card = None
        content_type = request.headers.get("content-type", "").split(";")[0].strip().lower()
        if content_type:
            if content_type != "application/json":
                raise Problem(415, "UNSUPPORTED_FORMAT", "需要 application/json")
            try:
                card = CancelCardBody.model_validate(await request.json()).card
            except ValueError as exc:
                raise Problem(422, "INVALID_REQUEST", "请求字段无效或缺失") from exc
        kind = guides.store.store.task_kind(task_id)
        if kind == "cards":
            if cards is None:
                raise Problem(409, "TASK_NOT_CANCELLABLE", "当前任务无法取消")
            result = cards.store.cancel(task_id, card)
        else:
            if card is not None:
                raise Problem(422, "INVALID_REQUEST", "该任务不支持单卡取消")
            result = guides.store.cancel(task_id)
        response.headers["Location"] = f"/api/tasks/{task_id}"
        return result

    return router
