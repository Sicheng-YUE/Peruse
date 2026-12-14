"""Tests for Peruse 2.1 adaptive visual workbench planner & routing."""

from peruse.adaptive import _classify_paper, _clean_latex, _route_tabs


def test_clean_latex_collapses_ocr_spacing():
    assert "Attention(Q, K, V)" in _clean_latex("A t t e n t i o n ( Q , K , V ) = \\text {softmax}") or "Attention" in _clean_latex("A t t e n t i o n")


def test_classify_math_arch_paper():
    doc = {"metadata": {"title": "Synthetic Neural Attention Architecture", "abstract": "Transformer encoder decoder attention"}}
    structure = {
        "sections": [{"section_id": "s1", "title": "3.2 Scaled Dot-Product Attention"}],
        "equations": [{"equation_id": f"e{i}", "latex": f"y_{i} = \\text{{softmax}}(QK^T / \\sqrt{{d_k}})"} for i in range(5)],
        "tables": [{"table_id": "t1", "caption": "Variations on the Transformer architecture"}],
        "figures": [{"figure_id": "f1"}],
        "symbol_candidates": [{"symbol_id": f"sym{i}"} for i in range(18)],
    }
    arch_id, fp, _ = _classify_paper(doc, structure, {})
    assert arch_id == "math_arch"
    assert fp["equations"] == 5
    rec, hidden = _route_tabs(arch_id, {"equation_lab": {"equations": [1]}, "ablation_lab": {"variants": [1]}}, fp, True)
    rec_ids = [t["id"] for t in rec]
    assert "equation_lab" in rec_ids
    assert "ablation_lab" in rec_ids
    assert "symbols" in rec_ids
    assert any(h["id"] == "clinical_cohort" for h in hidden)


def test_classify_benchmark_empirical_hides_equations_and_symbols():
    doc = {"metadata": {"title": "Synthetic Multimodal Evaluation Benchmark", "abstract": "Overall performance across Base, Medium, Hard splits"}}
    structure = {
        "sections": [{"section_id": "s1", "title": "5 Main Results and Degradation Split"}],
        "equations": [{"equation_id": "e1", "latex": ""}],
        "tables": [{"table_id": f"t{i}", "caption": "Overall performance comparison"} for i in range(12)],
        "figures": [{"figure_id": f"f{i}"} for i in range(8)],
        "symbol_candidates": [{"symbol_id": "s1"}],
    }
    arch_id, fp, _ = _classify_paper(doc, structure, {})
    assert arch_id == "benchmark_empirical"
    assert fp["equations"] == 0
    rec, hidden = _route_tabs(
        arch_id,
        {"metric_gap": {"rows": [1]}, "slope_chart": {"series": [1]}, "failure_anatomy": {"items": [1]}},
        fp,
        True,
    )
    rec_ids = [t["id"] for t in rec]
    assert "metric_gap" in rec_ids
    assert "slope_chart" in rec_ids
    assert "equation_lab" not in rec_ids
    assert "symbols" not in rec_ids
    assert any(h["id"] == "symbols" for h in hidden)
