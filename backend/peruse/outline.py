import re
import unicodedata
from collections import defaultdict
from dataclasses import dataclass

NUMBERED = re.compile(r"^([1-9]\d*(?:\.\d+)*)(?:[.)])?\s+\S")
TABLE_CAPTION = re.compile(r"^(?:Table|表)\s*[A-Z]?[0-9]+(?:[.:：]|\s)", re.I)
FIGURE_CAPTION = re.compile(r"^(?:Fig(?:ure)?\.?|图)\s*[A-Z]?[0-9]+", re.I)
PAPER_OPENING = re.compile(
    r"^(?:abstract|introduction|background|overview|methods?|materials and methods|摘要|引言|绪论)\.?$",
    re.I,
)
HEADING_LABELS = {"title", "section_header"}
ARTWORK_LABELS = {"table", "picture", "chart"}


def title_key(text):
    return " ".join(unicodedata.normalize("NFKC", text).split()).casefold()


@dataclass(frozen=True)
class Region:
    ref: str
    label: str
    text: str
    left: float
    top: float
    right: float
    bottom: float

    @property
    def height(self):
        return self.bottom - self.top

    def covered_by(self, artwork):
        area = (self.right - self.left) * self.height
        width = max(0, min(self.right, artwork.right) - max(self.left, artwork.left))
        height = max(0, min(self.bottom, artwork.bottom) - max(self.top, artwork.top))
        return area > 0 and width * height >= 0.8 * area

    def aligned_with(self, other):
        return abs(self.top - other.top) <= min(self.height, other.height) / 2


def page_regions(document, items):
    pages = defaultdict(list)
    for item in items:
        label = str(item.label)
        for prov in getattr(item, "prov", ()):
            page = document.pages.get(prov.page_no)
            if page is None:
                continue
            b = prov.bbox.to_top_left_origin(page.size.height)
            if b.r > b.l and b.b > b.t:
                pages[prov.page_no].append(Region(
                    item.self_ref, label, getattr(item, "text", "").strip(), b.l, b.t, b.r, b.b,
                ))
    return pages


PREPRINT_BANNER = re.compile(
    r"^(?:under review|preprint|published as|accepted at|proceedings of|draft|submitted to|anonymous|arxiv:|manuscript)\b",
    re.I,
)
GENERIC_PDF_TITLE = re.compile(
    r"^(?:original|untitled|document|paper|manuscript|draft|temp|download|main|output|file\d*"
    r"|microsoft word\b.*|.*\.docx?|.*\.pdf|.*\.tex)$",
    re.I,
)


def is_usable_pdf_title(value: str | None) -> bool:
    if not value:
        return False
    cleaned = " ".join(value.split()).strip()
    if len(cleaned) < 4:
        return False
    return not bool(GENERIC_PDF_TITLE.fullmatch(cleaned))


def infer_pdf_title(document, items, excluded):
    # Use a prominent front-matter heading only when a subsequent heading
    # gives independent evidence of where the paper's sections begin.
    headings = [
        region for region in page_regions(document, items).get(1, ())
        if region.label in HEADING_LABELS and region.ref not in excluded
    ]
    if len(headings) < 2 or any(region.label == "title" for region in headings):
        return None
    opening_idx = next(
        (i for i, r in enumerate(headings)
         if i > 0 and (PAPER_OPENING.fullmatch(r.text) or NUMBERED.match(r.text))),
        None,
    )
    if opening_idx is None:
        return None
    opening = headings[opening_idx]
    page_height = document.pages[1].size.height
    candidates = [
        r for r in headings[:opening_idx]
        if not NUMBERED.match(r.text)
        and not PAPER_OPENING.fullmatch(r.text)
        and not PREPRINT_BANNER.match(r.text)
        and r.bottom < opening.top
        and r.top < page_height * 0.45
        and r.height > opening.height
        and len(r.text.strip()) >= 6
    ]
    if not candidates:
        return None
    # Prefer the tallest prominent heading above Abstract/Introduction (tie-break by highest on page).
    best = max(candidates, key=lambda r: (round(r.height, 1), -r.top))
    return best.ref


def artwork_headings(document, items):
    artwork_refs = {item.self_ref for item in items if str(item.label) in ARTWORK_LABELS}
    false_headings = {
        item.self_ref for item in items
        if str(item.label) in HEADING_LABELS and item.parent and item.parent.cref in artwork_refs
    }
    figure_text = defaultdict(set)
    for item in items:
        if str(item.label) in {"text", "paragraph"} and item.parent and item.parent.cref in artwork_refs:
            value = " ".join(item.text.split())
            if len(value.split()) >= 2:
                for prov in item.prov:
                    figure_text[prov.page_no].add(value)
    trimmed_headings = {}
    for page, regions in page_regions(document, items).items():
        artwork = [region for region in regions if region.label in ARTWORK_LABELS]
        captions = [region for region in regions if FIGURE_CAPTION.match(region.text)]
        headings = [region for region in regions if region.label in HEADING_LABELS]
        text = [region for region in regions if region.label in {"text", "paragraph"}]
        nearby_labels = figure_text[page - 1] | figure_text[page] | figure_text[page + 1]
        for heading in headings:
            if any(heading.covered_by(region) for region in artwork):
                false_headings.add(heading.ref)
            elif not NUMBERED.match(heading.text) and figure_label(heading, artwork, captions):
                false_headings.add(heading.ref)
            elif heading.ref not in false_headings:
                trimmed = merged_figure_heading(heading, artwork, captions, nearby_labels)
                if trimmed:
                    trimmed_headings[heading.ref] = trimmed
        false_headings.update(table_headers(headings, text, regions))
    return false_headings, trimmed_headings


def figure_label(heading, artwork, captions):
    center = (heading.left + heading.right) / 2
    key = title_key(heading.text)
    return bool(key) and any(
        picture.left <= center <= picture.right
        and 0 <= picture.top - heading.bottom <= 2 * heading.height
        and any(picture.bottom <= caption.top <= picture.bottom + 8 * heading.height
                and key in title_key(caption.text) for caption in captions)
        for picture in artwork if picture.label in {"picture", "chart"}
    )



def merged_figure_heading(heading, artwork, captions, labels):
    # A label can be merged into the preceding heading when the PDF has
    # overlapping text runs. Require a captioned figure immediately below and
    # matching label text independently emitted inside a nearby figure.
    if not labels or not any(
        picture.label in {"picture", "chart"}
        and abs(picture.left - heading.left) <= heading.height
        and 0 <= picture.top - heading.bottom <= heading.height
        and any(caption.left <= picture.left and picture.right <= caption.right + heading.height
                and 0 <= caption.top - picture.bottom <= 2 * heading.height for caption in captions)
        for picture in artwork
    ):
        return None
    for label in sorted(labels, key=lambda value: (-len(value), value)):
        pattern = r"\s+" + r"\s+".join(map(re.escape, label.split())) + r"$"
        match = re.search(pattern, heading.text, flags=re.I)
        if match:
            return heading.text[:match.start()].rstrip()
    return None

def table_headers(headings, text, regions):
    # Some ruled tables are emitted as separate text blocks. Look for column
    # labels followed by aligned cells and a caption before the next section.
    table_labels = [r for r in headings if not NUMBERED.match(r.text)]
    boundaries = [r for r in headings if NUMBERED.match(r.text)]
    captions = [r for r in regions if TABLE_CAPTION.match(r.text)]
    for left in table_labels:
        for right in table_labels:
            if left.right >= right.left or not left.aligned_with(right):
                continue
            for caption in captions:
                if not (caption.left <= left.left and right.right <= caption.right
                        and caption.top > max(left.bottom, right.bottom)):
                    continue
                if any(left.bottom < r.top < caption.top for r in boundaries):
                    continue
                left_cells = [r for r in text if left.bottom <= r.top < r.bottom <= caption.top
                              and abs(r.left - left.left) <= left.height and r.right <= right.left]
                right_cells = [r for r in text if right.bottom <= r.top < r.bottom <= caption.top
                               and abs(r.left - right.left) <= right.height]
                if sum(any(cell.aligned_with(other) for other in right_cells) for cell in left_cells) >= 2:
                    yield left.ref
                    yield right.ref
                    break


class Outline:
    def __init__(self):
        self.headings = []

    def add(self, block_id, level, number=None):
        if number is not None:
            number = tuple(number.split("."))
            level = len(number)
            for index in range(len(self.headings) - 1, -1, -1):
                ancestor = self.headings[index][2]
                if ancestor and len(ancestor) < level and number[:len(ancestor)] == ancestor:
                    del self.headings[index + 1:]
                    break
            else:
                self.headings.clear()
        else:
            while self.headings and self.headings[-1][0] >= level:
                self.headings.pop()
        self.headings.append((level, block_id, number))
        return level

    def path(self):
        return [heading[1] for heading in self.headings]
