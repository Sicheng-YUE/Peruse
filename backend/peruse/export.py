"""Structured Markdown and PaperLibrary draft export for a paper."""
import re
import yaml

from .schema import Problem


def _slug(title: str, year: int | None) -> str:
    clean = re.sub(r"[^A-Za-z0-9\u4e00-\u9fff]+", "-", title.strip()).strip("-")
    clean = clean[:48] or "paper"
    return f"{year}-{clean}" if year else clean


def _format_card_item(item: dict | None) -> str:
    if not isinstance(item, dict):
        return ""
    text = (item.get("text") or "").strip()
    if not text:
        return ""
    ver = item.get("verification")
    suffix = "（待核对）" if ver == "unverified" else ""
    anchors = item.get("anchors") or []
    anchor_str = f" `[{', '.join(anchors[:3])}]`" if anchors else ""
    return f"{text}{suffix}{anchor_str}"


def build_markdown(paper, cards_view, threads_list) -> str:
    meta = paper.metadata
    lines: list[str] = [f"# {meta.title}", ""]

    info = []
    if meta.authors:
        info.append(f"- **作者**：{', '.join(meta.authors)}")
    if meta.year:
        info.append(f"- **年份**：{meta.year}")
    if meta.arxiv_id:
        info.append(f"- **arXiv**：[{meta.arxiv_id}](https://arxiv.org/abs/{meta.arxiv_id})")
    if meta.page_count:
        info.append(f"- **页数**：{meta.page_count}")
    if info:
        lines.extend(info)
        lines.append("")

    if meta.abstract:
        lines.extend(["## 摘要", "", meta.abstract.strip(), ""])

    cards = cards_view.cards if cards_view else {}

    # 1. Relevance summary
    rel = cards.get("relevance")
    rel_content = rel.result.content if rel and rel.result else None
    if isinstance(rel_content, dict) and rel_content.get("basis") == "profile":
        summary = _format_card_item(rel_content.get("summary"))
        if summary:
            profile_name = rel_content.get("profile_name") or "当前画像"
            lines.extend([f"## 与我方向的关系（{profile_name}）", "", f"> {summary}", ""])

    # 2. Four-stage blueprint
    bp = cards.get("blueprint")
    bp_content = bp.result.content if bp and bp.result else None
    if isinstance(bp_content, dict):
        lines.extend(["## 四段骨架", ""])
        tldr = _format_card_item(bp_content.get("tldr"))
        if tldr:
            lines.append(f"- **一句话总结**：{tldr}")
        for key, label in (("problem", "问题"), ("method", "方法"), ("result", "结果")):
            stage = bp_content.get(key)
            if isinstance(stage, dict):
                sentence = _format_card_item(stage.get("sentence"))
                if sentence:
                    lines.append(f"- **{label}**：{sentence}")
        lim = bp_content.get("limitation")
        if isinstance(lim, dict) and isinstance(lim.get("items"), list):
            lim_texts = [_format_card_item(item) for item in lim["items"]]
            lim_texts = [t for t in lim_texts if t]
            if lim_texts:
                lines.append("- **局限**：")
                for t in lim_texts:
                    lines.append(f"  - {t}")
        lines.append("")

    # 3. Claims x Evidence
    claims = cards.get("claims")
    claims_content = claims.result.content if claims and claims.result else None
    if isinstance(claims_content, dict) and claims_content.get("claims"):
        lines.extend(["## 宣称 × 证据", ""])
        for entry in claims_content["claims"]:
            if not isinstance(entry, dict):
                continue
            claim_text = _format_card_item(entry.get("claim"))
            if not claim_text:
                continue
            lines.append(f"- {claim_text}")
            for cmp in entry.get("comparisons") or []:
                if not isinstance(cmp, dict):
                    continue
                resolved = cmp.get("resolved")
                if isinstance(resolved, dict) and resolved.get("display"):
                    label = cmp.get("label") or ""
                    lines.append(f"  - `{label}`: **{resolved['display']}**")
        lines.append("")

    # 4. Method Modules
    modules = cards.get("modules")
    modules_content = modules.result.content if modules and modules.result else None
    if isinstance(modules_content, dict) and modules_content.get("nodes"):
        lines.extend(["## 方法模块", ""])
        for node in modules_content["nodes"]:
            if not isinstance(node, dict):
                continue
            title = node.get("title") or node.get("id") or "模块"
            mech = _format_card_item(node.get("mechanism"))
            io_parts = []
            if node.get("inputs"):
                io_parts.append(f"输入：{node['inputs']}")
            if node.get("outputs"):
                io_parts.append(f"输出：{node['outputs']}")
            io_str = f"（{'；'.join(io_parts)}）" if io_parts else ""
            lines.append(f"- **{title}**{io_str}：{mech}")
        lines.append("")

    # 5. Symbols Glossary
    symbols = cards.get("symbols")
    symbols_content = symbols.result.content if symbols and symbols.result else None
    if isinstance(symbols_content, dict) and symbols_content.get("symbols"):
        lines.extend(["## 核心符号表", "", "| 符号 | 名称 | 含义 |", "| --- | --- | --- |"])
        for sym in symbols_content["symbols"][:40]:
            if not isinstance(sym, dict):
                continue
            latex = (sym.get("latex") or "").replace("|", "\\|")
            name = (sym.get("name") or "").replace("|", "\\|")
            meaning_obj = sym.get("meaning")
            meaning = ((meaning_obj.get("text") if isinstance(meaning_obj, dict) else "") or "").replace("|", "\\|").replace("\n", " ")
            lines.append(f"| `${latex}$` | {name} | {meaning} |")
        lines.append("")

    # 6. Q&A Threads
    threads = threads_list.items if threads_list else []
    if threads:
        lines.extend(["## 划词问答记录", ""])
        for thread in threads:
            lines.append(f"### {thread.title}")
            lines.append("")
            for msg in thread.messages:
                if msg.role == "user":
                    quote = msg.selection.text if msg.selection else ""
                    if quote:
                        lines.append(f"> {quote.strip()}")
                    if msg.question:
                        lines.append(f"**问**：{msg.question.strip()}")
                elif msg.role == "assistant" and msg.status == "succeeded" and msg.content:
                    lines.append(msg.content.strip())
                lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def export_paper(store, cards_service, asks_service, paper_id: str, fmt: str = "markdown") -> dict:
    if fmt not in {"markdown", "paperlibrary"}:
        raise Problem(422, "INVALID_REQUEST", "仅支持 markdown 或 paperlibrary 导出格式")
    paper = store.paper(paper_id)
    try:
        cards_view = cards_service.view(paper_id)
    except Problem:
        cards_view = None
    try:
        threads_list = asks_service.threads(paper_id)
    except Problem:
        threads_list = None

    markdown = build_markdown(paper, cards_view, threads_list)
    slug = _slug(paper.metadata.title, paper.metadata.year)

    if fmt == "markdown":
        return {
            "format": "markdown",
            "filename": f"{slug}.md",
            "content": markdown,
        }

    meta_dict = {
        "kind": "paper",
        "title": paper.metadata.title,
        "authors": list(paper.metadata.authors),
        "year": paper.metadata.year,
        "arxiv_id": paper.metadata.arxiv_id,
        "source_url": paper.metadata.source_url,
        "tags": [],
    }
    meta_yaml = yaml.safe_dump(meta_dict, allow_unicode=True, sort_keys=False)
    return {
        "format": "paperlibrary",
        "folder": slug,
        "meta_yaml": meta_yaml,
        "notes_md": markdown,
    }
