"""Conservative extraction of a table grid from Docling's Markdown output.

Markdown has no reliable information about merged cells or cell coordinates; such
information must not be inferred from visual alignment or the numeric values.
"""
import math
import re

_SEPARATOR = re.compile(r'^\s*:?-{3,}:?\s*$')
_NUMBER = r'[+-]?(?:\d+(?:\.\d*)?|\.\d+)'
_FLAT = re.compile(r'^\d+(?:\.\d+)?\s*[·×x]\s*10\d{1,3}$', re.I)
_MAX_EXPONENT = 300


def _safe_float(text):
    try:
        value = float(text)
    except (ValueError, OverflowError):
        return None
    return value if math.isfinite(value) else None


def _safe_scientific(mantissa, exponent_text):
    try:
        exp = int(exponent_text)
    except ValueError:
        return None
    if abs(exp) > _MAX_EXPONENT:
        return None
    base = _safe_float(mantissa)
    if base is None:
        return None
    try:
        value = base * (10.0 ** exp)
    except OverflowError:
        return None
    return value if math.isfinite(value) else None


def _comma_style(text):
    text = text.replace('−', '-')
    tokens = re.findall(r'[+-]?\d[\d.,]*', text)
    styles = set()
    for token in tokens:
        if ',' not in token:
            continue
        if '.' in token:
            styles.add('decimal' if token.rfind(',') > token.rfind('.') else 'grouped')
        elif token.count(',') > 1:
            styles.add('grouped' if re.fullmatch(r'[+-]?\d{1,3}(?:,\d{3})+', token) else 'invalid')
        else:
            left, right = token.lstrip('+-').split(',')
            if not right or not left:
                styles.add('invalid')
            elif len(right) != 3:
                styles.add('decimal')
            else:
                styles.add('ambiguous')
    return styles


def _dot_grouped(text):
    return any(re.fullmatch(r'[+-]?\d{1,3}(?:\.\d{3})+', token)
               for token in re.findall(r'[+-]?\d[\d.,]*', text.replace('−', '-')))


def _normalize_commas(clean, style=None):
    styles = _comma_style(clean)
    definite = styles - {'ambiguous'}
    if 'invalid' in definite or len(definite) > 1:
        return None
    inferred = next(iter(definite), style)
    if 'ambiguous' in styles:
        return None
    if not styles:
        # In a decimal-comma column a dot followed by full 3-digit groups may be a
        # European thousands separator (1.234 = 1234), so the value is ambiguous.
        if style == 'decimal' and _dot_grouped(clean):
            return None
        return clean
    if inferred == 'decimal':
        # Dots are grouping separators only when they form complete 3-digit groups.
        for token in re.findall(r'[+-]?\d[\d.,]*', clean):
            if '.' in token and not re.fullmatch(r'[+-]?\d{1,3}(?:\.\d{3})+,\d+', token):
                return None
        return clean.replace('.', '').replace(',', '.')
    if inferred == 'grouped':
        for token in re.findall(r'[+-]?\d[\d.,]*', clean):
            if ',' in token and not re.fullmatch(r'[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?', token):
                return None
        return clean.replace(',', '')
    return None


def parse_value(text, *, comma_style=None):
    bold = bool(re.search(r'\*\*.+?\*\*', text))
    text = re.sub(r'\*\*(.*?)\*\*', r'\1', text).strip()
    clean = re.sub(r'[*†‡]+$', '', text).strip().replace('−', '-')
    clean = _normalize_commas(clean, comma_style)
    result = dict(text=text, bold=bold, value=None, value_kind='text', pm=None,
                  exponent_flattened=False, recovered_text=None)
    if clean is None:
        return result
    if not clean or clean in {'-', '–', '—'}:
        result['value_kind'] = 'empty'
    elif _FLAT.fullmatch(clean):
        result['exponent_flattened'] = True
        result['value_kind'] = 'scientific'
    elif re.fullmatch(fr'{_NUMBER}\s*[–—-]\s*{_NUMBER}', clean):
        result['value_kind'] = 'range'
    elif m := re.fullmatch(fr'({_NUMBER})\s*±\s*({_NUMBER})', clean):
        val, pm = _safe_float(m[1]), _safe_float(m[2])
        if val is not None and pm is not None:
            result.update(value=val, pm=pm, value_kind='number')
    elif m := re.fullmatch(fr'({_NUMBER})\s*(%)?', clean):
        val = _safe_float(m[1])
        if val is not None:
            result.update(value=val, value_kind='percent' if m[2] else 'number')
    elif m := re.fullmatch(fr'({_NUMBER})\s*[·×x]\s*10\^\{{?([+-]?\d+)\}}?', clean, re.I):
        val = _safe_scientific(m[1], m[2])
        if val is not None:
            result.update(value=val, value_kind='scientific')
    return result


def markdown_grid(table_id, markdown):
    lines = [line.strip() for line in markdown.splitlines() if line.strip().startswith('|')]
    rows = [[c.strip() for c in line.strip('|').split('|')] for line in lines]
    if len(rows) < 2 or not all(_SEPARATOR.fullmatch(c) for c in rows[1]):
        return None
    rows.pop(1)
    ncols = len(rows[0])
    if not ncols or any(len(row) != ncols for row in rows):
        return None
    cells = []
    for row_index, row in enumerate(rows):
        for col_index, raw in enumerate(row):
            value = parse_value(raw)
            cells.append(dict(cell_id=f'{table_id}:r{row_index}:c{col_index}', row=row_index,
                col=col_index, row_span=1, col_span=1, is_header=row_index == 0 or col_index == 0,
                **value, row_header=parse_value(row[0])['text'] if row_index else '',
                col_header=parse_value(rows[0][col_index])['text'], bbox=None))
    # Markdown serialization discards span metadata; it cannot establish that the
    # original PDF had no merged or multi-level header cells.
    return dict(n_rows=len(rows), n_cols=ncols, header_rows=1, header_cols=1,
                confidence='low', cells=cells)


def docling_grid(table_id, data):
    """Expand Docling's span metadata while retaining each source cell's geometry."""
    nrows, ncols = data['n_rows'], data['n_cols']
    if nrows <= 0 or ncols <= 0:
        return None
    occupancy = {}
    cells = []
    reliable = True
    for item in data['cells']:
        r, c = item['row'], item['col']
        rs, cs = item['row_span'], item['col_span']
        if item['text'].strip() and not item['bbox']:
            reliable = False
        if rs < 1 or cs < 1 or r < 0 or c < 0 or r+rs > nrows or c+cs > ncols:
            reliable = False
            continue
        for rr in range(r, r+rs):
            for cc in range(c, c+cs):
                if (rr, cc) in occupancy:
                    reliable = False
                occupancy[rr, cc] = item
        cells.append(item)
    header_rows = max((x['row']+x['row_span'] for x in cells if x['column_header']), default=0)
    if not header_rows or header_rows >= nrows:
        reliable = False
    header_cols = max((x['col']+x['col_span'] for x in cells if x['row_header']), default=0)
    if not header_cols:
        header_cols = 1
        reliable = False
    column_styles = {}
    for col in range(header_cols, ncols):
        styles = set()
        for item in cells:
            if item['col'] == col and item['row'] >= header_rows:
                styles.update(_comma_style(item['text']))
        definite = styles - {'ambiguous'}
        column_styles[col] = next(iter(definite)) if len(definite) == 1 and 'invalid' not in definite else None
        if 'invalid' in definite or len(definite) > 1 or 'ambiguous' in styles:
            reliable = False
        if column_styles[col] == 'decimal' and any(item['col'] == col and item['row'] >= header_rows
                and ',' not in item['text'] and _dot_grouped(item['text']) for item in cells):
            reliable = False
    result = []
    for r in range(nrows):
        for c in range(ncols):
            item = occupancy.get((r,c))
            if item and (item['row'],item['col']) != (r,c):
                continue
            item = item or dict(row=r,col=c,row_span=1,col_span=1,text='',bbox=None,column_header=False,row_header=False)
            row_parts = []
            for cc in range(header_cols):
                head = occupancy.get((r,cc))
                if head and head['text'] and head['text'] not in row_parts:
                    row_parts.append(head['text'])
            col_parts = []
            for rr in range(header_rows):
                head = occupancy.get((rr,c))
                if head and head['text'] and head['text'] not in col_parts:
                    col_parts.append(head['text'])
            value = parse_value(item['text'], comma_style=column_styles.get(c))
            result.append(dict(cell_id=f'{table_id}:r{r}:c{c}',row=r,col=c,
                row_span=item['row_span'],col_span=item['col_span'],is_header=r<header_rows or c<header_cols,
                **value,row_header=' / '.join(row_parts),col_header=' / '.join(col_parts),bbox=item['bbox']))
    return dict(n_rows=nrows,n_cols=ncols,header_rows=header_rows,header_cols=header_cols,
                confidence='high' if reliable else 'low',cells=result)


def recover_pdf_exponents(grid, pdf, page_number):
    """Recover a flattened power only when glyph size and baseline support it."""
    from contextlib import closing
    import pypdfium2 as pdfium
    with closing(pdf[page_number-1]) as page:
        width, height = page.get_size()
        with closing(page.get_textpage()) as textpage:
            page_chars = []
            for i in range(textpage.count_chars()):
                try:
                    box = textpage.get_charbox(i)
                except pdfium.PdfiumError:
                    continue
                char = textpage.get_text_range(i, 1)
                if char and not char.isspace():
                    page_chars.append((char, box, pdfium.raw.FPDFText_GetFontSize(textpage.raw, i),
                                       pdfium.raw.FPDFText_GetFontWeight(textpage.raw, i)))
            for cell in grid['cells']:
                if not cell['bbox']:
                    continue
                x0,y0,x1,y1 = cell['bbox']
                chars = []
                for char in page_chars:
                    box = char[1]
                    x,y = (box[0]+box[2])/2/width, 1-(box[1]+box[3])/2/height
                    if x0-.001 <= x <= x1+.001 and y0-.001 <= y <= y1+.001:
                        chars.append(char)
                glyph_text = ''.join(x[0] for x in chars)
                expected = re.sub(r'\s+', '', cell['text'])
                weights = [x[3] for x in chars if x[0].isalnum() and x[3] > 0]
                if glyph_text == expected and weights and all(weight >= 600 for weight in weights):
                    cell['bold'] = True
                if not cell['exponent_flattened']:
                    continue
                match = re.fullmatch(r'(\d+(?:\.\d+)?)\s*[·×x]\s*10(\d{1,3})', cell['text'], re.I)
                if not match:
                    continue
                raw = ''.join(x[0] for x in chars).replace('×','·').replace('x','·')
                target = (match[1]+'·10'+match[2]).replace('×','·')
                if raw != target:
                    continue
                exponent = chars[-len(match[2]):]
                base = chars[-len(match[2])-2:-len(match[2])]
                if len(base) != 2 or not exponent:
                    continue
                base_size = max(x[2] for x in base)
                base_y = min(x[1][1] for x in base)
                base_height = max(x[1][3]-x[1][1] for x in base)
                if base_size > 0 and all(x[2] <= base_size*.85 and x[1][1] > base_y + base_height*.1 for x in exponent):
                    val = _safe_scientific(match[1], match[2])
                    if val is not None:
                        cell['recovered_text'] = f'{match[1]}×10^{match[2]}'
                        cell['value'] = val
