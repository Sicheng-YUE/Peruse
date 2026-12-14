"""One-card generation: unified prefix, streaming previews, retries, translation."""

import json
import logging
import time

from pydantic import ValidationError

from ..budget import estimate_tokens
from ..guide_generation import ObjectStream, unique_object
from ..providers import redact_secrets
from ..schema import Problem
from .contract import PaperContext, build_maps
from .prefix import CARD_OUTPUT_TOKENS, PrefixPlan
from .prompts import (
    card_suffix, compact, output_schema_for, paper_messages, schema_suffix,
    translation_suffix,
)
from .schema import OUTPUT_SCHEMAS, split_card_key
from .store import CARD_CANCELLED, CardStore
from .validate import (
    merge_translation, preview_field, recheck_translated, scrub_display_numbers, scrub_preview,
    validate_blueprint, validate_claims, validate_hotspots, validate_modules,
    validate_relevance, validate_symbols,
)

LOGGER = logging.getLogger(__name__)
NUMERIC_FEEDBACK = (
    "Display fields were dropped because they contained numbers that do not appear in the "
    "blocks, cells or equations that entry cites. Every number in a title, label, name, "
    "shape or repeat must be copied verbatim from that entry's own anchors or evidence; "
    "otherwise leave the number out and use the plain name from the paper."
)


class NumericScrubError(ValueError):
    """The §2 numeric scrub left a card below its minimum (api-v02 §2 rule 2f)."""


class CardGenerator:
    def __init__(self, store: CardStore, adapter):
        self.store = store
        self.adapter = adapter

    # -- helpers -----------------------------------------------------------

    def redactor(self, choice):
        try:
            _url, secret = self.adapter.credential(choice)
            values = (*self.adapter.secret_values(), secret)
        except Problem:
            values = self.adapter.secret_values()
        return lambda text: redact_secrets(text, values)

    def _messages(self, plan: PrefixPlan, body: str, schema) -> list[dict]:
        return paper_messages(plan.text, body + schema_suffix(schema))

    def _check_context(self, choice, messages, thinking_budget=None):
        context = self.adapter.model(choice)["context_window"] or 8192
        tokens = self.adapter.output_budget(choice, CARD_OUTPUT_TOKENS,
                                            reserve=thinking_budget)
        if estimate_tokens(compact(messages)) + tokens > context:
            raise Problem(422, "GUIDE_CONTEXT_LIMIT", "卡片上下文超出该模型的上下文")
        return tokens

    def _active(self, task_id, card_key, is_active=None):
        if is_active is not None:
            if is_active():
                return
            raise Problem(409, CARD_CANCELLED.code, CARD_CANCELLED.message, True)
        if not self.store.is_card_active(task_id, card_key):
            task_active = self.store.is_task_active(task_id)
            if not task_active:
                raise Problem(409, "GUIDE_CANCELLED", "卡片生成已取消", True)
            raise Problem(409, CARD_CANCELLED.code, CARD_CANCELLED.message, True)

    # -- validation dispatch ----------------------------------------------

    def finish_content(self, card_key, parsed, ctx, maps, profile, redact):
        base, figure_id = split_card_key(card_key)
        schema = OUTPUT_SCHEMAS[base]
        raw = schema.model_validate_json(compact(parsed))
        if base == "blueprint":
            return validate_blueprint(raw, ctx, maps, redact)
        if base == "claims":
            return validate_claims(raw, ctx, maps, redact)
        if base == "hotspots":
            return validate_hotspots(raw, figure_id, ctx, maps, redact)
        if base == "modules":
            return validate_modules(raw, ctx, maps, redact)
        if base == "symbols":
            return validate_symbols(raw, ctx, maps, redact)
        if base == "relevance":
            return validate_relevance(raw, ctx, maps, profile, redact)
        raise ValueError("Unknown card key")

    @staticmethod
    def scrub_numbers(card_key, content, ctx, maps, lang):
        """api-v02 §2 rule 2f inside the retry loop: never commit an empty card."""
        base, _figure_id = split_card_key(card_key)
        before = {key: len(content.get(key) or []) for key in ("modules", "symbols")
                  if isinstance(content.get(key), list)}
        content, drops = scrub_display_numbers(content, ctx, maps, lang)
        if base == "hotspots" and before.get("modules", 0) > len(content.get("modules") or []) \
                and len(content.get("modules") or []) < 2:
            raise NumericScrubError("Numeric scrub left fewer than two hotspot modules")
        if base == "symbols" and before.get("symbols", 0) and not content.get("symbols"):
            raise NumericScrubError("Numeric scrub dropped every symbol")
        return content, drops

    # -- streaming ---------------------------------------------------------

    def generate(self, *, task_id, ctx: PaperContext, card_key: str, choice, plan: PrefixPlan,
                 template: str, lang: str, profile: dict | None, source_result: dict | None = None,
                 translate: bool = False, on_first=None, thinking_budget=None,
                 is_active=None, on_stream=None) -> dict:
        maps = build_maps(ctx)
        if translate:
            prompt = translation_suffix(ctx, card_key, source_result["content"], lang)
        else:
            prompt = card_suffix(ctx, card_key, lang, profile, template)
        schema = output_schema_for(card_key)
        redact = self.redactor(choice)
        attempt_prompt = prompt
        feedback = None
        for attempt in range(1, 4):
            self._active(task_id, card_key, is_active)
            body = attempt_prompt
            if attempt > 1:
                body += "\nThe previous response was invalid. Recheck required fields, types and anchors."
                if feedback:
                    body += "\n" + feedback
            messages = self._messages(plan, body, schema)
            tokens = self._check_context(choice, messages, thinking_budget)
            stream = ObjectStream()
            seen = {}
            def record_usage(payload, attempt=attempt):
                self.store.record_usage(task_id=task_id, card_key=card_key, attempt=attempt,
                                        choice=choice, usage=payload)

            thinking_buffer = []
            thinking_length = 0
            last_thinking = time.monotonic()

            def flush_thinking():
                nonlocal thinking_length, last_thinking
                if not thinking_buffer:
                    return
                self.store.event(task_id, "thinking", card=card_key,
                                 delta="".join(thinking_buffer))
                thinking_buffer.clear()
                thinking_length = 0
                last_thinking = time.monotonic()

            def add_thinking(text):
                nonlocal thinking_length
                thinking_buffer.append(text)
                thinking_length += len(text)
                if (thinking_length >= 128
                        or time.monotonic() - last_thinking >= 0.2):
                    flush_thinking()

            try:
                with self.adapter.open_deltas(choice, messages, max_tokens=tokens,
                                              usage=record_usage, on_stream=on_stream,
                                              log_context={"task_id": task_id, "paper_id": ctx.paper_id, "use": "relevance" if card_key == "relevance" else "cards", "card": card_key},
                                              scopes=("paper", "profile") if card_key == "relevance" and profile else ("paper",)) as (deltas, _redact):
                    for content, thinking in deltas:
                        if content and on_first is not None:
                            on_first()
                            on_first = None
                        self._active(task_id, card_key, is_active)
                        if thinking:
                            safe = redact(thinking)
                            if safe:
                                add_thinking(safe)
                        for name, value in stream.fields(content or ""):
                            seen[name] = value
                            if translate:
                                continue
                            preview = preview_field(card_key, name, value, seen, ctx, maps, redact)
                            if preview is None:
                                continue
                            # Previews pass the same §2 numeric scrub as the
                            # final result: no unverified number reaches the UI.
                            preview = scrub_preview(card_key, name, preview, ctx, maps, lang)
                            if isinstance(preview, tuple):
                                for section, section_value in preview:
                                    self.store.event(task_id, "card_chunk", card=card_key,
                                                     section=section, value=section_value)
                            else:
                                self.store.event(task_id, "card_chunk", card=card_key,
                                                 section=name, value=preview)
                flush_thinking()
                parsed = json.loads(stream.buffer, object_pairs_hook=unique_object)
                if translate:
                    content = merge_translation(card_key, source_result["content"], parsed, maps)
                    content = recheck_translated(content, ctx, maps)
                    dropped_anchors, dropped_evidence = 0, 0
                else:
                    content, dropped_anchors, dropped_evidence = self.finish_content(
                        card_key, parsed, ctx, maps, profile, redact,
                    )
                content, numeric_drops = self.scrub_numbers(card_key, content, ctx, maps, lang)
                return dict(content=content, discarded_anchor_count=dropped_anchors,
                            dropped_evidence_count=dropped_evidence + numeric_drops)
            except (ValueError, ValidationError) as exc:
                flush_thinking()
                if isinstance(exc, NumericScrubError):
                    feedback = NUMERIC_FEEDBACK
                elif isinstance(exc, ValueError):
                    # Count/coverage feedback (module limit, hotspot sublayers)
                    # is actionable; schema ValidationErrors are too verbose.
                    feedback = str(exc)
                else:
                    feedback = None
                LOGGER.info("Card %s attempt %d invalid: %s", card_key, attempt, type(exc).__name__)
                continue
            except Problem:
                flush_thinking()
                raise
        raise Problem(502, "GUIDE_INVALID_OUTPUT", "模型多次返回无效的卡片，可手动重试", True)
