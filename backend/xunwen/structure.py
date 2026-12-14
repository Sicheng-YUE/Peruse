"""Build v2 structure from normalized blocks without external services."""
import hashlib
import re
from contextlib import closing

import pypdfium2 as pdfium

from .figures import extract_figures, is_decorative_figure_box
from .guide_store import digest
from .table_grid import docling_grid, markdown_grid, recover_pdf_exponents

TABLE = re.compile(r'^\s*(Table|Tab\.?|表)\s*([A-Z]?\d+|[IVXLC]+)\s*[:.：]?\s*(.*)', re.I | re.S)
EQUATION_NUMBER = re.compile(r'(?:\\tag\{([^}]+)\}|\((\d+(?:\.\d+)?[a-z]?)\))\s*$', re.I)
CJK_CHAR = re.compile(r'[\u4e00-\u9fff]')


def _word_count(text):
    """Count Latin words plus CJK ideographs so Chinese papers size heat units accurately."""
    cjk = len(CJK_CHAR.findall(text))
    non_cjk = len(CJK_CHAR.sub(' ', text).split())
    return cjk + non_cjk


def _table_caption_match(blocks, index):
    block = blocks[index]
    match = TABLE.match(block.markdown_latex)
    if match:
        return match
    candidates = [
        TABLE.match(blocks[j].markdown_latex)
        for j in range(max(0, index - 2), min(len(blocks), index + 3))
        if j != index and blocks[j].type == 'caption'
        and (block.page is None or blocks[j].page in (None, block.page))
    ]
    candidates = [m for m in candidates if m is not None]
    return candidates[0] if len(candidates) == 1 else None


def _equation_number(raw):
    text = raw.strip().strip('$').strip()
    match = EQUATION_NUMBER.search(text)
    if not match:
        return None
    val = (match.group(1) or match.group(2) or '').strip()
    return f'({val})' if val and not val.startswith('(') else (val or None)


# Symbol candidates: token-level LaTeX scan (api-v02 §1.3).
GREEK = frozenset('alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi pi varpi rho varrho sigma varsigma tau upsilon phi varphi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega'.split())
MODIFIERS = frozenset('hat tilde bar vec dot ddot widehat widetilde overline mathbf boldsymbol bm mathcal mathbb'.split())
NAMED = frozenset('mathrm operatorname'.split())
BUILTIN_NAMES = frozenset('PE TISO FFN head pos'.split())
OPERATORS = frozenset('''softmax Softmax Attention MultiHead Concat LayerNorm ReLU max min argmax argmin sin cos tan
    exp log ln lim sup inf sum prod det tr diag sigmoid tanh mean var std arg mod'''.split())
SUP_LABEL = re.compile(r'(?:[A-Za-z]{1,3}|\\(?:top|prime|ast|star|dagger)|\*|\'+)')
TEXT = r'\\(?:text(?:bf|it|rm|sf|tt|normal)?|mbox)\s*\{(?:[^{}]|\{[^{}]*\})*\}'
TOKEN = re.compile(TEXT + r'|\\[A-Za-z]+|\\.|[A-Za-z]|\d+(?:\.\d+)?|\S')


def _tokens(latex):
    return TOKEN.findall(latex)


def _group(tokens, i):
    """Return (inner tokens, next index) for a group or a single token at i."""
    if i >= len(tokens):
        return [], i
    if tokens[i] != '{':
        return [tokens[i]], i + 1
    depth, j = 0, i
    while j < len(tokens):
        depth += {'{': 1, '}': -1}.get(tokens[j], 0)
        if depth == 0:
            return tokens[i + 1:j], j + 1
        j += 1
    return tokens[i + 1:], len(tokens)


def _split_run(run, names):
    if len(run) == 1 or run in names or run in OPERATORS:
        return [run]
    if len(run) >= 3 and sum(ch.islower() for ch in run) >= 2:
        return []  # an unrecognized word (often garbled decoding), not a product
    parts, i = [], 0
    lexicon = sorted((w for w in BUILTIN_NAMES | OPERATORS), key=len, reverse=True)
    while i < len(run):
        word = next((w for w in lexicon if run.startswith(w, i)), run[i])
        parts.append(word)
        i += len(word)
    return parts


def _symbols(tokens, names, emit, *, in_index=False):
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        atom, kind = None, None  # kind: letter | name | modified | operator
        if re.match(TEXT, tok):
            i += 1
            word = re.findall(r'[A-Za-z]+', re.sub(r'\\[A-Za-z]+', ' ', tok[tok.index('{'):]))
            if not (word and i < len(tokens) and tokens[i] in ('_', '^')):
                continue  # natural language
            atom, kind = word[-1], 'operator' if word[-1] in OPERATORS else 'name'
        elif tok.startswith('\\') and tok[1:] in MODIFIERS:
            inner, i = _group(tokens, i + 1)
            if len(inner) == 1 and (len(inner[0]) == 1 and inner[0].isalpha() or inner[0][1:] in GREEK):
                atom, kind = tok + '{' + inner[0] + '}', 'modified'
            else:
                _symbols(inner, names, emit, in_index=in_index)
                continue
        elif tok.startswith('\\') and tok[1:] in NAMED:
            inner, i = _group(tokens, i + 1)
            word = ''.join(inner)
            if word.isalpha():
                atom, kind = (tok + '{' + word + '}', 'name') if word not in OPERATORS else (None, 'operator')
            if atom is None:
                if kind != 'operator':
                    _symbols(inner, names, emit, in_index=in_index)
                continue
        elif tok.startswith('\\') and tok[1:] in GREEK:
            atom, kind, i = tok, 'letter', i + 1
        elif len(tok) == 1 and tok.isalpha():
            j = i
            while j < len(tokens) and len(tokens[j]) == 1 and tokens[j].isalpha():
                j += 1
            parts = _split_run(''.join(tokens[i:j]), names)
            if not parts:
                i = j
                continue
            for word in parts[:-1]:
                if word not in OPERATORS and not in_index:
                    emit(word, None, None, 'letter' if len(word) == 1 else 'name')
            atom = parts[-1]
            kind = 'operator' if atom in OPERATORS else 'letter' if len(atom) == 1 else 'name'
            i = j
        elif tok == '{':
            inner, i = _group(tokens, i)
            _symbols(inner, names, emit, in_index=in_index)
            continue
        else:
            base = tokens[i - 1] if i else None
            i += 1
            if tok in ('_', '^') and i < len(tokens):  # index without an atom
                inner, i = _group(tokens, i)
                # A power of a number or bracket is ordinary math; an index with no
                # base (e.g. a formula-leading ^{as}) is only an index label.
                power = tok == '^' and base is not None and re.fullmatch(r'[\d.]+|[)\]|]', base)
                _symbols(inner, names, emit, in_index=in_index or not power)
            continue
        sub = sup = None
        while i < len(tokens) and tokens[i] in ('_', '^'):
            op = tokens[i]
            inner, i = _group(tokens, i + 1)
            text = ''.join(inner)
            if not re.search(r'[A-Za-z0-9]', text):
                continue  # punctuation only, e.g. step_{-}num: not an index
            if op == '_' and sub is None:
                sub = text
                _symbols(inner, names, emit, in_index=True)
            elif op == '^' and sup is None and SUP_LABEL.fullmatch(text):
                sup = text
            else:
                _symbols(inner, names, emit, in_index=False)
        if kind == 'operator':
            continue
        if kind == 'name' and sub is None and sup is None and i < len(tokens) and tokens[i] in ('(', r'\left'):
            continue  # function application such as Attention(Q, K, V)
        if in_index and sub is None and sup is None and kind != 'modified':
            continue
        emit(atom, sub, sup, kind)


def formula_symbols(latex, names=frozenset()):
    """Yield normalized symbol candidates for one formula (api-v02 §1.3)."""
    out = []

    def emit(atom, sub, sup, kind):
        latex = atom + ('_{' + sub + '}' if sub is not None else '') + ('^{' + sup + '}' if sup is not None else '')
        if kind == 'name' and sub is not None:
            out.append(atom)
        out.append(latex)
    _symbols(_tokens(latex), frozenset(names) | BUILTIN_NAMES, emit)
    return list(dict.fromkeys(out))


def symbol_flat(latex):
    modifier = 'tilde' if r'\tilde' in latex else 'hat' if r'\hat' in latex else ''
    stripped = re.sub(r'\\(?:' + '|'.join(MODIFIERS | NAMED) + r')(?![A-Za-z])|[{}_^\\\s]', '', latex)
    return modifier + stripped


def body_names(blocks):
    """Words written as standalone names in body prose (math spans excluded)."""
    words = set()
    for b in blocks:
        if b.role == 'body' and b.type in {'paragraph', 'heading'}:
            prose = re.sub(r'\$\$.*?\$\$|\$[^$]*\$', ' ', b.markdown_latex, flags=re.S)
            words.update(w for w in re.findall(r'(?<![A-Za-z0-9_])[A-Za-z]{2,}(?![A-Za-z0-9_])', prose))
    return frozenset(words)


def _coverage(inner, outer):
    area = (inner[2] - inner[0]) * (inner[3] - inner[1])
    if area <= 0:
        return 0
    w = max(0, min(inner[2], outer[2]) - max(inner[0], outer[0]))
    h = max(0, min(inner[3], outer[3]) - max(inner[1], outer[1]))
    return w * h / area


# Some PDFs print a line-number gutter in the page margin.  The numbers are
# ordinary paragraph blocks in the text layer (e.g. ``000``…``485``), so they
# must be recognised from their geometry and their consecutive values rather
# than from a fixed page band.
LINE_NUMBER_TEXT = re.compile(r'\d{1,4}')
LINE_NUMBER_MIN = 8
LINE_NUMBER_BIG = 20
LINE_NUMBER_X_TOLERANCE = .012
LINE_NUMBER_MAX_WIDTH = .08
LINE_NUMBER_WIDTH_TOLERANCE = .02
LINE_NUMBER_MARGIN = .02


def _median(values):
    ordered = sorted(values)
    return ordered[len(ordered) // 2] if ordered else None


def _left_edge_clusters(items):
    clusters = []
    for block in sorted(items, key=lambda item: item.bbox[0]):
        for cluster in clusters:
            if abs(cluster[0].bbox[0] - block.bbox[0]) <= LINE_NUMBER_X_TOLERANCE:
                cluster.append(block)
                break
        else:
            clusters.append([block])
    return clusters


def _mark_line_number_gutters(blocks):
    by_page = {}
    for block in blocks:
        if (block.role != 'body' or block.type != 'paragraph' or not block.page
                or not block.bbox):
            continue
        if not LINE_NUMBER_TEXT.fullmatch(block.markdown_latex.strip()):
            continue
        by_page.setdefault(block.page, []).append(block)
    if not by_page:
        return
    clusters = []
    for page, numeric in by_page.items():
        numeric_ids = {block.block_id for block in numeric}
        page_blocks = [block for block in blocks if block.page == page and block.bbox]
        body_blocks = [block for block in page_blocks
                       if block.role == 'body' and block.type == 'paragraph'
                       and block.block_id not in numeric_ids]
        body_left = _median([block.bbox[0] for block in body_blocks])
        body_right = _median([block.bbox[2] for block in body_blocks])
        for cluster in _left_edge_clusters(numeric):
            if len(cluster) < LINE_NUMBER_MIN:
                continue
            ordered = sorted(cluster, key=lambda item: (item.bbox[1], item.bbox[0]))
            values = [int(item.markdown_latex.strip()) for item in ordered]
            if any(right != left + 1 for left, right in zip(values, values[1:])):
                continue
            widths = [item.bbox[2] - item.bbox[0] for item in ordered]
            if max(widths) > LINE_NUMBER_MAX_WIDTH:
                continue
            if max(widths) - min(widths) > LINE_NUMBER_WIDTH_TOLERANCE:
                continue
            left = min(item.bbox[0] for item in ordered)
            right = max(item.bbox[2] for item in ordered)
            in_margin = ((body_left is not None and right <= body_left - LINE_NUMBER_MARGIN)
                         or (body_right is not None and left >= body_right + LINE_NUMBER_MARGIN))
            if not in_margin and not (body_left is None and len(ordered) >= LINE_NUMBER_BIG
                                      and max(widths) <= LINE_NUMBER_MAX_WIDTH / 2):
                continue
            clusters.append((page, ordered, values))
    marked = set()
    for _page, ordered, _values in clusters:
        if len(ordered) >= LINE_NUMBER_BIG:
            marked.update(item.block_id for item in ordered)
    # A gutter may restart or continue across pages; either way, a small
    # cluster is accepted when another page has an adjacent consecutive run.
    for _page, ordered, values in clusters:
        for _other_page, other, other_values in clusters:
            if ordered is other:
                continue
            if (other_values[0] == values[-1] + 1
                    or other_values[-1] == values[0] - 1):
                marked.update(item.block_id for item in ordered)
                marked.update(item.block_id for item in other)
    for block in blocks:
        if block.block_id in marked:
            block.role = 'page_furniture'


def mark_decorative_figures(blocks, figs=None):
    """Mark tiny uncaptioned inline icon/emoji figure blocks as page_furniture."""
    kept_block_ids = set()
    if figs is not None:
        for fig in figs:
            kept_block_ids.update(fig.get('block_ids') or [])
    for block in blocks:
        if block.role != 'body' or block.type != 'figure':
            continue
        if figs is not None:
            if block.block_id not in kept_block_ids:
                block.role = 'page_furniture'
            continue
        text = (block.markdown_latex or '').replace('<!-- image -->', '').strip()
        if is_decorative_figure_box(block.bbox, has_caption=bool(text)):
            block.role = 'page_furniture'


def filter_decorative_structure_figures(data: dict) -> dict:
    """Non-destructively filter tiny decorative figures from cached structure payloads."""
    figures = data.get('figures')
    if not isinstance(figures, list):
        return data
    kept = [
        fig for fig in figures
        if not is_decorative_figure_box(
            fig.get('bbox'),
            has_caption=bool(fig.get('number') or (fig.get('caption') or '').strip()),
        )
    ]
    if len(kept) == len(figures):
        return data
    updated = dict(data)
    updated['figures'] = kept
    kept_ids = {fig.get('figure_id') for fig in kept}
    if updated.get('hero_figure_id') not in kept_ids:
        updated['hero_figure_id'] = (
            max(kept, key=lambda f: f.get('hero_score', 0)).get('figure_id') if kept else None
        )
    return updated


PROSE_ASSIGNMENT = re.compile(
    r'(?<![A-Za-z0-9_])([A-Za-z])\s*=\s*(?:\d+(?:\.\d+)?)')
PROSE_DEFINITION = re.compile(
    r'(?<![A-Za-z0-9_])([A-Za-z])\s+is\s+the\b', re.I)
PROSE_VARIABLE_STOP = frozenset({'a'})


def _add_symbol(symbols, latex, flat, block, kind):
    item = symbols.setdefault(latex, dict(
        symbol_id=hashlib.sha256(latex.encode()).hexdigest()[:12],
        latex=latex, flat=flat, occurrences=[]))
    occurrence = dict(block_id=block.block_id, kind=kind)
    if occurrence not in item['occurrences']:
        item['occurrences'].append(occurrence)


def collect_symbol_candidates(blocks):
    """Formula symbols plus conservative flattened/prose definitions.

    Formula enrichment is optional, so a variable such as ``h = 8`` in prose
    only exists as ordinary paragraph text.  It still has to reach the symbols
    prompt (v0.2 §9.2 requires ``h``); a single letter is accepted only when
    the paragraph assigns it a value or defines it as "X is the ...".
    """
    symbols = {}
    names = body_names(blocks)
    for block in blocks:
        if block.role != 'body':
            continue
        for fragment in re.findall(
                r'\$\$(.*?)\$\$|(?<!\$)\$(?!\$)(.*?)(?<!\$)\$(?!\$)', block.markdown_latex, re.S):
            for match in formula_symbols(fragment[0] or fragment[1], names):
                _add_symbol(symbols, match, symbol_flat(match), block,
                            'equation' if block.type == 'equation' else 'inline')
    # Preserve unambiguous flattened Docling subscripts even before enrichment.
    for block in blocks:
        if block.role != 'body' or block.type != 'paragraph':
            continue
        for flat in re.findall(r'(?<![A-Za-z])(?:d(?:model|ff|k|v)|W[ijk][QKVO])(?![A-Za-z])',
                               block.markdown_latex):
            if flat.startswith('d'):
                latex = 'd_{' + flat[1:] + '}'
            else:
                latex = 'W_{' + flat[1] + '}^{' + flat[2] + '}'
            _add_symbol(symbols, latex, flat, block, 'inline')
    for block in blocks:
        if block.role != 'body' or block.type != 'paragraph':
            continue
        letters = [match.group(1) for match in PROSE_ASSIGNMENT.finditer(block.markdown_latex)]
        letters += [match.group(1) for match in PROSE_DEFINITION.finditer(block.markdown_latex)]
        for letter in dict.fromkeys(letters):
            if letter in PROSE_VARIABLE_STOP:
                continue
            _add_symbol(symbols, letter, letter, block, 'inline')
    return list(symbols.values())


def annotate_blocks(blocks):
    figs = extract_figures(blocks)
    by_id = {b.block_id: b for b in blocks}
    for b in blocks:
        b.role = 'body'
        if b.type in {'paragraph', 'heading'} and b.bbox and b.page:
            choices = []
            for fig in figs:
                for ident in fig['block_ids']:
                    pic = by_id[ident]
                    if pic.page == b.page and pic.bbox:
                        choices.append((_coverage(b.bbox, pic.bbox), fig['figure_id']))
            if choices:
                overlap, ident = max(choices)
                if overlap >= .90:
                    b.role, b.figure_id = 'figure_label', ident
    furniture = {}
    for b in blocks:
        if b.role == 'body' and b.page and b.bbox and b.type == 'paragraph' and (b.bbox[3] <= .06 or b.bbox[1] >= .94):
            key = b.markdown_latex.strip()
            if key:
                furniture.setdefault(key, set()).add(b.page)
    for b in blocks:
        if b.role == 'body' and b.page and b.bbox and b.type == 'paragraph' and (b.bbox[3] <= .06 or b.bbox[1] >= .94):
            text = b.markdown_latex.strip()
            if re.fullmatch(r'\d+', text) or len(furniture.get(text, set())) >= 2:
                b.role = 'page_furniture'
    _mark_line_number_gutters(blocks)
    mark_decorative_figures(blocks, figs)
    for fig in figs:
        for ident in fig['block_ids']:
            by_id[ident].figure_id = fig['figure_id']
        caption_id = fig['caption_block_id']
        if caption_id in by_id:
            by_id[caption_id].figure_id = fig['figure_id']
    unknown = 0
    seen_tables = set()
    for idx, b in enumerate(blocks):
        if b.type == 'table':
            match = _table_caption_match(blocks, idx)
            if match:
                base = f'tab-{match[2]}'
            else:
                unknown += 1
                base = f'tab-u{unknown}'
            if base not in seen_tables:
                table_id = base
            else:
                suffix = 2
                while f'{base}-{suffix}' in seen_tables:
                    suffix += 1
                table_id = f'{base}-{suffix}'
            seen_tables.add(table_id)
            b.table_id = table_id
    return figs


def _crop(paper_id, version, ident, page, bbox, pdf, source):
    if not bbox or not page or source == 'docx':
        return None
    region = [max(0, bbox[0]-.01), max(0, bbox[1]-.01), min(1, bbox[2]+.01), min(1, bbox[3]+.01)]
    with closing(pdf[page-1]) as p:
        pw, ph = p.get_size()
    width, height = (region[2]-region[0])*pw, (region[3]-region[1])*ph
    scale = min(4, 1600 / width)
    return dict(crop_id=ident, url=f'/api/papers/{paper_id}/crops/{ident}.png?v={version}',
                page=page, region=region, width_px=round(width*scale), height_px=round(height*scale))


def build_structure(doc, viewer, *, doc_version=None):
    blocks = doc.blocks
    figs = annotate_blocks(blocks)
    version = doc_version or digest(doc.model_dump(mode='json'))
    tables, equations, sections = [], [], []
    block_lookup = {b.block_id: b for b in blocks}
    appendix_index = next((i for i,b in enumerate(blocks) if b.type == 'heading' and re.match(r'^(?:References|Appendix|参考文献|附录)\b', b.markdown_latex.lstrip('# ').strip(), re.I)), len(blocks))
    block_order = {b.block_id: i for i,b in enumerate(blocks)}
    with pdfium.PdfDocument(viewer) as pdf:
        for f in figs:
            f['label_block_ids'] = [b.block_id for b in blocks if b.role == 'figure_label' and b.figure_id == f['figure_id']]
            f['mention_block_ids'] = [
                b.block_id for b in blocks
                if b.role == 'body' and b.type == 'paragraph' and f['number']
                and (
                    re.search(r'\b(?:Fig\.?|Figure)\s*' + re.escape(f['number']) + r'\b', b.markdown_latex, re.I)
                    or re.search(r'图\s*' + re.escape(f['number']) + r'(?!\d)', b.markdown_latex)
                )
            ]
            f['crop'] = _crop(doc.paper_id, version, f['figure_id'], f['page'], f['bbox'], pdf, doc.source_type)
            f['hero_score'] = (3 if f['number'] == '1' else 0) + (3 if re.search(r'overview|architecture|framework|pipeline|model|方法|框架', f['caption'] or '', re.I) else 0)
            mentions = [block_lookup[ident] for ident in f['mention_block_ids']]
            f['hero_score'] += min(3, sum(1 for mention in mentions if any(re.search(r'introduction|method|model|引言|方法', block_lookup[part].markdown_latex, re.I) for part in mention.section_path if part in block_lookup)))
            if f['bbox'] and (f['bbox'][2]-f['bbox'][0])*(f['bbox'][3]-f['bbox'][1]) >= .3:
                f['hero_score'] += 2
            if any(block_order[ident] >= appendix_index for ident in f['block_ids']):
                f['hero_score'] -= 5
        for idx, b in enumerate(blocks):
            if b.type == 'table':
                m = _table_caption_match(blocks, idx)
                number = m[2] if m else None
                grid = docling_grid(b.table_id, b.table_data) if b.table_data else markdown_grid(b.table_id, b.markdown_latex)
                if grid and b.page and doc.source_type != 'docx':
                    recover_pdf_exponents(grid, pdf, b.page)
                tables.append(dict(table_id=b.table_id, number=number, label=f'Table {number}' if number else None,
                    caption=m[3].split('\n\n')[0].strip() if m else None, block_id=b.block_id, page=b.page, bbox=b.bbox,
                    crop=_crop(doc.paper_id, version, b.table_id, b.page, b.bbox, pdf, doc.source_type), grid=grid))
            elif b.type == 'equation':
                decoded = b.markdown_latex.startswith('$$') and 'formula-not-decoded' not in b.markdown_latex
                latex_body = b.markdown_latex.strip('$\n ') if decoded else None
                equations.append(dict(equation_id=b.block_id, number=_equation_number(b.markdown_latex), latex=latex_body,
                    decoded=decoded, page=b.page, bbox=b.bbox,
                    crop=_crop(doc.paper_id, version, 'eq-'+b.block_id, b.page, b.bbox, pdf, doc.source_type)))
    in_appendix = False
    for b in blocks:
        if b.type != 'heading' or b.role != 'body':
            continue
        text = b.markdown_latex.lstrip('# ').strip()
        if re.match(r'^(?:References|Appendix|参考文献|附录)\b', text, re.I):
            in_appendix = True
        number = re.match(r'^(\d+(?:\.\d+)*)(?:[.)])?\s+', text)
        content = [x for x in blocks if b.block_id in x.section_path and x.role == 'body']
        sections.append(dict(section_id=b.block_id, number=number[1] if number else None, title=text,
            level=b.heading_level or 1, page=b.page, block_count=len(content),
            word_count=sum(_word_count(x.markdown_latex) for x in content),
            heat_unit=(b.heading_level == 1 and not in_appendix), in_appendix=in_appendix))
    total = sum(_word_count(x.markdown_latex) for x in blocks if x.role == 'body')
    for section in sections:
        if section['heat_unit'] and section['word_count'] > total * .25:
            children = [child for child in sections if not child['in_appendix'] and child['level'] == section['level'] + 1 and section['section_id'] in next(b.section_path for b in blocks if b.block_id == child['section_id'])]
            if children:
                section['heat_unit'] = False
                for child in children:
                    child['heat_unit'] = True
    appendix = next((section for section in sections if section['in_appendix']), None)
    if appendix:
        appendix['heat_unit'] = True
    symbols = collect_symbol_candidates(blocks)
    hero = max(figs, key=lambda f: f['hero_score'])['figure_id'] if figs else None
    return dict(paper_id=doc.paper_id, doc_version=version, structure_schema=1, figures=figs, tables=tables,
                equations=equations, symbol_candidates=symbols, sections=sections, hero_figure_id=hero,
                readable_block_count=sum(b.role == 'body' for b in blocks))
