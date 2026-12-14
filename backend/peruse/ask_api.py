from fastapi import APIRouter, Depends, Response

from .ask_schema import AskAccepted, AskRequest, AskThreadList
from .guide_api import require_json


def router_for(asks):
    router = APIRouter(prefix="/api")

    @router.post("/papers/{paper_id}/ask", status_code=202, response_model=AskAccepted,
                 dependencies=[Depends(require_json)])
    def ask(paper_id: str, body: AskRequest, response: Response):
        result = asks.submit(paper_id, body)
        response.headers["Location"] = f"/api/tasks/{result.task_id}"
        return result

    @router.get("/papers/{paper_id}/threads", response_model=AskThreadList)
    def threads(paper_id: str):
        return asks.threads(paper_id)

    return router
