import logging

from .ask_generation import AskGenerator
from .ask_selection import (
    answer_language, map_selection, map_text_blocks, translation_target, unknown_block_ids,
)
from .ask_store import AskStore
from .cards.prefix import PrefixPlanner
from .guide_personal import active_snapshot, require_summary
from .providers import Choice, redact_secrets
from .schema import ApiError, Problem

LOGGER = logging.getLogger(__name__)


class AskService:
    def __init__(self, store, adapter, guides, planner=None):
        self.store = AskStore(store)
        self.adapter = adapter
        self.guides = guides
        self.planner = planner or PrefixPlanner(store, adapter)
        self.generator = AskGenerator(self.store, adapter, self.planner)

    def submit(self, paper_id, body):
        document = self.guides.store.document(paper_id)  # 409 DOC_NOT_READY before creating a thread
        if body.selection.source == "text":
            if unknown_block_ids(document.doc, body.selection.block_ids):
                raise Problem(422, "INVALID_REQUEST", "选区的 block_ids 不存在于当前文档")
        if body.thread_id is not None:
            self.store.validate_thread(paper_id, body.thread_id)
        if body.action == "my_direction":
            with self.store.read() as session:
                try:
                    require_summary(active_snapshot(session))
                except Problem as exc:
                    if exc.error.code == "PROFILE_NOT_ACTIVE":
                        raise Problem(409, "PROFILE_REQUIRED", "结合我的方向需要研究画像（F4）") from exc
                    raise
        settings = self.guides.settings()
        choice = self.guides.choose_selection_qa(settings)
        self.adapter.require_egress(choice, ("paper", "profile") if body.action == "my_direction" else ("paper",))
        self.adapter.credential(choice)
        if body.action == "translate":
            lang = translation_target(body.lang, body.selection.text, document.doc)
        else:
            lang = answer_language(body.action, body.lang, settings.lang)
        return self.store.create(paper_id, body, choice, lang, self._redactor())

    def threads(self, paper_id):
        return self.store.threads(paper_id, self._redactor())

    def _redactor(self):
        values = self.adapter.secret_values()
        return lambda text: redact_secrets(text, values)

    def run_one(self):
        job = self.store.claim()
        if job is None:
            return False
        task_id, request, _thread_id, _message_id = job
        try:
            doc = self.guides.store.document(request["paper_id"])
            selection = request["selection"]
            if selection.get("source") == "text":
                mapped = map_text_blocks(doc.doc, selection["block_ids"], selection["text"])
            else:
                mapped = map_selection(
                    doc.doc, selection["page"], selection["rects"], selection["text"],
                )
            self.store.set_mapping(task_id, request["user_message_id"], mapped)
            self.store.event(
                task_id, "progress",
                progress={
                    "phase": "map",
                    "message": "已定位选区原文块" if mapped
                    else "选区未命中原文块，按选中文本回答",
                },
                action=request["action"],
            )
            settings = self.guides.settings()
            result = self.generator.generate(
                task_id, doc, request, Choice(**request["choice"]), mapped,
                thinking_budget=settings.thinking_budget,
            )
            self.store.event(
                task_id, "progress", progress={"phase": "save", "message": "正在保存回答"},
                action=request["action"],
            )
        except Problem as exc:
            LOGGER.warning("Ask task %s stopped (%s)", task_id, exc.error.code)
            self.store.finish(task_id, error=exc.error)
        except Exception as exc:
            LOGGER.error("Ask task %s failed (%s)", task_id, type(exc).__name__)
            self.store.finish(
                task_id,
                error=ApiError(code="INTERNAL_ERROR", message="问答处理失败", retryable=True),
            )
        else:
            self.store.finish(
                task_id, content=result["content"], anchors=result["anchors"],
                cell_anchors=result.get("cell_anchors"),
                discarded=result["discarded_anchor_count"],
            )
        return True
