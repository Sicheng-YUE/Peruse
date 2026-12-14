"""Adaptive visual workbench planner & grounded widget generator for Peruse 2.1.

Provides two-level adaptivity:
1. Paper-level routing: inspects static structural fingerprints + existing cards
   (and optionally enriches via the configured LLM provider) to pick the best
   2-4 visual tabs for each paper while hiding irrelevant ones.
2. Section-level lens data: provides per-section plain-language beginner takeaways,
   deep insights, and key-term glosses so the right-pane "随读" tab morphs live
   as the reader scrolls through equations, tables, figures, and error analyses.
"""

from __future__ import annotations

import concurrent.futures
import html
import json
import logging
import re
from pathlib import Path
from typing import Any

from .guide_schema import Selection
from .guide_store import digest
from .schema import NormalizedPaperDoc, Problem

LOGGER = logging.getLogger(__name__)
ADAPTIVE_PLAN_VERSION = 3
PLAN_FILENAME = "adaptive_plan_v3.json"
BLOCK_LENSES_FILENAME = "adaptive_block_lenses.json"

ALL_WIDGET_META: dict[str, dict[str, str]] = {
    "equation_lab": {"emoji": "🧮", "label": "公式解剖台"},
    "metric_gap": {"emoji": "📊", "label": "指标落差图"},
    "slope_chart": {"emoji": "📉", "label": "走势坡度图"},
    "failure_anatomy": {"emoji": "🔍", "label": "局限与失败解剖"},
    "ablation_lab": {"emoji": "⚙️", "label": "消融实验台"},
    "clinical_cohort": {"emoji": "🏥", "label": "语料/队列体检"},
    "taxonomy_debate": {"emoji": "🌳", "label": "脉络与辩证板"},
    "modules": {"emoji": "🗺️", "label": "方法流图"},
    "symbols": {"emoji": "🔤", "label": "符号速查"},
}

ARCHETYPE_META: dict[str, dict[str, str]] = {
    "math_arch": {
        "emoji": "🧮",
        "label": "公式 / 架构重度论文",
        "default_tagline": "核心思想藏在关键公式与模块设计里，适合边拆公式、边看消融变体。",
        "default_analogy": "就像拆解一台精密发动机的图纸：先把每个核心公式拆成零件看懂，再拨动消融开关体会每个零件的重要性。",
    },
    "benchmark_empirical": {
        "emoji": "📊",
        "label": "基准评测 / 实证对比论文",
        "default_tagline": "几乎没有复杂推导，精华全在多模型横向对比、难度分层与失败案例里。",
        "default_analogy": "就像一场多学科压力测试榜单：重点不是背公式，而是一眼看清各选手在哪掉链子、难考题谁能反超。",
    },
    "clinical_corpus": {
        "emoji": "🏥",
        "label": "医学临床 / 语料标注论文",
        "default_tagline": "核心价值在于数据样本规模、标注规范可靠性（IAA）与临床落地边界。",
        "default_analogy": "就像一份临床体检与数据集质检报告：先看纳入样本靠不靠谱、医生/标注员意见一不一致，再看哪些类别最容易漏标。",
    },
    "system_ablation": {
        "emoji": "⚙️",
        "label": "系统优化 / 消融重度论文",
        "default_tagline": "亮点在于逐项工程优化带来的延迟、显存或吞吐收益，适合用消融开关直观验证。",
        "default_analogy": "就像给赛车做分步改装：每次只装一个套件，立刻看圈速快了多少、油耗省了多少。",
    },
    "survey_opinion": {
        "emoji": "🌳",
        "label": "综述 / 脉络观点论文",
        "default_tagline": "以文献分类演进、流派权衡与开放争议为主，适合用分类树与正反辩证板速览。",
        "default_analogy": "就像一张领域江湖地图：先理清各大门派怎么分工，再看每个流派的硬伤和未来突破口。",
    },
}


# ---------------------------------------------------------------------------
# Helpers: clean LaTeX & table grid parsing
# ---------------------------------------------------------------------------

def _clean_latex(raw: str | None) -> str:
    if not raw:
        return ""
    s = raw.strip()
    if not s:
        return ""
    # Collapse OCR single-letter spacing like "A t t e n t i o n" -> "Attention"
    s = re.sub(r"(?<![\\A-Za-z])(?:[A-Za-z]\s+){3,}[A-Za-z](?![A-Za-z])",
               lambda m: m.group(0).replace(" ", ""), s)
    # Collapse common OCR artifacts in known math tokens
    s = s.replace("\\min odl", "model").replace("\\text { ", "\\text{").replace("\\text {", "\\text{")
    s = re.sub(r"\s+([_^])", r"\1", s)
    s = re.sub(r"([_^])\s+\{", r"\1{", s)
    # Strip stray alignment "& & (1)" equation numbering outside aligned environments
    if "\\begin{" not in s:
        s = re.sub(r"\s*&\s*&\s*\(\s*\d+\s*\)\s*$", "", s)
        s = re.sub(r"\s*&\s*=", " =", s)
        s = s.replace("&", " ")
    s = re.sub(r"\s{2,}", " ", s)
    return s.strip()


def _is_substantive_latex(raw: str | None) -> bool:
    s = (raw or "").strip()
    if len(s) < 8:
        return False
    # Must contain some math operator or structure, not just plain numbers
    return bool(re.search(r"[=+\-*/\\^_]|\\frac|\\sum|\\max|\\min|softmax|Attention|log|sin|cos", s))


def _table_to_matrix(table: dict[str, Any]) -> list[list[str]]:
    grid = table.get("grid") or {}
    cells = grid.get("cells") or []
    if not cells:
        return []
    max_r = max((int(c.get("row", 0)) for c in cells), default=-1)
    max_c = max((int(c.get("col", 0)) for c in cells), default=-1)
    if max_r < 0 or max_c < 0:
        return []
    mat = [["" for _ in range(max_c + 1)] for _ in range(max_r + 1)]
    for c in cells:
        r, col = int(c.get("row", 0)), int(c.get("col", 0))
        txt = (c.get("text") or "").strip()
        if txt:
            mat[r][col] = txt
    return mat


def _parse_float(val: str) -> float | None:
    if not val:
        return None
    m = re.search(r"-?\d+(?:\.\d+)?", val.replace(",", ""))
    if not m:
        return None
    try:
        return float(m.group(0))
    except ValueError:
        return None


def _short_text(text: str, limit: int = 160) -> str:
    clean = re.sub(r"\s+", " ", html.unescape(text or "").strip())
    if len(clean) <= limit:
        return clean
    return clean[: limit - 1].rstrip() + "…"


# ---------------------------------------------------------------------------
# Static Fingerprint & Archetype Classifier
# ---------------------------------------------------------------------------

def _classify_paper(doc: dict[str, Any], structure: dict[str, Any], cards_map: dict[str, Any]) -> tuple[str, dict[str, Any], str]:
    title = (doc.get("metadata") or {}).get("title") or ""
    abstract = (doc.get("metadata") or {}).get("abstract") or ""
    sections = structure.get("sections") or []
    tables = structure.get("tables") or []
    figures = structure.get("figures") or []
    equations = structure.get("equations") or []
    sym_cands = structure.get("symbol_candidates") or []

    substantive_eqs = [e for e in equations if _is_substantive_latex(e.get("latex"))]
    symbols_card = (cards_map.get("symbols") or {}).get("symbols") or []
    symbol_count = max(len(sym_cands), len(symbols_card))

    sec_titles = " ".join((s.get("title") or "") for s in sections)
    tab_caps = " ".join((t.get("caption") or "") for t in tables)
    corpus = f"{title}\n{abstract}\n{sec_titles}\n{tab_caps}".lower()

    scores: dict[str, float] = {
        "math_arch": 0.0,
        "benchmark_empirical": 0.0,
        "clinical_corpus": 0.0,
        "system_ablation": 0.0,
        "survey_opinion": 0.0,
    }

    # Structural signals
    if len(substantive_eqs) >= 3:
        scores["math_arch"] += 5.0 + min(len(substantive_eqs), 10) * 0.4
    if symbol_count >= 10:
        scores["math_arch"] += 3.5
    if len(substantive_eqs) <= 1 and len(tables) >= 5:
        scores["benchmark_empirical"] += 3.5
    if len(tables) >= 10:
        scores["benchmark_empirical"] += 2.0
    if len(substantive_eqs) == 0 and len(tables) <= 2:
        scores["survey_opinion"] += 4.0

    # Keyword cues
    def hits(pattern: str) -> int:
        return len(re.findall(pattern, corpus))

    scores["math_arch"] += min(hits(r"\b(attention|transformer|encoder|decoder|theorem|lemma|proof|gradient|loss function|embedding|layer|positional encoding)\b"), 8) * 0.7
    scores["benchmark_empirical"] += min(hits(r"\b(benchmark|evaluating|evaluation|leaderboard|pass rate|degradation|split|hard split|medium split|mllms|llms|baseline|per-domain|overall performance|ocr)\b"), 10) * 0.9
    scores["clinical_corpus"] += min(hits(r"\b(clinical|corpus|annotat|inter-annotator|iaa|i2b2|hipaa|cohort|patient|hospital|radiology|ct scan|mri|retrospective|prospective|gold standard|guidelines|shared task|phi)\b"), 10) * 0.95
    scores["system_ablation"] += min(hits(r"\b(latency|throughput|vram|sram|hbm|kernel|speedup|inference acceleration|memory footprint|quantization|tiling|ablation)\b"), 8) * 0.9
    scores["survey_opinion"] += min(hits(r"\b(survey|review|taxonomy|overview of|future directions|open challenges|literature review|perspective)\b"), 6) * 1.4

    # Distinguish benchmark paper about clinical docs (e.g. "Evaluating LLMs ... benchmark") vs corpus/annotation paper
    if re.search(r"\b(annotating|corpus|guidelines|inter-annotator|iaa)\b", title.lower() + " " + sec_titles.lower()):
        scores["clinical_corpus"] += 4.0
    if re.search(r"\b(evaluating|benchmark|degradation|overall performance)\b", title.lower() + " " + tab_caps.lower()):
        scores["benchmark_empirical"] += 3.5

    best_id = max(scores, key=lambda k: scores[k])
    fp = {
        "equations": len(substantive_eqs),
        "tables": len(tables),
        "figures": len(figures),
        "symbols": symbol_count,
        "sections": len(sections),
    }

    if best_id == "math_arch":
        rationale = f"检测到 {fp['equations']} 个实质数学公式与 {fp['symbols']} 个符号，并含核心架构/消融表；优先装配「公式解剖台」「消融实验台」「方法流图」与「符号速查」。"
    elif best_id == "benchmark_empirical":
        rationale = f"检测到 {fp['tables']} 张评测表、{fp['figures']} 张图，但正文仅有 {fp['equations']} 个公式；自动隐藏符号表，优先装配「指标落差图」「走势坡度图」与「局限解剖」。"
    elif best_id == "clinical_corpus":
        rationale = f"检测到临床/语料构建与一致性评测特征（{fp['tables']} 张统计/IAA 表，{fp['equations']} 个公式）；自动隐藏公式与符号表，优先装配「语料/队列体检」「指标落差图」与「方法流图」。"
    elif best_id == "system_ablation":
        rationale = f"检测到系统性能与消融实验特征（{fp['tables']} 张实验表）；优先装配「消融实验台」「指标落差图」与「方法流图」。"
    else:
        rationale = f"检测到综述/概念脉络特征（{fp['equations']} 个公式、{fp['tables']} 张表）；优先装配「脉络与辩证板」与「方法流图」，屏蔽冗余数据表组件。"

    return best_id, fp, rationale


# ---------------------------------------------------------------------------
# Grounded Heuristic Builders (instant, 0ms network, always valid)
# ---------------------------------------------------------------------------

def _build_equation_lab(doc: dict[str, Any], structure: dict[str, Any], cards_map: dict[str, Any]) -> dict[str, Any] | None:
    eqs = [e for e in (structure.get("equations") or []) if _is_substantive_latex(e.get("latex"))]
    if not eqs:
        return None
    blocks_by_id = {b["block_id"]: b for b in (doc.get("blocks") or [])}
    symbols_list = (cards_map.get("symbols") or {}).get("symbols") or []

    items = []
    for idx, eq in enumerate(eqs[:6]):
        bid = eq["equation_id"]
        clean_tex = _clean_latex(eq.get("latex"))
        blk = blocks_by_id.get(bid) or {}
        sec_path = blk.get("section_path") or []
        sec_id = sec_path[-1] if sec_path else ""
        sec_title = next((s.get("title") for s in (structure.get("sections") or []) if s.get("section_id") == sec_id), "")

        # Match relevant symbols appearing in this equation (whole-token boundary, skip plain letters inside words)
        matched_tokens = []
        for sym in symbols_list:
            flat = (sym.get("flat") or sym.get("latex") or "").strip().strip("$")
            if not flat or len(flat) > 14:
                continue
            if re.search(rf"(?<![A-Za-z]){re.escape(flat)}(?![A-Za-z])", clean_tex):
                meaning = ((sym.get("meaning") or {}).get("text") or "").strip()
                name = (sym.get("name") or "").strip()
                shape = (sym.get("shape") or "").strip()
                if meaning:
                    matched_tokens.append({
                        "token": flat,
                        "role": name or f"变量 {flat}",
                        "plain": meaning,
                        "shape": shape or None,
                        "highlight": bool(re.search(r"d_k|sqrt|scale|soft|head|pos", flat, re.I)),
                    })
            if len(matched_tokens) >= 5:
                break

        # Enrich well-known Transformer/standard equations with semantic operation chunks
        analogy = f"出现在「{sec_title or '方法章节'}」的核心公式，定义了该模块从输入到输出的精确计算规则。"
        shape_flow: list[str] = []
        slider = None
        low_tex = clean_tex.lower()
        if "softmax" in low_tex and ("qk" in low_tex.replace(" ", "") or "d_k" in low_tex or "d_{k}" in low_tex):
            analogy = "像在图书馆查资料：拿你的问题 Q 去和每本书的标题 K 算匹配度，除以 √d_k 防止分数太大炸掉，再按权重把内容 V 加权汇总。"
            shape_flow = ["Q, K [L, d_k]", "相似度 QKᵀ [L, L]", "缩放 + Softmax [L, L]", "加权输出 [L, d_v]"]
            slider = {
                "label": "序列长度 L（直觉感受 O(L²) 显存暴涨）",
                "param_name": "L",
                "min": 512,
                "max": 8192,
                "step": 512,
                "default": 2048,
                "formula_kind": "quadratic_attention",
            }
            matched_tokens = [
                {"token": "Q · Kᵀ", "role": "相似度打分矩阵", "plain": "计算每个词与其他所有词的相关程度，生成 L×L 的注意力得分表。", "shape": "[L, L]", "highlight": False},
                {"token": "÷ √d_k", "role": "方差缩放（核心巧思）", "plain": "维度 d_k 越大点积数值越容易爆炸；除以 √d_k 把方差稳住，避免 Softmax 梯度消失。", "shape": "标量缩放", "highlight": True},
                {"token": "softmax(·)", "role": "概率归一化", "plain": "把每行得分转成和为 1 的注意力权重，决定把多少注意力分给每个词。", "shape": "[L, L]", "highlight": False},
                {"token": "× V", "role": "上下文加权聚合", "plain": "按注意力权重把所有词的值向量 V 融合，输出融合了全局上下文的新表征。", "shape": "[L, d_v]", "highlight": False},
            ]
        elif "multihead" in low_tex.replace(" ", ""):
            analogy = "把同一句话同时交给 8 个“不同专长的审稿人”（头）分别看语法、指代和语义，最后把 8 份笔记拼起来做一次总结。"
            shape_flow = ["输入 [L, d_model]", "拆分为 h 个头 [h, L, d_k]", "并行 Attention", "拼接 × W^O [L, d_model]"]
        elif "ffn" in low_tex or "max(0" in low_tex.replace(" ", ""):
            analogy = "每个词独立过一遍“先放大 4 倍提炼特征、ReLU 筛掉负信号、再压缩回原维度”的加工车间。"
            shape_flow = ["x [L, 512]", "升维 + ReLU [L, 2048]", "回投影 [L, 512]"]
        elif "pe_" in low_tex or "10000" in low_tex:
            analogy = "给每个词贴上独一无二的“正余弦波形身份证”，让没有循环结构的网络也能一眼分辨词的前后顺序与相对距离。"
            shape_flow = ["位置索引 pos", "不同频率 sin/cos 波形", "直接加到词向量 [L, d_model]"]
        elif "lrate" in low_tex or "warmup" in low_tex:
            analogy = "训练初期先慢慢踩油门热身（Warmup），等方向稳了再按步数平方根平滑减速，避免刚起步就训崩。"

        if not matched_tokens:
            matched_tokens = [
                {"token": f"公式 #{idx + 1}", "role": sec_title or "核心表达式", "plain": analogy, "shape": None, "highlight": True}
            ]

        items.append({
            "equation_id": bid,
            "anchor_block_id": bid,
            "page": eq.get("page"),
            "title": sec_title or f"核心公式 #{idx + 1}",
            "latex": clean_tex,
            "beginner_analogy": analogy,
            "tokens": matched_tokens,
            "shape_flow": shape_flow,
            "slider": slider,
        })

    return {
        "headline": "点击公式里的任意零件，用大白话看懂它在算什么",
        "beginner_tip": "不用死背符号！先点亮橙色高亮的关键巧思，再顺着维度流看数据是怎么变形的。",
        "equations": items,
    }


def _build_metric_gap(doc: dict[str, Any], structure: dict[str, Any], cards_map: dict[str, Any]) -> dict[str, Any] | None:
    tables = structure.get("tables") or []
    claims = (cards_map.get("claims") or {}).get("claims") or []

    # Case 1: Clinical / IAA category table (e.g., i2b2 Table 10: PHI category | Precision | Recall | F1)
    for t in tables:
        cap = (t.get("caption") or "").lower()
        mat = _table_to_matrix(t)
        if not mat or len(mat) < 4 or len(mat[0]) < 4:
            continue
        hdr = " ".join(mat[0]).lower()
        if ("precision" in hdr and "recall" in hdr) or "iaa" in cap:
            rows = []
            for r in mat[1:]:
                name = r[0].strip()
                p_val = _parse_float(r[1])
                r_val = _parse_float(r[2])
                if not name or p_val is None or r_val is None:
                    continue
                if p_val == 0.0 and r_val == 0.0:
                    continue
                # Normalize 0-1 scores to 0-100 for readability
                scale = 100.0 if (p_val <= 1.0 and r_val <= 1.0) else 1.0
                rows.append({
                    "name": name[:26],
                    "metric_a": round(p_val * scale, 1),
                    "metric_b": round(r_val * scale, 1),
                    "note": f"F1: {r[3]}" if len(r) > 3 and r[3] else "",
                    "anchor_block_id": t.get("block_id") or "",
                })
            if len(rows) >= 3:
                # Pick diverse top/bottom rows so beginners see both easiest and hardest categories
                rows_sorted = sorted(rows, key=lambda x: min(x["metric_a"], x["metric_b"]))
                picked = (rows_sorted[:3] + rows_sorted[-3:]) if len(rows_sorted) > 6 else rows_sorted
                seen = set()
                unique = []
                for x in picked:
                    if x["name"] not in seen:
                        seen.add(x["name"])
                        unique.append(x)
                return {
                    "headline": "精确率 vs 召回率落差图 · 一眼揪出最难标注的类别",
                    "beginner_tip": "两个圆点离得越远，说明这个类别越容易“漏标”或“错标”；靠左侧的类别就是实际落地时最该盯紧的短板。",
                    "metric_a_label": "Micro Precision (%)",
                    "metric_b_label": "Micro Recall (%)",
                    "unit": "%",
                    "source_label": f"{t.get('label') or t.get('table_id')} · {_short_text(t.get('caption') or '', 42)}",
                    "anchor_block_id": t.get("block_id") or "",
                    "rows": unique[:7],
                }

    # Case 2: Extract paired model metrics from Table 2 (e.g. PIB overall performance) or Claims comparisons
    for t in tables:
        cap = (t.get("caption") or "").lower()
        mat = _table_to_matrix(t)
        if not mat or len(mat) < 5:
            continue
        if any(k in cap for k in ("overall performance", "main results", "benchmark", "comparison")):
            # Try scanning rows with model names and multiple numeric columns (e.g. Text F1 & Pass Rate)
            parsed_rows = []
            for r in mat[2:]:
                first = (r[0] or "").strip()
                if not first or first.lower() in ("model", "method", "average", "avg") or len(first) > 34:
                    continue
                nums = [_parse_float(x) for x in r[1:]]
                valid_nums = [v for v in nums if v is not None and 0.0 <= v <= 100.0]
                if len(valid_nums) >= 4:
                    # Often tables list Base/Med/Hard pairs or Avg Text F1 & Avg Pass Rate at the end
                    a_val = valid_nums[-2] if valid_nums[-2] >= valid_nums[-1] else max(valid_nums[-3:])
                    b_val = valid_nums[-1]
                    if a_val > 0:
                        parsed_rows.append({
                            "name": first[:24],
                            "metric_a": round(a_val, 1),
                            "metric_b": round(b_val, 1),
                            "note": f"落差 -{round(abs(a_val - b_val), 1)}",
                            "anchor_block_id": t.get("block_id") or "",
                        })
            if len(parsed_rows) >= 3:
                parsed_rows.sort(key=lambda x: x["metric_b"], reverse=True)
                return {
                    "headline": "双指标能力落差哑铃图 · 一眼看清真正的瓶颈",
                    "beginner_tip": "青色点代表单项指标表现，橙色点代表更严苛的综合/联合通过率——连线越长，说明“能读懂但做不对”的断崖越大。",
                    "metric_a_label": "文本 / 单项指标",
                    "metric_b_label": "联合 / 严格指标",
                    "unit": "",
                    "source_label": f"{t.get('label') or t.get('table_id')} · {_short_text(t.get('caption') or '', 42)}",
                    "anchor_block_id": t.get("block_id") or "",
                    "rows": parsed_rows[:7],
                }

    # Case 3: Synthesize from grounded claims comparisons if available
    claim_rows = []
    for c in claims:
        cmps = c.get("comparisons") or []
        if len(cmps) >= 2:
            vals = []
            for cmp_item in cmps:
                disp = ((cmp_item.get("resolved") or {}).get("display") or "")
                num = _parse_float(disp)
                if num is not None:
                    vals.append((cmp_item.get("label") or "指标", num))
            if len(vals) >= 2 and max(v[1] for v in vals) <= 100:
                anchor = ((c.get("claim") or {}).get("anchors") or [""])[0]
                claim_rows.append({
                    "name": _short_text(vals[0][0], 22),
                    "metric_a": vals[0][1],
                    "metric_b": vals[1][1],
                    "note": _short_text((c.get("claim") or {}).get("text") or "", 40),
                    "anchor_block_id": anchor,
                })
    if len(claim_rows) >= 2:
        return {
            "headline": "关键实验指标对比图",
            "beginner_tip": "直接对比论文核心实验的基线与最优结果，点击任意条目可跳回原表核对。",
            "metric_a_label": "对比项 A",
            "metric_b_label": "对比项 B",
            "unit": "",
            "source_label": "源自论文核心实验结论",
            "anchor_block_id": claim_rows[0]["anchor_block_id"],
            "rows": claim_rows[:6],
        }
    return None


def _build_slope_chart(doc: dict[str, Any], structure: dict[str, Any], cards_map: dict[str, Any]) -> dict[str, Any] | None:
    tables = structure.get("tables") or []
    # Look for multi-split tables (Base / Medium / Hard or multi-domain)
    for t in tables:
        cap = (t.get("caption") or "").lower()
        mat = _table_to_matrix(t)
        if not mat or len(mat) < 5:
            continue
        header_blob = " ".join(" ".join(r) for r in mat[:3]).lower()
        if ("base" in header_blob and "hard" in header_blob) or "degradation" in cap or "difficulty" in cap:
            series = []
            for r in mat[2:]:
                name = (r[0] or "").strip()
                if not name or len(name) > 32 or name.lower() in ("model", "method"):
                    continue
                nums = [_parse_float(x) for x in r[1:]]
                valid = [v for v in nums if v is not None and 0.0 <= v <= 100.0]
                if len(valid) >= 3:
                    # Pick 3 representative split values (typically cols for Base, Medium, Hard)
                    if len(valid) >= 6:
                        triple = [valid[0], valid[2], valid[4]]
                    else:
                        triple = [valid[0], valid[1], valid[2]]
                    series.append({
                        "name": name[:24],
                        "values": [round(x, 1) for x in triple],
                        "highlight": False,
                        "anchor_block_id": t.get("block_id") or "",
                    })
            if len(series) >= 3:
                series.sort(key=lambda s: s["values"][-1], reverse=True)
                top = series[:4]
                if len(series) > 4:
                    top.append(series[-1])
                top[0]["highlight"] = True
                if len(top) > 1:
                    top[1]["highlight"] = True
                return {
                    "headline": "难度退化坡度图（Base → Medium → Hard）",
                    "beginner_tip": "线条越平说明模型抗干扰越稳，陡然下滑说明一遇到模糊/扫描噪点就崩盘；注意看高难度下的排名反超！",
                    "stages": ["Base（清晰）", "Medium（中度退化）", "Hard（重度退化）"],
                    "source_label": f"{t.get('label') or t.get('table_id')} · {_short_text(t.get('caption') or '', 42)}",
                    "anchor_block_id": t.get("block_id") or "",
                    "series": top,
                }
    return None


def _build_ablation_lab(doc: dict[str, Any], structure: dict[str, Any], cards_map: dict[str, Any]) -> dict[str, Any] | None:
    tables = structure.get("tables") or []
    for t in tables:
        cap = (t.get("caption") or "").lower()
        mat = _table_to_matrix(t)
        if not mat or len(mat) < 5:
            continue
        if any(k in cap for k in ("variation", "ablation", "component", "architecture")):
            header = mat[0]
            # Extract real rows as selectable grounded variants
            variants = []
            for r_idx, r in enumerate(mat[1:], start=1):
                non_empty = [x for x in r if x.strip()]
                if len(non_empty) < 3:
                    continue
                label = (r[0] or "").strip()
                if not label or label.lower() in ("base", "(a)", "(b)", "(c)", "(d)", "(e)", "big"):
                    # Build descriptive label from changed columns
                    changes = []
                    for c_idx in range(1, min(len(header), len(r))):
                        col_h = header[c_idx].strip()
                        if not col_h or re.search(r"ppl|bleu|param|score|f1|acc|pass|latency", col_h, re.I):
                            continue
                        if r[c_idx].strip():
                            changes.append(f"{col_h}={r[c_idx]}")
                    desc = ", ".join(changes[:4]) if changes else "默认基线配置"
                    row_title = f"{label} · {desc}" if label else f"变体 #{r_idx} · {desc}"
                else:
                    row_title = label
                # Prefer explicit metric columns (PPL, BLEU, params, etc.)
                tail_metrics = []
                for c_idx in range(len(r) - 1, 0, -1):
                    val = r[c_idx].strip()
                    col_name = header[c_idx].strip() if c_idx < len(header) and header[c_idx].strip() else ""
                    if val and _parse_float(val) is not None and (not col_name or re.search(r"ppl|bleu|param|score|f1|acc|pass|latency|ms|gb", col_name, re.I) or c_idx >= len(r) - 3):
                        tail_metrics.append({"label": col_name or f"指标{len(tail_metrics)+1}", "value": val})
                    if len(tail_metrics) >= 3:
                        break
                tail_metrics.reverse()
                if tail_metrics:
                    variants.append({
                        "id": f"row-{r_idx}",
                        "name": _short_text(row_title, 44),
                        "group": label or f"实验组",
                        "summary": f"源自 {t.get('label') or t.get('table_id')} 第 {r_idx} 行真实记录，直接查看该配置下的核心指标变化。",
                        "metrics": tail_metrics,
                        "anchor_block_id": t.get("block_id") or "",
                    })
                if len(variants) >= 8:
                    break
            if len(variants) >= 3:
                return {
                    "headline": "消融实验互动台 · 切一个配置，立刻看真实跑分变化",
                    "beginner_tip": "所有数字都严格查自论文原表，点选不同变体即可直观对比“动哪个旋钮最影响效果”。",
                    "source_label": f"{t.get('label') or t.get('table_id')} · {_short_text(t.get('caption') or '', 45)}",
                    "anchor_block_id": t.get("block_id") or "",
                    "variants": variants,
                }
    return None


def _build_failure_anatomy(doc: dict[str, Any], structure: dict[str, Any], cards_map: dict[str, Any]) -> dict[str, Any] | None:
    bp = cards_map.get("blueprint") or {}
    claims = (cards_map.get("claims") or {}).get("claims") or []
    items = []

    lim = (bp.get("limitation") or {}).get("sentence") or {}
    if lim.get("text"):
        items.append({
            "title": "核心边界与首要局限",
            "severity": 88,
            "badge": "高风险",
            "plain": lim["text"],
            "advice": "复现或工程上线前必须优先评估该边界条件，避免指标在真实场景大幅衰减。",
            "anchor_block_id": (lim.get("anchors") or [""])[0],
        })

    for c in claims:
        cl = c.get("claim") or {}
        if cl.get("emphasis") == "caution" or re.search(r"fail|drop|collaps|bottleneck|error|limit|weak|poor|low|below|崩|下降|不足|瓶颈|失效|偏低", cl.get("text") or "", re.I):
            items.append({
                "title": _short_text(cl.get("emphasis_reason") or "关键失分 / 瓶颈现象", 26),
                "severity": 72 if cl.get("emphasis") == "caution" else 58,
                "badge": "实证预警" if cl.get("emphasis") == "caution" else "需留意",
                "plain": cl.get("text") or "",
                "advice": "点击出处可直达对应实验表格或错误分析段落，确认具体失分样本。",
                "anchor_block_id": (cl.get("anchors") or [""])[0],
            })
        if len(items) >= 4:
            break

    # Scan sections for error/limitation/discussion paragraphs if still thin
    if len(items) < 2:
        for s in (structure.get("sections") or []):
            title = s.get("title") or ""
            if re.search(r"error|fail|limit|discuss|challenge|conclusion", title, re.I):
                items.append({
                    "title": f"原文讨论 · {_short_text(title, 26)}",
                    "severity": 60,
                    "badge": "原文剖析",
                    "plain": f"论文在「{title}」章节专门讨论了方法边界与误差来源，建议点击跳读核查。",
                    "advice": "精读论文时，Limitations 与 Error Analysis 往往比 Abstract 更能告诉你真实可用度。",
                    "anchor_block_id": s.get("section_id") or "",
                })
                if len(items) >= 3:
                    break

    if not items:
        return None
    return {
        "headline": "失败模式与局限解剖 · 提前避开落地深坑",
        "beginner_tip": "好读者不只看论文夸自己多厉害，更要看它“在哪会翻车”。这里把原文里的短板和实证翻车点全拎出来了。",
        "items": items[:5],
    }


def _build_clinical_cohort(doc: dict[str, Any], structure: dict[str, Any], cards_map: dict[str, Any]) -> dict[str, Any] | None:
    tables = structure.get("tables") or []
    abstract = (doc.get("metadata") or {}).get("abstract") or ""
    steps = []
    checks = []

    # Look for dataset statistics / highlights / evaluation tables
    for t in tables:
        cap = (t.get("caption") or "").lower()
        mat = _table_to_matrix(t)
        if not mat:
            continue
        if any(k in cap for k in ("statistic", "cohort", "corpus", "dataset", "iaa", "relaxed")):
            for r in mat[1:5]:
                k_txt = (r[0] or "").strip()
                v_txt = " · ".join(x.strip() for x in r[1:4] if x.strip())
                if k_txt and v_txt and len(steps) < 4:
                    steps.append({
                        "stage": _short_text(k_txt, 28),
                        "detail": _short_text(v_txt, 46),
                        "badge": t.get("label") or t.get("table_id") or "原表",
                        "anchor_block_id": t.get("block_id") or "",
                    })

    # Extract clinical/corpus readiness signals from text
    full_hint = (abstract + " " + " ".join((t.get("caption") or "") for t in tables)).lower()
    checks.append({
        "label": "人工双盲 / 标注一致性 (IAA)",
        "status": "ok" if re.search(r"iaa|inter-annotator|double annotat|kappa", full_hint) else "warn",
        "value": "有量化评估" if re.search(r"iaa|inter-annotator|double annotat|kappa", full_hint) else "正文未突出",
    })
    checks.append({
        "label": "隐私合规标准 (HIPAA / PHI)",
        "status": "ok" if re.search(r"hipaa|phi|de-identif", full_hint) else "warn",
        "value": "明确对齐" if re.search(r"hipaa|phi|de-identif", full_hint) else "未提及",
    })
    checks.append({
        "label": "多中心 / 跨机构 / 跨模态覆盖",
        "status": "ok" if re.search(r"multi-center|multicenter|multimodal|domain|longitudinal|institutions", full_hint) else "warn",
        "value": "已覆盖" if re.search(r"multi-center|multicenter|multimodal|domain|longitudinal|institutions", full_hint) else "单源/待验证",
    })
    checks.append({
        "label": "公开基准 / 可复现评测集",
        "status": "ok" if re.search(r"benchmark|corpus|shared task|public|open|release", full_hint) else "warn",
        "value": "具备评测基准" if re.search(r"benchmark|corpus|shared task|public|open|release", full_hint) else "内部数据",
    })

    if not steps:
        steps = [
            {
                "stage": "数据来源与规模",
                "detail": _short_text(abstract or "详见论文数据与方法章节", 64),
                "badge": "摘要提取",
                "anchor_block_id": ((structure.get("sections") or [{}])[0]).get("section_id") or "",
            }
        ]

    return {
        "headline": "语料规模与临床可信度体检表",
        "beginner_tip": "读医学/数据类论文，先看绿灯红灯：数据够不够真实、标注有没有复核、能不能迁移到别家医院。",
        "funnel_steps": steps[:4],
        "readiness_checks": checks,
    }


def _build_taxonomy_debate(doc: dict[str, Any], structure: dict[str, Any], cards_map: dict[str, Any]) -> dict[str, Any]:
    bp = cards_map.get("blueprint") or {}
    modules = (cards_map.get("modules") or {}).get("nodes") or []
    branches = []
    for n in modules[:4]:
        branches.append({
            "id": n.get("id") or f"br-{len(branches)}",
            "title": n.get("title") or "核心分支",
            "summary": n.get("role") or n.get("mechanism") or "",
            "pro": n.get("mechanism") or "承担核心信息处理步骤",
            "con": "点击下方出处回到原文核查适用前提与计算开销。",
            "anchor_block_id": (n.get("anchors") or [""])[0],
        })
    if not branches:
        for s in (structure.get("sections") or [])[1:5]:
            branches.append({
                "id": s.get("section_id") or f"sec-{len(branches)}",
                "title": s.get("title") or "章节脉络",
                "summary": "论文核心讨论分支之一",
                "pro": "构成本篇论证结构的关键拼图",
                "con": "建议结合结论与局限章节辩证看待",
                "anchor_block_id": s.get("section_id") or "",
            })

    pro_text = ((bp.get("method") or {}).get("sentence") or {}).get("text") or ((bp.get("tldr") or {}).get("text") or "作者提出的新范式在目标任务上显著优于传统方法。")
    con_text = ((bp.get("limitation") or {}).get("sentence") or {}).get("text") or "论文在极端噪声、算力受限或跨域泛化场景下仍存在未完全验证的假设。"
    return {
        "headline": "方法脉络树 × 正反辩证板",
        "beginner_tip": "既听作者怎么推销自己的方案（绿框），也站在审稿人视角问一句“在什么条件下会失效”（橙框）。",
        "branches": branches[:4],
        "author_claim": pro_text,
        "counter_boundary": con_text,
    }


def _build_section_lenses(doc: dict[str, Any], structure: dict[str, Any], cards_map: dict[str, Any]) -> dict[str, Any]:
    lenses: dict[str, Any] = {}
    rel_units = {u.get("section_id"): u for u in ((cards_map.get("relevance") or {}).get("units") or [])}
    blocks_by_sec: dict[str, list[dict[str, Any]]] = {}
    for b in (doc.get("blocks") or []):
        sp = b.get("section_path") or []
        if sp:
            blocks_by_sec.setdefault(sp[-1], []).append(b)

    for sec in (structure.get("sections") or []):
        sid = sec.get("section_id") or ""
        title = (sec.get("title") or "").strip()
        low = title.lower()
        rel_reason = ((rel_units.get(sid) or {}).get("reason") or {}).get("text") or ""

        sec_blocks = blocks_by_sec.get(sid) or []
        first_para = next((b.get("markdown_latex") or b.get("text") or "" for b in sec_blocks if b.get("type") in ("paragraph", "text") and len((b.get("markdown_latex") or b.get("text") or "").strip()) > 30), "")

        if re.search(r"abstract|summary", low):
            emoji, hint = "🎯", "overview"
            takeaway = rel_reason or "全篇精华浓缩版：用 30 秒先搞懂这篇论文要解决什么痛点、用了什么绝招、最后赢了多少。"
            deep = "对照后文的实验表和局限章节，核查摘要里每一条核心宣称成立的前提条件。"
        elif re.search(r"intro|background|related|motivation", low):
            emoji, hint = "🧭", "overview"
            takeaway = rel_reason or "讲清“为什么老方法不行”：定位本文要填补的空白，帮你建立问题背景。"
            deep = "重点盯住作者吐槽现有方案的 1–2 个痛点，后面所有公式与实验都是为解决它们服务的。"
        elif re.search(r"attention|model|architect|method|approach|algorithm|formulat|loss|encoding|network|guideline|annotation|dataset|pipeline|structure|generation", low):
            emoji, hint = "📐", "formula"
            takeaway = rel_reason or f"核心设计拆解（{title}）：这一节展示作者具体怎么构造数据、机制或模块来解决痛点。"
            deep = "遇到英文术语或细节别慌，先抓输入变成输出经历了哪几步，可随时点击下方“精解当前段落”逐段拆解。"
        elif re.search(r"result|experiment|eval|ablation|benchmark|performance|iaa|analysis|training|metric|setup", low):
            emoji, hint = "📊", "table"
            takeaway = rel_reason or f"拿数据说话（{title}）：检验新方法到底比老方法强多少、在哪种情况下最明显。"
            deep = "看实验节别只盯最高分，重点看不同难度/类别的差距、消融对比以及边界失分原因。"
        elif re.search(r"limit|error|fail|discuss|conclusion|future|ethic|risk", low):
            emoji, hint = "⚠️", "failure"
            takeaway = rel_reason or f"冷静复盘（{title}）：这里藏着作者承认的短板、失败案例与未来改进方向。"
            deep = "如果你打算把这篇方法用到真实项目里，这一节往往决定了落地天花板。"
        elif re.search(r"reference|acknowledg", low):
            emoji, hint = "📖", "overview"
            takeaway = "本节为参考文献或致谢信息，快速扫过即可。"
            deep = "可按需顺藤摸瓜查阅引用的关键基线论文。"
        else:
            emoji, hint = "📖", "method"
            takeaway = rel_reason or f"当前阅读「{title}」：聚焦本节补充的细节、参数配置或案例说明。"
            deep = "可点击下方「精解当前段落」获得该段专属大白话拆解，或直接划词追问。"

        lenses[sid] = {
            "emoji": emoji,
            "beginner_takeaway": takeaway,
            "deep_insight": deep,
            "lens_hint": hint,
            "key_terms": [],
        }
    return lenses


def _route_tabs(archetype_id: str, widgets: dict[str, Any], fp: dict[str, int], has_modules: bool) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Select 2-4 high-signal right-pane tabs and explain why others are hidden."""
    desired_by_arch: dict[str, list[tuple[str, str]]] = {
        "math_arch": [
            ("equation_lab", "拆解核心公式与维度流"),
            ("ablation_lab", "交互查表看架构消融"),
            ("modules", "理清模块数据流"),
            ("symbols", "随时反查数学符号"),
        ],
        "benchmark_empirical": [
            ("metric_gap", "直击单项 vs 联合瓶颈"),
            ("slope_chart", "看清不同难度下排名走势"),
            ("failure_anatomy", "汇总高频失分与避坑点"),
            ("modules", "了解评测流水线"),
        ],
        "clinical_corpus": [
            ("clinical_cohort", "体检样本规模与质控红绿灯"),
            ("metric_gap", "对比各类别标注一致性/指标"),
            ("failure_anatomy", "识别易漏标/临床边界"),
            ("modules", "梳理标注与构建流程"),
        ],
        "system_ablation": [
            ("ablation_lab", "拨动模块对比真实加速/收益"),
            ("metric_gap", "对比基线与优化后指标"),
            ("modules", "拆解系统流水线"),
            ("failure_anatomy", "查看硬件与部署限制"),
        ],
        "survey_opinion": [
            ("taxonomy_debate", "分类树 + 正反观点辩证"),
            ("failure_anatomy", "盘点领域共性瓶颈"),
            ("modules", "梳理核心框架脉络"),
        ],
    }

    def available(wid: str) -> bool:
        if wid == "modules":
            return has_modules
        if wid == "symbols":
            return fp["symbols"] >= 4
        return widgets.get(wid) is not None

    rec: list[dict[str, Any]] = []
    rec_ids: set[str] = set()
    for wid, reason in desired_by_arch.get(archetype_id, []):
        if available(wid) and len(rec) < 4:
            meta = ALL_WIDGET_META[wid]
            badge = None
            if wid == "equation_lab" and widgets.get("equation_lab"):
                badge = str(len(widgets["equation_lab"].get("equations") or []))
            elif wid == "ablation_lab" and widgets.get("ablation_lab"):
                badge = str(len(widgets["ablation_lab"].get("variants") or []))
            elif wid == "symbols" and fp["symbols"] > 0:
                badge = str(fp["symbols"])
            rec.append({
                "id": wid,
                "emoji": meta["emoji"],
                "label": meta["label"],
                "badge": badge,
                "reason": reason,
            })
            rec_ids.add(wid)

    # Guarantee at least 2 useful tabs alongside 'context'
    for fallback_id, reason in [
        ("modules", "梳理全文方法流程"),
        ("failure_anatomy", "快速识别局限与风险"),
        ("taxonomy_debate", "辩证梳理核心脉络"),
    ]:
        if len(rec) >= 2:
            break
        if fallback_id not in rec_ids and (fallback_id == "modules" or widgets.get(fallback_id)):
            meta = ALL_WIDGET_META[fallback_id]
            rec.append({"id": fallback_id, "emoji": meta["emoji"], "label": meta["label"], "reason": reason})
            rec_ids.add(fallback_id)

    # Hidden tabs with transparent reasons (user can still open via "+ 更多视图")
    hidden: list[dict[str, Any]] = []
    hide_reasons = {
        "equation_lab": f"正文仅有 {fp['equations']} 个实质公式，自动隐藏以减少干扰",
        "symbols": f"仅检测到 {fp['symbols']} 个符号，无需常驻符号表",
        "metric_gap": "未检测到适合哑铃图展示的双指标对比表",
        "slope_chart": "未检测到多难度/多阶段走势对比表",
        "ablation_lab": "本篇未以多变体消融表为主线",
        "clinical_cohort": "非临床队列/语料构建类论文",
        "failure_anatomy": "已整合进随读镜头，按需展开",
        "taxonomy_debate": "偏实证/技术论文，默认优先展示定量视图",
        "modules": "按需展开方法模块流图",
    }
    for wid, meta in ALL_WIDGET_META.items():
        if wid in rec_ids:
            continue
        # Only list hidden tabs that are either conceptually relevant to explain hiding or openable
        if wid in ("equation_lab", "symbols", "metric_gap", "slope_chart", "ablation_lab", "clinical_cohort", "taxonomy_debate", "modules", "failure_anatomy"):
            hidden.append({
                "id": wid,
                "emoji": meta["emoji"],
                "label": meta["label"],
                "reason": hide_reasons[wid],
                "has_data": bool(wid in ("modules", "symbols") or widgets.get(wid) is not None),
            })

    return rec, hidden


# ---------------------------------------------------------------------------
# Live LLM Enrichment (optional, grounded, gracefully degrades to heuristic)
# ---------------------------------------------------------------------------

def _build_ai_prompt(doc: dict[str, Any], structure: dict[str, Any], cards_map: dict[str, Any], base_plan: dict[str, Any]) -> list[dict[str, str]]:
    title = (doc.get("metadata") or {}).get("title") or ""
    abstract = _short_text((doc.get("metadata") or {}).get("abstract") or "", 900)
    bp = cards_map.get("blueprint") or {}
    claims = (cards_map.get("claims") or {}).get("claims") or []

    sections_digest = [
        {"section_id": s.get("section_id"), "title": s.get("title")}
        for s in (structure.get("sections") or [])[:16]
    ]
    eq_digest = [
        {"equation_id": e.get("equation_id"), "latex": _clean_latex(e.get("latex"))[:180]}
        for e in (structure.get("equations") or []) if _is_substantive_latex(e.get("latex"))
    ][:6]

    # Compact table text digest (up to 16 rows of up to 4 most informative tables)
    tables_digest = []
    for t in (structure.get("tables") or [])[:8]:
        mat = _table_to_matrix(t)
        if not mat:
            continue
        cap = (t.get("caption") or "")[:140]
        rows_txt = [" | ".join(c[:22] for c in r[:14]) for r in mat[:18] if any(x.strip() for x in r)]
        if rows_txt:
            tables_digest.append({
                "table_id": t.get("table_id"),
                "block_id": t.get("block_id"),
                "caption": cap,
                "preview_rows": rows_txt[:16],
            })
        if len(tables_digest) >= 4:
            break

    claims_digest = [
        {
            "text": _short_text((c.get("claim") or {}).get("text") or "", 140),
            "anchors": ((c.get("claim") or {}).get("anchors") or [])[:2],
            "comparisons": [
                {"label": cm.get("label"), "display": ((cm.get("resolved") or {}).get("display") or "")}
                for cm in (c.get("comparisons") or [])[:4]
            ],
        }
        for c in claims[:6]
    ]

    sys_msg = (
        "你是『Peruse 2.1』的自适应论文可视化规划师。你的读者既有刚入门的小白，也有想深挖原理的研究者。"
        "你必须用通俗生动、像朋友面对面讲解一样的中文（可适度用生活类比），把论文最核心的逻辑、公式、数据落差和避坑点"
        "装进结构化 JSON 里。\n"
        "严格铁律：\n"
        "1. 只能输出合法 JSON 对象，不要输出 markdown 围栏。\n"
        "2. 所有数字（分数、百分比、样本量、指标）必须 100% 来自下方提供的论文摘要、表格或核心宣称，严禁编造或估算数字！\n"
        "3. 所有 anchor_block_id 必须原样使用下方提供的 block_id / section_id / equation_id。"
    )

    user_payload = {
        "paper_title": title,
        "abstract": abstract,
        "detected_archetype": base_plan["archetype"]["id"],
        "fingerprint": base_plan["archetype"]["fingerprint"],
        "tldr": ((bp.get("tldr") or {}).get("text") or ""),
        "sections": sections_digest,
        "equations": eq_digest,
        "tables": tables_digest,
        "claims": claims_digest,
        "active_widgets": [t["id"] for t in base_plan["recommended_tabs"]],
        "instructions": {
            "archetype_copy": "返回 tagline (<=38字小白画像), beginner_analogy (<=75字生动生活类比), rationale (<=65字说明AI为何挑这几个组件并隐藏其他组件)",
            "equation_lab": "若 active_widgets 含 equation_lab，返回 equations 数组（最多4个），每个含 equation_id, title(简洁中文), beginner_analogy(大白话类比), shape_flow(2-4个维度步骤字符串), tokens(2-4个可点击公式零件: token, role, plain, shape, highlight)",
            "metric_gap": "若 active_widgets 含 metric_gap，返回 headline, beginner_tip, metric_a_label, metric_b_label, unit, rows(3-6条: name, metric_a数值, metric_b数值, note, anchor_block_id)。注意：仅使用论文表格/宣称里的真实数字！",
            "slope_chart": "若 active_widgets 含 slope_chart，返回 headline, beginner_tip, stages(3个阶段标签数组), series(3-5条模型轨迹: name, values长度为3的数值数组, highlight布尔, anchor_block_id)。仅用真实数字！",
            "failure_anatomy": "若 active_widgets 含 failure_anatomy，返回 headline, beginner_tip, items(3-4条: title, severity 30-95整数表示影响程度, badge如高风险/核心瓶颈/需留意, plain白话解释, advice工程/阅读建议, anchor_block_id)",
            "ablation_lab": "若 active_widgets 含 ablation_lab，返回 headline, beginner_tip, variants(4-6条来自真实消融表: id, name, group, summary白话解读该变体说明了什么, metrics数组[{label, value}], anchor_block_id)",
            "clinical_cohort": "若 active_widgets 含 clinical_cohort，返回 headline, beginner_tip, funnel_steps(2-4步: stage, detail, badge, anchor_block_id), readiness_checks(4项: label, status='ok'|'warn', value)",
            "taxonomy_debate": "返回 headline, beginner_tip, author_claim(作者核心主张白话), counter_boundary(审稿人视角局限与反例)",
            "section_lenses": "为最重要的 6-10 个 section_id 返回映射: {section_id: {emoji, beginner_takeaway(<=55字大白话), deep_insight(<=75字深入原理或追问点), key_terms:[{term, plain}]最多2个}}",
        },
    }
    return [
        {"role": "system", "content": sys_msg},
        {"role": "user", "content": json.dumps(user_payload, ensure_ascii=False)},
    ]


def _extract_json_obj(raw_text: str) -> dict[str, Any] | None:
    text = (raw_text or "").strip()
    if not text:
        return None
    # Strip markdown code fences if present
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    start = text.find("{")
    end = text.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        obj = json.loads(text[start : end + 1])
        return obj if isinstance(obj, dict) else None
    except json.JSONDecodeError:
        return None


def _merge_ai_enrichment(base: dict[str, Any], ai_obj: dict[str, Any], valid_block_ids: set[str], model_label: str) -> dict[str, Any]:
    plan = json.loads(json.dumps(base))
    plan["source"] = "ai"
    plan["model_label"] = model_label

    def clean_anchor(aid: Any, fallback: str = "") -> str:
        s = str(aid or "").strip()
        if s and s in valid_block_ids:
            return s
        return fallback if fallback in valid_block_ids else ""

    ac = ai_obj.get("archetype_copy") if isinstance(ai_obj.get("archetype_copy"), dict) else ai_obj
    if isinstance(ac, dict):
        for k in ("tagline", "beginner_analogy", "rationale"):
            if isinstance(ac.get(k), str) and ac[k].strip():
                plan["archetype"][k] = ac[k].strip()

    # Merge equation_lab
    ai_eq = ai_obj.get("equation_lab")
    if isinstance(ai_eq, dict) and isinstance(ai_eq.get("equations"), list) and plan["widgets"].get("equation_lab"):
        base_eqs = {e["equation_id"]: e for e in plan["widgets"]["equation_lab"]["equations"]}
        merged_eqs = []
        for item in ai_eq["equations"]:
            if not isinstance(item, dict):
                continue
            eid = str(item.get("equation_id") or "")
            if eid not in base_eqs:
                continue
            orig = dict(base_eqs[eid])
            if isinstance(item.get("title"), str) and item["title"].strip():
                orig["title"] = item["title"].strip()
            if isinstance(item.get("beginner_analogy"), str) and item["beginner_analogy"].strip():
                orig["beginner_analogy"] = item["beginner_analogy"].strip()
            if isinstance(item.get("shape_flow"), list) and item["shape_flow"]:
                orig["shape_flow"] = [str(x) for x in item["shape_flow"][:5] if str(x).strip()]
            if isinstance(item.get("tokens"), list) and item["tokens"]:
                toks = []
                for tk in item["tokens"][:5]:
                    if isinstance(tk, dict) and tk.get("token") and tk.get("plain"):
                        toks.append({
                            "token": str(tk["token"]),
                            "role": str(tk.get("role") or tk["token"]),
                            "plain": str(tk["plain"]),
                            "shape": str(tk["shape"]) if tk.get("shape") else None,
                            "highlight": bool(tk.get("highlight")),
                        })
                if toks:
                    orig["tokens"] = toks
            merged_eqs.append(orig)
        if merged_eqs:
            # Keep remaining base equations after AI-enriched ones
            seen = {e["equation_id"] for e in merged_eqs}
            for e in plan["widgets"]["equation_lab"]["equations"]:
                if e["equation_id"] not in seen:
                    merged_eqs.append(e)
            plan["widgets"]["equation_lab"]["equations"] = merged_eqs[:6]

    # Merge metric_gap
    ai_mg = ai_obj.get("metric_gap")
    if isinstance(ai_mg, dict) and isinstance(ai_mg.get("rows"), list):
        fallback_anc = (plan["widgets"].get("metric_gap") or {}).get("anchor_block_id") or ""
        rows = []
        for r in ai_mg["rows"][:8]:
            if not isinstance(r, dict):
                continue
            a, b = r.get("metric_a"), r.get("metric_b")
            if isinstance(a, (int, float)) and isinstance(b, (int, float)) and r.get("name"):
                rows.append({
                    "name": str(r["name"])[:28],
                    "metric_a": round(float(a), 1),
                    "metric_b": round(float(b), 1),
                    "note": str(r.get("note") or ""),
                    "anchor_block_id": clean_anchor(r.get("anchor_block_id"), fallback_anc),
                })
        if len(rows) >= 2:
            existing = plan["widgets"].get("metric_gap") or {}
            plan["widgets"]["metric_gap"] = {
                "headline": str(ai_mg.get("headline") or existing.get("headline") or "核心指标落差图"),
                "beginner_tip": str(ai_mg.get("beginner_tip") or existing.get("beginner_tip") or ""),
                "metric_a_label": str(ai_mg.get("metric_a_label") or existing.get("metric_a_label") or "指标 A"),
                "metric_b_label": str(ai_mg.get("metric_b_label") or existing.get("metric_b_label") or "指标 B"),
                "unit": str(ai_mg.get("unit") if ai_mg.get("unit") is not None else existing.get("unit", "")),
                "source_label": str(existing.get("source_label") or "源自论文核心实验表"),
                "anchor_block_id": clean_anchor(ai_mg.get("anchor_block_id"), fallback_anc),
                "rows": rows,
            }

    # Merge slope_chart
    ai_sc = ai_obj.get("slope_chart")
    if isinstance(ai_sc, dict) and isinstance(ai_sc.get("series"), list) and isinstance(ai_sc.get("stages"), list) and len(ai_sc["stages"]) == 3:
        fallback_anc = (plan["widgets"].get("slope_chart") or {}).get("anchor_block_id") or ""
        series = []
        for s in ai_sc["series"][:6]:
            if not isinstance(s, dict) or not s.get("name"):
                continue
            vals = s.get("values")
            if isinstance(vals, list) and len(vals) == 3 and all(isinstance(v, (int, float)) for v in vals):
                series.append({
                    "name": str(s["name"])[:26],
                    "values": [round(float(v), 1) for v in vals],
                    "highlight": bool(s.get("highlight")),
                    "anchor_block_id": clean_anchor(s.get("anchor_block_id"), fallback_anc),
                })
        if len(series) >= 2:
            existing = plan["widgets"].get("slope_chart") or {}
            plan["widgets"]["slope_chart"] = {
                "headline": str(ai_sc.get("headline") or existing.get("headline") or "多阶段退化走势坡度图"),
                "beginner_tip": str(ai_sc.get("beginner_tip") or existing.get("beginner_tip") or ""),
                "stages": [str(x) for x in ai_sc["stages"][:3]],
                "source_label": str(existing.get("source_label") or "源自论文多阶段评测表"),
                "anchor_block_id": clean_anchor(ai_sc.get("anchor_block_id"), fallback_anc),
                "series": series,
            }

    # Merge failure_anatomy
    ai_fa = ai_obj.get("failure_anatomy")
    if isinstance(ai_fa, dict) and isinstance(ai_fa.get("items"), list):
        items = []
        for it in ai_fa["items"][:5]:
            if isinstance(it, dict) and it.get("title") and it.get("plain"):
                sev = it.get("severity")
                sev_int = max(20, min(98, int(sev))) if isinstance(sev, (int, float)) else 65
                items.append({
                    "title": str(it["title"])[:32],
                    "severity": sev_int,
                    "badge": str(it.get("badge") or "需注意")[:10],
                    "plain": str(it["plain"]),
                    "advice": str(it.get("advice") or ""),
                    "anchor_block_id": clean_anchor(it.get("anchor_block_id"), ""),
                })
        if items:
            plan["widgets"]["failure_anatomy"] = {
                "headline": str(ai_fa.get("headline") or "失败模式与局限解剖"),
                "beginner_tip": str(ai_fa.get("beginner_tip") or "提前了解论文方法的边界与高频失分原因。"),
                "items": items,
            }

    # Merge ablation_lab
    ai_ab = ai_obj.get("ablation_lab")
    if isinstance(ai_ab, dict) and isinstance(ai_ab.get("variants"), list):
        fallback_anc = (plan["widgets"].get("ablation_lab") or {}).get("anchor_block_id") or ""
        variants = []
        for idx, v in enumerate(ai_ab["variants"][:8]):
            if not isinstance(v, dict) or not v.get("name"):
                continue
            mets = []
            for m in (v.get("metrics") or [])[:4]:
                if isinstance(m, dict) and m.get("label") and m.get("value") is not None:
                    mets.append({"label": str(m["label"]), "value": str(m["value"])})
            if mets:
                variants.append({
                    "id": str(v.get("id") or f"v-{idx}"),
                    "name": str(v["name"])[:48],
                    "group": str(v.get("group") or "变体"),
                    "summary": str(v.get("summary") or ""),
                    "metrics": mets,
                    "anchor_block_id": clean_anchor(v.get("anchor_block_id"), fallback_anc),
                })
        if len(variants) >= 2:
            existing = plan["widgets"].get("ablation_lab") or {}
            plan["widgets"]["ablation_lab"] = {
                "headline": str(ai_ab.get("headline") or existing.get("headline") or "消融实验互动台"),
                "beginner_tip": str(ai_ab.get("beginner_tip") or existing.get("beginner_tip") or ""),
                "source_label": str(existing.get("source_label") or "源自论文消融实验表"),
                "anchor_block_id": clean_anchor(ai_ab.get("anchor_block_id"), fallback_anc),
                "variants": variants,
            }

    # Merge clinical_cohort
    ai_cc = ai_obj.get("clinical_cohort")
    if isinstance(ai_cc, dict):
        existing = plan["widgets"].get("clinical_cohort") or {}
        steps = []
        for st in (ai_cc.get("funnel_steps") or [])[:4]:
            if isinstance(st, dict) and st.get("stage") and st.get("detail"):
                steps.append({
                    "stage": str(st["stage"])[:30],
                    "detail": str(st["detail"])[:72],
                    "badge": str(st.get("badge") or "队列")[:14],
                    "anchor_block_id": clean_anchor(st.get("anchor_block_id"), ""),
                })
        checks = []
        for ch in (ai_cc.get("readiness_checks") or [])[:6]:
            if isinstance(ch, dict) and ch.get("label") and ch.get("value"):
                checks.append({
                    "label": str(ch["label"])[:26],
                    "status": "ok" if ch.get("status") == "ok" else "warn",
                    "value": str(ch["value"])[:26],
                })
        if steps or checks:
            plan["widgets"]["clinical_cohort"] = {
                "headline": str(ai_cc.get("headline") or existing.get("headline") or "语料与临床可信度体检"),
                "beginner_tip": str(ai_cc.get("beginner_tip") or existing.get("beginner_tip") or ""),
                "funnel_steps": steps or existing.get("funnel_steps") or [],
                "readiness_checks": checks or existing.get("readiness_checks") or [],
            }

    # Merge taxonomy_debate
    ai_td = ai_obj.get("taxonomy_debate")
    if isinstance(ai_td, dict) and plan["widgets"].get("taxonomy_debate"):
        td = plan["widgets"]["taxonomy_debate"]
        for k in ("headline", "beginner_tip", "author_claim", "counter_boundary"):
            if isinstance(ai_td.get(k), str) and ai_td[k].strip():
                td[k] = ai_td[k].strip()

    # Merge section_lenses
    ai_sl = ai_obj.get("section_lenses")
    if isinstance(ai_sl, dict):
        for sid, val in ai_sl.items():
            if sid in plan["section_lenses"] and isinstance(val, dict):
                cur = plan["section_lenses"][sid]
                if isinstance(val.get("emoji"), str) and val["emoji"].strip():
                    cur["emoji"] = val["emoji"].strip()[:4]
                if isinstance(val.get("beginner_takeaway"), str) and val["beginner_takeaway"].strip():
                    cur["beginner_takeaway"] = val["beginner_takeaway"].strip()
                if isinstance(val.get("deep_insight"), str) and val["deep_insight"].strip():
                    cur["deep_insight"] = val["deep_insight"].strip()
                if isinstance(val.get("key_terms"), list):
                    kt = []
                    for t in val["key_terms"][:3]:
                        if isinstance(t, dict) and t.get("term") and t.get("plain"):
                            kt.append({"term": str(t["term"])[:28], "plain": str(t["plain"])[:80]})
                    if kt:
                        cur["key_terms"] = kt

    return plan


# ---------------------------------------------------------------------------
# Public Service API
# ---------------------------------------------------------------------------

class AdaptiveService:
    def __init__(self, store, adapter, guides, cards):
        self.store = store
        self.adapter = adapter
        self.guides = guides
        self.cards = cards

    def _load_doc_and_structure(self, paper_id: str) -> tuple[dict[str, Any], dict[str, Any], str, Path]:
        self.store.paper(paper_id)
        directory = self.store.paper_dir(paper_id)
        doc_path = directory / "doc.json"
        if not doc_path.is_file():
            raise Problem(409, "DOC_NOT_READY", "解析结果尚未就绪", True)
        doc_model = NormalizedPaperDoc.model_validate_json(doc_path.read_bytes())
        doc = doc_model.model_dump(mode="json")
        doc_version = digest(doc)
        revision = self.store.structure_revision(paper_id)
        st_path = directory / "structures" / doc_version / str(revision) / "structure.json"
        if not st_path.is_file():
            # Fallback to latest structure file if revision lookup misses
            candidates = sorted((directory / "structures").rglob("structure.json"))
            if not candidates:
                raise Problem(409, "STRUCTURE_NOT_READY", "结构尚未就绪", True)
            st_path = candidates[-1]
        structure = json.loads(st_path.read_bytes())
        return doc, structure, doc_version, directory

    def _cards_map(self, paper_id: str) -> dict[str, Any]:
        out: dict[str, Any] = {}
        try:
            view = self.cards.view(paper_id)
            for k, card in view.cards.items():
                if card.result and isinstance(card.result.content, dict):
                    out[k] = card.result.content
        except Exception:
            pass
        return out

    def build_heuristic(self, paper_id: str) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any], dict[str, Any], Path]:
        doc, structure, doc_version, directory = self._load_doc_and_structure(paper_id)
        cards_map = self._cards_map(paper_id)
        arch_id, fp, rationale = _classify_paper(doc, structure, cards_map)
        meta = ARCHETYPE_META[arch_id]

        widgets: dict[str, Any] = {}
        eq_lab = _build_equation_lab(doc, structure, cards_map)
        if eq_lab:
            widgets["equation_lab"] = eq_lab
        mg = _build_metric_gap(doc, structure, cards_map)
        if mg:
            widgets["metric_gap"] = mg
        sc = _build_slope_chart(doc, structure, cards_map)
        if sc:
            widgets["slope_chart"] = sc
        ab = _build_ablation_lab(doc, structure, cards_map)
        if ab:
            widgets["ablation_lab"] = ab
        fa = _build_failure_anatomy(doc, structure, cards_map)
        if fa:
            widgets["failure_anatomy"] = fa
        cc = _build_clinical_cohort(doc, structure, cards_map)
        if cc:
            widgets["clinical_cohort"] = cc
        widgets["taxonomy_debate"] = _build_taxonomy_debate(doc, structure, cards_map)

        has_modules = bool(((cards_map.get("modules") or {}).get("nodes") or []))
        rec_tabs, hidden_tabs = _route_tabs(arch_id, widgets, fp, has_modules)
        section_lenses = _build_section_lenses(doc, structure, cards_map)

        plan = {
            "version": ADAPTIVE_PLAN_VERSION,
            "paper_id": paper_id,
            "doc_version": doc_version,
            "source": "heuristic",
            "model_label": None,
            "archetype": {
                "id": arch_id,
                "emoji": meta["emoji"],
                "label": meta["label"],
                "tagline": meta["default_tagline"],
                "beginner_analogy": meta["default_analogy"],
                "rationale": rationale,
                "fingerprint": fp,
            },
            "recommended_tabs": rec_tabs,
            "hidden_tabs": hidden_tabs,
            "widgets": widgets,
            "section_lenses": section_lenses,
            "figure_lenses": {},
            "table_lenses": {},
            "block_lenses": {},
        }
        return plan, doc, structure, cards_map, directory

    def _load_block_lenses(self, directory: Path) -> dict[str, Any]:
        bp = directory / BLOCK_LENSES_FILENAME
        if bp.is_file():
            try:
                data = json.loads(bp.read_bytes())
                if isinstance(data, dict):
                    return data
            except Exception:
                pass
        return {}

    def _call_llm_json(self, choice, messages: list[dict[str, str]], paper_id: str, max_tokens: int = 3600) -> dict[str, Any] | None:
        budget = min(self.adapter.output_budget(choice, max_tokens), max_tokens)
        chunks: list[str] = []
        try:
            with self.adapter.open_deltas(
                choice,
                messages,
                max_tokens=budget,
                json_object=True,
                log_context={"paper_id": paper_id, "use": "cards", "card": "adaptive"},
                scopes=("paper",),
            ) as (deltas, _redact):
                for content, _thinking in deltas:
                    if content:
                        chunks.append(content)
        except Exception as exc:
            LOGGER.warning("Adaptive LLM sub-call failed (%s): %s", type(exc).__name__, exc)
            return None
        return _extract_json_obj("".join(chunks))

    def _enrich_figures_and_tables(self, choice, paper_id: str, doc: dict[str, Any], structure: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
        title = (doc.get("metadata") or {}).get("title") or ""
        blocks = doc.get("blocks") or []
        idx_by_id = {b["block_id"]: i for i, b in enumerate(blocks) if b.get("block_id")}

        def nearby_text(bid: str) -> str:
            i = idx_by_id.get(bid)
            if i is None:
                return ""
            snippets = []
            for j in range(max(0, i - 1), min(len(blocks), i + 2)):
                t = html.unescape((blocks[j].get("markdown_latex") or "").strip())
                if t and blocks[j].get("block_id") != bid:
                    snippets.append(t[:180])
            return " ".join(snippets)[:320]

        figs_in = []
        for f in (structure.get("figures") or []):
            if f.get("decorative"):
                continue
            fid = f.get("figure_id") or ""
            cap = _short_text(f.get("caption") or "", 320)
            bid = (f.get("block_ids") or [f.get("caption_block_id") or ""])[0]
            ctx = nearby_text(bid) if bid else ""
            if cap or ctx or f.get("label"):
                figs_in.append({"figure_id": fid, "label": f.get("label") or fid, "caption": cap, "context": ctx})

        tabs_in = []
        for t in (structure.get("tables") or [])[:16]:
            tid = t.get("table_id") or ""
            cap = _short_text(t.get("caption") or "", 260)
            mat = _table_to_matrix(t)
            preview = [" | ".join(c[:18] for c in r[:8]) for r in mat[:5] if any(x.strip() for x in r)]
            if cap or preview:
                tabs_in.append({"table_id": tid, "label": t.get("label") or tid, "caption": cap, "preview": preview})

        if not figs_in and not tabs_in:
            return {}, {}

        sys_msg = (
            "你是『Peruse』中文论文图解与表格讲解专家。请把下方论文里的每一张图和每一张表，"
            "全部用通俗易懂、零英文生硬翻译腔的中文讲清楚，让小白 3 秒看懂图/表在表达什么，同时给出研究者关注的核心看点。\n"
            "只输出合法 JSON 对象，格式：\n"
            '{"figure_lenses": {"<figure_id>": {"title_zh": "简洁中文图题", "beginner_takeaway": "一句话大白话说明这张图展示了什么结论", "what_to_look_for": ["看图重点1", "看图重点2"], "deep_note": "深入一层解读或隐藏规律"}}, '
            '"table_lenses": {"<table_id>": {"title_zh": "简洁中文表题", "beginner_takeaway": "一句话大白话说明这张表在对比什么", "key_finding": "最值得盯住的一条数据结论（仅用真实数字）", "deep_note": "读表注意事项或深层含义"}}}'
        )
        res = self._call_llm_json(
            choice,
            [
                {"role": "system", "content": sys_msg},
                {"role": "user", "content": json.dumps({"paper_title": title, "figures": figs_in, "tables": tabs_in}, ensure_ascii=False)},
            ],
            paper_id,
            max_tokens=4800,
        )
        if not res:
            return {}, {}
        fig_out: dict[str, Any] = {}
        for fid, val in (res.get("figure_lenses") or {}).items():
            if isinstance(val, dict) and val.get("beginner_takeaway"):
                fig_out[str(fid)] = {
                    "title_zh": str(val.get("title_zh") or ""),
                    "beginner_takeaway": str(val["beginner_takeaway"]),
                    "what_to_look_for": [str(x) for x in (val.get("what_to_look_for") or [])[:3] if str(x).strip()],
                    "deep_note": str(val.get("deep_note") or ""),
                }
        tab_out: dict[str, Any] = {}
        for tid, val in (res.get("table_lenses") or {}).items():
            if isinstance(val, dict) and val.get("beginner_takeaway"):
                tab_out[str(tid)] = {
                    "title_zh": str(val.get("title_zh") or ""),
                    "beginner_takeaway": str(val["beginner_takeaway"]),
                    "key_finding": str(val.get("key_finding") or ""),
                    "deep_note": str(val.get("deep_note") or ""),
                }
        return fig_out, tab_out

    def _enrich_all_sections(self, choice, paper_id: str, doc: dict[str, Any], structure: dict[str, Any]) -> dict[str, Any]:
        title = (doc.get("metadata") or {}).get("title") or ""
        blocks_by_sec: dict[str, list[str]] = {}
        for b in (doc.get("blocks") or []):
            sp = b.get("section_path") or []
            txt = html.unescape((b.get("markdown_latex") or "").strip())
            if sp and txt and b.get("type") in ("paragraph", "text", "list", "table", "figure"):
                blocks_by_sec.setdefault(sp[-1], []).append(txt)

        sec_items = []
        for s in (structure.get("sections") or []):
            sid = s.get("section_id") or ""
            stitle = html.unescape((s.get("title") or "").strip())
            if not sid:
                continue
            excerpt = _short_text(" ".join(blocks_by_sec.get(sid, [])[:3]), 300)
            sec_items.append({"section_id": sid, "title": stitle, "excerpt": excerpt})

        # Split into batches of 18 sections and run in parallel
        batches = [sec_items[i : i + 18] for i in range(0, len(sec_items), 18)]
        sys_msg = (
            "你是『Peruse』中文论文精读导师。请为下方提供的**每一个** section_id 都生成中文导读（一个都不要漏！），"
            "确保所有输出均为自然流畅的中文，绝不要直接粘贴大段英文原文。\n"
            "只输出合法 JSON 对象，格式：\n"
            '{"section_lenses": {"<section_id>": {"beginner_takeaway": "45字以内大白话讲清这一节干了什么", "deep_insight": "70字以内深入原理、设计意图或阅读关注点", "key_terms": [{"term": "术语", "plain": "一句话白话"}]}}}'
        )

        def run_batch(batch: list[dict[str, str]]) -> dict[str, Any]:
            res = self._call_llm_json(
                choice,
                [
                    {"role": "system", "content": sys_msg},
                    {"role": "user", "content": json.dumps({"paper_title": title, "sections": batch}, ensure_ascii=False)},
                ],
                paper_id,
                max_tokens=3600,
            )
            return (res.get("section_lenses") if isinstance(res, dict) and isinstance(res.get("section_lenses"), dict) else {})

        merged: dict[str, Any] = {}
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, max(1, len(batches)))) as ex:
            for part in ex.map(run_batch, batches):
                for sid, val in part.items():
                    if isinstance(val, dict) and val.get("beginner_takeaway"):
                        merged[str(sid)] = val
        return merged

    def explain_block(self, paper_id: str, block_id: str) -> dict[str, Any]:
        doc, structure, _doc_version, directory = self._load_doc_and_structure(paper_id)
        cache = self._load_block_lenses(directory)
        if block_id in cache:
            return cache[block_id]

        blocks = doc.get("blocks") or []
        idx = next((i for i, b in enumerate(blocks) if b.get("block_id") == block_id), None)
        if idx is None:
            raise Problem(404, "NOT_FOUND", "段落块不存在")

        blk = blocks[idx]
        btype = blk.get("type") or "paragraph"
        raw_text = html.unescape((blk.get("markdown_latex") or "").strip())
        # Check if this block is a figure or table
        fig = next((f for f in (structure.get("figures") or []) if block_id in (f.get("block_ids") or []) or f.get("caption_block_id") == block_id), None)
        tab = next((t for t in (structure.get("tables") or []) if t.get("block_id") == block_id), None)

        prev_txt = html.unescape((blocks[idx - 1].get("markdown_latex") or "").strip())[:240] if idx > 0 else ""
        next_txt = html.unescape((blocks[idx + 1].get("markdown_latex") or "").strip())[:240] if idx + 1 < len(blocks) else ""
        sec_path = blk.get("section_path") or []
        sec_title = next((s.get("title") for s in (structure.get("sections") or []) if sec_path and s.get("section_id") == sec_path[-1]), "")

        kind = "figure" if fig else ("table" if tab else ("equation" if btype == "equation" else "paragraph"))
        focus_content = raw_text[:1200]
        if fig:
            focus_content = f"Figure {fig.get('label') or fig.get('figure_id')}: {html.unescape(fig.get('caption') or '')}\n{raw_text[:500]}"
        elif tab:
            mat = _table_to_matrix(tab)
            preview = "\n".join(" | ".join(c[:20] for c in r[:8]) for r in mat[:8] if any(x.strip() for x in r))
            focus_content = f"Table {tab.get('label') or tab.get('table_id')}: {html.unescape(tab.get('caption') or '')}\n{preview}"

        settings = self.guides.settings()
        choice = self.guides.choose(settings, Selection(), use="cards")
        try:
            self.adapter.credential(choice)
        except Problem:
            return {
                "block_id": block_id,
                "kind": kind,
                "title_zh": sec_title or "当前段落解读",
                "beginner_takeaway": "当前未配置 AI 模型，配置后即可对任意单段、图表生成即时中文拆解。",
                "deep_insight": "",
                "what_to_look_for": [],
                "key_terms": [],
            }

        sys_msg = (
            "你是『Peruse』一对一论文精读教练。读者正在看下方这一段（或这张图/表），请用极简、通俗、有洞察力的纯中文解释清楚：\n"
            "1. 绝不要复制大段英文原文，全部消化成自然中文。\n"
            "2. 所有提到的数字必须来自给定文本，不可编造。\n"
            "只输出合法 JSON 对象："
            '{"title_zh": "8-18字中文小标题", "beginner_takeaway": "一句话大白话说明这段/图/表的核心意思", "deep_insight": "深入一层：为什么作者要这样写/这样设计，或背后的方法/实验意义", "what_to_look_for": ["关键看点1", "关键看点2"], "key_terms": [{"term": "英文术语", "plain": "一句话白话"}]}'
        )
        res = self._call_llm_json(
            choice,
            [
                {"role": "system", "content": sys_msg},
                {"role": "user", "content": json.dumps({
                    "paper_title": (doc.get("metadata") or {}).get("title") or "",
                    "section": sec_title,
                    "kind": kind,
                    "focus": focus_content,
                    "prev_context": prev_txt,
                    "next_context": next_txt,
                }, ensure_ascii=False)},
            ],
            paper_id,
            max_tokens=1000,
        )
        if not res or not res.get("beginner_takeaway"):
            raise Problem(502, "UPSTREAM_ERROR", "段落解读生成失败，请稍后重试")

        entry = {
            "block_id": block_id,
            "kind": kind,
            "title_zh": str(res.get("title_zh") or sec_title or "段落精解"),
            "beginner_takeaway": str(res["beginner_takeaway"]),
            "deep_insight": str(res.get("deep_insight") or ""),
            "what_to_look_for": [str(x) for x in (res.get("what_to_look_for") or [])[:3] if str(x).strip()],
            "key_terms": [
                {"term": str(t["term"])[:28], "plain": str(t["plain"])[:80]}
                for t in (res.get("key_terms") or [])[:3]
                if isinstance(t, dict) and t.get("term") and t.get("plain")
            ],
        }
        cache[block_id] = entry
        try:
            (directory / BLOCK_LENSES_FILENAME).write_text(json.dumps(cache, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass
        return entry

    def get_plan(self, paper_id: str) -> dict[str, Any]:
        doc, structure, doc_version, directory = self._load_doc_and_structure(paper_id)
        cache_path = directory / PLAN_FILENAME
        block_lenses = self._load_block_lenses(directory)
        if cache_path.is_file():
            try:
                cached = json.loads(cache_path.read_bytes())
                if cached.get("version") == ADAPTIVE_PLAN_VERSION and cached.get("doc_version") == doc_version:
                    cached["block_lenses"] = block_lenses
                    return cached
            except Exception:
                pass
        plan, _doc, _st, _cm, _dir = self.build_heuristic(paper_id)
        plan["block_lenses"] = block_lenses
        try:
            cache_path.write_text(json.dumps(plan, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass
        return plan

    def enhance_with_ai(self, paper_id: str) -> dict[str, Any]:
        plan, doc, structure, cards_map, directory = self.build_heuristic(paper_id)
        cache_path = directory / PLAN_FILENAME
        block_lenses = self._load_block_lenses(directory)

        settings = self.guides.settings()
        choice = self.guides.choose(settings, Selection(), use="cards")
        try:
            self.adapter.credential(choice)
        except Problem:
            plan["block_lenses"] = block_lenses
            cache_path.write_text(json.dumps(plan, ensure_ascii=False, indent=2), encoding="utf-8")
            return plan

        # Run 3 targeted AI enrichments in parallel:
        # 1) Main widgets & archetype analogy
        # 2) 100% Chinese Figure & Table lenses
        # 3) 100% Chinese Section lenses across ALL sections
        messages = _build_ai_prompt(doc, structure, cards_map, plan)
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            f_main = pool.submit(self._call_llm_json, choice, messages, paper_id, 5600)
            f_ft = pool.submit(self._enrich_figures_and_tables, choice, paper_id, doc, structure)
            f_secs = pool.submit(self._enrich_all_sections, choice, paper_id, doc, structure)

            parsed = f_main.result()
            fig_lenses, tab_lenses = f_ft.result()
            all_sec_lenses = f_secs.result()

        valid_ids = {b["block_id"] for b in (doc.get("blocks") or []) if b.get("block_id")}
        valid_ids.update(s["section_id"] for s in (structure.get("sections") or []) if s.get("section_id"))
        model_label = f"{choice.provider}/{choice.model}"

        enriched = _merge_ai_enrichment(plan, parsed or {}, valid_ids, model_label)
        enriched["source"] = "ai"
        enriched["model_label"] = model_label
        enriched["figure_lenses"] = fig_lenses
        enriched["table_lenses"] = tab_lenses
        enriched["block_lenses"] = block_lenses

        # Merge 100% section coverage into section_lenses
        for sid, val in all_sec_lenses.items():
            if sid in enriched["section_lenses"] and isinstance(val, dict):
                cur = enriched["section_lenses"][sid]
                if isinstance(val.get("beginner_takeaway"), str) and val["beginner_takeaway"].strip():
                    cur["beginner_takeaway"] = val["beginner_takeaway"].strip()
                if isinstance(val.get("deep_insight"), str) and val["deep_insight"].strip():
                    cur["deep_insight"] = val["deep_insight"].strip()
                if isinstance(val.get("key_terms"), list):
                    kt = [
                        {"term": str(t["term"])[:28], "plain": str(t["plain"])[:80]}
                        for t in val["key_terms"][:3]
                        if isinstance(t, dict) and t.get("term") and t.get("plain")
                    ]
                    if kt:
                        cur["key_terms"] = kt

        has_modules = bool(((cards_map.get("modules") or {}).get("nodes") or []))
        rec_tabs, hidden_tabs = _route_tabs(
            enriched["archetype"]["id"],
            enriched["widgets"],
            enriched["archetype"]["fingerprint"],
            has_modules,
        )
        enriched["recommended_tabs"] = rec_tabs
        enriched["hidden_tabs"] = hidden_tabs
        cache_path.write_text(json.dumps(enriched, ensure_ascii=False, indent=2), encoding="utf-8")
        return enriched
