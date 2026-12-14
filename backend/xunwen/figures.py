"""Geometry-based picture grouping; no model output is used as evidence."""
import re

CAPTION = re.compile(r'^\s*(Figure|Fig\.?|图)\s*([A-Z]?\d+|[IVXLC]+)\s*[:.：]\s*(.*)', re.I | re.S)
MARKER = re.compile(r'\((left|right|[a-z])\)', re.I)


def is_decorative_figure_box(bbox, *, has_caption: bool = False) -> bool:
    """Return True for tiny uncaptioned inline icons, emojis, logos, or hairline rules."""
    if has_caption or not bbox or len(bbox) < 4:
        return False
    width = max(0.0, float(bbox[2]) - float(bbox[0]))
    height = max(0.0, float(bbox[3]) - float(bbox[1]))
    area = width * height
    return area < 0.008 or (width < 0.075 and height < 0.04) or height < 0.022 or width < 0.045


def _caption(block):
    return CAPTION.match(block.markdown_latex)


def _union(a, b):
    return (min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3]))


def _shared_caption(a, b, between, blocks):
    if a.page is None or a.page != b.page or not a.bbox or not b.bbox:
        return False
    left, right = sorted((a.bbox, b.bbox), key=lambda box: box[0])
    gap = right[0] - left[2]
    if not 0 <= gap <= .30:
        return False
    top, bottom = max(left[1], right[1]), min(left[3], right[3])
    overlap = bottom - top
    if overlap < .5 * (left[3] - left[1]) or overlap < .5 * (right[3] - right[1]):
        return False
    for block in blocks:
        if block.type not in {'paragraph', 'heading', 'caption'} or block.page != a.page or not block.bbox:
            continue
        box = block.bbox
        if box[0] < right[0] and box[2] > left[2] and box[1] < bottom and box[3] > top:
            return False
    if any(block.type == 'caption' and _caption(block) for block in between):
        return False
    return True


def _direct(a, b, between):
    if a.page is None or a.page != b.page or not a.bbox or not b.bbox:
        return False
    if any(block.type == 'caption' and _caption(block) for block in between):
        return False
    xgap = max(0, max(a.bbox[0], b.bbox[0]) - min(a.bbox[2], b.bbox[2]))
    ygap = max(0, max(a.bbox[1], b.bbox[1]) - min(a.bbox[3], b.bbox[3]))
    return max(xgap, ygap) < .05


def extract_figures(blocks):
    pics = [(i, b) for i, b in enumerate(blocks) if b.type == 'figure']
    captions = {}
    for index, block in pics:
        match = _caption(block)
        if match:
            captions[index] = (match, block.block_id)
        else:
            candidates = [(blocks[j], _caption(blocks[j])) for j in range(max(0, index - 2), min(len(blocks), index + 3))
                          if blocks[j].type == 'caption' and _caption(blocks[j])]
            if len(candidates) == 1:
                candidate, match = candidates[0]
                captions[index] = (match, candidate.block_id)
    page_number_counts = {}
    for index, (match, _) in captions.items():
        key = (blocks[index].page, match[2])
        page_number_counts[key] = page_number_counts.get(key, 0) + 1
    used, result, unknown = set(), [], 0
    seen_ids = set()

    def unique_figure_id(number):
        nonlocal unknown
        if number is None:
            unknown += 1
            base = f'fig-u{unknown}'
        else:
            base = f'fig-{number}'
        if base not in seen_ids:
            seen_ids.add(base)
            return base
        suffix = 2
        while f'{base}-{suffix}' in seen_ids:
            suffix += 1
        candidate = f'{base}-{suffix}'
        seen_ids.add(candidate)
        return candidate

    def group_matches_next(group_indices, later_index):
        later = blocks[later_index]
        last_index = group_indices[-1]
        between = blocks[last_index + 1:later_index]
        return any(
            _direct(blocks[member_idx], later, between)
            or _shared_caption(blocks[member_idx], later, between, blocks)
            for member_idx in group_indices
        )

    for pos, (index, block) in enumerate(pics):
        if index in used:
            continue
        group_indices = [index]
        caption_index = index
        if index not in captions:
            # Collect adjacent uncaptioned panels up to the first captioned panel on the same page.
            for later_index, later in pics[pos + 1:]:
                if later_index in used or later.page != block.page:
                    continue
                if later_index in captions:
                    match, _ = captions[later_index]
                    if page_number_counts[(later.page, match[2])] == 1 and group_matches_next(group_indices, later_index):
                        group_indices.append(later_index)
                        caption_index = later_index
                    break
                if group_matches_next(group_indices, later_index):
                    # Peek ahead: only merge uncaptioned middle panels if they belong to a single captioned figure.
                    group_indices.append(later_index)
                else:
                    break
            # If we never reached a captioned partner, undo speculative uncaptioned multi-merges
            # unless directly touching.
            if caption_index not in captions and len(group_indices) > 1:
                kept = [index]
                for idx in group_indices[1:]:
                    if _direct(blocks[kept[-1]], blocks[idx], blocks[kept[-1] + 1:idx]):
                        kept.append(idx)
                    else:
                        break
                group_indices = kept
        if caption_index in captions:
            # Also absorb directly touching trailing uncaptioned panels on the same page (e.g. (a)(b)(c)).
            last_pos = next(i for i, (p_idx, _) in enumerate(pics) if p_idx == group_indices[-1])
            for later_index, later in pics[last_pos + 1:]:
                if later_index in used or later.page != block.page:
                    continue
                if later_index in captions:
                    break
                last_index = group_indices[-1]
                if any(_direct(blocks[m], later, blocks[last_index + 1:later_index]) for m in group_indices):
                    group_indices.append(later_index)
                else:
                    break
        group = [blocks[i] for i in group_indices]
        used.update(group_indices)
        caption = captions.get(caption_index)
        match = caption[0] if caption else None
        number = match[2] if match else None
        bbox = None
        if all(b.bbox and b.page == group[0].page for b in group):
            bbox = group[0].bbox
            for member in group[1:]:
                bbox = _union(bbox, member.bbox)
        text = match[3].split('<!-- image -->')[0].strip() if match else None
        if is_decorative_figure_box(bbox, has_caption=bool(number or text)):
            continue
        fig_id = unique_figure_id(number)
        markers = MARKER.findall(text or '')
        ordered = sorted(group, key=lambda b: (b.bbox[0], b.bbox[1])) if bbox else group
        result.append(dict(figure_id=fig_id, number=number,
            label=f'Figure {number}' if number else None, caption=text, caption_block_id=caption[1] if caption else None,
            block_ids=[b.block_id for b in ordered], page=group[0].page, bbox=bbox,
            subpanels=[dict(block_id=b.block_id, marker=markers[i] if i < len(markers) else None)
                       for i,b in enumerate(ordered)] if len(group)>1 and markers else [],
            label_block_ids=[], mention_block_ids=[], crop=None, hero_score=0))
    return result
