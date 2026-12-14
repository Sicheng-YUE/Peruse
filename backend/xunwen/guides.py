import logging
import os
import time
from dataclasses import asdict

from .db import now
from .egress_lock import EgressLocks
from .guide_generation import GuideGenerator
from .guide_personal import active_snapshot, profile_key, require_summary, similar_papers
from .guide_schema import GuideSettings, PASS_SCHEMAS, RegenerateSection
from .guide_store import DocSnapshot, GuideStore, SettingRow
from .providers import Choice, invalid
from .schema import ApiError, Problem

LOGGER = logging.getLogger(__name__)
PASSES = (1, 2, 3)


class GuideService:
    def __init__(self, store, adapter):
        self.store = GuideStore(store)
        self.adapter = adapter
        from .egress_log import record
        adapter.egress_recorder = lambda choice, metadata, usage, outcome: record(store, choice, metadata, usage, outcome)
        adapter.egress_guard = self.require_egress
        adapter.egress_locks = EgressLocks(store.root)
        adapter.egress_locks.cleanup_stale_pending()
        self.generator = GuideGenerator(self.store, adapter)
        # generate_mode is deprecated in v0.2 and intentionally ignored when set.
        fields = {
            name: os.environ[f"XUNWEN_DEFAULT_{name.upper()}"]
            for name in ("provider", "variant", "model", "lang", "bilingual")
            if f"XUNWEN_DEFAULT_{name.upper()}" in os.environ
        }
        choice = adapter.choose(fields.get("provider", "deepseek"), fields.get("variant"), fields.get("model"))
        fields.update(provider=choice.provider, variant=choice.variant, model=choice.model, thinking=choice.thinking)
        self.defaults = GuideSettings.model_validate(fields)
        self.defaults._thinking_defaults["default"] = choice.thinking

    def settings(self, session=None):
        if session is None:
            with self.store.read() as session:
                return self.settings(session)
        row = session.get(SettingRow, 1)
        if not row:
            return self.defaults
        values = dict(row.value)
        values.pop("generate_mode", None)
        thinking_defaults = values.pop("thinking_defaults", {})
        if "thinking" not in values or values["thinking"] is None:
            if "default" in thinking_defaults:
                values["thinking"] = thinking_defaults["default"]
            else:
                try:
                    c = self.adapter.choose(values.get("provider", "deepseek"), values.get("variant"), values.get("model"))
                    values["thinking"] = c.thinking
                except Problem:
                    values["thinking"] = None
        settings = GuideSettings.model_validate(values)
        settings._thinking_defaults = thinking_defaults
        return settings

    def save_settings(self, patch):
        changes = patch.model_dump(exclude_unset=True)
        changes.pop("generate_mode", None)
        if not changes or any(
            value is None for key, value in changes.items()
            if key not in {"models_by_use", "thinking_budget", "thinking"}
        ):
            raise invalid()
        with self.store.store.write() as session:
            prior = self.settings(session)
            old = prior.model_dump(mode="json")
            thinking_defaults = dict(prior._thinking_defaults)
            uses = changes.pop("models_by_use", {})
            if uses is None:
                old["models_by_use"] = dict.fromkeys(old["models_by_use"])
                thinking_defaults = {key: val for key, val in thinking_defaults.items() if key == "default"}
            else:
                for use, setting in uses.items():
                    if setting is not None:
                        choice = self.adapter.choose(setting["provider"], setting["variant"], setting["model"])
                        setting = dict(provider=choice.provider, variant=choice.variant, model=choice.model)
                        thinking_defaults[use] = choice.thinking
                    else:
                        thinking_defaults.pop(use, None)
                    old["models_by_use"][use] = setting
            if changes.keys() & {"provider", "variant", "model", "thinking"}:
                provider = changes.get("provider", old["provider"])
                variant = changes.get("variant", old["variant"] if provider == old["provider"] else None)
                same = provider == old["provider"] and variant == old["variant"]
                keep_mode = same and "model" not in changes
                explicit_thinking = changes["thinking"] if "thinking" in changes else (
                    thinking_defaults.get("default") if keep_mode else None
                )
                choice = self.adapter.choose(
                    provider, variant, changes.get("model", old["model"] if same else None),
                    explicit_thinking,
                )
                changes.update(provider=choice.provider, variant=choice.variant, model=choice.model,
                               thinking=choice.thinking)
                thinking_defaults["default"] = choice.thinking
            result = GuideSettings.model_validate({**old, **changes})
            result._thinking_defaults = thinking_defaults
            session.merge(SettingRow(id=1, value={**result.model_dump(mode="json"),
                                                  "thinking_defaults": thinking_defaults}))
            return result

    def choose(self, settings, selection, pass_number=None, provider=None, use=None):
        selected_provider = provider or getattr(selection, "provider", None)
        explicitly_selected = any(value is not None for value in
                                  (selected_provider, selection.variant, selection.model))
        thinking = selection.thinking
        if not explicitly_selected:
            field = use or "cards"
            override = getattr(settings.models_by_use, field, None)
            mode = thinking if thinking is not None else settings._thinking_defaults.get(field if override else "default")
            if override is not None:
                return self.adapter.choose(override.provider, override.variant, override.model, mode)
            return self.adapter.choose(settings.provider, settings.variant, settings.model, mode)
        selected_provider = selected_provider or settings.provider
        variant = selection.variant
        if variant is None and selected_provider == settings.provider:
            variant = settings.variant
        model = selection.model
        if model is None and (selected_provider, variant) == (settings.provider, settings.variant):
            model = settings.model
            if thinking is None:
                thinking = settings._thinking_defaults.get("default")
        return self.adapter.choose(selected_provider, variant, model, thinking)

    def choose_selection_qa(self, settings):
        use = settings.models_by_use.selection_qa
        if use is not None:
            return self.adapter.choose(use.provider, use.variant, use.model,
                                       settings._thinking_defaults.get("selection_qa"))
        return self.adapter.choose(settings.provider, settings.variant, settings.model,
                                   settings._thinking_defaults.get("default"))

    def require_egress(self, choice, scopes=("paper",), session=None):
        settings = self.settings(session)
        ack = settings.egress_ack.get(f"{choice.provider}:{choice.variant}")
        if ack is None or any(scope not in ack.scopes for scope in scopes):
            raise Problem(409, "EGRESS_NOT_ACKNOWLEDGED", "发送前需要先确认目的地")

    def egress_ack(self, body, *, delete=False):
        config = self.adapter.provider(body.provider)
        if body.variant not in config["variants"]:
            raise invalid()
        locks = self.adapter.egress_locks

        key = f"{body.provider}:{body.variant}"
        new_scopes = set() if delete else set(body.scopes)

        def previous():
            with self.store.read() as session:
                ack = self.settings(session).egress_ack.get(key)
            return set(ack.scopes) if ack else set()

        def update():
            with self.store.store.write() as session:
                prior = self.settings(session)
                values = {name: value.model_dump(mode="json") for name, value in prior.egress_ack.items()}
                if delete:
                    values.pop(key, None)
                else:
                    values[key] = {"acknowledged_at": now(), "scopes": list(dict.fromkeys(body.scopes))}
                result = GuideSettings.model_validate({**prior.model_dump(mode="json"), "egress_ack": values})
                result._thinking_defaults = dict(prior._thinking_defaults)
                session.merge(SettingRow(id=1, value={**result.model_dump(mode="json"),
                                                      "thinking_defaults": result._thinking_defaults}))
            return result

        def commit(deadline):
            # Invalidate first, then commit: a crash between the two leaves the older
            # confirmation in place but every earlier lease invalid (fail closed).
            if previous().difference(new_scopes):
                locks.invalidate_generation(directory)
                locks.interrupt(directory, deadline=deadline)
            return update()

        # Every consent write publishes the pending marker first (new gates are refused
        # briefly with a retryable error) and runs under the exclusive lock, where the
        # previous scopes are authoritative. Only a real reduction invalidates leases
        # and interrupts active streams; widening or re-confirming leaves them alone.
        # Confirmations are stored per provider:variant destination; changing the default
        # variant elsewhere is not a revocation of another variant's confirmation.
        from .egress_lock import LOCK_TIMEOUT, CLOSE_TIMEOUT
        with locks.pending_revoke(body.provider, body.variant) as directory:
            deadline = time.monotonic() + LOCK_TIMEOUT
            try:
                with locks.lock(body.provider, body.variant, exclusive=True, deadline=deadline):
                    return commit(deadline)
            except Problem as exc:
                if exc.error.code != "EGRESS_LOCK_TIMEOUT":
                    raise
                # A wedged reader cannot prevent revocation. The generation and
                # per-stream markers make earlier leases invalid across processes.
                return commit(time.monotonic() + CLOSE_TIMEOUT)

    def test(self, provider, selection):
        choice = self.choose(self.settings(), selection, provider=provider)
        if choice.thinking and self.adapter.provider(choice.provider)["models"][choice.model].get("thinking_toggle"):
            choice = self.adapter.choose(choice.provider, choice.variant, choice.model, False)
        start = time.monotonic()
        prompt = [{"role": "user", "content": "Reply with the single word OK."}]
        with self.adapter.open_deltas(choice, prompt, json_object=False, max_tokens=64, _connectivity_test=True) as (deltas, _):
            # 读完整个流：提前退出会让发送记录把成功的测通记为 failed 且丢失 usage
            received = False
            for content, _ in deltas:
                received = received or bool(content)
            if not received:
                raise Problem(502, "PROVIDER_UNAVAILABLE", "模型未返回测通响应", True)
        return dict(provider=choice.provider, variant=choice.variant, model=choice.model,
                    latency_ms=round((time.monotonic() - start) * 1000))

    def template(self, paper_id, *, update=False, value=None):
        doc = self.store.document(paper_id)
        if update:
            return self.store.set_override(doc, value)
        with self.store.read() as session:
            return self.store.template(session, doc)[0]

    def lookup(self, paper_id, pass_number, lang, selection, perspective="generic"):
        doc = self.store.document(paper_id)
        settings = self.settings()
        choice = self.choose(settings, selection, pass_number)
        with self.store.read() as session:
            profile = require_summary(active_snapshot(session)) if perspective == "profile" else None
        result = self.store.lookup(doc, pass_number, lang or settings.lang, choice, profile_key(profile))
        if result["result"]:
            result["result"] = public_result(result["result"])
        return result

    def submit(self, paper_id, body):
        if any(getattr(body, name) is None for name in body.model_fields_set):
            raise invalid()
        doc = self.store.document(paper_id)
        with self.store.store.write() as session:
            settings = self.settings(session)
            profile = require_summary(active_snapshot(session)) if body.perspective == "profile" else None
            key = profile_key(profile)
            requested = body.pass_number or 1
            passes = PASSES if requested == "all" else (requested,)
            lang = body.lang or settings.lang
            state, epoch = self.store.template(session, doc)
            template = state["template"]
            choices = {number: self.choose(settings, body, number) for number in passes}
            cache = {
                number: self.store.entry(session, doc, template, epoch, number, lang, choice, key)
                for number, choice in choices.items()
            }
            if isinstance(body.regenerate, RegenerateSection):
                if requested == "all" or body.regenerate.section not in PASS_SCHEMAS[requested].model_fields:
                    raise invalid()
                if not cache[requested]:
                    raise Problem(409, "GUIDE_NOT_READY", "请先生成当前导览，再重新生成单块")
            pre_generate = lang == settings.lang and settings.bilingual == "pre_generate"
            other = other_language(lang)
            if not body.regenerate and all(
                cache[number] and (not pre_generate or self.store.entry(
                    session, doc, template, epoch, number, other, choice, key,
                ))
                for number, choice in choices.items()
            ):
                return dict(paper_id=paper_id, results=[public_result(cache[number].result) for number in passes]), False
            for number, choice in choices.items():
                if (body.regenerate or not cache[number] or (pre_generate and not self.store.entry(
                    session, doc, template, epoch, number, other, choice, key,
                ))):
                    self.adapter.require_egress(choice, ("paper", "profile") if profile else ("paper",))
                    self.adapter.credential(choice)
            request = dict(
                version=doc.version, template=template, epoch=epoch, lang=lang, source_lang=settings.lang,
                pre_generate=pre_generate, passes=list(passes),
                choices={str(number): asdict(choice) for number, choice in choices.items()},
                regenerate=body.model_dump(mode="json")["regenerate"], profile=profile,
                similar=[],
            )
        # Directory traversal must not hold SQLite's write lock. The request retains
        # the document, settings and profile snapshot captured above.
        if profile:
            request["similar"] = similar_papers(doc.doc, profile)
        with self.store.store.write() as session:
            task_id = self.store.enqueue(session, doc, request)
        return dict(paper_id=paper_id, task_id=task_id, passes=passes, lang=lang), True

    def schedule_classification(self, parsed_doc):
        doc = DocSnapshot(parsed_doc)
        with self.store.store.write() as session:
            state, _ = self.store.template(session, doc)
            if state["auto"]:
                return
            settings = self.settings(session)
            choice = self.adapter.choose(settings.provider, settings.variant, settings.model,
                                         settings._thinking_defaults.get("default"))
            try:
                self.require_egress(choice, session=session)
            except Problem as exc:
                if exc.error.code == "EGRESS_NOT_ACKNOWLEDGED":
                    return
                raise
            self.adapter.credential(choice)
            request = dict(version=doc.version, choice=asdict(choice))
            self.store.enqueue(session, doc, request, internal=True)

    def run_one(self):
        job = self.store.claim()
        if job is None:
            return False
        task_id, paper_id, request, internal = job
        try:
            doc = self.store.document(paper_id)
            if doc.version != request["version"]:
                raise Problem(409, "DOC_NOT_READY", "文档已更新，请重新提交导览")
            if internal:
                self.classify(task_id, doc, Choice(**request["choice"]))
            else:
                self.generate(task_id, doc, request)
        except Problem as exc:
            LOGGER.warning("Guide task %s stopped (%s)", task_id, exc.error.code)
            self.store.finish(task_id, exc.error)
        except Exception as exc:
            LOGGER.error("Guide task %s failed (%s)", task_id, type(exc).__name__)
            self.store.finish(task_id, ApiError(code="INTERNAL_ERROR", message="导览处理失败", retryable=True))
        else:
            self.store.finish(task_id)
        return True

    def classify(self, task_id, doc, choice):
        with self.store.read() as session:
            state, _ = self.store.template(session, doc)
        if state["auto"] is not None:
            return state["auto"]
        classified = self.generator.classify(task_id, doc, choice)
        self.store.save_classification(task_id, doc, classified)
        return classified.template

    def generate(self, task_id, doc, request):
        if request.get("profile"):
            return self.generate_personal(task_id, doc, request)
        lang, source_lang = request["lang"], request["source_lang"]
        template = request["template"]
        epoch = request["epoch"]
        choices = {int(number): Choice(**choice) for number, choice in request["choices"].items()}
        if template is None:
            template = self.classify(task_id, doc, choices[request["passes"][0]])
        regenerate = request["regenerate"]
        for number in request["passes"]:
            choice = choices[number]
            target = self.entry(doc, template, epoch, number, lang, choice)
            if target and not regenerate and not request["pre_generate"]:
                continue
            if lang != source_lang:
                source = self.entry(doc, template, epoch, number, source_lang, choice)
                if source is None:
                    source = self.publish(task_id, doc, template, epoch, choice, number, source_lang)
            else:
                source = None
            if target is None or regenerate:
                target = self.publish(task_id, doc, template, epoch, choice, number, lang, source=source,
                                      section=regenerate.get("section") if isinstance(regenerate, dict) else None,
                                      existing=target)
            if request["pre_generate"] and not self.entry(doc, template, epoch, number, other_language(lang), choice):
                self.publish(task_id, doc, template, epoch, choice, number, other_language(lang), source=target)

    def generate_personal(self, task_id, doc, request):
        profile = require_summary(request["profile"])
        key = profile_key(profile)
        lang = request["lang"]
        template, epoch = request["template"], request["epoch"]
        choices = {int(number): Choice(**choice) for number, choice in request["choices"].items()}
        if template is None:
            template = self.classify(task_id, doc, choices[request["passes"][0]])
        regenerate = request["regenerate"]
        section = regenerate.get("section") if isinstance(regenerate, dict) else None
        languages = [lang]
        if request["pre_generate"]:
            languages.append(other_language(lang))
        previous = {}
        if section and section != "personal":
            for number in request["passes"]:
                for target_lang in languages:
                    previous[number, target_lang] = self.entry(
                        doc, template, epoch, number, target_lang, choices[number], key,
                    )
            if previous.get((request["passes"][0], lang)) is None:
                raise Problem(409, "GUIDE_NOT_READY", "该导览版本已更新，请重新提交")
        # Source is always generated without profile input, then reused across profiles.
        generic_request = {**request, "profile": None, "similar": [], "template": template,
                           "regenerate": None if section == "personal" else regenerate}
        self.generate(task_id, doc, generic_request)
        for number in request["passes"]:
            choice = choices[number]
            for target_lang in dict.fromkeys(languages):
                existing = self.entry(doc, template, epoch, number, target_lang, choice, key)
                if existing and not regenerate:
                    continue
                source = self.entry(doc, template, epoch, number, target_lang, choice)
                if source is None:
                    raise Problem(409, "GUIDE_NOT_READY", "原文导览尚未就绪")
                prior = previous.get((number, target_lang))
                if section and section != "personal" and prior:
                    personal = prior[0]["content"]["personal"]
                    dropped = 0
                else:
                    personal, dropped = self.generator.personal(task_id, doc, choice, number, target_lang,
                                                                 source[0], profile, request["similar"])
                result = {**source[0], "perspective": "profile", "profile_id": profile["id"],
                          "profile_revision": profile["revision"], "profile_name": profile["name"],
                          "created_at": now(), "content": {**source[0]["content"], "personal": personal},
                          "discarded_anchor_count": source[0]["discarded_anchor_count"] + dropped}
                self.store.save_result(task_id, doc, epoch, choice, result, source[1:], key)

    def entry(self, doc, template, epoch, number, lang, choice, profile=None):
        with self.store.read() as session:
            row = self.store.entry(session, doc, template, epoch, number, lang, choice, profile)
            return (row.result, row.key, row.created_at) if row else None

    def publish(self, task_id, doc, template, epoch, choice, number, lang, *, source=None, section=None, existing=None):
        if section and not existing:
            raise Problem(409, "GUIDE_NOT_READY", "该导览版本已更新，请重新提交")
        result = self.generator.generate(
            task_id, doc, template, choice, number, lang, source=source[0] if source else None,
            section=section, existing=existing[0] if existing else None,
        )
        self.generator.progress(task_id, "save", "正在保存导览", number, lang)
        self.store.save_result(task_id, doc, epoch, choice, result, source[1:] if source else None)
        return self.entry(doc, template, epoch, number, lang, choice)


def other_language(lang):
    return "en" if lang == "zh" else "zh"


def public_result(result):
    result = dict(result)
    # Older rows stored the internal prefix budget; new rows never persist it.
    result.pop("_prefix_budget", None)
    if not result.get("profile_id"):
        result.update(perspective="generic", profile_id=None, profile_revision=None, profile_name=None)
        result["content"] = {**result["content"], "personal": None}
    return result
