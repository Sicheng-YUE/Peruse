"""Persistent, byte-stable paper prefix plans (api-v02 §3.2).

The plan is computed once per ``(doc_version, provider, variant, model,
thinking)`` and stored verbatim in SQLite.  Every card, relevance, selection QA
and translation call reuses the stored text, so the same paper always sends the
same system message and the same user-message prefix.
"""

import hashlib
import json
from dataclasses import dataclass

from ..budget import estimate_tokens
from ..db import now
from ..guide_generation import prefix_layout
from ..schema import Problem
from .contract import PaperContext
from .prompts import card_suffix

PREFIX_SCHEMA = 2
CARD_OUTPUT_TOKENS = 6500
ASK_OUTPUT_TOKENS = 1200
TRANSLATION_OUTPUT_TOKENS = 6500
# Reserved headroom for schemas, profile snapshots, cell indexes and human
# selection context when no Structure is available yet (ask before cards).
DEFAULT_SUFFIX_RESERVE = 6000
ASK_SUFFIX_RESERVE = 4000
SAFETY_TOKENS = 512


@dataclass(frozen=True)
class PrefixPlan:
    key: str
    text: str
    applied: bool
    headings_only: list[str]
    prefix_sha256: str
    approx_tokens: int

    @property
    def summary(self) -> dict:
        return dict(applied=self.applied, headings_only=list(self.headings_only))


def plan_key(version, structure_version, choice, thinking_budget, headroom) -> str:
    """Key the plan by model/thinking AND the output+suffix budget it reserved.

    A later ``thinking_budget`` change (or the first call before Structure was
    published) must be able to compute a new plan instead of being stuck with
    a prefix that is too short for the card context.
    """
    value = [PREFIX_SCHEMA, version, structure_version, choice.provider, choice.variant,
             choice.model, choice.thinking, thinking_budget, headroom]
    return hashlib.sha256(json.dumps(value, separators=(",", ":")).encode()).hexdigest()


def build_prefix(doc, budget):
    """Whole source blocks when they fit, otherwise the retained core sections."""
    header, lines, kept, omitted = prefix_layout(doc)
    full = header + "".join(line for _, line in lines)
    if estimate_tokens(full) <= budget:
        return full, dict(applied=False, headings_only=[])
    sliced = header + "".join(line for _, line in kept)
    if estimate_tokens(sliced) > budget:
        raise Problem(422, "GUIDE_CONTEXT_LIMIT", "论文前缀超出该模型的上下文")
    return sliced, dict(applied=True, headings_only=omitted)


def needed_headroom(adapter, choice, context: PaperContext | None, thinking_budget=None) -> int:
    """Largest output + suffix budget across every paper-level call."""
    output = adapter.output_budget(choice, CARD_OUTPUT_TOKENS, reserve=thinking_budget)
    if context is None or context.structure is None:
        suffix_tokens = DEFAULT_SUFFIX_RESERVE
    else:
        sizes = []
        for key in ("blueprint", "claims", "modules", "symbols", "relevance"):
            sizes.append(estimate_tokens(card_suffix(context, key, "zh")))
        for figure in context.structure.figures:
            sizes.append(estimate_tokens(card_suffix(context, f"hotspots:{figure.figure_id}", "zh")))
        suffix_tokens = max(sizes) if sizes else DEFAULT_SUFFIX_RESERVE
    # Translation repeats an entire source card in the suffix, so it needs the
    # same room again; ask needs its own smaller output plus selection context.
    per_call = output + suffix_tokens
    translation = TRANSLATION_OUTPUT_TOKENS + suffix_tokens + output
    ask = ASK_OUTPUT_TOKENS + ASK_SUFFIX_RESERVE
    return max(per_call, translation, ask)


class PrefixPlanner:
    """Compute and persist PrefixPlan rows; safe to instantiate per service."""

    def __init__(self, store, adapter):
        self.store = store
        self.adapter = adapter

    def plan(self, snapshot, choice, context: PaperContext | None = None,
             thinking_budget=None) -> PrefixPlan:
        from .store import PrefixPlanRow

        doc_version = snapshot.version
        headroom = needed_headroom(self.adapter, choice, context, thinking_budget)
        structure_version = context.structure_version if context is not None else None
        key = plan_key(doc_version, structure_version, choice, thinking_budget, headroom)
        with self.store.write() as session:
            row = session.get(PrefixPlanRow, key)
            if row is not None:
                return self._from_row(row)
            model = self.adapter.model(choice)
            context_window = model.get("context_window") or 8192
            budget = context_window - headroom - SAFETY_TOKENS
            if budget <= 0:
                raise Problem(422, "GUIDE_CONTEXT_LIMIT", "论文前缀超出该模型的上下文")
            text, meta = build_prefix(snapshot.doc, budget)
            row = PrefixPlanRow(
                key=key, doc_version=doc_version, provider=choice.provider,
                variant=choice.variant, model=choice.model, thinking=choice.thinking,
                prefix=text,
                plan=dict(meta, prefix_sha256=hashlib.sha256(text.encode()).hexdigest(),
                          approx_tokens=estimate_tokens(text)),
                created_at=now(),
            )
            session.add(row)
            session.flush()
            return self._from_row(row)

    @staticmethod
    def _from_row(row) -> PrefixPlan:
        plan = row.plan
        return PrefixPlan(
            key=row.key, text=row.prefix, applied=bool(plan.get("applied")),
            headings_only=list(plan.get("headings_only") or []),
            prefix_sha256=plan.get("prefix_sha256") or hashlib.sha256(row.prefix.encode()).hexdigest(),
            approx_tokens=int(plan.get("approx_tokens") or 0),
        )
