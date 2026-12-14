"""Coverage hints for figure hotspots, limited to explicitly named components.

Hotspot generation should not invent a required component list from arbitrary
label geometry.  The only requirements are figure labels whose text is
explicitly named in the figure title/caption; everything else is a soft hint.
Requirements are capped at the hotspot card's ten-module limit, and missing
coverage is logged rather than rejected so a valid figure can never fail the
coverage check or consume model retries.
"""

import html
import re
import unicodedata

MAX_HOTSPOT_MODULES = 10
MIN_HOTSPOT_MODULES = 2


def normalize_label(text):
    value = unicodedata.normalize("NFKC", html.unescape(text or ""))
    value = re.sub(r"[\u2010-\u2015\u2212]", "-", value).casefold()
    value = re.sub(r"[^0-9a-z\u4e00-\u9fff]+", " ", value)
    return " ".join(value.split())


def _nameable(phrase):
    """True for a real component name, not a bare generic word."""
    tokens = phrase.split()
    if len(tokens) >= 2:
        return True
    return any("\u4e00" <= character <= "\u9fff" for character in phrase)


def _named_in(phrase, text):
    if not phrase or not text:
        return False
    if any("\u4e00" <= character <= "\u9fff" for character in phrase):
        return phrase in text
    pattern = r"(?<![0-9a-z])" + re.escape(phrase) + r"(?![0-9a-z])"
    return re.search(pattern, text) is not None


def figure_hotspot_requirements(figure, block_by_id, sections=None):
    """Return ``(requirements, truncated_count)`` for one figure.

    A requirement is one figure label whose normalized text is a component
    name explicitly present in ``figure.label``/``figure.caption``.  Labels are
    never merged with their neighbours; vertical or crossing labels therefore
    stay independent.  At most ``MAX_HOTSPOT_MODULES`` requirements are kept.
    """
    source = normalize_label(" ".join(
        part for part in (figure.label, figure.caption) if part))
    by_phrase = {}
    for block_id in figure.label_block_ids:
        block = block_by_id.get(block_id)
        if block is None:
            continue
        phrase = normalize_label(block.markdown_latex)
        if not phrase or not _nameable(phrase) or not _named_in(phrase, source):
            continue
        requirement = by_phrase.setdefault(phrase, {
            "key": "", "phrase": phrase, "occurrences": [], "label_ids": [],
            "label_texts": [],
        })
        requirement["occurrences"].append([block_id])
        requirement["label_ids"].append(block_id)
        requirement["label_texts"].append(block.markdown_latex.strip())
    requirements = list(by_phrase.values())
    truncated = max(0, len(requirements) - MAX_HOTSPOT_MODULES)
    requirements = requirements[:MAX_HOTSPOT_MODULES]
    for index, requirement in enumerate(requirements, 1):
        requirement["key"] = f"group-{index}"
    return requirements, truncated


def minimum_hotspot_modules(requirements, stack_groups=0):
    # Never ask for more modules than the card can carry or than the
    # caption-named component count.
    return max(MIN_HOTSPOT_MODULES,
               min(MAX_HOTSPOT_MODULES, len(requirements)))


def uncovered_hotspot_requirements(modules, requirements):
    """Return caption-named components that no module's labels cover."""
    uncovered = []
    for requirement in requirements:
        covered = any(
            set(occurrence) <= set(module.get("label_block_ids") or ())
            for occurrence in requirement["occurrences"]
            for module in modules
        )
        if not covered:
            uncovered.append(requirement)
    return uncovered
