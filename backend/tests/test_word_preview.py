from docx import Document
from docx.oxml import parse_xml
import pytest

from peruse.config import Settings
from peruse.parsing import DoclingParser, convert_word
from peruse.schema import Metadata


def test_word_coordinates_are_from_rendered_preview(tmp_path):
    soffice = Settings.from_env().soffice
    if not soffice.is_file():
        pytest.skip("LibreOffice is required for the Word preview integration test")
    original = tmp_path / "公式 example.docx"
    preview = tmp_path / "viewer.pdf"
    source = Document()
    source.add_heading("Preview alignment", 1)
    namespace = "http://schemas.openxmlformats.org/officeDocument/2006/math"
    source.add_paragraph()._p.append(parse_xml(
        f'<m:oMath xmlns:m="{namespace}"><m:r><m:t>a+b=12</m:t></m:r></m:oMath>'
    ))
    source.add_page_break()
    source.add_heading("Independent calibration", 1)
    source.add_paragraph()._p.append(parse_xml(
        f'<m:oMath xmlns:m="{namespace}"><m:f><m:num><m:r><m:t>x</m:t></m:r></m:num>'
        '<m:den><m:r><m:t>y</m:t></m:r></m:den></m:f></m:oMath>'
    ))
    source.save(original)

    convert_word(soffice, original, preview)
    document = DoclingParser().parse("word", "docx", original, preview, Metadata(title="Test"))
    assert document.metadata.page_count == 2
    headings = [block for block in document.blocks if block.type == "heading"]
    assert [block.page for block in headings] == [1, 2]
    assert all(block.bbox for block in headings)
    equation, fraction = [block for block in document.blocks if block.type == "equation"]
    assert (equation.markdown_latex, equation.page) == ("$$\na+b=12\n$$", 1)
    assert equation.bbox
    assert equation.bbox[1] > headings[0].bbox[3]
    assert fraction.markdown_latex == "$$\n\\frac{x}{y}\n$$"
    assert (fraction.page, fraction.bbox) == (None, None)
    assert fraction.section_path == [headings[1].block_id]
