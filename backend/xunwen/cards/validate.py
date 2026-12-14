"""Backend validation and degradation for model-generated cards (api-v02 §2–§7)."""

import copy
import hashlib
import logging
import math
import re
import unicodedata
from decimal import Decimal, InvalidOperation

from ..ask_selection import normalize_text
from .contract import PaperContext, build_maps
from .hotspots import (
    figure_hotspot_requirements, minimum_hotspot_modules, uncovered_hotspot_requirements,
)
from .schema import (
    BlueprintOut, CardItemOut, ClaimsOut, EvidenceOut, HotspotsOut, LimitationOut,
    ModulesOut, OUTPUT_SCHEMAS, RelevanceOut, StageOut, SymbolsOut, quota_order,
    split_card_key,
)

LOGGER = logging.getLogger(__name__)

# Python's \w includes CJK, so a digit glued to Chinese text ("高3.2个点")
# must use an explicit ASCII lookbehind instead of \w.  Thousands separators
# are removed by ``normalize_numbers`` first, so a comma after an integer is
# never part of a token ("500, 2048" -> 500, 2048; api-v02 §2 rule 2e).
NUM = re.compile(
    r"(?<![A-Za-z0-9_.%])"
    r"([-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?%?)"
    r"(?!\d)(?!\.\d)"
)
# "2.3 · 1019" is a flattened scientific notation; the trailing digits are not
# a value the user may treat as verified (api-v02 §1.4, v0.2 acceptance §9.2.5).
FLATTENED_SCIENTIFIC = re.compile(r"\d+(?:\.\d+)?\s*[·×xX]\s*10\d{1,3}")
# A ratio/increment written as "三成/两倍/百分之三十/三十点/一半" cannot be
# grounded in a number token, so the whole item is downgraded.  Counting words
# ("一次前向", "两次下采样", "二次函数") and a bare "点" are not quantities
# (api-v02 §2 rule 2e).
_EN_NUMBER = (
    "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen"
    "|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty"
    "|seventy|eighty|ninety|hundred|thousand|dozen|half|several|many|few"
)
CHINESE_QUANTITY = re.compile(
    r"(?:百分之[零一二三四五六七八九十百千万亿两几数点]+"
    r"|[一二三四五六七八九十百千万亿两几数]+(?:成|倍|番|个百分点)"
    r"|[一二三四五六七八九两几数]*[十百][一二三四五六七八九]*点"
    r"|(?:[二三四五六七八九十两]|[一二三四五六七八九十两]{2,})点[零一二三四五六七八九]+"
    r"|一半|两半|[几数][十个百千万亿]|数(?:十|百|千|万)"
    r"|\b(?:%s)(?:[- ](?:%s))*[- ]?(?:times|fold|percent|per\s?cent)\b)" % (_EN_NUMBER, _EN_NUMBER),
    re.IGNORECASE,
)
# Citation brackets and ISO dates are masked without a check.
MASKED = (
    re.compile(r"\[\d+(?:\s*[,–-]\s*\d+)*\]"),
    re.compile(r"\b(?:19|20)\d{2}-\d{2}(?:-\d{2})?\b"),
)
# Structural numbering (api-v02 §2 rule 2c): references to paper objects and
# ordinals are checked against the paper's own numbering, not as measurements.
REF = re.compile(
    r"(?P<en_obj>\b(?:Tables?|Tab\.?|Figures?|Figs?\.?|Equations?|Eqs?\.?|Algorithms?|Alg\.?"
    r"|Sections?|Secs?\.?|Page|Appendix|Appendices|App\.))\s*\(?"
    r"(?P<en_obj_n>[A-Z]\d*(?:\.\d+)+|[A-Z]?\d+(?:\.\d+)*)\)?(?!\.?\d)"
    r"|(?P<en_ord>\b(?:Stage|Step|Phase|Module|Block|Layer|Level|Branch|Part|Round"
    r"|Iteration|Head|Stream|Task)s?)\s*(?P<en_ord_n>\d+)(?!\.?\d)"
    r"|§\s*(?P<sec_n>\d+(?:\.\d+)*)"
    r"|第\s*(?P<cn_nth_n>\d+)\s*(?P<cn_nth>章|节|页|图|表|阶段|步|层|部分|轮|个模块|模块)"
    r"|(?P<cn_obj>表|图|公式|算法|阶段|步骤|模块)\s*\(?(?P<cn_obj_n>\d+(?:\.\d+)*)\)?(?!\.?\d)"
    r"|式\s*\((?P<cn_eq_n>\d+)\)"
    r"|(?<![A-Za-z0-9])[x×]\s?(?P<times_n>\d+)(?!\d|[.,]\d)"
    r"|(?<![A-Za-z0-9_.\-+])(?P<dim_n>[1-4])[dD](?![A-Za-z0-9])",
    re.IGNORECASE,
)
REF_KINDS = {
    "table": "table", "tab": "table", "表": "table",
    "figure": "figure", "fig": "figure", "图": "figure",
    "equation": "eq", "eq": "eq", "公式": "eq",
    "algorithm": "algorithm", "alg": "algorithm", "算法": "algorithm",
    "section": "section", "sec": "section", "章": "section", "节": "section",
    "page": "page", "页": "page",
    "阶段": "stage", "步": "step", "步骤": "step", "层": "layer", "部分": "part",
    "轮": "round", "模块": "module", "个模块": "module",
}
ORDINAL_KINDS = {
    "stage", "step", "phase", "module", "block", "layer", "level", "branch", "part",
    "round", "iteration", "head", "stream", "task",
}
# Only pure process ordinals may use the card's own numbering; Head/Layer/Level
# and friends often carry a parameter value (api-v02 §2 rule 2c).
SEQUENCE_KINDS = {"stage", "step", "phase", "module", "part"}
# "x2.5" / "Dice x0.9": a decimal after a standalone x is a measurement, not an
# identifier (api-v02 §2 rule 2e).
X_DECIMAL = re.compile(r"(?<![A-Za-z0-9_])[xX](?P<n>\d*\.\d+)(?!\d|\.\d)")
# Versioned / multi-segment model identifiers ("Qwen3.5-27B", "InternVL3.5-14B",
# "Gemma-4-31B-it", "GPT-5.4-mini", "gliner-pii-large-v1.0") keep their digits.
# Single-hyphen forms like "ResNet-50" remain subject to extract_numbers() grounding.
MODEL_IDENT = re.compile(
    r"(?<![A-Za-z0-9_.])"
    r"(?![xX]\d*\.\d+(?!\d|\.\d))"
    r"(?:"
    r"[A-Za-z][A-Za-z0-9_]*\d+\.\d+(?:-[A-Za-z0-9_.]+)*"
    r"|[A-Za-z]{2,}[A-Za-z0-9_]*(?:-[A-Za-z0-9_.]+){2,}"
    r")"
    r"(?![A-Za-z0-9_])"
)
# Additional hyphenated model names (e.g. "ResNet-50", "ViT-16", "Gemma-4-31B-it") skipped only
# when picking the primary metric display number from a text quote.
QUOTE_MODEL_NAME = re.compile(
    r"(?<![A-Za-z0-9_.])[A-Za-z]{2,}[A-Za-z0-9_]*(?:-[A-Za-z0-9_.]+)+(?![A-Za-z0-9_])"
)
IDENTIFIER = re.compile(r"[A-Za-z_][A-Za-z0-9_]*\d[A-Za-z0-9_]*")
RESIDUAL_DIGITS = re.compile(r"[\d.]*\d[\d.]*")
# A bare four-digit number is not automatically a year: "2000 个样本" and
# "1998 张图" are real quantities that must be checked.  Only explicit date,
# publication or citation contexts are masked (api-v02 §2 rule 2b).
YEAR = re.compile(r"(?<!\d)(?:19|20)\d{2}(?!\d)")
YEAR_BEFORE = re.compile(
    r"(?:published\s+(?:in|on)|copyright|©|et\s+al\.?,?)\s*$",
    re.IGNORECASE,
)
YEAR_AFTER = re.compile(r"^\s*(?:年|年度|-\d{2}(?:-\d{2})?)")
YEAR_PARENS = ("(", "（", "[")
YEAR_PARENS_END = (")", "）", "]", ";", "；")
AUTHOR_LIKE = re.compile(r"^[A-Za-z\u4e00-\u9fff][^\d]*$")


def _blank(value, start, end):
    return value[:start] + " " * (end - start) + value[end:]


def _mask_years(value):
    """Mask 1900–2099 only when the surrounding text marks an explicit date.

    Masking keeps the string length so token spans stay aligned.
    """
    for match in list(YEAR.finditer(value)):
        start, end = match.span()
        before = value[max(0, start - 40):start]
        after = value[end:end + 16]
        masked = bool(YEAR_BEFORE.search(before) or YEAR_AFTER.match(after))
        if not masked:
            left = before.rstrip()
            right = after.lstrip()
            if right.startswith(YEAR_PARENS_END):
                if left.endswith(YEAR_PARENS) and right.startswith(YEAR_PARENS_END[:3]):
                    masked = True
                else:
                    opening = max(before.rfind("("), before.rfind("（"))
                    inside = before[opening + 1:] if opening >= 0 else ""
                    # "(Smith, 2020)" / "(Author et al., 2020; Lee, 2021)" citation,
                    # but not "(warmup 500, 2048)" or "(Dice 0.9, 2000)".
                    if opening >= 0 and "," in inside:
                        segment = inside.rsplit(",", 1)[0].replace("；", ";").split(";")[-1].strip()
                        masked = bool(AUTHOR_LIKE.match(segment))
        if masked:
            value = _blank(value, start, end)
    return value


class Token:
    __slots__ = ("text", "start", "end", "kind", "number")

    def __init__(self, text, start, end, kind=None, number=None):
        self.text, self.start, self.end = text, start, end
        self.kind, self.number = kind, number

    def __repr__(self):
        return f"Token({self.text!r}, {self.kind!r}, {self.number!r})"


EN_REF_KINDS = {
    "table": "table", "tables": "table", "tab": "table",
    "figure": "figure", "figures": "figure", "fig": "figure", "figs": "figure",
    "equation": "eq", "equations": "eq", "eq": "eq", "eqs": "eq",
    "algorithm": "algorithm", "algorithms": "algorithm", "alg": "algorithm",
    "section": "section", "sections": "section", "sec": "section", "secs": "section",
    "page": "page", "appendix": "appendix", "appendices": "appendix", "app": "appendix",
}


def _ref_kind(match):
    if match.group("en_obj"):
        key = match.group("en_obj").casefold().rstrip(".")
        return EN_REF_KINDS[key], match.group("en_obj_n").upper()
    if match.group("en_ord"):
        key = match.group("en_ord").casefold()
        return (key[:-1] if key.endswith("s") else key), match.group("en_ord_n")
    if match.group("cn_nth"):
        return REF_KINDS[match.group("cn_nth")], match.group("cn_nth_n")
    if match.group("cn_obj"):
        return REF_KINDS[match.group("cn_obj")], match.group("cn_obj_n")
    if match.group("sec_n"):
        return "section", match.group("sec_n")
    if match.group("cn_eq_n"):
        return "eq", match.group("cn_eq_n")
    if match.group("dim_n"):
        return "dim", match.group("dim_n")
    return "times", match.group("times_n")


def analyze_numbers(text):
    """Split ``text`` into structural references, measurements and residue.

    Returns ``(normalized, refs, numbers, residual)``; spans index into
    ``normalized``.  ``residual`` holds digits that are neither a measurement,
    a structural reference, an exempt date/citation nor part of an
    identifier: they can never be treated as verified (api-v02 §2 rule 2e).
    """
    value = normalize_numbers(text)
    refs = []
    working = value
    for match in REF.finditer(value):
        kind, number = _ref_kind(match)
        refs.append(Token(match.group(0), match.start(), match.end(), kind, number))
        working = _blank(working, match.start(), match.end())
    for pattern in MASKED:
        for match in list(pattern.finditer(working)):
            working = _blank(working, match.start(), match.end())
    working = _mask_years(working)
    ident_tokens = []
    for match in list(MODEL_IDENT.finditer(working)):
        tok = match.group(0)
        if any(ch.isdigit() for ch in tok):
            ident_tokens.append(Token(tok, match.start(), match.end(), "ident"))
            working = _blank(working, match.start(), match.end())
    numbers = [Token(match.group(1), match.start(1), match.end(1))
               for match in NUM.finditer(working)]
    numbers += [Token(match.group("n"), match.start("n"), match.end("n"))
                for match in X_DECIMAL.finditer(working)]
    numbers.sort(key=lambda token: token.start)
    rest = working
    for token in numbers:
        rest = _blank(rest, token.start, token.end)
    residual = list(ident_tokens)
    for match in list(IDENTIFIER.finditer(rest)):
        residual.append(Token(match.group(0), match.start(), match.end(), "ident"))
        rest = _blank(rest, match.start(), match.end())
    residual += [Token(match.group(0), match.start(), match.end(), "residual")
                 for match in RESIDUAL_DIGITS.finditer(rest)]
    residual.sort(key=lambda token: token.start)
    return value, refs, numbers, residual


def extract_numbers(text):
    """Measurement tokens that must be grounded (api-v02 §2 rules 2/2d/2e)."""
    return [token.text for token in analyze_numbers(text)[2]]


def _parse_number(token):
    text = normalize_numbers(token).strip().replace(",", "")
    percent = text.endswith("%")
    text = text.rstrip("%")
    negative = text.startswith("-")
    try:
        value = Decimal(text.lstrip("+-"))
    except InvalidOperation:
        return None
    if not value.is_finite():
        return None
    return negative, value, percent


def _canon(value):
    return format(value, "f")


_SOURCE_CACHE = {}


def _source_numbers(haystack):
    cached = _SOURCE_CACHE.get(haystack)
    if cached is not None:
        return cached
    numbers = []
    normalized = normalize_numbers(haystack)
    tokens = [match.group(1) for match in NUM.finditer(normalized)]
    tokens += [match.group("n") for match in X_DECIMAL.finditer(normalized)]
    for token in tokens:
        parsed = _parse_number(token)
        if parsed is not None:
            numbers.append(parsed)
    if len(_SOURCE_CACHE) > 4096:
        _SOURCE_CACHE.clear()
    _SOURCE_CACHE[haystack] = numbers
    return numbers


def numbers_equivalent(token, source):
    """api-v02 §2 rule 2d: exact decimal value, no rounding, same precision."""
    left = _parse_number(token) if isinstance(token, str) else token
    right = _parse_number(source) if isinstance(source, str) else source
    if left is None or right is None:
        return False
    negative, value, percent = left
    source_negative, source_value, source_percent = right
    if negative and not source_negative:
        return False
    wanted = _canon(value)
    if wanted == _canon(source_value):
        return True
    if percent and not source_percent and _canon(value.scaleb(-2)) == _canon(source_value):
        return True
    if source_percent and not percent and _canon(source_value.scaleb(-2)) == wanted:
        return True
    return False


def contains_number(haystack, token):
    parsed = _parse_number(token)
    if parsed is None:
        return False
    return any(numbers_equivalent(parsed, source) for source in _source_numbers(haystack))


def number_grounded(token, sources):
    return any(contains_number(source, token) for source in sources if source)


def _paper_ref_index(maps):
    """(kind, number) pairs the paper itself uses, cached on ``maps``."""
    cached = maps.get("_ref_index")
    if cached is not None:
        return cached
    index = set()
    max_page = 0
    texts = []
    for block in maps["blocks"]:
        if block.role == "page_furniture":
            continue
        text = block.markdown_latex or ""
        texts.append(text)
        if block.page:
            max_page = max(max_page, block.page)
        for match in REF.finditer(normalize_numbers(text)):
            index.add(_ref_kind(match))
        if block.type == "heading":
            heading = re.match(r"^\s*#*\s*(\d+(?:\.\d+)*)\.?\s", text)
            if heading:
                index.add(("section", heading.group(1)))
        if block.type == "equation":
            for tag in re.findall(r"\\tag\{(\d+)\}|\((\d+)\)\s*\$*\s*$", text):
                number = next(value for value in tag if value)
                index.add(("eq", number))
    for section in maps["section_by_id"].values():
        if getattr(section, "number", None):
            index.add(("section", str(section.number)))
    for figure in maps["figure_by_id"].values():
        if getattr(figure, "number", None):
            index.add(("figure", str(figure.number).upper()))
    for table in maps["table_by_id"].values():
        if getattr(table, "number", None):
            index.add(("table", str(table.number).upper()))
    for equation in maps["equation_by_id"].values():
        if getattr(equation, "number", None):
            index.add(("eq", str(equation.number)))
    maps["_ref_index"] = index
    maps["_max_page"] = max_page
    maps["_paper_texts"] = tuple(texts)
    identifiers = set()
    cell_texts = [value for table, cell in maps["cell_by_id"].values()
                  for value in (cell.text, cell.recovered_text) if value]
    for text in (*texts, *cell_texts):
        norm = normalize_numbers(text)
        identifiers.update(IDENTIFIER.findall(norm))
        for m in MODEL_IDENT.finditer(norm):
            tok = m.group(0)
            if any(ch.isdigit() for ch in tok):
                identifiers.add(tok)
    maps["_identifiers"] = identifiers
    return index


def residue_grounded(token, maps):
    """api-v02 §2 rule 2e: only identifiers the paper itself uses are exempt."""
    _paper_ref_index(maps)
    if token.kind != "ident":
        return False
    idents = maps["_identifiers"]
    if token.text in idents:
        return True
    # Allow suffix-trimmed or variant model names present in paper (e.g. "Qwen3.5-27B" inside "Qwen3.5-27B-it")
    low = token.text.casefold()
    return any(low == cand.casefold() or low in cand.casefold() for cand in idents if len(cand) >= 4)


def _same_multiplier(number, sources):
    pattern = re.compile(r"(?<![A-Za-z0-9])[x×X]\s?" + re.escape(number) + r"(?!\d|[.,]\d)")
    return any(pattern.search(normalize_numbers(source)) for source in sources if source)


def ref_grounded(ref, maps, grounding=(), list_size=None):
    """api-v02 §2 rule 2c."""
    index = _paper_ref_index(maps)
    kind, number = ref.kind, ref.number
    if kind == "times":
        # Only the same xN/×N notation in this entry's own sources counts.
        return _same_multiplier(number, grounding)
    if (kind, number) in index:
        return True
    if kind == "page" and number.isdigit():
        return 1 <= int(number) <= maps["_max_page"]
    if (kind in SEQUENCE_KINDS and list_size and number.isdigit()
            and 1 <= int(number) <= list_size):
        return True
    return number_grounded(number, grounding)


SYNONYMS = (
    ("attention", "注意力"), ("encoder", "编码器"), ("decoder", "解码器"),
    ("multi-head", "多头"), ("multihead", "多头"), ("feed", "前馈"), ("forward", "前向"),
    ("norm", "归一化"), ("embedding", "嵌入"), ("input", "输入"), ("output", "输出"),
    ("linear", "线性"), ("masked", "掩码"), ("positional", "位置"), ("position", "位置"),
    ("point", "点"), ("cloud", "云"), ("patch", "补丁"), ("retrieval", "检索"),
    ("slice", "切片"), ("cross", "交叉"), ("prompt", "提示"), ("feature", "特征"),
    ("model", "模型"), ("training", "训练"), ("loss", "损失"), ("segmentation", "分割"),
)


def redacted(text, redact):
    return redact(text) if redact is not None else text


def scrub_strings(value, redact):
    if redact is None:
        return value
    if isinstance(value, str):
        return redact(value)
    if isinstance(value, list):
        return [scrub_strings(item, redact) for item in value]
    if isinstance(value, dict):
        return {key: scrub_strings(item, redact) for key, item in value.items()}
    return value


def normalize_numbers(text):
    text = unicodedata.normalize("NFKC", text or "")
    text = text.replace("\u2212", "-").replace("\u2013", "-").replace("\u2014", "-")
    return re.sub(r"(?<=\d),(?=\d{3}(?:\D|$))", "", text)


def first_number(text):
    for match in NUM.finditer(normalize_numbers(text)):
        return match.group(1)
    return None


def first_evidence_number(text):
    """Extract the primary metric number from a quote, skipping model/version identifiers and refs."""
    cleaned = QUOTE_MODEL_NAME.sub(lambda m: " " * len(m.group(0)), normalize_numbers(text))
    _, _, numbers, _ = analyze_numbers(cleaned)
    if numbers:
        return numbers[0].text
    return None


def token_set(text):
    value = unicodedata.normalize("NFKC", text or "").casefold()
    words = set(re.findall(r"[a-z0-9]+", value))
    for run in re.findall(r"[\u4e00-\u9fff]{2,}", value):
        words.add(run)
        words.update(run[index:index + 2] for index in range(len(run) - 1))
    return words


def title_supported(title, sources):
    left = token_set(title)
    right = set()
    for source in sources:
        right |= token_set(source)
    if left & right:
        return True
    for english, chinese in SYNONYMS:
        if (english in left and chinese in right) or (chinese in left and english in right):
            return True
    return False


def filter_anchors(anchors, maps, redact=None):
    valid = []
    seen = set()
    dropped = 0
    for anchor in anchors:
        if (not isinstance(anchor, str) or anchor not in maps["block_by_id"]
                or maps["block_by_id"][anchor].role == "page_furniture"
                or anchor in seen or (redact is not None and redact(anchor) != anchor)):
            dropped += 1
            continue
        seen.add(anchor)
        valid.append(anchor)
    valid.sort(key=lambda anchor: maps["order"][anchor])
    return valid, dropped


def verify_text(text, anchors, allowed_texts, maps):
    if FLATTENED_SCIENTIFIC.search(normalize_numbers(text)):
        return "unverified"
    if CHINESE_QUANTITY.search(text):
        return "unverified"
    if not anchors:
        return "unverified"
    _value, refs, numbers, residual = analyze_numbers(text)
    if any(not residue_grounded(token, maps) for token in residual):
        return "unverified"
    sources = [maps["block_by_id"][anchor].markdown_latex for anchor in anchors]
    sources.extend(allowed_texts)
    for ref in refs:
        if not ref_grounded(ref, maps, sources):
            return "unverified"
    if not numbers:
        return "anchored"
    for token in numbers:
        if not number_grounded(token.text, sources):
            return "unverified"
    return "verified"


def build_item(raw: CardItemOut, maps, *, track, path, allowed_texts=(), redact=None, emphasis=None):
    anchors, dropped = filter_anchors(raw.anchors, maps, redact)
    text = redacted(raw.text.strip(), redact)
    if not text:
        raise ValueError("Empty item text")
    verification = verify_text(text, anchors, allowed_texts, maps)
    value = emphasis if emphasis is not None else raw.emphasis
    reason = (raw.emphasis_reason or "").strip() or None
    if track == "personal":
        # Orange is reserved for paper-fact cards; personal relevance must not
        # spend the innovation quota or render as a source emphasis.
        value, reason = "none", None
    if value != "none" and reason is None:
        value = "none"
    if value == "none":
        reason = None
    return {
        "id": path, "text": text, "track": track, "anchors": anchors,
        "verification": verification, "emphasis": value, "emphasis_reason": reason,
    }, dropped


def _quoted_matches_cell(quoted, wanted, candidate):
    """api-v02 §6.3.1: equal, or a substring whose every number is in the cell."""
    have = normalize_text(candidate)
    if not wanted or not have:
        return False
    if wanted == have:
        return True
    if wanted not in have:
        return False
    quoted_numbers = _source_numbers(quoted)
    return bool(quoted_numbers) and _numbers_within(quoted_numbers, candidate)


def _numbers_within(numbers, source):
    """Every number must equal one in ``source`` (a substring can cut "0.7078" to "0.70")."""
    available = _source_numbers(source)
    return all(any(numbers_equivalent(number, other) for other in available)
               for number in numbers)


def resolve_evidence(raw: EvidenceOut, ctx: PaperContext, maps):
    """Return a ResolvedEvidence dict, or None when the evidence is not trusted."""
    structure = ctx.structure
    if structure is None:
        return None
    if raw.kind == "cell":
        if not raw.cell_id or raw.quoted is None:
            return None
        entry = maps["cell_by_id"].get(raw.cell_id)
        if entry is None:
            return None
        table, cell = entry
        if table.grid is None or table.grid.confidence != "high":
            return None
        if cell.exponent_flattened and cell.value is None:
            return None
        quoted = raw.quoted.strip()
        wanted = normalize_text(quoted)
        candidates = [cell.text] + ([cell.recovered_text] if cell.recovered_text else [])
        if not any(_quoted_matches_cell(quoted, wanted, candidate) for candidate in candidates):
            return None
        block = maps["block_by_id"].get(table.block_id)
        bbox = cell.bbox or (block.bbox if block is not None else None) or table.bbox
        return {
            "kind": "cell", "cell_id": cell.cell_id, "quoted": quoted, "ok": True,
            "display": cell.recovered_text or cell.text, "value": cell.value,
            "table_id": table.table_id, "row_header": cell.row_header,
            "col_header": cell.col_header, "page": table.page, "bbox": bbox,
        }
    if not raw.block_id or raw.quote is None:
        return None
    quote = raw.quote.strip()
    if not quote or len(quote) > 300:
        return None
    if len(quote) < 8 and first_number(quote) is None:
        return None
    block = maps["block_by_id"].get(raw.block_id)
    if block is None:
        return None
    normalized_quote = normalize_text(quote)
    if not normalized_quote or normalized_quote not in normalize_text(block.markdown_latex):
        return None
    if not _numbers_within(_source_numbers(quote), block.markdown_latex):
        return None
    token = first_evidence_number(quote)
    try:
        value = float(token.rstrip("%").replace(",", "")) if token is not None else None
    except ValueError:
        value = None
    return {
        "kind": "text", "block_id": block.block_id, "quote": quote, "ok": True,
        "display": token if token is not None else quote, "value": value,
        "page": block.page, "bbox": block.bbox,
    }


def evidence_allowed_texts(resolved):
    if not resolved:
        return ()
    if resolved.get("kind") == "cell":
        # The model's ``quoted`` is echoed only; grounding is server cell text.
        values = [resolved.get("display")]
    else:
        values = [resolved.get("quote"), resolved.get("display")]
    return tuple(value for value in values if isinstance(value, str))


def resolve_key_metric(raw, ctx, maps):
    if raw is None:
        return None, 0
    resolved = resolve_evidence(raw.evidence, ctx, maps)
    if resolved is None:
        return None, 1
    return {"label": raw.label.strip(), "evidence": resolved}, 0


def _build_stage(raw, ctx, maps, path, redact, track="source"):
    dropped_anchors = 0
    metric, dropped_evidence = resolve_key_metric(raw.key_metric, ctx, maps)
    allowed = evidence_allowed_texts(metric["evidence"]) if metric else ()
    sentence, dropped = build_item(raw.sentence, maps, track=track, path=f"{path}.sentence",
                                   allowed_texts=allowed, redact=redact)
    dropped_anchors += dropped
    return {"sentence": sentence, "key_metric": metric}, dropped_anchors, dropped_evidence


def _hero(ctx, raw_hero):
    candidates = sorted(ctx.structure.figures, key=lambda figure: (-figure.hero_score, figure.figure_id))
    candidate_ids = [figure.figure_id for figure in candidates[:3]]
    if raw_hero in candidate_ids:
        return raw_hero
    return ctx.structure.hero_figure_id


def _build_limitation(raw, ctx, maps, path, redact):
    dropped_anchors = 0
    stage, dropped, dropped_evidence = _build_stage(raw, ctx, maps, path, redact)
    dropped_anchors += dropped
    items = []
    for index, item in enumerate(raw.items[:4], 1):
        basis = item.basis
        forced = "caution" if basis == "inferred" else None
        built, dropped = build_item(item, maps, track="source", path=f"{path}.items.{index}",
                                    redact=redact, emphasis=forced)
        dropped_anchors += dropped
        if basis == "inferred":
            built["emphasis"] = "caution"
            built["emphasis_reason"] = built["emphasis_reason"] or "推断"
        built["basis"] = basis
        items.append(built)
    stage["items"] = items
    return stage, dropped_anchors, dropped_evidence


def validate_blueprint(raw: BlueprintOut, ctx, maps, redact=None):
    dropped_anchors = 0
    dropped_evidence = 0
    hero = _hero(ctx, raw.hero_figure_id)
    tldr, dropped = build_item(raw.tldr, maps, track="source", path="blueprint.tldr", redact=redact)
    dropped_anchors += dropped
    content = {"tldr": tldr, "hero_figure_id": hero}
    for name in ("problem", "method", "result"):
        stage, dropped, lost = _build_stage(getattr(raw, name), ctx, maps,
                                            f"blueprint.{name}", redact)
        dropped_anchors += dropped
        dropped_evidence += lost
        content[name] = stage
    stage, dropped, lost = _build_limitation(raw.limitation, ctx, maps,
                                             "blueprint.limitation", redact)
    dropped_anchors += dropped
    dropped_evidence += lost
    content["limitation"] = stage
    return content, dropped_anchors, dropped_evidence


ABLATION_ROLE = re.compile(r"\bw/o\b|\bwithout\b|ablation|去掉|移除", re.I)
OURS_ROLE = re.compile(r"\bours\b|full model|proposed|本文|完整模型", re.I)


def _header_tokens(header):
    return [token for token in re.split(r"[^A-Za-z0-9]+", header or "") if len(token) >= 2]


def _mentioned_headers(text, cells):
    mentioned = set()
    for cell in cells:
        if cell.is_header or not cell.col_header:
            continue
        header = cell.col_header
        if any(re.search(r"(?<![A-Za-z0-9])" + re.escape(token) + r"(?![A-Za-z0-9])",
                         text, re.I) for token in _header_tokens(header)):
            mentioned.add(header)
    return mentioned


def _role_for_row(row_header):
    if OURS_ROLE.search(row_header or ""):
        return "ours"
    if ABLATION_ROLE.search(row_header or ""):
        return "ablation"
    return "baseline"


def _complete_ablation_metrics(claim, comparisons, ctx, maps):
    """Attach sibling metric cells that the claim text explicitly names.

    An ablation claim may name several metrics, but the model may quote only
    one column.  The values of the other named columns are in the same table
    rows, so grounding them is a repair, not a new model statement.  If
    no cell can be found the claim is marked unverified by the caller.
    """
    if not any(comparison["role"] == "ablation" for comparison in comparisons):
        return 0, False
    tables = {comparison["_table"] for comparison in comparisons if comparison.get("_table")}
    if len(tables) != 1:
        return 0, False
    table = maps["table_by_id"].get(next(iter(tables)))
    if table is None or table.grid is None:
        return 0, False
    used_rows = {comparison["resolved"].get("row_header") for comparison in comparisons
                 if comparison.get("resolved")}
    used_rows.discard(None)
    used_headers = {comparison["resolved"].get("col_header") for comparison in comparisons
                    if comparison.get("resolved")}
    used_headers.discard(None)
    if not used_rows:
        return 0, False
    text = " ".join(part for part in (
        claim.claim.text, claim.metric.name if claim.metric is not None else "") if part)
    mentioned = _mentioned_headers(text, table.grid.cells)
    missing = mentioned - used_headers
    if not missing:
        return 0, False
    existing = {comparison["evidence"].get("cell_id") for comparison in comparisons
                if comparison["evidence"].get("kind") == "cell"}
    added = 0
    unresolved = False
    for header in sorted(missing):
        candidates = [cell for cell in table.grid.cells
                      if not cell.is_header and cell.col_header == header
                      and cell.row_header in used_rows and cell.value is not None]
        if not candidates:
            unresolved = True
            continue
        for cell in candidates:
            if cell.cell_id in existing or len(comparisons) >= 12:
                continue
            evidence = {"kind": "cell", "cell_id": cell.cell_id,
                        "quoted": (cell.recovered_text or cell.text).strip()}
            resolved = resolve_evidence(EvidenceOut(**evidence), ctx, maps)
            if resolved is None:
                unresolved = True
                continue
            comparisons.append({
                "role": _role_for_row(cell.row_header),
                "label": (cell.row_header or cell.text).strip(),
                "evidence": evidence, "resolved": resolved,
                "_col": resolved.get("col_header"), "_table": resolved.get("table_id"),
            })
            existing.add(cell.cell_id)
            added += 1
    return added, unresolved


def validate_claims(raw: ClaimsOut, ctx, maps, redact=None):
    dropped_anchors = 0
    dropped_evidence = 0
    claims = []
    for index, claim in enumerate(raw.claims, 1):
        comparisons = []
        resolved_list = []
        for position, comparison in enumerate(claim.comparisons, 1):
            resolved = resolve_evidence(comparison.evidence, ctx, maps)
            if resolved is None:
                dropped_evidence += 1
                continue
            label = resolved.get("row_header") or comparison.label.strip()
            comparisons.append({
                "role": comparison.role, "label": label, "evidence": comparison.evidence.model_dump(exclude_none=True),
                "resolved": resolved, "_col": resolved.get("col_header"), "_table": resolved.get("table_id"),
            })
            resolved_list.append(resolved)
        added, unresolved = _complete_ablation_metrics(claim, comparisons, ctx, maps)
        if added:
            resolved_list = [comparison["resolved"] for comparison in comparisons]
        allowed = [text for resolved in resolved_list for text in evidence_allowed_texts(resolved)]
        item, dropped = build_item(claim.claim, maps, track="source", path=f"claims.{index}.claim",
                                   allowed_texts=allowed, redact=redact)
        dropped_anchors += dropped
        if not comparisons or unresolved:
            item["verification"] = "unverified"
        bars = (
            len(comparisons) >= 2
            and all(comparison["evidence"].get("kind") == "cell" for comparison in comparisons)
            and len({comparison["_table"] for comparison in comparisons}) == 1
            and len({comparison["_col"] for comparison in comparisons}) == 1
            and all(comparison["resolved"].get("value") is not None for comparison in comparisons)
        )
        for comparison in comparisons:
            comparison.pop("_col", None)
            comparison.pop("_table", None)
        metric = claim.metric.model_dump() if claim.metric is not None else None
        claims.append({"id": f"claims.{index}", "claim": item, "metric": metric,
                       "comparisons": comparisons, "bars": bars})
    return {"claims": claims}, dropped_anchors, dropped_evidence


def _area(box):
    return max(0.0, box[2] - box[0]) * max(0.0, box[3] - box[1])


def _intersection(a, b):
    return max(0.0, min(a[2], b[2]) - max(a[0], b[0])) * max(0.0, min(a[3], b[3]) - max(a[1], b[1]))


def _union(boxes):
    return (min(box[0] for box in boxes), min(box[1] for box in boxes),
            max(box[2] for box in boxes), max(box[3] for box in boxes))


def _clip(box, frame):
    clipped = (max(box[0], frame[0]), max(box[1], frame[1]),
               min(box[2], frame[2]), min(box[3], frame[3]))
    return clipped if _area(clipped) > 0 else None


def _iou(a, b):
    intersection = _intersection(a, b)
    if intersection <= 0:
        return 0.0
    return intersection / (_area(a) + _area(b) - intersection)


def hotspot_region(label_ids, figure, maps):
    if figure.bbox is None or figure.crop is None:
        return None
    boxes = [maps["block_by_id"][block_id].bbox for block_id in label_ids
             if block_id in maps["block_by_id"] and maps["block_by_id"][block_id].bbox is not None]
    if not boxes:
        return None
    frame = figure.bbox
    union = _union(boxes)
    expanded = (union[0] - 0.01, union[1] - 0.01, union[2] + 0.01, union[3] + 0.01)
    clipped = _clip(expanded, frame)
    if clipped is None:
        return None
    if _area(clipped) > 0.60 * _area(frame):
        return None
    region = figure.crop.region
    width = region[2] - region[0]
    height = region[3] - region[1]
    if width <= 0 or height <= 0:
        return None
    normalized = ((clipped[0] - region[0]) / width, (clipped[1] - region[1]) / height,
                  (clipped[2] - region[0]) / width, (clipped[3] - region[1]) / height)
    normalized = (max(0.0, normalized[0]), max(0.0, normalized[1]),
                  min(1.0, normalized[2]), min(1.0, normalized[3]))
    if _area(normalized) <= 0:
        return None
    return normalized


def validate_hotspots(raw: HotspotsOut, figure_id: str, ctx, maps, redact=None):
    dropped_anchors = 0
    dropped_evidence = 0
    figure = maps["figure_by_id"].get(figure_id)
    if figure is None:
        raise ValueError("Unknown figure")
    allowed_labels = set(figure.label_block_ids)
    kept_regions = []
    modules = []
    seen_ids = set()
    for index, module in enumerate(raw.modules[:10], 1):
        labels = list(dict.fromkeys(label for label in module.label_block_ids if label in allowed_labels))
        equations = [equation for equation in dict.fromkeys(module.equation_ids)
                     if equation in maps["equation_by_id"]]
        anchors = [anchor for anchor in module.summary.anchors
                   if anchor in maps["block_by_id"] and maps["block_by_id"][anchor].role != "page_furniture"]
        source_texts = [maps["block_by_id"][label].markdown_latex for label in labels]
        source_texts += [maps["block_by_id"][anchor].markdown_latex for anchor in anchors]
        summary, dropped = build_item(module.summary, maps, track="source",
                                      path=f"hotspots.{figure_id}.modules.{index}.summary", redact=redact)
        dropped_anchors += dropped
        if not title_supported(module.title, source_texts):
            summary["verification"] = "unverified"
        region = hotspot_region(labels, figure, maps)
        if region is not None and any(_iou(region, kept) > 0.5 for kept in kept_regions):
            region = None
        if region is not None:
            kept_regions.append(region)
        module_id = module.id or f"hm-{index}"
        if module_id in seen_ids:
            module_id = f"hm-{index}"
        seen_ids.add(module_id)
        modules.append({
            "id": module_id,
            "title": redacted(module.title.strip(), redact),
            "label_block_ids": labels,
            "summary": summary,
            "inputs": redacted(module.inputs, redact) if module.inputs else None,
            "outputs": redacted(module.outputs, redact) if module.outputs else None,
            "equation_ids": equations,
            "module_node_id": module.module_node_id,
            "region": region,
            "geometry": "labels" if region is not None else "none",
        })
    requirements, truncated = figure_hotspot_requirements(figure, maps["block_by_id"])
    minimum = minimum_hotspot_modules(requirements)
    missing = uncovered_hotspot_requirements(modules, requirements)
    # Coverage is a hint, never a rejection: a figure must be able to render
    # whatever the model returned without burning retries on an unsatisfiable
    # check.  Log the downgrade for diagnostics instead.
    if len(modules) < minimum or missing or truncated:
        LOGGER.info(
            "Hotspot coverage downgraded figure=%s modules=%d minimum=%d missing=%s truncated=%d",
            figure_id, len(modules), minimum,
            [requirement["phrase"] for requirement in missing], truncated)
    return {"figure_id": figure_id, "modules": modules}, dropped_anchors, dropped_evidence


def _reachable(edges, start, goal):
    stack = [start]
    seen = set()
    while stack:
        node = stack.pop()
        if node == goal:
            return True
        if node in seen:
            continue
        seen.add(node)
        stack.extend(target for source, target in edges if source == node)
    return False


def _components(nodes, edges):
    adjacency = {node: set() for node in nodes}
    for source, target in edges:
        adjacency[source].add(target)
        adjacency[target].add(source)
    seen = set()
    groups = []
    for node in nodes:
        if node in seen:
            continue
        stack = [node]
        group = []
        seen.add(node)
        while stack:
            current = stack.pop()
            group.append(current)
            for other in adjacency[current]:
                if other not in seen:
                    seen.add(other)
                    stack.append(other)
        groups.append(group)
    return groups


MODULE_NODE_LIMIT = 5


def validate_modules(raw: ModulesOut, ctx, maps, redact=None):
    dropped_anchors = 0
    dropped_evidence = 0
    original_nodes = len(raw.nodes)
    original_edges = len(raw.edges)
    if original_nodes > MODULE_NODE_LIMIT:
        raise ValueError(
            f"Module graph has {original_nodes} nodes; at most {MODULE_NODE_LIMIT} are allowed "
            "(v0.2 §9.1 requires 4-5 method modules). Merge adjacent stages instead of listing "
            "every sublayer as a separate node.")
    nodes = []
    seen = set()
    for index, node in enumerate(raw.nodes, 1):
        if node.id in seen:
            continue
        seen.add(node.id)
        mechanism, dropped = build_item(node.mechanism, maps, track="source",
                                        path=f"modules.nodes.{index}.mechanism", redact=redact)
        dropped_anchors += dropped
        nodes.append({
            "id": node.id, "title": redacted(node.title.strip(), redact),
            "title_en": redacted(node.title_en, redact) if node.title_en else None,
            "inputs": redacted(node.inputs, redact) if node.inputs else None,
            "outputs": redacted(node.outputs, redact) if node.outputs else None,
            "mechanism": mechanism,
            "equation_ids": [equation for equation in dict.fromkeys(node.equation_ids)
                             if equation in maps["equation_by_id"]],
            "repeat": node.repeat,
        })
    if len(nodes) < 2:
        raise ValueError("Too few module nodes")
    node_ids = [node["id"] for node in nodes]
    kept_edges = []
    edge_keys = set()
    for edge in raw.edges:
        source, target = edge.from_, edge.to
        if source not in seen or target not in seen or source == target:
            continue
        if (source, target) in edge_keys:
            continue
        if _reachable([(item["from"], item["to"]) for item in kept_edges], target, source):
            continue
        edge_keys.add((source, target))
        kept_edges.append({"from": source, "to": target, "label": edge.label})
    groups = _components(node_ids, [(edge["from"], edge["to"]) for edge in kept_edges])
    if groups:
        keep = max(groups, key=lambda group: (len(group), -node_ids.index(group[0])))
        keep_set = set(keep)
        nodes = [node for node in nodes if node["id"] in keep_set]
        kept_edges = [edge for edge in kept_edges
                      if edge["from"] in keep_set and edge["to"] in keep_set]
    if len(nodes) < 2:
        raise ValueError("Module graph has no connected component with two nodes")
    if len(nodes) < original_nodes or len(kept_edges) < original_edges:
        LOGGER.info("Module graph dropped %d nodes and %d edges",
                    original_nodes - len(nodes), original_edges - len(kept_edges))
    return {"nodes": nodes, "edges": kept_edges}, dropped_anchors, dropped_evidence


def flat_latex(value):
    return re.sub(r"[_^{}\\\s]", "", value or "").casefold()


def _flat_in_text(flat, text):
    """Token-bounded match so a one-letter symbol does not match any word."""
    if not flat:
        return False
    value = re.sub(r"\s+", "", text.casefold())
    pattern = r"(?<![a-z0-9])" + re.escape(flat.casefold()) + r"(?![a-z0-9])"
    return re.search(pattern, value) is not None


def validate_symbols(raw: SymbolsOut, ctx, maps, redact=None):
    dropped_anchors = 0
    dropped_evidence = 0
    symbols = []
    seen = set()
    for index, symbol in enumerate(raw.symbols, 1):
        block = maps["block_by_id"].get(symbol.defined_in)
        if block is None or block.role in {"page_furniture", "figure_label"}:
            dropped_evidence += 1
            continue
        latex = symbol.latex.strip()
        flat = flat_latex(latex)
        if not flat:
            dropped_evidence += 1
            continue
        matched = None
        exact = False
        normalized_latex = re.sub(r"\s+", "", latex).casefold()
        for candidate in ctx.structure.symbol_candidates:
            if flat_latex(candidate.latex) == flat or candidate.flat.casefold() == flat:
                matched = candidate
                exact = re.sub(r"\s+", "", candidate.latex).casefold() == normalized_latex
                break
        in_block = _flat_in_text(flat, block.markdown_latex)
        if matched is None and not in_block:
            dropped_evidence += 1
            continue
        key = flat
        if key in seen:
            continue
        seen.add(key)
        meaning, dropped = build_item(symbol.meaning, maps, track="source",
                                      path=f"symbols.symbols.{index}.meaning", redact=redact)
        dropped_anchors += dropped
        if not exact:
            meaning["verification"] = "anchored" if meaning["verification"] == "verified" else meaning["verification"]
        symbols.append({
            "id": "symbol-" + hashlib.sha1(flat.encode("utf-8")).hexdigest()[:12],
            "latex": latex,
            "symbol_id": matched.symbol_id if matched is not None else None,
            "name": redacted(symbol.name.strip(), redact), "meaning": meaning,
            "shape": symbol.shape, "defined_in": block.block_id,
        })
        if len(symbols) >= 40:
            break
    return {"symbols": symbols}, dropped_anchors, dropped_evidence


def _build_relevance_units(raw_units, ctx, maps, redact=None):
    heat = [section for section in ctx.structure.sections if section.heat_unit]
    heat_ids = {section.section_id for section in heat}
    units = []
    seen = set()
    dropped_anchors = 0
    for unit in raw_units:
        if unit.section_id not in heat_ids or unit.section_id in seen:
            continue
        seen.add(unit.section_id)
        reason = None
        if unit.reason is not None:
            reason, dropped = build_item(unit.reason, maps, track="personal",
                                         path=f"relevance.units.{unit.section_id}.reason", redact=redact)
            dropped_anchors += dropped
        units.append({"section_id": unit.section_id, "level": unit.level, "reason": reason})
    order = {section.section_id: index for index, section in enumerate(heat)}
    units.sort(key=lambda unit: order[unit["section_id"]])
    for section in heat:
        if section.section_id not in seen:
            units.append({"section_id": section.section_id, "level": "unrated", "reason": None})
    return units, dropped_anchors


def validate_relevance(raw: RelevanceOut, ctx, maps, profile, redact=None):
    units, dropped_anchors = _build_relevance_units(raw.units, ctx, maps, redact)
    summary = None
    if raw.summary is not None:
        summary, dropped = build_item(raw.summary, maps, track="personal",
                                      path="relevance.summary", redact=redact)
        dropped_anchors += dropped
    content = {"basis": "profile", "profile_name": profile["name"] if profile else None,
               "summary": summary, "units": units}
    return content, dropped_anchors, 0


def _heat_section(block, heat_ids):
    if block.block_id in heat_ids:
        return block.block_id
    for key in reversed(block.section_path):
        if key in heat_ids:
            return key
    return None


def _walk_items(value):
    if isinstance(value, dict):
        if {"text", "anchors", "track", "emphasis"} <= value.keys():
            yield value
        for item in value.values():
            yield from _walk_items(item)
    elif isinstance(value, list):
        for item in value:
            yield from _walk_items(item)


def _reason_item(text, count, section_id):
    return {
        "id": f"relevance.units.{section_id}.reason", "text": text,
        "track": "source", "anchors": [],
        "verification": "anchored" if count else "unverified",
        "emphasis": "none", "emphasis_reason": None,
    }


def _claim_items(source_contents):
    """CardItem objects of the claims card, if the caller supplied one."""
    for content in source_contents:
        claims = content.get("claims") if isinstance(content, dict) else None
        if not isinstance(claims, list):
            continue
        for claim in claims:
            item = claim.get("claim") if isinstance(claim, dict) else None
            if isinstance(item, dict) and isinstance(item.get("anchors"), list):
                yield item


def generic_relevance(ctx, source_contents, lang):
    """Pure-computation fallback (api-v02 §7.1): generic, else length."""
    structure = ctx.structure
    heat = [section for section in structure.sections if section.heat_unit]
    if not source_contents:
        return {
            "basis": "length", "profile_name": None, "summary": None,
            "units": [{"section_id": section.section_id, "level": "unrated", "reason": None}
                      for section in heat],
        }
    heat_ids = {section.section_id for section in heat}
    blocks = {block.block_id: block for block in ctx.doc.blocks}
    counts = {section.section_id: 0 for section in heat}
    for content in source_contents:
        for item in _walk_items(content):
            for anchor in item.get("anchors") or []:
                block = blocks.get(anchor)
                if block is None:
                    continue
                section_id = _heat_section(block, heat_ids)
                if section_id is not None:
                    counts[section_id] += 1
    scores = {section.section_id: counts[section.section_id] / max(1, section.block_count)
              for section in heat}
    ranked = sorted(heat, key=lambda section: (-scores[section.section_id], -section.block_count))
    total = len(ranked)
    if total == 1:
        must = 1
        skip = 0
    elif total == 2:
        must = 1
        skip = 1
    else:
        must = max(1, math.ceil(total * 0.3))
        skip = max(1, math.floor(total * 0.3))
    levels = {}
    for index, section in enumerate(ranked):
        if index < must:
            levels[section.section_id] = "must"
        elif index >= total - skip:
            levels[section.section_id] = "skip"
        else:
            levels[section.section_id] = "skim"
    # The ranking above divides by section length, which systematically pushes
    # long Results chapters down.  The claims card is the paper's own statement
    # of its key points, so the heat unit carrying the most claims evidence is
    # must-read even when the length-normalised score is not in the top 30%
    # (v0.2 §9.2.8 requires §6 Results to be must).
    claim_counts = {section.section_id: 0 for section in heat}
    for item in _claim_items(source_contents):
        for anchor in item.get("anchors") or []:
            block = blocks.get(anchor)
            if block is None:
                continue
            section_id = _heat_section(block, heat_ids)
            if section_id is not None:
                claim_counts[section_id] += 1
    top_claims = max(claim_counts.values(), default=0)
    if top_claims >= 2:
        for section_id, count in claim_counts.items():
            if count == top_claims:
                levels[section_id] = "must"
    units = []
    for section in heat:
        count = counts[section.section_id]
        if lang == "zh":
            text = f"本文要点有 {count} 处出自此节"
        else:
            text = f"{count} key point(s) of this paper come from this section"
        units.append({"section_id": section.section_id, "level": levels[section.section_id],
                      "reason": _reason_item(text, count, section.section_id)})
    return {"basis": "generic", "profile_name": None, "summary": None, "units": units}


def _block_lookup(ctx, block_id):
    for block in ctx.doc.blocks:
        if block.block_id == block_id:
            return block
    return None


def apply_emphasis_quota(results):
    """Enforce at most two innovations across every source card, in stable order.

    ``results`` maps card key to content; returns a new mapping with the quota
    applied.  The canonical order is blueprint, claims, hotspots, modules,
    symbols, then figure id, independent of completion order.
    """
    remaining = 2
    output = {}
    for key in sorted(results, key=quota_order):
        content = copy.deepcopy(results[key])
        for item in _walk_items(content):
            if item.get("emphasis") == "innovation":
                if remaining > 0:
                    remaining -= 1
                else:
                    item["emphasis"] = "none"
                    item["emphasis_reason"] = None
        output[key] = content
    return output


def walk_card_items(value):
    return _walk_items(value)


# ---------------------------------------------------------------------------
# Streaming previews and translation overlays


def preview_field(card_key, name, value, seen, ctx, maps, redact=None):
    """Return a sanitized top-level field for ``card_chunk``, or None to skip.

    Anchors are already filtered here; numeric verification is recomputed by the
    final validation.  Modules wait for their edges so a partial graph is never
    presented as the final DAG.
    """
    base, figure_id = split_card_key(card_key)
    try:
        if base == "blueprint":
            if name == "tldr":
                raw = CardItemOut.model_validate(value)
                item, _ = build_item(raw, maps, track="source", path="blueprint.tldr", redact=redact)
                return item
            if name in ("problem", "method", "result"):
                raw = StageOut.model_validate(value)
                stage, _dropped, _lost = _build_stage(raw, ctx, maps,
                                                      f"blueprint.{name}", redact)
                return stage
            if name == "limitation":
                raw = LimitationOut.model_validate(value)
                stage, _dropped, _lost = _build_limitation(raw, ctx, maps,
                                                           "blueprint.limitation", redact)
                return stage
            if name == "hero_figure_id":
                return _hero(ctx, value if isinstance(value, str) else None)
        if base == "claims" and name == "claims":
            raw = ClaimsOut.model_validate({"claims": value})
            return validate_claims(raw, ctx, maps, redact)[0]
        if base == "hotspots" and name == "modules":
            raw = HotspotsOut.model_validate({"modules": value})
            return validate_hotspots(raw, figure_id, ctx, maps, redact)[0]
        if base == "modules" and name == "edges":
            if "nodes" not in seen:
                return None
            raw = ModulesOut.model_validate({"nodes": seen["nodes"], "edges": value})
            content = validate_modules(raw, ctx, maps, redact)[0]
            return (("nodes", content["nodes"]), ("edges", content["edges"]))
        if base == "symbols" and name == "symbols":
            raw = SymbolsOut.model_validate({"symbols": value})
            return validate_symbols(raw, ctx, maps, redact)[0]
        if base == "relevance":
            if name == "summary":
                if value is None:
                    return None
                raw = CardItemOut.model_validate(value)
                item, _ = build_item(raw, maps, track="personal", path="relevance.summary", redact=redact)
                return item
            if name == "units":
                raw = RelevanceOut.model_validate({"units": value})
                units, _ = _build_relevance_units(raw.units, ctx, maps, redact)
                return {"units": units}
    except (ValueError, TypeError):
        return None
    return None


def _text(value):
    if isinstance(value, dict):
        text = value.get("text")
    else:
        text = getattr(value, "text", None)
    if isinstance(text, str) and text.strip():
        return text
    return None


def _overlay(target, replacement, key):
    text = _text(replacement)
    if text is not None and isinstance(target, dict):
        target[key] = text


def _overlay_item(target, replacement):
    """Overlay one CardItem's natural-language fields, keeping server fields."""
    if not isinstance(target, dict):
        return
    _overlay(target, replacement, "text")
    reason = (replacement.get("emphasis_reason") if isinstance(replacement, dict)
              else getattr(replacement, "emphasis_reason", None))
    if isinstance(reason, str) and reason.strip() and target.get("emphasis") != "none":
        target["emphasis_reason"] = reason


def _item_id(item):
    return item.get("id") if isinstance(item, dict) else getattr(item, "id", None)


def _align_translated(source_items, translated_items, key):
    """Pair translated entries to source entries by id/section/endpoint.

    Translation must not silently reorder or drop entries.  When the model omits
    the id on every entry we conservatively fall back to index order only after
    requiring an unchanged length.
    """
    if len(source_items) != len(translated_items):
        raise ValueError("Translated card changed a list length")
    if key is None:
        return translated_items
    source_keys = [key(item) for item in source_items]
    translated_keys = [key(item) for item in translated_items]
    if all(value is not None for value in translated_keys):
        mapping = {}
        for item, value in zip(translated_items, translated_keys):
            if value in mapping:
                raise ValueError("Duplicate translated id")
            mapping[value] = item
        if set(mapping) != set(source_keys):
            raise ValueError("Translated ids changed")
        return [mapping[value] for value in source_keys]
    return translated_items


def merge_translation(card_key, source, parsed, maps):
    """Keep every server-owned field, overlay only translated natural language."""
    import copy
    import json

    base, _figure_id = split_card_key(card_key)
    schema = OUTPUT_SCHEMAS[base]
    raw = schema.model_validate_json(json.dumps(parsed, ensure_ascii=False))
    content = copy.deepcopy(source)
    if base == "blueprint":
        _overlay_item(content.get("tldr", {}), raw.tldr)
        for name in ("problem", "method", "result"):
            _overlay_item(content[name]["sentence"], getattr(raw, name).sentence)
        _overlay_item(content["limitation"]["sentence"], raw.limitation.sentence)
        items = _align_translated(
            content["limitation"].get("items") or [], raw.limitation.items,
            _item_id,
        )
        for item, replacement in zip(content["limitation"].get("items") or [], items):
            _overlay_item(item, replacement)
    elif base == "claims":
        aligned = _align_translated(
            content.get("claims") or [], raw.claims,
            _item_id,
        )
        for claim, replacement in zip(content.get("claims") or [], aligned):
            if len(claim.get("comparisons") or []) != len(replacement.comparisons):
                raise ValueError("Translated comparisons changed length")
            _overlay_item(claim["claim"], replacement.claim)
            if claim.get("metric") and replacement.metric and replacement.metric.name:
                claim["metric"]["name"] = replacement.metric.name
    elif base == "hotspots":
        aligned = _align_translated(
            content.get("modules") or [], raw.modules,
            _item_id,
        )
        for module, replacement in zip(content.get("modules") or [], aligned):
            if replacement.title:
                module["title"] = replacement.title
            if replacement.inputs:
                module["inputs"] = replacement.inputs
            if replacement.outputs:
                module["outputs"] = replacement.outputs
            _overlay_item(module["summary"], replacement.summary)
    elif base == "modules":
        aligned = _align_translated(content.get("nodes") or [], raw.nodes, _item_id)
        for node, replacement in zip(content.get("nodes") or [], aligned):
            if replacement.title:
                node["title"] = replacement.title
            if replacement.title_en:
                node["title_en"] = replacement.title_en
            if replacement.inputs:
                node["inputs"] = replacement.inputs
            if replacement.outputs:
                node["outputs"] = replacement.outputs
            if replacement.repeat:
                node["repeat"] = replacement.repeat
            _overlay_item(node["mechanism"], replacement.mechanism)
        edges = _align_translated(
            content.get("edges") or [], raw.edges,
            lambda edge: ((edge["from"], edge["to"]) if isinstance(edge, dict)
                          else (edge.from_, edge.to)),
        )
        for edge, replacement in zip(content.get("edges") or [], edges):
            if replacement.label:
                edge["label"] = replacement.label
    elif base == "symbols":
        aligned = _align_translated(
            content.get("symbols") or [], raw.symbols,
            _item_id,
        )
        for symbol, replacement in zip(content.get("symbols") or [], aligned):
            if replacement.name:
                symbol["name"] = replacement.name
            if replacement.shape:
                symbol["shape"] = replacement.shape
            _overlay_item(symbol["meaning"], replacement.meaning)
    elif base == "relevance":
        if raw.summary is not None:
            _overlay_item(content.get("summary"), raw.summary)
        aligned = _align_translated(
            content.get("units") or [], raw.units,
            lambda unit: unit["section_id"] if isinstance(unit, dict) else unit.section_id,
        )
        for unit, replacement in zip(content.get("units") or [], aligned):
            if replacement.reason is not None:
                _overlay_item(unit.get("reason"), replacement.reason)
    return content


def recheck_translated(content, ctx, maps):
    """Re-run the §2 numeric check on translated text (anchors stay as-is)."""
    allowed = {}
    if "tldr" in content and "problem" in content:
        allowed[content["tldr"]["id"]] = ()
        for name in ("problem", "method", "result"):
            metric = content[name].get("key_metric")
            allowed[content[name]["sentence"]["id"]] = (
                evidence_allowed_texts(metric["evidence"]) if metric else ()
            )
        for item in content.get("limitation", {}).get("items") or []:
            allowed[item["id"]] = ()
    if "claims" in content:
        for claim in content["claims"]:
            texts = []
            for comparison in claim.get("comparisons") or []:
                texts.extend(evidence_allowed_texts(comparison.get("resolved")))
            allowed[claim["claim"]["id"]] = tuple(text for text in texts if text)
    for item in _walk_items(content):
        item["verification"] = verify_text(item["text"], item["anchors"], allowed.get(item["id"], ()), maps)
    return content


# ---------------------------------------------------------------------------
# Schema-wide numeric scrub for non-CardItem display strings


SKIP_TEXT_KEYS = {
    "id", "block_id", "cell_id", "table_id", "section_id", "equation_id",
    "symbol_id", "figure_id", "hero_figure_id", "module_node_id", "defined_in",
    "anchors", "label_block_ids", "mention_block_ids", "equation_ids",
    "profile_key", "key", "paper_id", "doc_version", "template", "lang",
    "provider", "variant", "model", "track", "role", "verification", "emphasis",
    "geometry", "kind", "value_kind", "ok", "basis", "level", "col_header",
    "row_header", "display", "quoted", "quote", "profile_name", "prefix", "latex",
    "choice", "provider_name", "region_label",
}
SKIP_CONTAINERS = {"model", "prefix"}
OPTIONAL_TEXT_KEYS = {
    "inputs", "outputs", "title_en", "shape", "repeat", "emphasis_reason",
}
# A unit glued to a stripped number goes with it ("提升 3.2 个点" -> "提升").
UNIT_AFTER = re.compile(r"^\s*(?:%|个百分点|百分点|个点|倍|pp\b|points?\b)", re.IGNORECASE)
DANGLING = re.compile(
    r"(?:^[\s,，;；:：=/\-–·]+|[\s,，;；:：=/\-–·(（\[]+$"
    r"|\s+(?:of|at|with|by|to|for|from|in|on|and|or|is|are|=)\s*$"
    r"|(?:为|是|的|达|约|共|和|与)\s*$)",
    re.IGNORECASE,
)


def _tidy(text):
    text = re.sub(r"\(\s*\)|（\s*）|\[\s*\]", " ", text)
    text = re.sub(r"\s+", " ", text)
    text = re.sub(r"\s+([,，;；:：.)）\]])", r"\1", text)
    text = re.sub(r"([(（\[])\s+", r"\1", text)
    previous = None
    while previous != text:
        previous = text
        text = DANGLING.sub("", text).strip()
    return text


def meaningful_text(text):
    return isinstance(text, str) and len(re.findall(r"[A-Za-z\u4e00-\u9fff]", text)) >= 2


def strip_ungrounded_numbers(text, grounding, maps, list_size=None):
    """api-v02 §2 rule 2f: drop only the ungrounded numeric tokens.

    Returns ``(cleaned, removed)``; ``cleaned`` is ``None`` when what is left
    is not a meaningful display string.
    """
    value, refs, numbers, residual = analyze_numbers(text)
    cuts = [(token.start, token.end) for token in residual
            if not residue_grounded(token, maps)]
    for ref in refs:
        if not ref_grounded(ref, maps, grounding, list_size):
            cuts.append((ref.start, ref.end))
    for token in numbers:
        if number_grounded(token.text, grounding):
            continue
        end = token.end
        unit = UNIT_AFTER.match(value[end:])
        if unit and not token.text.endswith("%"):
            end += unit.end()
        cuts.append((token.start, end))
    if not cuts:
        return text, 0
    pieces = []
    last = 0
    for start, end in sorted(cuts):
        if start < last:
            start = last
        pieces.append(value[last:start])
        pieces.append(" ")
        last = max(last, end)
    pieces.append(value[last:])
    cleaned = _tidy("".join(pieces))
    return (cleaned if meaningful_text(cleaned) else None), len(cuts)


def _is_card_item_dict(value):
    return isinstance(value, dict) and {"text", "anchors", "track"} <= value.keys()


def _is_evidence_dict(value):
    return (isinstance(value, dict) and value.get("kind") in {"cell", "text"}
            and any(key in value for key in ("cell_id", "block_id", "quoted", "quote")))


def _grounding_texts(ctx: PaperContext, content, maps=None, figure=True):
    """Everything in the card that may legitimately ground a displayed number."""
    maps = maps or build_maps(ctx)
    texts = []

    def add_block(block_id):
        block = maps["block_by_id"].get(block_id) if isinstance(block_id, str) else None
        if block is not None:
            texts.append(block.markdown_latex)

    def add_cell(cell_id):
        entry = maps["cell_by_id"].get(cell_id) if isinstance(cell_id, str) else None
        if entry is not None:
            _table, cell = entry
            texts.extend(value for value in (cell.text, cell.recovered_text) if value)

    def walk(value):
        if isinstance(value, dict):
            if _is_evidence_dict(value):
                for key in ("display", "quote", "row_header", "col_header"):
                    if isinstance(value.get(key), str):
                        texts.append(value[key])
                add_block(value.get("block_id"))
                add_cell(value.get("cell_id"))
                if isinstance(value.get("resolved"), dict):
                    walk(value["resolved"])
                return
            if _is_card_item_dict(value):
                for anchor in value.get("anchors") or []:
                    add_block(anchor)
                return
            for key, item in value.items():
                if key == "anchors" and isinstance(item, list):
                    for anchor in item:
                        add_block(anchor)
                elif key == "label_block_ids" and isinstance(item, list):
                    for block_id in item:
                        add_block(block_id)
                elif key == "mention_block_ids" and isinstance(item, list):
                    for block_id in item:
                        add_block(block_id)
                elif key == "equation_ids" and isinstance(item, list):
                    for equation_id in item:
                        equation = maps["equation_by_id"].get(equation_id)
                        if equation is not None and equation.latex:
                            texts.append(equation.latex)
                elif key == "defined_in":
                    add_block(item)
                else:
                    walk(item)
        elif isinstance(value, list):
            for item in value:
                walk(item)

    walk(content)
    if not figure:
        return texts
    figure_id = content.get("figure_id") if isinstance(content, dict) else None
    figure = maps["figure_by_id"].get(figure_id) if figure_id else None
    if figure is not None:
        if figure.caption:
            texts.append(figure.caption)
        for block_id in (*figure.label_block_ids, *figure.mention_block_ids):
            add_block(block_id)
    return texts


def scrub_display_numbers(content, ctx: PaperContext, maps=None, lang="zh"):
    """Strip ungrounded numbers from user-visible non-CardItem strings.

    CardItem.text is validated item-locally before this pass; this walk covers
    every other display string (labels, module titles/IO/edges, symbol
    names/shapes, emphasis reasons, repeat).  Each string is checked against
    its own entry's sources only (api-v02 §2 rule 2g).  Only the ungrounded
    tokens are removed; a field left empty falls back by meaning or its entry
    is dropped (rule 2f).  A display string is never rendered empty.
    """
    maps = maps or build_maps(ctx)
    cleared = 0

    def scope_of(entry):
        texts = _grounding_texts(ctx, entry, maps, figure=False)
        if isinstance(entry, dict) and isinstance(entry.get("latex"), str):
            texts.append(entry["latex"])
        return texts

    def scrub_string(value, key, grounding, list_size):
        nonlocal cleared
        if key == "repeat":
            # Repeat is a structural multiplier; the contract only requires the
            # canonical x6/×6 shape.
            shape = re.fullmatch(r"[x×](\d+)", value.strip())
            if shape and (_same_multiplier(shape.group(1), grounding)
                          or number_grounded(shape.group(1), grounding)):
                return value
            cleared += 1
            return None
        cleaned, removed = strip_ungrounded_numbers(value, grounding, maps, list_size)
        cleared += removed
        return cleaned

    def walk(value, key, grounding, list_size, extra=()):
        if isinstance(value, dict):
            if _is_card_item_dict(value):
                reason = value.get("emphasis_reason")
                if isinstance(reason, str):
                    sources = scope_of(value) + list(extra)
                    replacement = scrub_string(reason, "emphasis_reason", sources, list_size)
                    if replacement is None:
                        if value.get("basis") == "inferred":
                            replacement = "推断"
                        else:
                            value["emphasis"] = "none"
                    value["emphasis_reason"] = replacement
                return value
            if _is_evidence_dict(value):
                return value
            own_extra = ()
            if isinstance(value.get("key_metric"), dict) and "sentence" in value:
                own_extra = tuple(scope_of(value["key_metric"]))
            if "claim" in value and isinstance(value.get("comparisons"), list):
                own_extra = tuple(scope_of({"comparisons": value["comparisons"]}))
            node_scopes = None
            if isinstance(value.get("nodes"), list) and isinstance(value.get("edges"), list):
                node_scopes = {node.get("id"): scope_of(node)
                               for node in value["nodes"] if isinstance(node, dict)}
            for item_key, item in list(value.items()):
                if item_key in SKIP_CONTAINERS or item_key in SKIP_TEXT_KEYS:
                    continue
                if item_key == "edges" and node_scopes is not None:
                    for edge in item:
                        if isinstance(edge, dict) and isinstance(edge.get("label"), str):
                            sources = (node_scopes.get(edge.get("from"), [])
                                       + node_scopes.get(edge.get("to"), []))
                            edge["label"] = scrub_string(edge["label"], "label", sources, None)
                    continue
                child = grounding
                if item_key == "key_metric" and isinstance(item, dict):
                    child = scope_of(item)
                value[item_key] = walk(item, item_key, child, list_size, own_extra)
            return value
        if isinstance(value, list):
            size = len(value)
            output = []
            for item in value:
                if isinstance(item, dict) and not _is_card_item_dict(item):
                    output.append(walk(item, key, scope_of(item), size))
                else:
                    output.append(walk(item, key, grounding, list_size))
            return output
        if isinstance(value, str):
            return scrub_string(value, key, grounding, list_size)
        return value

    walk(content, None, [], None)
    cleared += _apply_display_fallbacks(content, maps, lang)
    return content, cleared


def _apply_display_fallbacks(value, maps, lang="zh"):
    """Fill or drop required display fields that the scrub left as ``None``."""
    dropped = 0
    if isinstance(value, list):
        for item in value:
            dropped += _apply_display_fallbacks(item, maps, lang)
        return dropped
    if not isinstance(value, dict) or _is_card_item_dict(value):
        return dropped
    # blueprint stage: key_metric.label
    metric = value.get("key_metric")
    if isinstance(metric, dict) and "evidence" in metric and metric.get("label") is None:
        value["key_metric"] = None
        dropped += 1
    # modules: node title -> title_en -> "模块 N"/"Module N"; edge label is optional
    if isinstance(value.get("nodes"), list) and isinstance(value.get("edges"), list):
        for position, node in enumerate(value["nodes"], 1):
            if isinstance(node, dict) and node.get("title") is None:
                node["title"] = node.get("title_en") or (
                    f"Module {position}" if lang == "en" else f"模块 {position}")
    # hotspots: module title -> first figure label text, else drop the module
    if "figure_id" in value and isinstance(value.get("modules"), list):
        kept = []
        for module in value["modules"]:
            if isinstance(module, dict) and module.get("title") is None:
                label = next((maps["block_by_id"][block_id].markdown_latex.strip()
                              for block_id in module.get("label_block_ids") or []
                              if block_id in maps["block_by_id"]
                              and meaningful_text(maps["block_by_id"][block_id].markdown_latex)),
                             None)
                if label is None:
                    dropped += 1
                    continue
                module["title"] = label
            kept.append(module)
        value["modules"] = kept
    # symbols: name is required -> drop the entry
    if isinstance(value.get("symbols"), list):
        kept = [symbol for symbol in value["symbols"]
                if not (isinstance(symbol, dict) and symbol.get("name") is None)]
        dropped += len(value["symbols"]) - len(kept)
        value["symbols"] = kept
    # claims: metric.name -> metric=null; comparison.label -> headers -> drop
    if isinstance(value.get("claims"), list):
        for claim in value["claims"]:
            if not isinstance(claim, dict):
                continue
            metric = claim.get("metric")
            if isinstance(metric, dict) and metric.get("name") is None:
                claim["metric"] = None
                dropped += 1
            comparisons = claim.get("comparisons")
            if not isinstance(comparisons, list):
                continue
            kept = []
            for comparison in comparisons:
                if isinstance(comparison, dict) and comparison.get("label") is None:
                    resolved = comparison.get("resolved") or {}
                    label = resolved.get("row_header") or resolved.get("col_header")
                    if not meaningful_text(label):
                        dropped += 1
                        continue
                    comparison["label"] = label
                kept.append(comparison)
            if len(kept) != len(comparisons):
                claim["comparisons"] = kept
                if len(kept) < 2:
                    claim["bars"] = False
                if not kept and isinstance(claim.get("claim"), dict):
                    claim["claim"]["verification"] = "unverified"
    for key, item in value.items():
        if key in SKIP_CONTAINERS:
            continue
        if isinstance(item, (dict, list)):
            dropped += _apply_display_fallbacks(item, maps, lang)
    return dropped


def scrub_preview(card_key, section, preview, ctx, maps, lang="zh"):
    """Run the same display-number scrub on a ``card_chunk`` value."""
    base, figure_id = split_card_key(card_key)
    if isinstance(preview, tuple):
        content = copy.deepcopy(dict(preview))
        scrub_display_numbers(content, ctx, maps, lang)
        return tuple((name, content[name]) for name, _value in preview)
    whole = isinstance(preview, dict) and (
        (base == "claims" and section == "claims")
        or (base == "hotspots" and section == "modules")
        or (base == "symbols" and section == "symbols")
        or (base == "relevance" and section == "units")
    )
    if whole:
        content = copy.deepcopy(preview)
        scrub_display_numbers(content, ctx, maps, lang)
        return content
    content = {section: copy.deepcopy(preview)}
    scrub_display_numbers(content, ctx, maps, lang)
    return content[section]
