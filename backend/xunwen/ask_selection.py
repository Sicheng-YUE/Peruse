"""Map browser selections onto NormalizedPaperDoc blocks and build their context."""

import html
import re
import unicodedata

from .ask_schema import AskAction, Lang

CONTEXT_BUDGET = 6000
# A candidate must cover a meaningful part of the selection. Touching a line
# at a column edge should not turn a neighbouring block into context.
MIN_SELECTION_COVERAGE = 0.02
# Geometry-only callers still require the block itself to overlap the selection.
MIN_BLOCK_COVERAGE = 0.005
# Two-column detection: text blocks whose width lies in this range are column
# body blocks (figure labels and full-width boxes are ignored), and each column
# needs at least this many of them on the page.
COLUMN_BLOCK_MIN_WIDTH = 0.3
COLUMN_BLOCK_MAX_WIDTH = 0.5
MIN_COLUMN_BLOCKS = 2
# A bbox that covers this share of another block's area is a union/container box
# (for example a paragraph that continues into the next column).
CONTAINED_SHARE = 0.5
# Inside a container box, a selection rectangle mostly claimed by another block
# belongs to that block, not to the container.
MAX_CLAIMED_SHARE = 0.5
GUTTER_TOLERANCE = 0.01
MAX_RUN_BLOCKS = 8

_DASHES = dict.fromkeys(map(ord, "\u2010\u2011\u2012\u2013\u2014\u2015\u2043\u2212\ufe58\ufe63\uff0d"), "-")
_QUOTES = {
    **dict.fromkeys(map(ord, "\u2018\u2019\u201a\u201b\u2032\u2035\u00b4\u0060"), "'"),
    **dict.fromkeys(map(ord, "\u201c\u201d\u201e\u201f\u2033\u2036\u00ab\u00bb"), '"'),
}
# Backslash before ASCII punctuation (Markdown escape); LaTeX commands such as
# \frac are left alone.
_MARKDOWN_ESCAPE = re.compile(r"\\(?=[!-/:-@\[-`{-~])")
# Hyphens are dropped entirely so that a line-break hyphen ("pre-\nsent") and an
# in-word hyphen read the same on both sides; markup characters are dropped so
# that Markdown emphasis or escapes in block text do not split a phrase.
# List bullets are dropped too: the PDF text layer keeps them, block text does not.
_DROPPED = re.compile(r"[\s\-*_#`\u2022\u2023\u2043\u2219\u25aa\u25e6\u25cf]+")


def _area(rect):
    return max(0.0, rect[2] - rect[0]) * max(0.0, rect[3] - rect[1])


def _intersection(rect, bbox):
    x0 = max(rect[0], bbox[0])
    y0 = max(rect[1], bbox[1])
    x1 = min(rect[2], bbox[2])
    y1 = min(rect[3], bbox[3])
    return max(0.0, x1 - x0) * max(0.0, y1 - y0)


def _clip(rect, bbox):
    clipped = (max(rect[0], bbox[0]), max(rect[1], bbox[1]),
               min(rect[2], bbox[2]), min(rect[3], bbox[3]))
    return clipped if _area(clipped) > 0 else None


def intersects(rect, bbox):
    """True only for a positive-area overlap of two normalized page rectangles."""
    return _intersection(rect, bbox) > 0


def normalize_text(text):
    """Canonical form for comparing PDF selection text with block source text.

    NFKC (ligatures, full-width forms, NBSP), HTML entities and Markdown
    escapes, quote/dash equivalence, control and format characters removed,
    casefold, then whitespace, hyphens and Markdown markers dropped.
    """
    text = html.unescape(text or "")
    text = unicodedata.normalize("NFKC", text)
    text = _MARKDOWN_ESCAPE.sub("", text)
    text = text.translate(_DASHES).translate(_QUOTES)
    text = "".join(ch if not unicodedata.category(ch).startswith("C") or ch in "\t\n\r"
                   else "" for ch in text)
    return _DROPPED.sub("", text.casefold())


def _page_blocks(doc, page):
    return [block for block in doc.blocks if block.page == page and block.bbox is not None]


def _gutter(blocks):
    """(left, right) edges of the column gutter, or None for a single-column page.

    Derived from the x distribution of column body blocks: the rightmost edge
    of left-column blocks and the leftmost edge of right-column blocks.
    """
    column = [block.bbox for block in blocks
              if COLUMN_BLOCK_MIN_WIDTH <= block.bbox[2] - block.bbox[0] <= COLUMN_BLOCK_MAX_WIDTH]
    left = [bbox[2] for bbox in column if (bbox[0] + bbox[2]) / 2 < 0.5]
    right = [bbox[0] for bbox in column if (bbox[0] + bbox[2]) / 2 >= 0.5]
    if len(left) < MIN_COLUMN_BLOCKS or len(right) < MIN_COLUMN_BLOCKS:
        return None
    gutter = (max(left), min(right))
    return gutter if gutter[0] < gutter[1] + GUTTER_TOLERANCE else None


def _contains_other(block, blocks):
    """True when the bbox swallows most of another block: a union/container box."""
    for other in blocks:
        if other is block:
            continue
        area = _area(other.bbox)
        if area > 0 and area < _area(block.bbox) and \
                _intersection(block.bbox, other.bbox) >= CONTAINED_SHARE * area:
            return True
    return False


def _within_one_column(rect, gutter):
    middle = (gutter[0] + gutter[1]) / 2
    return rect[2] <= middle + GUTTER_TOLERANCE or rect[0] >= middle - GUTTER_TOLERANCE


class _Page:
    """Layout facts for one page, computed once per selection."""

    def __init__(self, doc, page):
        self.blocks = _page_blocks(doc, page)
        self.gutter = _gutter(self.blocks)
        self.containers = {block.block_id for block in self.blocks
                           if _contains_other(block, self.blocks)}

    def geometry_ok(self, block, rects):
        """Whether the selection rectangles can belong to this block.

        Ordinary blocks only need an overlap. A container box (a paragraph
        whose single bbox spans both columns, or a figure around its labels)
        also covers other text, so it is trusted only when at least one
        selection rectangle lands in its own area (mostly not claimed by a
        block nested inside it) and no rectangle crosses the column gutter.
        A selection spread over both columns of a container is never
        attributed to it.
        """
        if block.block_id not in self.containers:
            return True
        free = False
        for rect in rects:
            part = _clip(rect, block.bbox)
            if part is None:
                continue
            if self.gutter is not None and not _within_one_column(rect, self.gutter):
                return False
            claimed = sum(_intersection(part, other.bbox) for other in self.blocks
                          if other is not block and other.block_id not in self.containers)
            if claimed < MAX_CLAIMED_SHARE * _area(part):
                free = True
        return free


def _candidates(page, rects, selection_area, geometry_only):
    found = []
    for block in page.blocks:
        intersection = sum(_intersection(rect, block.bbox) for rect in rects)
        if intersection <= 0:
            continue
        if min(1.0, intersection / selection_area) < MIN_SELECTION_COVERAGE:
            continue
        if geometry_only:
            block_area = _area(block.bbox)
            if (intersection / block_area if block_area > 0 else 0.0) < MIN_BLOCK_COVERAGE:
                continue
        if not page.geometry_ok(block, rects):
            continue
        found.append(block)
    return found


def _adjacent_run(page, candidates, wanted):
    """Shortest run of consecutive page blocks whose joined text holds the selection.

    Every block in the run must be a geometric candidate, the selection must
    start in the first block and end in the last one.
    """
    allowed = {block.block_id for block in candidates}
    texts = [normalize_text(block.markdown_latex) for block in page.blocks]
    best = None
    for start in range(len(page.blocks)):
        for end in range(start + 1, min(len(page.blocks), start + MAX_RUN_BLOCKS)):
            run = page.blocks[start:end + 1]
            if any(block.block_id not in allowed for block in run):
                break
            joined = "".join(texts[start:end + 1])
            if wanted not in joined:
                continue
            if wanted in "".join(texts[start + 1:end + 1]):
                break  # the selection does not start in this block
            if best is None or len(run) < len(best):
                best = run
            break
    return [block.block_id for block in best] if best else []


def map_selection(doc, page, rects, text=None):
    """Return trusted intersecting block IDs in reading order.

    Empty means the selection falls back to text-only context. When the
    browser supplies the selected text (the API always does), a block is
    trusted only if its normalized source text contains that selection, or a
    run of consecutive geometric candidates does when the selection crosses
    blocks; geometry alone never anchors a block. Container boxes that span
    both columns are checked by column (see ``_Page.geometry_ok``).
    ``text=None`` keeps the internal geometry-only path used by low-level
    callers and tests.
    """
    if not rects:
        return []
    selection_area = sum(_area(rect) for rect in rects)
    if selection_area <= 0:
        return []
    layout = _Page(doc, page)
    candidates = _candidates(layout, rects, selection_area, text is None)
    if text is None:
        return [block.block_id for block in candidates]
    wanted = normalize_text(text)
    if not wanted:
        return []
    single = [block.block_id for block in candidates
              if wanted in normalize_text(block.markdown_latex)]
    return single or _adjacent_run(layout, candidates, wanted)


def selection_context(doc, text, mapped_ids, budget=CONTEXT_BUDGET):
    """Prompt context: selected text always, plus bounded text of mapped blocks."""
    lines = ["Selected text:", text.strip(), ""]
    if not mapped_ids:
        lines.append(
            "Mapped source block IDs: none. The selection could not be mapped to a block; "
            "answer from the selected text only."
        )
        return "\n".join(lines)
    wanted = set(mapped_ids)
    lines.append("Mapped source block IDs (reading order): " + ", ".join(mapped_ids))
    lines.append("Selected block context:")
    remaining = budget
    for block in doc.blocks:
        if block.block_id not in wanted or remaining <= 0:
            continue
        markdown = block.markdown_latex.strip()
        if not markdown:
            continue
        snippet = markdown[:remaining]
        remaining -= len(snippet)
        lines.append(f"[{block.block_id}] {snippet}")
        if len(snippet) < len(markdown):
            lines.append("[block text truncated]")
    return "\n".join(lines)


def thread_title(text):
    return " ".join(text.split())[:80]


def answer_language(action: AskAction, requested: Lang | None, default: Lang) -> Lang:
    if action == "explain_zh":
        return "zh"
    if action == "explain_en":
        return "en"
    return requested or default


def _script_counts(text):
    cjk = sum(1 for ch in text if "\u4e00" <= ch <= "\u9fff" or "\u3400" <= ch <= "\u4dbf")
    latin = sum(1 for ch in text if ("a" <= ch <= "z") or ("A" <= ch <= "Z"))
    return cjk, latin


def text_language(text) -> Lang | None:
    """Dominant language of a text (CJK ideographs vs Latin letters); None if neither."""
    cjk, latin = _script_counts(text or "")
    if cjk == 0 and latin == 0:
        return None
    # A CJK character carries roughly 2-3 Latin letters of content.
    return "zh" if cjk * 2.5 >= latin else "en"


def paper_language(doc, limit=6000) -> Lang:
    """Language of the paper: title plus the first body text, English when unclear."""
    parts = [doc.metadata.title or ""]
    size = len(parts[0])
    for block in doc.blocks:
        if getattr(block, "role", None) not in {None, "body"} or block.type not in {"paragraph", "heading"}:
            continue
        parts.append(block.markdown_latex)
        size += len(block.markdown_latex)
        if size >= limit:
            break
    return text_language(" ".join(parts)) or "en"


def translation_target(requested: Lang | None, text, doc) -> Lang:
    """Target language of a translation (api-v02 §8.2).

    Explicit ``lang`` wins. Otherwise the direction follows the selected
    text (Chinese becomes English, anything else Chinese); a selection with no
    letters (a formula, numbers) follows the paper's language instead.
    """
    if requested is not None:
        return requested
    source = text_language(text) or paper_language(doc)
    return "en" if source == "zh" else "zh"


def map_text_blocks(doc, block_ids, text):
    """Validate a typeset-text selection and return its block IDs, or [] to fall back to text.

    ``block_ids`` must be, in reading order, exactly the role=body blocks from
    the first to the last listed block; every one must be a body block, and
    the normalized selection must be contained in their joined text.
    """
    position = {block.block_id: index for index, block in enumerate(doc.blocks)}
    if any(block_id not in position for block_id in block_ids):
        return []
    first, last = position[block_ids[0]], position[block_ids[-1]]
    if first > last:
        return []
    span = [block for block in doc.blocks[first:last + 1]
            if getattr(block, "role", None) in {None, "body"}]
    if [block.block_id for block in span] != list(block_ids):
        return []
    if doc.blocks[first].role not in {None, "body"} or doc.blocks[last].role not in {None, "body"}:
        return []
    wanted = normalize_text(text)
    if not wanted:
        return []
    return list(block_ids) if _selection_in_span(span, wanted) else []


_COMMENT = re.compile(r"<!--.*?-->", re.S)
_TEXT_TYPES = {"heading", "paragraph", "caption"}


def _visible(block):
    """Normalized text a reader can actually select in the typeset view of a block.

    Equations render to markup that cannot be matched against LaTeX source, so
    they contribute nothing; HTML comments (image placeholders) and table
    pipes are source syntax, not visible text.
    """
    if block.type == "equation":
        return ""
    source = _COMMENT.sub(" ", block.markdown_latex or "")
    if block.type == "table":
        source = source.replace("|", " ")
    return normalize_text(source)


def _selection_in_span(span, wanted):
    parts = [(block, _visible(block)) for block in span]
    if wanted in "".join(text for _block, text in parts):
        return True
    if len(parts) == 1:
        block = parts[0][0]
        return block.type == "equation" and _in_equation(block, wanted)
    if all(block.type not in _TEXT_TYPES for block, _ in parts):
        return _opaque_evidence(parts, wanted)
    if all(block.type in _TEXT_TYPES for block, _ in parts):
        return False
    return _spans_opaque_blocks(parts, wanted)


# LaTeX commands that render as a single letter; every other command renders as
# a symbol or as layout and leaves no letters or digits behind.
_LATEX_LETTERS = {
    "alpha": "α", "beta": "β", "gamma": "γ", "delta": "δ", "epsilon": "ε", "varepsilon": "ε",
    "zeta": "ζ", "eta": "η", "theta": "θ", "vartheta": "θ", "iota": "ι", "kappa": "κ",
    "lambda": "λ", "mu": "μ", "nu": "ν", "xi": "ξ", "pi": "π", "varpi": "π", "rho": "ρ",
    "varrho": "ρ", "sigma": "σ", "varsigma": "ς", "tau": "τ", "upsilon": "υ", "phi": "φ",
    "varphi": "φ", "chi": "χ", "psi": "ψ", "omega": "ω",
    "Gamma": "Γ", "Delta": "Δ", "Theta": "Θ", "Lambda": "Λ", "Xi": "Ξ", "Pi": "Π",
    "Sigma": "Σ", "Upsilon": "Υ", "Phi": "Φ", "Psi": "Ψ", "Omega": "Ω",
    "ell": "l", "imath": "i", "jmath": "j",
    "Re": "ℜ", "Im": "ℑ", "hbar": "ℏ", "varkappa": "ϰ",
    "varGamma": "Γ", "varDelta": "Δ", "varTheta": "Θ", "varLambda": "Λ",
    "varXi": "Ξ", "varPi": "Π", "varSigma": "Σ", "varUpsilon": "Υ",
    "varPhi": "Φ", "varPsi": "Ψ", "varOmega": "Ω",
}
_LATEX_COMMAND = re.compile(r"\\([A-Za-z]+)")
# Short overlaps (a variable, an index, "k.") are too common to count as
# evidence that a selection really touches a span of formulas, figures and tables.
MIN_OPAQUE_EVIDENCE = 4


def _skeleton(text):
    """Letters and digits of normalized text: what a formula and its rendering share."""
    return "".join(ch for ch in normalize_text(text) if ch.isalnum())


def _equation_skeleton(block):
    """Letters and digits a reader sees in the rendered formula of an equation block."""
    source = _COMMENT.sub(" ", block.markdown_latex or "")
    source = re.sub(r"\\(?:begin|end|label|ref|eqref)\s*\{[^{}]*\}", " ", source)
    source = _LATEX_COMMAND.sub(lambda match: _LATEX_LETTERS.get(match.group(1), " "), source)
    return _skeleton(source)


def _in_equation(block, wanted):
    """Whether a selection inside one formula matches it (api-v02 §8.2, audit M-4).

    The rendered formula cannot be compared character by character, so the
    selection is compared by its letters and digits: they must be a run of the
    formula's rendered letters and digits. A copy of the LaTeX source itself
    is accepted as well. A selection without letters or digits never matches.
    """
    skeleton = _skeleton(wanted)
    if not skeleton:
        return False
    source = normalize_text(_COMMENT.sub(" ", block.markdown_latex or ""))
    if "\\" in wanted and len(wanted) >= 4 and wanted in source:
        return True
    return skeleton in _equation_skeleton(block)


def _opaque_evidence(parts, wanted):
    """A span made only of formulas, figures and tables (audit M-4).

    Their rendered text cannot be lined up exactly, but the selection must
    still visibly touch them: some block's visible text (a caption, table
    cells) appears in it verbatim, the selection starts with the tail of the
    first block or ends with the head of the last one, or it contains a run
    of a formula's rendered letters and digits.
    """
    last = len(parts) - 1
    skeleton = _skeleton(wanted)
    for index, (block, text) in enumerate(parts):
        if block.type == "equation":
            formula = _equation_skeleton(block)
            if formula and skeleton and _overlaps(formula, skeleton, index, last,
                                                  MIN_OPAQUE_EVIDENCE):
                return True
        elif text and _overlaps(text, wanted, index, last, MIN_OPAQUE_EVIDENCE):
            return True
    return False


def _overlaps(text, wanted, index, last, minimum):
    if len(text) >= minimum and text in wanted:
        return True
    if index == 0 and _longest(lambda n: wanted.startswith(text[-n:]), len(text), len(wanted),
                               minimum) >= minimum:
        return True
    return index == last and _longest(lambda n: wanted.endswith(text[:n]), len(text), len(wanted),
                                      minimum) >= minimum


def _spans_opaque_blocks(parts, wanted):
    """A selection crossing formulas, tables or figures (api-v02 M7 risk).

    The rendered text of those blocks is interleaved with the selection, so it
    is matched only when it appears verbatim. Ordinary text blocks must still
    line up: the first one (when the selection starts in it) by its tail, the
    last by its head, and every block in between must be fully selected.
    """
    position = 0
    last = len(parts) - 1
    matched = False
    for index, (block, text) in enumerate(parts):
        if block.type not in _TEXT_TYPES:
            found = wanted.find(text, position) if text else -1
            if found >= 0:
                position = found + len(text)
            continue
        if not text:
            continue
        if index == 0:
            size = _longest(lambda n: wanted.startswith(text[-n:]), len(text), len(wanted))
            if size == 0:
                return False
            position = size
        elif index == last:
            size = _longest(lambda n: wanted.endswith(text[:n]) and len(wanted) - n >= position,
                            len(text), len(wanted) - position)
            if size == 0:
                return False
        else:
            found = wanted.find(text, position)
            if found < 0:
                return False
            position = found + len(text)
        matched = True
    return matched


def _longest(test, limit, available, minimum=2):
    for size in range(min(limit, available), 0, -1):
        if test(size) and (size >= minimum or size == limit):
            return size
    return 0


def unknown_block_ids(doc, block_ids):
    known = {block.block_id for block in doc.blocks}
    return [block_id for block_id in block_ids if block_id not in known]


def table_cell_context(context, mapped_ids, limit=80):
    """Cell index (id | row | col | text) of tables whose block is mapped; [] if none."""
    if context is None or context.structure is None:
        return []
    wanted = set(mapped_ids)
    lines = []
    for table in context.structure.tables:
        if table.block_id not in wanted or table.grid is None:
            continue
        label = " ".join((table.label or table.table_id).split())
        for cell in table.grid.cells:
            if cell.is_header or not cell.text.strip():
                continue
            lines.append(f"{cell.cell_id} | {label} | row={cell.row_header} | col={cell.col_header} "
                         f"| {cell.text.strip()}")
            if len(lines) >= limit:
                return lines
    return lines
