"""GET/POST /cards and paper-scoped card SSE (api-v02 §3.4)."""

from fastapi import APIRouter, Request, Response

from ..guide_schema import Lang, Perspective
from ..schema import Problem
from ..streaming import events_response
from .schema import CardsAccepted, CreateCards, CardsView


def router_for(cards):
    router = APIRouter(prefix="/api")

    @router.get("/papers/{paper_id}/cards", response_model=CardsView)
    def view(paper_id: str, lang: Lang | None = None,
             perspective: Perspective = "profile"):
        return cards.view(paper_id, lang=lang, perspective=perspective)

    @router.post("/papers/{paper_id}/cards", response_model=CardsView | CardsAccepted)
    def submit(paper_id: str, response: Response, body: CreateCards | None = None):
        result, status = cards.submit(paper_id, body)
        if status == 200:
            return result
        response.status_code = 202
        response.headers["Location"] = f"/api/tasks/{result.task_id}"
        return result

    @router.get("/papers/{paper_id}/cards/events")
    def events(paper_id: str, task_id: str, request: Request):
        store = cards.store.store
        snapshot = store.task(task_id)
        if snapshot.paper_id != paper_id or store.task_kind(task_id) != "cards":
            raise Problem(404, "NOT_FOUND", "任务不存在")
        return events_response(store, task_id, request)

    return router
