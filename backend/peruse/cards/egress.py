"""Read-only preview of the data a model request would send."""
from typing import Literal

from fastapi import APIRouter

from ..guide_schema import Selection
from ..ask_selection import table_cell_context
from ..ask_generation import HISTORY_BUDGET
from ..ask_schema import MAX_BLOCK_IDS, MAX_QUESTION_CHARS, MAX_SELECTION_CHARS
from ..guide_personal import profile_key as raw_profile_key
from .store import digest, selector_for
from ..schema import Problem
from .prefix import SAFETY_TOKENS, build_prefix, needed_headroom
from .prompts import cell_index, _figure_suffix
from .schema import CreateCards, split_card_key
from .service import _local
from ..budget import estimate_tokens
from ..guide_generation import compact


NEVER_SENDS = ['密钥', '本机路径', '其他论文', 'PaperLibrary 内容', '阅读记录']
ACTIONS = Literal['explain', 'translate', 'followup', 'my_direction', 'explain_zh', 'explain_en']


def _region(config_choice, local):
    if local:
        return '本机'
    table = {'deepseek': '中国大陆',
             'qwen': {'cn': '中国大陆', 'sg': '新加坡', 'us': '美国'}.get(config_choice.variant, '国际'),
             'kimi': '中国大陆' if config_choice.variant == 'cn' else '国际'}
    return table.get(config_choice.provider, '国际')


def _group_plan(cards, ctx, settings, choice, keys, profile, extra_sends=()):
    """What one destination receives. ``keys`` are the cards that really go there,
    chosen by the same cache rule as CardsService.submit."""
    config = cards.adapter.provider(choice.provider)
    local = _local(cards.adapter, choice)
    sends = []
    wants_profile = profile is not None and 'relevance' in keys
    if keys or extra_sends:
        model_info = cards.adapter.model(choice)
        budget = (model_info.get('context_window') or 8192) - needed_headroom(cards.adapter, choice, ctx, settings.thinking_budget) - SAFETY_TOKENS
        if budget <= 0:
            raise Problem(422, 'GUIDE_CONTEXT_LIMIT', '论文前缀超出该模型的上下文')
        prefix, meta = build_prefix(ctx.doc, budget)
        what = 'paper_core' if meta['applied'] else 'paper_full'
        label = '论文核心章节（省略：' + '、'.join(meta['headings_only']) + '）' if meta['applied'] else '论文全文（含图注与表格）'
        sends.append(dict(what=what, label=label, approx_tokens=estimate_tokens(prefix)))
        if wants_profile:
            text = compact(profile['name']) + compact(profile['summary'])
            sends.append(dict(what='profile_summary', label='当前研究画像摘要', approx_tokens=estimate_tokens(text)))
        sends.extend(extra_sends)
        if 'claims' in keys:
            sends.append(dict(what='cell_index', label='表格单元格索引', approx_tokens=estimate_tokens('\n'.join(cell_index(ctx)))))
        figures = [key.split(':', 1)[1] for key in keys if key.startswith('hotspots:')]
        if figures:
            tokens = sum(estimate_tokens(_figure_suffix(ctx, figure)) for figure in figures)
            sends.append(dict(what='figure_labels', label='图内文字标签', approx_tokens=tokens))
    return dict(
        choice=choice,
        scopes=('paper', 'profile') if wants_profile else ('paper',),
        destination=dict(provider=choice.provider, variant=choice.variant, provider_name=config['name'],
                         region_label=_region(choice, local), local=local),
        model=choice.model, thinking=choice.thinking, sends=sends,
    )


def router_for(cards):
    router = APIRouter(prefix='/api')

    @router.get('/egress')
    def global_egress(use: Literal['profile_extract'] = 'profile_extract',
                      provider: str | None = None, variant: str | None = None, model: str | None = None):
        """Paper-independent egress preview (used by ProfilePage before profile extraction)."""
        settings = cards.guides.settings()
        try:
            selection = Selection(provider=provider, variant=variant, model=model)
            choice = cards.guides.choose(settings, selection, use=use)
        except ValueError:
            raise Problem(422, 'INVALID_REQUEST', '模型组合无效') from None
        config = cards.adapter.provider(choice.provider)
        local = _local(cards.adapter, choice)
        try:
            cards.adapter.require_egress(choice, ('profile',))
            acked = True
        except Problem as exc:
            if exc.error.code != 'EGRESS_NOT_ACKNOWLEDGED':
                raise
            acked = False
        return dict(
            destination=dict(
                provider=choice.provider,
                variant=choice.variant,
                provider_name=config['name'],
                region_label=_region(choice, local),
                local=local,
            ),
            model=choice.model,
            thinking=choice.thinking,
            acknowledged=acked,
            will_hit_cache=False,
            sends=[
                dict(
                    what='profile_summary',
                    label='用于提炼研究画像的文本或上传文档正文（提炼完成后原文档立即清理）',
                    approx_tokens=4000,
                )
            ],
            never_sends=NEVER_SENDS,
        )

    @router.get('/papers/{paper_id}/egress')
    def egress(paper_id: str, use: Literal['cards', 'relevance', 'selection_qa'] = 'cards',
               card: str | None = None, provider: str | None = None,
               variant: str | None = None, model: str | None = None,
               action: ACTIONS | None = None):
        ctx = cards.store.context(paper_id)
        settings = cards.guides.settings()
        try:
            selection = Selection(provider=provider, variant=variant, model=model)
            source_choice, relevance_choice = cards._choices(
                settings, CreateCards(provider=provider, variant=variant, model=model))
        except ValueError:
            raise Problem(422, 'INVALID_REQUEST', '模型组合无效') from None
        if card is not None:
            try:
                split_card_key(card)
            except ValueError:
                raise Problem(422, 'INVALID_REQUEST', '卡片类型无效') from None
            cards._validate_cards(ctx, [card])
        with cards.store.read() as session:
            profile = cards._profile(session, 'profile')
        template, _ = cards._template(ctx)
        profile_key = digest(raw_profile_key(profile)) if profile else None

        groups = []   # [(choice, [keys that are really sent there], extra sends)]
        if use == 'selection_qa':
            choice = cards.guides.choose(settings, selection, use='selection_qa')
            # The GET has no selection or thread ID. Show conservative bounds, not
            # misleading zeroes or an invented exact account of the future POST.
            from ..ask_selection import CONTEXT_BUDGET
            worst = lambda chars: chars * 2  # 4 UTF-8 bytes/character, two bytes/token
            extra = [dict(what='selection', label='选区文字（最多 4000 字）及所在原文块上下文（最多 6000 字）',
                          approx_tokens=worst(MAX_SELECTION_CHARS + CONTEXT_BUDGET + MAX_BLOCK_IDS * 132 + 512)),
                     dict(what='thread_history', label='本线程此前的问答（最多 4000 字，可能为空）',
                          approx_tokens=worst(HISTORY_BUDGET + 256))]
            if action in (None, 'followup'):
                extra.append(dict(what='question', label='追问问题（最多 2000 字）',
                                  approx_tokens=worst(MAX_QUESTION_CHARS + 64)))
            lines = table_cell_context(ctx, [table.block_id for table in ctx.structure.tables], limit=1000000)
            if lines:
                longest = sorted((len(line.encode('utf-8')) for line in lines), reverse=True)[:80]
                extra.append(dict(what='cell_index', label='选区关联表格的单元格索引（最多 80 行，可能为空）',
                                  approx_tokens=(sum(longest) + len(longest) + 256 + 1) // 2))
            wants_profile = action == 'my_direction' or (action is None and profile is not None)
            if wants_profile:
                if profile is None:
                    raise Problem(409, 'PROFILE_REQUIRED', '结合我的方向需要研究画像（F4）')
                extra.insert(0, dict(what='profile_summary', label='当前研究画像摘要',
                                     approx_tokens=estimate_tokens(compact(profile['summary']))))
            plan = _group_plan(cards, ctx, settings, choice, [], None, extra)
            if wants_profile:
                plan['scopes'] = ('paper', 'profile')
            plans = [plan]
            cached = False
        else:
            if use == 'relevance':
                requested = ['relevance']
            elif card is not None:
                requested = [card]
            else:
                requested = cards._default_cards(ctx, profile)
            if 'relevance' in requested and profile is None:
                if use == 'cards' and card == 'relevance':
                    raise Problem(409, 'PROFILE_REQUIRED', '个人相关度需要研究画像（F4）')
                requested = [key for key in requested if key != 'relevance']  # pure computation, nothing is sent
            missing = []
            with cards.store.read() as session:
                for key in requested:
                    key_choice = relevance_choice if key == 'relevance' else source_choice
                    row = cards._cache_row(session, ctx, key, template, settings.lang, key_choice,
                                           profile_key if key == 'relevance' else None)
                    if row is None:
                        missing.append((key, key_choice))
            cached = not missing
            by_selector = {}
            for key, key_choice in missing:
                by_selector.setdefault(selector_for(key_choice), (key_choice, []))[1].append(key)
            default_choice = relevance_choice if use == 'relevance' or card == 'relevance' else source_choice
            if not by_selector:
                by_selector[selector_for(default_choice)] = (default_choice, [])
            plans = [_group_plan(cards, ctx, settings, key_choice, keys, profile)
                     for key_choice, keys in by_selector.values()]
            if not cached:
                # the source cards come first; the relevance destination follows when it differs
                plans.sort(key=lambda item: item['choice'] is relevance_choice and item['choice'] != source_choice)

        def acknowledged(plan):
            try:
                cards.adapter.require_egress(plan['choice'], plan['scopes'])
                return True
            except Problem as exc:
                if exc.error.code != 'EGRESS_NOT_ACKNOWLEDGED':
                    raise
                return False

        for plan in plans:
            plan['acknowledged'] = acknowledged(plan)
        first, rest = plans[0], plans[1:]

        def public(plan):
            return dict(destination=plan['destination'], model=plan['model'], thinking=plan['thinking'],
                        acknowledged=plan['acknowledged'], sends=plan['sends'])

        result = dict(public(first), will_hit_cache=cached, never_sends=NEVER_SENDS)
        result['acknowledged'] = all(plan['acknowledged'] for plan in plans)
        if rest:
            result['also'] = [public(plan) for plan in rest]
        return result

    return router

