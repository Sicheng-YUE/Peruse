"""Card batch orchestration: cache, submission, scheduling and SSE events."""

import logging
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
from urllib.parse import urlsplit

from ..db import now
from ..guide_personal import active_snapshot, profile_key as raw_profile_key, require_summary
from ..guide_schema import Selection
from ..providers import Choice, timeout_setting
from ..schema import ApiError, Problem
from .contract import PaperContext
from .generation import CardGenerator
from .prefix import PrefixPlanner
from .prompts import PROMPT_VERSION
from .schema import (
    CardResult, CardState, CardsAccepted, CardsView, CreateCards, STRUCTURE_CARDS,
    split_card_key,
)
from .store import CARD_CANCELLED, CardStore, digest, selector_for
from .validate import (
    apply_emphasis_quota, generic_relevance, scrub_strings,
)

LOGGER = logging.getLogger(__name__)
DEFAULT_CONCURRENCY = 5
BLUEPRINT_WAIT_SECONDS = 8


def _soft_timeout(choice):
    name = "PERUSE_CARD_THINKING_SOFT_TIMEOUT" if choice.thinking else "PERUSE_CARD_SOFT_TIMEOUT"
    return timeout_setting(name, 240 if choice.thinking else 90)


def _concurrency():
    value = int(os.getenv("PERUSE_CARD_CONCURRENCY", str(DEFAULT_CONCURRENCY)))
    if value < 1:
        raise ValueError("PERUSE_CARD_CONCURRENCY must be at least 1")
    return value


def _local(adapter, choice):
    config = adapter.provider(choice.provider)
    url = config["variants"][choice.variant].get("url") or ""
    host = urlsplit(url).hostname
    return choice.provider == "ollama" or host in {"127.0.0.1", "::1", "localhost"}


class CardsService:
    def __init__(self, store, adapter, guides):
        self.store = CardStore(store)
        self.adapter = adapter
        self.guides = guides
        self.planner = PrefixPlanner(store, adapter)
        self.generator = CardGenerator(self.store, adapter)

    # -- settings / profiles ----------------------------------------------

    def _profile(self, session, perspective):
        if perspective == "generic":
            return None
        try:
            return require_summary(active_snapshot(session))
        except Problem:
            return None

    def _template(self, ctx: PaperContext):
        with self.store.read() as session:
            state, epoch = self.guides.store.template(session, ctx)
        return state["template"] or "cs_ai", epoch

    def _choices(self, settings, body: CreateCards):
        try:
            selection = Selection(provider=body.provider, variant=body.variant,
                                  model=body.model, thinking=body.thinking)
        except ValueError:
            raise Problem(422, "INVALID_REQUEST", "模型组合无效") from None
        return (self.guides.choose(settings, selection, use="cards"),
                self.guides.choose(settings, selection, use="relevance"))

    def _configured(self, choice):
        try:
            self.adapter.credential(choice)
            return True
        except Problem as exc:
            if exc.error.code == "PROVIDER_NOT_CONFIGURED":
                return False
            raise

    def _acked(self, settings, choice, scope="paper"):
        ack = settings.egress_ack.get(f"{choice.provider}:{choice.variant}")
        return bool(ack and scope in ack.scopes)

    # -- read view ---------------------------------------------------------

    def view(self, paper_id, lang=None, perspective=None):
        ctx = self.store.context(paper_id)
        settings = self.guides.settings()
        language = lang or settings.lang
        requested = perspective or "profile"
        with self.store.read() as session:
            profile = self._profile(session, requested)
        resolved = "profile" if profile else "generic"
        template, _ = self._template(ctx)
        return self._build_view(ctx, settings, template, language, resolved, profile)

    def shelf_counts(self, papers, revisions):
        """Compute the same source states as view(), using bulk queries and mtime-cached shelf metadata."""
        from collections import defaultdict
        from types import SimpleNamespace
        from sqlalchemy import select
        from ..guide_store import TemplateRow, template_state
        from ..shelf_cache import load_shelf_meta
        from .store import CardResultRow, CardRunRow
        if not papers:
            return
        settings = self.guides.settings()
        choice = None
        unavailable = None
        try:
            choice, _ = self._choices(settings, CreateCards())
            if not self._configured(choice):
                unavailable = Problem(409, "PROVIDER_NOT_CONFIGURED", "请先配置该模型端点和密钥").error
        except Problem as exc:
            if exc.error.code != "PROVIDER_NOT_CONFIGURED":
                raise
            unavailable = exc.error
        ids = [paper.id for paper in papers]
        with self.store.read() as session:
            templates = {row.paper_id: row for row in session.scalars(select(TemplateRow).where(TemplateRow.paper_id.in_(ids)))}
            results = session.scalars(select(CardResultRow).where(CardResultRow.paper_id.in_(ids)).order_by(CardResultRow.created_at.desc(), CardResultRow.key)).all()
            runs = session.scalars(select(CardRunRow).where(CardRunRow.paper_id.in_(ids)).order_by(CardRunRow.created_at.desc(), CardRunRow.task_id.desc())).all()
            grouped = defaultdict(list)
            for row in results:
                grouped[(row.paper_id, row.card_key, row.lang)].append(row)
            session.info['shelf_results'] = {row.key: row for row in results}
            session.info['shelf_grouped_results'] = grouped
            session.info['shelf_runs'] = {}
            for row in runs:
                session.info['shelf_runs'].setdefault((row.paper_id, row.card_key, row.selector), row)
            for paper in papers:
                if paper.status != 'succeeded':
                    continue
                directory = self.store.store.paper_dir(paper.id)
                revision = revisions[paper.id]
                meta = load_shelf_meta(directory, revision)
                if not meta.has_structure or not meta.doc_version or meta.structure_schema is None:
                    continue
                ctx = SimpleNamespace(
                    paper_id=paper.id,
                    version=meta.doc_version,
                    structure_version=str(revision),
                    structure_schema=meta.structure_schema,
                )
                template = template_state(templates.get(paper.id), meta.doc_version)['template'] or 'cs_ai'
                core_keys = ['blueprint', 'claims']
                if meta.hero_figure_id:
                    core_keys.append(f'hotspots:{meta.hero_figure_id}')
                core_keys.extend(['modules', 'symbols'])
                states = [self._card_state(session, ctx, key, template, settings.lang, choice, None, unavailable) for key in core_keys]
                paper.shelf['cards_total'] = len(states)
                paper.shelf['cards_ready'] = sum(state.state == 'ready' for state in states)
                bp_state = states[0] if states else None
                bp_content = bp_state.result.content if bp_state and bp_state.result and isinstance(bp_state.result.content, dict) else None
                tldr_obj = bp_content.get('tldr') if isinstance(bp_content, dict) else None
                tldr_text = tldr_obj.get('text') if isinstance(tldr_obj, dict) else None
                if isinstance(tldr_text, str) and tldr_text.strip():
                    paper.shelf['tldr'] = tldr_text.strip()

    def _build_view(self, ctx, settings, template, lang, perspective, profile):
        source_unavailable = relevance_unavailable = None
        source_choice = relevance_choice = None
        try:
            source_choice, relevance_choice = self._choices(settings, CreateCards())
            if not self._configured(source_choice):
                source_unavailable = Problem(409, "PROVIDER_NOT_CONFIGURED",
                                             "请先配置该模型端点和密钥").error
            if not self._configured(relevance_choice):
                relevance_unavailable = Problem(409, "PROVIDER_NOT_CONFIGURED",
                                                "请先配置该模型端点和密钥").error
        except Problem as exc:
            if exc.error.code != "PROVIDER_NOT_CONFIGURED":
                raise
            source_unavailable = relevance_unavailable = exc.error
        profile_key = digest(raw_profile_key(profile)) if profile else None
        cards = {}
        source_contents = []
        with self.store.read() as session:
            source_keys = ["blueprint", "claims"]
            source_keys += [f"hotspots:{figure.figure_id}" for figure in ctx.structure.figures]
            source_keys += ["modules", "symbols"]
            for key in source_keys:
                cards[key] = self._card_state(
                    session, ctx, key, template, lang, source_choice, None, source_unavailable,
                )
            # The per-save quota is scoped to one selector (one model
            # combination); the view may mix cached results from several
            # models.  Re-apply the paper-wide quota to the cards actually
            # displayed so switching models cannot bypass the limit.
            displayed = {
                key: cards[key].result.content for key in source_keys
                if cards[key].result is not None
                and cards[key].state in {"ready", "stale", "failed"}
            }
            adjusted = apply_emphasis_quota(displayed)
            for key, content in adjusted.items():
                state = cards[key]
                if content != state.result.content:
                    cards[key] = state.model_copy(update={
                        "result": state.result.model_copy(update={"content": content}),
                    })
            self._clean_module_node_ids(cards)
            source_contents = [adjusted[key] for key in source_keys if key in adjusted]
            cards["relevance"] = self._relevance_state(
                session, ctx, template, lang, perspective, profile, profile_key,
                relevance_choice, relevance_unavailable, source_contents,
            )
        auto = bool(
            settings.auto_generate and source_unavailable is None and source_choice is not None
            and self._acked(settings, source_choice)
            and (profile is None or (
                relevance_unavailable is None and relevance_choice is not None
                and self._acked(settings, relevance_choice, "paper")
                and self._acked(settings, relevance_choice, "profile")
            ))
        )
        return CardsView(paper_id=ctx.paper_id, doc_version=ctx.version,
                         perspective=perspective, auto_generate=auto, cards=cards)

    def _result(self, row):
        return CardResult.model_validate(row.result)

    @staticmethod
    def _clean_module_node_ids(cards):
        """Drop hotspot links that the ready modules card does not contain."""
        modules = cards.get("modules")
        if modules is None or modules.result is None or modules.state not in {"ready", "stale"}:
            return
        node_ids = {node.get("id") for node in modules.result.content.get("nodes") or []}
        for key, state in list(cards.items()):
            if not key.startswith("hotspots:") or state.result is None:
                continue
            if state.state not in {"ready", "stale"}:
                continue
            content = state.result.content
            changed = False
            for module in content.get("modules") or []:
                if module.get("module_node_id") not in (None, *node_ids):
                    module["module_node_id"] = None
                    changed = True
            if changed:
                cards[key] = state.model_copy(update={
                    "result": state.result.model_copy(update={"content": content}),
                })

    def _card_state(self, session, ctx, key, template, lang, choice, profile_key, unavailable,
                    regenerate=False):
        paper_id = ctx.paper_id
        exact = run = fallback = None
        if choice is not None:
            exact = self.store.entry(
                session, paper_id=paper_id, doc_version=ctx.version,
                structure_schema=ctx.structure_schema,
                structure_version=ctx.structure_version, prompt_version=PROMPT_VERSION,
                card_key=key, template=template, lang=lang, choice=choice,
                profile_key=profile_key,
            )
            run = self.store.latest_run(session, paper_id=paper_id, card_key=key,
                                        selector=selector_for(choice))
        fallback = self.store.fallback(session, paper_id=paper_id, doc_version=ctx.version,
                                       card_key=key, lang=lang, template=template)
        stale_fallback = None
        if fallback is None:
            stale_fallback = self.store.fallback(
                session, paper_id=paper_id, doc_version=ctx.version, card_key=key,
                lang=lang, template=None, same_template=False,
            )
        row = exact if (exact is not None and not regenerate) else None
        newer_run = run is not None and (
            row is None or run.created_at >= row.created_at
        )
        if newer_run and run.status in {"queued", "running"}:
            return CardState(
                key=key, state="running" if run.status == "running" else "queued",
                task_id=run.task_id,
                result=self._result(row or fallback or stale_fallback)
                if (row or fallback or stale_fallback) else None,
            )
        if unavailable is not None and row is None and fallback is None and stale_fallback is None:
            return CardState(key=key, state="unavailable", error=unavailable.model_dump())
        if newer_run and run.status in {"failed", "cancelled"}:
            previous = row or fallback or stale_fallback
            return CardState(key=key, state="failed", task_id=run.task_id, error=run.error,
                             result=self._result(previous) if previous else None)
        if row is not None:
            return CardState(key=key, state="ready", result=self._result(row))
        if fallback is not None:
            result = self._result(fallback)
            if (fallback.doc_version != ctx.version
                    or fallback.structure_schema != ctx.structure_schema
                    or fallback.prompt_version != PROMPT_VERSION
                    or (key in STRUCTURE_CARDS
                        and fallback.structure_version != ctx.structure_version)):
                return CardState(key=key, state="stale", result=result)
            if key == "relevance" and profile_key is not None and fallback.profile_key != profile_key:
                return CardState(key=key, state="stale", result=result)
            return CardState(key=key, state="ready", result=result)
        if stale_fallback is not None:
            # Same language, but the document/template/structure changed.
            return CardState(key=key, state="stale", result=self._result(stale_fallback))
        return CardState(key=key, state="missing")

    def _computed_relevance(self, ctx, template, lang, profile, profile_key, source_contents):
        content = generic_relevance(ctx, source_contents, lang)
        result = CardResult(
            key="relevance", paper_id=ctx.paper_id, doc_version=ctx.version, template=template,
            lang=lang, model=None, profile_key=profile_key, created_at=now(),
            prefix={"applied": False, "headings_only": []},
            discarded_anchor_count=0, dropped_evidence_count=0, content=content,
        )
        return result

    def _relevance_state(self, session, ctx, template, lang, perspective, profile, profile_key,
                         choice, unavailable, source_contents):
        if perspective != "profile" or profile is None:
            return CardState(
                key="relevance", state="ready",
                result=self._computed_relevance(ctx, template, lang, profile, profile_key,
                                                source_contents),
            )
        exact = run = fallback = None
        if choice is not None:
            exact = self.store.entry(
                session, paper_id=ctx.paper_id, doc_version=ctx.version,
                structure_schema=ctx.structure_schema,
                structure_version=ctx.structure_version, prompt_version=PROMPT_VERSION,
                card_key="relevance", template=template, lang=lang, choice=choice,
                profile_key=profile_key,
            )
            run = self.store.latest_run(session, paper_id=ctx.paper_id, card_key="relevance",
                                        selector=selector_for(choice))
        fallback = self.store.history(session, paper_id=ctx.paper_id, card_key="relevance",
                                      lang=lang)
        newer_run = run is not None and (exact is None or run.created_at >= exact.created_at)
        if newer_run and run.status in {"queued", "running"}:
            return CardState(key="relevance", state=run.status if run.status == "running" else "queued",
                             task_id=run.task_id,
                             result=self._result(exact) if exact is not None else None)
        if newer_run and run.status in {"failed", "cancelled"}:
            return CardState(key="relevance", state="failed", task_id=run.task_id, error=run.error,
                             result=self._result(exact) if exact is not None else None)
        if exact is not None:
            return CardState(key="relevance", state="ready", result=self._result(exact))
        if unavailable is not None:
            if fallback is not None:
                result = self._result(fallback)
                state = ("ready" if fallback.doc_version == ctx.version
                         and fallback.structure_schema == ctx.structure_schema
                         and fallback.prompt_version == PROMPT_VERSION
                         and fallback.profile_key == profile_key else "stale")
                return CardState(key="relevance", state=state, result=result)
            return CardState(key="relevance", state="unavailable",
                             error=unavailable.model_dump())
        if fallback is not None:
            result = self._result(fallback)
            if (fallback.doc_version != ctx.version
                    or fallback.structure_schema != ctx.structure_schema
                    or fallback.prompt_version != PROMPT_VERSION
                    or (profile_key is not None and fallback.profile_key != profile_key)):
                return CardState(key="relevance", state="stale", result=result)
            return CardState(key="relevance", state="ready", result=result)
        return CardState(
            key="relevance", state="ready",
            result=self._computed_relevance(ctx, template, lang, profile, profile_key,
                                            source_contents),
        )

    # -- submission --------------------------------------------------------

    def _cache_row(self, session, ctx, key, template, lang, choice, profile_key):
        """Return a row that means "ready" for the current view.

        A card generated by another model/thinking combination is still valid
        (§4.5): model changes do not auto-regenerate and must not trigger a new
        paid batch.  The same applies to the translation fallback below.
        """
        exact = self.store.entry(
            session, paper_id=ctx.paper_id, doc_version=ctx.version,
            structure_schema=ctx.structure_schema, structure_version=ctx.structure_version,
            prompt_version=PROMPT_VERSION, card_key=key, template=template, lang=lang,
            choice=choice, profile_key=profile_key,
        )
        candidate = exact
        if candidate is None:
            fallback = self.store.fallback(
                session, paper_id=ctx.paper_id, doc_version=ctx.version, card_key=key,
                lang=lang, template=template,
            )
            if fallback is None:
                return None
            if fallback.doc_version != ctx.version:
                return None
            if fallback.structure_schema != ctx.structure_schema:
                return None
            if fallback.prompt_version != PROMPT_VERSION:
                return None
            if key in STRUCTURE_CARDS and fallback.structure_version != ctx.structure_version:
                return None
            if key == "relevance" and profile_key is not None and fallback.profile_key != profile_key:
                return None
            candidate = fallback
        run = self.store.latest_run(session, paper_id=ctx.paper_id, card_key=key,
                                    selector=selector_for(choice))
        if (run is not None and run.status in {"failed", "cancelled"}
                and run.created_at >= candidate.created_at):
            return None
        return candidate

    def _default_cards(self, ctx, profile):
        cards = ["blueprint", "claims"]
        if ctx.structure.hero_figure_id:
            cards.append(f"hotspots:{ctx.structure.hero_figure_id}")
        cards += ["modules", "symbols"]
        if profile is not None:
            cards.append("relevance")
        return cards

    def _validate_cards(self, ctx, cards):
        figures = {figure.figure_id for figure in ctx.structure.figures}
        output = []
        for key in cards:
            if not isinstance(key, str):
                raise Problem(422, "INVALID_REQUEST", "卡片键无效")
            try:
                base, figure = split_card_key(key)
            except ValueError:
                raise Problem(422, "INVALID_REQUEST", "未知卡片键") from None
            if base == "hotspots" and figure not in figures:
                raise Problem(422, "INVALID_REQUEST", "热区指向不存在的图")
            if key not in output:
                output.append(key)
        return output

    def submit(self, paper_id, body: CreateCards | None = None):
        body = body or CreateCards()
        ctx = self.store.context(paper_id)
        settings = self.guides.settings()
        template, epoch = self._template(ctx)
        with self.store.read() as session:
            profile = self._profile(session, body.perspective or "profile")
        perspective = "generic" if body.perspective == "generic" or profile is None else "profile"
        if perspective == "generic":
            profile = None
        lang = body.lang or settings.lang
        source_choice, relevance_choice = self._choices(settings, body)
        requested = body.cards if body.cards is not None else self._default_cards(ctx, profile)
        keys = self._validate_cards(ctx, requested)
        if profile is None:
            if body.cards is not None and "relevance" in keys and body.perspective != "generic":
                # An explicit request must not silently turn into nothing (api-v02 §7.1).
                raise Problem(409, "PROFILE_REQUIRED", "个人相关度需要研究画像（F4）")
            keys = [key for key in keys if key != "relevance"]
        if not keys:
            return self.view(paper_id, lang=lang, perspective=perspective), 200
        profile_key = digest(raw_profile_key(profile)) if profile else None
        missing = []
        with self.store.read() as session:
            for key in keys:
                choice = relevance_choice if key == "relevance" else source_choice
                choice_profile = profile_key if key == "relevance" else None
                row = self._cache_row(
                    session, ctx, key, template, lang, choice, choice_profile,
                )
                if row is not None and not body.regenerate:
                    continue
                if lang != settings.lang:
                    source = self.store.translation_source(
                        session, paper_id=paper_id, doc_version=ctx.version,
                        structure_schema=ctx.structure_schema,
                        structure_version=ctx.structure_version, card_key=key,
                        template=template, source_lang=settings.lang,
                        profile_key=profile_key if key == "relevance" else None,
                    )
                    if source is None:
                        raise Problem(409, "CARD_NOT_READY", "请先生成原文卡片再翻译")
                missing.append((key, choice, choice_profile))
            if not missing:
                return self.view(paper_id, lang=lang, perspective=perspective), 200
            active = {}
            for key, choice, _choice_profile in missing:
                runs = self.store.active_runs(
                    session, paper_id=paper_id, doc_version=ctx.version,
                    selector=selector_for(choice), cards=[key],
                )
                active.update(runs)
        new = [(key, choice) for key, choice, _ in missing if key not in active]
        if not new:
            task_ids = sorted({run.task_id for run in active.values()})
            return CardsAccepted(paper_id=paper_id, task_id=task_ids[0], cards=keys), 202
        seen_choices = {}
        for key, choice in new:
            seen_choices.setdefault(selector_for(choice), set())
            seen_choices[selector_for(choice)].add(
                "profile" if key == "relevance" and profile is not None else "paper"
            )
        for selector, scopes in seen_choices.items():
            choice = next(choice for key, choice in new if selector_for(choice) == selector)
            needed = {"paper"} if "profile" not in scopes else {"paper", "profile"}
            self.adapter.require_egress(choice, tuple(needed))
            self.adapter.credential(choice)
        request = {
            "version": ctx.version,
            "template": template,
            "epoch": epoch,
            "lang": lang,
            "source_lang": settings.lang,
            "perspective": perspective,
            "cards": [key for key, _ in new],
            "choices": {
                "source": asdict(source_choice),
                "relevance": asdict(relevance_choice),
            },
            "profile": dict(profile) if profile else None,
            "regenerate": bool(body.regenerate),
        }
        runs = [(key, selector_for(choice)) for key, choice in new]
        task_id = self.store.create_task(paper_id, request, runs)
        return CardsAccepted(paper_id=paper_id, task_id=task_id,
                             cards=[key for key, _ in new]), 202

    def auto_prewarm(self, paper_id: str) -> bool:
        """Immediately queue default AI reading cards after import when auto_generate is ready."""
        settings = self.guides.settings()
        if not settings.auto_generate:
            return False
        try:
            source_choice, relevance_choice = self._choices(settings, CreateCards())
        except Problem:
            return False
        if not self._configured(source_choice) or not self._acked(settings, source_choice, "paper"):
            return False
        with self.store.read() as session:
            profile = self._profile(session, "profile")
        perspective = "profile" if (
            profile is not None
            and self._configured(relevance_choice)
            and self._acked(settings, relevance_choice, "paper")
            and self._acked(settings, relevance_choice, "profile")
        ) else "generic"
        try:
            result, status = self.submit(paper_id, CreateCards(perspective=perspective))
            if status == 202:
                LOGGER.info("Auto-prewarmed %d cards for paper %s", len(result.cards), paper_id)
                return True
        except Problem as exc:
            LOGGER.debug("Auto-prewarm skipped for %s (%s)", paper_id, exc.error.code)
        return False

    # -- generation --------------------------------------------------------

    def run_one(self):
        job = self.store.claim()
        if job is None:
            return False
        task_id, paper_id, request = job
        try:
            self.run_task(task_id, paper_id, request)
        except Problem as exc:
            LOGGER.warning("Cards task %s stopped (%s)", task_id, exc.error.code)
            self.store.finish_task(task_id, exc.error)
        except Exception as exc:
            LOGGER.error("Cards task %s failed (%s)", task_id, type(exc).__name__)
            self.store.finish_task(
                task_id, ApiError(code="INTERNAL_ERROR", message="卡片处理失败", retryable=True),
            )
        else:
            self.store.finish_task(task_id)
        return True

    def _card_choice(self, request, key):
        field = "relevance" if key == "relevance" else "source"
        value = request["choices"].get(field)
        return Choice(**value) if value else None

    def run_task(self, task_id, paper_id, request):
        ctx = self.store.context(paper_id)
        if ctx.version != request["version"]:
            raise Problem(409, "DOC_NOT_READY", "文档已更新，请重新提交卡片")
        template = request["template"]
        lang = request["lang"]
        source_lang = request["source_lang"]
        profile = request.get("profile")
        profile_key = digest(raw_profile_key(profile)) if profile else None
        runs = {run.card_key: run for run in self.store.runs(task_id)}
        cards = [key for key in request["cards"] if key in runs and runs[key].status == "queued"]
        if not cards:
            return
        self.store.progress(task_id, "prefix", "正在准备论文前缀")
        choices = {}
        for key in cards:
            choice = self._card_choice(request, key)
            if choice is None:
                self.store.finish_card(
                    task_id, key,
                    error=ApiError(code="CARD_NOT_READY", message="卡片缺少模型配置"),
                )
                continue
            choices[key] = choice
        cards = [key for key in cards if key in choices]
        settings = self.guides.settings()
        thinking_budget = settings.thinking_budget
        plans = {}
        try:
            for choice in {selector_for(choice): choice for choice in choices.values()}.values():
                plans[selector_for(choice)] = self.planner.plan(
                    ctx, choice, context=ctx, thinking_budget=thinking_budget,
                )
        except Problem as exc:
            for key in cards:
                self.store.finish_card(task_id, key, error=exc.error)
            return
        translate = lang != source_lang
        concurrency = _concurrency()
        first = threading.Event()

        def run_card(key):
            try:
                self._run_card(task_id, ctx, key, choices[key], plans[selector_for(choices[key])],
                               template, lang, source_lang, profile, profile_key, translate, first,
                               thinking_budget)
            except Exception as exc:  # keep one card's crash from stranding the batch
                LOGGER.error("Card %s/%s crashed (%s)", task_id, key, type(exc).__name__)
                try:
                    self.store.finish_card(
                        task_id, key,
                        error=ApiError(code="INTERNAL_ERROR", message="卡片处理失败", retryable=True),
                    )
                except Exception:
                    LOGGER.error("Could not record card crash for %s/%s", task_id, key)
            finally:
                first.set()

        pool = ThreadPoolExecutor(max_workers=concurrency)
        try:
            futures = []
            if "blueprint" in cards:
                futures.append(pool.submit(run_card, "blueprint"))
                first.wait(timeout=BLUEPRINT_WAIT_SECONDS)
            for key in cards:
                if key != "blueprint":
                    futures.append(pool.submit(run_card, key))
            for future in futures:
                try:
                    future.result()
                except Exception as exc:  # pragma: no cover - defensive
                    LOGGER.error("Card thread failed (%s)", type(exc).__name__)
        finally:
            pool.shutdown(wait=True)

    def _run_card(self, task_id, ctx, key, choice, plan, template, lang, source_lang, profile,
                  profile_key, translate, first, thinking_budget=None):
        started = time.monotonic()
        if not self.store.start_run(task_id, key):
            return
        self.store.event(task_id, "card_started", card=key)
        self.store.progress(task_id, "generate", "正在生成卡片", key)
        source = None
        if translate:
            with self.store.read() as session:
                source = self.store.translation_source(
                    session, paper_id=ctx.paper_id, doc_version=ctx.version,
                    structure_schema=ctx.structure_schema,
                    structure_version=ctx.structure_version, card_key=key,
                    template=template, source_lang=source_lang,
                    profile_key=profile_key if key == "relevance" else None,
                )
            if source is None:
                self.store.finish_card(
                    task_id, key,
                    error=ApiError(code="CARD_NOT_READY", message="原文卡片尚未生成"),
                )
                return
        done = threading.Event()
        try:
            soft = _soft_timeout(choice)
        except ValueError as exc:
            self.store.finish_card(
                task_id, key,
                error=ApiError(code="INTERNAL_ERROR", message=str(exc), retryable=True),
            )
            return

        active_state = {"cancelled": False}
        stream_holder = {}

        def register_stream(closer):
            stream_holder["close"] = closer

        def watchdog():
            slow_sent = False
            interval = min(0.2, max(0.01, soft / 4))
            while not done.wait(interval):
                elapsed = time.monotonic() - started
                if not slow_sent and elapsed >= soft:
                    slow_sent = True
                    try:
                        self.store.event(task_id, "card_slow", card=key,
                                         elapsed_ms=int(elapsed * 1000))
                    except Problem:
                        return
                if not self.store.is_card_active(task_id, key):
                    active_state["cancelled"] = True
                    closer = stream_holder.get("close")
                    if closer is not None:
                        try:
                            closer()
                        except Exception:
                            LOGGER.info("Closing a cancelled card stream failed (%s)", key)
                    return

        timer = threading.Thread(target=watchdog, daemon=True)
        timer.start()
        try:
            result = self.generator.generate(
                task_id=task_id, ctx=ctx, card_key=key, choice=choice, plan=plan,
                template=template, lang=lang, profile=profile,
                source_result=source.result if source is not None else None,
                translate=translate, on_first=first.set, thinking_budget=thinking_budget,
                is_active=lambda: not active_state["cancelled"],
                on_stream=register_stream,
            )
            self.store.progress(task_id, "validate", "已校验卡片", key)
            result["content"] = scrub_strings(result["content"], self.adapter.redact)
            result.update(
                key=key, paper_id=ctx.paper_id, doc_version=ctx.version, template=template,
                lang=lang,
                model={"provider": choice.provider, "variant": choice.variant,
                       "model": choice.model, "thinking": choice.thinking},
                profile_key=profile_key if key == "relevance" else None,
                created_at=now(), prefix=plan.summary,
                _structure_schema=ctx.structure_schema,
                _structure_version=ctx.structure_version,
                _prompt_version=PROMPT_VERSION,
            )
            self.store.progress(task_id, "save", "正在保存卡片", key)
            self.store.commit_card(task_id, key, result)
        except Problem as exc:
            LOGGER.warning("Card %s/%s stopped (%s)", task_id, key, exc.error.code)
            if not self.store.is_card_active(task_id, key):
                error = (CARD_CANCELLED if self.store.is_task_active(task_id)
                         else ApiError(code="GUIDE_CANCELLED", message="卡片生成已取消",
                                       retryable=True))
            else:
                error = exc.error
            self.store.finish_card(task_id, key, error=error)
        except Exception as exc:
            LOGGER.error("Card %s/%s failed (%s)", task_id, key, type(exc).__name__)
            if not self.store.is_card_active(task_id, key):
                error = (CARD_CANCELLED if self.store.is_task_active(task_id)
                         else ApiError(code="GUIDE_CANCELLED", message="卡片生成已取消",
                                       retryable=True))
            else:
                error = ApiError(code="INTERNAL_ERROR", message="卡片处理失败", retryable=True)
            self.store.finish_card(task_id, key, error=error)
        finally:
            done.set()
